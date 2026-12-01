const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const BASES = ['/api/pg', '/api/pg2', '/api/conn/c1'];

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
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited before readiness (${child.exitCode})`);
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {}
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

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// One server per call, with its own cookie jar standing in for one browser
// session (connection state is per session, so every request must carry it).
async function startServer(t, env = {}) {
  const port = await getFreePort();
  const child = spawn(process.execPath, ['-r', './tests/fake-pg-tx.js', 'server.js'], {
    cwd: root,
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), ...env },
    stdio: 'ignore',
  });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    if (await waitForExit(child, 1000)) return;
    child.kill('SIGKILL');
    await waitForExit(child, 1000);
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  await waitForReady(`${baseUrl}/api/status`, child);

  const cookies = new Map();
  async function call(method, route, body) {
    const jar = [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    const response = await fetch(`${baseUrl}${route}`, {
      method,
      headers: { 'content-type': 'application/json', ...(jar ? { cookie: jar } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const raw of response.headers.getSetCookie?.() || []) {
      const [pair] = raw.split(';');
      const eq = pair.indexOf('=');
      if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    return { status: response.status, body: await response.json() };
  }
  const post = (route, body) => call('POST', route, body);
  const get = route => call('GET', route);

  async function connect(base, readOnly = false) {
    const body = base === '/api/conn/c1'
      ? { type: 'pg', host: 'c1.test', user: 'tester', readOnly }
      : { host: `${base.slice(5)}.test`, user: 'tester', readOnly };
    const r = await post(`${base}/connect`, body);
    assert.equal(r.status, 200, `${base}/connect: ${JSON.stringify(r.body)}`);
  }

  let pageCounter = 0;
  const newPage = () => `P${++pageCounter}x${Date.now().toString(36)}`;
  const run = (base, txKey, query, extra = {}) =>
    post(`${base}/query`, { query, database: 'db1', ...(txKey ? { txKey } : {}), ...extra });
  async function count(base, txKey) {
    const r = await run(base, txKey, 'SELECT COUNT(*) AS n FROM t');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.error, null, JSON.stringify(r.body));
    return Number(r.body.results[0].rows[0].n);
  }
  const list = async pageId => (await get(`/api/tx?pageId=${pageId}`)).body.transactions;
  const release = pageId => post('/api/tx/release', { pageId });

  return { post, get, connect, newPage, run, count, list, release };
}

// Runs fn once per route family with a fresh page id; always releases what it opened.
function eachBase(name, options, fn) {
  if (typeof options === 'function') { fn = options; options = {}; }
  test(name, { timeout: 30000 }, async t => {
    const srv = await startServer(t, options.env);
    for (const base of BASES) await srv.connect(base);
    for (const base of BASES) {
      const pageId = srv.newPage();
      try {
        await fn({ ...srv, base, pageId, key: tab => `${pageId}:pg:${tab}` }, t);
      } catch (error) {
        error.message = `[${base}] ${error.message}`;
        throw error;
      } finally {
        await srv.release(pageId);
      }
    }
  });
}

eachBase('BEGIN / INSERT / ROLLBACK as separate runs undoes the insert', async s => {
  const n0 = await s.count(s.base, s.key(9));
  const begin = await s.run(s.base, s.key(1), 'BEGIN');
  assert.equal(begin.body.tx.open, true);
  const insert = await s.run(s.base, s.key(1), "INSERT INTO t VALUES (1)");
  assert.equal(insert.body.tx.open, true);
  const rollback = await s.run(s.base, s.key(1), 'ROLLBACK');
  assert.equal(rollback.body.tx.open, false);
  assert.equal(await s.count(s.base, s.key(9)), n0);
});

eachBase('BEGIN / INSERT / COMMIT as separate runs keeps the insert', async s => {
  const n0 = await s.count(s.base, s.key(9));
  await s.run(s.base, s.key(1), 'BEGIN');
  await s.run(s.base, s.key(1), 'INSERT INTO t VALUES (1)');
  const commit = await s.run(s.base, s.key(1), 'COMMIT');
  assert.equal(commit.body.tx.open, false);
  assert.equal(await s.count(s.base, s.key(9)), n0 + 1);
});

eachBase('uncommitted rows are visible only to the holding tab', async s => {
  const n0 = await s.count(s.base, s.key(9));
  await s.run(s.base, s.key(1), 'BEGIN');
  await s.run(s.base, s.key(1), 'INSERT INTO t VALUES (1)');
  assert.equal(await s.count(s.base, s.key(1)), n0 + 1);
  assert.equal(await s.count(s.base, s.key(2)), n0);
  await s.run(s.base, s.key(1), 'ROLLBACK');
});

eachBase('tx endpoint commits and rolls back a held transaction', async s => {
  const n0 = await s.count(s.base, s.key(9));
  await s.run(s.base, s.key(1), 'BEGIN');
  await s.run(s.base, s.key(1), 'INSERT INTO t VALUES (1)');
  const committed = await s.post(`${s.base}/tx`, { txKey: s.key(1), action: 'commit' });
  assert.equal(committed.status, 200);
  assert.equal(committed.body.ok, true);
  assert.equal(await s.count(s.base, s.key(9)), n0 + 1);
  const again = await s.post(`${s.base}/tx`, { txKey: s.key(1), action: 'commit' });
  assert.equal(again.status, 404);

  await s.run(s.base, s.key(1), 'BEGIN');
  await s.run(s.base, s.key(1), 'INSERT INTO t VALUES (2)');
  const rolledBack = await s.post(`${s.base}/tx`, { txKey: s.key(1), action: 'rollback' });
  assert.equal(rolledBack.body.ok, true);
  assert.equal(await s.count(s.base, s.key(9)), n0 + 1);
  assert.equal((await s.list(s.pageId)).length, 0);
});

eachBase('an error inside a held transaction rolls it all back', async s => {
  const n0 = await s.count(s.base, s.key(9));
  await s.run(s.base, s.key(1), 'BEGIN');
  await s.run(s.base, s.key(1), 'INSERT INTO t VALUES (1)');
  const failed = await s.run(s.base, s.key(1), 'SELECT FAIL_ME');
  assert.ok(failed.body.error, 'error is reported');
  assert.equal(failed.body.tx.open, false);
  assert.equal(failed.body.tx.reason, 'error');
  assert.equal(await s.count(s.base, s.key(9)), n0);
  assert.equal((await s.list(s.pageId)).length, 0);
});

eachBase('a held transaction refuses another database', async s => {
  await s.run(s.base, s.key(1), 'BEGIN');
  const other = await s.run(s.base, s.key(1), 'SELECT 1', { database: 'db2' });
  assert.equal(other.status, 409);
  assert.match(other.body.error, /db1/);
  assert.equal(other.body.tx.open, true);
});

eachBase('expectTx with no held transaction runs nothing', async s => {
  const n0 = await s.count(s.base, s.key(9));
  const r = await s.run(s.base, s.key(1), 'INSERT INTO t VALUES (1)', { expectTx: true });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /rolled back/);
  assert.match(r.body.error, /Nothing was run/);
  assert.equal(await s.count(s.base, s.key(9)), n0);
});

eachBase('without txKey a batch that leaves a transaction open still commits', async s => {
  const n0 = await s.count(s.base, s.key(9));
  const r = await s.run(s.base, null, 'BEGIN; INSERT INTO t VALUES (1)');
  assert.equal(r.body.error, null);
  assert.equal(r.body.tx.open, false);
  assert.equal(await s.count(s.base, s.key(9)), n0 + 1);
});

eachBase('the sixth open transaction on one connection is refused', async s => {
  for (let tab = 1; tab <= 5; tab++) {
    const r = await s.run(s.base, s.key(tab), 'BEGIN');
    assert.equal(r.body.tx.open, true, `tab ${tab}`);
  }
  const sixth = await s.run(s.base, s.key(6), 'BEGIN');
  assert.match(sixth.body.error.message, /max 5/);
  assert.equal(sixth.body.tx.open, false);
  assert.equal((await s.list(s.pageId)).length, 5);
});

eachBase('same tab id from two pages holds two transactions', async s => {
  const pageA = `${s.pageId}A`;
  const pageB = `${s.pageId}B`;
  try {
    assert.equal((await s.run(s.base, `${pageA}:pg:1`, 'BEGIN')).body.tx.open, true);
    assert.equal((await s.run(s.base, `${pageB}:pg:1`, 'BEGIN')).body.tx.open, true);
    const listed = await s.list(pageA);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].txKey, `${pageA}:pg:1`);
  } finally {
    await s.release(pageA);
    await s.release(pageB);
  }
});

eachBase('release rolls back every transaction of a page', async s => {
  const n0 = await s.count(s.base, s.key(9));
  for (const tab of [1, 2]) {
    await s.run(s.base, s.key(tab), 'BEGIN');
    await s.run(s.base, s.key(tab), 'INSERT INTO t VALUES (1)');
  }
  const other = `${s.pageId}other`;
  await s.run(s.base, `${other}:pg:1`, 'BEGIN');
  const released = await s.release(s.pageId);
  assert.equal(released.body.ok, true);
  assert.equal(released.body.rolledBack, 2);
  assert.equal((await s.list(s.pageId)).length, 0);
  assert.equal((await s.list(other)).length, 1);
  assert.equal(await s.count(s.base, s.key(9)), n0);
  await s.release(other);
});

eachBase('idle transactions roll back after TX_IDLE_TIMEOUT_MS', { env: { TX_IDLE_TIMEOUT_MS: '400' } }, async s => {
  const n0 = await s.count(s.base, s.key(9));
  await s.run(s.base, s.key(1), 'BEGIN');
  await s.run(s.base, s.key(1), 'INSERT INTO t VALUES (1)');
  assert.equal((await s.list(s.pageId)).length, 1);
  await sleep(900);
  assert.equal((await s.list(s.pageId)).length, 0);
  assert.equal(await s.count(s.base, s.key(9)), n0);
  const next = await s.run(s.base, s.key(1), 'SELECT 1', { expectTx: true });
  assert.equal(next.status, 409);
  assert.match(next.body.error, /idle/);
});

eachBase('disconnect and reconnect drop held transactions', async s => {
  await s.run(s.base, s.key(1), 'BEGIN');
  assert.equal((await s.list(s.pageId)).length, 1);
  assert.equal((await s.post(`${s.base}/disconnect`, {})).status, 200);
  assert.equal((await s.list(s.pageId)).length, 0);
  await s.connect(s.base);
  await s.run(s.base, s.key(1), 'BEGIN');
  assert.equal((await s.list(s.pageId)).length, 1);
  await s.connect(s.base);
  assert.equal((await s.list(s.pageId)).length, 0);
});

eachBase('a backend killed while idle in transaction does not crash the server', async s => {
  await s.run(s.base, s.key(1), 'BEGIN');
  await s.run(s.base, null, 'SELECT __kill_tx()');
  const deadline = Date.now() + 1500;
  while ((await s.list(s.pageId)).length && Date.now() < deadline) await sleep(25);
  assert.equal((await s.list(s.pageId)).length, 0);
  assert.equal((await s.get('/api/status')).status, 200);
  const next = await s.run(s.base, s.key(1), 'SELECT 1', { expectTx: true });
  assert.equal(next.status, 409);
  assert.match(next.body.error, /connection lost/);
});

eachBase('a failing COMMIT via the tx endpoint releases the transaction', async s => {
  const n0 = await s.count(s.base, s.key(9));
  await s.run(s.base, s.key(1), 'BEGIN');
  await s.run(s.base, s.key(1), "INSERT INTO t VALUES ('FAIL_ON_COMMIT')");
  const commit = await s.post(`${s.base}/tx`, { txKey: s.key(1), action: 'commit' });
  assert.equal(commit.body.ok, false);
  assert.match(commit.body.error, /deferred constraint/);
  assert.equal((await s.list(s.pageId)).length, 0);
  assert.equal(await s.count(s.base, s.key(9)), n0);
});

eachBase('switching the panel database does not wait for a held transaction', async s => {
  await s.run(s.base, s.key(1), 'BEGIN');
  assert.equal((await s.run(s.base, s.key(2), 'SELECT 1')).status, 200);
  const started = Date.now();
  const other = await s.run(s.base, s.key(2), 'SELECT 1', { database: 'db2' });
  assert.equal(other.status, 200);
  assert.equal(other.body.error, null);
  assert.ok(Date.now() - started < 2000, 'database switch should not wait on the held client');
  assert.equal((await s.list(s.pageId)).length, 1);
});

test('read-only profiles still reject BEGIN', { timeout: 30000 }, async t => {
  const srv = await startServer(t);
  for (const base of BASES) {
    await srv.connect(base, true);
    const r = await srv.run(base, `${srv.newPage()}:pg:1`, 'BEGIN');
    assert.equal(r.status, 403, base);
  }
});
