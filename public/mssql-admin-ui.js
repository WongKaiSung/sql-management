/* SQL Server Admin window: dashboard, databases, sessions, top queries, waits,
   indexes, missing indexes, backups and Agent jobs, plus the SQL Server entries
   in the sidebar ⋯ menu (index health, scripted REBUILD / UPDATE STATISTICS).

   Talks to <panel API>/sqlserver-admin/* (mssql-admin.js on the server), so it
   works for whichever panel holds the SQL Server connection. The server is the
   safety boundary: read-only profiles are refused there. The disabled buttons
   here are only a courtesy. The views read DMVs, so a login without VIEW SERVER
   STATE sees the server's message plus a hint rather than an empty window.

   Shares the stylesheet of the PostgreSQL admin (PgAdmin.ensureStyles) and uses
   globals from index.html: api, esc, escAttr, showToast, srvApi, srvType,
   panelIds, state, readOnlyState, dynamicPanels, workspacePaneLabel,
   _ledgerConnection, activePanelId, openAppDialog, closeAppDialog, addTab,
   editorFor, tabsState, saveEditorToTab, saveTabs, renderTabs, onDbChange. */
(function () {
  'use strict';

  const TABS = [
    ['dashboard', 'Dashboard', 'layout-dashboard'], ['databases', 'Databases', 'database'], ['sessions', 'Sessions', 'activity'],
    ['queries', 'Top queries', 'gauge'], ['waits', 'Waits', 'hourglass'], ['indexes', 'Indexes', 'key-round'],
    ['missing', 'Missing indexes', 'lightbulb'], ['backups', 'Backups', 'archive'], ['jobs', 'Agent jobs', 'calendar-clock'],
  ];
  const PER_DB = new Set(['indexes']);
  const LIVE = new Set(['dashboard', 'sessions']);
  const ROUTE = { missing: '/missing-indexes' };

  const msa = {
    side: null, tab: 'dashboard', db: '', seq: 0, timer: null,
    data: {}, view: [], sort: {}, filter: {}, opts: {}, dbs: [], status: '',
  };

  // ── Small helpers ──────────────────────────────────────────────────────────
  const $ = id => document.getElementById(id);
  const statusIcon = kind => `<span class="pga-stat pga-stat-${kind}">${Ico.svg(kind === 'crit' ? 'octagon-x' : kind === 'ok' ? 'check' : 'triangle-alert', 'ico-sm')}<span class="sr-only">${kind === 'crit' ? 'Critical' : kind === 'ok' ? 'OK' : 'Warning'}: </span></span>`;
  const qb = name => '[' + String(name).replace(/\]/g, ']]') + ']';
  const readOnly = () => !!readOnlyState[msa.side];
  const base = side => srvApi(side || msa.side) + '/sqlserver-admin';
  const opt = (key, dflt) => (msa.opts[msa.tab + ':' + key] ?? dflt);
  const get = (path, params) => api(base() + path + (params ? '?' + new URLSearchParams(params) : ''));
  const post = (path, body, side) => api(base(side) + path, 'POST', body);

  function fmtNum(v) {
    if (v === null || v === undefined || v === '') return '—';
    const n = Number(v);
    return Number.isFinite(n) ? n.toLocaleString() : String(v);
  }
  function fmtVal(v) {
    if (v === null || v === undefined || v === '') return '<span class="pga-no">—</span>';
    if (v === true) return `<span class="pga-yes">${Ico.svg('check', 'ico-sm')}<span class="sr-only">yes</span></span>`;
    if (v === false) return '<span class="pga-no">·</span>';
    if (typeof v === 'object') return esc(JSON.stringify(v));
    return esc(String(v));
  }
  function plain(v) {
    if (v === null || v === undefined) return '';
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
  }
  function fmtMs(v) {
    const n = Number(v);
    if (v === null || v === undefined || !Number.isFinite(n)) return '—';
    if (n < 1000) return n.toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' ms';
    return fmtSeconds(n / 1000);
  }
  function fmtSeconds(v) {
    const s = Number(v);
    if (v === null || v === undefined || !Number.isFinite(s)) return '—';
    if (s < 60) return (s < 10 ? s.toFixed(1) : Math.round(s)) + ' s';
    if (s < 3600) return Math.floor(s / 60) + ' min ' + Math.round(s % 60) + ' s';
    if (s < 86400) return Math.floor(s / 3600) + ' h ' + Math.round((s % 3600) / 60) + ' min';
    return Math.floor(s / 86400) + ' d ' + Math.round((s % 86400) / 3600) + ' h';
  }
  function fmtMb(v) {
    const n = Number(v);
    if (v === null || v === undefined || !Number.isFinite(n)) return '—';
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' TB';
    if (n >= 1024) return (n / 1024).toFixed(1) + ' GB';
    return n.toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' MB';
  }
  const tag = (text, kind = 'info') => `<span class="pga-tag ${kind}">${esc(text)}</span>`;
  const btn = (act, label, i, { danger = false, write = true, extra = '' } = {}) =>
    `<button type="button" class="btn ${danger ? 'btn-danger' : 'btn-secondary'} btn-sm" data-act="${act}"${i !== undefined ? ` data-i="${i}"` : ''}${write && readOnly() ? ' disabled title="Read-only profile"' : ''}${extra}>${label}</button>`;
  const ageMs = s => { const t = Date.parse(String(s || '').replace(' ', 'T')); return Number.isFinite(t) ? Date.now() - t : Infinity; };
  const DAY = 864e5;

  function cmp(a, b) {
    const an = a === null || a === undefined || a === '', bn = b === null || b === undefined || b === '';
    if (an || bn) return an && bn ? 0 : an ? 1 : -1;
    const x = Number(a), y = Number(b);
    if (typeof a !== 'boolean' && Number.isFinite(x) && Number.isFinite(y)) return x - y;
    return plain(a).localeCompare(plain(b), undefined, { numeric: true, sensitivity: 'base' });
  }

  // Sortable, filterable table. Rows are addressed by index into msa.view, so
  // action buttons carry data-i and handlers look the row up there. Only one
  // table() may be on screen per tab for that reason.
  function table(rows, cols, { actions, rowClass, empty = 'Nothing to show.', filter = true } = {}) {
    let list = rows.slice();
    const q = filter ? String(msa.filter[msa.tab] || '').trim().toLowerCase() : '';
    if (q) list = list.filter(r => cols.some(c => plain(r[c.key]).toLowerCase().includes(q)));
    const sort = msa.sort[msa.tab];
    if (sort) {
      const col = cols.find(c => c.key === sort.key);
      if (col) {
        const val = r => (col.sort ? col.sort(r) : r[col.key]);
        list.sort((a, b) => cmp(val(a), val(b)) * sort.dir);
      }
    }
    msa.view = list;
    if (!list.length) return `<div class="pga-note">${esc(q ? 'No rows match the filter.' : empty)}</div>`;
    const head = (actions ? '<th class="pga-act-col">Actions</th>' : '') + cols.map(c => {
      const mark = sort?.key === c.key ? `<span class="pga-sort">${Ico.svg(sort.dir > 0 ? 'arrow-up' : 'arrow-down', 'ico-sm')}</span>` : '';
      const ariaSort = sort?.key === c.key ? ` aria-sort="${sort.dir > 0 ? 'ascending' : 'descending'}"` : '';
      return `<th data-act="sort" data-key="${escAttr(c.key)}"${ariaSort} title="Sort by ${escAttr(c.label)}">${esc(c.label)}${mark}</th>`;
    }).join('');
    const body = list.map((r, i) => {
      const cls = rowClass ? rowClass(r) : '';
      const act = actions ? `<td class="pga-act-col"><div class="pga-actions">${actions(r, i)}</div></td>` : '';
      const cells = cols.map(c => `<td class="${c.cls || ''}" title="${escAttr((c.title ? c.title(r) : plain(r[c.key])).slice(0, 2000))}">${c.fmt ? c.fmt(r[c.key], r) : fmtVal(r[c.key])}</td>`).join('');
      return `<tr class="${cls}">${act}${cells}</tr>`;
    }).join('');
    return `<div class="pga-count">${list.length.toLocaleString()} row${list.length === 1 ? '' : 's'}</div><table class="result-table pga-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
  }

  // ── Panels / connection context ────────────────────────────────────────────
  function msPanels() {
    return panelIds().filter(side => srvType(side) === 'ms' && state[side]);
  }
  function panelLabel(side) {
    const conn = (typeof _ledgerConnection === 'function' ? _ledgerConnection(side) : {}) || {};
    const name = dynamicPanels[side] ? workspacePaneLabel(side) : (side === 'ms' ? 'SQL Server panel' : 'Right panel');
    const where = conn.server || conn.host ? `${conn.server || conn.host}${conn.user ? ' · ' + conn.user : ''}` : '';
    return where ? `${name} — ${where}` : name;
  }

  async function loadDbNames() {
    try {
      const names = await api(srvApi(msa.side) + '/databases');
      msa.dbs = names.map(n => (typeof n === 'string' ? n : n.name)).filter(Boolean);
    } catch {
      const sel = $(msa.side + 'DbSelect');
      msa.dbs = sel ? [...sel.options].map(o => o.value).filter(Boolean) : [];
    }
    if (!msa.db || !msa.dbs.includes(msa.db)) msa.db = state[msa.side].db || msa.dbs[0] || 'master';
  }

  // ── Changes ────────────────────────────────────────────────────────────────
  function failText(e) { return e.hint ? `${e.message}\n${e.hint}` : e.message; }

  async function change(label, path, body, { confirmText, after, side } = {}) {
    const target = side || msa.side;
    if (readOnlyState[target]) { showToast('Read-only profile: admin changes are blocked.', 'error'); return null; }
    if (confirmText && !confirm(confirmText)) return null;
    setStatus(`${label}…`);
    try {
      const res = await post(path, body, target);
      setStatus('');
      showToast(`${label} — done${res.durationMs !== undefined ? ` in ${fmtMs(res.durationMs)}` : ''}`, 'success');
      if (after) await after(res);
      else if (isOpen()) await load({ quiet: true });
      return res;
    } catch (e) {
      setStatus('');
      showToast(`${label} failed: ${failText(e)}`, 'error', true);
      return null;
    }
  }
  function setStatus(text) {
    msa.status = text;
    const el = $('msaStatus');
    if (el) el.textContent = text;
  }

  function openSqlTab(side, sql, title) {
    addTab(side);
    const tab = tabsState[side].tabs.find(t => t.id === tabsState[side].activeId);
    if (tab && title) tab.name = title;
    const editor = editorFor(side);
    if (editor) { editor.setValue(sql); editor.focus(); }
    saveEditorToTab(side);
    saveTabs(side);
    renderTabs(side);
  }
  // Scripts open in an editor tab, never run, and close the window first.
  function script(sql, title) {
    const side = msa.side;
    close();
    openSqlTab(side, sql, title);
  }

  const stamp = () => new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '').replace(/^(\d{8})(\d{4})$/, '$1_$2');
  function backupScript(db) {
    return `-- Review and edit the path: it is on the SQL Server machine, not in this browser.\n` +
      `-- Add COPY_ONLY to take a backup that leaves the differential/log chain alone.\n` +
      `BACKUP DATABASE ${qb(db)}\nTO DISK = N'D:\\Backups\\${String(db).replace(/[^\w.-]/g, '_')}_${stamp()}.bak'\n` +
      `WITH COMPRESSION, CHECKSUM, STATS = 10, INIT;\n`;
  }
  function createIndexScript(r) {
    const m = /^\[(.*?)\]\.\[(.*?)\]\.\[(.*)\]$/.exec(r.table || '');
    const [, db, schema, table] = m || [null, r.database, 'dbo', String(r.table || '').replace(/[[\]]/g, '')];
    const keys = [r.equality_columns, r.inequality_columns].filter(Boolean).join(', ');
    const slug = (table + '_' + keys).replace(/[[\]]/g, '').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 110);
    return `-- Suggested by the missing-index DMVs for database ${db}. Switch the database picker to ${db} before running.\n` +
      `-- Check overlap with existing indexes and the write cost first. Estimated improvement score: ${fmtNum(r.improvement)}.\n` +
      `CREATE NONCLUSTERED INDEX ${qb('IX_' + slug)}\nON ${qb(schema)}.${qb(table)} (${keys})` +
      (r.included_columns ? `\nINCLUDE (${r.included_columns})` : '') + ';\n';
  }

  // ── Views ──────────────────────────────────────────────────────────────────
  const VIEWS = {};

  VIEWS.dashboard = {
    load: () => get('/overview'),
    toolbar: () => '',
    render(d) {
      const s = d.server || {}, sys = d.sys || {}, c = d.counts || {}, p = d.perf || {};
      const known = v => v !== null && v !== undefined;
      const ple = p.page_life_expectancy, hit = p.cache_hit_pct;
      const tiles = [
        ['SQL Server', [s.product_version, s.product_level].filter(Boolean).join(' '), [s.edition, s.is_clustered ? 'clustered' : '', s.hadr_enabled ? 'Availability Groups on' : ''].filter(Boolean).join(' · ')],
        ['Uptime', known(sys.uptime_minutes) ? fmtSeconds(sys.uptime_minutes * 60) : '—', sys.started_at ? 'since ' + sys.started_at : ''],
        ['Sessions', fmtNum(c.user_sessions), 'user connections'],
        ['Running requests', fmtNum(c.active_requests), 'executing now'],
        ['Blocked requests', fmtNum(c.blocked), c.blocked > 0 ? 'waiting on locks — see Sessions' : 'none', c.blocked > 0 ? 'crit' : ''],
        ['Idle with open transaction', fmtNum(c.idle_in_tx), c.idle_in_tx > 0 ? 'holding locks open' : 'none', c.idle_in_tx > 0 ? 'warn' : ''],
        ['Databases', fmtNum(s.databases), ''],
        ['Memory in use', known(p.memory_used_mb) ? `${fmtNum(p.memory_used_mb)} MB` : '—', known(p.memory_target_mb) ? `target ${fmtNum(p.memory_target_mb)} MB` : ''],
        ['Page life expectancy', known(ple) ? fmtSeconds(ple) : '—', known(ple) && ple < 300 ? 'under 5 min: memory pressure' : 'how long a page stays cached', known(ple) && ple < 300 ? 'warn' : ''],
        ['Buffer cache hit ratio', known(hit) ? hit + '%' : '—', known(hit) && hit < 95 ? 'below 95%' : 'healthy', known(hit) && hit < 95 ? 'warn' : ''],
        ['Deadlocks', fmtNum(p.deadlocks), Number(p.deadlocks) > 0 ? 'since restart' : 'none since restart', Number(p.deadlocks) > 0 ? 'warn' : ''],
        ['Batch requests', fmtNum(p.batch_requests), 'since restart'],
        ['CPU / RAM', known(sys.cpu_count) ? `${sys.cpu_count} cores` : '—', known(sys.physical_memory_mb) ? `${(sys.physical_memory_mb / 1024).toFixed(1)} GB installed` : ''],
        ['Signed in as', s.signed_in_as, s.is_sysadmin ? 'sysadmin' : 'not sysadmin: some views need VIEW SERVER STATE'],
      ];
      const tileHtml = tiles.map(([k, v, sub, cls]) =>
        `<div class="pga-tile ${cls || ''}"><div class="k">${esc(k)}</div><div class="v">${esc(v || '—')}</div><div class="s">${cls ? statusIcon(cls === 'crit' ? 'crit' : 'warn') : ''}${esc(sub || '')}</div></div>`).join('');
      const notes = (d.notes || []).length
        ? `<div class="pga-note">${statusIcon('warn')}<b>Some live metrics are unavailable.</b> A login with <code>VIEW SERVER STATE</code> sees everything.<br>${(d.notes || []).map(n => esc(n)).join('<br>')}</div>`
        : '';
      const long = table(d.longRunning || [], [
        { key: 'session_id', label: 'Session' }, { key: 'user', label: 'User' }, { key: 'database', label: 'Database' },
        { key: 'status', label: 'Status' }, { key: 'command', label: 'Command' },
        { key: 'elapsed_ms', label: 'Running for', fmt: v => esc(fmtMs(v)) },
        { key: 'wait_type', label: 'Waiting on' },
        { key: 'blocked_by', label: 'Blocked by', fmt: v => (Number(v) ? tag(v, 'crit') : '<span class="pga-no">—</span>') },
        { key: 'query', label: 'Query', cls: 'pga-code pga-wide' },
      ], {
        filter: false, empty: 'No queries running right now.',
        actions: (r, i) => btn('kill', 'Kill', i, { danger: true }) + btn('openSql', 'Open', i, { write: false }),
      });
      return `<div class="pga-tiles">${tileHtml}</div>${notes}<div class="pga-section">Longest-running requests</div>${long}` +
        `<div class="pga-note">${esc(s.version || '')}</div>`;
    },
  };

  VIEWS.databases = {
    load: () => get('/databases'),
    toolbar: () => filterBox('Filter databases'),
    render(rows) {
      // last_full_backup is absent (not null) when msdb could not be read, in
      // which case backup findings are skipped rather than reported as missing.
      const findings = r => {
        const out = [];
        const user = r.name !== 'tempdb' && r.state === 'ONLINE';
        if (user && 'last_full_backup' in r) {
          if (ageMs(r.last_full_backup) > 7 * DAY) out.push(['no full backup in 7 days', 'crit']);
          if (r.recovery_model === 'FULL' && ageMs(r.last_log_backup) > DAY) out.push(['FULL recovery, no log backup in 24 h', 'warn']);
        }
        if (Number(r.log_used_pct) >= 80) out.push([`log ${r.log_used_pct}% full`, 'warn']);
        if (r.log_reuse_wait && r.log_reuse_wait !== 'NOTHING' && Number(r.log_used_pct) >= 50) out.push([`log waiting on ${r.log_reuse_wait}`, 'warn']);
        if (r.is_auto_shrink_on) out.push(['auto-shrink on', 'warn']);
        if (r.is_auto_close_on) out.push(['auto-close on', 'warn']);
        if (user && r.page_verify && r.page_verify !== 'CHECKSUM') out.push([`page verify ${r.page_verify}`, 'warn']);
        return out;
      };
      const worst = r => { const f = findings(r); return f.some(x => x[1] === 'crit') ? 2 : f.length ? 1 : 0; };
      return table(rows, [
        { key: 'name', label: 'Database', fmt: (v, r) => `<b>${esc(v)}</b>${r.database_id <= 4 ? tag('system') : ''}${r.state !== 'ONLINE' ? tag(r.state, 'crit') : ''}${r.is_read_only ? tag('read-only') : ''}${v === state[msa.side].db ? tag('in use by panel') : ''}` },
        { key: 'findings', label: 'Findings', cls: 'pga-wide', sort: worst, title: r => findings(r).map(f => f[0]).join('; '), fmt: (_, r) => findings(r).map(([t, k]) => tag(t, k)).join('') || `<span class="pga-yes">${Ico.svg('check', 'ico-sm')}<span class="sr-only">no findings</span></span>` },
        { key: 'recovery_model', label: 'Recovery' },
        { key: 'data_mb', label: 'Data', fmt: v => esc(fmtMb(v)) },
        { key: 'log_mb', label: 'Log', fmt: v => esc(fmtMb(v)) },
        { key: 'log_used_pct', label: 'Log used', fmt: v => (v === null || v === undefined ? '—' : esc(v + '%')) },
        { key: 'last_full_backup', label: 'Last full backup', fmt: (v, r) => ('last_full_backup' in r ? (v ? esc(v) : tag('never', 'warn')) : '<span class="pga-no">no access to msdb</span>') },
        { key: 'last_diff_backup', label: 'Last diff backup' },
        { key: 'last_log_backup', label: 'Last log backup' },
        { key: 'compatibility_level', label: 'Compat.' },
        { key: 'owner', label: 'Owner' },
        { key: 'collation', label: 'Collation' },
      ], {
        rowClass: r => (worst(r) === 2 ? 'pga-row-crit' : ''),
        actions: (r, i) => (r.state === 'ONLINE' ? btn('useDb', 'Use', i, { write: false }) + btn('dbIndexes', 'Indexes', i, { write: false }) : '') +
          btn('scriptBackup', 'Script BACKUP', i, { write: false }) + btn('scriptCheckdb', 'Script CHECKDB', i, { write: false }),
      });
    },
  };

  VIEWS.sessions = {
    load: () => get('/sessions'),
    toolbar: () => filterBox('Filter sessions') + checkbox('hideIdle', 'Hide idle (keeps ones holding a transaction)', true) + checkbox('blockedOnly', 'Only blocking / blocked', false),
    render(rows) {
      const blockers = new Set(rows.map(r => Number(r.blocked_by)).filter(Boolean));
      const head = r => blockers.has(r.session_id) && !Number(r.blocked_by);
      let list = rows;
      if (opt('hideIdle', true)) list = list.filter(r => !(r.status === 'sleeping' && !Number(r.open_tx)));
      if (opt('blockedOnly', false)) list = list.filter(r => Number(r.blocked_by) || blockers.has(r.session_id));
      return table(list, [
        { key: 'session_id', label: 'Session', fmt: (v, r) => `${esc(v)}${head(r) ? tag('head blocker', 'crit') : ''}` },
        { key: 'status', label: 'Status', fmt: v => (v === 'running' ? tag('running') : v === 'suspended' ? tag('suspended', 'warn') : fmtVal(v)) },
        { key: 'user', label: 'User' }, { key: 'host', label: 'Host' }, { key: 'application', label: 'Application' },
        { key: 'database', label: 'Database' }, { key: 'command', label: 'Command' },
        { key: 'wait_type', label: 'Waiting on', fmt: (v, r) => (v ? esc(`${v} (${fmtMs(r.wait_ms)})`) : '<span class="pga-no">—</span>') },
        { key: 'blocked_by', label: 'Blocked by', fmt: v => (Number(v) ? tag(v, 'crit') : '<span class="pga-no">—</span>') },
        { key: 'elapsed_ms', label: 'Running for', fmt: v => (v === null || v === undefined ? '<span class="pga-no">—</span>' : esc(fmtMs(v))) },
        { key: 'idle_seconds', label: 'Idle for', fmt: v => (v === null || v === undefined ? '<span class="pga-no">—</span>' : esc(fmtSeconds(v))) },
        { key: 'open_tx', label: 'Open tx', fmt: v => (Number(v) ? tag(v, 'warn') : '<span class="pga-no">0</span>') },
        { key: 'cpu_ms', label: 'CPU', fmt: v => esc(fmtMs(v)) },
        { key: 'reads', label: 'Reads', fmt: fmtNum }, { key: 'writes', label: 'Writes', fmt: fmtNum },
        { key: 'connected_seconds', label: 'Connected for', fmt: v => esc(fmtSeconds(v)) },
        { key: 'query', label: 'Query', cls: 'pga-code pga-wide' },
      ], {
        empty: 'No sessions match.',
        rowClass: r => (Number(r.blocked_by) ? 'pga-row-crit' : head(r) ? 'pga-row-crit' : r.status === 'sleeping' && Number(r.open_tx) ? 'pga-row-warn' : ''),
        actions: (r, i) => btn('kill', 'Kill', i, { danger: true }) + (r.query ? btn('openSql', 'Open', i, { write: false }) : ''),
      });
    },
  };

  const QUERY_ORDERS = [['cpu', 'Total CPU'], ['duration', 'Total duration'], ['reads', 'Logical reads'], ['executions', 'Executions'], ['avg_cpu', 'Average CPU'], ['avg_duration', 'Average duration']];
  VIEWS.queries = {
    load: () => get('/queries', { order: opt('order', 'cpu') }),
    toolbar: () => filterBox('Filter queries') +
      `<label class="pga-check">Sort by <select data-opt="order" aria-label="Sort queries by">${QUERY_ORDERS.map(([k, l]) => `<option value="${k}"${k === opt('order', 'cpu') ? ' selected' : ''}>${l}</option>`).join('')}</select></label>`,
    render(rows) {
      return `<div class="pga-note">From the plan cache: totals reset when SQL Server restarts and plans that were evicted are forgotten.</div>` + table(rows, [
        { key: 'executions', label: 'Runs', fmt: fmtNum },
        { key: 'total_cpu_ms', label: 'Total CPU', fmt: v => esc(fmtMs(v)) },
        { key: 'avg_cpu_ms', label: 'Avg CPU', fmt: v => esc(fmtMs(v)) },
        { key: 'total_ms', label: 'Total time', fmt: v => esc(fmtMs(v)) },
        { key: 'avg_ms', label: 'Avg time', fmt: v => esc(fmtMs(v)) },
        { key: 'total_reads', label: 'Total reads', fmt: fmtNum },
        { key: 'avg_reads', label: 'Avg reads', fmt: fmtNum },
        { key: 'last_run', label: 'Last run' },
        { key: 'database', label: 'Database' },
        { key: 'query', label: 'Query', cls: 'pga-code pga-wide' },
      ], {
        empty: 'The plan cache is empty.',
        actions: (r, i) => btn('openSql', 'Open', i, { write: false }),
      });
    },
  };

  const WAIT_HINTS = [
    [/^CXPACKET$|^CXCONSUMER$/, 'Parallel threads waiting on each other. Often harmless; review MAXDOP and cost threshold for parallelism.'],
    [/^PAGEIOLATCH_/, 'Reading data pages from disk: slow storage, missing indexes, or too little memory.'],
    [/^WRITELOG$/, 'Waiting for the transaction log to flush: log disk latency, or very many tiny commits.'],
    [/^LCK_M_/, 'Blocking: sessions waiting for locks held by others. See Sessions.'],
    [/^ASYNC_NETWORK_IO$/, 'The client is slow to take results, or is fetching far too many rows.'],
    [/^SOS_SCHEDULER_YIELD$/, 'CPU pressure: queries keep using their whole time slice.'],
    [/^RESOURCE_SEMAPHORE$/, 'Queries queued for a memory grant: look for big sorts and hash joins.'],
    [/^THREADPOOL$/, 'Out of worker threads: severe blocking or too many concurrent requests.'],
    [/^PAGELATCH_/, 'In-memory page contention, often tempdb allocation or a hot last page.'],
    [/^(ASYNC_)?IO_COMPLETION$/, 'Non-data-page I/O such as sorts spilling or backups.'],
    [/^HADR_SYNC_COMMIT$/, 'Commits waiting for the Availability Group secondary to harden the log.'],
    [/^BACKUP(IO|BUFFER)$/, 'Backup throughput: the backup target is the bottleneck.'],
    [/^PREEMPTIVE_/, 'SQL Server calling out to the OS (linked servers, external code).'],
    [/^LATCH_/, 'Internal latch contention.'],
    [/^DTC/, 'Distributed transactions waiting on the coordinator.'],
  ];
  const waitHint = w => (WAIT_HINTS.find(([re]) => re.test(w)) || [])[1] || '';

  VIEWS.waits = {
    load: () => get('/waits'),
    toolbar: () => filterBox('Filter waits'),
    render(rows) {
      const total = rows.reduce((a, r) => a + Number(r.wait_time_ms || 0), 0);
      const top = Math.max(1, ...rows.map(r => Number(r.pct) || 0));
      const signal = rows.reduce((a, r) => a + Number(r.signal_ms || 0), 0);
      const sigPct = total ? Math.round((100 * signal) / total) : 0;
      const note = `<div class="pga-note">Cumulative since the last restart (or stats clear), with idle background waits removed. Signal waits are ${sigPct}% of these${sigPct > 25 ? ` ${statusIcon('warn')}<b>over 25% suggests CPU pressure</b>` : ''}.</div>`;
      return note + table(rows, [
        { key: 'wait_type', label: 'Wait type', fmt: v => `<b>${esc(v)}</b>` },
        { key: 'pct', label: 'Share', fmt: v => `<span class="msa-bar" title="${escAttr(v + '%')}"><i style="width:${Math.min(100, (100 * (Number(v) || 0)) / top)}%"></i></span> ${esc(v)}%` },
        { key: 'wait_time_ms', label: 'Total wait', fmt: v => esc(fmtMs(v)) },
        { key: 'resource_ms', label: 'Resource', fmt: v => esc(fmtMs(v)) },
        { key: 'signal_ms', label: 'Signal (CPU)', fmt: v => esc(fmtMs(v)) },
        { key: 'tasks', label: 'Waits', fmt: fmtNum },
        { key: 'avg', label: 'Average', sort: r => Number(r.wait_time_ms) / Math.max(1, Number(r.tasks)), fmt: (_, r) => esc(fmtMs(Number(r.wait_time_ms) / Math.max(1, Number(r.tasks)))) },
        { key: 'hint', label: 'What it usually means', cls: 'pga-wide', sort: r => waitHint(r.wait_type), fmt: (_, r) => esc(waitHint(r.wait_type)) || '<span class="pga-no">—</span>' },
      ], { empty: 'No waits recorded.' });
    },
  };

  VIEWS.indexes = {
    load: () => get('/indexes', { db: msa.db, fragmentation: opt('fragmentation', true) ? '1' : '0' }),
    toolbar: () => dbPicker() + filterBox('Filter indexes') +
      checkbox('fragmentation', 'Measure fragmentation', true) + checkbox('fragOnly', 'Only fragmented (≥ 10%)', false) +
      checkbox('unusedOnly', 'Only unused', false) + checkbox('online', 'Rebuild ONLINE', false) +
      btn('dbStats', 'Update statistics (database)'),
    render(rows) {
      const unused = r => r.type === 'NONCLUSTERED' && !r.is_unique && !r.is_primary &&
        !Number(r.seeks) && !Number(r.scans) && !Number(r.lookups);
      const frag = r => (r.fragmentation === null || r.fragmentation === undefined ? null : Number(r.fragmentation));
      let list = rows;
      if (opt('fragOnly', false)) list = list.filter(r => (frag(r) ?? 0) >= 10 && Number(r.pages) >= 100);
      if (opt('unusedOnly', false)) list = list.filter(unused);
      const note = `<div class="pga-note">Fragmentation is read in LIMITED mode and only advised for indexes of 1,000 pages (8 MB) or more: under 30% reorganize, over 30% rebuild. Usage counters restart with SQL Server, so "unused" means unused <i>since the last restart</i>.</div>`;
      return note + table(list, [
        { key: 'index', label: 'Index', fmt: (v, r) => `<b>${esc(v)}</b>${r.is_primary ? tag('primary key') : r.is_unique ? tag('unique') : ''}${r.is_disabled ? tag('disabled', 'crit') : ''}${unused(r) ? tag(Number(r.updates) ? 'unused, still written' : 'unused', 'warn') : ''}` },
        { key: 'table', label: 'Table', fmt: (v, r) => `${esc(r.schema)}.${esc(v)}` },
        { key: 'type', label: 'Type', fmt: v => esc(String(v || '').toLowerCase()) },
        { key: 'size_mb', label: 'Size', fmt: v => esc(fmtMb(v)) },
        { key: 'row_count', label: 'Rows', fmt: fmtNum },
        { key: 'fragmentation', label: 'Fragmented', fmt: (v, r) => {
          if (frag(r) === null) return '<span class="pga-no">—</span>';
          const big = Number(r.pages) >= 1000;
          return esc(frag(r) + '%') + (big && frag(r) >= 30 ? tag('rebuild', 'crit') : big && frag(r) >= 10 ? tag('reorganize', 'warn') : '');
        } },
        { key: 'seeks', label: 'Seeks', fmt: fmtNum }, { key: 'scans', label: 'Scans', fmt: fmtNum },
        { key: 'lookups', label: 'Lookups', fmt: fmtNum }, { key: 'updates', label: 'Writes', fmt: fmtNum },
      ], {
        empty: 'No indexes in this database.',
        actions: (r, i) => (r.is_disabled ? '' : btn('indexRebuild', 'Rebuild', i) + btn('indexReorg', 'Reorganize', i)) +
          btn('tableStats', 'Stats', i),
      });
    },
  };

  VIEWS.missing = {
    load: () => get(ROUTE.missing),
    toolbar: () => filterBox('Filter suggestions'),
    render(rows) {
      return `<div class="pga-note">What the optimizer wished it had since the last restart. Treat these as hints: they ignore existing indexes and the cost of maintaining a new one on writes.</div>` + table(rows, [
        { key: 'improvement', label: 'Score', fmt: fmtNum },
        { key: 'database', label: 'Database' },
        { key: 'table', label: 'Table' },
        { key: 'equality_columns', label: 'Equality', cls: 'pga-code' },
        { key: 'inequality_columns', label: 'Inequality', cls: 'pga-code' },
        { key: 'included_columns', label: 'Include', cls: 'pga-code pga-wide' },
        { key: 'avg_user_impact', label: 'Impact', fmt: v => (v === null || v === undefined ? '—' : esc(v + '%')) },
        { key: 'user_seeks', label: 'Seeks', fmt: fmtNum }, { key: 'user_scans', label: 'Scans', fmt: fmtNum },
        { key: 'avg_cost', label: 'Avg cost' },
        { key: 'last_seek', label: 'Last seek' },
      ], {
        empty: 'No missing-index suggestions.',
        actions: (r, i) => btn('scriptMissing', 'Script CREATE INDEX', i, { write: false }),
      });
    },
  };

  VIEWS.backups = {
    load: () => get('/backups', opt('backupDb', '') ? { db: opt('backupDb', '') } : undefined),
    toolbar() {
      const cur = opt('backupDb', '');
      return `<label class="pga-check">Database <select data-opt="backupDb" aria-label="Database"><option value="">All databases</option>${msa.dbs.map(n => `<option${n === cur ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select></label>` + filterBox('Filter backups');
    },
    render(rows) {
      return table(rows, [
        { key: 'database', label: 'Database', fmt: v => `<b>${esc(v)}</b>` },
        { key: 'type', label: 'Type', fmt: v => tag(v, v === 'Full' ? 'info' : '') },
        { key: 'finished', label: 'Finished' },
        { key: 'seconds', label: 'Took', fmt: v => esc(fmtSeconds(v)) },
        { key: 'size_mb', label: 'Size', fmt: v => esc(fmtMb(v)) },
        { key: 'compressed_mb', label: 'Compressed', fmt: v => esc(fmtMb(v)) },
        { key: 'is_copy_only', label: 'Copy-only' },
        { key: 'user_name', label: 'By' },
        { key: 'device', label: 'Target', cls: 'pga-code pga-wide' },
      ], { empty: 'No backup history in msdb. Backups made by tools that do not record to msdb will not appear here.' });
    },
  };

  VIEWS.jobs = {
    load: () => get('/jobs'),
    toolbar: () => filterBox('Filter jobs') + checkbox('failedOnly', 'Only failed', false),
    render(rows) {
      const list = opt('failedOnly', false) ? rows.filter(r => r.last_outcome === 'Failed') : rows;
      return table(list, [
        { key: 'name', label: 'Job', fmt: (v, r) => `<b>${esc(v)}</b>${r.enabled ? '' : tag('disabled')}${r.running ? tag('running') : ''}` },
        { key: 'last_outcome', label: 'Last result', fmt: v => tag(v || 'Unknown', v === 'Failed' ? 'crit' : v === 'Succeeded' ? 'info' : 'warn') },
        { key: 'last_run', label: 'Last run' },
        { key: 'last_seconds', label: 'Took', fmt: v => (v === null || v === undefined ? '—' : esc(fmtSeconds(v))) },
        { key: 'next_run', label: 'Next run' },
        { key: 'category', label: 'Category' }, { key: 'owner', label: 'Owner' },
        { key: 'message', label: 'Last message', cls: 'pga-wide' },
      ], {
        empty: 'No SQL Server Agent jobs (or the Agent is not available on this edition).',
        rowClass: r => (r.last_outcome === 'Failed' && r.enabled ? 'pga-row-crit' : ''),
        actions: (r, i) => (r.running ? btn('jobStop', 'Stop', i, { danger: true }) : btn('jobStart', 'Start', i)),
      });
    },
  };

  // ── Toolbar widgets ────────────────────────────────────────────────────────
  function filterBox(placeholder) {
    return `<input type="search" data-filter aria-label="${escAttr(placeholder)}" placeholder="${escAttr(placeholder)}" value="${escAttr(msa.filter[msa.tab] || '')}">`;
  }
  function checkbox(key, label, dflt) {
    return `<label class="pga-check"><input type="checkbox" data-opt="${key}"${opt(key, dflt) ? ' checked' : ''}> ${esc(label)}</label>`;
  }
  function dbPicker() {
    const names = msa.dbs.includes(msa.db) ? msa.dbs : [msa.db, ...msa.dbs];
    return `<label class="pga-check">Database <select data-opt="db" aria-label="Database">${names.map(n => `<option${n === msa.db ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select></label>`;
  }

  // ── Rendering ──────────────────────────────────────────────────────────────
  function renderHeader() {
    const sel = $('msaPanel');
    const panels = msPanels();
    sel.innerHTML = panels.map(s => `<option value="${escAttr(s)}"${s === msa.side ? ' selected' : ''}>${esc(panelLabel(s))}</option>`).join('');
    sel.hidden = panels.length < 2;
    $('msaMeta').innerHTML = (panels.length < 2 ? esc(panelLabel(msa.side)) + ' ' : '') +
      (readOnly() ? '<span class="pga-badge ro" title="Changes are blocked by the server for this profile">Read-only</span>' : '<span class="pga-badge">Writable</span>');
    document.querySelectorAll('#msAdminModal .pga-tab').forEach(b => {
      const on = b.dataset.tab === msa.tab;
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
    });
    $('msaLiveWrap').hidden = !LIVE.has(msa.tab);
  }
  function renderToolbar() {
    const view = VIEWS[msa.tab];
    $('msaToolbar').innerHTML = (view.toolbar ? view.toolbar() : '') + `<span class="pga-status" id="msaStatus" role="status">${esc(msa.status)}</span>`;
  }
  function renderBody() {
    const data = msa.data[msa.tab];
    if (data === undefined) return;
    const body = $('msaBody');
    const scroll = body.scrollTop;
    body.innerHTML = VIEWS[msa.tab].render(data);
    body.scrollTop = scroll;
  }

  async function load({ quiet = false } = {}) {
    const tab = msa.tab;
    const seq = ++msa.seq;
    if (!quiet) $('msaBody').innerHTML = '<div class="pga-note">Loading…</div>';
    try {
      const data = await VIEWS[tab].load();
      if (seq !== msa.seq || tab !== msa.tab) return;
      msa.data[tab] = data;
      renderBody();
    } catch (e) {
      if (seq !== msa.seq) return;
      $('msaBody').innerHTML = `<div class="error-box" style="margin:12px"><div class="err-msg">${esc(e.message)}</div>${e.hint ? `<div class="err-hint">${esc(e.hint)}</div>` : ''}</div>`;
    }
  }

  function setTab(tab) {
    if (!VIEWS[tab]) return;
    msa.tab = tab;
    renderHeader();
    renderToolbar();
    const cached = msa.data[tab] !== undefined && !PER_DB.has(tab);
    if (cached) renderBody();
    load({ quiet: cached });
    syncLive();
  }

  async function setPanel(side) {
    msa.side = side;
    msa.data = {};
    msa.db = state[side].db || '';
    renderHeader();
    renderToolbar();
    $('msaBody').innerHTML = '<div class="pga-note">Connecting…</div>';
    const names = loadDbNames().then(() => { if (msa.side === side) renderToolbar(); });
    if (PER_DB.has(msa.tab) && !msa.db) await names;
    load({ quiet: true });
  }

  function syncLive() {
    clearInterval(msa.timer);
    msa.timer = null;
    if (!$('msaLive').checked || !LIVE.has(msa.tab)) return;
    msa.timer = setInterval(() => {
      if (!isOpen()) { clearInterval(msa.timer); msa.timer = null; return; }
      if (LIVE.has(msa.tab) && !document.hidden) load({ quiet: true });
    }, 5000);
  }

  // ── Actions (event delegation) ─────────────────────────────────────────────
  const ACTIONS = {
    sort(_, el) {
      const key = el.dataset.key;
      const cur = msa.sort[msa.tab];
      msa.sort[msa.tab] = cur?.key === key ? { key, dir: -cur.dir } : { key, dir: 1 };
      renderBody();
    },
    kill(row) {
      change(`Kill session ${row.session_id}`, '/session/kill', { sessionId: row.session_id }, {
        confirmText: `Kill session ${row.session_id}${row.user ? ' (' + row.user + ')' : ''}?\n\nIts connection is closed and its open transaction is rolled back. A large transaction can take as long to roll back as it ran.`,
      });
    },
    openSql(row) {
      const text = String(row.query || '').trim();
      if (!text) { showToast('No SQL text is available for this row.', 'info'); return; }
      script(text + '\n', row.session_id ? `Session ${row.session_id}` : 'Query');
    },

    // Databases
    useDb(row) {
      const sel = $(msa.side + 'DbSelect');
      if (sel) sel.value = row.name;
      onDbChange(msa.side, row.name);
      showToast(`Panel switched to ${row.name}`, 'success');
      renderBody();
    },
    dbIndexes(row) { msa.db = row.name; setTab('indexes'); },
    scriptBackup: row => script(backupScript(row.name), `BACKUP ${row.name}`),
    scriptCheckdb: row => script(`-- Reads every page: run it off-peak. REPAIR options are deliberately not included.\nDBCC CHECKDB (N'${String(row.name).replace(/'/g, "''")}') WITH NO_INFOMSGS, ALL_ERRORMSGS;\n`, `CHECKDB ${row.name}`),

    // Indexes
    indexRebuild(row) {
      const online = !!opt('online', false);
      change(`Rebuild ${row.index}`, '/index/maintain', { db: msa.db, schema: row.schema, table: row.table, index: row.index, action: 'rebuild', online }, {
        confirmText: `Rebuild ${row.index} on ${row.schema}.${row.table}?\n\n` +
          (online ? 'ONLINE = ON keeps the table readable and writable but needs Enterprise (or Azure SQL).' : 'An offline rebuild blocks writes to the table (and reads that use this index) until it finishes.') +
          '\nIt runs with the long maintenance timeout.',
      });
    },
    indexReorg(row) {
      change(`Reorganize ${row.index}`, '/index/maintain', { db: msa.db, schema: row.schema, table: row.table, index: row.index, action: 'reorganize' });
    },
    tableStats(row) {
      change(`Update statistics on ${row.schema}.${row.table}`, '/stats/update', { db: msa.db, schema: row.schema, table: row.table }, { after: () => {} });
    },
    dbStats() {
      change(`Update statistics in ${msa.db}`, '/stats/update', { db: msa.db }, {
        confirmText: `Run sp_updatestats on ${msa.db}?\n\nIt refreshes only the statistics that have changed, but can still take a while on a big database.`,
        after: () => {},
      });
    },
    scriptMissing: row => script(createIndexScript(row), 'CREATE INDEX'),

    // Agent jobs
    jobStart(row) {
      change(`Start job ${row.name}`, '/job/start', { name: row.name }, { confirmText: `Start SQL Server Agent job "${row.name}" now?` });
    },
    jobStop(row) {
      change(`Stop job ${row.name}`, '/job/stop', { name: row.name }, { confirmText: `Stop the running job "${row.name}"?` });
    },
  };

  // ── DOM ────────────────────────────────────────────────────────────────────
  const CSS = `
  .msa-bar { display: inline-block; width: 70px; height: 6px; border-radius: 3px; background: var(--border-soft, var(--border)); vertical-align: middle; overflow: hidden; margin-right: 4px; }
  .msa-bar > i { display: block; height: 100%; background: var(--ms-accent, var(--blue)); }
  .pga-table td.pga-act-col { max-width: none; overflow: visible; }
  .err-hint { margin-top: 6px; color: var(--text-muted); font-size: 12px; }`;

  function ensureDom() {
    if ($('msAdminModal')) return;
    if (window.PgAdmin?.ensureStyles) window.PgAdmin.ensureStyles();
    const style = document.createElement('style');
    style.id = 'msAdminStyles';
    style.textContent = CSS;
    document.head.appendChild(style);
    const wrap = document.createElement('div');
    wrap.innerHTML = `
    <div id="msAdminModal" class="modal-overlay" role="dialog" aria-modal="true" aria-labelledby="msAdminTitle" tabindex="-1" style="display:none">
      <div class="modal pga-modal">
        <div class="modal-header">
          <h3 id="msAdminTitle">${Ico.svg('server-cog', 'ico-lg')}SQL Server Admin</h3>
          <select id="msaPanel" aria-label="SQL Server connection"></select>
          <span class="pga-head-meta" id="msaMeta"></span>
          <span style="flex:1"></span>
          <label class="pga-head-meta" id="msaLiveWrap"><input type="checkbox" id="msaLive"> Auto-refresh every 5 s</label>
          <button type="button" class="btn btn-secondary btn-sm" data-act="refresh">${Ico.svg('refresh-cw')}Refresh</button>
          <button type="button" class="btn btn-secondary btn-sm" data-act="close" aria-label="Close SQL Server admin">${Ico.svg('x')}</button>
        </div>
        <div class="pga-tabs" role="tablist" aria-label="Admin sections">
          ${TABS.map(([id, label, icon]) => `<button type="button" role="tab" class="pga-tab" data-tab="${id}" aria-selected="false" aria-controls="msaBody">${Ico.svg(icon, 'ico-sm')}${label}</button>`).join('')}
        </div>
        <div class="pga-toolbar" id="msaToolbar"></div>
        <div class="pga-body" id="msaBody" role="tabpanel" tabindex="0"></div>
      </div>
    </div>`;
    const modal = wrap.firstElementChild;
    document.body.appendChild(modal);

    modal.addEventListener('click', e => {
      if (e.target === modal) { close(); return; }
      const tabBtn = e.target.closest('.pga-tab');
      if (tabBtn) { setTab(tabBtn.dataset.tab); return; }
      const el = e.target.closest('[data-act]');
      if (!el || el.disabled) return;
      const act = el.dataset.act;
      if (act === 'close') return close();
      if (act === 'refresh') return load({ quiet: true });
      const fn = ACTIONS[act];
      if (!fn) return;
      e.preventDefault();
      const row = el.dataset.i !== undefined ? msa.view[Number(el.dataset.i)] : null;
      fn(row, el, e);
    });
    modal.addEventListener('keydown', e => {
      const tabBtn = e.target.closest('.pga-tab');
      if (!tabBtn || (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft')) return;
      const ids = TABS.map(t => t[0]);
      const next = ids[(ids.indexOf(tabBtn.dataset.tab) + (e.key === 'ArrowRight' ? 1 : ids.length - 1)) % ids.length];
      setTab(next);
      modal.querySelector(`.pga-tab[data-tab="${next}"]`)?.focus();
    });
    modal.addEventListener('input', e => {
      if (!e.target.matches('[data-filter]')) return;
      msa.filter[msa.tab] = e.target.value;
      renderBody();
    });
    modal.addEventListener('submit', e => e.preventDefault());
    modal.addEventListener('change', e => {
      const t = e.target;
      if (t.id === 'msaPanel') { setPanel(t.value); return; }
      if (t.id === 'msaLive') { syncLive(); return; }
      if (!t.matches('[data-opt]')) return;
      const key = t.dataset.opt;
      if (key === 'db') { msa.db = t.value; renderToolbar(); load(); return; }
      msa.opts[msa.tab + ':' + key] = t.type === 'checkbox' ? t.checked : t.value;
      // These change what the server returns, not just how it is shown.
      if (key === 'order' || key === 'fragmentation' || key === 'backupDb') { load(); return; }
      renderBody();
    });
  }

  function isOpen() {
    const m = $('msAdminModal');
    return !!m && m.style.display !== 'none';
  }

  async function open({ side, tab, filter } = {}) {
    const panels = msPanels();
    if (!panels.length) {
      showToast('No SQL Server connection open. Switch a panel to SQL Server first.', 'error');
      return;
    }
    ensureDom();
    const pick = side && panels.includes(side) ? side
      : panels.includes(activePanelId) ? activePanelId : panels[0];
    if (tab && VIEWS[tab]) msa.tab = tab;
    if (filter !== undefined) msa.filter[msa.tab] = filter;
    openAppDialog('msAdminModal');
    await setPanel(pick);
    syncLive();
  }

  function close() {
    clearInterval(msa.timer);
    msa.timer = null;
    if (isOpen()) closeAppDialog('msAdminModal');
  }

  // ── Sidebar ⋯ menu entries for SQL Server tables ───────────────────────────
  // Scripts open in a new editor tab for review; nothing here runs on click.
  function objectMenuItems(side, kind, schema, name) {
    if (srvType(side) !== 'ms' || kind !== 'table') return [];
    const target = `${qb(schema)}.${qb(name)}`;
    return [
      { label: 'Index health in SQL Server Admin', icon: 'key-round', act: () => open({ side, tab: 'indexes', filter: name }) },
      { label: 'Script REBUILD indexes', icon: 'key-round', act: () => openSqlTab(side, `-- Offline rebuild blocks writes while it runs. Add WITH (ONLINE = ON) on Enterprise.\nALTER INDEX ALL ON ${target} REBUILD;\n`, `REBUILD ${name}`) },
      { label: 'Script UPDATE STATISTICS', icon: 'chart-column', act: () => openSqlTab(side, `UPDATE STATISTICS ${target};\n`, `STATS ${name}`) },
    ];
  }

  window.MsAdmin = { open, close, objectMenuItems };
})();
