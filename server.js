// Dos Extraños: chat aleatorio en tiempo real con moderación y panel de administración
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), os = require('os');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SALT = process.env.SALT || 'cambia-este-valor';
const HOPS = Math.max(1, +process.env.TRUST_HOPS || 1); // proxies delante del servidor (Render=1, Cloudflare+Render=2)
const DB_FILE = path.join(process.env.DATA_DIR || __dirname, 'data.json');
const pub = path.join(__dirname, 'public');

/* ---------- base de datos simple (archivo JSON) ---------- */
let db = { bans: {}, reports: [], words: [], blockLinks: true, nextId: 1 };
try { db = { ...db, ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) }; } catch (e) {}
let saveT = null;
const saveNow = () => { try { fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db)); fs.renameSync(DB_FILE + '.tmp', DB_FILE); } catch (e) { console.error('No se pudo guardar:', e.message); } };
const save = () => { clearTimeout(saveT); saveT = setTimeout(saveNow, 500); };
process.on('SIGTERM', () => { saveNow(); process.exit(0); });

/* ---------- utilidades ---------- */
const json = (res, c, o) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
const readBody = req => new Promise(r => { let d = ''; req.on('data', c => { d += c; if (d.length > 20000) req.destroy(); }); req.on('end', () => { try { r(JSON.parse(d || '{}')); } catch (e) { r({}); } }); });
const hid = ip => crypto.createHash('sha256').update(SALT + ip).digest('hex').slice(0, 16);
function clientIp(req) {
  const parts = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
  const ip = parts.length ? parts[Math.max(0, parts.length - HOPS)] : (req.socket.remoteAddress || '');
  return ip.replace(/^::ffff:/, '');
}
const safeEq = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(a).digest(), crypto.createHash('sha256').update(b).digest());

/* ---------- país por IP ---------- */
const geoCache = new Map();
const isPrivate = ip => !ip || /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip) || ip === '::1' || /^f[cd]/i.test(ip) || /^fe80/i.test(ip);
async function lookup(ip) {
  const key = isPrivate(ip) ? 'self' : ip;
  if (geoCache.has(key)) return geoCache.get(key);
  try {
    const r = await fetch('http://ip-api.com/json/' + (key === 'self' ? '' : key) + '?fields=status,countryCode', { signal: AbortSignal.timeout(3500) });
    const j = await r.json();
    if (j.status === 'success') { geoCache.set(key, j.countryCode); return j.countryCode; }
  } catch (e) {}
  return null;
}

/* ---------- moderación ---------- */
const URL_RE = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|io|gg|ly|me|tv|xyz|ru|co|app|link)\b)/i;
const norm = t => t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim();
function blockedReason(t) {
  if (db.blockLinks && URL_RE.test(t)) return 'link';
  const n = ' ' + norm(t) + ' ';
  for (const w of db.words) { const x = norm(w); if (x && n.includes(' ' + x + ' ')) return 'word'; }
  return null;
}
function banOf(h) {
  const b = db.bans[h];
  if (!b) return null;
  if (b.until && b.until < Date.now()) { delete db.bans[h]; save(); return null; }
  return b;
}
function ban(h, minutes, reason) {
  db.bans[h] = { until: minutes ? Date.now() + minutes * 60000 : 0, reason: reason || '', at: Date.now() };
  save();
  for (const u of users) if (u.h === h) { send(u, { t: 'banned', until: db.bans[h].until, reason: db.bans[h].reason }); u.ws.close(); }
}
function autoModerate(h) { // 3 reportantes distintos en 24 h = suspensión de 24 h
  const since = Date.now() - 864e5;
  const who = new Set(db.reports.filter(r => r.reported === h && r.at > since && r.status !== 'dismissed').map(r => r.reporter));
  if (who.size >= 3 && !banOf(h)) ban(h, 1440, 'Varios reportes de otros usuarios');
}

/* ---------- emparejamiento ---------- */
const users = new Set(), waiting = [];
let nextUser = 1, onlineT = null;
const send = (u, o) => { if (u.ws.readyState === 1) u.ws.send(JSON.stringify(o)); };
const broadcastOnline = () => { if (onlineT) return; onlineT = setTimeout(() => { onlineT = null; for (const u of users) send(u, { t: 'online', n: users.size }); }, 1000); };

