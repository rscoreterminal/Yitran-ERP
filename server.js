/* Daymark server: authentication, attendance, geofence checks, and static files. */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');
const { promisify } = require('node:util');
const ExcelJS = require('exceljs');
const { Pool } = require('pg');
const HOLIDAY_LISTS = require('./holiday-lists.js');
const { createDocumentStore, configureDocumentStore, MAX_DOCUMENT_BYTES, sniffDocument } = require('./document-store.js');
const { inspectEmployeeDocument } = require('./employee-document-quality.js');
const { verifyAadhaarPdf } = require('./aadhaar-document.js');
const {
  registerNotificationProvider,
  notificationProviders,
  cleanAnnouncementText,
  audienceMatches,
  announcementStatus,
  activeForEmployee,
} = require('./announcement-logic.js');
const {
  normaliseAadhaar,
  formatAadhaar,
  validDate: validDateOnly,
  istDate,
  validateProfileFields,
  isEmployedOn,
  deadlineFor,
} = require('./employee-details-logic.js');
const { buildBirthdayLists } = require('./birthday-logic.js');

const scrypt = promisify(crypto.scrypt);
const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT) || 3000;
const DATABASE_URL = process.env.DATABASE_URL;
const ROOT = __dirname;
const DATA_DIRECTORY = process.env.DAYMARK_DATA_DIR
  ? path.resolve(process.env.DAYMARK_DATA_DIR)
  : path.join(ROOT, 'data');
const DATABASE_FILE = path.join(DATA_DIRECTORY, 'attendance.json');
const POSTGRES_TABLE = 'daymark_app_state';
const SESSION_COOKIE = 'daymark_session';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const RESET_CODE_TTL_MS = 15 * 60 * 1000;
const CHECKOUT_MINIMUM_DELAY_MS = 10 * 60 * 1000;
const EMPLOYEE_DOCUMENT_CORRECTION_MS = 12 * 60 * 60 * 1000;
const EMPLOYEE_DOCUMENT_ATTENDANCE_BLOCK_MS = 72 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 1_500_000;
const MAX_PROFILE_PICTURE_LENGTH = 140_000;
const MAX_IMPORT_FILE_BYTES = 1_000_000;
const MAX_IMPORT_UNCOMPRESSED_BYTES = 20_000_000;
const MAX_IMPORT_ROWS = 1000;
const MAX_ANNOUNCEMENT_TEXT = 1000;
const PASSWORD_BYTES = 64;
const FIELD_ACTIVITY_CODES = new Set([
  'consumer_survey',
  'nic_installation',
  'dcu_installation',
  'equipment_maintenance',
  'other',
]);
const SEED_LOCATIONS = [
  {
    id: 'attendance-site-1',
    name: 'Attendance site 1',
    latitude: 23.842863,
    longitude: 91.276013,
    radiusMeters: 500,
  },
  {
    id: 'attendance-site-2',
    name: 'Attendance site 2',
    latitude: 23.840653,
    longitude: 91.284947,
    radiusMeters: 500,
  },
];
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};
const sessions = new Map();
const profileUploadEvents = new Map();
const birthdayReadEvents = new Map();
const MAX_BIRTHDAY_READS_PER_HOUR = 60;
let database;
let postgresPool;
let documentStore;
let mutationQueue = Promise.resolve();
let databaseRevision = 0;
let notificationReadRevision = 0;

function emptyDatabase() {
  return {
    users: [],
    records: [],
    customHolidays: [],
    passwordResetRequests: [],
    adminPasswordResetRequests: [],
    auditLog: [],
    announcements: [],
    notificationReads: [],
    employeeDetails: {},
    profileEnforcement: 'warn',
    employeeIdSequence: 0,
  };
}

function validateDatabase(stored, source) {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)
    || !Array.isArray(stored.users) || !Array.isArray(stored.records)) {
    throw new Error(`Database at ${source} has an invalid structure.`);
  }
  for (const key of ['customHolidays', 'passwordResetRequests', 'adminPasswordResetRequests', 'auditLog', 'announcements', 'notificationReads']) {
    if (stored[key] === undefined) stored[key] = [];
    else if (!Array.isArray(stored[key])) throw new Error(`Database at ${source} has an invalid ${key} list.`);
  }
  if (stored.employeeDetails === undefined) stored.employeeDetails = {};
  else if (!stored.employeeDetails || typeof stored.employeeDetails !== 'object' || Array.isArray(stored.employeeDetails)) {
    throw new Error(`Database at ${source} has an invalid employee details collection.`);
  }
  for (const user of stored.users) {
    if (user.role !== 'employee' || !user.joiningDate) continue;
    const details = stored.employeeDetails[user.id] || (stored.employeeDetails[user.id] = {});
    if (!details.joiningDate) details.joiningDate = user.joiningDate;
    delete user.joiningDate;
  }
  if (stored.profileEnforcement === undefined) stored.profileEnforcement = 'warn';
  if (!['off', 'warn', 'block'].includes(stored.profileEnforcement)) {
    throw new Error(`Database at ${source} has an invalid profile enforcement setting.`);
  }
  if (stored.employeeIdSequence !== undefined
    && (!Number.isSafeInteger(stored.employeeIdSequence) || stored.employeeIdSequence < 0)) {
    throw new Error(`Database at ${source} has an invalid employee ID sequence.`);
  }
  return stored;
}

function readFileDatabase() {
  let contents;
  try {
    contents = fs.readFileSync(DATABASE_FILE, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return emptyDatabase();
    throw new Error(`Database could not be read at ${DATABASE_FILE}: ${error.message}`);
  }

  let stored;
  try {
    stored = JSON.parse(contents);
  } catch (error) {
    throw new Error(`Database file ${DATABASE_FILE} is not valid JSON: ${error.message}`);
  }
  return validateDatabase(stored, DATABASE_FILE);
}

async function readDatabase() {
  if (!DATABASE_URL) {
    if (process.env.RENDER) {
      throw new Error('DATABASE_URL is required on Render. Configure a PostgreSQL database to keep accounts and attendance data across deploys.');
    }
    fs.mkdirSync(DATA_DIRECTORY, { recursive: true });
    documentStore = configureDocumentStore(createDocumentStore({ directory: path.join(DATA_DIRECTORY, 'documents') }));
    return readFileDatabase();
  }

  postgresPool = new Pool({
    connectionString: DATABASE_URL,
    max: 1,
    connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 30000,
    keepAlive: true,
  });
  postgresPool.on('error', (error) => {
    console.error('An idle PostgreSQL connection reported an error:', error.message);
  });
  await postgresPool.query(`
    CREATE TABLE IF NOT EXISTS ${POSTGRES_TABLE} (
      id SMALLINT PRIMARY KEY CHECK (id = 1),
      data JSONB NOT NULL
    )
  `);
  await postgresPool.query(`
    CREATE TABLE IF NOT EXISTS documents (
      id UUID PRIMARY KEY,
      owner_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL
    )
  `);
  documentStore = configureDocumentStore(createDocumentStore({ pool: postgresPool }));

  const existing = await postgresPool.query(`SELECT data FROM ${POSTGRES_TABLE} WHERE id = 1`);
  if (existing.rows.length) return validateDatabase(existing.rows[0].data, 'PostgreSQL');

  const initialData = readFileDatabase();
  const inserted = await postgresPool.query(
    `INSERT INTO ${POSTGRES_TABLE} (id, data)
     VALUES (1, $1::jsonb)
     ON CONFLICT (id) DO NOTHING
     RETURNING data`,
    [JSON.stringify(initialData)],
  );
  if (inserted.rows.length) return validateDatabase(inserted.rows[0].data, 'PostgreSQL');

  const createdByAnotherInstance = await postgresPool.query(`SELECT data FROM ${POSTGRES_TABLE} WHERE id = 1`);
  if (!createdByAnotherInstance.rows.length) {
    throw new Error('The PostgreSQL database row could not be initialized.');
  }
  return validateDatabase(createdByAnotherInstance.rows[0].data, 'PostgreSQL');
}

async function saveDatabase({ bumpRevision = true } = {}) {
  if (postgresPool) {
    const saveSql = `INSERT INTO ${POSTGRES_TABLE} (id, data)
      VALUES (1, $1::jsonb)
      ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`;
    const saveValue = [JSON.stringify(database)];
    try {
      await postgresPool.query(saveSql, saveValue);
    } catch (error) {
      if (!/connection|terminat|closed|idle/i.test(error.message || '')) throw error;
      await postgresPool.query(saveSql, saveValue);
    }
    if (bumpRevision) databaseRevision += 1;
    return;
  }
  fs.mkdirSync(DATA_DIRECTORY, { recursive: true });
  const temporaryFile = `${DATABASE_FILE}.tmp`;
  fs.writeFileSync(temporaryFile, JSON.stringify(database), { mode: 0o600 });
  fs.renameSync(temporaryFile, DATABASE_FILE);
  if (bumpRevision) databaseRevision += 1;
}

function migrateDatabase() {
  let changed = false;
  if (!Array.isArray(database.locations)) {
    const now = new Date().toISOString();
    database.locations = SEED_LOCATIONS.map((location) => ({
      ...location,
      type: 'circle',
      active: true,
      createdAt: now,
      createdBy: 'system',
      updatedAt: now,
    }));
    database.auditLog.push(createAuditEntry({
      actorId: 'system',
      actorName: 'System',
      action: 'system.migrate_locations',
      targetType: 'locations',
      targetId: 'collection',
      summary: 'Migrated the two hardcoded attendance locations into persisted state.',
      at: now,
    }));
    changed = true;
  }
  for (const record of database.records) {
    if (!record.id) {
      record.id = crypto.randomUUID();
      changed = true;
    }
  }
  const highestAssignedEmployeeId = [
    ...database.users.filter((user) => user.role === 'employee').map((user) => user.id),
    ...database.records.map((record) => record.employeeId),
  ].reduce((max, id) => {
    const match = /^YIT-ARA-(\d+)$/i.exec(String(id));
    return match ? Math.max(max, Number(match[1])) : max;
  }, 0);
  if (!Number.isSafeInteger(database.employeeIdSequence) || database.employeeIdSequence < highestAssignedEmployeeId) {
    database.employeeIdSequence = highestAssignedEmployeeId;
    changed = true;
  }
  return changed;
}

function runExclusive(action) {
  const result = mutationQueue.then(action, action);
  mutationQueue = result.then(() => undefined, () => undefined);
  return result;
}

function createAuditEntry({ actorId, actorName, action, targetType, targetId, summary, at = new Date().toISOString() }) {
  return {
    id: crypto.randomUUID(),
    at,
    actorId,
    actorName,
    action,
    targetType,
    targetId,
    summary,
  };
}

function appendAuditEntry(entry) {
  database.auditLog.push(createAuditEntry(entry));
}

function getNotificationRead(employeeId, announcementId) {
  return database.notificationReads.find((item) => item.employeeId === employeeId
    && item.announcementId === announcementId);
}

function activeEmployeeCount() {
  const today = istDate();
  return database.users.filter((user) => user.role === 'employee'
    && user.active === true && isEmployedOn(user, today)).length;
}

function activeAnnouncementItems(employeeId, now) {
  return database.announcements.filter((item) => activeForEmployee(item, employeeId, now));
}

const EMPLOYEE_DOCUMENT_KINDS = Object.freeze({
  aadhaarCard: 'Aadhaar card',
  qualification: 'Latest qualification',
  resume: 'Resume',
});

function employeeDetailsRecord(employeeId) {
  if (!database.employeeDetails[employeeId]) {
    database.employeeDetails[employeeId] = {
      status: 'not_started',
      version: 0,
      aadhaarNumber: '',
      documents: {},
      documentQualityIssues: {},
      documentAttendanceBlockUntil: null,
      reminders: [],
      adminUpdates: [],
    };
  }
  const details = database.employeeDetails[employeeId];
  if (!details.documents) details.documents = {};
  if (!details.documentQualityIssues || typeof details.documentQualityIssues !== 'object'
    || Array.isArray(details.documentQualityIssues)) details.documentQualityIssues = {};
  for (const issue of Object.values(details.documentQualityIssues)) {
    if (!issue || typeof issue !== 'object') continue;
    if (!Number.isFinite(Date.parse(issue.notifiedAt))) {
      issue.notifiedAt = null;
      issue.correctionDeadline = null;
    } else if (!Number.isFinite(Date.parse(issue.correctionDeadline))) {
      issue.correctionDeadline = null;
    }
  }
  if (typeof details.documentAttendanceBlockUntil !== 'string') details.documentAttendanceBlockUntil = null;
  if (!Array.isArray(details.reminders)) details.reminders = [];
  if (!Array.isArray(details.adminUpdates)) details.adminUpdates = [];
  if (!['not_started', 'draft', 'submitted'].includes(details.status)) details.status = 'not_started';
  if (!Number.isSafeInteger(details.version) || details.version < 0) details.version = 0;
  return details;
}

function isProfileDeadlineExempt(employee) {
  return !employee || employee.role !== 'employee' || employee.active !== true
    || !isEmployedOn(employee, istDate());
}

function profileDeadlineState(employee, details, now = new Date()) {
  const dueAt = isProfileDeadlineExempt(employee) || database.profileEnforcement === 'off'
    ? null
    : deadlineFor(details);
  return {
    dueAt,
    deadlineState: !dueAt ? 'none' : Date.parse(dueAt) <= now.getTime() ? 'overdue' : 'active',
  };
}

function profileDocumentList(details) {
  return Object.entries(EMPLOYEE_DOCUMENT_KINDS).map(([kind, label]) => {
    const document = details.documents[kind];
    const issue = details.documentQualityIssues[kind];
    return document ? {
      kind,
      label,
      name: document.name,
      mime: document.mime,
      size: document.size,
      createdAt: document.createdAt,
      qualityIssue: issue && !issue.resolvedAt ? { ...issue, message: documentQualityMessage(issue) } : null,
    } : {
      kind,
      label,
      name: null,
      mime: null,
      size: 0,
      createdAt: null,
      qualityIssue: issue && !issue.resolvedAt ? { ...issue, message: documentQualityMessage(issue) } : null,
    };
  });
}

function hasActiveDocumentQualityIssue(details) {
  return Object.values(details.documentQualityIssues).some((issue) => issue && !issue.resolvedAt);
}

function documentQualityMessage(issue) {
  if (issue.reason === 'IMAGE_UNREADABLE') return 'The previously uploaded image could not be read.';
  if (issue.reason === 'IMAGE_TOO_SMALL') return 'The previously uploaded image did not meet the minimum review dimensions.';
  if (issue.reason === 'IMAGE_BLANK') return 'The previously uploaded image was blank or lacked enough visible detail.';
  return issue.message || 'The document was rejected.';
}

function profileCompletionStatus(details) {
  return details.status === 'submitted' && hasActiveDocumentQualityIssue(details)
    ? 'draft'
    : details.status;
}

function profileDetailsView(employee, details, now = new Date()) {
  const deadline = profileDeadlineState(employee, details, now);
  return {
    employeeId: employee.id,
    status: details.status,
    completionStatus: profileCompletionStatus(details),
    fields: {
      dateOfBirth: details.dateOfBirth || '',
      bloodGroup: details.bloodGroup || '',
      joiningDate: details.joiningDate || '',
      aadhaarNumber: formatAadhaar(details.aadhaarNumber || ''),
      consent: details.consent === true,
    },
    documents: profileDocumentList(details),
    version: details.version,
    updatedAt: details.updatedAt || null,
    updatedBy: details.updatedBy || null,
    lastAdminEditAt: details.lastAdminEditAt || null,
    lastAdminEditBy: details.lastAdminEditBy || null,
    firstPromptedAt: details.firstPromptedAt || null,
    extendedUntil: details.extendedUntil || null,
    serverNow: now.toISOString(),
    documentAttendanceBlockedUntil: Date.parse(details.documentAttendanceBlockUntil) > now.getTime()
      ? details.documentAttendanceBlockUntil
      : null,
    profileEnforcement: database.profileEnforcement,
    ...deadline,
    locked: details.status === 'submitted',
  };
}

function formatDocumentQualityTime(value) {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return '';
  return `${new Date(timestamp).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'short',
  })} IST`;
}

function documentQualityNotificationBody(issue, details, now) {
  const blockedUntil = Date.parse(details.documentAttendanceBlockUntil);
  if (blockedUntil > now.getTime()) {
    if (issue.resolvedAt) {
      return `Your replacement for the ${EMPLOYEE_DOCUMENT_KINDS[issue.kind]} was accepted, but check-in remains blocked until ${formatDocumentQualityTime(details.documentAttendanceBlockUntil)}. Check-out remains available.`;
    }
    return `Your ${EMPLOYEE_DOCUMENT_KINDS[issue.kind]} upload was rejected: ${documentQualityMessage(issue)} Check-in is blocked until ${formatDocumentQualityTime(details.documentAttendanceBlockUntil)}. Check-out remains available. Upload a valid PDF; the attendance block still lasts the full 72 hours.`;
  }
  if (!issue.correctionDeadline) {
    return `Your ${EMPLOYEE_DOCUMENT_KINDS[issue.kind]} upload was rejected: ${documentQualityMessage(issue)} Upload a valid PDF. Your 12-hour correction window starts when you next sign in and receive this notification. A further rejected upload after that window blocks check-in for 72 hours.`;
  }
  return `Your ${EMPLOYEE_DOCUMENT_KINDS[issue.kind]} upload was rejected: ${documentQualityMessage(issue)} Upload a valid PDF by ${formatDocumentQualityTime(issue.correctionDeadline)}. A further rejected upload after that window blocks check-in for 72 hours.`;
}

function isActiveDocumentAttendanceBlock(details, now = Date.now()) {
  const until = Date.parse(details.documentAttendanceBlockUntil);
  return Number.isFinite(until) && until > now ? details.documentAttendanceBlockUntil : null;
}

function recordDocumentQualityRejection(details, kind, failure, {
  actorIsEmployee,
  preserveExistingDocument = false,
  now = new Date(),
} = {}) {
  const existing = details.documentQualityIssues[kind];
  if (preserveExistingDocument
    && (!existing || (existing.resolvedAt && !isActiveDocumentAttendanceBlock(details, now.getTime())))) return null;
  const nowMs = now.getTime();
  const issue = existing || {
    kind,
    firstRejectedAt: now.toISOString(),
    notifiedAt: null,
    correctionDeadline: null,
    attempts: 0,
  };
  issue.kind = kind;
  issue.reason = failure.code;
  issue.message = failure.message;
  issue.lastRejectedAt = now.toISOString();
  issue.attempts = (Number.isSafeInteger(issue.attempts) ? issue.attempts : 0) + 1;
  issue.readAt = null;
  delete issue.resolvedAt;
  const deadline = Date.parse(issue.correctionDeadline);
  const activeBlock = isActiveDocumentAttendanceBlock(details, nowMs);
  if (actorIsEmployee && deadline <= nowMs && !activeBlock) {
    details.documentAttendanceBlockUntil = new Date(nowMs + EMPLOYEE_DOCUMENT_ATTENDANCE_BLOCK_MS).toISOString();
    issue.blockedAt = now.toISOString();
  }
  details.documentQualityIssues[kind] = issue;
  return issue;
}

function resolveDocumentQualityIssue(details, kind, now = new Date()) {
  const issue = details.documentQualityIssues[kind];
  if (!issue) return;
  if (isActiveDocumentAttendanceBlock(details, now.getTime())) {
    issue.resolvedAt = now.toISOString();
    issue.readAt = null;
    return;
  }
  delete details.documentQualityIssues[kind];
}

function recordDocumentQualityRejectionAudit(employee, kind, failure, actor, now) {
  appendAuditEntry({
    actorId: actor.id,
    actorName: actor.name,
    action: 'employee.document_quality_rejected',
    targetType: 'employee',
    targetId: employee.id,
    summary: `Rejected the ${kind} upload for image quality: ${failure.code}.`,
    at: now.toISOString(),
  });
}

async function migrateExistingEmployeeDocumentQuality() {
  let changed = false;
  const now = new Date();
  for (const employee of database.users.filter((user) => user.role === 'employee')) {
    const details = employeeDetailsRecord(employee.id);
    for (const [kind, metadata] of Object.entries(details.documents)) {
      if (!metadata || !['image/jpeg', 'image/png'].includes(metadata.mime)
        || details.documentQualityIssues[kind]) continue;
      let document;
      try {
        document = await documentStore.readDocument(metadata.docId);
      } catch (error) {
        if (error.code !== 'DOCUMENT_INTEGRITY_ERROR' && !(error instanceof SyntaxError)) throw error;
        document = null;
      }
      const result = document
        ? await inspectEmployeeDocument(document.buffer, document.mime)
        : { valid: false, code: 'IMAGE_UNREADABLE', message: 'The saved image could not be read. Upload a clear JPEG or PNG photo of the complete document.' };
      if (result.valid || !['IMAGE_BLANK', 'IMAGE_UNREADABLE'].includes(result.code)) continue;
      await documentStore.deleteDocument(metadata.docId);
      delete details.documents[kind];
      const issue = recordDocumentQualityRejection(details, kind, result, {
        actorIsEmployee: false,
        now,
      });
      recordDocumentQualityRejectionAudit(employee, kind, result, { id: 'system', name: 'System' }, now);
      issue.readAt = null;
      details.version += 1;
      changed = true;
    }
  }
  if (changed) await saveDatabase();
}

function addEmployeeAdminUpdate(details, now = new Date()) {
  details.adminUpdates.push({ id: crypto.randomUUID(), createdAt: now.toISOString(), readAt: null });
  details.adminUpdates = details.adminUpdates.slice(-20);
}

function activeDetailsReminders(employee, details) {
  if (employee.role !== 'employee' || isProfileDeadlineExempt(employee)
    || details.status === 'submitted') return [];
  return details.reminders.filter((reminder) => !reminder.readAt);
}

registerNotificationProvider((employee, now) => {
  if (employee.role !== 'employee' || isProfileDeadlineExempt(employee)) return [];
  const details = employeeDetailsRecord(employee.id);
  const items = [];
  for (const [kind, issue] of Object.entries(details.documentQualityIssues)) {
    const activeBlock = isActiveDocumentAttendanceBlock(details, now.getTime());
    if (issue.resolvedAt && !activeBlock) continue;
    items.push({
      id: `virtual:employee-details-document-quality:${kind}`,
      type: 'profile_document_rejected',
      title: activeBlock ? 'Attendance check-in temporarily blocked' : 'Employee document rejected',
      body: documentQualityNotificationBody({ ...issue, kind }, details, now),
      priority: 'important',
      createdAt: issue.lastRejectedAt || issue.firstRejectedAt || now.toISOString(),
      correctionDeadline: issue.correctionDeadline || null,
      read: Boolean(issue.readAt),
      acknowledged: false,
    });
  }
  if (details.status !== 'submitted') {
    const { dueAt } = profileDeadlineState(employee, details, now);
    items.push({
      id: 'virtual:employee-details-deadline',
      type: 'profile_deadline',
      title: 'Complete your employee details',
      body: 'Please finish your employee details before the deadline.',
      priority: 'normal',
      createdAt: details.firstPromptedAt || now.toISOString(),
      dueAt,
      read: Boolean(details.deadlineReadAt),
      acknowledged: false,
    });
  }
  for (const reminder of activeDetailsReminders(employee, details)) {
    items.push({
      id: `virtual:employee-details-reminder:${reminder.id}`,
      type: 'profile_reminder',
      title: 'Complete your employee details',
      body: 'Your administrator asked you to complete your employee details.',
      priority: 'normal',
      createdAt: reminder.createdAt,
      dueAt: profileDeadlineState(employee, details, now).dueAt,
      read: Boolean(reminder.readAt),
      acknowledged: false,
    });
  }
  for (const update of details.adminUpdates.filter((item) => !item.readAt)) {
    items.push({
      id: `virtual:employee-details-updated:${update.id}`,
      type: 'profile_updated',
      title: 'Employee details updated',
      body: 'An administrator updated your employee details.',
      priority: 'normal',
      createdAt: update.createdAt,
      read: false,
      acknowledged: false,
    });
  }
  return items;
});

function sendJson(response, statusCode, value, extraHeaders = {}) {
  const json = JSON.stringify(value);
  const acceptEncoding = String(response._yitranAcceptEncoding || '');
  let body = Buffer.from(json);
  let encoding = '';
  if (body.length > 1024) {
    if (acceptEncoding.includes('br')) {
      body = zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } });
      encoding = 'br';
    } else if (acceptEncoding.includes('gzip')) {
      body = zlib.gzipSync(body, { level: 6 });
      encoding = 'gzip';
    }
  }
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Vary': 'Accept-Encoding',
    ...(encoding ? { 'Content-Encoding': encoding, 'Content-Length': String(body.length) } : {}),
    ...extraHeaders,
  });
  response.end(body);
}

