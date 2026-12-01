// Stand-in for the `mssql` driver that records every SQL text the server sends,
// so route tests can assert on exact statements without a live SQL Server. Each
// call appends one JSON line { sql, params, db, timeout } to the file named by
// FAKE_MSSQL_LOG. FAKE_MSSQL_FAIL (a regex source) makes matching statements
// throw a "permission denied" style error. FAKE_MSSQL_FIXTURE (a JSON file of
// [{ match: "regex", rows: [...] }]) answers matching statements with canned rows
// so the admin UI can be driven by hand against realistic data.
const Module = require('node:module');
const fs = require('node:fs');

function record(entry) {
  const file = process.env.FAKE_MSSQL_LOG;
  if (file) fs.appendFileSync(file, JSON.stringify(entry) + '\n');
}

let fixtureCache = null;
function fixtures() {
  if (fixtureCache) return fixtureCache;
  try { fixtureCache = process.env.FAKE_MSSQL_FIXTURE ? JSON.parse(fs.readFileSync(process.env.FAKE_MSSQL_FIXTURE, 'utf8')) : []; }
  catch { fixtureCache = []; }
  return fixtureCache;
}

class FakeRequest {
  constructor(pool) { this.pool = pool; this.params = {}; }
  input(name, value) { this.params[name] = value; return this; }
  async run(text) {
    record({ sql: String(text), params: Object.keys(this.params).length ? this.params : null, db: this.pool.config.database || null, timeout: this.pool.config.requestTimeout || null });
    if (process.env.FAKE_MSSQL_FAIL && new RegExp(process.env.FAKE_MSSQL_FAIL, 'i').test(text)) {
      const e = new Error('The SELECT permission was denied on the object.');
      e.number = 229;
      throw e;
    }
    const hit = fixtures().find(f => new RegExp(f.match, 'i').test(text));
    return { recordset: hit ? hit.rows : [], rowsAffected: [0] };
  }
  query(text) { return this.run(text); }
  batch(text) { return this.run(text); }
  cancel() {}
}

class FakeConnectionPool {
  constructor(config) { this.config = config || {}; }
  async connect() { return this; }
  request() { return new FakeRequest(this); }
  async close() {}
}

const fake = {
  ConnectionPool: FakeConnectionPool,
  Request: FakeRequest,
  Transaction: class { async begin() {} async rollback() {} },
  NVarChar: 'NVarChar',
};

const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'mssql') return fake;
  return originalLoad.call(this, request, parent, isMain);
};
