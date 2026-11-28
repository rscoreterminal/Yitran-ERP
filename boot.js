(function () {
  let hint = '';
  try {
    hint = window.localStorage.getItem('yitran-session-hint') || '';
  } catch (error) {
    hint = '';
  }

  window.__yitranBootHint = hint === 'admin' || hint === 'employee' ? hint : '';

  const bootScreen = document.getElementById('bootScreen');
  const bootStatus = document.getElementById('bootStatus');
  const appSkeleton = document.getElementById('appSkeleton');
  const authScreen = document.getElementById('authScreen');

  if (window.__yitranBootHint) {
    if (bootScreen) bootScreen.hidden = true;
    if (appSkeleton) appSkeleton.hidden = false;
    window.__yitranBootstrapPromise = fetch('/api/bootstrap', { credentials: 'same-origin', cache: 'no-store' })
      .then(async (response) => {
        const payload = await response.json().catch(() => ({}));
        return { ok: response.ok, status: response.status, payload };
      });
  } else {
    if (authScreen) authScreen.hidden = false;
    if (bootScreen) bootScreen.hidden = true;
    window.__yitranConfigPromise = fetch('/api/config', { credentials: 'same-origin', cache: 'no-store' })
      .then(async (response) => ({ ok: response.ok, payload: await response.json().catch(() => ({})) }))
      .catch(() => ({ ok: false, payload: {} }));
  }

  if (window.__yitranBootstrapPromise) {
    const status = document.getElementById('appBootStatus') || bootStatus;
    Promise.race([
      window.__yitranBootstrapPromise,
      new Promise((resolve) => window.setTimeout(() => resolve({ slow: true }), 3000)),
    ]).then((result) => {
      if (result && result.slow) status.textContent = 'Starting the service, this can take up to a minute...';
    });
  }
})();
