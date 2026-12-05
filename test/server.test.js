const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { mkdtemp, rm, readFile, writeFile } = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');

const password = 'testing-password-123';
const sid = randomBytes(32).toString('hex');
const root = path.join(__dirname, '..');
const entry = path.join(root, 'public', 'index.php');

async function unusedPort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function start(databaseFile, host = '127.0.0.1', legacyFile = '') {
  const port = await unusedPort();
  const env = {
    ...process.env,
    ADMIN_PASSWORD: password,
    DB_DSN: `sqlite:${databaseFile}`,
    PHP_CLI_SERVER_WORKERS: '4',
  };
  if (legacyFile) env.LEGACY_DATA_FILE = legacyFile;
  const child = spawn('php', ['-S', `${host}:${port}`, '-t', path.join(root, 'public'), entry], {
    cwd: root,
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let errors = '';
  child.stderr.on('data', (data) => { errors += data; });
  const url = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error('PHP server exited: ' + errors);
    try {
      await fetch(url);
      return { child, url };
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error('PHP server did not start: ' + errors);
}

async function stop(child) {
  if (child.exitCode !== null) return;
  child.kill();
  await once(child, 'exit');
}

const json = (body, extraHeaders = {}) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...extraHeaders },
  body: JSON.stringify(body),
});

test('admin can save a name and uploaded avatar, including across export and import', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kefutai-avatar-'));
  const file = path.join(dir, 'data.sqlite');
  const exportFile = path.join(dir, 'export.json');
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000000020001e221bc330000000049454e44ae426082', 'hex');
  let server;
  try {
    server = await start(file);
    const configUrl = server.url + '/api/admin/config';
    assert.equal((await fetch(configUrl, { ...json({ badge: '客服小李' }), method: 'PUT' })).status, 401);
    const login = await fetch(server.url + '/api/admin/login', json({ password }));
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const update = (body) => fetch(configUrl, { ...json(body, { Cookie: cookie }), method: 'PUT' });
    assert.equal((await update({ avatarUpload: Buffer.from('not an image').toString('base64') })).status, 400);
    assert.equal((await update({ avatarUpload: Buffer.alloc(512 * 1024 + 1).toString('base64') })).status, 400);
    const saved = await update({ badge: '客服小李', avatarUpload: png.toString('base64') });
    assert.equal(saved.status, 200);
    const config = await saved.json();
    assert.equal(config.badge, '客服小李');
    assert.match(config.avatar, /^\/api\/avatar\?v=[a-f0-9]{64}$/);
    assert.deepEqual(Buffer.from(await (await fetch(server.url + config.avatar)).arrayBuffer()), png);
    assert.equal((await (await fetch(server.url + '/api/config')).json()).badge, '客服小李');
    execFileSync('php', [path.join(root, 'scripts', 'export-sqlite.php'), file, exportFile]);
    await stop(server.child);
    server = await start(path.join(dir, 'imported.sqlite'), '127.0.0.1', exportFile);
    assert.deepEqual(Buffer.from(await (await fetch(server.url + config.avatar)).arrayBuffer()), png);
    const importedLogin = await fetch(server.url + '/api/admin/login', json({ password }));
    const importedCookie = importedLogin.headers.get('set-cookie').split(';')[0];
    const reset = await fetch(server.url + '/api/admin/config', { ...json({ avatar: '' }, { Cookie: importedCookie }), method: 'PUT' });
    assert.equal((await reset.json()).avatar, '');
    assert.equal((await fetch(server.url + '/api/avatar')).status, 404);
  } finally {
    if (server) await stop(server.child);
    await rm(dir, { recursive: true, force: true });
  }
});

