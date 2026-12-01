const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

async function waitForReady(url, child) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited before readiness (${child.exitCode})`);
    try { if ((await fetch(url)).ok) return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error('server readiness timed out');
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once('exit', () => { clearTimeout(timer); resolve(true); });
  });
}

// One browser session for the whole file: connection state is keyed by cookie.
const cookies = new Map();
async function request(baseUrl, method, route, body) {
  const jar = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: { 'content-type': 'application/json', ...(jar ? { cookie: jar } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  for (const raw of response.headers.getSetCookie?.() || []) {
    const [pair] = raw.split(';');
    const eq = pair.indexOf('=');
    if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  const text = await response.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: response.status, body: json, text };
}

test('PostgreSQL admin routes', { timeout: 60000 }, async t => {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-admin-test-'));
  const logFile = path.join(logDir, 'sql.log');
  const port = await getFreePort();
  const child = spawn(process.execPath, ['-r', './tests/fake-pg-admin.js', 'server.js'], {
    cwd: root,
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), FAKE_PG_LOG: logFile, PG_DUMP_PATH: path.join(logDir, 'no-such-pg_dump.exe') },
    stdio: 'ignore',
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      if (!(await waitForExit(child, 1000))) child.kill('SIGKILL');
    }
    fs.rmSync(logDir, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  await waitForReady(`${baseUrl}/api/status`, child);

  const call = (method, route, body) => request(baseUrl, method, route, body);
  const sent = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '')
    .split('\n').filter(Boolean).map(line => JSON.parse(line));
  const clearLog = () => fs.writeFileSync(logFile, '');
  const sqlTexts = () => sent().map(entry => entry.sql);

  const connect = readOnly => call('POST', '/api/pg/connect', { host: 'pg.test', user: 'tester', readOnly });

  await t.test('VACUUM from the editor runs without a BEGIN wrapper', async () => {
    assert.equal((await connect(false)).status, 200);
    clearLog();
    const res = await call('POST', '/api/pg/query', { database: 'app', query: 'VACUUM public.orders' });
    assert.equal(res.status, 200);
    assert.equal(res.body.error, null);
    const texts = sqlTexts();
    assert.ok(texts.includes('VACUUM public.orders'), JSON.stringify(texts));
    assert.ok(!texts.includes('BEGIN'), `no BEGIN expected, got ${JSON.stringify(texts)}`);
  });

  await t.test('ordinary statements still run inside one transaction', async () => {
    clearLog();
    await call('POST', '/api/pg/query', { database: 'app', query: 'UPDATE t SET a = 1' });
    const texts = sqlTexts();
    const begin = texts.indexOf('BEGIN');
    assert.ok(begin >= 0, JSON.stringify(texts));
    assert.deepEqual(texts.slice(begin, begin + 3), ['BEGIN', 'UPDATE t SET a = 1', 'COMMIT']);
  });

  await t.test('create database sends a quoted CREATE DATABASE', async () => {
    clearLog();
    const res = await call('POST', '/api/pg/admin/database/create', { name: 'new"db' });
    assert.equal(res.status, 200, res.text);
    assert.ok(sqlTexts().includes('CREATE DATABASE "new""db"'), JSON.stringify(sqlTexts()));
  });

  await t.test('read views work for a read-only profile but every change is refused', async () => {
    assert.equal((await connect(true)).status, 200);
    clearLog();
    const list = await call('GET', '/api/pg/admin/databases');
    assert.equal(list.status, 200, list.text);

    const writes = [
      ['/api/pg/admin/database/create', { name: 'blocked_db' }],
      ['/api/pg/admin/role/create', { name: 'blocked_role' }],
      ['/api/pg/admin/maintenance', { db: 'app', op: 'vacuum' }],
      ['/api/pg/admin/session/terminate', { pid: 77 }],
      ['/api/pg/admin/settings/set', { name: 'work_mem', value: '64MB' }],
      ['/api/pg/admin/extension', { db: 'app', action: 'create', name: 'pg_trgm' }],
      ['/api/pg/admin/statements/reset', { db: 'app' }],
    ];
    for (const [route, body] of writes) {
      const res = await call('POST', route, body);
      assert.equal(res.status, 403, `${route} should be refused: ${res.text}`);
    }
    const leaked = sqlTexts().filter(sql => /CREATE DATABASE|CREATE ROLE|VACUUM|pg_terminate_backend|ALTER SYSTEM|CREATE EXTENSION|pg_stat_statements_reset/.test(sql));
    assert.deepEqual(leaked, []);
    assert.equal((await connect(false)).status, 200);
  });

  await t.test('admin routes are mounted for the second PG slot and for added panels', async () => {
    assert.equal((await call('POST', '/api/pg2/connect', { host: 'pg2.test', user: 'tester' })).status, 200);
    clearLog();
    const analyze = await call('POST', '/api/pg2/admin/maintenance', { db: 'app', op: 'analyze', schema: 'public', table: 'orders' });
    assert.equal(analyze.status, 200, analyze.text);
    assert.ok(sqlTexts().includes('ANALYZE "public"."orders"'), JSON.stringify(sqlTexts()));

    assert.equal((await call('POST', '/api/conn/c99/connect', { type: 'pg', host: 'dyn.test', user: 'tester' })).status, 200);
    clearLog();
    const kill = await call('POST', '/api/conn/c99/admin/session/terminate', { pid: 77 });
    assert.equal(kill.status, 200, kill.text);
    const entry = sent().find(e => /pg_terminate_backend/.test(e.sql));
    assert.ok(entry, JSON.stringify(sent()));
    assert.deepEqual(entry.params, [77]);
  });

  await t.test('slow-query view reports a missing extension instead of failing', async () => {
    clearLog();
    const res = await call('GET', '/api/pg/admin/statements?db=app&order=reads');
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.available, false);
    assert.equal(res.body.reason, 'not-installed');
    assert.ok(sqlTexts().some(sql => /pg_extension/.test(sql)), JSON.stringify(sqlTexts()));
  });

  await t.test('resetting query statistics is a plain audited statement', async () => {
    clearLog();
    const res = await call('POST', '/api/pg/admin/statements/reset', { db: 'app' });
    assert.equal(res.status, 200, res.text);
    assert.ok(sqlTexts().includes('SELECT pg_stat_statements_reset()'), JSON.stringify(sqlTexts()));
  });

  await t.test('backup check reports a missing pg_dump', async () => {
    const res = await call('GET', '/api/pg/admin/backup/check');
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.ok, false);
    assert.match(res.body.error || '', /pg_dump/i);
  });

  await t.test('a missing pg_dump answers with an error instead of crashing', async () => {
    const res = await call('GET', '/api/pg/admin/backup?db=app');
    assert.equal(res.status, 500);
    assert.match(res.body?.error || '', /pg_dump/i);
    const alive = await call('GET', '/api/status');
    assert.equal(alive.status, 200);
  });
});
