/* Daymark browser app. Authentication, records, and geofence decisions live on the server. */

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const profilePictureCropControllers = new WeakMap();
const cameraDialog = $('#cameraDialog');
const cameraVideo = $('#cameraVideo');
const capturedImage = $('#capturedImage');
const cameraPlaceholder = $('#cameraPlaceholder');
const CHECKOUT_MINIMUM_DELAY_MS = 10 * 60 * 1000;
const INSTALL_BENEFIT_STAYS_SIGNED_IN = false;
const INSTALL_ALREADY_INSTALLED_KEY = 'yitran-erp-install-installed-at';
const INSTALL_ALREADY_INSTALLED_PERIOD = 30 * 24 * 60 * 60 * 1000;
const LEGACY_INSTALL_DISMISSAL_KEY = 'yitran-install-dismissal';
const ATTENDANCE_PRIVACY_KEY = 'yitran-attendance-privacy-explained';
const FIELD_ACTIVITY_SHORT_LABELS = Object.freeze({
  consumer_survey: 'Consumer survey',
  nic_installation: 'NIC installation',
  dcu_installation: 'DCU installation',
  equipment_maintenance: 'Maintenance and repair',
  other: 'Other activity',
});

let currentUser = null;
let loginRole = 'employee';
let passwordResetMode = 'employee';
let employees = [];
let selectedRosterFile = null;
let employeeImportPreviewValid = false;
let records = [];
let selectedAttendanceRecords = new Set();
let attendanceSelectedDate = '';
let attendanceTodayKey = '';
let attendanceRangeMode = false;
let attendanceStatusFilter = 'all';
let attendanceVisibleLimit = 25;
let lastScrolledAttendanceDate = '';
let selectedEmployees = new Set();
let selectedReviewItems = new Set();
let holidays = [];
let passwordResetRequests = [];
let locations = [];
let workspaceRevision = null;
let notificationRevision = null;
let workspaceRefreshPromise = null;
let checkingWorkspaceUpdates = false;
let pendingReviewCount = 0;
let pendingFieldAttendance = [];
let recentAuditEntries = [];
let cameraStream = null;
let cameraAction = null;
let pendingPhoto = '';
let attendanceSubmitting = false;
let cameraLocationPromise = null;
let cameraLocationReady = false;
let cameraLocationError = '';
let cameraDeviceError = '';
let geolocationPermissionStatus = null;
let geolocationPermissionChangeHandler = null;
let geolocationPermissionQueryVersion = 0;
let attendancePrivacyExplainedInSession = false;
let pendingAttendanceActionAfterPrivacy = null;
let pendingFieldSubmission = null;
let fieldAttendanceSending = false;
let reviewTarget = null;
let reviewDecision = null;
let reviewSending = false;
let locationsMap = null;
let locationCircleLayer = null;
let locationPreviewMarker = null;
let locationPreviewCircle = null;
let editingLocationId = null;
let originalLocationValues = null;
let reviewMaps = [];
let calendarMonth = new Date();
let toastTimeout = null;
let passwordReminderShownKey = '';
let leafletPromise = null;
let serverRetryTimer = null;
let deferredInstallPrompt = null;
let freshSignInPending = false;
let freshNotificationDeliveryPending = false;
let installPromptWaitTimer = null;
let installPromptWaitResolve = null;
let postLoginDialogQueueRunning = false;
let notificationItems = [];
let notificationUnreadCount = 0;
let notificationLoadError = '';
let notificationLoading = false;
let announcementItems = [];
let announcementStatusTab = 'active';
let editingAnnouncementId = null;
let selectedAnnouncementFile = null;
let removeAnnouncementAttachment = false;
let initialAnnouncementExpiryDate = '';
let employeeDetailsData = null;
let documentPreviewObjectUrl = null;
let documentPreviewUploadAction = null;
let documentPreviewIsUploading = false;
let profileDeadlineOffsetMs = 0;
let profileDeadlineTimer = null;
let profileDeadlineMilestones = new Set();
let employeeDetailsSheetWasOpen = false;
let employeeDetailsAdminData = null;
let employeeDetailsAdminRecord = null;
let employeeDetailsAdminEmployeeId = '';
let employeeDetailsAdminFilter = 'all';
let employeeDetailsAdminTab = 'details';
let selectedProfileReminderIds = new Set();
let employeeDetailsPhotoEditId = '';

function loadLeaflet() {
  if (typeof window.L !== 'undefined') return Promise.resolve(window.L);
  if (leafletPromise) return leafletPromise;
  leafletPromise = new Promise((resolve, reject) => {
    const container = $('.map-container');
    if (container) container.classList.add('map-loading');
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '{{assets/leaflet/leaflet.css}}';
    document.head.append(link);
    const script = document.createElement('script');
    script.src = '{{assets/leaflet/leaflet.js}}';
    script.async = true;
    script.onload = () => resolve(window.L);
    script.onerror = () => {
      leafletPromise = null;
      if (container) {
        container.classList.remove('map-loading');
        container.textContent = 'The map could not be loaded. You can enter coordinates manually.';
      }
      reject(new Error('The map could not be loaded. You can enter coordinates manually.'));
    };
    document.head.append(script);
  });
  return leafletPromise;
}
let showPastHolidays = false;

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
  if (payload.serverNow) {
    const serverTime = Date.parse(payload.serverNow);
    if (Number.isFinite(serverTime)) profileDeadlineOffsetMs = serverTime - Date.now();
    updateProfileDeadlineCountdown();
  }
  if (!response.ok) {
    const nearest = payload.nearestLocation
      ? ` Nearest site: ${payload.nearestLocation.name}, ${payload.nearestLocation.distanceMeters} m away.`
      : '';
    const message = `${payload.error || 'The request could not be completed.'}${nearest}`;
    if (response.status === 401 && currentUser && path !== '/api/logout') {
      stopCamera();
      destroyLocationsMap();
      destroyReviewMaps();
      if ($('#fieldAttendanceDialog').open) $('#fieldAttendanceDialog').close();
      if ($('#reviewDialog').open) $('#reviewDialog').close();
      if ($('#employeeDetailsSheet').open) $('#employeeDetailsSheet').close();
      if ($('#employeeDetailsPromptDialog').open) $('#employeeDetailsPromptDialog').close();
      currentUser = null;
      employeeDetailsData = null;
      employeeDetailsAdminData = null;
      employeeDetailsAdminRecord = null;
      employeeDetailsAdminEmployeeId = '';
      $('#profileCompletionDetail').replaceChildren();
      profileDeadlineMilestones.clear();
      if (profileDeadlineTimer) window.clearInterval(profileDeadlineTimer);
      profileDeadlineTimer = null;
      $('#employeeDetailsForm').reset();
      $('#employeeDetailsError').textContent = '';
      updateInstallExperience();
      window.YitranBirthdays?.reset();
      renderProfile();
      records = [];
      employees = [];
      holidays = [];
      passwordResetRequests = [];
      locations = [];
      selectedAttendanceRecords.clear();
      selectedEmployees.clear();
      selectedReviewItems.clear();
      workspaceRevision = null;
      pendingFieldAttendance = [];
      recentAuditEntries = [];
      pendingFieldSubmission = null;
      pendingPhoto = '';
      clearEmployeeImport();
      $('#loginForm').reset();
      updatePendingBadge(0);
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

function submitFormWithEnter(event) {
  if (event.key !== 'Enter' || event.defaultPrevented || event.isComposing || event.altKey || event.metaKey) return;
  const target = event.target;
  const isMultiline = target instanceof HTMLTextAreaElement;
  if (isMultiline) {
    if (!event.ctrlKey) return;
  } else if (!(target instanceof HTMLInputElement)
    || ['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'color', 'range'].includes(target.type)
    || event.ctrlKey) {
    return;
  }
  const form = target.form;
  if (!form) return;
  const submitter = [...form.querySelectorAll('button[type="submit"], input[type="submit"]')]
    .find((button) => !button.disabled && !button.hidden && button.getClientRects().length > 0);
  event.preventDefault();
  if (submitter) form.requestSubmit(submitter);
  else form.requestSubmit();
}

async function withFormBusy(form, button, busyText, action) {
  if (form.dataset.busy === 'true') return;
  const buttons = [...form.querySelectorAll('button')];
  const originalDisabled = buttons.map((item) => item.disabled);
  const originalText = button.textContent;
  const hasSelectedFile = [...form.querySelectorAll('input[type="file"]')]
    .some((input) => input.files?.length);
  const activeText = hasSelectedFile ? 'Uploading…' : busyText;
  form.dataset.busy = 'true';
  form.setAttribute('aria-busy', 'true');
  buttons.forEach((item) => { item.disabled = true; });
  button.textContent = activeText;
  setUploadBusy(button, true);
  try {
    return await action();
  } finally {
    buttons.forEach((item, index) => { item.disabled = originalDisabled[index]; });
    button.textContent = originalText;
    setUploadBusy(button, false);
    form.removeAttribute('aria-busy');
    delete form.dataset.busy;
  }
}

function setUploadBusy(button, busy) {
  if (!button) return;
  button.classList.toggle('is-loading', busy);
  if (busy) button.setAttribute('aria-busy', 'true');
  else button.removeAttribute('aria-busy');
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function capitalizeFirstLetter(value) {
  const firstCharacter = Array.from(value)[0] || '';
  return firstCharacter.toLocaleUpperCase('en-IN') + value.slice(firstCharacter.length);
}

function employeeFirstName(name) {
  const firstName = name.trim().replace(/\s+/g, ' ').split(' ')[0] || '';
  return capitalizeFirstLetter(firstName);
}

function punchState(punch) {
  const mode = punch?.mode === 'field' ? 'field' : 'office';
  const reviewStatus = ['pending', 'approved', 'rejected'].includes(punch?.reviewStatus)
    ? punch.reviewStatus
    : 'verified';
  return { mode, reviewStatus, review: punch?.review || null };
}

function punchStatusText(punch) {
  const state = punchState(punch);
  const review = state.reviewStatus[0].toUpperCase() + state.reviewStatus.slice(1);
  const mode = state.mode === 'field' ? 'Field' : 'Office';
  return `${mode} / ${review}`;
}

function statusChipHtml(status, label = status[0].toUpperCase() + status.slice(1)) {
  const classStatus = status === 'verified' ? 'office' : status;
  return `<span class="attendance-chip status-${escapeHtml(classStatus)}">${escapeHtml(label)}</span>`;
}

function dayReviewStatus(record) {
  const statuses = [record.checkIn, record.checkOut].filter(Boolean).map((punch) => punchState(punch).reviewStatus);
  if (statuses.includes('pending')) return 'pending';
  if (statuses.includes('rejected')) return 'rejected';
  if (statuses.includes('approved')) return 'approved';
  return 'verified';
}

function dayStatusHtml(record) {
  const status = dayReviewStatus(record);
  return statusChipHtml(status, status[0].toUpperCase() + status.slice(1));
}

function punchSite(punch) {
  const state = punchState(punch);
  if (state.mode === 'field') {
    return punch.nearestLocationName ? `Field (near ${punch.nearestLocationName})` : 'Field attendance';
  }
  return punch.locationName || '';
}

function employeeReviewNote(punch) {
  if (currentUser?.role !== 'employee') return '';
  const state = punchState(punch);
  if (state.reviewStatus === 'pending') {
    const reason = punch.reviewReason ? `: ${escapeHtml(punch.reviewReason)}` : '';
    return `<small class="employee-review-note">Pending administrator review${reason}</small>`;
  }
  if (state.reviewStatus === 'rejected' && state.review?.comment) {
    return `<small class="employee-review-note rejected-note">Administrator comment: ${escapeHtml(state.review.comment)}</small>`;
  }
  return '';
}

function punchCellHtml(punch) {
  if (!punch) return '—';
  const state = punchState(punch);
  const fieldActivityLabel = state.mode === 'field' ? fieldActivityShortLabel(punch) : '';
  const fieldActivity = fieldActivityLabel
    ? `<small class="attendance-site">Field activity: ${escapeHtml(fieldActivityLabel)}</small>`
    : '';
  const fieldActivityDetails = state.mode === 'field' && punch.fieldActivity === 'other' && punch.fieldReason
    ? `<small class="attendance-site">Activity details: ${escapeHtml(punch.fieldReason)}</small>`
    : '';
  return `<div class="attendance-cell">
    <span>${escapeHtml(punch.time || '—')}</span>
    ${statusChipHtml(state.reviewStatus === 'verified' ? 'office' : state.reviewStatus, punchStatusText(punch))}
    <small class="attendance-site">${escapeHtml(punchSite(punch))}</small>
    ${fieldActivity}${fieldActivityDetails}
    ${employeeReviewNote(punch)}
  </div>`;
}

function setEmployeeLocationStatus(state) {
  const status = $('#locationStatus');
  const messages = {
    office: "You're at the office",
    outside: "You're outside the office. You can still sign in; it will go for review.",
    denied: 'Turn on location to sign in.',
    prompt: "We'll ask for your location when you sign in.",
    'granted-unknown': "Location access is on. We'll verify your location when you sign in.",
  };
  status.classList.remove('location-status-office', 'location-status-outside', 'location-status-neutral', 'location-status-warning');
  status.classList.add(state === 'office' ? 'location-status-office'
    : state === 'outside' ? 'location-status-outside'
      : state === 'denied' ? 'location-status-warning' : 'location-status-neutral');
  $('#locationStatusCopy').textContent = messages[state] || messages.prompt;
  const helpButton = $('#locationStatusHelp');
  const helpHint = $('#locationStatusHint');
  helpButton.hidden = state !== 'denied';
  helpButton.setAttribute('aria-expanded', 'false');
  helpHint.hidden = true;
}

function currentEmployeeGeofenceState() {
  const record = employeeRecord();
  const lastPunch = record?.checkOut || record?.checkIn;
  if (lastPunch?.mode === 'office') return 'office';
  if (lastPunch?.mode === 'field') return 'outside';
  return 'granted-unknown';
}

function clearGeolocationPermissionListener() {
  geolocationPermissionQueryVersion += 1;
  if (geolocationPermissionStatus && geolocationPermissionChangeHandler) {
    if (typeof geolocationPermissionStatus.removeEventListener === 'function') {
      geolocationPermissionStatus.removeEventListener('change', geolocationPermissionChangeHandler);
    } else if (geolocationPermissionStatus.onchange === geolocationPermissionChangeHandler) {
      geolocationPermissionStatus.onchange = null;
    }
  }
  geolocationPermissionStatus = null;
  geolocationPermissionChangeHandler = null;
}

async function refreshEmployeeLocationPermission() {
  clearGeolocationPermissionListener();
  const employee = currentUser;
  const queryVersion = geolocationPermissionQueryVersion;
  if (employee?.role !== 'employee') return;
  if (typeof navigator.permissions?.query !== 'function') {
    setEmployeeLocationStatus('prompt');
    return;
  }

  try {
    const permission = await navigator.permissions.query({ name: 'geolocation' });
    if (queryVersion !== geolocationPermissionQueryVersion || currentUser !== employee) return;
    const applyPermissionState = () => {
      if (queryVersion !== geolocationPermissionQueryVersion || currentUser !== employee) return;
      if (permission.state === 'denied') setEmployeeLocationStatus('denied');
      else if (permission.state === 'granted') setEmployeeLocationStatus(currentEmployeeGeofenceState());
      else setEmployeeLocationStatus('prompt');
    };
    geolocationPermissionStatus = permission;
    geolocationPermissionChangeHandler = applyPermissionState;
    if (typeof permission.addEventListener === 'function') {
      permission.addEventListener('change', applyPermissionState);
    } else {
      permission.onchange = applyPermissionState;
    }
    applyPermissionState();
  } catch {
    if (queryVersion === geolocationPermissionQueryVersion && currentUser === employee) {
      setEmployeeLocationStatus('prompt');
    }
  }
}

function updatePendingBadge(count = pendingReviewCount) {
  pendingReviewCount = count;
  const badge = $('#pendingReviewBadge');
  badge.textContent = String(count);
  badge.hidden = count < 1;
}

function syncThemeControl() {
  const isDark = document.documentElement.dataset.theme === 'dark';
  const button = $('#themeToggleButton');
  $$('.yitran-logo, .sidebar-yitran-logo').forEach((image) => {
    const source = image.dataset[isDark ? 'darkSrc' : 'lightSrc'];
    if (source && image.getAttribute('src') !== source) image.src = source;
  });
  button.querySelector('use').setAttribute('href', isDark ? '#i-sun' : '#i-moon');
  button.setAttribute('aria-label', `Switch to ${isDark ? 'light' : 'dark'} theme`);
  button.title = `Switch to ${isDark ? 'light' : 'dark'} theme`;
}

function setTheme(theme) {
  const nextTheme = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = nextTheme;
  $('meta[name="theme-color"]').content = nextTheme === 'dark' ? '#0a1422' : '#eef4f9';
  syncThemeControl();
  try {
    window.localStorage.setItem('yitran-theme', nextTheme);
  } catch (error) {
    console.warn('Theme changed, but the preference could not be saved.', error);
    showToast('Theme changed, but this browser could not save your preference.');
  }
}

function toggleTheme() {
  const nextTheme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  const button = $('#themeToggleButton');
  button.classList.add('theme-icon-turn');
  window.setTimeout(() => button.classList.remove('theme-icon-turn'), 520);
  setTheme(nextTheme);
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
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', weekday: 'short' }).format(date);
  return weekday === 'Sun' || holidays.some((holiday) => holiday.date === dateString);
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

function isPwaInstalled() {
  return navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
}

function isIosDevice() {
  return /iPhone|iPad|iPod/i.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function isInAppBrowser() {
  return /FBAN|FBAV|Instagram|Line\/|MicroMessenger|Twitter|Snapchat|LinkedInApp|TikTok|; wv\)/i
    .test(navigator.userAgent);
}

function isChromiumInstallBrowser() {
  return /Chrome|Chromium|SamsungBrowser|Edg|OPR/i.test(navigator.userAgent);
}

function isInstructionInstallBrowser() {
  return isIosDevice() || isInAppBrowser() || !isChromiumInstallBrowser();
}

function hasRecentInstallConfirmation() {
  try {
    const confirmedAt = Number(window.localStorage.getItem(INSTALL_ALREADY_INSTALLED_KEY));
    const age = Date.now() - confirmedAt;
    return Number.isFinite(confirmedAt) && confirmedAt > 0 && age >= 0
      && age < INSTALL_ALREADY_INSTALLED_PERIOD;
  } catch (error) {
    console.warn('Could not read the install confirmation preference.', error);
    return false;
  }
}

function installInstructions() {
  if (isInAppBrowser()) return 'Open this page in Chrome or Safari to install Yitran ERP.';
  if (isIosDevice()) return '';
  if (!deferredInstallPrompt) return 'Open your browser menu and choose Install app or Add to Home Screen.';
  return '';
}

function updateInstallExperience() {
  const installed = isPwaInstalled();
  const signedIn = Boolean(currentUser) && $('#authScreen').hidden;
  const ios = isIosDevice() && !isInAppBrowser();
  const canPrompt = Boolean(deferredInstallPrompt) && !ios && !isInAppBrowser();
  const instructions = installInstructions();
  $('#installAppPanel').hidden = !signedIn || installed;
  $('#installSheetInstructions').textContent = instructions;
  $('#installSheetInstructions').hidden = !instructions;
  $('#installSheetIosSteps').hidden = !ios;
  $('#installSheetIosSignIn').hidden = !ios;
  $('#installSheetStaysSignedIn').hidden = !INSTALL_BENEFIT_STAYS_SIGNED_IN;
  $('#installAlreadyInstalled').hidden = !isInstructionInstallBrowser();
  $('#installSheetAction').hidden = !canPrompt;
  $('#dismissInstallPrompt').textContent = 'Not now';
  if ((!signedIn || installed) && $('#installInstructionsSheet').open) {
    $('#installInstructionsSheet').close();
  }
}

function clearFreshSignIn() {
  freshSignInPending = false;
  freshNotificationDeliveryPending = false;
  if (installPromptWaitTimer) window.clearTimeout(installPromptWaitTimer);
  installPromptWaitTimer = null;
  if (installPromptWaitResolve) {
    installPromptWaitResolve();
    installPromptWaitResolve = null;
  }
}

function maybeShowFreshInstallDialog() {
  if (freshSignInPending && !currentUser?.mustChangePassword && !postLoginDialogQueueRunning) {
    void runPostLoginDialogQueue();
  }
}

function dismissInstallAsAlreadyInstalled() {
  try {
    window.localStorage.setItem(INSTALL_ALREADY_INSTALLED_KEY, String(Date.now()));
  } catch (error) {
    console.warn('Could not save the install confirmation preference.', error);
  }
  $('#installInstructionsSheet').close();
}

function removeLegacyInstallDismissal() {
  try {
    window.localStorage.removeItem(LEGACY_INSTALL_DISMISSAL_KEY);
  } catch (error) {
    console.warn('Could not remove the old install reminder preference.', error);
  }
}

function closeInstallDialog() {
  const dialog = $('#installInstructionsSheet');
  if (dialog.open) dialog.close();
}

async function triggerInstallPrompt() {
  if (!deferredInstallPrompt) return;
  const promptEvent = deferredInstallPrompt;
  deferredInstallPrompt = null;
  try {
    await promptEvent.prompt();
    const choice = await promptEvent.userChoice;
    closeInstallDialog();
    if (choice?.outcome === 'dismissed') {
      showToast('Yitran ERP installation was cancelled. You can try again from your browser menu.');
    }
  } catch (error) {
    console.warn('The browser install prompt could not be opened.', error);
    closeInstallDialog();
    showToast('The install prompt could not be opened. Use your browser menu to install Yitran ERP.');
  }
  updateInstallExperience();
}

function attachInstallEvents() {
  removeLegacyInstallDismissal();
  $('#installInstructionsSheet').addEventListener('cancel', (event) => {
    event.preventDefault();
    closeInstallDialog();
  });
  $('#installInstructionsSheet').addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    closeInstallDialog();
  });
  $('#formDialog').addEventListener('close', () => window.setTimeout(maybeShowFreshInstallDialog, 0));
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredInstallPrompt = event;
    updateInstallExperience();
    maybeShowFreshInstallDialog();
  });
  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    closeInstallDialog();
    updateInstallExperience();
    showToast('Yitran ERP is installed. Open it from your home screen.');
  });
  $('#installSheetAction').addEventListener('click', triggerInstallPrompt);
  $('#dismissInstallPrompt').addEventListener('click', closeInstallDialog);
  $('#installAlreadyInstalled').addEventListener('click', dismissInstallAsAlreadyInstalled);
  $('#installAppRow').addEventListener('click', () => {
    if (!currentUser || isPwaInstalled()) return;
    updateInstallExperience();
    $('#installInstructionsSheet').showModal();
  });
}

function registerServiceWorkerAfterRender() {
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    const register = () => navigator.serviceWorker.register('/sw.js', { scope: '/' })
      .catch((error) => console.warn('Yitran offline support could not be registered.', error));
    if (window.requestIdleCallback) window.requestIdleCallback(register, { timeout: 2000 });
    else register();
  }, { once: true });
}

function setAuthMode(needsSetup) {
  $('#authScreen').hidden = false;
  $('#appRoot').hidden = true;
  $('#setupForm').hidden = !needsSetup;
  $('#loginForm').hidden = needsSetup;
  $('#loginRoleSwitch').hidden = needsSetup;
  $('#forgotPasswordForm').hidden = true;
  $('#forgotPasswordButton').hidden = needsSetup;
  $('#authTitle').textContent = needsSetup ? 'Create your administrator account' : 'Employee sign in';
  $('#authDescription').textContent = needsSetup
    ? 'Set up administrator access to manage employees, attendance, and holidays.'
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
  $('#loginId').placeholder = admin ? 'Enter your administrator username or email' : 'Enter your employee ID';
  $('#authTitle').textContent = admin ? 'Administrator sign in' : 'Employee sign in';
  $('#authDescription').textContent = admin
    ? 'Sign in to manage employee accounts, attendance, and workspace settings.'
    : 'Sign in with your employee ID and password to record attendance.';
  $('#forgotPasswordButton').hidden = false;
  $('#forgotPasswordButton').textContent = admin
    ? 'Forgot administrator password?'
    : 'Forgot your password?';
  setLoginPasswordVisibility(false);
  loadRememberedLogin(role);
}

function rememberedLoginKey(role) {
  return `yitran-remembered-login-${role}`;
}

function loadRememberedLogin(role) {
  const checkbox = $('#rememberLogin');
  if (!checkbox) return;
  try {
    const saved = JSON.parse(window.localStorage.getItem(rememberedLoginKey(role)) || 'null');
    checkbox.checked = Boolean(saved?.username);
    $('#loginId').value = saved?.username || '';
    if (saved?.password !== undefined) {
      window.localStorage.setItem(rememberedLoginKey(role), JSON.stringify({ username: saved.username }));
    }
  } catch (error) {
    checkbox.checked = false;
  }
}

function saveRememberedLogin(role, username, remember) {
  try {
    const key = rememberedLoginKey(role);
    if (remember) {
      window.localStorage.setItem(key, JSON.stringify({ username }));
    } else {
      window.localStorage.removeItem(key);
    }
  } catch (error) {
    showToast('Your browser could not save the remembered sign-in details.');
  }
}

function setLoginPasswordVisibility(visible) {
  const password = $('#loginPassword');
  const button = $('#toggleLoginPassword');
  if (!password || !button) return;
  password.type = visible ? 'text' : 'password';
  button.setAttribute('aria-label', visible ? 'Hide password' : 'Show password');
  button.setAttribute('title', visible ? 'Hide password' : 'Show password');
  button.setAttribute('aria-pressed', String(visible));
  button.querySelector('use').setAttribute('href', visible ? '#i-eye-off' : '#i-eye');
}

function loginErrorMessage(error) {
  const code = error?.payload?.code;
  if (code === 'LOGIN_FIELDS_REQUIRED') {
    return loginRole === 'admin'
      ? 'Enter both your administrator username or email and password.'
      : 'Enter both your employee ID and password.';
  }
  if (code === 'LOGIN_ID_NOT_FOUND') return error.message;
  if (code === 'LOGIN_PASSWORD_INVALID') return error.message;
  if (code === 'ROLE_MISMATCH') return error.message;
  if (code === 'ACCOUNT_INACTIVE') return error.message;
  if (code === 'SESSION_EXPIRED') return 'Your sign-in session has ended. Please sign in again to continue.';
  if (error?.status === 401) return 'We could not verify your sign-in details. Please check them and try again.';
  if (error?.status === 403) return 'You do not have permission for this sign-in. Please use the correct account type or contact the administrator.';
  return error?.message || 'Sign-in could not be completed. Please try again or contact the administrator.';
}

function hideBootScreen() {
  const screen = $('#bootScreen');
  if (!screen || screen.hidden || screen.dataset.hiding === 'true') return;
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const minimumVisibleMs = reducedMotion ? 0 : 380;
  const fadeDurationMs = reducedMotion ? 0 : 220;
  const startedAt = Number(window.__yitranBootStartedAt) || window.performance.now();
  screen.dataset.hiding = 'true';
  const hide = () => {
    if (fadeDurationMs === 0) {
      screen.hidden = true;
      return;
    }
    screen.classList.add('boot-screen-leaving');
    window.setTimeout(() => {
      screen.hidden = true;
      screen.classList.remove('boot-screen-leaving');
    }, fadeDurationMs);
  };
  window.setTimeout(hide, Math.max(0, minimumVisibleMs - (window.performance.now() - startedAt)));
}

function showSignedOut() {
  clearGeolocationPermissionListener();
  $('#serverUnavailable').hidden = true;
  $('#appRoot').hidden = true;
  $('#appSkeleton').hidden = true;
  $('#bootScreen').hidden = true;
  setAuthMode(false);
}

function showServerUnavailable() {
  $('#serverUnavailable').hidden = false;
  $('#authScreen').hidden = true;
  $('#appRoot').hidden = true;
  $('#appSkeleton').hidden = true;
  $('#bootScreen').hidden = true;
  if (serverRetryTimer) window.clearTimeout(serverRetryTimer);
  serverRetryTimer = window.setTimeout(() => window.location.reload(), 30000);
}

async function bootstrap() {
  if (location.protocol === 'file:') {
    $('#authTitle').textContent = 'Start the attendance service';
    $('#authDescription').textContent = 'Open Yitran ERP through its local server. In VS Code, run “Yitran ERP” or start start.bat, then visit http://localhost:3000.';
    $('#loginForm').hidden = true;
    $('#setupForm').hidden = true;
    $('#bootScreen').hidden = true;
    return;
  }
  if (window.__yitranBootHint) {
    try {
      const result = await (window.__yitranBootstrapPromise || api('/api/bootstrap'));
      if (result?.ok === false || result?.status === 401) throw Object.assign(new Error('Session expired.'), { status: 401 });
      const data = result.payload || result;
      applyWorkspaceData(data);
      if (data.user?.mustChangePassword) {
        $('#appSkeleton').hidden = true;
        $('#appRoot').hidden = true;
        $('#authScreen').hidden = true;
        hideBootScreen();
        await showPasswordReminderIfDue(true);
        return;
      }
      await openWorkspaceShell();
      return;
    } catch (error) {
      try { window.localStorage.removeItem('yitran-session-hint'); } catch (_) {}
      $('#appSkeleton').hidden = true;
      $('#bootScreen').hidden = true;
      if (error.status === 401) {
        showSignedOut();
        return;
      }
      showServerUnavailable();
      return;
    }
  }
  try {
    const configResult = await (window.__yitranConfigPromise || api('/api/config'));
    const config = configResult.payload || configResult;
    setAuthMode(config.setupRequired);
    hideBootScreen();
  } catch (error) {
    $('#bootScreen').hidden = true;
    showServerUnavailable();
  }
}

function applyWorkspaceData(data) {
  currentUser = data.user;
  employees = data.employees || [];
  records = data.records || [];
  holidays = data.holidays || [];
  passwordResetRequests = data.passwordResetRequests || [];
  locations = data.locations || [];
  workspaceRevision = data.revision ?? workspaceRevision;
  selectedAttendanceRecords = new Set([...selectedAttendanceRecords].filter((id) => records.some((record) => record.id === id)));
  selectedEmployees = new Set([...selectedEmployees].filter((id) => employees.some((employee) => employee.id === id)));
  updatePendingBadge(data.pendingCount || 0);
}

async function openWorkspace() {
  const data = await api('/api/bootstrap');
  applyWorkspaceData(data);
  if (data.user?.mustChangePassword) {
    $('#appSkeleton').hidden = true;
    $('#appRoot').hidden = true;
    $('#authScreen').hidden = true;
    hideBootScreen();
    await showPasswordReminderIfDue(true);
    return;
  }
  await openWorkspaceShell();
}

async function openWorkspaceShell() {
  $('#authScreen').hidden = true;
  $('#appSkeleton').hidden = true;
  hideBootScreen();
  $('#appRoot').hidden = false;
  $('#accountName').textContent = currentUser.name;
  $('#accountRole').textContent = currentUser.role === 'admin' ? 'Administrator' : `Employee · ${currentUser.id}`;
  $('#accountAvatar').textContent = currentUser.role === 'admin' ? 'AD' : currentUser.name.split(/\s+/).map((part) => part[0]).join('').slice(0, 2).toUpperCase();

  const admin = currentUser.role === 'admin';
  attendanceTodayKey = dateKey();
  attendanceSelectedDate = attendanceTodayKey;
  attendanceRangeMode = false;
  attendanceStatusFilter = 'all';
  attendanceVisibleLimit = 25;
  lastScrolledAttendanceDate = '';
  selectedAttendanceRecords.clear();
  $('#searchInput').value = '';
  $('#statusFilter').value = 'all';
  $('#allSearchInput').value = '';
  $('#recordFromDate').value = '';
  $('#recordToDate').value = '';
  $('#attendanceDatePicker').max = attendanceTodayKey;
  $('#rangeToggleButton').setAttribute('aria-expanded', 'false');
  $$('.admin-only').forEach((element) => { element.hidden = !admin; });
  $$('.employee-only').forEach((element) => { element.hidden = admin; });
  $('#overview').classList.toggle('employee-view', !admin);
  $('#overviewDescription').hidden = !admin;
  $('.stats-grid').hidden = !admin;
  $('#todayTableTools').hidden = !admin;
  $('#emptyToday').textContent = admin
    ? 'No attendance has been recorded today.'
    : 'No attendance recorded yet today.';
  $('#todayRecordsTitle').textContent = admin ? 'Today’s attendance' : 'My attendance today';
  $('#allRecordsTitle').textContent = admin ? 'All attendance records' : 'My attendance history';
  $('#attendancePageDescription').textContent = admin
    ? 'Review check-in and check-out activity across your team.'
    : 'Review your own check-in and check-out times.';
  $('#overviewDescription').textContent = admin
    ? "Here's how the team is doing today."
    : 'Record your attendance and keep track of your workday.';
  $('#signedInEmployee').textContent = currentUser.name;
  setEmployeeLocationStatus('prompt');
  if (admin) clearGeolocationPermissionListener();
  else void refreshEmployeeLocationPermission();
  updateDateLabels();
  render();
  updateInstallExperience();
  setPage('overview');
  window.dispatchEvent(new CustomEvent('yitran:workspace-opened', {
    detail: {
      employeeId: currentUser.id,
      name: currentUser.name,
      role: currentUser.role,
      freshLogin: freshSignInPending,
    },
  }));
  // Birthday data is fetched separately so it never expands the bootstrap payload.
  window.YitranBirthdays?.onWorkspaceOpened(
    currentUser, api, renderNotificationPanel, freshSignInPending,
  );
  if (freshSignInPending) {
    void runPostLoginDialogQueue();
  } else {
    await showPasswordReminderIfDue(currentUser.passwordReminderDue);
    window.YitranBirthdays?.onWorkspaceReady();
    if (currentUser.role === 'employee') {
      void refreshNotifications({ silentError: true });
      void refreshEmployeeDetails({ quiet: true });
    }
  }
}

