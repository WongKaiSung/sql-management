// PostgreSQL administration: SQL builders plus the /admin API mounted under
// every PostgreSQL connection (/api/pg/admin, /api/pg2/admin,
// /api/conn/:id/admin).
//
// Safety model, same as the query routes:
//   - Every POST under /admin is a change. A read-only profile gets the GET
//     views and a 403 for every POST — enforced here, server-side.
//   - Names and values never reach SQL unquoted: pgIdent / pgLiteral build
//     every statement, and pids go in as bind parameters.
//   - Every change is written to the audit log, with passwords masked.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const express = require('express');

const MAINTENANCE_TIMEOUT_MS = parseInt(process.env.MAINTENANCE_TIMEOUT_MS) || 30 * 60 * 1000;

function badRequest(message) {
  const e = new Error(message);
  e.status = 400;
  return e;
}

function pgIdent(name) {
  const s = String(name ?? '');
  if (!s) throw badRequest('Name required');
  if (s.includes('\0')) throw badRequest('Name contains a NUL character');
  return '"' + s.replace(/"/g, '""') + '"';
}

function pgLiteral(value) {
  const s = String(value ?? '');
  if (s.includes('\0')) throw badRequest('Value contains a NUL character');
  return "'" + s.replace(/'/g, "''") + "'";
}

function qualified(schema, name) {
  return `${pgIdent(schema)}.${pgIdent(name)}`;
}

// ── Statements PostgreSQL refuses inside a transaction block ────────────────
// The editor normally wraps a batch in BEGIN … COMMIT. These statements fail
// there ("cannot run inside a transaction block"), and a batch that manages its
// own transaction (BEGIN/COMMIT) should not be nested inside ours either.
function stripLeadingComments(sql) {
  let s = String(sql || '');
  for (;;) {
    s = s.replace(/^\s+/, '');
    if (s.startsWith('--')) { const nl = s.indexOf('\n'); s = nl < 0 ? '' : s.slice(nl + 1); continue; }
    if (s.startsWith('/*')) { const end = s.indexOf('*/'); s = end < 0 ? '' : s.slice(end + 2); continue; }
    return s;
  }
}

const AUTOCOMMIT_PATTERNS = [
  /^VACUUM\b/i,
  /^(CREATE|DROP)\s+DATABASE\b/i,
  /^(CREATE|DROP)\s+TABLESPACE\b/i,
  /^CREATE\s+(UNIQUE\s+)?INDEX\s+CONCURRENTLY\b/i,
  /^DROP\s+INDEX\s+CONCURRENTLY\b/i,
  /^REINDEX\b[^;]*\bCONCURRENTLY\b/i,
  /^REINDEX\s+(\([^)]*\)\s*)?(DATABASE|SYSTEM)\b/i,
  /^ALTER\s+SYSTEM\b/i,
  /^(CREATE|ALTER|DROP)\s+SUBSCRIPTION\b/i,
  /^CLUSTER\s*$/i,
  /^(BEGIN|START\s+TRANSACTION|COMMIT|END|ROLLBACK|ABORT)\b/i,
];

function pgNeedsAutocommit(statements) {
  const heads = (statements || []).map(stripLeadingComments);
  // A lone CALL may run a procedure that COMMITs internally, which PostgreSQL
  // only allows outside a transaction block. Alongside other statements it
  // keeps the batch atomic instead.
  if (heads.length === 1 && /^CALL\b/i.test(heads[0])) return true;
  return heads.some(head => AUTOCOMMIT_PATTERNS.some(re => re.test(head)));
}

// ── SQL builders ─────────────────────────────────────────────────────────────
function buildCreateDatabaseSql({ name, owner, template, encoding } = {}) {
  let sql = `CREATE DATABASE ${pgIdent(name)}`;
  if (owner) sql += ` OWNER ${pgIdent(owner)}`;
  if (template) sql += ` TEMPLATE ${pgIdent(template)}`;
  if (encoding) sql += ` ENCODING ${pgLiteral(encoding)}`;
  return sql;
}

function buildDropDatabaseSql({ name, force } = {}) {
  return `DROP DATABASE ${pgIdent(name)}${force ? ' WITH (FORCE)' : ''}`;
}

const ROLE_FLAGS = [
  ['login', 'LOGIN'],
  ['superuser', 'SUPERUSER'],
  ['createdb', 'CREATEDB'],
  ['createrole', 'CREATEROLE'],
  ['inherit', 'INHERIT'],
  ['replication', 'REPLICATION'],
  ['bypassrls', 'BYPASSRLS'],
];

function buildRoleSql(mode, opts = {}) {
  if (mode !== 'create' && mode !== 'alter') throw badRequest('Unknown role operation');
  const parts = [];
  for (const [key, word] of ROLE_FLAGS) {
    if (typeof opts[key] === 'boolean') parts.push(opts[key] ? word : 'NO' + word);
  }
  if (opts.connLimit !== undefined && opts.connLimit !== null && opts.connLimit !== '') {
    const n = Number(opts.connLimit);
    if (!Number.isInteger(n) || n < -1) throw badRequest('Connection limit must be an integer of -1 or more');
    parts.push(`CONNECTION LIMIT ${n}`);
  }
  if (opts.password) parts.push(`PASSWORD ${pgLiteral(opts.password)}`);
  if (opts.validUntil) parts.push(`VALID UNTIL ${pgLiteral(opts.validUntil)}`);
  if (mode === 'create' && Array.isArray(opts.inRoles) && opts.inRoles.length) {
    parts.push(`IN ROLE ${opts.inRoles.map(pgIdent).join(', ')}`);
  }
  const head = `${mode === 'create' ? 'CREATE' : 'ALTER'} ROLE ${pgIdent(opts.name)}`;
  return parts.length ? `${head} WITH ${parts.join(' ')}` : head;
}

function redactSecrets(sql) {
  return String(sql).replace(/PASSWORD\s+'(?:[^']|'')*'/gi, "PASSWORD '***'");
}

