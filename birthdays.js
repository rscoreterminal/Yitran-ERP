(function initializeBirthdayFeature(global) {
  const MIN_REFRESH_INTERVAL_MS = 10 * 60 * 1000;
  const GREETING_KEY_PREFIX = 'daymark-birthday-greeting:v1:';
  const BIRTHDAY_MESSAGES = Object.freeze([
    'Wishing you a day as wonderful as the work you do.',
    'May your day bring cake, laughter, and zero deadlines.',
    'Here’s to fresh ideas, bright moments, and your favourite treat.',
    'Hope your birthday brings a little extra joy to the whole day.',
    'Wishing you kind company, happy moments, and a lovely celebration.',
    'May the year ahead bring meaningful work and happy surprises.',
    'Take a moment to celebrate everything you bring to the team.',
    'Here’s to a day with more smiles than meetings.',
    'Hope today gives you time to pause, recharge, and enjoy.',
    'Wishing you bright beginnings and plenty of reasons to smile.',
    'May your day be cheerful, relaxed, and completely your kind of special.',
    'Here’s to a year of good ideas, shared wins, and lovely moments.',
    'Wishing you a birthday filled with laughter and your favourite cake.',
    'May the little things make today feel extra special.',
    'Hope your birthday is the perfect mix of fun, rest, and celebration.',
  ]);

  function firstName(name) {
    return String(name || '').trim().replace(/\s+/g, ' ').split(' ')[0] || '';
  }

  function remainingCount(total, visible = 3) {
    return Math.max(0, Number(total || 0) - Number(visible || 0));
  }

  function seenKey(list, date, employeeId = '') {
    return `daymark-birthday-seen:${employeeId || 'employee'}:${list}:${date}`;
  }

  function greetingKey(date) {
    return `${GREETING_KEY_PREFIX}${date}`;
  }

  function findOwnBirthday(people) {
    return Array.isArray(people) ? people.find((person) => person?.isMe === true) || null : null;
  }

  function birthdayMessageIndex(employeeId, date, count = BIRTHDAY_MESSAGES.length) {
    if (!Number.isInteger(count) || count < 1) return -1;
    const seed = `${employeeId || ''}|${date || ''}`;
    let hash = 2166136261;
    for (let index = 0; index < seed.length; index += 1) {
      hash = Math.imul(hash ^ seed.charCodeAt(index), 16777619);
    }
    return (hash >>> 0) % count;
  }

  function birthdayMessageFor(employeeId, date) {
    return BIRTHDAY_MESSAGES[birthdayMessageIndex(employeeId, date)] || '';
  }

  global.YITRAN_BIRTHDAY_HELPERS = Object.freeze({
    firstName,
    remainingCount,
    seenKey,
    greetingKey,
    findOwnBirthday,
    birthdayMessageIndex,
    birthdayMessageFor,
    birthdayMessageCount: BIRTHDAY_MESSAGES.length,
  });
  if (typeof document === 'undefined') return;

  let birthdayData = { today: [], tomorrow: [] };
  let expandedLists = { today: false, tomorrow: false };
  let activeUser = null;
  let apiRequest = null;
  let renderNotifications = null;
  let lastRequestAt = 0;
  let generation = 0;
  let inFlight = null;
  let running = false;
  let boundaryTimer = null;
  let deferredRefreshTimer = null;
  let visibilityListenerAttached = false;
  let greetingReady = false;
  let postLoginQueuePending = false;
  let greetingShownDate = '';
  let greetingOpener = null;
  let confettiCanvas = null;
  let confettiContext = null;
  let confettiFrame = null;
  let confettiParticles = [];
  let confettiElapsed = 0;
  let confettiLastFrame = null;
  const watchedDialogs = new WeakSet();

  function istDate(now = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const get = (type) => parts.find((part) => part.type === type).value;
    return `${get('year')}-${get('month')}-${get('day')}`;
  }

  function readLocalStorage(key) {
    try {
      return global.localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function writeLocalStorage(key, value) {
    try {
      global.localStorage.setItem(key, value);
      return true;
    } catch {
      return false;
    }
  }

  function hasSeenGreeting(date) {
    return greetingShownDate === date || readLocalStorage(greetingKey(date)) === 'shown';
  }

  function isListSeen(list) {
    if (!activeUser) return false;
    return readLocalStorage(seenKey(list, istDate(), activeUser.id)) === 'seen';
  }

  function markListSeen(list) {
    if (!activeUser || !birthdayData[list]?.length) return;
    writeLocalStorage(seenKey(list, istDate(), activeUser.id), 'seen');
  }

  function itemForList(list) {
    const people = birthdayData[list] || [];
    if (!people.length) return null;
    const isToday = list === 'today';
    const body = people.map((person) => (
      `${person.name} · ${person.employeeId}${person.designation ? ` · ${person.designation}` : ''}`
    )).join('\n');
    return {
      id: `virtual:birthday:${list}:${istDate()}`,
      type: 'birthday',
      birthdayList: list,
      title: isToday ? 'Birthdays today' : 'Birthday tomorrow',
      body,
      createdAt: new Date().toISOString(),
      read: isListSeen(list),
      acknowledged: isListSeen(list),
    };
  }

  function notificationItems() {
    if (activeUser?.role !== 'employee') return [];
    return ['today', 'tomorrow'].map(itemForList).filter(Boolean);
  }

  function notifyChanged() {
    if (typeof renderNotifications === 'function') renderNotifications();
  }

  function safePictureUrl(value) {
    return typeof value === 'string' && value.length <= 140_000
      && /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/i.test(value) ? value : '';
  }

  function initials(name) {
    return String(name || '').trim().split(/\s+/).filter(Boolean)
      .map((part) => part[0]).slice(0, 2).join('').toLocaleUpperCase('en-IN') || '—';
  }

  function createBirthdayRow(person) {
    const row = document.createElement('li');
    row.className = 'birthday-row';
    const avatar = document.createElement('span');
    avatar.className = 'birthday-avatar';
    avatar.setAttribute('aria-hidden', 'true');
    const picture = safePictureUrl(person.profilePicture);
    if (picture) {
      const image = document.createElement('img');
      image.src = picture;
      image.alt = '';
      image.decoding = 'async';
      image.addEventListener('error', () => {
        image.remove();
        avatar.textContent = initials(person.name);
      }, { once: true });
      avatar.append(image);
    } else {
      avatar.textContent = initials(person.name);
    }
    const details = document.createElement('span');
    details.className = 'birthday-person-copy';
    const name = document.createElement('strong');
    name.className = 'birthday-person-name';
    name.textContent = person.name || 'Employee';
    const employeeId = document.createElement('small');
    employeeId.className = 'birthday-person-id';
    employeeId.textContent = person.employeeId || '';
    const designation = document.createElement('small');
    designation.className = 'birthday-person-designation';
    designation.textContent = person.designation || 'Designation not provided';
    details.append(name, employeeId, designation);
    row.append(avatar, details);
    return row;
  }

  function renderBirthdayList(listName, people, elements) {
    const { section, rows, message, moreButton } = elements;
    section.hidden = people.length === 0;
    rows.replaceChildren();
    if (!people.length) return;

    const shown = expandedLists[listName] ? people.length : Math.min(3, people.length);
    people.slice(0, shown).forEach((person) => rows.append(createBirthdayRow(person)));
    if (listName === 'today') {
      message.textContent = people.length === 1
        ? `Wish ${firstName(people[0].name)} a happy birthday!`
        : 'Wish them a happy birthday!';
    } else {
      message.textContent = people.length === 1
        ? `${firstName(people[0].name)} celebrates tomorrow. Get your wishes ready!`
        : 'They celebrate tomorrow. Get your wishes ready!';
    }

    const more = remainingCount(people.length, 3);
    moreButton.hidden = more === 0 && !expandedLists[listName];
    moreButton.textContent = expandedLists[listName] ? 'Show fewer' : `+${more} more`;
    moreButton.setAttribute('aria-expanded', String(expandedLists[listName]));
  }

  function renderCard() {
    const card = document.getElementById('birthdayCard');
    if (!card) return;
    const today = Array.isArray(birthdayData.today) ? birthdayData.today : [];
    const tomorrow = Array.isArray(birthdayData.tomorrow) ? birthdayData.tomorrow : [];
    card.hidden = !running || (!today.length && !tomorrow.length);
    renderBirthdayList('today', today, {
      section: document.getElementById('birthdayTodaySection'),
      rows: document.getElementById('birthdayTodayRows'),
      message: document.getElementById('birthdayTodayMessage'),
      moreButton: document.getElementById('birthdayTodayMore'),
    });
    renderBirthdayList('tomorrow', tomorrow, {
      section: document.getElementById('birthdayTomorrowSection'),
      rows: document.getElementById('birthdayTomorrowRows'),
      message: document.getElementById('birthdayTomorrowMessage'),
      moreButton: document.getElementById('birthdayTomorrowMore'),
    });
  }

  function renderSelfRibbon() {
    const ribbon = document.getElementById('birthdaySelfRibbon');
    if (!ribbon) return;
    const person = findOwnBirthday(birthdayData.today);
    ribbon.hidden = !running || activeUser?.role !== 'employee' || !person;
    if (!person) return;
    const title = document.getElementById('birthdaySelfRibbonTitle');
    if (title) title.textContent = `Happy Birthday, ${firstName(person.name)}!`;
  }

  function renderAll() {
    renderCard();
    renderSelfRibbon();
    notifyChanged();
    maybeShowBirthdayGreeting();
  }

  function reduceMotionRequested() {
    return typeof global.matchMedia === 'function'
      && global.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function stopCelebration() {
    if (confettiFrame !== null) global.cancelAnimationFrame(confettiFrame);
    confettiFrame = null;
    confettiCanvas?.remove();
    confettiCanvas = null;
    confettiContext = null;
    confettiParticles = [];
    confettiElapsed = 0;
    confettiLastFrame = null;
    document.getElementById('birthdayGreetingDialog')?.classList.remove('is-celebrating');
  }

  function drawConfetti(timestamp) {
    if (!confettiCanvas || !confettiContext) return;
    if (document.hidden) {
      confettiFrame = null;
      confettiLastFrame = null;
      return;
    }
    if (confettiLastFrame !== null) confettiElapsed += timestamp - confettiLastFrame;
    confettiLastFrame = timestamp;
    if (confettiElapsed >= 3500) {
      stopCelebration();
      return;
    }

    const width = confettiCanvas.width / Math.min(global.devicePixelRatio || 1, 2);
    const height = confettiCanvas.height / Math.min(global.devicePixelRatio || 1, 2);
    confettiContext.clearRect(0, 0, width, height);
    for (const particle of confettiParticles) {
      particle.x += particle.vx;
      particle.y += particle.vy;
      particle.vy += 0.035;
      particle.rotation += particle.spin;
      if (particle.y > height + 12) {
        particle.y = -10;
        particle.x = Math.random() * width;
      }
      confettiContext.save();
      confettiContext.translate(particle.x, particle.y);
      confettiContext.rotate(particle.rotation);
      confettiContext.fillStyle = particle.color;
      confettiContext.fillRect(-particle.size / 2, -particle.size / 2, particle.size, particle.size * 0.65);
      confettiContext.restore();
    }
    confettiFrame = global.requestAnimationFrame(drawConfetti);
  }

  function startCelebration() {
    const dialog = document.getElementById('birthdayGreetingDialog');
    const art = document.getElementById('birthdayGreetingArt');
    if (!dialog || !art) return;
    dialog.classList.add('is-celebrating');
    if (reduceMotionRequested()) return;

    const canvas = document.createElement('canvas');
    canvas.className = 'birthday-confetti-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    const bounds = art.getBoundingClientRect();
    const ratio = Math.min(global.devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.round(bounds.width * ratio));
    canvas.height = Math.max(1, Math.round(bounds.height * ratio));
    canvas.style.width = `${bounds.width}px`;
    canvas.style.height = `${bounds.height}px`;
    art.append(canvas);
    const context = canvas.getContext('2d');
    if (!context) {
      canvas.remove();
      return;
    }
    context.scale(ratio, ratio);
    const palette = global.getComputedStyle(document.documentElement);
    const colors = ['--celebrate', '--blue', '--ok', '--warn']
      .map((token) => palette.getPropertyValue(token).trim())
      .filter(Boolean);
    confettiCanvas = canvas;
    confettiContext = context;
    confettiParticles = Array.from({ length: 110 }, () => ({
      x: Math.random() * bounds.width,
      y: Math.random() * bounds.height * 0.45 - bounds.height * 0.3,
      vx: (Math.random() - 0.5) * 2.2,
      vy: Math.random() * 1.8 + 0.8,
      size: Math.random() * 5 + 3,
      rotation: Math.random() * Math.PI,
      spin: (Math.random() - 0.5) * 0.12,
      color: colors[Math.floor(Math.random() * colors.length)] || '#873252',
    }));
    confettiElapsed = 0;
    confettiLastFrame = null;
    if (!document.hidden) confettiFrame = global.requestAnimationFrame(drawConfetti);
  }

  function showBirthdayGreeting(person, date = istDate()) {
    const dialog = document.getElementById('birthdayGreetingDialog');
    if (!dialog || dialog.open || !activeUser || activeUser.role !== 'employee') return;
    const first = firstName(person.name) || 'there';
    document.getElementById('birthdayGreetingTitle').textContent = `Happy Birthday, ${first}!`;
    const message = birthdayMessageFor(activeUser.id, date);
    document.getElementById('birthdayGreetingMessage').textContent = message;
    const focusedElement = document.activeElement;
    greetingOpener = focusedElement !== document.body && typeof focusedElement?.focus === 'function'
      ? focusedElement : null;
    dialog.showModal();
    greetingShownDate = date;
    writeLocalStorage(greetingKey(date), 'shown');
    document.getElementById('birthdayGreetingClose')?.focus({ preventScroll: true });
    startCelebration();
  }

  function watchDialogClose(dialog) {
    if (watchedDialogs.has(dialog)) return;
    watchedDialogs.add(dialog);
    dialog.addEventListener('close', () => {
      watchedDialogs.delete(dialog);
      maybeShowBirthdayGreeting();
    }, { once: true });
  }

  function maybeShowBirthdayGreeting() {
    if (!running || !greetingReady || postLoginQueuePending || activeUser?.role !== 'employee') return;
    const person = findOwnBirthday(birthdayData.today);
    if (!person) return;
    const date = istDate();
    if (hasSeenGreeting(date)) return;
    const dialog = document.getElementById('birthdayGreetingDialog');
    if (!dialog || dialog.open) return;
    const blockingDialogs = [...document.querySelectorAll('dialog[open]')].filter((openDialog) => openDialog !== dialog);
    if (blockingDialogs.length) {
      blockingDialogs.forEach(watchDialogClose);
      return;
    }
    showBirthdayGreeting(person, date);
  }

  function closeBirthdayGreeting() {
    const dialog = document.getElementById('birthdayGreetingDialog');
    if (dialog?.open) dialog.close();
  }

  function handleGreetingClosed() {
    stopCelebration();
    const opener = greetingOpener;
    greetingOpener = null;
    if (opener?.isConnected && !(typeof opener.closest === 'function' && opener.closest('[hidden]'))) {
      opener.focus({ preventScroll: true });
    }
  }

  function openGreetingReplay() {
    const person = findOwnBirthday(birthdayData.today);
    if (!running || activeUser?.role !== 'employee' || !person) return;
    const blockingDialogs = [...document.querySelectorAll('dialog[open]')];
    if (blockingDialogs.length) return;
    showBirthdayGreeting(person);
  }

  function getNextIstBoundary(now = new Date()) {
    const [year, month, day] = istDate(now).split('-').map(Number);
    const candidates = [0, 12].map((hour) => {
      let candidate = Date.UTC(year, month - 1, day, hour) - (5 * 60 + 30) * 60 * 1000;
      if (candidate <= now.getTime()) {
        candidate = Date.UTC(year, month - 1, day + 1, hour) - (5 * 60 + 30) * 60 * 1000;
      }
      return candidate;
    });
    return Math.min(...candidates);
  }

  function scheduleBoundaryRefresh() {
    if (boundaryTimer) global.clearTimeout(boundaryTimer);
    if (!running) return;
    const wait = Math.max(1, getNextIstBoundary() - Date.now());
    boundaryTimer = global.setTimeout(() => {
      boundaryTimer = null;
      void refreshBirthdays({ deferIfThrottled: true });
      scheduleBoundaryRefresh();
    }, wait);
  }

  function attachVisibilityListener() {
    if (visibilityListenerAttached) return;
    visibilityListenerAttached = true;
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && running && Date.now() - lastRequestAt >= MIN_REFRESH_INTERVAL_MS) {
        void refreshBirthdays();
      }
    });
  }

  async function refreshBirthdays({ deferIfThrottled = false } = {}) {
    if (!running || typeof apiRequest !== 'function') return;
    if (inFlight) return inFlight;
    const now = Date.now();
    const elapsed = now - lastRequestAt;
    if (lastRequestAt && elapsed < MIN_REFRESH_INTERVAL_MS) {
      if (deferIfThrottled) {
        if (deferredRefreshTimer) global.clearTimeout(deferredRefreshTimer);
        deferredRefreshTimer = global.setTimeout(() => {
          deferredRefreshTimer = null;
          void refreshBirthdays();
        }, Math.max(1, MIN_REFRESH_INTERVAL_MS - elapsed));
      }
      return;
    }

    lastRequestAt = now;
    const requestGeneration = generation;
    inFlight = (async () => {
      try {
        const result = await apiRequest('/api/birthdays');
        if (requestGeneration !== generation || !running) return;
        birthdayData = {
          today: Array.isArray(result.today) ? result.today : [],
          tomorrow: Array.isArray(result.tomorrow) ? result.tomorrow : [],
        };
        expandedLists = { today: false, tomorrow: false };
        renderAll();
      } catch {
        if (requestGeneration === generation && !birthdayData) {
          birthdayData = { today: [], tomorrow: [] };
          renderAll();
        }
      } finally {
        if (requestGeneration === generation) inFlight = null;
      }
    })();
    return inFlight;
  }

  function onWorkspaceOpened(user, request, renderNotificationPanel, freshSignIn = false) {
    const nextUser = user?.role === 'employee' || user?.role === 'admin' ? user : null;
    if (!nextUser || nextUser.mustChangePassword) {
      reset();
      return;
    }
    const changedUser = activeUser?.id !== nextUser.id;
    activeUser = nextUser;
    apiRequest = request;
    renderNotifications = renderNotificationPanel;
    running = true;
    greetingReady = false;
    postLoginQueuePending = Boolean(freshSignIn);
    if (changedUser) {
      generation += 1;
      birthdayData = { today: [], tomorrow: [] };
      expandedLists = { today: false, tomorrow: false };
      lastRequestAt = 0;
      inFlight = null;
    }
    attachVisibilityListener();
    renderAll();
    void refreshBirthdays({ deferIfThrottled: true });
    scheduleBoundaryRefresh();
  }

  function onWorkspaceReady() {
    greetingReady = true;
    maybeShowBirthdayGreeting();
  }

  function onDialogQueueFinished() {
    postLoginQueuePending = false;
    onWorkspaceReady();
  }

  function reset() {
    generation += 1;
    running = false;
    greetingReady = false;
    postLoginQueuePending = false;
    activeUser = null;
    apiRequest = null;
    renderNotifications = null;
    birthdayData = { today: [], tomorrow: [] };
    expandedLists = { today: false, tomorrow: false };
    lastRequestAt = 0;
    inFlight = null;
    if (boundaryTimer) global.clearTimeout(boundaryTimer);
    if (deferredRefreshTimer) global.clearTimeout(deferredRefreshTimer);
    boundaryTimer = null;
    deferredRefreshTimer = null;
    closeBirthdayGreeting();
    renderCard();
    renderSelfRibbon();
    notifyChanged();
  }

  function markNotificationSeen(list) {
    markListSeen(list);
    notifyChanged();
  }

  function markVisibleNotificationsSeen() {
    markListSeen('today');
    markListSeen('tomorrow');
    notifyChanged();
  }

  function markAllNotificationsSeen() {
    markVisibleNotificationsSeen();
  }

  function handleListToggle(list) {
    expandedLists[list] = !expandedLists[list];
    renderCard();
  }

  function initializeControls() {
    document.getElementById('birthdayTodayMore')?.addEventListener('click', () => handleListToggle('today'));
    document.getElementById('birthdayTomorrowMore')?.addEventListener('click', () => handleListToggle('tomorrow'));
    document.getElementById('birthdaySelfRibbonReplay')?.addEventListener('click', openGreetingReplay);
    document.getElementById('birthdayGreetingClose')?.addEventListener('click', closeBirthdayGreeting);
    document.getElementById('birthdayGreetingDone')?.addEventListener('click', closeBirthdayGreeting);
    const greetingDialog = document.getElementById('birthdayGreetingDialog');
    greetingDialog?.addEventListener('close', handleGreetingClosed);
    greetingDialog?.addEventListener('cancel', (event) => {
      event.preventDefault();
      closeBirthdayGreeting();
    });
    greetingDialog?.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      closeBirthdayGreeting();
    });
    greetingDialog?.addEventListener('click', (event) => {
      if (event.target === event.currentTarget) closeBirthdayGreeting();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        if (confettiFrame !== null) global.cancelAnimationFrame(confettiFrame);
        confettiFrame = null;
        confettiLastFrame = null;
      } else if (confettiCanvas && confettiFrame === null) {
        confettiFrame = global.requestAnimationFrame(drawConfetti);
      }
    });
  }

  initializeControls();
  global.YitranBirthdays = Object.freeze({
    onWorkspaceOpened,
    onWorkspaceReady,
    onDialogQueueFinished,
    reset,
    renderCard,
    notificationItems,
    markNotificationSeen,
    markVisibleNotificationsSeen,
    markAllNotificationsSeen,
  });
}(typeof window === 'undefined' ? globalThis : window));
