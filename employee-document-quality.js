const sharp = require('sharp');

const MIN_IMAGE_DIMENSION = 320;
const SAMPLE_SIZE = 64;
const MINIMUM_CONTRAST = 12;
const MINIMUM_EDGE_RATIO = 0.005;

const INVALID_IMAGE_MESSAGE = 'This image could not be read.';
const SMALL_IMAGE_MESSAGE = 'This image is too small to review.';
const BLANK_IMAGE_MESSAGE = 'This image appears blank or lacks enough visible detail to review.';
const INVALID_PDF_MESSAGE = 'This PDF is incomplete or contains unsupported active content. Upload a complete, safe PDF document.';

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

async function inspectEmployeeDocument(buffer, mime) {
  if (mime === 'application/pdf') {
    const pdf = buffer.toString('latin1');
    if (!/%%EOF\s*$/.test(pdf) || /\/(?:JavaScript|JS|Launch|OpenAction)\b/i.test(pdf)) {
      return qualityFailure('PDF_INVALID', INVALID_PDF_MESSAGE);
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

module.exports = {
  inspectEmployeeDocument,
  inspectPixels,
  MIN_IMAGE_DIMENSION,
  SAMPLE_SIZE,
  INVALID_IMAGE_MESSAGE,
  SMALL_IMAGE_MESSAGE,
  BLANK_IMAGE_MESSAGE,
  INVALID_PDF_MESSAGE,
};