function sendCodedError(response, statusCode, error, code, extra = {}) {
  return sendJson(response, statusCode, { error, code, ...extra });
}

function punchView(punch) {
  if (!punch || typeof punch !== 'object') return { mode: 'office', reviewStatus: 'verified' };
  return {
    ...punch,
    mode: punch.mode || 'office',
    reviewStatus: punch.reviewStatus || 'verified',
  };
}

function publicPunch(punch, recordId, punchName) {
  if (!punch || typeof punch !== 'object') return punch;
  const copy = { ...punch };
  if (typeof copy.photo === 'string' && copy.photo.length) {
    delete copy.photo;
    copy.photoUrl = `/api/attendance/photo?recordId=${encodeURIComponent(recordId)}&punch=${encodeURIComponent(punchName)}`;
  }
  return copy;
}

function publicRecord(record) {
  if (!record || typeof record !== 'object') return record;
  return {
    ...record,
    checkIn: publicPunch(record.checkIn, record.id, 'check-in'),
    checkOut: publicPunch(record.checkOut, record.id, 'check-out'),
  };
}

function pendingAttendanceItems() {
  const items = [];
  for (const record of database.records) {
    for (const punch of ['check-in', 'check-out']) {
      const punchData = record[punch === 'check-in' ? 'checkIn' : 'checkOut'];
      const view = punchView(punchData);
      if (punchData && view.reviewStatus === 'pending') {
        items.push({
          recordId: record.id,
          punch,
          employeeId: record.employeeId,
          employeeName: record.employeeName,
          date: record.date,
          punchData: publicPunch(punchData, record.id, punch),
        });
      }
    }
  }
  return items.sort((left, right) => String(left.punchData.iso || '').localeCompare(String(right.punchData.iso || '')));
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validatedLocationValues(values) {
  if (typeof values.name !== 'string' || /[\u0000-\u001f\u007f-\u009f]/.test(values.name)) return null;
  const name = values.name.trim();
  if (name.length < 1 || name.length > 80
    || typeof values.latitude !== 'number' || !Number.isFinite(values.latitude) || values.latitude < -90 || values.latitude > 90
    || typeof values.longitude !== 'number' || !Number.isFinite(values.longitude) || values.longitude < -180 || values.longitude > 180
    || typeof values.radiusMeters !== 'number' || !Number.isInteger(values.radiusMeters)
    || values.radiusMeters < 20 || values.radiusMeters > 5000) return null;
  return { name, latitude: values.latitude, longitude: values.longitude, radiusMeters: values.radiusMeters };
}

function cleanText(value) {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
}

function capitalizeFirstLetter(value) {
  const firstCharacter = Array.from(value)[0] || '';
  return firstCharacter.toLocaleUpperCase('en-IN') + value.slice(firstCharacter.length);
}

function normalizedEmployeeName(value) {
  const name = cleanText(value).replace(/\s+/g, ' ');
  return capitalizeFirstLetter(name);
}

function employeeFirstName(name) {
  return capitalizeFirstLetter(name.trim().split(/\s+/)[0] || '');
}

function csvRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
      } else {
        field += character;
      }
    } else if (character === '"' && field.length === 0) {
      quoted = true;
    } else if (character === ',') {
      row.push(field);
      field = '';
    } else if (character === '\r' || character === '\n') {
      row.push(field);
      if (row.some((value) => value.trim())) rows.push(row);
      row = [];
      field = '';
      if (character === '\r' && text[index + 1] === '\n') index += 1;
    } else {
      field += character;
    }
  }
  if (quoted) throw new Error('The CSV file contains an unclosed quoted field.');
  row.push(field);
  if (row.some((value) => value.trim())) rows.push(row);
  return rows;
}

function importCellText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'object') return String(value);
  if (Array.isArray(value.richText)) return value.richText.map((item) => item.text || '').join('');
  if (typeof value.text === 'string') return value.text;
  if (Object.hasOwn(value, 'formula') || Object.hasOwn(value, 'sharedFormula')) return '';
  return '';
}

function importHeaderKey(value) {
  return String(value || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

function importHeaderColumns(header) {
  const columns = {};
  const aliases = {
    name: ['name', 'employeename'],
    employeeId: ['employeeid', 'employeeidnumber', 'employeeidno', 'empid', 'employeecode', 'staffid'],
    status: ['status', 'employeestatus', 'employmentstatus', 'empstatus'],
    designation: ['designation', 'jobtitle', 'position'],
    email: ['email', 'emailaddress'],
    emergencyContactRelation: ['emergencycontactrelation', 'emergencyrelation'],
    emergencyContactPhone: ['emergencycontactphone', 'emergencycontactnumber', 'emergencyphone'],
    address: ['address', 'residentialaddress', 'homeaddress'],
  };
  header.forEach((value, index) => {
    const key = importHeaderKey(value);
    for (const [field, names] of Object.entries(aliases)) {
      if (names.includes(key)) columns[field] = index;
    }
    if (['phone', 'phonenumber', 'employeephonenumber', 'mobilenumber', 'mobile', 'contactnumber', 'employeephone'].includes(key)) {
      if (columns.phone === undefined) columns.phone = index;
      else if (columns.emergencyContactPhone === undefined) columns.emergencyContactPhone = index;
    }
  });
  return columns;
}

function normalizeEmploymentStatus(value) {
  const key = cleanText(value).toLowerCase().replace(/[\s_-]+/g, ' ');
  const statuses = {
    active: { label: 'Active', active: true },
    working: { label: 'Active', active: true },
    employed: { label: 'Active', active: true },
    probation: { label: 'Probation', active: true },
    'on leave': { label: 'On leave', active: true },
    resigned: { label: 'Resigned', active: false },
    left: { label: 'Resigned', active: false },
    terminated: { label: 'Terminated', active: false },
    inactive: { label: 'Inactive', active: false },
    deactivated: { label: 'Inactive', active: false },
    retired: { label: 'Retired', active: false },
  };
  return statuses[key] || null;
}

function addCalendarDays(value, days) {
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

function cleanSensitiveReason(value) {
  return String(value || '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
}

function applyEmploymentStatus(employee, statusValue, endDate, reason, actor, { audit = true } = {}) {
  const status = normalizeEmploymentStatus(statusValue);
  if (!status) return { error: 'Choose a valid employment status.' };
  const now = new Date();
  const today = istDate(now);
  const previousStatus = employee.employmentStatus || (employee.active ? 'Active' : 'Inactive');
  const previousEndDate = employee.endDate || '';
  const previousReason = employee.endReason || '';
  if (status.label === 'Resigned' || status.label === 'Terminated') {
    const lastWorkingDay = endDate || today;
    const joined = database.employeeDetails[employee.id]?.joiningDate || '';
    const safeReason = cleanSensitiveReason(reason);
    if (!validDateOnly(lastWorkingDay) || lastWorkingDay < (joined || '0000-00-00')
      || lastWorkingDay > addCalendarDays(today, 90) || safeReason.length > 300) {
      return { error: 'Enter a last working day from the joining date through 90 days from today, and a reason of 300 characters or fewer.' };
    }
    employee.employmentStatus = status.label;
    employee.endDate = lastWorkingDay;
    employee.endReason = safeReason;
    employee.active = lastWorkingDay >= today;
  } else {
    employee.employmentStatus = status.label;
    employee.active = status.active;
    if (status.label === 'Active') {
      delete employee.endDate;
      delete employee.endReason;
    }
  }
  employee.statusChangedAt = now.toISOString();
  employee.statusChangedBy = actor?.id || 'system';
  if (!employee.active) {
    for (const session of sessions.values()) {
      if (session.userId === employee.id) session.revoked = true;
    }
  }
  if (audit && (previousStatus !== employee.employmentStatus
    || previousEndDate !== (employee.endDate || '')
    || previousReason !== (employee.endReason || ''))) {
    appendAuditEntry({
      actorId: actor?.id || 'system',
      actorName: actor?.name || 'System',
      action: 'employee.employment_change',
      targetType: 'employee',
      targetId: employee.id,
      summary: `Employment changed from ${previousStatus} to ${employee.employmentStatus}${employee.endDate ? `; last working day ${employee.endDate}` : ''}.`,
      at: now.toISOString(),
    });
  }
  return { employee };
}

function validateXlsxArchive(buffer) {
  const endSignature = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
  const endOffset = buffer.lastIndexOf(endSignature);
  if (endOffset < 0 || endOffset + 22 > buffer.length) {
    throw Object.assign(new Error('The Excel file is not a valid .xlsx workbook.'), { code: 'INVALID_IMPORT_FILE' });
  }
  const diskNumber = buffer.readUInt16LE(endOffset + 4);
  const centralDirectoryDisk = buffer.readUInt16LE(endOffset + 6);
  const entriesOnDisk = buffer.readUInt16LE(endOffset + 8);
  const entryCount = buffer.readUInt16LE(endOffset + 10);
  const directorySize = buffer.readUInt32LE(endOffset + 12);
  const directoryOffset = buffer.readUInt32LE(endOffset + 16);
  if (diskNumber !== 0 || centralDirectoryDisk !== 0 || entriesOnDisk !== entryCount
    || entryCount === 0 || entryCount > 2000
    || directorySize === 0xffffffff || directoryOffset === 0xffffffff
    || directoryOffset + directorySize > endOffset) {
    throw Object.assign(new Error('The Excel workbook has an unsupported or invalid archive structure.'), { code: 'INVALID_IMPORT_FILE' });
  }

  let offset = directoryOffset;
  let expandedBytes = 0;
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > directoryOffset + directorySize || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw Object.assign(new Error('The Excel workbook has an invalid archive directory.'), { code: 'INVALID_IMPORT_FILE' });
    }
    const compressedBytes = buffer.readUInt32LE(offset + 20);
    const uncompressedBytes = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    if (compressedBytes === 0xffffffff || uncompressedBytes === 0xffffffff) {
      throw Object.assign(new Error('ZIP64 Excel workbooks are not supported.'), { code: 'INVALID_IMPORT_FILE' });
    }
    expandedBytes += uncompressedBytes;
    if (expandedBytes > MAX_IMPORT_UNCOMPRESSED_BYTES) {
      throw Object.assign(new Error('The Excel workbook expands beyond the 20 MB processing limit.'), { code: 'IMPORT_FILE_TOO_LARGE' });
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  if (offset > directoryOffset + directorySize) {
    throw Object.assign(new Error('The Excel workbook has an invalid archive directory.'), { code: 'INVALID_IMPORT_FILE' });
  }
}

async function spreadsheetRows(filename, content) {
  if (typeof filename !== 'string' || filename.length > 255
    || !/\.(csv|xlsx)$/i.test(filename)
    || typeof content !== 'string'
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(content)) {
    throw Object.assign(new Error('Choose a valid .xlsx or .csv roster file.'), { code: 'INVALID_IMPORT_FILE' });
  }
  const buffer = Buffer.from(content, 'base64');
  if (!buffer.length || buffer.length > MAX_IMPORT_FILE_BYTES || buffer.toString('base64') !== content) {
    throw Object.assign(new Error('The roster file must not exceed 1 MB.'), { code: 'IMPORT_FILE_TOO_LARGE' });
  }

  let rows;
  if (/\.csv$/i.test(filename)) {
    rows = csvRows(buffer.toString('utf8').replace(/^\uFEFF/, ''));
  } else {
    try {
      validateXlsxArchive(buffer);
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(buffer);
      const worksheet = workbook.worksheets[0];
      if (!worksheet) throw new Error('The workbook does not contain a worksheet.');
      rows = [];
      worksheet.eachRow({ includeEmpty: false }, (row) => {
        rows.push(row.values.slice(1).map(importCellText));
      });
    } catch (error) {
      if (error.code === 'IMPORT_FILE_TOO_LARGE') throw error;
      throw Object.assign(new Error(`The Excel file could not be read: ${error.message}`), { code: 'INVALID_IMPORT_FILE' });
    }
  }
  return rows;
}

function validateEmployeeImport(rows) {
  let headerIndex = -1;
  let columns = null;
  for (let index = 0; index < rows.length; index += 1) {
    const candidate = importHeaderColumns(rows[index]);
    if (candidate.name !== undefined && candidate.employeeId !== undefined) {
      headerIndex = index;
      columns = candidate;
      break;
    }
  }
  if (headerIndex < 0) {
    return { valid: false, rows: [], summary: { created: 0, updated: 0, deactivated: 0 }, error: 'Could not find a header row containing Name and Employee ID.' };
  }
  if (rows.length - headerIndex - 1 > MAX_IMPORT_ROWS) {
    return { valid: false, rows: [], summary: { created: 0, updated: 0, deactivated: 0 }, error: `Import no more than ${MAX_IMPORT_ROWS} employees at a time.` };
  }

  const importedRows = [];
  for (let index = headerIndex + 1; index < rows.length; index += 1) {
    const values = rows[index];
    const read = (field) => columns[field] === undefined ? '' : cleanText(importCellText(values[columns[field]]));
    if (!values.some((value) => importCellText(value).trim())) continue;

    const name = normalizedEmployeeName(read('name'));
    const id = read('employeeId');
    const status = normalizeEmploymentStatus(read('status'));
    const phone = read('phone');
    const email = read('email').toLowerCase();
    const address = read('address');
    const designation = read('designation');
    const emergencyContactRelation = read('emergencyContactRelation');
    const emergencyContactPhone = read('emergencyContactPhone');
    const errors = [];
    const addError = (code, message) => {
      if (!errors.some((error) => error.code === code)) errors.push({ code, message });
    };

    if (name.length < 2 || name.length > 80) addError('INVALID_NAME', 'Enter a name between 2 and 80 characters.');
    if (id.length < 2 || id.length > 40 || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) {
      addError('INVALID_EMPLOYEE_ID', 'Use an employee ID containing only letters, numbers, hyphens, or underscores.');
    }
    if (!status) addError('INVALID_STATUS', 'Use Active, Probation, On leave, Resigned, Terminated, Inactive, or Retired status.');
    const phoneDigits = phone.replace(/\D/g, '');
    if (phone && (phone.length > 25 || !/^[+0-9\s().-]+$/.test(phone) || phoneDigits.length < 7 || phoneDigits.length > 15)) {
      addError('INVALID_PHONE', 'Enter a valid phone number or leave it blank.');
    }
    if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
      addError('INVALID_EMAIL', 'Enter a valid email address or leave it blank.');
    }
    if (address.length > 250) addError('INVALID_ADDRESS', 'Address must be no more than 250 characters.');
    if (designation.length > 100) addError('INVALID_DESIGNATION', 'Designation must be no more than 100 characters.');
    if (emergencyContactRelation.length > 80) addError('INVALID_EMERGENCY_RELATION', 'Emergency contact relation must be no more than 80 characters.');
    const emergencyDigits = emergencyContactPhone.replace(/\D/g, '');
    if (emergencyContactPhone && (emergencyContactPhone.length > 25
      || !/^[+0-9\s().-]+$/.test(emergencyContactPhone)
      || emergencyDigits.length < 7 || emergencyDigits.length > 15)) {
      addError('INVALID_EMERGENCY_PHONE', 'Enter a valid emergency contact phone or leave it blank.');
    }
    importedRows.push({
      rowNumber: index + 1,
      id,
      name,
      status: status?.label || read('status'),
      active: status?.active ?? false,
      phone,
      email,
      address,
      designation,
      emergencyContactRelation,
      emergencyContactPhone,
      errors,
    });
  }

  if (!importedRows.length) {
    return { valid: false, rows: [], summary: { created: 0, updated: 0, deactivated: 0 }, error: 'The roster contains no employee rows.' };
  }

  const existingUsersById = new Map(database.users.map((user) => [String(user.id).toLowerCase(), user]));
  const importedIds = new Map();
  for (const row of importedRows) {
    const idKey = row.id.toLowerCase();
    if (idKey) {
      if (importedIds.has(idKey)) {
        const first = importedIds.get(idKey);
        const message = `Employee ID is duplicated on rows ${first.rowNumber} and ${row.rowNumber}.`;
        first.errors.push({ code: 'DUPLICATE_EMPLOYEE_ID', message });
        row.errors.push({ code: 'DUPLICATE_EMPLOYEE_ID', message });
      } else {
        importedIds.set(idKey, row);
      }
    }
    const existing = existingUsersById.get(idKey);
    if (existing?.role === 'admin') row.errors.push({ code: 'EMPLOYEE_ID_IN_USE', message: 'This ID is already assigned to an administrator.' });
    row.action = existing?.role === 'employee' ? 'Update' : 'Create';
    row.id = existing?.role === 'employee' ? existing.id : row.id;
  }

  const emailOwners = new Map();
  for (const user of database.users) {
    if (!importedIds.has(String(user.id).toLowerCase()) && user.email) {
      const key = String(user.email).toLowerCase();
      if (!emailOwners.has(key)) emailOwners.set(key, user.id);
    }
  }
  for (const row of importedRows) {
    if (!row.email) continue;
    const key = row.email.toLowerCase();
    const owner = emailOwners.get(key);
    if (owner && String(owner).toLowerCase() !== row.id.toLowerCase()) {
      row.errors.push({ code: 'DUPLICATE_EMAIL', message: `Email address is already assigned to ${owner}.` });
    } else {
      emailOwners.set(key, row.id);
    }
  }

  const validRows = importedRows.filter((row) => row.errors.length === 0);
  const summary = {
    created: validRows.filter((row) => row.action === 'Create').length,
    updated: validRows.filter((row) => row.action === 'Update').length,
    deactivated: validRows.filter((row) => !row.active).length,
  };
  return {
    valid: importedRows.every((row) => row.errors.length === 0),
    rows: importedRows,
    summary,
  };
}

function readRequestBody(request) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request is too large.'), { statusCode: 413 }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(Object.assign(new Error('Request body must be valid JSON.'), { statusCode: 400 }));
      }
    });
    request.on('error', reject);
  });
}

