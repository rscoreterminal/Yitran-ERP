const { validDate, istDate, isEmployedOn } = require('./employee-details-logic.js');

const BIRTHDAY_TOMORROW_HEADS_UP_HOUR_IST = 12;

function birthdayWindow(now = new Date()) {
  const today = istDate(now);
  const [year, month, day] = today.split('-').map(Number);
  const tomorrowDate = new Date(Date.UTC(year, month - 1, day + 1));
  const tomorrow = `${tomorrowDate.getUTCFullYear()}-${String(tomorrowDate.getUTCMonth() + 1).padStart(2, '0')}-${String(tomorrowDate.getUTCDate()).padStart(2, '0')}`;
  const hour = Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now).find((part) => part.type === 'hour').value);
  return {
    today,
    tomorrow: hour >= BIRTHDAY_TOMORROW_HEADS_UP_HOUR_IST ? tomorrow : null,
  };
}

function birthdayMatchesDate(dateOfBirth, occurrenceDate) {
  if (!validDate(dateOfBirth) || !validDate(occurrenceDate)) return false;
  const [, birthMonth, birthDay] = dateOfBirth.split('-');
  const [year, targetMonth, targetDay] = occurrenceDate.split('-');
  const leapYear = Number(year) % 4 === 0 && (Number(year) % 100 !== 0 || Number(year) % 400 === 0);
  const celebratedMonth = birthMonth === '02' && birthDay === '29' && !leapYear ? '02' : birthMonth;
  const celebratedDay = birthMonth === '02' && birthDay === '29' && !leapYear ? '28' : birthDay;
  return celebratedMonth === targetMonth && celebratedDay === targetDay;
}

function buildBirthdayLists({ employees, employeeDetails, requesterId, now = new Date() }) {
  const window = birthdayWindow(now);
  const today = [];
  const tomorrow = [];

  for (const employee of employees) {
    if (employee.role !== 'employee' || employee.active !== true || !isEmployedOn(employee, window.today)) continue;
    const details = employeeDetails[employee.id];
    if (details?.status !== 'submitted' || !validDate(details.dateOfBirth)) continue;

    const isRequester = employee.id === requesterId;
    const matchesToday = birthdayMatchesDate(details.dateOfBirth, window.today);
    const matchesTomorrow = window.tomorrow
      ? birthdayMatchesDate(details.dateOfBirth, window.tomorrow)
      : false;

    const item = {
      name: employee.name,
      employeeId: employee.id,
      designation: employee.designation || '',
    };
    if (employee.profilePicture) item.profilePicture = employee.profilePicture;
    if (matchesToday) {
      today.push(isRequester ? { ...item, isMe: true } : item);
    }
    if (matchesTomorrow && !isRequester) tomorrow.push(item);
  }

  const byName = (left, right) => left.name.localeCompare(right.name);
  today.sort(byName);
  tomorrow.sort(byName);
  return { today, tomorrow };
}

module.exports = {
  BIRTHDAY_TOMORROW_HEADS_UP_HOUR_IST,
  birthdayWindow,
  birthdayMatchesDate,
  buildBirthdayLists,
};