async function refreshWorkspaceData() {
  if (!currentUser) return;
  if (workspaceRefreshPromise) return workspaceRefreshPromise;
  const activePage = $('.page.active')?.id;
  workspaceRefreshPromise = (async () => {
    const data = await api('/api/bootstrap');
    applyWorkspaceData(data);
    updateDateLabels();
    render();
    if (currentUser?.role === 'employee') void refreshEmployeeDetails({ quiet: true });
    if (currentUser.role === 'admin' && activePage === 'locations') renderLocationsPage();
    if (currentUser.role === 'admin' && activePage === 'fieldReview') await refreshFieldReview();
  })();
  try {
    await workspaceRefreshPromise;
  } finally {
    workspaceRefreshPromise = null;
  }
}

async function checkWorkspaceForUpdates() {
  if (!currentUser || checkingWorkspaceUpdates) return;
  checkingWorkspaceUpdates = true;
  try {
    const data = await api('/api/updates');
    await showPasswordReminderIfDue(data.passwordReminderDue);
    const notificationRevisionChanged = data.notificationRevision !== notificationRevision;
    notificationRevision = data.notificationRevision;
    if (data.revision !== workspaceRevision) {
      await refreshWorkspaceData();
      if (currentUser?.role === 'employee') await refreshNotifications({ silentError: true });
    } else if (notificationRevisionChanged && currentUser?.role === 'employee') {
      await refreshNotifications({ silentError: true });
    } else if (notificationRevisionChanged && currentUser?.role === 'admin'
      && $('.page.active')?.id === 'announcements') await refreshAnnouncementAdminList();
  } catch (error) {
    if (error.status !== 401) showToast(error.message);
  } finally {
    checkingWorkspaceUpdates = false;
  }
}

function updateDateLabels() {
  const now = new Date();
  const today = dateKey(now);
  $('#currentDate').textContent = now.toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short',
  });
  $('#todayLabel').textContent = now.toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
  }).toUpperCase();
  if (currentUser) {
    const hour = Number(new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata', hour: 'numeric', hourCycle: 'h23',
    }).format(now));
    const greeting = hour >= 5 && hour < 12 ? 'Good morning'
      : hour >= 12 && hour < 17 ? 'Good afternoon' : 'Good evening';
    const firstName = currentUser.name.trim().split(/\s+/)[0] || currentUser.name;
    $('#overviewTitle').textContent = `${greeting}, ${firstName}`;
  }
  if (attendanceTodayKey && today !== attendanceTodayKey) {
    const previousToday = attendanceTodayKey;
    attendanceTodayKey = today;
    $('#attendanceDatePicker').max = today;
    $('#recordFromDate').max = today;
    $('#recordToDate').max = today;
    if (currentUser && (attendanceRangeMode || attendanceSelectedDate === previousToday)) {
      if (!attendanceRangeMode) {
        attendanceSelectedDate = today;
        attendanceVisibleLimit = 25;
        selectedAttendanceRecords.clear();
      }
      renderAllRecords();
    }
  }
}

function render() {
  const unsavedEmployeeDetails = employeeDetailsFormHasUnsavedChanges()
    ? profileFormValues()
    : null;
  renderAccount();
  renderStats();
  renderTodayTable();
  renderAllRecords();
  renderEmployeeTable();
  renderProfile();
  if (employeeDetailsData && currentUser?.role === 'employee') {
    renderEmployeeDetailsForm();
    if (unsavedEmployeeDetails) {
      restoreEmployeeDetailsFormValues(unsavedEmployeeDetails);
    }
  }
  renderCalendar();
  renderEvents();
  renderHolidayList();
  renderPasswordResetRequests();
  updateAttendanceControls();
}

function renderAccount() {
  if (!currentUser) return;
  $('#accountName').textContent = currentUser.name;
  $('#accountRole').textContent = currentUser.role === 'admin' ? 'Administrator' : `Employee · ${currentUser.id}`;
  setAvatarContent($('#accountAvatar'), currentUser);
}

function renderProfile() {
  const profile = currentUser?.role === 'employee' ? currentUser : {};
  const display = (value) => value || 'Not provided';
  setAvatarContent($('#profilePictureAvatar'), currentUser || {});
  $('#profileAdminName').textContent = currentUser?.role === 'admin' ? currentUser.name || '—' : '—';
  $('#profileAdminUsername').textContent = currentUser?.role === 'admin'
    ? currentUser.username || currentUser.id || '—'
    : '—';
  $('#profileAdminRole').textContent = currentUser?.role === 'admin' ? 'Administrator' : '—';
  $('#profileEmployeeId').textContent = profile.id || '—';
  $('#profileEmployeeName').textContent = profile.name || '—';
  $('#profileEmployeeDesignation').textContent = display(profile.designation);
  $('#profileEmployeeStatus').textContent = profile.employmentStatus
    || (profile.active === undefined ? '—' : profile.active ? 'Active' : 'Inactive');
  $('#profileEmployeeStatus').className = `account-status ${profile.employmentStatus === 'Resigned' ? 'resigned-account' : profile.employmentStatus === 'Terminated' ? 'terminated-account' : profile.active ? 'active-account' : 'inactive-account'}`;
  $('#profileEmployeeEndDate').textContent = profile.endDate ? `Last working day: ${displayDate(profile.endDate)}` : '—';
  $('#profileEmployeeTenure').textContent = employeeTenure(profile) || '—';
  $('#profileEmployeePhone').textContent = display(profile.phone);
  $('#profileEmployeeEmail').textContent = display(profile.email);
  $('#profileEmployeeEmergency').textContent = display([
    profile.emergencyContactRelation,
    profile.emergencyContactPhone,
  ].filter(Boolean).join(' · '));
  $('#profileEmployeeAddress').textContent = display(profile.address);
  if (!currentUser) window.YitranBirthdays?.reset();
}

function avatarInitials(name, role) {
  if (role === 'admin') return 'AD';
  return String(name || '').split(/\s+/).filter(Boolean).map((part) => part[0]).join('').slice(0, 2).toUpperCase() || '—';
}

function isProfilePictureDataUrl(value) {
  return typeof value === 'string' && value.length <= 140_000
    && /^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(value);
}

function setAvatarContent(element, person) {
  if (!element) return;
  element.replaceChildren();
  const picture = isProfilePictureDataUrl(person.profilePicture) ? person.profilePicture : '';
  if (!picture) {
    element.textContent = avatarInitials(person.name, person.role);
    return;
  }
  const image = document.createElement('img');
  image.src = picture;
  image.alt = '';
  image.className = 'avatar-image';
  image.addEventListener('error', () => {
    element.textContent = avatarInitials(person.name, person.role);
  }, { once: true });
  element.append(image);
}

function avatarMarkup(person, size = '') {
  const picture = isProfilePictureDataUrl(person.profilePicture) ? person.profilePicture : '';
  const content = picture
    ? `<img src="${escapeHtml(picture)}" alt="">`
    : `<span>${escapeHtml(avatarInitials(person.name, person.role))}</span>`;
  return `<span class="person-avatar${size ? ` ${size}` : ''}" aria-hidden="true">${content}</span>`;
}

function employeeIdentityMarkup(employeeId, name) {
  const person = employees.find((employee) => employee.id === employeeId)
    || (currentUser?.id === employeeId ? currentUser : { name });
  return `<span class="employee-identity">${avatarMarkup(person)}<span>${escapeHtml(name)}</span></span>`;
}

async function loadProfilePictureImage(file) {
  const acceptedTypes = ['image/jpeg', 'image/png'];
  if (!(file instanceof File) || !acceptedTypes.includes(file.type.toLowerCase())) {
    throw new Error('Choose a JPG, JPEG, or PNG image.');
  }
  if (file.size < 1 || file.size > 10 * 1024 * 1024) {
    throw new Error('Choose an image smaller than 10 MB.');
  }
  try {
    const source = await readProfilePictureSource(file);
    const image = new Image();
    image.src = source;
    await image.decode();
    const width = image.naturalWidth;
    const height = image.naturalHeight;
    if (!width || !height || width * height > 40_000_000) {
      throw new Error('The selected image dimensions are not supported.');
    }
    return image;
  } catch (error) {
    if (error instanceof Error && (error.message.startsWith('Choose ')
      || error.message.startsWith('The selected image'))) {
      throw error;
    }
    throw new Error('The selected image could not be opened.');
  }
}

function readProfilePictureSource(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener('load', () => {
      if (typeof reader.result !== 'string') {
        reject(new Error('The selected image could not be read.'));
        return;
      }
      resolve(reader.result);
    }, { once: true });
    reader.addEventListener('error', () => reject(new Error('The selected image could not be read.')), { once: true });
    reader.readAsDataURL(file);
  });
}

async function normalizeProfilePicture(file, cropController = null) {
  const image = cropController?.getImage(file) || await loadProfilePictureImage(file);
  const crop = cropController?.getCrop(file);
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('The selected image could not be processed.');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  if (crop) {
    context.drawImage(image, crop.x, crop.y, crop.width, crop.height);
  } else {
    const scale = 256 / Math.min(image.naturalWidth, image.naturalHeight);
    const width = image.naturalWidth * scale;
    const height = image.naturalHeight * scale;
    context.drawImage(image, (256 - width) / 2, (256 - height) / 2, width, height);
  }
  const picture = canvas.toDataURL('image/jpeg', 0.78);
  if (picture.length > 140_000) throw new Error('Choose a simpler or smaller image.');
  return picture;
}

function profilePictureCropMarkup(id) {
  const cropId = `${id}Crop`;
  return `<div class="profile-picture-crop-tools" id="${cropId}Tools" hidden>
    <canvas class="profile-picture-crop-canvas" id="${cropId}Canvas" width="256" height="256" tabindex="0" role="img" aria-label="Crop profile picture. Drag to reposition, or use arrow keys."></canvas>
    <div class="profile-picture-crop-controls"><label class="field-label" for="${cropId}Zoom">Zoom</label><input id="${cropId}Zoom" type="range" min="1" max="3" step="0.01" value="1" aria-label="Zoom profile picture"><button class="text-button" id="${cropId}Reset" type="button">Reset crop</button></div>
    <small class="muted">Drag the image to align it. Use the slider to zoom.</small>
  </div>`;
}

function setupProfilePictureCrop(input, preview, cropTools, errorMessage, person) {
  const canvas = cropTools.querySelector('.profile-picture-crop-canvas');
  const zoomInput = cropTools.querySelector('input[type="range"]');
  const resetButton = cropTools.querySelector('button');
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Profile picture cropping is not supported in this browser.');

  let file = null;
  let image = null;
  let zoom = 1;
  let x = 0;
  let y = 0;
  let pointer = null;
  let pointerX = 0;
  let pointerY = 0;

  const dimensions = () => {
    const fit = Math.max(256 / image.naturalWidth, 256 / image.naturalHeight);
    return { width: image.naturalWidth * fit * zoom, height: image.naturalHeight * fit * zoom };
  };
  const clampPosition = (size) => {
    x = Math.min(0, Math.max(256 - size.width, x));
    y = Math.min(0, Math.max(256 - size.height, y));
  };
  const draw = () => {
    if (!image) return;
    const size = dimensions();
    clampPosition(size);
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, 256, 256);
    context.drawImage(image, x, y, size.width, size.height);

    const previewCanvas = document.createElement('canvas');
    previewCanvas.width = 64;
    previewCanvas.height = 64;
    const previewContext = previewCanvas.getContext('2d');
    previewContext.fillStyle = '#ffffff';
    previewContext.fillRect(0, 0, 64, 64);
    previewContext.drawImage(image, x / 4, y / 4, size.width / 4, size.height / 4);
    preview.replaceChildren(previewCanvas);
  };
  const setZoom = (value) => {
    const oldSize = dimensions();
    const focusX = (128 - x) / oldSize.width;
    const focusY = (128 - y) / oldSize.height;
    zoom = Number(value);
    const newSize = dimensions();
    x = 128 - focusX * newSize.width;
    y = 128 - focusY * newSize.height;
    draw();
  };

  zoomInput.addEventListener('input', () => setZoom(zoomInput.value));
  resetButton.addEventListener('click', () => {
    if (!image) return;
    zoom = 1;
    zoomInput.value = '1';
    const size = dimensions();
    x = (256 - size.width) / 2;
    y = (256 - size.height) / 2;
    draw();
  });
  canvas.addEventListener('pointerdown', (event) => {
    if (!image) return;
    pointer = event.pointerId;
    pointerX = event.clientX;
    pointerY = event.clientY;
    canvas.setPointerCapture(pointer);
  });
  canvas.addEventListener('pointermove', (event) => {
    if (pointer !== event.pointerId || !image) return;
    const bounds = canvas.getBoundingClientRect();
    const factor = 256 / bounds.width;
    x += (event.clientX - pointerX) * factor;
    y += (event.clientY - pointerY) * factor;
    pointerX = event.clientX;
    pointerY = event.clientY;
    draw();
  });
  canvas.addEventListener('pointerup', (event) => {
    if (pointer === event.pointerId) pointer = null;
  });
  canvas.addEventListener('pointercancel', () => { pointer = null; });
  canvas.addEventListener('keydown', (event) => {
    const step = event.shiftKey ? 20 : 5;
    if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    if (event.key === 'ArrowUp') y += step;
    if (event.key === 'ArrowDown') y -= step;
    if (event.key === 'ArrowLeft') x += step;
    if (event.key === 'ArrowRight') x -= step;
    draw();
  });
  input.addEventListener('change', async () => {
    file = input.files[0] || null;
    image = null;
    cropTools.hidden = true;
    if (errorMessage) errorMessage.textContent = '';
    if (!file) {
      setAvatarContent(preview, person);
      return;
    }
    try {
      const loadedImage = await loadProfilePictureImage(file);
      if (input.files[0] !== file) return;
      image = loadedImage;
      zoom = 1;
      zoomInput.value = '1';
      const size = dimensions();
      x = (256 - size.width) / 2;
      y = (256 - size.height) / 2;
      cropTools.hidden = false;
      draw();
    } catch (error) {
      if (errorMessage) errorMessage.textContent = error.message;
      file = null;
      setAvatarContent(preview, person);
    }
  });

  return {
    getImage(selectedFile) {
      if (selectedFile !== file || !image) throw new Error('Choose a profile picture and adjust its crop before saving.');
      return image;
    },
    getCrop(selectedFile) {
      if (selectedFile !== file || !image) return null;
      const size = dimensions();
      return { x, y, width: size.width, height: size.height };
    },
  };
}

function openProfilePictureDialog(employeeId = null) {
  const isAdminEditingEmployee = employeeId !== null;
  if (isAdminEditingEmployee && currentUser?.role !== 'admin') return;
  const employee = isAdminEditingEmployee
    ? employees.find((item) => item.id === employeeId)
    : currentUser;
  if (!employee) {
    showToast('This employee account is no longer available.');
    return;
  }
  const form = $('#formDialogContent');
  $('#formDialog').classList.remove('employee-create-dialog');
  $('#formDialog').classList.add('profile-picture-dialog');
  form.innerHTML = `<div class="dialog-title-row"><h2>${isAdminEditingEmployee ? `Update ${escapeHtml(employee.name)}’s profile picture` : 'Update your profile picture'}</h2><button class="icon-button dialog-close" type="button" value="cancel" aria-label="Close dialog"><svg class="icon" aria-hidden="true"><use href="#i-close"></use></svg></button></div>
    <p class="dialog-description">Choose a clear JPG, JPEG, or PNG image. A picture is required to save; it cannot be removed.</p>
    <div class="profile-picture-editor">${avatarMarkup(employee, 'profile-picture-preview')}<label class="field-label" for="profilePictureFile">Profile picture</label><input class="input" id="profilePictureFile" name="profilePictureFile" type="file" accept="image/jpeg,image/png,.jpg,.jpeg,.png" required>${profilePictureCropMarkup('profilePictureFile')}</div>
    <p class="form-error" id="profilePictureError" role="alert"></p>
    <div class="dialog-actions"><button class="button" type="button" value="cancel">Cancel</button><button class="button primary" type="submit">Save picture</button></div>`;

  const input = $('#profilePictureFile');
  const preview = $('.profile-picture-preview');
  const errorMessage = $('#profilePictureError');
  const cropController = setupProfilePictureCrop(input, preview, $('#profilePictureFileCropTools'), errorMessage, employee);

  form.onsubmit = async (event) => {
    event.preventDefault();
    errorMessage.textContent = '';
    const submitButton = event.submitter || form.querySelector('button[type="submit"]');
    await withFormBusy(form, submitButton, input.files[0] ? 'Uploading picture…' : 'Saving…', async () => {
      try {
        const picture = await normalizeProfilePicture(input.files[0], cropController);
        const endpoint = isAdminEditingEmployee
          ? `/api/admin/employees/${encodeURIComponent(employee.id)}/photo`
          : '/api/profile/photo';
        const result = await api(endpoint, requestOptions('PUT', { profilePicture: picture }));
        if (isAdminEditingEmployee) {
          employees = employees.map((item) => item.id === employee.id ? result.employee : item);
        } else {
          currentUser = result.user;
        }
        render();
        $('#formDialog').close();
        showToast(isAdminEditingEmployee
          ? `${employee.name}’s profile picture was updated.`
          : 'Your profile picture was updated.');
      } catch (error) {
        errorMessage.textContent = error.message;
      }
    });
  };
  $('#formDialog').showModal();
}

function editAdminProfile() {
  if (currentUser?.role !== 'admin') return;
  openFormDialog({
    title: 'Edit administrator details',
    description: 'Update the name shown in the workspace and the username used to sign in.',
    fields: [
      { id: 'name', label: 'Administrator name', value: currentUser.name, maxlength: 80 },
      { id: 'username', label: 'Username or email', value: currentUser.username, maxlength: 254, autocomplete: 'username' },
    ],
    submitText: 'Save changes',
    onSubmit: async (values) => {
      const result = await api('/api/admin/profile', requestOptions('PATCH', values));
      currentUser = result.user;
      $('#accountName').textContent = currentUser.name;
      renderProfile();
      showToast('Administrator profile updated.');
      return true;
    },
  });
}

function renderPasswordResetRequests() {
  const container = $('#passwordResetRequests');
  if (!container) return;
  container.innerHTML = passwordResetRequests.map((item) => `
    <article class="reset-request-item">
      <div><strong>${escapeHtml(item.employeeName)}</strong><small>Employee ID: ${escapeHtml(item.employeeId)}</small></div>
      <code>${escapeHtml(item.code)}</code>
      <small>Expires ${new Date(item.expiresAt).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })}</small>
    </article>`).join('') || '<p class="empty-state">There are no pending password reset requests.</p>';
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
  $('#absentCount').textContent = isDayOff(dateKey()) ? '—' : Math.max(0, employees.filter((employee) => employeeExpectedOn(employee, dateKey())).length - checkedIn);
  const nextHoliday = holidays.filter((holiday) => holiday.date >= dateKey()).sort((left, right) => left.date.localeCompare(right.date))[0];
  $('#nextHoliday').textContent = nextHoliday?.name || 'No holiday scheduled';
  $('#nextHolidayDate').textContent = nextHoliday ? displayDate(nextHoliday.date) : 'Add a date to the holiday calendar';
}