test('visitor and admin exchange messages and retain data after restart', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kefutai-test-'));
  const file = path.join(dir, 'data.sqlite');
  let server;
  const abort = new AbortController();
  const adminAbort = new AbortController();
  try {
    server = await start(file);
    const url = server.url;
    const reminder = await fetch(url + '/new-message.mp3');
    assert.equal(reminder.status, 200);
    assert.match(reminder.headers.get('content-type'), /audio\/mpeg/);
    const audio = Buffer.from(await reminder.arrayBuffer());
    assert.deepEqual(audio, await readFile(path.join(root, 'public', 'new-message.mp3')));
    assert.equal((await fetch(url + '/api/admin/state')).status, 401);
    assert.equal((await fetch(url + '/api/admin/login', json({ password: 'wrong' }))).status, 401);
    const login = await fetch(url + '/api/admin/login', json({ password }));
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    assert.match(login.headers.get('set-cookie'), /HttpOnly/);
    assert.equal((await fetch(url + '/api/admin/logout', {
      method: 'POST',
      headers: { Cookie: cookie, Origin: 'https://other.invalid' },
    })).status, 403);

    const stream = await fetch(url + '/api/visitor/events?sid=' + sid, { signal: abort.signal });
    assert.equal(stream.status, 200);
    const reader = stream.body.getReader();
    let received = '';
    while (!received.includes('event: init')) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      received += new TextDecoder().decode(chunk.value);
    }
    assert.equal((await fetch(url + '/api/visitor/send', json({ sid, text: '访客消息' }))).status, 200);
    const state = await (await fetch(url + '/api/admin/state', { headers: { Cookie: cookie } })).json();
    assert.equal(state.sessions.length, 1);
    assert.equal(state.sessions[0].last.text, '访客消息');
    const adminStream = await fetch(url + '/api/admin/events', { headers: { Cookie: cookie }, signal: adminAbort.signal });
    const adminReader = adminStream.body.getReader();
    let adminReceived = new TextDecoder().decode((await adminReader.read()).value);
    const reply = json({ text: '客服回复' }, { Cookie: cookie });
    const replyResponse = await fetch(url + `/api/admin/session/${sid}/reply`, reply);
    assert.equal(replyResponse.status, 200);
    const sent = await replyResponse.json();
    assert.equal(sent.message.text, '客服回复');
    assert.equal(sent.position, 2);
    assert.equal(sent.session.last.text, '客服回复');
    while (!adminReceived.includes('客服回复')) {
      const chunk = await adminReader.read();
      assert.equal(chunk.done, false);
      adminReceived += new TextDecoder().decode(chunk.value);
    }
    const event = JSON.parse(adminReceived.match(/event: message\ndata: ([^\n]+)/)[1]);
    assert.equal(event.position, sent.position);
    assert.deepEqual(event.message, sent.message);
    while (!received.includes('客服回复')) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      received += new TextDecoder().decode(chunk.value);
    }
    assert.equal((await readFile(file)).subarray(0, 16).toString(), 'SQLite format 3\0');
    const exportFile = path.join(dir, 'export.json');
    execFileSync('php', [path.join(root, 'scripts', 'export-sqlite.php'), file, exportFile]);
    const exported = JSON.parse(await readFile(exportFile, 'utf8'));
    assert.deepEqual(exported.sessions[sid].messages.slice(-2).map((message) => message.text), ['访客消息', '客服回复']);
    abort.abort();
    adminAbort.abort();
    await stop(server.child);
    server = await start(file);
    const secondLogin = await fetch(server.url + '/api/admin/login', json({ password }));
    const secondCookie = secondLogin.headers.get('set-cookie').split(';')[0];
    const session = await (await fetch(server.url + `/api/admin/session/${sid}`, { headers: { Cookie: secondCookie } })).json();
    assert.equal(session.messages.at(-1).text, '客服回复');
    const logout = await fetch(server.url + '/api/admin/logout', { method: 'POST', headers: { Cookie: secondCookie } });
    assert.equal(logout.status, 200);
    assert.equal((await fetch(server.url + '/api/admin/state', { headers: { Cookie: secondCookie } })).status, 401);
  } finally {
    abort.abort();
    adminAbort.abort();
    if (server) await stop(server.child);
    await rm(dir, { recursive: true, force: true });
  }
});

test('complaints appear as unread messages and persist without triggering auto replies', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kefutai-test-'));
  const file = path.join(dir, 'data.sqlite');
  const complaintSid = randomBytes(32).toString('hex');
  let server;
  const abort = new AbortController();
  try {
    server = await start(file);
    const stream = await fetch(server.url + '/api/visitor/events?sid=' + complaintSid, { signal: abort.signal });
    const reader = stream.body.getReader();
    let received = '';
    while (!received.includes('event: init')) received += new TextDecoder().decode((await reader.read()).value);
    const login = await fetch(server.url + '/api/admin/login', json({ password }));
    const cookie = login.headers.get('set-cookie').split(';')[0];
    assert.equal((await fetch(server.url + '/api/admin/auto', {
      ...json({ enabled: true, fallback: true, defaults: ['自动回复'], rules: [] }, { Cookie: cookie }),
      method: 'PUT',
    })).status, 200);
    const url = server.url + '/api/visitor/complaint';
    assert.equal((await fetch(url, json({ sid: complaintSid, text: '   ' }))).status, 400);
    assert.equal((await fetch(url, json({ sid: complaintSid, text: '字'.repeat(2001) }))).status, 400);
    assert.equal((await fetch(url, json({ sid: randomBytes(32).toString('hex'), text: '投诉' }))).status, 400);
    assert.equal((await fetch(url, json({ sid: complaintSid, text: '物流问题' }, { Origin: 'https://other.invalid' }))).status, 403);
    assert.equal((await fetch(url, json({ sid: complaintSid, text: '物流问题' }))).status, 200);
    while (!received.includes('物流问题')) received += new TextDecoder().decode((await reader.read()).value);
    const state = await (await fetch(server.url + '/api/admin/state', { headers: { Cookie: cookie } })).json();
    assert.equal(state.sessions[0].last.text, '【投诉】\n物流问题');
    assert.equal(state.sessions[0].unread, 1);
    const session = await (await fetch(server.url + `/api/admin/session/${complaintSid}`, { headers: { Cookie: cookie } })).json();
    assert.equal(session.messages.at(-1).text, '【投诉】\n物流问题');
    assert.equal(session.messages.some((message) => message.text === '自动回复'), false);
    abort.abort();
    await stop(server.child);
    server = await start(file);
    const nextLogin = await fetch(server.url + '/api/admin/login', json({ password }));
    const nextCookie = nextLogin.headers.get('set-cookie').split(';')[0];
    const restored = await (await fetch(server.url + `/api/admin/session/${complaintSid}`, { headers: { Cookie: nextCookie } })).json();
    assert.equal(restored.messages.at(-1).text, '【投诉】\n物流问题');
  } finally {
    abort.abort();
    if (server) await stop(server.child);
    await rm(dir, { recursive: true, force: true });
  }
});

