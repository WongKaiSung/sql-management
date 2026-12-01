const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const admin = require(path.resolve(__dirname, '..', 'pg-admin.js'));

test('statements PostgreSQL refuses inside a transaction block need autocommit', () => {
  const cases = [
    [['VACUUM'], true],
    [['vacuum (analyze) public.orders'], true],
    [['-- nightly\nVACUUM FULL orders'], true],
    [['CREATE DATABASE sales'], true],
    [['drop database old_sales'], true],
    [['CREATE INDEX CONCURRENTLY orders_note_idx ON orders (note)'], true],
    [['create unique index concurrently ux on t (a)'], true],
    [['DROP INDEX CONCURRENTLY ux'], true],
    [['REINDEX DATABASE sales'], true],
    [['REINDEX TABLE CONCURRENTLY orders'], true],
    [['ALTER SYSTEM SET work_mem = \'64MB\''], true],
    [['CREATE TABLESPACE fast LOCATION \'/ssd\''], true],
    [['BEGIN', 'UPDATE t SET a = 1', 'COMMIT'], true],
    [['START TRANSACTION', 'DELETE FROM t'], true],
    [['CALL archive_orders()'], true],
    [['CALL archive_orders()', 'UPDATE t SET a = 1'], false],
    [['REINDEX TABLE orders'], false],
    [['SELECT 1', 'UPDATE t SET a = 1'], false],
    [["SELECT 'VACUUM'"], false],
    [['CREATE TABLE vacuum_log (id int)'], false],
    [['CREATE INDEX orders_note_idx ON orders (note)'], false],
  ];
  for (const [statements, want] of cases) {
    assert.equal(admin.pgNeedsAutocommit(statements), want, JSON.stringify(statements));
  }
});

test('identifiers and literals are quoted so names cannot break out of the SQL', () => {
  assert.equal(admin.pgIdent('users'), '"users"');
  assert.equal(admin.pgIdent('we"ird'), '"we""ird"');
  assert.throws(() => admin.pgIdent(''), /name required/i);
  assert.equal(admin.pgLiteral("it's"), "'it''s'");
});

test('CREATE DATABASE includes only the options given', () => {
  assert.equal(admin.buildCreateDatabaseSql({ name: 'sales' }), 'CREATE DATABASE "sales"');
  assert.equal(
    admin.buildCreateDatabaseSql({ name: 'sales', owner: 'app', template: 'template0', encoding: 'UTF8' }),
    `CREATE DATABASE "sales" OWNER "app" TEMPLATE "template0" ENCODING 'UTF8'`,
  );
});

test('DROP DATABASE can force-disconnect sessions', () => {
  assert.equal(admin.buildDropDatabaseSql({ name: 'old' }), 'DROP DATABASE "old"');
  assert.equal(admin.buildDropDatabaseSql({ name: 'old', force: true }), 'DROP DATABASE "old" WITH (FORCE)');
});

test('role SQL turns each given flag into KEYWORD or NOKEYWORD', () => {
  assert.equal(
    admin.buildRoleSql('create', {
      name: 'report', login: true, createdb: false, connLimit: 5,
      password: "p'w", validUntil: '2027-01-01', inRoles: ['readers'],
    }),
    `CREATE ROLE "report" WITH LOGIN NOCREATEDB CONNECTION LIMIT 5 PASSWORD 'p''w' VALID UNTIL '2027-01-01' IN ROLE "readers"`,
  );
  assert.equal(admin.buildRoleSql('alter', { name: 'report', superuser: false }), 'ALTER ROLE "report" WITH NOSUPERUSER');
  assert.equal(admin.buildRoleSql('alter', { name: 'report', password: '' }), 'ALTER ROLE "report"');
  assert.throws(() => admin.buildRoleSql('create', { name: 'x', connLimit: '5; DROP' }), /connection limit/i);
});

test('passwords are masked before SQL reaches the audit log', () => {
  assert.equal(
    admin.redactSecrets(`CREATE ROLE "a" WITH PASSWORD 'x''y' LOGIN`),
    `CREATE ROLE "a" WITH PASSWORD '***' LOGIN`,
  );
});

test('role membership grants and revokes', () => {
  assert.equal(admin.buildMembershipSql({ action: 'grant', role: 'readers', member: 'report' }), 'GRANT "readers" TO "report"');
  assert.equal(admin.buildMembershipSql({ action: 'revoke', role: 'readers', member: 'report' }), 'REVOKE "readers" FROM "report"');
});

