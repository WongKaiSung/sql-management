// SQL Server administration: SQL builders plus the /sqlserver-admin API mounted
// under every SQL Server connection (/api/mssql, /api/mssql2, /api/conn/:id).
//
// Same safety model as pg-admin.js:
//   - Every POST is a change. A read-only profile gets the GET views and a 403
//     for every POST — enforced here, server-side.
//   - Names never reach SQL unquoted: msIdent builds every identifier, session
//     ids are validated integers, job names travel as bind parameters.
//   - Every change is written to the audit log.
//
// The GET views read DMVs (VIEW SERVER STATE / VIEW DATABASE STATE). When a login
// lacks that right the route answers with the SQL Server message plus a hint
// instead of a bare 500.
const express = require('express');

const MAINTENANCE_TIMEOUT_MS = parseInt(process.env.MAINTENANCE_TIMEOUT_MS) || 30 * 60 * 1000;

function badRequest(message) {
  const e = new Error(message);
  e.status = 400;
  return e;
}

function msIdent(name) {
  const s = String(name ?? '');
  if (!s) throw badRequest('Name required');
  if (s.includes('\0')) throw badRequest('Name contains a NUL character');
  if (s.length > 128) throw badRequest('Name is longer than 128 characters');
  return '[' + s.replace(/]/g, ']]') + ']';
}

function qualified(schema, name) {
  return `${msIdent(schema || 'dbo')}.${msIdent(name)}`;
}

// ── SQL builders ─────────────────────────────────────────────────────────────
function buildKillSql({ sessionId } = {}) {
  const n = Number(sessionId);
  if (!Number.isInteger(n) || n <= 0 || n > 32767) throw badRequest('sessionId must be a positive integer');
  return `KILL ${n}`;
}

const INDEX_ACTIONS = { rebuild: 'REBUILD', reorganize: 'REORGANIZE' };

// index omitted → every index on the table.
function buildIndexMaintenanceSql({ schema, table, index, action, online } = {}) {
  const verb = INDEX_ACTIONS[action];
  if (!verb) throw badRequest(`Unknown index action: ${action}`);
  const target = index ? msIdent(index) : 'ALL';
  let sql = `ALTER INDEX ${target} ON ${qualified(schema, table)} ${verb}`;
  // REORGANIZE is always online and accepts no ONLINE option.
  if (action === 'rebuild' && online) sql += ' WITH (ONLINE = ON)';
  return sql;
}

// No table → sp_updatestats for the whole database (only stale statistics).
function buildUpdateStatsSql({ schema, table, fullscan } = {}) {
  if (!table) return 'EXEC sp_updatestats';
  return `UPDATE STATISTICS ${qualified(schema, table)}${fullscan ? ' WITH FULLSCAN' : ''}`;
}

// ── Catalog queries ──────────────────────────────────────────────────────────
// Text of the running statement inside a batch (offsets are in bytes of UTF-16).
const STATEMENT_TEXT = (req, txt) => `SUBSTRING(${txt}.text, (${req}.statement_start_offset / 2) + 1,
        ((CASE ${req}.statement_end_offset WHEN -1 THEN DATALENGTH(${txt}.text) ELSE ${req}.statement_end_offset END
          - ${req}.statement_start_offset) / 2) + 1)`;

