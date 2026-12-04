'use strict';

// Shared tap counter server.
// No dependencies: plain Node http, live updates over Server-Sent Events.
//
//   node server.js              (port 3000, or $PORT)
//   node server.js --port 8080

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const argPort = process.argv.indexOf('--port');
const PORT = Number(argPort > -1 ? process.argv[argPort + 1] : process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'counters.json');

const ROOM_TTL_MS = 30 * 24 * 60 * 60 * 1000; // forget counters untouched for 30 days
const MAX_ROOMS = 5000;
const MAX_DEVICES = 300; // per counter
const MAX_BODY = 8 * 1024;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no I, L, O, 0, 1
const CODE_LENGTH = 5;

/** @type {Map<string, Room>} */
const rooms = new Map();

// ---------- rooms ----------

function makeCode() {
  for (;;) {
    let code = '';
    for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    if (!rooms.has(code)) return code;
  }
}

function createRoom(name) {
  const now = Date.now();
  const room = {
    code: makeCode(),
    name: cleanText(name, 40) || 'Counter',
    count: 0,
    rev: 0, // bumps on every change, lets clients drop out-of-order updates
    createdAt: now,
    updatedAt: now,
    devices: new Map(), // deviceId -> { n, label, taps, seq, banned }
    clients: new Set(), // open event streams: { res, deviceId }
    locked: false, // admin froze the count
    pinSalt: '',
    pinHash: '', // admin PIN, salted and hashed; empty = no admin yet
    pinFails: [], // times of recent wrong PINs
  };
  rooms.set(room.code, room);
  scheduleSave();
  return room;
}

function getDevice(room, deviceId, label) {
  if (typeof deviceId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(deviceId)) return null;
  let dev = room.devices.get(deviceId);
  if (!dev) {
    if (room.devices.size >= MAX_DEVICES) return null;
    dev = { n: room.devices.size + 1, label: '', taps: 0, seq: 0, banned: false };
    room.devices.set(deviceId, dev);
  }
  if (label !== undefined && !dev.banned) dev.label = cleanText(label, 24);
  return dev;
}

// ---------- admin PIN ----------

const PIN_RE = /^\d{4,8}$/;
const MAX_PIN_FAILS = 8; // wrong PINs allowed per counter...
const PIN_WINDOW_MS = 5 * 60 * 1000; // ...within this time

function hashPin(pin, salt) {
  return crypto.scryptSync(pin, salt, 32).toString('hex');
}

function pinMatches(room, pin) {
  if (!room.pinHash || typeof pin !== 'string' || !PIN_RE.test(pin)) return false;
  const given = Buffer.from(hashPin(pin, room.pinSalt), 'hex');
  const real = Buffer.from(room.pinHash, 'hex');
  return given.length === real.length && crypto.timingSafeEqual(given, real);
}

function tooManyPinFails(room) {
  const cutoff = Date.now() - PIN_WINDOW_MS;
  room.pinFails = room.pinFails.filter((t) => t > cutoff);
  return room.pinFails.length >= MAX_PIN_FAILS;
}

function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

// What one device sees. Device ids stay private (they act as the device's key);
// other devices are only shown by number and label.
function stateFor(room, deviceId) {
  const online = new Set();
  for (const c of room.clients) online.add(c.deviceId);
  const me = room.devices.get(deviceId);
  const devices = [];
  for (const [id, d] of room.devices) {
    devices.push({ n: d.n, label: d.label, taps: d.taps, online: online.has(id), you: id === deviceId, banned: !!d.banned });
  }
  return {
    code: room.code,
    name: room.name,
    count: room.count,
    rev: room.rev,
    locked: room.locked, // admin froze the count
    hasPin: !!room.pinHash,
    banned: !!(me && me.banned), // this phone was blocked by the admin
    ack: me ? me.seq : 0, // highest tap batch from this device already counted
    online: online.size,
    devices,
  };
}

function changed(room, { persist = true } = {}) {
  room.rev++;
  if (persist) {
    room.updatedAt = Date.now();
    scheduleSave();
  }
  for (const c of room.clients) sendState(room, c);
}

function sendState(room, client) {
  client.res.write(`data: ${JSON.stringify(stateFor(room, client.deviceId))}\n\n`);
}

// ---------- persistence ----------

let saveTimer = null;

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveNow();
  }, 1000);
}

function saveNow() {
  const out = [];
  for (const r of rooms.values()) {
    out.push({
      code: r.code,
      name: r.name,
      count: r.count,
      rev: r.rev,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      locked: r.locked,
      pinSalt: r.pinSalt,
      pinHash: r.pinHash,
      devices: [...r.devices].map(([id, d]) => ({ id, ...d })),
    });
  }
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(out));
    fs.renameSync(tmp, DATA_FILE);
  } catch (err) {
    console.error('Could not save counters:', err.message);
  }
}

