'use strict';
// Held PostgreSQL transactions.
//
// A Run that ends with the backend inside a transaction (e.g. a lone BEGIN)
// keeps that transaction alive for the editor tab that ran it, so BEGIN, INSERT
// and ROLLBACK issued as separate Runs behave like one transaction.
//
// Held transactions live on dedicated pg.Client instances OUTSIDE the pool:
// a checked-out pool client would make pool.end() (database switch, reconnect)
// wait for the transaction to finish and would eat the pool's slots.
//
// State is kept on the conn record: conn.pgTx (Map txKey → held record) and
// conn.pgTxEnded (Map txKey → reason, recently dropped keys).

class TxConflict extends Error {
  constructor(message) {
    super(message);
    this.name = 'TxConflict';
    this.status = 409;
  }
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); });
  timer.unref?.();
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const { pgTemporalMeta, pgNeedsSessionZone } = require('./result-meta');

function createPgTx({ Client, connPgPool, pgNeedsAutocommit, auditLog, idleTimeoutMs = 15 * 60 * 1000, maxPerConn = 5 }) {
  const ENDED_KEEP = 50;
  const CLOSE_TIMEOUT_MS = 3000;

  const heldMap = conn => conn.pgTx || (conn.pgTx = new Map());
  const snapshot = rec => ({ open: true, database: rec.database, startedAt: rec.startedAt, lastUsedAt: rec.lastUsedAt });

  function remember(conn, key, reason) {
    const ended = conn.pgTxEnded || (conn.pgTxEnded = new Map());
    ended.delete(key);
    ended.set(key, reason);
    while (ended.size > ENDED_KEEP) ended.delete(ended.keys().next().value);
  }

  function audit(conn, rec, action, reason, extra) {
    auditLog({
      side: conn.id,
      host: conn.pgConfig?.host || null,
      user: conn.pgConfig?.user || null,
      readOnly: conn.readOnly,
      db: rec.database,
      query: action.toUpperCase(),
      status: 'ok',
      tx: action,
      reason,
      durationMs: 0,
      ...extra,
    });
  }

  // Removes the record synchronously so nothing else can pick it up.
  function detach(conn, key, rec, reason) {
    if (conn.pgTx?.get(key) !== rec) return false;
    conn.pgTx.delete(key);
    clearTimeout(rec.timer);
    remember(conn, key, reason);
    return true;
  }

  async function closeClient(client, { rollback }) {
    if (rollback) {
      try { await withTimeout(client.query('ROLLBACK'), CLOSE_TIMEOUT_MS); } catch {}
    }
    try { await withTimeout(Promise.resolve(client.end()), CLOSE_TIMEOUT_MS); } catch {}
  }

  function armIdleTimer(conn, key, rec) {
    clearTimeout(rec.timer);
    rec.timer = setTimeout(() => {
      end(conn, key, 'rollback', 'idle').catch(() => {});
    }, idleTimeoutMs);
    rec.timer.unref?.();
  }

  async function drop(conn, key, rec, reason, { lost = false } = {}) {
    if (!detach(conn, key, rec, reason)) return false;
    audit(conn, rec, 'rollback', reason);
    // A statement may still be running on a busy client; ending it destroys the
    // socket, and the server rolls the transaction back when it notices.
    await closeClient(rec.client, { rollback: !lost && !rec.busy });
    return true;
  }

  function onClientError(conn, client, err) {
    const held = conn.pgTx;
    if (held) {
      for (const [key, rec] of held) {
        if (rec.client !== client) continue;
        console.error('[pg tx] held connection error:', err && err.message);
        drop(conn, key, rec, 'connection lost', { lost: true }).catch(() => {});
        return;
      }
    }
    console.error('[pg tx] connection error:', err && err.message);
  }

  async function openClient(conn, database) {
    if (!conn.pgConfig || !conn.pgConfig.host) {
      throw new Error(conn.id === 'pg2'
        ? 'PostgreSQL slot 2 not connected. Click ⚙ to configure.'
        : 'Connection not configured.');
    }
    const client = new Client({ ...conn.pgConfig, database, application_name: 'sqlconnect-tx' });
    // Without a listener a dead backend would be an unhandled 'error' event
    // that takes the whole process down.
    client.on('error', err => onClientError(conn, client, err));
    try {
      await client.connect();
    } catch (e) {
      try { await withTimeout(Promise.resolve(client.end()), CLOSE_TIMEOUT_MS); } catch {}
      throw e;
    }
    return client;
  }

  async function runStatements(client, statements, results) {
    for (const stmt of statements) {
      const sT = Date.now();
      const r = await client.query(stmt);
      const durationMs = Date.now() - sT;
      // timestamptz / timetz values are shown in the session time zone, so ask
      // for it (only when the result has such a column).
      let sessionZone;
      if (pgNeedsSessionZone(r.fields)) {
        try { sessionZone = (await client.query("SELECT current_setting('TimeZone') AS tz")).rows[0].tz; } catch {}
      }
      const temporal = pgTemporalMeta(r.fields, sessionZone);
      results.push({
        statement: stmt,
        columns: r.fields ? r.fields.map(f => f.name) : [],
        rows: r.rows || [],
        rowsAffected: r.rowCount ?? 0,
        durationMs,
        ...(temporal ? { temporal } : {}),
      });
    }
  }

  // Pool path: unchanged behaviour — one pooled connection, BEGIN … COMMIT.
  async function runPool(conn, database, statements) {
    const results = [];
    let client;
    let txOpen = false;
    let error = null;
    try {
      const pool = await connPgPool(conn, database);
      client = await pool.connect();
      conn.pgCurrentPid = client.processID;
      await client.query(conn.readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
      txOpen = true;
      await runStatements(client, statements, results);
      await client.query('COMMIT');
      txOpen = false;
    } catch (e) {
      error = e;
      if (txOpen && client) { try { await client.query('ROLLBACK'); } catch {} }
    } finally {
      conn.pgCurrentPid = null;
      if (client) client.release();
    }
    return { results, error, tx: { open: false } };
  }

  // Dedicated-client path: statements run unwrapped; a transaction the batch
  // leaves open is held for txKey.
  async function runDedicated(conn, { database, statements, txKey }, rec) {
    const results = [];
    let client = rec ? rec.client : null;
    let error = null;
    if (rec) { rec.busy = true; clearTimeout(rec.timer); }
    try {
      if (!client) client = await openClient(conn, database);
      conn.pgCurrentPid = client.processID;
      await runStatements(client, statements, results);
    } catch (e) {
      error = e;
    }
    conn.pgCurrentPid = null;

    // The connection died while the batch ran; the error listener already
    // released the record.
    if (rec && conn.pgTx?.get(txKey) !== rec) {
      return { results, error, tx: { open: false, reason: conn.pgTxEnded?.get(txKey) || 'connection lost' } };
    }
    if (!client) return { results, error, tx: { open: false } };

    const status = client.getTransactionStatus ? client.getTransactionStatus() : 'I';

    if (error) {
      if (status !== 'I') {
        if (rec) { detach(conn, txKey, rec, 'error'); audit(conn, rec, 'rollback', 'error'); }
        await closeClient(client, { rollback: true });
        return { results, error, tx: { open: false, reason: 'error' } };
      }
      if (rec) detach(conn, txKey, rec, 'ended');
      await closeClient(client, { rollback: false });
      return { results, error, tx: { open: false } };
    }

    if (status === 'T') {
      if (txKey) {
        if (rec) {
          rec.busy = false;
          rec.lastUsedAt = Date.now();
          armIdleTimer(conn, txKey, rec);
          return { results, error: null, tx: snapshot(rec) };
        }
        if (heldMap(conn).size >= maxPerConn) {
          await closeClient(client, { rollback: true });
          return {
            results,
            error: new Error(`Too many open transactions on this connection (max ${maxPerConn}). Commit or roll back one first.`),
            tx: { open: false },
          };
        }
        const now = Date.now();
        const fresh = { client, database, startedAt: now, lastUsedAt: now, busy: false, timer: null };
        heldMap(conn).set(txKey, fresh);
        conn.pgTxEnded?.delete(txKey);
        armIdleTimer(conn, txKey, fresh);
        return { results, error: null, tx: snapshot(fresh) };
      }
      // No tab to hold it for: behave as before and commit what the batch left open.
      try {
        await client.query('COMMIT');
      } catch (e) {
        await closeClient(client, { rollback: true });
        return { results, error: e, tx: { open: false } };
      }
    }

    // Backend is idle (or was just committed): the transaction, if any, is over.
    if (rec) detach(conn, txKey, rec, 'ended');
    await closeClient(client, { rollback: false });
    return { results, error: null, tx: { open: false } };
  }

  async function runBatch(conn, { database, statements, txKey, expectTx }) {
    const rec = txKey ? conn.pgTx?.get(txKey) : null;
    if (rec) {
      if (rec.busy) throw new TxConflict('A statement is already running in this tab\'s transaction. Wait for it or cancel it.');
      if (rec.database !== database) {
        throw new TxConflict(`This tab has an open transaction on database "${rec.database}". Commit or roll back before running against "${database}".`);
      }
    } else if (expectTx) {
      const reason = (txKey && conn.pgTxEnded?.get(txKey)) || 'it is no longer open on the server';
      throw new TxConflict(`The open transaction for this tab was rolled back (${reason}). Nothing was run.`);
    }
    if (rec || (!conn.readOnly && pgNeedsAutocommit(statements))) {
      return runDedicated(conn, { database, statements, txKey }, rec);
    }
    return runPool(conn, database, statements);
  }

  async function end(conn, txKey, action, reason, meta = {}) {
    const rec = conn.pgTx?.get(txKey);
    if (!rec) return { ok: false, status: 404, error: 'No open transaction for this tab.' };
    if (rec.busy) {
      return { ok: false, status: 409, error: 'A statement is still running in this transaction. Wait for it or cancel it first.' };
    }
    detach(conn, txKey, rec, reason || action);
    let error = null;
    try {
      await rec.client.query(action === 'commit' ? 'COMMIT' : 'ROLLBACK');
    } catch (e) {
      error = e;
    }
    // A failed COMMIT leaves nothing to keep; the backend has rolled back.
    await closeClient(rec.client, { rollback: !!error });
    if (error) {
      audit(conn, rec, action, reason, { status: 'error', error: error.message, ...meta });
      return { ok: false, status: 200, error: error.message, code: error.code || null };
    }
    audit(conn, rec, action, reason, meta);
    return { ok: true };
  }

  async function dropAll(conn, reason) {
    if (!conn.pgTx || conn.pgTx.size === 0) return;
    await Promise.all([...conn.pgTx.entries()].map(([key, rec]) => drop(conn, key, rec, reason)));
  }

  async function dropPage(conns, pageId, reason) {
    const prefix = `${pageId}:`;
    const jobs = [];
    for (const conn of conns) {
      if (!conn.pgTx) continue;
      for (const [key, rec] of conn.pgTx) {
        if (key.startsWith(prefix)) jobs.push(drop(conn, key, rec, reason));
      }
    }
    const done = await Promise.all(jobs);
    return done.filter(Boolean).length;
  }

  function list(conns, pageId) {
    const prefix = `${pageId}:`;
    const out = [];
    for (const conn of conns) {
      if (!conn.pgTx) continue;
      for (const [txKey, rec] of conn.pgTx) {
        if (txKey.startsWith(prefix)) {
          out.push({ txKey, connId: conn.id, database: rec.database, startedAt: rec.startedAt, lastUsedAt: rec.lastUsedAt });
        }
      }
    }
    return out;
  }

  function peek(conn, txKey) {
    const rec = txKey ? conn.pgTx?.get(txKey) : null;
    return rec ? snapshot(rec) : { open: false };
  }

  return { runBatch, end, dropAll, dropPage, list, peek };
}

module.exports = { createPgTx, TxConflict };