function buildMembershipSql({ action, role, member } = {}) {
  if (action === 'grant') return `GRANT ${pgIdent(role)} TO ${pgIdent(member)}`;
  if (action === 'revoke') return `REVOKE ${pgIdent(role)} FROM ${pgIdent(member)}`;
  throw badRequest('Unknown membership action');
}

const MAINTENANCE_OPS = {
  vacuum: 'VACUUM',
  vacuum_full: 'VACUUM FULL',
  vacuum_analyze: 'VACUUM ANALYZE',
  analyze: 'ANALYZE',
  reindex: 'REINDEX',
};

function buildMaintenanceSql({ op, schema, table, db } = {}) {
  const verb = MAINTENANCE_OPS[op];
  if (!verb) throw badRequest(`Unknown maintenance operation: ${op}`);
  if (op === 'reindex') {
    if (table) return `REINDEX TABLE ${qualified(schema || 'public', table)}`;
    return `REINDEX DATABASE ${pgIdent(db)}`;
  }
  return table ? `${verb} ${qualified(schema || 'public', table)}` : verb;
}

const SETTING_NAME = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/i;

function buildSettingSql({ name, value, reset } = {}) {
  if (!SETTING_NAME.test(String(name || ''))) throw badRequest('Invalid setting name');
  if (reset) return `ALTER SYSTEM RESET ${name}`;
  return `ALTER SYSTEM SET ${name} = ${pgLiteral(value)}`;
}

function buildExtensionSql({ action, name, schema, cascade } = {}) {
  if (action === 'create') {
    return `CREATE EXTENSION IF NOT EXISTS ${pgIdent(name)}${schema ? ` SCHEMA ${pgIdent(schema)}` : ''}`;
  }
  if (action === 'update') return `ALTER EXTENSION ${pgIdent(name)} UPDATE`;
  if (action === 'drop') return `DROP EXTENSION ${pgIdent(name)}${cascade ? ' CASCADE' : ''}`;
  throw badRequest('Unknown extension action');
}

// Rebuilds CREATE TABLE from catalog rows (PostgreSQL has no pg_get_tabledef).
// Covers columns, identity/generated columns, defaults, constraints, indexes,
// owner and comments; partitioning, inheritance and storage options are not
// reproduced.
function buildTableDdl({ schema, name, owner, comment, columns = [], constraints = [], indexes = [] }) {
  const target = qualified(schema, name);
  const lines = columns.map(c => {
    let line = `    ${pgIdent(c.name)} ${c.type}`;
    if (c.generated === 's') line += ` GENERATED ALWAYS AS (${c.default}) STORED`;
    else if (c.identity === 'a') line += ' GENERATED ALWAYS AS IDENTITY';
    else if (c.identity === 'd') line += ' GENERATED BY DEFAULT AS IDENTITY';
    else if (c.default !== null && c.default !== undefined) line += ` DEFAULT ${c.default}`;
    if (c.notNull) line += ' NOT NULL';
    return line;
  });
  for (const k of constraints) lines.push(`    CONSTRAINT ${pgIdent(k.name)} ${k.def}`);

  const out = [`CREATE TABLE ${target} (`, lines.join(',\n'), ');', ''];
  if (indexes.length) out.push(...indexes.map(def => `${def};`), '');
  if (owner) out.push(`ALTER TABLE ${target} OWNER TO ${pgIdent(owner)};`, '');
  const comments = [];
  if (comment) comments.push(`COMMENT ON TABLE ${target} IS ${pgLiteral(comment)};`);
  for (const c of columns) {
    if (c.comment) comments.push(`COMMENT ON COLUMN ${target}.${pgIdent(c.name)} IS ${pgLiteral(c.comment)};`);
  }
  if (comments.length) out.push(...comments, '');
  return out.join('\n');
}

