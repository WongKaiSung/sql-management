# AGENTS.md

This file provides guidance to Codex when working with code in this repository.

## Project Overview

**SQL Management** — a web-based SQL management tool supporting SQL Server (MSSQL) and PostgreSQL. Includes a PostgreSQL Admin window (dashboard, databases, roles, sessions, locks, maintenance, indexes, server settings, extensions, pg_dump backup) and handles day-to-day querying with connection profiles, read-only profile enforcement, query history, schema browser, CSV/JSON export, column stats, query snippets, resizable result columns, find-in-results, row counts, paste-as-VALUES, and an optional split-view mode for side-by-side work across both connections.

## Commands

```powershell
# Install dependencies
npm install

# Copy env template (first time only)
cp .env.example .env

# Start the server (http://localhost:3000)
node server.js
# or: npm start
```

No build step. `npm test` runs the node:test suite in `tests/` (route tests swap `pg` for a fake via `-r tests/fake-pg-*.js` and start the server through `tests/helpers/spawn-server.js`); `npm run check` syntax-checks the JS files.

## Architecture

**Files that matter:**

- `server.js` — Express backend. Loads `.env` manually (no `dotenv` dep). Connection state is **per browser session**, not global: `attachSession` (mounted on `/api`) resolves a `sqlmgmt_sid` cookie to a session record holding the four fixed slots (`ms`/`pg`/`ms2`/`pg2`) plus that browser's added panels. Handlers reach them via `req.conns.<slot>` and `req.session.conns`. No authentication — sessions separate people's connections, they do not authorise anyone.
- `public/index.html` — single-page app, all JS/CSS inline, CodeMirror 5 for editors, no framework. ~11,000 lines.
- `pg-admin.js` — PostgreSQL admin: SQL builders (`pgIdent`/`pgLiteral` quote every name and value), `pgNeedsAutocommit`, and the `/admin` router mounted under `/api/pg`, `/api/pg2` and `/api/conn/:id` by `registerPgAdmin`. Copied into the Docker image alongside `server.js`.
- `public/pg-admin-ui.js` — the PostgreSQL Admin window (Tools → PostgreSQL Admin) and the PostgreSQL entries in the sidebar `⋯` menu, exposed as `window.PgAdmin`. Builds its own DOM and CSS; uses index.html globals (`api`, `srvApi`, `state`, `readOnlyState`, `openAppDialog`, …).
- `mssql-admin.js` — SQL Server admin: `msIdent`/`buildKillSql`/`buildIndexMaintenanceSql`/`buildUpdateStatsSql` builders and the `/sqlserver-admin` router mounted under `/api/mssql`, `/api/mssql2` and `/api/conn/:id` by `registerMssqlAdmin`. Copied into the Docker image alongside `server.js`.
- `public/mssql-admin-ui.js` — the SQL Server Admin window (Tools → SQL Server Admin) and the SQL Server table entries in the sidebar `⋯` menu, exposed as `window.MsAdmin`. Reuses the PostgreSQL admin stylesheet (`PgAdmin.ensureStyles`).
- `public/sql-templates.js` — the SQL template generator behind the Snippets popover's Templates tab, exposed as `window.SqlTemplates` (UMD, also `require`d by `tests/sql-templates.test.js`). `build(id, {dialect, table: {schema, name, columns, pk}, related})` returns valid SQL for SQL Server or PostgreSQL; `pickColumns` and `ident` are the helpers (exports: `CATEGORIES`, `TEMPLATES`, `build`, `ident`, `pickColumns`). No DOM, no network.
- `public/editor-plus.js` — Notepad++-style editor extras, exposed as `window.EditorPlus` (UMD, also `require`d by tests): pure helpers (`buildSearchRegExp`, `findMatches`, `expandReplacement`, `parseGotoLine`, `sqlFoldRange`), settings (`getSettings`/`setSettings`), per-editor `attach`/`detach` (an init hook attaches every `.cm-editor-wrap` editor, split and added panels included), the find/replace bar, go to line and the Tools → Editor options… dialog (`openOptions`, `#editorOptionsModal`).
- `scripts/build-icons.js` — regenerates `public/icons.js` from a `lucide-static` package (see the icons entry below).
- `public/icons.js` — generated icon registry, exposed as `window.Ico` (Lucide 1.73.0, ISC, licence in `LICENSES/lucide.txt`). `Ico.svg(name, cls)` returns an `<svg><use href="#i-<name>"/></svg>`; the `#i-<name>` symbols are injected at load. Size classes in index.html: `.ico` 15px, `.ico-sm` 14px, `.ico-lg` 16px, `.ico-xs` 12px, `.ico-fill`. Context-menu items take `icon: '<name>'`. Do not edit by hand: add the name to `ICON_NAMES` in `scripts/build-icons.js` and run `node scripts/build-icons.js <lucide-static package dir>`; `tests/icons.test.js` checks that every name referenced in `public/` (including tab tuples, ternaries and `THEME_ICON`) is in the registry and that every registry icon is referenced.
- `pg-tx.js` — held PostgreSQL transactions (`createPgTx`): a Run that leaves a transaction open keeps its dedicated `pg.Client` for the editor tab (`conn.pgTx`, keyed by `txKey`). Copied into the Docker image alongside `server.js`.
- `public/pg-tx-ui.js` — browser side, exposed as `window.PgTx`: sends `txKey`/`expectTx` with PG Runs, shows the amber `TX` tab badge and the Commit/Rollback bar, polls `/api/tx`, releases on `pagehide`.