// Waits that only say "a background thread is idle" and would drown the rest.
const BENIGN_WAITS = [
  'BROKER_EVENTHANDLER', 'BROKER_RECEIVE_WAITFOR', 'BROKER_TASK_STOP', 'BROKER_TO_FLUSH', 'BROKER_TRANSMITTER',
  'CHECKPOINT_QUEUE', 'CHKPT', 'CLR_AUTO_EVENT', 'CLR_MANUAL_EVENT', 'CLR_SEMAPHORE', 'DBMIRROR_EVENTS_QUEUE',
  'DBMIRRORING_CMD', 'DIRTY_PAGE_POLL', 'DISPATCHER_QUEUE_SEMAPHORE', 'EXECSYNC', 'FSAGENT',
  'FT_IFTS_SCHEDULER_IDLE_WAIT', 'FT_IFTSHC_MUTEX', 'HADR_CLUSAPI_CALL', 'HADR_FILESTREAM_IOMGR_IOCOMPLETION',
  'HADR_LOGCAPTURE_WAIT', 'HADR_NOTIFICATION_DEQUEUE', 'HADR_TIMER_TASK', 'HADR_WORK_QUEUE', 'KSOURCE_WAKEUP',
  'LAZYWRITER_SLEEP', 'LOGMGR_QUEUE', 'MEMORY_ALLOCATION_EXT', 'ONDEMAND_TASK_QUEUE', 'PARALLEL_REDO_DRAIN_WORKER',
  'PARALLEL_REDO_LOG_CACHE', 'PARALLEL_REDO_TRAN_LIST', 'PARALLEL_REDO_WORKER_SYNC', 'PARALLEL_REDO_WORKER_WAIT_WORK',
  'PREEMPTIVE_XE_GETTARGETSTATE', 'PWAIT_ALL_COMPONENTS_INITIALIZED', 'PWAIT_DIRECTLOGCONSUMER_GETNEXT',
  'QDS_ASYNC_QUEUE', 'QDS_CLEANUP_STALE_QUERIES_TASK_MAIN_LOOP_SLEEP', 'QDS_PERSIST_TASK_MAIN_LOOP_SLEEP',
  'QDS_SHUTDOWN_QUEUE', 'REDO_THREAD_PENDING_WORK', 'REQUEST_FOR_DEADLOCK_SEARCH', 'RESOURCE_QUEUE',
  'SERVER_IDLE_CHECK', 'SNI_HTTP_ACCEPT', 'SOS_WORK_DISPATCHER', 'SP_SERVER_DIAGNOSTICS_SLEEP',
  'SQLTRACE_BUFFER_FLUSH', 'SQLTRACE_INCREMENTAL_FLUSH_SLEEP', 'SQLTRACE_WAIT_ENTRIES', 'VDI_CLIENT_OTHER',
  'WAIT_FOR_RESULTS', 'WAITFOR', 'WAITFOR_TASKSHUTDOWN', 'WAIT_XTP_CKPT_CLOSE', 'WAIT_XTP_HOST_WAIT',
  'WAIT_XTP_OFFLINE_CKPT_NEW_LOG', 'WAIT_XTP_RECOVERY', 'XE_DISPATCHER_JOIN', 'XE_DISPATCHER_WAIT',
  'XE_LIVE_TARGET_TVF', 'XE_TIMER_EVENT',
];

// Whitelisted ORDER BY expressions for /queries — the order never comes from the
// client as SQL, only as a key into this table.
const QUERY_ORDERS = {
  cpu: 'qs.total_worker_time',
  duration: 'qs.total_elapsed_time',
  reads: 'qs.total_logical_reads',
  executions: 'qs.execution_count',
  avg_cpu: 'qs.total_worker_time / NULLIF(qs.execution_count, 0)',
  avg_duration: 'qs.total_elapsed_time / NULLIF(qs.execution_count, 0)',
};

