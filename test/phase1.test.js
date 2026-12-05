const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const ExcelJS = require('exceljs');
const sharp = require('sharp');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { announcementStatus, activeForEmployee } = require('../announcement-logic.js');
const {
  isVerhoeffValid,
  normaliseAadhaar,
  formatAadhaar,
  validateProfileFields,
  isEmployedOn,
  deadlineFor,
  addDurationExcludingSundays,
} = require('../employee-details-logic.js');
const { formatCountdown } = require('../employee-details-shared.js');
const { inspectEmployeeDocument, inspectEmployeeDocumentUpload } = require('../employee-document-quality.js');
const {
  BIRTHDAY_TOMORROW_HEADS_UP_HOUR_IST,
  birthdayWindow,
  birthdayMatchesDate,
  buildBirthdayLists,
} = require('../birthday-logic.js');

const ROOT = path.join(__dirname, '..');
const PHOTO = 'data:image/jpeg;base64,/9j/2Q==';
const SITE_ONE = { latitude: 23.842863, longitude: 91.276013 };
const OUTSIDE = { latitude: 0, longitude: 0 };

function loadLocationHelpers() {
  const window = {
    YITRAN_DAILY_QUOTES: ['Test quote.'],
    addEventListener() {},
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'ui-enhancements.js'), 'utf8'), {
    window,
    document: { getElementById: () => ({}) },
    console,
  });
  return window.YITRAN_LOCATION_HELPERS;
}

function loadBirthdayHelpers() {
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'birthdays.js'), 'utf8'), { window });
  return window.YITRAN_BIRTHDAY_HELPERS;
}

test('location helpers validate coordinates, shorten addresses, and bound cache', () => {
  const helpers = loadLocationHelpers();
  assert.equal(
    helpers.buildMapsUrl(23.842863, 91.276013),
    'https://www.google.com/maps/search/?api=1&query=23.842863%2C91.276013',
  );
  assert.equal(helpers.buildMapsUrl(NaN, 91.276013), null);
  const rounded = helpers.roundCoordinates(23.842863, 91.276013);
  assert.equal(rounded.latitude, 23.8429);
  assert.equal(rounded.longitude, 91.276);
  assert.equal(helpers.roundCoordinates(91, 181), null);
  assert.equal(helpers.locationCacheKey(23.842863, 91.276013), '23.8429,91.2760');
  assert.equal(helpers.locationCacheKey(91, 181), null);

  assert.equal(
    helpers.shortenNominatimAddress({ address: { neighbourhood: 'Banamalipur', city: 'Agartala' } }),
    'Banamalipur, Agartala',
  );
  assert.equal(helpers.shortenNominatimAddress({ address: { road: 'Central Road' } }), 'Central Road');
  assert.equal(helpers.shortenNominatimAddress({ address: { city: 'Agartala' } }), 'Agartala');
  assert.equal(helpers.shortenNominatimAddress({ address: {} }), '');
  const longAddress = helpers.shortenNominatimAddress({
    address: { neighbourhood: 'A'.repeat(70), city: 'Agartala' },
  });
  assert.ok(Array.from(longAddress).length <= 60);
  assert.ok(longAddress.endsWith('…'));

  const now = 1_000_000_000;
  const cache = {
    expired: { address: 'Old address', savedAt: now - helpers.cacheTtlMs },
    fresh: { address: 'Current address', savedAt: now - 1 },
  };
  assert.equal(helpers.getCachedAddress(cache, 'expired', now), null);
  assert.equal(helpers.getCachedAddress(cache, 'fresh', now), 'Current address');
  let boundedCache = {};
  for (let index = 0; index < 201; index += 1) {
    boundedCache = helpers.setCachedAddress(boundedCache, `key-${index}`, `Address ${index}`, now + index);
  }
  assert.equal(Object.keys(boundedCache).length, 200);
  assert.equal(boundedCache['key-0'], undefined);
  assert.equal(boundedCache['key-200'].address, 'Address 200');
});

test('employee document checker rejects blank, corrupt, and low-resolution images', async () => {
  const readable = await makeReadableDocumentImage();
  assert.deepEqual(await inspectEmployeeDocument(readable, 'image/png'), { valid: true, mime: 'image/png' });
  assert.equal((await inspectEmployeeDocument(makePdf('A valid document'), 'application/pdf')).valid, true);
  assert.equal((await inspectEmployeeDocument(makePdf('UIDAI Aadhaar identification'), 'application/pdf', 'aadhaarCard')).valid, true);
  assert.equal((await inspectEmployeeDocument(makePdf('Employee experience and work history'), 'application/pdf', 'qualification')).code, 'DOCUMENT_TYPE_MISMATCH');
  assert.equal((await inspectEmployeeDocument(makePdf('', { scanned: true }), 'application/pdf')).valid, true);
  assert.equal((await inspectEmployeeDocument(Buffer.from('%PDF-1.4\n%%EOF'), 'application/pdf')).code, 'PDF_EMPTY');
  assert.equal((await inspectEmployeeDocument(Buffer.from('%PDF-1.4'), 'application/pdf')).code, 'PDF_INVALID');
  assert.equal((await inspectEmployeeDocument(Buffer.from('%PDF-1.4\n/JavaScript\n%%EOF'), 'application/pdf')).code, 'PDF_INVALID');

  const redGradient = await makeBlankRedGradient();
  const blankResult = await inspectEmployeeDocument(redGradient, 'image/png');
  assert.equal(blankResult.valid, false);
  assert.equal(blankResult.code, 'IMAGE_BLANK');

  const small = await sharp({ create: { width: 120, height: 100, channels: 3, background: '#ffffff' } }).png().toBuffer();
  assert.equal((await inspectEmployeeDocument(small, 'image/png')).code, 'IMAGE_TOO_SMALL');
  assert.equal((await inspectEmployeeDocument(Buffer.from('not an image'), 'image/jpeg')).code, 'IMAGE_UNREADABLE');
  const imageUpload = await inspectEmployeeDocumentUpload(readable, 'image/png', 'qualification');
  assert.equal(imageUpload.valid, false);
  assert.equal(imageUpload.code, 'DOCUMENT_PDF_REQUIRED');
  assert.match(imageUpload.message, /JPG and PNG uploads are not accepted/i);
});

test('document attendance blocks count 72 hours and pause across IST Sundays', () => {
  const duration = 72 * 60 * 60 * 1000;
  assert.equal(
    addDurationExcludingSundays(new Date('2026-12-04T04:30:00.000Z'), duration).toISOString(),
    '2026-12-08T04:30:00.000Z',
  );
  assert.equal(
    addDurationExcludingSundays(new Date('2026-12-06T04:30:00.000Z'), duration).toISOString(),
    '2026-12-09T18:30:00.000Z',
  );
  assert.equal(
    addDurationExcludingSundays(new Date('2026-12-07T04:30:00.000Z'), duration).toISOString(),
    '2026-12-10T04:30:00.000Z',
  );
});

