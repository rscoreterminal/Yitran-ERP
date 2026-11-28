const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');

const ROOT = path.join(__dirname, '..');
const PHOTO = 'data:image/jpeg;base64,/9j/2Q==';
const SITE_ONE = { latitude: 23.842863, longitude: 91.276013 };
const OUTSIDE = { latitude: 0, longitude: 0 };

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
  const env = { ...process.env, PORT: String(port), DAYMARK_DATA_DIR: dataDirectory };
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
  for (let attempt = 0; attempt < 120; attempt += 1) {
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

async function withServer(t, run, initialState) {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'daymark-phase1-'));
  if (initialState) {
    fs.writeFileSync(path.join(dataDirectory, 'attendance.json'), JSON.stringify(initialState));
  }
  let app;
  t.after(async () => {
    if (app) await app.stop();
    fs.rmSync(dataDirectory, { recursive: true, force: true });
  });
  app = await launchServer(dataDirectory);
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
  const created = await app.request('/api/employees', {
    method: 'POST',
    cookie: adminCookie,
    body: { id, name: `Employee ${id}`, password: 'employee-password-123' },
  });
  assert.equal(created.status, 201);
  const login = await app.request('/api/login', {
    method: 'POST',
    body: { username: id, password: 'employee-password-123', role: 'employee' },
  });
  assert.equal(login.status, 200);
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
    const employeeCookie = await createEmployee(app, adminCookie, 'EMP-FLOW');
    const checkIn = await app.request('/api/attendance', {
      method: 'POST',
      cookie: employeeCookie,
      body: attendanceBody('check-in', SITE_ONE, { accuracy: 15.26, fieldRequest: true, fieldReason: '' }),
    });
    assert.equal(checkIn.status, 201);
    assert.equal(checkIn.payload.record.checkIn.mode, 'office');
    assert.equal(checkIn.payload.record.checkIn.reviewStatus, 'verified');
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
    assert.equal(outsideCheckOut.status, 403);
    assert.equal(outsideCheckOut.payload.code, 'OUTSIDE_BOUNDARY');
    assert.equal(outsideCheckOut.payload.nearestLocation.name, 'Attendance site 1');
    assert.equal(typeof outsideCheckOut.payload.nearestLocation.distanceMeters, 'number');
    const unchanged = await app.request('/api/bootstrap', { cookie: employeeCookie });
    assert.equal(unchanged.payload.records[0].checkOut, null);

    const fieldCheckOut = await app.request('/api/attendance', {
      method: 'POST',
      cookie: employeeCookie,
      body: attendanceBody('check-out', OUTSIDE, { fieldRequest: true, fieldReason: 'Client visit\n' }),
    });
    assert.equal(fieldCheckOut.status, 201);
    const checkout = fieldCheckOut.payload.record.checkOut;
    assert.equal(checkout.mode, 'field');
    assert.equal(checkout.reviewStatus, 'pending');
    assert.equal(checkout.fieldReason, 'Client visit');
    assert.equal(checkout.nearestLocationId, 'attendance-site-1');
    assert.equal(checkout.locationId, null);
    assert.equal(checkout.review, null);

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
    const shortReason = await app.request('/api/attendance', {
      method: 'POST',
      cookie: fieldEmployee,
      body: attendanceBody('check-in', OUTSIDE, { fieldRequest: true, fieldReason: 'short' }),
    });
    assert.equal(shortReason.status, 400);
    assert.equal(shortReason.payload.code, 'FIELD_REASON_REQUIRED');
    const validField = await app.request('/api/attendance', {
      method: 'POST',
      cookie: fieldEmployee,
      body: attendanceBody('check-in', OUTSIDE, { accuracy: 150, fieldRequest: true, fieldReason: 'Off-site customer work' }),
    });
    assert.equal(validField.status, 201);
    assert.equal(validField.payload.record.checkIn.mode, 'field');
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

test('field review is one-way, audited, and exposed with role-filtered bootstrap locations', async (t) => {
  await withServer(t, async (app) => {
    const adminCookie = await createAdmin(app);
    const employeeCookie = await createEmployee(app, adminCookie, 'EMP-REVIEW');
    const created = await app.request('/api/attendance', {
      method: 'POST',
      cookie: employeeCookie,
      body: attendanceBody('check-in', OUTSIDE, { fieldRequest: true, fieldReason: 'Working at a client site' }),
    });
    const recordId = created.payload.record.id;
    const pending = await app.request('/api/admin/attendance/pending', { cookie: adminCookie });
    assert.equal(pending.status, 200);
    assert.equal(pending.payload.count, 1);
    assert.equal(pending.payload.items[0].recordId, recordId);
    assert.equal(pending.payload.items[0].punch, 'check-in');
    assert.equal(pending.payload.items[0].punchData.photo, PHOTO);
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

    const employeeBootstrap = await app.request('/api/bootstrap', { cookie: employeeCookie });
    assert.equal(employeeBootstrap.status, 200);
    assert.equal(Object.hasOwn(employeeBootstrap.payload, 'pendingCount'), false);
    assert.deepEqual(employeeBootstrap.payload.employees, []);
    assert.deepEqual(employeeBootstrap.payload.passwordResetRequests, []);
    assert.equal(employeeBootstrap.payload.records.length, 1);
    assert.ok(employeeBootstrap.payload.records.every((record) => record.employeeId === 'EMP-REVIEW'));
    assert.ok(employeeBootstrap.payload.locations.every((location) => !Object.hasOwn(location, 'latitude')
      && !Object.hasOwn(location, 'longitude')));
    const adminBootstrap = await app.request('/api/bootstrap', { cookie: adminCookie });
    assert.equal(adminBootstrap.payload.pendingCount, 0);
    assert.equal(adminBootstrap.payload.records.length, 2);
    assert.deepEqual((await app.request('/api/admin/attendance/pending?countOnly=true', { cookie: adminCookie })).payload, { count: 0 });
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
      && entry.summary.includes('EMP-REVIEW')));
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
    assert.equal(checkOut.status, 201);
    assert.equal(checkOut.payload.record.checkOut.reviewStatus, 'verified');

    const fieldEmployee = await createEmployee(app, adminCookie, 'EMP-BULK-FIELD');
    const fieldCheckIn = await app.request('/api/attendance', {
      method: 'POST',
      cookie: fieldEmployee,
      body: attendanceBody('check-in', OUTSIDE, { fieldRequest: true, fieldReason: 'Client site visit' }),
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
    assert.equal(employeeBootstrap.payload.records[0].checkOut.reviewStatus, 'verified');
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
      body: attendanceBody('check-in', OUTSIDE, { fieldRequest: true, fieldReason: 'Customer deployment visit' }),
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
      body: attendanceBody('check-in', OUTSIDE, { clientFieldRequest: true, fieldReason: 'Working at a remote site' }),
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
    assert.match(markup, /id="toggleLoginPassword"/);
    assert.match(markup, /id="deleteSelectedRecordsButton"/);
    assert.match(markup, /id="applyEmployeeBulkAction"/);
    assert.match(markup, /id="bulkApproveReviews"/);

    const leaflet = await fetch(`${app.baseUrl}/assets/leaflet/leaflet.js`);
    assert.equal(leaflet.status, 200);
    assert.match(leaflet.headers.get('content-type'), /(?:text|application)\/javascript/);
    const policy = leaflet.headers.get('content-security-policy');
    assert.match(policy, /img-src 'self' data: https:\/\/tile\.openstreetmap\.org/);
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
  });
});
