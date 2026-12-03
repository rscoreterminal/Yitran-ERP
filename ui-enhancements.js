(() => {
  const LOCATION_CACHE_KEY = 'yitran-attendance-location-addresses';
  const LOCATION_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
  const LOCATION_CACHE_MAX_ENTRIES = 200;
  const NOMINATIM_MIN_INTERVAL_MS = 1000;
  const NOMINATIM_TIMEOUT_MS = 5000;

  function hasCoordinates(latitude, longitude) {
    return Number.isFinite(latitude) && latitude >= -90 && latitude <= 90
      && Number.isFinite(longitude) && longitude >= -180 && longitude <= 180;
  }

  function buildMapsUrl(latitude, longitude) {
    if (!hasCoordinates(latitude, longitude)) return null;
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${latitude},${longitude}`)}`;
  }

  function roundCoordinates(latitude, longitude) {
    if (!hasCoordinates(latitude, longitude)) return null;
    return {
      latitude: Number(latitude.toFixed(4)),
      longitude: Number(longitude.toFixed(4)),
    };
  }

  function locationCacheKey(latitude, longitude) {
    const rounded = roundCoordinates(latitude, longitude);
    return rounded ? `${rounded.latitude.toFixed(4)},${rounded.longitude.toFixed(4)}` : null;
  }

  function shortenNominatimAddress(result, maxLength = 60) {
    const address = result?.address;
    if (!address || typeof address !== 'object') return '';
    const clean = (value) => typeof value === 'string'
      ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
      : '';
    const nearby = [
      address.neighbourhood,
      address.neighborhood,
      address.residential,
      address.suburb,
      address.road,
      address.hamlet,
      address.quarter,
      address.city_district,
    ].map(clean).find(Boolean);
    const locality = [
      address.city,
      address.town,
      address.village,
      address.municipality,
      address.county,
      address.state_district,
    ].map(clean).find(Boolean);
    const parts = [nearby, locality].filter((part, index, list) => (
      part && list.findIndex((candidate) => candidate && candidate.toLowerCase() === part.toLowerCase()) === index
    ));
    const line = parts.join(', ');
    const limit = Number.isInteger(maxLength) && maxLength > 0 ? maxLength : 60;
    const characters = Array.from(line);
    return characters.length > limit
      ? `${characters.slice(0, limit - 1).join('').trimEnd()}…`
      : line;
  }

  function isValidAddressCacheEntry(entry, now) {
    const age = now - entry?.savedAt;
    return Boolean(entry && typeof entry.address === 'string' && entry.address
      && Number.isFinite(entry.savedAt) && age >= 0 && age < LOCATION_CACHE_TTL_MS);
  }

  function pruneAddressCache(cache, now = Date.now()) {
    if (!cache || typeof cache !== 'object' || Array.isArray(cache)) return {};
    const entries = Object.entries(cache)
      .filter(([, entry]) => isValidAddressCacheEntry(entry, now))
      .sort((left, right) => left[1].savedAt - right[1].savedAt)
      .slice(-LOCATION_CACHE_MAX_ENTRIES);
    return Object.fromEntries(entries);
  }

  function getCachedAddress(cache, key, now = Date.now()) {
    const entry = cache && typeof cache === 'object' ? cache[key] : null;
    return isValidAddressCacheEntry(entry, now) ? entry.address : null;
  }

  function setCachedAddress(cache, key, address, now = Date.now()) {
    if (typeof key !== 'string' || !key || typeof address !== 'string' || !address.trim()) {
      return pruneAddressCache(cache, now);
    }
    return pruneAddressCache({
      ...pruneAddressCache(cache, now),
      [key]: { address: address.trim(), savedAt: now },
    }, now);
  }

  window.YITRAN_LOCATION_HELPERS = Object.freeze({
    buildMapsUrl,
    roundCoordinates,
    locationCacheKey,
    shortenNominatimAddress,
    pruneAddressCache,
    getCachedAddress,
    setCachedAddress,
    cacheTtlMs: LOCATION_CACHE_TTL_MS,
    cacheMaxEntries: LOCATION_CACHE_MAX_ENTRIES,
  });

  const quotes = window.YITRAN_DAILY_QUOTES;
  const quoteElement = document.getElementById('dailyQuote');
  const quoteText = document.getElementById('dailyQuoteText');
  const quoteAuthor = document.getElementById('dailyQuoteAuthor');
  if (!Array.isArray(quotes) || quotes.length === 0 || !quoteElement || !quoteText || !quoteAuthor) {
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
    const { employeeId, role, freshLogin } = event.detail || {};

    const identity = `${role || 'user'}:${employeeId || 'account'}`;
    const selectionKey = `yitran-overview-quote:${identity}`;
    const previousIndex = readSelection(selectionKey);
    const index = freshLogin || previousIndex === null
      ? randomIndexExcept(previousIndex)
      : previousIndex;
    const selected = quotes[index];
    const quote = typeof selected === 'string'
      ? { quote: selected, author: '' }
      : selected;

    quoteText.textContent = quote.quote;
    quoteAuthor.textContent = quote.author ? `— ${quote.author}` : '';
    quoteAuthor.hidden = !quote.author;
    quoteElement.hidden = false;
    saveSelection(selectionKey, index);
  });

  function readLocationAddressCache() {
    let saved = {};
    try {
      const serialized = window.localStorage.getItem(LOCATION_CACHE_KEY);
      if (serialized) {
        const parsed = JSON.parse(serialized);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) saved = parsed;
      }
    } catch (error) {
      console.warn('The attendance address cache could not be read.', error);
    }
    const cache = pruneAddressCache(saved);
    try {
      window.localStorage.setItem(LOCATION_CACHE_KEY, JSON.stringify(cache));
    } catch (error) {
      console.warn('The attendance address cache could not be updated.', error);
    }
    return cache;
  }

  function saveLocationAddress(key, address) {
    const cache = setCachedAddress(readLocationAddressCache(), key, address);
    try {
      window.localStorage.setItem(LOCATION_CACHE_KEY, JSON.stringify(cache));
    } catch (error) {
      console.warn('The attendance address cache could not be saved.', error);
    }
  }

  function createLocationIcon(symbol, className) {
    const namespace = 'http://www.w3.org/2000/svg';
    const icon = document.createElementNS(namespace, 'svg');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('aria-hidden', 'true');
    icon.classList.add('icon', className);
    const use = document.createElementNS(namespace, 'use');
    use.setAttribute('href', `#${symbol}`);
    icon.appendChild(use);
    return icon;
  }

  function locationFallback(punch) {
    const mode = punch.mode === 'field' ? 'field' : 'office';
    const status = ['pending', 'approved', 'rejected'].includes(punch.reviewStatus)
      ? punch.reviewStatus
      : 'verified';
    const officeName = typeof punch.locationName === 'string' ? punch.locationName.trim() : '';
    return mode === 'office' && status === 'verified' && officeName
      ? officeName
      : 'Field location';
  }

  function addPhotoLocationRow(figure, punch, kind, cachedAddress) {
    const caption = figure.querySelector('figcaption');
    if (!caption) return null;
    const mapsUrl = buildMapsUrl(punch.latitude, punch.longitude);
    if (!mapsUrl) {
      const missing = document.createElement('p');
      missing.className = 'attendance-photo-location-missing muted';
      missing.textContent = 'Location not recorded';
      figure.insertBefore(missing, caption.nextSibling);
      return null;
    }

    const row = document.createElement('a');
    row.className = 'attendance-photo-location';
    row.href = mapsUrl;
    row.target = '_blank';
    row.rel = 'noopener noreferrer';
    row.setAttribute('aria-label', `Open ${kind} location in Maps`);
    row.appendChild(createLocationIcon('i-map-pin', 'attendance-photo-location-pin'));

    const copy = document.createElement('span');
    copy.className = 'attendance-photo-location-copy';
    const address = document.createElement('span');
    address.className = 'attendance-photo-location-address';
    address.setAttribute('aria-live', 'polite');
    address.textContent = cachedAddress || 'Finding address…';
    copy.appendChild(address);

    const details = document.createElement('span');
    details.className = 'attendance-photo-location-details';
    if (Number.isFinite(punch.accuracy) && punch.accuracy > 100) {
      const accuracy = document.createElement('span');
      accuracy.className = 'attendance-photo-location-accuracy';
      accuracy.textContent = `± ${Math.round(punch.accuracy)} m`;
      details.appendChild(accuracy);
    }
    if (punch.mode === 'field') {
      const field = document.createElement('span');
      field.className = 'attendance-photo-location-chip attendance-photo-location-chip-field';
      field.textContent = 'Field';
      details.appendChild(field);
    }
    if (punch.reviewStatus === 'pending') {
      const pending = document.createElement('span');
      pending.className = 'attendance-photo-location-chip attendance-photo-location-chip-pending';
      pending.textContent = 'Pending';
      details.appendChild(pending);
    }
    if (details.childNodes.length) copy.appendChild(details);

    const hint = document.createElement('span');
    hint.className = 'attendance-photo-location-hint';
    const hintText = document.createElement('span');
    hintText.textContent = 'Open in Maps';
    hint.appendChild(hintText);
    hint.appendChild(createLocationIcon('i-external-link', 'attendance-photo-location-external'));
    row.appendChild(copy);
    row.appendChild(hint);
    figure.insertBefore(row, caption.nextSibling);
    return { address, key: locationCacheKey(punch.latitude, punch.longitude), fallback: locationFallback(punch) };
  }

  let geocodeQueue = Promise.resolve();
  let lastGeocodeStartedAt = 0;
  let photoDialogGeneration = 0;

  async function reverseGeocode(latitude, longitude) {
    if (!window.fetch || !window.AbortController) return null;
    const controller = new window.AbortController();
    const timeout = window.setTimeout(() => controller.abort(), NOMINATIM_TIMEOUT_MS);
    const query = new URLSearchParams({
      format: 'jsonv2',
      lat: String(latitude),
      lon: String(longitude),
      zoom: '17',
      addressdetails: '1',
    });
    try {
      const response = await window.fetch(`https://nominatim.openstreetmap.org/reverse?${query}`, {
        headers: { 'Accept-Language': 'en' },
        referrerPolicy: 'origin',
        signal: controller.signal,
      });
      if (!response.ok) return null;
      const result = shortenNominatimAddress(await response.json());
      return result || null;
    } catch {
      return null;
    } finally {
      window.clearTimeout(timeout);
    }
  }

  function enqueueReverseGeocode(latitude, longitude) {
    const request = geocodeQueue.then(async () => {
      const wait = NOMINATIM_MIN_INTERVAL_MS - (Date.now() - lastGeocodeStartedAt);
      if (wait > 0) await new Promise((resolve) => window.setTimeout(resolve, wait));
      lastGeocodeStartedAt = Date.now();
      return reverseGeocode(latitude, longitude);
    });
    geocodeQueue = request.then(() => undefined, () => undefined);
    return request;
  }

  window.addEventListener('yitran:attendance-photos-opened', (event) => {
    const record = event.detail?.record;
    const content = document.getElementById('formDialogContent');
    const dialog = document.getElementById('formDialog');
    const gallery = content?.querySelector('.selfie-gallery');
    if (!record || !gallery || !dialog?.open) return;

    const punches = [
      { punch: record.checkIn, kind: 'check-in' },
      { punch: record.checkOut, kind: 'check-out' },
    ].filter(({ punch }) => punch?.photoUrl);
    const figures = gallery.querySelectorAll('figure');
    const cachedAddresses = readLocationAddressCache();
    const generation = ++photoDialogGeneration;
    let requestCount = 0;

    punches.slice(0, 2).forEach(({ punch, kind }, index) => {
      const figure = figures[index];
      if (!figure) return;
      const cacheKey = locationCacheKey(punch.latitude, punch.longitude);
      const cachedAddress = cacheKey ? getCachedAddress(cachedAddresses, cacheKey) : null;
      const row = addPhotoLocationRow(figure, punch, kind, cachedAddress);
      if (!row || cachedAddress || !row.key) return;
      if (requestCount >= 2) {
        row.address.textContent = row.fallback;
        return;
      }
      requestCount += 1;
      void enqueueReverseGeocode(punch.latitude, punch.longitude).then((address) => {
        if (address) saveLocationAddress(row.key, address);
        if (generation !== photoDialogGeneration || !dialog.open || !row.address.isConnected) return;
        row.address.textContent = address || row.fallback;
      }).catch(() => {
        if (generation === photoDialogGeneration && dialog.open && row.address.isConnected) {
          row.address.textContent = row.fallback;
        }
      });
    });
  });
})();
