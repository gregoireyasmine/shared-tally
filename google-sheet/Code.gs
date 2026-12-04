/**
 * Shared Tally, Google edition.
 *
 * A Google Apps Script web app. Phones open the web app's address and tap.
 *
 *   - The count itself is kept in the script's own storage (fast, and what
 *     the phones sync against).
 *   - Every counted batch of taps is then written as a row to a "Log"
 *     spreadsheet, which the script creates in your Google Drive by itself
 *     the first time the counter is opened.
 *
 * The spreadsheet is a record only: editing it does not change the count.
 */

var LOG_SHEET = 'Log';
var LOG_SUFFIX = ' (tally log)';
var DEFAULT_NAME = 'Counter';
var MAX_PHONES = 200;
var MAX_STUCK_ROWS = 500;
var ONLINE_WINDOW_MS = 20000;

// ---------- web app entry ----------

function doGet() {
  try {
    ensureLog_(); // so the spreadsheet exists as soon as the counter is first opened
  } catch (e) { /* the counter still works; the log is retried with the first tap */ }
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle('Shared Tally')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

// ---------- functions the phones call ----------

/** Current count. Phones ask for this every couple of seconds. Never touches the spreadsheet. */
function apiState(deviceId) {
  if (!validId_(deviceId)) return { error: 'Bad device' };
  return view_(load_(), deviceId);
}

/**
 * Add a batch of taps. Each phone numbers its batches (seq); a batch that was
 * already counted (a retry after a lost connection) is ignored, so nothing is
 * counted twice. The lock makes sure two phones tapping at the same moment
 * are added one after the other, never over each other.
 */
function apiTap(deviceId, label, seq, delta) {
  if (!validId_(deviceId)) return { error: 'Bad device' };
  if (!isInt_(seq) || seq < 1 || !isInt_(delta) || Math.abs(delta) > 100000) return { error: 'Bad tap' };

  var logRow = null;
  var refused = null;
  var st = withLock_(function () {
    var st = load_();
    var phone = phoneFor_(st, deviceId, label);
    if (!phone) return null;
    if (seq > phone.seq && (phone.banned || st.locked)) {
      // 'banned': the phone should throw these taps away. 'locked': it should
      // keep them and send them again once the admin unlocks the counter.
      refused = phone.banned ? 'banned' : 'locked';
    } else if (seq > phone.seq) {
      var next = Math.max(0, st.count + delta); // the count never goes below zero
      var applied = next - st.count;
      phone.seq = seq;
      phone.taps += applied;
      phone.dirty = true;
      st.count = next;
      st.changed = true;
      logRow = [new Date(), phone.label, applied, next, phone.taps];
    }
    save_(st);
    return st;
  });
  if (!st) return { error: 'Too many phones' };

  // The tap is counted and other phones can already see it. Only now write
  // the log row, so the spreadsheet never slows the counter down.
  if (logRow) log_(st, logRow);
  if (refused) return { error: refused, state: view_(st, deviceId) };
  return view_(st, deviceId);
}

/** Set every count back to zero. The log keeps its history. */
function apiReset(deviceId) {
  if (!validId_(deviceId)) return { error: 'Bad device' };
  var refused = null;
  var st = withLock_(function () {
    var st = load_();
    refused = refusal_(st, deviceId, true);
    if (refused) return st;
    st.phones.forEach(function (p) {
      if (p.taps !== 0) {
        p.taps = 0;
        p.dirty = true;
      }
    });
    st.count = 0;
    st.changed = true;
    save_(st);
    return st;
  });
  if (refused) return { error: refused, state: view_(st, deviceId) };
  log_(st, [new Date(), 'Reset', '', 0, '']);
  return view_(st, deviceId);
}

/** Name a phone, e.g. "North door". */
function apiLabel(deviceId, label) {
  if (!validId_(deviceId)) return { error: 'Bad device' };
  var st = withLock_(function () {
    var st = load_();
    if (!phoneFor_(st, deviceId, label)) return null; // (a blocked phone's name is left as it is)
    save_(st);
    return st;
  });
  if (!st) return { error: 'Too many phones' };
  return view_(st, deviceId);
}

/** Name the counter. The log spreadsheet is renamed to match. */
function apiRename(deviceId, name) {
  if (!validId_(deviceId)) return { error: 'Bad device' };
  var clean = cleanText_(name, 40);
  if (!clean) return { error: 'Name is empty' };
  var renamed = false;
  var refused = null;
  var st = withLock_(function () {
    var st = load_();
    refused = refusal_(st, deviceId, false);
    if (refused) return st;
    if (st.name !== clean) {
      st.name = clean;
      st.nameChanged = true;
      st.changed = true;
      renamed = true;
    }
    save_(st);
    return st;
  });
  if (renamed && st.sheetId) {
    try {
      SpreadsheetApp.openById(st.sheetId).rename(clean + LOG_SUFFIX);
    } catch (e) { /* the counter's own name is what matters */ }
  }
  if (refused) return { error: refused, state: view_(st, deviceId) };
  return view_(st, deviceId);
}

/**
 * Admin actions. The first PIN set on the counter makes its holder the admin;
 * after that every admin action must carry the PIN.
 *   setPin           choose the PIN (only while none is set)
 *   check            is this PIN right?
 *   lock / unlock    freeze or release the count for everyone
 *   ban / unban      block or unblock one phone, given by its number (n)
 */
function apiAdmin(deviceId, pin, op, n) {
  if (!validId_(deviceId)) return { error: 'Bad device' };
  var err = null;
  var logRow = null;
  var st = withLock_(function () {
    var st = load_();
    var me = phoneFor_(st, deviceId, '');
    if (!me) {
      err = 'Too many phones';
    } else if (op === 'setPin') {
      if (st.hasPin) err = 'An admin PIN is already set';
      else if (me.banned) err = 'This phone is blocked';
      else if (!validPin_(pin)) err = 'The PIN must be 4 to 8 digits';
      else {
        st.pinSalt = Utilities.getUuid();
        st.pinHash = hashPin_(pin, st.pinSalt);
        st.hasPin = true;
        st.pinChanged = true;
        st.changed = true;
      }
    } else if (!st.hasPin) {
      err = 'Set an admin PIN first';
    } else if (tooManyPinFails_()) {
      err = 'Too many wrong PINs. Try again in a few minutes.';
    } else if (!validPin_(pin) || hashPin_(pin, st.pinSalt) !== st.pinHash) {
      notePinFail_();
      err = 'Wrong PIN';
    } else if (op === 'check') {
      // nothing to do: the PIN is right
    } else if (op === 'lock' || op === 'unlock') {
      var lock = op === 'lock';
      if (st.locked !== lock) {
        st.locked = lock;
        st.lockChanged = true;
        st.changed = true;
        logRow = [new Date(), lock ? 'Locked' : 'Unlocked', '', st.count, ''];
      }
    } else if (op === 'ban' || op === 'unban') {
      var ban = op === 'ban';
      var target = null;
      st.phones.forEach(function (p) {
        if (p.n === n) target = p;
      });
      if (!target) err = 'No such phone';
      else if (target === me && ban) err = 'You cannot block your own phone';
      else if (target.banned !== ban) {
        target.banned = ban;
        target.dirty = true;
        logRow = [new Date(), (ban ? 'Blocked: ' : 'Unblocked: ') + target.label, '', st.count, target.taps];
      }
    } else {
      err = 'Unknown admin action';
    }
    save_(st);
    return st;
  });
  if (logRow) log_(st, logRow);
  if (err) return { error: err, state: view_(st, deviceId) };
  return view_(st, deviceId);
}

/** Why this phone may not change the counter right now, or null if it may. */
function refusal_(st, deviceId, changesCount) {
  var banned = st.phones.some(function (p) { return p.id === deviceId && p.banned; });
  if (banned) return 'banned';
  if (changesCount && st.locked) return 'locked';
  return null;
}

// ---------- admin PIN ----------

var MAX_PIN_FAILS = 8; // wrong PINs allowed...
var PIN_WINDOW_SECONDS = 300; // ...within this time

function validPin_(pin) {
  return typeof pin === 'string' && /^\d{4,8}$/.test(pin);
}

/** The PIN is never stored, only a salted hash of it. */
function hashPin_(pin, salt) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + ':' + pin);
  return bytes.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}

