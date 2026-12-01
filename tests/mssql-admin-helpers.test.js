const test = require('node:test');
const assert = require('node:assert/strict');
const admin = require('../mssql-admin');

test('msIdent brackets names and doubles closing brackets', () => {
  assert.equal(admin.msIdent('orders'), '[orders]');
  assert.equal(admin.msIdent('we]ird'), '[we]]ird]');
  assert.equal(admin.msIdent('a b; DROP TABLE x'), '[a b; DROP TABLE x]');
  assert.throws(() => admin.msIdent(''), /Name required/);
  assert.throws(() => admin.msIdent('a\0b'), /NUL/);
  assert.throws(() => admin.msIdent('x'.repeat(129)), /128/);
});

test('buildKillSql accepts only a positive integer session id', () => {
  assert.equal(admin.buildKillSql({ sessionId: 57 }), 'KILL 57');
  assert.equal(admin.buildKillSql({ sessionId: '61' }), 'KILL 61');
  for (const bad of [0, -1, 1.5, 'abc', '57; SHUTDOWN', null, undefined, 40000]) {
    assert.throws(() => admin.buildKillSql({ sessionId: bad }), /sessionId/, String(bad));
  }
});

test('buildIndexMaintenanceSql quotes names and only offers ONLINE for rebuilds', () => {
  assert.equal(admin.buildIndexMaintenanceSql({ schema: 'dbo', table: 'Orders', index: 'IX_Orders_Date', action: 'rebuild' }),
    'ALTER INDEX [IX_Orders_Date] ON [dbo].[Orders] REBUILD');
  assert.equal(admin.buildIndexMaintenanceSql({ schema: 'sales', table: 'Orders', index: 'IX', action: 'rebuild', online: true }),
    'ALTER INDEX [IX] ON [sales].[Orders] REBUILD WITH (ONLINE = ON)');
  assert.equal(admin.buildIndexMaintenanceSql({ table: 'T', index: 'IX', action: 'reorganize', online: true }),
    'ALTER INDEX [IX] ON [dbo].[T] REORGANIZE');
  assert.equal(admin.buildIndexMaintenanceSql({ schema: 'dbo', table: 'T', action: 'rebuild' }),
    'ALTER INDEX ALL ON [dbo].[T] REBUILD');
  assert.equal(admin.buildIndexMaintenanceSql({ schema: 'dbo', table: 'T', index: 'a]b', action: 'reorganize' }),
    'ALTER INDEX [a]]b] ON [dbo].[T] REORGANIZE');
  assert.throws(() => admin.buildIndexMaintenanceSql({ schema: 'dbo', table: 'T', action: 'drop' }), /Unknown index action/);
});

test('buildUpdateStatsSql targets a table or the whole database', () => {
  assert.equal(admin.buildUpdateStatsSql({ schema: 'dbo', table: 'T' }), 'UPDATE STATISTICS [dbo].[T]');
  assert.equal(admin.buildUpdateStatsSql({ schema: 'dbo', table: 'T', fullscan: true }), 'UPDATE STATISTICS [dbo].[T] WITH FULLSCAN');
  assert.equal(admin.buildUpdateStatsSql({}), 'EXEC sp_updatestats');
});

test('top-queries ORDER BY comes from a whitelist', () => {
  assert.match(admin.topQueriesSql('reads'), /ORDER BY qs\.total_logical_reads DESC/);
  assert.match(admin.topQueriesSql('executions'), /ORDER BY qs\.execution_count DESC/);
  const hostile = admin.topQueriesSql('1; DROP TABLE x --');
  assert.match(hostile, /ORDER BY qs\.total_worker_time DESC/);
  assert.doesNotMatch(hostile, /DROP TABLE/);
});

test('index query measures fragmentation only when asked', () => {
  assert.match(admin.indexesSql(true), /dm_db_index_physical_stats/);
  assert.doesNotMatch(admin.indexesSql(false), /dm_db_index_physical_stats/);
});

test('permissionHint recognises DMV permission failures', () => {
  assert.match(admin.permissionHint({ number: 300, message: 'VIEW SERVER STATE permission was denied' }), /VIEW SERVER STATE/);
  assert.match(admin.permissionHint({ message: 'The SELECT permission was denied on the object' }), /VIEW SERVER STATE/);
  assert.equal(admin.permissionHint({ number: 208, message: 'Invalid object name' }), null);
});
