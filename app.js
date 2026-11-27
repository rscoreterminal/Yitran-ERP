/* Daymark browser app. Authentication, records, and geofence decisions live on the server. */

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const cameraDialog = $('#cameraDialog');
const cameraVideo = $('#cameraVideo');
const capturedImage = $('#capturedImage');
const cameraPlaceholder = $('#cameraPlaceholder');

let currentUser = null;
let loginRole = 'employee';
let employees = [];
let records = [];
let holidays = [];
let passwordResetRequests = [];
let locations = [];
let cameraStream = null;
let cameraAction = null;
let pendingPhoto = '';
let cameraLocationPromise = null;
let cameraLocationReady = false;
let calendarMonth = new Date();
let toastTimeout = null;

class ApiError extends Error {
  constructor(message, status, payload) {
    super(message);
    this.status = status;
    this.payload = payload;
  }
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: 'same-origin',
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const nearest = payload.nearestLocation
      ? ` Nearest site: ${payload.nearestLocation.name}, ${payload.nearestLocation.distanceMeters} m away.`
      : '';
    const message = `${payload.error || 'The request could not be completed.'}${nearest}`;
    if (response.status === 401 && currentUser && path !== '/api/logout') {
      stopCamera();
      currentUser = null;
      records = [];
      employees = [];
      passwordResetRequests = [];
      setAuthMode(false);
      $('#loginError').textContent = message;
    }
    throw new ApiError(message, response.status, payload);
  }
  return payload;
}

function requestOptions(method, body) {
  return { method, body: body === undefined ? undefined : JSON.stringify(body) };
}