test('employee detail submission validates Aadhaar format and required document quality without comparing PDF text', () => {
  const source = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const validationFunction = source.match(/function validateProfileForm\(requireComplete = true\) \{[\s\S]*?\n\}/)?.[0];
  const completionFunction = source.match(/function profileCompletionCount\(\) \{[\s\S]*?\n\}/)?.[0];
  const submitStateFunction = source.match(/function updateEmployeeDetailsSubmitState\(\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(validationFunction && completionFunction && submitStateFunction);
  const aadhaar = validAadhaar();
  const values = {
    dateOfBirth: '2000-01-01',
    bloodGroup: 'B+',
    joiningDate: '2020-01-01',
    aadhaarNumber: formatAadhaar(aadhaar),
    consent: true,
  };
  const elements = {
    '#submitEmployeeDetails': { disabled: true },
    '#employeeDetailsSubmitStatus': {
      hidden: true,
      textContent: '',
      classList: { toggle() {} },
    },
  };
  const context = {
    $: (selector) => elements[selector],
    profileFormValues: () => values,
    profileAgeOn: () => 26,
    profileTodayIST: () => currentKolkataDate(),
    EmployeeDetailsShared: { isValidAadhaar: (value) => isVerhoeffValid(String(value).replace(/\D/g, '')) },
    PROFILE_DOCUMENT_LABELS: {
      aadhaarCard: 'Aadhaar card',
      qualification: 'Latest qualification',
      resume: 'Resume',
    },
    employeeDetailsData: {
      status: 'draft',
      documents: ['aadhaarCard', 'qualification', 'resume']
        .map((kind) => ({ kind, name: `${kind}.pdf`, qualityIssue: null })),
    },
  };
  vm.createContext(context);
  vm.runInContext(`${validationFunction}\n${completionFunction}\n${submitStateFunction}\nglobalThis.testValidate = validateProfileForm; globalThis.testCompletionCount = profileCompletionCount; globalThis.testUpdateSubmit = updateEmployeeDetailsSubmitState;`, context);
  assert.equal(context.testValidate(true), '');
  assert.equal(context.testCompletionCount(), 8);
  context.testUpdateSubmit();
  assert.equal(elements['#submitEmployeeDetails'].disabled, false);

  values.aadhaarNumber = formatAadhaar(validAadhaar('34567890123'));
  assert.equal(context.testValidate(true), '');
  assert.equal(context.testCompletionCount(), 8);

  values.aadhaarNumber = formatAadhaar(aadhaar);
  context.employeeDetailsData.documents[1].qualityIssue = { reason: 'PDF_INVALID' };
  assert.match(context.testValidate(true), /latest qualification/i);
  assert.equal(context.testCompletionCount(), 7);
  context.testUpdateSubmit();
  assert.equal(elements['#submitEmployeeDetails'].disabled, true);
});

test('workspace rerenders preserve unsaved employee detail values without rescheduling verification', () => {
  const source = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const valuesFunction = source.match(/function profileFormValues\(\) \{[\s\S]*?\n\}/)?.[0];
  const unsavedFunction = source.match(/function employeeDetailsFormHasUnsavedChanges\(\) \{[\s\S]*?\n\}/)?.[0];
  const restoreFunction = source.match(/function restoreEmployeeDetailsFormValues\(values\) \{[\s\S]*?\n\}/)?.[0];
  const renderFunction = source.match(/function render\(\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(valuesFunction);
  assert.ok(unsavedFunction);
  assert.ok(restoreFunction);
  assert.ok(renderFunction);
  const elements = {
    '#employeeDateOfBirth': { value: '2000-01-02' },
    '#employeeBloodGroup': { value: 'B+' },
    '#employeeJoiningDate': { value: '2020-03-04' },
    '#employeeAadhaarNumber': { value: '2345 6789 0123' },
    '#employeeDetailsConsent': { checked: true },
  };
  let stateRefreshes = 0;
  const savedFields = {
    dateOfBirth: '2001-02-03',
    bloodGroup: 'A+',
    joiningDate: '2021-04-05',
    aadhaarNumber: '111122223333',
    consent: false,
  };
  const context = {
    $: (selector) => elements[selector],
    EmployeeDetailsShared: { formatAadhaar },
    employeeDetailsData: { status: 'draft', fields: savedFields },
    currentUser: { role: 'employee' },
    renderAccount: () => {},
    renderStats: () => {},
    renderTodayTable: () => {},
    renderAllRecords: () => {},
    renderEmployeeTable: () => {},
    renderProfile: () => {},
    renderEmployeeDetailsForm: () => {
      elements['#employeeDateOfBirth'].value = savedFields.dateOfBirth;
      elements['#employeeBloodGroup'].value = savedFields.bloodGroup;
      elements['#employeeJoiningDate'].value = savedFields.joiningDate;
      elements['#employeeAadhaarNumber'].value = formatAadhaar(savedFields.aadhaarNumber);
      elements['#employeeDetailsConsent'].checked = savedFields.consent;
    },
    renderCalendar: () => {},
    renderEvents: () => {},
    renderHolidayList: () => {},
    renderPasswordResetRequests: () => {},
    updateAttendanceControls: () => {},
    updateEmployeeDetailsInputState: () => { stateRefreshes += 1; },
  };
  vm.createContext(context);
  vm.runInContext(`${valuesFunction}\n${unsavedFunction}\n${restoreFunction}\n${renderFunction}\nglobalThis.testRender = render;`, context);
  context.testRender();
  assert.equal(elements['#employeeDateOfBirth'].value, '2000-01-02');
  assert.equal(elements['#employeeBloodGroup'].value, 'B+');
  assert.equal(elements['#employeeJoiningDate'].value, '2020-03-04');
  assert.equal(elements['#employeeAadhaarNumber'].value, formatAadhaar('234567890123'));
  assert.equal(elements['#employeeDetailsConsent'].checked, true);
  assert.equal(stateRefreshes, 1);
});

test('busy form state identifies uploads and restores the submit control', async () => {
  const source = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const busyFunction = source.match(/async function withFormBusy\(form, button, busyText, action\) \{[\s\S]*?\n\}/)?.[0];
  const uploadFunction = source.match(/function setUploadBusy\(button, busy\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(busyFunction);
  assert.ok(uploadFunction);
  const classes = new Set();
  const attributes = new Map();
  const button = {
    textContent: 'Save',
    disabled: false,
    classList: { toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); } },
    setAttribute(name, value) { attributes.set(name, value); },
    removeAttribute(name) { attributes.delete(name); },
  };
  const formAttributes = new Map();
  const form = {
    dataset: {},
    querySelectorAll(selector) {
      return selector === 'button' ? [button] : [{ files: [{}] }];
    },
    setAttribute(name, value) { formAttributes.set(name, value); },
    removeAttribute(name) { formAttributes.delete(name); },
  };
  const context = {};
  vm.createContext(context);
  vm.runInContext(`${uploadFunction}\n${busyFunction}\nglobalThis.testBusy = withFormBusy;`, context);
  await context.testBusy(form, button, 'Saving…', async () => {
    assert.equal(button.textContent, 'Uploading…');
    assert.equal(button.disabled, true);
    assert.equal(attributes.get('aria-busy'), 'true');
    assert.equal(formAttributes.get('aria-busy'), 'true');
    assert.equal(classes.has('is-loading'), true);
  });
  assert.equal(button.textContent, 'Save');
  assert.equal(button.disabled, false);
  assert.equal(attributes.has('aria-busy'), false);
  assert.equal(formAttributes.has('aria-busy'), false);
  assert.equal(classes.has('is-loading'), false);
});

test('profile photo validation accepts JPG and PNG while employee documents require PDF bytes', async () => {
  const source = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const pictureFunction = source.match(/async function loadProfilePictureImage\(file\) \{[\s\S]*?\n\}/)?.[0];
  const documentFunction = source.match(/async function normalizeProfileDocument\(file\) \{[\s\S]*?\n\}/)?.[0];
  const imageSignatureFunction = source.match(/async function isRecognizedImageDocument\(file\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(pictureFunction);
  assert.ok(documentFunction);
  assert.ok(imageSignatureFunction);

  class FakeFile {
    constructor(type, size = 100, content = '%PDF-1.4\nvalid\n%%EOF') {
      this.type = type;
      this.size = size;
      this.content = content;
    }

    slice() {
      return { arrayBuffer: async () => Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d]).buffer };
    }

    text() {
      return Promise.resolve(this.content);
    }
  }
  class FakeImage {
    naturalWidth = 640;
    naturalHeight = 480;
    async decode() {}
    set src(value) { this.source = value; }
  }
  const context = {
    File: FakeFile,
    Image: FakeImage,
    readProfilePictureSource: async () => 'data:image/jpeg;base64,photo',
  };
  vm.createContext(context);
  vm.runInContext(`${pictureFunction}\n${documentFunction}\n${imageSignatureFunction}\nglobalThis.testLoadPicture = loadProfilePictureImage;\nglobalThis.testNormalizeDocument = normalizeProfileDocument;\nglobalThis.testImageSignature = isRecognizedImageDocument;`, context);

  assert.equal((await context.testLoadPicture(new FakeFile('image/jpeg'))).naturalWidth, 640);
  assert.equal((await context.testLoadPicture(new FakeFile('image/png'))).naturalWidth, 640);
  await assert.rejects(context.testLoadPicture(new FakeFile('image/webp')), /Choose a JPG, JPEG, or PNG image/);
  const validPdf = new FakeFile('application/pdf');
  assert.equal(await context.testNormalizeDocument(validPdf), validPdf);
  const invalidPdf = new FakeFile('application/pdf', 100, '\u0089PNG\r\n');
  await assert.rejects(context.testNormalizeDocument(invalidPdf), /Only valid PDF documents are allowed/);
  const activePdf = new FakeFile('application/pdf', 100, '%PDF-1.4\n/Launch\n%%EOF');
  await assert.rejects(context.testNormalizeDocument(activePdf), /unsupported active content/);
  const jpegFile = { slice: () => ({ arrayBuffer: async () => Uint8Array.from([0xff, 0xd8, 0xff, 0]).buffer }) };
  const pngFile = { slice: () => ({ arrayBuffer: async () => Uint8Array.from([0x89, 0x50, 0x4e, 0x47]).buffer }) };
  const pdfFile = { slice: () => ({ arrayBuffer: async () => Uint8Array.from([0x25, 0x50, 0x44, 0x46]).buffer }) };
  assert.equal(await context.testImageSignature(jpegFile), true);
  assert.equal(await context.testImageSignature(pngFile), true);
  assert.equal(await context.testImageSignature(pdfFile), false);
});

test('birthday client helpers preserve multi-person lists and choose one dated greeting deterministically', () => {
  const helpers = loadBirthdayHelpers();
  assert.equal(helpers.firstName('  Asha   Devi '), 'Asha');
  assert.equal(helpers.firstName(''), '');
  assert.equal(helpers.remainingCount(8), 5);
  assert.equal(helpers.remainingCount(2), 0);
  const people = [
    { name: 'Asha', employeeId: 'EMP-01' },
    { name: 'Ravi', employeeId: 'EMP-02' },
    { name: 'Mina', employeeId: 'EMP-03', isMe: true },
    { name: 'Dev', employeeId: 'EMP-04' },
  ];
  assert.equal(helpers.findOwnBirthday(people), people[2]);
  assert.equal(helpers.findOwnBirthday([{ name: 'Asha' }]), null);
  assert.equal(helpers.remainingCount(people.length), 1);
  assert.equal(helpers.birthdayMessageCount, 15);
  assert.equal(
    helpers.birthdayMessageFor('EMP-03', '2026-12-03'),
    helpers.birthdayMessageFor('EMP-03', '2026-12-03'),
  );
  assert.doesNotMatch(helpers.birthdayMessageFor('EMP-03', '2026-12-03'), /\bage\b|\byears?\s+old\b/i);
  assert.match(helpers.greetingKey('2026-12-03'), /2026-12-03$/);
  assert.notEqual(helpers.greetingKey('2026-12-03'), helpers.greetingKey('2026-12-04'));
  assert.equal(
    helpers.seenKey('today', '2026-12-03', 'EMP-01'),
    'daymark-birthday-seen:EMP-01:today:2026-12-03',
  );
  assert.notEqual(
    helpers.seenKey('today', '2026-12-03', 'EMP-01'),
    helpers.seenKey('today', '2026-12-04', 'EMP-01'),
  );
  assert.notEqual(
    helpers.seenKey('today', '2026-12-03', 'EMP-01'),
    helpers.seenKey('tomorrow', '2026-12-03', 'EMP-01'),
  );
});

test('birthday date helpers use IST, handle year boundaries, and include legacy-hidden employees', () => {
  assert.equal(BIRTHDAY_TOMORROW_HEADS_UP_HOUR_IST, 12);
  assert.deepEqual(birthdayWindow(new Date('2026-12-03T06:29:59.999Z')), {
    today: '2026-12-03',
    tomorrow: null,
  });
  assert.deepEqual(birthdayWindow(new Date('2026-12-03T06:30:00.000Z')), {
    today: '2026-12-03',
    tomorrow: '2026-12-04',
  });
  assert.deepEqual(birthdayWindow(new Date('2026-12-31T06:30:00.000Z')), {
    today: '2026-12-31',
    tomorrow: '2027-01-01',
  });
  assert.deepEqual(birthdayWindow(new Date('2026-12-31T18:29:59.999Z')), {
    today: '2026-12-31',
    tomorrow: '2027-01-01',
  });
  assert.deepEqual(birthdayWindow(new Date('2026-12-31T18:30:00.000Z')), {
    today: '2027-01-01',
    tomorrow: null,
  });
  assert.deepEqual(birthdayWindow(new Date('2026-12-31T23:59:59.000Z')), {
    today: '2027-01-01',
    tomorrow: null,
  });
  assert.deepEqual(birthdayWindow(new Date('2027-01-01T00:00:00.000Z')), {
    today: '2027-01-01',
    tomorrow: null,
  });
  assert.equal(birthdayMatchesDate('1980-01-01', '2027-01-01'), true);
  assert.equal(birthdayMatchesDate('2000-02-29', '2025-02-28'), true);
  assert.equal(birthdayMatchesDate('2000-02-29', '2025-03-01'), false);
  assert.equal(birthdayMatchesDate('2000-02-29', '2024-02-29'), true);
  assert.equal(birthdayMatchesDate('1990-02-31', '2026-02-28'), false);

  const employees = [
    { id: 'ME', role: 'employee', active: true, name: 'Current Employee', designation: 'Engineer', birthdayVisible: false, profilePicture: 'data:image/png;base64,me-picture' },
    { id: 'VISIBLE', role: 'employee', active: true, name: 'Visible Colleague', designation: 'Analyst' },
    { id: 'HIDDEN', role: 'employee', active: true, name: 'Private Colleague', birthdayVisible: false, profilePicture: 'data:image/png;base64,colleague-picture' },
  ];
  const employeeDetails = Object.fromEntries(employees.map((employee) => [
    employee.id,
    { status: 'submitted', dateOfBirth: '1990-12-03' },
  ]));
  const lists = buildBirthdayLists({
    employees,
    employeeDetails,
    requesterId: 'ME',
    now: new Date('2026-12-03T06:30:00.000Z'),
  });
  assert.deepEqual(lists.today.map((item) => item.employeeId), ['ME', 'HIDDEN', 'VISIBLE']);
  assert.equal(lists.today.find((item) => item.employeeId === 'ME').isMe, true);
  assert.equal(lists.today.find((item) => item.employeeId === 'ME').profilePicture, employees[0].profilePicture);
  assert.equal(lists.today.find((item) => item.employeeId === 'HIDDEN').profilePicture, employees[2].profilePicture);
  assert.deepEqual(Object.keys(lists.today[0]).sort(), ['designation', 'employeeId', 'isMe', 'name', 'profilePicture']);
  const tomorrowLists = buildBirthdayLists({
    employees: [
      { id: 'ME-TOMORROW', role: 'employee', active: true, name: 'Me Tomorrow' },
      { id: 'COLLEAGUE-TOMORROW', role: 'employee', active: true, name: 'Colleague Tomorrow' },
    ],
    employeeDetails: {
      'ME-TOMORROW': { status: 'submitted', dateOfBirth: '1990-12-04' },
      'COLLEAGUE-TOMORROW': { status: 'submitted', dateOfBirth: '1990-12-04' },
    },
    requesterId: 'ME-TOMORROW',
    now: new Date('2026-12-03T06:30:01.000Z'),
  });
  assert.deepEqual(tomorrowLists.tomorrow.map((item) => item.employeeId), ['COLLEAGUE-TOMORROW']);
});

test('birthday API shares eligible employees and profile pictures across roles without exposing birth dates', async (t) => {
  const now = new Date();
  const today = birthdayWindow(now).today;
  const [year, month, day] = today.split('-');
  const tomorrowDate = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day) + 1));
  const tomorrow = `${tomorrowDate.getUTCFullYear()}-${String(tomorrowDate.getUTCMonth() + 1).padStart(2, '0')}-${String(tomorrowDate.getUTCDate()).padStart(2, '0')}`;
  const birthdayFor = (date) => `${date.slice(5) === '02-29' ? '2000' : String(Number(date.slice(0, 4)) - 30)}-${date.slice(5)}`;
  const salt = '0123456789abcdef0123456789abcdef';
  const password = 'birthday-test-password';
  const passwordHash = crypto.scryptSync(password, salt, 64).toString('hex');
  const account = (id, name, role = 'employee', overrides = {}) => ({
    id,
    name,
    role,
    active: true,
    employmentStatus: 'Active',
    phone: '+911234567890',
    email: `${id.toLowerCase()}@example.test`,
    designation: 'Engineer',
    salt,
    passwordHash,
    ...overrides,
  });
  const admin = account('ADMIN-1', 'Birthday Admin', 'admin', { username: 'birthdayadmin' });
  const me = account('EMP-ME', 'Asha Example', 'employee', {
    birthdayVisible: true,
    profilePicture: 'data:image/png;base64,admin-only-picture',
  });
  const observer = account('EMP-OBSERVER', 'Other Employee');
  const visibleOldAccount = account('EMP-OLD', 'Visible Colleague', 'employee', {
    profilePicture: 'data:image/png;base64,colleague-picture',
  });
  delete visibleOldAccount.birthdayVisible;
  const legacyHiddenEmployee = account('EMP-PRIVATE', 'Private Colleague', 'employee', {
    birthdayVisible: false,
    profilePicture: 'data:image/png;base64,legacy-hidden-picture',
  });
  const tomorrowEmployee = account('EMP-TOMORROW', 'Tomorrow Employee');
  delete tomorrowEmployee.birthdayVisible;
  const noDob = account('EMP-NO-DOB', 'No Birthday Data');
  const invalidDob = account('EMP-INVALID-DOB', 'Invalid Birthday Data');
  const inactive = account('EMP-INACTIVE', 'Inactive Employee', 'employee', { active: false });
  const ended = account('EMP-ENDED', 'Ended Employee', 'employee', { endDate: '2000-01-01' });
  const users = [admin, me, observer, visibleOldAccount, legacyHiddenEmployee, tomorrowEmployee, noDob, invalidDob, inactive, ended];
  const employeeDetails = {
    'EMP-ME': { status: 'submitted', version: 7, dateOfBirth: birthdayFor(today) },
    'EMP-OBSERVER': { status: 'draft', dateOfBirth: birthdayFor(today) },
    'EMP-OLD': { status: 'submitted', dateOfBirth: birthdayFor(today) },
    'EMP-PRIVATE': { status: 'submitted', dateOfBirth: birthdayFor(today) },
    'EMP-TOMORROW': { status: 'submitted', dateOfBirth: birthdayFor(tomorrow) },
    'EMP-NO-DOB': { status: 'submitted' },
    'EMP-INVALID-DOB': { status: 'submitted', dateOfBirth: '1990-02-31' },
    'EMP-INACTIVE': { status: 'submitted', dateOfBirth: birthdayFor(today) },
    'EMP-ENDED': { status: 'submitted', dateOfBirth: birthdayFor(today) },
  };
  await withServer(t, async (app, dataDirectory) => {
    const login = async (id, role) => {
      const result = await app.request('/api/login', {
        method: 'POST',
        body: { username: id, password, role },
      });
      assert.equal(result.status, 200);
      return result.cookie;
    };
    const adminCookie = await login(admin.username, 'admin');
    const meCookie = await login(me.id, 'employee');
    const observerCookie = await login(observer.id, 'employee');
    const tomorrowCookie = await login(tomorrowEmployee.id, 'employee');
    const getBirthdays = async (cookie) => {
      const response = await app.requestRaw('/api/birthdays', { cookie });
      return { status: response.status, headers: response.headers, payload: JSON.parse(response.body.toString()) };
    };

    assert.equal((await app.request('/api/birthdays')).status, 401);
    const own = await getBirthdays(meCookie);
    assert.equal(own.status, 200);
    assert.equal(own.headers.get('cache-control'), 'private, max-age=60');
    assert.equal(own.payload.today.find((item) => item.employeeId === me.id).isMe, true);
    assert.ok(own.payload.today.some((item) => item.employeeId === visibleOldAccount.id));
    assert.ok(own.payload.today.some((item) => item.employeeId === legacyHiddenEmployee.id));
    assert.equal(own.payload.today.find((item) => item.employeeId === me.id).profilePicture, me.profilePicture);
    assert.equal(own.payload.today.find((item) => item.employeeId === visibleOldAccount.id).profilePicture, visibleOldAccount.profilePicture);
    assert.equal(own.payload.today.find((item) => item.employeeId === legacyHiddenEmployee.id).profilePicture, legacyHiddenEmployee.profilePicture);
    assert.equal(own.payload.today.some((item) => item.employeeId === inactive.id), false);
    assert.equal(own.payload.today.some((item) => item.employeeId === ended.id), false);
    assert.equal(own.payload.today.some((item) => item.employeeId === observer.id), false);
    assert.equal(own.payload.today.some((item) => item.employeeId === noDob.id), false);
    assert.equal(own.payload.today.some((item) => item.employeeId === invalidDob.id), false);
    assert.equal(own.payload.tomorrow.some((item) => item.employeeId === me.id), false);
    if (birthdayWindow(new Date()).tomorrow) {
      assert.ok(own.payload.tomorrow.some((item) => item.employeeId === tomorrowEmployee.id));
    }
    assert.deepEqual(Object.keys(own.payload).sort(), ['today', 'tomorrow']);
    for (const item of [...own.payload.today, ...own.payload.tomorrow]) {
      assert.equal(Object.hasOwn(item, 'dateOfBirth'), false);
      const expectedKeys = ['designation', 'employeeId', 'name'];
      if (item.isMe) expectedKeys.push('isMe');
      if (item.profilePicture) expectedKeys.push('profilePicture');
      assert.deepEqual(Object.keys(item).sort(), expectedKeys.sort());
    }
    const ownText = JSON.stringify(own.payload);
    for (const secret of [passwordHash, birthdayFor(today), '+911234567890', `${me.id.toLowerCase()}@example.test`]) {
      assert.equal(ownText.includes(secret), false);
    }
    assert.doesNotMatch(ownText, /\b(?:19|20)\d{2}\b/);

    const observerView = await getBirthdays(observerCookie);
    assert.ok(observerView.payload.today.some((item) => item.employeeId === visibleOldAccount.id));
    assert.ok(observerView.payload.today.some((item) => item.employeeId === me.id));
    const tomorrowView = await getBirthdays(tomorrowCookie);
    assert.equal(tomorrowView.payload.tomorrow.some((item) => item.employeeId === tomorrowEmployee.id), false);

    const adminView = await getBirthdays(adminCookie);
    const adminMe = adminView.payload.today.find((item) => item.employeeId === me.id);
    assert.equal(adminMe.profilePicture, me.profilePicture);
    assert.equal(adminView.payload.today.find((item) => item.employeeId === visibleOldAccount.id).profilePicture, visibleOldAccount.profilePicture);

    const removedOptOut = await app.request('/api/profile/birthday-visibility', {
      method: 'PATCH',
      cookie: meCookie,
      body: { birthdayVisible: false },
    });
    assert.equal(removedOptOut.status, 404);
    assert.ok((await getBirthdays(meCookie)).payload.today.some((item) => item.employeeId === me.id));
    assert.ok((await getBirthdays(observerCookie)).payload.today.some((item) => item.employeeId === me.id));
    assert.ok((await getBirthdays(adminCookie)).payload.today.some((item) => item.employeeId === me.id));
    const profileAfter = await app.request('/api/profile/details', { cookie: meCookie });
    assert.equal(profileAfter.payload.status, 'submitted');
    assert.equal(profileAfter.payload.version, 7);
    const savedState = JSON.parse(fs.readFileSync(path.join(dataDirectory, 'attendance.json'), 'utf8'));
    assert.equal(savedState.users.find((user) => user.id === legacyHiddenEmployee.id).birthdayVisible, false);
  }, {
    users,
    records: [],
    employeeDetails,
    profileEnforcement: 'off',
  });
});

test('employee attendance history offers a map action without printing coordinates', () => {
  const appSource = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const start = appSource.indexOf('function historyPunchCard(');
  const end = appSource.indexOf('\nfunction fieldActivityShortLabel(', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const historyPunchCard = appSource.slice(start, end);

  assert.match(historyPunchCard, /employee-history-map-link/);
  assert.match(historyPunchCard, /Open in Maps/);
  assert.match(historyPunchCard, /Location not recorded/);
  assert.doesNotMatch(historyPunchCard, /Coordinates|punch\.(?:latitude|longitude)\.toFixed/);
});

test('Overview quotes include authors, never personalize text, and rotate only on fresh sign-in', () => {
  const listeners = new Map();
  const saved = new Map();
  const quoteText = { textContent: '' };
  const quoteAuthor = { textContent: '', hidden: true };
  const quoteElement = { hidden: true };
  const deterministicMath = Object.create(Math);
  deterministicMath.random = () => 0.5;
  const window = {
    localStorage: {
      getItem: (key) => saved.get(key) ?? null,
      setItem: (key, value) => saved.set(key, value),
    },
    addEventListener: (name, listener) => listeners.set(name, listener),
  };
  const context = {
    window,
    document: {
      getElementById: (id) => ({
        dailyQuote: quoteElement,
        dailyQuoteText: quoteText,
        dailyQuoteAuthor: quoteAuthor,
      }[id] || null),
    },
    console,
    Math: deterministicMath,
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'daily-quotes.js'), 'utf8'), context);
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'ui-enhancements.js'), 'utf8'), context);

  const quotes = window.YITRAN_DAILY_QUOTES;
  assert.equal(quotes.length, 174);
  assert.equal(new Set(quotes.map((quote) => quote.quote)).size, quotes.length);
  assert.ok(quotes.every((quote) => quote.author && quote.quote));
  const onWorkspaceOpened = listeners.get('yitran:workspace-opened');
  onWorkspaceOpened({ detail: { employeeId: 'EMP-1', name: 'Asha Rao', role: 'employee', freshLogin: true } });
  const firstLoginQuote = quoteText.textContent;
  const firstLoginEntry = quotes.find((quote) => quote.quote === firstLoginQuote);
  assert.ok(firstLoginEntry);
  assert.equal(quoteAuthor.textContent, `— ${firstLoginEntry.author}`);
  assert.doesNotMatch(firstLoginQuote, /^Asha,/);
  assert.doesNotMatch(firstLoginQuote, /Yitran ERP/);
  assert.equal(quoteElement.hidden, false);

  onWorkspaceOpened({ detail: { employeeId: 'EMP-1', name: 'Asha Rao', role: 'employee', freshLogin: false } });
  assert.equal(quoteText.textContent, firstLoginQuote);
  onWorkspaceOpened({ detail: { employeeId: 'EMP-1', name: 'Asha Rao', role: 'employee', freshLogin: true } });
  assert.notEqual(quoteText.textContent, firstLoginQuote);
  assert.equal(quoteAuthor.hidden, false);

  onWorkspaceOpened({ detail: { employeeId: 'EMP-2', name: 'Ravi Sen', role: 'employee', freshLogin: false } });
  assert.ok(quotes.some((quote) => quote.quote === quoteText.textContent && quote.author === quoteAuthor.textContent.slice(2)));
  assert.doesNotMatch(quoteText.textContent, /^Ravi,/);
});

test('captured selfie preview is not flipped a second time after capture', () => {
  const styles = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');
  const videoRule = styles.match(/^\s*\.camera-frame video\s*\{([^}]*)\}/m);
  const sharedRule = styles.match(/\.camera-frame video,\s*\.camera-frame img\s*\{([^}]*)\}/);
  const imageRule = styles.match(/^\s*\.camera-frame img\s*\{([^}]*)\}/m);

  assert.ok(videoRule);
  assert.ok(sharedRule);
  assert.match(videoRule[1], /transform:\s*scaleX\(-1\)/);
  assert.doesNotMatch(sharedRule[1], /transform/);
  assert.equal(imageRule, null);
});

async function unusedPort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())));
  return port;
}