function employeeExpectedOn(employee, ymd) {
  const status = String(employee.employmentStatus || '').toLowerCase();
  if ((!employee.active && !['resigned', 'terminated'].includes(status))
    || ['inactive', 'retired'].includes(status)) return false;
  if (employee.joiningDate && ymd < employee.joiningDate) return false;
  if (employee.endDate && ymd > employee.endDate) return false;
  return true;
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
      <td class="name" data-label="Employee">${employeeIdentityMarkup(record.employeeId, record.employeeName)}</td>
      <td data-label="Check-in">${punchCellHtml(record.checkIn)}</td>
      <td data-label="Check-out">${punchCellHtml(record.checkOut)}</td>
      <td data-label="Attendance status">${dayStatusHtml(record)}</td>
    </tr>`).join('');
  $('#emptyToday').hidden = filtered.length > 0;
  $('#recordSummary').textContent = `${todayRecords().length} record${todayRecords().length === 1 ? '' : 's'}`;
}

function renderAllRecords() {
  const isAdmin = currentUser?.role === 'admin';
  const today = attendanceTodayKey || dateKey();
  attendanceTodayKey = today;
  attendanceSelectedDate = attendanceSelectedDate || today;
  $('#attendanceDatePicker').max = today;
  $('#attendanceDatePicker').value = attendanceSelectedDate;
  $('#recordFromDate').max = today;
  $('#recordToDate').max = today;
  $('#attendanceDayStrip').classList.toggle('is-dimmed', attendanceRangeMode);
  $('#attendanceRangeLabel').hidden = !attendanceRangeMode;
  $('#attendanceSummary').hidden = attendanceRangeMode;
  $('#fromDateControl').hidden = !attendanceRangeMode;
  $('#toDateControl').hidden = !attendanceRangeMode;
  $('#clearRecordFilters').hidden = !attendanceRangeMode;
  $('#rangeToggleButton').textContent = attendanceRangeMode ? 'Close range' : 'Range';
  $('#rangeToggleButton').setAttribute('aria-expanded', String(attendanceRangeMode));
  $('#rangeToggleButton').setAttribute('aria-label', attendanceRangeMode ? 'Close date range and return to Today' : 'Choose a date range');
  $('#allRecordsTitle').textContent = attendanceRangeMode
    ? 'Attendance · Date range'
    : attendanceSelectedDate === today
      ? 'Attendance · Today'
      : `Attendance · ${displayDate(attendanceSelectedDate, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}`;
  if (attendanceRangeMode) {
    const from = $('#recordFromDate').value ? displayDate($('#recordFromDate').value, { day: '2-digit', month: 'short' }) : 'Any date';
    const to = $('#recordToDate').value ? displayDate($('#recordToDate').value, { day: '2-digit', month: 'short' }) : 'Any date';
    $('#attendanceRangeLabel').textContent = `Range: ${from} to ${to}`;
  }
  renderAttendanceDayStrip(today);
  renderAttendanceSummary();
  $$('[data-attendance-status]').forEach((button) => {
    const active = button.dataset.attendanceStatus === attendanceStatusFilter;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  const filtered = filteredRecords();
  const visible = filtered.slice(0, attendanceVisibleLimit);
  const dateColumnHidden = !attendanceRangeMode;
  $('#attendanceDateHeader').hidden = dateColumnHidden;
  const columnCount = 5 + Number(isAdmin) + Number(attendanceRangeMode);
  const dayRecords = attendanceRangeMode
    ? records.filter((record) => (!$('#recordFromDate').value || record.date >= $('#recordFromDate').value)
      && (!$('#recordToDate').value || record.date <= $('#recordToDate').value))
    : records.filter((record) => record.date === attendanceSelectedDate);
  let emptyMessage = '';
  if (!filtered.length) {
    if (dayRecords.length) {
      emptyMessage = 'No attendance records match these filters.';
    } else if (attendanceRangeMode) {
      emptyMessage = 'No attendance recorded in this date range.';
    } else {
      const dayOff = attendanceDayOffLabel(attendanceSelectedDate);
      if (dayOff) emptyMessage = `${dayOff}: no attendance expected.`;
      else if (attendanceSelectedDate === today) {
        emptyMessage = isAdmin ? 'No one has checked in yet.' : "You haven't checked in today.";
      } else {
        emptyMessage = `No attendance recorded on ${displayDate(attendanceSelectedDate, { weekday: 'short', day: '2-digit', month: 'short' })}.`;
      }
    }
  }
  $('#allRecordCount').textContent = filtered.length > attendanceVisibleLimit
    ? `Showing ${visible.length} of ${filtered.length} records`
    : `${filtered.length} record${filtered.length === 1 ? '' : 's'}`;
  $('#allRows').innerHTML = visible.map((record) => `
    <tr>
      ${isAdmin ? `<td class="checkbox-cell"><input class="attendance-record-checkbox" type="checkbox" data-record-id="${escapeHtml(record.id)}" aria-label="Select ${escapeHtml(record.employeeName)} attendance for ${escapeHtml(record.date)}" ${selectedAttendanceRecords.has(record.id) ? 'checked' : ''}></td>` : ''}
      <td class="attendance-date-column" data-label="Date"${dateColumnHidden ? ' hidden' : ''}>${displayDate(record.date)}</td>
      <td class="name" data-label="Employee">${employeeIdentityMarkup(record.employeeId, record.employeeName)}</td>
      <td data-label="Check-in">${punchCellHtml(record.checkIn)}</td>
      <td data-label="Check-out">${punchCellHtml(record.checkOut)}</td>
      <td data-label="Attendance status">${dayStatusHtml(record)}</td>
      <td data-label="Photos"><button class="text-button selfie-view" type="button">View</button></td>
    </tr>`).join('') || `<tr><td colspan="${columnCount}" class="empty-state">${escapeHtml(emptyMessage)}</td></tr>`;
  $('#showMoreAttendance').hidden = filtered.length <= attendanceVisibleLimit;
  $('#selectAllAttendanceRecords').disabled = !isAdmin || visible.length === 0;
  $$('.attendance-record-checkbox').forEach((checkbox) => checkbox.addEventListener('change', () => {
    if (checkbox.checked) selectedAttendanceRecords.add(checkbox.dataset.recordId);
    else selectedAttendanceRecords.delete(checkbox.dataset.recordId);
    updateAttendanceSelectionControls(visible);
  }));
  $$('.selfie-view').forEach((button, index) => button.addEventListener('click', () => showRecordSelfies(visible[index])));
  updateAttendanceSelectionControls(visible);
}

function attendanceDateOffset(dateString, days) {
  const date = new Date(`${dateString}T12:00:00+05:30`);
  date.setUTCDate(date.getUTCDate() + days);
  return dateKey(date);
}

function attendanceFullDate(dateString) {
  return displayDate(dateString, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
}

function attendanceHasPendingReview(record) {
  return [record.checkIn, record.checkOut].some((punch) => punch?.reviewStatus === 'pending');
}

function attendanceDayOffLabel(dateString) {
  const holiday = holidays.find((item) => item.date === dateString);
  if (holiday) return holiday.name;
  return isDayOff(dateString) ? 'Sunday' : '';
}

function renderAttendanceDayStrip(today) {
  const dates = Array.from({ length: 7 }, (_, index) => attendanceDateOffset(today, index - 6));
  const dateOptions = new Set(dates);
  const chipHtml = (dateString, label, extra = false) => {
    const isSelected = dateString === attendanceSelectedDate;
    const hasPending = records.some((record) => record.date === dateString
      && [record.checkIn, record.checkOut].some((punch) => punch?.mode === 'field' && punch.reviewStatus === 'pending'));
    const ariaLabel = `${attendanceFullDate(dateString)}${hasPending ? ', pending field review' : ''}`;
    const button = `<button class="attendance-day-chip${isSelected ? ' selected' : ''}" type="button" data-attendance-date="${dateString}" aria-pressed="${isSelected}" aria-label="${escapeHtml(ariaLabel)}"${attendanceRangeMode ? ' disabled' : ''}>${escapeHtml(label)}${hasPending ? '<span class="attendance-pending-dot" aria-hidden="true"></span>' : ''}</button>`;
    if (!extra) return button;
    return `<span class="attendance-extra-day">${button}<button class="attendance-day-clear" type="button" data-clear-attendance-date aria-label="Clear selected date"${attendanceRangeMode ? ' disabled' : ''}>×</button></span>`;
  };
  const chips = dates.map((dateString, index) => {
    const label = index === 6 ? 'Today' : index === 5 ? 'Yesterday' : displayDate(dateString, { weekday: 'short', day: 'numeric' }).replace(',', '');
    return chipHtml(dateString, label);
  });
  if (!dateOptions.has(attendanceSelectedDate)) {
    chips.push(chipHtml(attendanceSelectedDate, displayDate(attendanceSelectedDate, { day: '2-digit', month: 'short' }), true));
  }
  $('#attendanceDayStrip').innerHTML = chips.join('');
  $$('[data-attendance-date]').forEach((button) => button.addEventListener('click', () => {
    if (attendanceRangeMode) return;
    attendanceSelectedDate = button.dataset.attendanceDate;
    attendanceVisibleLimit = 25;
    selectedAttendanceRecords.clear();
    renderAllRecords();
  }));
  $('[data-clear-attendance-date]')?.addEventListener('click', () => {
    attendanceSelectedDate = attendanceTodayKey || dateKey();
    attendanceVisibleLimit = 25;
    selectedAttendanceRecords.clear();
    renderAllRecords();
  });
  const selectedChip = $('#attendanceDayStrip [aria-pressed="true"]');
  if (!attendanceRangeMode && selectedChip && attendanceSelectedDate !== lastScrolledAttendanceDate
    && window.matchMedia('(max-width: 760px)').matches) {
    selectedChip.scrollIntoView({
      block: 'nearest',
      inline: 'center',
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    });
    lastScrolledAttendanceDate = attendanceSelectedDate;
  }
}

function renderAttendanceSummary() {
  if (attendanceRangeMode) return;
  const dayRecords = records.filter((record) => record.date === attendanceSelectedDate);
  if (currentUser?.role === 'admin') {
    const present = new Set(dayRecords.filter((record) => record.checkIn).map((record) => record.employeeId)).size;
    const pending = dayRecords.reduce((count, record) => count
      + [record.checkIn, record.checkOut].filter((punch) => punch?.reviewStatus === 'pending').length, 0);
    const recordedEmployees = new Set(dayRecords.map((record) => record.employeeId));
    const missing = employees.filter((employee) => employeeExpectedOn(employee, attendanceSelectedDate)
      && !recordedEmployees.has(employee.id)).length;
    const dayOff = attendanceDayOffLabel(attendanceSelectedDate);
    $('#attendanceSummary').textContent = `Present ${present} · Pending review ${pending} · ${dayOff || `No record ${missing}`}`;
    return;
  }
  const record = dayRecords.find((item) => item.employeeId === currentUser?.id);
  const times = [];
  if (record?.checkIn?.time) times.push(`Checked in ${record.checkIn.time}`);
  if (record?.checkOut?.time) times.push(`Checked out ${record.checkOut.time}`);
  $('#attendanceSummary').textContent = times.join(' · ') || 'No record';
}

function filteredRecords() {
  const search = currentUser?.role === 'admin' ? $('#allSearchInput').value.trim().toLowerCase() : '';
  const fromDate = $('#recordFromDate').value;
  const toDate = $('#recordToDate').value;
  return records.filter((record) => {
    const matchesSearch = !search || record.employeeName.toLowerCase().includes(search)
      || record.employeeId.toLowerCase().includes(search);
    const matchesDate = attendanceRangeMode
      ? (!fromDate || record.date >= fromDate) && (!toDate || record.date <= toDate)
      : record.date === attendanceSelectedDate;
    const punches = [record.checkIn, record.checkOut].filter(Boolean);
    const matchesStatus = currentUser?.role !== 'admin' || attendanceStatusFilter === 'all'
      || (attendanceStatusFilter === 'checked-in' && Boolean(record.checkIn))
      || (attendanceStatusFilter === 'checked-out' && Boolean(record.checkOut))
      || (attendanceStatusFilter === 'field' && punches.some((punch) => punch.mode === 'field'))
      || (attendanceStatusFilter === 'pending' && punches.some((punch) => punch.reviewStatus === 'pending'));
    return matchesSearch && matchesDate && matchesStatus;
  }).sort((left, right) => Number(attendanceHasPendingReview(right)) - Number(attendanceHasPendingReview(left))
    || String(left.checkIn?.iso || `${left.date}T00:00:00`).localeCompare(String(right.checkIn?.iso || `${right.date}T00:00:00`)));
}

function updateAttendanceSelectionControls(filtered = filteredRecords()) {
  const fromDate = attendanceRangeMode ? $('#recordFromDate').value : attendanceSelectedDate;
  const toDate = attendanceRangeMode ? $('#recordToDate').value : attendanceSelectedDate;
  const validRange = /^\d{4}-\d{2}-\d{2}$/.test(fromDate)
    && /^\d{4}-\d{2}-\d{2}$/.test(toDate) && fromDate <= toDate;
  const count = selectedAttendanceRecords.size;
  $('#attendanceSelectionSummary').textContent = `${count} selected`;
  $('#attendanceSelectionBar').hidden = currentUser?.role !== 'admin' || count === 0;
  $('#deleteSelectedRecordsButton').disabled = currentUser?.role !== 'admin' || count === 0 || !validRange;
  const visibleIds = filtered.slice(0, attendanceVisibleLimit).map((record) => record.id);
  const selectedVisibleCount = visibleIds.filter((id) => selectedAttendanceRecords.has(id)).length;
  $('#selectAllAttendanceRecords').checked = currentUser?.role === 'admin'
    && visibleIds.length > 0 && selectedVisibleCount === visibleIds.length;
  $('#selectAllAttendanceRecords').indeterminate = selectedVisibleCount > 0 && selectedVisibleCount < visibleIds.length;
}

function clearAttendanceSelection() {
  selectedAttendanceRecords.clear();
  renderAllRecords();
}

function refreshAttendanceList() {
  selectedAttendanceRecords.clear();
  attendanceVisibleLimit = 25;
  renderAllRecords();
}

async function deleteSelectedAttendanceRecords() {
  const fromDate = attendanceRangeMode ? $('#recordFromDate').value : attendanceSelectedDate;
  const toDate = attendanceRangeMode ? $('#recordToDate').value : attendanceSelectedDate;
  const selectedIds = [...selectedAttendanceRecords];
  if (!selectedIds.length || !/^\d{4}-\d{2}-\d{2}$/.test(fromDate)
    || !/^\d{4}-\d{2}-\d{2}$/.test(toDate) || fromDate > toDate) {
    showToast('Choose a valid date range and select attendance records to delete.');
    return;
  }
  if (!window.confirm(`Permanently delete ${selectedIds.length} selected attendance record${selectedIds.length === 1 ? '' : 's'} from ${displayDate(fromDate)} through ${displayDate(toDate)}? This cannot be undone. The audit log will be retained.`)) return;
  try {
    const result = await api('/api/admin/attendance', requestOptions('DELETE', {
      fromDate,
      toDate,
      recordIds: selectedIds,
    }));
    const deletedIds = new Set(selectedIds);
    records = records.filter((record) => !deletedIds.has(record.id));
    selectedAttendanceRecords.clear();
    render();
    showToast(`${result.deletedCount} attendance record${result.deletedCount === 1 ? '' : 's'} deleted.`);
  } catch (error) {
    showToast(error.message);
  }
}

function showRecordSelfies(record) {
  const checkInImage = record.checkIn?.photoUrl
    ? `<figure><img src="${escapeHtml(record.checkIn.photoUrl)}" loading="lazy" decoding="async" alt="Check-in photo"><figcaption>Check-in · ${escapeHtml(record.checkIn.time)} · ${escapeHtml(punchSite(record.checkIn))}</figcaption></figure>` : '';
  const checkOutImage = record.checkOut?.photoUrl
    ? `<figure><img src="${escapeHtml(record.checkOut.photoUrl)}" loading="lazy" decoding="async" alt="Check-out photo"><figcaption>Check-out · ${escapeHtml(record.checkOut.time)} · ${escapeHtml(punchSite(record.checkOut))}</figcaption></figure>` : '<p class="muted">No check-out photo has been recorded.</p>';
  $('#formDialogContent').innerHTML = `<h2>${escapeHtml(record.employeeName)} · ${displayDate(record.date)}</h2><div class="selfie-gallery">${checkInImage}${checkOutImage}</div><div class="dialog-actions"><button class="button" value="cancel">Close</button></div>`;
  $('#formDialogContent').onsubmit = null;
  $('#formDialog').showModal();
  // Add address rows only when this photo dialog is opened.
  window.dispatchEvent(new CustomEvent('yitran:attendance-photos-opened', { detail: { record } }));
}

function historyPunchCard(label, punch) {
  if (!punch) {
    return `<article class="employee-history-punch employee-history-punch-empty"><strong>${escapeHtml(label)}</strong><span>Not recorded</span></article>`;
  }
  const state = punchState(punch);
  const fieldActivityLabel = state.mode === 'field' ? fieldActivityShortLabel(punch) : '';
  const statusLabel = `${state.mode === 'field' ? 'Field' : 'Office'} / ${state.reviewStatus[0].toUpperCase()}${state.reviewStatus.slice(1)}`;
  const mapUrl = window.YITRAN_LOCATION_HELPERS.buildMapsUrl(punch.latitude, punch.longitude);
  const mapLink = mapUrl
    ? `<a class="employee-history-map-link" href="${escapeHtml(mapUrl)}" aria-label="Open ${escapeHtml(label.toLowerCase())} location in Maps" target="_blank" rel="noopener noreferrer"><svg class="icon" aria-hidden="true"><use href="#i-map-pin"></use></svg><span>Open in Maps</span><svg class="icon" aria-hidden="true"><use href="#i-external-link"></use></svg></a>`
    : '<span class="employee-history-location-missing">Location not recorded</span>';
  const photo = punch.photoUrl
    ? `<img class="employee-history-photo" src="${escapeHtml(punch.photoUrl)}" loading="lazy" decoding="async" alt="${escapeHtml(label)} selfie">`
    : '<div class="employee-history-photo employee-history-photo-empty">No selfie</div>';
  const site = punch.locationName || punch.nearestLocationName || 'No office location saved';
  const distance = Number.isFinite(punch.distanceMeters) ? `${punch.distanceMeters} m` : 'Unavailable';
  const accuracy = Number.isFinite(punch.accuracy) ? `${punch.accuracy} m` : 'Unavailable';
  const fieldActivity = fieldActivityLabel
    ? `<div><span>Field activity</span><strong>${escapeHtml(fieldActivityLabel)}</strong></div>`
    : '';
  const fieldActivityDetails = punch.fieldActivity === 'other' && punch.fieldReason
    ? `<div><span>Activity details</span><strong>${escapeHtml(punch.fieldReason)}</strong></div>`
    : '';
  const reviewComment = punch.review?.comment
    ? `<div><span>Review comment</span><strong>${escapeHtml(punch.review.comment)}</strong></div>`
    : '';
  return `<article class="employee-history-punch">
    <div class="employee-history-punch-heading"><div><span>${escapeHtml(label)}</span><strong>${escapeHtml(punch.time || 'Time unavailable')}</strong></div>${statusChipHtml(state.reviewStatus, statusLabel)}</div>
    ${photo}
    <div class="employee-history-details">
      <div class="employee-history-location"><span>Office or nearest location</span><strong>${escapeHtml(site)}</strong>${mapLink}</div>
      <div><span>Distance</span><strong>${escapeHtml(distance)}</strong></div>
      <div><span>GPS accuracy</span><strong>${escapeHtml(accuracy)}</strong></div>
      ${fieldActivity}${fieldActivityDetails}${reviewComment}
    </div>
  </article>`;
}

function fieldActivityShortLabel(punch) {
  return FIELD_ACTIVITY_SHORT_LABELS[punch.fieldActivity] || punch.fieldReason || '';
}

async function showEmployeeDetails(employeeId) {
  if (currentUser?.role !== 'admin') return;
  let employee = employees.find((item) => item.id === employeeId);
  if (!employee) {
    showToast('This employee account is no longer available.');
    return;
  }
  let employeeDetails = null;
  try {
    employeeDetails = await api(`/api/admin/employees/${encodeURIComponent(employeeId)}/details`);
  } catch (error) {
    showToast(error.message);
  }
  if (employeeDetails?.employee) employee = employeeDetails.employee;
  const employeeRecords = records
    .filter((record) => record.employeeId === employee.id)
    .sort((left, right) => right.date.localeCompare(left.date));
  const status = employee.employmentStatus || (employee.active ? 'Active' : 'Inactive');
  const value = (item) => escapeHtml(String(item || '').trim() || 'Not provided');
  const detail = (label, item, extraClass = '') => `<div class="employee-details-field${extraClass ? ` ${extraClass}` : ''}"><dt>${escapeHtml(label)}</dt><dd>${value(item)}</dd></div>`;

  $('#formDialog').classList.remove('employee-create-dialog', 'employee-history-dialog', 'profile-picture-dialog');
  $('#formDialog').classList.add('employee-details-dialog');
  $('#formDialogContent').innerHTML = `<div class="employee-details-topbar"><p class="eyebrow">EMPLOYEE PROFILE</p><button class="icon-button dialog-close" type="button" value="cancel" aria-label="Close employee details"><svg class="icon" aria-hidden="true"><use href="#i-close"></use></svg></button></div>
    <header class="employee-details-hero">
      ${avatarMarkup(employee, 'employee-details-avatar')}
      <div class="employee-details-identity"><h2>${value(employee.name)}</h2><p>${value(employee.id)}${employee.designation ? ` · ${value(employee.designation)}` : ''}</p>
        <span class="account-status ${status === 'Resigned' ? 'resigned-account' : status === 'Terminated' ? 'terminated-account' : employee.active ? 'active-account' : 'inactive-account'}">${value(status)}</span>
      </div>
    </header>
    <div class="employee-details-body">
      <section class="employee-details-section"><h3>Employment details</h3><dl>${detail('Employee ID', employee.id)}${detail('Employment status', status)}${detail('Joining date', employee.joiningDate ? displayDate(employee.joiningDate) : '')}${detail('Last working day', employee.endDate ? displayDate(employee.endDate) : '')}${detail('Tenure', employeeTenure(employee))}${detail('Designation', employee.designation)}${detail('Account access', employee.active ? 'Active' : 'Inactive')}</dl></section>
      <section class="employee-details-section"><h3>Contact details</h3><dl>${detail('Phone number', employee.phone)}${detail('Email address', employee.email)}</dl></section>
      ${employeeDetails ? `<section class="employee-details-section"><h3>HR details</h3><dl>${detail('Date of birth', employeeDetails.fields.dateOfBirth ? displayDate(employeeDetails.fields.dateOfBirth) : '')}${detail('Blood group', employeeDetails.fields.bloodGroup)}${detail('Aadhaar number', employeeDetails.fields.aadhaarNumber)}</dl><p>${employeeDetails.documents.filter((item) => item.name).map((item) => `${escapeHtml(item.label)} · ${escapeHtml(item.name)}`).join('<br>') || 'No documents uploaded.'}</p></section>` : ''}
      <section class="employee-details-section"><h3>Emergency contact</h3><dl>${detail('Relationship', employee.emergencyContactRelation)}${detail('Phone number', employee.emergencyContactPhone)}</dl></section>
      <section class="employee-details-section"><h3>Address</h3><dl>${detail('Home address', employee.address, 'employee-details-address')}</dl></section>
      <section class="employee-details-summary" aria-label="Attendance summary"><div><strong>${employeeRecords.length}</strong><span>Attendance days</span></div><div><strong>${employeeRecords[0] ? escapeHtml(displayDate(employeeRecords[0].date)) : '—'}</strong><span>Most recent record</span></div></section>
    </div>
    <footer class="employee-details-footer"><button class="button" id="employeeDetailsHistoryButton" type="button">Attendance history</button><button class="button primary" id="employeeDetailsEditButton" type="button">Edit employee</button></footer>`;

  $('#employeeDetailsHistoryButton').addEventListener('click', () => {
    $('#formDialog').addEventListener('close', () => showEmployeeAttendanceHistory(employee.id), { once: true });
    $('#formDialog').close();
  });
  $('#employeeDetailsEditButton').addEventListener('click', () => {
    $('#formDialog').addEventListener('close', () => editEmployee(employee.id), { once: true });
    $('#formDialog').close();
  });
  $('#formDialogContent').onsubmit = (event) => event.preventDefault();
  $('#formDialog').showModal();
}

function showEmployeeAttendanceHistory(employeeId) {
  const employee = employees.find((item) => item.id === employeeId);
  if (!employee) return;
  const employeeRecords = records
    .filter((record) => record.employeeId === employeeId)
    .sort((left, right) => right.date.localeCompare(left.date));
  const history = employeeRecords.length
    ? employeeRecords.map((record) => `<section class="employee-history-day">
        <div class="employee-history-day-heading"><div><span>ATTENDANCE DATE</span><strong>${escapeHtml(displayDate(record.date))}</strong></div>${dayStatusHtml(record)}</div>
        <div class="employee-history-punches">${historyPunchCard('Check-in', record.checkIn)}${historyPunchCard('Check-out', record.checkOut)}</div>
      </section>`).join('')
    : '<p class="employee-history-empty">No attendance history is available for this employee.</p>';
  $('#formDialog').classList.remove('employee-create-dialog', 'employee-details-dialog');
  $('#formDialog').classList.add('employee-history-dialog');
  $('#formDialogContent').innerHTML = `<div class="employee-history-header"><div><p class="eyebrow">EMPLOYEE ATTENDANCE HISTORY</p><h2>${escapeHtml(employee.name)}</h2><p>${escapeHtml(employee.id)} · ${employeeRecords.length} attendance day${employeeRecords.length === 1 ? '' : 's'}</p></div><button class="icon-button dialog-close" type="button" value="cancel" aria-label="Close dialog"><svg class="icon" aria-hidden="true"><use href="#i-close"></use></svg></button></div>
    <div class="employee-history-body">${history}</div>
    <div class="employee-history-footer"><button class="button" type="button" value="cancel">Close</button></div>`;
  $('#formDialogContent').onsubmit = null;
  $('#formDialog').showModal();
}

function renderEmployeeTable() {
  const activeEmployees = employees.filter((employee) => employee.active);
  const visibleEmployees = filteredEmployees();
  const query = $('#employeeDirectorySearch').value.trim();
  $('#employeeSummary').textContent = `${activeEmployees.length} active · ${employees.length} total${query ? ` · ${visibleEmployees.length} match${visibleEmployees.length === 1 ? '' : 'es'}` : ''}`;
  $('#employeeRows').innerHTML = visibleEmployees.map((employee) => {
    const statusLabel = employee.employmentStatus || (employee.active ? 'Active' : 'Inactive');
    const statusClass = statusLabel === 'Active' ? 'active-account'
      : statusLabel === 'Resigned' ? 'resigned-account'
        : statusLabel === 'Terminated' ? 'terminated-account' : 'inactive-account';
    const status = `<span class="account-status ${statusClass}">${escapeHtml(statusLabel)}</span>`;
    const contact = [employee.phone, employee.email].filter(Boolean).join(' · ');
    const emergencyContact = [employee.emergencyContactRelation, employee.emergencyContactPhone].filter(Boolean).join(' · ');
    const employmentSummary = employee.endDate
      ? `<small>Last working day: ${escapeHtml(displayDate(employee.endDate))}</small>` : '';
    const tenure = employeeTenure(employee);
    return `<tr><td class="checkbox-cell" data-label="Select"><input class="employee-select-checkbox" type="checkbox" data-id="${escapeHtml(employee.id)}" aria-label="Select employee ${escapeHtml(employee.id)}" ${selectedEmployees.has(employee.id) ? 'checked' : ''}></td><td class="name" data-label="Employee details"><button class="employee-details-trigger" data-id="${escapeHtml(employee.id)}" type="button" aria-label="View ${escapeHtml(employee.name)}’s full profile"><div class="employee-profile-details"><div class="employee-name-with-avatar">${avatarMarkup(employee)}<strong>${escapeHtml(employee.name)}</strong></div>${employee.designation ? `<small>${escapeHtml(employee.designation)}</small>` : ''}<small>${escapeHtml(contact || 'Contact details not provided')}</small>${employee.address ? `<small>${escapeHtml(employee.address)}</small>` : ''}${emergencyContact ? `<small>Emergency: ${escapeHtml(emergencyContact)}</small>` : ''}${employmentSummary}${tenure ? `<small>Tenure: ${escapeHtml(tenure)}</small>` : ''}</div></button></td><td data-label="Employee ID">${escapeHtml(employee.id)}</td><td data-label="Account status">${status}</td><td class="employee-actions" data-label="Actions"><button class="event-action employee-history-button" data-id="${escapeHtml(employee.id)}">History</button><button class="event-action employment-status-button" data-id="${escapeHtml(employee.id)}">Employment</button><button class="event-action edit-employee" data-id="${escapeHtml(employee.id)}">Edit</button><button class="event-action delete-employee" data-id="${escapeHtml(employee.id)}">Delete</button></td></tr>`;
  }).join('') || `<tr><td colspan="5" class="empty-state">${employees.length ? 'No employees match your search.' : 'No employee accounts yet. Add an employee to get started.'}</td></tr>`;
  $$('.employee-details-trigger').forEach((button) => button.addEventListener('click', () => showEmployeeDetails(button.dataset.id)));
  $$('.employee-history-button').forEach((button) => button.addEventListener('click', () => showEmployeeAttendanceHistory(button.dataset.id)));
  $$('.employment-status-button').forEach((button) => button.addEventListener('click', () => {
    const employee = employees.find((item) => item.id === button.dataset.id);
    if (employee) openEmploymentStatusDialog(employee);
  }));
  $$('.edit-employee').forEach((button) => button.addEventListener('click', () => editEmployee(button.dataset.id)));
  $$('.delete-employee').forEach((button) => button.addEventListener('click', () => deleteEmployee(button.dataset.id)));
  $$('.employee-select-checkbox').forEach((checkbox) => checkbox.addEventListener('change', () => {
    if (checkbox.checked) selectedEmployees.add(checkbox.dataset.id);
    else selectedEmployees.delete(checkbox.dataset.id);
    updateEmployeeSelectionControls();
  }));
  updateEmployeeSelectionControls();
}

function filteredEmployees() {
  const query = $('#employeeDirectorySearch').value.trim().toLocaleLowerCase();
  if (!query) return employees;
  const digits = query.replace(/\D/g, '');
  const phoneQuery = /^[+\d\s().-]+$/.test(query);
  return employees.filter((employee) => (
    [employee.name, employee.id, employee.email].some((value) => String(value || '').toLocaleLowerCase().includes(query))
    || (phoneQuery && digits.length > 0 && String(employee.phone || '').replace(/\D/g, '').includes(digits))
    || String(employee.phone || '').toLocaleLowerCase().includes(query)
  ));
}

function editEmployee(employeeId) {
  const employee = employees.find((item) => item.id === employeeId);
  if (!employee) return;
  const statusOptions = ['Active', 'Probation', 'On leave', 'Resigned', 'Terminated', 'Inactive', 'Retired']
    .map((value) => ({ value, label: value }));
  openFormDialog({
    variant: 'employee-create',
    title: `Edit ${employee.name}`,
    description: 'Update the employee profile and employment status. Existing passwords and attendance history will remain unchanged.',
    fields: [
      { section: 'Employment details', id: 'employmentStatus', label: 'Employment status', value: employee.employmentStatus || (employee.active ? 'Active' : 'Inactive'), options: statusOptions },
      { section: 'Employment details', id: 'name', label: 'Employee name', value: employee.name, maxlength: 80 },
      { section: 'Employment details', id: 'employeeId', label: 'Employee ID', value: employee.id, readOnly: true },
      { section: 'Employment details', id: 'designation', label: 'Designation', value: employee.designation, maxlength: 100, required: false },
      { section: 'Contact details', id: 'phone', label: 'Phone number', type: 'tel', value: employee.phone, maxlength: 25, required: false },
      { section: 'Contact details', id: 'email', label: 'Email address', type: 'email', value: employee.email, maxlength: 254, required: false },
      { section: 'Contact details', id: 'emergencyContactRelation', label: 'Emergency contact relation', value: employee.emergencyContactRelation, maxlength: 80, required: false },
      { section: 'Contact details', id: 'emergencyContactPhone', label: 'Emergency contact phone', type: 'tel', value: employee.emergencyContactPhone, maxlength: 25, required: false },
      { section: 'Address', id: 'address', label: 'Address', multiline: true, value: employee.address, maxlength: 250, required: false, wide: true },
      {
        section: 'Profile picture',
        id: 'profilePictureFile',
        label: 'Change profile picture',
        type: 'file',
        accept: 'image/jpeg,image/png,.jpg,.jpeg,.png',
        required: false,
        wide: true,
        person: employee,
      },
    ],
    submitText: 'Save changes',
    onSubmit: async (values) => {
      const pictureInput = $('#dialog-profilePictureFile');
      const pictureFile = pictureInput?.files[0] || null;
      const profilePicture = pictureFile
        ? await normalizeProfilePicture(pictureFile, profilePictureCropControllers.get(pictureInput))
        : null;
      const result = await api(`/api/employees/${encodeURIComponent(employeeId)}`, requestOptions('PATCH', {
        name: values.name,
        phone: values.phone,
        email: values.email,
        address: values.address,
        designation: values.designation,
        emergencyContactRelation: values.emergencyContactRelation,
        emergencyContactPhone: values.emergencyContactPhone,
        employmentStatus: values.employmentStatus,
      }));
      let updatedEmployee = result.employee;
      if (profilePicture) {
        const pictureResult = await api(`/api/employees/${encodeURIComponent(employeeId)}/profile-picture`, requestOptions('PATCH', { profilePicture }));
        updatedEmployee = pictureResult.employee;
      }
      employees = employees.map((item) => item.id === employeeId ? updatedEmployee : item);
      render();
      showToast(`${updatedEmployee.name}’s profile was updated.`);
      return true;
    },
  });
}

function showEmployeeImportPreview(preview) {
  const container = $('#employeeImportPreview');
  container.hidden = false;
  employeeImportPreviewValid = preview.valid;
  $('#confirmEmployeeImportButton').disabled = !preview.valid;
  const summary = preview.summary || { created: 0, updated: 0, deactivated: 0 };
  $('#employeeImportSummary').textContent = preview.error
    ? preview.error
    : `${preview.rows.length} employee row${preview.rows.length === 1 ? '' : 's'} · ${summary.created} new · ${summary.updated} profile update${summary.updated === 1 ? '' : 's'} · ${summary.deactivated} account${summary.deactivated === 1 ? '' : 's'} set to inactive`;
  $('#employeeImportRows').innerHTML = preview.rows.map((row) => {
    const issues = row.errors.length
      ? row.errors.map((error) => escapeHtml(error.message)).join('<br>')
      : '<span class="import-valid">Ready</span>';
    return `<tr class="${row.errors.length ? 'import-row-invalid' : ''}"><td>${escapeHtml(row.rowNumber)}</td><td>${escapeHtml(row.name || '—')}</td><td>${escapeHtml(row.id || '—')}</td><td>${escapeHtml(row.status || '—')}</td><td>${escapeHtml(row.action || '—')}</td><td>${issues}</td></tr>`;
  }).join('') || '<tr><td colspan="6" class="empty-state">No employee rows were found.</td></tr>';
}

async function encodeRosterFile(file) {
  if (!file || file.size === 0) throw new Error('Choose a non-empty roster file.');
  if (file.size > 1_000_000) throw new Error('The roster file must not exceed 1 MB.');
  if (!/\.(csv|xlsx)$/i.test(file.name)) throw new Error('Choose an .xlsx or .csv roster file.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return { filename: file.name, content: btoa(binary) };
}

async function previewEmployeeImport() {
  if (!selectedRosterFile) return;
  const button = $('#importEmployeeRegisterButton');
  const status = $('#employeeImportStatus');
  button.disabled = true;
  setUploadBusy(button, true);
  status.hidden = false;
  status.classList.add('is-loading');
  status.setAttribute('aria-busy', 'true');
  status.textContent = 'Reading and validating roster…';
  $('#employeeImportCredentials').textContent = '';
  try {
    const file = await encodeRosterFile(selectedRosterFile);
    const result = await api('/api/employees/import/preview', requestOptions('POST', file));
    showEmployeeImportPreview(result.preview);
    $('#employeeImportStatus').textContent = result.preview.valid
      ? 'Validation passed. Confirm the import to apply these account changes.'
      : 'Some rows need attention. Correct the file and preview it again; nothing has been changed.';
  } catch (error) {
    $('#employeeImportStatus').textContent = error.message;
    $('#employeeImportPreview').hidden = true;
  } finally {
    button.disabled = false;
    setUploadBusy(button, false);
    status.classList.remove('is-loading');
    status.removeAttribute('aria-busy');
  }
}

async function confirmEmployeeImport() {
  if (!employeeImportPreviewValid || !selectedRosterFile) return;
  const button = $('#confirmEmployeeImportButton');
  const status = $('#employeeImportStatus');
  button.disabled = true;
  button.textContent = 'Importing…';
  setUploadBusy(button, true);
  status.hidden = false;
  status.classList.add('is-loading');
  status.setAttribute('aria-busy', 'true');
  status.textContent = 'Importing employee register…';
  try {
    const file = await encodeRosterFile(selectedRosterFile);
    const result = await api('/api/employees/import', requestOptions('POST', file));
    const updatedById = new Map(result.employees.map((employee) => [employee.id, employee]));
    employees = employees.map((employee) => updatedById.get(employee.id) || employee);
    for (const employee of result.employees) {
      if (!employees.some((item) => item.id === employee.id)) employees.push(employee);
    }
    render();
    const credentials = result.createdCredentials.map((item) => (
      `<li><strong>${escapeHtml(item.employeeId)}</strong> · ${escapeHtml(item.initialPassword)}</li>`
    )).join('');
    $('#employeeImportCredentials').innerHTML = result.createdCredentials.length
      ? `<strong>Share these initial passwords privately. Each employee must change theirs at first sign-in.</strong><ul>${credentials}</ul>`
      : 'No new passwords were generated; existing employee credentials were preserved.';
    $('#employeeImportStatus').textContent = `Import complete: ${result.created} created, ${result.updated} updated, ${result.deactivated} deactivated.`;
    $('#employeeImportSummary').textContent = `Import complete · ${result.created} new · ${result.updated} profile updates · ${result.deactivated} inactive accounts`;
    $('#employeeImportFile').value = '';
    selectedRosterFile = null;
    employeeImportPreviewValid = false;
    $('#employeeImportStatus').hidden = false;
    showToast('Employee roster imported successfully.');
  } catch (error) {
    if (error.payload?.preview) showEmployeeImportPreview(error.payload.preview);
    $('#employeeImportStatus').textContent = error.message;
  } finally {
    button.textContent = 'Confirm import';
    button.disabled = !employeeImportPreviewValid;
    setUploadBusy(button, false);
    status.classList.remove('is-loading');
    status.removeAttribute('aria-busy');
  }
}

function clearEmployeeImport() {
  selectedRosterFile = null;
  employeeImportPreviewValid = false;
  $('#employeeImportFile').value = '';
  $('#confirmEmployeeImportButton').disabled = true;
  $('#employeeImportPreview').hidden = true;
  $('#employeeImportSummary').textContent = '';
  $('#employeeImportRows').textContent = '';
  $('#employeeImportStatus').textContent = '';
  $('#employeeImportStatus').hidden = true;
  $('#employeeImportCredentials').textContent = '';
}

function updateEmployeeSelectionControls() {
  const count = selectedEmployees.size;
  const visibleEmployees = filteredEmployees();
  const selectedVisibleCount = visibleEmployees.filter((employee) => selectedEmployees.has(employee.id)).length;
  $('#employeeSelectionSummary').textContent = `${count} employee${count === 1 ? '' : 's'} selected`;
  $('#applyEmployeeBulkAction').disabled = count === 0;
  $('#viewSelectedEmployeeHistory').disabled = count !== 1;
  $('#viewSelectedEmployeeHistory').textContent = count === 1 ? 'View history' : 'Select one employee';
  $('#selectAllEmployees').disabled = visibleEmployees.length === 0;
  $('#selectAllEmployeesCheckbox').checked = visibleEmployees.length > 0 && selectedVisibleCount === visibleEmployees.length;
  $('#selectAllEmployeesCheckbox').indeterminate = selectedVisibleCount > 0 && selectedVisibleCount < visibleEmployees.length;
}

function selectAllEmployeeRows() {
  filteredEmployees().forEach((employee) => selectedEmployees.add(employee.id));
  renderEmployeeTable();
}

function clearEmployeeSelection() {
  selectedEmployees.clear();
  renderEmployeeTable();
}

async function applyBulkEmployeeAction() {
  const employeeIds = [...selectedEmployees].filter((id) => employees.some((employee) => employee.id === id));
  if (!employeeIds.length) return;
  const action = $('#employeeBulkAction').value;
  if (action !== 'delete') {
    showToast('Choose a valid action for the selected employees.');
    return;
  }
  const confirmation = `Delete ${employeeIds.length} selected employee account${employeeIds.length === 1 ? '' : 's'}? Their attendance history will remain in reports.`;
  if (!window.confirm(confirmation)) return;
  const results = await Promise.allSettled(employeeIds.map(async (id) => {
    if (action === 'delete') {
      await api(`/api/employees/${encodeURIComponent(id)}`, { method: 'DELETE' });
      return { id };
    }
    const result = await api(`/api/employees/${encodeURIComponent(id)}`, requestOptions('PATCH', { active: action === 'activate' }));
    return { id, employee: result.employee };
  }));
  const succeeded = new Set();
  const failed = [];
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') succeeded.add(employeeIds[index]);
    else failed.push({ id: employeeIds[index], error: result.reason });
  });
  if (action === 'delete') {
    employees = employees.filter((employee) => !succeeded.has(employee.id));
    succeeded.forEach((id) => selectedEmployees.delete(id));
  } else {
    const updates = new Map(results.filter((result) => result.status === 'fulfilled')
      .map((result) => [result.value.id, result.value.employee]));
    employees = employees.map((employee) => updates.get(employee.id) || employee);
  }
  render();
  if (failed.length) {
    const details = failed.map(({ id }) => id).join(', ');
    showToast(`${succeeded.size} updated; ${failed.length} failed (${details}). ${failed[0].error.message}`);
  } else {
    showToast(`${succeeded.size} employee account${succeeded.size === 1 ? '' : 's'} ${action === 'delete' ? 'deleted' : `${action}d`}.`);
  }
}

function checkoutTimeRemaining(record) {
  const checkInTime = Date.parse(record?.checkIn?.iso || '');
  if (!Number.isFinite(checkInTime)) return 0;
  return Math.max(0, checkInTime + CHECKOUT_MINIMUM_DELAY_MS - Date.now());
}

function elapsedDuration(milliseconds) {
  const totalMinutes = Math.max(0, Math.floor(milliseconds / 60_000));
  return `${Math.floor(totalMinutes / 60)}h ${totalMinutes % 60}m`;
}

function elapsedBetween(startIso, endIso = new Date().toISOString()) {
  const start = Date.parse(startIso || '');
  const end = Date.parse(endIso || '');
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : null;
}

function currentAttendanceAction(record = employeeRecord()) {
  if (!record?.checkIn) return 'check-in';
  return record.checkOut ? null : 'check-out';
}

function updateAttendanceControls() {
  if (currentUser?.role !== 'employee') return;
  const record = employeeRecord();
  const action = currentAttendanceAction(record);
  const remainingMs = action === 'check-out' ? checkoutTimeRemaining(record) : 0;
  const isWorking = Boolean(record?.checkIn && !record.checkOut);
  const isComplete = Boolean(record?.checkOut);
  const attendancePanel = $('#employeeCheckIn');
  attendancePanel.classList.toggle('attendance-state-ready', !record?.checkIn);
  attendancePanel.classList.toggle('attendance-state-working', isWorking);
  attendancePanel.classList.toggle('attendance-state-complete', isComplete);
  $('#checkInTime').textContent = record?.checkIn?.time || 'Not yet';
  $('#checkOutTime').textContent = record?.checkOut?.time || 'Not yet';
  const workingDuration = $('#workingDuration');
  workingDuration.hidden = !isWorking;
  if (isWorking) {
    const elapsed = elapsedBetween(record.checkIn.iso);
    workingDuration.textContent = elapsed === null
      ? `Working since ${record.checkIn.time || 'check-in'}`
      : `Working for ${elapsedDuration(elapsed)}`;
  }
  const actionButton = $('#attendanceActionButton');
  const actionLabel = action === 'check-in' ? 'Sign in' : action === 'check-out' ? 'Sign out' : 'Attendance complete';
  $('#attendanceActionLabel').textContent = actionLabel;
  const lockActive = action === 'check-out' && remainingMs > 0;
  const lockCountdown = $('#checkoutLockCountdown');
  const lockProgress = $('#checkoutLockProgress');
  const lockProgressFill = $('#checkoutLockProgressFill');
  lockCountdown.hidden = !lockActive;
  lockProgress.hidden = !lockActive;
  if (lockActive) {
    const seconds = Math.ceil(remainingMs / 1000);
    const minutes = Math.floor(seconds / 60);
    const remainingSeconds = String(seconds % 60).padStart(2, '0');
    const countdownText = `${String(minutes).padStart(2, '0')}:${remainingSeconds}`;
    const progress = Math.max(0, Math.min(100,
      Math.round(((CHECKOUT_MINIMUM_DELAY_MS - remainingMs) / CHECKOUT_MINIMUM_DELAY_MS) * 100)));
    lockCountdown.textContent = `Available in ${countdownText}`;
    lockProgress.setAttribute('aria-valuenow', String(progress));
    lockProgress.setAttribute('aria-valuetext', `Sign-out available in ${countdownText}`);
    lockProgressFill.style.width = `${progress}%`;
  } else {
    lockProgress.setAttribute('aria-valuenow', action === 'check-out' ? '100' : '0');
    lockProgress.setAttribute('aria-valuetext', action === 'check-out' ? 'Sign-out available' : '');
    lockProgressFill.style.width = action === 'check-out' ? '100%' : '0%';
  }
  actionButton.disabled = !action || remainingMs > 0;
  actionButton.setAttribute('aria-label', action === 'check-in' ? 'Sign in with a live photo'
    : action === 'check-out' && lockActive ? `Sign out with a live photo. Available in ${lockCountdown.textContent.slice(-5)}.`
      : action === 'check-out' ? 'Sign out with a live photo' : 'Attendance complete for today');

  if (record?.checkOut) {
    const duration = elapsedBetween(record.checkIn?.iso, record.checkOut.iso);
    const total = duration === null ? 'Total time unavailable' : `Total ${elapsedDuration(duration)}`;
    $('#shiftStatus').textContent = `Check-in ${record.checkIn?.time || '—'} · Check-out ${record.checkOut.time || '—'} · ${total}`;
  } else if (isWorking && lockActive) {
    $('#shiftStatus').textContent = `Minimum sign-out time · ${lockCountdown.textContent.slice(-5)} remaining.`;
  } else if (record?.checkIn) {
    $('#shiftStatus').textContent = 'Sign-out is available.';
  } else {
    $('#shiftStatus').textContent = 'Ready to sign in.';
  }
}

function hasExplainedAttendancePrivacy() {
  if (attendancePrivacyExplainedInSession) return true;
  try {
    attendancePrivacyExplainedInSession = window.localStorage.getItem(ATTENDANCE_PRIVACY_KEY) === 'shown';
  } catch (error) {
    console.warn('Could not read the attendance privacy preference.', error);
  }
  return attendancePrivacyExplainedInSession;
}

function rememberAttendancePrivacyExplanation() {
  attendancePrivacyExplainedInSession = true;
  try {
    window.localStorage.setItem(ATTENDANCE_PRIVACY_KEY, 'shown');
  } catch (error) {
    console.warn('Could not save the attendance privacy preference.', error);
  }
}

function openAttendancePrivacySheet({ resumeAction = null, force = false } = {}) {
  const dialog = $('#attendancePrivacySheet');
  if (dialog.open) return;
  if (!force && resumeAction && hasExplainedAttendancePrivacy()) {
    void beginCameraAction(resumeAction);
    return;
  }
  pendingAttendanceActionAfterPrivacy = resumeAction;
  dialog.returnValue = '';
  dialog.showModal();
  rememberAttendancePrivacyExplanation();
}

function startAttendanceAction(action) {
  if (hasExplainedAttendancePrivacy()) {
    void beginCameraAction(action);
    return;
  }
  openAttendancePrivacySheet({ resumeAction: action });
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
  $('#upcomingEvents').innerHTML = upcoming.slice(0, 3).map((event) => eventRow(event)).join('') || '<p class="empty-state">No upcoming days off are scheduled.</p>';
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
  const today = dateKey();
  const visibleHolidays = holidays
    .filter((holiday) => showPastHolidays ? holiday.date < today : holiday.date >= today)
    .sort((left, right) => showPastHolidays
      ? right.date.localeCompare(left.date)
      : left.date.localeCompare(right.date));
  $('#holidayListTitle').textContent = showPastHolidays ? 'Past holidays' : 'Upcoming holidays';
  $('#togglePastHolidays').textContent = showPastHolidays ? 'View upcoming holidays' : 'View past holidays';
  $('#holidayRows').innerHTML = visibleHolidays.map((holiday) => eventRow(holiday, true)).join('')
    || `<p class="empty-state">${showPastHolidays ? 'No past holidays are available.' : 'No upcoming holidays are scheduled.'}</p>`;
  $$('.remove-holiday').forEach((button) => button.addEventListener('click', () => removeHoliday(button.dataset.date)));
}

function formatRelativeNotificationTime(value) {
  const timestamp = Date.parse(value);
  if (Number.isNaN(timestamp)) return '';
  const seconds = Math.round((timestamp - Date.now()) / 1000);
  const units = [
    ['year', 31536000], ['month', 2592000], ['week', 604800],
    ['day', 86400], ['hour', 3600], ['minute', 60],
  ];
  const [unit, size] = units.find(([, secondsPerUnit]) => Math.abs(seconds) >= secondsPerUnit) || ['second', 1];
  return new Intl.RelativeTimeFormat('en', { numeric: 'auto' }).format(Math.round(seconds / size), unit);
}

function formatNotificationBytes(size) {
  if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(size / 1024))} KB`;
}

function renderNotificationPanel() {
  const birthdayItems = window.YitranBirthdays?.notificationItems() || [];
  const displayedItems = [...notificationItems, ...birthdayItems];
  const unreadCount = notificationUnreadCount + birthdayItems.filter((item) => !item.read).length;
  const badge = $('#notificationBadge');
  badge.hidden = unreadCount < 1;
  badge.textContent = unreadCount > 99 ? '99+' : String(unreadCount);
  badge.setAttribute('aria-label', `${unreadCount} unread notifications`);
  const list = $('#notificationList');
  list.replaceChildren();
  if (notificationLoading) {
    for (let index = 0; index < 3; index += 1) {
      const skeleton = document.createElement('div');
      skeleton.className = 'notification-skeleton';
      skeleton.setAttribute('aria-hidden', 'true');
      list.append(skeleton);
    }
    return;
  }
  if (notificationLoadError) {
    const error = document.createElement('div');
    error.className = 'notification-error';
    const message = document.createElement('p');
    message.textContent = notificationLoadError;
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'text-button';
    retry.textContent = 'Retry';
    retry.addEventListener('click', () => refreshNotifications());
    error.append(message, retry);
    list.append(error);
    return;
  }
  if (!displayedItems.length) {
    const empty = document.createElement('p');
    empty.className = 'notification-empty';
    empty.textContent = "You're all caught up.";
    list.append(empty);
    return;
  }
  displayedItems.forEach((item) => {
    const card = document.createElement('article');
    card.className = `notification-card${item.read ? '' : ' is-unread'}${item.type === 'birthday' ? ' notification-card-birthday' : ''}`;
    const titleRow = document.createElement('div');
    titleRow.className = 'notification-title-row';
    const title = document.createElement('h3');
    title.textContent = item.title || 'Notification';
    titleRow.append(title);
    if (!item.read) {
      const dot = document.createElement('span');
      dot.className = 'notification-unread-dot';
      dot.setAttribute('aria-label', 'Unread');
      titleRow.append(dot);
    }
    card.append(titleRow);
    if (item.priority === 'important') {
      const chip = document.createElement('span');
      chip.className = 'important-chip';
      chip.textContent = 'Important';
      card.append(chip);
    }
    const time = document.createElement('time');
    time.className = 'notification-time';
    time.textContent = formatRelativeNotificationTime(item.createdAt);
    if (item.createdAt) {
      time.title = new Date(item.createdAt).toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short',
      });
      time.dateTime = item.createdAt;
    }
    card.append(time);
    const body = document.createElement('p');
    body.className = 'notification-message';
    body.textContent = item.body || '';
    card.append(body);
    if (item.type === 'profile_deadline' && item.dueAt) {
      const countdown = document.createElement('strong');
      countdown.className = 'notification-deadline-countdown';
      countdown.textContent = EmployeeDetailsShared.formatCountdown(
        Date.parse(item.dueAt) - (Date.now() + profileDeadlineOffsetMs),
      );
      card.append(countdown);
      const complete = document.createElement('button');
      complete.type = 'button';
      complete.className = 'text-button notification-complete-details';
      complete.textContent = 'Complete details';
      complete.addEventListener('click', async () => {
        closeNotificationPanel();
        await showEmployeeDetailsSheet();
      });
      card.append(complete);
    }
    if (item.type === 'profile_document_rejected') {
      if (item.correctionDeadline) {
        const countdown = document.createElement('strong');
        countdown.className = 'notification-document-correction-countdown';
        countdown.dataset.correctionDeadline = item.correctionDeadline;
        countdown.title = new Date(item.correctionDeadline).toLocaleString('en-IN', {
          timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short',
        });
        card.append(countdown);
      }
      const replace = document.createElement('button');
      replace.type = 'button';
      replace.className = 'text-button notification-complete-details';
      replace.textContent = 'Upload valid PDF';
      replace.addEventListener('click', async () => {
        closeNotificationPanel();
        await showEmployeeDetailsSheet();
      });
      card.append(replace);
    }
    if (item.attachment) {
      const link = document.createElement('a');
      link.className = 'notification-attachment';
      link.href = `/api/notifications/${encodeURIComponent(item.id)}/attachment`;
      link.download = item.attachment.name || 'attachment';
      const type = item.attachment.mime === 'application/pdf' ? 'PDF'
        : item.attachment.mime === 'image/jpeg' ? 'JPG' : 'PNG';
      link.textContent = `Download · ${type} · ${formatNotificationBytes(item.attachment.size)}`;
      card.append(link);
    }
    if (!item.read && item.type !== 'profile_deadline') {
      const markRead = document.createElement('button');
      markRead.type = 'button';
      markRead.className = 'notification-mark-read text-button';
      markRead.textContent = 'Mark as read';
      markRead.addEventListener('click', async () => {
        if (item.type === 'birthday') {
          window.YitranBirthdays?.markNotificationSeen(item.birthdayList);
          return;
        }
        try {
          await api(`/api/notifications/${encodeURIComponent(item.id)}/read`, requestOptions('POST', {}));
          await refreshNotifications();
        } catch (error) {
          showToast(error.message);
        }
      });
      card.append(markRead);
    }
    list.append(card);
  });
}