async function withFormBusy(form, button, busyText, action) {
  if (form.dataset.busy === 'true') return;
  const buttons = [...form.querySelectorAll('button')];
  const originalDisabled = buttons.map((item) => item.disabled);
  const originalText = button.textContent;
  form.dataset.busy = 'true';
  form.setAttribute('aria-busy', 'true');
  buttons.forEach((item) => { item.disabled = true; });
  button.textContent = busyText;
  try {
    return await action();
  } finally {
    buttons.forEach((item, index) => { item.disabled = originalDisabled[index]; });
    button.textContent = originalText;
    form.removeAttribute('aria-busy');
    delete form.dataset.busy;
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function dateKey(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const value = (type) => parts.find((part) => part.type === type).value;
  return `${value('year')}-${value('month')}-${value('day')}`;
}

function displayDate(dateString, options = { day: 'numeric', month: 'short', year: 'numeric' }) {
  return new Date(`${dateString}T12:00:00+05:30`).toLocaleDateString('en-IN', { ...options, timeZone: 'Asia/Kolkata' });
}

function todayRecords() {
  const today = dateKey();
  return records.filter((record) => record.date === today);
}

function employeeRecord() {
  return records.find((record) => record.employeeId === currentUser?.id && record.date === dateKey());
}

function isDayOff(dateString) {
  const date = new Date(`${dateString}T12:00:00+05:30`);
  return date.getDay() === 0 || holidays.some((holiday) => holiday.date === dateString);
}

function showToast(message) {
  const toast = $('#toast');
  toast.textContent = message;
  toast.classList.add('visible');
  if (toastTimeout) window.clearTimeout(toastTimeout);
  toastTimeout = window.setTimeout(() => {
    toast.classList.remove('visible');
    toastTimeout = null;
  }, 3000);
}

function setAuthMode(needsSetup) {
  $('#authScreen').hidden = false;
  $('#appRoot').hidden = true;
  $('#setupForm').hidden = !needsSetup;
  $('#loginForm').hidden = needsSetup;
  $('#loginRoleSwitch').hidden = needsSetup;
  $('#forgotPasswordForm').hidden = true;
  $('#forgotPasswordButton').hidden = needsSetup;
  $('#authTitle').textContent = needsSetup ? 'Set up your admin account' : 'Employee sign in';
  $('#authDescription').textContent = needsSetup
    ? 'Create the administrator login. The admin can add employee IDs and passwords.'
    : 'Sign in with your employee ID and password to record attendance.';
  if (!needsSetup) setLoginRole('employee');
}

function setLoginRole(role) {
  loginRole = role;
  const admin = role === 'admin';
  $$('.auth-role-button').forEach((button) => {
    const active = button.dataset.loginRole === role;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  $('#loginIdLabel').textContent = admin ? 'Administrator username or email' : 'Employee ID';
  $('#loginId').placeholder = admin ? 'Enter administrator username or email' : 'Enter your employee ID';
  $('#authTitle').textContent = admin ? 'Administrator sign in' : 'Employee sign in';
  $('#authDescription').textContent = admin
    ? 'Administrator access to employee details, attendance, and account controls.'
    : 'Sign in with your employee ID and password to record attendance.';
  $('#forgotPasswordButton').hidden = admin;
}

async function bootstrap() {
  if (location.protocol === 'file:') {
    $('#authTitle').textContent = 'Start the attendance server';
    $('#authDescription').textContent = 'This page was opened as a file. In VS Code, choose “Run Yitran Attendance” and press F5, or run start.bat. Then use http://localhost:3000.';
    $('#loginForm').hidden = true;
    $('#setupForm').hidden = true;
    return;
  }

  try {
    const response = await fetch('/api/me', { credentials: 'same-origin' });
    if (response.ok) {
      await openWorkspace();
      return;
    }
      const sessionMessage = await response.json().then((payload) => payload.error || '').catch(() => '');
      const config = await api('/api/config');
      setAuthMode(config.setupRequired);
      if (!config.setupRequired && sessionMessage.toLowerCase().includes('deactivated')) $('#loginError').textContent = sessionMessage;
      return;
  } catch (error) {
    $('#authDescription').textContent = 'The attendance server is not connected. In VS Code choose “Run Yitran Attendance” and press F5, or run start.bat. Then open http://localhost:3000.';
    $('#loginForm').hidden = true;
    $('#setupForm').hidden = true;
    return;
  }

  try {
    const config = await api('/api/config');
    setAuthMode(config.setupRequired);
  } catch (error) {
    $('#authDescription').textContent = error.message;
  }
}

async function openWorkspace() {
  const data = await api('/api/bootstrap');
  currentUser = data.user;
  employees = data.employees || [];
  records = data.records || [];
  holidays = data.holidays || [];
  passwordResetRequests = data.passwordResetRequests || [];
  locations = data.locations || [];

  $('#authScreen').hidden = true;
  $('#appRoot').hidden = false;
  $('#accountName').textContent = currentUser.name;
  $('#accountRole').textContent = currentUser.role === 'admin' ? 'Administrator' : `Employee · ${currentUser.id}`;
  $('#accountAvatar').textContent = currentUser.role === 'admin' ? 'AD' : currentUser.name.split(/\s+/).map((part) => part[0]).join('').slice(0, 2).toUpperCase();

  const admin = currentUser.role === 'admin';
  $('#searchInput').value = '';
  $('#statusFilter').value = 'all';
  $('#allSearchInput').value = '';
  $('#recordFromDate').value = '';
  $('#recordToDate').value = '';
  $$('.admin-only').forEach((element) => { element.hidden = !admin; });
  $$('.employee-only').forEach((element) => { element.hidden = admin; });
  $('.stats-grid').hidden = !admin;
  $('#todayTableTools').hidden = !admin;
  $('#todayRecordsTitle').textContent = admin ? 'Today’s attendance' : 'My attendance today';
  $('#allRecordsTitle').textContent = admin ? 'All attendance records' : 'My attendance history';
  $('#attendancePageDescription').textContent = admin
    ? 'Review employee check-in and check-out times.'
    : 'Review your own check-in and check-out times.';
  $('#overviewTitle').textContent = admin ? 'Attendance overview' : 'Your attendance';
  $('#overviewDescription').textContent = admin
    ? 'Monitor today’s team attendance and account activity.'
    : 'Check in securely and keep track of your workday.';
  $('#signedInEmployee').textContent = currentUser.name;
  const locationNames = locations.map((location) => location.name).join(' or ');
  $('#locationStatus').textContent = `Within 500 m of ${locationNames}. Location permission is required.`;
  updateDateLabels();
  render();
  setPage('overview');
}

function updateDateLabels() {
  const now = new Date();
  $('#currentDate').textContent = now.toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short',
  });
  $('#todayLabel').textContent = now.toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
  }).toUpperCase();
}

function render() {
  renderStats();
  renderTodayTable();
  renderAllRecords();
  renderEmployeeTable();
  renderCalendar();
  renderEvents();
  renderHolidayList();
  renderPasswordResetRequests();
  updateAttendanceControls();
}

function renderPasswordResetRequests() {
  const container = $('#passwordResetRequests');
  if (!container) return;
  container.innerHTML = passwordResetRequests.map((item) => `
    <article class="reset-request-item">
      <div><strong>${escapeHtml(item.employeeName)}</strong><small>Employee ID: ${escapeHtml(item.employeeId)}</small></div>
      <code>${escapeHtml(item.code)}</code>
      <small>Expires ${new Date(item.expiresAt).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })}</small>
    </article>`).join('') || '<p class="empty-state">No pending reset requests.</p>';
}

async function refreshPasswordResetRequests() {
  if (currentUser?.role !== 'admin') return;
  try {
    const result = await api('/api/admin/password-resets');
    passwordResetRequests = result.passwordResetRequests || [];
    renderPasswordResetRequests();
  } catch (error) {
    showToast(error.message);
  }
}

