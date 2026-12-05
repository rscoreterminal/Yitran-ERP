const sharp = require('sharp');
const zlib = require('node:zlib');

const MIN_IMAGE_DIMENSION = 320;
const SAMPLE_SIZE = 64;
const MINIMUM_CONTRAST = 12;
const MINIMUM_EDGE_RATIO = 0.005;

const INVALID_IMAGE_MESSAGE = 'This image could not be read.';
const SMALL_IMAGE_MESSAGE = 'This image is too small to review.';
const BLANK_IMAGE_MESSAGE = 'This image appears blank or lacks enough visible detail to review.';
const INVALID_PDF_MESSAGE = 'This PDF is incomplete or contains unsupported active content. Upload a complete, safe PDF document.';
const EMPTY_PDF_MESSAGE = 'This PDF has no readable page content. Upload a document that contains text or a scanned page.';
const PDF_REQUIRED_MESSAGE = 'Employee details require a PDF file. Upload a PDF version of this document; JPG and PNG uploads are not accepted.';

function qualityFailure(code, message) {
  return { valid: false, code, message };
}

function inspectPixels(pixels, width, height) {
  const count = width * height;
  let sum = 0;
  let squares = 0;
  let edges = 0;
  let comparisons = 0;
  for (let index = 0; index < count; index += 1) {
    const value = pixels[index];
    sum += value;
    squares += value * value;
    if (index % width > 0) {
      comparisons += 1;
      if (Math.abs(value - pixels[index - 1]) >= 16) edges += 1;
    }
    if (index >= width) {
      comparisons += 1;
      if (Math.abs(value - pixels[index - width]) >= 16) edges += 1;
    }
  }
  const mean = sum / count;
  const contrast = Math.sqrt(Math.max(0, squares / count - mean * mean));
  return { contrast, edgeRatio: comparisons ? edges / comparisons : 0 };
}