async function refreshNotifications({ silentError = false } = {}) {
  if (currentUser?.role !== 'employee') return;
  const deliverFreshLoginNotice = freshNotificationDeliveryPending;
  notificationLoading = true;
  notificationLoadError = '';
  renderNotificationPanel();
  try {
    const result = await api(deliverFreshLoginNotice ? '/api/notifications?freshLogin=1' : '/api/notifications');
    notificationItems = result.items || [];
    notificationUnreadCount = result.unreadCount || 0;
    if (deliverFreshLoginNotice) freshNotificationDeliveryPending = false;
  } catch (error) {
    notificationLoadError = error.message || 'Notifications could not be loaded.';
    if (!silentError) showToast(notificationLoadError);
  } finally {
    notificationLoading = false;
    renderNotificationPanel();
    syncProfileDeadlineTicker();
  }
}

function closeNotificationPanel() {
  $('#notificationsPanel').hidden = true;
  $('#notificationBell').setAttribute('aria-expanded', 'false');
  $('#notificationBell').classList.remove('is-open');
  syncProfileDeadlineTicker();
}

async function toggleNotificationPanel() {
  const panel = $('#notificationsPanel');
  if (!panel.hidden) {
    closeNotificationPanel();
    return;
  }
  panel.hidden = false;
  $('#notificationBell').setAttribute('aria-expanded', 'true');
  $('#notificationBell').classList.add('is-open');
  syncProfileDeadlineTicker();
  await refreshNotifications();
}

function waitForDialogClose(dialog) {
  if (!dialog.open) return Promise.resolve();
  return new Promise((resolve) => dialog.addEventListener('close', resolve, { once: true }));
}

async function showImportantAnnouncement(item) {
  const dialog = $('#importantAnnouncementDialog');
  $('#importantAnnouncementTitle').textContent = item.title || 'Important announcement';
  $('#importantAnnouncementBody').textContent = item.body || '';
  const attachment = $('#importantAnnouncementAttachment');
  attachment.hidden = !item.attachment;
  attachment.removeAttribute('href');
  if (item.attachment) {
    attachment.href = `/api/notifications/${encodeURIComponent(item.id)}/attachment`;
    attachment.download = item.attachment.name || 'attachment';
    attachment.textContent = `Download · ${item.attachment.mime === 'application/pdf' ? 'PDF' : item.attachment.mime === 'image/jpeg' ? 'JPG' : 'PNG'} · ${formatNotificationBytes(item.attachment.size)}`;
  }
  return new Promise((resolve) => {
    const gotIt = $('#acknowledgeImportantAnnouncement');
    const closeButton = $('#closeImportantAnnouncement');
    const cleanup = () => {
      gotIt.removeEventListener('click', acknowledge);
      closeButton.removeEventListener('click', dismiss);
      dialog.removeEventListener('close', finish);
    };
    const finish = () => {
      cleanup();
      resolve();
    };
    const dismiss = () => dialog.close();
    const acknowledge = async () => {
      gotIt.disabled = true;
      try {
        await api(`/api/notifications/${encodeURIComponent(item.id)}/ack`, requestOptions('POST', {}));
        item.acknowledged = true;
        item.read = true;
        dialog.close();
        await refreshNotifications({ silentError: true });
      } catch (error) {
        showToast(error.message);
      } finally {
        gotIt.disabled = false;
      }
    };
    gotIt.addEventListener('click', acknowledge);
    closeButton.addEventListener('click', dismiss);
    dialog.addEventListener('close', finish, { once: true });
    dialog.showModal();
  });
}

const PROFILE_DOCUMENT_LABELS = Object.freeze({
  aadhaarCard: 'Aadhaar card',
  qualification: 'Latest qualification',
  resume: 'Resume',
});

function profileTodayIST() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(Date.now() + profileDeadlineOffsetMs));
  const get = (type) => parts.find((part) => part.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function profileAgeOn(dateOfBirth, now = profileTodayIST()) {
  if (!dateOfBirth || !/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth)) return null;
  const [birthYear, birthMonth, birthDay] = dateOfBirth.split('-').map(Number);
  const [year, month, day] = now.split('-').map(Number);
  let age = year - birthYear;
  if (month < birthMonth || (month === birthMonth && day < birthDay)) age -= 1;
  return age;
}

function profileFormValues() {
  return {
    dateOfBirth: $('#employeeDateOfBirth').value,
    bloodGroup: $('#employeeBloodGroup').value,
    joiningDate: $('#employeeJoiningDate').value,
    aadhaarNumber: $('#employeeAadhaarNumber').value,
    consent: $('#employeeDetailsConsent').checked,
  };
}

function employeeDetailsFormHasUnsavedChanges() {
  if (!employeeDetailsData || employeeDetailsData.status === 'submitted') return false;
  const saved = employeeDetailsData.fields || {};
  const current = profileFormValues();
  return current.dateOfBirth !== (saved.dateOfBirth || '')
    || current.bloodGroup !== (saved.bloodGroup || '')
    || current.joiningDate !== (saved.joiningDate || '')
    || current.aadhaarNumber.replace(/\D/g, '') !== String(saved.aadhaarNumber || '').replace(/\D/g, '')
    || current.consent !== (saved.consent === true);
}

function validateProfileForm(requireComplete = true) {
  const values = profileFormValues();
  const digits = values.aadhaarNumber.replace(/\D/g, '');
  if (values.dateOfBirth) {
    const age = profileAgeOn(values.dateOfBirth);
    if (age === null || age < 18 || age > 70 || values.dateOfBirth > profileTodayIST()) {
      return 'Date of birth must show an age from 18 to 70.';
    }
  } else if (requireComplete) return 'Enter a date of birth.';
  if (!values.bloodGroup && requireComplete) return 'Choose a blood group.';
  if (values.bloodGroup && !['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-', 'Not known'].includes(values.bloodGroup)) {
    return 'Choose a valid blood group.';
  }
  if (values.joiningDate) {
    if (values.joiningDate > profileTodayIST()) return 'Joining date must not be in the future.';
    if (values.dateOfBirth) {
      const [year, month, day] = values.dateOfBirth.split('-').map(Number);
      const minDate = new Date(Date.UTC(year + 16, month - 1, day)).toISOString().slice(0, 10);
      if (values.joiningDate < minDate) return 'Joining date must be at least 16 years after the date of birth.';
    }
  } else if (requireComplete) return 'Enter a joining date.';
  if (digits.length < 12 && (requireComplete || values.aadhaarNumber)) return 'Enter all 12 digits of your Aadhaar number.';
  if (digits && digits[0] < '2') return 'Enter a valid Aadhaar number.';
  if (digits.length === 12 && !EmployeeDetailsShared.isValidAadhaar(digits)) {
    return "This Aadhaar number doesn't look right. Please check and try again.";
  }
  if (requireComplete && digits.length !== 12) return 'Enter all 12 digits of your Aadhaar number.';
  const missingDocument = Object.keys(PROFILE_DOCUMENT_LABELS).find((kind) => (
    !employeeDetailsData?.documents?.find((item) => item.kind === kind && item.name && !item.qualityIssue)
  ));
  if (requireComplete && missingDocument) return `Upload your ${PROFILE_DOCUMENT_LABELS[missingDocument].toLowerCase()}.`;
  if (requireComplete && !values.consent) return 'Confirm your details and consent before submitting.';
  return '';
}

function profileCompletionCount() {
  const values = profileFormValues();
  return [
    Boolean(values.dateOfBirth && profileAgeOn(values.dateOfBirth) >= 18 && profileAgeOn(values.dateOfBirth) <= 70),
    Boolean(values.bloodGroup),
    Boolean(values.joiningDate),
    EmployeeDetailsShared.isValidAadhaar(values.aadhaarNumber),
    ...Object.keys(PROFILE_DOCUMENT_LABELS).map((kind) => {
      const documentInfo = employeeDetailsData?.documents?.find((item) => item.kind === kind && item.name);
      return Boolean(documentInfo && !documentInfo.qualityIssue);
    }),
    values.consent,
  ].filter(Boolean).length;
}

function updateEmployeeDetailsSubmitState() {
  const submitStatus = $('#employeeDetailsSubmitStatus');
  const detailsLocked = employeeDetailsData?.status === 'submitted';
  const validation = validateProfileForm(true);
  $('#submitEmployeeDetails').disabled = Boolean(validation) || detailsLocked;
  submitStatus.hidden = detailsLocked || !validation;
  submitStatus.textContent = validation ? `Not ready to submit: ${validation}` : '';
  submitStatus.classList.toggle('is-error', Boolean(validation));
}

function profileDeadlineTone(milliseconds) {
  if (milliseconds < 0 || milliseconds <= 6 * 60 * 60 * 1000) return 'deadline-urgent';
  if (milliseconds <= 24 * 60 * 60 * 1000) return 'deadline-warning';
  return '';
}

function updateDocumentCorrectionCountdowns() {
  $$('.profile-document-correction-countdown, .notification-document-correction-countdown, .admin-document-correction-countdown')
    .forEach((element) => {
      const deadline = Date.parse(element.dataset.correctionDeadline);
      if (!Number.isFinite(deadline)) return;
      const remaining = deadline - (Date.now() + profileDeadlineOffsetMs);
      element.textContent = `Time remaining: ${EmployeeDetailsShared.formatCountdown(remaining)}`;
      element.classList.remove('deadline-warning', 'deadline-urgent');
      const tone = profileDeadlineTone(remaining);
      if (tone) element.classList.add(tone);
    });
}

function updateProfileDeadlineCountdown() {
  updateAdminProfileDeadlineCountdown();
  updateDocumentCorrectionCountdowns();
  const dueAt = employeeDetailsData?.dueAt;
  const targets = [
    $('#profileDetailsCountdown'),
    $('#homeProfileDeadlineCountdown'),
    $('#profileDeadlineSummary'),
  ].filter(Boolean);
  if (!dueAt || employeeDetailsData?.status === 'submitted') {
    $('#profileDeadlineBanner').hidden = true;
    targets.forEach((element) => { element.hidden = true; });
    syncProfileDeadlineTicker();
    return;
  }
  const remaining = Date.parse(dueAt) - (Date.now() + profileDeadlineOffsetMs);
  if ($('#employeeDetailsSheet')) {
    const mandatory = isProfileBlockMandatory();
    $('#closeEmployeeDetailsSheet').hidden = mandatory;
    $('#employeeDetailsSheetSignOut').hidden = !mandatory;
  }
  if ($('#employeeDetailsPromptDialog').open && isProfileBlockMandatory()) {
    $('#employeeDetailsLater').hidden = true;
    $('#employeeDetailsPromptSignOut').hidden = false;
  }
  const formatted = EmployeeDetailsShared.formatCountdown(remaining);
  $('#profileDeadlineBanner').hidden = currentUser?.role !== 'employee';
  $('#profileDetailsCountdown').hidden = false;
  $('#profileDetailsCountdown').textContent = formatted;
  $('#homeProfileDeadlineCountdown').hidden = false;
  $('#homeProfileDeadlineCountdown').textContent = formatted;
  $('#profileDeadlineDialogCountdown').textContent = formatted;
  $('#profileDeadlineDialogCountdown').hidden = false;
  $$('.notification-deadline-countdown').forEach((element) => { element.textContent = formatted; });
  $('#profileDeadlineSummary').hidden = false;
  const tone = profileDeadlineTone(remaining);
  $('#profileDeadlineBanner').classList.remove('deadline-warning', 'deadline-urgent');
  if (tone) $('#profileDeadlineBanner').classList.add(tone);
  targets.forEach((element) => {
    element.classList.remove('deadline-warning', 'deadline-urgent');
    if (tone) element.classList.add(tone);
  });
  if (remaining <= 24 * 60 * 60 * 1000) {
    const milestones = [24, 6, 1].filter((hours) => remaining <= hours * 3600000);
    milestones.forEach((hour) => {
      if (profileDeadlineMilestones.has(hour)) return;
      profileDeadlineMilestones.add(hour);
      $('#profileDeadlineMilestone').textContent = `${hour} hour${hour === 1 ? '' : 's'} remaining.`;
    });
  }
  if (remaining < 0 && !profileDeadlineMilestones.has('overdue')) {
    profileDeadlineMilestones.add('overdue');
    $('#profileDeadlineMilestone').textContent = 'The completion deadline has passed.';
  }
  syncProfileDeadlineTicker();
}

function profileDeadlineViewIsVisible() {
  if (document.hidden) return false;
  if (currentUser?.role === 'admin') return $('.page.active')?.id === 'employeeDetails';
  return Boolean(currentUser?.role === 'employee'
    && (['overview', 'profile'].includes($('.page.active')?.id)
      || !$('#notificationsPanel').hidden
      || $('#employeeDetailsPromptDialog').open
      || $('#employeeDetailsSheet').open));
}

function syncProfileDeadlineTicker() {
  const hasEmployeeDeadline = currentUser?.role === 'employee' && employeeDetailsData?.dueAt;
  const hasAdminDeadline = currentUser?.role === 'admin'
    && employeeDetailsAdminData?.employees?.some((employee) => employee.dueAt || employee.documentCorrectionDeadline);
  const hasEmployeeDocumentDeadline = currentUser?.role === 'employee'
    && ((employeeDetailsData?.documents || []).some((item) => item.qualityIssue?.correctionDeadline)
      || notificationItems.some((item) => item.correctionDeadline));
  const hasAdminDocumentDeadline = currentUser?.role === 'admin'
    && (employeeDetailsAdminRecord?.documents || []).some((item) => item.qualityIssue?.correctionDeadline);
  if (profileDeadlineViewIsVisible()
    && (hasEmployeeDeadline || hasAdminDeadline || hasEmployeeDocumentDeadline || hasAdminDocumentDeadline)) {
    if (!profileDeadlineTimer) {
      profileDeadlineTimer = window.setInterval(updateProfileDeadlineCountdown, 1000);
    }
  } else if (profileDeadlineTimer) {
    window.clearInterval(profileDeadlineTimer);
    profileDeadlineTimer = null;
  }
}

function updateAdminProfileDeadlineCountdown() {
  const offset = profileDeadlineOffsetMs;
  $$('.admin-profile-countdown').forEach((element) => {
    const remaining = Date.parse(element.dataset.dueAt) - (Date.now() + offset);
    element.textContent = EmployeeDetailsShared.formatCountdown(remaining);
    element.classList.remove('deadline-warning', 'deadline-urgent');
    const tone = profileDeadlineTone(remaining);
    if (tone) element.classList.add(tone);
  });
}

function renderEmployeeDetailsForm() {
  const details = employeeDetailsData;
  if (!details) return;
  const fields = details.fields || {};
  $('#employeeDateOfBirth').value = fields.dateOfBirth || '';
  $('#employeeBloodGroup').value = fields.bloodGroup || '';
  $('#employeeJoiningDate').value = fields.joiningDate || '';
  $('#employeeAadhaarNumber').value = EmployeeDetailsShared.formatAadhaar(fields.aadhaarNumber || '');
  $('#employeeDetailsConsent').checked = fields.consent === true;
  const documents = new Map((details.documents || []).map((item) => [item.kind, item]));
  Object.keys(PROFILE_DOCUMENT_LABELS).forEach((kind) => {
    const card = $(`[data-profile-document="${kind}"]`);
    const documentInfo = documents.get(kind);
    const qualityIssue = documentInfo?.qualityIssue;
    const status = card.querySelector('.profile-document-status');
    status.textContent = qualityIssue
      ? 'Rejected · valid PDF required'
      : documentInfo?.name
        ? `${documentInfo.mime === 'application/pdf' ? 'PDF' : documentInfo.mime === 'image/jpeg' ? 'JPG' : 'PNG'} · ${formatNotificationBytes(documentInfo.size)}`
        : 'Not uploaded';
    status.classList.toggle('is-rejected', Boolean(qualityIssue));
    card.querySelector('.profile-document-name').textContent = qualityIssue
      ? `${qualityIssue.message} Upload a valid PDF to restore completion. ${qualityIssue.correctionDeadline
        ? 'If another upload is rejected after the timer expires, check-in will be blocked for 72 hours, excluding Sundays.'
        : 'Your 12-hour correction window starts when you sign in and receive this notification.'}`
      : documentInfo?.name || '';
    let countdown = card.querySelector('.profile-document-correction-countdown');
    if (qualityIssue?.correctionDeadline) {
      if (!countdown) {
        countdown = document.createElement('strong');
        countdown.className = 'profile-document-correction-countdown';
        card.querySelector('div').append(countdown);
      }
      countdown.dataset.correctionDeadline = qualityIssue.correctionDeadline;
      countdown.title = new Date(qualityIssue.correctionDeadline).toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short',
      });
    } else countdown?.remove();
    card.querySelector('.profile-document-remove').hidden = !documentInfo?.name;
    card.querySelector('.profile-document-preview').hidden = !documentInfo?.name;
    card.dataset.documentId = documentInfo?.name ? 'present' : '';
    const locked = details.status === 'submitted';
    card.querySelector('.profile-document-input').disabled = locked && !qualityIssue;
    card.querySelector('.profile-document-choose').disabled = locked && !qualityIssue;
    card.querySelector('.profile-document-remove').disabled = locked && !qualityIssue;
  });
  const count = profileCompletionCount();
  $('#employeeDetailsProgress').textContent = `${count} of 8 done`;
  $('#employeeDetailsSummary').hidden = details.status !== 'submitted';
  $('#employeeDetailsReadOnlyMessage').hidden = details.status !== 'submitted';
  if (details.status === 'submitted') {
    const hasRejectedDocument = (details.documents || []).some((item) => item.qualityIssue);
    const correctionWindowStarted = (details.documents || [])
      .some((item) => item.qualityIssue?.correctionDeadline);
    $('#employeeDetailsReadOnlyMessage').textContent = hasRejectedDocument
      ? correctionWindowStarted
        ? 'Your submitted profile is now in progress because a document was rejected. Upload a valid PDF below before the 12-hour timer expires. A further rejected upload after expiry blocks check-in for 72 hours, excluding Sundays; check-out remains available.'
        : 'Your submitted profile is now in progress because a document was rejected. Upload a valid PDF below. The 12-hour correction timer starts when you sign in and receive the rejection notification; a further rejected upload after expiry blocks check-in for 72 hours, excluding Sundays.'
      : 'To change anything, contact your administrator.';
  }
  $('#employeeDetailsActions').hidden = details.status === 'submitted';
  $('#openEmployeeDetailsButton').textContent = details.status === 'submitted'
    ? details.completionStatus === 'draft' ? 'Replace rejected documents' : 'View details'
    : 'Complete details';
  const mandatory = isProfileBlockMandatory();
  $('#closeEmployeeDetailsSheet').hidden = mandatory;
  $('#employeeDetailsSheetSignOut').hidden = !mandatory;
  if (details.status === 'submitted') {
    if (details.completionStatus === 'draft') {
      $('#employeeDetailsSummary').textContent = 'Status: In progress · replace each rejected document with a valid PDF to restore completion.';
    } else {
      const submitted = details.updatedAt
        ? new Date(details.updatedAt).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' })
        : '—';
      const edited = details.lastAdminEditAt
        ? ` Last updated by administrator on ${new Date(details.lastAdminEditAt).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' })}.`
        : '';
      $('#employeeDetailsSummary').textContent = `Submitted on ${submitted}.${edited}`;
    }
  }
  const locked = details.status === 'submitted';
  $$('#employeeDetailsForm input, #employeeDetailsForm select').forEach((input) => { input.disabled = locked; });
  $$('.profile-document-choose, .profile-document-remove').forEach((button) => {
    const card = button.closest('[data-profile-document]');
    const hasQualityIssue = Boolean(documents.get(card?.dataset.profileDocument)?.qualityIssue);
    button.disabled = locked && !hasQualityIssue;
  });
  $$('.profile-document-input').forEach((input) => {
    const card = input.closest('[data-profile-document]');
    const hasQualityIssue = Boolean(documents.get(card?.dataset.profileDocument)?.qualityIssue);
    input.disabled = locked && !hasQualityIssue;
  });
  updateEmployeeDetailsSubmitState();
  $('#saveEmployeeDetailsDraft').disabled = locked;
  updateProfileDeadlineCountdown();
}

function updateEmployeeDetailsInputState() {
  if (!employeeDetailsData || employeeDetailsData.status === 'submitted') return;
  const count = profileCompletionCount();
  $('#employeeDetailsProgress').textContent = `${count} of 8 done`;
  updateEmployeeDetailsSubmitState();
  if ($('#employeeDetailsError').textContent) {
    $('#employeeDetailsError').textContent = validateProfileForm(false);
  }
}

function restoreEmployeeDetailsFormValues(values) {
  if (!values || employeeDetailsData?.status === 'submitted') return;
  $('#employeeDateOfBirth').value = values.dateOfBirth || '';
  $('#employeeBloodGroup').value = values.bloodGroup || '';
  $('#employeeJoiningDate').value = values.joiningDate || '';
  $('#employeeAadhaarNumber').value = EmployeeDetailsShared.formatAadhaar(values.aadhaarNumber || '');
  $('#employeeDetailsConsent').checked = values.consent === true;
  updateEmployeeDetailsInputState();
}

async function refreshEmployeeDetails({ quiet = false } = {}) {
  if (currentUser?.role !== 'employee') return null;
  const preserveForm = employeeDetailsFormHasUnsavedChanges();
  const formValues = preserveForm ? profileFormValues() : null;
  try {
    employeeDetailsData = await api('/api/profile/details');
    renderEmployeeDetailsForm();
    if (formValues && employeeDetailsData.status !== 'submitted') {
      restoreEmployeeDetailsFormValues(formValues);
    }
    return employeeDetailsData;
  } catch (error) {
    if (!quiet) showToast(error.message);
    throw error;
  }
}

async function saveEmployeeDetailsDraft() {
  if (!employeeDetailsData || employeeDetailsData.status === 'submitted') return false;
  const values = profileFormValues();
  const error = validateProfileForm(false);
  if (error) {
    $('#employeeDetailsError').textContent = error;
    return false;
  }
  try {
    employeeDetailsData = await api('/api/profile/details', requestOptions('PUT', values));
    $('#employeeDetailsError').textContent = '';
    renderEmployeeDetailsForm();
    return true;
  } catch (requestError) {
    $('#employeeDetailsError').textContent = requestError.message;
    return false;
  }
}

async function normalizeProfileDocument(file) {
  if (!file || file.size < 5) throw new Error('Choose a valid PDF document.');
  if (file.size > 2 * 1024 * 1024) throw new Error('Choose a PDF no larger than 2 MB.');
  const content = await file.text();
  if (!content.startsWith('%PDF-')) {
    throw new Error('Only valid PDF documents are allowed.');
  }
  if (!/%%EOF\s*$/.test(content) || /\/(?:JavaScript|JS|Launch|OpenAction)\b/i.test(content)) {
    throw new Error('This PDF is incomplete or contains unsupported active content.');
  }
  return file;
}

async function isRecognizedImageDocument(file) {
  const signature = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  return (signature[0] === 0xff && signature[1] === 0xd8 && signature[2] === 0xff)
    || (signature[0] === 0x89 && signature[1] === 0x50 && signature[2] === 0x4e && signature[3] === 0x47);
}

function openDocumentPreview({ file = null, src = '', mime = 'application/pdf', title, description, uploadAction = null }) {
  const dialog = $('#documentPreviewDialog');
  if (documentPreviewIsUploading) return;
  if (dialog.open) clearDocumentPreview();
  if (documentPreviewObjectUrl) URL.revokeObjectURL(documentPreviewObjectUrl);
  documentPreviewObjectUrl = file ? URL.createObjectURL(file) : null;
  const isImage = mime === 'image/jpeg' || mime === 'image/png';
  const previewSource = documentPreviewObjectUrl || src;
  documentPreviewUploadAction = uploadAction;
  documentPreviewIsUploading = false;
  $('#documentPreviewTitle').textContent = title;
  $('#documentPreviewDescription').textContent = description;
  $('#documentPreviewError').textContent = '';
  $('#documentPreviewConfirm').checked = false;
  $('#documentPreviewConfirmRow').hidden = !uploadAction;
  $('#documentPreviewConfirm').disabled = !uploadAction;
  $('#confirmDocumentUpload').hidden = !uploadAction;
  $('#confirmDocumentUpload').disabled = Boolean(uploadAction);
  $('#confirmDocumentUpload').textContent = 'Upload this PDF';
  $('#documentPreviewFrame').title = title;
  $('#documentPreviewFrame').hidden = isImage;
  $('#documentPreviewImage').hidden = !isImage;
  $('#documentPreviewImage').alt = `${title} image`;
  if (isImage) $('#documentPreviewImage').src = previewSource;
  else $('#documentPreviewFrame').src = previewSource;
  dialog.showModal();
}

function clearDocumentPreview() {
  if (documentPreviewIsUploading) return;
  if (documentPreviewObjectUrl) URL.revokeObjectURL(documentPreviewObjectUrl);
  documentPreviewObjectUrl = null;
  documentPreviewUploadAction = null;
  $('#documentPreviewFrame').removeAttribute('src');
  $('#documentPreviewFrame').hidden = false;
  $('#documentPreviewImage').removeAttribute('src');
  $('#documentPreviewImage').hidden = true;
  $('#documentPreviewConfirm').checked = false;
  $('#documentPreviewError').textContent = '';
}

async function previewSelectedProfileDocument(kind, file, uploadAction, rejectImageAction = null) {
  if (!file) return;
  try {
    await normalizeProfileDocument(file);
    openDocumentPreview({
      file,
      mime: 'application/pdf',
      title: `Review ${PROFILE_DOCUMENT_LABELS[kind].toLowerCase()}`,
      description: `${file.name} · ${formatNotificationBytes(file.size)}. Check the preview and confirm this is the correct document before uploading.`,
      uploadAction,
    });
  } catch (error) {
    let message = error.message;
    if (rejectImageAction && file.size > 0 && file.size <= 2 * 1024 * 1024) {
      try {
        if (await isRecognizedImageDocument(file)) await rejectImageAction();
      } catch (rejectionError) {
        message = rejectionError.message;
        if (rejectionError.payload?.code === 'EMPLOYEE_DOCUMENT_REJECTED') {
          try {
            await refreshEmployeeDetails({ quiet: true });
          } catch (refreshError) {
            showToast(`The upload was rejected. ${refreshError.message}`);
          }
        }
      }
    }
    const card = $(`[data-profile-document="${kind}"]`);
    if (card) {
      card.querySelector('.profile-document-status').textContent = 'Not uploaded';
      card.querySelector('.profile-document-status').classList.add('is-rejected');
      card.querySelector('.profile-document-name').textContent = message;
    } else {
      showToast(error.message);
    }
  }
}