function pinFails_() {
  var cutoff = Date.now() - PIN_WINDOW_SECONDS * 1000;
  try {
    return (JSON.parse(CacheService.getScriptCache().get('pinfails') || '[]') || []).filter(function (t) { return t > cutoff; });
  } catch (e) {
    return [];
  }
}

function tooManyPinFails_() {
  return pinFails_().length >= MAX_PIN_FAILS;
}

function notePinFail_() {
  var fails = pinFails_();
  fails.push(Date.now());
  CacheService.getScriptCache().put('pinfails', JSON.stringify(fails), PIN_WINDOW_SECONDS);
}

// ---------- the count (script storage) ----------
//
// Script properties used:
//   count, rev, name          the total, a change counter, the counter's name
//   p:<device id>             one per phone: { n, label, taps, seq, banned }
//   locked                    '1' while the admin has frozen the count
//   pinSalt, pinHash          the admin PIN, salted and hashed
//   sheetId, sheetUrl         the log spreadsheet
//   logq:<rev>                log rows that could not be written yet

function withLock_(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function load_() {
  var props = PropertiesService.getScriptProperties().getProperties();
  var phones = [];
  var stuck = [];
  Object.keys(props).forEach(function (key) {
    if (key.indexOf('p:') === 0) {
      try {
        var p = JSON.parse(props[key]);
        phones.push({ id: key.slice(2), n: toInt_(p.n), label: String(p.label || ''), taps: toInt_(p.taps), seq: toInt_(p.seq), banned: !!p.banned });
      } catch (e) { /* skip an unreadable entry */ }
    } else if (key.indexOf('logq:') === 0) {
      stuck.push(key);
    }
  });
  phones.sort(function (a, b) { return a.n - b.n; });
  return {
    name: props.name || DEFAULT_NAME,
    count: Math.max(0, toInt_(props.count)),
    rev: toInt_(props.rev),
    locked: props.locked === '1',
    hasPin: !!props.pinHash,
    pinSalt: props.pinSalt || '',
    pinHash: props.pinHash || '',
    sheetId: props.sheetId || '',
    sheetUrl: props.sheetUrl || '',
    phones: phones,
    stuck: stuck,
  };
}

/** Find this phone, adding it if we have not seen it before. */
function phoneFor_(st, deviceId, label) {
  var clean = cleanLabel_(label);
  var phone = null;
  var highest = 0;
  st.phones.forEach(function (p) {
    if (p.id === deviceId) phone = p;
    if (p.n > highest) highest = p.n;
  });
  if (!phone) {
    if (st.phones.length >= MAX_PHONES) return null;
    phone = { id: deviceId, n: highest + 1, label: clean || 'Phone ' + (highest + 1), taps: 0, seq: 0, banned: false, dirty: true };
    st.phones.push(phone);
  } else if (clean && clean !== phone.label && !phone.banned) {
    phone.label = clean;
    phone.dirty = true;
  }
  return phone;
}

/** Store whatever changed, in one write. */
function save_(st) {
  var set = {};
  var changed = !!st.changed;
  st.phones.forEach(function (p) {
    if (!p.dirty) return;
    changed = true;
    set['p:' + p.id] = JSON.stringify({ n: p.n, label: p.label, taps: p.taps, seq: p.seq, banned: !!p.banned });
    delete p.dirty;
  });
  delete st.changed;
  if (!changed) return;
  st.rev++;
  set.count = String(st.count);
  set.rev = String(st.rev);
  if (st.nameChanged) set.name = st.name;
  if (st.lockChanged) set.locked = st.locked ? '1' : '';
  if (st.pinChanged) {
    set.pinSalt = st.pinSalt;
    set.pinHash = st.pinHash;
  }
  delete st.nameChanged;
  delete st.lockChanged;
  delete st.pinChanged;
  PropertiesService.getScriptProperties().setProperties(set);
}

// ---------- the log (spreadsheet) ----------

/** Create the log spreadsheet in the owner's Drive if there isn't one yet. */
function ensureLog_() {
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty('sheetId')) return;
  withLock_(function () {
    if (props.getProperty('sheetId')) return; // another phone got there first
    var name = props.getProperty('name') || DEFAULT_NAME;
    var ss = SpreadsheetApp.create(name + LOG_SUFFIX);
    var sheet = ss.getSheets()[0];
    sheet.setName(LOG_SHEET);
    logHeader_(sheet);
    props.setProperties({ sheetId: ss.getId(), sheetUrl: ss.getUrl() });
  });
}

