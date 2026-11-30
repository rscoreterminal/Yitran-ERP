(() => {
  const quotes = window.YITRAN_DAILY_QUOTES;
  const quoteElement = document.getElementById('dailyQuote');
  if (!Array.isArray(quotes) || quotes.length === 0 || !quoteElement) {
    throw new Error('The daily quote list or Overview quote element is unavailable.');
  }

  const partsFor = (date) => Object.fromEntries(new Intl.DateTimeFormat('en', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(date).filter((part) => part.type !== 'literal').map((part) => [part.type, Number(part.value)]));

  let midnightTimer;
  function renderDailyQuote() {
    const now = new Date();
    const { year, month, day } = partsFor(now);
    const dayOfYear = Math.floor((Date.UTC(year, month - 1, day) - Date.UTC(year, 0, 1)) / 86_400_000);
    quoteElement.textContent = quotes[dayOfYear % quotes.length];

    window.clearTimeout(midnightTimer);
    const nextMidnight = Date.UTC(year, month - 1, day + 1) - (5 * 60 + 30) * 60_000;
    midnightTimer = window.setTimeout(renderDailyQuote, Math.max(1000, nextMidnight - now.getTime() + 1000));
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) renderDailyQuote();
  });
  renderDailyQuote();
})();