async function uploadEmployeeDocument(kind, file) {
  if (!file) return;
  const card = $(`[data-profile-document="${kind}"]`);
  const progress = card.querySelector('progress');
  const status = card.querySelector('.profile-document-status');
  const chooseButton = card.querySelector('.profile-document-choose');
  const removeButton = card.querySelector('.profile-document-remove');
  card.classList.add('is-uploading');
  card.setAttribute('aria-busy', 'true');
  chooseButton.disabled = true;
  removeButton.disabled = true;
  status.textContent = 'Checking PDF…';
  status.classList.remove('is-rejected');
  progress.hidden = false;
  progress.removeAttribute('value');
  try {
    const uploadFile = await normalizeProfileDocument(file);
    if (uploadFile.size > 2 * 1024 * 1024) throw new Error('Choose a document no larger than 2 MB.');
    progress.hidden = false;
    progress.removeAttribute('value');
    status.textContent = 'Uploading…';
    const updatedDetails = await api(`/api/profile/documents/${encodeURIComponent(kind)}`, {
      method: 'PUT',
      body: uploadFile,
      headers: {
        'Content-Type': 'application/pdf',
        'X-File-Name': uploadFile.name.replace(/[^A-Za-z0-9._ -]/g, '_'),
      },
    });
    const latestFormValues = profileFormValues();
    employeeDetailsData = updatedDetails;
    renderEmployeeDetailsForm();
    restoreEmployeeDetailsFormValues(latestFormValues);
    $('#employeeDetailsError').textContent = '';
    return true;
  } catch (error) {
    const hasExistingDocument = Boolean(employeeDetailsData?.documents?.find((item) => item.kind === kind && item.name));
    status.textContent = error.payload?.code === 'EMPLOYEE_DOCUMENT_REJECTED'
      ? 'Not uploaded · document rejected'
      : 'Not uploaded';
    status.classList.add('is-rejected');
    card.querySelector('.profile-document-name').textContent = hasExistingDocument
      ? `${error.message} Your previously uploaded document remains unchanged.`
      : error.message;
    $('#employeeDetailsError').textContent = '';
    if (error.payload?.code === 'EMPLOYEE_DOCUMENT_REJECTED') {
      try {
        await refreshEmployeeDetails({ quiet: true });
      } catch (refreshError) {
        showToast(`The upload was rejected. ${refreshError.message}`);
      }
    }
    return false;
  } finally {
    progress.hidden = true;
    progress.setAttribute('value', '0');
    card.classList.remove('is-uploading');
    card.removeAttribute('aria-busy');
    const documentInfo = employeeDetailsData?.documents?.find((item) => item.kind === kind);
    const locked = employeeDetailsData?.status === 'submitted' && !documentInfo?.qualityIssue;
    chooseButton.disabled = locked;
    removeButton.disabled = locked;
  }
}

async function removeEmployeeDocument(kind) {
  try {
    const formValues = profileFormValues();
    employeeDetailsData = await api(`/api/profile/documents/${encodeURIComponent(kind)}`, { method: 'DELETE' });
    renderEmployeeDetailsForm();
    restoreEmployeeDetailsFormValues(formValues);
  } catch (error) {
    $('#employeeDetailsError').textContent = error.message;
  }
}

function isProfileBlockMandatory() {
  return employeeDetailsData?.profileEnforcement === 'block'
    && Boolean(employeeDetailsData?.dueAt)
    && Date.parse(employeeDetailsData.dueAt) <= Date.now() + profileDeadlineOffsetMs
    && employeeDetailsData?.status !== 'submitted';
}

async function showEmployeeDetailsSheet() {
  if (currentUser?.role !== 'employee') return Promise.resolve();
  if ($('#employeeDetailsSheet').open) return waitForDialogClose($('#employeeDetailsSheet'));
  setPage('profile');
  await refreshEmployeeDetails({ quiet: true });
  const panel = $('#employeeDetailsPanel');
  const mount = $('#employeeDetailsPanelMount');
  if (panel.parentElement !== $('#employeeDetailsSheetBody')) {
    $('#employeeDetailsSheetBody').append(panel);
  }
  const dialog = $('#employeeDetailsSheet');
  const mandatory = isProfileBlockMandatory();
  $('#closeEmployeeDetailsSheet').hidden = mandatory;
  $('#employeeDetailsSheetSignOut').hidden = !mandatory;
  dialog.showModal();
  syncProfileDeadlineTicker();
  return new Promise((resolve) => {
    const preventCancel = (event) => {
      if (isProfileBlockMandatory()) event.preventDefault();
    };
    const signOut = () => { void signOutUserFromProfileSheet(); };
    const restore = () => {
      dialog.removeEventListener('cancel', preventCancel);
      $('#employeeDetailsSheetSignOut').removeEventListener('click', signOut);
      if (panel.parentElement === $('#employeeDetailsSheetBody')) mount.after(panel);
      syncProfileDeadlineTicker();
      resolve();
    };
    dialog.addEventListener('cancel', preventCancel);
    $('#employeeDetailsSheetSignOut').addEventListener('click', signOut);
    dialog.addEventListener('close', restore, { once: true });
  });
}

async function signOutUserFromProfileSheet() {
  if ($('#employeeDetailsSheet').open) $('#employeeDetailsSheet').close();
  await signOut();
}

function hideEmployeeDetailsSheet() {
  const dialog = $('#employeeDetailsSheet');
  if (dialog.open) dialog.close();
}

async function queueEmployeeDetailsDialog() {
  if (currentUser?.role !== 'employee' || !freshSignInPending) return;
  const details = await refreshEmployeeDetails({ quiet: true });
  if (!details || details.status === 'submitted') return;
  const dialog = $('#employeeDetailsPromptDialog');
  const blocked = isProfileBlockMandatory();
  $('#employeeDetailsPromptMessage').textContent = blocked
    ? 'Your completion deadline has passed. Submit your details before recording attendance.'
    : 'Please finish before the timer ends. After that you can’t check in until your details are submitted.';
  $('#employeeDetailsLater').hidden = blocked;
  $('#employeeDetailsPromptSignOut').hidden = !blocked;
  $('#profileDeadlineMilestone').textContent = '';
  updateProfileDeadlineCountdown();
  const complete = $('#employeeDetailsCompleteNow');
  const later = $('#employeeDetailsLater');
  const signOutButton = $('#employeeDetailsPromptSignOut');
  return new Promise((resolve) => {
    const finish = async (action) => {
      complete.removeEventListener('click', completeNow);
      later.removeEventListener('click', doLater);
      signOutButton.removeEventListener('click', signOutNow);
      dialog.removeEventListener('cancel', cancel);
      dialog.removeEventListener('close', closed);
      if (dialog.open) dialog.close();
      if (action === 'complete') await showEmployeeDetailsSheet();
      if (action === 'signout') await signOut();
      resolve();
    };
    const completeNow = () => { void finish('complete'); };
    const doLater = () => { void finish('later'); };
    const signOutNow = () => { void finish('signout'); };
    const cancel = (event) => {
      if (blocked) event.preventDefault();
      else void finish('later');
    };
    const closed = () => resolve();
    complete.addEventListener('click', completeNow);
    later.addEventListener('click', doLater);
    signOutButton.addEventListener('click', signOutNow);
    dialog.addEventListener('cancel', cancel);
    dialog.addEventListener('close', closed, { once: true });
    dialog.showModal();
    syncProfileDeadlineTicker();
  });
}

function addProfileText(parent, tag, text, className = '') {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.textContent = text;
  parent.append(element);
  return element;
}

function profileStatusLabel(status) {
  return ({ not_started: 'Not started', draft: 'In progress', submitted: 'Completed' })[status] || status;
}

function employeeIsOverdue(employee) {
  return employee.status !== 'submitted' && employee.deadlineState === 'overdue' && !employee.ended;
}

function renderProfileCompletionAdmin() {
  const data = employeeDetailsAdminData;
  if (!data) return;
  $('#profileCompletedCount').textContent = data.summary?.completed ?? '0';
  $('#profileInProgressCount').textContent = data.summary?.inProgress ?? '0';
  $('#profileNotStartedCount').textContent = data.summary?.notStarted ?? '0';
  $('#profileOverdueCount').textContent = data.summary?.overdue ?? '0';
  const query = $('#profileCompletionSearch').value.trim().toLocaleLowerCase();
  const employeesToShow = (data.employees || []).filter((employee) => {
    const matchesQuery = !query || `${employee.name} ${employee.employeeId}`.toLocaleLowerCase().includes(query);
    if (!matchesQuery) return false;
    if (employeeDetailsAdminFilter === 'all') return true;
    if (employeeDetailsAdminFilter === 'overdue') return employeeIsOverdue(employee);
    if (employeeDetailsAdminFilter === 'ended') return employee.ended;
    return employee.status === employeeDetailsAdminFilter;
  });
  const list = $('#profileCompletionEmployeeList');
  list.replaceChildren();
  employeesToShow.forEach((employee) => {
    const row = document.createElement('div');
    row.className = 'profile-completion-row';
    const select = document.createElement('input');
    select.type = 'checkbox';
    select.checked = selectedProfileReminderIds.has(employee.employeeId);
    select.disabled = employee.status === 'submitted' || employee.ended;
    select.setAttribute('aria-label', `Select ${employee.name} for a reminder`);
    select.addEventListener('change', () => {
      if (select.checked) selectedProfileReminderIds.add(employee.employeeId);
      else selectedProfileReminderIds.delete(employee.employeeId);
      $('#remindSelectedEmployeesButton').hidden = selectedProfileReminderIds.size === 0;
    });
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'profile-completion-employee';
    button.setAttribute('aria-current', String(employee.employeeId === employeeDetailsAdminEmployeeId));
    const avatar = document.createElement('span');
    avatar.className = 'person-avatar';
    setAvatarContent(avatar, { name: employee.name, profilePicture: employee.profilePicture, role: 'employee' });
    const copy = document.createElement('span');
    copy.className = 'profile-completion-copy';
    addProfileText(copy, 'strong', employee.name);
    addProfileText(copy, 'small', `${employee.employeeId} · ${employee.employmentStatus}`);
    if (employee.documentCorrectionDeadline) {
      addProfileText(copy, 'small', profileStatusLabel(employee.status));
      const countdown = addProfileText(copy, 'small', '', 'admin-document-correction-countdown');
      countdown.dataset.correctionDeadline = employee.documentCorrectionDeadline;
    } else if (employee.dueAt) {
      const countdown = addProfileText(copy, 'small', 'Deadline', 'admin-profile-countdown');
      countdown.dataset.dueAt = employee.dueAt;
      if (employee.ended) countdown.textContent = 'Ended';
    } else addProfileText(copy, 'small', employee.ended ? 'Ended' : profileStatusLabel(employee.status));
    button.append(avatar, copy);
    button.addEventListener('click', () => { void loadAdminEmployeeDetails(employee.employeeId); });
    row.append(select, button);
    list.append(row);
  });
  if (!employeesToShow.length) addProfileText(list, 'p', 'No employees match this filter.', 'empty-state');
  updateAdminProfileDeadlineCountdown();
  syncProfileDeadlineTicker();
}

async function refreshProfileCompletionAdmin() {
  if (currentUser?.role !== 'admin') return;
  try {
    employeeDetailsAdminData = await api('/api/admin/profile-completion');
    renderProfileCompletionAdmin();
    if (employeeDetailsAdminEmployeeId) await loadAdminEmployeeDetails(employeeDetailsAdminEmployeeId, { quiet: true });
    else renderAdminEmployeeDetails();
  } catch (error) {
    showToast(error.message);
  }
}

async function loadAdminEmployeeDetails(employeeId, { quiet = false } = {}) {
  if (currentUser?.role !== 'admin') return;
  try {
    employeeDetailsAdminEmployeeId = employeeId;
    employeeDetailsAdminRecord = await api(`/api/admin/employees/${encodeURIComponent(employeeId)}/details`);
    renderProfileCompletionAdmin();
    renderAdminEmployeeDetails();
  } catch (error) {
    if (!quiet) showToast(error.message);
    $('#profileCompletionDetail').textContent = error.message;
  }
}

function employeeTenure(employee) {
  const start = employee.joiningDate;
  if (!start) return '';
  const end = employee.endDate || profileTodayIST();
  const [sy, sm] = start.split('-').map(Number);
  const [ey, em] = end.split('-').map(Number);
  let months = Math.max(0, (ey - sy) * 12 + em - sm);
  if (end.slice(8, 10) < start.slice(8, 10)) months = Math.max(0, months - 1);
  const years = Math.floor(months / 12);
  const rest = months % 12;
  return `${years ? `${years} y ` : ''}${rest} m`;
}

function addProfileCalendarDays(value, days) {
  const [year, month, day] = value.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function renderAdminEmployeeDetails() {
  const data = employeeDetailsAdminRecord;
  const root = $('#profileCompletionDetail');
  root.replaceChildren();
  if (!data) {
    const empty = document.createElement('div');
    empty.className = 'employee-details-empty';
    const icon = document.createElement('span');
    icon.className = 'employee-details-empty-icon';
    icon.setAttribute('aria-hidden', 'true');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.classList.add('icon');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#i-shield-check');
    svg.append(use);
    icon.append(svg);
    empty.append(icon);
    addProfileText(empty, 'h2', 'Select an employee');
    addProfileText(empty, 'p', 'Choose someone from the list to review their details, documents, and completion status.');
    root.append(empty);
    return;
  }
  const employee = data.employee;
  const header = document.createElement('header');
  header.className = 'employee-details-admin-header';
  const avatar = document.createElement('span');
  avatar.className = 'person-avatar employee-details-avatar';
  setAvatarContent(avatar, employee);
  const identity = document.createElement('div');
  addProfileText(identity, 'h2', employee.name);
  addProfileText(identity, 'p', `${employee.id}${employee.designation ? ` · ${employee.designation}` : ''}`);
  const status = addProfileText(identity, 'span', employee.employmentStatus, `account-status ${employee.employmentStatus === 'Active' ? 'active-account' : employee.employmentStatus === 'Terminated' ? 'terminated-account' : employee.employmentStatus === 'Resigned' ? 'resigned-account' : 'inactive-account'}`);
  header.append(avatar, identity, status);
  root.append(header);
  if (data.completionStatus === 'draft') {
    addProfileText(
      root,
      'p',
      'Profile status: In progress. Replace rejected documents with valid PDFs to restore completion.',
      'inline-notice',
    );
  }
  if (employee.endDate) addProfileText(root, 'p', `Last working day: ${displayDate(employee.endDate)}${employeeTenure(employee) ? ` · Tenure ${employeeTenure(employee)}` : ''}`, 'muted');
  const actions = document.createElement('div');
  actions.className = 'profile-detail-actions';
  const addAction = (label, action, primary = false) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = primary ? 'button primary' : 'button';
    button.textContent = label;
    button.addEventListener('click', action);
    actions.append(button);
  };
  if (data.status !== 'submitted' && employee.active) {
    addAction('Send reminder', () => { void sendProfileReminder([employee.id]); });
    if (data.dueAt) addAction('Extend deadline', () => openProfileDeadlineExtension(employee.id));
  }
  if (data.status === 'submitted') addAction('Unlock editing', () => openProfileUnlock(employee.id));
  addAction('Edit details', () => openAdminDetailsEditor(['dateOfBirth', 'bloodGroup', 'joiningDate', 'aadhaarNumber']), true);
  addAction('Edit employee', () => editEmployee(employee.id));
  root.append(actions);
  const tabs = document.createElement('div');
  tabs.className = 'profile-admin-tabs';
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', 'Employee detail sections');
  ['details', 'documents', 'employment', 'activity'].forEach((tabName) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('role', 'tab');
    button.textContent = tabName[0].toUpperCase() + tabName.slice(1);
    button.classList.toggle('active', employeeDetailsAdminTab === tabName);
    button.setAttribute('aria-selected', String(employeeDetailsAdminTab === tabName));
    button.addEventListener('click', () => {
      employeeDetailsAdminTab = tabName;
      renderAdminEmployeeDetails();
    });
    tabs.append(button);
  });
  root.append(tabs);
  const content = document.createElement('section');
  content.className = 'employee-details-admin-tab-content';
  root.append(content);
  if (employeeDetailsAdminTab === 'details') renderAdminDetailsTab(content, data);
  if (employeeDetailsAdminTab === 'documents') renderAdminDocumentsTab(content, data);
  if (employeeDetailsAdminTab === 'employment') renderAdminEmploymentTab(content, data);
  if (employeeDetailsAdminTab === 'activity') renderAdminActivityTab(content, data);
}

function renderAdminDetailsTab(container, data) {
  const fields = data.fields || {};
  const definitions = [
    ['dateOfBirth', 'Date of birth', fields.dateOfBirth],
    ['bloodGroup', 'Blood group', fields.bloodGroup],
    ['joiningDate', 'Joining date', fields.joiningDate],
    ['aadhaarNumber', 'Aadhaar number', fields.aadhaarNumber],
  ];
  const grid = document.createElement('div');
  grid.className = 'employee-details-fields';
  definitions.forEach(([key, label, value]) => {
    const row = document.createElement('div');
    row.className = 'profile-admin-field';
    const heading = document.createElement('div');
    heading.className = 'profile-admin-field-heading';
    addProfileText(heading, 'span', label);
    row.append(heading);
    const displayValue = key.endsWith('Date') && value ? displayDate(value) : value || 'Not provided';
    addProfileText(row, 'strong', displayValue);
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'text-button';
    edit.textContent = 'Edit';
    edit.setAttribute('aria-label', `Edit ${label}`);
    edit.addEventListener('click', () => openAdminDetailsEditor([key]));
    heading.append(edit);
    grid.append(row);
  });
  container.append(grid);
  addProfileText(container, 'p', `Completion status: ${profileStatusLabel(data.status)} · Version ${data.version}`, 'muted');
  if (data.lastAdminEditAt) {
    addProfileText(container, 'p', `Last updated by administrator${data.lastAdminEditBy ? `, ${data.lastAdminEditBy}` : ''}, ${new Date(data.lastAdminEditAt).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' })}.`, 'muted');
  }
}

function renderAdminDocumentsTab(container, data) {
  const documents = new Map((data.documents || []).map((document) => [document.kind, document]));
  Object.entries(PROFILE_DOCUMENT_LABELS).forEach(([kind, label]) => {
    const documentInfo = documents.get(kind);
    const qualityIssue = documentInfo?.qualityIssue;
    const card = document.createElement('article');
    card.className = 'admin-profile-document';
    addProfileText(card, 'h3', label);
    addProfileText(card, 'p', documentInfo?.name
      ? `${documentInfo.name} · ${formatNotificationBytes(documentInfo.size)} · ${documentInfo.mime === 'application/pdf' ? 'PDF' : documentInfo.mime === 'image/jpeg' ? 'JPG' : 'PNG'}`
      : qualityIssue ? `Rejected: ${qualityIssue.message}` : 'No document uploaded.');
    if (documentInfo?.mime === 'image/jpeg' || documentInfo?.mime === 'image/png') {
      addProfileText(card, 'p', 'Legacy image · Replace with a PDF to meet current upload requirements.', 'admin-profile-document-legacy-note');
    }
    if (qualityIssue) {
      addProfileText(card, 'p', 'Upload a valid PDF to restore completion. A further rejected upload after the 12-hour correction window blocks check-in for 72 hours, excluding Sundays.', 'muted');
      if (qualityIssue.correctionDeadline) {
        const countdown = addProfileText(card, 'strong', '', 'admin-document-correction-countdown');
        countdown.dataset.correctionDeadline = qualityIssue.correctionDeadline;
        countdown.title = new Date(qualityIssue.correctionDeadline).toLocaleString('en-IN', {
          timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short',
        });
      } else {
        addProfileText(card, 'p', 'The 12-hour timer starts when the employee signs in and receives the rejection notification.', 'muted');
      }
    }
    if (documentInfo?.name) {
      const base = `/api/admin/employees/${encodeURIComponent(data.employee.id)}/documents/${encodeURIComponent(kind)}`;
      const links = document.createElement('div');
      links.className = 'admin-profile-document-links';
      const view = document.createElement('button');
      view.type = 'button';
      view.className = 'button';
      view.textContent = 'Preview';
      view.addEventListener('click', () => openDocumentPreview({
        src: base,
        mime: documentInfo.mime,
        title: `Preview ${label.toLowerCase()}`,
        description: `${documentInfo.name} · ${formatNotificationBytes(documentInfo.size)}. Review the document contents; the preview does not verify its authenticity.`,
      }));
      const download = document.createElement('a');
      download.href = `${base}?download=1`;
      download.download = documentInfo.name;
      download.textContent = 'Download';
      links.append(view, download);
      card.append(links);
    }
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'application/pdf,.pdf';
    input.className = 'sr-only';
    const uploadStatus = document.createElement('p');
    uploadStatus.className = 'upload-operation-status';
    uploadStatus.hidden = true;
    uploadStatus.setAttribute('role', 'status');
    uploadStatus.setAttribute('aria-live', 'polite');
    const uploadStatusText = document.createElement('span');
    uploadStatusText.textContent = 'Uploading document…';
    uploadStatus.append(uploadStatusText);
    input.addEventListener('change', () => {
      const file = input.files[0] || null;
      input.value = '';
      if (file) void previewSelectedProfileDocument(kind, file, () => (
        uploadAdminProfileDocument(data.employee.id, kind, file, card, upload, uploadStatus)
      ));
    });
    const upload = document.createElement('button');
    upload.type = 'button';
    upload.className = 'button';
    upload.textContent = documentInfo?.name ? 'Replace PDF' : 'Upload PDF';
    upload.addEventListener('click', () => input.click());
    card.append(input, uploadStatus, upload);
    if (documentInfo?.name) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'button';
      remove.textContent = 'Remove';
      remove.addEventListener('click', () => {
        if (window.confirm(`Remove the ${label.toLowerCase()} document?`)) {
          void deleteAdminProfileDocument(data.employee.id, kind);
        }
      });
      card.append(remove);
    }
    container.append(card);
  });
}

function renderAdminEmploymentTab(container, data) {
  const employee = data.employee;
  const joined = employee.joiningDate ? displayDate(employee.joiningDate) : 'Joining date not recorded';
  const statusDate = employee.endDate ? `, last working day ${displayDate(employee.endDate)}` : '';
  addProfileText(container, 'p', `Joined ${joined}, then ${employee.employmentStatus}${statusDate}.`);
  if (employee.endReason) addProfileText(container, 'p', `Administrator reason: ${employee.endReason}`, 'muted');
  addProfileText(container, 'p', 'Attendance history is kept. Access ends after the last working day.', 'muted');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'button primary';
  button.textContent = employee.endDate ? 'Reinstate' : 'Change status';
  button.addEventListener('click', () => openEmploymentStatusDialog(employee));
  container.append(button);
}

function renderAdminActivityTab(container, data) {
  (data.history || []).forEach((entry) => {
    const row = document.createElement('article');
    row.className = 'profile-admin-activity';
    addProfileText(row, 'strong', entry.action);
    addProfileText(row, 'p', entry.summary);
    addProfileText(row, 'small', `${entry.actorName} · ${new Date(entry.at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })}`);
    container.append(row);
  });
  if (!(data.history || []).length) addProfileText(container, 'p', 'No activity is recorded yet.', 'empty-state');
}

function openAdminDetailsEditor(fields) {
  const data = employeeDetailsAdminRecord;
  if (!data) return;
  const dialog = $('#formDialog');
  const form = $('#formDialogContent');
  form.replaceChildren();
  dialog.classList.remove('employee-create-dialog', 'employee-details-dialog', 'employee-history-dialog', 'profile-picture-dialog');
  addProfileText(form, 'h2', 'Edit employee details');
  const descriptions = {
    dateOfBirth: 'Date of birth',
    bloodGroup: 'Blood group',
    joiningDate: 'Joining date',
    aadhaarNumber: 'Aadhaar number',
  };
  const inputMap = new Map();
  fields.forEach((field) => {
    const label = document.createElement('label');
    label.className = 'field-label';
    label.textContent = descriptions[field];
    let input;
    if (field === 'bloodGroup') {
      input = document.createElement('select');
      input.className = 'input';
      ['', 'A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-', 'Not known'].forEach((value) => {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = value || 'Choose blood group';
        input.append(option);
      });
      input.value = data.fields[field] || '';
    } else {
      input = document.createElement('input');
      input.className = 'input';
      input.type = field === 'aadhaarNumber' ? 'text' : 'date';
      input.value = field === 'aadhaarNumber'
        ? EmployeeDetailsShared.formatAadhaar(data.fields[field])
        : data.fields[field] || '';
      if (field === 'aadhaarNumber') {
        input.inputMode = 'numeric';
        input.autocomplete = 'off';
        input.maxLength = 14;
        input.placeholder = '1234 5678 9012';
        input.setAttribute('aria-label', 'Aadhaar number');
        input.spellcheck = false;
        input.addEventListener('input', formatAadhaarInput);
      }
    }
    label.append(input);
    form.append(label);
    inputMap.set(field, input);
  });
  const error = addProfileText(form, 'p', '', 'form-error');
  error.setAttribute('role', 'alert');
  const actions = document.createElement('div');
  actions.className = 'dialog-actions';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'button';
  cancel.textContent = 'Cancel';
  cancel.addEventListener('click', () => dialog.close());
  const save = document.createElement('button');
  save.type = 'submit';
  save.className = 'button primary';
  save.textContent = 'Save changes';
  actions.append(cancel, save);
  form.append(actions);
  form.onsubmit = async (event) => {
    event.preventDefault();
    const values = {};
    fields.forEach((field) => { values[field] = inputMap.get(field).value; });
    if (values.aadhaarNumber) {
      const digits = values.aadhaarNumber.replace(/\D/g, '');
      if (digits.length < 12) { error.textContent = 'Enter all 12 digits of your Aadhaar number.'; return; }
      if (digits[0] < '2') { error.textContent = 'Enter a valid Aadhaar number.'; return; }
      if (!EmployeeDetailsShared.isValidAadhaar(digits)) {
        error.textContent = "This Aadhaar number doesn't look right. Please check and try again.";
        return;
      }
    }
    try {
      employeeDetailsAdminRecord = await api(`/api/admin/employees/${encodeURIComponent(data.employee.id)}/details`, requestOptions('PUT', {
        version: data.version,
        ...values,
      }));
      dialog.close();
      renderAdminEmployeeDetails();
      await refreshProfileCompletionAdmin();
    } catch (requestError) {
      error.textContent = requestError.message;
      if (requestError.payload?.code === 'VERSION_CONFLICT'
        && window.confirm('This record was changed by someone else. Reload to continue.')) {
        dialog.close();
        await loadAdminEmployeeDetails(data.employee.id, { quiet: true });
      }
    }
  };
  dialog.showModal();
}

function formatAadhaarInput(event) {
  const input = event.currentTarget;
  const before = input.value.slice(0, input.selectionStart).replace(/\D/g, '').length;
  const digits = input.value.replace(/\D/g, '').slice(0, 12);
  input.value = EmployeeDetailsShared.formatAadhaar(digits);
  let caret = 0;
  let seen = 0;
  while (caret < input.value.length && seen < before) {
    if (/\d/.test(input.value[caret])) seen += 1;
    caret += 1;
  }
  if (seen === 4 || seen === 8) caret += 1;
  input.setSelectionRange(Math.min(caret, input.value.length), Math.min(caret, input.value.length));
}

async function uploadAdminProfileDocument(employeeId, kind, file, card, button, status) {
  const originalLabel = button.textContent;
  button.disabled = true;
  button.textContent = 'Uploading…';
  setUploadBusy(button, true);
  card.classList.add('is-uploading');
  card.setAttribute('aria-busy', 'true');
  status.hidden = false;
  status.classList.add('is-loading');
  try {
    const uploadFile = await normalizeProfileDocument(file);
    if (uploadFile.size > 2 * 1024 * 1024) throw new Error('Choose a document no larger than 2 MB.');
    await api(`/api/admin/employees/${encodeURIComponent(employeeId)}/documents/${encodeURIComponent(kind)}`, {
      method: 'PUT',
      body: uploadFile,
      headers: { 'Content-Type': 'application/pdf', 'X-File-Name': uploadFile.name.replace(/[^A-Za-z0-9._ -]/g, '_') },
    });
    await loadAdminEmployeeDetails(employeeId, { quiet: true });
    await refreshProfileCompletionAdmin();
    return true;
  } catch (error) {
    showToast(error.message);
    return false;
  } finally {
    button.textContent = originalLabel;
    button.disabled = false;
    setUploadBusy(button, false);
    card.classList.remove('is-uploading');
    card.removeAttribute('aria-busy');
    status.hidden = true;
    status.classList.remove('is-loading');
  }
}

async function deleteAdminProfileDocument(employeeId, kind) {
  try {
    await api(`/api/admin/employees/${encodeURIComponent(employeeId)}/documents/${encodeURIComponent(kind)}`, { method: 'DELETE' });
    await loadAdminEmployeeDetails(employeeId, { quiet: true });
    await refreshProfileCompletionAdmin();
  } catch (error) {
    showToast(error.message);
  }
}

async function sendProfileReminder(employeeIds) {
  try {
    const result = await api('/api/admin/profile-completion/remind', requestOptions('POST', { employeeIds }));
    showToast(`Sent a reminder to ${result.remindedCount} employee${result.remindedCount === 1 ? '' : 's'}.`);
    selectedProfileReminderIds.clear();
    $('#remindSelectedEmployeesButton').hidden = true;
    await refreshProfileCompletionAdmin();
  } catch (error) {
    showToast(error.message);
  }
}

function profileAdminDialog(title, description, fields, onSubmit) {
  const dialog = $('#formDialog');
  const form = $('#formDialogContent');
  form.replaceChildren();
  dialog.classList.remove('employee-create-dialog', 'employee-details-dialog', 'employee-history-dialog', 'profile-picture-dialog');
  addProfileText(form, 'h2', title);
  if (description) addProfileText(form, 'p', description, 'dialog-description');
  const controls = {};
  fields.forEach((field) => {
    const label = document.createElement('label');
    label.className = 'field-label';
    label.textContent = field.label;
    let input;
    if (field.options) {
      input = document.createElement('select');
      input.className = 'input';
      field.options.forEach((optionValue) => {
        const option = document.createElement('option');
        option.value = typeof optionValue === 'string' ? optionValue : optionValue.value;
        option.textContent = typeof optionValue === 'string' ? optionValue : optionValue.label;
        input.append(option);
      });
    } else {
      input = document.createElement(field.multiline ? 'textarea' : 'input');
      input.className = 'input';
      if (!field.multiline) input.type = field.type || 'text';
      if (field.maxlength) input.maxLength = field.maxlength;
      if (field.min) input.min = field.min;
      if (field.max) input.max = field.max;
    }
    input.value = field.value || '';
    label.append(input);
    form.append(label);
    controls[field.name] = input;
  });
  const error = addProfileText(form, 'p', '', 'form-error');
  error.setAttribute('role', 'alert');
  const actions = document.createElement('div');
  actions.className = 'dialog-actions';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'button';
  cancel.textContent = 'Cancel';
  cancel.addEventListener('click', () => dialog.close());
  const submit = document.createElement('button');
  submit.type = 'submit';
  submit.className = 'button primary';
  submit.textContent = 'Save';
  actions.append(cancel, submit);
  form.append(actions);
  form.onsubmit = async (event) => {
    event.preventDefault();
    try {
      const values = Object.fromEntries(Object.entries(controls).map(([name, input]) => [name, input.value]));
      await onSubmit(values);
      dialog.close();
      await loadAdminEmployeeDetails(employeeDetailsAdminEmployeeId, { quiet: true });
      await refreshProfileCompletionAdmin();
    } catch (requestError) {
      error.textContent = requestError.message;
    }
  };
  dialog.showModal();
}

function openProfileDeadlineExtension(employeeId) {
  profileAdminDialog('Extend completion deadline', 'Choose an extension from 1 to 14 days.', [
    { name: 'days', label: 'Extension', options: Array.from({ length: 14 }, (_, index) => String(index + 1)) },
  ], async ({ days }) => {
    await api(`/api/admin/employees/${encodeURIComponent(employeeId)}/extend`, requestOptions('POST', { days: Number(days) }));
  });
}

function openProfileUnlock(employeeId) {
  profileAdminDialog('Unlock employee details', 'The employee can edit their details again. The submitted record remains available to administrators.', [
    { name: 'reason', label: 'Reason', multiline: true, maxlength: 300 },
  ], async ({ reason }) => {
    await api(`/api/admin/employees/${encodeURIComponent(employeeId)}/unlock`, requestOptions('POST', { reason }));
  });
}

function openEmploymentStatusDialog(employee) {
  const today = profileTodayIST();
  const latestDate = addProfileCalendarDays(today, 90);
  profileAdminDialog('Change employment status', 'Attendance history is kept. Access ends after the last working day.', [
    { name: 'status', label: 'Employment status', options: ['Active', 'Resigned', 'Terminated'], value: employee.endDate ? employee.employmentStatus : 'Active' },
    { name: 'endDate', label: 'Last working day', type: 'date', value: employee.endDate || today, min: employee.joiningDate, max: latestDate },
    { name: 'reason', label: 'Reason (administrator only)', multiline: true, maxlength: 300, value: employee.endReason },
  ], async ({ status, endDate, reason }) => {
    if (status === 'Active' && employee.endDate
      && employee.endDate < today && !window.confirm('Reinstate this employee and clear the previous end date and reason?')) {
      throw new Error('Reinstatement was not confirmed.');
    }
    await api(`/api/admin/employees/${encodeURIComponent(employee.id)}/employment`, requestOptions('POST', {
      status,
      ...(status === 'Active' ? {} : { endDate, reason }),
    }));
  });
}

