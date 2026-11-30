(function initializeEmployeeDetailsShared(global) {
  const verhoeffD = [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
    [2, 3, 4, 0, 1, 7, 8, 9, 5, 6], [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
    [4, 0, 1, 2, 3, 9, 5, 6, 7, 8], [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
    [6, 5, 9, 8, 7, 1, 0, 4, 3, 2], [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
    [8, 7, 6, 5, 9, 3, 2, 1, 0, 4], [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
  ];
  const verhoeffP = [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
    [5, 8, 0, 3, 7, 9, 6, 1, 4, 2], [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
    [9, 4, 5, 3, 1, 2, 6, 8, 7, 0], [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
    [2, 7, 9, 3, 8, 0, 6, 4, 1, 5], [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
  ];
  function formatAadhaar(value) {
    const digits = String(value || '').replace(/\D/g, '').slice(0, 12);
    return digits.match(/.{1,4}/g)?.join(' ') || '';
  }

  function formatCountdown(milliseconds) {
    const totalSeconds = Math.max(0, Math.floor(Math.abs(milliseconds) / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const duration = milliseconds < 0
      ? (hours > 0 ? `${hours} h ${minutes} m` : `${minutes} m`)
      : hours > 0 ? `${hours} h ${minutes} m ${seconds} s` : `${minutes} m ${seconds} s`;
    return milliseconds < 0 ? `Overdue by ${duration}` : duration;
  }

  function isValidAadhaar(value) {
    const digits = String(value || '').replace(/\D/g, '');
    if (!/^[2-9]\d{11}$/.test(digits)) return false;
    let checksum = 0;
    for (let index = 0; index < digits.length; index += 1) {
      checksum = verhoeffD[checksum][verhoeffP[index % 8][Number(digits[digits.length - index - 1])]];
    }
    return checksum === 0;
  }

  const api = { formatAadhaar, formatCountdown, isValidAadhaar };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.EmployeeDetailsShared = api;
}(typeof window === 'undefined' ? globalThis : window));