**Env vars** (loaded from `.env`, see `.env.example` for full list): `HOST` (default `127.0.0.1` — bind address), `PORT` (default 3000), `MSSQL_SERVER`/`MSSQL_USER`/`MSSQL_PASSWORD`, `MSSQL_TRUST_SERVER_CERT` (default `true`), `MSSQL_ENCRYPT` (default `false`), `PG_HOST`/`PG_PORT`/`PG_USER`/`PG_PASSWORD`, `MSSQL_DEFAULT_DB`/`PG_DEFAULT_DB` (auto-select on first load), `QUERY_TIMEOUT_MS` (default 60000), `SESSION_TTL_MS` (default 8h — how long an idle browser session keeps its pooled connections), `TX_IDLE_TIMEOUT_MS` (default 15 min — an open PostgreSQL transaction held for a tab is rolled back after this long idle), `MAINTENANCE_TIMEOUT_MS` (default 30 min — statement timeout for admin VACUUM/ANALYZE/REINDEX), `PG_DUMP_PATH` (pg_dump for backups; default: newest `C:\Program Files\PostgreSQL\*\bin\pg_dump.exe` on Windows, else `pg_dump` on PATH).

**Backend endpoints** (`/api/{mssql,pg}/...`):
- `connect`, `disconnect` (pg only) — switch credentials at runtime
- `databases`, `tables`, `columns` — schema browsing
- `query` returns `{ results: [{statement, columns, rows, rowsAffected, durationMs}], error }`; `cancel`, `ping` — execution + abort + healthcheck
- `/api/status` — combined connection state
- `POST /api/{pg,pg2,conn/:id}/tx` `{ txKey, action: commit|rollback }` — end a held PostgreSQL transaction (404 none held, 409 busy). `query` also accepts `txKey`, `expectTx` and returns `tx`. `GET /api/tx?pageId=` lists a page's held transactions; `POST /api/tx/release` `{ pageId }` rolls them all back.
- `/api/{pg,pg2,conn/:id}/admin/...` — PostgreSQL admin. GET: `overview`, `databases`, `roles`, `activity`, `locks`, `tables`, `indexes`, `settings`, `extensions`, `ddl`, `backup/check`, `backup` (streams pg_dump). POST (every POST is a change): `database/create|drop`, `role/create|alter|drop|membership`, `session/cancel|terminate`, `maintenance`, `settings/set|reset`, `reload`, `extension`; GET `statements` (pg_stat_statements, `available:false` when absent) and POST `statements/reset`. `overview` also returns replication `slots`; `indexes` carries `dup_count`.
- `/api/{mssql,mssql2,conn/:id}/sqlserver-admin/...` — SQL Server admin (DMV-based; needs VIEW SERVER STATE, errors carry a `hint`). GET: `overview`, `databases`, `sessions`, `queries?order=`, `waits`, `indexes?db=&fragmentation=`, `missing-indexes`, `backups?db=`, `jobs`. POST (every POST is a change, 403 for read-only profiles, audited as `admin: <action>`): `session/kill`, `index/maintain` (rebuild|reorganize, `online`), `stats/update`, `job/start|stop`. Index/stats work runs on its own pool with `MAINTENANCE_TIMEOUT_MS`.