async function launchServer(dataDirectory) {
  const port = await unusedPort();
  const env = {
    ...process.env,
    PORT: String(port),
    DAYMARK_DATA_DIR: dataDirectory,
  };
  delete env.DATABASE_URL;
  delete env.RENDER;
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk) => { output += chunk.toString(); });
  const baseUrl = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 240; attempt += 1) {
    if (child.exitCode !== null) break;
    try {
      const response = await fetch(`${baseUrl}/api/config`);
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {}
    await delay(50);
  }
  if (!ready) {
    child.kill();
    throw new Error(`Server did not start. Output: ${output}`);
  }

  return {
    baseUrl,
    child,
    async request(route, { method = 'GET', body, cookie } = {}) {
      const headers = {};
      if (cookie) headers.Cookie = cookie;
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const response = await fetch(`${baseUrl}${route}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const payload = await response.json();
      const setCookie = response.headers.get('set-cookie');
      return {
        status: response.status,
        payload,
        cookie: setCookie ? setCookie.split(';', 1)[0] : null,
      };
    },
    async requestRaw(route, { method = 'GET', body, cookie, headers = {} } = {}) {
      const requestHeaders = { ...headers };
      if (cookie) requestHeaders.Cookie = cookie;
      const response = await fetch(`${baseUrl}${route}`, { method, headers: requestHeaders, body });
      return {
        status: response.status,
        body: Buffer.from(await response.arrayBuffer()),
        headers: response.headers,
      };
    },
    async stop() {
      if (child.exitCode === null) {
        child.kill();
        await Promise.race([
          new Promise((resolve) => child.once('exit', resolve)),
          delay(3000),
        ]);
      }
    },
  };
}

async function withServer(t, run, initialState, serverOptions) {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'daymark-phase1-'));
  if (initialState) {
    fs.writeFileSync(path.join(dataDirectory, 'attendance.json'), JSON.stringify(initialState));
  }
  if (typeof serverOptions?.prepareData === 'function') await serverOptions.prepareData(dataDirectory);
  let app;
  t.after(async () => {
    if (app) await app.stop();
    fs.rmSync(dataDirectory, { recursive: true, force: true });
  });
  app = await launchServer(dataDirectory, serverOptions);
  await run(app, dataDirectory);
}

async function createAdmin(app) {
  const result = await app.request('/api/setup', {
    method: 'POST',
    body: { name: 'Phase Admin', username: 'phaseadmin', password: 'admin-password-123' },
  });
  assert.equal(result.status, 201);
  return result.cookie;
}

async function createEmployee(app, adminCookie, id = 'EMP-001') {
  const { id: employeeId } = (await app.request('/api/employees/next-id', { cookie: adminCookie })).payload;
  const created = await app.request('/api/employees', {
    method: 'POST',
    cookie: adminCookie,
    body: {
      employeeId,
      name: `Employee ${id}`,
      phone: '+91 98765 43210',
      email: `employee-${id.toLowerCase()}@example.test`,
      address: 'Test address, Agartala',
    },
  });
  assert.equal(created.status, 201);
  const login = await app.request('/api/login', {
    method: 'POST',
    body: { username: created.payload.employee.id, password: created.payload.initialPassword, role: 'employee' },
  });
  assert.equal(login.status, 200);
  const passwordChange = await app.request('/api/password/change', {
    method: 'POST',
    cookie: login.cookie,
    body: { currentPassword: created.payload.initialPassword, newPassword: 'employee-password-123' },
  });
  assert.equal(passwordChange.status, 200);
  return login.cookie;
}

function attendanceBody(action, position = SITE_ONE, extra = {}) {
  return {
    action,
    photo: PHOTO,
    latitude: position.latitude,
    longitude: position.longitude,
    accuracy: 10,
    ...extra,
  };
}

function rosterUpload(filename, contents) {
  return { filename, content: Buffer.from(contents).toString('base64') };
}

function currentKolkataDate() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const get = (type) => parts.find((part) => part.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function validAadhaar(prefix = '23456789012') {
  for (let digit = 0; digit < 10; digit += 1) {
    const candidate = `${prefix}${digit}`;
    if (isVerhoeffValid(candidate)) return candidate;
  }
  throw new Error('Could not generate test Aadhaar checksum.');
}

function makePdf(text, { scanned = false } = {}) {
  const content = scanned
    ? '/Im0 Do\n'
    : `BT /F1 12 Tf 12 24 Td (${String(text).replace(/[\\()]/g, '\\$&')}) Tj ET\n`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources ${scanned
      ? '<< /XObject << /Im0 6 0 R >> >>'
      : '<< /Font << /F1 4 0 R >> >>'} /Contents 5 0 R >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}endstream`,
  ];
  if (scanned) {
    objects.push('<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length 3 >>\nstream\n\u0000\u0000\u0000\nendstream');
  }
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  offsets.slice(1).forEach((offset) => {
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

function isKolkataDayOff(dateString, holidays) {
  const date = new Date(`${dateString}T12:00:00+05:30`);
  const weekday = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
  }).format(date);
  return weekday === 'Sun' || holidays.some((holiday) => holiday.date === dateString);
}

function profilePicture(width = 1, height = 1) {
  const bytes = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
  ]);
  return `data:image/jpeg;base64,${bytes.toString('base64')}`;
}

function authenticatedEmployee(id, password) {
  const salt = '0123456789abcdef0123456789abcdef';
  return {
    id,
    name: 'Quality Check Employee',
    role: 'employee',
    active: true,
    employmentStatus: 'Active',
    designation: 'Engineer',
    salt,
    passwordHash: crypto.scryptSync(password, salt, 64).toString('hex'),
    mustChangePassword: false,
  };
}

async function makeReadableDocumentImage(width = 640, height = 480) {
  const pixels = Buffer.alloc(width * height * 3, 255);
  const paint = (x, y, value) => {
    const offset = (y * width + x) * 3;
    pixels[offset] = value;
    pixels[offset + 1] = value;
    pixels[offset + 2] = value;
  };
  for (let x = 20; x < width - 20; x += 1) {
    for (let thickness = 0; thickness < 3; thickness += 1) {
      paint(x, 20 + thickness, 25);
      paint(x, height - 21 - thickness, 25);
    }
  }
  for (let y = 20; y < height - 20; y += 1) {
    for (let thickness = 0; thickness < 3; thickness += 1) {
      paint(20 + thickness, y, 25);
      paint(width - 21 - thickness, y, 25);
    }
  }
  for (let row = 0; row < 9; row += 1) {
    const y = 65 + row * 38;
    const lineLength = width - 100 - ((row * 73) % 180);
    for (let x = 45; x < Math.min(width - 30, 45 + lineLength); x += 1) {
      for (let thickness = 0; thickness < (row % 3) + 2; thickness += 1) paint(x, y + thickness, 35);
    }
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

async function makeBlankRedGradient(width = 640, height = 480) {
  const pixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    const red = 255 - Math.round((y / (height - 1)) * 80);
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 3;
      pixels[offset] = red;
      pixels[offset + 1] = Math.round(red * 0.02);
      pixels[offset + 2] = Math.round(red * 0.02);
    }
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

test('startup migration seeds once, assigns legacy record ids, preserves punches, and keeps deactivated seeds', async (t) => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'daymark-phase1-migration-'));
  let app;
  t.after(async () => {
    if (app) await app.stop();
    fs.rmSync(dataDirectory, { recursive: true, force: true });
  });

  app = await launchServer(dataDirectory);
  let result = await app.request('/api/admin/locations');
  assert.equal(result.status, 401);
  const freshConfig = await app.request('/api/config');
  assert.equal(Object.hasOwn(freshConfig.payload, 'locations'), false);
  await app.stop();

  const freshState = JSON.parse(fs.readFileSync(path.join(dataDirectory, 'attendance.json'), 'utf8'));
  assert.deepEqual(freshState.locations.map((location) => location.id), ['attendance-site-1', 'attendance-site-2']);
  const freshMigrationCount = freshState.auditLog.filter((entry) => entry.action === 'system.migrate_locations').length;
  assert.equal(freshMigrationCount, 1);

  app = await launchServer(dataDirectory);
  const seededAgain = await app.request('/api/admin/locations');
  assert.equal(seededAgain.status, 401);
  await app.stop();
  const restartedState = JSON.parse(fs.readFileSync(path.join(dataDirectory, 'attendance.json'), 'utf8'));
  assert.equal(restartedState.locations.length, 2);
  assert.equal(restartedState.auditLog.filter((entry) => entry.action === 'system.migrate_locations').length, 1);

  const oldPunch = {
    time: '09:00:00 am',
    iso: '2026-01-02T03:30:00.000Z',
    photo: PHOTO,
    locationId: 'attendance-site-1',
    locationName: 'Attendance site 1',
    distanceMeters: 12,
  };
  const oldState = {
    users: [],
    records: [{
      employeeId: 'OLD-001',
      employeeName: 'Legacy Employee',
      date: '2026-01-02',
      status: 'On time',
      checkIn: oldPunch,
      checkOut: null,
    }],
  };
  fs.writeFileSync(path.join(dataDirectory, 'attendance.json'), JSON.stringify(oldState));
  app = await launchServer(dataDirectory);
  const stateAfterMigration = JSON.parse(fs.readFileSync(path.join(dataDirectory, 'attendance.json'), 'utf8'));
  assert.ok(stateAfterMigration.records[0].id);
  assert.deepEqual(stateAfterMigration.records[0].checkIn, oldPunch);
  assert.equal(stateAfterMigration.locations.length, 2);
  assert.equal(stateAfterMigration.auditLog.filter((entry) => entry.action === 'system.migrate_locations').length, 1);

  const adminCookie = await createAdmin(app);
  const pending = await app.request('/api/admin/attendance/pending', { cookie: adminCookie });

  assert.equal(pending.payload.count, 0);
  const deactivated = await app.request('/api/admin/locations/attendance-site-1', {
    method: 'PATCH',
    cookie: adminCookie,
    body: { active: false },
  });
  assert.equal(deactivated.status, 200);
  app.stop();
  await app.stop();

  app = await launchServer(dataDirectory);
  const afterRestart = JSON.parse(fs.readFileSync(path.join(dataDirectory, 'attendance.json'), 'utf8'));
  assert.equal(afterRestart.locations.length, 2);
  assert.equal(afterRestart.locations.find((location) => location.id === 'attendance-site-1').active, false);
  assert.deepEqual(afterRestart.records[0].checkIn, oldPunch);
  assert.equal(afterRestart.auditLog.filter((entry) => entry.action === 'system.migrate_locations').length, 1);
});

test('employee creation assigns sequential IDs and permits postponing the initial password change', async (t) => {
  await withServer(t, async (app, dataDirectory) => {
    const adminCookie = await createAdmin(app);
    const firstId = (await app.request('/api/employees/next-id', { cookie: adminCookie })).payload.id;
    assert.equal(firstId, 'YIT-ARA-001');
    const created = await app.request('/api/employees', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        employeeId: firstId,
        name: 'subradeep Das',
        phone: '+91 98765 43210',
        email: 'subradeep@example.test',
        address: 'Agartala, Tripura',
        designation: 'Operations Engineer',
        emergencyContactRelation: 'Parent',
        emergencyContactPhone: '+91 98765 43211',
        employmentStatus: 'Probation',
      },
    });
    assert.equal(created.status, 201);
    assert.equal(created.payload.employee.id, 'YIT-ARA-001');
    assert.equal(created.payload.employee.name, 'Subradeep Das');
    assert.equal(created.payload.employee.phone, '+91 98765 43210');
    assert.equal(created.payload.employee.email, 'subradeep@example.test');
    assert.equal(created.payload.employee.address, 'Agartala, Tripura');
    assert.equal(created.payload.employee.designation, 'Operations Engineer');
    assert.equal(created.payload.employee.emergencyContactRelation, 'Parent');
    assert.equal(created.payload.employee.emergencyContactPhone, '+91 98765 43211');
    assert.equal(created.payload.employee.employmentStatus, 'Probation');
    assert.equal(created.payload.initialPassword, 'Subradeep@123');

    const staleId = await app.request('/api/employees', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        employeeId: firstId,
        name: 'Another Person',
        phone: '9876543210',
        email: 'another@example.test',
        address: 'Agartala',
      },
    });
    assert.equal(staleId.status, 409);
    assert.equal(staleId.payload.code, 'EMPLOYEE_ID_CHANGED');
    assert.equal(staleId.payload.employeeId, 'YIT-ARA-002');

    for (const [name, email] of [['Rina Two', 'rina@example.test'], ['Bikash Three', 'bikash@example.test']]) {
      const { id } = (await app.request('/api/employees/next-id', { cookie: adminCookie })).payload;
      const next = await app.request('/api/employees', {
        method: 'POST',
        cookie: adminCookie,
        body: { employeeId: id, name, phone: '9876543210', email, address: 'Agartala' },
      });
      assert.equal(next.status, 201);
    }
    const deletedUnusedAccount = await app.request('/api/employees/YIT-ARA-003', {
      method: 'DELETE',
      cookie: adminCookie,
    });
    assert.equal(deletedUnusedAccount.status, 200);
    assert.deepEqual((await app.request('/api/employees/next-id', { cookie: adminCookie })).payload, { id: 'YIT-ARA-004' });

    const login = await app.request('/api/login', {
      method: 'POST',
      body: { username: 'YIT-ARA-001', password: 'Subradeep@123', role: 'employee' },
    });
    assert.equal(login.status, 200);
    assert.equal(login.payload.user.mustChangePassword, true);
    assert.equal(login.payload.user.passwordReminderDue, true);

    const wrongLoginPassword = await app.request('/api/login', {
      method: 'POST',
      body: { username: 'YIT-ARA-001', password: 'incorrect-password', role: 'employee' },
    });
    assert.equal(wrongLoginPassword.status, 401);
    assert.equal(wrongLoginPassword.payload.code, 'LOGIN_PASSWORD_INVALID');

    const employeeOnAdminLogin = await app.request('/api/login', {
      method: 'POST',
      body: { username: 'YIT-ARA-001', password: 'Subradeep@123', role: 'admin' },
    });
    assert.equal(employeeOnAdminLogin.status, 403);
    assert.equal(employeeOnAdminLogin.payload.code, 'ROLE_MISMATCH');

    const workspace = await app.request('/api/bootstrap', { cookie: login.cookie });
    assert.equal(workspace.status, 200);
    assert.equal(workspace.payload.user.mustChangePassword, true);
    assert.equal(workspace.payload.user.passwordReminderDue, true);
    assert.equal((await app.request('/api/employees/next-id', { cookie: login.cookie })).status, 403);

    const reminderSeen = await app.request('/api/password/reminder-seen', {
      method: 'POST',
      cookie: login.cookie,
    });
    assert.deepEqual(reminderSeen.payload, { seen: true, passwordReminderDue: false });
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDirectory, 'attendance.json'), 'utf8')).users
      .find((user) => user.id === 'YIT-ARA-001').passwordReminderDate, currentKolkataDate());
    const sameDayLogin = await app.request('/api/login', {
      method: 'POST',
      body: { username: 'YIT-ARA-001', password: 'Subradeep@123', role: 'employee' },
    });
    assert.equal(sameDayLogin.payload.user.passwordReminderDue, false);
    assert.equal((await app.request('/api/updates', { cookie: login.cookie })).payload.passwordReminderDue, false);

    const wrongPassword = await app.request('/api/password/change', {
      method: 'POST',
      cookie: login.cookie,
      body: { currentPassword: 'wrong-password', newPassword: 'new-secure-password' },
    });
    assert.equal(wrongPassword.status, 400);
    assert.equal(wrongPassword.payload.code, 'CURRENT_PASSWORD_INVALID');
    const changed = await app.request('/api/password/change', {
      method: 'POST',
      cookie: login.cookie,
      body: { currentPassword: 'Subradeep@123', newPassword: 'new-secure-password' },
    });
    assert.equal(changed.status, 200);
    assert.equal(changed.payload.user.mustChangePassword, false);
    assert.equal((await app.request('/api/bootstrap', { cookie: login.cookie })).status, 200);
    const inactiveUpdate = await app.request('/api/employees/YIT-ARA-001', {
      method: 'PATCH',
      cookie: adminCookie,
      body: { active: false },
    });
    assert.equal(inactiveUpdate.status, 200);
    assert.equal(inactiveUpdate.payload.employee.employmentStatus, 'Inactive');
    const inactiveLogin = await app.request('/api/login', {
      method: 'POST',
      body: { username: 'YIT-ARA-001', password: 'new-secure-password', role: 'employee' },
    });
    assert.equal(inactiveLogin.status, 403);
    assert.equal(inactiveLogin.payload.code, 'ACCOUNT_INACTIVE');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDirectory, 'attendance.json'), 'utf8')).employeeIdSequence, 3);
  });
});

test('temporary-password employees receive no workspace data before password change', async (t) => {
  await withServer(t, async (app) => {
    const adminCookie = await createAdmin(app);
    const created = await app.request('/api/employees', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        employeeId: 'YIT-ARA-001',
        name: 'Temporary Employee',
        phone: '9876543210',
        email: 'temporary@example.test',
        address: 'Agartala',
        designation: 'Tester',
        employmentStatus: 'Active',
      },
    });
    assert.equal(created.status, 201);
    const login = await app.request('/api/login', {
      method: 'POST',
      body: { username: 'YIT-ARA-001', password: created.payload.initialPassword, role: 'employee' },
    });
    assert.equal(login.status, 200);
    assert.equal(login.payload.user.mustChangePassword, true);

    const bootstrap = await app.request('/api/bootstrap', { cookie: login.cookie });
    assert.equal(bootstrap.status, 200);
    assert.equal(bootstrap.payload.user.mustChangePassword, true);
    for (const key of ['records', 'employees', 'locations', 'passwordResetRequests']) {
      assert.deepEqual(bootstrap.payload[key], key === 'records' || key === 'employees' || key === 'locations'
        ? []
        : []);
    }

    const attendance = await app.request('/api/attendance', {
      method: 'POST',
      cookie: login.cookie,
      body: attendanceBody('check-in', SITE_ONE),
    });
    assert.equal(attendance.status, 403);
    assert.equal(attendance.payload.code, 'TEMP_PASSWORD_CHANGE_REQUIRED');

    for (const route of ['/api/admin/locations', '/api/admin/attendance/pending', '/api/admin/audit']) {
      const result = await app.request(route, { cookie: login.cookie });
      assert.equal(result.status, 403);
      assert.equal(result.payload.code, 'TEMP_PASSWORD_CHANGE_REQUIRED');
    }

    const photo = await fetch(`${app.baseUrl}/api/attendance/photo?recordId=missing&punch=check-in`, {
      headers: { Cookie: login.cookie },
    });
    assert.equal(photo.status, 403);
    const photoPayload = await photo.json();
    assert.equal(photoPayload.code, 'TEMP_PASSWORD_CHANGE_REQUIRED');

    const change = await app.request('/api/password/change', {
      method: 'POST',
      cookie: login.cookie,
      body: { currentPassword: created.payload.initialPassword, newPassword: 'changed-password-123' },
    });
    assert.equal(change.status, 200);
    assert.equal(change.payload.user.mustChangePassword, false);
  });
});

test('employees and administrators can set non-empty profile pictures with role-scoped access', async (t) => {
  await withServer(t, async (app) => {
    const adminCookie = await createAdmin(app);
    const employeeCookie = await createEmployee(app, adminCookie, 'PHOTO-001');
    const employeeId = 'YIT-ARA-001';

    const initial = await app.request('/api/bootstrap', { cookie: adminCookie });
    assert.equal(initial.payload.employees[0].profilePicture, null);
    const emptyPicture = await app.request('/api/profile/picture', {
      method: 'PATCH',
      cookie: employeeCookie,
      body: { profilePicture: '' },
    });
    assert.equal(emptyPicture.status, 400);
    assert.equal(emptyPicture.payload.code, 'INVALID_PROFILE_PICTURE');

    const invalidDimensions = await app.request('/api/profile/picture', {
      method: 'PATCH',
      cookie: employeeCookie,
      body: { profilePicture: profilePicture(513, 1) },
    });
    assert.equal(invalidDimensions.status, 400);

    const employeePicture = profilePicture();
    const savedByEmployee = await app.request('/api/profile/picture', {
      method: 'PATCH',
      cookie: employeeCookie,
      body: { profilePicture: employeePicture },
    });
    assert.equal(savedByEmployee.status, 200);
    assert.equal(savedByEmployee.payload.user.profilePicture, employeePicture);
    assert.equal((await app.request('/api/bootstrap', { cookie: employeeCookie })).payload.user.profilePicture, employeePicture);

    const clearPicture = await app.request('/api/profile/picture', {
      method: 'PATCH',
      cookie: employeeCookie,
      body: { profilePicture: '' },
    });
    assert.equal(clearPicture.status, 400);
    assert.equal((await app.request('/api/bootstrap', { cookie: employeeCookie })).payload.user.profilePicture, employeePicture);

    const employeeCannotChangeAnotherPicture = await app.request(`/api/employees/${employeeId}/profile-picture`, {
      method: 'PATCH',
      cookie: employeeCookie,
      body: { profilePicture: profilePicture() },
    });
    assert.equal(employeeCannotChangeAnotherPicture.status, 403);

    const administratorPicture = profilePicture(2, 2);
    const savedByAdmin = await app.request(`/api/employees/${employeeId}/profile-picture`, {
      method: 'PATCH',
      cookie: adminCookie,
      body: { profilePicture: administratorPicture },
    });
    assert.equal(savedByAdmin.status, 200);
    assert.equal(savedByAdmin.payload.employee.profilePicture, administratorPicture);
    assert.equal((await app.request('/api/bootstrap', { cookie: adminCookie })).payload.employees[0].profilePicture, administratorPicture);

    const adminSelfPicture = await app.request('/api/profile/picture', {
      method: 'PATCH',
      cookie: adminCookie,
      body: { profilePicture: profilePicture() },
    });
    assert.equal(adminSelfPicture.status, 200);
    assert.equal(adminSelfPicture.payload.user.profilePicture, profilePicture());
  });
});

test('administrator can change their password from an authenticated session', async (t) => {
  await withServer(t, async (app, dataDirectory) => {
    const adminCookie = await createAdmin(app);
    const unauthenticated = await app.request('/api/password/change', {
      method: 'POST',
      body: { currentPassword: 'admin-password-123', newPassword: 'new-admin-password-123' },
    });
    assert.equal(unauthenticated.status, 401);

    const wrongPassword = await app.request('/api/password/change', {
      method: 'POST',
      cookie: adminCookie,
      body: { currentPassword: 'wrong-password', newPassword: 'new-admin-password-123' },
    });
    assert.equal(wrongPassword.status, 400);
    assert.equal(wrongPassword.payload.code, 'CURRENT_PASSWORD_INVALID');

    const changed = await app.request('/api/password/change', {
      method: 'POST',
      cookie: adminCookie,
      body: { currentPassword: 'admin-password-123', newPassword: 'new-admin-password-123' },
    });
    assert.equal(changed.status, 200);
    assert.equal(changed.payload.user.role, 'admin');
    assert.equal((await app.request('/api/bootstrap', { cookie: adminCookie })).status, 200);
    assert.equal((await app.request('/api/login', {
      method: 'POST',
      body: { username: 'phaseadmin', password: 'admin-password-123', role: 'admin' },
    })).status, 401);
    assert.equal((await app.request('/api/login', {
      method: 'POST',
      body: { username: 'phaseadmin', password: 'new-admin-password-123', role: 'admin' },
    })).status, 200);

    const recoveryRequest = await app.request('/api/admin/password-reset/request', {
      method: 'POST',
      body: { username: 'phaseadmin' },
    });
    assert.equal(recoveryRequest.status, 200);
    const recoveryState = JSON.parse(fs.readFileSync(path.join(dataDirectory, 'attendance.json'), 'utf8'));
    assert.equal(recoveryState.adminPasswordResetRequests.length, 1);
    assert.equal(Object.hasOwn(recoveryState.adminPasswordResetRequests[0], 'code'), false);

    const wrongRecoveryCode = await app.request('/api/admin/password-reset/complete', {
      method: 'POST',
      body: { username: 'phaseadmin', code: '000000', password: 'recovered-admin-password-123' },
    });
    assert.equal(wrongRecoveryCode.status, 400);
    assert.equal(wrongRecoveryCode.payload.code, 'INVALID_ADMIN_RESET');
  });
});

