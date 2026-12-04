const zlib = require('node:zlib');

const MAX_EXPANDED_STREAM_BYTES = 8 * 1024 * 1024;
const AADHAAR_NUMBER_PATTERN = /(?:^|[^\d])((?:\d[\s-]*){11}\d)(?!\d)/g;

function decodePdfLiteral(source) {
  let value = '';
  for (let index = 1; index < source.length - 1; index += 1) {
    const character = source[index];
    if (character !== '\\') {
      value += character;
      continue;
    }
    index += 1;
    if (index >= source.length - 1) break;
    const escaped = source[index];
    const simple = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
    if (Object.hasOwn(simple, escaped)) {
      value += simple[escaped];
    } else if (escaped === '\r' || escaped === '\n') {
      if (escaped === '\r' && source[index + 1] === '\n') index += 1;
    } else if (/[0-7]/.test(escaped)) {
      let octal = escaped;
      while (octal.length < 3 && /[0-7]/.test(source[index + 1] || '')) octal += source[++index];
      value += String.fromCharCode(parseInt(octal, 8));
    } else {
      value += escaped;
    }
  }
  return value;
}

function decodePdfHex(source) {
  let hex = source.slice(1, -1).replace(/\s/g, '');
  if (hex.length % 2) hex += '0';
  const bytes = Buffer.from(hex, 'hex');
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let text = '';
    for (let index = 2; index + 1 < bytes.length; index += 2) {
      text += String.fromCharCode(bytes.readUInt16BE(index));
    }
    return text;
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    let text = '';
    for (let index = 2; index + 1 < bytes.length; index += 2) {
      text += String.fromCharCode(bytes.readUInt16LE(index));
    }
    return text;
  }
  return bytes.toString('latin1');
}

function decodeHexWithUnicodeMap(source, unicodeMap) {
  let hex = source.slice(1, -1).replace(/\s/g, '').toUpperCase();
  if (!hex || !/^[0-9A-F]+$/.test(hex)) return null;
  if (hex.length % 2) hex += '0';
  const keys = [...unicodeMap.keys()].sort((left, right) => right.length - left.length);
  let result = '';
  for (let index = 0; index < hex.length;) {
    const key = keys.find((candidate) => hex.startsWith(candidate, index));
    if (!key) return null;
    result += unicodeMap.get(key);
    index += key.length;
  }
  return result;
}

function unicodeFromHex(hex) {
  const bytes = Buffer.from(hex, 'hex');
  if (bytes.length % 2) return '';
  let result = '';
  for (let index = 0; index + 1 < bytes.length; index += 2) {
    result += String.fromCharCode(bytes.readUInt16BE(index));
  }
  return result;
}

function extractUnicodeMaps(streams) {
  const maps = [];
  for (const stream of streams) {
    if (!/\bbeginbfchar\b|\bbeginbfrange\b/.test(stream)) continue;
    const map = new Map();
    for (const block of stream.matchAll(/\d+\s+beginbfchar([\s\S]*?)endbfchar/g)) {
      for (const pair of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
        map.set(pair[1].toUpperCase(), unicodeFromHex(pair[2]));
      }
    }
    for (const block of stream.matchAll(/\d+\s+beginbfrange([\s\S]*?)endbfrange/g)) {
      const rangePattern = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(<([0-9A-Fa-f]+)>|\[((?:\s*<[0-9A-Fa-f]+>\s*)+)\])/g;
      for (const range of block[1].matchAll(rangePattern)) {
        const start = parseInt(range[1], 16);
        const end = parseInt(range[2], 16);
        const sourceWidth = range[1].length;
        if (end < start || end - start > 4096) continue;
        if (range[4]) {
          const destination = parseInt(range[4], 16);
          for (let code = start; code <= end; code += 1) {
            map.set(code.toString(16).padStart(sourceWidth, '0').toUpperCase(),
              String.fromCharCode(destination + code - start));
          }
        } else {
          const destinations = [...range[5].matchAll(/<([0-9A-Fa-f]+)>/g)];
          for (let offset = 0; offset <= end - start && offset < destinations.length; offset += 1) {
            const destination = unicodeFromHex(destinations[offset][1]);
            map.set((start + offset).toString(16).padStart(sourceWidth, '0').toUpperCase(), destination);
          }
        }
      }
    }
    if (map.size) maps.push(map);
  }
  return maps;
}

