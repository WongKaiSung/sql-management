const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers/spawn-server');

// Connection state is per browser session, so these requests must carry one
// session cookie throughout — they stand in for a single person's browser.
// Without the jar every request would land in a fresh session and the profile
// set up by /connect would not be the one /query runs against.
const cookies = new Map();

async function post(baseUrl, route, body) {
  const jar = [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  const response = await fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(jar ? { cookie: jar } : {}) },
    body: JSON.stringify(body),
  });
  for (const raw of response.headers.getSetCookie?.() || []) {
    const [pair] = raw.split(';');
    const eq = pair.indexOf('=');
    if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  const payload = await response.json();
  assert.equal(response.status, 200, `${route}: ${JSON.stringify(payload)}`);
  return payload;
}

test('all PostgreSQL query routes enable database read-only mode only for read-only profiles', { timeout: 60000 }, async t => {
  const server = await startServer({ preload: './tests/fake-pg-read-only.js' });
  t.after(() => server.stop());
  const baseUrl = server.baseUrl;

  const routes = [
    {
      name: 'fixed PG',
      connect: readOnly => post(baseUrl, '/api/pg/connect', { host: 'pg.test', user: 'tester', readOnly }),
      query: () => post(baseUrl, '/api/pg/query', { database: 'app', query: "SELECT nextval('order_id_seq')" }),
    },
    {
      name: 'PG2',
      connect: readOnly => post(baseUrl, '/api/pg2/connect', { host: 'pg2.test', user: 'tester', readOnly }),
      query: () => post(baseUrl, '/api/pg2/query', { database: 'app', query: "SELECT nextval('order_id_seq')" }),
    },
    {
      name: 'dynamic PG',
      connect: readOnly => post(baseUrl, '/api/conn/c99/connect', { type: 'pg', host: 'dynamic.test', user: 'tester', readOnly }),
      query: () => post(baseUrl, '/api/conn/c99/query', { database: 'app', query: "SELECT nextval('order_id_seq')" }),
    },
  ];

  for (const route of routes) {
    await route.connect(false);
    const writable = await route.query();
    assert.equal(writable.error, null, `${route.name} writable profile should use an ordinary transaction`);

    await route.connect(true);
    const readOnly = await route.query();
    assert.match(
      readOnly.error?.message || '',
      /nextval.*read-only transaction/i,
      `${route.name} should ask PostgreSQL to reject SELECT side effects`,
    );
  }
});