function load() {
  let raw;
  try {
    raw = fs.readFileSync(DATA_FILE, 'utf8');
  } catch {
    return; // first run
  }
  try {
    for (const r of JSON.parse(raw)) {
      rooms.set(r.code, {
        code: r.code,
        name: r.name,
        count: r.count,
        rev: r.rev,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        devices: new Map(r.devices.map(({ id, ...d }) => [id, d])),
        clients: new Set(),
        locked: !!r.locked,
        pinSalt: r.pinSalt || '',
        pinHash: r.pinHash || '',
        pinFails: [],
      });
    }
  } catch (err) {
    console.error('Could not read saved counters, starting empty:', err.message);
  }
}

function prune() {
  const cutoff = Date.now() - ROOM_TTL_MS;
  let removed = false;
  for (const [code, r] of rooms) {
    if (r.updatedAt < cutoff && r.clients.size === 0) {
      rooms.delete(code);
      removed = true;
    }
  }
  if (removed) scheduleSave();
}

// ---------- http helpers ----------

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        if (!body || typeof body !== 'object') throw new Error('not an object');
        resolve(body);
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

// Addresses of this machine that phones have actually reached it on. These are
// the most trustworthy ones to put in the QR code, and on Android (where the
// system may refuse to list network interfaces) they are the only ones we get.
const reachedOn = new Set();

function noteAddress(req) {
  const addr = (req.socket.localAddress || '').replace(/^::ffff:/, '');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(addr) && !addr.startsWith('127.')) reachedOn.add(addr);
}

// Hotspot and home Wi-Fi addresses first; a phone's mobile-data address
// (usually 10.x or 100.x) is no use to the other phones.
function addressRank(addr) {
  if (reachedOn.has(addr)) return 0;
  if (addr.startsWith('192.168.')) return 1;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(addr)) return 2;
  return 3;
}

function lanUrls() {
  const addrs = new Set(reachedOn);
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const addr of list || []) {
        if (addr.family === 'IPv4' && !addr.internal) addrs.add(addr.address);
      }
    }
  } catch {
    // Android may not allow listing interfaces; carry on with what we know.
  }
  return [...addrs].sort((a, b) => addressRank(a) - addressRank(b)).map((a) => `http://${a}:${PORT}`);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res, pathname) {
  // "/" and "/c/CODE" are both the app shell.
  if (pathname === '/' || /^\/c\/[A-Za-z0-9]+\/?$/.test(pathname)) pathname = '/index.html';
  let file;
  try {
    file = path.normalize(path.join(PUBLIC_DIR, decodeURIComponent(pathname)));
  } catch {
    file = '';
  }
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(404).end('Not found');
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

// ---------- api ----------

async function handleApi(req, res, url) {
  const { pathname } = url;

  if (pathname === '/api/info' && req.method === 'GET') {
    return json(res, 200, { urls: lanUrls() });
  }

  if (pathname === '/api/rooms' && req.method === 'POST') {
    if (rooms.size >= MAX_ROOMS) return json(res, 503, { error: 'Too many counters on this server' });
    const body = await readJson(req);
    const room = createRoom(body.name);
    return json(res, 201, { code: room.code, name: room.name });
  }

  const m = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]{1,12})(?:\/(events|tap|reset|device|rename|admin))?$/);
  if (!m) return json(res, 404, { error: 'Not found' });
  const room = rooms.get(m[1].toUpperCase());
  if (!room) return json(res, 404, { error: 'No counter with that code' });
  const action = m[2];

  if (!action && req.method === 'GET') {
    return json(res, 200, { code: room.code, name: room.name, count: room.count });
  }

  // Live stream: one per open phone. Every change to the counter is pushed here.
  if (action === 'events' && req.method === 'GET') {
    const deviceId = url.searchParams.get('device');
    const label = url.searchParams.get('label');
    if (!getDevice(room, deviceId, label === null ? undefined : label)) {
      return json(res, 400, { error: 'Bad device' });
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no', // tell nginx-style proxies not to buffer
    });
    res.write('retry: 2000\n\n');
    req.socket.setTimeout(0);
    req.socket.setNoDelay(true);

    const client = { res, deviceId };
    room.clients.add(client);
    changed(room, { persist: false }); // tells everyone (incl. this phone) the new state
    req.on('close', () => {
      room.clients.delete(client);
      changed(room, { persist: false });
    });
    return;
  }

  if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
  const body = await readJson(req);
  const dev = getDevice(room, body.deviceId, typeof body.label === 'string' ? body.label : undefined);
  if (!dev) return json(res, 400, { error: 'Bad device' });

  if (action === 'tap') {
    // A phone sends its taps in numbered batches. A batch that was already
    // counted (a retry after a dropped connection) is ignored, so nothing is
    // ever counted twice.
    const seq = body.seq;
    const delta = body.delta;
    if (!Number.isSafeInteger(seq) || seq < 1 || !Number.isSafeInteger(delta) || Math.abs(delta) > 100000) {
      return json(res, 400, { error: 'Bad tap' });
    }
    if (seq > dev.seq) {
      // 403: the phone should throw these taps away. 423: it should keep them
      // and send them again once the admin unlocks the counter.
      if (dev.banned) return json(res, 403, { error: 'This phone is blocked' });
      if (room.locked) return json(res, 423, { error: 'The counter is locked' });
      dev.seq = seq;
      const next = Math.max(0, room.count + delta); // the count never goes below zero
      dev.taps += next - room.count;
      room.count = next;
      changed(room);
    }
    return json(res, 200, stateFor(room, body.deviceId));
  }

  if (action === 'admin') return handleAdmin(res, room, dev, body);

  // Everything below changes the counter, so a blocked phone may not do it.
  if (dev.banned) return json(res, 403, { error: 'This phone is blocked' });

  if (action === 'reset') {
    if (room.locked) return json(res, 423, { error: 'The counter is locked' });
    room.count = 0;
    for (const d of room.devices.values()) d.taps = 0;
    changed(room);
    return json(res, 200, stateFor(room, body.deviceId));
  }

  if (action === 'device') {
    changed(room); // label was applied by getDevice above
    return json(res, 200, stateFor(room, body.deviceId));
  }

  if (action === 'rename') {
    const name = cleanText(body.name, 40);
    if (!name) return json(res, 400, { error: 'Name is empty' });
    room.name = name;
    changed(room);
    return json(res, 200, stateFor(room, body.deviceId));
  }

  return json(res, 404, { error: 'Not found' });
}