const SQL = {
  server: `
    SELECT @@VERSION AS version,
      CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(50)) AS product_version,
      CAST(SERVERPROPERTY('ProductLevel') AS nvarchar(50)) AS product_level,
      CAST(SERVERPROPERTY('Edition') AS nvarchar(128)) AS edition,
      CAST(SERVERPROPERTY('ServerName') AS nvarchar(128)) AS server_name,
      CAST(SERVERPROPERTY('IsClustered') AS int) AS is_clustered,
      CAST(SERVERPROPERTY('IsHadrEnabled') AS int) AS hadr_enabled,
      SUSER_SNAME() AS signed_in_as,
      IS_SRVROLEMEMBER('sysadmin') AS is_sysadmin,
      (SELECT COUNT(*) FROM sys.databases) AS databases`,
  sysInfo: `
    SELECT CONVERT(varchar(19), sqlserver_start_time, 120) AS started_at,
      DATEDIFF(MINUTE, sqlserver_start_time, SYSDATETIME()) AS uptime_minutes,
      cpu_count, physical_memory_kb / 1024 AS physical_memory_mb
    FROM sys.dm_os_sys_info`,
  counts: `
    SELECT
      (SELECT COUNT(*) FROM sys.dm_exec_sessions WHERE is_user_process = 1) AS user_sessions,
      (SELECT COUNT(*) FROM sys.dm_exec_requests r JOIN sys.dm_exec_sessions s ON s.session_id = r.session_id
        WHERE s.is_user_process = 1 AND r.session_id <> @@SPID) AS active_requests,
      (SELECT COUNT(*) FROM sys.dm_exec_requests WHERE blocking_session_id <> 0) AS blocked,
      (SELECT COUNT(*) FROM sys.dm_exec_sessions s WHERE s.is_user_process = 1 AND s.status = 'sleeping'
        AND EXISTS (SELECT 1 FROM sys.dm_tran_session_transactions t WHERE t.session_id = s.session_id)) AS idle_in_tx`,
  perf: `
    SELECT RTRIM(counter_name) AS counter_name, cntr_value
    FROM sys.dm_os_performance_counters
    WHERE (counter_name IN ('Page life expectancy', 'Buffer cache hit ratio', 'Buffer cache hit ratio base') AND object_name LIKE '%Buffer Manager%')
       OR (counter_name = 'Number of Deadlocks/sec' AND instance_name = '_Total')
       OR (counter_name = 'User Connections' AND object_name LIKE '%General Statistics%')
       OR (counter_name = 'Batch Requests/sec' AND object_name LIKE '%SQL Statistics%')
       OR (counter_name IN ('Total Server Memory (KB)', 'Target Server Memory (KB)') AND object_name LIKE '%Memory Manager%')`,
  longRunning: `
    SELECT TOP (10) r.session_id, s.login_name AS [user], DB_NAME(r.database_id) AS [database], r.status, r.command,
      r.wait_type, r.total_elapsed_time AS elapsed_ms, r.blocking_session_id AS blocked_by,
      LEFT(${STATEMENT_TEXT('r', 't')}, 500) AS query
    FROM sys.dm_exec_requests r
    JOIN sys.dm_exec_sessions s ON s.session_id = r.session_id
    OUTER APPLY sys.dm_exec_sql_text(r.sql_handle) t
    WHERE s.is_user_process = 1 AND r.session_id <> @@SPID
    ORDER BY r.total_elapsed_time DESC`,
  databasesWithBackups: `
    SELECT d.name, d.database_id, d.state_desc AS state, d.recovery_model_desc AS recovery_model,
      d.compatibility_level, d.collation_name AS collation, SUSER_SNAME(d.owner_sid) AS owner,
      d.is_read_only, d.is_auto_close_on, d.is_auto_shrink_on, d.page_verify_option_desc AS page_verify,
      d.log_reuse_wait_desc AS log_reuse_wait,
      f.data_mb, f.log_mb,
      CONVERT(varchar(19), b.last_full, 120) AS last_full_backup,
      CONVERT(varchar(19), b.last_diff, 120) AS last_diff_backup,
      CONVERT(varchar(19), b.last_log, 120) AS last_log_backup
    FROM sys.databases d
    LEFT JOIN (
      SELECT database_id,
        SUM(CASE WHEN type = 0 THEN CAST(size AS bigint) END) * 8 / 1024 AS data_mb,
        SUM(CASE WHEN type = 1 THEN CAST(size AS bigint) END) * 8 / 1024 AS log_mb
      FROM sys.master_files GROUP BY database_id) f ON f.database_id = d.database_id
    LEFT JOIN (
      SELECT database_name,
        MAX(CASE WHEN type = 'D' THEN backup_finish_date END) AS last_full,
        MAX(CASE WHEN type = 'I' THEN backup_finish_date END) AS last_diff,
        MAX(CASE WHEN type = 'L' THEN backup_finish_date END) AS last_log
      FROM msdb.dbo.backupset GROUP BY database_name) b ON b.database_name = d.name
    ORDER BY CASE WHEN d.database_id <= 4 THEN 1 ELSE 0 END, d.name`,
  databasesPlain: `
    SELECT d.name, d.database_id, d.state_desc AS state, d.recovery_model_desc AS recovery_model,
      d.compatibility_level, d.collation_name AS collation, SUSER_SNAME(d.owner_sid) AS owner,
      d.is_read_only, d.is_auto_close_on, d.is_auto_shrink_on, d.page_verify_option_desc AS page_verify,
      d.log_reuse_wait_desc AS log_reuse_wait,
      f.data_mb, f.log_mb
    FROM sys.databases d
    LEFT JOIN (
      SELECT database_id,
        SUM(CASE WHEN type = 0 THEN CAST(size AS bigint) END) * 8 / 1024 AS data_mb,
        SUM(CASE WHEN type = 1 THEN CAST(size AS bigint) END) * 8 / 1024 AS log_mb
      FROM sys.master_files GROUP BY database_id) f ON f.database_id = d.database_id
    ORDER BY CASE WHEN d.database_id <= 4 THEN 1 ELSE 0 END, d.name`,
  logUse: `
    SELECT RTRIM(instance_name) AS name,
      MAX(CASE WHEN counter_name = 'Log File(s) Used Size (KB)' THEN cntr_value END) AS used_kb,
      MAX(CASE WHEN counter_name = 'Log File(s) Size (KB)' THEN cntr_value END) AS size_kb
    FROM sys.dm_os_performance_counters
    WHERE object_name LIKE '%Databases%' AND counter_name IN ('Log File(s) Used Size (KB)', 'Log File(s) Size (KB)')
    GROUP BY instance_name`,
  sessions: `
    SELECT s.session_id, s.login_name AS [user], s.host_name AS host, s.program_name AS application,
      DB_NAME(COALESCE(r.database_id, s.database_id)) AS [database],
      s.status, r.command, r.wait_type, r.wait_time AS wait_ms, r.blocking_session_id AS blocked_by,
      COALESCE(r.cpu_time, s.cpu_time) AS cpu_ms,
      COALESCE(r.logical_reads, s.logical_reads) AS reads,
      COALESCE(r.writes, s.writes) AS writes,
      r.total_elapsed_time AS elapsed_ms,
      DATEDIFF(SECOND, s.login_time, GETDATE()) AS connected_seconds,
      CASE WHEN r.session_id IS NULL THEN DATEDIFF(SECOND, s.last_request_end_time, GETDATE()) END AS idle_seconds,
      (SELECT COUNT(*) FROM sys.dm_tran_session_transactions x WHERE x.session_id = s.session_id) AS open_tx,
      LEFT(CASE WHEN r.session_id IS NOT NULL THEN ${STATEMENT_TEXT('r', 't')} ELSE t.text END, 4000) AS query
    FROM sys.dm_exec_sessions s
    LEFT JOIN sys.dm_exec_requests r ON r.session_id = s.session_id
    LEFT JOIN sys.dm_exec_connections c ON c.session_id = s.session_id
    OUTER APPLY sys.dm_exec_sql_text(COALESCE(r.sql_handle, c.most_recent_sql_handle)) t
    WHERE s.is_user_process = 1 AND s.session_id <> @@SPID
    ORDER BY CASE WHEN r.blocking_session_id <> 0 THEN 0 WHEN r.session_id IS NOT NULL THEN 1 ELSE 2 END,
      r.total_elapsed_time DESC, s.session_id`,
  waits: `
    SELECT TOP (30) wait_type, waiting_tasks_count AS tasks, wait_time_ms, signal_wait_time_ms AS signal_ms,
      wait_time_ms - signal_wait_time_ms AS resource_ms,
      CAST(100.0 * wait_time_ms / NULLIF(SUM(wait_time_ms) OVER (), 0) AS decimal(5, 2)) AS pct
    FROM sys.dm_os_wait_stats
    WHERE waiting_tasks_count > 0 AND wait_type NOT LIKE 'SLEEP[_]%'
      AND wait_type NOT IN (${BENIGN_WAITS.map(w => `'${w}'`).join(', ')})
    ORDER BY wait_time_ms DESC`,
  missingIndexes: `
    SELECT TOP (50) DB_NAME(mid.database_id) AS [database], mid.statement AS [table],
      mid.equality_columns, mid.inequality_columns, mid.included_columns,
      migs.user_seeks, migs.user_scans,
      CAST(migs.avg_total_user_cost AS decimal(18, 2)) AS avg_cost, migs.avg_user_impact,
      CAST(migs.avg_total_user_cost * migs.avg_user_impact * (migs.user_seeks + migs.user_scans) AS decimal(38, 0)) AS improvement,
      CONVERT(varchar(19), migs.last_user_seek, 120) AS last_seek
    FROM sys.dm_db_missing_index_group_stats migs
    JOIN sys.dm_db_missing_index_groups mig ON mig.index_group_handle = migs.group_handle
    JOIN sys.dm_db_missing_index_details mid ON mid.index_handle = mig.index_handle
    ORDER BY improvement DESC`,
  backups: `
    SELECT TOP (200) bs.database_name AS [database],
      CASE bs.type WHEN 'D' THEN 'Full' WHEN 'I' THEN 'Differential' WHEN 'L' THEN 'Log' WHEN 'F' THEN 'File'
        WHEN 'G' THEN 'Differential file' WHEN 'P' THEN 'Partial' WHEN 'Q' THEN 'Differential partial' ELSE bs.type END AS type,
      CONVERT(varchar(19), bs.backup_start_date, 120) AS started,
      CONVERT(varchar(19), bs.backup_finish_date, 120) AS finished,
      DATEDIFF(SECOND, bs.backup_start_date, bs.backup_finish_date) AS seconds,
      CAST(bs.backup_size / 1048576.0 AS decimal(18, 1)) AS size_mb,
      CAST(bs.compressed_backup_size / 1048576.0 AS decimal(18, 1)) AS compressed_mb,
      bs.is_copy_only, bs.recovery_model, bs.user_name, mf.physical_device_name AS device
    FROM msdb.dbo.backupset bs
    LEFT JOIN msdb.dbo.backupmediafamily mf ON mf.media_set_id = bs.media_set_id
    WHERE (@db IS NULL OR bs.database_name = @db)
    ORDER BY bs.backup_finish_date DESC`,
  jobs: `
    SELECT j.name, j.enabled, SUSER_SNAME(j.owner_sid) AS owner, c.name AS category,
      CASE WHEN a.start_execution_date IS NOT NULL AND a.stop_execution_date IS NULL THEN 1 ELSE 0 END AS running,
      CASE WHEN js.last_run_date IS NULL OR js.last_run_date = 0 THEN 'Never run'
        ELSE CASE js.last_run_outcome WHEN 0 THEN 'Failed' WHEN 1 THEN 'Succeeded' WHEN 2 THEN 'Retry'
          WHEN 3 THEN 'Canceled' WHEN 4 THEN 'In progress' ELSE 'Unknown' END END AS last_outcome,
      CASE WHEN js.last_run_date > 0 THEN CONVERT(varchar(19), msdb.dbo.agent_datetime(js.last_run_date, js.last_run_time), 120) END AS last_run,
      CASE WHEN js.last_run_date > 0 THEN (js.last_run_duration / 10000) * 3600 + (js.last_run_duration / 100 % 100) * 60 + js.last_run_duration % 100 END AS last_seconds,
      CONVERT(varchar(19), a.next_scheduled_run_date, 120) AS next_run,
      js.last_outcome_message AS message
    FROM msdb.dbo.sysjobs j
    LEFT JOIN msdb.dbo.syscategories c ON c.category_id = j.category_id
    LEFT JOIN msdb.dbo.sysjobservers js ON js.job_id = j.job_id AND js.server_id = 0
    LEFT JOIN msdb.dbo.sysjobactivity a ON a.job_id = j.job_id
      AND a.session_id = (SELECT MAX(session_id) FROM msdb.dbo.syssessions)
    ORDER BY j.name`,
};