test('administrator can update their profile while employee access and invalid values are rejected', async (t) => {
  await withServer(t, async (app) => {
    const adminCookie = await createAdmin(app);
    const employeeCookie = await createEmployee(app, adminCookie);

    const unauthenticated = await app.request('/api/admin/profile', {
      method: 'PATCH',
      body: { name: 'Updated Admin', username: 'updatedadmin' },
    });
    assert.equal(unauthenticated.status, 401);

    const employeeRequest = await app.request('/api/admin/profile', {
      method: 'PATCH',
      cookie: employeeCookie,
      body: { name: 'Updated Admin', username: 'updatedadmin' },
    });
    assert.equal(employeeRequest.status, 403);

    const invalidProfile = await app.request('/api/admin/profile', {
      method: 'PATCH',
      cookie: adminCookie,
      body: { name: 'A', username: 'invalid username' },
    });
    assert.equal(invalidProfile.status, 400);
    assert.equal(invalidProfile.payload.code, 'INVALID_ADMIN_PROFILE');

    const updated = await app.request('/api/admin/profile', {
      method: 'PATCH',
      cookie: adminCookie,
      body: { name: '  Updated   Administrator ', username: 'UpdatedAdmin' },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.payload.user.name, 'Updated Administrator');
    assert.equal(updated.payload.user.username, 'updatedadmin');
    assert.equal((await app.request('/api/me', { cookie: adminCookie })).payload.user.username, 'updatedadmin');
    assert.equal((await app.request('/api/login', {
      method: 'POST',
      body: { username: 'phaseadmin', password: 'admin-password-123', role: 'admin' },
    })).status, 401);
    assert.equal((await app.request('/api/login', {
      method: 'POST',
      body: { username: 'updatedadmin', password: 'admin-password-123', role: 'admin' },
    })).status, 200);
  });
});

test('administrator roster import previews CSV and Excel, preserves existing access and attendance, and rejects invalid batches', async (t) => {
  await withServer(t, async (app, dataDirectory) => {
    const adminCookie = await createAdmin(app);
    const headers = 'Sl. No.,Emp Status,Employee_Name,Emp. ID,Designation,Phone Number,Email,Emergency Contact (Relation),Phone,Address';
    const csv = [
      'Yitran employee roster',
      headers,
      '1,Active,arjun das,YIT-ARA-003,Engineer,+919876543210,arjun@example.test,Mother,+919876543211,"House 1, Agartala"',
      '2,Terminated,meera sen,YIT-ARA-004,Coordinator,+919876543212,meera@example.test,Father,+919876543213,"House 2, Agartala"',
    ].join('\r\n');

    const unauthorized = await app.request('/api/employees/import/preview', {
      method: 'POST',
      body: rosterUpload('employees.csv', csv),
    });
    assert.equal(unauthorized.status, 401);

    const stateBeforePreview = fs.readFileSync(path.join(dataDirectory, 'attendance.json'), 'utf8');
    const preview = await app.request('/api/employees/import/preview', {
      method: 'POST',
      cookie: adminCookie,
      body: rosterUpload('employees.csv', csv),
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.payload.preview.valid, true);
    assert.deepEqual(preview.payload.preview.summary, { created: 2, updated: 0, deactivated: 1 });
    assert.equal(preview.payload.preview.rows[0].rowNumber, 3);
    assert.equal(preview.payload.preview.rows[0].address, 'House 1, Agartala');
    assert.equal(fs.readFileSync(path.join(dataDirectory, 'attendance.json'), 'utf8'), stateBeforePreview);

    const imported = await app.request('/api/employees/import', {
      method: 'POST',
      cookie: adminCookie,
      body: rosterUpload('employees.csv', csv),
    });
    assert.equal(imported.status, 200);
    assert.deepEqual(
      { created: imported.payload.created, updated: imported.payload.updated, deactivated: imported.payload.deactivated },
      { created: 2, updated: 0, deactivated: 1 },
    );
    assert.equal(imported.payload.createdCredentials.find((item) => item.employeeId === 'YIT-ARA-003').initialPassword, 'Arjun@123');
    assert.equal(imported.payload.employees.find((employee) => employee.id === 'YIT-ARA-004').active, true);
    assert.equal(imported.payload.employees.find((employee) => employee.id === 'YIT-ARA-004').endDate, currentKolkataDate());
    assert.equal(imported.payload.employees.find((employee) => employee.id === 'YIT-ARA-003').emergencyContactPhone, '+919876543211');
    assert.equal(imported.payload.employees.find((employee) => employee.id === 'YIT-ARA-003').phone, '+919876543210');
    assert.equal(imported.payload.employees.find((employee) => employee.id === 'YIT-ARA-003').employmentStatus, 'Active');
    const deactivatedLogin = await app.request('/api/login', {
      method: 'POST',
      body: { username: 'YIT-ARA-004', password: 'Meera@123', role: 'employee' },
    });
    assert.equal(deactivatedLogin.status, 200);
    assert.equal((await app.request('/api/employees/next-id', { cookie: adminCookie })).payload.id, 'YIT-ARA-005');

    const employeeLogin = await app.request('/api/login', {
      method: 'POST',
      body: { username: 'YIT-ARA-003', password: 'Arjun@123', role: 'employee' },
    });
    assert.equal(employeeLogin.status, 200);
    assert.equal(employeeLogin.payload.user.mustChangePassword, true);
    const employeeImportDenied = await app.request('/api/employees/import/preview', {
      method: 'POST',
      cookie: employeeLogin.cookie,
      body: rosterUpload('employees.csv', csv),
    });
    assert.equal(employeeImportDenied.status, 403);
    const changedPassword = await app.request('/api/password/change', {
      method: 'POST',
      cookie: employeeLogin.cookie,
      body: { currentPassword: 'Arjun@123', newPassword: 'employee-password-123' },
    });
    assert.equal(changedPassword.status, 200);
    const checkIn = await app.request('/api/attendance', {
      method: 'POST',
      cookie: employeeLogin.cookie,
      body: attendanceBody('check-in'),
    });
    assert.equal(checkIn.status, 201);
    const beforeUpdate = JSON.parse(fs.readFileSync(path.join(dataDirectory, 'attendance.json'), 'utf8'));
    const existingPasswordHash = beforeUpdate.users.find((user) => user.id === 'YIT-ARA-003').passwordHash;
    const existingRecord = beforeUpdate.records.find((record) => record.employeeId === 'YIT-ARA-003');

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Roster');
    sheet.addRow(['Current roster']);
    sheet.addRow('Employee Status,Employee Name,Employee ID,Designation,Phone Number,Email,Emergency Contact Relation,Emergency Contact Phone,Address'.split(','));
    sheet.addRow(['Probation', 'Arjun Das', 'YIT-ARA-003', 'Senior Engineer', '+919876543210', 'arjun@example.test', 'Mother', '+919876543211', 'House 1, Agartala']);
    const xlsx = Buffer.from(await workbook.xlsx.writeBuffer()).toString('base64');
    const excelImport = await app.request('/api/employees/import', {
      method: 'POST',
      cookie: adminCookie,
      body: { filename: 'employees.xlsx', content: xlsx },
    });
    assert.equal(excelImport.status, 200);
    assert.equal(excelImport.payload.created, 0);
    assert.equal(excelImport.payload.updated, 1);
    assert.equal(excelImport.payload.employees[0].designation, 'Senior Engineer');

    const afterUpdate = JSON.parse(fs.readFileSync(path.join(dataDirectory, 'attendance.json'), 'utf8'));
    assert.equal(afterUpdate.users.find((user) => user.id === 'YIT-ARA-003').passwordHash, existingPasswordHash);
    assert.deepEqual(afterUpdate.records.find((record) => record.id === existingRecord.id), existingRecord);
    assert.equal(afterUpdate.employeeIdSequence, 4);
    const updatedEmployee = await app.request('/api/employees/YIT-ARA-003', {
      method: 'PATCH',
      cookie: adminCookie,
      body: {
        name: 'Arjun Updated',
        phone: '',
        email: 'arjun.updated@example.test',
        address: 'Updated address',
        designation: 'Project Lead',
        emergencyContactRelation: 'Parent',
        emergencyContactPhone: '9876543210',
        employmentStatus: 'Probation',
      },
    });
    assert.equal(updatedEmployee.status, 200);
    assert.equal(updatedEmployee.payload.employee.name, 'Arjun Updated');
    assert.equal(updatedEmployee.payload.employee.active, true);
    assert.equal((await app.request('/api/employees/YIT-ARA-003', {
      method: 'PATCH',
      cookie: employeeLogin.cookie,
      body: { active: false },
    })).status, 403);
    const ownProfile = await app.request('/api/bootstrap', { cookie: employeeLogin.cookie });
    assert.equal(ownProfile.payload.user.designation, 'Project Lead');
    assert.equal(ownProfile.payload.user.emergencyContactPhone, '9876543210');
    assert.equal(ownProfile.payload.user.address, 'Updated address');
    const afterProfileEdit = JSON.parse(fs.readFileSync(path.join(dataDirectory, 'attendance.json'), 'utf8'));
    assert.equal(afterProfileEdit.users.find((user) => user.id === 'YIT-ARA-003').passwordHash, existingPasswordHash);
    assert.deepEqual(afterProfileEdit.records.find((record) => record.id === existingRecord.id), existingRecord);
    assert.equal((await app.request('/api/login', {
      method: 'POST',
      body: { username: 'YIT-ARA-003', password: 'employee-password-123', role: 'employee' },
    })).status, 200);

    const invalidCsv = [
      headers,
      'Active,New Person,YIT-ARA-005,Analyst,9876543210,new@example.test,Parent,9876543211,Agartala',
      'Unknown,Duplicate ID,YIT-ARA-005,Analyst,9876543212,other@example.test,Parent,9876543213,Agartala',
    ].join('\n');
    const invalidPreview = await app.request('/api/employees/import/preview', {
      method: 'POST',
      cookie: adminCookie,
      body: rosterUpload('invalid.csv', invalidCsv),
    });
    assert.equal(invalidPreview.payload.preview.valid, false);
    assert.ok(invalidPreview.payload.preview.rows.every((row) => row.errors.some((error) => error.code === 'DUPLICATE_EMPLOYEE_ID')));
    const stateBeforeInvalidCommit = fs.readFileSync(path.join(dataDirectory, 'attendance.json'), 'utf8');
    const invalidCommit = await app.request('/api/employees/import', {
      method: 'POST',
      cookie: adminCookie,
      body: rosterUpload('invalid.csv', invalidCsv),
    });
    assert.equal(invalidCommit.status, 422);
    assert.equal(invalidCommit.payload.code, 'IMPORT_VALIDATION_FAILED');
    assert.equal(fs.readFileSync(path.join(dataDirectory, 'attendance.json'), 'utf8'), stateBeforeInvalidCommit);
  });
});

test('check-out is rejected by the server until ten minutes after check-in', async (t) => {
  const password = 'existing-password';
  const salt = crypto.randomBytes(16).toString('hex');
  const passwordHash = crypto.scryptSync(password, salt, 64).toString('hex');
  const checkInAt = new Date(Date.now() - 2 * 60 * 1000);
  const employee = {
    id: 'YIT-ARA-001',
    name: 'Existing Employee',
    role: 'employee',
    active: true,
    salt,
    passwordHash,
    createdAt: checkInAt.toISOString(),
  };
  await withServer(t, async (app) => {
    const login = await app.request('/api/login', {
      method: 'POST',
      body: { username: employee.id, password, role: 'employee' },
    });
    assert.equal(login.status, 200);
    const tooSoon = await app.request('/api/attendance', {
      method: 'POST',
      cookie: login.cookie,
      body: attendanceBody('check-out'),
    });
    assert.equal(tooSoon.status, 409);
    assert.equal(tooSoon.payload.code, 'CHECKOUT_TOO_SOON');
    assert.equal(tooSoon.payload.checkOutAvailableAt, new Date(checkInAt.getTime() + 10 * 60 * 1000).toISOString());
    assert.ok(tooSoon.payload.retryAfterSeconds > 0 && tooSoon.payload.retryAfterSeconds <= 600);
  }, {
    users: [employee],
    records: [{
      id: 'existing-record',
      employeeId: employee.id,
      employeeName: employee.name,
      date: currentKolkataDate(),
      status: 'On time',
      checkIn: { time: '03:00 pm', iso: checkInAt.toISOString(), photo: PHOTO },
      checkOut: null,
    }],
  });
});

test('check-out still applies field-boundary review after the minimum interval', async (t) => {
  const password = 'existing-password';
  const salt = crypto.randomBytes(16).toString('hex');
  const passwordHash = crypto.scryptSync(password, salt, 64).toString('hex');
  const checkInAt = new Date(Date.now() - 11 * 60 * 1000);
  const employee = {
    id: 'YIT-ARA-001',
    name: 'Existing Employee',
    role: 'employee',
    active: true,
    salt,
    passwordHash,
    createdAt: checkInAt.toISOString(),
  };
  await withServer(t, async (app) => {
    const login = await app.request('/api/login', {
      method: 'POST',
      body: { username: employee.id, password, role: 'employee' },
    });
    const outside = await app.request('/api/attendance', {
      method: 'POST',
      cookie: login.cookie,
      body: attendanceBody('check-out', OUTSIDE),
    });
    assert.equal(outside.status, 403);
    assert.equal(outside.payload.code, 'OUTSIDE_BOUNDARY');
    const field = await app.request('/api/attendance', {
      method: 'POST',
      cookie: login.cookie,
      body: attendanceBody('check-out', OUTSIDE, {
        clientFieldRequest: true,
        fieldActivity: 'other',
        fieldReason: 'Client site visit',
      }),
    });
    assert.equal(field.status, 201);
    assert.equal(field.payload.record.checkOut.mode, 'field');
    assert.equal(field.payload.record.checkOut.reviewStatus, 'pending');
    assert.equal(field.payload.record.checkOut.fieldActivity, 'other');
    assert.equal(field.payload.record.checkOut.fieldReason, 'Client site visit');
  }, {
    users: [employee],
    records: [{
      id: 'existing-record',
      employeeId: employee.id,
      employeeName: employee.name,
      date: currentKolkataDate(),
      status: 'On time',
      checkIn: { time: '02:00 pm', iso: checkInAt.toISOString(), photo: PHOTO },
      checkOut: null,
    }],
  });
});

test('location routes validate, serialize changes, audit changes, and enforce admin roles', async (t) => {
  await withServer(t, async (app) => {
    const adminCookie = await createAdmin(app);
    const adminId = (await app.request('/api/me', { cookie: adminCookie })).payload.user.id;
    const employeeCookie = await createEmployee(app, adminCookie);
    const routeRequests = [
      ['/api/admin/locations', 'GET'],
      ['/api/admin/locations', 'POST', { name: 'Other', latitude: 0, longitude: 0, radiusMeters: 100 }],
      ['/api/admin/locations/missing', 'PATCH', { active: true }],
      ['/api/admin/locations/missing', 'DELETE'],
      ['/api/admin/attendance/pending', 'GET'],
      ['/api/admin/attendance/review', 'POST', { recordId: 'missing', punch: 'check-in', decision: 'approve' }],
      ['/api/admin/attendance/review/bulk-approve', 'POST', { items: [] }],
      ['/api/admin/attendance', 'DELETE', { fromDate: '2026-01-01', toDate: '2026-01-01', recordIds: ['missing'] }],
      ['/api/admin/audit', 'GET'],
    ];
    for (const [route, method, body] of routeRequests) {
      assert.equal((await app.request(route, { method, body })).status, 401, `${method} ${route} unauthenticated`);
      assert.equal((await app.request(route, { method, body, cookie: employeeCookie })).status, 403, `${method} ${route} employee`);
    }
    assert.equal((await app.request('/api/updates')).status, 401);
    assert.equal((await app.request('/api/updates', { cookie: employeeCookie })).status, 200);

    for (const body of [
      { name: '', latitude: 0, longitude: 0, radiusMeters: 100 },
      { name: 'x'.repeat(81), latitude: 0, longitude: 0, radiusMeters: 100 },
      { name: 'Bad\u0001Name', latitude: 0, longitude: 0, radiusMeters: 100 },
      { name: 'Bad latitude', latitude: 90.1, longitude: 0, radiusMeters: 100 },
      { name: 'Bad longitude', latitude: 0, longitude: 180.1, radiusMeters: 100 },
      { name: 'Bad radius', latitude: 0, longitude: 0, radiusMeters: 19 },
      { name: 'Non-integer radius', latitude: 0, longitude: 0, radiusMeters: 20.5 },
    ]) {
      const invalid = await app.request('/api/admin/locations', { method: 'POST', cookie: adminCookie, body });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.payload.code, 'INVALID_LOCATION');
    }

    const created = await app.request('/api/admin/locations', {
      method: 'POST',
      cookie: adminCookie,
      body: { name: 'Remote Office', latitude: 0, longitude: 0, radiusMeters: 120 },
    });
    assert.equal(created.status, 201);
    assert.match(created.payload.location.id, /^loc-[a-f0-9]{10}$/);
    assert.equal(created.payload.location.createdBy, adminId);

    const conflict = await app.request('/api/admin/locations', {
      method: 'POST',
      cookie: adminCookie,
      body: { name: 'remote office', latitude: 1, longitude: 1, radiusMeters: 100 },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.payload.code, 'DUPLICATE_NAME');

    const update = await app.request(`/api/admin/locations/${created.payload.location.id}`, {
      method: 'PATCH',
      cookie: adminCookie,
      body: { name: 'Remote Office Annex', radiusMeters: 250 },
    });
    assert.equal(update.status, 200);
    assert.equal(update.payload.location.name, 'Remote Office Annex');
    assert.equal(update.payload.location.radiusMeters, 250);
    assert.equal((await app.request(`/api/admin/locations/${created.payload.location.id}`, {
      method: 'PATCH',
      cookie: adminCookie,
      body: {},
    })).payload.code, 'NO_CHANGES');

    for (const id of ['attendance-site-1', 'attendance-site-2']) {
      const deactivated = await app.request(`/api/admin/locations/${id}`, {
        method: 'PATCH',
        cookie: adminCookie,
        body: { active: false },
      });
      assert.equal(deactivated.status, 200);
    }
    const lastActive = await app.request(`/api/admin/locations/${created.payload.location.id}`, {
      method: 'PATCH',
      cookie: adminCookie,
      body: { active: false },
    });
    assert.equal(lastActive.status, 409);
    assert.equal(lastActive.payload.code, 'LAST_ACTIVE_LOCATION');
    const deleteLastActive = await app.request(`/api/admin/locations/${created.payload.location.id}`, {
      method: 'DELETE',
      cookie: adminCookie,
    });
    assert.equal(deleteLastActive.status, 409);
    assert.equal(deleteLastActive.payload.code, 'LAST_ACTIVE_LOCATION');
    const reactivated = await app.request('/api/admin/locations/attendance-site-1', {
      method: 'PATCH',
      cookie: adminCookie,
      body: { active: true },
    });
    assert.equal(reactivated.status, 200);

    const concurrentCreates = await Promise.all(['Shared Office', 'shared office'].map((name) => app.request('/api/admin/locations', {
      method: 'POST',
      cookie: adminCookie,
      body: { name, latitude: 1, longitude: 1, radiusMeters: 100 },
    })));
    assert.deepEqual(concurrentCreates.map((item) => item.status).sort(), [201, 409]);
    const unusedLocation = await app.request('/api/admin/locations', {
      method: 'POST',
      cookie: adminCookie,
      body: { name: 'Unused Office', latitude: 2, longitude: 2, radiusMeters: 100 },
    });
    assert.equal(unusedLocation.status, 201);
    const deleted = await app.request(`/api/admin/locations/${unusedLocation.payload.location.id}`, {
      method: 'DELETE',
      cookie: adminCookie,
    });
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.payload, {
      deleted: true,
      location: { id: unusedLocation.payload.location.id, name: 'Unused Office' },
    });
    const remainingLocations = await app.request('/api/admin/locations', { cookie: adminCookie });
    assert.ok(remainingLocations.payload.locations.every((item) => item.id !== unusedLocation.payload.location.id));
    const audit = await app.request('/api/admin/audit', { cookie: adminCookie });
    assert.ok(audit.payload.entries.some((entry) => entry.action === 'location.create' && entry.actorId === adminId));
    assert.ok(audit.payload.entries.some((entry) => entry.action === 'location.update'
      && entry.summary.includes('radiusMeters: 120 -> 250')));
    assert.ok(audit.payload.entries.some((entry) => entry.action === 'location.deactivate'));
    assert.ok(audit.payload.entries.some((entry) => entry.action === 'location.reactivate'));
    assert.ok(audit.payload.entries.some((entry) => entry.action === 'location.delete'
      && entry.targetId === unusedLocation.payload.location.id && entry.actorId === adminId));
  });
});

test('attendance uses active boundaries, validates field requests, and evaluates each punch independently', async (t) => {
  await withServer(t, async (app) => {
    const adminCookie = await createAdmin(app);
    const today = currentKolkataDate();
    const adminBootstrap = await app.request('/api/bootstrap', { cookie: adminCookie });
    const dayOff = isKolkataDayOff(today, adminBootstrap.payload.holidays);
    const employeeCookie = await createEmployee(app, adminCookie, 'EMP-FLOW');
    const checkIn = await app.request('/api/attendance', {
      method: 'POST',
      cookie: employeeCookie,
      body: attendanceBody('check-in', SITE_ONE, { accuracy: 15.26, fieldRequest: true, fieldReason: '' }),
    });
    assert.equal(checkIn.status, 201);
    assert.equal(checkIn.payload.record.checkIn.mode, 'office');
    assert.equal(checkIn.payload.record.checkIn.reviewStatus, dayOff ? 'pending' : 'verified');
    assert.equal(checkIn.payload.record.checkIn.accuracy, 15.3);
    assert.equal(checkIn.payload.record.checkIn.fieldReason, undefined);
    assert.ok(checkIn.payload.record.id);
    const deleteReferencedLocation = await app.request('/api/admin/locations/attendance-site-1', {
      method: 'DELETE',
      cookie: adminCookie,
    });
    assert.equal(deleteReferencedLocation.status, 409);
    assert.equal(deleteReferencedLocation.payload.code, 'LOCATION_IN_USE');

    const duplicateBeforeBoundary = await app.request('/api/attendance', {
      method: 'POST',
      cookie: employeeCookie,
      body: attendanceBody('check-in', OUTSIDE),
    });
    assert.equal(duplicateBeforeBoundary.status, 409);
    assert.equal(duplicateBeforeBoundary.payload.error, 'You have already checked in today.');

    const outsideCheckOut = await app.request('/api/attendance', {
      method: 'POST',
      cookie: employeeCookie,
      body: attendanceBody('check-out', OUTSIDE),
    });
    assert.equal(outsideCheckOut.status, 409);
    assert.equal(outsideCheckOut.payload.code, 'CHECKOUT_TOO_SOON');
    const unchanged = await app.request('/api/bootstrap', { cookie: employeeCookie });
    assert.equal(unchanged.payload.records[0].checkOut, null);

    const missingAccuracyEmployee = await createEmployee(app, adminCookie, 'EMP-NO-ACC');
    const missingAccuracy = await app.request('/api/attendance', {
      method: 'POST',
      cookie: missingAccuracyEmployee,
      body: { ...attendanceBody('check-in'), accuracy: undefined },
    });
    assert.equal(missingAccuracy.status, 400);
    assert.equal(missingAccuracy.payload.code, 'ACCURACY_REQUIRED');

    const fieldEmployee = await createEmployee(app, adminCookie, 'EMP-FIELD');
    const noFieldRequest = await app.request('/api/attendance', {
      method: 'POST',
      cookie: fieldEmployee,
      body: attendanceBody('check-in', OUTSIDE),
    });
    assert.equal(noFieldRequest.status, 403);
    const validField = await app.request('/api/attendance', {
      method: 'POST',
      cookie: fieldEmployee,
      body: attendanceBody('check-in', OUTSIDE, {
        accuracy: 150,
        fieldRequest: true,
        fieldActivity: 'consumer_survey',
      }),
    });
    assert.equal(validField.status, 201);
    assert.equal(validField.payload.record.checkIn.mode, 'field');
    assert.equal(validField.payload.record.checkIn.fieldActivity, 'consumer_survey');
    assert.equal(validField.payload.record.checkIn.fieldReason, undefined);
    assert.equal(validField.payload.record.checkIn.reviewStatus, 'pending');
    assert.equal(validField.payload.record.checkIn.lowAccuracy, true);
    assert.equal(validField.payload.record.checkIn.latitude, OUTSIDE.latitude);
    assert.equal(validField.payload.record.checkIn.longitude, OUTSIDE.longitude);
    assert.equal(validField.payload.record.checkIn.accuracy, 150);

    const remoteLocation = await app.request('/api/admin/locations', {
      method: 'POST',
      cookie: adminCookie,
      body: { name: 'Remote Site', latitude: 0, longitude: 0, radiusMeters: 100 },
    });
    assert.equal(remoteLocation.status, 201);
    const newlyAllowedEmployee = await createEmployee(app, adminCookie, 'EMP-REMOTE');
    const newlyAllowed = await app.request('/api/attendance', {
      method: 'POST',
      cookie: newlyAllowedEmployee,
      body: attendanceBody('check-in', OUTSIDE),
    });
    assert.equal(newlyAllowed.status, 201);
    assert.equal(newlyAllowed.payload.record.checkIn.locationId, remoteLocation.payload.location.id);
    await app.request(`/api/admin/locations/${remoteLocation.payload.location.id}`, {
      method: 'PATCH',
      cookie: adminCookie,
      body: { active: false },
    });
    const deactivatedSiteEmployee = await createEmployee(app, adminCookie, 'EMP-REMOTE-OFF');
    const noLongerAllowed = await app.request('/api/attendance', {
      method: 'POST',
      cookie: deactivatedSiteEmployee,
      body: attendanceBody('check-in', OUTSIDE),
    });
    assert.equal(noLongerAllowed.status, 403);
  });
});

test('field attendance requires a valid activity and a description for other activity', async (t) => {
  await withServer(t, async (app) => {
    const adminCookie = await createAdmin(app);
    const employeeCookie = await createEmployee(app, adminCookie, 'EMP-ACTIVITY');
    const employeeId = (await app.request('/api/me', { cookie: employeeCookie })).payload.user.id;
    const submit = (cookie, body) => app.request('/api/attendance', {
      method: 'POST',
      cookie,
      body: attendanceBody('check-in', OUTSIDE, { fieldRequest: true, ...body }),
    });

    const missingActivity = await submit(employeeCookie, {});
    assert.equal(missingActivity.status, 400);
    assert.equal(missingActivity.payload.code, 'FIELD_ACTIVITY_REQUIRED');
    const invalidActivity = await submit(employeeCookie, { fieldActivity: 'unlisted_activity' });
    assert.equal(invalidActivity.status, 400);
    assert.equal(invalidActivity.payload.code, 'FIELD_ACTIVITY_REQUIRED');
    const missingOtherDescription = await submit(employeeCookie, { fieldActivity: 'other' });
    assert.equal(missingOtherDescription.status, 400);
    assert.equal(missingOtherDescription.payload.code, 'FIELD_REASON_REQUIRED');
    const shortOtherDescription = await submit(employeeCookie, { fieldActivity: 'other', fieldReason: 'Too short' });
    assert.equal(shortOtherDescription.status, 400);
    assert.equal(shortOtherDescription.payload.code, 'FIELD_REASON_REQUIRED');

    const survey = await submit(employeeCookie, { fieldActivity: 'consumer_survey' });
    assert.equal(survey.status, 201);
    assert.equal(survey.payload.record.checkIn.fieldActivity, 'consumer_survey');
    assert.equal(survey.payload.record.checkIn.fieldReason, undefined);
    const otherEmployeeCookie = await createEmployee(app, adminCookie, 'EMP-OTHER-ACTIVITY');
    const otherEmployeeId = (await app.request('/api/me', { cookie: otherEmployeeCookie })).payload.user.id;
    const other = await submit(otherEmployeeCookie, {
      fieldActivity: 'other',
      fieldReason: 'Client equipment inspection',
    });
    assert.equal(other.status, 201);
    assert.equal(other.payload.record.checkIn.fieldActivity, 'other');
    assert.equal(other.payload.record.checkIn.fieldReason, 'Client equipment inspection');

    const pending = await app.request('/api/admin/attendance/pending', { cookie: adminCookie });
    const surveyReview = pending.payload.items.find((item) => item.employeeId === employeeId);
    assert.equal(surveyReview.punchData.fieldActivity, 'consumer_survey');
    const otherReview = pending.payload.items.find((item) => item.employeeId === otherEmployeeId);
    assert.equal(otherReview.punchData.fieldActivity, 'other');
    assert.equal(otherReview.punchData.fieldReason, 'Client equipment inspection');
    const employeeBootstrap = await app.request('/api/bootstrap', { cookie: employeeCookie });
    assert.equal(employeeBootstrap.payload.records[0].checkIn.fieldActivity, 'consumer_survey');
  });
});

test('field review is one-way, audited, and exposed with role-filtered bootstrap locations', async (t) => {
  await withServer(t, async (app) => {
    const adminCookie = await createAdmin(app);
    const today = currentKolkataDate();
    const initialAdminBootstrap = await app.request('/api/bootstrap', { cookie: adminCookie });
    const dayOff = isKolkataDayOff(today, initialAdminBootstrap.payload.holidays);
    const employeeCookie = await createEmployee(app, adminCookie, 'EMP-REVIEW');
    const employeeId = (await app.request('/api/me', { cookie: employeeCookie })).payload.user.id;
    const created = await app.request('/api/attendance', {
      method: 'POST',
      cookie: employeeCookie,
      body: attendanceBody('check-in', OUTSIDE, {
        fieldRequest: true,
        fieldActivity: 'other',
        fieldReason: 'Working at a client site',
      }),
    });

    const recordId = created.payload.record.id;
    const pending = await app.request('/api/admin/attendance/pending', { cookie: adminCookie });
    assert.equal(pending.status, 200);
    assert.equal(pending.payload.count, 1);
    assert.equal(pending.payload.items[0].recordId, recordId);
    assert.equal(pending.payload.items[0].punch, 'check-in');
    assert.equal(pending.payload.items[0].punchData.fieldActivity, 'other');
    assert.equal(pending.payload.items[0].punchData.fieldReason, 'Working at a client site');
    assert.equal(Object.hasOwn(pending.payload.items[0].punchData, 'photo'), false);
    assert.match(pending.payload.items[0].punchData.photoUrl, /^\/api\/attendance\/photo\?recordId=/);
    const pendingCount = await app.request('/api/admin/attendance/pending?countOnly=true', { cookie: adminCookie });
    assert.deepEqual(pendingCount.payload, { count: 1 });
    assert.equal((await app.request('/api/bootstrap', { cookie: adminCookie })).payload.pendingCount, 1);

    const employeeReview = await app.request('/api/admin/attendance/review', {
      method: 'POST',
      cookie: employeeCookie,
      body: { recordId, punch: 'check-in', decision: 'approve' },
    });
    assert.equal(employeeReview.status, 403);
    const rejectWithoutComment = await app.request('/api/admin/attendance/review', {
      method: 'POST',
      cookie: adminCookie,
      body: { recordId, punch: 'check-in', decision: 'reject' },
    });
    assert.equal(rejectWithoutComment.status, 400);
    assert.equal(rejectWithoutComment.payload.code, 'COMMENT_REQUIRED');

    const approved = await app.request('/api/admin/attendance/review', {
      method: 'POST',
      cookie: adminCookie,
      body: { recordId, punch: 'check-in', decision: 'approve', comment: 'Looks good' },
    });
    assert.equal(approved.status, 200);
    assert.equal(approved.payload.record.checkIn.reviewStatus, 'approved');
    assert.equal(approved.payload.record.checkIn.review.byName, 'Phase Admin');
    assert.equal((await app.request('/api/admin/attendance/review', {
      method: 'POST',
      cookie: adminCookie,
      body: { recordId, punch: 'check-in', decision: 'reject', comment: 'No' },
    })).payload.code, 'NOT_PENDING');

    const otherEmployeeCookie = await createEmployee(app, adminCookie, 'EMP-OTHER');
    const otherEmployeeRecord = await app.request('/api/attendance', {
      method: 'POST',
      cookie: otherEmployeeCookie,
      body: attendanceBody('check-in'),
    });
    assert.equal(otherEmployeeRecord.status, 201);
    assert.equal(otherEmployeeRecord.payload.record.checkIn.reviewStatus, dayOff ? 'pending' : 'verified');

    const employeeBootstrap = await app.request('/api/bootstrap', { cookie: employeeCookie });
    assert.equal(employeeBootstrap.status, 200);
    assert.equal(Object.hasOwn(employeeBootstrap.payload, 'pendingCount'), false);
    assert.deepEqual(employeeBootstrap.payload.employees, []);
    assert.deepEqual(employeeBootstrap.payload.passwordResetRequests, []);
    assert.equal(employeeBootstrap.payload.records.length, 1);
    assert.equal(employeeBootstrap.payload.records[0].checkIn.fieldActivity, 'other');
    assert.equal(employeeBootstrap.payload.records[0].checkIn.fieldReason, 'Working at a client site');
    assert.ok(employeeBootstrap.payload.records.every((record) => record.employeeId === employeeId));
    assert.ok(employeeBootstrap.payload.locations.every((location) => !Object.hasOwn(location, 'latitude')
      && !Object.hasOwn(location, 'longitude')));
    const adminBootstrap = await app.request('/api/bootstrap', { cookie: adminCookie });
    assert.equal(adminBootstrap.payload.pendingCount, dayOff ? 1 : 0);
    assert.equal(adminBootstrap.payload.records.length, 2);
    assert.deepEqual((await app.request('/api/admin/attendance/pending?countOnly=true', { cookie: adminCookie })).payload, {
      count: dayOff ? 1 : 0,
    });
    assert.ok(adminBootstrap.payload.locations.every((location) => Object.hasOwn(location, 'latitude')));
    const config = await app.request('/api/config');
    assert.deepEqual(Object.keys(config.payload), ['setupRequired']);

    const unknownRecord = await app.request('/api/admin/attendance/review', {
      method: 'POST',
      cookie: adminCookie,
      body: { recordId: 'missing', punch: 'check-in', decision: 'approve' },
    });
    assert.equal(unknownRecord.status, 404);
    assert.equal(unknownRecord.payload.code, 'RECORD_NOT_FOUND');
    const invalidDecision = await app.request('/api/admin/attendance/review', {
      method: 'POST',
      cookie: adminCookie,
      body: { recordId, punch: 'check-in', decision: 'defer' },
    });
    assert.equal(invalidDecision.status, 400);
    assert.equal(invalidDecision.payload.code, 'INVALID_REQUEST');

    const audit = await app.request('/api/admin/audit?limit=500', { cookie: adminCookie });
    assert.equal(audit.status, 200);
    assert.ok(audit.payload.entries.some((entry) => entry.action === 'attendance.approve'
      && entry.actorName === 'Phase Admin' && entry.actorId === adminBootstrap.payload.user.id
      && entry.summary.includes(employeeId)));
    assert.equal((await app.request('/api/admin/audit?limit=501', { cookie: adminCookie })).status, 400);
    for (const method of ['DELETE', 'PUT', 'PATCH']) {
      assert.equal((await app.request('/api/admin/audit', { method, cookie: adminCookie })).status, 404);
    }
  });
});

test('Sunday and holiday check-ins require review and pending punches support atomic bulk approval', async (t) => {
  await withServer(t, async (app) => {
    const adminCookie = await createAdmin(app);
    const date = currentKolkataDate();
    const adminBootstrap = await app.request('/api/bootstrap', { cookie: adminCookie });
    if (!adminBootstrap.payload.holidays.some((holiday) => holiday.date === date)) {
      const holiday = await app.request('/api/holidays', {
        method: 'POST',
        cookie: adminCookie,
        body: { date, name: 'Approval test holiday' },
      });
      assert.equal(holiday.status, 201);
    }

    const officeEmployee = await createEmployee(app, adminCookie, 'EMP-HOLIDAY');
    const beforeCheckIn = (await app.request('/api/updates', { cookie: officeEmployee })).payload.revision;
    const checkIn = await app.request('/api/attendance', {
      method: 'POST',
      cookie: officeEmployee,
      body: attendanceBody('check-in'),
    });
    assert.equal(checkIn.status, 201);
    assert.equal(checkIn.payload.record.checkIn.mode, 'office');
    assert.equal(checkIn.payload.record.checkIn.reviewStatus, 'pending');
    assert.ok(checkIn.payload.record.checkIn.reviewReason);
    assert.ok((await app.request('/api/updates', { cookie: officeEmployee })).payload.revision > beforeCheckIn);
    const checkOut = await app.request('/api/attendance', {
      method: 'POST',
      cookie: officeEmployee,
      body: attendanceBody('check-out'),
    });
    assert.equal(checkOut.status, 409);
    assert.equal(checkOut.payload.code, 'CHECKOUT_TOO_SOON');

    const fieldEmployee = await createEmployee(app, adminCookie, 'EMP-BULK-FIELD');
    const fieldCheckIn = await app.request('/api/attendance', {
      method: 'POST',
      cookie: fieldEmployee,
      body: attendanceBody('check-in', OUTSIDE, { fieldRequest: true, fieldActivity: 'dcu_installation' }),
    });
    assert.equal(fieldCheckIn.status, 201);
    const items = [
      { recordId: checkIn.payload.record.id, punch: 'check-in' },
      { recordId: fieldCheckIn.payload.record.id, punch: 'check-in' },
    ];
    assert.equal((await app.request('/api/admin/attendance/pending', { cookie: adminCookie })).payload.count, 2);
    assert.equal((await app.request('/api/admin/attendance/review/bulk-approve', {
      method: 'POST',
      cookie: officeEmployee,
      body: { items },
    })).status, 403);
    const rejectedBatch = await app.request('/api/admin/attendance/review/bulk-approve', {
      method: 'POST',
      cookie: adminCookie,
      body: { items: [...items, items[0]] },
    });
    assert.equal(rejectedBatch.status, 400);
    assert.equal((await app.request('/api/admin/attendance/pending', { cookie: adminCookie })).payload.count, 2);

    const approved = await app.request('/api/admin/attendance/review/bulk-approve', {
      method: 'POST',
      cookie: adminCookie,
      body: { items },
    });
    assert.equal(approved.status, 200);
    assert.equal(approved.payload.approvedCount, 2);
    assert.equal(approved.payload.records.length, 2);
    assert.equal((await app.request('/api/admin/attendance/pending', { cookie: adminCookie })).payload.count, 0);
    const employeeBootstrap = await app.request('/api/bootstrap', { cookie: officeEmployee });
    assert.equal(employeeBootstrap.payload.records[0].checkIn.reviewStatus, 'approved');
    assert.equal(employeeBootstrap.payload.records[0].checkOut, null);
  });
});

test('date-range attendance deletion removes only checked records and retains audit history', async (t) => {
  await withServer(t, async (app) => {
    const adminCookie = await createAdmin(app);
    const firstEmployee = await createEmployee(app, adminCookie, 'EMP-DELETE-A');
    const secondEmployee = await createEmployee(app, adminCookie, 'EMP-DELETE-B');
    const first = await app.request('/api/attendance', {
      method: 'POST',
      cookie: firstEmployee,
      body: attendanceBody('check-in'),
    });
    const second = await app.request('/api/attendance', {
      method: 'POST',
      cookie: secondEmployee,
      body: attendanceBody('check-in'),
    });
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    const employeeRecord = {
      fromDate: currentKolkataDate(),
      toDate: currentKolkataDate(),
      recordIds: [first.payload.record.id],
    };
    assert.equal((await app.request('/api/admin/attendance', {
      method: 'DELETE',
      cookie: firstEmployee,
      body: employeeRecord,
    })).status, 403);
    const outsideRange = await app.request('/api/admin/attendance', {
      method: 'DELETE',
      cookie: adminCookie,
      body: { ...employeeRecord, fromDate: '2000-01-01', toDate: '2000-01-01' },
    });
    assert.equal(outsideRange.status, 409);
    const deleted = await app.request('/api/admin/attendance', {
      method: 'DELETE',
      cookie: adminCookie,
      body: employeeRecord,
    });
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.payload, { deletedCount: 1 });
    const bootstrap = await app.request('/api/bootstrap', { cookie: adminCookie });
    assert.deepEqual(bootstrap.payload.records.map((record) => record.id), [second.payload.record.id]);
    const audit = await app.request('/api/admin/audit', { cookie: adminCookie });
    assert.ok(audit.payload.entries.some((entry) => entry.action === 'attendance.delete'
      && entry.targetId === first.payload.record.id));
  });
});