function renderStats() {
  const checkedIn = todayRecords().filter((record) => record.checkIn).length;
  $('#presentCount').textContent = checkedIn;
  $('#teamCount').textContent = employees.filter((employee) => employee.active).length;
  $('#absentCount').textContent = isDayOff(dateKey()) ? '—' : Math.max(0, employees.filter((employee) => employee.active).length - checkedIn);
  const nextHoliday = holidays.filter((holiday) => holiday.date >= dateKey()).sort((left, right) => left.date.localeCompare(right.date))[0];
  $('#nextHoliday').textContent = nextHoliday?.name || 'None planned';
  $('#nextHolidayDate').textContent = nextHoliday ? displayDate(nextHoliday.date) : 'Add a holiday to your calendar';
}

function renderTodayTable() {
  const search = $('#searchInput').value.trim().toLowerCase();
  const status = $('#statusFilter').value;
  const filtered = todayRecords().filter((record) => {
    const matchesName = record.employeeName.toLowerCase().includes(search);
    const recordStatus = record.checkOut ? 'complete' : 'working';
    return matchesName && (status === 'all' || recordStatus === status);
  });
  $('#todayRows').innerHTML = filtered.map((record) => `
    <tr>
      <td class="name">${escapeHtml(record.employeeName)}</td>
      <td>${escapeHtml(record.checkIn?.time || '—')}</td>
      <td>${escapeHtml(record.checkOut?.time || '—')}</td>
      <td><span class="status-pill">${record.checkOut ? 'Shift complete' : 'Working'}</span></td>
    </tr>`).join('');
  $('#emptyToday').hidden = filtered.length > 0;
  $('#recordSummary').textContent = `${todayRecords().length} record${todayRecords().length === 1 ? '' : 's'}`;
}

function renderAllRecords() {
  const filtered = filteredRecords();
  const filtersActive = Boolean($('#allSearchInput').value.trim() || $('#recordFromDate').value || $('#recordToDate').value);
  $('#allRecordCount').textContent = filtersActive ? `${filtered.length} shown · ${records.length} total` : `${records.length} total`;
  $('#allRows').innerHTML = filtered.map((record) => `
    <tr>
      <td>${displayDate(record.date)}</td>
      <td class="name">${escapeHtml(record.employeeName)}</td>
      <td>${escapeHtml(record.checkIn?.time || '—')}</td>
      <td>${escapeHtml(record.checkOut?.time || '—')}</td>
      <td><span class="status-pill">${record.checkOut ? 'Shift complete' : 'Checked in'}</span></td>
      <td><button class="text-button selfie-view" type="button">View</button></td>
    </tr>`).join('') || '<tr><td colspan="6" class="empty-state">No attendance records yet.</td></tr>';
  if (!filtered.length && records.length) $('#allRows').innerHTML = '<tr><td colspan="6" class="empty-state">No attendance records match these filters.</td></tr>';
  $$('.selfie-view').forEach((button, index) => button.addEventListener('click', () => showRecordSelfies(filtered[index])));
}

function filteredRecords() {
  const search = $('#allSearchInput').value.trim().toLowerCase();
  const fromDate = $('#recordFromDate').value;
  const toDate = $('#recordToDate').value;
  return records.filter((record) => {
    const matchesSearch = !search || record.employeeName.toLowerCase().includes(search)
      || record.employeeId.toLowerCase().includes(search);
    return matchesSearch && (!fromDate || record.date >= fromDate) && (!toDate || record.date <= toDate);
  }).sort((left, right) => `${right.date}${right.checkIn?.iso || ''}`.localeCompare(`${left.date}${left.checkIn?.iso || ''}`));
}

function showRecordSelfies(record) {
  const checkInImage = record.checkIn?.photo
    ? `<figure><img src="${record.checkIn.photo}" alt="Check-in selfie"><figcaption>Check-in · ${escapeHtml(record.checkIn.time)} · ${escapeHtml(record.checkIn.locationName || '')}</figcaption></figure>` : '';
  const checkOutImage = record.checkOut?.photo
    ? `<figure><img src="${record.checkOut.photo}" alt="Check-out selfie"><figcaption>Check-out · ${escapeHtml(record.checkOut.time)} · ${escapeHtml(record.checkOut.locationName || '')}</figcaption></figure>` : '<p class="muted">No check-out selfie recorded.</p>';
  $('#formDialogContent').innerHTML = `<h2>${escapeHtml(record.employeeName)} · ${displayDate(record.date)}</h2><div class="selfie-gallery">${checkInImage}${checkOutImage}</div><div class="dialog-actions"><button class="button" value="cancel">Close</button></div>`;
  $('#formDialogContent').onsubmit = null;
  $('#formDialog').showModal();
}