function readRawRequestBody(request, limit = MAX_DOCUMENT_BYTES) {
  const contentLength = Number(request.headers['content-length']);
  if (Number.isFinite(contentLength) && contentLength > limit) {
    request.resume();
    return Promise.reject(Object.assign(new Error('Documents must be 2 MB or smaller.'), { statusCode: 413 }));
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    let failed = false;
    const chunks = [];
    request.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > limit) {
        failed = true;
        chunks.length = 0;
        request.resume();
        reject(Object.assign(new Error('Documents must be 2 MB or smaller.'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks));
    });
    request.on('error', (error) => {
      if (!failed) reject(error);
    });
  });
}

function sanitiseDocumentName(value) {
  const basename = path.basename(String(value || 'attachment').replace(/\\/g, '/'));
  const cleaned = basename
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .replace(/[^A-Za-z0-9._ -]/g, '_')
    .replace(/^[. ]+|[. ]+$/g, '')
    .slice(0, 120);
  return cleaned || 'attachment';
}

function checkProfileUploadLimit(employeeId) {
  const now = Date.now();
  const recent = (profileUploadEvents.get(employeeId) || []).filter((time) => now - time < 60 * 60 * 1000);
  if (recent.length >= 20) {
    throw Object.assign(new Error('The upload limit is 20 files per hour. Try again later.'), { statusCode: 429, code: 'UPLOAD_RATE_LIMIT' });
  }
  recent.push(now);
  profileUploadEvents.set(employeeId, recent);
}

function checkBirthdayReadLimit(userId) {
  const now = Date.now();
  const recent = (birthdayReadEvents.get(userId) || []).filter((time) => now - time < 60 * 60 * 1000);
  if (recent.length >= MAX_BIRTHDAY_READS_PER_HOUR) return false;
  recent.push(now);
  birthdayReadEvents.set(userId, recent);
  return true;
}

function profileDocumentBytes(details, excludingKind = '') {
  return Object.entries(details.documents || {}).reduce((total, [kind, item]) => (
    kind === excludingKind ? total : total + (Number(item.size) || 0)
  ), 0);
}

async function writeProfileDocument(response, document, filename, download) {
  const disposition = download || document.mime === 'application/pdf' || document.mime.startsWith('image/')
    ? (download ? 'attachment' : 'inline')
    : 'attachment';
  const safeName = sanitiseDocumentName(filename || 'employee-document');
  const headers = {
    'Content-Type': document.mime,
    'Content-Length': String(document.buffer.length),
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
    'Content-Disposition': `${disposition}; filename="${safeName}"`,
  };
  if (document.mime === 'application/pdf') {
    headers['Content-Security-Policy'] = "sandbox; default-src 'none'";
  }
  response.writeHead(200, headers);
  response.end(document.buffer);
}

function announcementExpiry(body, startsAt) {
  const durationDays = body.durationDays ?? body.duration;
  let expiresAt;
  if ([1, 3, 7, 14, 30].includes(durationDays)) {
    expiresAt = new Date(startsAt.getTime() + durationDays * 86400000);
  } else if (typeof body.untilDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.untilDate)) {
    const [year, month, day] = body.untilDate.split('-').map(Number);
    const calendarDay = new Date(Date.UTC(year, month - 1, day));
    if (calendarDay.getUTCFullYear() !== year || calendarDay.getUTCMonth() !== month - 1
      || calendarDay.getUTCDate() !== day) return null;
    expiresAt = new Date(Date.UTC(year, month - 1, day, 18, 29, 59, 999));
  } else if (body.expiresAt !== undefined) {
    expiresAt = new Date(body.expiresAt);
  } else {
    return null;
  }
  const span = expiresAt.getTime() - startsAt.getTime();
  if (Number.isNaN(expiresAt.valueOf()) || span <= 0 || span > 365 * 86400000) return null;
  return expiresAt;
}

function requestSession(request) {
  const cookie = request.headers.cookie || '';
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([a-f0-9]+)`));
  if (!match) return null;
  const session = sessions.get(match[1]);
  if (!session || session.expiresAt < Date.now()) {
    sessions.delete(match[1]);
    return null;
  }
  session.expiresAt = Date.now() + SESSION_TTL_MS;
  return { token: match[1], session, user: database.users.find((user) => user.id === session.userId) };
}

function sessionCookie(token, request, maxAge = SESSION_TTL_MS / 1000) {
  const forwardedHttps = request.headers['x-forwarded-proto'] === 'https';
  const secure = request.socket.encrypted || forwardedHttps ? '; Secure' : '';
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`;
}

function publicUser(user) {
  const mustChangePassword = user.role === 'employee' && user.mustChangePassword === true;
  return {
    ...(user.role === 'employee' ? cleanEmployee(user) : {}),
    id: user.id,
    name: user.name,
    profilePicture: user.profilePicture || null,
    username: user.username || null,
    role: user.role,
    mustChangePassword,
    passwordReminderDue: mustChangePassword && user.passwordReminderDate !== kolkataTimestamp().date,
  };
}

function requireRole(request, response, role) {
  const auth = requestSession(request);
  if (!auth?.user) {
    sendCodedError(response, 401, 'Your session has ended. Please sign in again to continue.', 'SESSION_EXPIRED');
    return null;
  }
  if (!auth.user.active || auth.session.revoked
    || (auth.user.role === 'employee' && !isEmployedOn(auth.user, istDate()))) {
    sessions.delete(auth.token);
    const status = auth.user.employmentStatus || 'Inactive';
    sendJson(response, 401, {
      error: `This account is ${status.toLowerCase()} and cannot access the workspace. Please contact the administrator.`,
      code: 'ACCOUNT_INACTIVE',
    }, { 'Set-Cookie': sessionCookie('', request, 0) });
    return null;
  }
  if (role && auth.user.role !== role) {
    const message = role === 'admin'
      ? 'This action is available only to administrators. Please use an administrator account.'
      : 'This action is available only to employees. Please use the Employee sign-in option.';
    sendCodedError(response, 403, message, 'ROLE_MISMATCH');
    return null;
  }
  return auth;
}

function cleanEmployee(user) {
  const active = user.role === 'employee' ? user.active === true && isEmployedOn(user, istDate()) : user.active;
  return {
    id: user.id,
    name: user.name,
    profilePicture: user.profilePicture || null,
    phone: user.phone || '',
    email: user.email || '',
    address: user.address || '',
    designation: user.designation || '',
    emergencyContactRelation: user.emergencyContactRelation || '',
    emergencyContactPhone: user.emergencyContactPhone || '',
    employmentStatus: user.employmentStatus || (user.active ? 'Active' : 'Inactive'),
    endDate: user.endDate || '',
    statusChangedAt: user.statusChangedAt || null,
    active,
  };
}

function profilePictureDimensions(bytes) {
  const startOfFrameMarkers = new Set([
    0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
  ]);
  let offset = 2;
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    while (bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset];
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > bytes.length) return null;
    const segmentLength = bytes.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) return null;
    if (startOfFrameMarkers.has(marker)) {
      if (segmentLength < 8) return null;
      const components = bytes[offset + 7];
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      return components > 0 && segmentLength >= 8 + components * 3
        && width > 0 && height > 0 && width <= 512 && height <= 512
        && width * height <= 262_144 ? { width, height } : null;
    }
    offset += segmentLength;
  }
  return null;
}

function validProfilePicture(value) {
  if (typeof value !== 'string' || value.length > MAX_PROFILE_PICTURE_LENGTH
    || !/^data:image\/jpeg;base64,(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    return false;
  }
  const encoded = value.slice('data:image/jpeg;base64,'.length);
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded) return false;
  return bytes.length >= 16
    && bytes[0] === 0xff && bytes[1] === 0xd8
    && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9
    && profilePictureDimensions(bytes) !== null;
}

function nextEmployeeId() {
  const ids = [
    ...database.users.filter((user) => user.role === 'employee').map((user) => user.id),
    ...database.records.map((record) => record.employeeId),
  ];
  const highest = ids.reduce((max, id) => {
    const match = /^YIT-ARA-(\d+)$/i.exec(String(id));
    return match ? Math.max(max, Number(match[1])) : max;
  }, database.employeeIdSequence || 0);
  return `YIT-ARA-${String(highest + 1).padStart(3, '0')}`;
}

function allHolidays() {
  const byDate = new Map();
  const addHoliday = (date, name, source) => {
    if (!byDate.has(date)) byDate.set(date, { date, names: [], sources: [] });
    const holiday = byDate.get(date);
    if (!holiday.names.includes(name)) holiday.names.push(name);
    if (!holiday.sources.includes(source)) holiday.sources.push(source);
  };
  for (const list of HOLIDAY_LISTS.lists) {
    for (const holiday of list.holidays) addHoliday(holiday.date, holiday.name, list.name);
  }
  for (const holiday of database.customHolidays) addHoliday(holiday.date, holiday.name, 'Company');
  return [...byDate.values()].map((holiday) => ({
    ...holiday,
    name: holiday.names.join(' / '),
  })).sort((left, right) => left.date.localeCompare(right.date));
}

function kolkataTimestamp(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type).value;
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    time: new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true,
    }).format(date),
    iso: date.toISOString(),
  };
}

function distanceMeters(latitude1, longitude1, latitude2, longitude2) {
  const radians = (degrees) => (degrees * Math.PI) / 180;
  const earthRadius = 6_371_000;
  const latitudeDelta = radians(latitude2 - latitude1);
  const longitudeDelta = radians(longitude2 - longitude1);
  const haversine = Math.sin(latitudeDelta / 2) ** 2
    + Math.cos(radians(latitude1)) * Math.cos(radians(latitude2)) * Math.sin(longitudeDelta / 2) ** 2;
  return 2 * earthRadius * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
}

function findActiveLocation(latitude, longitude) {
  const measured = database.locations.filter((location) => location.active).map((location) => ({
    location,
    distanceMeters: distanceMeters(latitude, longitude, location.latitude, location.longitude),
  })).sort((left, right) => left.distanceMeters - right.distanceMeters);
  const nearest = measured[0] || null;
  const match = measured.find((item) => item.distanceMeters <= item.location.radiusMeters) || null;
  return {
    nearest: nearest?.location || null,
    distanceMeters: nearest?.distanceMeters ?? null,
    inside: Boolean(match),
    match: match?.location || null,
  };
}

async function createPasswordRecord(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = await scrypt(password, salt, PASSWORD_BYTES);
  return { salt, passwordHash: derivedKey.toString('hex') };
}

async function verifyPassword(password, user) {
  const derivedKey = await scrypt(password, user.salt, PASSWORD_BYTES);
  const storedHash = Buffer.from(user.passwordHash, 'hex');
  return storedHash.length === derivedKey.length && crypto.timingSafeEqual(storedHash, derivedKey);
}

function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && !Number.isNaN(new Date(`${value}T12:00:00Z`).valueOf());
}

function validAdminUsername(value) {
  if (/^[a-z0-9._-]{3,30}$/.test(value)) return true;
  if (value.length > 254) return false;

  const parts = value.split('@');
  if (parts.length !== 2 || parts[0].length > 64 || parts[1].length > 253) return false;
  const localPartPattern = /^[a-z0-9!#$%&'*+\/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+\/=?^_`{|}~-]+)*$/;
  if (!localPartPattern.test(parts[0])) return false;

  const labels = parts[1].split('.');
  return labels.length >= 2 && labels.every((label) => label.length > 0 && label.length <= 63
    && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label));
}

function isStateMutationRequest(request, pathname) {
  if (request.method === 'POST' && [
    '/api/setup',
    '/api/password-reset/request',
    '/api/password-reset/complete',
    '/api/admin/password-reset/request',
    '/api/admin/password-reset/complete',
    '/api/password/change',
    '/api/password/reminder-seen',
    '/api/employees',
    '/api/employees/import',
    '/api/holidays',
    '/api/attendance',
    '/api/admin/locations',
    '/api/admin/announcements',
    '/api/admin/profile-completion/remind',
    '/api/admin/profile-enforcement',
    '/api/admin/attendance/review',
    '/api/admin/attendance/review/bulk-approve',
  ].includes(pathname)) return true;
  if (request.method === 'GET' && (
    pathname === '/api/admin/password-resets'
    || /^\/api\/admin\/employees\/[^/]+\/details$/.test(pathname)
    || pathname === '/api/bootstrap'
  )) return true;
  if (request.method === 'PATCH' && (
    /^\/api\/employees\/[^/]+$/.test(pathname)
    || /^\/api\/employees\/[^/]+\/profile-picture$/.test(pathname)
    || /^\/api\/admin\/locations\/[^/]+$/.test(pathname)
    || pathname === '/api/admin/profile'
    || pathname === '/api/profile/picture'
    || pathname === '/api/profile/details'
    || /^\/api\/admin\/announcements\/[^/]+$/.test(pathname)
  )) return true;
  if (request.method === 'PUT' && /^\/api\/admin\/announcements\/[^/]+\/attachment$/.test(pathname)) return true;
  if (request.method === 'PUT' && (
    pathname === '/api/profile/details'
    || pathname === '/api/profile/photo'
    || /^\/api\/profile\/documents\/[^/]+$/.test(pathname)
    || /^\/api\/admin\/employees\/[^/]+\/(?:details|documents\/[^/]+|photo)$/.test(pathname)
  )) return true;
  if (request.method === 'DELETE' && (
    /^\/api\/profile\/documents\/[^/]+$/.test(pathname)
    || /^\/api\/admin\/employees\/[^/]+\/documents\/[^/]+$/.test(pathname)
  )) return true;
  if (request.method === 'POST' && (
    pathname === '/api/profile/details/submit'
    || /^\/api\/admin\/employees\/[^/]+\/(?:unlock|extend)$/.test(pathname)
    || /^\/api\/admin\/employees\/[^/]+\/employment$/.test(pathname)
  )) return true;
  if (request.method === 'POST' && (
    /^\/api\/notifications\/[^/]+\/(?:read|ack)$/.test(pathname)
    || pathname === '/api/notifications/read-all'
  )) return true;
  if (request.method === 'DELETE' && (
    /^\/api\/employees\/[^/]+$/.test(pathname)
    || /^\/api\/holidays\/\d{4}-\d{2}-\d{2}$/.test(pathname)
    || /^\/api\/admin\/locations\/[^/]+$/.test(pathname)
    || pathname === '/api/admin/attendance'
  )) return true;
  return false;
}

async function handleApi(request, response, url) {
  if (isStateMutationRequest(request, url.pathname)) {
    return runExclusive(() => handleApiInternal(request, response, url));
  }
  return handleApiInternal(request, response, url);
}

