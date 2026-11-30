// In-memory stand-in for node-postgres that models just enough transaction
// semantics to test held transactions: one shared "committed" counter,
// per-client pending inserts, transaction status, and a few marker statements.
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const store = { committed: 0, nextPid: 5000, dedicated: new Set() };

class FakeClient extends EventEmitter {
  constructor(kind) {
    super();
    this.kind = kind;            // 'pool' | 'dedicated'
    this.processID = ++store.nextPid;
    this.status = 'I';
    this.pending = 0;
    this.failCommit = false;
    this.dead = false;
  }

  async connect() { if (this.kind === 'dedicated') store.dedicated.add(this); }

  async end() { store.dedicated.delete(this); this.dead = true; }

  release() {}

  getTransactionStatus() { return this.status; }

  kill() {
    this.dead = true;
    store.dedicated.delete(this);
    this.emit('error', new Error('terminating connection due to administrator command'));
  }

  fail(message) {
    if (this.status === 'T') this.status = 'E';
    const error = new Error(message);
    error.code = 'XX000';
    throw error;
  }

  async query(sql) {
    if (this.dead) throw new Error('Connection terminated');
    const text = String(sql).trim();
    if (/^(ROLLBACK|ABORT)\b/i.test(text)) {
      this.pending = 0; this.failCommit = false; this.status = 'I';
      return { fields: [], rows: [], rowCount: null };
    }
    if (this.status === 'E') this.fail('current transaction is aborted, commands ignored until end of transaction block');
    if (/^(BEGIN|START\s+TRANSACTION)\b/i.test(text)) {
      this.status = 'T';
      return { fields: [], rows: [], rowCount: null };
    }
    if (/^(COMMIT|END)\b/i.test(text)) {
      const discard = this.failCommit;
      const pending = this.pending;
      this.pending = 0; this.failCommit = false; this.status = 'I';
      if (discard) this.fail('deferred constraint violated at commit');
      store.committed += pending;
      return { fields: [], rows: [], rowCount: null };
    }
    if (text.includes('FAIL_ME')) this.fail('boom');
    if (/^SELECT __kill_tx\(\)/i.test(text)) {
      for (const other of [...store.dedicated]) if (other.status === 'T') other.kill();
      return { fields: [], rows: [], rowCount: 1 };
    }
    if (/^SELECT pg_cancel_backend/i.test(text)) {
      return { fields: [{ name: 'pg_cancel_backend' }], rows: [{ pg_cancel_backend: true }], rowCount: 1 };
    }
    if (/^INSERT\b/i.test(text)) {
      if (text.includes('FAIL_ON_COMMIT')) this.failCommit = true;
      if (this.status === 'T') this.pending++; else store.committed++;
      return { fields: [], rows: [], rowCount: 1 };
    }
    if (/^SELECT COUNT\b/i.test(text)) {
      return { fields: [{ name: 'n' }], rows: [{ n: store.committed + this.pending }], rowCount: 1 };
    }
    return { fields: [], rows: [], rowCount: 0 };
  }
}

// Like pg-pool: end() resolves only after every client handed out by connect()
// has been released, so a held pool client would stall a database switch.
class FakePgPool extends EventEmitter {
  constructor(config) {
    super();
    this.config = config;
    this.totalCount = 0;
    this.idleCount = 0;
    this.waitingCount = 0;
    this.outstanding = new Set();
    this.waiters = [];
  }

  async connect() {
    const client = new FakeClient('pool');
    client.on('error', () => {});
    this.outstanding.add(client);
    client.release = () => {
      this.outstanding.delete(client);
      if (this.outstanding.size === 0) this.waiters.splice(0).forEach(resolve => resolve());
    };
    return client;
  }

  async query(sql) {
    const client = new FakeClient('pool');
    return client.query(sql);
  }

  async end() {
    if (this.outstanding.size === 0) return;
    await new Promise(resolve => this.waiters.push(resolve));
  }
}

const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'pg') return { Pool: FakePgPool, Client: class extends FakeClient { constructor() { super('dedicated'); } } };
  return originalLoad.call(this, request, parent, isMain);
};