function renderEmployeeTable() {
  const activeEmployees = employees.filter((employee) => employee.active);
  $('#employeeSummary').textContent = `${activeEmployees.length} active · ${employees.length} registered`;
  $('#employeeRows').innerHTML = employees.map((employee) => {
    const record = records.find((item) => item.employeeId === employee.id && item.date === dateKey());
    const status = employee.active
      ? '<span class="account-status active-account">Active</span>'
      : '<span class="account-status inactive-account">Deactivated</span>';
    const toggle = employee.active
      ? `<button class="event-action deactivate-employee" data-id="${escapeHtml(employee.id)}" data-active="false">Deactivate</button>`
      : `<button class="event-action activate-employee" data-id="${escapeHtml(employee.id)}" data-active="true">Activate</button>`;
    return `<tr><td class="name">${escapeHtml(employee.name)}</td><td>${escapeHtml(employee.id)}</td><td>${escapeHtml(record?.checkIn?.time || '—')}</td><td>${escapeHtml(record?.checkOut?.time || '—')}</td><td>${status}</td><td class="employee-actions">${toggle}<button class="event-action delete-employee" data-id="${escapeHtml(employee.id)}">Delete</button></td></tr>`;
  }).join('') || '<tr><td colspan="6" class="empty-state">No employee accounts. Add an employee account.</td></tr>';
  $$('.deactivate-employee, .activate-employee').forEach((button) => button.addEventListener('click', () => updateEmployeeStatus(button.dataset.id, button.dataset.active === 'true')));
  $$('.delete-employee').forEach((button) => button.addEventListener('click', () => deleteEmployee(button.dataset.id)));
}

function updateAttendanceControls() {
  if (currentUser?.role !== 'employee') return;
  const record = employeeRecord();
  $('#checkInTime').textContent = record?.checkIn?.time || 'Not checked in';
  $('#checkOutTime').textContent = record?.checkOut?.time || 'Not checked out';
  $('#shiftStatus').textContent = record?.checkOut
    ? 'Today’s shift is complete.'
    : record?.checkIn
      ? 'You are checked in. Take a live selfie when leaving to check out.'
      : 'Ready to check in for today.';
  $('#checkInButton').disabled = Boolean(record?.checkIn);
  $('#checkOutButton').disabled = !record?.checkIn || Boolean(record?.checkOut);
}

function renderCalendar() {
  const year = calendarMonth.getFullYear();
  const month = calendarMonth.getMonth();
  $('#monthTitle').textContent = calendarMonth.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
  const first = new Date(year, month, 1);
  const start = new Date(year, month, 1 - first.getDay());
  let markup = '';
  for (let index = 0; index < 42; index += 1) {
    const date = new Date(start);
    date.setDate(start.getDate() + index);
    const key = dateKey(date);
    const classes = [];
    if (date.getMonth() !== month) classes.push('outside-month');
    if (date.getDay() === 0 || holidays.some((holiday) => holiday.date === key)) classes.push('day-off');
    if (key === dateKey()) classes.push('current-day');
    const holidayTitle = holidays.filter((holiday) => holiday.date === key).map((holiday) => holiday.name).join(', ');
    markup += `<span class="${classes.join(' ')}" title="${escapeHtml(holidayTitle)}">${date.getDate()}</span>`;
  }
  $('#calendarDays').innerHTML = markup;
}

function renderEvents() {
  const upcoming = holidays.filter((holiday) => holiday.date >= dateKey()).map((holiday) => ({
    ...holiday,
    kind: (holiday.sources || ['Company']).join(' · '),
  }));
  for (let offset = 0; offset < 60; offset += 1) {
    const sunday = new Date();
    sunday.setDate(sunday.getDate() + offset);
    if (sunday.getDay() !== 0) continue;
    const key = dateKey(sunday);
    if (!upcoming.some((event) => event.date === key)) upcoming.push({ date: key, name: 'Sunday', sources: ['Weekly day off'] });
  }
  upcoming.sort((left, right) => left.date.localeCompare(right.date));
  $('#upcomingEvents').innerHTML = upcoming.slice(0, 3).map((event) => eventRow(event)).join('') || '<p class="empty-state">No upcoming days off.</p>';
}

function eventRow(event, allowRemove = false) {
  const date = new Date(`${event.date}T12:00:00+05:30`);
  const removable = allowRemove && (event.sources || []).every((source) => source === 'Company');
  const action = removable ? `<button class="event-action remove-holiday" data-date="${escapeHtml(event.date)}">Remove</button>` : '';
  const tags = (event.sources || ['Company']).map((source) => `<span class="source-tag">${escapeHtml(source)}</span>`).join('');
  return `<div class="event-row">
    <div class="event-date">${date.toLocaleDateString('en-IN', { month: 'short', timeZone: 'Asia/Kolkata' }).toUpperCase()}<br>${date.getDate()}</div>
    <div class="event-copy"><strong>${escapeHtml(event.name)}</strong><small>${tags}</small></div>${action}
  </div>`;
}