**Safety layers:**
- Read-only profile flag is **server-enforced** (rejects non-`SELECT`). This is the real safety boundary. Admin routes follow it too: a read-only profile gets every GET view and a 403 on every POST under `/admin`.
- Admin changes are audited with `admin: <action>`; `PASSWORD '…'` is masked as `'***'` (`redactSecrets`). pg_dump gets the password via `PGPASSWORD`, never argv.
- Client-side destructive-query confirmation for `DROP`/`TRUNCATE`/unscoped `DELETE`/`UPDATE` (advisory only — bypassable by direct API calls).
- Hard query timeout (`QUERY_TIMEOUT_MS`, default 60s) on both pools.
- Audit log written to `logs/audit-YYYY-MM-DD.log` per query.
- Each browser gets its own connections. Switching server/profile, a read-only
  profile, and Cancel all affect only the browser that issued them. This is
  isolation between people sharing one server, **not** authentication — anyone
  who can reach the API gets a session and the `.env` credentials with it.

**Frontend state (localStorage):** `msProfiles`, `pgProfiles`, `queryHistory:{ms,pg}`, `collapsedSchemas:{ms,pg}`, `sidebarCollapsed:{ms,pg}`, `lastMode`, `theme` (`dark`/`light`/`system`), `lastDb:ms:<server>:<user>` and `lastDb:pg:<host>:<port>:<user>` (per-profile last-selected DB), `sqlSnippets` (query snippet library), `editorPlus` (editor extras settings: `enabled`, `find`, `highlight`, `fold`, `wrap`, `whitespace`).

## UI Layout

The app has three view modes toggled from the header:
- **SQL Server** — shows only the left (SQL Server / MSSQL) panel
- **Split View** — shows both panels side-by-side
- **PostgreSQL** — shows only the right (PostgreSQL) panel

Each panel has a sidebar (table browser) and a main query area with tabs.

## Key Behaviors to Know

- Clicking a table selects it and loads its columns (`insertTableQuery`). Double-clicking (`dblClickTableQuery`, views: `dblClickViewQuery`) inserts `SELECT TOP 1000` (SQL Server) or `LIMIT 1000` (PostgreSQL) into the editor without running it, with `ORDER BY <id> DESC` when a column named `id` (case-insensitive) exists.
- **Run Both** (Split View mode) executes both panels and enables the comparison panel. Comparison can match rows positionally or by key column value; differences highlighted in red.
- Read-only profiles render with the `lock` icon and yellow border; the panel spine (left edge of the header and target line) is amber for read-only and hazard-striped red for production, which also turns Run red.
- Server binds to `127.0.0.1` by default (no auth on the API). Set `HOST=0.0.0.0` only on a trusted network.
- `SIGINT`/`SIGTERM` close SQL Server and PG pools gracefully before exit.
- Frontend resolves DB selection priority on load: last-used (per profile, in localStorage) → `*_DEFAULT_DB` env → first DB in list. The defaults come from `/api/status`, not hard-coded.
- Theme toggle is in the header (a moon / sun / monitor icon from the registry, labelled "Theme: Dark/Light/System"). System mode listens to `prefers-color-scheme` changes live.
- Multi-statement batches are supported: the server splits on top-level `;` (quote/comment-aware via `splitStatements`) and returns `{ results: [...], error }` with one entry per statement. The UI stacks each statement's result top-to-bottom.
- **SQL Server**: each user statement is run as `SET IMPLICIT_TRANSACTIONS OFF; SET XACT_ABORT ON; <stmt>` in a single `sp_executesql` call so the session fixup lands on the same pooled connection as the statement. No server-side `BEGIN TRAN`/`COMMIT TRAN` wrapper — that was unreliable across pool connections and caused Msg 266 ("Transaction count after EXECUTE…") on servers with `IMPLICIT_TRANSACTIONS` on. For multi-statement atomicity, write explicit `BEGIN TRAN`/`COMMIT TRAN` inside a single statement.
- **PostgreSQL**: the batch is wrapped in a single transaction; on a mid-batch error the transaction is rolled back. HTTP response is `200` with a non-null `error` and any results captured before the failure (status 499 only when explicitly cancelled).
- **PostgreSQL autocommit batches**: when `pgNeedsAutocommit` sees a statement PostgreSQL refuses inside a transaction block (`VACUUM`, `CREATE/DROP DATABASE`, `CREATE/DROP TABLESPACE`, `… CONCURRENTLY`, `REINDEX DATABASE/SYSTEM`, `ALTER SYSTEM`, subscriptions) or explicit transaction control (`BEGIN`/`START TRANSACTION`/`COMMIT`/`ROLLBACK`), or a lone `CALL`, the batch runs without the `BEGIN` wrapper; each statement commits on its own. A final `COMMIT` closes any transaction the batch left open (same outcome as the old wrapper); on error it is `ROLLBACK`. Read-only profiles always keep `BEGIN READ ONLY`. **Held transactions**: those unwrapped batches run on a dedicated `pg.Client` (outside the pool). If a Run ends with the backend in a transaction (`getTransactionStatus() === 'T'`) and the browser sent a `txKey` (`<pageId>:<side>:<tabId>`), the client is held for that tab instead of being committed — later Runs from the tab continue it until COMMIT/ROLLBACK (typed or via the bar). Without a `txKey` the old final `COMMIT` applies. Auto-rollback: idle timeout, tab/page closed, disconnect/profile switch/session sweep, any statement error (whole transaction rolls back). Max 5 per connection; a held transaction refuses another database; `expectTx` with nothing held answers 409 and runs nothing (never silently auto-commits).
- Comparison ("Run Both") uses the **last** result set with columns on each side. If a side has no result set with columns (e.g., a batch ending in `UPDATE`), comparison is blocked with a toast.