function inspectPdfContent(buffer) {
  const source = buffer.toString('latin1');
  const streams = [];
  let totalDecodedBytes = 0;
  let cursor = 0;
  while (cursor < source.length) {
    const streamMatch = /stream(?:\r\n|\n|\r)/g;
    streamMatch.lastIndex = cursor;
    const match = streamMatch.exec(source);
    if (!match) break;
    const dataStart = streamMatch.lastIndex;
    const dataEnd = source.indexOf('endstream', dataStart);
    if (dataEnd < 0) break;
    const dictionaryStart = source.lastIndexOf('<<', match.index);
    const dictionaryEnd = dictionaryStart >= 0 ? source.indexOf('>>', dictionaryStart) : -1;
    const dictionary = dictionaryEnd >= 0 && dictionaryEnd <= match.index
      ? source.slice(dictionaryStart, dictionaryEnd + 2)
      : '';
    let dataEndTrimmed = dataEnd;
    if (source[dataEndTrimmed - 1] === '\n') dataEndTrimmed -= 1;
    if (source[dataEndTrimmed - 1] === '\r') dataEndTrimmed -= 1;
    const raw = Buffer.from(source.slice(dataStart, dataEndTrimmed), 'latin1');
    let stream = raw;
    if (/\/FlateDecode\b/.test(dictionary)) {
      try {
        stream = zlib.inflateSync(raw, { maxOutputLength: 4 * 1024 * 1024 });
      } catch {
        cursor = dataEnd + 9;
        continue;
      }
    }
    totalDecodedBytes += stream.length;
    if (totalDecodedBytes > 10 * 1024 * 1024) return { hasPage: false, hasImage: false, text: '' };
    streams.push(stream.toString('latin1'));
    cursor = dataEnd + 9;
  }
  const decoded = streams.join('\n');
  const hasPage = /\/Type\s*\/Page\b/.test(source) || streams.some((stream) => /\/Type\s*\/Page\b/.test(stream));
  if (!hasPage) return false;
  const hasImage = /\/Subtype\s*\/Image\b/.test(source) && /\bDo\b/.test(decoded);
  const textBlocks = decoded.match(/BT[\s\S]*?ET/g) || [];
  const text = textBlocks.flatMap((block) => {
    const strings = [];
    for (const match of block.matchAll(/\(((?:\\.|[^\\)])*)\)\s*(?:Tj|'|")/g)) {
      strings.push(match[1]
        .replace(/\\([\\()])/g, '$1')
        .replace(/\\([nrtbf])/g, (_whole, escaped) => ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' })[escaped]));
    }
    for (const match of block.matchAll(/<([0-9a-f]{2,})>\s*Tj/gi)) {
      const bytes = match[1].match(/.{2}/g) || [];
      strings.push(bytes.map((byte) => {
        const code = Number.parseInt(byte, 16);
        return code >= 32 && code <= 126 ? String.fromCharCode(code) : ' ';
      }).join(''));
    }
    return strings;
  }).join(' ').replace(/\s+/g, ' ').trim();
  return { hasPage, hasImage, text };
}

function documentKindMatchesText(kind, text) {
  const normalized = text.toLocaleLowerCase('en');
  if (kind === 'aadhaarCard') {
    return /\b(aadhaar|aadhar|uidai)\b|unique identification/.test(normalized);
  }
  if (kind === 'qualification') {
    return /\b(mark\s*sheet|marksheet|transcript|diploma|degree|certificate|qualification|bachelor|master|university|education board)\b/.test(normalized);
  }
  if (kind === 'resume') {
    if (/\b(resume|curriculum vitae|work experience|professional experience|employment history|work history)\b/.test(normalized)) return true;
    return ['skills', 'education', 'experience'].filter((term) => normalized.includes(term)).length >= 2;
  }
  return true;
}

async function inspectEmployeeDocument(buffer, mime, kind) {
  if (mime === 'application/pdf') {
    const pdf = buffer.toString('latin1');
    if (!/%%EOF\s*$/.test(pdf) || /\/(?:JavaScript|JS|Launch|OpenAction)\b/i.test(pdf)) {
      return qualityFailure('PDF_INVALID', INVALID_PDF_MESSAGE);
    }
    const content = inspectPdfContent(buffer);
    if (!content || !content.hasPage || (!content.hasImage && content.text.replace(/\W/g, '').length < 8)) {
      return qualityFailure('PDF_EMPTY', EMPTY_PDF_MESSAGE);
    }
    if (content.text && kind && !documentKindMatchesText(kind, content.text)) {
      return qualityFailure(
        'DOCUMENT_TYPE_MISMATCH',
        'The readable PDF content does not appear to match this document type. Preview it and upload the correct document.',
      );
    }
    return { valid: true, mime };
  }
  if (mime !== 'image/jpeg' && mime !== 'image/png') {
    return qualityFailure('UNSUPPORTED_DOCUMENT', 'Upload a PDF, JPEG, or PNG document.');
  }
  try {
    const image = sharp(buffer, { failOn: 'error', limitInputPixels: 40_000_000 }).rotate();
    const metadata = await image.metadata();
    if (!metadata.width || !metadata.height) {
      return qualityFailure('IMAGE_UNREADABLE', INVALID_IMAGE_MESSAGE);
    }
    if (metadata.width < MIN_IMAGE_DIMENSION || metadata.height < MIN_IMAGE_DIMENSION) {
      return qualityFailure('IMAGE_TOO_SMALL', SMALL_IMAGE_MESSAGE);
    }
    const { data, info } = await image
      .resize(SAMPLE_SIZE, SAMPLE_SIZE, { fit: 'fill' })
      .flatten({ background: '#ffffff' })
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const { contrast, edgeRatio } = inspectPixels(data, info.width, info.height);
    if (contrast < MINIMUM_CONTRAST || edgeRatio < MINIMUM_EDGE_RATIO) {
      return qualityFailure('IMAGE_BLANK', BLANK_IMAGE_MESSAGE);
    }
    return { valid: true, mime };
  } catch {
    return qualityFailure('IMAGE_UNREADABLE', INVALID_IMAGE_MESSAGE);
  }
}

async function inspectEmployeeDocumentUpload(buffer, mime, kind) {
  if (mime !== 'application/pdf') {
    return qualityFailure('DOCUMENT_PDF_REQUIRED', PDF_REQUIRED_MESSAGE);
  }
  return inspectEmployeeDocument(buffer, mime, kind);
}

module.exports = {
  inspectEmployeeDocument,
  inspectEmployeeDocumentUpload,
  inspectPixels,
  MIN_IMAGE_DIMENSION,
  SAMPLE_SIZE,
  INVALID_IMAGE_MESSAGE,
  SMALL_IMAGE_MESSAGE,
  BLANK_IMAGE_MESSAGE,
  INVALID_PDF_MESSAGE,
  EMPTY_PDF_MESSAGE,
  PDF_REQUIRED_MESSAGE,
  documentKindMatchesText,
};