function leave(u) {
  u.tok++;
  const i = waiting.indexOf(u);
  if (i > -1) waiting.splice(i, 1);
  const p = u.partner;
  if (p) { u.partner = null; p.partner = null; u.chat = p.chat = null; send(p, { t: 'left' }); }
}
async function search(u) {
  leave(u);
  const token = u.tok;
  u.country = (await u.geo) || u.hint || null;
  if (token !== u.tok || !users.has(u)) return;
  const others = waiting.filter(w => w !== u);
  let pool = others.filter(w => w !== u.last);
  if (!pool.length) pool = others;
  if (pool.length) {
    const w = pool[Math.random() * pool.length | 0];
    waiting.splice(waiting.indexOf(w), 1);
    u.partner = w; w.partner = u; u.last = w; w.last = u;
    u.chat = w.chat = { log: [], reportedBy: new Set() };
    send(u, { t: 'matched', country: w.country });
    send(w, { t: 'matched', country: u.country });
  } else { waiting.push(u); send(u, { t: 'waiting' }); }
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  let p;
  try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch (e) { res.writeHead(400); return res.end(); }
  if (p === '/health') return res.end('ok');
  if (p.startsWith('/api/admin/')) { try { await api(req, res, p); } catch (e) { json(res, 500, { error: 'Error interno' }); } return; }
  if (p === '/') p = '/index.html';
  if (p === '/admin') p = '/admin.html';
  const f = path.join(pub, p);
  if (!f.startsWith(pub)) { res.writeHead(403); return res.end(); }
  fs.readFile(f, (e, d) => {
    if (e) { res.writeHead(404); return res.end('No encontrado'); }
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
    res.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'application/octet-stream' });
    res.end(d);
  });
});

/* ---------- panel de administración (API) ---------- */
const sessions = new Map(), loginTries = new Map();
const cookie = req => Object.fromEntries(String(req.headers.cookie || '').split(';').map(s => s.trim().split('=')).filter(a => a[0]));
const isAdmin = req => { const e = sessions.get(cookie(req).adm); return !!e && e > Date.now(); };

