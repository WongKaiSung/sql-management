/* PostgreSQL Admin window: dashboard, databases, roles, sessions, locks,
   maintenance, indexes, settings, extensions and backup, plus the PostgreSQL
   entries in the sidebar ⋯ menu (Script CREATE/DROP, VACUUM, ANALYZE, REINDEX).

   Talks to <panel API>/admin/* (pg-admin.js on the server), so it works for
   whichever panel holds the PostgreSQL connection. The server is the safety
   boundary: read-only profiles are refused there. The disabled buttons here
   are only a courtesy.

   Uses globals from index.html: api, esc, escAttr, showToast, srvApi, srvType,
   panelIds, state, readOnlyState, dynamicPanels, workspacePaneLabel,
   _ledgerConnection, activePanelId, openAppDialog, closeAppDialog, addTab,
   editorFor, tabsState, saveEditorToTab, saveTabs, renderTabs, onDbChange. */
(function () {
  'use strict';

  const TABS = [
    ['dashboard', 'Dashboard', 'layout-dashboard'], ['databases', 'Databases', 'database'], ['roles', 'Roles', 'users'],
    ['sessions', 'Sessions', 'activity'], ['locks', 'Locks', 'lock'], ['queries', 'Queries', 'gauge'], ['maintenance', 'Maintenance', 'wrench'],
    ['indexes', 'Indexes', 'key-round'], ['settings', 'Settings', 'sliders-horizontal'], ['extensions', 'Extensions', 'puzzle'],
    ['backup', 'Backup', 'archive'],
  ];
  const PER_DB = new Set(['queries', 'maintenance', 'indexes', 'extensions', 'backup']);
  const LIVE = new Set(['dashboard', 'sessions', 'locks']);
  const ROLE_FLAGS = [
    ['login', 'Can log in'], ['superuser', 'Superuser'], ['createdb', 'Create databases'],
    ['createrole', 'Create roles'], ['inherit', 'Inherit privileges'],
    ['replication', 'Replication'], ['bypassrls', 'Bypass RLS'],
  ];

  const pga = {
    side: null, tab: 'dashboard', db: '', seq: 0, timer: null,
    data: {}, view: [], sort: {}, filter: {}, opts: {}, form: null,
    dbs: [], roles: null, status: '',
  };

  // ── Small helpers ──────────────────────────────────────────────────────────
  const $ = id => document.getElementById(id);
  const statusIcon = kind => `<span class="pga-stat pga-stat-${kind}">${Ico.svg(kind === 'crit' ? 'octagon-x' : kind === 'ok' ? 'check' : 'triangle-alert', 'ico-sm')}<span class="sr-only">${kind === 'crit' ? 'Critical' : kind === 'ok' ? 'OK' : 'Warning'}: </span></span>`;
  const qi = name => '"' + String(name).replace(/"/g, '""') + '"';
  const readOnly = () => !!readOnlyState[pga.side];
  const base = side => srvApi(side || pga.side) + '/admin';
  const opt = (key, dflt) => (pga.opts[pga.tab + ':' + key] ?? dflt);
  const get = (path, params) => api(base() + path + (params ? '?' + new URLSearchParams(params) : ''));
  const post = (path, body, side) => api(base(side) + path, 'POST', body);

  function fmtNum(v) {
    if (v === null || v === undefined || v === '') return '—';
    const n = Number(v);
    return Number.isFinite(n) ? n.toLocaleString() : String(v);
  }
  function fmtMs(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return '—';
    if (n < 1000) return n.toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' ms';
    const s = n / 1000;
    if (s < 60) return s.toFixed(1) + ' s';
    if (s < 3600) return Math.floor(s / 60) + ' min ' + Math.round(s % 60) + ' s';
    return Math.floor(s / 3600) + ' h ' + Math.round((s % 3600) / 60) + ' min';
  }
  function fmtVal(v) {
    if (v === null || v === undefined || v === '') return '<span class="pga-no">—</span>';
    if (v === true) return `<span class="pga-yes">${Ico.svg('check', 'ico-sm')}<span class="sr-only">yes</span></span>`;
    if (v === false) return '<span class="pga-no">·</span>';
    if (Array.isArray(v)) return esc(v.join(', '));
    if (typeof v === 'object') return esc(JSON.stringify(v));
    return esc(String(v));
  }
  function plain(v) {
    if (v === null || v === undefined) return '';
    if (Array.isArray(v)) return v.join(', ');
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
  }
  const tag = (text, kind = 'info') => `<span class="pga-tag ${kind}">${esc(text)}</span>`;
  const btn = (act, label, i, { danger = false, write = true, extra = '' } = {}) =>
    `<button type="button" class="btn ${danger ? 'btn-danger' : 'btn-secondary'} btn-sm" data-act="${act}"${i !== undefined ? ` data-i="${i}"` : ''}${write && readOnly() ? ' disabled title="Read-only profile"' : ''}${extra}>${label}</button>`;

  function cmp(a, b) {
    const an = a === null || a === undefined || a === '', bn = b === null || b === undefined || b === '';
    if (an || bn) return an && bn ? 0 : an ? 1 : -1;
    const x = Number(a), y = Number(b);
    if (typeof a !== 'boolean' && Number.isFinite(x) && Number.isFinite(y)) return x - y;
    return plain(a).localeCompare(plain(b), undefined, { numeric: true, sensitivity: 'base' });
  }

  // Sortable, filterable table. Rows are addressed by index into pga.view, so
  // action buttons carry data-i and handlers look the row up there.
  function table(rows, cols, { actions, rowClass, empty = 'Nothing to show.', filter = true } = {}) {
    let list = rows.slice();
    const q = filter ? String(pga.filter[pga.tab] || '').trim().toLowerCase() : '';
    if (q) list = list.filter(r => cols.some(c => plain(r[c.key]).toLowerCase().includes(q)));
    const sort = pga.sort[pga.tab];
    if (sort) {
      const col = cols.find(c => c.key === sort.key);
      if (col) {
        const val = r => (col.sort ? col.sort(r) : r[col.key]);
        list.sort((a, b) => cmp(val(a), val(b)) * sort.dir);
      }
    }
    pga.view = list;
    if (!list.length) return `<div class="pga-note">${esc(q ? 'No rows match the filter.' : empty)}</div>`;
    const head = (actions ? '<th class="pga-act-col">Actions</th>' : '') + cols.map(c => {
      const mark = sort?.key === c.key ? `<span class="pga-sort">${Ico.svg(sort.dir > 0 ? 'arrow-up' : 'arrow-down', 'ico-sm')}</span>` : '';
      const ariaSort = sort?.key === c.key ? ` aria-sort="${sort.dir > 0 ? 'ascending' : 'descending'}"` : '';
      return `<th data-act="sort" data-key="${escAttr(c.key)}"${ariaSort} title="Sort by ${escAttr(c.label)}">${esc(c.label)}${mark}</th>`;
    }).join('');
    const body = list.map((r, i) => {
      const cls = rowClass ? rowClass(r) : '';
      const act = actions ? `<td class="pga-act-col"><div class="pga-actions">${actions(r, i)}</div></td>` : '';
      const cells = cols.map(c => `<td class="${c.cls || ''}" title="${escAttr(plain(r[c.key]).slice(0, 2000))}">${c.fmt ? c.fmt(r[c.key], r) : fmtVal(r[c.key])}</td>`).join('');
      return `<tr class="${cls}">${act}${cells}</tr>`;
    }).join('');
    return `<div class="pga-count">${list.length.toLocaleString()} row${list.length === 1 ? '' : 's'}</div><table class="result-table pga-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
  }

  // ── Panels / connection context ────────────────────────────────────────────
  function pgPanels() {
    return panelIds().filter(side => srvType(side) === 'pg' && state[side]);
  }
  function panelLabel(side) {
    const conn = (typeof _ledgerConnection === 'function' ? _ledgerConnection(side) : {}) || {};
    const name = dynamicPanels[side] ? workspacePaneLabel(side) : (side === 'pg' ? 'PostgreSQL panel' : 'Left panel');
    const where = conn.host ? `${conn.host}${conn.port ? ':' + conn.port : ''}${conn.user ? ' · ' + conn.user : ''}` : '';
    return where ? `${name} — ${where}` : name;
  }

  async function refreshPanelDbs(side) {
    try {
      const dbs = await api(srvApi(side) + '/databases');
      const sel = $(side + 'DbSelect');
      if (!sel) return;
      const cur = state[side].db;
      sel.innerHTML = '<option value="">Select database…</option>' + dbs.map(d => `<option value="${escAttr(d)}">${esc(d)}</option>`).join('');
      if (dbs.includes(cur)) sel.value = cur;
      else if (dbs[0]) { sel.value = dbs[0]; onDbChange(side, dbs[0]); }
    } catch {}
  }

  async function loadDbNames() {
    try {
      const rows = await get('/databases');
      pga.dbs = rows.filter(r => r.allow_conn !== false && !r.is_template).map(r => r.name);
    } catch {
      const sel = $(pga.side + 'DbSelect');
      pga.dbs = sel ? [...sel.options].map(o => o.value).filter(Boolean) : [];
    }
    if (!pga.db || !pga.dbs.includes(pga.db)) pga.db = state[pga.side].db || pga.dbs[0] || 'postgres';
  }

  async function ensureRoles() {
    if (!pga.roles) { try { pga.roles = await get('/roles'); } catch { pga.roles = []; } }
    return pga.roles;
  }

  // ── Changes ────────────────────────────────────────────────────────────────
  async function change(label, path, body, { confirmText, after, side, onError } = {}) {
    const target = side || pga.side;
    if (readOnlyState[target]) { showToast('Read-only profile: admin changes are blocked.', 'error'); return null; }
    if (confirmText && !confirm(confirmText)) return null;
    setStatus(`${label}…`);
    try {
      const res = await post(path, body, target);
      setStatus('');
      showToast(`${label} — done${res.durationMs !== undefined ? ` in ${res.durationMs} ms` : ''}`, 'success');
      if (after) await after(res);
      else if (isOpen()) await load({ quiet: true });
      return res;
    } catch (e) {
      setStatus('');
      if (onError && onError(e)) return null;
      showToast(`${label} failed: ${e.message}`, 'error', true);
      return null;
    }
  }
  function setStatus(text) {
    pga.status = text;
    const el = $('pgaStatus');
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

  async function scriptDdl(side, kind, schema, name) {
    const db = state[side].db;
    if (!db) { showToast('Pick a database first.', 'error'); return; }
    try {
      const { ddl } = await api(base(side) + '/ddl?' + new URLSearchParams({ db, schema, name, kind }));
      if (isOpen()) close();
      openSqlTab(side, ddl, `DDL ${name}`);
    } catch (e) {
      showToast(`Script failed: ${e.message}`, 'error', true);
    }
  }

  const MAINT_LABEL = { vacuum: 'VACUUM', vacuum_analyze: 'VACUUM ANALYZE', vacuum_full: 'VACUUM FULL', analyze: 'ANALYZE', reindex: 'REINDEX' };
  const MAINT_WARN = {
    vacuum_full: 'VACUUM FULL rewrites the whole table and blocks every read and write on it until it finishes.',
    reindex: 'REINDEX rebuilds the indexes and blocks writes (and reads that use them) while it runs.',
  };
  function runMaintenance(side, db, op, schema, table) {
    const what = table ? `${schema}.${table}` : `database ${db}`;
    const warn = MAINT_WARN[op] || (!table && op !== 'analyze' ? `This processes every table in ${db} and can take a long time.` : '');
    return change(`${MAINT_LABEL[op]} ${what}`, '/maintenance', { db, op, schema, table },
      { side, confirmText: warn ? `${MAINT_LABEL[op]} ${what}\n\n${warn}\n\nContinue?` : undefined });
  }

  function terminate(pid, { cancel = false } = {}) {
    const verb = cancel ? 'Cancel query of' : 'Terminate';
    return change(`${verb} pid ${pid}`, cancel ? '/session/cancel' : '/session/terminate', { pid },
      { confirmText: cancel ? undefined : `Terminate backend ${pid}?\n\nIts connection is closed and any open transaction is rolled back.` });
  }

  // ── Views ──────────────────────────────────────────────────────────────────
  const VIEWS = {};

  VIEWS.dashboard = {
    load: () => get('/overview'),
    toolbar: () => '',
    render(d) {
      const s = d.server || {};
      const pct = s.max_connections ? Math.round(100 * s.connections / s.max_connections) : 0;
      const hit = s.cache_hit_pct;
      const tiles = [
        ['PostgreSQL', s.server_version, s.in_recovery ? 'standby (read-only replica)' : 'primary'],
        ['Uptime', s.uptime, s.started_at ? 'since ' + s.started_at : ''],
        ['Connections', `${fmtNum(s.connections)} / ${fmtNum(s.max_connections)}`, `${pct}% of the limit`, pct >= 90 ? 'crit' : pct >= 80 ? 'warn' : ''],
        ['Active queries', fmtNum(s.active), 'running now'],
        ['Idle in transaction', fmtNum(s.idle_in_tx), s.idle_in_tx > 0 ? 'holding locks open' : 'none', s.idle_in_tx > 0 ? 'warn' : ''],
        ['Blocked sessions', fmtNum(s.blocked), s.blocked > 0 ? 'waiting on locks — see Locks' : 'none', s.blocked > 0 ? 'crit' : ''],
        ['Databases', fmtNum(s.databases), s.total_size ? 'total ' + s.total_size : ''],
        ['Cache hit ratio', hit === null || hit === undefined ? '—' : hit + '%', hit !== null && hit !== undefined && hit < 95 ? 'below 95%' : 'healthy', hit !== null && hit !== undefined && hit < 95 ? 'warn' : ''],
        ['Commits', fmtNum(s.commits), 'since stats reset'],
        ['Rollbacks', fmtNum(s.rollbacks), 'since stats reset'],
        ['Deadlocks', fmtNum(s.deadlocks), Number(s.deadlocks) > 0 ? 'since stats reset' : 'none', Number(s.deadlocks) > 0 ? 'warn' : ''],
        ['Signed in as', s.current_user, s.is_superuser ? 'superuser' : 'not superuser: some actions need more rights'],
      ];
      const tileHtml = tiles.map(([k, v, sub, cls]) =>
        `<div class="pga-tile ${cls || ''}"><div class="k">${esc(k)}</div><div class="v">${esc(v ?? '—')}</div><div class="s">${cls ? statusIcon(cls === 'crit' ? 'crit' : 'warn') : ''}${esc(sub || '')}</div></div>`).join('');
      const long = table(d.longRunning || [], [
        { key: 'pid', label: 'PID' }, { key: 'user', label: 'User' }, { key: 'database', label: 'Database' },
        { key: 'state', label: 'State' }, { key: 'running_for', label: 'Running for' },
        { key: 'query', label: 'Query', cls: 'pga-code pga-wide' },
      ], {
        filter: false, empty: 'No queries running right now.',
        actions: (r, i) => btn('cancel', 'Cancel', i) + btn('kill', 'Terminate', i, { danger: true }),
      });
      const repl = (d.replication || []).length
        ? '<div class="pga-section">Replication</div>' + `<table class="result-table pga-table"><thead><tr><th>Standby</th><th>Client</th><th>State</th><th>Sync</th><th>Write lag</th><th>Flush lag</th><th>Replay lag</th></tr></thead><tbody>${d.replication.map(r => `<tr><td>${fmtVal(r.application_name)}</td><td>${fmtVal(r.client)}</td><td>${fmtVal(r.state)}</td><td>${fmtVal(r.sync_state)}</td><td>${fmtVal(r.write_lag)}</td><td>${fmtVal(r.flush_lag)}</td><td>${fmtVal(r.replay_lag)}</td></tr>`).join('')}</tbody></table>`
        : '';
      const slots = (d.slots || []).length
        // Plain markup, not table(): table() repoints pga.view, which the
        // Cancel/Terminate buttons above address their rows through.
        ? '<div class="pga-section">Replication slots</div>' + `<table class="result-table pga-table"><thead><tr><th>Slot</th><th>Type</th><th>Database</th><th>Active</th><th>WAL retained</th></tr></thead><tbody>${d.slots.map(r => `<tr><td><b>${esc(r.slot_name)}</b>${!r.active ? tag('inactive', 'warn') : ''}</td><td>${fmtVal(r.slot_type)}</td><td>${fmtVal(r.database)}</td><td>${fmtVal(r.active)}</td><td>${r.retained_wal ? esc(r.retained_wal) + (!r.active && Number(r.retained_bytes) > 1073741824 ? tag('fills the disk', 'crit') : '') : fmtVal(null)}</td></tr>`).join('')}</tbody></table>`
        : '';
      return `<div class="pga-tiles">${tileHtml}</div>` +
        `<div class="pga-section">Longest-running queries</div>${long}${repl}${slots}` +
        `<div class="pga-note">${esc(s.version || '')}</div>`;
    },
  };

  VIEWS.databases = {
    load: () => get('/databases'),
    toolbar: () => filterBox('Filter databases') + btn('newDb', '+ New database'),
    render(rows) {
      const form = pga.form?.type === 'createDb' ? createDbForm() : '';
      return form + table(rows, [
        { key: 'name', label: 'Database', fmt: (v, r) => `<b>${esc(v)}</b>${r.is_template ? tag('template') : ''}${v === state[pga.side].db ? tag('in use by panel') : ''}${r.allow_conn === false ? tag('no connections', 'warn') : ''}` },
        { key: 'owner', label: 'Owner' },
        { key: 'size', label: 'Size', sort: r => Number(r.size_bytes) },
        { key: 'connections', label: 'Connections' },
        { key: 'encoding', label: 'Encoding' },
        { key: 'lc_collate', label: 'Collation' },
        { key: 'conn_limit', label: 'Conn. limit', fmt: v => (v === -1 ? 'unlimited' : fmtVal(v)) },
        { key: 'commits', label: 'Commits', fmt: fmtNum },
        { key: 'rollbacks', label: 'Rollbacks', fmt: fmtNum },
        { key: 'deadlocks', label: 'Deadlocks', fmt: fmtNum },
        { key: 'xid_age', label: 'XID age', fmt: v => fmtNum(v) + (v > 1.5e9 ? tag('wraparound risk', 'crit') : v > 1e9 ? tag('high', 'warn') : '') },
        { key: 'tablespace', label: 'Tablespace' },
      ], {
        actions: (r, i) => (r.allow_conn === false || r.is_template ? '' : btn('useDb', 'Use', i, { write: false }) + btn('backupDb', 'Backup', i, { write: false })) +
          btn('dropDb', 'Drop', i, { danger: true }),
      });
    },
  };

  function createDbForm() {
    const roles = (pga.roles || []).filter(r => !r.builtin);
    return `<form class="pga-form" data-form="createDb">
      <div class="full pga-form-title">New database</div>
      <label for="pgaDbName">Name</label><input id="pgaDbName" name="name" required autocomplete="off">
      <label for="pgaDbOwner">Owner</label><select id="pgaDbOwner" name="owner"><option value="">(you)</option>${roles.map(r => `<option>${esc(r.name)}</option>`).join('')}</select>
      <label for="pgaDbTemplate">Template</label><select id="pgaDbTemplate" name="template"><option value="">template1 (default)</option><option>template0</option></select>
      <label for="pgaDbEnc">Encoding</label><input id="pgaDbEnc" name="encoding" placeholder="blank = same as template (e.g. UTF8)" autocomplete="off">
      <div class="full pga-form-actions">${btn('submitCreateDb', 'Create database')}${btn('cancelForm', 'Cancel', undefined, { write: false })}</div>
    </form>`;
  }

  VIEWS.roles = {
    load: async () => { pga.roles = await get('/roles'); return pga.roles; },
    toolbar: () => filterBox('Filter roles') + checkbox('builtin', 'Show built-in pg_* roles', false) + btn('newRole', '+ New role'),
    render(rows) {
      const form = pga.form?.type === 'role' ? roleForm(pga.form.role) : '';
      const list = opt('builtin', false) ? rows : rows.filter(r => !r.builtin);
      return form + table(list, [
        { key: 'name', label: 'Role', fmt: (v, r) => `<b>${esc(v)}</b>${r.superuser ? tag('superuser', 'warn') : ''}${r.builtin ? tag('built-in') : ''}` },
        { key: 'login', label: 'Login' }, { key: 'createdb', label: 'Create DB' },
        { key: 'createrole', label: 'Create role' }, { key: 'replication', label: 'Replication' },
        { key: 'bypassrls', label: 'Bypass RLS' }, { key: 'inherit', label: 'Inherit' },
        { key: 'conn_limit', label: 'Conn. limit', fmt: v => (v === -1 ? 'unlimited' : fmtVal(v)) },
        { key: 'valid_until', label: 'Password valid until' },
        { key: 'member_of', label: 'Member of', fmt: v => (v || []).map(m => `<span class="pga-chip">${esc(m)}</span>`).join('') || '<span class="pga-no">—</span>' },
      ], {
        actions: (r, i) => (r.builtin ? '' : btn('editRole', 'Edit', i) + btn('dropRole', 'Drop', i, { danger: true })),
      });
    },
  };

  function roleForm(role) {
    const editing = !!role;
    const all = (pga.roles || []).map(r => r.name).filter(n => n !== role?.name);
    const flags = ROLE_FLAGS.map(([key, label]) => {
      const checked = editing ? role[key] : key === 'login' || key === 'inherit';
      return `<label><input type="checkbox" name="${key}"${checked ? ' checked' : ''}> ${esc(label)}</label>`;
    }).join('');
    const members = editing
      ? `<label>Member of</label><div>${(role.member_of || []).map(m => `<span class="pga-chip">${esc(m)}<button type="button" data-act="revokeRole" data-role="${escAttr(m)}" aria-label="Remove from ${escAttr(m)}"${readOnly() ? ' disabled' : ''}>${Ico.svg('x', 'ico-xs')}</button></span>`).join('') || '<span class="pga-no">none</span>'}
          <div class="pga-inline"><select id="pgaGrantRole" aria-label="Role to join"><option value="">Add to role…</option>${all.filter(n => !(role.member_of || []).includes(n)).map(n => `<option>${esc(n)}</option>`).join('')}</select>${btn('grantRole', 'Add')}</div></div>`
      : `<label for="pgaRoleIn">Member of</label><select id="pgaRoleIn" name="inRoles" multiple size="4">${all.map(n => `<option>${esc(n)}</option>`).join('')}</select>`;
    return `<form class="pga-form" data-form="role">
      <div class="full pga-form-title">${editing ? `Edit role ${esc(role.name)}` : 'New role'}</div>
      <label for="pgaRoleName">Name</label><input id="pgaRoleName" name="name" autocomplete="off" ${editing ? `value="${escAttr(role.name)}" readonly` : 'required'}>
      <label for="pgaRolePw">Password</label><input id="pgaRolePw" name="password" type="password" autocomplete="new-password" placeholder="${editing ? 'blank = keep current' : 'optional'}">
      <label>Privileges</label><div class="pga-flags">${flags}</div>
      <label for="pgaRoleLimit">Connection limit</label><input id="pgaRoleLimit" name="connLimit" type="number" min="-1" value="${editing ? escAttr(role.conn_limit) : '-1'}">
      <label for="pgaRoleValid">Password valid until</label><input id="pgaRoleValid" name="validUntil" placeholder="e.g. 2027-12-31 or infinity (blank = no change)" value="${editing && role.valid_until ? escAttr(role.valid_until) : ''}" autocomplete="off">
      ${members}
      <div class="full pga-form-actions">${btn('submitRole', editing ? 'Save changes' : 'Create role')}${btn('cancelForm', 'Cancel', undefined, { write: false })}</div>
    </form>`;
  }

  VIEWS.sessions = {
    load: () => get('/activity'),
    toolbar: () => filterBox('Filter sessions') + checkbox('hideIdle', 'Hide idle', true) + checkbox('clientOnly', 'Client connections only', true),
    render(rows) {
      let list = rows;
      if (opt('hideIdle', true)) list = list.filter(r => r.state !== 'idle');
      if (opt('clientOnly', true)) list = list.filter(r => !r.backend_type || r.backend_type === 'client backend');
      return table(list, [
        { key: 'pid', label: 'PID' },
        { key: 'state', label: 'State', fmt: v => (v === 'active' ? tag('active') : v && v.startsWith('idle in transaction') ? tag(v, 'warn') : fmtVal(v)) },
        { key: 'user', label: 'User' }, { key: 'database', label: 'Database' },
        { key: 'application', label: 'Application' }, { key: 'client', label: 'Client' },
        { key: 'wait_event', label: 'Waiting on', fmt: (v, r) => (v ? esc(`${r.wait_event_type}: ${v}`) : '<span class="pga-no">—</span>') },
        { key: 'query_for', label: 'Query time' }, { key: 'xact_for', label: 'Transaction time' },
        { key: 'connected_for', label: 'Connected for' },
        { key: 'blocked_by', label: 'Blocked by', fmt: v => ((v || []).length ? tag(v.join(', '), 'crit') : '<span class="pga-no">—</span>') },
        { key: 'backend_type', label: 'Backend' },
        { key: 'query', label: 'Query', cls: 'pga-code pga-wide' },
      ], {
        empty: 'No sessions match.',
        rowClass: r => ((r.blocked_by || []).length ? 'pga-row-crit' : r.state && r.state.startsWith('idle in transaction') ? 'pga-row-warn' : ''),
        actions: (r, i) => (r.is_self ? tag('this window') : btn('cancel', 'Cancel', i) + btn('kill', 'Terminate', i, { danger: true })),
      });
    },
  };

  VIEWS.locks = {
    load: () => get('/locks'),
    toolbar: () => filterBox('Filter locks') + checkbox('waitingOnly', 'Only waiting locks', false),
    render(rows) {
      const list = opt('waitingOnly', false) ? rows.filter(r => !r.granted) : rows;
      return table(list, [
        { key: 'pid', label: 'PID' },
        { key: 'granted', label: 'Granted', fmt: v => (v ? `<span class="pga-yes">${Ico.svg('check', 'ico-sm')}</span> held` : tag('waiting', 'crit')) },
        { key: 'mode', label: 'Mode' }, { key: 'locktype', label: 'Lock type' },
        { key: 'relation', label: 'Relation' }, { key: 'database', label: 'Database' },
        { key: 'user', label: 'User' }, { key: 'state', label: 'State' },
        { key: 'query_for', label: 'Query time' },
        { key: 'blocked_by', label: 'Blocked by', fmt: v => ((v || []).length ? tag(v.join(', '), 'crit') : '<span class="pga-no">—</span>') },
        { key: 'query', label: 'Query', cls: 'pga-code pga-wide' },
      ], {
        empty: 'No locks held by other sessions.',
        rowClass: r => (r.granted ? '' : 'pga-row-crit'),
        actions: (r, i) => ((r.blocked_by || []).length ? btn('killBlockers', 'Terminate blocker', i, { danger: true }) : '') + (r.pid ? btn('kill', 'Terminate', i, { danger: true }) : ''),
      });
    },
  };

  const STATEMENT_ORDERS = [['total', 'Total time'], ['mean', 'Average time'], ['max', 'Slowest call'], ['calls', 'Calls'], ['reads', 'Disk reads'], ['rows', 'Rows']];
  VIEWS.queries = {
    load: () => get('/statements', { db: pga.db, order: opt('order', 'total') }),
    toolbar: () => dbPicker() + filterBox('Filter queries') +
      `<label class="pga-check">Sort by <select data-opt="order" aria-label="Sort queries by">${STATEMENT_ORDERS.map(([k, l]) => `<option value="${k}"${k === opt('order', 'total') ? ' selected' : ''}>${l}</option>`).join('')}</select></label>` +
      btn('resetStatements', 'Reset statistics', undefined, { danger: true }),
    render(d) {
      if (!d.available) {
        const missing = d.reason === 'not-loaded';
        return `<div class="pga-note"><b>pg_stat_statements isn't collecting data in ${esc(pga.db)}.</b><br>` +
          (missing
            ? 'The extension exists but the server library is not loaded. Add <code>pg_stat_statements</code> to <code>shared_preload_libraries</code> (Settings tab), restart PostgreSQL, then come back.'
            : 'It records every distinct query with its call count and timing, which is how you find what to tune. Install it, then make sure <code>pg_stat_statements</code> is in <code>shared_preload_libraries</code> (needs one server restart).') +
          `</div><div class="pga-form-actions" style="padding:0 14px">${missing ? '' : btn('installStatements', 'Install pg_stat_statements')}</div>`;
      }
      return table(d.rows, [
        { key: 'total_ms', label: 'Total', fmt: v => esc(fmtMs(v)) },
        { key: 'calls', label: 'Calls', fmt: fmtNum },
        { key: 'mean_ms', label: 'Average', fmt: v => esc(fmtMs(v)) },
        { key: 'max_ms', label: 'Slowest', fmt: v => esc(fmtMs(v)) },
        { key: 'rows', label: 'Rows', fmt: fmtNum },
        { key: 'cache_hit_pct', label: 'Cache hit', fmt: v => (v === null || v === undefined ? '—' : esc(v + '%') + (v < 90 ? tag('reads disk', 'warn') : '')) },
        { key: 'reads', label: 'Disk blocks', fmt: fmtNum },
        { key: 'user', label: 'User' },
        { key: 'query', label: 'Query', cls: 'pga-code pga-wide' },
      ], {
        empty: 'No statements recorded yet.',
        actions: (r, i) => btn('openQuery', 'Open', i, { write: false }),
      });
    },
  };

  VIEWS.maintenance = {
    load: () => get('/tables', { db: pga.db }),
    toolbar: () => dbPicker() + filterBox('Filter tables') +
      btn('dbMaint', 'VACUUM ANALYZE database', undefined, { extra: ' data-op="vacuum_analyze"' }) +
      btn('dbMaint', 'ANALYZE database', undefined, { extra: ' data-op="analyze"' }) +
      btn('dbMaint', 'REINDEX database', undefined, { danger: true, extra: ' data-op="reindex"' }),
    render(rows) {
      return table(rows, [
        { key: 'name', label: 'Table', fmt: (v, r) => `${esc(r.schema)}.<b>${esc(v)}</b>` },
        { key: 'live_rows', label: 'Live rows', fmt: fmtNum },
        { key: 'dead_rows', label: 'Dead rows', fmt: fmtNum },
        { key: 'dead_pct', label: 'Dead %', fmt: (v, r) => esc(v + '%') + (v >= 20 && Number(r.dead_rows) > 1000 ? tag('needs vacuum', 'warn') : '') },
        { key: 'total_size', label: 'Total size', sort: r => Number(r.total_bytes) },
        { key: 'table_size', label: 'Table' }, { key: 'index_size', label: 'Indexes' },
        { key: 'seq_scan', label: 'Seq scans', fmt: fmtNum }, { key: 'idx_scan', label: 'Index scans', fmt: fmtNum },
        { key: 'last_vacuum', label: 'Last vacuum', fmt: v => (v ? esc(v) : tag('never', 'warn')) },
        { key: 'last_analyze', label: 'Last analyze', fmt: v => (v ? esc(v) : tag('never', 'warn')) },
        { key: 'xid_age', label: 'XID age', fmt: fmtNum },
      ], {
        empty: 'No user tables in this database.',
        actions: (r, i) => `<select class="pga-rowop" data-rowop="${i}" aria-label="Maintenance for ${escAttr(r.schema + '.' + r.name)}"${readOnly() ? ' disabled' : ''}>
            <option value="">Run…</option><option value="vacuum_analyze">VACUUM ANALYZE</option><option value="vacuum">VACUUM</option>
            <option value="analyze">ANALYZE</option><option value="vacuum_full">VACUUM FULL</option><option value="reindex">REINDEX</option></select>` +
          btn('ddlTable', 'DDL', i, { write: false }),
      });
    },
  };

  VIEWS.indexes = {
    load: () => get('/indexes', { db: pga.db }),
    toolbar: () => dbPicker() + filterBox('Filter indexes') + checkbox('unusedOnly', 'Only unused', false) + checkbox('dupOnly', 'Only duplicates', false),
    render(rows) {
      const unused = r => Number(r.scans) === 0 && !r.is_unique && !r.is_primary;
      const dup = r => Number(r.dup_count) > 1;
      let list = opt('unusedOnly', false) ? rows.filter(unused) : rows;
      if (opt('dupOnly', false)) list = list.filter(dup);
      return table(list, [
        { key: 'name', label: 'Index', fmt: (v, r) => `<b>${esc(v)}</b>${r.is_primary ? tag('primary key') : r.is_unique ? tag('unique') : ''}${unused(r) ? tag('unused', 'warn') : ''}${dup(r) ? tag('duplicate', 'warn') : ''}${r.is_valid === false ? tag('invalid', 'crit') : ''}` },
        { key: 'table', label: 'Table', fmt: (v, r) => `${esc(r.schema)}.${esc(v)}` },
        { key: 'size', label: 'Size', sort: r => Number(r.bytes) },
        { key: 'scans', label: 'Scans', fmt: fmtNum },
        { key: 'definition', label: 'Definition', cls: 'pga-code pga-wide' },
      ], {
        empty: 'No indexes in this database.',
        actions: (r, i) => (r.is_primary || r.is_unique ? '' : btn('dropIndex', 'Script DROP', i, { write: false })),
      });
    },
  };

  VIEWS.settings = {
    load: () => get('/settings'),
    toolbar() {
      const cats = [...new Set((pga.data.settings || []).map(r => r.category))];
      const cur = opt('category', '');
      return filterBox('Filter settings') +
        `<select data-opt="category" aria-label="Category"><option value="">All categories</option>${cats.map(c => `<option${c === cur ? ' selected' : ''}>${esc(c)}</option>`).join('')}</select>` +
        checkbox('changed', 'Only changed from default', false) + checkbox('pending', 'Only pending restart', false) +
        btn('reloadConf', 'Reload config');
    },
    render(rows) {
      let list = rows;
      const cat = opt('category', '');
      if (cat) list = list.filter(r => r.category === cat);
      if (opt('changed', false)) list = list.filter(r => r.source !== 'default' && r.source !== 'override');
      if (opt('pending', false)) list = list.filter(r => r.pending_restart);
      const pending = rows.filter(r => r.pending_restart).length;
      const note = `<div class="pga-note">Changes use <code>ALTER SYSTEM</code> (saved in postgresql.auto.conf) and reload the config. That needs superuser, or <code>GRANT ALTER SYSTEM</code> on PostgreSQL 15+. ${pending ? `${statusIcon('warn')}<b>${pending} setting${pending === 1 ? ' waits' : 's wait'} for a server restart.</b>` : ''}</div>`;
      const CONTEXT = { postmaster: ['needs restart', 'warn'], sighup: ['reload', 'info'], internal: ['read-only', 'info'], superuser: ['superuser', 'info'] };
      return note + table(list, [
        { key: 'name', label: 'Setting', fmt: v => `<b>${esc(v)}</b>` },
        { key: 'setting', label: 'Value', fmt: (v, r) => `${esc(v ?? '')}${r.unit ? ' <span class="pga-no">' + esc(r.unit) + '</span>' : ''}${r.pending_restart ? tag('restart pending', 'warn') : ''}` },
        { key: 'source', label: 'Source', fmt: v => (v && v !== 'default' ? tag(v) : fmtVal(v)) },
        { key: 'context', label: 'Applies', fmt: v => (CONTEXT[v] ? tag(...CONTEXT[v]) : fmtVal(v)) },
        { key: 'boot_val', label: 'Default' },
        { key: 'category', label: 'Category' },
        { key: 'short_desc', label: 'Description', cls: 'pga-wide' },
      ], {
        actions: (r, i) => (r.context === 'internal' ? '' : btn('editSetting', 'Edit', i) + (r.source === 'configuration file' ? btn('resetSetting', 'Reset', i) : '')),
      });
    },
  };

  VIEWS.extensions = {
    load: () => get('/extensions', { db: pga.db }),
    toolbar: () => dbPicker() + filterBox('Filter extensions') + checkbox('installedOnly', 'Only installed', false),
    render(rows) {
      const list = opt('installedOnly', false) ? rows.filter(r => r.installed_version) : rows;
      return table(list, [
        { key: 'name', label: 'Extension', fmt: (v, r) => `<b>${esc(v)}</b>${r.installed_version ? tag('installed') : ''}${r.installed_version && r.installed_version !== r.default_version ? tag('update available', 'warn') : ''}` },
        { key: 'installed_version', label: 'Installed' },
        { key: 'default_version', label: 'Available' },
        { key: 'schema', label: 'Schema' },
        { key: 'comment', label: 'Description', cls: 'pga-wide' },
      ], {
        actions: (r, i) => (!r.installed_version
          ? btn('extInstall', 'Install', i)
          : (r.installed_version !== r.default_version ? btn('extUpdate', 'Update', i) : '') + btn('extDrop', 'Drop', i, { danger: true })),
      });
    },
  };

  VIEWS.backup = {
    load: async () => {
      const [check, overview] = await Promise.all([get('/backup/check'), get('/overview').catch(() => null)]);
      return { check, serverVersion: overview?.server?.server_version || '' };
    },
    toolbar: () => dbPicker(),
    render(d) {
      const c = d.check || {};
      const dumpMajor = parseInt(String(c.version || '').match(/(\d+)(?:\.\d+)?\s*$/)?.[1] || String(c.version || '').match(/\)\s*(\d+)/)?.[1]);
      const serverMajor = parseInt(d.serverVersion);
      const tooOld = c.ok && dumpMajor && serverMajor && dumpMajor < serverMajor;
      const status = c.ok
        ? `<div class="pga-tile ${tooOld ? 'warn' : ''}"><div class="k">pg_dump on the app server</div><div class="v" style="font-size:14px">${esc(c.version)}</div><div class="s">${tooOld ? `${statusIcon('warn')}older than the server (PostgreSQL ${esc(d.serverVersion)}); the dump will fail. Point PG_DUMP_PATH at pg_dump ${serverMajor} or newer.` : esc(c.path)}</div></div>`
        : `<div class="pga-tile crit"><div class="k">pg_dump not available</div><div class="v" style="font-size:14px">Backups are off</div><div class="s">${esc(c.error || 'pg_dump not found')}</div></div>`;
      const fmt = opt('format', 'plain');
      return `<div class="pga-tiles" style="grid-template-columns:minmax(260px,640px)">${status}</div>
        <form class="pga-form" data-form="backup">
          <div class="full pga-form-title">Back up <b>${esc(pga.db)}</b></div>
          <label>Format</label>
          <div class="pga-flags">
            <label><input type="radio" name="pgaFormat" data-opt="format" value="plain"${fmt === 'plain' ? ' checked' : ''}> Plain SQL (.sql)</label>
            <label><input type="radio" name="pgaFormat" data-opt="format" value="custom"${fmt === 'custom' ? ' checked' : ''}> Custom (.dump, for pg_restore)</label>
          </div>
          <label>Contents</label>
          <div class="pga-flags"><label><input type="checkbox" data-opt="schemaOnly"${opt('schemaOnly', false) ? ' checked' : ''}> Schema only (no data)</label></div>
          <div class="full pga-form-actions"><button type="button" class="btn btn-primary btn-sm" data-act="download"${c.ok ? '' : ' disabled'}>${Ico.svg('download')}Download backup</button></div>
          <div class="full pga-no">pg_dump runs on the app server and streams the file to your browser. Large databases take a while; keep this tab open until the download finishes. Restoring isn't available here: use psql for .sql files or pg_restore for .dump files.</div>
        </form>`;
    },
  };

  // ── Toolbar widgets ────────────────────────────────────────────────────────
  function filterBox(placeholder) {
    return `<input type="search" data-filter aria-label="${escAttr(placeholder)}" placeholder="${escAttr(placeholder)}" value="${escAttr(pga.filter[pga.tab] || '')}">`;
  }
  function checkbox(key, label, dflt) {
    return `<label class="pga-check"><input type="checkbox" data-opt="${key}"${opt(key, dflt) ? ' checked' : ''}> ${esc(label)}</label>`;
  }
  function dbPicker() {
    const names = pga.dbs.includes(pga.db) ? pga.dbs : [pga.db, ...pga.dbs];
    return `<label class="pga-check">Database <select data-opt="db" aria-label="Database">${names.map(n => `<option${n === pga.db ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select></label>`;
  }

  // ── Rendering ──────────────────────────────────────────────────────────────
  function renderHeader() {
    const sel = $('pgaPanel');
    const panels = pgPanels();
    sel.innerHTML = panels.map(s => `<option value="${escAttr(s)}"${s === pga.side ? ' selected' : ''}>${esc(panelLabel(s))}</option>`).join('');
    sel.hidden = panels.length < 2;
    $('pgaMeta').innerHTML = (panels.length < 2 ? esc(panelLabel(pga.side)) + ' ' : '') +
      (readOnly() ? '<span class="pga-badge ro" title="Changes are blocked by the server for this profile">Read-only</span>' : '<span class="pga-badge">Writable</span>');
    document.querySelectorAll('#pgAdminModal .pga-tab').forEach(b => {
      const on = b.dataset.tab === pga.tab;
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
    });
    $('pgaLiveWrap').hidden = !LIVE.has(pga.tab);
  }
  function renderToolbar() {
    const view = VIEWS[pga.tab];
    $('pgaToolbar').innerHTML = (view.toolbar ? view.toolbar() : '') + `<span class="pga-status" id="pgaStatus" role="status">${esc(pga.status)}</span>`;
  }
  function renderBody() {
    const data = pga.data[pga.tab];
    if (data === undefined) return;
    const body = $('pgaBody');
    const scroll = body.scrollTop;
    body.innerHTML = VIEWS[pga.tab].render(data);
    body.scrollTop = scroll;
  }

  async function load({ quiet = false } = {}) {
    const tab = pga.tab;
    const seq = ++pga.seq;
    if (!quiet) $('pgaBody').innerHTML = '<div class="pga-note">Loading…</div>';
    try {
      const data = await VIEWS[tab].load();
      if (seq !== pga.seq || tab !== pga.tab) return;
      pga.data[tab] = data;
      if (tab === 'settings') renderToolbar();
      renderBody();
    } catch (e) {
      if (seq !== pga.seq) return;
      $('pgaBody').innerHTML = `<div class="error-box" style="margin:12px"><div class="err-msg">${esc(e.message)}</div></div>`;
    }
  }

  function setTab(tab) {
    if (!VIEWS[tab]) return;
    pga.tab = tab;
    pga.form = null;
    renderHeader();
    renderToolbar();
    if (pga.data[tab] !== undefined && !PER_DB.has(tab)) renderBody();
    load({ quiet: pga.data[tab] !== undefined && !PER_DB.has(tab) });
    syncLive();
  }

  async function setPanel(side) {
    pga.side = side;
    pga.data = {};
    pga.roles = null;
    pga.form = null;
    pga.db = state[side].db || '';
    renderHeader();
    renderToolbar();
    $('pgaBody').innerHTML = '<div class="pga-note">Connecting…</div>';
    // Only the per-database tabs have to wait for the database list.
    const names = loadDbNames().then(() => { if (pga.side === side && PER_DB.has(pga.tab)) renderToolbar(); });
    if (PER_DB.has(pga.tab) && !pga.db) await names;
    load({ quiet: true });
  }

  function syncLive() {
    clearInterval(pga.timer);
    pga.timer = null;
    if (!$('pgaLive').checked || !LIVE.has(pga.tab)) return;
    pga.timer = setInterval(() => {
      if (!isOpen()) { clearInterval(pga.timer); pga.timer = null; return; }
      if (LIVE.has(pga.tab) && !document.hidden) load({ quiet: true });
    }, 5000);
  }

  // ── Actions (event delegation) ─────────────────────────────────────────────
  // Fields are read through elements.namedItem: a control named "name" or
  // "encoding" would otherwise collide with the form's own properties.
  const formData = name => {
    const form = document.querySelector(`#pgAdminModal form[data-form="${name}"]`);
    return n => form.elements.namedItem(n);
  };

  const ACTIONS = {
    sort(_, el) {
      const key = el.dataset.key;
      const cur = pga.sort[pga.tab];
      pga.sort[pga.tab] = cur?.key === key ? { key, dir: -cur.dir } : { key, dir: 1 };
      renderBody();
    },
    cancel: row => terminate(row.pid, { cancel: true }),
    kill: row => terminate(row.pid),
    killBlockers(row) {
      const pids = row.blocked_by || [];
      if (!confirm(`Terminate ${pids.length === 1 ? 'backend' : 'backends'} ${pids.join(', ')} blocking pid ${row.pid}?\n\nTheir open transactions are rolled back.`)) return;
      (async () => { for (const pid of pids) await change(`Terminate pid ${pid}`, '/session/terminate', { pid }, { after: () => {} }); load({ quiet: true }); })();
    },
    cancelForm() { pga.form = null; renderBody(); },

    // Databases
    async newDb() { await ensureRoles(); pga.form = { type: 'createDb' }; renderBody(); $('pgaDbName')?.focus(); },
    submitCreateDb() {
      const f = formData('createDb');
      const name = f('name').value.trim();
      if (!name) { f('name').focus(); return; }
      change(`Create database ${name}`, '/database/create', { name, owner: f('owner').value || undefined, template: f('template').value || undefined, encoding: f('encoding').value.trim() || undefined }, {
        after: async () => { pga.form = null; await loadDbNames(); await load({ quiet: true }); refreshPanelDbs(pga.side); },
      });
    },
    useDb(row) {
      const sel = $(pga.side + 'DbSelect');
      if (sel) sel.value = row.name;
      onDbChange(pga.side, row.name);
      showToast(`Panel switched to ${row.name}`, 'success');
      renderBody();
    },
    backupDb(row) { pga.db = row.name; setTab('backup'); },
    dropDb(row) {
      if (readOnly()) return;
      const typed = prompt(`Drop database "${row.name}"?\n\nThis permanently deletes the database and all its data. It cannot be undone.\n\nType the database name to confirm:`);
      if (typed === null) return;
      if (typed !== row.name) { showToast('Name did not match. Nothing was dropped.', 'info'); return; }
      const after = async () => { await loadDbNames(); await load({ quiet: true }); refreshPanelDbs(pga.side); };
      change(`Drop database ${row.name}`, '/database/drop', { name: row.name }, {
        after,
        onError(e) {
          if (e.code !== '55006') return false;
          showToast(`${row.name} has open connections, so it was not dropped.`, 'error', true, {
            label: 'Disconnect them and drop',
            run: () => change(`Drop database ${row.name} (force)`, '/database/drop', { name: row.name, force: true }, { after }),
          });
          return true;
        },
      });
    },

    // Roles
    async newRole() { await ensureRoles(); pga.form = { type: 'role', role: null }; renderBody(); $('pgaRoleName')?.focus(); },
    editRole(row) { pga.form = { type: 'role', role: row }; renderBody(); $('pgaRolePw')?.focus(); },
    submitRole() {
      const f = formData('role');
      const role = pga.form.role;
      const name = f('name').value.trim();
      if (!name) { f('name').focus(); return; }
      const body = { name };
      for (const [key] of ROLE_FLAGS) {
        const v = f(key).checked;
        // Only send what changed on edit: restating SUPERUSER/NOSUPERUSER needs
        // superuser rights even when the value is unchanged.
        if (!role || role[key] !== v) body[key] = v;
      }
      const limit = f('connLimit').value.trim();
      if (limit !== '' && (!role || Number(limit) !== role.conn_limit)) body.connLimit = Number(limit);
      if (f('password').value) body.password = f('password').value;
      const valid = f('validUntil').value.trim();
      if (valid && (!role || valid !== role.valid_until)) body.validUntil = valid;
      if (!role) body.inRoles = [...f('inRoles').selectedOptions].map(o => o.value);
      if (role && Object.keys(body).length === 1) { showToast('Nothing changed.', 'info'); return; }
      change(role ? `Update role ${name}` : `Create role ${name}`, role ? '/role/alter' : '/role/create', body, {
        after: async () => { pga.form = null; await load({ quiet: true }); },
      });
    },
    dropRole(row) {
      change(`Drop role ${row.name}`, '/role/drop', { name: row.name }, {
        confirmText: `Drop role "${row.name}"?\n\nThis cannot be undone. A role that owns objects or holds privileges must have them reassigned or revoked first (REASSIGN OWNED / DROP OWNED).`,
      });
    },
    grantRole() {
      const role = pga.form?.role; const target = $('pgaGrantRole')?.value;
      if (!role || !target) return;
      change(`Add ${role.name} to ${target}`, '/role/membership', { action: 'grant', role: target, member: role.name }, { after: refreshRoleForm });
    },
    revokeRole(_, el) {
      const role = pga.form?.role; const target = el.dataset.role;
      if (!role || !target) return;
      change(`Remove ${role.name} from ${target}`, '/role/membership', { action: 'revoke', role: target, member: role.name }, { after: refreshRoleForm });
    },

    // Maintenance / indexes
    dbMaint(_, el) { runMaintenance(pga.side, pga.db, el.dataset.op).then(() => load({ quiet: true })); },
    ddlTable: row => scriptDdlInDb(row.schema, row.name, 'table'),
    dropIndex(row) {
      close();
      openSqlTab(pga.side, `-- ${row.definition}\nDROP INDEX CONCURRENTLY ${qi(row.schema)}.${qi(row.name)};\n`, `DROP ${row.name}`);
    },

    // Settings
    editSetting(row) {
      const hint = row.vartype === 'enum' && row.enumvals ? `\nAllowed: ${row.enumvals.join(', ')}`
        : row.vartype === 'bool' ? '\nAllowed: on, off'
        : row.min_val !== null && row.min_val !== undefined ? `\nRange: ${row.min_val} … ${row.max_val}${row.unit ? ' (' + row.unit + ')' : ''}` : '';
      const value = prompt(`${row.name}\n${row.short_desc || ''}\n\nCurrent: ${row.setting}${row.unit ? ' ' + row.unit : ''}${hint}${row.context === 'postmaster' ? '\n\nNeeds a server restart to take effect.' : ''}\n\nNew value:`, row.setting);
      if (value === null || value === row.setting) return;
      change(`Set ${row.name}`, '/settings/set', { name: row.name, value }, {
        after: async () => {
          if (row.context === 'postmaster') showToast(`${row.name} is saved but takes effect after a server restart.`, 'info', true);
          await load({ quiet: true });
        },
      });
    },
    resetSetting(row) {
      change(`Reset ${row.name}`, '/settings/reset', { name: row.name }, { confirmText: `Remove the ALTER SYSTEM override for ${row.name} and fall back to postgresql.conf / the default?` });
    },
    reloadConf() { change('Reload configuration', '/reload', {}); },

    // Extensions
    extInstall(row) { change(`Install ${row.name} in ${pga.db}`, '/extension', { db: pga.db, action: 'create', name: row.name }); },
    extUpdate(row) { change(`Update ${row.name}`, '/extension', { db: pga.db, action: 'update', name: row.name }); },
    extDrop(row) {
      change(`Drop ${row.name} from ${pga.db}`, '/extension', { db: pga.db, action: 'drop', name: row.name }, {
        confirmText: `Drop extension "${row.name}" from ${pga.db}?\n\nIts functions, types and operators are removed.`,
        onError(e) {
          if (e.code !== '2BP01') return false;
          showToast(`Other objects depend on ${row.name}, so it was not dropped.`, 'error', true, {
            label: 'Drop with CASCADE',
            run: () => change(`Drop ${row.name} CASCADE`, '/extension', { db: pga.db, action: 'drop', name: row.name, cascade: true }),
          });
          return true;
        },
      });
    },

    // Queries
    openQuery(row) {
      const side = pga.side;
      close();
      openSqlTab(side, `-- ${row.calls.toLocaleString()} calls, ${fmtMs(row.mean_ms)} average, ${fmtMs(row.total_ms)} total\n${row.query}\n`, 'Slow query');
    },
    installStatements() {
      change(`Install pg_stat_statements in ${pga.db}`, '/extension', { db: pga.db, action: 'create', name: 'pg_stat_statements' }, {
        after: async () => {
          showToast('Installed. It collects data only when pg_stat_statements is in shared_preload_libraries (restart needed once).', 'info', true);
          await load({ quiet: true });
        },
      });
    },
    resetStatements() {
      change(`Reset pg_stat_statements in ${pga.db}`, '/statements/reset', { db: pga.db },
        { confirmText: 'Reset pg_stat_statements?\n\nAll collected query statistics for the whole server are discarded and collection starts again.' });
    },

    // Backup
    download() {
      const params = new URLSearchParams({ db: pga.db, format: opt('format', 'plain') });
      if (opt('schemaOnly', false)) params.set('schemaOnly', '1');
      const a = document.createElement('a');
      a.href = base() + '/backup?' + params;
      a.download = '';
      document.body.appendChild(a);
      a.click();
      a.remove();
      showToast(`Backup of ${pga.db} started. The download appears when pg_dump begins sending data.`, 'info');
    },
  };

  async function refreshRoleForm() {
    const name = pga.form?.role?.name;
    pga.roles = await get('/roles');
    pga.data.roles = pga.roles;
    if (name) pga.form = { type: 'role', role: pga.roles.find(r => r.name === name) || null };
    renderBody();
  }

  async function scriptDdlInDb(schema, name, kind) {
    try {
      const { ddl } = await get('/ddl', { db: pga.db, schema, name, kind });
      const side = pga.side;
      close();
      openSqlTab(side, ddl, `DDL ${name}`);
    } catch (e) {
      showToast(`Script failed: ${e.message}`, 'error', true);
    }
  }

  // ── DOM ────────────────────────────────────────────────────────────────────
  const CSS = `
  .pga-modal { width: 96vw; max-width: 1500px; height: 90vh; display: flex; flex-direction: column; }
  .pga-modal .modal-header { gap: 10px; flex-wrap: wrap; }
  .pga-modal .modal-header h3 { flex: 0 0 auto; }
  .pga-modal select, .pga-modal input[type=search], .pga-modal input[type=text], .pga-modal input[type=number],
  .pga-modal input[type=password], .pga-modal input:not([type]) {
    background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 4px; padding: 3px 6px; font-size: 12px; }
  .pga-head-meta { font-size: 12px; color: var(--text-muted); display: inline-flex; gap: 8px; align-items: center; }
  .pga-badge { font-size: 11px; font-weight: 600; padding: 1px 7px; border-radius: 4px; border: 1px solid var(--border); color: var(--text-muted); }
  .pga-badge.ro { color: var(--yellow); border-color: var(--yellow); background: var(--yellow-dim); }
  .pga-tabs { display: flex; gap: 2px; padding: 0 14px; border-bottom: 1px solid var(--border); overflow-x: auto; scrollbar-width: thin; flex-shrink: 0; background: var(--surface-alt); }
  .pga-tabs::-webkit-scrollbar { height: 6px; }
  .pga-tabs::-webkit-scrollbar-thumb { background: var(--border); border-radius: 3px; }
  .pga-tab { background: none; border: none; border-bottom: 2px solid transparent; padding: 0 8px; height: 38px; font-size: 13px; color: var(--text-muted); cursor: pointer; white-space: nowrap; }
  .pga-tab:hover { color: var(--text); }
  .pga-tab[aria-selected="true"] { color: var(--text); border-bottom-color: var(--pg-accent); font-weight: 600; }
  .pga-toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; min-height: 44px; padding: 8px 14px; border-bottom: 1px solid var(--border); flex-shrink: 0; font-size: 12px; }
  .pga-toolbar input[type=search] { width: 220px; max-width: 100%; }
  .pga-check { display: inline-flex; gap: 5px; align-items: center; color: var(--text-muted); white-space: nowrap; }
  .pga-status { margin-left: auto; color: var(--blue); font-size: 12px; }
  .pga-body { flex: 1; overflow: auto; min-height: 0; padding-bottom: 12px; }
  .pga-body:focus { outline: none; }
  .pga-count { font-size: 11px; color: var(--text-muted); padding: 8px 14px 6px; }
  .pga-table { margin: 0 14px; width: auto; min-width: calc(100% - 28px); border: 1px solid var(--border); }
  .pga-table td { padding: 4px 10px; border-bottom: 1px solid var(--border-soft); white-space: nowrap; max-width: 280px; overflow: hidden; text-overflow: ellipsis; vertical-align: middle; }
  .pga-table td.pga-wide { max-width: 520px; }
  .pga-table th { cursor: pointer; }
  .pga-table th.pga-act-col { cursor: default; }
  .pga-act-col { position: sticky; left: 0; background: var(--surface); z-index: 1; }
  .pga-table thead th.pga-act-col { z-index: 2; }
  .pga-actions { display: flex; gap: 4px; align-items: center; }
  .pga-actions .btn-sm { padding: 1px 7px; font-size: 11px; }
  .pga-rowop { font-size: 11px !important; padding: 1px 4px !important; }
  .pga-tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 8px; padding: 14px; }
  .pga-tile { border: 1px solid var(--border); border-radius: 6px; padding: 10px 12px 10px 14px; background: var(--bg); min-width: 0; }
  .pga-tile .k { font-size: 12px; color: var(--text-muted); }
  .pga-tile .v { font-size: 20px; font-weight: 650; margin-top: 4px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; letter-spacing: -0.01em; }
  .pga-tile .s { font-size: 11px; margin-top: 2px; color: var(--text-muted); overflow-wrap: anywhere; }
  .pga-tile.warn { box-shadow: inset 3px 0 0 var(--yellow); }
  .pga-tile.crit { box-shadow: inset 3px 0 0 var(--red); border-color: color-mix(in srgb, var(--red) 45%, var(--border)); }
  .pga-section { padding: 12px 14px 0; font-size: 13px; font-weight: 650; }
  .pga-note { padding: 8px 14px; font-size: 12px; color: var(--text-muted); }
  .pga-note code { font-size: 11px; }
  .pga-stat { display: inline-flex; vertical-align: -2px; margin-right: 4px; }
  .pga-stat-warn { color: var(--yellow); } .pga-stat-crit { color: var(--red); } .pga-stat-ok { color: var(--green); }
  .pga-sort { display: inline-flex; vertical-align: -2px; margin-left: 4px; color: var(--blue); }
  .pga-tab { display: inline-flex; align-items: center; gap: 6px; }
  @media (max-width: 1100px) { .pga-tab > .ico { display: none; } }
  .pga-yes { display: inline-flex; vertical-align: -2px; gap: 4px; }
  .pga-chip button { display: inline-flex; }
  .pga-form { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 8px 12px; align-items: center; padding: 12px; max-width: 680px; font-size: 12px; border: 1px solid var(--border); border-radius: 8px; margin: 12px; background: var(--bg); }
  .pga-form .full { grid-column: 1 / -1; }
  .pga-form-title { font-weight: 600; font-size: 13px; }
  .pga-form-actions { display: flex; gap: 6px; }
  .pga-flags { display: flex; flex-wrap: wrap; gap: 4px 14px; }
  .pga-flags label { display: inline-flex; gap: 5px; align-items: center; }
  .pga-inline { display: flex; gap: 6px; margin-top: 6px; }
  .pga-chip { display: inline-flex; gap: 4px; align-items: center; font-size: 11px; padding: 0 6px; border: 1px solid var(--border); border-radius: 10px; margin: 1px 2px; }
  .pga-chip button { background: none; border: none; color: var(--text-muted); cursor: pointer; padding: 0; font-size: 11px; }
  .pga-chip button:hover { color: var(--red); }
  .pga-row-warn td { background: var(--yellow-dim); }
  .pga-row-crit td { background: var(--red-dim); }
  .pga-yes { color: var(--green); } .pga-no { color: var(--text-muted); }
  .pga-tag { display: inline-block; font-size: 10px; line-height: 14px; padding: 0 5px; border-radius: 3px; border: 1px solid currentColor; margin-left: 4px; font-weight: 500; white-space: nowrap; }
  .pga-tag.info { color: var(--blue); } .pga-tag.warn { color: var(--yellow); } .pga-tag.crit { color: var(--red); }
  .pga-code { font-family: 'Cascadia Code', 'Fira Code', 'Consolas', monospace; font-size: 11px; }
  @media (max-width: 700px) {
    .pga-form { grid-template-columns: 1fr; }
  }`;

  // The admin windows share this stylesheet (the SQL Server admin reuses the
  // pga-* classes), so it is injected on first use by either of them.
  function ensureStyles() {
    if ($('pgAdminStyles')) return;
    const style = document.createElement('style');
    style.id = 'pgAdminStyles';
    style.textContent = CSS;
    document.head.appendChild(style);
  }

  function ensureDom() {
    if ($('pgAdminModal')) return;
    ensureStyles();
    const wrap = document.createElement('div');
    wrap.innerHTML = `
    <div id="pgAdminModal" class="modal-overlay" role="dialog" aria-modal="true" aria-labelledby="pgAdminTitle" tabindex="-1" style="display:none">
      <div class="modal pga-modal">
        <div class="modal-header">
          <h3 id="pgAdminTitle">${Ico.svg('server-cog', 'ico-lg')}PostgreSQL Admin</h3>
          <select id="pgaPanel" aria-label="PostgreSQL connection"></select>
          <span class="pga-head-meta" id="pgaMeta"></span>
          <span style="flex:1"></span>
          <label class="pga-head-meta" id="pgaLiveWrap"><input type="checkbox" id="pgaLive"> Auto-refresh every 5 s</label>
          <button type="button" class="btn btn-secondary btn-sm" data-act="refresh">${Ico.svg('refresh-cw')}Refresh</button>
          <button type="button" class="btn btn-secondary btn-sm" data-act="close" aria-label="Close PostgreSQL admin">${Ico.svg('x')}</button>
        </div>
        <div class="pga-tabs" role="tablist" aria-label="Admin sections">
          ${TABS.map(([id, label, icon]) => `<button type="button" role="tab" class="pga-tab" data-tab="${id}" aria-selected="false" aria-controls="pgaBody">${Ico.svg(icon, 'ico-sm')}${label}</button>`).join('')}
        </div>
        <div class="pga-toolbar" id="pgaToolbar"></div>
        <div class="pga-body" id="pgaBody" role="tabpanel" tabindex="0"></div>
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
      const row = el.dataset.i !== undefined ? pga.view[Number(el.dataset.i)] : null;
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
      pga.filter[pga.tab] = e.target.value;
      renderBody();
    });
    modal.addEventListener('submit', e => e.preventDefault());
    modal.addEventListener('change', e => {
      const t = e.target;
      if (t.id === 'pgaPanel') { setPanel(t.value); return; }
      if (t.id === 'pgaLive') { syncLive(); return; }
      if (t.matches('[data-rowop]')) {
        const row = pga.view[Number(t.dataset.rowop)];
        const op = t.value;
        t.value = '';
        if (row && op) runMaintenance(pga.side, pga.db, op, row.schema, row.name);
        return;
      }
      if (!t.matches('[data-opt]')) return;
      const key = t.dataset.opt;
      if (key === 'db') { pga.db = t.value; renderToolbar(); load(); return; }
      pga.opts[pga.tab + ':' + key] = t.type === 'checkbox' ? t.checked : t.value;
      if (key === 'order') { load(); return; }
      renderBody();
    });
  }

  function isOpen() {
    const m = $('pgAdminModal');
    return !!m && m.style.display !== 'none';
  }

  async function open({ side, tab, filter } = {}) {
    const panels = pgPanels();
    if (!panels.length) {
      showToast('No PostgreSQL connection open. Switch a panel to PostgreSQL first.', 'error');
      return;
    }
    ensureDom();
    const pick = side && panels.includes(side) ? side
      : panels.includes(activePanelId) ? activePanelId : panels[0];
    if (tab && VIEWS[tab]) pga.tab = tab;
    if (filter !== undefined) pga.filter[pga.tab] = filter;
    pga.form = null;
    openAppDialog('pgAdminModal');
    await setPanel(pick);
    syncLive();
  }

  function close() {
    clearInterval(pga.timer);
    pga.timer = null;
    if (isOpen()) closeAppDialog('pgAdminModal');
  }

  // ── Sidebar ⋯ menu entries for PostgreSQL objects ──────────────────────────
  function objectMenuItems(side, kind, schema, name, params) {
    if (srvType(side) !== 'pg') return [];
    const target = `${qi(schema)}.${qi(name)}`;
    if (kind === 'table') {
      return [
        { label: 'Script CREATE TABLE', icon: 'file-code', act: () => scriptDdl(side, 'table', schema, name) },
        { label: 'Script DROP TABLE', danger: true, icon: 'trash-2', act: () => openSqlTab(side, `DROP TABLE ${target};\n`, `DROP ${name}`) },
        { label: 'Script TRUNCATE TABLE', danger: true, icon: 'trash-2', act: () => openSqlTab(side, `TRUNCATE TABLE ${target};\n`, `TRUNCATE ${name}`) },
        { label: 'VACUUM ANALYZE', icon: 'wrench', act: () => runMaintenance(side, state[side].db, 'vacuum_analyze', schema, name) },
        { label: 'ANALYZE', icon: 'wrench', act: () => runMaintenance(side, state[side].db, 'analyze', schema, name) },
        { label: 'REINDEX', icon: 'wrench', act: () => runMaintenance(side, state[side].db, 'reindex', schema, name) },
        { label: 'Table health in PostgreSQL Admin', icon: 'server-cog', act: () => open({ side, tab: 'maintenance', filter: name }) },
      ];
    }
    if (kind === 'view') {
      return [
        { label: 'Script CREATE VIEW', icon: 'file-code', act: () => scriptDdl(side, 'view', schema, name) },
        { label: 'Script DROP VIEW', danger: true, icon: 'trash-2', act: () => openSqlTab(side, `DROP VIEW ${target};\n`, `DROP ${name}`) },
      ];
    }
    const routine = kind === 'PROCEDURE' ? 'PROCEDURE' : 'FUNCTION';
    const argTypes = (params || []).filter(p => p.mode !== 'OUT').map(p => p.type).join(', ');
    return [
      { label: `Script CREATE OR REPLACE ${routine}`, icon: 'file-code', act: () => scriptDdl(side, routine, schema, name) },
      { label: `Script DROP ${routine}`, danger: true, icon: 'trash-2', act: () => openSqlTab(side, `DROP ${routine} ${target}(${argTypes});\n`, `DROP ${name}`) },
    ];
  }

  window.PgAdmin = { open, close, objectMenuItems, ensureStyles };
})();
