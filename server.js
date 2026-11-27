/* Daymark server: authentication, attendance, geofence checks, and static files. */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { Pool } = require('pg');
const HOLIDAY_LISTS = require('./holiday-lists.js');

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
const MAX_BODY_BYTES = 1_500_000;
const PASSWORD_BYTES = 64;
const LOCATIONS = [
  {
    id: 'attendance-site-1',
    name: 'Attendance site 1',
    address: 'Agartala, Tripura',
    latitude: 23.842863,
    longitude: 91.276013,
    radiusMeters: 500,
  },
  {
    id: 'attendance-site-2',
    name: 'Attendance site 2',
    address: 'Agartala, Tripura',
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
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
};
const sessions = new Map();
let database;
let postgresPool;

function emptyDatabase() {
  return { users: [], records: [], customHolidays: [], passwordResetRequests: [] };
}

function validateDatabase(stored, source) {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)
    || !Array.isArray(stored.users) || !Array.isArray(stored.records)) {
    throw new Error(`Database at ${source} has an invalid structure.`);
  }
  for (const key of ['customHolidays', 'passwordResetRequests']) {
    if (stored[key] === undefined) stored[key] = [];
    else if (!Array.isArray(stored[key])) throw new Error(`Database at ${source} has an invalid ${key} list.`);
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
    return readFileDatabase();
  }

  postgresPool = new Pool({
    connectionString: DATABASE_URL,
    max: 1,
    connectionTimeoutMillis: 10000,
  });
  await postgresPool.query(`
    CREATE TABLE IF NOT EXISTS ${POSTGRES_TABLE} (
      id SMALLINT PRIMARY KEY CHECK (id = 1),
      data JSONB NOT NULL
    )
  `);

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

async function saveDatabase() {
  if (postgresPool) {
    await postgresPool.query(
      `INSERT INTO ${POSTGRES_TABLE} (id, data)
       VALUES (1, $1::jsonb)
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`,
      [JSON.stringify(database)],
    );
    return;
  }
  fs.mkdirSync(DATA_DIRECTORY, { recursive: true });
  const temporaryFile = `${DATABASE_FILE}.tmp`;
  fs.writeFileSync(temporaryFile, JSON.stringify(database), { mode: 0o600 });
  fs.renameSync(temporaryFile, DATABASE_FILE);
}

function sendJson(response, statusCode, value, extraHeaders = {}) {
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  response.end(JSON.stringify(value));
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
  return { id: user.id, name: user.name, username: user.username || null, role: user.role };
}

function requireRole(request, response, role) {
  const auth = requestSession(request);
  if (!auth?.user) {
    sendJson(response, 401, { error: 'Please sign in again.' });
    return null;
  }
  if (!auth.user.active || auth.session.revoked) {
    sessions.delete(auth.token);
    sendJson(response, 401, { error: 'This employee account is deactivated or its session has ended. Please sign in again.' }, {
      'Set-Cookie': sessionCookie('', request, 0),
    });
    return null;
  }
  if (role && auth.user.role !== role) {
    sendJson(response, 403, { error: 'Administrator access is required for this action.' });
    return null;
  }
  return auth;
}