function openProfileCompletionSettings() {
  if (!employeeDetailsAdminData) return;
  profileAdminDialog('Profile completion enforcement', 'Off: no deadline. Warn only: show reminders. Block: after the deadline, employees cannot check in until they submit; check-out remains available.', [
    { name: 'profileEnforcement', label: 'Mode', options: [
      { value: 'off', label: 'Off' },
      { value: 'warn', label: 'Warn only' },
      { value: 'block', label: 'Block attendance after the deadline' },
    ], value: employeeDetailsAdminData.profileEnforcement },
  ], async ({ profileEnforcement }) => {
    const labels = { off: 'Off', warn: 'Warn only', block: 'Block attendance after the deadline' };
    if (!window.confirm(`Set enforcement to ${labels[profileEnforcement]}? This applies to active employees who have not submitted details.`)) {
      throw new Error('The setting was not changed.');
    }
    await api('/api/admin/profile-enforcement', requestOptions('POST', { profileEnforcement }));
  });
}

function exportProfileCompletionCsv() {
  if (currentUser?.role !== 'admin' || !employeeDetailsAdminData) return;
  const rows = [
    [{ value: 'Employee ID' }, { value: 'Employee' }, { value: 'Completion status' }, { value: 'Due at' }, { value: 'Employment status' }],
    ...(employeeDetailsAdminData.employees || []).map((employee) => [
      { value: employee.employeeId }, { value: employee.name }, { value: profileStatusLabel(employee.status) },
      { value: employee.dueAt || '' }, { value: employee.employmentStatus },
    ]),
  ];
  downloadCsv('Employee-Profile-Completion.csv', rows);
}

async function showFreshInstallDialog() {
  if (!currentUser || !$('#authScreen').hidden || isPwaInstalled()) return;
  if (isInstructionInstallBrowser()) {
    if (hasRecentInstallConfirmation()) return;
  } else if (!deferredInstallPrompt) {
    await new Promise((resolve) => {
      installPromptWaitResolve = resolve;
      installPromptWaitTimer = window.setTimeout(() => {
        installPromptWaitTimer = null;
        installPromptWaitResolve = null;
        resolve();
      }, 3000);
    });
    if (!deferredInstallPrompt || !freshSignInPending || !currentUser || currentUser.mustChangePassword) return;
  }
  updateInstallExperience();
  const dialog = $('#installInstructionsSheet');
  dialog.showModal();
  await waitForDialogClose(dialog);
}

async function runPostLoginDialogQueue() {
  if (!freshSignInPending || postLoginDialogQueueRunning || !currentUser || currentUser.mustChangePassword) return;
  postLoginDialogQueueRunning = true;
  try {
    await showPasswordReminderIfDue(currentUser.passwordReminderDue);
    await waitForDialogClose($('#formDialog'));
    await queueEmployeeDetailsDialog();
    if (currentUser.role === 'employee') {
      await refreshNotifications({ silentError: true });
      const important = notificationItems.filter((item) => item.type === 'announcement'
        && item.priority === 'important' && !item.acknowledged);
      for (const item of important) {
        if (!freshSignInPending || !currentUser) break;
        await showImportantAnnouncement(item);
      }
    }
    if (freshSignInPending) await showFreshInstallDialog();
  } finally {
    freshSignInPending = false;
    postLoginDialogQueueRunning = false;
    window.YitranBirthdays?.onDialogQueueFinished();
  }
}

function setPage(pageId) {
  if (['employees', 'employeeDetails', 'holidays', 'locations', 'announcements', 'fieldReview'].includes(pageId) && currentUser?.role !== 'admin') return;
  const returnFocusToMenu = window.matchMedia('(max-width: 760px)').matches
    && $('#sidebar').classList.contains('open');
  const previousPage = $('.page.active')?.id;
  $('#appRoot').classList.toggle('overview-active', pageId === 'overview');
  if (previousPage !== pageId) {
    if (previousPage === 'locations') {
      hideLocationEditor();
      destroyLocationsMap();
    }
    if (previousPage === 'fieldReview') destroyReviewMaps();
  }
  $$('.page').forEach((page) => page.classList.toggle('active', page.id === pageId));
  $$('.nav-button').forEach((button) => {
    const active = button.dataset.page === pageId;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  $('#breadcrumbPage').textContent = ({
    overview: 'Overview',
    attendance: 'Attendance',
    profile: 'Profile',
    employees: 'Employees',
    holidays: 'Holidays & Sundays',
    locations: 'Locations',
    announcements: 'Announcements',
    employeeDetails: 'Employee details',
    fieldReview: 'Attendance review',
  })[pageId] || 'Workspace';
  setSidebarOpen(false);
  if (returnFocusToMenu) $('#menuButton').focus();
  window.scrollTo(0, 0);
  if (pageId === 'locations') openLocationsPage();
  if (pageId === 'announcements') refreshAnnouncementAdminList();
  if (pageId === 'employeeDetails') void refreshProfileCompletionAdmin();
  if (pageId === 'fieldReview') refreshFieldReview();
  if (pageId === 'profile' && currentUser?.role === 'employee') void refreshEmployeeDetails({ quiet: true });
  syncProfileDeadlineTicker();
}

function addAnnouncementText(element, tag, text, className = '') {
  const child = document.createElement(tag);
  if (className) child.className = className;
  child.textContent = text;
  element.append(child);
  return child;
}

function announcementDateLabel(value) {
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? 'Expiry unavailable' : new Date(timestamp).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short',
  });
}

function renderAnnouncementAdminList() {
  const list = $('#announcementAdminList');
  list.replaceChildren();
  const visible = announcementItems.filter((item) => item.status === announcementStatusTab);
  if (!visible.length) {
    addAnnouncementText(list, 'p', `No ${announcementStatusTab} announcements.`, 'empty-state');
    return;
  }
  visible.forEach((announcement) => {
    const card = document.createElement('article');
    card.className = 'announcement-admin-card';
    const header = document.createElement('div');
    header.className = 'announcement-admin-card-heading';
    addAnnouncementText(header, 'h2', announcement.title);
    addAnnouncementText(header, 'span', announcement.status, `announcement-status status-${announcement.status}`);
    card.append(header);
    if (announcement.priority === 'important') addAnnouncementText(card, 'span', 'Important', 'important-chip');
    addAnnouncementText(card, 'p', announcement.body, 'announcement-admin-message');
    addAnnouncementText(card, 'p', `${announcement.status === 'scheduled' ? 'Starts' : 'Expires'} ${announcementDateLabel(announcement.status === 'scheduled' ? announcement.startsAt : announcement.expiresAt)}`, 'announcement-expiry');
    addAnnouncementText(card, 'p', `Seen by ${announcement.seenCount} of ${announcement.totalEmployees}`, 'announcement-seen');
    if (announcement.attachment) addAnnouncementText(card, 'p', `Attachment · ${announcement.attachment.name}`, 'announcement-expiry');
    const actions = document.createElement('div');
    actions.className = 'announcement-admin-actions';
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'button';
    edit.textContent = 'Edit';
    edit.addEventListener('click', () => openAnnouncementEditor(announcement));
    actions.append(edit);
    if (announcement.status !== 'ended') {
      const end = document.createElement('button');
      end.type = 'button';
      end.className = 'button';
      end.textContent = 'End now';
      end.addEventListener('click', async () => {
        if (!window.confirm(`End “${announcement.title}” now?`)) return;
        try {
          await api(`/api/admin/announcements/${encodeURIComponent(announcement.id)}`, requestOptions('PATCH', { endedAt: new Date().toISOString() }));
          await refreshAnnouncementAdminList();
        } catch (error) {
          showToast(error.message);
        }
      });
      actions.append(end);
    }
    card.append(actions);
    list.append(card);
  });
}

async function refreshAnnouncementAdminList() {
  if (currentUser?.role !== 'admin') return;
  const list = $('#announcementAdminList');
  list.replaceChildren();
  addAnnouncementText(list, 'p', 'Loading announcements…', 'empty-state');
  try {
    const result = await api('/api/admin/announcements');
    announcementItems = result.announcements || [];
    renderAnnouncementAdminList();
  } catch (error) {
    list.replaceChildren();
    const message = addAnnouncementText(list, 'p', error.message, 'form-error');
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'text-button';
    retry.textContent = 'Retry';
    retry.addEventListener('click', refreshAnnouncementAdminList);
    list.append(message, retry);
  }
}

function updateAnnouncementPreview() {
  $('#announcementBodyCounter').textContent = `${$('#announcementBody').value.length} / 1000`;
  $('#announcementPreviewTitle').textContent = $('#announcementTitle').value || 'Announcement title';
  $('#announcementPreviewBody').textContent = $('#announcementBody').value || 'Your message preview appears here.';
  $('#announcementPreviewImportant').hidden = $('#announcementPriority').value !== 'important';
  const duration = $('#announcementDuration').value;
  $('#announcementUntilDate').hidden = duration !== 'until';
  $('#announcementStartsAt').hidden = $('input[name="announcementStart"]:checked').value !== 'scheduled';
  const file = selectedAnnouncementFile;
  const filePreview = $('#announcementFilePreview');
  filePreview.replaceChildren();
  if (file) {
    filePreview.hidden = false;
    addAnnouncementText(filePreview, 'span', `${file.name} · ${formatNotificationBytes(file.size)}`);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'text-button';
    remove.textContent = 'Remove';
    remove.addEventListener('click', () => {
      selectedAnnouncementFile = null;
      $('#announcementAttachment').value = '';
      updateAnnouncementPreview();
    });
    filePreview.append(remove);
  } else if (editingAnnouncementId) {
    const current = announcementItems.find((item) => item.id === editingAnnouncementId)?.attachment;
    if (current) {
      filePreview.hidden = false;
      addAnnouncementText(filePreview, 'span', removeAnnouncementAttachment
        ? `Will remove: ${current.name}` : `Attached: ${current.name}`);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'text-button';
      remove.textContent = removeAnnouncementAttachment ? 'Undo' : 'Remove';
      remove.addEventListener('click', () => {
        removeAnnouncementAttachment = !removeAnnouncementAttachment;
        updateAnnouncementPreview();
      });
      filePreview.append(remove);
    } else {
      filePreview.hidden = true;
    }
  } else {
    filePreview.hidden = true;
  }
  const endText = duration === 'until' && $('#announcementUntilDate').value
    ? `Until ${$('#announcementUntilDate').value} (IST)`
    : `For ${duration === '30' ? '1 month' : `${duration} day${duration === '1' ? '' : 's'}`}`;
  $('#announcementPreviewExpiry').textContent = endText;
}

function openAnnouncementEditor(announcement = null) {
  editingAnnouncementId = announcement?.id || null;
  selectedAnnouncementFile = null;
  removeAnnouncementAttachment = false;
  const form = $('#announcementEditorForm');
  form.reset();
  $('#announcementEditorTitle').textContent = announcement ? 'Edit announcement' : 'New announcement';
  $('#announcementStartFields').hidden = Boolean(announcement);
  $('#announcementPriority').disabled = Boolean(announcement);
  $('#announcementEditorError').textContent = '';
  $('#announcementAttachment').value = '';
  $('#announcementUntilDate').value = '';
  $('#announcementStartsAt').value = '';
  if (announcement) {
    $('#announcementTitle').value = announcement.title;
    $('#announcementBody').value = announcement.body;
    $('#announcementPriority').value = announcement.priority;
    $('#announcementDuration').value = 'until';
    const expiry = new Date(announcement.expiresAt);
    $('#announcementUntilDate').value = dateKey(expiry);
    initialAnnouncementExpiryDate = $('#announcementUntilDate').value;
    const start = new Date(announcement.startsAt);
    if (start > new Date()) {
      $('input[name="announcementStart"][value="scheduled"]').checked = true;
      const local = new Date(start.getTime() - start.getTimezoneOffset() * 60000);
      $('#announcementStartsAt').value = local.toISOString().slice(0, 16);
    } else {
      $('input[name="announcementStart"][value="now"]').checked = true;
    }
  } else {
    initialAnnouncementExpiryDate = '';
  }
  updateAnnouncementPreview();
  $('#announcementEditorDialog').showModal();
}

async function publishAnnouncement(event) {
  event.preventDefault();
  const form = event.currentTarget;
  if (!form.reportValidity()) return;
  const editing = Boolean(editingAnnouncementId);
  const priority = $('#announcementPriority').value;
  if (!editing && priority === 'important'
    && !window.confirm('Publish this as an Important announcement? Employees will also see it as a popup after signing in.')) return;
  const duration = $('#announcementDuration').value;
  const startMode = $('input[name="announcementStart"]:checked').value;
  const payload = {
    title: $('#announcementTitle').value,
    body: $('#announcementBody').value,
  };
  let expiresAt;
  if (duration === 'until') {
    if (!$('#announcementUntilDate').value) {
      $('#announcementEditorError').textContent = 'Choose an end date.';
      return;
    }
    const untilDate = $('#announcementUntilDate').value;
    if (!editing) payload.untilDate = untilDate;
    expiresAt = new Date(`${untilDate}T18:29:59.999Z`);
  } else {
    if (!editing) payload.durationDays = Number(duration);
    const existing = editingAnnouncementId && announcementItems.find((item) => item.id === editingAnnouncementId);
    const start = editing && existing ? new Date(existing.startsAt)
      : startMode === 'scheduled' ? new Date($('#announcementStartsAt').value) : new Date();
    expiresAt = new Date(start.getTime() + payload.durationDays * 86400000);
  }
  if (!editing && startMode === 'scheduled') {
    if (!$('#announcementStartsAt').value) {
      $('#announcementEditorError').textContent = 'Choose the scheduled start date and time.';
      return;
    }
    payload.startsAt = new Date($('#announcementStartsAt').value).toISOString();
  }
  if (editing && (duration !== 'until' || $('#announcementUntilDate').value !== initialAnnouncementExpiryDate)) {
    payload.expiresAt = expiresAt.toISOString();
  }
  else payload.priority = priority;
  if (editing && removeAnnouncementAttachment && !selectedAnnouncementFile) payload.attachment = null;
  const submit = form.querySelector('button[type="submit"]');
  const uploadStatus = $('#announcementUploadStatus');
  const originalSubmitText = submit.textContent;
  submit.disabled = true;
  submit.textContent = selectedAnnouncementFile ? 'Uploading…' : 'Publishing…';
  setUploadBusy(submit, true);
  form.setAttribute('aria-busy', 'true');
  if (selectedAnnouncementFile) {
    uploadStatus.hidden = false;
    uploadStatus.classList.add('is-loading');
    uploadStatus.setAttribute('aria-busy', 'true');
    uploadStatus.textContent = 'Publishing announcement…';
  }
  $('#announcementEditorError').textContent = '';
  try {
    let result;
    if (editing) {
      result = await api(`/api/admin/announcements/${encodeURIComponent(editingAnnouncementId)}`, requestOptions('PATCH', payload));
    } else {
      result = await api('/api/admin/announcements', requestOptions('POST', payload));
      editingAnnouncementId = result.announcement.id;
      announcementItems.push(result.announcement);
    }
    if (selectedAnnouncementFile) {
      if (selectedAnnouncementFile.size > 2 * 1024 * 1024) throw new Error('Attachments must be 2 MB or smaller.');
      uploadStatus.textContent = 'Uploading attachment…';
      const response = await fetch(`/api/admin/announcements/${encodeURIComponent(result.announcement.id)}/attachment`, {
        method: 'PUT',
        credentials: 'same-origin',
        headers: {
          'Content-Type': selectedAnnouncementFile.type || 'application/octet-stream',
          'X-File-Name': selectedAnnouncementFile.name,
        },
        body: selectedAnnouncementFile,
      });
      const attachmentResult = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(attachmentResult.error || 'Attachment could not be uploaded.');
      uploadStatus.textContent = 'Finishing up…';
    }
    $('#announcementEditorDialog').close();
    await refreshAnnouncementAdminList();
    showToast(editing ? 'Announcement updated.' : 'Announcement published.');
  } catch (error) {
    $('#announcementEditorError').textContent = error.message;
  } finally {
    submit.disabled = false;
    submit.textContent = originalSubmitText;
    setUploadBusy(submit, false);
    form.removeAttribute('aria-busy');
    uploadStatus.hidden = true;
    uploadStatus.classList.remove('is-loading');
    uploadStatus.removeAttribute('aria-busy');
  }
}

function addTileLayer(map, container) {
  container.parentElement?.querySelector('.map-tile-warning')?.remove();
  const tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '© OpenStreetMap contributors',
    referrerPolicy: 'strict-origin-when-cross-origin',
  }).addTo(map);
  let warningShown = false;
  tiles.on('tileerror', () => {
    if (warningShown) return;
    warningShown = true;
    const warning = document.createElement('p');
    warning.className = 'map-tile-warning';
    warning.textContent = 'Map tiles are unavailable. You can still set the office coordinates manually.';
    container.parentElement?.append(warning);
  });
  return tiles;
}

function createMapTooltip(text) {
  const tooltip = document.createElement('span');
  tooltip.textContent = text;
  return tooltip;
}

async function initLocationsMap() {
  if (locationsMap || !$('#locationsMap') || !$('#locations').classList.contains('active')) return;
  const container = $('#locationsMap');
  container.textContent = 'Loading map…';
  try { await loadLeaflet(); } catch (error) { container.textContent = error.message; return; }
  const initialLocation = locations.find((location) => location.active) || locations[0];
  const initialCenter = initialLocation
    ? [initialLocation.latitude, initialLocation.longitude]
    : [23.841758, 91.28048];
  locationsMap = L.map(container, { zoomAnimation: false }).setView(initialCenter, initialLocation ? 13 : 14);
  addTileLayer(locationsMap, container);
  locationsMap.on('click', (event) => {
    if ($('#locationEditorPanel').hidden) openLocationEditor(null, event.latlng);
    else setLocationCenter(event.latlng);
  });
  renderLocationCircles();
  if (locationCircleLayer?.getLayers().length) {
    locationsMap.fitBounds(locationCircleLayer.getBounds(), { maxZoom: 15, padding: [24, 24] });
  }
  window.requestAnimationFrame(() => locationsMap?.invalidateSize());
}

function renderLocationCircles() {
  if (!locationsMap) return;
  if (locationCircleLayer) locationsMap.removeLayer(locationCircleLayer);
  locationCircleLayer = L.featureGroup();
  locations.forEach((location) => {
    const active = location.active !== false;
    const circle = L.circle([location.latitude, location.longitude], {
      radius: location.radiusMeters,
      color: active ? '#176b4d' : '#737d76',
      fillColor: active ? '#3d9b6b' : '#909a93',
      fillOpacity: active ? 0.13 : 0.04,
      weight: 2,
      dashArray: active ? null : '7 6',
    });
    circle.bindTooltip(createMapTooltip(location.name));
    circle.on('click', () => focusLocation(location.id));
    circle.addTo(locationCircleLayer);
  });
  locationCircleLayer.addTo(locationsMap);
}

function initLocationPreview() {
  if (!locationsMap || locationPreviewMarker) return;
  locationPreviewMarker = L.marker(locationsMap.getCenter(), { draggable: true, opacity: 0.85 }).addTo(locationsMap);
  locationPreviewMarker.on('dragend', () => setLocationCenter(locationPreviewMarker.getLatLng()));
}

function setLocationCenter(position) {
  if ($('#locationEditorPanel').hidden) openLocationEditor(null, position);
  $('#locationLatitude').value = String(position.lat);
  $('#locationLongitude').value = String(position.lng);
  updateLocationPreview();
}

function updateLocationPreview() {
  if (!locationsMap || $('#locationEditorPanel').hidden) return;
  const latitude = Number($('#locationLatitude').value);
  const longitude = Number($('#locationLongitude').value);
  const radiusMeters = Number($('#locationRadius').value);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90
    || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) return;
  initLocationPreview();
  const center = [latitude, longitude];
  locationPreviewMarker.setLatLng(center);
  if (Number.isInteger(radiusMeters) && radiusMeters >= 20 && radiusMeters <= 5000) {
    if (!locationPreviewCircle) {
      locationPreviewCircle = L.circle(center, {
        radius: radiusMeters,
        color: '#b57c22',
        fillColor: '#e3b454',
        fillOpacity: 0.14,
        dashArray: '5 5',
      }).addTo(locationsMap);
    } else {
      locationPreviewCircle.setLatLng(center);
      locationPreviewCircle.setRadius(radiusMeters);
    }
  } else if (locationPreviewCircle) {
    locationsMap.removeLayer(locationPreviewCircle);
    locationPreviewCircle = null;
  }
}

async function openLocationEditor(location = null, center = null) {
  if (!locationsMap && $('#locations').classList.contains('active')) {
    await initLocationsMap();
  }
  editingLocationId = location?.id || null;
  originalLocationValues = location ? {
    name: location.name,
    latitude: location.latitude,
    longitude: location.longitude,
    radiusMeters: location.radiusMeters,
  } : null;
  const mapCenter = center || location && { lat: location.latitude, lng: location.longitude }
    || locationsMap?.getCenter() || { lat: 23.842863, lng: 91.276013 };
  $('#locationEditorPanel').hidden = false;
  $('#locationEditorTitle').textContent = location ? 'Edit office area' : 'Add office area';
  $('#saveLocationButton').textContent = location ? 'Save changes' : 'Create location';
  $('#locationName').value = location?.name || '';
  $('#locationLatitude').value = String(location?.latitude ?? mapCenter.lat);
  $('#locationLongitude').value = String(location?.longitude ?? mapCenter.lng);
  $('#locationRadius').value = String(location?.radiusMeters ?? 500);
  $('#locationFormError').textContent = '';
  initLocationPreview();
  updateLocationPreview();
  if (locationsMap) locationsMap.panTo(mapCenter);
  window.requestAnimationFrame(() => $('#locationEditorPanel').scrollIntoView({ behavior: 'smooth', block: 'nearest' }));
}

function hideLocationEditor() {
  $('#locationEditorPanel').hidden = true;
  $('#locationForm').reset();
  $('#locationFormError').textContent = '';
  editingLocationId = null;
  originalLocationValues = null;
  if (locationsMap && locationPreviewMarker) locationsMap.removeLayer(locationPreviewMarker);
  if (locationsMap && locationPreviewCircle) locationsMap.removeLayer(locationPreviewCircle);
  locationPreviewMarker = null;
  locationPreviewCircle = null;
}

function validateLocationForm() {
  const name = $('#locationName').value.trim();
  const latitudeText = $('#locationLatitude').value.trim();
  const longitudeText = $('#locationLongitude').value.trim();
  const radiusText = $('#locationRadius').value.trim();
  const latitude = Number(latitudeText);
  const longitude = Number(longitudeText);
  const radiusMeters = Number(radiusText);
  if (!name || name.length > 80 || /[\u0000-\u001f\u007f-\u009f]/.test(name)
    || !latitudeText || !longitudeText || !radiusText
    || !Number.isFinite(latitude) || latitude < -90 || latitude > 90
    || !Number.isFinite(longitude) || longitude < -180 || longitude > 180
    || !Number.isInteger(radiusMeters) || radiusMeters < 20 || radiusMeters > 5000) {
    throw new Error('Enter a name (1–80 characters), valid coordinates, and a whole-number radius from 20 to 5000 metres.');
  }
  return { name, latitude, longitude, radiusMeters };
}

function locationErrorMessage(error) {
  const messages = {
    DUPLICATE_NAME: 'An active office area already uses that name.',
    LAST_ACTIVE_LOCATION: 'At least one office area must remain active.',
    LOCATION_IN_USE: 'This office area is linked to attendance history and cannot be deleted. Deactivate it instead.',
    NO_CHANGES: 'No location details changed.',
    INVALID_LOCATION: 'Check the location name, coordinates, and radius.',
    LOCATION_NOT_FOUND: 'This location no longer exists. Refresh and try again.',
  };
  return messages[error.payload?.code] || error.message;
}

async function reloadLocations() {
  const result = await api('/api/admin/locations');
  locations = result.locations || [];
  renderLocationsPage();
}

async function openLocationsPage() {
  try {
    await reloadLocations();
  } catch (error) {
    showToast(error.message);
  }
}

function renderLocationsPage() {
  const ordered = locations.slice().sort((left, right) => Number(right.active) - Number(left.active)
    || left.name.localeCompare(right.name));
  const activeCount = locations.filter((location) => location.active).length;
  $('#locationSummary').textContent = `${activeCount} active · ${locations.length} total`;
  $('#locationRows').innerHTML = ordered.map((location) => {
    const hasHistory = records.some((record) => [record.checkIn, record.checkOut].some((punch) => (
      punch && (punch.locationId === location.id || punch.nearestLocationId === location.id)
    )));
    const isLastActive = location.active && activeCount <= 1;
    const deleteReason = hasHistory
      ? 'Attendance history references this location. Deactivate it instead.'
      : isLastActive
        ? 'At least one active location must remain.'
        : `Permanently delete ${location.name}.`;
    return `<article class="location-row ${location.active ? '' : 'location-inactive'}">
      <button class="location-focus" type="button" data-location-id="${escapeHtml(location.id)}">
        <strong>${escapeHtml(location.name)}${location.active ? '' : '<span class="inactive-chip">Inactive</span>'}</strong>
        <small>${escapeHtml(location.radiusMeters)} m radius · ${escapeHtml(location.latitude)}, ${escapeHtml(location.longitude)}</small>
      </button>
      <div class="location-actions">
        <button class="event-action edit-location" type="button" data-location-id="${escapeHtml(location.id)}">Edit</button>
        <button class="event-action toggle-location" type="button" data-location-id="${escapeHtml(location.id)}" data-active="${location.active ? 'false' : 'true'}">${location.active ? 'Deactivate' : 'Reactivate'}</button>
        <button class="event-action delete-location" type="button" data-location-id="${escapeHtml(location.id)}" aria-label="${escapeHtml(`Delete ${location.name}. ${deleteReason}`)}" title="${escapeHtml(deleteReason)}" ${hasHistory || isLastActive ? 'disabled' : ''}>Delete</button>
      </div>
    </article>`;
  }).join('') || '<p class="empty-state">No office locations are configured.</p>';
  $$('.location-focus').forEach((button) => button.addEventListener('click', () => focusLocation(button.dataset.locationId)));
  $$('.edit-location').forEach((button) => button.addEventListener('click', () => {
    const location = locations.find((item) => item.id === button.dataset.locationId);
    if (location) openLocationEditor(location);
  }));
  $$('.toggle-location').forEach((button) => button.addEventListener('click', () => {
    updateLocationActive(button.dataset.locationId, button.dataset.active === 'true');
  }));
  $$('.delete-location').forEach((button) => button.addEventListener('click', () => {
    deleteLocation(button.dataset.locationId);
  }));
  if ($('#locations').classList.contains('active')) {
    if (!locationsMap) initLocationsMap();
    else renderLocationCircles();
  }
}

function focusLocation(locationId) {
  const location = locations.find((item) => item.id === locationId);
  if (!location || !locationsMap) return;
  locationsMap.setView([location.latitude, location.longitude], Math.max(locationsMap.getZoom(), 16));
}

function hideTileWarning(container) {
  container.parentElement?.querySelector('.map-tile-warning')?.remove();
}

function destroyLocationsMap() {
  if (locationsMap) locationsMap.remove();
  locationsMap = null;
  locationCircleLayer = null;
  locationPreviewMarker = null;
  locationPreviewCircle = null;
  hideTileWarning($('#locationsMap'));
}

async function updateLocationActive(locationId, active) {
  if (!active && !window.confirm('Deactivate this office area? Existing attendance records will keep their saved site details.')) return;
  try {
    await api(`/api/admin/locations/${encodeURIComponent(locationId)}`, requestOptions('PATCH', { active }));
    await reloadLocations();
    showToast(active ? 'Office area reactivated.' : 'Office area deactivated.');
  } catch (error) {
    showToast(locationErrorMessage(error));
  }
}

async function deleteLocation(locationId) {
  const location = locations.find((item) => item.id === locationId);
  if (!location || !window.confirm(`Permanently delete "${location.name}"? This action cannot be undone.`)) return;
  try {
    await api(`/api/admin/locations/${encodeURIComponent(locationId)}`, requestOptions('DELETE'));
    await reloadLocations();
    showToast(`${location.name} deleted.`);
  } catch (error) {
    showToast(locationErrorMessage(error));
  }
}

async function saveLocation(event) {
  event.preventDefault();
  $('#locationFormError').textContent = '';
  let values;
  try {
    values = validateLocationForm();
  } catch (error) {
    $('#locationFormError').textContent = error.message;
    return;
  }
  const isEdit = Boolean(editingLocationId);
  const fields = ['name', 'latitude', 'longitude', 'radiusMeters'];
  const body = isEdit
    ? Object.fromEntries(fields.filter((field) => values[field] !== originalLocationValues[field]).map((field) => [field, values[field]]))
    : values;
  if (isEdit && !Object.keys(body).length) {
    $('#locationFormError').textContent = 'No location details changed.';
    return;
  }
  const button = $('#saveLocationButton');
  button.disabled = true;
  const originalText = button.textContent;
  button.textContent = 'Saving…';
  try {
    const route = isEdit ? `/api/admin/locations/${encodeURIComponent(editingLocationId)}` : '/api/admin/locations';
    await api(route, requestOptions(isEdit ? 'PATCH' : 'POST', body));
    hideLocationEditor();
    await reloadLocations();
    showToast(isEdit ? 'Office area updated.' : 'Office area created.');
  } catch (error) {
    $('#locationFormError').textContent = locationErrorMessage(error);
  } finally {
    button.disabled = false;
    button.textContent = originalText;
  }
}

async function useCurrentLocationForOffice() {
  $('#locationFormError').textContent = '';
  try {
    const position = await currentLocation();
    setLocationCenter({ lat: position.latitude, lng: position.longitude });
    locationsMap?.panTo([position.latitude, position.longitude]);
  } catch (error) {
    $('#locationFormError').textContent = error.message;
  }
}

function destroyReviewMaps() {
  reviewMaps.forEach(({ map, container }) => {
    map.remove();
    hideTileWarning(container);
  });
  reviewMaps = [];
}

function reviewCardHtml(item, index) {
  const punch = item.punchData || {};
  const mode = punchState(punch).mode;
  const attendanceType = mode === 'field' ? 'Field attendance' : 'Office attendance';
  const fieldActivityLabel = mode === 'field' ? fieldActivityShortLabel(punch) : '';
  const reviewReason = mode === 'field'
    ? fieldActivityLabel || 'No activity was selected'
    : punch.reviewReason || 'Special-day check-in';
  const fieldActivityDetails = mode === 'field' && punch.fieldActivity === 'other' && punch.fieldReason
    ? `<div><strong>Activity details</strong><br>${escapeHtml(punch.fieldReason)}</div>`
    : '';
  const nearest = punch.nearestLocationName
    ? `${punch.nearestLocationName} · ${Number.isFinite(punch.distanceMeters) ? `${punch.distanceMeters} m` : 'distance unavailable'}`
    : 'No active office location is available nearby';
  const accuracy = Number.isFinite(punch.accuracy) ? `${punch.accuracy} m` : 'Unavailable';
  const photo = punch.photoUrl
    ? `<button class="review-selfie-thumbnail" type="button" aria-label="View attendance photo for ${escapeHtml(item.employeeName)}" data-review-index="${index}"><img src="${escapeHtml(punch.photoUrl)}" loading="lazy" decoding="async" alt=""></button>`
    : '<div class="review-selfie-thumbnail">Photo unavailable</div>';
  return `<article class="review-card">
    <div class="review-card-heading"><label class="review-select-control"><input class="review-select-checkbox" type="checkbox" data-review-index="${index}" aria-label="Select ${escapeHtml(item.employeeName)} ${escapeHtml(item.punch)}" ${selectedReviewItems.has(reviewSelectionKey(item)) ? 'checked' : ''}> Select</label><div><strong>${escapeHtml(item.employeeName)}</strong><small>${escapeHtml(item.employeeId)} · ${escapeHtml(displayDate(item.date))} · ${escapeHtml(punch.time || 'Time unavailable')}</small></div><span class="review-punch-kind">${item.punch === 'check-in' ? 'Check-in' : 'Check-out'}</span></div>
    <div class="review-card-content">
      <div class="review-selfie">${photo}<small>${statusChipHtml('pending', `${attendanceType} · Pending`)}</small></div>
      <div class="review-details">
        <div><strong>${mode === 'field' ? 'Field activity' : 'Review reason'}</strong><br>${escapeHtml(reviewReason)}</div>
        ${fieldActivityDetails}
        <div><strong>Nearest office</strong><br>${escapeHtml(nearest)}</div>
        <div><strong>GPS accuracy</strong><br>${escapeHtml(accuracy)}${punch.lowAccuracy ? ' <span class="low-accuracy-chip">Low GPS accuracy</span>' : ''}</div>
      </div>
    </div>
    <div class="review-map-shell"><div class="review-map" id="reviewMap${index}" aria-label="Attendance location map"></div></div>
    <div class="review-card-actions"><button class="event-action reject-review" type="button" data-review-index="${index}">Reject</button><button class="button primary approve-review" type="button" data-review-index="${index}">Approve</button></div>
  </article>`;
}

function reviewSelectionKey(item) {
  return `${item.recordId}\u0000${item.punch}`;
}

function updateReviewSelectionControls() {
  const count = selectedReviewItems.size;
  const total = pendingFieldAttendance.length;
  $('#reviewSelectionSummary').textContent = `${count} selected`;
  $('#bulkApproveReviews').textContent = count ? `Approve selected (${count})` : 'Approve selected';
  $('#bulkApproveReviews').disabled = count === 0;
  $('#selectAllReviews').checked = total > 0 && count === total;
  $('#selectAllReviews').indeterminate = count > 0 && count < total;
}

