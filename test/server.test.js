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

test('visitor and admin exchange messages and retain data after restart', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kefutai-test-'));
  const file = path.join(dir, 'data.sqlite');
  let server;
  const abort = new AbortController();
  try {
    server = await start(file);
    const url = server.url;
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
    const reply = json({ text: '客服回复' }, { Cookie: cookie });
    assert.equal((await fetch(url + `/api/admin/session/${sid}/reply`, reply)).status, 200);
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