async function handleApiInternal(request, response, url) {
  const { pathname } = url;
  const requestAuth = requestSession(request);
  if (requestAuth?.user?.role === 'employee' && requestAuth.user.mustChangePassword === true) {
    const allowed = pathname === '/api/bootstrap'
      || pathname === '/api/updates'
      || pathname === '/api/me'
      || pathname === '/api/config'
      || pathname === '/api/logout'
      || pathname === '/api/password/change'
      || pathname === '/api/password/reminder-seen';
    if (!allowed) {
      return sendCodedError(
        response,
        403,
        'Update your temporary password before accessing workspace data.',
        'TEMP_PASSWORD_CHANGE_REQUIRED',
      );
    }
  }
  if (request.method === 'GET' && pathname === '/api/birthdays') {
    const auth = requireRole(request, response);
    if (!auth) return;
    if (!checkBirthdayReadLimit(auth.user.id)) {
      return sendCodedError(response, 429, 'Birthday information was requested too often. Please try again later.', 'BIRTHDAY_RATE_LIMIT');
    }
    const payload = buildBirthdayLists({
      employees: database.users,
      employeeDetails: database.employeeDetails,
      requesterId: auth.user.role === 'employee' ? auth.user.id : null,
      now: new Date(),
    });
    return sendJson(response, 200, payload, { 'Cache-Control': 'private, max-age=60' });
  }
  if (request.method === 'GET' && pathname === '/api/notifications') {
    const auth = requireRole(request, response);
    if (!auth) return;
    const now = new Date();
    const notifications = activeAnnouncementItems(auth.user.id, now).map((announcement) => {
      const read = getNotificationRead(auth.user.id, announcement.id);
      return {
        id: announcement.id,
        type: 'announcement',
        title: announcement.title,
        body: announcement.body,
        priority: announcement.priority,
        attachment: announcement.attachment
          ? { name: announcement.attachment.name, mime: announcement.attachment.mime, size: announcement.attachment.size }
          : null,
        createdAt: announcement.createdAt,
        expiresAt: announcement.expiresAt,
        read: Boolean(read?.readAt),
        acknowledged: Boolean(read?.ackAt),
      };
    });
    for (const provider of notificationProviders) {
      const provided = await provider(auth.user, now);
      if (!Array.isArray(provided)) throw new Error('Notification providers must return an array.');
      notifications.push(...provided.map((item) => {
        if (!isObject(item) || typeof item.id !== 'string' || !item.id) {
          throw new Error('Notification provider items must include an id.');
        }
        return {
          ...item,
          id: item.id.startsWith('virtual:') ? item.id : `virtual:${item.id}`,
          read: Boolean(item.read),
          acknowledged: Boolean(item.acknowledged),
        };
      }));
    }
    notifications.sort((left, right) => String(right.createdAt || '').localeCompare(String(left.createdAt || '')));
    const isFreshEmployeeLogin = auth.user.role === 'employee' && url.searchParams.get('freshLogin') === '1';
    const responseItems = notifications.slice(0, 50);
    if (isFreshEmployeeLogin) {
      for (const item of notifications.filter((entry) => entry.type === 'profile_document_rejected')) {
        if (responseItems.includes(item)) continue;
        if (responseItems.length === 50) responseItems.pop();
        responseItems.push(item);
      }
      responseItems.sort((left, right) => String(right.createdAt || '').localeCompare(String(left.createdAt || '')));
    }
    if (isFreshEmployeeLogin) {
      const details = database.employeeDetails[auth.user.id];
      let changed = false;
      if (details) {
        for (const item of responseItems) {
          const match = /^virtual:employee-details-document-quality:(aadhaarCard|qualification|resume)$/.exec(item.id);
          if (!match) continue;
          const issue = details.documentQualityIssues?.[match[1]];
          if (!issue || issue.resolvedAt || (issue.notifiedAt && Number.isFinite(Date.parse(issue.correctionDeadline)))) continue;
          issue.notifiedAt = now.toISOString();
          issue.correctionDeadline = new Date(now.getTime() + EMPLOYEE_DOCUMENT_CORRECTION_MS).toISOString();
          item.correctionDeadline = issue.correctionDeadline;
          item.body = documentQualityNotificationBody({ ...issue, kind: match[1] }, details, now);
          changed = true;
        }
      }
      if (changed) {
        await saveDatabase({ bumpRevision: false });
        notificationReadRevision += 1;
      }
    }
    const unreadCount = notifications.filter((item) => !item.read).length;
    return sendJson(response, 200, {
      serverNow: now.toISOString(),
      items: responseItems,
      unreadCount,
    });
  }

  if (request.method === 'POST' && pathname === '/api/notifications/read-all') {
    const auth = requireRole(request, response, 'employee');
    if (!auth) return;
    const now = new Date().toISOString();
    let changed = false;
    for (const announcement of activeAnnouncementItems(auth.user.id, new Date(now))) {
      let read = getNotificationRead(auth.user.id, announcement.id);
      if (!read) {
        read = { employeeId: auth.user.id, announcementId: announcement.id, readAt: now, ackAt: null };
        database.notificationReads.push(read);
        changed = true;
      } else if (!read.readAt) {
        read.readAt = now;
        changed = true;
      }
    }
    if (database.employeeDetails[auth.user.id]) {
      const details = employeeDetailsRecord(auth.user.id);
      if (details.status !== 'submitted' && !details.deadlineReadAt) {
        details.deadlineReadAt = now;
        changed = true;
      }
      for (const reminder of details.reminders) {
        if (!reminder.readAt) {
          reminder.readAt = now;
          changed = true;
        }
      }
      for (const update of details.adminUpdates) {
        if (!update.readAt) {
          update.readAt = now;
          changed = true;
        }
      }
      for (const issue of Object.values(details.documentQualityIssues)) {
        if (!issue.readAt) {
          issue.readAt = now;
          changed = true;
        }
      }
    }
    if (changed) {
      await saveDatabase({ bumpRevision: false });
      notificationReadRevision += 1;
    }
    return sendJson(response, 200, { ok: true });
  }

  const notificationAction = /^\/api\/notifications\/([^/]+)\/(read|ack)$/.exec(pathname);
  if (request.method === 'POST' && notificationAction) {
    const auth = requireRole(request, response, 'employee');
    if (!auth) return;
    const notificationId = decodeURIComponent(notificationAction[1]);
    if (notificationId.startsWith('virtual:employee-details-')) {
      const details = employeeDetailsRecord(auth.user.id);
      const now = new Date().toISOString();
      let updated = false;
      if (notificationId === 'virtual:employee-details-deadline' && notificationAction[2] === 'read') {
        details.deadlineReadAt = now;
        updated = true;
      } else {
        const documentQualityMatch = /^virtual:employee-details-document-quality:(aadhaarCard|qualification|resume)$/.exec(notificationId);
        const reminderMatch = /^virtual:employee-details-reminder:([0-9a-f-]+)$/.exec(notificationId);
        const updateMatch = /^virtual:employee-details-updated:([0-9a-f-]+)$/.exec(notificationId);
        const target = documentQualityMatch
          ? details.documentQualityIssues[documentQualityMatch[1]]
          : reminderMatch
          ? details.reminders.find((item) => item.id === reminderMatch[1])
          : updateMatch ? details.adminUpdates.find((item) => item.id === updateMatch[1]) : null;
        if (target && notificationAction[2] === 'read') {
          target.readAt = now;
          updated = true;
        }
      }
      if (!updated) return sendJson(response, 404, { error: 'Notification not found.' });
      await saveDatabase({ bumpRevision: false });
      notificationReadRevision += 1;
      return sendJson(response, 200, { ok: true });
    }
    const announcement = database.announcements.find((item) => item.id === notificationId);
    if (!announcement || !activeForEmployee(announcement, auth.user.id, new Date())) {
      return sendJson(response, 404, { error: 'Notification not found.' });
    }
    const now = new Date().toISOString();
    let read = getNotificationRead(auth.user.id, announcement.id);
    let changed = false;
    if (!read) {
      read = { employeeId: auth.user.id, announcementId: announcement.id, readAt: now, ackAt: null };
      database.notificationReads.push(read);
      changed = true;
    } else if (!read.readAt) {
      read.readAt = now;
      changed = true;
    }
    if (notificationAction[2] === 'ack' && !read.ackAt) {
      read.ackAt = now;
      changed = true;
    }
    if (changed) {
      await saveDatabase({ bumpRevision: false });
      notificationReadRevision += 1;
    }
    return sendJson(response, 200, { ok: true });
  }

  const notificationAttachment = /^\/api\/notifications\/([^/]+)\/attachment$/.exec(pathname);
  if (request.method === 'GET' && notificationAttachment) {
    const auth = requireRole(request, response);
    if (!auth) return;
    const announcement = database.announcements.find((item) => item.id === decodeURIComponent(notificationAttachment[1]));
    const isAdmin = auth.user.role === 'admin';
    if (!announcement || !announcement.attachment?.docId
      || (!isAdmin && !activeForEmployee(announcement, auth.user.id, new Date()))) {
      return sendJson(response, 404, { error: 'Attachment not found.' });
    }
    const document = await documentStore.readDocument(announcement.attachment.docId);
    if (!document) return sendJson(response, 404, { error: 'Attachment not found.' });
    const name = sanitiseDocumentName(announcement.attachment.name);
    const etag = `"${document.sha256}"`;
    const headers = {
      'Content-Type': document.mime,
      'Content-Length': String(document.buffer.length),
      'Content-Disposition': `attachment; filename="${name}"`,
      'Cache-Control': 'private, no-store',
      'ETag': etag,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
    };
    if (document.mime === 'application/pdf') headers['Content-Security-Policy'] = "sandbox; default-src 'none'";
    response.writeHead(request.headers['if-none-match'] === etag ? 304 : 200, headers);
    if (request.headers['if-none-match'] !== etag) response.end(document.buffer);
    else response.end();
    return;
  }

  if (request.method === 'GET' && pathname === '/api/config') {
    return sendJson(response, 200, {
      setupRequired: !database.users.some((user) => user.role === 'admin'),
    });
  }

  if (request.method === 'POST' && pathname === '/api/setup') {
    if (database.users.some((user) => user.role === 'admin')) return sendJson(response, 409, { error: 'Administrator setup has already been completed.' });
    const body = await readRequestBody(request);
    const name = String(body.name || '').trim();
    const username = String(body.username || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (name.length < 2 || !validAdminUsername(username) || password.length < 10) {
      return sendJson(response, 400, { error: 'Enter a name, a username (3–30 letters, numbers, . _ or -) or a valid email address, and a password of at least 10 characters.' });
    }
    const passwordRecord = await createPasswordRecord(password);
    if (database.users.some((user) => user.role === 'admin')) {
      return sendJson(response, 409, { error: 'Administrator setup has already been completed.' });
    }
    const admin = { id: `admin-${crypto.randomUUID()}`, name, username, role: 'admin', active: true, ...passwordRecord, createdAt: new Date().toISOString() };
    database.users.push(admin);
    await saveDatabase();
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, { userId: admin.id, expiresAt: Date.now() + SESSION_TTL_MS });
    return sendJson(response, 201, { user: publicUser(admin) }, { 'Set-Cookie': sessionCookie(token, request) });
  }

  if (request.method === 'POST' && pathname === '/api/login') {
    const body = await readRequestBody(request);
    const username = String(body.username || '').trim().toLowerCase();
    const password = String(body.password || '');
    const role = body.role === 'admin' || body.role === 'employee' ? body.role : null;
    if (!username || !password) {
      return sendCodedError(response, 400,
        role === 'admin'
          ? 'Enter your administrator username or email and password.'
          : 'Enter your employee ID and password.',
        'LOGIN_FIELDS_REQUIRED');
    }
    const matchingIdentity = database.users.find((candidate) => (
      candidate.role === 'admin' ? candidate.username?.toLowerCase() === username : candidate.id.toLowerCase() === username
    ));
    if (!matchingIdentity) {
      return sendCodedError(response, 401,
        role === 'admin'
          ? 'The administrator username or email was not found. Please check the details and try again.'
          : 'The employee ID was not found. Please check the ID or contact the administrator.',
        'LOGIN_ID_NOT_FOUND');
    }
    if (matchingIdentity.role !== role) {
      return sendCodedError(response, 403,
        role === 'admin'
          ? 'This belongs to an employee account. Use the Employee sign-in option to continue.'
          : 'This belongs to an administrator account. Use the Administrator sign-in option to continue.',
        'ROLE_MISMATCH');
    }
    if (!matchingIdentity.active || matchingIdentity.session?.revoked
      || (matchingIdentity.role === 'employee' && !isEmployedOn(matchingIdentity, istDate()))) {
      const status = matchingIdentity.employmentStatus || 'Inactive';
      return sendCodedError(response, 403,
        `Your account is marked "${status}" and sign-in is not available. Please contact the administrator.`,
        'ACCOUNT_INACTIVE');
    }
    if (!(await verifyPassword(password, matchingIdentity))) {
      return sendCodedError(response, 401,
        'The password you entered is incorrect. Please try again or use “Forgot your password?”.',
        'LOGIN_PASSWORD_INVALID');
    }
    const user = matchingIdentity;
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, { userId: user.id, expiresAt: Date.now() + SESSION_TTL_MS });
    return sendJson(response, 200, { user: publicUser(user) }, { 'Set-Cookie': sessionCookie(token, request) });
  }

  if (request.method === 'POST' && pathname === '/api/password/reminder-seen') {
    const auth = requireRole(request, response, 'employee');
    if (!auth) return;
    if (!auth.user.mustChangePassword) return sendJson(response, 200, { seen: false, passwordReminderDue: false });
    auth.user.passwordReminderDate = kolkataTimestamp().date;
    await saveDatabase();
    return sendJson(response, 200, { seen: true, passwordReminderDue: false });
  }

  if (request.method === 'POST' && pathname === '/api/password-reset/request') {
    const body = await readRequestBody(request);
    const employeeId = String(body.employeeId || '').trim();
    const employee = database.users.find((user) => user.role === 'employee' && user.active
      && user.id.toLowerCase() === employeeId.toLowerCase());
    if (employee) {
      const pending = database.passwordResetRequests.find((item) => item.employeeId === employee.id && item.expiresAt > Date.now());
      if (!pending) {
        const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
        database.passwordResetRequests = database.passwordResetRequests.filter((item) => item.employeeId !== employee.id);
        database.passwordResetRequests.push({
          employeeId: employee.id,
          employeeName: employee.name,
          code,
          codeHash: crypto.createHash('sha256').update(code).digest('hex'),
          expiresAt: Date.now() + RESET_CODE_TTL_MS,
          attempts: 0,
        });
        await saveDatabase();
      }
    }
    return sendJson(response, 200, { message: 'If that employee account is active, a reset request has been sent to the administrator.' });
  }

  if (request.method === 'POST' && pathname === '/api/password-reset/complete') {
    const body = await readRequestBody(request);
    const employeeId = String(body.employeeId || '').trim();
    const code = String(body.code || '').trim();
    const password = String(body.password || '');
    if (password.length < 8) return sendJson(response, 400, { error: 'Choose a new password with at least 8 characters.' });
    const reset = database.passwordResetRequests.find((item) => item.employeeId.toLowerCase() === employeeId.toLowerCase());
    if (!reset || reset.expiresAt <= Date.now() || reset.attempts >= 5) {
      database.passwordResetRequests = database.passwordResetRequests.filter((item) => item !== reset);
      await saveDatabase();
      return sendJson(response, 400, { error: 'That reset code is invalid or expired. Ask the administrator for a new code.' });
    }
    reset.attempts += 1;
    const submittedHash = crypto.createHash('sha256').update(code).digest();
    const storedHash = Buffer.from(reset.codeHash, 'hex');
    const matches = /^\d{6}$/.test(code) && storedHash.length === submittedHash.length && crypto.timingSafeEqual(storedHash, submittedHash);
    if (!matches) {
      if (reset.attempts >= 5) database.passwordResetRequests = database.passwordResetRequests.filter((item) => item !== reset);
      await saveDatabase();
      return sendJson(response, 400, { error: 'That reset code is invalid or expired. Ask the administrator for a new code.' });
    }
    const employee = database.users.find((user) => user.role === 'employee' && user.active && user.id === reset.employeeId);
    if (!employee) return sendJson(response, 400, { error: 'This employee account is not active.' });
    Object.assign(employee, await createPasswordRecord(password));
    database.passwordResetRequests = database.passwordResetRequests.filter((item) => item !== reset);
    await saveDatabase();
    return sendJson(response, 200, { message: 'Password changed. Sign in with the new password.' });
  }

  if (request.method === 'POST' && pathname === '/api/admin/password-reset/request') {
    const body = await readRequestBody(request);
    const username = String(body.username || '').trim().toLowerCase();
    const admin = database.users.find((user) => user.role === 'admin' && user.active
      && String(user.username || '').toLowerCase() === username);
    if (admin) {
      const pending = database.adminPasswordResetRequests.find((item) => item.adminId === admin.id && item.expiresAt > Date.now());
      if (!pending) {
        const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
        database.adminPasswordResetRequests = database.adminPasswordResetRequests.filter((item) => item.adminId !== admin.id);
        database.adminPasswordResetRequests.push({
          adminId: admin.id,
          adminName: admin.name,
          codeHash: crypto.createHash('sha256').update(code).digest('hex'),
          expiresAt: Date.now() + RESET_CODE_TTL_MS,
          attempts: 0,
        });
        await saveDatabase();
        console.log(`[Yitran recovery] Administrator "${admin.name}" reset code: ${code} (expires in 15 minutes).`);
      }
    }
    return sendJson(response, 200, {
      message: 'If this administrator account exists, a one-time recovery code was issued to the server operator. Check the server console or ask your system administrator.',
    });
  }

  if (request.method === 'POST' && pathname === '/api/admin/password-reset/complete') {
    const body = await readRequestBody(request);
    const username = String(body.username || '').trim().toLowerCase();
    const code = String(body.code || '').trim();
    const password = String(body.password || '');
    if (password.length < 10 || password.length > 128) {
      return sendCodedError(response, 400, 'Choose a new administrator password with at least 10 characters.', 'INVALID_ADMIN_PASSWORD');
    }
    const admin = database.users.find((user) => user.role === 'admin' && user.active
      && String(user.username || '').toLowerCase() === username);
    if (!admin) return sendCodedError(response, 400, 'That reset code is invalid or expired. Request a new recovery code.', 'INVALID_ADMIN_RESET');
    const reset = database.adminPasswordResetRequests.find((item) => item.adminId === admin.id);
    if (!reset || reset.expiresAt <= Date.now() || reset.attempts >= 5) {
      database.adminPasswordResetRequests = database.adminPasswordResetRequests.filter((item) => item !== reset);
      await saveDatabase();
      return sendCodedError(response, 400, 'That reset code is invalid or expired. Request a new recovery code.', 'INVALID_ADMIN_RESET');
    }
    reset.attempts += 1;
    const submittedHash = crypto.createHash('sha256').update(code).digest();
    const storedHash = Buffer.from(reset.codeHash, 'hex');
    const matches = /^\d{6}$/.test(code) && storedHash.length === submittedHash.length
      && crypto.timingSafeEqual(storedHash, submittedHash);
    if (!matches) {
      if (reset.attempts >= 5) database.adminPasswordResetRequests = database.adminPasswordResetRequests.filter((item) => item !== reset);
      await saveDatabase();
      return sendCodedError(response, 400, 'That reset code is incorrect or expired. Request a new recovery code if needed.', 'INVALID_ADMIN_RESET');
    }
    Object.assign(admin, await createPasswordRecord(password));
    database.adminPasswordResetRequests = database.adminPasswordResetRequests.filter((item) => item !== reset);
    for (const [token, session] of sessions) if (session.userId === admin.id) sessions.delete(token);
    await saveDatabase();
    return sendJson(response, 200, { message: 'Administrator password changed. Sign in with the new password.' });
  }

  if (request.method === 'POST' && pathname === '/api/password/change') {
    const auth = requireRole(request, response, null);
    if (!auth) return;
    const body = await readRequestBody(request);
    if (!isObject(body) || Object.keys(body).some((key) => !['currentPassword', 'newPassword'].includes(key))
      || typeof body.currentPassword !== 'string' || typeof body.newPassword !== 'string'
      || body.newPassword.length < 8 || body.newPassword.length > 128) {
      return sendCodedError(response, 400, 'Enter your current password and a new password with at least 8 characters.', 'INVALID_PASSWORD_CHANGE');
    }
    if (!(await verifyPassword(body.currentPassword, auth.user))) {
      return sendCodedError(response, 400, 'Your current password is incorrect.', 'CURRENT_PASSWORD_INVALID');
    }
    if (body.currentPassword === body.newPassword) {
      return sendCodedError(response, 400, 'Choose a new password that is different from your current password.', 'PASSWORD_UNCHANGED');
    }
    Object.assign(auth.user, await createPasswordRecord(body.newPassword));
    auth.user.mustChangePassword = false;
    delete auth.user.passwordReminderDate;
    for (const [token, session] of sessions) {
      if (session.userId === auth.user.id && token !== auth.token) sessions.delete(token);
    }
    await saveDatabase();
    return sendJson(response, 200, { user: publicUser(auth.user) });
  }

  if (request.method === 'POST' && pathname === '/api/logout') {
    const auth = requestSession(request);
    if (auth) sessions.delete(auth.token);
    return sendJson(response, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', request, 0) });
  }

  if (request.method === 'GET' && pathname === '/api/attendance/photo') {
    const auth = requestSession(request);
    if (!auth?.user) {
      return sendJson(response, 401, { error: 'Please sign in again.' });
    }
    const recordId = url.searchParams.get('recordId') || '';
    const punchName = url.searchParams.get('punch') || '';
    if (!recordId || !['check-in', 'check-out'].includes(punchName)) {
      return sendJson(response, 400, { error: 'Choose a valid attendance photo.' });
    }
    const record = database.records.find((item) => item.id === recordId);
    const punchKey = punchName === 'check-in' ? 'checkIn' : 'checkOut';
    if (!record
      || (auth.user.role !== 'admin' && record.employeeId !== auth.user.id)
      || !record[punchKey]?.photo) {
      return sendJson(response, 404, { error: 'Attendance photo not found.' });
    }
    const dataUrl = record[punchKey].photo;
    const match = /^data:image\/jpeg;base64,([A-Za-z0-9+/]+=*)$/.exec(dataUrl);
    if (!match) return sendJson(response, 404, { error: 'Attendance photo not found.' });
    const photo = Buffer.from(match[1], 'base64');
    const etag = `"${crypto.createHash('sha256').update(photo).digest('hex')}"`;
    if (request.headers['if-none-match'] === etag) {
      response.writeHead(304, {
        'Cache-Control': 'private, no-cache',
        'ETag': etag,
        'X-Content-Type-Options': 'nosniff',
      });
      response.end();
      return;
    }
    response.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Cache-Control': 'private, no-cache',
      'ETag': etag,
      'X-Content-Type-Options': 'nosniff',
      'Content-Length': String(photo.length),
    });
    response.end(photo);
    return;
  }

  if (request.method === 'GET' && pathname === '/healthz') {
    return sendJson(response, 200, { ok: true });
  }

  if (request.method === 'GET' && pathname === '/api/me') {
    const auth = requireRole(request, response, null);
    if (!auth) return;
    return sendJson(response, 200, { user: publicUser(auth.user) });
  }

  if (request.method === 'PATCH' && pathname === '/api/admin/profile') {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const body = await readRequestBody(request);
    if (!isObject(body) || Object.keys(body).length !== 2
      || Object.keys(body).some((key) => !['name', 'username'].includes(key))
      || typeof body.name !== 'string' || typeof body.username !== 'string') {
      return sendCodedError(response, 400, 'Provide an administrator name and username.', 'INVALID_ADMIN_PROFILE');
    }
    const name = cleanText(body.name).replace(/\s+/g, ' ');
    const username = body.username.trim().toLowerCase();
    if (name.length < 2 || name.length > 80 || !validAdminUsername(username)) {
      return sendCodedError(response, 400, 'Enter a name between 2 and 80 characters and a valid username or email address.', 'INVALID_ADMIN_PROFILE');
    }
    if (database.users.some((user) => user.role === 'admin'
      && user.id !== auth.user.id && String(user.username || '').toLowerCase() === username)) {
      return sendCodedError(response, 409, 'An administrator already uses that username.', 'DUPLICATE_USERNAME');
    }
    auth.user.name = name;
    auth.user.username = username;
    await saveDatabase();
    return sendJson(response, 200, { user: publicUser(auth.user) });
  }

  if (request.method === 'PATCH' && pathname === '/api/profile/picture') {
    const auth = requireRole(request, response, null);
    if (!auth) return;
    const body = await readRequestBody(request);
    if (!isObject(body) || Object.keys(body).length !== 1
      || Object.keys(body)[0] !== 'profilePicture' || !validProfilePicture(body.profilePicture)) {
      return sendCodedError(response, 400, 'Choose a valid profile picture before saving.', 'INVALID_PROFILE_PICTURE');
    }
    auth.user.profilePicture = body.profilePicture;
    auth.user.updatedAt = new Date().toISOString();
    await saveDatabase();
    return sendJson(response, 200, { user: publicUser(auth.user) });
  }

  if (request.method === 'GET' && pathname === '/api/updates') {
    const auth = requireRole(request, response);
    if (!auth) return;
    return sendJson(response, 200, {
      revision: databaseRevision,
      notificationRevision: notificationReadRevision,
      passwordReminderDue: auth.user.role === 'employee'
        && auth.user.mustChangePassword === true
        && auth.user.passwordReminderDate !== kolkataTimestamp().date,
    });
  }

  if (request.method === 'GET' && pathname === '/api/bootstrap') {
    const auth = requireRole(request, response);
    if (!auth) return;
    const isAdmin = auth.user.role === 'admin';
    if (auth.user.role === 'employee' && auth.user.mustChangePassword === true) {
      return sendJson(response, 200, {
        user: publicUser(auth.user),
        employees: [],
        passwordResetRequests: [],
        records: [],
        holidays: [],
        locations: [],
        revision: databaseRevision,
        pendingCount: 0,
      });
    }
    if (!isAdmin && ['warn', 'block'].includes(database.profileEnforcement)) {
      const details = employeeDetailsRecord(auth.user.id);
      if (details.status !== 'submitted' && !details.firstPromptedAt
        && !isProfileDeadlineExempt(auth.user)) {
        details.firstPromptedAt = new Date().toISOString();
        await saveDatabase({ bumpRevision: false });
      }
    }
    const ownRecords = database.records.filter((record) => isAdmin || record.employeeId === auth.user.id);
    const data = {
      user: publicUser(auth.user),
      employees: isAdmin ? database.users.filter((user) => user.role === 'employee').map(cleanEmployee) : [],
      passwordResetRequests: isAdmin ? database.passwordResetRequests
        .filter((item) => item.expiresAt > Date.now())
        .map(({ employeeId, employeeName, code, expiresAt }) => ({ employeeId, employeeName, code, expiresAt })) : [],
      records: ownRecords.map(publicRecord),
      holidays: allHolidays(),
      locations: isAdmin
        ? database.locations
        : database.locations.filter((location) => location.active).map(({ id, name, radiusMeters }) => ({ id, name, radiusMeters })),
      revision: databaseRevision,
    };
    if (isAdmin) {
      data.pendingCount = pendingAttendanceItems().length;
    }
    return sendJson(response, 200, data);
  }

  if (request.method === 'GET' && pathname === '/api/profile/details') {
    const auth = requireRole(request, response, 'employee');
    if (!auth) return;
    const now = new Date();
    const details = employeeDetailsRecord(auth.user.id);
    if (['warn', 'block'].includes(database.profileEnforcement)
      && details.status !== 'submitted' && !details.firstPromptedAt
      && !isProfileDeadlineExempt(auth.user)) {
      details.firstPromptedAt = now.toISOString();
      await saveDatabase({ bumpRevision: false });
    }
    return sendJson(response, 200, profileDetailsView(auth.user, details, now));
  }

  if (request.method === 'POST' && pathname === '/api/profile/aadhaar-verification') {
    const auth = requireRole(request, response, 'employee');
    if (!auth) return;
    const body = await readRequestBody(request);
    const aadhaarNumber = normaliseAadhaar(String(body?.aadhaarNumber || ''));
    if (!aadhaarNumber) {
      return sendJson(response, 200, { status: 'invalid_number' });
    }
    const details = employeeDetailsRecord(auth.user.id);
    const metadata = details.documents.aadhaarCard;
    if (!metadata || (details.documentQualityIssues.aadhaarCard
      && !details.documentQualityIssues.aadhaarCard.resolvedAt)) {
      return sendJson(response, 200, { status: 'missing_document' });
    }
    const document = await documentStore.readDocument(metadata.docId);
    if (!document || document.mime !== 'application/pdf') {
      return sendJson(response, 200, { status: 'unreadable' });
    }
    return sendJson(response, 200, verifyAadhaarPdf(document.buffer, aadhaarNumber));
  }

  if (request.method === 'PUT' && pathname === '/api/profile/details') {
    const auth = requireRole(request, response, 'employee');
    if (!auth) return;
    const details = employeeDetailsRecord(auth.user.id);
    if (details.status === 'submitted') {
      return sendCodedError(response, 409, 'Your details have been submitted and can no longer be edited.', 'PROFILE_DETAILS_LOCKED');
    }
    const body = await readRequestBody(request);
    if (!isObject(body)) return sendCodedError(response, 400, 'Enter valid employee details.', 'INVALID_PROFILE_DETAILS');
    const validation = validateProfileFields({
      dateOfBirth: details.dateOfBirth || '',
      bloodGroup: details.bloodGroup || '',
      joiningDate: details.joiningDate || '',
      aadhaarNumber: details.aadhaarNumber || '',
      consent: details.consent === true,
      ...body,
    }, new Date(), false);
    if (validation.error) return sendCodedError(response, 400, validation.error, 'INVALID_PROFILE_DETAILS');
    const allowed = ['dateOfBirth', 'bloodGroup', 'joiningDate', 'aadhaarNumber', 'consent'];
    if (Object.keys(body).some((key) => !allowed.includes(key))) {
      return sendCodedError(response, 400, 'Enter valid employee details.', 'INVALID_PROFILE_DETAILS');
    }
    for (const field of ['dateOfBirth', 'bloodGroup', 'joiningDate', 'consent']) {
      if (Object.hasOwn(body, field)) details[field] = body[field] === '' ? '' : validation.fields[field];
    }
    if (Object.hasOwn(body, 'aadhaarNumber')) {
      details.aadhaarNumber = body.aadhaarNumber ? validation.fields.aadhaarNumber : '';
    }
    details.status = 'draft';
    details.version += 1;
    details.updatedAt = new Date().toISOString();
    details.updatedBy = auth.user.id;
    await saveDatabase();
    return sendJson(response, 200, profileDetailsView(auth.user, details));
  }

  if (request.method === 'POST' && pathname === '/api/profile/details/submit') {
    const auth = requireRole(request, response, 'employee');
    if (!auth) return;
    const details = employeeDetailsRecord(auth.user.id);
    if (details.status === 'submitted') {
      return sendCodedError(response, 409, 'Your details have already been submitted.', 'PROFILE_DETAILS_LOCKED');
    }
    const validation = validateProfileFields({
      dateOfBirth: details.dateOfBirth,
      bloodGroup: details.bloodGroup,
      joiningDate: details.joiningDate,
      aadhaarNumber: details.aadhaarNumber,
      consent: details.consent,
    }, new Date(), true);
    if (validation.error || Object.keys(EMPLOYEE_DOCUMENT_KINDS).some((kind) => !details.documents[kind])) {
      return sendCodedError(response, 400, validation.error || 'Upload all three required documents before submitting.', 'PROFILE_DETAILS_INCOMPLETE');
    }
    if (Object.keys(EMPLOYEE_DOCUMENT_KINDS).some((kind) => details.documentQualityIssues[kind]
      && !details.documentQualityIssues[kind].resolvedAt)) {
      return sendCodedError(response, 400, 'Replace each rejected document before submitting your details.', 'PROFILE_DOCUMENT_REJECTED');
    }
    const aadhaarDocument = await documentStore.readDocument(details.documents.aadhaarCard.docId);
    const aadhaarVerification = aadhaarDocument?.mime === 'application/pdf'
      ? verifyAadhaarPdf(aadhaarDocument.buffer, validation.fields.aadhaarNumber)
      : { status: 'unreadable' };
    if (aadhaarVerification.status !== 'match') {
      const mismatch = aadhaarVerification.status === 'mismatch';
      return sendCodedError(
        response,
        422,
        mismatch
          ? 'The Aadhaar number you entered does not match the number in the uploaded Aadhaar card PDF. Check the number or upload the correct card.'
          : 'We could not read the full Aadhaar number in the uploaded PDF. Upload a clear, text-readable Aadhaar card PDF.',
        mismatch ? 'AADHAAR_MISMATCH' : 'AADHAAR_UNREADABLE',
      );
    }
    details.status = 'submitted';
    details.version += 1;
    details.updatedAt = new Date().toISOString();
    details.updatedBy = auth.user.id;
    await saveDatabase();
    return sendJson(response, 200, profileDetailsView(auth.user, details));
  }

  const ownProfileDocument = /^\/api\/profile\/documents\/([^/]+)$/.exec(pathname);
  if (ownProfileDocument && ['GET', 'PUT', 'DELETE'].includes(request.method)) {
    const auth = requireRole(request, response, 'employee');
    if (!auth) return;
    const kind = decodeURIComponent(ownProfileDocument[1]);
    if (!Object.hasOwn(EMPLOYEE_DOCUMENT_KINDS, kind)) return sendJson(response, 404, { error: 'Document type not found.' });
    const details = employeeDetailsRecord(auth.user.id);
    if (request.method === 'GET') {
      const metadata = details.documents[kind];
      if (!metadata) return sendJson(response, 404, { error: 'Document not found.' });
      const document = await documentStore.readDocument(metadata.docId);
      if (!document) return sendJson(response, 404, { error: 'Document not found.' });
      await writeProfileDocument(response, document, metadata.name, true);
      return;
    }
    const activeQualityIssue = details.documentQualityIssues[kind] && !details.documentQualityIssues[kind].resolvedAt;
    if (details.status === 'submitted' && !(request.method === 'PUT' && activeQualityIssue && !details.documents[kind])) {
      return sendCodedError(response, 409, 'Your details have been submitted and can no longer be edited.', 'PROFILE_DETAILS_LOCKED');
    }
    if (request.method === 'DELETE') {
      const previous = details.documents[kind];
      if (previous) await documentStore.deleteDocument(previous.docId);
      delete details.documents[kind];
      details.status = 'draft';
      details.version += 1;
      details.updatedAt = new Date().toISOString();
      details.updatedBy = auth.user.id;
      await saveDatabase();
      return sendJson(response, 200, profileDetailsView(auth.user, details));
    }
    checkProfileUploadLimit(auth.user.id);
    const buffer = await readRawRequestBody(request);
    if (profileDocumentBytes(details, kind) + buffer.length > 8 * 1024 * 1024) {
      return sendCodedError(response, 413, 'Employee documents must total 8 MB or less.', 'PROFILE_DOCUMENT_LIMIT');
    }
    const mime = sniffDocument(buffer);
    if (!mime) return sendCodedError(response, 415, 'Only valid PDF documents are allowed.', 'UNSUPPORTED_DOCUMENT');
    const quality = await inspectEmployeeDocument(buffer, mime);
    if (!quality.valid) {
      const previous = details.documents[kind];
      const issue = recordDocumentQualityRejection(details, kind, quality, {
        actorIsEmployee: true,
        preserveExistingDocument: Boolean(previous && !activeQualityIssue),
      });
      if (issue) {
        recordDocumentQualityRejectionAudit(auth.user, kind, quality, auth.user, new Date());
        await saveDatabase();
        notificationReadRevision += 1;
        const blockedUntil = isActiveDocumentAttendanceBlock(details);
        return sendCodedError(response, 422, quality.message, 'EMPLOYEE_DOCUMENT_REJECTED', {
          correctionDeadline: issue.correctionDeadline,
          attendanceBlockedUntil: blockedUntil,
        });
      }
      return sendCodedError(response, 422, quality.message, 'EMPLOYEE_DOCUMENT_REJECTED');
    }
    if (mime !== 'application/pdf') {
      return sendCodedError(response, 415, 'Only valid PDF documents are allowed.', 'UNSUPPORTED_DOCUMENT');
    }
    if (kind === 'aadhaarCard') {
      const headerNumber = String(request.headers['x-aadhaar-number'] || '');
      const aadhaarNumber = normaliseAadhaar(headerNumber) || normaliseAadhaar(details.aadhaarNumber || '');
      if (aadhaarNumber) {
        const verification = verifyAadhaarPdf(buffer, aadhaarNumber);
        if (verification.status !== 'match') {
          const mismatch = verification.status === 'mismatch';
          return sendCodedError(
            response,
            422,
            mismatch
              ? 'The Aadhaar number you entered does not match the number in this PDF. The file was not uploaded.'
              : 'We could not read the full Aadhaar number in this PDF. Choose a clear, text-readable Aadhaar card PDF.',
            mismatch ? 'AADHAAR_MISMATCH' : 'AADHAAR_UNREADABLE',
          );
        }
      }
    }
    const name = sanitiseDocumentName(request.headers['x-file-name'] || EMPLOYEE_DOCUMENT_KINDS[kind]);
    const docId = await documentStore.saveDocument({
      ownerId: auth.user.id,
      kind: `employee-${kind}`,
      buffer,
    });
    const previous = details.documents[kind];
    const wasSubmitted = details.status === 'submitted';
    const document = await documentStore.readDocument(docId);
    details.documents[kind] = {
      docId,
      name,
      mime: document.mime,
      size: document.size,
      createdAt: document.createdAt,
    };
    resolveDocumentQualityIssue(details, kind);
    if (!wasSubmitted) details.status = 'draft';
    details.version += 1;
    details.updatedAt = new Date().toISOString();
    details.updatedBy = auth.user.id;
    await saveDatabase();
    if (previous) await documentStore.deleteDocument(previous.docId);
    notificationReadRevision += 1;
    return sendJson(response, 200, profileDetailsView(auth.user, details));
  }

  if (request.method === 'PUT' && pathname === '/api/profile/photo') {
    const auth = requireRole(request, response, 'employee');
    if (!auth) return;
    const body = await readRequestBody(request);
    if (!isObject(body) || Object.keys(body).length !== 1
      || !Object.hasOwn(body, 'profilePicture') || !validProfilePicture(body.profilePicture)) {
      return sendCodedError(response, 400, 'Choose a valid profile picture before saving.', 'INVALID_PROFILE_PICTURE');
    }
    auth.user.profilePicture = body.profilePicture;
    auth.user.updatedAt = new Date().toISOString();
    await saveDatabase();
    return sendJson(response, 200, { user: publicUser(auth.user) });
  }

  const adminProfileCompletion = request.method === 'GET'
    && pathname === '/api/admin/profile-completion';
  if (adminProfileCompletion) {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const now = new Date();
    const today = istDate(now);
    const rows = database.users.filter((user) => user.role === 'employee').map((employee) => {
      const details = employeeDetailsRecord(employee.id);
      const deadline = profileDeadlineState(employee, details, now);
      const ended = !isEmployedOn(employee, today);
      const documentCorrectionDeadline = Object.values(details.documentQualityIssues)
        .map((issue) => issue && !issue.resolvedAt && issue.correctionDeadline)
        .filter((value) => Number.isFinite(Date.parse(value)))
        .sort((left, right) => Date.parse(left) - Date.parse(right))[0] || null;
      const effectiveDeadline = documentCorrectionDeadline || deadline.dueAt;
      return {
        employeeId: employee.id,
        name: employee.name,
        profilePicture: employee.profilePicture || null,
        status: profileCompletionStatus(details),
        dueAt: deadline.dueAt,
        documentCorrectionDeadline,
        extendedUntil: details.extendedUntil || null,
        employmentStatus: employee.employmentStatus || (employee.active ? 'Active' : 'Inactive'),
        endDate: employee.endDate || '',
        ended,
        deadlineState: !effectiveDeadline ? 'none' : Date.parse(effectiveDeadline) <= now.getTime() ? 'overdue' : 'active',
      };
    });
    const summary = {
      completed: rows.filter((item) => item.status === 'submitted').length,
      inProgress: rows.filter((item) => item.status === 'draft').length,
      notStarted: rows.filter((item) => item.status === 'not_started').length,
      overdue: rows.filter((item) => item.status !== 'submitted' && item.deadlineState === 'overdue').length,
      ended: rows.filter((item) => item.ended).length,
    };
    return sendJson(response, 200, {
      profileEnforcement: database.profileEnforcement,
      serverNow: now.toISOString(),
      summary,
      employees: rows,
    });
  }

  if (request.method === 'POST' && pathname === '/api/admin/profile-enforcement') {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const body = await readRequestBody(request);
    if (!isObject(body) || Object.keys(body).length !== 1
      || !['off', 'warn', 'block'].includes(body.profileEnforcement)) {
      return sendCodedError(response, 400, 'Choose Off, Warn only, or Block attendance after the deadline.', 'INVALID_PROFILE_ENFORCEMENT');
    }
    const previous = database.profileEnforcement;
    database.profileEnforcement = body.profileEnforcement;
    appendAuditEntry({
      actorId: auth.user.id,
      actorName: auth.user.name,
      action: 'employee.profile_enforcement',
      targetType: 'profile_completion',
      targetId: 'settings',
      summary: `Profile completion enforcement changed from ${previous} to ${body.profileEnforcement}.`,
    });
    await saveDatabase();
    return sendJson(response, 200, { profileEnforcement: database.profileEnforcement });
  }

  if (request.method === 'POST' && pathname === '/api/admin/profile-completion/remind') {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const body = await readRequestBody(request);
    if (!isObject(body) || Object.keys(body).some((key) => key !== 'employeeIds')) {
      return sendCodedError(response, 400, 'Choose valid employee IDs to remind.', 'INVALID_REMINDER_TARGETS');
    }
    const requestedIds = body.employeeIds === undefined ? null : body.employeeIds;
    if (requestedIds !== null && (!Array.isArray(requestedIds) || requestedIds.length > 1000
      || requestedIds.some((id) => typeof id !== 'string'))) {
      return sendCodedError(response, 400, 'Choose valid employee IDs to remind.', 'INVALID_REMINDER_TARGETS');
    }
    const selected = database.users.filter((employee) => employee.role === 'employee'
      && (!requestedIds || requestedIds.includes(employee.id))
      && employee.active === true
      && isEmployedOn(employee, istDate())
      && employeeDetailsRecord(employee.id).status !== 'submitted');
    const now = new Date().toISOString();
    for (const employee of selected) {
      const details = employeeDetailsRecord(employee.id);
      details.reminders.push({ id: crypto.randomUUID(), createdAt: now, readAt: null });
      details.reminders = details.reminders.slice(-20);
    }
    appendAuditEntry({
      actorId: auth.user.id,
      actorName: auth.user.name,
      action: 'employee.profile_reminder',
      targetType: 'profile_completion',
      targetId: 'selected',
      summary: `Sent profile completion reminders to ${selected.length} employee(s).`,
    });
    await saveDatabase();
    return sendJson(response, 200, { remindedCount: selected.length });
  }

  const adminEmployeeDetails = /^\/api\/admin\/employees\/([^/]+)\/details$/.exec(pathname);
  if (adminEmployeeDetails && request.method === 'GET') {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const employeeId = decodeURIComponent(adminEmployeeDetails[1]);
    const employee = database.users.find((item) => item.role === 'employee' && item.id === employeeId);
    if (!employee) return sendJson(response, 404, { error: 'Employee not found.' });
    const now = new Date();
    const priorView = database.auditLog.some((entry) => entry.action === 'details.view'
      && entry.actorId === auth.user.id && entry.targetId === employee.id
      && Date.parse(entry.at) > now.getTime() - 60 * 60 * 1000);
    if (!priorView) {
      appendAuditEntry({
        actorId: auth.user.id,
        actorName: auth.user.name,
        action: 'details.view',
        targetType: 'employee',
        targetId: employee.id,
        summary: `Viewed details for employee ${employee.id}.`,
        at: now.toISOString(),
      });
      await saveDatabase();
    }
    const details = employeeDetailsRecord(employee.id);
    const allowedActivity = new Set([
      'details.view', 'employee.details_edit', 'employee.details_unlock',
      'employee.details_extend', 'employee.document_change', 'employee.employment_change',
      'employee.profile_reminder', 'employee.profile_enforcement',
    ]);
    const history = database.auditLog.filter((entry) => entry.targetId === employee.id
      && allowedActivity.has(entry.action)).slice(-100).reverse().map((entry) => ({
      at: entry.at,
      actorName: entry.actorName,
      action: entry.action,
      summary: entry.summary,
    }));
    return sendJson(response, 200, {
      ...profileDetailsView(employee, details, now),
      employee: {
        ...cleanEmployee(employee),
        joiningDate: details.joiningDate || '',
        endReason: employee.endReason || '',
      },
      history,
    });
  }

  if (adminEmployeeDetails && request.method === 'PUT') {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const employeeId = decodeURIComponent(adminEmployeeDetails[1]);
    const employee = database.users.find((item) => item.role === 'employee' && item.id === employeeId);
    if (!employee) return sendJson(response, 404, { error: 'Employee not found.' });
    const body = await readRequestBody(request);
    const { version, ...input } = body || {};
    if (!Number.isSafeInteger(version)) return sendCodedError(response, 400, 'A current employee details version is required.', 'VERSION_REQUIRED');
    const details = employeeDetailsRecord(employeeId);
    if (version !== details.version) {
      return sendCodedError(response, 409, 'This record was changed by someone else. Reload to continue.', 'VERSION_CONFLICT', {
        latest: profileDetailsView(employee, details),
      });
    }
    const allowed = ['dateOfBirth', 'bloodGroup', 'joiningDate', 'aadhaarNumber'];
    if (!isObject(input) || Object.keys(input).some((key) => !allowed.includes(key))) {
      return sendCodedError(response, 400, 'Enter valid employee details.', 'INVALID_PROFILE_DETAILS');
    }
    const validation = validateProfileFields({
      dateOfBirth: details.dateOfBirth || '',
      bloodGroup: details.bloodGroup || '',
      joiningDate: details.joiningDate || '',
      aadhaarNumber: details.aadhaarNumber || '',
      ...input,
    }, new Date(), false);
    if (validation.error) return sendCodedError(response, 400, validation.error, 'INVALID_PROFILE_DETAILS');
    const changed = [];
    for (const field of ['dateOfBirth', 'bloodGroup', 'joiningDate']) {
      if (!Object.hasOwn(input, field)) continue;
      const next = input[field] === '' ? '' : validation.fields[field];
      const previous = details[field] || '';
      if (next !== previous) {
        details[field] = next;
        changed.push(field);
      }
    }
    if (Object.hasOwn(input, 'aadhaarNumber')) {
      const previous = details.aadhaarNumber || '';
      const next = input.aadhaarNumber ? validation.fields.aadhaarNumber : '';
      if (next !== previous) {
        details.aadhaarNumber = next;
        changed.push('aadhaarNumber');
      }
    }
    if (changed.length) {
      details.version += 1;
      details.updatedAt = new Date().toISOString();
      details.updatedBy = auth.user.id;
      details.lastAdminEditAt = details.updatedAt;
      details.lastAdminEditBy = auth.user.name;
      addEmployeeAdminUpdate(details);
      appendAuditEntry({
        actorId: auth.user.id,
        actorName: auth.user.name,
        action: 'employee.details_edit',
        targetType: 'employee',
        targetId: employee.id,
        summary: `Updated employee details fields: ${changed.join(', ')}.`,
      });
      await saveDatabase();
    }
    return sendJson(response, 200, profileDetailsView(employee, details));
  }

  const adminProfileDocument = /^\/api\/admin\/employees\/([^/]+)\/documents\/([^/]+)$/.exec(pathname);
  if (adminProfileDocument && ['GET', 'PUT', 'DELETE'].includes(request.method)) {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const employeeId = decodeURIComponent(adminProfileDocument[1]);
    const kind = decodeURIComponent(adminProfileDocument[2]);
    const employee = database.users.find((item) => item.role === 'employee' && item.id === employeeId);
    if (!employee) return sendJson(response, 404, { error: 'Employee not found.' });
    if (!Object.hasOwn(EMPLOYEE_DOCUMENT_KINDS, kind)) return sendJson(response, 404, { error: 'Document type not found.' });
    const details = employeeDetailsRecord(employeeId);
    if (request.method === 'GET') {
      const metadata = details.documents[kind];
      if (!metadata) return sendJson(response, 404, { error: 'Document not found.' });
      const document = await documentStore.readDocument(metadata.docId);
      if (!document) return sendJson(response, 404, { error: 'Document not found.' });
      appendAuditEntry({
        actorId: auth.user.id,
        actorName: auth.user.name,
        action: 'document.view',
        targetType: 'employee',
        targetId: employee.id,
        summary: `Viewed ${kind} document for employee ${employee.id}.`,
      });
      await saveDatabase();
      await writeProfileDocument(response, document, metadata.name, url.searchParams.get('download') === '1');
      return;
    }
    if (request.method === 'DELETE') {
      const previous = details.documents[kind];
      if (previous) await documentStore.deleteDocument(previous.docId);
      delete details.documents[kind];
      details.version += 1;
      details.updatedAt = new Date().toISOString();
      details.updatedBy = auth.user.id;
      details.lastAdminEditAt = details.updatedAt;
      details.lastAdminEditBy = auth.user.name;
      addEmployeeAdminUpdate(details);
      appendAuditEntry({
        actorId: auth.user.id,
        actorName: auth.user.name,
        action: 'employee.document_change',
        targetType: 'employee',
        targetId: employee.id,
        summary: `${kind} document removed.`,
      });
      await saveDatabase();
      return sendJson(response, 200, profileDetailsView(employee, details));
    }
    checkProfileUploadLimit(employee.id);
    const buffer = await readRawRequestBody(request);
    if (profileDocumentBytes(details, kind) + buffer.length > 8 * 1024 * 1024) {
      return sendCodedError(response, 413, 'Employee documents must total 8 MB or less.', 'PROFILE_DOCUMENT_LIMIT');
    }
    const mime = sniffDocument(buffer);
    if (!mime) return sendCodedError(response, 415, 'Only valid PDF documents are allowed.', 'UNSUPPORTED_DOCUMENT');
    const quality = await inspectEmployeeDocument(buffer, mime);
    if (!quality.valid) {
      const previous = details.documents[kind];
      const issue = recordDocumentQualityRejection(details, kind, quality, {
        actorIsEmployee: false,
        preserveExistingDocument: Boolean(previous && !details.documentQualityIssues[kind]),
      });
      if (issue) {
        recordDocumentQualityRejectionAudit(employee, kind, quality, auth.user, new Date());
        await saveDatabase();
        notificationReadRevision += 1;
        return sendCodedError(response, 422, quality.message, 'EMPLOYEE_DOCUMENT_REJECTED', {
          correctionDeadline: issue.correctionDeadline,
          attendanceBlockedUntil: isActiveDocumentAttendanceBlock(details),
        });
      }
      return sendCodedError(response, 422, quality.message, 'EMPLOYEE_DOCUMENT_REJECTED');
    }
    if (mime !== 'application/pdf') {
      return sendCodedError(response, 415, 'Only valid PDF documents are allowed.', 'UNSUPPORTED_DOCUMENT');
    }
    if (kind === 'aadhaarCard') {
      const aadhaarNumber = normaliseAadhaar(details.aadhaarNumber || '');
      if (aadhaarNumber) {
        const verification = verifyAadhaarPdf(buffer, aadhaarNumber);
        if (verification.status !== 'match') {
          const mismatch = verification.status === 'mismatch';
          return sendCodedError(
            response,
            422,
            mismatch
              ? 'The Aadhaar number on this PDF does not match the employee record. The file was not uploaded.'
              : 'The Aadhaar number could not be read from this PDF. Choose a clear, text-readable Aadhaar card PDF.',
            mismatch ? 'AADHAAR_MISMATCH' : 'AADHAAR_UNREADABLE',
          );
        }
      }
    }
    const name = sanitiseDocumentName(request.headers['x-file-name'] || EMPLOYEE_DOCUMENT_KINDS[kind]);
    const docId = await documentStore.saveDocument({
      ownerId: employee.id,
      kind: `employee-${kind}`,
      buffer,
    });
    const previous = details.documents[kind];
    const document = await documentStore.readDocument(docId);
    details.documents[kind] = {
      docId,
      name,
      mime: document.mime,
      size: document.size,
      createdAt: document.createdAt,
    };
    resolveDocumentQualityIssue(details, kind);
    details.version += 1;
    details.updatedAt = new Date().toISOString();
    details.updatedBy = auth.user.id;
    details.lastAdminEditAt = details.updatedAt;
    details.lastAdminEditBy = auth.user.name;
    addEmployeeAdminUpdate(details);
    appendAuditEntry({
      actorId: auth.user.id,
      actorName: auth.user.name,
      action: 'employee.document_change',
      targetType: 'employee',
      targetId: employee.id,
      summary: `${kind} document ${previous ? 'replaced' : 'uploaded'}.`,
    });
    await saveDatabase();
    notificationReadRevision += 1;
    if (previous) await documentStore.deleteDocument(previous.docId);
    return sendJson(response, 200, profileDetailsView(employee, details));
  }

  const adminEmployeePhoto = /^\/api\/admin\/employees\/([^/]+)\/photo$/.exec(pathname);
  if (request.method === 'PUT' && adminEmployeePhoto) {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const employee = database.users.find((item) => item.role === 'employee'
      && item.id === decodeURIComponent(adminEmployeePhoto[1]));
    if (!employee) return sendJson(response, 404, { error: 'Employee not found.' });
    const body = await readRequestBody(request);
    if (!isObject(body) || Object.keys(body).length !== 1
      || !Object.hasOwn(body, 'profilePicture') || !validProfilePicture(body.profilePicture)) {
      return sendCodedError(response, 400, 'Choose a valid profile picture before saving.', 'INVALID_PROFILE_PICTURE');
    }
    employee.profilePicture = body.profilePicture;
    employee.updatedAt = new Date().toISOString();
    await saveDatabase();
    return sendJson(response, 200, { employee: cleanEmployee(employee) });
  }

  const adminEmployeeAction = /^\/api\/admin\/employees\/([^/]+)\/(unlock|extend|employment)$/.exec(pathname);
  if (request.method === 'POST' && adminEmployeeAction) {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const employeeId = decodeURIComponent(adminEmployeeAction[1]);
    const employee = database.users.find((item) => item.role === 'employee' && item.id === employeeId);
    if (!employee) return sendJson(response, 404, { error: 'Employee not found.' });
    const body = await readRequestBody(request);
    const details = employeeDetailsRecord(employeeId);
    const action = adminEmployeeAction[2];
    if (action === 'employment') {
      if (!isObject(body) || Object.keys(body).some((key) => !['status', 'endDate', 'reason'].includes(key))
        || typeof body.status !== 'string'
        || (body.endDate !== undefined && typeof body.endDate !== 'string')
        || (body.reason !== undefined && typeof body.reason !== 'string')) {
        return sendCodedError(response, 400, 'Provide a valid employment status, last working day, and reason.', 'INVALID_EMPLOYMENT');
      }
      const result = applyEmploymentStatus(employee, body.status, body.endDate, body.reason, auth.user);
      if (result.error) return sendCodedError(response, 400, result.error, 'INVALID_EMPLOYMENT');
      await saveDatabase();
      return sendJson(response, 200, { employee: cleanEmployee(employee), endReason: employee.endReason || '' });
    }
    if (action === 'unlock') {
      if (!isObject(body) || typeof body.reason !== 'string' || cleanSensitiveReason(body.reason).length < 1
        || cleanSensitiveReason(body.reason).length > 300) {
        return sendCodedError(response, 400, 'Enter a reason of 1 to 300 characters.', 'INVALID_UNLOCK_REASON');
      }
      details.status = 'draft';
      details.version += 1;
      details.updatedAt = new Date().toISOString();
      details.updatedBy = auth.user.id;
      details.lastAdminEditAt = details.updatedAt;
      details.lastAdminEditBy = auth.user.name;
      addEmployeeAdminUpdate(details);
      appendAuditEntry({
        actorId: auth.user.id,
        actorName: auth.user.name,
        action: 'employee.details_unlock',
        targetType: 'employee',
        targetId: employee.id,
        summary: 'Unlocked employee details for editing.',
      });
      await saveDatabase();
      return sendJson(response, 200, profileDetailsView(employee, details));
    }
    if (!isObject(body) || !Number.isInteger(body.days) || body.days < 1 || body.days > 14
      || Object.keys(body).some((key) => key !== 'days')) {
      return sendCodedError(response, 400, 'Choose an extension from 1 to 14 days.', 'INVALID_DEADLINE_EXTENSION');
    }
    if (details.status === 'submitted' || !isEmployedOn(employee, istDate())) {
      return sendCodedError(response, 409, 'This employee does not have an active completion deadline.', 'NO_ACTIVE_DEADLINE');
    }
    const now = new Date();
    if (!details.firstPromptedAt) details.firstPromptedAt = now.toISOString();
    const due = Date.parse(deadlineFor(details) || now.toISOString());
    details.extendedUntil = new Date(Math.max(due, now.getTime()) + body.days * 86400000).toISOString();
    details.version += 1;
    details.updatedAt = now.toISOString();
    details.updatedBy = auth.user.id;
    appendAuditEntry({
      actorId: auth.user.id,
      actorName: auth.user.name,
      action: 'employee.details_extend',
      targetType: 'employee',
      targetId: employee.id,
      summary: `Extended the employee details deadline by ${body.days} day(s).`,
      at: now.toISOString(),
    });
    await saveDatabase();
    return sendJson(response, 200, profileDetailsView(employee, details, now));
  }

  const announcementAttachmentUpload = /^\/api\/admin\/announcements\/([^/]+)\/attachment$/.exec(pathname);
  if (request.method === 'PUT' && announcementAttachmentUpload) {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const announcement = database.announcements.find((item) => item.id === decodeURIComponent(announcementAttachmentUpload[1]));
    if (!announcement) return sendJson(response, 404, { error: 'Announcement not found.' });
    const buffer = await readRawRequestBody(request);
    const name = sanitiseDocumentName(request.headers['x-file-name']);
    const mime = sniffDocument(buffer);
    if (!mime) return sendCodedError(response, 415, 'Only PDF, JPEG, and PNG documents are allowed.', 'INVALID_ATTACHMENT');
    const docId = await documentStore.saveDocument({
      ownerId: auth.user.id,
      kind: 'announcement-attachment',
      buffer,
    });
    const oldAttachment = announcement.attachment;
    announcement.attachment = { docId, name, mime, size: buffer.length };
    const now = new Date().toISOString();
    announcement.updatedAt = now;
    appendAuditEntry({
      actorId: auth.user.id,
      actorName: auth.user.name,
      action: 'announcement.update',
      targetType: 'announcement',
      targetId: announcement.id,
      summary: `Updated attachment for "${announcement.title}".`,
      at: now,
    });
    try {
      await saveDatabase();
    } catch (error) {
      await documentStore.deleteDocument(docId);
      throw error;
    }
    if (oldAttachment?.docId) await documentStore.deleteDocument(oldAttachment.docId);
    return sendJson(response, 200, { announcement });
  }

  const announcementEdit = /^\/api\/admin\/announcements\/([^/]+)$/.exec(pathname);
  if (request.method === 'PATCH' && announcementEdit) {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const announcement = database.announcements.find((item) => item.id === decodeURIComponent(announcementEdit[1]));
    if (!announcement) return sendJson(response, 404, { error: 'Announcement not found.' });
    const body = await readRequestBody(request);
    const allowed = ['title', 'body', 'expiresAt', 'endedAt', 'attachment'];
    if (!isObject(body) || !Object.keys(body).length || Object.keys(body).some((key) => !allowed.includes(key))) {
      return sendCodedError(response, 400, 'Update the announcement fields or end the announcement.', 'INVALID_ANNOUNCEMENT');
    }
    const updates = {};
    if (Object.hasOwn(body, 'title')) {
      if (typeof body.title !== 'string') return sendCodedError(response, 400, 'Title must be 1–120 characters.', 'INVALID_ANNOUNCEMENT');
      const title = cleanAnnouncementText(body.title, false);
      if (title.length < 1 || title.length > 120) return sendCodedError(response, 400, 'Title must be 1–120 characters.', 'INVALID_ANNOUNCEMENT');
      updates.title = title;
    }
    if (Object.hasOwn(body, 'body')) {
      if (typeof body.body !== 'string') return sendCodedError(response, 400, 'Message must be 1–1000 characters.', 'INVALID_ANNOUNCEMENT');
      const message = cleanAnnouncementText(body.body);
      if (message.length < 1 || message.length > MAX_ANNOUNCEMENT_TEXT) return sendCodedError(response, 400, 'Message must be 1–1000 characters.', 'INVALID_ANNOUNCEMENT');
      updates.body = message;
    }
    if (Object.hasOwn(body, 'expiresAt')) {
      const expiry = new Date(body.expiresAt);
      const startsAt = new Date(announcement.startsAt);
      const span = expiry.getTime() - startsAt.getTime();
      if (Number.isNaN(expiry.valueOf()) || span <= 0 || span > 365 * 86400000) {
        return sendCodedError(response, 400, 'Expiry must be after the start and within 365 days.', 'INVALID_ANNOUNCEMENT');
      }
      updates.expiresAt = expiry.toISOString();
    }
    const ended = Object.hasOwn(body, 'endedAt');
    if (ended) {
      if (!body.endedAt) return sendCodedError(response, 400, 'Set endedAt to end the announcement.', 'INVALID_ANNOUNCEMENT');
      if (announcement.endedAt) return sendJson(response, 409, { error: 'Announcement has already ended.' });
      updates.endedAt = new Date().toISOString();
    }
    if (Object.hasOwn(body, 'attachment') && body.attachment !== null) {
      return sendCodedError(response, 400, 'Set attachment to null to remove it.', 'INVALID_ANNOUNCEMENT');
    }
    const oldAttachment = Object.hasOwn(body, 'attachment') ? announcement.attachment : null;
    if (Object.hasOwn(body, 'attachment')) updates.attachment = null;
    const now = new Date().toISOString();
    Object.assign(announcement, updates);
    announcement.updatedAt = now;
    appendAuditEntry({
      actorId: auth.user.id,
      actorName: auth.user.name,
      action: ended ? 'announcement.end' : 'announcement.update',
      targetType: 'announcement',
      targetId: announcement.id,
      summary: ended ? `Ended "${announcement.title}".` : `Updated "${announcement.title}".`,
      at: now,
    });
    await saveDatabase();
    if (oldAttachment?.docId) await documentStore.deleteDocument(oldAttachment.docId);
    return sendJson(response, 200, { announcement });
  }

  if (request.method === 'GET' && pathname === '/api/admin/announcements') {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const now = new Date();
    const employeesTotal = activeEmployeeCount();
    const announcements = database.announcements.map((announcement) => {
      const readEmployeeIds = new Set(database.notificationReads
        .filter((read) => read.announcementId === announcement.id && read.readAt)
        .map((read) => read.employeeId));
      const activeReadCount = database.users.filter((user) => user.role === 'employee'
        && user.active === true && isEmployedOn(user, istDate(now)) && readEmployeeIds.has(user.id)).length;
      return {
        ...announcement,
        status: announcementStatus(announcement, now),
        seenCount: activeReadCount,
        totalEmployees: employeesTotal,
      };
    }).sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    return sendJson(response, 200, { announcements });
  }

  if (request.method === 'POST' && pathname === '/api/admin/announcements') {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const body = await readRequestBody(request);
    const fields = ['title', 'body', 'priority', 'startsAt', 'duration', 'durationDays', 'untilDate', 'expiresAt', 'audience'];
    if (!isObject(body) || Object.keys(body).some((key) => !fields.includes(key))
      || typeof body.title !== 'string' || typeof body.body !== 'string'
      || !['normal', 'important'].includes(body.priority)) {
      return sendCodedError(response, 400, 'Enter a title, message, and valid priority.', 'INVALID_ANNOUNCEMENT');
    }
    const title = cleanAnnouncementText(body.title, false);
    const message = cleanAnnouncementText(body.body);
    if (title.length < 1 || title.length > 120 || message.length < 1 || message.length > MAX_ANNOUNCEMENT_TEXT) {
      return sendCodedError(response, 400, 'Title must be 1–120 characters and message 1–1000 characters.', 'INVALID_ANNOUNCEMENT');
    }
    const now = new Date();
    const startsAt = body.startsAt === undefined ? now : new Date(body.startsAt);
    const expiresAt = announcementExpiry(body, startsAt);
    if (Number.isNaN(startsAt.valueOf()) || !expiresAt) {
      return sendCodedError(response, 400, 'Choose a valid start and an expiry after the start, within 365 days.', 'INVALID_ANNOUNCEMENT');
    }
    let audience = 'all';
    if (body.audience !== undefined) {
      if (body.audience === 'all') audience = 'all';
      else if (isObject(body.audience) && Array.isArray(body.audience.employeeIds)
        && body.audience.employeeIds.every((id) => typeof id === 'string')) {
        audience = { employeeIds: [...new Set(body.audience.employeeIds)] };
      } else {
        return sendCodedError(response, 400, 'Choose a valid announcement audience.', 'INVALID_ANNOUNCEMENT');
      }
    }
    const existing = database.announcements.filter((item) => announcementStatus(item, now) !== 'ended').length;
    if (existing >= 200) return sendJson(response, 429, { error: 'The limit of 200 active announcements has been reached.' });
    const recentCreates = database.auditLog.filter((entry) => entry.action === 'announcement.create'
      && entry.actorId === auth.user.id && now.getTime() - Date.parse(entry.at) < 60 * 60 * 1000).length;
    if (recentCreates >= 30) return sendJson(response, 429, { error: 'You have reached the limit of 30 announcements per hour.' });
    const createdAt = now.toISOString();
    const announcement = {
      id: crypto.randomUUID(),
      title,
      body: message,
      priority: body.priority,
      audience,
      attachment: null,
      startsAt: startsAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      endedAt: null,
      createdBy: auth.user.id,
      createdAt,
      updatedAt: createdAt,
    };
    appendAuditEntry({
      actorId: auth.user.id,
      actorName: auth.user.name,
      action: 'announcement.create',
      targetType: 'announcement',
      targetId: announcement.id,
      summary: `Created "${title}".`,
      at: createdAt,
    });
    database.announcements.push(announcement);
    await saveDatabase();
    return sendJson(response, 201, { announcement });
  }

  if (request.method === 'GET' && pathname === '/api/admin/locations') {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    return sendJson(response, 200, { locations: database.locations });
  }

  if (request.method === 'POST' && pathname === '/api/admin/locations') {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const body = await readRequestBody(request);
    const fields = ['name', 'latitude', 'longitude', 'radiusMeters'];
    if (!isObject(body) || Object.keys(body).some((key) => !fields.includes(key))
      || fields.some((key) => !Object.hasOwn(body, key))) {
      return sendCodedError(response, 400, 'Enter a name, valid coordinates, and a radius from 20 to 5000 metres.', 'INVALID_LOCATION');
    }
    const values = validatedLocationValues(body);
    if (!values) return sendCodedError(response, 400, 'Enter a name, valid coordinates, and a radius from 20 to 5000 metres.', 'INVALID_LOCATION');
    if (database.locations.some((location) => location.active && location.name.toLowerCase() === values.name.toLowerCase())) {
      return sendCodedError(response, 409, 'An active location already uses that name.', 'DUPLICATE_NAME');
    }
    const now = new Date().toISOString();
    const location = {
      id: `loc-${crypto.randomBytes(5).toString('hex')}`,
      ...values,
      type: 'circle',
      active: true,
      createdAt: now,
      createdBy: auth.user.id,
      updatedAt: now,
    };
    database.locations.push(location);
    appendAuditEntry({
      actorId: auth.user.id,
      actorName: auth.user.name,
      action: 'location.create',
      targetType: 'location',
      targetId: location.id,
      summary: `Created location "${location.name}".`,
    });
    await saveDatabase();
    return sendJson(response, 201, { location });
  }

  const locationMatch = pathname.match(/^\/api\/admin\/locations\/([^/]+)$/);
  if (request.method === 'PATCH' && locationMatch) {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    let locationId;
    try {
      locationId = decodeURIComponent(locationMatch[1]);
    } catch {
      return sendCodedError(response, 404, 'Location not found.', 'LOCATION_NOT_FOUND');
    }
    const location = database.locations.find((item) => item.id === locationId);
    if (!location) return sendCodedError(response, 404, 'Location not found.', 'LOCATION_NOT_FOUND');
    const body = await readRequestBody(request);
    const fields = ['name', 'latitude', 'longitude', 'radiusMeters', 'active'];
    const keys = isObject(body) ? Object.keys(body) : [];
    if (!isObject(body) || keys.length === 0) return sendCodedError(response, 400, 'Provide at least one location change.', 'NO_CHANGES');
    if (keys.some((key) => !fields.includes(key))) {
      return sendCodedError(response, 400, 'Location fields are invalid.', 'INVALID_LOCATION');
    }
    const candidate = {
      name: body.name === undefined ? location.name : body.name,
      latitude: body.latitude === undefined ? location.latitude : body.latitude,
      longitude: body.longitude === undefined ? location.longitude : body.longitude,
      radiusMeters: body.radiusMeters === undefined ? location.radiusMeters : body.radiusMeters,
    };
    const values = validatedLocationValues(candidate);
    if (!values || (body.active !== undefined && typeof body.active !== 'boolean')) {
      return sendCodedError(response, 400, 'Enter a valid name, coordinates, radius, and active state.', 'INVALID_LOCATION');
    }
    const nextActive = body.active === undefined ? location.active : body.active;
    if (nextActive && database.locations.some((item) => item.id !== location.id && item.active
      && item.name.toLowerCase() === values.name.toLowerCase())) {
      return sendCodedError(response, 409, 'An active location already uses that name.', 'DUPLICATE_NAME');
    }
    if (location.active && !nextActive && database.locations.filter((item) => item.active).length <= 1) {
      return sendCodedError(response, 409, 'At least one active location must remain.', 'LAST_ACTIVE_LOCATION');
    }

    const previous = {
      name: location.name,
      latitude: location.latitude,
      longitude: location.longitude,
      radiusMeters: location.radiusMeters,
      active: location.active,
    };
    const next = { ...values, active: nextActive };
    const changedFields = fields.filter((field) => previous[field] !== next[field]);
    if (!changedFields.length) return sendCodedError(response, 400, 'The requested values do not change this location.', 'NO_CHANGES');
    Object.assign(location, next, { updatedAt: new Date().toISOString() });

    if (previous.active !== next.active) {
      const reactivated = next.active;
      appendAuditEntry({
        actorId: auth.user.id,
        actorName: auth.user.name,
        action: reactivated ? 'location.reactivate' : 'location.deactivate',
        targetType: 'location',
        targetId: location.id,
        summary: `Location "${location.name}" ${reactivated ? 'reactivated' : 'deactivated'}.`,
      });
    }
    const changedProperties = changedFields.filter((field) => field !== 'active');
    if (changedProperties.length) {
      appendAuditEntry({
        actorId: auth.user.id,
        actorName: auth.user.name,
        action: 'location.update',
        targetType: 'location',
        targetId: location.id,
        summary: changedProperties.map((field) => `${field}: ${previous[field]} -> ${next[field]}`).join('; '),
      });
    }
    await saveDatabase();
    return sendJson(response, 200, { location });
  }

  if (request.method === 'DELETE' && locationMatch) {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    let locationId;
    try {
      locationId = decodeURIComponent(locationMatch[1]);
    } catch {
      return sendCodedError(response, 404, 'Location not found.', 'LOCATION_NOT_FOUND');
    }
    const location = database.locations.find((item) => item.id === locationId);
    if (!location) return sendCodedError(response, 404, 'Location not found.', 'LOCATION_NOT_FOUND');
    const isReferenced = database.records.some((record) => [record.checkIn, record.checkOut].some((punch) => (
      punch && (punch.locationId === locationId || punch.nearestLocationId === locationId)
    )));
    if (isReferenced) {
      return sendCodedError(response, 409, 'This location is linked to attendance history and cannot be permanently deleted. Deactivate it instead.', 'LOCATION_IN_USE');
    }
    if (location.active && database.locations.filter((item) => item.active).length <= 1) {
      return sendCodedError(response, 409, 'At least one active location must remain.', 'LAST_ACTIVE_LOCATION');
    }
    database.locations = database.locations.filter((item) => item.id !== locationId);
    appendAuditEntry({
      actorId: auth.user.id,
      actorName: auth.user.name,
      action: 'location.delete',
      targetType: 'location',
      targetId: location.id,
      summary: `Permanently deleted unused location "${location.name}".`,
    });
    await saveDatabase();
    return sendJson(response, 200, {
      deleted: true,
      location: { id: location.id, name: location.name },
    });
  }

  if (request.method === 'GET' && pathname === '/api/admin/attendance/pending') {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const items = pendingAttendanceItems();
    if (url.searchParams.get('countOnly') === 'true') return sendJson(response, 200, { count: items.length });
    return sendJson(response, 200, { count: items.length, items });
  }

  if (request.method === 'POST' && pathname === '/api/admin/attendance/review/bulk-approve') {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const body = await readRequestBody(request);
    if (!isObject(body) || Object.keys(body).some((key) => key !== 'items')
      || !Array.isArray(body.items) || body.items.length === 0) {
      return sendCodedError(response, 400, 'Select one or more pending attendance punches to approve.', 'INVALID_REQUEST');
    }
    const seen = new Set();
    const selected = [];
    for (const item of body.items) {
      if (!isObject(item) || Object.keys(item).some((key) => !['recordId', 'punch'].includes(key))
        || typeof item.recordId !== 'string' || !item.recordId
        || !['check-in', 'check-out'].includes(item.punch)) {
        return sendCodedError(response, 400, 'Each selection must include a record and punch.', 'INVALID_REQUEST');
      }
      const key = `${item.recordId}\u0000${item.punch}`;
      if (seen.has(key)) return sendCodedError(response, 400, 'A punch can only be selected once.', 'INVALID_REQUEST');
      seen.add(key);
      const record = database.records.find((entry) => entry.id === item.recordId);
      const punchKey = item.punch === 'check-in' ? 'checkIn' : 'checkOut';
      const punch = record?.[punchKey];
      if (!record || !punch || typeof punch !== 'object') {
        return sendCodedError(response, 404, 'An attendance record or punch was not found.', 'RECORD_NOT_FOUND');
      }
      if (punchView(punch).reviewStatus !== 'pending') {
        return sendCodedError(response, 409, 'One or more selected punches are no longer pending review.', 'NOT_PENDING');
      }
      selected.push({ record, punch, punchType: item.punch });
    }

    const reviewedAt = new Date().toISOString();
    for (const item of selected) {
      item.punch.reviewStatus = 'approved';
      item.punch.review = {
        by: auth.user.id,
        byName: auth.user.name,
        at: reviewedAt,
        comment: '',
      };
      appendAuditEntry({
        actorId: auth.user.id,
        actorName: auth.user.name,
        action: 'attendance.approve',
        targetType: 'attendance',
        targetId: item.record.id,
        summary: `${item.record.employeeId} · ${item.record.date} · ${item.punchType} · Approved in bulk review.`,
        at: reviewedAt,
      });
    }
    await saveDatabase();
    const changedRecords = [...new Map(selected.map((item) => [item.record.id, item.record])).values()].map(publicRecord);
    return sendJson(response, 200, { approvedCount: selected.length, records: changedRecords });
  }

  if (request.method === 'POST' && pathname === '/api/admin/attendance/review') {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const body = await readRequestBody(request);
    if (!isObject(body) || typeof body.recordId !== 'string' || !body.recordId
      || !['check-in', 'check-out'].includes(body.punch)
      || !['approve', 'reject'].includes(body.decision)
      || Object.keys(body).some((key) => !['recordId', 'punch', 'decision', 'comment'].includes(key))) {
      return sendCodedError(response, 400, 'Provide a record, punch, and valid review decision.', 'INVALID_REQUEST');
    }
    const record = database.records.find((item) => item.id === body.recordId);
    const punchKey = body.punch === 'check-in' ? 'checkIn' : 'checkOut';
    const punch = record?.[punchKey];
    if (!record || !punch || typeof punch !== 'object') {
      return sendCodedError(response, 404, 'Attendance record or punch not found.', 'RECORD_NOT_FOUND');
    }
    const view = punchView(punch);
    if (view.reviewStatus !== 'pending') {
      return sendCodedError(response, 409, 'This attendance punch is no longer pending review.', 'NOT_PENDING');
    }
    if (body.comment !== undefined && typeof body.comment !== 'string') {
      return sendCodedError(response, 400, 'Review comment must be text.', 'INVALID_REQUEST');
    }
    const comment = cleanText(body.comment || '');
    if (comment.length > 300) return sendCodedError(response, 400, 'Review comment must be at most 300 characters.', 'INVALID_REQUEST');
    if (body.decision === 'reject' && !comment) {
      return sendCodedError(response, 400, 'A comment is required when rejecting attendance.', 'COMMENT_REQUIRED');
    }
    const reviewedAt = new Date().toISOString();
    punch.reviewStatus = body.decision === 'approve' ? 'approved' : 'rejected';
    punch.review = {
      by: auth.user.id,
      byName: auth.user.name,
      at: reviewedAt,
      comment,
    };
    appendAuditEntry({
      actorId: auth.user.id,
      actorName: auth.user.name,
      action: body.decision === 'approve' ? 'attendance.approve' : 'attendance.reject',
      targetType: 'attendance',
      targetId: record.id,
      summary: `${record.employeeId} · ${record.date} · ${body.punch}${comment ? ` · ${comment}` : ''}`,
      at: reviewedAt,
    });
    await saveDatabase();
    return sendJson(response, 200, { record: publicRecord(record) });
  }

  if (request.method === 'DELETE' && pathname === '/api/admin/attendance') {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const body = await readRequestBody(request);
    if (!isObject(body) || Object.keys(body).some((key) => !['fromDate', 'toDate', 'recordIds'].includes(key))
      || !validDate(body.fromDate) || !validDate(body.toDate) || body.fromDate > body.toDate
      || !Array.isArray(body.recordIds) || body.recordIds.length === 0
      || body.recordIds.some((id) => typeof id !== 'string' || !id)
      || new Set(body.recordIds).size !== body.recordIds.length) {
      return sendCodedError(response, 400, 'Choose a valid date range and select attendance records to delete.', 'INVALID_DELETE_REQUEST');
    }
    const selectedIds = new Set(body.recordIds);
    const selectedRecords = database.records.filter((record) => selectedIds.has(record.id)
      && record.date >= body.fromDate && record.date <= body.toDate);
    if (selectedRecords.length !== selectedIds.size) {
      return sendCodedError(response, 409, 'One or more selected records are missing or outside the chosen date range.', 'RECORDS_OUTSIDE_RANGE');
    }
    database.records = database.records.filter((record) => !selectedIds.has(record.id));
    const deletedAt = new Date().toISOString();
    for (const record of selectedRecords) {
      appendAuditEntry({
        actorId: auth.user.id,
        actorName: auth.user.name,
        action: 'attendance.delete',
        targetType: 'attendance',
        targetId: record.id,
        summary: `${record.employeeId} · ${record.date} · Attendance record permanently deleted.`,
        at: deletedAt,
      });
    }
    await saveDatabase();
    return sendJson(response, 200, { deletedCount: selectedRecords.length });
  }

  if (request.method === 'GET' && pathname === '/api/admin/audit') {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const rawLimit = url.searchParams.get('limit');
    let limit = 100;
    if (rawLimit !== null) {
      if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 500) {
        return sendCodedError(response, 400, 'Audit limit must be an integer from 1 to 500.', 'INVALID_REQUEST');
      }
      limit = Number(rawLimit);
    }
    const entries = database.auditLog.slice().sort((left, right) => right.at.localeCompare(left.at)).slice(0, limit);
    return sendJson(response, 200, { entries });
  }

  if (request.method === 'GET' && pathname === '/api/admin/password-resets') {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    database.passwordResetRequests = database.passwordResetRequests.filter((item) => item.expiresAt > Date.now());
    await saveDatabase();
    return sendJson(response, 200, {
      passwordResetRequests: database.passwordResetRequests.map(({ employeeId, employeeName, code, expiresAt }) => ({ employeeId, employeeName, code, expiresAt })),
    });
  }

  if (request.method === 'POST' && (pathname === '/api/employees/import/preview' || pathname === '/api/employees/import')) {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const body = await readRequestBody(request);
    if (!isObject(body) || Object.keys(body).some((key) => !['filename', 'content'].includes(key))
      || typeof body.filename !== 'string' || typeof body.content !== 'string') {
      return sendCodedError(response, 400, 'Choose an Excel or CSV roster file to import.', 'INVALID_IMPORT_FILE');
    }

    let rows;
    try {
      rows = await spreadsheetRows(body.filename, body.content);
    } catch (error) {
      return sendCodedError(response, 400, error.message, error.code || 'INVALID_IMPORT_FILE');
    }
    const preview = validateEmployeeImport(rows);
    if (pathname.endsWith('/preview')) return sendJson(response, 200, { preview });
    if (!preview.valid) {
      return sendCodedError(response, 422, 'Resolve the roster issues before importing. No employee accounts were changed.', 'IMPORT_VALIDATION_FAILED', { preview });
    }

    const createdUsers = [];
    for (const row of preview.rows.filter((item) => item.action === 'Create')) {
      const initialPassword = `${employeeFirstName(row.name)}@123`;
      createdUsers.push({
        id: row.id,
        initialPassword,
        passwordRecord: await createPasswordRecord(initialPassword),
      });
    }
    const newUsersById = new Map(createdUsers.map((user) => [user.id.toLowerCase(), user]));
    const nextDatabase = {
      ...database,
      users: database.users.map((user) => ({ ...user })),
    };
    const importedEmployees = [];
    for (const row of preview.rows) {
      const userIndex = nextDatabase.users.findIndex((user) => (
        user.role === 'employee' && user.id.toLowerCase() === row.id.toLowerCase()
      ));
      const profile = {
        name: row.name,
        phone: row.phone,
        email: row.email,
        address: row.address,
        designation: row.designation,
        emergencyContactRelation: row.emergencyContactRelation,
        emergencyContactPhone: row.emergencyContactPhone,
      };
      if (userIndex >= 0) {
        nextDatabase.users[userIndex] = { ...nextDatabase.users[userIndex], ...profile };
      } else {
        const created = newUsersById.get(row.id.toLowerCase());
        nextDatabase.users.push({
          id: row.id,
          ...profile,
          role: 'employee',
          employmentStatus: 'Active',
          active: true,
          mustChangePassword: true,
          ...created.passwordRecord,
          createdAt: new Date().toISOString(),
        });
      }
      const employee = nextDatabase.users.find((user) => user.role === 'employee' && user.id.toLowerCase() === row.id.toLowerCase());
      const sequenceMatch = /^YIT-ARA-(\d+)$/i.exec(row.id);
      if (sequenceMatch) nextDatabase.employeeIdSequence = Math.max(nextDatabase.employeeIdSequence || 0, Number(sequenceMatch[1]));
    }

    const previousDatabase = database;
    database = nextDatabase;
    try {
      for (const row of preview.rows) {
        const employee = database.users.find((user) => user.role === 'employee'
          && user.id.toLowerCase() === row.id.toLowerCase());
        const previous = previousDatabase.users.find((user) => user.role === 'employee'
          && user.id.toLowerCase() === row.id.toLowerCase());
        const sameStatus = previous
          && (previous.employmentStatus || (previous.active ? 'Active' : 'Inactive')) === row.status;
        const result = applyEmploymentStatus(
          employee,
          row.status,
          sameStatus ? previous.endDate : undefined,
          sameStatus ? previous.endReason : '',
          auth.user,
          { audit: Boolean(previous && !sameStatus) },
        );
        if (result.error) {
          database = previousDatabase;
          return sendCodedError(response, 422, result.error, 'INVALID_EMPLOYMENT');
        }
        importedEmployees.push(cleanEmployee(employee));
      }
      await saveDatabase();
    } catch (error) {
      database = previousDatabase;
      throw error;
    }
    for (const employee of database.users.filter((user) => user.role === 'employee' && !user.active)) {
      for (const session of sessions.values()) if (session.userId === employee.id) session.revoked = true;
    }
    return sendJson(response, 200, {
      ...preview.summary,
      employees: importedEmployees,
      createdCredentials: createdUsers.map(({ id, initialPassword }) => ({
        employeeId: id,
        initialPassword,
      })),
    });
  }

  if (request.method === 'POST' && pathname === '/api/employees') {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const body = await readRequestBody(request);
    const requiredFields = ['employeeId', 'name', 'phone', 'email', 'address'];
    const optionalFields = ['designation', 'emergencyContactRelation', 'emergencyContactPhone', 'employmentStatus'];
    if (!isObject(body) || Object.keys(body).some((key) => ![...requiredFields, ...optionalFields].includes(key))
      || requiredFields.some((key) => typeof body[key] !== 'string')
      || optionalFields.some((key) => body[key] !== undefined && typeof body[key] !== 'string')) {
      return sendCodedError(response, 400, 'Enter an employee name, phone, email, and address.', 'INVALID_EMPLOYEE');
    }
    const name = normalizedEmployeeName(body.name);
    const phone = cleanText(body.phone);
    const email = cleanText(body.email).toLowerCase();
    const address = cleanText(body.address);
    const designation = cleanText(body.designation || '');
    const emergencyContactRelation = cleanText(body.emergencyContactRelation || '');
    const emergencyContactPhone = cleanText(body.emergencyContactPhone || '');
    const status = normalizeEmploymentStatus(body.employmentStatus || 'Active');
    const phoneDigits = phone.replace(/\D/g, '');
    const emergencyDigits = emergencyContactPhone.replace(/\D/g, '');
    if (name.length < 2 || name.length > 80
      || phone.length > 25 || !/^[+0-9\s().-]+$/.test(phone) || phoneDigits.length < 7 || phoneDigits.length > 15
      || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
      || address.length < 3 || address.length > 250 || designation.length > 100
      || emergencyContactRelation.length > 80
      || (emergencyContactPhone && (emergencyContactPhone.length > 25
        || !/^[+0-9\s().-]+$/.test(emergencyContactPhone)
        || emergencyDigits.length < 7 || emergencyDigits.length > 15))
      || !status) {
      return sendCodedError(response, 400, 'Check the name, contact details, address, designation, and employment status.', 'INVALID_EMPLOYEE');
    }
    if (database.users.some((user) => user.role === 'employee' && user.email?.toLowerCase() === email)) {
      return sendCodedError(response, 409, 'An employee already uses that email address.', 'DUPLICATE_EMAIL');
    }
    const id = nextEmployeeId();
    if (body.employeeId !== id) {
      return sendCodedError(response, 409, 'The next employee ID changed. Review the updated ID and submit again.', 'EMPLOYEE_ID_CHANGED', { employeeId: id });
    }
    const initialPassword = `${employeeFirstName(name)}@123`;
    const passwordRecord = await createPasswordRecord(initialPassword);
    const employee = {
      id,
      name,
      phone,
      email,
      address,
      designation,
      emergencyContactRelation,
      emergencyContactPhone,
      employmentStatus: status.label,
      role: 'employee',
      active: status.active,
      mustChangePassword: true,
      ...passwordRecord,
      createdAt: new Date().toISOString(),
    };
    const employmentResult = applyEmploymentStatus(employee, status.label, undefined, '', auth.user, { audit: false });
    if (employmentResult.error) return sendCodedError(response, 400, employmentResult.error, 'INVALID_EMPLOYMENT');
    database.employeeIdSequence = Number(id.slice('YIT-ARA-'.length));
    database.users.push(employee);
    await saveDatabase();
    return sendJson(response, 201, { employee: cleanEmployee(employee), initialPassword });
  }

  if (request.method === 'GET' && pathname === '/api/employees/next-id') {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    return sendJson(response, 200, { id: nextEmployeeId() });
  }

  const employeePictureMatch = pathname.match(/^\/api\/employees\/([^/]+)\/profile-picture$/);
  if (request.method === 'PATCH' && employeePictureMatch) {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const employeeId = decodeURIComponent(employeePictureMatch[1]);
    const employee = database.users.find((user) => user.role === 'employee' && user.id === employeeId);
    if (!employee) return sendJson(response, 404, { error: 'Employee not found.' });
    const body = await readRequestBody(request);
    if (!isObject(body) || Object.keys(body).length !== 1
      || Object.keys(body)[0] !== 'profilePicture' || !validProfilePicture(body.profilePicture)) {
      return sendCodedError(response, 400, 'Choose a valid profile picture before saving.', 'INVALID_PROFILE_PICTURE');
    }
    employee.profilePicture = body.profilePicture;
    employee.updatedAt = new Date().toISOString();
    await saveDatabase();
    return sendJson(response, 200, { employee: cleanEmployee(employee) });
  }

  const employeeMatch = pathname.match(/^\/api\/employees\/([^/]+)$/);
  if (request.method === 'PATCH' && employeeMatch) {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const employeeId = decodeURIComponent(employeeMatch[1]);
    const employee = database.users.find((user) => user.role === 'employee' && user.id === employeeId);
    if (!employee) return sendJson(response, 404, { error: 'Employee not found.' });
    const body = await readRequestBody(request);
    if (isObject(body) && Object.keys(body).length === 1 && typeof body.active === 'boolean') {
      const employmentResult = applyEmploymentStatus(
        employee,
        body.active ? 'Active' : 'Inactive',
        undefined,
        '',
        auth.user,
      );
      if (employmentResult.error) return sendCodedError(response, 400, employmentResult.error, 'INVALID_EMPLOYMENT');
    } else {
      const fields = [
        'name', 'phone', 'email', 'address', 'designation',
        'emergencyContactRelation', 'emergencyContactPhone', 'employmentStatus',
      ];
      if (!isObject(body) || Object.keys(body).length !== fields.length
        || Object.keys(body).some((key) => !fields.includes(key))
        || fields.some((key) => typeof body[key] !== 'string')) {
        return sendCodedError(response, 400, 'Provide all employee profile fields with valid text values.', 'INVALID_EMPLOYEE');
      }
      const name = normalizedEmployeeName(body.name);
      const phone = cleanText(body.phone);
      const email = cleanText(body.email).toLowerCase();
      const address = cleanText(body.address);
      const designation = cleanText(body.designation);
      const emergencyContactRelation = cleanText(body.emergencyContactRelation);
      const emergencyContactPhone = cleanText(body.emergencyContactPhone);
      const status = normalizeEmploymentStatus(body.employmentStatus);
      const phoneDigits = phone.replace(/\D/g, '');
      const emergencyDigits = emergencyContactPhone.replace(/\D/g, '');
      const validPhone = (value, digits) => !value || (value.length <= 25
        && /^[+0-9\s().-]+$/.test(value) && digits.length >= 7 && digits.length <= 15);
      if (name.length < 2 || name.length > 80 || !validPhone(phone, phoneDigits)
        || (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)))
        || address.length > 250 || designation.length > 100 || emergencyContactRelation.length > 80
        || !validPhone(emergencyContactPhone, emergencyDigits) || !status) {
        return sendCodedError(response, 400, 'Check the name, contact details, address, designation, and employment status.', 'INVALID_EMPLOYEE');
      }
      if (database.users.some((user) => user.role === 'employee' && user.id !== employee.id
        && email && user.email?.toLowerCase() === email)) {
        return sendCodedError(response, 409, 'An employee already uses that email address.', 'DUPLICATE_EMAIL');
      }
      Object.assign(employee, {
        name,
        phone,
        email,
        address,
        designation,
        emergencyContactRelation,
        emergencyContactPhone,
        updatedAt: new Date().toISOString(),
      });
      const statusUnchanged = (employee.employmentStatus || (employee.active ? 'Active' : 'Inactive')) === status.label;
      const employmentResult = applyEmploymentStatus(
        employee,
        status.label,
        statusUnchanged ? employee.endDate : undefined,
        statusUnchanged ? employee.endReason : '',
        auth.user,
      );
      if (employmentResult.error) return sendCodedError(response, 400, employmentResult.error, 'INVALID_EMPLOYMENT');
    }
    await saveDatabase();
    return sendJson(response, 200, { employee: cleanEmployee(employee) });
  }

  if (request.method === 'DELETE' && employeeMatch) {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const employeeId = decodeURIComponent(employeeMatch[1]);
    const index = database.users.findIndex((user) => user.role === 'employee' && user.id === employeeId);
    if (index < 0) return sendJson(response, 404, { error: 'Employee not found.' });
    const employee = database.users[index];
    const details = database.employeeDetails[employeeId];
    if (details) {
      for (const document of Object.values(details.documents || {})) {
        await documentStore.deleteDocument(document.docId);
      }
    }
    appendAuditEntry({
      actorId: auth.user.id,
      actorName: auth.user.name,
      action: 'employee.delete',
      targetType: 'employee',
      targetId: employeeId,
      summary: `Deleted employee ${employeeId}, their private details, and stored documents.`,
    });
    database.users.splice(index, 1);
    delete database.employeeDetails[employeeId];
    database.passwordResetRequests = database.passwordResetRequests.filter((item) => item.employeeId !== employeeId);
    database.notificationReads = database.notificationReads.filter((item) => item.employeeId !== employeeId);
    for (const [token, session] of sessions) if (session.userId === employeeId) sessions.delete(token);
    await saveDatabase();
    return sendJson(response, 200, { ok: true, attendanceHistoryPreserved: true });
  }

  if (request.method === 'POST' && pathname === '/api/holidays') {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const body = await readRequestBody(request);
    const date = String(body.date || '');
    const name = String(body.name || '').trim();
    if (!validDate(date) || name.length < 2 || name.length > 100) return sendJson(response, 400, { error: 'Enter a holiday name and valid date.' });
    if (allHolidays().some((holiday) => holiday.date === date)) return sendJson(response, 409, { error: 'A holiday is already set for that date.' });
    database.customHolidays.push({ date, name });
    await saveDatabase();
    return sendJson(response, 201, { holidays: allHolidays() });
  }

  const holidayMatch = pathname.match(/^\/api\/holidays\/(\d{4}-\d{2}-\d{2})$/);
  if (request.method === 'DELETE' && holidayMatch) {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    database.customHolidays = database.customHolidays.filter((holiday) => holiday.date !== holidayMatch[1]);
    await saveDatabase();
    return sendJson(response, 200, { holidays: allHolidays() });
  }

  if (request.method === 'POST' && pathname === '/api/attendance') {
    const auth = requireRole(request, response, 'employee');
    if (!auth) return;
    const body = await readRequestBody(request);
    if (!isObject(body)) return sendJson(response, 400, { error: 'Choose check-in or check-out.' });
    if (!['check-in', 'check-out'].includes(body.action)) return sendJson(response, 400, { error: 'Choose check-in or check-out.' });
    if (body.action === 'check-in') {
      const details = employeeDetailsRecord(auth.user.id);
      const blockedUntil = isActiveDocumentAttendanceBlock(details);
      if (blockedUntil) {
        return sendCodedError(
          response,
          403,
          `Check-in is temporarily unavailable because an employee-details image was rejected. Check-out remains available. Check-in access returns after ${formatDocumentQualityTime(blockedUntil)}.`,
          'DOCUMENT_QUALITY_ATTENDANCE_BLOCK',
          { blockedUntil },
        );
      }
    }
    if (body.action === 'check-in' && database.profileEnforcement === 'block') {
      const details = employeeDetailsRecord(auth.user.id);
      const dueAt = profileDeadlineState(auth.user, details).dueAt;
      if (details.status !== 'submitted' && dueAt && Date.parse(dueAt) <= Date.now()) {
        return sendCodedError(response, 403, 'Complete your employee details before checking in.', 'PROFILE_INCOMPLETE', { dueAt });
      }
    }
    if (typeof body.photo !== 'string' || !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(body.photo) || body.photo.length > 1_000_000) {
      return sendJson(response, 400, { error: 'Take a live camera selfie to continue.' });
    }
    const photoBytes = Buffer.from(body.photo.slice('data:image/jpeg;base64,'.length), 'base64');
    if (photoBytes.length < 4 || photoBytes[0] !== 0xff || photoBytes[1] !== 0xd8 || photoBytes[2] !== 0xff
      || photoBytes[photoBytes.length - 2] !== 0xff || photoBytes[photoBytes.length - 1] !== 0xd9) {
      return sendJson(response, 400, { error: 'Take a live camera selfie to continue.' });
    }
    if (typeof body.latitude !== 'number' || typeof body.longitude !== 'number'
      || !Number.isFinite(body.latitude) || body.latitude < -90 || body.latitude > 90
      || !Number.isFinite(body.longitude) || body.longitude < -180 || body.longitude > 180) {
      return sendJson(response, 400, { error: 'Allow location access to record attendance.' });
    }
    const latitude = body.latitude;
    const longitude = body.longitude;
    if (typeof body.accuracy !== 'number' || !Number.isFinite(body.accuracy) || body.accuracy < 0 || body.accuracy > 100_000) {
      return sendCodedError(response, 400, 'Location accuracy was not available. Try again.', 'ACCURACY_REQUIRED');
    }

    const now = Date.now();
    const timestamp = kolkataTimestamp(new Date(now));
    const dayOfWeek = new Date(`${timestamp.date}T00:00:00Z`).getUTCDay();
    const holiday = allHolidays().find((item) => item.date === timestamp.date);
    const specialDayReviewReason = body.action === 'check-in'
      ? [dayOfWeek === 0 ? 'Sunday' : '', holiday?.name || ''].filter(Boolean).join(' and ')
      : '';
    let record = database.records.find((item) => item.employeeId === auth.user.id && item.date === timestamp.date);
    if (body.action === 'check-in') {
      if (record?.checkIn) return sendJson(response, 409, { error: 'You have already checked in today.' });
    } else {
      if (!record?.checkIn) return sendJson(response, 409, { error: 'Check in before checking out.' });
      if (record.checkOut) return sendJson(response, 409, { error: 'You have already checked out today.' });
      const checkInTime = Date.parse(record.checkIn.iso);
      // Older punches may lack an ISO timestamp, so enforce the wait when it can be verified.
      if (Number.isFinite(checkInTime)) {
        const remainingMs = checkInTime + CHECKOUT_MINIMUM_DELAY_MS - now;
        if (remainingMs > 0) {
          return sendCodedError(
            response,
            409,
            'You can sign out 10 minutes after signing in.',
            'CHECKOUT_TOO_SOON',
            {
              checkOutAvailableAt: new Date(checkInTime + CHECKOUT_MINIMUM_DELAY_MS).toISOString(),
              retryAfterSeconds: Math.ceil(remainingMs / 1000),
            },
          );
        }
      }
    }

    const boundary = findActiveLocation(latitude, longitude);
    let mode;
    let reviewStatus;
    let fieldActivity;
    let fieldReason;
    const fieldRequest = body.clientFieldRequest === true || body.fieldRequest === true;
    if (boundary.inside) {
      mode = 'office';
      reviewStatus = specialDayReviewReason ? 'pending' : 'verified';
    } else {
      if (!fieldRequest) {
        const nearestLocation = boundary.nearest ? {
          id: boundary.nearest.id,
          name: boundary.nearest.name,
          distanceMeters: Math.round(boundary.distanceMeters),
        } : null;
        return sendCodedError(response, 403, 'You are outside all attendance areas.', 'OUTSIDE_BOUNDARY', { nearestLocation });
      }
      fieldActivity = typeof body.fieldActivity === 'string' ? body.fieldActivity : '';
      if (!FIELD_ACTIVITY_CODES.has(fieldActivity)) {
        return sendCodedError(response, 400, 'Choose a valid field activity.', 'FIELD_ACTIVITY_REQUIRED');
      }
      if (fieldActivity === 'other') {
        fieldReason = typeof body.fieldReason === 'string' ? cleanText(body.fieldReason) : '';
        if (fieldReason.length < 10 || fieldReason.length > 300) {
          return sendCodedError(response, 400, 'Describe the other field activity in 10 to 300 characters.', 'FIELD_REASON_REQUIRED');
        }
      }
      mode = 'field';
      reviewStatus = 'pending';
    }

    const nearestLocation = boundary.nearest;
    const punch = {
      time: timestamp.time,
      iso: timestamp.iso,
      photo: body.photo,
      mode,
      reviewStatus,
      latitude,
      longitude,
      accuracy: Math.round(body.accuracy * 10) / 10,
      lowAccuracy: body.accuracy > 100,
      nearestLocationId: nearestLocation?.id || null,
      nearestLocationName: nearestLocation?.name || null,
      distanceMeters: boundary.distanceMeters === null ? null : Math.round(boundary.distanceMeters),
      locationId: mode === 'office' ? boundary.match.id : null,
      locationName: mode === 'office' ? boundary.match.name : null,
      ...(mode === 'field' ? {
        fieldActivity,
        ...(fieldReason ? { fieldReason } : {}),
      } : {}),
      ...(specialDayReviewReason ? { reviewReason: specialDayReviewReason } : {}),
      review: null,
    };
    if (body.action === 'check-in') {
      record = {
        id: crypto.randomUUID(),
        employeeId: auth.user.id,
        employeeName: auth.user.name,
        date: timestamp.date,
        status: 'On time',
        checkIn: punch,
        checkOut: null,
      };
      database.records.push(record);
    } else {
      record.checkOut = punch;
    }
    await saveDatabase();
    return sendJson(response, 201, { record: publicRecord(record) });
  }

  return sendJson(response, 404, { error: 'API route not found.' });
}

