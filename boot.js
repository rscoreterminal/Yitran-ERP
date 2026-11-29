(function () {
  let hint = '';
  try {
    hint = window.localStorage.getItem('yitran-session-hint') || '';
  } catch (error) {
    hint = '';
  }

  try {
    for (let index = window.localStorage.length - 1; index >= 0; index -= 1) {
      const key = window.localStorage.key(index);
      if (!key) continue;
      const value = window.localStorage.getItem(key) || '';
      if (/yitran-remembered-login/i.test(key)) {
        try {
          const parsed = JSON.parse(value);
          if (parsed && typeof parsed.username === 'string') {
            window.localStorage.setItem(key, JSON.stringify({ username: parsed.username }));
          } else if (parsed && Object.hasOwn(parsed, 'password')) {
            window.localStorage.removeItem(key);
          }
        } catch (error) {
          window.localStorage.removeItem(key);
        }
      } else if (/password/i.test(key) || /"password"\s*:/i.test(value)) {
        window.localStorage.removeItem(key);
      }
    }
  } catch (error) {}

  window.__yitranBootHint = hint === 'admin' || hint === 'employee' ? hint : '';

  const bootScreen = document.getElementById('bootScreen');
  const bootStatus = document.getElementById('bootStatus');
  const appSkeleton = document.getElementById('appSkeleton');
  const authScreen = document.getElementById('authScreen');
  window.__yitranBootStartedAt = window.performance.now();

  if (window.__yitranBootHint) {
    if (appSkeleton) appSkeleton.hidden = false;
    window.__yitranBootstrapPromise = fetch('/api/bootstrap', { credentials: 'same-origin', cache: 'no-store' })
      .then(async (response) => {
        const payload = await response.json().catch(() => ({}));
        return { ok: response.ok, status: response.status, payload };
      });
  } else {
    if (authScreen) authScreen.hidden = false;
    window.__yitranConfigPromise = fetch('/api/config', { credentials: 'same-origin', cache: 'no-store' })
      .then(async (response) => ({ ok: response.ok, payload: await response.json().catch(() => ({})) }))
      .catch(() => ({ ok: false, payload: {} }));
  }

  const startupPromise = window.__yitranBootstrapPromise || window.__yitranConfigPromise;
  if (startupPromise) {
    Promise.race([
      startupPromise,
      new Promise((resolve) => window.setTimeout(() => resolve({ slow: true }), 3000)),
    ]).then((result) => {
      if (result && result.slow) {
        const message = 'Starting the service, this can take up to a minute...';
        const skeletonStatus = document.getElementById('appBootStatus');
        if (bootStatus) bootStatus.textContent = message;
        if (skeletonStatus) skeletonStatus.textContent = message;
      }
    });
  }
})();
