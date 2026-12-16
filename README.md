# SQL Management

SQL Management is a self-hosted browser interface for working with Microsoft SQL Server and PostgreSQL. It combines everyday querying, schema exploration, connection profiles, and side-by-side comparison in one lightweight Node.js application.

> [!IMPORTANT]
> SQL Management's HTTP API has no user authentication and uses the database credentials configured in the running server. Keep the default loopback binding unless you place it behind appropriate network and authentication controls.
>
> When several people share one server, each browser gets its own connections (tracked by a `sqlmgmt_sid` session cookie), so switching server or profile affects only the person who did it. That is isolation, not access control — anyone who can reach the API gets a session and the configured credentials with it.

## Features

- SQL Server, PostgreSQL, and split-view workspaces.
- Multiple connection panes with saved browser profiles and per-profile read-only mode.
- Server-enforced read-only profiles for query execution.
- Schema browsing for tables, views, columns, procedures, and PostgreSQL functions, with a sidebar refresh that picks up newly created objects.
- Query tabs, per-database auto-save, history, snippets, and saved-query tools.
- Script templates (Snippets → Templates, or a table's `⋯` → Templates…): 23 ready-made scripts — joins, GROUP BY, CTEs, window functions, upserts, transactions — in the right SQL Server or PostgreSQL dialect, filled in with the chosen table's real columns, primary key and foreign-key join. Templates are inserted for review, never run.
- Notepad++-style editor extras: a find/replace bar (match case, whole word, regex, in selection; Ctrl+F, Ctrl+H, F3 / Shift+F3), go to line (Ctrl+G), highlighting of the selected word's other matches, folding for parentheses, `BEGIN … END`, `CASE … END` and comments, and word wrap (Alt+Z) and show-whitespace toggles. Tools → Editor options… turns each one on or off, or all of them with one switch.
- PostgreSQL manual transactions: run `BEGIN`, then statements, then `COMMIT` or `ROLLBACK` as separate runs in one tab, with a Commit/Rollback bar and automatic rollback when the tab sits idle or closes.
- Quote- and comment-aware multi-statement batches with per-statement results.
- Side-by-side result comparison, including positional and key-column matching.
- Result filtering, column statistics, resizable columns, and row counts.
- CSV and JSON copy/download, charting, and query-plan tools.
- Paste tabular data as SQL `VALUES`, copy rows as `INSERT`, and inspect compressed values.
- Cross-database schema diff, query cancellation, hard timeouts, and local audit logs.
- SQL Server Admin (Tools menu): dashboard, databases with backup/log findings, sessions with blocking chains and Kill, top queries, wait statistics, index fragmentation and usage, missing indexes, backup history, and Agent jobs.
- PostgreSQL Admin (Tools menu): dashboard with replication-slot WAL retention, databases, roles, sessions, locks, slow queries (`pg_stat_statements`), maintenance, indexes with duplicate detection, settings, extensions, and `pg_dump` backups.
- Dark, light, and system themes.

## Requirements

- Node.js 18 or later.
- Network access and credentials for SQL Server, PostgreSQL, or both.
- A modern browser.

## Quick start

```powershell
git clone https://github.com/WongKaiSung/sql-management.git
cd sql-management
npm ci
Copy-Item .env.example .env
npm start
```

On macOS or Linux, use `cp .env.example .env` instead of `Copy-Item`.

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). The application can start with only one database engine configured; fill in the relevant values in `.env` or connect through the interface.

## Configuration