async function api(req, res, p) {
  if (!ADMIN_PASSWORD) return json(res, 503, { error: 'Define la variable ADMIN_PASSWORD para habilitar el panel' });
  if (p === '/api/admin/login' && req.method === 'POST') {
    const ip = clientIp(req);
    const t = loginTries.get(ip) || { n: 0, reset: Date.now() + 9e5 };
    if (Date.now() > t.reset) { t.n = 0; t.reset = Date.now() + 9e5; }
    if (t.n >= 5) return json(res, 429, { error: 'Demasiados intentos. Espera 15 minutos.' });
    const b = await readBody(req);
    if (typeof b.password === 'string' && safeEq(b.password, ADMIN_PASSWORD)) {
      const tok = crypto.randomBytes(32).toString('hex');
      sessions.set(tok, Date.now() + 432e5);
      loginTries.delete(ip);
      res.setHeader('Set-Cookie', 'adm=' + tok + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200' + (req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''));
      return json(res, 200, { ok: true });
    }
    t.n++; loginTries.set(ip, t);
    return json(res, 401, { error: 'Contraseña incorrecta' });
  }
  if (!isAdmin(req)) return json(res, 401, { error: 'No autorizado' });
  if (req.method !== 'GET' && req.headers['x-admin'] !== '1') return json(res, 403, { error: 'Solicitud inválida' });

  if (p === '/api/admin/stats') return json(res, 200, { online: users.size, waiting: waiting.length, chats: [...users].filter(u => u.partner).length / 2, openReports: db.reports.filter(r => r.status === 'open').length, bans: Object.keys(db.bans).filter(banOf).length });
  if (p === '/api/admin/reports') return json(res, 200, db.reports.slice(-100).reverse());
  if (p === '/api/admin/bans') return json(res, 200, Object.keys(db.bans).filter(banOf).map(id => ({ id, ...db.bans[id] })));
  if (p === '/api/admin/settings' && req.method === 'GET') return json(res, 200, { words: db.words, blockLinks: db.blockLinks });
  if (p === '/api/admin/settings') {
    const b = await readBody(req);
    db.words = (Array.isArray(b.words) ? b.words : []).map(s => String(s).trim()).filter(Boolean).slice(0, 500);
    db.blockLinks = !!b.blockLinks; save();
    return json(res, 200, { ok: true });
  }
  if (p === '/api/admin/unban') { const b = await readBody(req); delete db.bans[String(b.id)]; save(); return json(res, 200, { ok: true }); }
  if (p === '/api/admin/announce') {
    const b = await readBody(req), text = String(b.text || '').slice(0, 200).trim();
    if (!text) return json(res, 400, { error: 'Texto vacío' });
    for (const u of users) send(u, { t: 'announce', text });
    return json(res, 200, { ok: true });
  }
  if (p === '/api/admin/logout') { sessions.delete(cookie(req).adm); res.setHeader('Set-Cookie', 'adm=; Max-Age=0; Path=/'); return json(res, 200, { ok: true }); }
  const m = p.match(/^\/api\/admin\/reports\/(\d+)\/(resolve|dismiss|ban)$/);
  if (m && req.method === 'POST') {
    const r = db.reports.find(x => x.id === +m[1]);
    if (!r) return json(res, 404, { error: 'No existe' });
    const b = await readBody(req);
    if (m[2] === 'ban') { ban(r.reported, Math.max(0, +b.minutes || 0), String(b.reason || r.reason).slice(0, 100)); r.status = 'banned'; }
    else r.status = m[2] === 'resolve' ? 'resolved' : 'dismissed';
    save();
    return json(res, 200, { ok: true });
  }
  json(res, 404, { error: 'No encontrado' });
}

/* ---------- tiempo real (WebSocket) ---------- */
const wss = new WebSocketServer({ server, maxPayload: 4096 });
wss.on('connection', (ws, req) => {
  const o = req.headers.origin;
  if (o) { try { if (new URL(o).host !== req.headers.host) return ws.close(); } catch (e) { return ws.close(); } }
  const ip = clientIp(req), h = hid(ip);
  const u = { ws, id: nextUser++, h, partner: null, chat: null, tok: 0, hint: null, ok: false, country: null, last: null, lastMsg: 0, times: [], lastText: '', repeat: 0, alive: true };
  const b = banOf(h);
  if (b) { send(u, { t: 'banned', until: b.until, reason: b.reason }); return ws.close(); }
  if ([...users].filter(x => x.h === h).length >= 6) return ws.close();
  u.geo = lookup(ip);
  users.add(u);
  broadcastOnline();
  ws.on('pong', () => { u.alive = true; });
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (m.t === 'hello') { u.ok = m.adult === true; if (/^[A-Za-z]{2}$/.test(m.hint || '')) u.hint = m.hint.toUpperCase(); }
    else if (m.t === 'search') { if (u.ok) search(u); }
    else if (m.t === 'cancel') leave(u);
    else if (m.t === 'typing' && u.partner) send(u.partner, { t: 'typing', on: !!m.on });
    else if (m.t === 'msg' && u.partner && typeof m.text === 'string') {
      const now = Date.now(), text = m.text.trim().slice(0, 500);
      if (!text) return;
      u.times = u.times.filter(x => now - x < 10000);
      if (now - u.lastMsg < 250 || u.times.length >= 15) return send(u, { t: 'slow' });
      u.lastMsg = now; u.times.push(now);
      u.repeat = text === u.lastText ? u.repeat + 1 : 0; u.lastText = text;
      if (u.repeat >= 2) return send(u, { t: 'blocked' });
      if (blockedReason(text)) return send(u, { t: 'blocked' });
      u.chat.log.push({ w: u.id, text, ts: now });
      if (u.chat.log.length > 30) u.chat.log.shift();
      send(u.partner, { t: 'msg', text });
    }
    else if (m.t === 'report' && u.partner && u.chat && !u.chat.reportedBy.has(u.id)) {
      const pr = u.partner;
      u.chat.reportedBy.add(u.id);
      db.reports.push({ id: db.nextId++, at: Date.now(), reason: String(m.reason || 'other').slice(0, 20), reporter: u.h, reported: pr.h, country: pr.country, status: 'open', log: u.chat.log.map(x => ({ who: x.w === u.id ? 'reportante' : 'reportado', text: x.text, ts: x.ts })) });
      if (db.reports.length > 1000) db.reports.splice(0, db.reports.length - 1000);
      save();
      send(u, { t: 'reported' });
      autoModerate(pr.h);
    }
  });
  ws.on('close', () => { leave(u); users.delete(u); broadcastOnline(); });
});
setInterval(() => { for (const u of users) { if (!u.alive) { u.ws.terminate(); continue; } u.alive = false; u.ws.ping(); } }, 30000);

server.listen(PORT, '0.0.0.0', () => {
  console.log('\nDos Extraños corriendo en el puerto ' + PORT);
  console.log('  Local:  http://localhost:' + PORT + '   Admin: http://localhost:' + PORT + '/admin');
  if (!ADMIN_PASSWORD) console.log('  AVISO: ADMIN_PASSWORD no está definida, el panel de administración está deshabilitado.');
  if (SALT === 'cambia-este-valor') console.log('  AVISO: define la variable SALT con un texto largo y aleatorio.');
  console.log('');
});