function logHeader_(sheet) {
  sheet.getRange(1, 1, 1, 5).setValues([['Time', 'Phone', 'Change', 'Total', 'Phone total']]).setFontWeight('bold');
  sheet.getRange('A:A').setNumberFormat('yyyy-mm-dd hh:mm:ss');
  sheet.setFrozenRows(1);
  sheet.setColumnWidth(1, 160);
  sheet.setColumnWidth(2, 160);
}

/** The Log tab. Must not be called while holding the lock (it may take it). */
function logSheet_() {
  var props = PropertiesService.getScriptProperties();
  ensureLog_();
  var ss;
  try {
    ss = SpreadsheetApp.openById(props.getProperty('sheetId'));
  } catch (e) {
    // The spreadsheet was deleted: start a new one.
    props.deleteProperty('sheetId');
    props.deleteProperty('sheetUrl');
    ensureLog_();
    ss = SpreadsheetApp.openById(props.getProperty('sheetId'));
  }
  var sheet = ss.getSheetByName(LOG_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(LOG_SHEET, 0);
    logHeader_(sheet);
  }
  return sheet;
}

/**
 * Write one row to the log. If the spreadsheet can't be reached right now the
 * count is unaffected: the row is kept and written with a later tap.
 */
function log_(st, row) {
  try {
    var sheet = logSheet_();
    if (st.stuck.length) writeStuck_(sheet);
    sheet.appendRow(row); // appendRow is atomic, so two phones never write the same row
  } catch (e) {
    if (st.stuck.length >= MAX_STUCK_ROWS) return;
    try {
      var kept = [row[0].getTime()].concat(row.slice(1));
      PropertiesService.getScriptProperties().setProperty('logq:' + ('000000000000' + st.rev).slice(-12), JSON.stringify(kept));
    } catch (e2) { /* give up on this row; the count is still right */ }
  }
}