const STATIC_ALLOWED = new Set([
  'index.html', 'styles.css', 'app.js', 'theme-init.js', 'boot.js', 'holiday-lists.js', 'employee-details-shared.js',
  'daily-quotes.js', 'ui-enhancements.js', 'birthdays.js',
  'manifest.webmanifest', 'sw.js', 'offline.html',
  'assets/yitran-logo-light.png', 'assets/yitran-logo-dark.png', 'assets/yitran-favicon.png',
  'assets/icons/icon-192.png', 'assets/icons/icon-512.png',
  'assets/icons/icon-maskable-512.png', 'assets/icons/apple-touch-icon.png',
  'assets/fonts/dm-sans-400.woff2', 'assets/fonts/dm-sans-600.woff2',
  'assets/fonts/dm-sans-700.woff2', 'assets/fonts/dm-sans-800.woff2',
  'assets/fonts/space-grotesk-600.woff2', 'assets/fonts/space-grotesk-700.woff2',
  'assets/leaflet/leaflet.js', 'assets/leaflet/leaflet.css', 'assets/leaflet/LICENSE.txt',
  'assets/leaflet/images/marker-icon.png', 'assets/leaflet/images/marker-icon-2x.png',
  'assets/leaflet/images/marker-shadow.png', 'assets/leaflet/images/layers.png',
  'assets/leaflet/images/layers-2x.png',
]);