// pg_stat_statements for the current database. PostgreSQL 13 renamed
// total_time/mean_time/max_time to *_exec_time, so the column names are a
// parameter; the ORDER BY comes from a whitelist, never from the client.
const STATEMENT_ORDERS = {
  total: 'total_ms', mean: 'mean_ms', max: 'max_ms', calls: 's.calls', rows: 's.rows', reads: 's.shared_blks_read',
};
function statementsSql(order, modern = true) {
  const t = modern ? 'total_exec_time' : 'total_time';
  const m = modern ? 'mean_exec_time' : 'mean_time';
  const x = modern ? 'max_exec_time' : 'max_time';
  const by = STATEMENT_ORDERS[order] || STATEMENT_ORDERS.total;
  return `
    SELECT s.queryid::text AS queryid, r.rolname AS "user", s.calls,
      round(s.${t}::numeric, 1)::float AS total_ms, round(s.${m}::numeric, 2)::float AS mean_ms,
      round(s.${x}::numeric, 1)::float AS max_ms, s.rows,
      round(100.0 * s.shared_blks_hit / nullif(s.shared_blks_hit + s.shared_blks_read, 0), 1)::float AS cache_hit_pct,
      s.shared_blks_read AS reads, left(s.query, 2000) AS query
    FROM pg_stat_statements s
    JOIN pg_roles r ON r.oid = s.userid
    WHERE s.dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
    ORDER BY ${by} DESC NULLS LAST LIMIT 50`;
}

// ── pg_dump discovery ────────────────────────────────────────────────────────
function findPgDump() {
  if (process.env.PG_DUMP_PATH) return process.env.PG_DUMP_PATH;
  if (process.platform === 'win32') {
    const base = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PostgreSQL');
    try {
      const versions = fs.readdirSync(base)
        .filter(v => fs.existsSync(path.join(base, v, 'bin', 'pg_dump.exe')))
        .sort((a, b) => parseFloat(b) - parseFloat(a));
      if (versions.length) return path.join(base, versions[0], 'bin', 'pg_dump.exe');
    } catch {}
  }
  return 'pg_dump';
}