test('field rejection requires a sanitized comment and is included in audit history', async (t) => {
  await withServer(t, async (app) => {
    const adminCookie = await createAdmin(app);
    const employeeCookie = await createEmployee(app, adminCookie, 'EMP-REJECT');
    const created = await app.request('/api/attendance', {
      method: 'POST',
      cookie: employeeCookie,
      body: attendanceBody('check-in', OUTSIDE, { fieldRequest: true, fieldActivity: 'nic_installation' }),
    });
    const recordId = created.payload.record.id;
    const rejected = await app.request('/api/admin/attendance/review', {
      method: 'POST',
      cookie: adminCookie,
      body: { recordId, punch: 'check-in', decision: 'reject', comment: 'Not approved\nby policy' },
    });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.payload.record.checkIn.reviewStatus, 'rejected');
    assert.equal(rejected.payload.record.checkIn.review.comment, 'Not approvedby policy');
    const audit = await app.request('/api/admin/audit', { cookie: adminCookie });
    const adminId = (await app.request('/api/me', { cookie: adminCookie })).payload.user.id;
    assert.ok(audit.payload.entries.some((entry) => entry.action === 'attendance.reject'
      && entry.actorId === adminId
      && entry.summary.includes('Not approvedby policy')));
  });
});

test('field attendance is accepted when state contains no active locations', async (t) => {
  await withServer(t, async (app) => {
    const adminCookie = await createAdmin(app);
    const employeeCookie = await createEmployee(app, adminCookie, 'EMP-NO-SITES');
    const outside = await app.request('/api/attendance', {
      method: 'POST',
      cookie: employeeCookie,
      body: attendanceBody('check-in', OUTSIDE),
    });
    assert.equal(outside.status, 403);
    assert.equal(outside.payload.nearestLocation, null);
    const field = await app.request('/api/attendance', {
      method: 'POST',
      cookie: employeeCookie,
      body: attendanceBody('check-in', OUTSIDE, {
        clientFieldRequest: true,
        fieldActivity: 'equipment_maintenance',
      }),
    });
    assert.equal(field.status, 201);
    assert.equal(field.payload.record.checkIn.nearestLocationId, null);
    assert.equal(field.payload.record.checkIn.nearestLocationName, null);
    assert.equal(field.payload.record.checkIn.distanceMeters, null);
  }, {
    users: [],
    records: [],
    customHolidays: [],
    passwordResetRequests: [],
    auditLog: [],
    locations: [],
  });
});