function extractTextStrings(content, unicodeMap = null) {
  const textBlocks = [];
  const blockPattern = /\bBT\b([\s\S]*?)\bET\b/g;
  for (const block of content.matchAll(blockPattern)) {
    const strings = [];
    const source = block[1];
    for (let index = 0; index < source.length; index += 1) {
      if (source[index] === '%') {
        while (index < source.length && source[index] !== '\n' && source[index] !== '\r') index += 1;
        continue;
      }
      if (source[index] === '(') {
        const start = index;
        let depth = 1;
        for (index += 1; index < source.length && depth > 0; index += 1) {
          if (source[index] === '\\') {
            index += 1;
          } else if (source[index] === '(') {
            depth += 1;
          } else if (source[index] === ')') {
            depth -= 1;
          }
        }
        if (depth === 0) strings.push(decodePdfLiteral(source.slice(start, index)));
        index -= 1;
      } else if (source[index] === '<' && source[index + 1] !== '<') {
        const end = source.indexOf('>', index + 1);
        if (end !== -1) {
          const token = source.slice(index, end + 1);
          strings.push(unicodeMap ? decodeHexWithUnicodeMap(token, unicodeMap) || decodePdfHex(token) : decodePdfHex(token));
          index = end;
        }
      }
    }
    if (strings.length) textBlocks.push(strings.join(' '));
  }
  return textBlocks;
}

function extractPdfStreams(buffer) {
  const source = buffer.toString('latin1');
  const streams = [];
  let totalExpandedBytes = 0;
  let cursor = 0;
  while (cursor < source.length && totalExpandedBytes < MAX_EXPANDED_STREAM_BYTES) {
    const marker = source.indexOf('stream', cursor);
    if (marker === -1) break;
    let start = marker + 6;
    if (source[start] === '\r' && source[start + 1] === '\n') start += 2;
    else if (source[start] === '\r' || source[start] === '\n') start += 1;
    else {
      cursor = marker + 6;
      continue;
    }
    const end = source.indexOf('endstream', start);
    if (end === -1) break;
    let finish = end;
    while (finish > start && (source[finish - 1] === '\r' || source[finish - 1] === '\n')) finish -= 1;
    const objectStart = Math.max(source.lastIndexOf('endobj', marker), source.lastIndexOf('obj', marker)) + 6;
    const dictionary = source.slice(Math.max(objectStart, marker - 8192), marker);
    let data = buffer.subarray(start, finish);
    if (/\/FlateDecode\b/.test(dictionary)) {
      try {
        data = zlib.inflateSync(data, { maxOutputLength: MAX_EXPANDED_STREAM_BYTES });
      } catch {
        try {
          data = zlib.inflateRawSync(data, { maxOutputLength: MAX_EXPANDED_STREAM_BYTES });
        } catch {
          cursor = end + 9;
          continue;
        }
      }
    }
    if (data.length <= MAX_EXPANDED_STREAM_BYTES - totalExpandedBytes) {
      streams.push(data.toString('latin1'));
      totalExpandedBytes += data.length;
    }
    cursor = end + 9;
  }
  return streams;
}

function extractAadhaarCandidates(text) {
  const numbers = new Set();
  for (const match of text.matchAll(AADHAAR_NUMBER_PATTERN)) {
    const digits = match[1].replace(/\D/g, '');
    if (digits.length === 12) numbers.add(digits);
  }
  return [...numbers];
}

function verifyAadhaarPdf(buffer, expectedNumber) {
  if (!Buffer.isBuffer(buffer) || !/^\d{12}$/.test(expectedNumber || '')) {
    return { status: 'unreadable' };
  }
  const allStreams = extractPdfStreams(buffer);
  const unicodeMaps = extractUnicodeMaps(allStreams);
  const streams = allStreams.filter((stream) => !/\bbegincmap\b/.test(stream));
  const textVersions = [null, ...unicodeMaps].map((unicodeMap) => (
    streams.flatMap((stream) => extractTextStrings(stream, unicodeMap)).join('\n')
  ));
  const candidates = new Set(textVersions.flatMap(extractAadhaarCandidates));
  if (candidates.has(expectedNumber)) return { status: 'match' };
  return candidates.size ? { status: 'mismatch' } : { status: 'unreadable' };
}

module.exports = {
  extractAadhaarCandidates,
  extractPdfStreams,
  extractTextStrings,
  extractUnicodeMaps,
  verifyAadhaarPdf,
};