// ── Catalog queries ──────────────────────────────────────────────────────────
const SQL = {
  overview: `
    SELECT version() AS version,
      current_setting('server_version') AS server_version,
      date_trunc('second', pg_postmaster_start_time())::text AS started_at,
      date_trunc('second', now() - pg_postmaster_start_time())::text AS uptime,
      current_user AS current_user,
      (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS is_superuser,
      pg_is_in_recovery() AS in_recovery,
      current_setting('max_connections')::int AS max_connections,
      (SELECT count(*)::int FROM pg_stat_activity) AS connections,
      (SELECT count(*)::int FROM pg_stat_activity WHERE state = 'active') AS active,
      (SELECT count(*)::int FROM pg_stat_activity WHERE state LIKE 'idle in transaction%') AS idle_in_tx,
      (SELECT count(*)::int FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0) AS blocked,
      (SELECT count(*)::int FROM pg_database WHERE NOT datistemplate) AS databases,
      (SELECT pg_size_pretty(sum(pg_database_size(datname))::bigint) FROM pg_database
        WHERE NOT datistemplate AND has_database_privilege(datname, 'CONNECT')) AS total_size,
      (SELECT round(100.0 * sum(blks_hit) / nullif(sum(blks_hit) + sum(blks_read), 0), 2)::float FROM pg_stat_database) AS cache_hit_pct,
      (SELECT sum(xact_commit)::bigint FROM pg_stat_database) AS commits,
      (SELECT sum(xact_rollback)::bigint FROM pg_stat_database) AS rollbacks,
      (SELECT sum(deadlocks)::bigint FROM pg_stat_database) AS deadlocks`,
  replication: `
    SELECT application_name, client_addr::text AS client, state, sync_state,
      write_lag::text AS write_lag, flush_lag::text AS flush_lag, replay_lag::text AS replay_lag
    FROM pg_stat_replication ORDER BY application_name`,
  slots: `
    SELECT slot_name, slot_type, active, database, retained_bytes, pg_size_pretty(retained_bytes) AS retained_wal
    FROM (
      SELECT slot_name, slot_type::text AS slot_type, active, database,
        CASE WHEN restart_lsn IS NOT NULL AND NOT pg_is_in_recovery()
          THEN pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)::bigint END AS retained_bytes
      FROM pg_replication_slots) x
    ORDER BY retained_bytes DESC NULLS LAST, slot_name`,
  longRunning: `
    SELECT pid, usename AS user, datname AS database, state,
      date_trunc('second', now() - query_start)::text AS running_for, left(query, 300) AS query
    FROM pg_stat_activity
    WHERE state <> 'idle' AND pid <> pg_backend_pid() AND query_start IS NOT NULL
      AND backend_type = 'client backend'
    ORDER BY query_start LIMIT 10`,
  databases: `
    SELECT d.datname AS name, pg_get_userbyid(d.datdba) AS owner,
      pg_encoding_to_char(d.encoding) AS encoding, d.datcollate AS lc_collate,
      d.datallowconn AS allow_conn, d.datconnlimit AS conn_limit, d.datistemplate AS is_template,
      t.spcname AS tablespace,
      CASE WHEN has_database_privilege(d.datname, 'CONNECT') THEN pg_database_size(d.datname) END AS size_bytes,
      CASE WHEN has_database_privilege(d.datname, 'CONNECT') THEN pg_size_pretty(pg_database_size(d.datname)) END AS size,
      s.numbackends AS connections, s.xact_commit AS commits, s.xact_rollback AS rollbacks,
      s.deadlocks, age(d.datfrozenxid) AS xid_age
    FROM pg_database d
    LEFT JOIN pg_tablespace t ON t.oid = d.dattablespace
    LEFT JOIN pg_stat_database s ON s.datid = d.oid
    ORDER BY d.datistemplate, d.datname`,
  roles: `
    SELECT r.rolname AS name, r.rolsuper AS superuser, r.rolinherit AS inherit,
      r.rolcreaterole AS createrole, r.rolcreatedb AS createdb, r.rolcanlogin AS login,
      r.rolreplication AS replication, r.rolbypassrls AS bypassrls, r.rolconnlimit AS conn_limit,
      r.rolvaliduntil::text AS valid_until, r.rolname ~ '^pg_' AS builtin,
      ARRAY(SELECT b.rolname::text FROM pg_auth_members m JOIN pg_roles b ON b.oid = m.roleid
            WHERE m.member = r.oid ORDER BY 1) AS member_of
    FROM pg_roles r ORDER BY r.rolname ~ '^pg_', r.rolname`,
  activity: `
    SELECT a.pid, a.usename AS user, a.datname AS database, a.application_name AS application,
      a.client_addr::text AS client, a.backend_type, a.state, a.wait_event_type, a.wait_event,
      date_trunc('second', now() - a.backend_start)::text AS connected_for,
      date_trunc('second', now() - a.xact_start)::text AS xact_for,
      date_trunc('second', now() - a.query_start)::text AS query_for,
      pg_blocking_pids(a.pid) AS blocked_by, a.pid = pg_backend_pid() AS is_self, a.query
    FROM pg_stat_activity a
    ORDER BY (a.state = 'active') DESC, a.query_start NULLS LAST`,
  locks: `
    SELECT l.pid, l.locktype, l.mode, l.granted,
      CASE WHEN l.relation IS NOT NULL THEN l.relation::regclass::text END AS relation,
      d.datname AS database, a.usename AS user, a.state,
      date_trunc('second', now() - a.query_start)::text AS query_for,
      pg_blocking_pids(l.pid) AS blocked_by, left(a.query, 500) AS query
    FROM pg_locks l
    LEFT JOIN pg_stat_activity a ON a.pid = l.pid
    LEFT JOIN pg_database d ON d.oid = l.database
    WHERE l.pid IS DISTINCT FROM pg_backend_pid()
    ORDER BY l.granted, l.pid`,
  tables: `
    SELECT s.schemaname AS schema, s.relname AS name,
      s.n_live_tup AS live_rows, s.n_dead_tup AS dead_rows,
      CASE WHEN s.n_live_tup + s.n_dead_tup > 0
        THEN round(100.0 * s.n_dead_tup / (s.n_live_tup + s.n_dead_tup), 1)::float ELSE 0 END AS dead_pct,
      pg_total_relation_size(s.relid) AS total_bytes,
      pg_size_pretty(pg_total_relation_size(s.relid)) AS total_size,
      pg_size_pretty(pg_relation_size(s.relid)) AS table_size,
      pg_size_pretty(pg_indexes_size(s.relid)) AS index_size,
      s.seq_scan, s.idx_scan,
      date_trunc('second', greatest(s.last_vacuum, s.last_autovacuum))::text AS last_vacuum,
      date_trunc('second', greatest(s.last_analyze, s.last_autoanalyze))::text AS last_analyze,
      age(c.relfrozenxid) AS xid_age
    FROM pg_stat_user_tables s JOIN pg_class c ON c.oid = s.relid
    ORDER BY pg_total_relation_size(s.relid) DESC`,
  indexes: `
    SELECT s.schemaname AS schema, s.relname AS table, s.indexrelname AS name,
      pg_size_pretty(pg_relation_size(s.indexrelid)) AS size, pg_relation_size(s.indexrelid) AS bytes,
      s.idx_scan AS scans, i.indisunique AS is_unique, i.indisprimary AS is_primary,
      i.indisvalid AS is_valid, pg_get_indexdef(s.indexrelid) AS definition,
      count(*) OVER (PARTITION BY i.indrelid, i.indkey::text, i.indclass::text, i.indoption::text,
        coalesce(pg_get_expr(i.indpred, i.indrelid), ''), coalesce(pg_get_expr(i.indexprs, i.indrelid), ''))::int AS dup_count
    FROM pg_stat_user_indexes s JOIN pg_index i ON i.indexrelid = s.indexrelid
    ORDER BY pg_relation_size(s.indexrelid) DESC`,
  settings: `
    SELECT name, setting, unit, category, short_desc, context, vartype, source,
      boot_val, reset_val, pending_restart, min_val, max_val, enumvals
    FROM pg_settings ORDER BY category, name`,
  extensions: `
    SELECT a.name, a.default_version, a.installed_version, a.comment, n.nspname AS schema
    FROM pg_available_extensions a
    LEFT JOIN pg_extension e ON e.extname = a.name
    LEFT JOIN pg_namespace n ON n.oid = e.extnamespace
    ORDER BY (a.installed_version IS NULL), a.name`,
  relation: `
    SELECT c.oid, c.relkind, pg_get_userbyid(c.relowner) AS owner,
      obj_description(c.oid, 'pg_class') AS comment
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = $1 AND c.relname = $2`,
  tableColumns: `
    SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null,
      pg_get_expr(d.adbin, d.adrelid) AS default, a.attidentity AS identity, a.attgenerated AS generated,
      col_description(a.attrelid, a.attnum) AS comment
    FROM pg_attribute a
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped
    ORDER BY a.attnum`,
  tableConstraints: `
    SELECT conname AS name, pg_get_constraintdef(oid, true) AS def
    FROM pg_constraint WHERE conrelid = $1 AND contype <> 'n'
    ORDER BY contype = 'p' DESC, contype = 'u' DESC, conname`,
  tableIndexes: `
    SELECT pg_get_indexdef(i.indexrelid) AS def
    FROM pg_index i
    WHERE i.indrelid = $1 AND NOT EXISTS (
      SELECT 1 FROM pg_constraint c WHERE c.conindid = i.indexrelid AND c.conrelid = i.indrelid AND c.contype IN ('p', 'u', 'x'))
    ORDER BY 1`,
  viewDef: `SELECT pg_get_viewdef($1::oid, true) AS def`,
  functionDefs: `
    SELECT pg_get_functiondef(p.oid) AS def
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = $1 AND p.proname = $2 AND p.prokind IN ('f', 'p')
    ORDER BY p.oid`,
};

