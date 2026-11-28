const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { spawn } = require('node:child_process');

const scrypt = promisify(crypto.scrypt);
const root = path.resolve(__dirname, '..');
const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'yitran-performance-'));
const datePrefix = '2026-';

async function passwordRecord(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scrypt(password, salt, 64);
  return { salt, passwordHash: derived.toString('hex') };
}

function jpegPayload(bytes) {
  const data = Buffer.alloc(bytes, 0xff);
  data[0] = 0xff;
  data[1] = 0xd8;
  data[2] = 0xff;
  data[bytes - 2] = 0xff;
  data[bytes - 1] = 0xd9;
  return `data:image/jpeg;base64,${data.toString('base64')}`;
}

async function requestRaw(baseUrl, route, { method = 'GET', headers = {}, body } = {}) {
  const url = new URL(route, baseUrl);
  const options = {
    method,
    headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
  };
  return new Promise((resolve, reject) => {
    const req = http.request(url, options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (body) req.end(JSON.stringify(body));
    else req.end();
  });
}

async function unusedPort() {
  const net = require('node:net');
  const listener = net.createServer();
  await new Promise((resolve, reject) => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function main() {
  const photo = jpegPayload(40 * 1024);
  const adminAuth = await passwordRecord('AdminPassword123');
  const users = [{
    id: 'admin-1',
    name: 'Performance Admin',
    username: 'performance-admin',
    role: 'admin',
    active: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...adminAuth,
  }];
  for (let employeeIndex = 1; employeeIndex <= 30; employeeIndex += 1) {
    const employeeId = `YIT-ARA-${String(employeeIndex).padStart(3, '0')}`;
    const auth = await passwordRecord(`EmployeePassword${employeeIndex}`);
    users.push({
      id: employeeId,
      name: `Performance Employee ${employeeIndex}`,
      phone: `9876543${String(employeeIndex).padStart(3, '0')}`,
      email: `employee${employeeIndex}@example.test`,
      address: 'Agartala',
      designation: 'Employee',
      role: 'employee',
      active: true,
      mustChangePassword: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      ...auth,
    });
  }
  const records = [];
  for (let employeeIndex = 1; employeeIndex <= 30; employeeIndex += 1) {
    const employeeId = `YIT-ARA-${String(employeeIndex).padStart(3, '0')}`;
    for (let day = 1; day <= 60; day += 1) {
      const date = new Date(Date.UTC(2026, 7, 0));
      date.setUTCDate(date.getUTCDate() + day);
      const dateKey = date.toISOString().slice(0, 10);
      records.push({
        id: crypto.randomUUID(),
        employeeId,
        employeeName: `Performance Employee ${employeeIndex}`,
        date: dateKey,
        status: 'On time',
        checkIn: {
          time: '09:00 am',
          iso: `${dateKey}T03:30:00.000Z`,
          photo,
          mode: employeeIndex === 1 && day <= 5 ? 'field' : 'office',
          reviewStatus: employeeIndex === 1 && day <= 5 ? 'pending' : 'verified',
          latitude: 23.842863,
          longitude: 91.276013,
          accuracy: 10,
          nearestLocationName: 'Attendance site 1',
          distanceMeters: 2,
          ...(employeeIndex === 1 && day <= 5 ? { fieldReason: 'Working from an approved client location.' } : {}),
        },
        checkOut: {
          time: '05:00 pm',
          iso: `${dateKey}T11:30:00.000Z`,
          photo,
          mode: 'office',
          reviewStatus: 'verified',
          latitude: 23.842863,
          longitude: 91.276013,
          accuracy: 10,
          nearestLocationName: 'Attendance site 1',
          distanceMeters: 2,
        },
      });
    }
  }
  const state = {
    users,
    records,
    customHolidays: [],
    passwordResetRequests: [],
    adminPasswordResetRequests: [],
    auditLog: [],
    employeeIdSequence: 30,
    locations: [
      { id: 'attendance-site-1', name: 'Attendance site 1', type: 'circle', latitude: 23.842863, longitude: 91.276013, radiusMeters: 500, active: true, createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'attendance-site-2', name: 'Attendance site 2', type: 'circle', latitude: 23.840653, longitude: 91.284947, radiusMeters: 500, active: true, createdAt: '2026-01-01T00:00:00.000Z' },
    ],
  };
  fs.writeFileSync(path.join(dataDirectory, 'attendance.json'), JSON.stringify(state));

  const port = await unusedPort();
  const child = spawn(process.execPath, [path.join(root, 'server.js')], {
    cwd: root,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DAYMARK_DATA_DIR: dataDirectory },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      try {
        const probe = await requestRaw(baseUrl, '/healthz');
        if (probe.status === 200) break;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const adminLogin = await requestRaw(baseUrl, '/api/login', {
      method: 'POST',
      body: { username: 'performance-admin', password: 'AdminPassword123', role: 'admin' },
    });
    const adminSetCookie = Array.isArray(adminLogin.headers['set-cookie'])
      ? adminLogin.headers['set-cookie'][0]
      : adminLogin.headers['set-cookie'];
    const adminCookie = adminSetCookie.split(';', 1)[0];
    const employeeLogin = await requestRaw(baseUrl, '/api/login', {
      method: 'POST',
      body: { username: 'YIT-ARA-001', password: 'EmployeePassword1', role: 'employee' },
    });
    const employeeSetCookie = Array.isArray(employeeLogin.headers['set-cookie'])
      ? employeeLogin.headers['set-cookie'][0]
      : employeeLogin.headers['set-cookie'];
    const employeeCookie = employeeSetCookie.split(';', 1)[0];
    const employeeTwoLogin = await requestRaw(baseUrl, '/api/login', {
      method: 'POST',
      body: { username: 'YIT-ARA-002', password: 'EmployeePassword2', role: 'employee' },
    });
    const employeeTwoSetCookie = Array.isArray(employeeTwoLogin.headers['set-cookie'])
      ? employeeTwoLogin.headers['set-cookie'][0]
      : employeeTwoLogin.headers['set-cookie'];
    const employeeTwoCookie = employeeTwoSetCookie.split(';', 1)[0];

    const employeeBootstrapIdentity = await requestRaw(baseUrl, '/api/bootstrap', { headers: { Cookie: employeeCookie, 'Accept-Encoding': 'identity' } });
    const employeeBootstrapGzip = await requestRaw(baseUrl, '/api/bootstrap', { headers: { Cookie: employeeCookie, 'Accept-Encoding': 'gzip' } });
    const adminBootstrapIdentity = await requestRaw(baseUrl, '/api/bootstrap', { headers: { Cookie: adminCookie, 'Accept-Encoding': 'identity' } });
    const adminBootstrapGzip = await requestRaw(baseUrl, '/api/bootstrap', { headers: { Cookie: adminCookie, 'Accept-Encoding': 'gzip' } });
    const pendingIdentity = await requestRaw(baseUrl, '/api/admin/attendance/pending', { headers: { Cookie: adminCookie, 'Accept-Encoding': 'identity' } });
    const pendingGzip = await requestRaw(baseUrl, '/api/admin/attendance/pending', { headers: { Cookie: adminCookie, 'Accept-Encoding': 'gzip' } });

    const attendancePostIdentity = await requestRaw(baseUrl, '/api/attendance', {
      method: 'POST',
      headers: { Cookie: employeeCookie, 'Accept-Encoding': 'identity' },
      body: {
        action: 'check-in',
        photo,
        latitude: 23.842863,
        longitude: 91.276013,
        accuracy: 10,
      },
    });
    const attendancePostGzip = await requestRaw(baseUrl, '/api/attendance', {
      method: 'POST',
      headers: { Cookie: employeeTwoCookie, 'Accept-Encoding': 'gzip' },
      body: {
        action: 'check-out',
        photo,
        latitude: 23.842863,
        longitude: 91.276013,
        accuracy: 10,
      },
    });

    const recordId = records[0].id;
    const photoUrl = `/api/attendance/photo?recordId=${encodeURIComponent(recordId)}&punch=check-in`;
    const photoResponse = await requestRaw(baseUrl, photoUrl, { headers: { Cookie: employeeCookie } });
    const photoEtag = photoResponse.headers.etag;
    const photo304 = await requestRaw(baseUrl, photoUrl, { headers: { Cookie: employeeCookie, 'If-None-Match': photoEtag } });

    const photoBase64Bytes = photo.length;
    const beforeEmployee = 60 * (photoBase64Bytes * 4 / 3 + 450);
    const beforeAdmin = 1800 * (photoBase64Bytes * 4 / 3 + 450);
    const beforePending = 5 * (photoBase64Bytes * 4 / 3 + 900);
    const beforePost = photoBase64Bytes * 4 / 3 + 900;

    const measured = {
      employeeBootstrap: { identityBytes: employeeBootstrapIdentity.body.length, gzipBytes: employeeBootstrapGzip.body.length },
      adminBootstrap: { identityBytes: adminBootstrapIdentity.body.length, gzipBytes: adminBootstrapGzip.body.length },
      pending: { identityBytes: pendingIdentity.body.length, gzipBytes: pendingGzip.body.length },
      attendancePost: { identityBytes: attendancePostIdentity.body.length, gzipBytes: attendancePostGzip.body.length },
      photo: { bytes: photoResponse.body.length, status304: photo304.status, etag: photoEtag, cacheControl: photoResponse.headers['cache-control'] },
      before: {
        employeeBootstrap: beforeEmployee,
        adminBootstrap: beforeAdmin,
        pending: beforePending,
        attendancePost: beforePost,
      },
    };
    fs.writeFileSync(path.join(root, 'docs', 'PERFORMANCE_MEASUREMENTS.json'), JSON.stringify(measured, null, 2));
    console.log(JSON.stringify(measured, null, 2));
  } finally {
    child.kill();
    fs.rmSync(dataDirectory, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