test('attendance rejects nonnumeric coordinates and JPEG data without valid markers', async (t) => {
  await withServer(t, async (app) => {
    const adminCookie = await createAdmin(app);
    const employeeCookie = await createEmployee(app, adminCookie, 'EMP-VALIDATION');
    const stringCoordinates = await app.request('/api/attendance', {
      method: 'POST',
      cookie: employeeCookie,
      body: attendanceBody('check-in', { latitude: String(SITE_ONE.latitude), longitude: SITE_ONE.longitude }),
    });
    assert.equal(stringCoordinates.status, 400);
    assert.equal(stringCoordinates.payload.error, 'Allow location access to record attendance.');

    const invalidPhoto = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x00]).toString('base64')}`;
    const invalidJpeg = await app.request('/api/attendance', {
      method: 'POST',
      cookie: employeeCookie,
      body: attendanceBody('check-in', SITE_ONE, { photo: invalidPhoto }),
    });
    assert.equal(invalidJpeg.status, 400);
    assert.equal(invalidJpeg.payload.error, 'Take a live camera selfie to continue.');
  });
});

test('local UI and Leaflet assets are served with the required CSP', async (t) => {
  await withServer(t, async (app) => {
    const page = await fetch(`${app.baseUrl}/`);
    assert.equal(page.status, 200);
    const markup = await page.text();
    assert.match(markup, /id="bootScreen"/);
    assert.match(markup, /id="authScreen" hidden/);
    assert.match(markup, /id="appRoot" hidden/);
    assert.doesNotMatch(markup, /fonts\.googleapis\.com|fonts\.gstatic\.com/);
    assert.match(markup, /assets\/fonts\/dm-sans-400\.woff2/);
    assert.doesNotMatch(markup, /\{\{/);
    assert.match(markup, /id="toggleLoginPassword"/);
    assert.doesNotMatch(markup, /id="passwordChangeForm"/);
    assert.match(markup, /id="attendanceActionButton"/);
    assert.doesNotMatch(markup, /id="checkInButton"|id="checkOutButton"/);
    assert.match(markup, /id="retryLocationButton"/);
    assert.match(markup, /id="retryCameraButton"/);
    assert.match(markup, /id="deleteSelectedRecordsButton"/);
    assert.match(markup, /id="applyEmployeeBulkAction"/);
    assert.match(markup, /id="bulkApproveReviews"/);
    assert.match(markup, /id="documentPreviewDialog"/);
    assert.match(markup, /id="documentPreviewConfirm"/);
    assert.match(markup, /id="documentPreviewFrame"[^>]*sandbox="allow-scripts"/);
    assert.match(markup, /id="documentPreviewImage"[^>]*hidden/);

    const leaflet = await fetch(`${app.baseUrl}/assets/leaflet/leaflet.js`);
    assert.equal(leaflet.status, 200);
    assert.match(leaflet.headers.get('content-type'), /(?:text|application)\/javascript/);
    const policy = leaflet.headers.get('content-security-policy');
    assert.match(policy, /img-src 'self' data: https:\/\/tile\.openstreetmap\.org/);
    assert.match(policy, /connect-src 'self' https:\/\/nominatim\.openstreetmap\.org/);
    assert.match(policy, /frame-src 'self' blob:/);
    assert.doesNotMatch(policy, /script-src[^;]*https?:\/\//);

    const license = await fetch(`${app.baseUrl}/assets/leaflet/LICENSE.txt`);
    assert.equal(license.status, 200);
    assert.match(license.headers.get('content-type'), /text\/plain/);
    const marker = await fetch(`${app.baseUrl}/assets/leaflet/images/marker-icon.png`);
    assert.equal(marker.status, 200);
    assert.match(marker.headers.get('content-type'), /image\/png/);

    for (const logo of ['yitran-logo-light.png', 'yitran-logo-dark.png']) {
      const response = await fetch(`${app.baseUrl}/assets/${logo}`);
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type'), /image\/png/);
    }

    const externalAsset = await fetch(`${app.baseUrl}/assets/leaflet/unknown.js`);
    assert.equal(externalAsset.status, 404);
    assert.equal(externalAsset.headers.get('x-content-type-options'), 'nosniff');
    assert.match(externalAsset.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal(externalAsset.headers.get('referrer-policy'), 'same-origin');

    const cssResponse = await fetch(`${app.baseUrl}/styles.css?v=identity`, {
      headers: { 'Accept-Encoding': 'identity' },
    });
    assert.equal(cssResponse.status, 200);
    const css = await cssResponse.text();
    assert.doesNotMatch(css, /\{\{/);
    assert.doesNotMatch(css, /\}\}/);
    const fontPaths = [...css.matchAll(/url\(['"]([^'"]+woff2[^'"]*)['"]\)/g)]
      .map((match) => match[1].replace(/\?.*$/, ''));
    for (const fontPath of new Set(fontPaths)) {
      const font = await fetch(`${app.baseUrl}/${fontPath}`);
      assert.equal(font.status, 200, fontPath);
      assert.match(font.headers.get('content-type'), /font\/woff2|application\/octet-stream/);
    }

    const indexResponse = await fetch(`${app.baseUrl}/`);
    assert.match(indexResponse.headers.get('cache-control'), /no-cache/);
    assert.ok(indexResponse.headers.get('etag'));
    const notModified = await fetch(`${app.baseUrl}/`, {
      headers: { 'If-None-Match': indexResponse.headers.get('etag') },
    });
    assert.equal(notModified.status, 304);

    const appAsset = await fetch(`${app.baseUrl}/app.js`);
    assert.match(appAsset.headers.get('cache-control'), /immutable/);
    assert.match(appAsset.headers.get('vary'), /Accept-Encoding/);

    const brApp = await fetch(`${app.baseUrl}/app.js`, { headers: { 'Accept-Encoding': 'br' } });
    assert.equal(brApp.headers.get('content-encoding'), 'br');
    const brBytes = Buffer.from(await brApp.arrayBuffer());
    const identityApp = await fetch(`${app.baseUrl}/app.js`, { headers: { 'Accept-Encoding': 'identity' } });
    const identityBytes = Buffer.from(await identityApp.arrayBuffer());
    assert.deepEqual(brBytes, identityBytes);

    const gzipApp = await fetch(`${app.baseUrl}/app.js`, { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(gzipApp.headers.get('content-encoding'), 'gzip');
    assert.deepEqual(
      Buffer.from(await gzipApp.arrayBuffer()),
      identityBytes,
    );

    for (const assetPath of ['/boot.js', '/app.js', '/styles.css', '/daily-quotes.js', '/ui-enhancements.js', '/birthdays.js']) {
      const asset = await fetch(`${app.baseUrl}${assetPath}`, { headers: { 'Accept-Encoding': 'identity' } });
      assert.equal(asset.status, 200);
      const source = await asset.text();
      assert.doesNotMatch(source, /\{\{[^}]*\}\}/);
    }
  });
});

test('PWA resources are allowlisted, typed, and contain valid manifest icons', async (t) => {
  await withServer(t, async (app) => {
    const pwaPage = await fetch(`${app.baseUrl}/?source=pwa`);
    assert.equal(pwaPage.status, 200);
    const markup = await pwaPage.text();
    assert.match(markup, /<title>Yitran ERP<\/title>/);
    assert.match(markup, /<link rel="manifest" href="\/manifest\.webmanifest">/);
    assert.match(markup, /name="apple-mobile-web-app-capable" content="yes"/);
    assert.match(markup, /name="apple-mobile-web-app-title" content="Yitran ERP"/);
    assert.match(markup, /name="apple-mobile-web-app-status-bar-style" content="default"/);
    assert.match(markup, /apple-touch-icon[^>]+assets\/icons\/icon-512/);
    assert.match(markup, /id="installSheetTitle">Install Yitran ERP<\/h2>/);
    assert.match(markup, /Add Yitran ERP to your home screen for quicker, easier attendance\./);
    assert.match(markup, /One tap from your home screen\. No link to look for\./);
    assert.match(markup, /1\. Tap Share\. 2\. Choose Add to Home Screen\. 3\. Tap Add\./);
    assert.match(markup, /I've already installed it/);
    assert.doesNotMatch(markup, /<script\b(?![^>]*\bsrc\s*=)[^>]*>/i);
    assert.doesNotMatch(markup, /\son[a-z]+\s*=/i);
    const appSource = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
    assert.match(appSource, /const INSTALL_BENEFIT_STAYS_SIGNED_IN = false/);
    assert.match(appSource, /freshSignInPending = true/);
    assert.match(appSource, /window\.localStorage\.removeItem\(LEGACY_INSTALL_DISMISSAL_KEY\)/);
    assert.match(appSource, /beforeinstallprompt/);
    assert.match(appSource, /appinstalled/);
    assert.match(appSource, /INSTALL_ALREADY_INSTALLED_PERIOD = 30 \* 24 \* 60 \* 60 \* 1000/);
    assert.doesNotMatch(appSource, /pwaInstallationComplete|installCardDismissedAt/);
    assert.doesNotMatch(appSource, /localStorage\.setItem\(['"]yitran-install-dismissal/);

    const manifestResponse = await fetch(`${app.baseUrl}/manifest.webmanifest`);
    assert.equal(manifestResponse.status, 200);
    assert.match(manifestResponse.headers.get('content-type'), /application\/manifest\+json/);
    assert.equal(manifestResponse.headers.get('cache-control'), 'no-cache');
    assert.ok(manifestResponse.headers.get('etag'));
    const manifest = await manifestResponse.json();
    assert.equal(manifest.name, 'Yitran ERP');
    assert.equal(manifest.short_name, 'Yitran ERP');
    assert.equal(manifest.description, 'Employee attendance with live photo and location verification.');
    assert.equal(manifest.id, '/');
    assert.equal(manifest.start_url, '/?source=pwa');
    assert.equal(manifest.scope, '/');
    assert.equal(manifest.display, 'standalone');
    assert.equal(manifest.orientation, 'any');
    assert.equal(manifest.lang, 'en');
    assert.equal(manifest.theme_color, '#eef4f9');
    assert.equal(manifest.background_color, '#eef4f9');
    assert.deepEqual(manifest.categories, ['business', 'productivity']);
    assert.deepEqual(manifest.icons.map((icon) => [icon.sizes, icon.purpose]), [
      ['192x192', 'any'],
      ['512x512', 'any'],
      ['512x512', 'maskable'],
    ]);

    const iconDimensions = new Map([
      ['assets/icons/icon-192.png', [192, 192]],
      ['assets/icons/icon-512.png', [512, 512]],
      ['assets/icons/icon-maskable-512.png', [512, 512]],
      ['assets/icons/apple-touch-icon.png', [180, 180]],
    ]);
    for (const icon of manifest.icons) {
      const iconUrl = new URL(icon.src, `${app.baseUrl}/`);
      const assetPath = iconUrl.pathname.slice(1);
      assert.deepEqual(iconDimensions.get(assetPath), icon.sizes.split('x').map(Number), icon.src);
    }
    for (const [assetPath, [width, height]] of iconDimensions) {
      const file = fs.readFileSync(path.join(ROOT, assetPath));
      assert.equal(file.toString('hex', 0, 8), '89504e470d0a1a0a');
      assert.equal(file.readUInt32BE(16), width, `${assetPath} width`);
      assert.equal(file.readUInt32BE(20), height, `${assetPath} height`);
      assert.ok(file.length < 40 * 1024, `${assetPath} must be under 40 KB`);
      const response = await fetch(`${app.baseUrl}/${assetPath}`);
      assert.equal(response.status, 200, assetPath);
      assert.match(response.headers.get('content-type'), /image\/png/);
    }

    const workerResponse = await fetch(`${app.baseUrl}/sw.js`);
    assert.equal(workerResponse.status, 200);
    assert.match(workerResponse.headers.get('content-type'), /javascript/);
    assert.equal(workerResponse.headers.get('cache-control'), 'no-cache');
    assert.ok(workerResponse.headers.get('etag'));
    const worker = await workerResponse.text();
    assert.match(worker, /if \(event\.request\.mode !== 'navigate'\) return/);
    assert.match(worker, /cache\.addAll\(PRECACHE_URLS\)/);
    assert.doesNotMatch(worker, /\/api(?:\/|['"])/);
    assert.match(worker, /\/offline\.html/);
    assert.match(worker, /\/assets\/icons\/icon-192\.png/);

    const offline = await fetch(`${app.baseUrl}/offline.html`);
    assert.equal(offline.status, 200);
    assert.match(offline.headers.get('content-type'), /text\/html/);
    const offlineMarkup = await offline.text();
    assert.match(offlineMarkup, /You're offline/);
    assert.match(offlineMarkup, /Yitran ERP needs an internet connection to record attendance/);
    assert.match(offlineMarkup, /<a href="\/">Try again<\/a>/);

    const unlisted = await fetch(`${app.baseUrl}/assets/icons/not-allowed.png`);
    assert.equal(unlisted.status, 404);
  });

  const previousDisableValue = process.env.DISABLE_SERVICE_WORKER;
  try {
    process.env.DISABLE_SERVICE_WORKER = '1';
    await withServer(t, async (app) => {
      const disabledWorker = await fetch(`${app.baseUrl}/sw.js`);
      assert.equal(disabledWorker.status, 200);
      assert.equal(disabledWorker.headers.get('cache-control'), 'no-cache');
      const disabledSource = await disabledWorker.text();
      assert.match(disabledSource, /self\.registration\.unregister\(\)/);
      assert.match(disabledSource, /caches\.delete\(key\)/);
      const disabledHandlers = new Map();
      const remainingCaches = new Set(['yitran-pwa-v1', 'stale-cache']);
      let unregistered = false;
      vm.runInNewContext(disabledSource, {
        self: {
          addEventListener(type, listener) { disabledHandlers.set(type, listener); },
          async skipWaiting() {},
          registration: { async unregister() { unregistered = true; } },
        },
        caches: {
          async keys() { return [...remainingCaches]; },
          async delete(key) { return remainingCaches.delete(key); },
        },
      });
      let disabledInstall;
      disabledHandlers.get('install')({ waitUntil(promise) { disabledInstall = promise; } });
      await disabledInstall;
      let disabledActivate;
      disabledHandlers.get('activate')({ waitUntil(promise) { disabledActivate = promise; } });
      await disabledActivate;
      assert.equal(unregistered, true);
      assert.deepEqual([...remainingCaches], []);
    });
  } finally {
    if (previousDisableValue === undefined) delete process.env.DISABLE_SERVICE_WORKER;
    else process.env.DISABLE_SERVICE_WORKER = previousDisableValue;
  }
});

test('service worker only handles navigations and retains only the offline page and icon', async () => {
  const source = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  assert.doesNotMatch(source, /\/api|\/photos?/i);
  const handlers = new Map();
  const cacheEntries = new Map();
  const cachesMock = {
    async open(name) {
      if (!cacheEntries.has(name)) cacheEntries.set(name, new Set());
      const entries = cacheEntries.get(name);
      return { async addAll(urls) { urls.forEach((url) => entries.add(url)); } };
    },
    async keys() { return [...cacheEntries.keys()]; },
    async delete(name) { return cacheEntries.delete(name); },
    async match(url) { return cacheEntries.get('yitran-pwa-v1')?.has(url) ? new Response('offline') : undefined; },
  };
  vm.runInNewContext(source, {
    self: {
      addEventListener(type, listener) { handlers.set(type, listener); },
      clients: { async claim() {} },
    },
    caches: cachesMock,
    fetch: async () => new Response('<title>updated index</title>'),
    Response,
  });

  let installPromise;
  handlers.get('install')({ waitUntil(promise) { installPromise = promise; } });
  await installPromise;
  cacheEntries.set('old-cache', new Set(['/stale']));
  let activatePromise;
  handlers.get('activate')({ waitUntil(promise) { activatePromise = promise; } });
  await activatePromise;
  const expectedEntries = ['/offline.html', '/assets/icons/icon-192.png'];
  assert.deepEqual(await cachesMock.keys(), ['yitran-pwa-v1']);
  assert.deepEqual([...cacheEntries.get('yitran-pwa-v1')], expectedEntries);

  for (const request of [
    { mode: 'cors', url: 'https://yitran.test/api/logout' },
    { mode: 'no-cors', url: 'https://yitran.test/assets/attendance-photo.jpg' },
    { mode: 'no-cors', url: 'https://yitran.test/app.js' },
  ]) {
    let intercepted = false;
    handlers.get('fetch')({ request, respondWith() { intercepted = true; } });
    assert.equal(intercepted, false, request.url);
  }
  let navigationResponse;
  handlers.get('fetch')({
    request: { mode: 'navigate', url: 'https://yitran.test/?source=pwa' },
    respondWith(promise) { navigationResponse = promise; },
  });
  assert.match(await (await navigationResponse).text(), /updated index/);
  assert.deepEqual([...cacheEntries.get('yitran-pwa-v1')], expectedEntries);

  let signOutIntercepted = false;
  handlers.get('fetch')({
    request: { mode: 'cors', url: 'https://yitran.test/api/logout' },
    respondWith() { signOutIntercepted = true; },
  });
  assert.equal(signOutIntercepted, false);
  assert.deepEqual([...cacheEntries.get('yitran-pwa-v1')], expectedEntries);
});

test('temporary-password refresh and remember-login code retain first-login and storage safety', async (t) => {
  const appSource = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const bootSource = fs.readFileSync(path.join(ROOT, 'boot.js'), 'utf8');
  assert.match(appSource, /data\.user\?\.mustChangePassword/);
  assert.match(appSource, /await showPasswordReminderIfDue\(true\)/);
  assert.doesNotMatch(appSource, /window\.localStorage\.setItem\([^\\n]*password/i);
  assert.doesNotMatch(appSource, /localStorage[^\\n]*(setItem|JSON\.stringify)[^\\n]*password/i);
  assert.match(bootSource, /yitran-session-hint/);
  assert.match(bootSource, /Object\.hasOwn\(parsed,\s*['"]password['"]\)/);
  assert.doesNotMatch(bootSource, /window\.localStorage\.setItem\([^\\n]*password/i);
});

test('performance delivery exposes no selfie bytes and serves private photo endpoint', async (t) => {
  await withServer(t, async (app) => {
    const adminCookie = await createAdmin(app);
    const employeeCookie = await createEmployee(app, adminCookie, 'EMP-PHOTO');
    const employeeTwo = await createEmployee(app, adminCookie, 'EMP-PHOTO-TWO');

    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0xff, 0xd9]);
    const validPhoto = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
    const punch = await app.request('/api/attendance', {
      method: 'POST',
      cookie: employeeCookie,
      body: attendanceBody('check-in', SITE_ONE, { photo: validPhoto }),
    });
    assert.equal(punch.status, 201);
    assert.equal(Object.hasOwn(punch.payload.record.checkIn, 'photo'), false);
    assert.match(punch.payload.record.checkIn.photoUrl, /^\/api\/attendance\/photo\?/);

    const employeeBootstrap = await app.request('/api/bootstrap', { cookie: employeeCookie });
    const adminBootstrap = await app.request('/api/bootstrap', { cookie: adminCookie });
    assert.equal(Object.hasOwn(employeeBootstrap.payload.records[0].checkIn, 'photo'), false);
    assert.equal(Object.hasOwn(adminBootstrap.payload.records[0].checkIn, 'photo'), false);
    assert.equal(JSON.stringify(employeeBootstrap.payload).includes(validPhoto), false);

    const photoUrl = new URL(punch.payload.record.checkIn.photoUrl, app.baseUrl);
    const unauthenticated = await fetch(photoUrl);
    assert.equal(unauthenticated.status, 401);

    const ownHeaders = { Cookie: employeeCookie };
    const own = await fetch(photoUrl, { headers: ownHeaders });
    assert.equal(own.status, 200);
    assert.match(own.headers.get('content-type'), /image\/jpeg/);
    assert.equal(own.headers.get('cache-control'), 'private, no-cache');
    assert.ok(own.headers.get('etag'));
    assert.deepEqual(Buffer.from(await own.arrayBuffer()), jpeg);

    const cached = await fetch(photoUrl, {
      headers: { ...ownHeaders, 'If-None-Match': own.headers.get('etag') },
    });
    assert.equal(cached.status, 304);

    const other = await fetch(photoUrl, { headers: { Cookie: employeeTwo } });
    assert.equal(other.status, 404);
    const otherPayload = await other.json();
    const missing = await fetch(`${app.baseUrl}/api/attendance/photo?recordId=missing&punch=check-in`, {
      headers: { Cookie: employeeTwo },
    });
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), otherPayload);

    const badPunch = await fetch(`${app.baseUrl}/api/attendance/photo?recordId=${punch.payload.record.id}&punch=gallery`, {
      headers: { Cookie: employeeCookie },
    });
    assert.equal(badPunch.status, 400);
    const badId = await fetch(`${app.baseUrl}/api/attendance/photo?recordId=missing&punch=check-in`, {
      headers: { Cookie: employeeCookie },
    });
    assert.equal(badId.status, 404);

    const other304 = await fetch(photoUrl, {
      headers: { Cookie: employeeTwo, 'If-None-Match': own.headers.get('etag') },
    });
    assert.equal(other304.status, 404);

    const admin = await fetch(photoUrl, { headers: { Cookie: adminCookie } });
    assert.equal(admin.status, 200);

    const health = await fetch(`${app.baseUrl}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });
  });
});