function renderHolidayList() {
  $('#holidayRows').innerHTML = holidays.map((holiday) => eventRow(holiday, true)).join('') || '<p class="empty-state">No holidays added yet.</p>';
  $$('.remove-holiday').forEach((button) => button.addEventListener('click', () => removeHoliday(button.dataset.date)));
}

function setPage(pageId) {
  if (['employees', 'holidays'].includes(pageId) && currentUser?.role !== 'admin') return;
  $$('.page').forEach((page) => page.classList.toggle('active', page.id === pageId));
  $$('.nav-button').forEach((button) => {
    const active = button.dataset.page === pageId;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  $('#breadcrumbPage').textContent = ({ overview: 'Overview', attendance: 'Attendance', employees: 'Employees', holidays: 'Holidays & Sundays' })[pageId];
  setSidebarOpen(false);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function setSidebarOpen(isOpen) {
  $('#sidebar').classList.toggle('open', isOpen);
  $('#sidebarBackdrop').hidden = !isOpen;
  $('#menuButton').setAttribute('aria-expanded', String(isOpen));
  $('#menuButton').setAttribute('aria-label', isOpen ? 'Close menu' : 'Open menu');
}

function currentLocation() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('This browser does not provide location access.'));
    navigator.geolocation.getCurrentPosition(
      (position) => resolve({ latitude: position.coords.latitude, longitude: position.coords.longitude }),
      (error) => reject(new Error(error.code === error.PERMISSION_DENIED
        ? 'Allow location access in your browser to record attendance.'
        : 'Could not read your location. Check that location services are on and try again.')),
      { enableHighAccuracy: true, maximumAge: 0, timeout: 15_000 },
    );
  });
}

async function beginCameraAction(action) {
  cameraAction = action;
  pendingPhoto = '';
  resetCameraDialog();
  const isCheckIn = action === 'check-in';
  $('#cameraEyebrow').textContent = isCheckIn ? 'CHECK-IN SELFIE' : 'CHECK-OUT SELFIE';
  $('#cameraTitle').textContent = isCheckIn ? 'Check in to work' : 'Check out from work';
  $('#cameraDescription').textContent = 'Take a live camera selfie from either approved location.';
  cameraDialog.showModal();
  cameraLocationReady = false;
  $('#cameraStatus').textContent = 'Waiting for camera and location permissions…';
  $('#cameraError').textContent = '';
  const locationPromise = currentLocation();
  cameraLocationPromise = locationPromise;
  locationPromise.then(() => {
    if (cameraLocationPromise !== locationPromise) return;
    cameraLocationReady = true;
    updateTakePhotoAvailability();
  }).catch((error) => {
    if (cameraLocationPromise !== locationPromise) return;
    cameraLocationReady = false;
    $('#cameraError').textContent = error.message;
    updateTakePhotoAvailability();
  });
  if (!navigator.mediaDevices?.getUserMedia) {
    $('#cameraError').textContent = 'Camera access needs HTTPS, or localhost during development.';
    $('#cameraStatus').textContent = 'Camera is unavailable in this browser context.';
    return;
  }
  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 960 } },
    });
    cameraVideo.srcObject = cameraStream;
    cameraVideo.hidden = false;
    cameraPlaceholder.hidden = true;
    await cameraVideo.play();
    updateTakePhotoAvailability();
  } catch (error) {
    console.error('Camera access failed.', error);
    $('#cameraError').textContent = error.name === 'NotAllowedError'
      ? 'Camera permission was denied. Allow camera access in browser settings and try again.'
      : 'Could not open the camera. Check that it is available and not in use by another app.';
    updateTakePhotoAvailability();
  }
}

function updateTakePhotoAvailability() {
  const cameraReady = Boolean(cameraStream && cameraVideo.videoWidth);
  $('#takePhotoButton').disabled = !cameraReady || !cameraLocationReady;
  $('#cameraStatus').textContent = cameraReady && cameraLocationReady
    ? 'Camera and location are ready. Take your selfie while you are at the work site.'
    : cameraReady
      ? 'Camera ready. Waiting for location permission…'
      : cameraLocationReady
        ? 'Location ready. Starting camera preview…'
        : 'Waiting for camera and location permissions…';
}

function resetCameraDialog() {
  stopCamera();
  cameraVideo.hidden = true;
  capturedImage.hidden = true;
  cameraPlaceholder.hidden = false;
  $('#cameraStatus').textContent = '';
  $('#cameraError').textContent = '';
  $('#takePhotoButton').hidden = false;
  $('#takePhotoButton').disabled = true;
  $('#takePhotoButton').textContent = 'Take live selfie';
  $('#retakeButton').hidden = true;
  cameraLocationPromise = null;
  cameraLocationReady = false;
}

