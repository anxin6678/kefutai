const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtemp, rm, readFile, writeFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { PNG } = require('pngjs');
const jsQR = require('jsqr');

const password = 'testing-password-123';
const sid = randomBytes(32).toString('hex');
const entry = path.join(__dirname, '..', 'server.js');

async function start(file, host = '127.0.0.1') {
  const env = { ...process.env, PORT: '0', DATA_FILE: file, ADMIN_PASSWORD: password };
  if (host === null) delete env.HOST;
  else env.HOST = host;
  const child = spawn(process.execPath, [entry], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errors = '';
  child.stderr.on('data', (data) => { errors += data; });
  const [data] = await Promise.race([
    once(child.stdout, 'data'),
    once(child, 'exit').then(() => { throw new Error('Server exited: ' + errors); }),
  ]);
  const port = String(data).match(/:(\d+)/)?.[1];
  if (!port) throw new Error('No listening port: ' + data);
  return { child, url: `http://127.0.0.1:${port}`, output: String(data) };
}

async function stop(child) {
  if (child.exitCode !== null) return;
  child.kill();
  await once(child, 'exit');
}

test('visitor and admin exchange messages and retain data after restart', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kefutai-test-'));
  const file = path.join(dir, 'data.json');
  let server;
  const abort = new AbortController();
  try {
    server = await start(file);
    const url = server.url;
    const json = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await fetch(url + '/api/admin/state')).status, 401);
    assert.equal((await fetch(url + '/api/admin/login', json({ password: 'wrong' }))).status, 401);
    const login = await fetch(url + '/api/admin/login', json({ password }));
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    assert.match(login.headers.get('set-cookie'), /HttpOnly/);
    assert.equal((await fetch(url + '/api/admin/logout', { method: 'POST', headers: { Cookie: cookie, Origin: 'https://other.invalid' } })).status, 403);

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
    const reply = json({ text: '客服回复' });
    reply.headers.Cookie = cookie;
    assert.equal((await fetch(url + `/api/admin/session/${sid}/reply`, reply)).status, 200);
    while (!received.includes('客服回复')) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      received += new TextDecoder().decode(chunk.value);
    }
    const stored = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(stored.sessions[sid].messages.slice(-2).map((m) => m.text), ['访客消息', '客服回复']);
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

test('default listener serves a scannable QR code only to an authenticated admin', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kefutai-test-'));
  let server;
  try {
    server = await start(path.join(dir, 'data.json'), null);
    assert.match(server.output, /0\.0\.0\.0:/);
    const target = 'https://example.test:8443/客服?source=微信';
    const qrPath = '/api/admin/qr?url=' + encodeURIComponent(target);
    assert.equal((await fetch(server.url + qrPath)).status, 401);
    const login = await fetch(server.url + '/api/admin/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const headers = { Cookie: cookie };
    for (const value of [target, 'https://example.test/' + 'a'.repeat(1003)]) {
      assert.ok(Buffer.byteLength(value) <= 1024);
      const image = await fetch(server.url + '/api/admin/qr?url=' + encodeURIComponent(value), { headers });
      assert.equal(image.status, 200);
      assert.match(image.headers.get('content-type'), /image\/png/);
      const png = PNG.sync.read(Buffer.from(await image.arrayBuffer()));
      assert.equal(jsQR(new Uint8ClampedArray(png.data), png.width, png.height).data, value);
    }
    for (const invalid of ['', 'javascript:alert(1)', 'https://u:p@example.test/', 'https://example.test/' + 'a'.repeat(1024)]) {
      const response = await fetch(server.url + '/api/admin/qr?url=' + encodeURIComponent(invalid), { headers });
      assert.equal(response.status, 400, invalid);
    }
  } finally {
    if (server) await stop(server.child);
    await rm(dir, { recursive: true, force: true });
  }
});

test('invalid saved data stops startup rather than replacing it', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kefutai-test-'));
  const file = path.join(dir, 'data.json');
  try {
    await writeFile(file, '{invalid');
    await assert.rejects(start(file), /Server exited/);
    assert.equal(await readFile(file, 'utf8'), '{invalid');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