function topQueriesSql(order) {
  const expr = QUERY_ORDERS[order] || QUERY_ORDERS.cpu;
  return `
    SELECT TOP (50) qs.execution_count AS executions,
      qs.total_worker_time / 1000 AS total_cpu_ms,
      qs.total_worker_time / 1000 / NULLIF(qs.execution_count, 0) AS avg_cpu_ms,
      qs.total_elapsed_time / 1000 AS total_ms,
      qs.total_elapsed_time / 1000 / NULLIF(qs.execution_count, 0) AS avg_ms,
      qs.total_logical_reads AS total_reads,
      qs.total_logical_reads / NULLIF(qs.execution_count, 0) AS avg_reads,
      CONVERT(varchar(19), qs.last_execution_time, 120) AS last_run,
      DB_NAME(pa.dbid) AS [database],
      LEFT(${STATEMENT_TEXT('qs', 'st')}, 2000) AS query
    FROM sys.dm_exec_query_stats qs
    CROSS APPLY sys.dm_exec_sql_text(qs.sql_handle) st
    OUTER APPLY (SELECT TOP (1) CAST(value AS int) AS dbid FROM sys.dm_exec_plan_attributes(qs.plan_handle) WHERE attribute = 'dbid') pa
    ORDER BY ${expr} DESC`;
}