test('maintenance operations map to the right command', () => {
  const t = { schema: 'public', table: 'orders' };
  assert.equal(admin.buildMaintenanceSql({ op: 'vacuum', ...t }), 'VACUUM "public"."orders"');
  assert.equal(admin.buildMaintenanceSql({ op: 'vacuum_full', ...t }), 'VACUUM FULL "public"."orders"');
  assert.equal(admin.buildMaintenanceSql({ op: 'vacuum_analyze', ...t }), 'VACUUM ANALYZE "public"."orders"');
  assert.equal(admin.buildMaintenanceSql({ op: 'analyze', ...t }), 'ANALYZE "public"."orders"');
  assert.equal(admin.buildMaintenanceSql({ op: 'reindex', ...t }), 'REINDEX TABLE "public"."orders"');
  assert.equal(admin.buildMaintenanceSql({ op: 'vacuum' }), 'VACUUM');
  assert.equal(admin.buildMaintenanceSql({ op: 'reindex', db: 'sales' }), 'REINDEX DATABASE "sales"');
  assert.throws(() => admin.buildMaintenanceSql({ op: 'drop' }), /unknown maintenance/i);
});

test('server settings use ALTER SYSTEM and reject unsafe names', () => {
  assert.equal(admin.buildSettingSql({ name: 'work_mem', value: '64MB' }), `ALTER SYSTEM SET work_mem = '64MB'`);
  assert.equal(admin.buildSettingSql({ name: 'pg_stat_statements.max', value: '5000' }), `ALTER SYSTEM SET pg_stat_statements.max = '5000'`);
  assert.equal(admin.buildSettingSql({ name: 'work_mem', reset: true }), 'ALTER SYSTEM RESET work_mem');
  assert.throws(() => admin.buildSettingSql({ name: 'work_mem; DROP TABLE x', value: '1' }), /invalid setting name/i);
});

test('extension SQL covers install, update and remove', () => {
  assert.equal(admin.buildExtensionSql({ action: 'create', name: 'pg_trgm' }), 'CREATE EXTENSION IF NOT EXISTS "pg_trgm"');
  assert.equal(admin.buildExtensionSql({ action: 'create', name: 'postgis', schema: 'gis' }), 'CREATE EXTENSION IF NOT EXISTS "postgis" SCHEMA "gis"');
  assert.equal(admin.buildExtensionSql({ action: 'update', name: 'pg_trgm' }), 'ALTER EXTENSION "pg_trgm" UPDATE');
  assert.equal(admin.buildExtensionSql({ action: 'drop', name: 'pg_trgm', cascade: true }), 'DROP EXTENSION "pg_trgm" CASCADE');
});

test('table DDL is rebuilt from catalog rows', () => {
  const ddl = admin.buildTableDdl({
    schema: 'public', name: 'orders', owner: 'app', comment: "it's",
    columns: [
      { name: 'id', type: 'bigint', notNull: true, default: null, identity: 'a', generated: '' },
      { name: 'note', type: 'text', notNull: false, default: "'x'::text", identity: '', generated: '', comment: 'free text' },
      { name: 'total', type: 'numeric', notNull: false, default: 'qty * price', identity: '', generated: 's' },
    ],
    constraints: [{ name: 'orders_pkey', def: 'PRIMARY KEY (id)' }],
    indexes: ['CREATE INDEX orders_note_idx ON public.orders USING btree (note)'],
  });
  assert.equal(ddl, [
    'CREATE TABLE "public"."orders" (',
    '    "id" bigint GENERATED ALWAYS AS IDENTITY NOT NULL,',
    `    "note" text DEFAULT 'x'::text,`,
    '    "total" numeric GENERATED ALWAYS AS (qty * price) STORED,',
    '    CONSTRAINT "orders_pkey" PRIMARY KEY (id)',
    ');',
    '',
    'CREATE INDEX orders_note_idx ON public.orders USING btree (note);',
    '',
    'ALTER TABLE "public"."orders" OWNER TO "app";',
    '',
    `COMMENT ON TABLE "public"."orders" IS 'it''s';`,
    `COMMENT ON COLUMN "public"."orders"."note" IS 'free text';`,
    '',
  ].join('\n'));
});

test('statementsSql orders by a whitelisted column and handles both column generations', () => {
  const modern = admin.statementsSql('mean');
  assert.match(modern, /total_exec_time/);
  assert.match(modern, /ORDER BY mean_ms DESC/);
  assert.match(admin.statementsSql('reads'), /ORDER BY s\.shared_blks_read DESC/);
  assert.match(admin.statementsSql('calls', false), /s\.total_time/);
  assert.doesNotMatch(admin.statementsSql('calls', false), /exec_time/);
  const hostile = admin.statementsSql('1; DROP TABLE x --');
  assert.match(hostile, /ORDER BY total_ms DESC/);
  assert.doesNotMatch(hostile, /DROP TABLE/);
});
