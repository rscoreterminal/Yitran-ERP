const crypto = require('node:crypto');

const BLOOD_GROUPS = new Set(['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-', 'Not known']);
const VERHOEFF_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const VERHOEFF_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];
const VERHOEFF_INV = [0, 4, 3, 2, 1, 5, 6, 7, 8, 9];

function isVerhoeffValid(value) {
  if (!/^\d{12}$/.test(value)) return false;
  let checksum = 0;
  for (let index = 0; index < value.length; index += 1) {
    const digit = Number(value[value.length - index - 1]);
    checksum = VERHOEFF_D[checksum][VERHOEFF_P[index % 8][digit]];
  }
  return checksum === 0;
}

function normaliseAadhaar(value) {
  if (typeof value !== 'string' || !/^[\d -]+$/.test(value)) return null;
  const digits = value.replace(/[ -]/g, '');
  if (!/^\d{12}$/.test(digits)) return null;
  if (digits[0] < '2') return null;
  return isVerhoeffValid(digits) ? digits : null;
}

function formatAadhaar(value) {
  const digits = String(value || '').replace(/\D/g, '').slice(0, 12);
  return digits.match(/.{1,4}/g)?.join(' ') || '';
}

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function istDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function dateYearsLater(value, years) {
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year + years, month - 1, day));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

function validateProfileFields(input, now = new Date(), requireComplete = false) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'Enter valid employee details.' };
  const allowed = ['dateOfBirth', 'bloodGroup', 'joiningDate', 'aadhaarNumber', 'consent'];
  if (Object.keys(input).some((key) => !allowed.includes(key))) return { error: 'Enter valid employee details.' };
  const fields = {};
  const currentDate = istDate(now);
  if (input.dateOfBirth !== undefined && input.dateOfBirth !== '') {
    if (!validDate(input.dateOfBirth) || input.dateOfBirth > currentDate
      || input.dateOfBirth > dateYearsLater(currentDate, -18)
      || input.dateOfBirth < dateYearsLater(currentDate, -70)) {
      return { error: 'Date of birth must show an age from 18 to 70.' };
    }
    fields.dateOfBirth = input.dateOfBirth;
  } else if (requireComplete) return { error: 'Enter a date of birth.' };

  if (input.bloodGroup !== undefined && input.bloodGroup !== '') {
    if (!BLOOD_GROUPS.has(input.bloodGroup)) return { error: 'Choose a valid blood group.' };
    fields.bloodGroup = input.bloodGroup;
  } else if (requireComplete) return { error: 'Choose a blood group.' };

  if (input.joiningDate !== undefined && input.joiningDate !== '') {
    if (!validDate(input.joiningDate) || input.joiningDate > currentDate) {
      return { error: 'Joining date must not be in the future.' };
    }
    if (fields.dateOfBirth && input.joiningDate < dateYearsLater(fields.dateOfBirth, 16)) {
      return { error: 'Joining date must be at least 16 years after the date of birth.' };
    }
    fields.joiningDate = input.joiningDate;
  } else if (requireComplete) return { error: 'Enter a joining date.' };

  if (input.aadhaarNumber !== undefined && input.aadhaarNumber !== '') {
    const aadhaar = normaliseAadhaar(input.aadhaarNumber);
    if (!aadhaar) return { error: 'Enter a valid Aadhaar number.' };
    fields.aadhaarNumber = aadhaar;
  } else if (requireComplete) return { error: 'Enter a valid Aadhaar number.' };

  if (input.consent !== undefined && typeof input.consent !== 'boolean') {
    return { error: 'Confirm your details and consent.' };
  }
  if (input.consent !== undefined) fields.consent = input.consent;
  if (requireComplete && input.consent !== true) return { error: 'Confirm your details and consent before submitting.' };
  if (fields.dateOfBirth && fields.joiningDate
    && fields.joiningDate < dateYearsLater(fields.dateOfBirth, 16)) {
    return { error: 'Joining date must be at least 16 years after the date of birth.' };
  }
  return { fields };
}

function encryptionKey() {
  const encoded = process.env.DOCS_ENCRYPTION_KEY;
  if (!encoded) throw Object.assign(new Error('Employee details are unavailable because DOCS_ENCRYPTION_KEY is not configured.'), { code: 'DOCUMENTS_DISABLED', statusCode: 503 });
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) {
    throw Object.assign(new Error('Employee details are unavailable because DOCS_ENCRYPTION_KEY is invalid.'), { code: 'DOCUMENTS_DISABLED', statusCode: 503 });
  }
  return key;
}

function encryptionAvailable() {
  try {
    encryptionKey();
    return true;
  } catch {
    return false;
  }
}

function encryptAadhaar(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

function decryptAadhaar(value) {
  if (!value) return '';
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(value.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(value.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(value.data, 'base64')), decipher.final()]).toString('utf8');
}

function isEmployedOn(employee, ymdIST) {
  return Boolean(employee && (!employee.endDate || ymdIST <= employee.endDate));
}

function deadlineFor(details, hours = Number(process.env.PROFILE_DEADLINE_HOURS) || 72) {
  if (!details?.firstPromptedAt || details.status === 'submitted') return null;
  const duration = Number.isFinite(hours) && hours > 0 ? hours : 72;
  const base = Date.parse(details.firstPromptedAt) + duration * 60 * 60 * 1000;
  const extended = details.extendedUntil ? Date.parse(details.extendedUntil) : 0;
  const effective = Math.max(base, Number.isFinite(extended) ? extended : 0);
  return Number.isFinite(effective) ? new Date(effective).toISOString() : null;
}

module.exports = {
  BLOOD_GROUPS,
  isVerhoeffValid,
  normaliseAadhaar,
  formatAadhaar,
  validDate,
  istDate,
  validateProfileFields,
  encryptAadhaar,
  decryptAadhaar,
  encryptionAvailable,
  isEmployedOn,
  deadlineFor,
};
