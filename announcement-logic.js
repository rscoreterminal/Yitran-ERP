const notificationProviders = new Set();

function registerNotificationProvider(provider) {
  if (typeof provider !== 'function') throw new TypeError('Notification provider must be a function.');
  notificationProviders.add(provider);
  return () => notificationProviders.delete(provider);
}

function cleanAnnouncementText(value, preserveLineBreaks = true) {
  const controls = preserveLineBreaks
    ? /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g
    : /[\u0000-\u001f\u007f-\u009f]/g;
  return String(value).replace(controls, '').trim();
}

function audienceMatches(audience, employeeId) {
  return audience === 'all'
    || (audience && Array.isArray(audience.employeeIds) && audience.employeeIds.includes(employeeId));
}

function announcementStatus(announcement, now) {
  if (announcement.endedAt) return 'ended';
  const startsAt = new Date(announcement.startsAt);
  const expiresAt = new Date(announcement.expiresAt);
  if (Number.isNaN(startsAt.valueOf()) || Number.isNaN(expiresAt.valueOf())) return 'ended';
  if (startsAt > now) return 'scheduled';
  if (expiresAt <= now) return 'ended';
  return 'active';
}

function activeForEmployee(announcement, employeeId, now) {
  return announcementStatus(announcement, now) === 'active'
    && audienceMatches(announcement.audience, employeeId);
}

module.exports = {
  registerNotificationProvider,
  notificationProviders,
  cleanAnnouncementText,
  audienceMatches,
  announcementStatus,
  activeForEmployee,
};
