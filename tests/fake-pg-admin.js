// Stand-in for the `pg` driver that records every SQL text the server sends, so
// route tests can assert on the exact statements (and their order) without a
// live PostgreSQL. Each call appends one JSON line { sql, params } to the file
// named by FAKE_PG_LOG.
const Module = require('node:module');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');

function record(sql, params) {
  const file = process.env.FAKE_PG_LOG;
  if (!file) return;
  fs.appendFileSync(file, JSON.stringify({ sql: String(sql), params: params || null }) + '\n');
}

const EMPTY = { fields: [], rows: [], rowCount: 0 };

// FAKE_PG_FIXTURE (a JSON file of [{ match: "regex", rows: [...] }]) answers
// matching statements with canned rows so the admin UI can be driven by hand.
let fixtureCache = null;
function answer(sql) {
  if (fixtureCache === null) {
    try { fixtureCache = process.env.FAKE_PG_FIXTURE ? JSON.parse(fs.readFileSync(process.env.FAKE_PG_FIXTURE, 'utf8')) : []; }
    catch { fixtureCache = []; }
  }
  const hit = fixtureCache.find(f => new RegExp(f.match, 'i').test(String(sql)));
  return hit ? { fields: [], rows: hit.rows, rowCount: hit.rows.length } : EMPTY;
}

class FakePgClient extends EventEmitter {
  constructor() { super(); this.processID = 4242; }
  async query(sql, params) { record(sql, params); return answer(sql); }
  release() {}
}

// Dedicated client (pg-tx.js runs unwrapped batches such as VACUUM on one).
class FakePgDedicatedClient extends FakePgClient {
  async connect() {}
  async end() {}
  getTransactionStatus() { return 'I'; }
}

class FakePgPool extends EventEmitter {
  constructor() { super(); this.totalCount = 0; this.idleCount = 0; this.waitingCount = 0; }
  async query(sql, params) { record(sql, params); return answer(sql); }
  async connect() { return new FakePgClient(); }
  async end() {}
}

const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'pg') return { Pool: FakePgPool, Client: FakePgDedicatedClient };
  return originalLoad.call(this, request, parent, isMain);
};
