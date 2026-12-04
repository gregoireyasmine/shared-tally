(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  // ---------- small helpers ----------

  const store = {
    get(key, fallback) {
      try {
        const v = localStorage.getItem(key);
        return v == null ? fallback : JSON.parse(v);
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem(key, JSON.stringify(value));
      } catch { /* private mode: keep going without saving */ }
    },
    remove(key) {
      try {
        localStorage.removeItem(key);
      } catch { /* ignore */ }
    },
  };

  function randomId() {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  // This phone's private id. The server uses it to tell phones apart and to
  // make sure a retried batch of taps is never counted twice.
  let deviceId = store.get('tally:device', null);
  if (!deviceId) {
    deviceId = randomId();
    store.set('tally:device', deviceId);
  }

  const getLabel = () => store.get('tally:label', '');

  async function post(path, body) {
    return fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  let toastTimer = null;
  function toast(text) {
    const el = $('toast');
    el.textContent = text;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2200);
  }

  const signed = (n) => (n > 0 ? '+' + n : n < 0 ? '−' + Math.abs(n) : '0');

  // ---------- routing ----------

  const views = ['home', 'counter', 'gone'];
  function show(name) {
    for (const v of views) $(v).hidden = v !== name;
  }

  function go(path) {
    history.pushState(null, '', path);
    route();
  }

  function route() {
    closeSheet();
    const m = location.pathname.match(/^\/c\/([A-Za-z0-9]+)\/?$/);
    if (m) {
      openCounter(m[1].toUpperCase());
    } else {
      closeSession();
      renderRecent();
      show('home');
      document.title = 'Shared Tally';
    }
  }

  window.addEventListener('popstate', route);

  // ---------- home ----------

  function getRecent() {
    const list = store.get('tally:recent', []);
    return Array.isArray(list) ? list : [];
  }

  function saveRecent(code, name) {
    const list = getRecent().filter((r) => r.code !== code);
    list.unshift({ code, name });
    store.set('tally:recent', list.slice(0, 6));
  }

  function forgetRecent(code) {
    store.set('tally:recent', getRecent().filter((r) => r.code !== code));
    store.remove('tally:room:' + code);
  }

  function renderRecent() {
    const list = getRecent();
    const ul = $('recentList');
    ul.textContent = '';
    for (const r of list) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      const name = document.createElement('span');
      name.textContent = r.name || 'Counter';
      const code = document.createElement('code');
      code.textContent = r.code;
      btn.append(name, code);
      btn.addEventListener('click', () => go('/c/' + r.code));
      li.append(btn);
      ul.append(li);
    }
    $('recent').hidden = list.length === 0;
  }

  $('createForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button');
    btn.disabled = true;
    try {
      const res = await post('/api/rooms', { name: $('newName').value });
      if (!res.ok) throw new Error();
      const room = await res.json();
      $('newName').value = '';
      pendingInvite = room.code; // show the invite sheet as soon as it's live
      go('/c/' + room.code);
    } catch {
      toast('Could not create the counter. Check the connection.');
    } finally {
      btn.disabled = false;
    }
  });

  const joinCode = $('joinCode');
  joinCode.addEventListener('input', () => {
    joinCode.value = joinCode.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
    $('joinError').hidden = true;
  });

  $('joinForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = joinCode.value.trim().toUpperCase();
    const err = $('joinError');
    if (!code) {
      joinCode.focus();
      return;
    }
    try {
      const res = await fetch('/api/rooms/' + encodeURIComponent(code));
      if (res.status === 404) {
        err.textContent = 'No counter with the code ' + code + '. Check it and try again.';
        err.hidden = false;
        return;
      }
      if (!res.ok) throw new Error();
      joinCode.value = '';
      go('/c/' + code);
    } catch {
      err.textContent = 'Could not reach the server. Check the connection.';
      err.hidden = false;
    }
  });

  $('goneHome').addEventListener('click', () => go('/'));

  // ---------- counter session ----------
  //
  // Taps are shown instantly and sent in numbered batches:
  //   pending  taps not yet sent
  //   sent     the one batch currently on its way { seq, delta }
  // The server echoes back "ack" = the highest batch number it has counted for
  // this phone, so the number on screen is always
  //   server count + whatever of ours the server hasn't counted yet.
  // Both are saved on the phone, so taps made offline survive a reload.

  let session = null;
  let pendingInvite = null;

  function openCounter(code) {
    if (session && session.code === code) return;
    closeSession();
    const saved = store.get('tally:room:' + code, {}) || {};
    session = {
      code,
      seq: saved.seq || 0,
      sent: saved.sent || null,
      pending: saved.pending || 0,
      server: null,
      fresh: true, // accept the next state whatever its revision
      live: false,
      lastBeat: 0,
      es: null,
      flushing: false,
      retries: 0,
      flushTimer: null,
      reconnectTimer: null,
      shown: null,
      held: false, // a batch was refused because the counter is locked; resend on unlock
      guard: false, // this phone's own screen lock
    };
    $('codeChip').textContent = code;
    $('sheetCode').textContent = code;
    $('roomName').textContent = getRecent().find((r) => r.code === code)?.name || ' ';
    show('counter');
    setGuard(store.get('tally:guard:' + code, false) === true);
    render();
    connect(session);
    keepAwake();
  }

  function closeSession() {
    const s = session;
    if (!s) return;
    session = null;
    if (s.es) s.es.close();
    clearTimeout(s.flushTimer);
    clearTimeout(s.reconnectTimer);
    releaseWake();
  }

  function persist(s) {
    store.set('tally:room:' + s.code, { seq: s.seq, sent: s.sent, pending: s.pending });
  }

  function connect(s) {
    if (s !== session) return;
    clearTimeout(s.reconnectTimer);
    s.reconnectTimer = null;
    if (s.es) s.es.close();

    const qs = new URLSearchParams({ device: deviceId, label: getLabel() });
    const es = new EventSource('/api/rooms/' + s.code + '/events?' + qs);
    s.es = es;

    es.onopen = () => {
      if (s !== session || s.es !== es) return;
      s.fresh = true;
      s.lastBeat = Date.now();
      flush();
    };
    es.onmessage = (e) => {
      if (s !== session || s.es !== es) return;
      s.lastBeat = Date.now();
      s.live = true;
      applyState(s, JSON.parse(e.data));
    };
    es.addEventListener('ping', () => { s.lastBeat = Date.now(); });
    es.onerror = () => {
      if (s !== session || s.es !== es) return;
      s.live = false;
      render();
      // CONNECTING means the browser is retrying by itself. CLOSED means the
      // server refused (e.g. the counter is gone), so find out why.
      if (es.readyState === EventSource.CLOSED) checkRoom(s);
    };
  }

  async function checkRoom(s) {
    let wait = 3000;
    try {
      const res = await fetch('/api/rooms/' + s.code);
      if (s !== session) return;
      if (res.status === 404) return roomGone(s);
      wait = 1500;
    } catch { /* offline: just try again */ }
    if (s !== session) return;
    clearTimeout(s.reconnectTimer);
    s.reconnectTimer = setTimeout(() => connect(s), wait);
  }

  function roomGone(s) {
    if (s !== session) return;
    closeSession();
    closeSheet();
    forgetRecent(s.code);
    $('goneCode').textContent = s.code;
    show('gone');
  }

  function applyState(s, state) {
    if (!s.fresh && s.server && state.rev < s.server.rev) return; // stale, a newer one already arrived
    s.fresh = false;
    s.server = state;
    if (state.ack > s.seq) s.seq = state.ack;
    if (s.sent && state.ack >= s.sent.seq) s.sent = null;
    persist(s);
    saveRecent(s.code, state.name);
    render();
    if (s.held && !state.locked) {
      // the admin unlocked the counter: send the taps that were kept back
      s.held = false;
      flush();
    }
    if (pendingInvite === s.code) {
      pendingInvite = null;
      openSheet();
    }
  }

  // Taps of ours the server hasn't counted yet.
  function unsynced(s) {
    let n = s.pending;
    if (s.sent && (!s.server || s.sent.seq > s.server.ack)) n += s.sent.delta;
    return n;
  }

  function shownCount(s) {
    if (!s.server) return null;
    return Math.max(0, s.server.count + unsynced(s));
  }

  // A key that refuses: a quick sideways shake.
  function nope(btn) {
    btn.classList.remove('nope');
    void btn.offsetWidth;
    btn.classList.add('nope');
  }

  function tap(delta, btn) {
    const s = session;
    if (!s) return;
    const st = s.server;
    // this phone's screen lock, the admin's lock, or this phone being blocked
    if (s.guard || (st && (st.locked || st.banned))) return nope(btn);
    if (delta < 0 && shownCount(s) !== null && shownCount(s) + delta < 0) return nope(btn); // already at zero
    s.pending += delta;
    persist(s);
    render();
    if (navigator.vibrate) navigator.vibrate(delta > 0 ? 12 : [8, 40, 8]);
    flush();
  }

  async function flush() {
    const s = session;
    if (!s || s.flushing) return;
    if (s.held && s.server && s.server.locked) return; // waiting for the admin to unlock
    clearTimeout(s.flushTimer);
    s.flushTimer = null;

    if (!s.sent) {
      if (s.pending === 0) return;
      s.sent = { seq: ++s.seq, delta: s.pending };
      s.pending = 0;
      persist(s);
    }

    s.flushing = true;
    let ok = false;
    let held = false;
    try {
      const batch = s.sent;
      const res = await post('/api/rooms/' + s.code + '/tap', {
        deviceId,
        label: getLabel(),
        seq: batch.seq,
        delta: batch.delta,
      });
      if (s !== session) return;
      if (res.status === 404) return roomGone(s);
      if (res.status === 423) {
        // The counter is locked. Keep the batch; it is sent again on unlock.
        held = true;
      } else if (res.status >= 400 && res.status < 500) {
        // The server will never accept this batch; don't retry it forever.
        if (s.sent === batch) s.sent = null;
        persist(s);
        ok = true;
      } else if (res.ok) {
        applyState(s, await res.json());
        ok = !s.sent;
      }
    } catch { /* network error: retried below */ } finally {
      s.flushing = false;
    }
    if (s !== session) return;

    if (held) {
      s.retries = 0;
      s.held = true;
      // If we haven't heard that it is locked (or it was unlocked meanwhile), ask again soon.
      if (!s.server || !s.server.locked) s.flushTimer = setTimeout(flush, 2000);
    } else if (ok) {
      s.retries = 0;
      if (s.pending !== 0) flush();
    } else {
      s.retries = Math.min(s.retries + 1, 5);
      s.flushTimer = setTimeout(flush, s.retries * 1000);
    }
    render();
  }

  // ---------- rendering ----------

  function render() {
    const s = session;
    if (!s) return;
    const st = s.server;

    // the number
    const n = shownCount(s);
    const countEl = $('count');
    const text = n === null ? '–' : n.toLocaleString('en-US');
    if (countEl.textContent !== text) {
      countEl.textContent = text;
      countEl.style.setProperty('--d', Math.max(2, text.length));
      if (s.shown !== null && n !== null) {
        countEl.classList.remove('bump');
        void countEl.offsetWidth; // restart the animation
        countEl.classList.add('bump');
      }
      s.shown = n;
    }

    // title + connection
    if (st) {
      $('roomName').textContent = st.name;
      document.title = (n === null ? '' : n + ' · ') + st.name;
    }
    const waiting = unsynced(s);
    const status = $('status');
    let label;
    const taps = (k) => Math.abs(k) + (Math.abs(k) === 1 ? ' tap' : ' taps');
    if (s.live && st && st.banned) {
      status.dataset.state = 'locked';
      label = 'Blocked by the admin';
    } else if (s.live && st && st.locked) {
      status.dataset.state = 'locked';
      label = 'Locked by the admin' + (waiting !== 0 ? ' · ' + taps(waiting) + ' waiting' : '');
    } else if (s.live && st) {
      status.dataset.state = 'live';
      label = st.online === 1 ? 'Only this phone' : st.online + ' phones connected';
    } else if (!st && !s.lastBeat) {
      status.dataset.state = 'connecting';
      label = 'Connecting…';
    } else {
      status.dataset.state = 'offline';
      label = waiting !== 0
        ? 'Offline · ' + Math.abs(waiting) + (Math.abs(waiting) === 1 ? ' tap' : ' taps') + ' will sync'
        : 'Offline · reconnecting…';
    }
    $('statusText').textContent = label;

    // this phone's share
    const me = st && st.devices.find((d) => d.you);
    const mine = (me ? me.taps : 0) + waiting;
    const others = st ? st.devices.filter((d) => !d.you && (d.online || d.taps !== 0)).length : 0;
    $('mine').textContent = st && others > 0 ? 'This phone: ' + signed(mine) : ' ';

    // locks
    const frozen = !!(st && (st.locked || st.banned));
    $('counter').classList.toggle('is-locked', frozen);
    $('tapHint').textContent = st && st.banned ? 'This phone is blocked' : frozen ? 'Counting is locked' : 'Tap anywhere here';

    if (!$('sheet').hidden) {
      renderDevices();
      renderAdmin();
    }
  }

  function renderDevices() {
    const s = session;
    const ul = $('deviceList');
    ul.textContent = '';
    if (!s || !s.server) return;
    const waiting = unsynced(s);
    const isAdmin = s.server.hasPin && !!getPin(s);
    const list = s.server.devices
      .filter((d) => d.you || d.online || d.taps !== 0 || d.banned)
      .sort((a, b) => (b.you - a.you) || (b.online - a.online) || (a.n - b.n));
    for (const d of list) {
      const li = document.createElement('li');
      if (d.online) li.className = 'on';
      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.title = d.online ? 'Connected' : 'Not connected';
      const who = document.createElement('span');
      who.className = 'who';
      who.textContent = d.label || 'Phone ' + d.n;
      if (d.you) {
        const em = document.createElement('em');
        em.textContent = ' (this phone)';
        who.append(em);
      } else if (!d.online) {
        const em = document.createElement('em');
        em.textContent = ' · away';
        who.append(em);
      }
      if (d.banned) {
        const em = document.createElement('em');
        em.textContent = ' · blocked';
        who.append(em);
      }
      const num = document.createElement('span');
      num.className = 'n';
      num.textContent = signed(d.taps + (d.you ? waiting : 0));
      li.append(dot, who, num);
      if (isAdmin && !d.you) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = d.banned ? 'mini' : 'mini danger';
        btn.textContent = d.banned ? 'Unblock' : 'Block';
        btn.addEventListener('click', () => admin(d.banned ? 'unban' : 'ban', { n: d.n }));
        li.append(btn);
      }
      ul.append(li);
    }
  }

  // ---------- admin: PIN, lock, block ----------
  //
  // The first PIN set on a counter makes its holder the admin. A phone where
  // the PIN was entered remembers it and sends it with every admin action;
  // the server checks it each time.

  const pinKey = (s) => 'tally:pin:' + s.code;
  const getPin = (s) => store.get(pinKey(s), '');

  async function admin(op, extra) {
    const s = session;
    if (!s) return false;
    const body = Object.assign({ deviceId, op, pin: getPin(s) }, extra);
    try {
      const res = await post('/api/rooms/' + s.code + '/admin', body);
      const data = await res.json().catch(() => ({}));
      if (s !== session) return false;
      if (res.ok) {
        applyState(s, data);
        renderDevices();
        renderAdmin();
        return true;
      }
      if (data.error === 'Wrong PIN' && !(extra && extra.pin)) store.remove(pinKey(s)); // the PIN we remembered is no longer right
      toast(data.error || 'That did not work');
    } catch {
      toast('No connection');
    }
    renderDevices();
    renderAdmin();
    return false;
  }

  function renderAdmin() {
    const s = session;
    const st = s && s.server;
    if (!st) return;
    const isAdmin = st.hasPin && !!getPin(s);
    let note;
    if (st.banned) note = 'This phone has been blocked by the admin. It can watch the count but not change it.';
    else if (!st.hasPin) note = 'No admin yet. Set a PIN (4 to 8 digits) to be able to lock counting and block phones.';
    else if (!isAdmin) note = 'Enter the admin PIN to lock counting or block phones.';
    else note = st.locked ? 'Counting is locked for everyone.' : 'This phone is in admin mode.';
    $('adminNote').textContent = note;
    $('pinForm').hidden = st.banned || isAdmin;
    $('pinBtn').textContent = st.hasPin ? 'Enter' : 'Set PIN';
    $('adminTools').hidden = st.banned || !isAdmin;
    $('lockBtn').textContent = st.locked ? 'Unlock counting' : 'Lock counting';
    $('lockBtn').classList.toggle('primary', !!st.locked);
    // the count can't be changed while locked, and a blocked phone can't change anything
    $('resetBtn').hidden = st.locked || st.banned;
    $('renameField').hidden = st.banned;
  }

  $('pinForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const s = session;
    const pin = $('pinInput').value.trim();
    if (!s || !s.server) return;
    if (!/^\d{4,8}$/.test(pin)) {
      toast('The PIN must be 4 to 8 digits');
      return;
    }
    const ok = await admin(s.server.hasPin ? 'check' : 'setPin', { pin });
    if (ok && s === session) {
      store.set(pinKey(s), pin);
      $('pinInput').value = '';
      renderDevices();
      renderAdmin();
    }
  });
  $('pinInput').addEventListener('input', () => {
    $('pinInput').value = $('pinInput').value.replace(/\D/g, '');
  });

  $('lockBtn').addEventListener('click', () => {
    const s = session;
    if (s && s.server) admin(s.server.locked ? 'unlock' : 'lock');
  });

  $('adminOut').addEventListener('click', () => {
    const s = session;
    if (!s) return;
    store.remove(pinKey(s));
    renderDevices();
    renderAdmin();
  });

  // ---------- this phone's screen lock ----------
  //
  // Stops stray taps (phone in a hand or pocket). Purely local: other phones
  // are not affected. Unlocking needs a deliberate press-and-hold.

  function setGuard(on) {
    const s = session;
    if (!s) return;
    s.guard = on;
    store.set('tally:guard:' + s.code, on);
    $('guard').hidden = !on;
    $('guardBtn').classList.toggle('active', on);
  }

  $('guardBtn').addEventListener('click', () => {
    if (session) setGuard(!session.guard);
  });

  (() => {
    const btn = $('guardOff');
    let timer = null;
    const cancel = () => {
      clearTimeout(timer);
      timer = null;
      btn.classList.remove('holding');
    };
    const start = () => {
      cancel();
      btn.classList.add('holding');
      timer = setTimeout(() => {
        cancel();
        setGuard(false);
        if (navigator.vibrate) navigator.vibrate(30);
      }, 800);
    };
    btn.addEventListener('pointerdown', start);
    btn.addEventListener('pointerup', cancel);
    btn.addEventListener('pointercancel', cancel);
    btn.addEventListener('pointerleave', cancel);
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
    // keyboard: holding isn't practical, a deliberate Enter/Space is enough
    btn.addEventListener('click', (e) => {
      if (e.detail === 0) setGuard(false);
    });
  })();

  // ---------- the keys ----------

  function bindKey(btn, delta) {
    // pointerdown rather than click: it fires the instant the finger lands,
    // and once per finger, so fast two-thumb tapping counts every tap.
    btn.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      btn.classList.add('down');
      tap(delta, btn);
    });
    const up = () => btn.classList.remove('down');
    btn.addEventListener('pointerup', up);
    btn.addEventListener('pointercancel', up);
    btn.addEventListener('pointerleave', up);
    // keyboard and assistive tech activate with a click that has no pointer
    btn.addEventListener('click', (e) => {
      if (e.detail === 0) tap(delta, btn);
    });
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  bindKey($('plusBtn'), 1);
  bindKey($('minusBtn'), -1);

  $('backBtn').addEventListener('click', () => go('/'));

  // ---------- invite / settings sheet ----------

  let shareBase = null;
  const localHintDefault = $('localHint').innerHTML;

  async function getShareBase() {
    if (shareBase) return shareBase;
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
    shareBase = location.origin;
    if (local) {
      try {
        const info = await (await fetch('/api/info')).json();
        if (info.urls && info.urls[0]) {
          shareBase = info.urls[0];
          $('localHint').innerHTML = localHintDefault;
        } else {
          // The host doesn't know its own network address (happens on Android).
          const port = location.port ? ':' + location.port : '';
          $('localHint').textContent =
            'This page is open on localhost, which other phones can’t reach, so this QR code ' +
            'won’t work for them yet. On one phone joined to the hotspot, look up the ' +
            '“gateway” or “router” address in its Wi-Fi details and open ' +
            'http://that-address' + port + ' — the QR code shown there works for everyone else.';
          shareBase = null; // ask again next time; the server learns its address once a phone connects
          $('localHint').hidden = false;
          return location.origin;
        }
        $('localHint').hidden = false;
      } catch { /* keep origin */ }
    }
    return shareBase;
  }

  function renderQr(el, text) {
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    let d = '';
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (qr.isDark(r, c)) d += 'M' + c + ' ' + r + 'h1v1h-1z';
      }
    }
    el.innerHTML =
      '<svg viewBox="-2 -2 ' + (n + 4) + ' ' + (n + 4) + '" shape-rendering="crispEdges">' +
      '<path d="' + d + '" fill="#000"/></svg>';
  }

  async function openSheet() {
    const s = session;
    if (!s) return;
    $('labelInput').value = getLabel();
    $('renameInput').value = s.server ? s.server.name : '';
    disarmReset();
    $('pinInput').value = '';
    $('sheet').hidden = false;
    renderDevices();
    renderAdmin();
    const url = (await getShareBase()) + '/c/' + s.code;
    if (s !== session) return;
    $('shareUrl').textContent = url;
    $('sheet').dataset.url = url;
    renderQr($('qr'), url);
  }

  function closeSheet() {
    if ($('sheet').hidden) return;
    $('sheet').hidden = true;
    saveLabel();
  }

  $('inviteBtn').addEventListener('click', openSheet);
  $('sheet').addEventListener('click', (e) => {
    if (e.target.closest('[data-close]')) closeSheet();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeSheet();
  });

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    // plain-http fallback (the usual case on a local network)
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
    document.body.append(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok ? Promise.resolve() : Promise.reject(new Error('copy failed'));
  }

  $('shareBtn').addEventListener('click', async () => {
    const url = $('sheet').dataset.url;
    if (!url || !session) return;
    const name = session.server ? session.server.name : 'Counter';
    if (navigator.share) {
      try {
        await navigator.share({ title: name, text: 'Join the shared counter “' + name + '”', url });
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return; // user closed the share menu
      }
    }
    try {
      await copyText(url);
      toast('Link copied');
    } catch {
      toast('Copy the link shown below the code');
    }
  });

  function saveLabel() {
    const s = session;
    const label = $('labelInput').value.trim().slice(0, 24);
    if (label === getLabel()) return;
    store.set('tally:label', label);
    if (s) post('/api/rooms/' + s.code + '/device', { deviceId, label }).catch(() => {});
  }
  $('labelInput').addEventListener('change', saveLabel);
  $('labelInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') e.target.blur();
  });

  $('renameInput').addEventListener('change', () => {
    const s = session;
    const name = $('renameInput').value.trim();
    if (!s || !name || (s.server && s.server.name === name)) return;
    post('/api/rooms/' + s.code + '/rename', { deviceId, name }).catch(() => toast('Could not rename'));
  });
  $('renameInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') e.target.blur();
  });

  // Reset needs two taps so nobody wipes the count by accident.
  let resetTimer = null;
  function disarmReset() {
    clearTimeout(resetTimer);
    const btn = $('resetBtn');
    btn.classList.remove('armed');
    btn.textContent = 'Reset count to 0';
  }
  $('resetBtn').addEventListener('click', async () => {
    const s = session;
    const btn = $('resetBtn');
    if (!s) return;
    if (!btn.classList.contains('armed')) {
      btn.classList.add('armed');
      btn.textContent = 'Tap again to reset for everyone';
      resetTimer = setTimeout(disarmReset, 4000);
      return;
    }
    disarmReset();
    try {
      s.pending = 0;
      persist(s);
      const res = await post('/api/rooms/' + s.code + '/reset', { deviceId });
      if (!res.ok) throw new Error();
      if (s === session) applyState(s, await res.json());
      closeSheet();
      toast('Count reset to 0');
    } catch {
      toast('Could not reset. Check the connection.');
    }
  });

  // ---------- staying connected ----------

  function reconnectIfNeeded() {
    const s = session;
    if (!s) return;
    if (!s.es || s.es.readyState !== EventSource.OPEN) connect(s);
    flush();
  }

  window.addEventListener('online', reconnectIfNeeded);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      reconnectIfNeeded();
      keepAwake();
    }
  });

  // The server sends a heartbeat every 15 s. If it goes quiet (phone changed
  // network, connection silently dropped), open a new stream.
  setInterval(() => {
    const s = session;
    if (!s || !s.lastBeat || document.visibilityState !== 'visible') return;
    if (Date.now() - s.lastBeat > 35000) {
      s.live = false;
      s.lastBeat = Date.now();
      render();
      connect(s);
    }
  }, 5000);

  // Keep the screen on while counting (needs https; silently skipped otherwise).
  let wakeLock = null;
  async function keepAwake() {
    if (!session || wakeLock || !('wakeLock' in navigator)) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch { /* not allowed here */ }
  }
  function releaseWake() {
    if (wakeLock) wakeLock.release().catch(() => {});
    wakeLock = null;
  }

  route();
})();