const STATIC_ASSETS = new Map();
for (const relativePath of STATIC_ALLOWED) {
  if (relativePath === 'index.html') continue;
  const filePath = path.join(ROOT, relativePath);
  if (!fs.existsSync(filePath)) continue;
  const bytes = fs.readFileSync(filePath);
  const hash = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 12);
  const textAsset = /\.(?:html|css|js|json|txt|svg|webmanifest)$/.test(relativePath);
  STATIC_ASSETS.set(relativePath, { bytes, hash, compressed: null });
}

function fingerprintAssetUrl(relativePath) {
  const asset = STATIC_ASSETS.get(relativePath);
  return asset ? `${relativePath}?v=${asset.hash}` : relativePath;
}

for (const [relativePath, asset] of STATIC_ASSETS) {
  const textAsset = /\.(?:html|css|js|json|txt|svg|webmanifest)$/.test(relativePath);
  if (!textAsset) continue;
  const replaced = Buffer.from(asset.bytes.toString('utf8').replace(/\{\{([^\}]+)\}\}/g,
    (_match, placeholderPath) => fingerprintAssetUrl(placeholderPath)));
  const hash = crypto.createHash('sha256').update(replaced).digest('hex').slice(0, 12);
  asset.bytes = replaced;
  asset.hash = hash;
  asset.compressed = {
    br: zlib.brotliCompressSync(replaced, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }),
    gzip: zlib.gzipSync(replaced, { level: 9 }),
  };
}