test('announcement clock and audience helpers include only scheduled window and matching employees', () => {
  const now = new Date('2026-11-30T10:00:00.000Z');
  const announcement = {
    startsAt: '2026-11-30T10:00:00.000Z',
    expiresAt: '2026-12-01T10:00:00.000Z',
    endedAt: null,
    audience: { employeeIds: ['EMP-1'] },
  };
  assert.equal(announcementStatus(announcement, now), 'active');
  assert.equal(activeForEmployee(announcement, 'EMP-1', now), true);
  assert.equal(activeForEmployee(announcement, 'EMP-2', now), false);
  assert.equal(announcementStatus({ ...announcement, startsAt: '2026-12-01T11:00:00.000Z' }, now), 'scheduled');
  assert.equal(announcementStatus({ ...announcement, endedAt: '2026-11-30T09:00:00.000Z' }, now), 'ended');
  assert.equal(announcementStatus({ ...announcement, expiresAt: '2026-11-30T09:00:00.000Z' }, now), 'ended');
});

test('announcement routes enforce roles, audience, active read state, and employee counts', async (t) => {
  await withServer(t, async (app) => {
    assert.equal((await app.request('/api/admin/announcements')).status, 401);
    const adminCookie = await createAdmin(app);
    const employeeOne = await createEmployee(app, adminCookie, 'EMP-ANNOUNCE-1');
    const employeeTwo = await createEmployee(app, adminCookie, 'EMP-ANNOUNCE-2');
    const employeeOneId = (await app.request('/api/me', { cookie: employeeOne })).payload.user.id;
    const employeeTwoId = (await app.request('/api/me', { cookie: employeeTwo })).payload.user.id;
    const bootstrapBefore = await app.request('/api/bootstrap', { cookie: employeeOne });
    const bootstrapPayloadSize = JSON.stringify({ ...bootstrapBefore.payload, revision: 0 }).length;
    const revisionBeforeCreate = (await app.request('/api/updates', { cookie: adminCookie })).payload.revision;
    assert.equal((await app.request('/api/admin/announcements', { cookie: employeeOne })).status, 403);

    const create = (body) => app.request('/api/admin/announcements', {
      method: 'POST', cookie: adminCookie,
      body: { title: '  Team\u0000 update  ', body: 'Line one\u0001\nLine two', priority: 'normal', durationDays: 7, ...body },
    });
    const all = await create({});
    const targeted = await create({ audience: { employeeIds: [employeeOneId] }, priority: 'important' });
    const scheduled = await create({ startsAt: new Date(Date.now() + 60_000).toISOString() });
    const untilDate = new Date(`${currentKolkataDate()}T12:00:00Z`);
    untilDate.setUTCDate(untilDate.getUTCDate() + 4);
    const until = await create({ durationDays: undefined, untilDate: untilDate.toISOString().slice(0, 10), audience: { employeeIds: [] } });
    assert.equal(all.status, 201);
    assert.equal(all.payload.announcement.title, 'Team update');
    assert.equal(all.payload.announcement.body, 'Line one\nLine two');
    const revisionAfterCreate = (await app.request('/api/updates', { cookie: adminCookie })).payload.revision;
    assert.ok(revisionAfterCreate > revisionBeforeCreate);
    assert.equal(targeted.status, 201);
    assert.equal(scheduled.status, 201);
    assert.equal(until.status, 201);
    assert.equal(until.payload.announcement.expiresAt, `${untilDate.toISOString().slice(0, 10)}T18:29:59.999Z`);

    const employeeOneNotifications = await app.request('/api/notifications', { cookie: employeeOne });
    const employeeTwoNotifications = await app.request('/api/notifications', { cookie: employeeTwo });
    assert.equal(employeeOneNotifications.status, 200, JSON.stringify(employeeOneNotifications.payload));
    assert.equal(employeeTwoNotifications.status, 200, JSON.stringify(employeeTwoNotifications.payload));
    const employeeOneItems = employeeOneNotifications.payload.items;
    const employeeTwoItems = employeeTwoNotifications.payload.items;
    assert.deepEqual(employeeOneItems.filter((item) => item.type === 'announcement').map((item) => item.id).sort(), [all.payload.announcement.id, targeted.payload.announcement.id].sort());
    assert.deepEqual(employeeTwoItems.filter((item) => item.type === 'announcement').map((item) => item.id), [all.payload.announcement.id]);
    assert.ok(employeeOneItems.some((item) => item.id === 'virtual:employee-details-deadline'));
    assert.equal(employeeOneItems.find((item) => item.id === all.payload.announcement.id).read, false);

    const beforeRead = (await app.request('/api/updates', { cookie: adminCookie })).payload;
    await app.request('/api/notifications/read-all', { method: 'POST', cookie: employeeOne });
    const afterRead = (await app.request('/api/updates', { cookie: adminCookie })).payload;
    assert.equal(afterRead.revision, beforeRead.revision);
    assert.ok(afterRead.notificationRevision > beforeRead.notificationRevision);
    assert.equal((await app.request('/api/notifications', { cookie: employeeOne })).payload.items.every((item) => item.read), true);
    assert.equal((await app.request('/api/notifications', { cookie: employeeTwo })).payload.items[0].read, false);
    await app.request('/api/notifications/read-all', { method: 'POST', cookie: employeeTwo });

    const ended = await app.request(`/api/admin/announcements/${scheduled.payload.announcement.id}`, {
      method: 'PATCH', cookie: adminCookie, body: { endedAt: new Date().toISOString() },
    });
    assert.equal(ended.status, 200);
    const adminList = await app.request('/api/admin/announcements', { cookie: adminCookie });
    assert.equal(adminList.payload.announcements.find((item) => item.id === scheduled.payload.announcement.id).status, 'ended');
    assert.equal(adminList.payload.announcements.find((item) => item.id === all.payload.announcement.id).seenCount, 2);
    assert.equal(adminList.payload.announcements.find((item) => item.id === all.payload.announcement.id).totalEmployees, 2);

    await app.request(`/api/employees/${encodeURIComponent(employeeTwoId)}`, {
      method: 'PATCH', cookie: adminCookie, body: { active: false },
    });
    const afterDeactivate = await app.request('/api/admin/announcements', { cookie: adminCookie });
    assert.equal(afterDeactivate.payload.announcements.find((item) => item.id === all.payload.announcement.id).seenCount, 1);
    assert.equal(afterDeactivate.payload.announcements.find((item) => item.id === all.payload.announcement.id).totalEmployees, 1);

    const bootstrap = await app.request('/api/bootstrap', { cookie: employeeOne });
    assert.equal(JSON.stringify({ ...bootstrap.payload, revision: 0 }).length, bootstrapPayloadSize);
    assert.equal(Object.hasOwn(bootstrap.payload, 'announcements'), false);
    assert.equal(Object.hasOwn(bootstrap.payload, 'notifications'), false);
    const audit = await app.request('/api/admin/audit', { cookie: adminCookie });
    assert.ok(audit.payload.entries.some((entry) => entry.action === 'announcement.create'));
    assert.ok(audit.payload.entries.some((entry) => entry.action === 'announcement.end'));
  });
});