// Admin actions. The first PIN set on a counter makes its holder the admin;
// after that every admin action must carry the PIN.
//   setPin            choose the PIN (only while none is set)
//   check             is this PIN right?
//   lock / unlock     freeze or release the count for everyone
//   ban / unban       block or unblock one phone, given by its number (n)
function handleAdmin(res, room, dev, body) {
  const deviceId = body.deviceId;
  const op = body.op;

  if (op === 'setPin') {
    if (room.pinHash) return json(res, 409, { error: 'An admin PIN is already set' });
    if (dev.banned) return json(res, 403, { error: 'This phone is blocked' });
    if (typeof body.pin !== 'string' || !PIN_RE.test(body.pin)) {
      return json(res, 400, { error: 'The PIN must be 4 to 8 digits' });
    }
    room.pinSalt = crypto.randomBytes(16).toString('hex');
    room.pinHash = hashPin(body.pin, room.pinSalt);
    changed(room);
    return json(res, 200, stateFor(room, deviceId));
  }

  if (!room.pinHash) return json(res, 409, { error: 'Set an admin PIN first' });
  if (tooManyPinFails(room)) return json(res, 429, { error: 'Too many wrong PINs. Try again in a few minutes.' });
  if (!pinMatches(room, body.pin)) {
    room.pinFails.push(Date.now());
    return json(res, 403, { error: 'Wrong PIN' });
  }

  if (op === 'check') return json(res, 200, stateFor(room, deviceId));

  if (op === 'lock' || op === 'unlock') {
    room.locked = op === 'lock';
    changed(room);
    return json(res, 200, stateFor(room, deviceId));
  }

  if (op === 'ban' || op === 'unban') {
    const target = [...room.devices.values()].find((d) => d.n === body.n);
    if (!target) return json(res, 404, { error: 'No such phone' });
    if (target === dev && op === 'ban') return json(res, 400, { error: 'You cannot block your own phone' });
    target.banned = op === 'ban';
    changed(room);
    return json(res, 200, stateFor(room, deviceId));
  }

  return json(res, 400, { error: 'Unknown admin action' });
}

// ---------- server ----------

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  noteAddress(req);
  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, url).catch((err) => {
      if (!res.headersSent) json(res, 400, { error: 'Bad request' });
      else res.end();
      if (!(err instanceof SyntaxError) && err.message !== 'too large') console.error(err);
    });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end();
    return;
  }
  serveStatic(req, res, url.pathname);
});

load();
prune();
setInterval(prune, 60 * 60 * 1000).unref();

// Keep idle streams alive through proxies and mobile networks.
setInterval(() => {
  for (const room of rooms.values()) {
    for (const c of room.clients) c.res.write('event: ping\ndata: 1\n\n');
  }
}, 15000).unref();

function shutdown() {
  if (saveTimer) clearTimeout(saveTimer);
  saveNow();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\nShared tap counter is running.\n`);
  console.log(`  On this computer:   http://localhost:${PORT}`);
  const urls = lanUrls();
  for (const u of urls) console.log(`  Phones on same Wi-Fi: ${u}`);
  if (urls.length === 0) {
    console.log(`  Other phones:       http://<this device's Wi-Fi or hotspot address>:${PORT}`);
    console.log(`                      (on a phone joined to the hotspot, it is the "gateway" or`);
    console.log(`                      "router" address shown in its Wi-Fi network details)`);
  }
  console.log(`\nCounters are saved in ${DATA_FILE}\n`);
});