// Index health for the current database. Fragmentation uses the LIMITED scan
// mode (upper B-tree levels only) and is optional because it can take a while
// on a very large database.
function indexesSql(withFragmentation) {
  return `
    SELECT s.name AS [schema], o.name AS [table], i.name AS [index], i.type_desc AS [type],
      i.is_unique, i.is_primary_key AS is_primary, i.is_disabled,
      CAST(ps.pages AS bigint) * 8 / 1024 AS size_mb, ps.pages AS pages, ps.row_count AS row_count,
      ${withFragmentation ? 'CAST(ips.fragmentation AS decimal(5, 1))' : 'CAST(NULL AS decimal(5, 1))'} AS fragmentation,
      us.user_seeks AS seeks, us.user_scans AS scans, us.user_lookups AS lookups, us.user_updates AS updates
    FROM sys.indexes i
    JOIN sys.objects o ON o.object_id = i.object_id AND o.type = 'U'
    JOIN sys.schemas s ON s.schema_id = o.schema_id
    CROSS APPLY (SELECT SUM(p.used_page_count) AS pages,
        SUM(CASE WHEN p.index_id IN (0, 1) THEN p.row_count END) AS row_count
      FROM sys.dm_db_partition_stats p WHERE p.object_id = i.object_id AND p.index_id = i.index_id) ps
    LEFT JOIN sys.dm_db_index_usage_stats us ON us.database_id = DB_ID() AND us.object_id = i.object_id AND us.index_id = i.index_id
    ${withFragmentation ? `LEFT JOIN (
      SELECT object_id, index_id, MAX(avg_fragmentation_in_percent) AS fragmentation
      FROM sys.dm_db_index_physical_stats(DB_ID(), NULL, NULL, NULL, 'LIMITED')
      WHERE alloc_unit_type_desc = 'IN_ROW_DATA' GROUP BY object_id, index_id) ips
      ON ips.object_id = i.object_id AND ips.index_id = i.index_id` : ''}
    WHERE i.index_id > 0 AND i.type IN (1, 2) AND i.is_hypothetical = 0
    ORDER BY ps.pages DESC`;
}