test('visitor and admin exchange protected media and preserve it in exports', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kefutai-test-'));
  const file = path.join(dir, 'data.sqlite');
  const exportFile = path.join(dir, 'export.json');
  const mediaSid = randomBytes(32).toString('hex');
  const otherSid = randomBytes(32).toString('hex');
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000000020001e221bc330000000049454e44ae426082', 'hex');
  const mp4 = Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex');
  const binary = (body, headers = {}) => ({ method: 'POST', headers: { 'Content-Type': 'application/octet-stream', ...headers }, body });
  let server;
  const abort = new AbortController();
  try {
    server = await start(file);
    const stream = await fetch(server.url + '/api/visitor/events?sid=' + mediaSid, { signal: abort.signal });
    const reader = stream.body.getReader();
    let received = '';
    while (!received.includes('event: init')) received += new TextDecoder().decode((await reader.read()).value);
    const login = await fetch(server.url + '/api/admin/login', json({ password }));
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const visitorUrl = server.url + '/api/visitor/media?sid=' + mediaSid;
    const adminUrl = server.url + `/api/admin/session/${mediaSid}/media`;
    assert.equal((await fetch(visitorUrl, binary(Buffer.from('<html>bad</html>')))).status, 415);
    assert.equal((await fetch(visitorUrl, binary(Buffer.alloc(10 * 1024 * 1024 + 1)))).status, 413);
    assert.equal((await fetch(adminUrl, binary(png))).status, 401);
    assert.equal((await fetch(visitorUrl, binary(png, { Origin: 'https://other.invalid' }))).status, 403);
    assert.equal((await fetch(visitorUrl, binary(png))).status, 200);
    assert.equal((await fetch(adminUrl, binary(mp4, { Cookie: cookie }))).status, 200);
    while (!received.includes('"kind":"video"')) received += new TextDecoder().decode((await reader.read()).value);
    const session = await (await fetch(server.url + `/api/admin/session/${mediaSid}`, { headers: { Cookie: cookie } })).json();
    const [image, video] = session.messages.slice(-2);
    assert.equal(image.media.kind, 'image');
    assert.equal(video.media.kind, 'video');
    const imageUrl = server.url + '/api/media/' + image.media.id;
    assert.equal((await fetch(imageUrl)).status, 404);
    assert.equal((await fetch(imageUrl + '?sid=' + otherSid)).status, 404);
    const imageResponse = await fetch(imageUrl + '?sid=' + mediaSid);
    assert.equal(imageResponse.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await imageResponse.arrayBuffer()), png);
    const range = await fetch(server.url + '/api/media/' + video.media.id, { headers: { Cookie: cookie, Range: 'bytes=2-6' } });
    assert.equal(range.status, 206);
    assert.equal(range.headers.get('content-range'), `bytes 2-6/${mp4.length}`);
    assert.deepEqual(Buffer.from(await range.arrayBuffer()), mp4.subarray(2, 7));
    assert.equal((await fetch(imageUrl + '?sid=' + mediaSid, { headers: { Range: 'bytes=9999-' } })).status, 416);
    const largestImage = Buffer.alloc(10 * 1024 * 1024);
    png.copy(largestImage);
    const largestResponse = await fetch(visitorUrl, binary(largestImage));
    assert.equal(largestResponse.status, 200, await largestResponse.text());
    execFileSync('php', [path.join(root, 'scripts', 'export-sqlite.php'), file, exportFile]);
    abort.abort();
    await stop(server.child);
    server = await start(path.join(dir, 'imported.sqlite'), '127.0.0.1', exportFile);
    const imported = await fetch(server.url + '/api/media/' + image.media.id + '?sid=' + mediaSid);
    assert.equal(imported.status, 200);
    assert.deepEqual(Buffer.from(await imported.arrayBuffer()), png);
    for (let i = 0; i < 3; i++) {
      assert.equal((await fetch(server.url + '/api/visitor/media?sid=' + mediaSid, binary(largestImage))).status, 200);
    }
    const remaining = Buffer.alloc(10 * 1024 * 1024 - png.length - mp4.length);
    png.copy(remaining);
    assert.equal((await fetch(server.url + '/api/visitor/media?sid=' + mediaSid, binary(remaining))).status, 200);
    assert.equal((await fetch(server.url + '/api/visitor/media?sid=' + mediaSid, binary(png))).status, 413);
    const importedLogin = await fetch(server.url + '/api/admin/login', json({ password }));
    const importedCookie = importedLogin.headers.get('set-cookie').split(';')[0];
    assert.equal((await fetch(server.url + `/api/admin/session/${mediaSid}`, { method: 'DELETE', headers: { Cookie: importedCookie, 'Content-Type': 'application/json' } })).status, 200);
    assert.equal((await fetch(server.url + '/api/media/' + image.media.id + '?sid=' + mediaSid)).status, 404);
  } finally {
    abort.abort();
    if (server) await stop(server.child);
    await rm(dir, { recursive: true, force: true });
  }
});