const indexTemplate = fs.existsSync(path.join(ROOT, 'index.html'))
  ? fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')
  : '';
const fingerprintedIndex = indexTemplate.replace(/\{\{([^\}]+)\}\}/g, (_match, relativePath) => fingerprintAssetUrl(relativePath));

function serveStatic(request, response, pathname) {
  const requested = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  if (!STATIC_ALLOWED.has(requested)) {
    response.writeHead(404, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data: https://tile.openstreetmap.org; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; font-src 'self'; script-src 'self'; connect-src 'self' https://nominatim.openstreetmap.org; base-uri 'none'; frame-ancestors 'none'",
      'Referrer-Policy': 'same-origin',
    }).end('File not found');
    return;
  }
  let contents;
  let hash;
  let compressed = null;
  if (requested === 'index.html') {
    contents = Buffer.from(fingerprintedIndex);
    hash = crypto.createHash('sha256').update(contents).digest('hex');
  } else {
    const asset = STATIC_ASSETS.get(requested);
    if (!asset) {
      response.writeHead(404).end('File not found');
      return;
    }
    contents = asset.bytes;
    if (/\.(?:html|css|js|webmanifest)$/.test(requested)) {
      contents = Buffer.from(contents.toString('utf8').replace(/\{\{([^\}]+)\}\}/g,
        (_match, relativePath) => fingerprintAssetUrl(relativePath)));
    }
    hash = asset.hash;
    compressed = asset.compressed;
  }
  const securityHeaders = {
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data: https://tile.openstreetmap.org; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; font-src 'self'; script-src 'self'; connect-src 'self' https://nominatim.openstreetmap.org; base-uri 'none'; frame-ancestors 'none'",
    'Referrer-Policy': 'same-origin',
  };
  if (requested === 'sw.js' && process.env.DISABLE_SERVICE_WORKER === '1') {
    contents = Buffer.from(`self.addEventListener('install', event => { event.waitUntil(self.skipWaiting()); });
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    await Promise.all((await caches.keys()).map(key => caches.delete(key)));
    await self.registration.unregister();
  })());
});`);
    hash = crypto.createHash('sha256').update(contents).digest('hex');
    compressed = null;
  }
  const noCacheAsset = ['manifest.webmanifest', 'sw.js', 'offline.html'].includes(requested);
  const assetCacheControl = noCacheAsset ? 'no-cache' : 'public, max-age=31536000, immutable';
  if (requested === 'index.html') {
    const etag = `"${hash}"`;
    if (request.headers['if-none-match'] === etag) {
      response.writeHead(304, { 'Cache-Control': 'no-cache', 'ETag': etag, ...securityHeaders });
      response.end();
      return;
    }
    let body = contents;
    let encoding = '';
    const acceptEncoding = String(request.headers['accept-encoding'] || '');
    if (acceptEncoding.includes('br')) {
      body = zlib.brotliCompressSync(contents, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } });
      encoding = 'br';
    } else if (acceptEncoding.includes('gzip')) {
      body = zlib.gzipSync(contents, { level: 9 });
      encoding = 'gzip';
    }
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
      'ETag': etag,
      'Vary': 'Accept-Encoding',
      ...(encoding ? { 'Content-Encoding': encoding, 'Content-Length': String(body.length) } : {}),
      ...securityHeaders,
    });
    response.end(body);
    return;
  }
  const etag = `"${hash}"`;
  if (request.headers['if-none-match'] === etag) {
    response.writeHead(304, { 'Cache-Control': assetCacheControl, 'ETag': etag, ...securityHeaders });
    response.end();
    return;
  }
  const acceptEncoding = String(request.headers['accept-encoding'] || '');
  let body = contents;
  let encoding = '';
  if (compressed) {
    if (acceptEncoding.includes('br')) { body = compressed.br; encoding = 'br'; }
    else if (acceptEncoding.includes('gzip')) { body = compressed.gzip; encoding = 'gzip'; }
  }
  response.writeHead(200, {
    'Content-Type': CONTENT_TYPES[path.extname(requested)] || 'application/octet-stream',
    'Cache-Control': assetCacheControl,
    'ETag': etag,
    'Vary': 'Accept-Encoding',
    ...(encoding ? { 'Content-Encoding': encoding } : {}),
    'Content-Length': String(body.length),
    ...securityHeaders,
  });
  response.end(body);
}