test('announcement attachment uploads validate bytes and downloads use safe headers', async (t) => {
  await withServer(t, async (app) => {
    const adminCookie = await createAdmin(app);
    const employeeCookie = await createEmployee(app, adminCookie, 'EMP-ATTACHMENT');
    const created = await app.request('/api/admin/announcements', {
      method: 'POST', cookie: adminCookie,
      body: { title: 'Attachment', body: 'Download this', priority: 'normal', durationDays: 7 },
    });
    const id = created.payload.announcement.id;
    const pdf = Buffer.from('%PDF-1.4\n%%EOF');
    const uploaded = await app.requestRaw(`/api/admin/announcements/${id}/attachment`, {
      method: 'PUT', cookie: adminCookie, body: pdf,
      headers: { 'Content-Type': 'application/pdf', 'X-File-Name': '../../Quarterly report.pdf' },
    });
    assert.equal(uploaded.status, 200);
    const downloaded = await app.requestRaw(`/api/notifications/${id}/attachment`, { cookie: employeeCookie });
    assert.equal(downloaded.status, 200);
    assert.equal(downloaded.headers.get('content-type'), 'application/pdf');
    assert.equal(downloaded.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(downloaded.headers.get('cache-control'), 'private, no-store');
    assert.equal(downloaded.headers.get('content-security-policy'), "sandbox; default-src 'none'");
    assert.match(downloaded.headers.get('content-disposition'), /filename="Quarterly report\.pdf"/);
    assert.ok(downloaded.headers.get('etag'));
    assert.deepEqual(downloaded.body, pdf);
    const audit = await app.request('/api/admin/audit', { cookie: adminCookie });
    assert.ok(audit.payload.entries.some((entry) => entry.action === 'announcement.update'));

    const unsafe = await app.requestRaw(`/api/admin/announcements/${id}/attachment`, {
      method: 'PUT', cookie: adminCookie,
      body: Buffer.from('%PDF-1.4\n/JavaScript\n%%EOF'),
      headers: { 'Content-Type': 'application/pdf' },
    });
    assert.equal(unsafe.status, 400);
    const wrongType = await app.requestRaw(`/api/admin/announcements/${id}/attachment`, {
      method: 'PUT', cookie: adminCookie, body: Buffer.from('not an image'),
      headers: { 'Content-Type': 'image/jpeg' },
    });
    assert.equal(wrongType.status, 415);
    const oversized = await app.requestRaw(`/api/admin/announcements/${id}/attachment`, {
      method: 'PUT', cookie: adminCookie, body: Buffer.alloc(2 * 1024 * 1024 + 1),
      headers: { 'Content-Type': 'image/png' },
    });
    assert.equal(oversized.status, 413);
    await app.request(`/api/admin/announcements/${id}`, {
      method: 'PATCH', cookie: adminCookie, body: { endedAt: new Date().toISOString() },
    });
    const endedAttachment = await app.requestRaw(`/api/notifications/${id}/attachment`, { cookie: employeeCookie });
    assert.equal(endedAttachment.status, 404);
  });
});

test('post-login dialog queue preserves priority and runs only on a fresh sign-in', () => {
  const source = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const queue = source.match(/async function runPostLoginDialogQueue\(\) \{([\s\S]*?)\n\}/)?.[1];
  assert.ok(queue);
  const priorityOne = queue.indexOf('showPasswordReminderIfDue');
  const priorityTwo = queue.indexOf('queueEmployeeDetailsDialog');
  const priorityThree = queue.indexOf('notificationItems.filter');
  const priorityFour = queue.indexOf('showFreshInstallDialog');
  assert.ok(priorityOne < priorityTwo && priorityTwo < priorityThree && priorityThree < priorityFour);
  assert.match(queue, /!freshSignInPending/);
  assert.match(source, /freshSignInPending = true;/);
  assert.match(source, /freshNotificationDeliveryPending = loginRole === 'employee'/);
  assert.match(source, /\/api\/notifications\?freshLogin=1/);
});

test('employee deadline countdown stays visible after profile data loads', () => {
  const source = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const update = source.match(/function updateProfileDeadlineCountdown\(\) \{([\s\S]*?)\n\}/)?.[1];
  assert.ok(update);
  const targets = update.match(/const targets = \[([\s\S]*?)\]\.filter\(Boolean\);/)?.[1];
  assert.ok(targets);
  assert.doesNotMatch(targets, /profileDeadlineDialogCountdown/);
  assert.match(update, /\$\('#profileDeadlineDialogCountdown'\)\.hidden = false;/);
});

test('employee detail validators use Verhoeff, server dates, and IST employment boundaries', () => {
  const aadhaar = validAadhaar();
  assert.equal(isVerhoeffValid(aadhaar), true);
  assert.equal(isVerhoeffValid(`${aadhaar.slice(0, 11)}${(Number(aadhaar[11]) + 1) % 10}`), false);
  assert.equal(normaliseAadhaar(` ${aadhaar.slice(0, 4)}-${aadhaar.slice(4, 8)}-${aadhaar.slice(8)} `), aadhaar);
  assert.equal(formatAadhaar(aadhaar), `${aadhaar.slice(0, 4)} ${aadhaar.slice(4, 8)} ${aadhaar.slice(8)}`);
  assert.equal(normaliseAadhaar(`1${aadhaar.slice(1)}`), null);

  const today = '2026-12-01';
  const valid = validateProfileFields({
    dateOfBirth: '2000-12-01',
    bloodGroup: 'AB+',
    joiningDate: '2016-12-01',
    aadhaarNumber: aadhaar,
    consent: true,
  }, new Date('2026-12-01T10:00:00.000Z'), true);
  assert.equal(valid.error, undefined);
  assert.equal(validateProfileFields({
    dateOfBirth: '2010-12-01', bloodGroup: 'A+', joiningDate: '2024-01-01', aadhaarNumber: aadhaar, consent: true,
  }, new Date('2026-12-01T10:00:00.000Z'), true).error, 'Date of birth must show an age from 18 to 70.');
  assert.equal(validateProfileFields({
    dateOfBirth: '2000-12-01', bloodGroup: 'invalid', joiningDate: '2020-01-01', aadhaarNumber: aadhaar, consent: true,
  }, new Date('2026-12-01T10:00:00.000Z'), true).error, 'Choose a valid blood group.');
  const details = { status: 'draft', firstPromptedAt: '2026-12-01T00:00:00.000Z' };
  assert.equal(deadlineFor(details), '2026-12-04T00:00:00.000Z');
  details.extendedUntil = '2026-12-06T00:00:00.000Z';
  assert.equal(deadlineFor(details), details.extendedUntil);
  assert.equal(deadlineFor({ ...details, status: 'submitted' }), null);
  assert.equal(isEmployedOn({ endDate: today }, today), true);
  assert.equal(isEmployedOn({ endDate: today }, '2026-12-02'), false);

  assert.equal(formatCountdown(72 * 60 * 60 * 1000), '72 h 0 m 0 s');
  assert.equal(formatCountdown(71 * 60 * 60 * 1000 + 59 * 60 * 1000 + 59 * 1000), '71 h 59 m 59 s');
  assert.equal(formatCountdown(59 * 60 * 1000 + 59 * 1000), '59 m 59 s');
  assert.equal(formatCountdown(-(3 * 60 * 60 * 1000 + 12 * 60 * 1000)), 'Overdue by 3 h 12 m');
});

test('employee details accept PDF only for employee and administrator uploads', async (t) => {
  await withServer(t, async (app) => {
    const adminCookie = await createAdmin(app);
    const employeeCookie = await createEmployee(app, adminCookie, 'EMP-PDF-ONLY');
    const imageUpload = await app.requestRaw('/api/profile/documents/qualification', {
      method: 'PUT', cookie: employeeCookie,
      headers: { 'Content-Type': 'image/png', 'X-File-Name': 'qualification.png' },
      body: await makeReadableDocumentImage(),
    });
    assert.equal(imageUpload.status, 422);
    assert.equal(JSON.parse(imageUpload.body.toString()).code, 'EMPLOYEE_DOCUMENT_REJECTED');
    assert.match(JSON.parse(imageUpload.body.toString()).error, /require a PDF/i);
    const photoUpload = await app.requestRaw('/api/profile/documents/resume', {
      method: 'PUT', cookie: employeeCookie,
      headers: { 'Content-Type': 'image/jpeg', 'X-File-Name': 'resume.jpg' },
      body: await makeReadableDocumentImage(),
    });
    assert.equal(photoUpload.status, 422);
    assert.equal(JSON.parse(photoUpload.body.toString()).code, 'EMPLOYEE_DOCUMENT_REJECTED');
    const imageRejectedDetails = await app.request('/api/profile/details', { cookie: employeeCookie });
    assert.equal(imageRejectedDetails.payload.documents.find((item) => item.kind === 'qualification')
      .qualityIssue.reason, 'DOCUMENT_PDF_REQUIRED');
    const imageRejectedNotification = (await app.request('/api/notifications', { cookie: employeeCookie }))
      .payload.items.find((item) => item.type === 'profile_document_rejected');
    assert.match(imageRejectedNotification.body, /JPG and PNG uploads are not accepted/i);
    assert.match(imageRejectedNotification.body, /Upload a valid PDF/i);

    const unrelatedPdf = await app.requestRaw('/api/profile/documents/qualification', {
      method: 'PUT', cookie: employeeCookie,
      headers: { 'Content-Type': 'application/pdf', 'X-File-Name': 'wrong-document.pdf' },
      body: makePdf('Employment history and work experience'),
    });
    assert.equal(unrelatedPdf.status, 422);
    assert.equal(JSON.parse(unrelatedPdf.body.toString()).code, 'EMPLOYEE_DOCUMENT_REJECTED');
    const rejectedDetails = await app.request('/api/profile/details', { cookie: employeeCookie });
    assert.equal(rejectedDetails.payload.documents.find((item) => item.kind === 'qualification').qualityIssue.reason, 'DOCUMENT_TYPE_MISMATCH');
    const pdf = makePdf('University qualification certificate');
    const employeePdf = await app.requestRaw('/api/profile/documents/qualification', {
      method: 'PUT', cookie: employeeCookie,
      headers: { 'Content-Type': 'application/pdf', 'X-File-Name': 'qualification.pdf' },
      body: pdf,
    });
    assert.equal(employeePdf.status, 200, employeePdf.body.toString());
    const employeeDetails = await app.request('/api/profile/details', { cookie: employeeCookie });
    const qualification = employeeDetails.payload.documents.find((item) => item.kind === 'qualification');
    assert.equal(qualification.mime, 'application/pdf');
    assert.equal(qualification.qualityIssue, null);

    const employeeId = (await app.request('/api/me', { cookie: employeeCookie })).payload.user.id;
    const adminImage = await app.requestRaw(
      `/api/admin/employees/${encodeURIComponent(employeeId)}/documents/resume`,
      {
        method: 'PUT',
        cookie: adminCookie,
        headers: { 'Content-Type': 'image/png', 'X-File-Name': 'resume.png' },
        body: await makeReadableDocumentImage(),
      },
    );
    assert.equal(adminImage.status, 422);
    assert.equal(JSON.parse(adminImage.body.toString()).code, 'EMPLOYEE_DOCUMENT_REJECTED');
    const adminPdf = await app.requestRaw(
      `/api/admin/employees/${encodeURIComponent(employeeId)}/documents/resume`,
      {
        method: 'PUT',
        cookie: adminCookie,
        headers: { 'Content-Type': 'application/pdf', 'X-File-Name': 'resume.pdf' },
        body: makePdf('Employment history and experience'),
      },
    );
    assert.equal(adminPdf.status, 200, adminPdf.body.toString());
    const adminDetails = await app.request(`/api/admin/employees/${encodeURIComponent(employeeId)}/details`, {
      cookie: adminCookie,
    });
    assert.equal(adminDetails.payload.documents.find((item) => item.kind === 'resume').mime, 'application/pdf');
    assert.equal((await app.request('/api/notifications', { cookie: employeeCookie })).payload.items
      .some((item) => item.type === 'profile_document_rejected'), false);
  });
});

test('startup rejects legacy employee JPG files and requests PDF replacement', async (t) => {
  const employeeId = 'EMP-LEGACY-QUALITY';
  const password = 'legacy-quality-password';
  const documentId = crypto.randomUUID();
  const image = await sharp(await makeReadableDocumentImage()).jpeg().toBuffer();
  const hash = crypto.createHash('sha256').update(image).digest('hex');
  const initialState = {
    users: [authenticatedEmployee(employeeId, password)],
    records: [],
    employeeDetails: {
      [employeeId]: {
        status: 'submitted',
        version: 3,
        documents: {
          qualification: {
            docId: documentId,
            name: 'qualification.jpg',
            mime: 'image/jpeg',
            size: image.length,
            createdAt: new Date().toISOString(),
          },
        },
      },
    },
    profileEnforcement: 'off',
  };
  await withServer(t, async (app, dataDirectory) => {
    const login = await app.request('/api/login', {
      method: 'POST',
      body: { username: employeeId, password, role: 'employee' },
    });
    assert.equal(login.status, 200);
    const details = await app.request('/api/profile/details', { cookie: login.cookie });
    const rejectedDocument = details.payload.documents.find((item) => item.kind === 'qualification');
    assert.equal(details.payload.status, 'submitted');
    assert.equal(details.payload.completionStatus, 'draft');
    assert.equal(rejectedDocument.name, null);
    assert.equal(rejectedDocument.qualityIssue.reason, 'DOCUMENT_PDF_REQUIRED');
    assert.match(rejectedDocument.qualityIssue.message, /saved JPG.*require a PDF/i);
    const notification = await app.request('/api/notifications', { cookie: login.cookie });
    const pendingNotice = notification.payload.items.find((item) => item.type === 'profile_document_rejected');
    assert.ok(pendingNotice);
    assert.equal(pendingNotice.correctionDeadline, null);
    assert.match(pendingNotice.body, /upload a PDF/i);
    assert.match(pendingNotice.body, /starts when you next sign in/i);
    assert.equal(fs.existsSync(path.join(dataDirectory, 'documents', `${documentId}.json`)), false);

    const adminCookie = await createAdmin(app);
    const inProgress = await app.request('/api/admin/profile-completion', { cookie: adminCookie });
    assert.equal(inProgress.payload.summary.completed, 0);
    assert.equal(inProgress.payload.summary.inProgress, 1);
    assert.equal(inProgress.payload.employees[0].status, 'draft');

    const deliveredNotice = await app.request('/api/notifications?freshLogin=1', { cookie: login.cookie });
    const deliveredIssue = deliveredNotice.payload.items.find((item) => item.type === 'profile_document_rejected');
    const correctionMs = Date.parse(deliveredIssue.correctionDeadline) - Date.now();
    assert.ok(correctionMs > 11.9 * 60 * 60 * 1000 && correctionMs <= 12 * 60 * 60 * 1000);
    assert.match(deliveredIssue.body, /Upload a valid PDF by/);
    const timedInProgress = await app.request('/api/admin/profile-completion', { cookie: adminCookie });
    assert.equal(timedInProgress.payload.employees[0].documentCorrectionDeadline, deliveredIssue.correctionDeadline);

    const replacement = await app.requestRaw('/api/profile/documents/qualification', {
      method: 'PUT',
      cookie: login.cookie,
      headers: { 'Content-Type': 'application/pdf', 'X-File-Name': 'replacement.pdf' },
      body: makePdf('Updated qualification'),
    });
    assert.equal(replacement.status, 200);
    const replacementPayload = JSON.parse(replacement.body.toString());
    assert.equal(replacementPayload.status, 'submitted');
    assert.equal(replacementPayload.documents.find((item) => item.kind === 'qualification').qualityIssue, null);
    const completed = await app.request('/api/admin/profile-completion', { cookie: adminCookie });
    assert.equal(completed.payload.summary.completed, 1);
    assert.equal(completed.payload.summary.inProgress, 0);
  }, initialState, {
    prepareData: async (dataDirectory) => {
      const documentsDirectory = path.join(dataDirectory, 'documents');
      fs.mkdirSync(documentsDirectory, { recursive: true });
      fs.writeFileSync(path.join(documentsDirectory, `${documentId}.json`), JSON.stringify({
        id: documentId,
        ownerId: employeeId,
        kind: 'employee-qualification',
        mime: 'image/png',
        size: image.length,
        sha256: hash,
        data: image.toString('base64'),
        createdAt: new Date().toISOString(),
      }));
    },
  });
});

test('repeat invalid documents block check-in for 72 non-Sunday hours without blocking check-out or admin policy settings', async (t) => {
  const employeeId = 'EMP-QUALITY-BLOCK';
  const password = 'quality-block-password';
  const adminPassword = 'quality-admin-password';
  const salt = '0123456789abcdef0123456789abcdef';
  const blockedUntil = null;
  const initialState = {
    users: [
      authenticatedEmployee(employeeId, password),
      {
        id: 'ADMIN-QUALITY',
        username: 'qualityadmin',
        name: 'Quality Admin',
        role: 'admin',
        active: true,
        salt,
        passwordHash: crypto.scryptSync(adminPassword, salt, 64).toString('hex'),
      },
    ],
    records: [],
    employeeDetails: {
      [employeeId]: {
        status: 'submitted',
        version: 2,
        documents: {},
        documentQualityIssues: {
          qualification: {
            kind: 'qualification',
            reason: 'IMAGE_BLANK',
            message: 'This image appears blank or lacks enough visible detail to review.',
            firstRejectedAt: new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString(),
            lastRejectedAt: new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString(),
            notifiedAt: new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString(),
            correctionDeadline: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
            attempts: 1,
            readAt: null,
          },
        },
        documentAttendanceBlockUntil: blockedUntil,
      },
    },
    profileEnforcement: 'block',
  };
  await withServer(t, async (app) => {
    const employeeLogin = await app.request('/api/login', {
      method: 'POST',
      body: { username: employeeId, password, role: 'employee' },
    });
    const adminLogin = await app.request('/api/login', {
      method: 'POST',
      body: { username: 'qualityadmin', password: adminPassword, role: 'admin' },
    });
    assert.equal(employeeLogin.status, 200);
    assert.equal(adminLogin.status, 200);
    const rejected = await app.requestRaw('/api/profile/documents/qualification', {
      method: 'PUT',
      cookie: employeeLogin.cookie,
      headers: { 'Content-Type': 'image/png', 'X-File-Name': 'qualification.png' },
      body: await makeBlankRedGradient(),
    });
    const rejectionPayload = JSON.parse(rejected.body.toString());
    assert.equal(rejected.status, 422);
    assert.ok(Date.parse(rejectionPayload.attendanceBlockedUntil) > Date.now());
    const rejectedDetails = await app.request('/api/profile/details', { cookie: employeeLogin.cookie });
    const rejectedIssue = rejectedDetails.payload.documents.find((item) => item.kind === 'qualification').qualityIssue;
    assert.ok(rejectedIssue.blockedAt);
    assert.equal(
      Date.parse(rejectionPayload.attendanceBlockedUntil),
      addDurationExcludingSundays(new Date(rejectedIssue.blockedAt), 72 * 60 * 60 * 1000).getTime(),
    );
    assert.match((await app.request('/api/notifications', { cookie: employeeLogin.cookie })).payload.items
      .find((item) => item.type === 'profile_document_rejected').body, /72 hours excluding Sundays/i);

    const setProfileEnforcementOff = await app.request('/api/admin/profile-enforcement', {
      method: 'POST',
      cookie: adminLogin.cookie,
      body: { profileEnforcement: 'off' },
    });
    assert.equal(setProfileEnforcementOff.status, 200);
    const blockedCheckIn = await app.request('/api/attendance', {
      method: 'POST',
      cookie: employeeLogin.cookie,
      body: { action: 'check-in' },
    });
    assert.equal(blockedCheckIn.status, 403);
    assert.equal(blockedCheckIn.payload.code, 'DOCUMENT_QUALITY_ATTENDANCE_BLOCK');
    const checkout = await app.request('/api/attendance', {
      method: 'POST',
      cookie: employeeLogin.cookie,
      body: attendanceBody('check-out'),
    });
    assert.equal(checkout.status, 409);
    assert.match(checkout.payload.error, /Check in before checking out/i);

    const validReplacement = await app.requestRaw('/api/profile/documents/qualification', {
      method: 'PUT',
      cookie: employeeLogin.cookie,
      headers: { 'Content-Type': 'application/pdf', 'X-File-Name': 'qualification.pdf' },
      body: makePdf('Updated qualification'),
    });
    assert.equal(validReplacement.status, 200);
    const validReplacementPayload = JSON.parse(validReplacement.body.toString());
    assert.ok(Date.parse(validReplacementPayload.documentAttendanceBlockedUntil) > Date.now());
  }, initialState);
});

test('employee details are plaintext, role-scoped, versioned, and deletable', async (t) => {
  await withServer(t, async (app, dataDirectory) => {
    const adminCookie = await createAdmin(app);
    const employeeCookie = await createEmployee(app, adminCookie, 'EMP-DETAILS-1');
    const employee = (await app.request('/api/me', { cookie: employeeCookie })).payload.user;
    const initial = await app.request('/api/profile/details', { cookie: employeeCookie });
    assert.equal(initial.status, 200);
    assert.equal(initial.payload.status, 'not_started');
    assert.ok(Date.parse(initial.payload.dueAt) > Date.now());
    assert.equal((await app.request('/api/admin/employees/unknown/details')).status, 401);
    assert.equal((await app.request(`/api/admin/employees/${encodeURIComponent(employee.id)}/details`, { cookie: employeeCookie })).status, 403);

    const aadhaar = validAadhaar();
    const formatted = formatAadhaar(aadhaar);
    const currentDate = currentKolkataDate();
    const [year, month, day] = currentDate.split('-').map(Number);
    const dob = new Date(Date.UTC(year - 26, month - 1, day)).toISOString().slice(0, 10);
    const joined = new Date(Date.UTC(year - 5, month - 1, day)).toISOString().slice(0, 10);
    const draft = await app.request('/api/profile/details', {
      method: 'PUT',
      cookie: employeeCookie,
      body: { dateOfBirth: dob, bloodGroup: 'B+', joiningDate: joined, aadhaarNumber: ` ${formatted.replace(/ /g, '-') } `, consent: true },
    });
    assert.equal(draft.status, 200, JSON.stringify(draft.payload));
    assert.equal(draft.payload.status, 'draft');
    assert.equal(draft.payload.fields.aadhaarNumber, formatted);
    assert.equal((await app.request('/api/bootstrap', { cookie: employeeCookie })).payload.employees.length, 0);

    const badPdf = await app.requestRaw(`/api/profile/documents/aadhaarCard`, {
      method: 'PUT', cookie: employeeCookie, headers: { 'Content-Type': 'application/pdf', 'X-File-Name': 'bad.pdf' },
      body: Buffer.from('%PDF-1.4\n/JavaScript\n'),
    });
    assert.equal(badPdf.status, 422);
    assert.equal(JSON.parse(badPdf.body.toString()).code, 'EMPLOYEE_DOCUMENT_REJECTED');
    const badType = await app.requestRaw('/api/profile/documents/resume', {
      method: 'PUT', cookie: employeeCookie, headers: { 'Content-Type': 'application/pdf' }, body: Buffer.from('not a document'),
    });
    assert.equal(badType.status, 415);
    for (const [kind, body, name, mime] of [
      ['aadhaarCard', makePdf('Aadhaar identification card'), 'aadhaar.pdf', 'application/pdf'],
      ['qualification', makePdf('University qualification certificate'), 'qualification.pdf', 'application/pdf'],
      ['resume', makePdf('Employment history and experience'), 'resume.pdf', 'application/pdf'],
    ]) {
      const upload = await app.requestRaw(`/api/profile/documents/${kind}`, {
        method: 'PUT', cookie: employeeCookie, headers: { 'Content-Type': mime, 'X-File-Name': name }, body,
      });
      assert.equal(upload.status, 200, upload.body.toString());
    }

    const stateText = fs.readFileSync(path.join(dataDirectory, 'attendance.json'), 'utf8');
    const storedState = JSON.parse(stateText);
    assert.equal(storedState.employeeDetails[employee.id].aadhaarNumber, aadhaar);
    assert.equal(stateText.includes(aadhaar), true);
    assert.equal(stateText.includes(formatted), false);
    assert.equal(stateText.includes('private-document-content'), false);
    const storedDocuments = fs.readdirSync(path.join(dataDirectory, 'documents'))
      .map((filename) => JSON.parse(fs.readFileSync(path.join(dataDirectory, 'documents', filename), 'utf8')));
    assert.ok(storedDocuments.some((document) => Buffer.from(document.data, 'base64')
      .equals(makePdf('Aadhaar identification card'))));

    const adminBootstrap = await app.request('/api/bootstrap', { cookie: adminCookie });
    const bootstrapText = JSON.stringify(adminBootstrap.payload);
    const employeeBootstrap = await app.request('/api/bootstrap', { cookie: employeeCookie });
    const employeeBootstrapText = JSON.stringify(employeeBootstrap.payload);
    for (const secret of [aadhaar, dob, joined, 'private-document-content']) {
      assert.equal(bootstrapText.includes(secret), false);
      assert.equal(employeeBootstrapText.includes(secret), false);
    }
    assert.equal(adminBootstrap.payload.employees[0].joiningDate, undefined);
    const appSource = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
    const exportStart = appSource.indexOf('function exportEmployeeRegister()');
    const exportEnd = appSource.indexOf('async function signOut()', exportStart);
    assert.ok(exportStart >= 0 && exportEnd > exportStart);
    assert.doesNotMatch(appSource.slice(exportStart, exportEnd), /dateOfBirth|bloodGroup|aadhaarNumber|joiningDate|employeeDetails/);
    const ownDocument = await app.requestRaw('/api/profile/documents/aadhaarCard', { cookie: employeeCookie });
    assert.equal(ownDocument.status, 200);
    assert.equal(ownDocument.headers.get('content-type'), 'application/pdf');
    assert.match(ownDocument.headers.get('content-disposition'), /^attachment;/);
    assert.equal(ownDocument.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(ownDocument.headers.get('cache-control'), 'private, no-store');
    assert.equal(ownDocument.headers.get('content-security-policy'), 'sandbox; default-src \'none\'');
    const storedDocumentId = storedState.employeeDetails[employee.id].documents.aadhaarCard.docId;
    const ownDocumentPreview = await app.requestRaw('/api/profile/documents/aadhaarCard?preview=1', { cookie: employeeCookie });
    assert.equal(ownDocumentPreview.status, 200);
    assert.match(ownDocumentPreview.headers.get('content-disposition'), /^inline;/);
    assert.deepEqual(ownDocumentPreview.body, Buffer.from(storedDocuments.find((item) => item.id === storedDocumentId).data, 'base64'));
    for (const staticPath of [
      '/data/attendance.json',
      `/data/documents/${storedDocumentId}.json`,
    ]) {
      assert.equal((await app.requestRaw(staticPath)).status, 404);
    }

    const updatedAadhaar = validAadhaar('34567890123');
    const updatedAadhaarDraft = await app.request('/api/profile/details', {
      method: 'PUT', cookie: employeeCookie, body: { aadhaarNumber: formatAadhaar(updatedAadhaar) },
    });
    assert.equal(updatedAadhaarDraft.status, 200);
    const submitted = await app.request('/api/profile/details/submit', { method: 'POST', cookie: employeeCookie });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.payload));
    assert.equal(submitted.payload.status, 'submitted');
    const lockedDraft = await app.request('/api/profile/details', {
      method: 'PUT', cookie: employeeCookie, body: { bloodGroup: 'O+' },
    });
    assert.equal(lockedDraft.status, 409);

    const adminDetails = await app.request(`/api/admin/employees/${encodeURIComponent(employee.id)}/details`, { cookie: adminCookie });
    assert.equal(adminDetails.status, 200);
    assert.equal(adminDetails.payload.fields.aadhaarNumber, formatAadhaar(updatedAadhaar));
    const version = adminDetails.payload.version;
    const newAadhaar = aadhaar;
    const adminUpdate = await app.request(`/api/admin/employees/${encodeURIComponent(employee.id)}/details`, {
      method: 'PUT', cookie: adminCookie,
      body: { version, dateOfBirth: dob, bloodGroup: 'AB-', joiningDate: joined, aadhaarNumber: formatAadhaar(newAadhaar) },
    });
    assert.equal(adminUpdate.status, 200, JSON.stringify(adminUpdate.payload));
    assert.equal(adminUpdate.payload.status, 'submitted');
    assert.equal(adminUpdate.payload.fields.aadhaarNumber, formatAadhaar(newAadhaar));
    const conflict = await app.request(`/api/admin/employees/${encodeURIComponent(employee.id)}/details`, {
      method: 'PUT', cookie: adminCookie, body: { version, bloodGroup: 'O+' },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.payload.code, 'VERSION_CONFLICT');
    assert.equal(conflict.payload.latest.fields.bloodGroup, 'AB-');

    const adminDocument = await app.requestRaw(`/api/admin/employees/${encodeURIComponent(employee.id)}/documents/aadhaarCard`, { cookie: adminCookie });
    assert.equal(adminDocument.status, 200);
    assert.equal(adminDocument.headers.get('content-type'), 'application/pdf');
    assert.match(adminDocument.headers.get('content-disposition'), /^inline;/);
    assert.equal(adminDocument.headers.get('content-security-policy'), "sandbox; default-src 'none'");
    const deniedAdminDocument = await app.requestRaw(`/api/admin/employees/${encodeURIComponent(employee.id)}/documents/aadhaarCard`, { cookie: employeeCookie });
    assert.equal(deniedAdminDocument.status, 403);
    const employeeNotifications = await app.request('/api/notifications', { cookie: employeeCookie });
    assert.ok(employeeNotifications.payload.items.some((item) => item.body === 'An administrator updated your employee details.'));

    const audit = await app.request('/api/admin/audit', { cookie: adminCookie });
    const detailViews = audit.payload.entries.filter((entry) => entry.action === 'details.view' && entry.targetId === employee.id);
    assert.equal(detailViews.length, 1);
    const detailAudits = audit.payload.entries.filter((entry) => entry.action === 'employee.details_edit');
    assert.ok(detailAudits.length > 0);
    const detailAuditText = JSON.stringify(detailAudits);
    const auditText = JSON.stringify(audit.payload.entries);
    for (const secret of [aadhaar, dob, joined, 'AB-', 'private-document-content']) {
      assert.equal(detailAuditText.includes(secret), false);
      assert.equal(auditText.includes(secret), false);
    }
    assert.match(detailAuditText, /bloodGroup, aadhaarNumber/);

    const completion = await app.request('/api/admin/profile-completion', { cookie: adminCookie });
    assert.equal(completion.status, 200);
    assert.equal(completion.payload.summary.completed, 1);
    const deleted = await app.request(`/api/employees/${encodeURIComponent(employee.id)}`, { method: 'DELETE', cookie: adminCookie });
    assert.equal(deleted.status, 200);
    const storedDetails = JSON.parse(fs.readFileSync(path.join(dataDirectory, 'attendance.json'), 'utf8'));
    assert.equal(Object.hasOwn(storedDetails.employeeDetails, employee.id), false);
    assert.equal(fs.readdirSync(path.join(dataDirectory, 'documents')).length, 0);
  });
});