async function takeLivePhoto() {
  if (!cameraStream || !cameraVideo.videoWidth) {
    $('#cameraError').textContent = 'Wait for the live camera preview, then try again.';
    return;
  }
  const canvas = $('#captureCanvas');
  const scale = Math.min(1, 720 / cameraVideo.videoWidth);
  canvas.width = Math.round(cameraVideo.videoWidth * scale);
  canvas.height = Math.round(cameraVideo.videoHeight * scale);
  const context = canvas.getContext('2d');
  context.translate(canvas.width, 0);
  context.scale(-1, 1);
  context.drawImage(cameraVideo, 0, 0, canvas.width, canvas.height);
  pendingPhoto = canvas.toDataURL('image/jpeg', 0.72);
  capturedImage.src = pendingPhoto;
  capturedImage.hidden = false;
  cameraVideo.hidden = true;
  cameraPlaceholder.hidden = true;
  $('#takePhotoButton').disabled = true;
  $('#takePhotoButton').textContent = 'Saving attendance…';
  $('#cameraDescription').textContent = 'Checking location and saving your selfie…';
  $('#cameraStatus').textContent = 'Saving attendance…';
  stopCamera();

  try {
    const position = await cameraLocationPromise;
    const result = await api('/api/attendance', requestOptions('POST', {
      action: cameraAction,
      photo: pendingPhoto,
      ...position,
    }));
    records = records.filter((record) => !(record.employeeId === result.record.employeeId && record.date === result.record.date));
    records.push(result.record);
    cameraDialog.close();
    render();
    showToast(`${cameraAction === 'check-in' ? 'Check-in' : 'Check-out'} saved at ${result.record[cameraAction === 'check-in' ? 'checkIn' : 'checkOut'].time}.`);
  } catch (error) {
    $('#cameraError').textContent = error.message;
    $('#cameraDescription').textContent = 'Your photo was not recorded. Retake it after checking your location and permissions.';
    $('#cameraStatus').textContent = 'Attendance was not saved. Retake your selfie to try again.';
    $('#takePhotoButton').textContent = 'Retake live selfie';
    $('#takePhotoButton').disabled = true;
    $('#retakeButton').hidden = false;
  }
}

function stopCamera() {
  if (cameraStream) cameraStream.getTracks().forEach((track) => track.stop());
  cameraStream = null;
  cameraVideo.srcObject = null;
}

function reopenCamera() {
  const action = cameraAction;
  resetCameraDialog();
  cameraAction = action;
  $('#cameraDialog').close();
  window.setTimeout(() => beginCameraAction(action), 0);
}

function openFormDialog({ title, description, fields, submitText, onSubmit }) {
  const form = $('#formDialogContent');
  form.innerHTML = `<div class="dialog-title-row"><h2>${escapeHtml(title)}</h2><button class="icon-button dialog-close" type="submit" value="cancel" formnovalidate aria-label="Close dialog">×</button></div><p class="dialog-description">${escapeHtml(description)}</p>
    ${fields.map((field) => `<label class="field-label" for="dialog-${field.id}">${escapeHtml(field.label)}</label><input class="input" id="dialog-${field.id}" name="${escapeHtml(field.id)}" type="${escapeHtml(field.type || 'text')}" placeholder="${escapeHtml(field.placeholder || '')}" ${field.minlength ? `minlength="${field.minlength}"` : ''} ${field.required === false ? '' : 'required'}>`).join('')}
    <p class="form-error" id="dialogError" role="alert"></p><div class="dialog-actions"><button class="button" type="submit" value="cancel" formnovalidate>Cancel</button><button class="button primary" type="submit">${escapeHtml(submitText)}</button></div>`;
  form.onsubmit = async (event) => {
    if (event.submitter?.value === 'cancel') return;
    event.preventDefault();
    const data = Object.fromEntries(new FormData(form).entries());
    const submitButton = event.submitter || form.querySelector('.button.primary[type="submit"]');
    await withFormBusy(form, submitButton, 'Saving…', async () => {
      try {
        if (await onSubmit(data)) $('#formDialog').close();
      } catch (error) {
        $('#dialogError').textContent = error.message;
      }
    });
  };
  $('#formDialog').showModal();
}

function addEmployee() {
  openFormDialog({
    title: 'Add employee account',
    description: 'The employee signs in with this ID and password. Share the password privately.',
    fields: [
      { id: 'name', label: 'Employee name', placeholder: 'e.g. Samira Khan' },
      { id: 'id', label: 'Employee ID', placeholder: 'e.g. EMP-005' },
      { id: 'password', label: 'Temporary password (at least 8 characters)', type: 'password', minlength: 8 },
    ],
    submitText: 'Create employee',
    onSubmit: async (values) => {
      const result = await api('/api/employees', requestOptions('POST', values));
      employees.push(result.employee);
      render();
      showToast(`${result.employee.name} can now sign in.`);
      return true;
    },
  });
}

