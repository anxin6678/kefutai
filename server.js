// 丰收云客服 - HTTP + SSE + JSON file storage
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD || ADMIN_PASSWORD.length < 12) {
  console.error('请设置至少 12 个字符的 ADMIN_PASSWORD 环境变量。');
  process.exit(1);
}
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'data.json');
const PUBLIC = path.join(__dirname, 'public');

const defaults = () => ({
  config: {
    title: '丰收云客服',
    tag: '客服中心',
    status: '客服在线',
    badge: '官方客服',
    welcome: '您好，请问有什么可以帮您？',
    notice: '',
    avatar: '',
    linkMode: 'jump', // none | copy | jump
  },
  quick: [],
  auto: { enabled: false, fallback: false, cooldown: 20, defaults: [''], rules: [] },
  groups: [],
  announcements: [],
  sessions: {},
  counter: {},
});

let db = defaults();
try {
  db = Object.assign(defaults(), JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
function save() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, DATA_FILE);
}

const tokens = new Set();
let failedLogins = 0;
let loginBlockedUntil = 0;
const adminClients = new Set();
const visitorClients = new Map(); // sid -> Set<res>
const lastAuto = new Map();

function sse(res, ev, data) {
  res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
}
function toAdmins(ev, data) {
  adminClients.forEach((r) => sse(r, ev, data));
}
function toVisitor(sid, ev, data) {
  (visitorClients.get(sid) || []).forEach((r) => sse(r, ev, data));
}
const online = (sid) => (visitorClients.get(sid) || new Set()).size > 0;
const summary = (s) => ({
  id: s.id, name: s.name, group: s.group, updated: s.updated, unread: s.unread,
  ended: s.ended, online: online(s.id), last: s.messages[s.messages.length - 1] || null,
});

function newSession(sid) {
  const d = new Date();
  const key = `${d.getMonth() + 1}/${String(d.getDate()).padStart(2, '0')}`;
  const n = (db.counter[key] = (db.counter[key] || 0) + 1);
  const s = {
    id: sid, name: `${key}---${String(n).padStart(4, '0')}`, group: '',
    created: Date.now(), updated: Date.now(), unread: 0, ended: false, messages: [],
  };
  db.sessions[sid] = s;
  if (db.config.welcome) s.messages.push({ from: 'agent', text: db.config.welcome, t: Date.now() });
  save();
  return s;
}

function addMessage(s, from, text) {
  const m = { from, text, t: Date.now() };
  s.messages.push(m);
  s.updated = m.t;
  if (from === 'visitor') s.unread++;
  save();
  toVisitor(s.id, 'message', m);
  toAdmins('message', { sid: s.id, message: m, session: summary(s) });
  return m;
}

function autoReply(s, text) {
  const a = db.auto;
  if (!a.enabled) return;
  const now = Date.now();
  if (now - (lastAuto.get(s.id) || 0) < (a.cooldown || 0) * 1000) return;
  let replies = null;
  const rule = a.rules.find((r) => r.kw && text.includes(r.kw));
  if (rule) replies = rule.replies || [rule.reply];
  else if (a.fallback) replies = a.defaults;
  replies = (replies || []).filter(Boolean);
  if (!replies.length) return;
  lastAuto.set(s.id, now);
  replies.forEach((r) => addMessage(s, 'agent', r));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', (c) => {
      b += c;
      if (b.length > 1e6) { reject(new Error('too large')); req.destroy(); }
    });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
  });
}
const send = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
};
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' };

function openStream(req, res, onClose) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write(': ok\n\n');
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(ping); onClose(); });
}