## Features Reference

| Feature | How it works |
|---|---|
| **Query tabs** | Per-panel tabs with auto-save by DB. `tabsState[side]`, `scheduleAutoSave`. |
| **Query history** | Stored in `localStorage` under `queryHistory:{ms,pg}`. |
| **Snippets** | Saved in `localStorage` under `sqlSnippets`. `toggleSnippets`, `addSnippet`, `insertSnippet`. |
| **Find in results** | `applyGlobalFilter(side, q)` — filters all columns, stored in `viewState[id].globalFilter`. |
| **Column stats** | Click σ icon on any header → `showColStats()` shows min/max/distinct/null popup. |
| **Resizable columns** | Drag column border → `startColResize()`. Widths stored in `colWidths` map per container. |
| **Copy row as INSERT** | Right-click row → `_buildInsertFromRow()`. Quotes identifiers per dialect. |
| **Edit row/cell → UPDATE, Delete row → DELETE** | Right-click a result cell. Target table comes from the result block's own statement, parsed at render time (`_parseBaseTable` → `viewState[subId]._sourceTable`) — never from the sidebar selection (`activeTableKey`). Only single-base-table SELECTs are editable (JOINs, subqueries, comma FROM-lists, views, CTEs are rejected). WHERE is scoped by PK (`fetchPk`, `/pk` endpoint), falling back to identifier-ish columns (`_pickIdentifierCols`), then all columns — each with a warning comment. Generated SQL is inserted into the editor for review, never auto-executed. |
| **CSV / JSON export** | `resultsToCSV`, `resultsToJSON`, `copyCSV`, `downloadCSV`, `copyJSON`, `downloadJSON`. |
| **Row counts** | `Row counts` button → `loadRowCounts(side)`. Posts `{ query, database }` to the pane's `/query` through `api()` with names quoted by `_quoteIdent`, `COUNT(*)` in batches of 5, stores in `tableRowCounts[side]` (Map); stops quietly if the pane's database changes mid-run. SQL Server uses `WITH (NOLOCK)`. |
| **Script templates** | Snippets popover (toolbar Snippets, or a table/view `⋯` → Templates… via `openTemplates(side, schema, name)`) has two tabs, Templates (default) and My snippets; the last tab shown is kept for the page session. Templates come from `public/sql-templates.js` (`window.SqlTemplates`: 23 built-ins in Query / Join / Group / Advanced / Change data, SQL Server or PostgreSQL dialect from `srvType`). The Table picker lists the current database's tables and views (default: the sidebar's active one, else "No table — use placeholders"). With a table, `insertTemplate(side, id)` fills real names from `fetchTableCols`, the real primary key from `fetchPk` (every column of a composite key scopes UPDATE/DELETE/upsert; without a readable key the WHERE gets a `-- no primary key found` comment) and joins along the table's first foreign key (a composite foreign key uses only its first column); without a table every name is a `<blank>`. Computed, generated, identity and rowversion columns are never written (INSERT lists, upsert, SET targets). If the database or editor tab changes while it loads, nothing is inserted. Inserted at the cursor on a fresh line, never run; the inserted range is marked (`editor._tplRange`, `insertTemplateText`) so Tab (`selectNextPlaceholder`) walks only its blanks and cycles back to the first one left; once every blank is filled in, Tab indents normally again. |
| **Refresh objects** | Refresh icon beside Row counts in every sidebar → `refreshObjects(side)`. Re-fetches tables, views and functions/procedures for the current database through `loadObjectLists(side, db)`, the same helper a database switch (`onDbChange`) uses: views and functions/procedures fall back to empty when the login cannot list them (`aria-busy` + spinning icon while loading; clicks meanwhile are ignored), drops that pane's `colCache`/`pkCache` entries, keeps the active and expanded tables that still exist (`applyRefreshedObjects`) and reloads their columns. Editor tabs and the collapsed schema/group state are untouched. Toast `Refreshed · N tables, N views, N functions` (N procedures on SQL Server); if the tables cannot be loaded, an error toast and the old list stays. |
| **Column search** | Sidebar search matches table names, schema names, and cached column names (`colCache`). |
| **Paste as VALUES** | TSV paste detected via `_looksLikeTSV` → banner offers `convertPasteToValues`. |
| **Schema diff** | `openSchemaDiff()` fetches both sides' table lists; `renderSchemaDiffView()` shows only-left / only-right / both. |
| **Decompress** | `tryDecompressString` — base64 gzip/deflate (e.g. SQL Server CompressorHelper blobs). |
| **Compare tool** | Side-by-side text diff with inline word-level highlighting. |
| **PostgreSQL Admin** | Tools → PostgreSQL Admin (`PgAdmin.open({side, tab, filter})`). Tabs: Dashboard, Databases, Roles, Sessions, Locks, Queries, Maintenance, Indexes, Settings, Extensions, Backup. Targets the active PG panel (picker when several). Auto-refresh (5 s) on Dashboard/Sessions/Locks. Role edits send only changed flags (restating SUPERUSER needs superuser). Settings use `ALTER SYSTEM` + `pg_reload_conf()`. No restore yet. |
| **SQL Server Admin** | Tools → SQL Server Admin (`MsAdmin.open({side, tab, filter})`). Tabs: Dashboard, Databases (findings: no full backup in 7 days, FULL recovery without log backups, log ≥ 80% full, auto-shrink/close, page verify), Sessions (head-blocker tagging, Kill, open SQL in editor), Top queries (plan cache), Waits (with plain-language hints), Indexes (LIMITED fragmentation, unused, Rebuild/Reorganize/Stats), Missing indexes (Script CREATE INDEX), Backups (msdb history), Agent jobs (Start/Stop). Sidebar table `⋯` adds Index health / Script REBUILD / Script UPDATE STATISTICS. Scripts open in an editor tab, never auto-run. |
| **Script DDL / maintenance from sidebar** | PG panels' `⋯` menu (`PgAdmin.objectMenuItems`): Script CREATE/DROP/TRUNCATE TABLE, VACUUM ANALYZE/ANALYZE/REINDEX, Script CREATE OR REPLACE VIEW/FUNCTION/PROCEDURE, Script DROP with arg types. DDL comes from `/admin/ddl` (`buildTableDdl`: columns, identity/generated, defaults, constraints, indexes, owner, comments; not partitions/inheritance/storage options) and opens in a new editor tab, never auto-run. Both engines' table/view `⋯` menus also have Copy table name, Count rows, Script columns (SQL Server adds Script DROP/TRUNCATE TABLE; destructive entries sit last, `danger`), and a `⋯` button beside each database picker offers Copy database name, Refresh databases, List tables. |
| **Manual transactions** | PostgreSQL only. Run `BEGIN`, then statements, then `ROLLBACK`/`COMMIT` as separate Runs in one tab: the tab gets a `TX` badge and a "Transaction open · db · age" bar with Commit/Rollback (`PgTx`, `public/pg-tx-ui.js`; server in `pg-tx.js`). Rolled back automatically on idle (`TX_IDLE_TIMEOUT_MS`), tab/page close, disconnect, or a statement error. |
| **Full-window results** | Expand icon in the results bar (`#<side>FullBtn`, shown with the other result buttons) → `toggleResultsFullscreen(side)` toggles `results-fullscreen` on that pane's live `.results-area` (fixed, z-index 8000, below menus/dialogs/toasts), so sort, filters, selection, context menus and export keep working. Exit with the toggle, the Close button or Esc (`closeResultsFullscreen`); Esc defers to open dialogs/menus. Locks body scroll, restores focus to the button. |
| **Notepad++ extras** | `public/editor-plus.js`; settings in `localStorage.editorPlus`, edited live in Tools → Editor options… (no Save button). The master switch `enabled` off = every editor behaves exactly as before (no find bar, gutter, highlight or keys; Ctrl-F falls through to the browser's find); the feature checkboxes are disabled while it is off. Keys: Ctrl-F / Cmd-F find, Ctrl-H replace, F3 / Shift-F3 next / previous, Ctrl-G go to line, Alt-Z word wrap, Esc closes the bar (before leaving the full-window editor). On macOS only Cmd-F (find) and Cmd-Alt-F (replace) are bound (`findKeyNames`), so Ctrl-F / Ctrl-H keep CodeMirror's emacs-style cursor keys; there is no go-to-line key on a Mac. Showing a match moves the cursor but never selects text, because Ctrl-Enter runs only the selection when there is one. Replace shows a current match the cursor is not on before the next press replaces it (Notepad++ style). Replace all is one undo step; it opens folds inside the replaced span (an accepted side effect of the single change; undo restores them). In selection is unticked, and the whole text searched, once its text is gone (tab switch, Format, history load, deleting it). Find-bar replaces (origin `+ep-replace`) never open autocomplete (the change handlers skip `AC.trigger`). Scrollbar match ticks are drawn by editor-plus itself. Folding covers `( … )`, `BEGIN … END`, `CASE … END` and `/* … */`; it skips `BEGIN TRAN/TRANSACTION/WORK`, `BEGIN;` and PL/pgSQL `END IF/LOOP`, and reads PL/pgSQL `END CASE` as one closer. Keymap precedence: the editor-plus keymap is added with `cm.addKeyMap(map, true)`, but CodeMirror 5 still checks addKeyMap maps BEFORE `extraKeys`. Only Esc overlaps; it passes to `extraKeys` when the autocomplete list is open. Any future key added to that map shadows the same key in `extraKeys`. |
| **Full-window query editor** | Expand icon at the right end of the editor toolbar (`#<side>EditorFullBtn`) → `toggleEditorFullscreen(side)` toggles `editor-fullscreen` on that pane's live `.editor-area` (fixed, z-index 8000), so the whole workspace — tabs, toolbar, CodeMirror, splitter, results, held-transaction bar, history/snippets — keeps working on the same DOM. A header strip (`renderEditorFsHead`) repeats the target line (engine, profile, user@host › database, health, Read-only / Production badges, hazard spine) because the panel header is covered. The editor opens at ~60% of the window; the splitter height is remembered for full-window mode only (`_editorFsHeights`, never written to `editorHeight:<side>`). Esc closes, in order: nested full-window results, an open history/snippets popover, the autocomplete list, the find bar (`EditorPlus.isFindOpenIn`), then the mode. Only one pane is full window at a time. |

## Critical Implementation Note

`public/index.html` is ~11,000 lines. **Never use the Edit tool for large block replacements on this file** — it truncates the file. Always use Python scripts via Bash (`mcp__workspace__bash`) for any replacement that touches more than ~20 lines at once.

## Imported Claude Cowork project instructions