async function updateEmployeeStatus(employeeId, active) {
  const verb = active ? 'activate' : 'deactivate';
  if (!window.confirm(`${active ? 'Activate' : 'Deactivate'} this employee account? Existing attendance records will stay saved.`)) return;
  try {
    const result = await api(`/api/employees/${encodeURIComponent(employeeId)}`, requestOptions('PATCH', { active }));
    employees = employees.map((employee) => employee.id === employeeId ? result.employee : employee);
    render();
    showToast(`${employeeId} ${verb}d.`);
  } catch (error) {
    showToast(error.message);
  }
}

async function deleteEmployee(employeeId) {
  if (!window.confirm(`Delete the employee account ${employeeId}? Their saved attendance history will remain in reports.`)) return;
  try {
    await api(`/api/employees/${encodeURIComponent(employeeId)}`, { method: 'DELETE' });
    employees = employees.filter((employee) => employee.id !== employeeId);
    render();
    showToast(`${employeeId} account deleted.`);
  } catch (error) {
    showToast(error.message);
  }
}

function addHoliday() {
  openFormDialog({
    title: 'Add company holiday',
    description: 'Add a day off for the whole team.',
    fields: [
      { id: 'name', label: 'Holiday name', placeholder: 'e.g. Company foundation day' },
      { id: 'date', label: 'Date', type: 'date' },
    ],
    submitText: 'Add holiday',
    onSubmit: async (values) => {
      const result = await api('/api/holidays', requestOptions('POST', values));
      holidays = result.holidays;
      render();
      showToast(`${values.name} added.`);
      return true;
    },
  });
}

async function removeHoliday(date) {
  if (!window.confirm('Remove this company holiday?')) return;
  try {
    const result = await api(`/api/holidays/${encodeURIComponent(date)}`, { method: 'DELETE' });
    holidays = result.holidays;
    render();
  } catch (error) {
    showToast(error.message);
  }
}

function exportCsv() {
  const exportRecords = $('#attendance').classList.contains('active') ? filteredRecords() : records;
  if (!exportRecords.length) {
    showToast('No attendance records to export.');
    return;
  }
  const rows = [
    ['Date', 'Employee ID', 'Employee', 'Check-in', 'Check-in site', 'Check-out', 'Check-out site'],
    ...exportRecords.map((record) => [record.date, record.employeeId, record.employeeName,
      record.checkIn?.time || '', record.checkIn?.locationName || '',
      record.checkOut?.time || '', record.checkOut?.locationName || '']),
  ];
  const csv = rows.map((row) => row.map((cell) => `"${String(cell).replaceAll('"', '""')}"`).join(',')).join('\r\n');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  link.download = 'daymark-attendance.csv';
  link.click();
  const downloadUrl = link.href;
  window.setTimeout(() => URL.revokeObjectURL(downloadUrl), 0);
}

async function signOut() {
  stopCamera();
  try { await api('/api/logout', requestOptions('POST', {})); } catch (error) { console.warn(error); }
  currentUser = null;
  records = [];
  employees = [];
  setAuthMode(false);
  $('#loginError').textContent = '';
}