function cleanEmployee(user) {
  return { id: user.id, name: user.name, active: user.active };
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

function findAllowedLocation(latitude, longitude) {
  const measured = LOCATIONS.map((location) => ({
    location,
    distance: distanceMeters(latitude, longitude, location.latitude, location.longitude),
  })).sort((left, right) => left.distance - right.distance);
  return measured.find((item) => item.distance <= item.location.radiusMeters) || null;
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

async function handleApi(request, response, url) {
  const { pathname } = url;
  if (request.method === 'GET' && pathname === '/api/config') {
    return sendJson(response, 200, {
      setupRequired: !database.users.some((user) => user.role === 'admin'),
      locations: LOCATIONS.map(({ id, name, address, latitude, longitude, radiusMeters }) => ({ id, name, address, latitude, longitude, radiusMeters })),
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
    const user = database.users.find((candidate) => candidate.active && (!role || candidate.role === role) && (
      candidate.role === 'admin' ? candidate.username === username : candidate.id.toLowerCase() === username
    ));
    if (!user || !(await verifyPassword(password, user))) return sendJson(response, 401, { error: 'The ID or password is incorrect.' });
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, { userId: user.id, expiresAt: Date.now() + SESSION_TTL_MS });
    return sendJson(response, 200, { user: publicUser(user) }, { 'Set-Cookie': sessionCookie(token, request) });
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

  if (request.method === 'POST' && pathname === '/api/logout') {
    const auth = requestSession(request);
    if (auth) sessions.delete(auth.token);
    return sendJson(response, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', request, 0) });
  }

  if (request.method === 'GET' && pathname === '/api/me') {
    const auth = requireRole(request, response);
    if (!auth) return;
    return sendJson(response, 200, { user: publicUser(auth.user) });
  }

  if (request.method === 'GET' && pathname === '/api/bootstrap') {
    const auth = requireRole(request, response);
    if (!auth) return;
    const isAdmin = auth.user.role === 'admin';
    const ownRecords = database.records.filter((record) => isAdmin || record.employeeId === auth.user.id);
    return sendJson(response, 200, {
      user: publicUser(auth.user),
      employees: isAdmin ? database.users.filter((user) => user.role === 'employee').map(cleanEmployee) : [],
      passwordResetRequests: isAdmin ? database.passwordResetRequests
        .filter((item) => item.expiresAt > Date.now())
        .map(({ employeeId, employeeName, code, expiresAt }) => ({ employeeId, employeeName, code, expiresAt })) : [],
      records: ownRecords,
      holidays: allHolidays(),
      locations: LOCATIONS.map(({ id, name, address, latitude, longitude, radiusMeters }) => ({ id, name, address, latitude, longitude, radiusMeters })),
    });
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

  if (request.method === 'POST' && pathname === '/api/employees') {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const body = await readRequestBody(request);
    const id = String(body.id || '').trim();
    const name = String(body.name || '').trim();
    const password = String(body.password || '');
    if (!/^[A-Za-z0-9_-]{2,24}$/.test(id) || name.length < 2 || password.length < 8) {
      return sendJson(response, 400, { error: 'Enter a name, an ID (2–24 letters or numbers), and a password of at least 8 characters.' });
    }
    if (database.users.some((user) => user.id.toLowerCase() === id.toLowerCase())) return sendJson(response, 409, { error: 'That employee ID is already in use.' });
    const passwordRecord = await createPasswordRecord(password);
    const employee = { id, name, role: 'employee', active: true, ...passwordRecord, createdAt: new Date().toISOString() };
    database.users.push(employee);
    await saveDatabase();
    return sendJson(response, 201, { employee: cleanEmployee(employee) });
  }

  const employeeMatch = pathname.match(/^\/api\/employees\/([^/]+)$/);
  if (request.method === 'PATCH' && employeeMatch) {
    const auth = requireRole(request, response, 'admin');
    if (!auth) return;
    const employeeId = decodeURIComponent(employeeMatch[1]);
    const employee = database.users.find((user) => user.role === 'employee' && user.id === employeeId);
    if (!employee) return sendJson(response, 404, { error: 'Employee not found.' });
    const body = await readRequestBody(request);
    if (typeof body.active !== 'boolean') return sendJson(response, 400, { error: 'Choose whether this employee account is active.' });
    employee.active = body.active;
    if (!employee.active) {
      for (const session of sessions.values()) if (session.userId === employee.id) session.revoked = true;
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
    database.users.splice(index, 1);
    database.passwordResetRequests = database.passwordResetRequests.filter((item) => item.employeeId !== employeeId);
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
    if (!['check-in', 'check-out'].includes(body.action)) return sendJson(response, 400, { error: 'Choose check-in or check-out.' });
    if (typeof body.photo !== 'string' || !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(body.photo) || body.photo.length > 1_000_000) {
      return sendJson(response, 400, { error: 'Take a live camera selfie to continue.' });
    }
    const latitude = Number(body.latitude);
    const longitude = Number(body.longitude);
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      return sendJson(response, 400, { error: 'Allow location access to record attendance.' });
    }
    const allowed = findAllowedLocation(latitude, longitude);
    if (!allowed) {
      return sendJson(response, 403, {
        error: 'You are outside the 500 m attendance area.',
        nearestLocation: LOCATIONS.map((location) => ({ name: location.name, distanceMeters: Math.round(distanceMeters(latitude, longitude, location.latitude, location.longitude)) })).sort((left, right) => left.distanceMeters - right.distanceMeters)[0],
      });
    }

    const timestamp = kolkataTimestamp();
    let record = database.records.find((item) => item.employeeId === auth.user.id && item.date === timestamp.date);
    if (body.action === 'check-in') {
      if (record?.checkIn) return sendJson(response, 409, { error: 'You have already checked in today.' });
      record = {
        employeeId: auth.user.id,
        employeeName: auth.user.name,
        date: timestamp.date,
        status: 'On time',
        checkIn: { time: timestamp.time, iso: timestamp.iso, photo: body.photo, locationId: allowed.location.id, locationName: allowed.location.name, distanceMeters: Math.round(allowed.distance) },
        checkOut: null,
      };
      database.records.push(record);
    } else {
      if (!record?.checkIn) return sendJson(response, 409, { error: 'Check in before checking out.' });
      if (record.checkOut) return sendJson(response, 409, { error: 'You have already checked out today.' });
      record.checkOut = { time: timestamp.time, iso: timestamp.iso, photo: body.photo, locationId: allowed.location.id, locationName: allowed.location.name, distanceMeters: Math.round(allowed.distance) };
    }
    await saveDatabase();
    return sendJson(response, 201, { record });
  }

  return sendJson(response, 404, { error: 'API route not found.' });
}

function serveStatic(response, pathname) {
  const requested = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const allowedFiles = new Set([
    'index.html', 'styles.css', 'app.js', 'holiday-lists.js',
    'assets/company-mark.png', 'assets/yitran-logo.png',
  ]);
  if (!allowedFiles.has(requested)) {
    response.writeHead(404).end('File not found');
    return;
  }
  fs.readFile(path.join(ROOT, requested), (error, contents) => {
    if (error) {
      response.writeHead(500).end('Could not load the website.');
      return;
    }
    response.writeHead(200, {
      'Content-Type': CONTENT_TYPES[path.extname(requested)],
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; media-src 'self' blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
      'Referrer-Policy': 'same-origin',
    });
    response.end(contents);
  });
}

const server = http.createServer(async (request, response) => {
  let url;
  try {
    url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) await handleApi(request, response, url);
    else if (request.method === 'GET') serveStatic(response, url.pathname);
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
