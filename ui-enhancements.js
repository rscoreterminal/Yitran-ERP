(() => {
  const quotes = window.YITRAN_DAILY_QUOTES;
  const quoteElement = document.getElementById('dailyQuote');
  const quoteText = document.getElementById('dailyQuoteText');
  const quoteAttribution = document.getElementById('dailyQuoteAttribution');
  if (!Array.isArray(quotes) || quotes.length === 0 || !quoteElement || !quoteText || !quoteAttribution) {
    throw new Error('The daily quote list or Overview quote element is unavailable.');
  }

  const inMemorySelections = new Map();
  function readSelection(key) {
    try {
      const value = window.localStorage.getItem(key);
      if (value === null || value === '') return null;
      const saved = Number(value);
      return Number.isInteger(saved) && saved >= 0 && saved < quotes.length ? saved : null;
    } catch (error) {
      console.warn('The previous Overview quote could not be read.', error);
      return inMemorySelections.get(key) ?? null;
    }
  }

  function saveSelection(key, index) {
    inMemorySelections.set(key, index);
    try {
      window.localStorage.setItem(key, String(index));
    } catch (error) {
      console.warn('The Overview quote could not be saved for session restore.', error);
    }
  }

  function randomIndexExcept(previousIndex) {
    if (quotes.length === 1) return 0;
    if (!Number.isInteger(previousIndex) || previousIndex < 0 || previousIndex >= quotes.length) {
      return Math.floor(Math.random() * quotes.length);
    }
    const candidate = Math.floor(Math.random() * (quotes.length - 1));
    return candidate >= previousIndex ? candidate + 1 : candidate;
  }

  window.addEventListener('yitran:workspace-opened', (event) => {
    const { employeeId, name, role, freshLogin } = event.detail || {};
    if (typeof name !== 'string' || !name.trim()) return;

    const identity = `${role || 'user'}:${employeeId || name.trim().toLowerCase()}`;
    const selectionKey = `yitran-overview-quote:${identity}`;
    const previousIndex = readSelection(selectionKey);
    const index = freshLogin || previousIndex === null
      ? randomIndexExcept(previousIndex)
      : previousIndex;
    const firstName = name.trim().split(/\s+/)[0];

    quoteText.textContent = `${firstName}, ${quotes[index]}`;
    quoteAttribution.textContent = '— Yitran ERP';
    quoteElement.hidden = false;
    saveSelection(selectionKey, index);
  });
})();