async function createReviewMap(item, index) {
  const container = $(`#reviewMap${index}`);
  if (!container) return;
  container.textContent = 'Loading map…';
  try { await loadLeaflet(); } catch (error) { container.textContent = error.message; return; }
  const punch = item.punchData || {};
  const hasCoordinates = Number.isFinite(punch.latitude) && Number.isFinite(punch.longitude);
  const center = hasCoordinates ? [punch.latitude, punch.longitude] : [20, 0];
  const map = L.map(container, { zoomAnimation: false }).setView(center, hasCoordinates ? 16 : 2);
  addTileLayer(map, container);
  const bounds = L.latLngBounds();
  if (hasCoordinates) {
    L.marker(center).addTo(map);
    bounds.extend(center);
  }
  const nearest = locations.find((location) => location.id === punch.nearestLocationId);
  if (nearest) {
    const circle = L.circle([nearest.latitude, nearest.longitude], {
      radius: nearest.radiusMeters,
      color: nearest.active ? '#176b4d' : '#737d76',
      fillColor: nearest.active ? '#3d9b6b' : '#909a93',
      fillOpacity: 0.1,
      dashArray: nearest.active ? null : '7 6',
    }).addTo(map);
    circle.bindTooltip(createMapTooltip(nearest.name));
    bounds.extend(circle.getBounds());
  }
  if (bounds.isValid()) map.fitBounds(bounds, { maxZoom: 16, padding: [20, 20] });
  reviewMaps.push({ map, container });
}

function renderRecentActivity() {
  $('#recentActivity').innerHTML = recentAuditEntries.map((entry) => {
    const at = new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(entry.at));
    return `<article class="activity-row"><span class="activity-time">${escapeHtml(at)}</span><span class="activity-actor">${escapeHtml(entry.actorName)} · ${escapeHtml(entry.action)}</span><span>${escapeHtml(entry.summary)}</span></article>`;
  }).join('') || '<p class="empty-state">No recent activity.</p>';
}

function renderFieldReview() {
  destroyReviewMaps();
  const pendingKeys = new Set(pendingFieldAttendance.map(reviewSelectionKey));
  selectedReviewItems = new Set([...selectedReviewItems].filter((key) => pendingKeys.has(key)));
  const queue = $('#fieldReviewQueue');
  queue.innerHTML = pendingFieldAttendance.map((item, index) => reviewCardHtml(item, index)).join('')
    || '<p class="empty-state">No attendance is waiting for review.</p>';
  pendingFieldAttendance.forEach((item, index) => createReviewMap(item, index));
  $$('.review-select-checkbox').forEach((checkbox) => checkbox.addEventListener('change', () => {
    const item = pendingFieldAttendance[Number(checkbox.dataset.reviewIndex)];
    if (!item) return;
    const key = reviewSelectionKey(item);
    if (checkbox.checked) selectedReviewItems.add(key);
    else selectedReviewItems.delete(key);
    updateReviewSelectionControls();
  }));
  updateReviewSelectionControls();
  $$('.review-selfie-thumbnail[data-review-index]').forEach((image) => image.addEventListener('click', () => {
    const item = pendingFieldAttendance[Number(image.dataset.reviewIndex)];
    if (!item) return;
    showRecordSelfies({
      employeeName: item.employeeName,
      date: item.date,
      checkIn: item.punch === 'check-in' ? item.punchData : null,
      checkOut: item.punch === 'check-out' ? item.punchData : null,
    });
  }));
  $$('.approve-review').forEach((button) => button.addEventListener('click', () => {
    openReviewDialog(pendingFieldAttendance[Number(button.dataset.reviewIndex)], 'approve');
  }));
  $$('.reject-review').forEach((button) => button.addEventListener('click', () => {
    openReviewDialog(pendingFieldAttendance[Number(button.dataset.reviewIndex)], 'reject');
  }));
  renderRecentActivity();
}

function selectAllPendingReviews() {
  pendingFieldAttendance.forEach((item) => selectedReviewItems.add(reviewSelectionKey(item)));
  $$('.review-select-checkbox').forEach((checkbox) => { checkbox.checked = true; });
  updateReviewSelectionControls();
}

function clearReviewSelection() {
  selectedReviewItems.clear();
  $$('.review-select-checkbox').forEach((checkbox) => { checkbox.checked = false; });
  updateReviewSelectionControls();
}

async function bulkApprovePendingReviews() {
  const items = pendingFieldAttendance
    .filter((item) => selectedReviewItems.has(reviewSelectionKey(item)))
    .map(({ recordId, punch }) => ({ recordId, punch }));
  if (!items.length) return;
  if (!window.confirm(`Approve ${items.length} selected attendance entr${items.length === 1 ? 'y' : 'ies'}?`)) return;
  const button = $('#bulkApproveReviews');
  button.disabled = true;
  try {
    const result = await api('/api/admin/attendance/review/bulk-approve', requestOptions('POST', { items }));
    const updates = new Map((result.records || []).map((record) => [record.id, record]));
    records = records.map((record) => updates.get(record.id) || record);
    selectedReviewItems.clear();
    render();
    await refreshFieldReview();
    showToast(`${result.approvedCount} attendance entr${result.approvedCount === 1 ? 'y' : 'ies'} approved.`);
  } catch (error) {
    showToast(error.message);
  } finally {
    button.disabled = false;
    updateReviewSelectionControls();
  }
}

async function refreshFieldReview() {
  if (currentUser?.role !== 'admin') return;
  try {
    const [pending, audit] = await Promise.all([
      api('/api/admin/attendance/pending'),
      api('/api/admin/audit?limit=50'),
    ]);
    pendingFieldAttendance = pending.items || [];
    recentAuditEntries = audit.entries || [];
    updatePendingBadge(pending.count || 0);
    if ($('#fieldReview').classList.contains('active')) renderFieldReview();
  } catch (error) {
    showToast(error.message);
  }
}

async function refreshPendingCount() {
  if (currentUser?.role !== 'admin') return;
  try {
    const data = await api('/api/admin/attendance/pending?countOnly=true');
    updatePendingBadge(data.count || 0);
  } catch (error) {
    showToast(error.message);
  }
}

function openReviewDialog(item, decision) {
  if (!item) return;
  reviewTarget = item;
  reviewDecision = decision;
  const isReject = decision === 'reject';
  $('#reviewDialogTitle').textContent = isReject ? 'Reject attendance?' : 'Approve attendance?';
  $('#reviewDialogDescription').textContent = `${item.employeeName} (${item.employeeId}) · ${item.punch} · ${displayDate(item.date)}`;
  $('#reviewComment').value = '';
  $('#reviewComment').required = isReject;
  $('#reviewCommentRequirement').textContent = isReject ? '(required)' : '(optional)';
  $('#reviewDialogError').textContent = '';
  updateReasonCounter($('#reviewComment'), $('#reviewCommentCounter'));
  $('#confirmReviewButton').textContent = isReject ? 'Reject attendance' : 'Approve attendance';
  $('#reviewDialog').showModal();
}

async function submitReviewDecision(event) {
  event.preventDefault();
  if (!reviewTarget || !reviewDecision || reviewSending) return;
  const comment = $('#reviewComment').value.trim();
  if (reviewDecision === 'reject' && !comment) {
    $('#reviewDialogError').textContent = 'Add a comment before rejecting this entry.';
    return;
  }
  if (comment.length > 300) {
    $('#reviewDialogError').textContent = 'Comments can be up to 300 characters.';
    return;
  }
  const button = $('#confirmReviewButton');
  const originalText = button.textContent;
  reviewSending = true;
  button.disabled = true;
  button.textContent = 'Saving…';
  $('#cancelReviewButton').disabled = true;
  $('#closeReviewDialogButton').disabled = true;
  $('#reviewDialogError').textContent = '';
  const target = reviewTarget;
  const decision = reviewDecision;
  try {
    const result = await api('/api/admin/attendance/review', requestOptions('POST', {
      recordId: target.recordId,
      punch: target.punch,
      decision,
      comment,
    }));
    records = records.map((record) => record.id === result.record.id ? result.record : record);
    $('#reviewDialog').close();
    await Promise.all([refreshFieldReview(), refreshPendingCount()]);
    showToast(decision === 'approve' ? 'Attendance approved.' : 'Attendance rejected.');
  } catch (error) {
    if (error.payload?.code === 'NOT_PENDING') {
      $('#reviewDialogError').textContent = 'This attendance entry has already been reviewed.';
      await Promise.all([refreshFieldReview(), refreshPendingCount()]);
    } else if (error.payload?.code === 'COMMENT_REQUIRED') {
      $('#reviewDialogError').textContent = 'Add a comment before rejecting this entry.';
    } else {
      $('#reviewDialogError').textContent = error.message;
    }
  } finally {
    button.disabled = false;
    button.textContent = originalText;
    $('#cancelReviewButton').disabled = false;
    $('#closeReviewDialogButton').disabled = false;
  }
}

function setSidebarOpen(isOpen) {
  $('#sidebar').classList.toggle('open', isOpen);
  $('#sidebarBackdrop').hidden = !isOpen;
  syncNavigationButton();
}

function syncNavigationButton() {
  const isMobile = window.matchMedia('(max-width: 760px)').matches;
  const sidebar = $('#sidebar');
  const expanded = isMobile
    ? sidebar.classList.contains('open')
    : !$('#appRoot').classList.contains('sidebar-collapsed');
  const label = isMobile
    ? (expanded ? 'Close navigation' : 'Open navigation')
    : (expanded ? 'Collapse navigation' : 'Expand navigation');
  sidebar.inert = isMobile && !expanded;
  sidebar.setAttribute('aria-hidden', String(isMobile && !expanded));
  $('#menuButton').setAttribute('aria-expanded', String(expanded));
  $('#menuButton').setAttribute('aria-label', label);
  $('#menuButton').title = label;
}

function toggleNavigation() {
  if (window.matchMedia('(max-width: 760px)').matches) {
    setSidebarOpen(!$('#sidebar').classList.contains('open'));
    return;
  }
  $('#appRoot').classList.toggle('sidebar-collapsed');
  syncNavigationButton();
}

function currentLocation() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('This browser does not provide location access.'));
    navigator.geolocation.getCurrentPosition(
      (position) => resolve({
        latitude: position.coords.latitude,
        longitude: position.coords.longitude,
        accuracy: position.coords.accuracy,
      }),
      (error) => {
        const isAndroid = /Android/i.test(navigator.userAgent);
        const message = error.code === error.PERMISSION_DENIED
          ? isAndroid
            ? 'Location permission was blocked. Close floating bubbles or overlays from other apps, allow location for this site in your browser settings, then tap Retry location.'
            : 'Location permission was blocked. Allow location for this site in your browser settings, then tap Retry location.'
          : error.code === error.TIMEOUT
            ? 'The location request timed out. Check that device Location is on, then tap Retry location.'
            : 'Your location is unavailable. Check device Location and GPS. If Android blocks the permission prompt, close floating bubbles or overlays, then retry.';
        const locationError = new Error(message);
        locationError.code = error.code;
        reject(locationError);
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 15_000 },
    );
  });
}

function updateCameraPermissionErrors() {
  $('#cameraError').textContent = [cameraDeviceError, cameraLocationError].filter(Boolean).join(' ');
}

function requestAttendanceLocation() {
  const retryButton = $('#retryLocationButton');
  retryButton.disabled = true;
  cameraLocationError = '';
  updateCameraPermissionErrors();
  const locationPromise = currentLocation();
  cameraLocationPromise = locationPromise;
  cameraLocationReady = false;
  updateTakePhotoAvailability();
  locationPromise.then(() => {
    if (cameraLocationPromise !== locationPromise) return;
    cameraLocationReady = true;
    cameraLocationError = '';
    retryButton.hidden = true;
    retryButton.disabled = false;
    updateCameraPermissionErrors();
    updateTakePhotoAvailability();
  }).catch((error) => {
    if (cameraLocationPromise !== locationPromise) return;
    if (error.code === 1) setEmployeeLocationStatus('denied');
    else void refreshEmployeeLocationPermission();
    cameraLocationReady = false;
    cameraLocationError = error.message;
    retryButton.hidden = false;
    retryButton.disabled = false;
    updateCameraPermissionErrors();
    updateTakePhotoAvailability();
  });
  return locationPromise;
}

async function requestCameraPreview() {
  const retryButton = $('#retryCameraButton');
  if (!navigator.mediaDevices?.getUserMedia) {
    cameraDeviceError = 'Camera access requires HTTPS or localhost.';
    retryButton.hidden = true;
    updateCameraPermissionErrors();
    $('#cameraStatus').textContent = 'Camera access is unavailable in this browser.';
    updateTakePhotoAvailability();
    return;
  }
  retryButton.disabled = true;
  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 960 } },
    });
    cameraVideo.srcObject = cameraStream;
    cameraVideo.hidden = false;
    cameraPlaceholder.hidden = true;
    await cameraVideo.play();
    cameraDeviceError = '';
    retryButton.hidden = true;
  } catch (error) {
    console.error('Camera access failed.', error);
    stopCamera();
    cameraVideo.hidden = true;
    cameraPlaceholder.hidden = false;
    const isAndroid = /Android/i.test(navigator.userAgent);
    cameraDeviceError = error.name === 'NotAllowedError'
      ? isAndroid
        ? 'Camera permission was blocked. Close floating bubbles or overlays from other apps, allow camera for this site in your browser settings, then tap Retry camera.'
        : 'Camera permission was blocked. Allow camera for this site in your browser settings, then tap Retry camera.'
      : 'The camera could not be opened. Check that it is available and not in use by another app, then tap Retry camera.';
    retryButton.hidden = false;
    if (error.name === 'NotAllowedError') openAttendancePrivacySheet({ force: true });
  } finally {
    retryButton.disabled = false;
    updateCameraPermissionErrors();
    updateTakePhotoAvailability();
  }
}

async function beginCameraAction(action) {
  resetCameraDialog();
  cameraAction = action;
  const isCheckIn = action === 'check-in';
  $('#cameraEyebrow').textContent = isCheckIn ? 'CHECK-IN PHOTO' : 'CHECK-OUT PHOTO';
  $('#cameraTitle').textContent = isCheckIn ? 'Record your check-in' : 'Record your check-out';
  $('#cameraDescription').textContent = 'Take a live photo at your current work location.';
  if (!cameraDialog.open) cameraDialog.showModal();
  cameraDeviceError = '';
  $('#cameraStatus').textContent = 'Waiting for camera and location access…';
  updateCameraPermissionErrors();
  requestAttendanceLocation();
  await requestCameraPreview();
}

function updateTakePhotoAvailability() {
  const cameraReady = Boolean(cameraStream && cameraVideo.videoWidth);
  $('#takePhotoButton').disabled = !cameraReady || !cameraLocationReady;
  $('#cameraStatus').textContent = cameraReady && cameraLocationReady
    ? 'Camera and location are ready. Take your photo at the work site.'
    : cameraDeviceError && cameraLocationError
      ? 'Allow camera and location access to continue.'
      : cameraDeviceError
        ? 'Camera access is needed to continue.'
        : cameraLocationError
          ? 'Location access is needed to continue.'
          : cameraReady
            ? 'Camera ready. Waiting for location access…'
            : cameraLocationReady
              ? 'Location ready. Starting the camera preview…'
              : 'Waiting for camera and location access…';
}

function resetCameraDialog() {
  stopCamera();
  pendingPhoto = '';
  cameraAction = null;
  attendanceSubmitting = false;
  cameraVideo.hidden = true;
  capturedImage.hidden = true;
  capturedImage.removeAttribute('src');
  $('#captureCanvas').width = 0;
  $('#captureCanvas').height = 0;
  cameraPlaceholder.hidden = false;
  $('#cameraStatus').textContent = '';
  $('#cameraError').textContent = '';
  $('#retryLocationButton').hidden = true;
  $('#retryLocationButton').disabled = false;
  $('#retryCameraButton').hidden = true;
  $('#retryCameraButton').disabled = false;
  $('#takePhotoButton').hidden = false;
  $('#takePhotoButton').disabled = true;
  $('#takePhotoButton').textContent = 'Take photo';
  $('#retakeButton').hidden = true;
  $('#retakeButton').disabled = false;
  $('#submitPhotoButton').hidden = true;
  $('#submitPhotoButton').disabled = false;
  $('#submitPhotoButton').textContent = 'Submit attendance';
  $('#cameraDialog button[value="cancel"]').disabled = false;
  cameraLocationPromise = null;
  cameraLocationReady = false;
  cameraLocationError = '';
  cameraDeviceError = '';
}