test('default listener serves an authenticated QR code as SVG', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kefutai-test-'));
  let server;
  try {
    server = await start(path.join(dir, 'data.sqlite'), '0.0.0.0');
    const target = 'https://example.test:8443/客服?source=微信';
    const qrPath = '/api/admin/qr?url=' + encodeURIComponent(target);
    assert.equal((await fetch(server.url + qrPath)).status, 401);
    const login = await fetch(server.url + '/api/admin/login', json({ password }));
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const response = await fetch(server.url + qrPath, { headers: { Cookie: cookie } });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /image\/svg\+xml/);
    assert.match(await response.text(), /<svg/);
    for (const invalid of ['', 'javascript:alert(1)', 'https://u:p@example.test/', 'https://example.test/' + 'a'.repeat(1024)]) {
      const result = await fetch(server.url + '/api/admin/qr?url=' + encodeURIComponent(invalid), { headers: { Cookie: cookie } });
      assert.equal(result.status, 400, invalid);
    }
  } finally {
    if (server) await stop(server.child);
    await rm(dir, { recursive: true, force: true });
  }
});

test('invalid SQLite database returns an error without replacing the file', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kefutai-test-'));
  const file = path.join(dir, 'data.sqlite');
  let server;
  try {
    await writeFile(file, '{invalid');
    server = await start(file);
    assert.equal((await fetch(server.url + '/api/config')).status, 500);
    assert.equal(await readFile(file, 'utf8'), '{invalid');
  } finally {
    if (server) await stop(server.child);
    await rm(dir, { recursive: true, force: true });
  }
});

test('imports existing JSON sessions into SQLite on first startup', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kefutai-test-'));
  const databaseFile = path.join(dir, 'data.sqlite');
  const legacyFile = path.join(dir, 'legacy.json');
  const legacySid = randomBytes(32).toString('hex');
  let server;
  try {
    await writeFile(legacyFile, JSON.stringify({
      sessions: {
        [legacySid]: {
          id: legacySid,
          name: '12/03---0001',
          group: '',
          created: 1764758400000,
          updated: 1764758400001,
          unread: 1,
          ended: false,
          messages: [{ from: 'visitor', text: '历史消息', t: 1764758400001 }],
        },
      },
    }));
    server = await start(databaseFile, '127.0.0.1', legacyFile);
    const login = await fetch(server.url + '/api/admin/login', json({ password }));
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const state = await (await fetch(server.url + '/api/admin/state', { headers: { Cookie: cookie } })).json();
    assert.equal(state.sessions.length, 1, JSON.stringify(state));
    const response = await fetch(server.url + `/api/admin/session/${legacySid}`, {
      headers: { Cookie: cookie },
    });
    assert.equal(response.status, 200);
    const session = await response.json();
    assert.equal(session.messages[0].text, '历史消息');
    assert.equal(session.name, '12/03---0001');
  } finally {
    if (server) await stop(server.child);
    await rm(dir, { recursive: true, force: true });
  }
});