function attachEvents() {
  $('#loginForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const submitButton = event.submitter || form.querySelector('button[type="submit"]');
    $('#loginError').textContent = '';
    const values = Object.fromEntries(new FormData(form).entries());
    await withFormBusy(form, submitButton, 'Signing in…', async () => {
      try {
        await api('/api/login', requestOptions('POST', { ...values, role: loginRole }));
        await openWorkspace();
      } catch (error) {
        $('#loginError').textContent = error.message;
      }
    });
  });
  $$('.auth-role-button').forEach((button) => button.addEventListener('click', () => setLoginRole(button.dataset.loginRole)));
  $('#forgotPasswordButton').addEventListener('click', () => {
    $('#loginForm').hidden = true;
    $('#forgotPasswordForm').hidden = false;
    $('#authTitle').textContent = 'Reset employee password';
    $('#authDescription').textContent = 'Request a code from your administrator, then use it to set a new password.';
    $('#resetError').textContent = '';
    $('#resetRequestMessage').textContent = '';
    $('#resetCodeFields').hidden = true;
  });
  $('#backToLoginButton').addEventListener('click', () => {
    $('#forgotPasswordForm').hidden = true;
    $('#loginForm').hidden = false;
    setLoginRole('employee');
  });
  $('#sendResetCodeButton').addEventListener('click', async () => {
    const employeeId = $('#resetEmployeeId').value.trim();
    $('#resetError').textContent = '';
    $('#resetRequestMessage').textContent = '';
    if (!employeeId) {
      $('#resetError').textContent = 'Enter your employee ID.';
      return;
    }
    await withFormBusy($('#forgotPasswordForm'), $('#sendResetCodeButton'), 'Sending…', async () => {
      try {
        const result = await api('/api/password-reset/request', requestOptions('POST', { employeeId }));
        $('#resetRequestMessage').textContent = result.message;
        $('#resetCodeFields').hidden = false;
        $('#resetCode').required = true;
        $('#resetNewPassword').required = true;
      } catch (error) {
        $('#resetError').textContent = error.message;
      }
    });
  });
  $('#forgotPasswordForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const submitButton = event.submitter || form.querySelector('button[type="submit"]');
    $('#resetError').textContent = '';
    const employeeId = $('#resetEmployeeId').value.trim();
    await withFormBusy(form, submitButton, 'Changing password…', async () => {
      try {
        const result = await api('/api/password-reset/complete', requestOptions('POST', {
          employeeId,
          code: $('#resetCode').value.trim(),
          password: $('#resetNewPassword').value,
        }));
        form.reset();
        $('#resetCodeFields').hidden = true;
        form.hidden = true;
        $('#loginForm').hidden = false;
        $('#authTitle').textContent = 'Sign in';
        $('#authDescription').textContent = 'Employees sign in with their employee ID. Admins sign in with their username or email.';
        $('#loginId').value = employeeId;
        $('#loginError').textContent = result.message;
      } catch (error) {
        $('#resetError').textContent = error.message;
      }
    });
  });
  $('#setupForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const submitButton = event.submitter || form.querySelector('button[type="submit"]');
    $('#setupError').textContent = '';
    const values = Object.fromEntries(new FormData(form).entries());
    await withFormBusy(form, submitButton, 'Creating account…', async () => {
      try {
        await api('/api/setup', requestOptions('POST', values));
        await openWorkspace();
      } catch (error) {
        $('#setupError').textContent = error.message;
      }
    });
  });

  $$('.nav-button').forEach((button) => button.addEventListener('click', () => setPage(button.dataset.page)));
  $$('[data-open-page]').forEach((button) => button.addEventListener('click', () => setPage(button.dataset.openPage)));
  $('#checkInButton').addEventListener('click', () => beginCameraAction('check-in'));
  $('#checkOutButton').addEventListener('click', () => beginCameraAction('check-out'));
  $('#takePhotoButton').addEventListener('click', takeLivePhoto);
  $('#retakeButton').addEventListener('click', reopenCamera);
  $('#cameraDialog').addEventListener('close', resetCameraDialog);
  cameraVideo.addEventListener('loadedmetadata', updateTakePhotoAvailability);
  $('#formDialog').addEventListener('close', () => { $('#formDialogContent').onsubmit = null; });
  $('#signOutButton').addEventListener('click', signOut);
  $('#addEmployeeButton').addEventListener('click', addEmployee);
  $('#addHolidayButton').addEventListener('click', addHoliday);
  $('#refreshResetRequestsButton').addEventListener('click', refreshPasswordResetRequests);
  $('#searchInput').addEventListener('input', renderTodayTable);
  $('#statusFilter').addEventListener('change', renderTodayTable);
  $('#allSearchInput').addEventListener('input', renderAllRecords);
  $('#recordFromDate').addEventListener('change', renderAllRecords);
  $('#recordToDate').addEventListener('change', renderAllRecords);
  $('#clearRecordFilters').addEventListener('click', () => {
    $('#allSearchInput').value = '';
    $('#recordFromDate').value = '';
    $('#recordToDate').value = '';
    renderAllRecords();
  });
  $('#previousMonth').addEventListener('click', () => { calendarMonth.setMonth(calendarMonth.getMonth() - 1); renderCalendar(); });
  $('#nextMonth').addEventListener('click', () => { calendarMonth.setMonth(calendarMonth.getMonth() + 1); renderCalendar(); });
  $('#exportButton').addEventListener('click', exportCsv);
  $('#exportAllButton').addEventListener('click', exportCsv);
  $('#menuButton').addEventListener('click', () => {
    setSidebarOpen(!$('#sidebar').classList.contains('open'));
  });
  $('#sidebarBackdrop').addEventListener('click', () => {
    setSidebarOpen(false);
    $('#menuButton').focus();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !$('#sidebar').classList.contains('open')) return;
    setSidebarOpen(false);
    $('#menuButton').focus();
  });
}

attachEvents();
bootstrap();
window.setInterval(() => {
  updateDateLabels();
  if (currentUser?.role === 'admin') refreshPasswordResetRequests();
  if (currentUser?.role === 'employee') api('/api/me').catch(() => {});
}, 30_000);