/** Write rows that were kept back earlier, oldest first. */
function writeStuck_(sheet) {
  withLock_(function () {
    var props = PropertiesService.getScriptProperties();
    var all = props.getProperties();
    Object.keys(all).filter(function (k) { return k.indexOf('logq:') === 0; }).sort().forEach(function (key) {
      var row = JSON.parse(all[key]);
      row[0] = new Date(row[0]);
      sheet.appendRow(row);
      props.deleteProperty(key);
    });
  });
}

// ---------- what a phone gets back ----------

/** Device ids stay private: other phones are only shown by number and name. */
function view_(st, deviceId) {
  var online = touchOnline_(deviceId);
  var ack = 0;
  var banned = false;
  var devices = st.phones.map(function (p) {
    if (p.id === deviceId) {
      ack = p.seq;
      banned = !!p.banned;
    }
    return { n: p.n, label: p.label, taps: p.taps, online: !!online[p.id], you: p.id === deviceId, banned: !!p.banned };
  });
  return {
    name: st.name,
    url: appUrl_(),
    logUrl: st.sheetUrl,
    count: st.count,
    rev: st.rev,
    locked: st.locked, // the admin froze the count
    hasPin: st.hasPin,
    banned: banned, // this phone was blocked by the admin
    ack: ack, // highest batch from this phone that has been counted
    online: Object.keys(online).length,
    devices: devices,
  };
}

/** Phones that asked for the count in the last few seconds count as connected. */
function touchOnline_(deviceId) {
  var cache = CacheService.getScriptCache();
  var now = Date.now();
  var map = {};
  try {
    map = JSON.parse(cache.get('online') || '{}') || {};
  } catch (e) { /* start over */ }
  map[deviceId] = now;
  Object.keys(map).forEach(function (id) {
    if (now - map[id] > ONLINE_WINDOW_MS) delete map[id];
  });
  cache.put('online', JSON.stringify(map), 60);
  return map;
}

// ---------- small helpers ----------

function appUrl_() {
  var cache = CacheService.getScriptCache();
  var url = cache.get('url');
  if (url) return url;
  try {
    url = ScriptApp.getService().getUrl() || '';
  } catch (e) {
    url = '';
  }
  if (url) cache.put('url', url, 600);
  return url;
}

function validId_(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(id);
}

function isInt_(n) {
  return typeof n === 'number' && isFinite(n) && Math.floor(n) === n && Math.abs(n) < 9007199254740991;
}

function toInt_(v) {
  var n = Number(v);
  return isFinite(n) ? Math.round(n) : 0;
}

function cleanText_(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

/**
 * Phone names end up in a spreadsheet cell, so strip anything a spreadsheet
 * would treat as the start of a formula.
 */
function cleanLabel_(label) {
  return cleanText_(cleanText_(label, 200).replace(/^[\s=+\-@]+/, ''), 24);
}