SQL Management reads `.env` directly at startup. The file is ignored by Git. These variables are available:

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | HTTP bind address. Keep loopback unless access is protected. |
| `PORT` | `3000` | HTTP port. |
| `QUERY_TIMEOUT_MS` | `60000` | Hard query timeout in milliseconds. |
| `AUDIT_QUERY_MAX` | `4000` | Maximum query-text characters written to each audit entry. |
| `SESSION_TTL_MS` | `28800000` (8 h) | How long an idle browser session keeps its pooled connections. |
| `TX_IDLE_TIMEOUT_MS` | `900000` (15 min) | An open PostgreSQL transaction held for an editor tab is rolled back after this long idle. |
| `MAINTENANCE_TIMEOUT_MS` | `1800000` (30 min) | Statement timeout for admin maintenance (VACUUM, ANALYZE, REINDEX, index rebuilds). |
| `PG_DUMP_PATH` | auto | `pg_dump` used for PostgreSQL Admin backups. Default: the newest PostgreSQL install on Windows, else `pg_dump` on `PATH`. |
| `RDNS_SERVERS` | empty | Comma-separated DNS servers for naming client IPs in the sessions views. Leave unset on Windows; see `.env.example` for containers. |
| `MSSQL_SERVER` | `localhost` | Initial SQL Server host or instance. |
| `MSSQL_USER` | `sa` | Initial SQL Server username. |
| `MSSQL_PASSWORD` | empty | Initial SQL Server password. |
| `MSSQL_DEFAULT_DB` | empty | Database selected on first load when no per-profile choice exists. |
| `MSSQL_ENCRYPT` | `false` | Enable SQL Server transport encryption. |
| `MSSQL_TRUST_SERVER_CERT` | `true` | Trust an unverified SQL Server certificate. Set `false` with a valid production certificate. |
| `PG_HOST` | `localhost` | Initial PostgreSQL host. |
| `PG_PORT` | `5432` | Initial PostgreSQL port. |
| `PG_USER` | `postgres` | Initial PostgreSQL username. |
| `PG_PASSWORD` | empty | Initial PostgreSQL password. |
| `PG_DEFAULT_DB` | empty | Database selected on first load when no per-profile choice exists. |

Startup values are defaults for this single server process. Connection settings can be changed at runtime from each pane. Saved profiles, including their passwords, are stored in the current browser's localStorage.

## Query behavior

- Clicking a table selects it and loads its columns; double-clicking inserts a limited `SELECT` (`TOP 1000` or `LIMIT 1000`, newest `id` first when the table has one) into the editor without running it.
- SQL Server batches execute each parsed statement independently. Use an explicit transaction inside one statement when atomicity is required.
- PostgreSQL batches run in a server-managed transaction and roll back on a mid-batch error. A run that leaves a transaction open (`BEGIN` without `COMMIT`) keeps it for that editor tab until you commit or roll back.
- Read-only profiles reject non-`SELECT` statements on the server.
- Destructive-query prompts in the browser are advisory and can be bypassed by direct API calls.
- The timeout applies to both database engines. Running queries can also be cancelled from the UI.

## Security and privacy

This project is intended for one trusted operator per running instance.

- **No application authentication:** anyone who can reach the HTTP port can call the API with the configured database access. Leave `HOST=127.0.0.1`, or use an authenticated reverse proxy and trusted network controls.
- **Database permissions remain decisive:** use separate least-privilege database accounts. A read-only profile adds server-side statement enforcement but does not replace database-level permissions.
- **Browser storage contains sensitive data:** saved connection profiles can include passwords, and query history can contain confidential SQL or values. Use a trusted browser profile and clear its site data when appropriate.
- **Audit logs contain SQL text:** every query creates a JSON-line record under `logs/`. Restrict filesystem access and define retention and secure-deletion practices suitable for your data.
- **TLS defaults favor local development:** review `MSSQL_ENCRYPT`, `MSSQL_TRUST_SERVER_CERT`, database transport encryption, and reverse-proxy TLS before production use.
- **Do not expose the Node process directly to the internet.** This application is not designed as a multi-user hosted SQL service.

Please report security issues privately as described in [SECURITY.md](SECURITY.md).

## Development

There is no frontend build step. The Express server serves a single-page application with local vendor assets.

```powershell
npm run check
npm test
pnpm audit --prod
```

The test suite uses Node's built-in test runner. `npm run check` validates the server and shared browser helper syntax.

## Deployment

- [Docker hosting guide](deploy/DOCKER-HOSTING-GUIDE.md)
- [IIS hosting guide](deploy/IIS-HOSTING-GUIDE.md)

Each browser gets its own connections, but everyone who can reach the server shares its `.env` credentials and there is no login. Run a separate instance for each isolated environment and keep it on a trusted network.

## License

SQL Management is available under the [MIT License](LICENSE). Icons are from [Lucide](https://lucide.dev) under the ISC License; see [LICENSES/lucide.txt](LICENSES/lucide.txt).