function permissionHint(e) {
  const number = e.number || e.originalError?.number || e.originalError?.info?.number;
  if ([297, 300, 229, 230, 262, 371].includes(number) || /permission was denied|permission denied/i.test(e.message || '')) {
    return 'This view reads server DMVs. Ask a DBA to run GRANT VIEW SERVER STATE (and VIEW DATABASE STATE) TO <login>, or sign in with a login that has them.';
  }
  return null;
}

// ── Router ───────────────────────────────────────────────────────────────────
function buildRouter(resolveConn, deps) {
  const { connMssqlPool, sql, auditLog, clientIp } = deps;
  const r = express.Router({ mergeParams: true });

  r.use((req, res, next) => {
    const conn = resolveConn(req, res);
    if (!conn) return;
    if (!conn.mssqlConfig || !conn.mssqlConfig.server) {
      return res.status(400).json({ error: 'SQL Server connection not configured.' });
    }
    req.msConn = conn;
    next();
  });

  const auditBase = (req, db, action) => ({
    side: req.msConn.id, host: req.msConn.mssqlConfig.server, user: req.msConn.mssqlConfig.user,
    readOnly: req.msConn.readOnly, db, clientIp: clientIp(req), admin: action,
  });

  // Every POST is a change; read-only profiles only get the GET views.
  r.use((req, res, next) => {
    if (req.method !== 'POST' || !req.msConn.readOnly) return next();
    auditLog({ ...auditBase(req, req.body?.db || null, req.path), query: `admin ${req.path}`, status: 'blocked', error: 'Read-only profile blocked admin change', durationMs: 0 });
    res.status(403).json({ error: 'Read-only profile: admin changes are blocked.' });
  });

  const fail = (res, e) => res.status(e.status || 500).json({ error: e.message, code: e.number || e.code || null, hint: permissionHint(e) });

  const run = async (req, db, text, params) => {
    const pool = await connMssqlPool(req.msConn, db || 'master');
    const request = pool.request();
    for (const [k, v] of Object.entries(params || {})) request.input(k, v);
    return request.query(text);
  };

  async function read(req, res, text, { db, params, map } = {}) {
    try {
      const result = await run(req, db, text, params);
      const rows = result.recordset || [];
      res.json(map ? map(rows) : rows);
    } catch (e) {
      fail(res, e);
    }
  }

  const needDb = req => {
    const db = String(req.query?.db || req.body?.db || '');
    if (!db) throw badRequest('db required');
    return db;
  };

  // Runs one or more statements, audited as one action. Long operations (index
  // rebuilds) get their own pool so MAINTENANCE_TIMEOUT_MS applies instead of
  // the 60 s query timeout, and so a rebuild is never cut off half way.
  async function write(req, res, action, build, { db, longRunning = false } = {}) {
    const t0 = Date.now();
    const database = db || 'master';
    let statements;
    try {
      statements = [].concat(build());
    } catch (e) {
      return res.status(e.status || 400).json({ error: e.message });
    }
    const shown = statements.map(s => (typeof s === 'string' ? s : s.text)).join(';\n');
    let pool; let own = false;
    try {
      if (longRunning) {
        pool = await new sql.ConnectionPool({ ...req.msConn.mssqlConfig, database, requestTimeout: MAINTENANCE_TIMEOUT_MS }).connect();
        own = true;
      } else {
        pool = await connMssqlPool(req.msConn, database);
      }
      let last = { recordset: [] };
      for (const s of statements) {
        const request = pool.request();
        if (typeof s === 'string') last = await request.batch(s);
        else {
          for (const [k, v] of Object.entries(s.params || {})) request.input(k, v);
          last = await request.query(s.text);
        }
      }
      auditLog({ ...auditBase(req, database, action), query: shown, status: 'ok', durationMs: Date.now() - t0 });
      res.json({ ok: true, sql: shown, rows: last.recordset || [], durationMs: Date.now() - t0 });
    } catch (e) {
      auditLog({ ...auditBase(req, database, action), query: shown, status: 'error', error: e.message, code: e.number || null, durationMs: Date.now() - t0 });
      res.status(500).json({ error: e.message, code: e.number || null, hint: permissionHint(e), sql: shown });
    } finally {
      if (own && pool) await pool.close().catch(() => {});
    }
  }

  const jobName = body => {
    const name = String(body?.name || '').trim();
    if (!name) throw badRequest('Job name required');
    if (name.length > 128) throw badRequest('Job name is longer than 128 characters');
    return name;
  };

  // ── Overview ──
  r.get('/overview', async (req, res) => {
    try {
      const server = (await run(req, 'master', SQL.server)).recordset[0] || null;
      const notes = [];
      const soft = async (label, text) => {
        try { return (await run(req, 'master', text)).recordset; }
        catch (e) { notes.push(`${label}: ${e.message}`); return null; }
      };
      const [sysInfo, counts, perfRows, longRunning] = await Promise.all([
        soft('Server info', SQL.sysInfo), soft('Session counts', SQL.counts),
        soft('Performance counters', SQL.perf), soft('Running queries', SQL.longRunning),
      ]);
      let perf = null;
      if (perfRows) {
        const v = name => perfRows.find(x => x.counter_name === name)?.cntr_value;
        const base = Number(v('Buffer cache hit ratio base'));
        perf = {
          page_life_expectancy: v('Page life expectancy') ?? null,
          cache_hit_pct: base > 0 ? Math.round((10000 * Number(v('Buffer cache hit ratio'))) / base) / 100 : null,
          deadlocks: v('Number of Deadlocks/sec') ?? null,
          batch_requests: v('Batch Requests/sec') ?? null,
          memory_used_mb: v('Total Server Memory (KB)') != null ? Math.round(Number(v('Total Server Memory (KB)')) / 1024) : null,
          memory_target_mb: v('Target Server Memory (KB)') != null ? Math.round(Number(v('Target Server Memory (KB)')) / 1024) : null,
        };
      }
      res.json({ server, sys: sysInfo?.[0] || null, counts: counts?.[0] || null, perf, longRunning: longRunning || [], notes });
    } catch (e) {
      fail(res, e);
    }
  });

  // ── Databases ──
  r.get('/databases', async (req, res) => {
    try {
      let rows;
      try { rows = (await run(req, 'master', SQL.databasesWithBackups)).recordset; }
      catch { rows = (await run(req, 'master', SQL.databasesPlain)).recordset; }
      const log = await run(req, 'master', SQL.logUse).then(x => x.recordset).catch(() => []);
      const byName = new Map(log.map(x => [x.name, x]));
      res.json(rows.map(d => {
        const l = byName.get(d.name);
        const used = l && Number(l.size_kb) > 0 ? Math.round((1000 * Number(l.used_kb)) / Number(l.size_kb)) / 10 : null;
        return { ...d, log_used_pct: used };
      }));
    } catch (e) {
      fail(res, e);
    }
  });

  // ── Sessions, queries, waits ──
  r.get('/sessions', (req, res) => read(req, res, SQL.sessions));
  r.get('/queries', (req, res) => read(req, res, topQueriesSql(String(req.query.order || 'cpu'))));
  r.get('/waits', (req, res) => read(req, res, SQL.waits));
  r.post('/session/kill', (req, res) => write(req, res, 'session/kill', () => buildKillSql(req.body)));

  // ── Indexes ──
  r.get('/indexes', (req, res) => {
    let db;
    try { db = needDb(req); } catch (e) { return fail(res, e); }
    const withFragmentation = req.query.fragmentation !== '0' && req.query.fragmentation !== 'false';
    read(req, res, indexesSql(withFragmentation), { db });
  });
  r.get('/missing-indexes', (req, res) => read(req, res, SQL.missingIndexes));
  r.post('/index/maintain', (req, res) => write(req, res, `index/${req.body?.action}`,
    () => buildIndexMaintenanceSql(req.body), { db: req.body?.db, longRunning: true }));
  r.post('/stats/update', (req, res) => write(req, res, 'stats/update',
    () => buildUpdateStatsSql(req.body), { db: req.body?.db, longRunning: true }));

  // ── Backups & Agent jobs ──
  r.get('/backups', (req, res) => read(req, res, SQL.backups, { params: { db: req.query.db ? String(req.query.db) : null } }));
  r.get('/jobs', (req, res) => read(req, res, SQL.jobs));
  r.post('/job/start', (req, res) => write(req, res, 'job/start',
    () => ({ text: 'EXEC msdb.dbo.sp_start_job @job_name = @name', params: { name: jobName(req.body) } })));
  r.post('/job/stop', (req, res) => write(req, res, 'job/stop',
    () => ({ text: 'EXEC msdb.dbo.sp_stop_job @job_name = @name', params: { name: jobName(req.body) } })));

  return r;
}

function registerMssqlAdmin(app, deps) {
  app.use('/api/mssql/sqlserver-admin', buildRouter(req => req.conns.ms, deps));
  app.use('/api/mssql2/sqlserver-admin', buildRouter(req => req.conns.ms2, deps));
  app.use('/api/conn/:id/sqlserver-admin', buildRouter((req, res) => {
    const conn = deps.getConnOr404(req, res);
    if (!conn) return null;
    if (conn.type !== 'mssql') {
      res.status(400).json({ error: 'SQL Server admin tools are only for SQL Server connections.' });
      return null;
    }
    return conn;
  }, deps));
}

module.exports = {
  registerMssqlAdmin,
  msIdent,
  buildKillSql,
  buildIndexMaintenanceSql,
  buildUpdateStatsSql,
  topQueriesSql,
  indexesSql,
  permissionHint,
  BENIGN_WAITS,
};