async function api(req, res, url) {
  const p = url.pathname;
  const m = req.method;

  // ---------- visitor ----------
  if (p === '/api/config' && m === 'GET') return send(res, 200, db.config);
  if (p === '/api/visitor/events' && m === 'GET') {
    const sid = url.searchParams.get('sid');
    if (!sid || !/^[a-f0-9]{64}$/.test(sid)) return send(res, 400, { error: 'bad sid' });
    const s = db.sessions[sid] || newSession(sid);
    openStream(req, res, () => {
      const set = visitorClients.get(sid);
      set.delete(res);
      if (!set.size) visitorClients.delete(sid);
      toAdmins('presence', summary(s));
    });
    if (!visitorClients.has(sid)) visitorClients.set(sid, new Set());
    visitorClients.get(sid).add(res);
    sse(res, 'init', { messages: s.messages, config: db.config });
    toAdmins('presence', summary(s));
    return;
  }
  if (p === '/api/visitor/send' && m === 'POST') {
    const { sid, text } = await readBody(req);
    const s = typeof sid === 'string' && /^[a-f0-9]{64}$/.test(sid) && db.sessions[sid];
    if (!s || typeof text !== 'string' || !text.trim()) return send(res, 400, { error: 'bad request' });
    s.ended = false;
    const msg = addMessage(s, 'visitor', text.trim().slice(0, 2000));
    autoReply(s, msg.text);
    return send(res, 200, { ok: true });
  }

  // ---------- admin ----------
  if (p === '/api/admin/login' && m === 'POST') {
    if (Date.now() < loginBlockedUntil) return send(res, 429, { error: '登录尝试过多，请稍后再试' });
    const { password } = await readBody(req);
    const a = Buffer.from(String(password || ''));
    const b = Buffer.from(ADMIN_PASSWORD);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      if (++failedLogins >= 5) { loginBlockedUntil = Date.now() + 60000; failedLogins = 0; }
      return send(res, 401, { error: '密码错误' });
    }
    failedLogins = 0;
    const t = crypto.randomBytes(24).toString('hex');
    tokens.add(t);
    res.setHeader('Set-Cookie', `kf_admin=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800`);
    setTimeout(() => tokens.delete(t), 28800000).unref();
    return send(res, 200, { ok: true });
  }
  if (!p.startsWith('/api/admin/')) return send(res, 404, { error: 'not found' });

  const token = (req.headers.cookie || '').split(';').map((part) => part.trim()).find((part) => part.startsWith('kf_admin='))?.slice(9);
  if (!tokens.has(token)) return send(res, 401, { error: 'unauthorized' });

  if (p === '/api/admin/logout' && m === 'POST') {
    tokens.delete(token);
    res.setHeader('Set-Cookie', 'kf_admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
    return send(res, 200, { ok: true });
  }
  if (p === '/api/admin/events' && m === 'GET') {
    openStream(req, res, () => adminClients.delete(res));
    adminClients.add(res);
    return;
  }
  if (p === '/api/admin/state' && m === 'GET') {
    const sessions = Object.values(db.sessions).sort((a, b) => b.updated - a.updated).map(summary);
    return send(res, 200, {
      sessions, config: db.config, quick: db.quick, auto: db.auto,
      groups: db.groups, announcements: db.announcements,
    });
  }
  if (p === '/api/admin/qr' && m === 'GET') {
    const value = url.searchParams.get('url') || '';
    let target;
    try { target = new URL(value); } catch { return send(res, 400, { error: '请输入有效的访问链接' }); }
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password || Buffer.byteLength(value) > 1024) {
      return send(res, 400, { error: '仅支持不含凭据的 HTTP 或 HTTPS 链接（最长 1024 字节）' });
    }
    const image = await QRCode.toBuffer(value, { type: 'png', width: 1024, margin: 4, errorCorrectionLevel: 'M' });
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
    return res.end(image);
  }
  let mm;
  if ((mm = p.match(/^\/api\/admin\/session\/([\w-]+)$/))) {
    const s = db.sessions[mm[1]];
    if (!s) return send(res, 404, { error: 'not found' });
    if (m === 'GET') { s.unread = 0; save(); return send(res, 200, { ...s, online: online(s.id) }); }
    if (m === 'DELETE') {
      delete db.sessions[s.id]; save();
      toVisitor(s.id, 'deleted', {});
      toAdmins('deleted', { sid: s.id });
      return send(res, 200, { ok: true });
    }
    if (m === 'PUT') {
      const b = await readBody(req);
      if (typeof b.group === 'string') s.group = b.group;
      if (typeof b.name === 'string') s.name = b.name.slice(0, 60);
      if (b.ended === true) { s.ended = true; addMessage(s, 'system', '会话已结束'); }
      save();
      return send(res, 200, summary(s));
    }
  }
  if ((mm = p.match(/^\/api\/admin\/session\/([\w-]+)\/reply$/)) && m === 'POST') {
    const s = db.sessions[mm[1]];
    const { text } = await readBody(req);
    if (!s || !text || !String(text).trim()) return send(res, 400, { error: 'bad request' });
    s.unread = 0;
    addMessage(s, 'agent', String(text).slice(0, 2000));
    return send(res, 200, { ok: true });
  }
  if (p === '/api/admin/broadcast' && m === 'POST') {
    const { text, onlineOnly } = await readBody(req);
    if (!text) return send(res, 400, { error: 'empty' });
    let n = 0;
    Object.values(db.sessions).forEach((s) => {
      if (onlineOnly && !online(s.id)) return;
      addMessage(s, 'agent', String(text).slice(0, 2000)); n++;
    });
    return send(res, 200, { sent: n });
  }
  if (p === '/api/admin/config' && m === 'PUT') {
    const b = await readBody(req);
    for (const k of Object.keys(db.config)) if (typeof b[k] === 'string') db.config[k] = b[k].slice(0, 500);
    save();
    visitorClients.forEach((set) => set.forEach((r) => sse(r, 'config', db.config)));
    return send(res, 200, db.config);
  }
  if (p === '/api/admin/quick' && m === 'PUT') {
    const b = await readBody(req);
    db.quick = (Array.isArray(b) ? b : []).map(String).filter(Boolean).slice(0, 100);
    save();
    return send(res, 200, db.quick);
  }
  if (p === '/api/admin/auto' && m === 'PUT') {
    const b = await readBody(req);
    db.auto = {
      enabled: !!b.enabled, fallback: !!b.fallback, cooldown: Math.max(0, +b.cooldown || 0),
      defaults: (b.defaults || []).map(String).slice(0, 10),
      rules: (b.rules || []).map((r) => ({ kw: String(r.kw || ''), replies: (r.replies || []).map(String) })).slice(0, 100),
    };
    save();
    return send(res, 200, db.auto);
  }
  if (p === '/api/admin/groups' && m === 'PUT') {
    const b = await readBody(req);
    db.groups = [...new Set((Array.isArray(b) ? b : []).map((x) => String(x).trim()).filter(Boolean))].slice(0, 50);
    Object.values(db.sessions).forEach((s) => { if (s.group && !db.groups.includes(s.group)) s.group = ''; });
    save();
    return send(res, 200, db.groups);
  }
  if (p === '/api/admin/announcements' && m === 'PUT') {
    const b = await readBody(req);
    db.announcements = (Array.isArray(b) ? b : []).map((a) => ({
      title: String(a.title || ''), body: String(a.body || ''), t: a.t || Date.now(),
    })).slice(0, 50);
    save();
    return send(res, 200, db.announcements);
  }
  return send(res, 404, { error: 'not found' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (url.pathname.startsWith('/api/') && !['GET', 'HEAD'].includes(req.method)) {
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host) return send(res, 403, { error: 'invalid origin' });
      if (url.pathname !== '/api/admin/logout' && !(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
        return send(res, 415, { error: 'application/json required' });
      }
    }
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    let f = url.pathname === '/' ? '/index.html' : url.pathname === '/admin' ? '/admin.html' : url.pathname;
    const full = path.normalize(path.join(PUBLIC, f));
    if (!full.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
    fs.readFile(full, (err, buf) => {
      if (err) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': mime[path.extname(full)] || 'application/octet-stream' });
      res.end(buf);
    });
  } catch (e) {
    console.error('请求处理失败:', e);
    if (!res.headersSent) send(res, 500, { error: '服务器处理失败' });
  }
});
server.listen(PORT, process.env.HOST || '0.0.0.0', () => {
  console.log(`客服台运行于 ${process.env.HOST || '0.0.0.0'}:${server.address().port}`);
});
