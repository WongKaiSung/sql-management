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

test('SQL Server admin routes', { timeout: 60000 }, async t => {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mssql-admin-test-'));
  const logFile = path.join(logDir, 'sql.log');
  const port = await getFreePort();
  const child = spawn(process.execPath, ['-r', './tests/fake-mssql.js', 'server.js'], {
    cwd: root,
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), FAKE_MSSQL_LOG: logFile, MAINTENANCE_TIMEOUT_MS: '123456', FAKE_MSSQL_FAIL: 'dm_os_sys_info' },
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
  const connect = readOnly => call('POST', '/api/mssql/connect', { server: 'ms.test', user: 'tester', password: 'x', readOnly });

  await t.test('views answer for a connected profile', async () => {
    assert.equal((await connect(false)).status, 200);
    for (const route of ['overview', 'databases', 'sessions', 'queries?order=reads', 'waits', 'missing-indexes', 'backups', 'jobs']) {
      const res = await call('GET', `/api/mssql/sqlserver-admin/${route}`);
      assert.equal(res.status, 200, `${route}: ${res.text}`);
    }
  });

  await t.test('indexes need a database and run inside it', async () => {
    assert.equal((await call('GET', '/api/mssql/sqlserver-admin/indexes')).status, 400);
    clearLog();
    const res = await call('GET', '/api/mssql/sqlserver-admin/indexes?db=Sales&fragmentation=0');
    assert.equal(res.status, 200, res.text);
    const entry = sent().find(e => /sys\.indexes/.test(e.sql));
    assert.ok(entry, JSON.stringify(sent()));
    assert.equal(entry.db, 'Sales');
    assert.doesNotMatch(entry.sql, /dm_db_index_physical_stats/);
  });

  await t.test('backups filter travels as a bind parameter', async () => {
    clearLog();
    await call('GET', '/api/mssql/sqlserver-admin/backups?db=Sales');
    const entry = sent().find(e => /backupset/.test(e.sql));
    assert.deepEqual(entry.params, { db: 'Sales' });
  });

  await t.test('kill sends a validated KILL and rejects anything else', async () => {
    clearLog();
    const ok = await call('POST', '/api/mssql/sqlserver-admin/session/kill', { sessionId: 57 });
    assert.equal(ok.status, 200, ok.text);
    assert.ok(sqlTexts().includes('KILL 57'), JSON.stringify(sqlTexts()));
    clearLog();
    const bad = await call('POST', '/api/mssql/sqlserver-admin/session/kill', { sessionId: '57; SHUTDOWN' });
    assert.equal(bad.status, 400);
    assert.deepEqual(sqlTexts(), []);
  });

  await t.test('index maintenance runs in the target database with the long timeout', async () => {
    clearLog();
    const res = await call('POST', '/api/mssql/sqlserver-admin/index/maintain', { db: 'Sales', schema: 'dbo', table: 'Orders', index: 'IX_Date', action: 'rebuild', online: true });
    assert.equal(res.status, 200, res.text);
    const entry = sent().find(e => /ALTER INDEX/.test(e.sql));
    assert.equal(entry.sql, 'ALTER INDEX [IX_Date] ON [dbo].[Orders] REBUILD WITH (ONLINE = ON)');
    assert.equal(entry.db, 'Sales');
    assert.equal(entry.timeout, 123456);
  });

  await t.test('update statistics', async () => {
    clearLog();
    const res = await call('POST', '/api/mssql/sqlserver-admin/stats/update', { db: 'Sales', schema: 'dbo', table: 'Orders', fullscan: true });
    assert.equal(res.status, 200, res.text);
    assert.ok(sqlTexts().includes('UPDATE STATISTICS [dbo].[Orders] WITH FULLSCAN'), JSON.stringify(sqlTexts()));
  });

  await t.test('job names are bind parameters, never SQL text', async () => {
    clearLog();
    const res = await call('POST', '/api/mssql/sqlserver-admin/job/start', { name: "Nightly'; DROP TABLE x;--" });
    assert.equal(res.status, 200, res.text);
    const entry = sent().find(e => /sp_start_job/.test(e.sql));
    assert.equal(entry.sql, 'EXEC msdb.dbo.sp_start_job @job_name = @name');
    assert.deepEqual(entry.params, { name: "Nightly'; DROP TABLE x;--" });
    assert.equal((await call('POST', '/api/mssql/sqlserver-admin/job/stop', {})).status, 400);
  });

  await t.test('read views still work for a read-only profile but every change is refused', async () => {
    assert.equal((await connect(true)).status, 200);
    clearLog();
    assert.equal((await call('GET', '/api/mssql/sqlserver-admin/sessions')).status, 200);
    const writes = [
      ['session/kill', { sessionId: 57 }],
      ['index/maintain', { db: 'Sales', schema: 'dbo', table: 'Orders', action: 'rebuild' }],
      ['stats/update', { db: 'Sales' }],
      ['job/start', { name: 'Nightly' }],
      ['job/stop', { name: 'Nightly' }],
    ];
    for (const [route, body] of writes) {
      const res = await call('POST', `/api/mssql/sqlserver-admin/${route}`, body);
      assert.equal(res.status, 403, `${route} should be refused: ${res.text}`);
    }
    assert.deepEqual(sqlTexts().filter(sql => /KILL|ALTER INDEX|UPDATE STATISTICS|sp_updatestats|sp_start_job|sp_stop_job/.test(sql)), []);
    assert.equal((await connect(false)).status, 200);
  });

  await t.test('one DMV the login cannot read does not take the dashboard down', async () => {
    const res = await call('GET', '/api/mssql/sqlserver-admin/overview');
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.sys, null);
    assert.ok(res.body.notes.some(n => /permission/i.test(n)), JSON.stringify(res.body.notes));
  });

  await t.test('an unconfigured second slot is refused', async () => {
    const res = await call('GET', '/api/mssql2/sqlserver-admin/sessions');
    assert.equal(res.status, 400);
    assert.match(res.body.error, /not configured/);
  });

  await t.test('routes are mounted for the second slot and for added panels', async () => {
    assert.equal((await call('POST', '/api/mssql2/connect', { server: 'ms2.test', user: 'tester' })).status, 200);
    clearLog();
    assert.equal((await call('POST', '/api/mssql2/sqlserver-admin/session/kill', { sessionId: 60 })).status, 200);
    assert.ok(sqlTexts().includes('KILL 60'));

    assert.equal((await call('POST', '/api/conn/c7/connect', { type: 'mssql', server: 'dyn.test', user: 'tester' })).status, 200);
    clearLog();
    assert.equal((await call('POST', '/api/conn/c7/sqlserver-admin/session/kill', { sessionId: 61 })).status, 200);
    assert.ok(sqlTexts().includes('KILL 61'));

  });
});