const server = http.createServer(async (request, response) => {
  response._yitranAcceptEncoding = request.headers['accept-encoding'] || '';
  let url;
  try {
    url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
    if (request.method === 'GET' && url.pathname === '/healthz') {
      sendJson(response, 200, { ok: true });
      return;
    }
    if (url.pathname.startsWith('/api/')) await handleApi(request, response, url);
    else if (request.method === 'GET') serveStatic(request, response, url.pathname);
    else response.writeHead(405).end('Method not allowed');
  } catch (error) {
    console.error('Request failed:', error);
    if (!response.headersSent) sendJson(response, error.statusCode || 500, { error: error.statusCode ? error.message : 'The server could not complete that request.' });
    else response.destroy();
  }
});

function openBrowserAfterStart() {
  if (process.env.DAYMARK_OPEN_BROWSER !== '1') return;
  const url = `http://localhost:${PORT}`;
  const command = process.platform === 'win32' ? 'cmd.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  const browser = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
  browser.on('error', (error) => console.error(`Could not open a browser automatically: ${error.message}`));
  browser.unref();
}

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Close the other Daymark server window or set PORT to another free port.`);
  } else {
    console.error('The attendance server could not start:', error.message);
  }
  process.exitCode = 1;
});

async function startServer() {
  database = await readDatabase();
  if (migrateDatabase()) await saveDatabase();
  await migrateExistingEmployeeDocumentQuality();
  server.listen(PORT, HOST, () => {
    console.log(`Daymark is listening on http://localhost:${PORT}`);
    console.log('For employee phones, publish this server behind HTTPS and use that secure address.');
    openBrowserAfterStart();
  });
}

startServer().catch(async (error) => {
  console.error('The attendance server could not start:', error.message);
  if (postgresPool) {
    try {
      await postgresPool.end();
    } catch (closeError) {
      console.error('Could not close the PostgreSQL connection pool:', closeError.message);
    }
  }
  process.exitCode = 1;
});