// ── Router ───────────────────────────────────────────────────────────────────
function buildRouter(resolveConn, deps) {
  const { connPgPool, auditLog, clientIp } = deps;
  const r = express.Router({ mergeParams: true });

  r.use((req, res, next) => {
    const conn = resolveConn(req, res);
    if (!conn) return;
    if (!conn.pgConfig || !conn.pgConfig.host) {
      return res.status(400).json({ error: 'PostgreSQL connection not configured.' });
    }
    req.pgConn = conn;
    next();
  });

  const auditBase = (req, db, action) => ({
    side: req.pgConn.id, host: req.pgConn.pgConfig.host, user: req.pgConn.pgConfig.user,
    readOnly: req.pgConn.readOnly, db, clientIp: clientIp(req), admin: action,
  });
  const homeDb = (req, db) => db || req.pgConn.pgPoolDb || 'postgres';

  // Every POST is a change; read-only profiles only get the GET views.
  r.use((req, res, next) => {
    if (req.method !== 'POST' || !req.pgConn.readOnly) return next();
    auditLog({ ...auditBase(req, req.body?.db || null, req.path), query: `admin ${req.path}`, status: 'blocked', error: 'Read-only profile blocked admin change', durationMs: 0 });
    res.status(403).json({ error: 'Read-only profile: admin changes are blocked.' });
  });

  async function read(req, res, sql, { db, params, map } = {}) {
    try {
      const pool = await connPgPool(req.pgConn, homeDb(req, db));
      const result = await pool.query(sql, params);
      res.json(map ? map(result.rows) : result.rows);
    } catch (e) {
      res.status(e.status || 500).json({ error: e.message, code: e.code || null });
    }
  }

  // Runs one or more statements outside any transaction block (CREATE
  // DATABASE, VACUUM and ALTER SYSTEM require that), audited as one action.
  async function write(req, res, action, build, { db, longRunning = false } = {}) {
    const t0 = Date.now();
    const database = homeDb(req, db);
    let statements;
    try {
      statements = [].concat(build());
    } catch (e) {
      return res.status(e.status || 400).json({ error: e.message });
    }
    const shown = statements.map(s => redactSecrets(typeof s === 'string' ? s : s.text)).join(';\n');
    let client;
    try {
      const pool = await connPgPool(req.pgConn, database);
      client = await pool.connect();
      if (longRunning) await client.query(`SET statement_timeout = ${MAINTENANCE_TIMEOUT_MS}`);
      let last = { rows: [] };
      for (const s of statements) {
        last = typeof s === 'string' ? await client.query(s) : await client.query(s.text, s.values);
      }
      auditLog({ ...auditBase(req, database, action), query: shown, status: 'ok', durationMs: Date.now() - t0 });
      res.json({ ok: true, sql: shown, rows: last.rows || [], durationMs: Date.now() - t0 });
    } catch (e) {
      auditLog({ ...auditBase(req, database, action), query: shown, status: 'error', error: e.message, code: e.code || null, durationMs: Date.now() - t0 });
      res.status(500).json({ error: e.message, code: e.code || null, hint: e.hint || null, sql: shown });
    } finally {
      if (client) {
        if (longRunning) await client.query('RESET statement_timeout').catch(() => {});
        client.release();
      }
    }
  }

  const pidOf = body => {
    const pid = Number(body?.pid);
    if (!Number.isInteger(pid) || pid <= 0) throw badRequest('pid must be a positive integer');
    return pid;
  };

  // ── Overview ──
  r.get('/overview', async (req, res) => {
    try {
      const pool = await connPgPool(req.pgConn, homeDb(req, req.query.db));
      const [server, replication, longRunning, slots] = await Promise.all([
        pool.query(SQL.overview),
        pool.query(SQL.replication).catch(() => ({ rows: [] })),
        pool.query(SQL.longRunning).catch(() => ({ rows: [] })),
        pool.query(SQL.slots).catch(() => ({ rows: [] })),
      ]);
      res.json({ server: server.rows[0] || null, replication: replication.rows, longRunning: longRunning.rows, slots: slots.rows });
    } catch (e) {
      res.status(500).json({ error: e.message, code: e.code || null });
    }
  });

  // ── Databases ──
  r.get('/databases', (req, res) => read(req, res, SQL.databases));
  r.post('/database/create', (req, res) => write(req, res, 'database/create', () => buildCreateDatabaseSql(req.body)));
  r.post('/database/drop', (req, res) => {
    const name = req.body?.name;
    // A database cannot be dropped while this app's own pool is connected to
    // it, so run the DROP from a different one.
    const from = name === 'postgres' ? 'template1' : 'postgres';
    write(req, res, 'database/drop', () => buildDropDatabaseSql(req.body), { db: from });
  });

  // ── Roles ──
  r.get('/roles', (req, res) => read(req, res, SQL.roles));
  r.post('/role/create', (req, res) => write(req, res, 'role/create', () => buildRoleSql('create', req.body)));
  r.post('/role/alter', (req, res) => write(req, res, 'role/alter', () => buildRoleSql('alter', req.body)));
  r.post('/role/drop', (req, res) => write(req, res, 'role/drop', () => `DROP ROLE ${pgIdent(req.body?.name)}`));
  r.post('/role/membership', (req, res) => write(req, res, 'role/membership', () => buildMembershipSql(req.body)));

  // ── Sessions & locks ──
  r.get('/activity', (req, res) => read(req, res, SQL.activity));
  r.get('/locks', (req, res) => read(req, res, SQL.locks));
  r.post('/session/cancel', (req, res) => write(req, res, 'session/cancel',
    () => ({ text: 'SELECT pg_cancel_backend($1) AS ok', values: [pidOf(req.body)] })));
  r.post('/session/terminate', (req, res) => write(req, res, 'session/terminate',
    () => ({ text: 'SELECT pg_terminate_backend($1) AS ok', values: [pidOf(req.body)] })));

  // ── Maintenance ──
  r.get('/tables', (req, res) => read(req, res, SQL.tables, { db: req.query.db }));
  r.get('/indexes', (req, res) => read(req, res, SQL.indexes, { db: req.query.db }));
  r.post('/maintenance', (req, res) => {
    const db = req.body?.db;
    write(req, res, `maintenance/${req.body?.op}`, () => buildMaintenanceSql(req.body), { db, longRunning: true });
  });

  // ── Slow queries (pg_stat_statements) ──
  // available:false is a normal answer, not an error: the extension is optional
  // and must also be preloaded, so the UI explains how to switch it on.
  r.get('/statements', async (req, res) => {
    try {
      const pool = await connPgPool(req.pgConn, homeDb(req, req.query.db));
      const ext = await pool.query("SELECT extversion FROM pg_extension WHERE extname = 'pg_stat_statements'");
      if (!ext.rows.length) return res.json({ available: false, reason: 'not-installed', rows: [] });
      const order = String(req.query.order || 'total');
      const attempt = modern => pool.query(statementsSql(order, modern));
      let result;
      try {
        result = await attempt(true);
      } catch (e) {
        if (e.code !== '42703') throw e; // PostgreSQL 12 and older name the columns total_time / mean_time
        result = await attempt(false);
      }
      res.json({ available: true, version: ext.rows[0].extversion, rows: result.rows });
    } catch (e) {
      // 55000: installed in this database but missing from shared_preload_libraries.
      if (e.code === '55000') return res.json({ available: false, reason: 'not-loaded', message: e.message, rows: [] });
      res.status(500).json({ error: e.message, code: e.code || null });
    }
  });
  r.post('/statements/reset', (req, res) => write(req, res, 'statements/reset',
    () => 'SELECT pg_stat_statements_reset()', { db: req.body?.db }));

  // ── Server settings ──
  r.get('/settings', (req, res) => read(req, res, SQL.settings));
  r.post('/settings/set', (req, res) => write(req, res, 'settings/set',
    () => [buildSettingSql(req.body), 'SELECT pg_reload_conf() AS reloaded']));
  r.post('/settings/reset', (req, res) => write(req, res, 'settings/reset',
    () => [buildSettingSql({ name: req.body?.name, reset: true }), 'SELECT pg_reload_conf() AS reloaded']));
  r.post('/reload', (req, res) => write(req, res, 'reload', () => 'SELECT pg_reload_conf() AS reloaded'));

  // ── Extensions ──
  r.get('/extensions', (req, res) => read(req, res, SQL.extensions, { db: req.query.db }));
  r.post('/extension', (req, res) => write(req, res, `extension/${req.body?.action}`,
    () => buildExtensionSql(req.body), { db: req.body?.db }));

  // ── DDL (Script as CREATE) ──
  r.get('/ddl', async (req, res) => {
    const { db, schema, name, kind } = req.query;
    if (!db || !schema || !name) return res.status(400).json({ error: 'db, schema and name required' });
    try {
      const pool = await connPgPool(req.pgConn, db);
      if (kind === 'FUNCTION' || kind === 'PROCEDURE' || kind === 'function') {
        const defs = (await pool.query(SQL.functionDefs, [schema, name])).rows;
        if (!defs.length) return res.status(404).json({ error: `${schema}.${name} not found` });
        return res.json({ ddl: defs.map(d => d.def.trimEnd() + ';').join('\n\n') + '\n' });
      }
      const rel = (await pool.query(SQL.relation, [schema, name])).rows[0];
      if (!rel) return res.status(404).json({ error: `${schema}.${name} not found` });
      if (rel.relkind === 'v' || rel.relkind === 'm') {
        const def = String((await pool.query(SQL.viewDef, [rel.oid])).rows[0]?.def || '').trim().replace(/;$/, '');
        const target = qualified(schema, name);
        const ddl = rel.relkind === 'v'
          ? `CREATE OR REPLACE VIEW ${target} AS\n${def};\n`
          : `CREATE MATERIALIZED VIEW ${target} AS\n${def}\nWITH DATA;\n`;
        return res.json({ ddl });
      }
      const [columns, constraints, indexes] = await Promise.all([
        pool.query(SQL.tableColumns, [rel.oid]),
        pool.query(SQL.tableConstraints, [rel.oid]),
        pool.query(SQL.tableIndexes, [rel.oid]),
      ]);
      res.json({
        ddl: buildTableDdl({
          schema, name, owner: rel.owner, comment: rel.comment,
          columns: columns.rows.map(c => ({ name: c.name, type: c.type, notNull: c.not_null, default: c.default, identity: c.identity, generated: c.generated, comment: c.comment })),
          constraints: constraints.rows,
          indexes: indexes.rows.map(i => i.def),
        }),
      });
    } catch (e) {
      res.status(500).json({ error: e.message, code: e.code || null });
    }
  });

  // ── Backup (pg_dump) ──
  r.get('/backup/check', (req, res) => {
    const bin = findPgDump();
    let out = '';
    let done = false;
    const finish = payload => { if (!done) { done = true; res.json({ path: bin, ...payload }); } };
    let child;
    try {
      child = spawn(bin, ['--version'], { windowsHide: true });
    } catch (e) {
      return finish({ ok: false, error: `pg_dump not runnable (${bin}): ${e.message}` });
    }
    child.stdout.on('data', chunk => { out += chunk; });
    child.on('error', e => finish({ ok: false, error: `pg_dump not found (${bin}): ${e.message}. Install the PostgreSQL client tools or set PG_DUMP_PATH.` }));
    child.on('close', code => finish(code === 0
      ? { ok: true, version: out.trim() }
      : { ok: false, error: `pg_dump --version exited ${code}` }));
  });

  r.get('/backup', (req, res) => {
    const db = req.query.db;
    if (!db) return res.status(400).json({ error: 'db required' });
    const custom = req.query.format === 'custom';
    const schemaOnly = req.query.schemaOnly === '1' || req.query.schemaOnly === 'true';
    const cfg = req.pgConn.pgConfig;
    const bin = findPgDump();
    const args = ['--host', cfg.host, '--port', String(cfg.port || 5432), '--username', cfg.user,
      '--dbname', db, '--no-password', custom ? '--format=custom' : '--format=plain'];
    if (schemaOnly) args.push('--schema-only');
    const t0 = Date.now();
    const audit = (status, extra = {}) => auditLog({ ...auditBase(req, db, 'backup'), query: `pg_dump ${schemaOnly ? '--schema-only ' : ''}${custom ? '--format=custom' : '--format=plain'} ${db}`, status, durationMs: Date.now() - t0, ...extra });

    let child;
    try {
      // The password goes in the environment, never on the command line where
      // other users of the machine could read it from the process list.
      child = spawn(bin, args, { env: { ...process.env, PGPASSWORD: cfg.password || '', PGAPPNAME: 'sqlconnect-backup' }, windowsHide: true });
    } catch (e) {
      audit('error', { error: e.message });
      return res.status(500).json({ error: `Could not start pg_dump (${bin}): ${e.message}. Install the PostgreSQL client tools or set PG_DUMP_PATH.` });
    }
    let started = false;
    let stderr = '';
    child.stderr.on('data', chunk => { if (stderr.length < 8000) stderr += chunk; });
    child.on('error', e => {
      audit('error', { error: e.message });
      if (!started && !res.headersSent) {
        res.status(500).json({ error: `pg_dump not found or not runnable (${bin}): ${e.message}. Install the PostgreSQL client tools or set PG_DUMP_PATH.` });
      } else if (!res.writableEnded) res.end();
    });
    child.stdout.on('data', chunk => {
      if (!started) {
        started = true;
        const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
        const file = `${String(db).replace(/[^\w.-]/g, '_')}-${stamp}${schemaOnly ? '-schema' : ''}.${custom ? 'dump' : 'sql'}`;
        res.setHeader('Content-Type', custom ? 'application/octet-stream' : 'application/sql; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${file}"`);
      }
      if (!res.write(chunk)) { child.stdout.pause(); res.once('drain', () => child.stdout.resume()); }
    });
    child.on('close', code => {
      if (code === 0) {
        audit('ok');
        if (!started) res.status(200).type('application/sql').send('');
        else res.end();
        return;
      }
      audit('error', { error: stderr.trim() || `pg_dump exited ${code}` });
      if (!started) {
        if (!res.headersSent) res.status(500).json({ error: `pg_dump failed: ${stderr.trim() || `exit code ${code}`}` });
      } else {
        if (!custom) res.write(`\n-- pg_dump failed: ${stderr.trim().replace(/\n/g, ' ')}\n`);
        res.end();
      }
    });
    res.on('close', () => { if (!res.writableFinished && child.exitCode === null) child.kill(); });
  });

  return r;
}

function registerPgAdmin(app, deps) {
  app.use('/api/pg/admin', buildRouter(req => req.conns.pg, deps));
  app.use('/api/pg2/admin', buildRouter(req => req.conns.pg2, deps));
  app.use('/api/conn/:id/admin', buildRouter((req, res) => {
    const conn = deps.getConnOr404(req, res);
    if (!conn) return null;
    if (conn.type !== 'pg') {
      res.status(400).json({ error: 'Admin tools are only for PostgreSQL connections.' });
      return null;
    }
    return conn;
  }, deps));
}

module.exports = {
  registerPgAdmin,
  pgNeedsAutocommit,
  pgIdent,
  pgLiteral,
  redactSecrets,
  buildCreateDatabaseSql,
  buildDropDatabaseSql,
  buildRoleSql,
  buildMembershipSql,
  buildMaintenanceSql,
  buildSettingSql,
  buildExtensionSql,
  buildTableDdl,
  statementsSql,
};