function takeLivePhoto() {
  if (!cameraStream || !cameraVideo.videoWidth) {
    $('#cameraError').textContent = 'Wait for the camera preview, then try again.';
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
  stopCamera();
  $('#takePhotoButton').hidden = true;
  $('#retakeButton').hidden = false;
  $('#submitPhotoButton').hidden = false;
  $('#cameraDescription').textContent = 'Review your photo. Retake it if needed before submitting.';
  $('#cameraStatus').textContent = 'This photo is not saved until you submit attendance.';
  $('#cameraError').textContent = '';
}

async function submitAttendancePhoto() {
  if (!pendingPhoto || !cameraAction || attendanceSubmitting) return;
  const action = cameraAction;
  attendanceSubmitting = true;
  $('#submitPhotoButton').disabled = true;
  $('#submitPhotoButton').textContent = 'Submitting…';
  $('#retakeButton').disabled = true;
  $('#cameraDialog button[value="cancel"]').disabled = true;
  $('#cameraDescription').textContent = 'Verifying your location and submitting attendance…';
  $('#cameraStatus').textContent = 'Submitting your attendance…';
  let capturedLocation;
  try {
    capturedLocation = await cameraLocationPromise;
    const result = await api('/api/attendance', requestOptions('POST', {
      action,
      photo: pendingPhoto,
      ...capturedLocation,
    }));
    records = records.filter((record) => !(record.employeeId === result.record.employeeId && record.date === result.record.date));
    records.push(result.record);
    setEmployeeLocationStatus('office');
    cameraDialog.close();
    render();
    showToast(`${action === 'check-in' ? 'Check-in' : 'Check-out'} recorded at ${result.record[action === 'check-in' ? 'checkIn' : 'checkOut'].time}.`);
  } catch (error) {
    if (error.payload?.code === 'OUTSIDE_BOUNDARY' && capturedLocation) {
      setEmployeeLocationStatus('outside');
      pendingFieldSubmission = {
        action,
        photo: pendingPhoto,
        position: capturedLocation,
      };
      cameraDialog.close();
      openFieldAttendanceDialog(error.payload.nearestLocation);
      return;
    }
    if (error.payload?.code === 'CHECKOUT_TOO_SOON') updateAttendanceControls();
    $('#cameraError').textContent = error.message;
    $('#cameraDescription').textContent = 'Your attendance was not recorded. You can try submitting this photo again or retake it.';
    $('#cameraStatus').textContent = 'Your photo is still only a preview.';
  } finally {
    attendanceSubmitting = false;
    if (cameraDialog.open) {
      $('#submitPhotoButton').disabled = false;
      $('#submitPhotoButton').textContent = 'Submit attendance';
      $('#retakeButton').disabled = false;
      $('#cameraDialog button[value="cancel"]').disabled = false;
    }
  }
}

function updateReasonCounter(input, counter) {
  counter.textContent = `${input.value.length} / ${input.maxLength}`;
}

function updateOtherFieldActivityVisibility() {
  const isOther = $('#fieldActivity').value === 'other';
  $('#fieldOtherActivity').hidden = !isOther;
  $('#fieldOtherReason').required = isOther;
  updateReasonCounter($('#fieldOtherReason'), $('#fieldOtherActivityCounter'));
}

function openFieldAttendanceDialog(nearestLocation) {
  $('#fieldAttendanceForm').reset();
  updateOtherFieldActivityVisibility();
  $('#fieldAttendanceError').textContent = '';
  $('#fieldNearestOffice').textContent = nearestLocation
    ? `Nearest office: ${nearestLocation.name} (${nearestLocation.distanceMeters} m away).`
    : 'No active office locations are configured.';
  $('#fieldAttendanceDialog').showModal();
}

async function submitFieldAttendance(event) {
  event.preventDefault();
  if (!pendingFieldSubmission || fieldAttendanceSending) return;
  const activity = $('#fieldActivity').value;
  if (!activity) {
    $('#fieldAttendanceError').textContent = 'Select the field activity you are carrying out.';
    return;
  }
  const otherActivity = $('#fieldOtherReason').value.trim();
  if (activity === 'other' && (otherActivity.length < 10 || otherActivity.length > 300)) {
    $('#fieldAttendanceError').textContent = 'Describe the other activity in 10 to 300 characters.';
    return;
  }
  fieldAttendanceSending = true;
  $('#fieldAttendanceError').textContent = '';
  $('#submitFieldAttendanceButton').disabled = true;
  $('#cancelFieldAttendanceButton').disabled = true;
  $('#closeFieldAttendanceButton').disabled = true;
  const originalText = $('#submitFieldAttendanceButton').textContent;
  $('#submitFieldAttendanceButton').textContent = 'Submitting…';
  try {
    const submission = pendingFieldSubmission;
    const result = await api('/api/attendance', requestOptions('POST', {
      action: submission.action,
      photo: submission.photo,
      ...submission.position,
      clientFieldRequest: true,
      fieldActivity: activity,
      ...(activity === 'other' ? { fieldReason: otherActivity } : {}),
    }));
    records = records.filter((record) => !(record.employeeId === result.record.employeeId && record.date === result.record.date));
    records.push(result.record);
    setEmployeeLocationStatus('outside');
    $('#fieldAttendanceDialog').close();
    render();
    showToast('Field attendance submitted for review.');
  } catch (error) {
    $('#fieldAttendanceError').textContent = error.message;
  } finally {
    fieldAttendanceSending = false;
    $('#submitFieldAttendanceButton').disabled = false;
    $('#cancelFieldAttendanceButton').disabled = false;
    $('#closeFieldAttendanceButton').disabled = false;
    $('#submitFieldAttendanceButton').textContent = originalText;
  }
}

function stopCamera() {
  if (cameraStream) cameraStream.getTracks().forEach((track) => track.stop());
  cameraStream = null;
  cameraVideo.srcObject = null;
}

function reopenCamera() {
  const action = cameraAction;
  beginCameraAction(action);
}

function openPasswordChangeDialog() {
  openFormDialog({
    title: 'Change password',
    description: 'Enter your current password, then choose a new password with at least 8 characters.',
    fields: [
      { id: 'currentPassword', label: 'Current password', type: 'password', autocomplete: 'current-password' },
      { id: 'newPassword', label: 'New password', type: 'password', minlength: 8, maxlength: 128, autocomplete: 'new-password' },
      { id: 'confirmNewPassword', label: 'Confirm new password', type: 'password', minlength: 8, maxlength: 128, autocomplete: 'new-password' },
    ],
    submitText: 'Update password',
    onSubmit: async (values) => {
      if (values.newPassword !== values.confirmNewPassword) {
        throw new Error('The new passwords do not match.');
      }
      const result = await api('/api/password/change', requestOptions('POST', {
        currentPassword: values.currentPassword,
        newPassword: values.newPassword,
      }));
      currentUser = result.user;
      render();
      if (freshSignInPending && $('#appRoot').hidden) await openWorkspace();
      showToast('Your password has been updated.');
      return true;
    },
  });
}

async function showPasswordReminderIfDue(isDue) {
  if (!isDue || currentUser?.role !== 'employee' || !currentUser.mustChangePassword) return;
  const today = dateKey();
  const reminderKey = `${currentUser.id}:${today}`;
  if (passwordReminderShownKey === reminderKey || $('#formDialog').open) return;
  passwordReminderShownKey = reminderKey;
  const employeeId = currentUser.id;
  const form = $('#formDialogContent');
  $('#formDialog').classList.remove('employee-create-dialog');
  form.innerHTML = `<div class="dialog-title-row"><h2>Update your temporary password</h2><button class="icon-button dialog-close" type="button" value="cancel" aria-label="Close dialog"><svg class="icon" aria-hidden="true"><use href="#i-close"></use></svg></button></div>
    <p class="dialog-description">Your account is still using the temporary password shared by your administrator. We recommend choosing a private password. You can continue working and change it later; we’ll remind you once each day until you do.</p>
    <div class="dialog-actions"><button class="button" type="button" value="cancel">Skip for now</button><button class="button primary" id="changeTemporaryPasswordButton" type="button">Update password</button></div>`;
  form.onsubmit = (event) => event.preventDefault();
  $('#changeTemporaryPasswordButton').addEventListener('click', () => {
    $('#formDialog').addEventListener('close', openPasswordChangeDialog, { once: true });
    $('#formDialog').close();
  });
  $('#formDialog').showModal();
  try {
    await api('/api/password/reminder-seen', requestOptions('POST'));
    if (currentUser?.id === employeeId) currentUser.passwordReminderDue = false;
  } catch (error) {
    showToast(`Reminder status could not be saved. ${error.message}`);
  }
}

function openFormDialog({ title, description, fields, submitText, onSubmit, variant = '' }) {
  const form = $('#formDialogContent');
  const employeeCreate = variant === 'employee-create';
  $('#formDialog').classList.remove('employee-details-dialog', 'profile-picture-dialog');
  $('#formDialog').classList.toggle('employee-create-dialog', employeeCreate);
  let currentSection = '';
  const fieldsMarkup = fields.map((field) => {
    const id = `dialog-${escapeHtml(field.id)}`;
    const name = escapeHtml(field.id);
    const value = escapeHtml(field.value || '');
    const placeholder = escapeHtml(field.placeholder || '');
    const required = field.required === false ? '' : 'required';
    const maxlength = field.maxlength ? `maxlength="${field.maxlength}"` : '';
    const readonly = field.readOnly ? 'readonly' : '';
    const autocomplete = field.autocomplete ? `autocomplete="${escapeHtml(field.autocomplete)}"` : '';
    const input = field.type === 'file'
      ? `<div class="employee-profile-picture-control"><span class="person-avatar employee-dialog-avatar" data-profile-preview aria-hidden="true"></span><div><input class="input" id="${id}" name="${name}" type="file" accept="${escapeHtml(field.accept || 'image/jpeg,image/png,.jpg,.jpeg,.png')}" ${required === 'required' ? 'required' : ''}><small class="muted">JPG, JPEG, or PNG · optional</small></div>${profilePictureCropMarkup(id)}</div>`
      : field.options
      ? `<select class="input" id="${id}" name="${name}" ${required}>${field.options.map((option) => (
        `<option value="${escapeHtml(option.value)}" ${String(option.value) === String(field.value) ? 'selected' : ''}>${escapeHtml(option.label)}</option>`
      )).join('')}</select>`
      : field.multiline
        ? `<textarea class="input reason-textarea" id="${id}" name="${name}" placeholder="${placeholder}" ${maxlength} ${required}>${value}</textarea>`
        : `<input class="input" id="${id}" name="${name}" type="${escapeHtml(field.type || 'text')}" value="${value}" placeholder="${placeholder}" ${field.minlength ? `minlength="${field.minlength}"` : ''} ${maxlength} ${autocomplete} ${readonly} ${required}>`;
    const fieldMarkup = employeeCreate
      ? `<div class="employee-form-field${field.wide ? ' employee-form-field-wide' : ''}"><label class="field-label" for="${id}">${escapeHtml(field.label)}</label>${input}</div>`
      : `<label class="field-label" for="${id}">${escapeHtml(field.label)}</label>${input}`;
    const section = employeeCreate && field.section && field.section !== currentSection
      ? `<h3 class="employee-form-section">${escapeHtml(field.section)}</h3>`
      : '';
    if (employeeCreate && field.section) currentSection = field.section;
    return `${section}${fieldMarkup}`;
  }).join('');
  const intro = `<div class="${employeeCreate ? 'employee-create-header' : ''}"><div class="dialog-title-row"><h2>${escapeHtml(title)}</h2><button class="icon-button dialog-close" type="button" value="cancel" aria-label="Close dialog"><svg class="icon" aria-hidden="true"><use href="#i-close"></use></svg></button></div><p class="dialog-description">${escapeHtml(description)}</p></div>`;
  const body = employeeCreate ? `<div class="employee-create-fields">${fieldsMarkup}</div>` : fieldsMarkup;
  const actions = `<div class="dialog-actions"><button class="button" type="button" value="cancel">Cancel</button><button class="button primary" type="submit">${escapeHtml(submitText)}</button></div>`;
  const footer = employeeCreate
    ? `<div class="employee-create-footer"><p class="form-error" id="dialogError" role="alert"></p>${actions}</div>`
    : `<p class="form-error" id="dialogError" role="alert"></p>${actions}`;
  form.innerHTML = `${intro}${body}${footer}`;
  form.querySelectorAll('[data-profile-preview]').forEach((preview) => {
    const control = preview.closest('.employee-profile-picture-control');
    const input = control?.querySelector('input[type="file"]');
    const personField = fields.find((field) => field.id === input?.name);
    setAvatarContent(preview, personField?.person || {});
  });
  form.querySelectorAll('input[type="file"]').forEach((input) => {
    const preview = input.closest('.employee-profile-picture-control')?.querySelector('[data-profile-preview]');
    const cropTools = input.closest('.employee-profile-picture-control')?.querySelector('.profile-picture-crop-tools');
    const personField = fields.find((field) => field.id === input.name);
    if (!preview || !cropTools) return;
    const controller = setupProfilePictureCrop(input, preview, cropTools, $('#dialogError'), personField?.person || {});
    profilePictureCropControllers.set(input, controller);
  });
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

async function addEmployee() {
  const addButton = $('#addEmployeeButton');
  addButton.disabled = true;
  let employeeId;
  try {
    ({ id: employeeId } = await api('/api/employees/next-id'));
  } catch (error) {
    showToast(error.message);
    return;
  } finally {
    addButton.disabled = false;
  }
  const statusOptions = ['Active', 'Probation', 'On leave', 'Resigned', 'Terminated', 'Inactive', 'Retired']
    .map((value) => ({ value, label: value }));
  openFormDialog({
    variant: 'employee-create',
    title: 'Add employee account',
    description: 'Enter the employee register details. The employee ID is assigned automatically; the initial password must be changed at first sign-in.',
    fields: [
      { section: 'Employment details', id: 'employmentStatus', label: 'Employment status', value: 'Active', options: statusOptions },
      { section: 'Employment details', id: 'name', label: 'Employee name', placeholder: 'e.g. Samira Khan', maxlength: 80 },
      { section: 'Employment details', id: 'employeeId', label: 'Employee ID', value: employeeId, readOnly: true },
      { section: 'Employment details', id: 'designation', label: 'Designation', maxlength: 100, required: false },
      { section: 'Contact details', id: 'phone', label: 'Phone number', type: 'tel', placeholder: 'e.g. +91 98765 43210', maxlength: 25 },
      { section: 'Contact details', id: 'email', label: 'Email address', type: 'email', placeholder: 'name@example.com', maxlength: 254, autocomplete: 'email' },
      { section: 'Contact details', id: 'emergencyContactRelation', label: 'Emergency contact relation', maxlength: 80, required: false },
      { section: 'Contact details', id: 'emergencyContactPhone', label: 'Emergency contact phone', type: 'tel', maxlength: 25, required: false },
      { section: 'Address', id: 'address', label: 'Home address', multiline: true, maxlength: 250, wide: true },
      { section: 'Profile picture', id: 'profilePictureFile', label: 'Profile picture', type: 'file', accept: 'image/jpeg,image/png,.jpg,.jpeg,.png', required: false, wide: true, person: null },
      { section: 'Initial access', id: 'initialPassword', label: 'Initial password · share privately', value: 'FirstName@123', readOnly: true, required: false, wide: true },
    ],
    submitText: 'Create employee',
    onSubmit: async (values) => {
      let result;
      const pictureInput = $('#dialog-profilePictureFile');
      const pictureFile = pictureInput?.files[0] || null;
      const profilePicture = pictureFile
        ? await normalizeProfilePicture(pictureFile, profilePictureCropControllers.get(pictureInput))
        : null;
      try {
        result = await api('/api/employees', requestOptions('POST', {
          employeeId: values.employeeId,
          name: values.name,
          phone: values.phone,
          email: values.email,
          address: values.address,
          designation: values.designation,
          emergencyContactRelation: values.emergencyContactRelation,
          emergencyContactPhone: values.emergencyContactPhone,
          employmentStatus: values.employmentStatus,
        }));
      } catch (error) {
        if (error.payload?.code !== 'EMPLOYEE_ID_CHANGED') throw error;
        $('#dialog-employeeId').value = error.payload.employeeId;
        $('#dialogError').textContent = `Another account was created. The next employee ID is now ${error.payload.employeeId}; submit again to confirm.`;
        return false;
      }
      let createdEmployee = result.employee;
      if (profilePicture) {
        const pictureResult = await api(`/api/employees/${encodeURIComponent(createdEmployee.id)}/profile-picture`, requestOptions('PATCH', { profilePicture }));
        createdEmployee = pictureResult.employee;
      }
      employees.push(createdEmployee);
      render();
      showEmployeeCreated({ ...result, employee: createdEmployee });
      return false;
    },
  });
  const nameInput = $('#dialog-name');
  const passwordPreview = $('#dialog-initialPassword');
  nameInput.addEventListener('input', () => {
    passwordPreview.value = `${employeeFirstName(nameInput.value) || 'FirstName'}@123`;
  });
}

function showEmployeeCreated(result) {
  const form = $('#formDialogContent');
  $('#formDialog').classList.remove('employee-create-dialog');
  const signInMessage = result.employee.active
    ? `${escapeHtml(result.employee.name)} can sign in with employee ID`
    : `${escapeHtml(result.employee.name)} has an inactive account and cannot sign in until it is activated. Employee ID:`;
  form.innerHTML = `<div class="dialog-title-row"><h2>Employee created</h2><button class="icon-button dialog-close" type="button" value="cancel" aria-label="Close dialog"><svg class="icon" aria-hidden="true"><use href="#i-close"></use></svg></button></div>
    <p class="dialog-description">${signInMessage} <strong>${escapeHtml(result.employee.id)}</strong>. Share this initial password privately; they will be required to change it at first sign-in.</p>
    <label class="field-label" for="createdEmployeePassword">Initial password</label>
    <input class="input" id="createdEmployeePassword" value="${escapeHtml(result.initialPassword)}" readonly>
    <button class="text-button" id="copyEmployeePassword" type="button">Copy initial password</button>
    <p class="form-success" id="copyEmployeePasswordStatus" role="status"></p>
    <div class="dialog-actions"><button class="button primary" type="submit" value="cancel" formnovalidate>Done</button></div>`;
  form.onsubmit = (event) => {
    if (event.submitter?.value === 'cancel') return;
    event.preventDefault();
  };
  $('#copyEmployeePassword').addEventListener('click', async () => {
    const password = $('#createdEmployeePassword');
    const status = $('#copyEmployeePasswordStatus');
    if (!navigator.clipboard?.writeText) {
      password.select();
      status.textContent = 'Clipboard access is unavailable. The password is selected so you can copy it manually.';
      return;
    }
    try {
      await navigator.clipboard.writeText(password.value);
      status.textContent = 'Initial password copied. Share it with the employee privately.';
    } catch (error) {
      console.error('Could not copy the temporary employee password.', error);
      password.select();
      status.textContent = 'Copy was blocked. The password is selected so you can copy it manually.';
    }
  });
  showToast(`${result.employee.name} (${result.employee.id}) created.`);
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
  if (!window.confirm(`Delete the employee account ${employeeId}? Their saved attendance history will remain in reports, but their private details and documents will be deleted.`)) return;
  try {
    await api(`/api/employees/${encodeURIComponent(employeeId)}`, { method: 'DELETE' });
    employees = employees.filter((employee) => employee.id !== employeeId);
    selectedEmployees.delete(employeeId);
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

function csvText(value) {
  const text = String(value ?? '');
  return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
}

function csvCell(value, isText = true) {
  const text = isText ? csvText(value) : String(value ?? '');
  return `"${text.replaceAll('"', '""')}"`;
}

function downloadCsv(filename, rows) {
  const csv = rows.map((row) => row.map((cell) => csvCell(cell.value, cell.isText !== false)).join(',')).join('\r\n');
  const downloadUrl = URL.createObjectURL(new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = downloadUrl;
  link.download = filename;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
}

const PUNCH_CSV_COLUMNS = [
  'Time', 'Mode', 'Review status', 'Site', 'Field activity', 'Activity details', 'Latitude',
  'Longitude', 'Accuracy (m)', 'Reviewed by', 'Reviewed at', 'Review comment',
];

function punchCsvHeaders(label) {
  return PUNCH_CSV_COLUMNS.map((column) => `${label} ${column}`);
}

function punchCsvCells(punch) {
  if (!punch) return PUNCH_CSV_COLUMNS.map(() => ({ value: '' }));
  const state = punchState(punch);
  const review = state.review;
  const numeric = (value) => typeof value === 'number' && Number.isFinite(value) ? value : '';
  return [
    { value: punch?.time || '' },
    { value: state.mode === 'field' ? 'Field' : 'Office' },
    { value: state.reviewStatus[0].toUpperCase() + state.reviewStatus.slice(1) },
    { value: punch ? punchSite(punch) : '' },
    { value: state.mode === 'field' ? fieldActivityShortLabel(punch) : '' },
    { value: state.mode === 'field' && punch?.fieldActivity === 'other' ? punch.fieldReason || '' : '' },
    { value: numeric(punch?.latitude), isText: false },
    { value: numeric(punch?.longitude), isText: false },
    { value: numeric(punch?.accuracy), isText: false },
    { value: review?.byName || review?.by || '' },
    { value: review?.at || '' },
    { value: review?.comment || '' },
  ];
}

function exportCsv() {
  const exportRecords = attendanceRangeMode
    ? records.filter((record) => (!$('#recordFromDate').value || record.date >= $('#recordFromDate').value)
      && (!$('#recordToDate').value || record.date <= $('#recordToDate').value))
    : records;
  if (!exportRecords.length) {
    showToast('No attendance records to export.');
    return;
  }
  const checkInHeaders = punchCsvHeaders('Check-in');
  const checkOutHeaders = punchCsvHeaders('Check-out');
  const rows = [[
    { value: 'Date' },
    { value: 'Employee ID' },
    { value: 'Employee' },
    { value: 'Day status' },
    ...checkInHeaders.map((value) => ({ value })),
    ...checkOutHeaders.map((value) => ({ value })),
  ]];
  exportRecords.forEach((record) => {
    rows.push([
      { value: record.date },
      { value: record.employeeId },
      { value: record.employeeName },
      { value: dayReviewStatus(record)[0].toUpperCase() + dayReviewStatus(record).slice(1) },
      ...punchCsvCells(record.checkIn),
      ...punchCsvCells(record.checkOut),
    ]);
  });
  downloadCsv('daymark-attendance.csv', rows);
}

function exportEmployeeRegister() {
  if (currentUser?.role !== 'admin') return;
  if (!employees.length) {
    showToast('There are no employee records to export.');
    return;
  }
  const headers = [
    'Sl. No.', 'Employment status', 'Employee_Name', 'Emp. ID', 'Designation',
    'Phone Number', 'Email', 'Emergency Contact (Relation)', 'Phone', 'Address',
    'End date',
  ];
  const rows = [
    [{ value: 'Yitran Technologies India Pvt Ltd (Office, Survey & installation Department)' }],
    headers.map((value) => ({ value })),
  ];
  employees.slice().sort((left, right) => left.id.localeCompare(right.id, 'en', { numeric: true })).forEach((employee, index) => {
    rows.push([
      { value: index + 1, isText: false },
      { value: employee.employmentStatus || (employee.active ? 'Active' : 'Inactive') },
      { value: employee.name },
      { value: employee.id },
      { value: employee.designation || '' },
      { value: employee.phone || '' },
      { value: employee.email || '' },
      { value: employee.emergencyContactRelation || '' },
      { value: employee.emergencyContactPhone || '' },
      { value: employee.address || '' },
      { value: employee.endDate || '' },
    ]);
  });
  downloadCsv('Yitran-Employee-Register.csv', rows);
}

async function signOut() {
  stopCamera();
  clearGeolocationPermissionListener();
  clearFreshSignIn();
  closeInstallDialog();
  if ($('#employeeDetailsSheet').open) $('#employeeDetailsSheet').close();
  try { await api('/api/logout', requestOptions('POST', {})); } catch (error) { console.warn(error); }
  try { window.localStorage.removeItem('yitran-session-hint'); } catch (_) {}
  destroyLocationsMap();
  destroyReviewMaps();
  currentUser = null;
  window.YitranBirthdays?.reset();
  employeeDetailsData = null;
  employeeDetailsAdminData = null;
  employeeDetailsAdminRecord = null;
  employeeDetailsAdminEmployeeId = '';
  $('#profileCompletionDetail').replaceChildren();
  profileDeadlineMilestones.clear();
  if (profileDeadlineTimer) window.clearInterval(profileDeadlineTimer);
  profileDeadlineTimer = null;
  $('#employeeDetailsForm').reset();
  $('#employeeDetailsError').textContent = '';
  updateInstallExperience();
  renderProfile();
  records = [];
  selectedAttendanceRecords.clear();
  selectedEmployees.clear();
  selectedReviewItems.clear();
  employees = [];
  holidays = [];
  passwordResetRequests = [];
  locations = [];
  workspaceRevision = null;
  pendingFieldAttendance = [];
  recentAuditEntries = [];
  pendingFieldSubmission = null;
  pendingPhoto = '';
  clearEmployeeImport();
  updatePendingBadge(0);
  $('#loginForm').reset();
  $('#employeeDirectorySearch').value = '';
  setLoginPasswordVisibility(false);
  setAuthMode(false);
  $('#loginError').textContent = '';
}

function attachEvents() {
  $('#retryServerButton')?.addEventListener('click', () => {
    $('#serverUnavailable').hidden = true;
    $('#bootScreen').hidden = false;
    window.location.reload();
  });
  $('#notificationBell').addEventListener('click', toggleNotificationPanel);
  $('#mobileMoreButton').addEventListener('click', () => $('#mobileMoreSheet').showModal());
  $('#closeMobileMoreSheet').addEventListener('click', () => $('#mobileMoreSheet').close());
  $('#mobileAnnouncementsLink').addEventListener('click', () => {
    $('#mobileMoreSheet').close();
    setPage('announcements');
  });
  $('#mobileEmployeeDetailsLink').addEventListener('click', () => {
    $('#mobileMoreSheet').close();
    setPage('employeeDetails');
  });
  $('#profileDeadlineBanner').addEventListener('click', () => { void showEmployeeDetailsSheet(); });
  $('#openEmployeeDetailsButton').addEventListener('click', () => { void showEmployeeDetailsSheet(); });
  $('#closeEmployeeDetailsSheet').addEventListener('click', hideEmployeeDetailsSheet);
  $('#employeeAadhaarNumber').addEventListener('input', (event) => {
    formatAadhaarInput(event);
    updateEmployeeDetailsInputState();
  });
  ['employeeDateOfBirth', 'employeeBloodGroup', 'employeeJoiningDate', 'employeeDetailsConsent'].forEach((id) => {
    $(`#${id}`).addEventListener('input', updateEmployeeDetailsInputState);
    $(`#${id}`).addEventListener('change', updateEmployeeDetailsInputState);
  });
  $('#saveEmployeeDetailsDraft').addEventListener('click', () => { void saveEmployeeDetailsDraft(); });
  $('#employeeDetailsForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const error = validateProfileForm(true);
    if (error) {
      $('#employeeDetailsError').textContent = error;
      return;
    }
    if (!await saveEmployeeDetailsDraft()) return;
    try {
      employeeDetailsData = await api('/api/profile/details/submit', requestOptions('POST', {}));
      renderEmployeeDetailsForm();
      await refreshNotifications({ silentError: true });
      $('#employeeDetailsError').textContent = '';
    } catch (requestError) {
      $('#employeeDetailsError').textContent = requestError.message;
    }
  });
  $$('.profile-document-card').forEach((card) => {
    const kind = card.dataset.profileDocument;
    const input = card.querySelector('.profile-document-input');
    input.addEventListener('change', () => {
      const file = input.files[0] || null;
      input.value = '';
      if (file) void previewSelectedProfileDocument(
        kind,
        file,
        () => uploadEmployeeDocument(kind, file),
        () => api(`/api/profile/documents/${encodeURIComponent(kind)}`, {
          method: 'PUT',
          body: file,
          headers: {
            'Content-Type': file.type || 'application/octet-stream',
            'X-File-Name': file.name.replace(/[^A-Za-z0-9._ -]/g, '_'),
          },
        }),
      );
    });
    card.querySelector('.profile-document-choose').addEventListener('click', () => {
      input.removeAttribute('capture');
      input.click();
    });
    card.querySelector('.profile-document-remove').addEventListener('click', () => {
      void removeEmployeeDocument(kind);
    });
    card.querySelector('.profile-document-preview').addEventListener('click', () => {
      const documentInfo = employeeDetailsData?.documents?.find((item) => item.kind === kind && item.name);
      if (!documentInfo) return;
      openDocumentPreview({
        src: `/api/profile/documents/${encodeURIComponent(kind)}?preview=1`,
        mime: documentInfo.mime,
        title: `Preview ${PROFILE_DOCUMENT_LABELS[kind].toLowerCase()}`,
        description: `${documentInfo.name} · ${formatNotificationBytes(documentInfo.size)}. Review the document contents; the preview does not verify its authenticity.`,
      });
    });
  });
  $('#documentPreviewConfirm').addEventListener('change', (event) => {
    $('#confirmDocumentUpload').disabled = !event.currentTarget.checked || documentPreviewIsUploading;
  });
  $('#confirmDocumentUpload').addEventListener('click', async () => {
    if (!documentPreviewUploadAction || !$('#documentPreviewConfirm').checked || documentPreviewIsUploading) return;
    const button = $('#confirmDocumentUpload');
    const cancel = $('#cancelDocumentPreview');
    const close = $('#closeDocumentPreview');
    documentPreviewIsUploading = true;
    button.disabled = true;
    button.textContent = 'Uploading…';
    cancel.disabled = true;
    close.disabled = true;
    $('#documentPreviewConfirm').disabled = true;
    setUploadBusy(button, true);
    try {
      const uploaded = await documentPreviewUploadAction();
      if (uploaded) {
        documentPreviewIsUploading = false;
        $('#documentPreviewDialog').close();
      } else {
        $('#documentPreviewError').textContent = 'Upload was not completed. Review the upload status and try again.';
      }
    } finally {
      documentPreviewIsUploading = false;
      button.textContent = 'Upload this PDF';
      button.disabled = !$('#documentPreviewConfirm').checked;
      cancel.disabled = false;
      close.disabled = false;
      $('#documentPreviewConfirm').disabled = false;
      setUploadBusy(button, false);
    }
  });
  $('#closeDocumentPreview').addEventListener('click', () => {
    if (!documentPreviewIsUploading) $('#documentPreviewDialog').close();
  });
  $('#cancelDocumentPreview').addEventListener('click', () => {
    if (!documentPreviewIsUploading) $('#documentPreviewDialog').close();
  });
  $('#documentPreviewDialog').addEventListener('cancel', (event) => {
    if (documentPreviewIsUploading) event.preventDefault();
  });
  $('#documentPreviewDialog').addEventListener('close', clearDocumentPreview);
  $('#profileCompletionSettingsButton').addEventListener('click', openProfileCompletionSettings);
  $('#remindIncompleteEmployeesButton').addEventListener('click', () => { void sendProfileReminder(); });
  $('#remindSelectedEmployeesButton').addEventListener('click', () => {
    void sendProfileReminder([...selectedProfileReminderIds]);
  });
  $('#exportProfileCompletionButton').addEventListener('click', exportProfileCompletionCsv);
  $('#profileCompletionSearch').addEventListener('input', renderProfileCompletionAdmin);
  $$('.profile-completion-filters button').forEach((button) => button.addEventListener('click', () => {
    employeeDetailsAdminFilter = button.dataset.profileFilter;
    $$('.profile-completion-filters button').forEach((filter) => filter.classList.toggle('active', filter === button));
    renderProfileCompletionAdmin();
  }));
  $('#markAllNotificationsRead').addEventListener('click', async () => {
    try {
      await api('/api/notifications/read-all', requestOptions('POST', {}));
      window.YitranBirthdays?.markAllNotificationsSeen();
      await refreshNotifications();
    } catch (error) {
      showToast(error.message);
    }
  });
  document.addEventListener('click', (event) => {
    if (!$('#notificationsPanel').hidden
      && !$('#notificationsPanel').contains(event.target)
      && !$('#notificationBell').contains(event.target)) closeNotificationPanel();
  });
  $('#newAnnouncementButton').addEventListener('click', () => openAnnouncementEditor());
  $('#announcementEditorForm').addEventListener('submit', publishAnnouncement);
  $('#closeAnnouncementEditor').addEventListener('click', () => $('#announcementEditorDialog').close());
  $('#cancelAnnouncementEditor').addEventListener('click', () => $('#announcementEditorDialog').close());
  $('#announcementEditorDialog').addEventListener('close', () => {
    editingAnnouncementId = null;
    selectedAnnouncementFile = null;
    removeAnnouncementAttachment = false;
  });
  ['announcementTitle', 'announcementBody', 'announcementPriority', 'announcementDuration', 'announcementUntilDate', 'announcementStartsAt']
    .forEach((id) => $(`#${id}`).addEventListener('input', updateAnnouncementPreview));
  $$('input[name="announcementStart"]').forEach((radio) => radio.addEventListener('change', updateAnnouncementPreview));
  $('#announcementAttachment').addEventListener('change', (event) => {
    const file = event.currentTarget.files[0] || null;
    if (file && file.size > 2 * 1024 * 1024) {
      event.currentTarget.value = '';
      selectedAnnouncementFile = null;
      $('#announcementEditorError').textContent = 'Attachments must be 2 MB or smaller.';
    } else {
      selectedAnnouncementFile = file;
      $('#announcementEditorError').textContent = '';
    }
    updateAnnouncementPreview();
  });
  $$('.announcement-tab').forEach((tab) => tab.addEventListener('click', () => {
    announcementStatusTab = tab.dataset.announcementStatus;
    $$('.announcement-tab').forEach((item) => {
      const active = item === tab;
      item.classList.toggle('active', active);
      item.setAttribute('aria-selected', String(active));
    });
    renderAnnouncementAdminList();
  }));
  $('#toggleLoginPassword').addEventListener('click', () => {
    setLoginPasswordVisibility($('#loginPassword').type === 'password');
  });
  $('#loginForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const submitButton = event.submitter || form.querySelector('button[type="submit"]');
    $('#loginError').textContent = '';
    const values = Object.fromEntries(new FormData(form).entries());
    await withFormBusy(form, submitButton, 'Signing in…', async () => {
      try {
        await api('/api/login', requestOptions('POST', { ...values, role: loginRole }));
        freshSignInPending = true;
        freshNotificationDeliveryPending = loginRole === 'employee';
        try { window.localStorage.setItem('yitran-session-hint', loginRole); } catch (_) {}
        saveRememberedLogin(
          loginRole,
          values.username.trim(),
          $('#rememberLogin').checked,
        );
        await openWorkspace();
        form.reset();
        setLoginPasswordVisibility(false);
        maybeShowFreshInstallDialog();
      } catch (error) {
        clearFreshSignIn();
        $('#loginError').textContent = loginErrorMessage(error);
      }
    });
  });
  $$('.auth-role-button').forEach((button) => button.addEventListener('click', () => setLoginRole(button.dataset.loginRole)));
  $('#forgotPasswordButton').addEventListener('click', () => {
    passwordResetMode = loginRole === 'admin' ? 'admin' : 'employee';
    $('#loginForm').hidden = true;
    $('#forgotPasswordForm').hidden = false;
    if (passwordResetMode === 'admin') {
      $('#authTitle').textContent = 'Reset administrator password';
      $('#authDescription').textContent = 'Request a one-time recovery code. It will be issued to the server operator and expire after 15 minutes.';
      $('#resetEmployeeId').type = 'text';
      $('#resetEmployeeId').autocomplete = 'username';
      $('#resetEmployeeId').placeholder = 'Enter administrator username or email';
      $('label[for="resetEmployeeId"]').textContent = 'Administrator username or email';
      $('#resetNewPassword').minLength = 10;
      $('#resetNewPassword').placeholder = 'At least 10 characters';
      $('label[for="resetNewPassword"]').textContent = 'New administrator password';
      $('#forgotPasswordForm').querySelector('#resetCodeFields .setup-note').textContent =
        'Enter the 6-digit recovery code shown by the server operator. It expires after 15 minutes.';
    } else {
      $('#authTitle').textContent = 'Reset employee password';
      $('#authDescription').textContent = 'Request a code from your administrator, then use it to set a new password.';
      $('#resetEmployeeId').type = 'text';
      $('#resetEmployeeId').placeholder = 'Enter employee ID';
      $('label[for="resetEmployeeId"]').textContent = 'Employee ID';
      $('#resetNewPassword').minLength = 8;
      $('#resetNewPassword').placeholder = 'At least 8 characters';
      $('label[for="resetNewPassword"]').textContent = 'New password';
      $('#forgotPasswordForm').querySelector('#resetCodeFields .setup-note').textContent =
        'Request the reset code from your administrator. It expires after 15 minutes.';
    }
    $('#resetError').textContent = '';
    $('#resetRequestMessage').textContent = '';
    $('#resetCodeFields').hidden = true;
  });
  $('#backToLoginButton').addEventListener('click', () => {
    $('#forgotPasswordForm').hidden = true;
    $('#loginForm').hidden = false;
    setLoginRole('employee');
  });
  $('#forgotPasswordForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const requestCode = event.submitter?.id === 'sendResetCodeButton'
      || (!event.submitter && $('#resetCodeFields').hidden);
    const submitButton = event.submitter || (requestCode
      ? $('#sendResetCodeButton')
      : form.querySelector('#resetCodeFields button[type="submit"]'));
    $('#resetError').textContent = '';
    const resetIdentity = $('#resetEmployeeId').value.trim();
    $('#resetRequestMessage').textContent = '';
    await withFormBusy(form, submitButton, requestCode ? 'Sending…' : 'Changing password…', async () => {
      try {
        if (requestCode) {
          const result = passwordResetMode === 'admin'
            ? await api('/api/admin/password-reset/request', requestOptions('POST', { username: resetIdentity }))
            : await api('/api/password-reset/request', requestOptions('POST', { employeeId: resetIdentity }));
          $('#resetRequestMessage').textContent = result.message;
          $('#resetCodeFields').hidden = false;
          $('#resetCode').required = true;
          $('#resetNewPassword').required = true;
          $('#resetCode').focus();
          return;
        }
        const result = passwordResetMode === 'admin'
          ? await api('/api/admin/password-reset/complete', requestOptions('POST', {
              username: resetIdentity,
              code: $('#resetCode').value.trim(),
              password: $('#resetNewPassword').value,
            }))
          : await api('/api/password-reset/complete', requestOptions('POST', {
              employeeId: resetIdentity,
              code: $('#resetCode').value.trim(),
              password: $('#resetNewPassword').value,
            }));
        form.reset();
        $('#resetCodeFields').hidden = true;
        form.hidden = true;
        $('#loginForm').hidden = false;
        $('#authTitle').textContent = 'Sign in';
        $('#authDescription').textContent = 'Employees sign in with their employee ID. Admins sign in with their username or email.';
        $('#loginId').value = resetIdentity;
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
  $$('[data-open-page][role="link"]').forEach((link) => link.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    setPage(link.dataset.openPage);
  }));
  $('#openProfileButton').addEventListener('click', () => setPage('profile'));
  $('.sidebar-brand').addEventListener('click', (event) => {
    event.preventDefault();
    setPage('overview');
  });
  $('#attendanceActionButton').addEventListener('click', () => {
    const record = employeeRecord();
    const action = currentAttendanceAction(record);
    if (!action) return;
    if (action === 'check-out' && checkoutTimeRemaining(record) > 0) {
      updateAttendanceControls();
      return;
    }
    startAttendanceAction(action);
  });
  $('#attendancePrivacyHelp').addEventListener('click', () => openAttendancePrivacySheet());
  $('#attendancePrivacySheet').addEventListener('close', () => {
    const action = pendingAttendanceActionAfterPrivacy;
    pendingAttendanceActionAfterPrivacy = null;
    if ($('#attendancePrivacySheet').returnValue === 'continue'
      && action && currentUser?.role === 'employee') void beginCameraAction(action);
  });
  $('#locationStatusHelp').addEventListener('click', () => {
    const hint = $('#locationStatusHint');
    const expanded = $('#locationStatusHelp').getAttribute('aria-expanded') === 'true';
    hint.hidden = expanded;
    $('#locationStatusHelp').setAttribute('aria-expanded', String(!expanded));
  });
  $('#takePhotoButton').addEventListener('click', takeLivePhoto);
  $('#retryLocationButton').addEventListener('click', requestAttendanceLocation);
  $('#retryCameraButton').addEventListener('click', requestCameraPreview);
  $('#submitPhotoButton').addEventListener('click', submitAttendancePhoto);
  $('#retakeButton').addEventListener('click', reopenCamera);
  $('#cameraDialog').addEventListener('close', resetCameraDialog);
  $('#cameraDialog').addEventListener('cancel', (event) => {
    if (attendanceSubmitting) event.preventDefault();
  });
  cameraVideo.addEventListener('loadedmetadata', updateTakePhotoAvailability);
  $('#formDialogContent').addEventListener('click', (event) => {
    const cancelButton = event.target.closest('button[value="cancel"]');
    if (!cancelButton) return;
    event.preventDefault();
    $('#formDialog').close();
  });
  $('#formDialog').addEventListener('close', () => {
    $('#formDialogContent').onsubmit = null;
    $('#formDialog').classList.remove('employee-create-dialog');
    $('#formDialog').classList.remove('employee-history-dialog');
    $('#formDialog').classList.remove('profile-picture-dialog');
    $('#formDialog').classList.remove('employee-details-dialog');
  });
  $('#signOutButton').addEventListener('click', signOut);
  $('#changePasswordButton').addEventListener('click', openPasswordChangeDialog);
  $('#editAdminProfileButton').addEventListener('click', editAdminProfile);
  $('#updateProfilePictureButton').addEventListener('click', () => openProfilePictureDialog());
  $('#themeToggleButton').addEventListener('click', toggleTheme);
  $('#addEmployeeButton').addEventListener('click', addEmployee);
  $('#importEmployeeRegisterButton').addEventListener('click', () => $('#employeeImportFile').click());
  $('#exportEmployeeRegisterButton').addEventListener('click', exportEmployeeRegister);
  $('#employeeImportFile').addEventListener('change', (event) => {
    selectedRosterFile = event.currentTarget.files[0] || null;
    event.currentTarget.value = '';
    employeeImportPreviewValid = false;
    $('#employeeImportPreview').hidden = true;
    $('#employeeImportStatus').textContent = selectedRosterFile ? 'Validating roster…' : '';
    $('#employeeImportStatus').hidden = !selectedRosterFile;
    $('#employeeImportCredentials').textContent = '';
    if (selectedRosterFile) previewEmployeeImport();
  });
  $('#confirmEmployeeImportButton').addEventListener('click', confirmEmployeeImport);
  $('#selectAllEmployees').addEventListener('click', selectAllEmployeeRows);
  $('#selectAllEmployeesCheckbox').addEventListener('change', () => {
    const visibleEmployees = filteredEmployees();
    if ($('#selectAllEmployeesCheckbox').checked) visibleEmployees.forEach((employee) => selectedEmployees.add(employee.id));
    else visibleEmployees.forEach((employee) => selectedEmployees.delete(employee.id));
    renderEmployeeTable();
  });
  $('#clearEmployeeSelection').addEventListener('click', clearEmployeeSelection);
  $('#viewSelectedEmployeeHistory').addEventListener('click', () => {
    if (selectedEmployees.size !== 1) return;
    showEmployeeAttendanceHistory([...selectedEmployees][0]);
  });
  $('#applyEmployeeBulkAction').addEventListener('click', applyBulkEmployeeAction);
  $('#addHolidayButton').addEventListener('click', addHoliday);
  $('#togglePastHolidays').addEventListener('click', () => {
    showPastHolidays = !showPastHolidays;
    renderHolidayList();
  });
  $('#addLocationButton').addEventListener('click', () => openLocationEditor());
  $('#locationForm').addEventListener('submit', saveLocation);
  $('#cancelLocationEditButton').addEventListener('click', hideLocationEditor);
  $('#useCurrentLocationButton').addEventListener('click', useCurrentLocationForOffice);
  ['locationLatitude', 'locationLongitude', 'locationRadius'].forEach((id) => {
    $(`#${id}`).addEventListener('input', updateLocationPreview);
  });
  $('#refreshFieldReviewButton').addEventListener('click', refreshFieldReview);
  $('#selectAllReviews').addEventListener('change', () => {
    if ($('#selectAllReviews').checked) selectAllPendingReviews();
    else clearReviewSelection();
  });
  $('#clearReviewSelection').addEventListener('click', clearReviewSelection);
  $('#bulkApproveReviews').addEventListener('click', bulkApprovePendingReviews);
  $('#fieldAttendanceForm').addEventListener('submit', submitFieldAttendance);
  $('#fieldActivity').addEventListener('change', () => {
    updateOtherFieldActivityVisibility();
    $('#fieldAttendanceError').textContent = '';
    if ($('#fieldActivity').value === 'other') $('#fieldOtherReason').focus();
  });
  $('#fieldOtherReason').addEventListener('input', () => {
    updateReasonCounter($('#fieldOtherReason'), $('#fieldOtherActivityCounter'));
    $('#fieldAttendanceError').textContent = '';
  });
  $('#cancelFieldAttendanceButton').addEventListener('click', () => $('#fieldAttendanceDialog').close());
  $('#closeFieldAttendanceButton').addEventListener('click', () => $('#fieldAttendanceDialog').close());
  $('#fieldAttendanceDialog').addEventListener('cancel', (event) => {
    if (fieldAttendanceSending) event.preventDefault();
  });
  $('#fieldAttendanceDialog').addEventListener('close', () => {
    pendingFieldSubmission = null;
    pendingPhoto = '';
    cameraAction = null;
    $('#fieldAttendanceForm').reset();
    $('#fieldAttendanceError').textContent = '';
  });
  $('#reviewForm').addEventListener('submit', submitReviewDecision);
  $('#reviewComment').addEventListener('input', () => updateReasonCounter($('#reviewComment'), $('#reviewCommentCounter')));
  $('#cancelReviewButton').addEventListener('click', () => $('#reviewDialog').close());
  $('#closeReviewDialogButton').addEventListener('click', () => $('#reviewDialog').close());
  $('#reviewDialog').addEventListener('cancel', (event) => {
    if (reviewSending) event.preventDefault();
  });
  $('#reviewDialog').addEventListener('close', () => {
    reviewTarget = null;
    reviewDecision = null;
    $('#reviewForm').reset();
    $('#reviewDialogError').textContent = '';
  });
  $('#refreshResetRequestsButton').addEventListener('click', refreshPasswordResetRequests);
  $('#employeeDirectorySearch').addEventListener('input', renderEmployeeTable);
  $('#searchInput').addEventListener('input', renderTodayTable);
  $('#statusFilter').addEventListener('change', renderTodayTable);
  $('#allSearchInput').addEventListener('input', () => {
    refreshAttendanceList();
  });
  $('#recordFromDate').addEventListener('change', refreshAttendanceList);
  $('#recordToDate').addEventListener('change', refreshAttendanceList);
  $('#attendanceDatePicker').addEventListener('change', (event) => {
    const selectedDate = event.currentTarget.value;
    if (!selectedDate || selectedDate > attendanceTodayKey) return;
    attendanceRangeMode = false;
    attendanceSelectedDate = selectedDate;
    $('#recordFromDate').value = '';
    $('#recordToDate').value = '';
    refreshAttendanceList();
  });
  $('#rangeToggleButton').addEventListener('click', () => {
    if (attendanceRangeMode) {
      attendanceRangeMode = false;
      attendanceSelectedDate = attendanceTodayKey || dateKey();
      $('#recordFromDate').value = '';
      $('#recordToDate').value = '';
    } else {
      attendanceRangeMode = true;
      $('#recordFromDate').value = attendanceSelectedDate;
      $('#recordToDate').value = attendanceSelectedDate;
    }
    refreshAttendanceList();
  });
  $$('[data-attendance-status]').forEach((button) => button.addEventListener('click', () => {
    attendanceStatusFilter = button.dataset.attendanceStatus;
    refreshAttendanceList();
  }));
  $('#showMoreAttendance').addEventListener('click', () => {
    attendanceVisibleLimit += 25;
    renderAllRecords();
  });
  $('#selectAllAttendanceRecords').addEventListener('change', () => {
    const visibleIds = filteredRecords().slice(0, attendanceVisibleLimit).map((record) => record.id);
    if ($('#selectAllAttendanceRecords').checked) visibleIds.forEach((id) => selectedAttendanceRecords.add(id));
    else visibleIds.forEach((id) => selectedAttendanceRecords.delete(id));
    renderAllRecords();
  });
  $('#clearAttendanceSelection').addEventListener('click', clearAttendanceSelection);
  $('#deleteSelectedRecordsButton').addEventListener('click', deleteSelectedAttendanceRecords);
  $('#clearRecordFilters').addEventListener('click', () => {
    $('#allSearchInput').value = '';
    $('#recordFromDate').value = '';
    $('#recordToDate').value = '';
    attendanceRangeMode = false;
    attendanceSelectedDate = attendanceTodayKey || dateKey();
    attendanceStatusFilter = 'all';
    refreshAttendanceList();
  });
  $('#previousMonth').addEventListener('click', () => { calendarMonth.setMonth(calendarMonth.getMonth() - 1); renderCalendar(); });
  $('#nextMonth').addEventListener('click', () => { calendarMonth.setMonth(calendarMonth.getMonth() + 1); renderCalendar(); });
  $('#exportButton').addEventListener('click', exportCsv);
  $('#exportAllButton').addEventListener('click', exportCsv);
  $('#menuButton').addEventListener('click', toggleNavigation);
  window.addEventListener('resize', syncNavigationButton);
  window.addEventListener('focus', () => {
    checkWorkspaceForUpdates();
    if (currentUser?.role === 'employee') {
      void refreshNotifications({ silentError: true });
      void refreshEmployeeDetails({ quiet: true });
    }
    syncProfileDeadlineTicker();
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      checkWorkspaceForUpdates();
      if (currentUser?.role === 'employee') {
        void refreshNotifications({ silentError: true });
        void refreshEmployeeDetails({ quiet: true });
      }
    }
    syncProfileDeadlineTicker();
  });
  $('#sidebarBackdrop').addEventListener('click', () => {
    setSidebarOpen(false);
    $('#menuButton').focus();
  });
  document.addEventListener('keydown', (event) => {
    submitFormWithEnter(event);
    if (event.key !== 'Escape' || !$('#sidebar').classList.contains('open')) return;
    setSidebarOpen(false);
    $('#menuButton').focus();
  });
}

attachEvents();
attachInstallEvents();
syncThemeControl();
bootstrap();
registerServiceWorkerAfterRender();
window.setInterval(() => {
  updateDateLabels();
  if (!document.hidden) checkWorkspaceForUpdates();
}, 15_000);
window.setInterval(updateAttendanceControls, 1000);
