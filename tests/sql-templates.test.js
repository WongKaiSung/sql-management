const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const T = require('../public/sql-templates.js');

const IDS = ['select-where', 'select-distinct', 'select-paging', 'select-date-range', 'inner-join', 'left-join',
  'update-join', 'group-count', 'group-sum', 'group-having', 'find-duplicates', 'cte', 'row-number', 'subquery-in',
  'exists', 'union-all', 'case-when', 'insert-values', 'insert-select', 'update-where', 'delete-where', 'upsert',
  'transaction'];

const sample = {
  schema: 'sales', name: 'orders', pk: ['id'],
  columns: [
    { name: 'id', type: 'integer', identity: true },
    { name: 'customer_id', type: 'integer', fk: { refSchema: 'sales', refTable: 'customers', refColumn: 'id' } },
    { name: 'total', type: 'numeric' },
    { name: 'created_at', type: 'timestamptz' },
    { name: 'note', type: 'text' },
  ],
};
const related = {
  schema: 'sales', name: 'customers', fkColumn: 'customer_id', refColumn: 'id',
  columns: [{ name: 'id', type: 'integer' }, { name: 'name', type: 'text' }],
};

test('every template builds for both dialects with and without a table', () => {
  assert.equal(T.TEMPLATES.length, 23);
  for (const id of IDS) {
    for (const dialect of ['ms', 'pg']) {
      for (const ctx of [{ dialect }, { dialect, table: sample, related }, { dialect, table: sample, related: null }]) {
        const sql = T.build(id, ctx);
        assert.equal(typeof sql, 'string');
        assert.ok(!/undefined|\bnull\b/.test(sql), `${id}/${dialect}: leaked value\n${sql}`);
        const end = id === 'transaction' && dialect === 'ms' ? 'COMMIT TRAN;\n' : ';\n';
        assert.ok(sql.endsWith(end), `${id}/${dialect} ending`);
      }
    }
  }
});

test('without a table every name is a blank', () => {
  const sql = T.build('inner-join', { dialect: 'pg' });
  assert.match(sql, /<table>/);
  assert.match(sql, /<column>/);
  assert.ok(!sql.includes('public.'));
});

test('with a table, real names and the FK join appear', () => {
  const sql = T.build('inner-join', { dialect: 'pg', table: sample, related });
  assert.ok(sql.includes('INNER JOIN sales.customers AS c ON c.id = o.customer_id'), sql);
});

test('dialect differences', () => {
  const ctx = (dialect) => ({ dialect, table: sample, related });
  assert.ok(T.build('select-where', ctx('ms')).includes('SELECT TOP 100'));
  assert.ok(T.build('select-where', ctx('pg')).includes('LIMIT 100'));
  assert.ok(T.build('select-paging', ctx('ms')).includes('OFFSET 0 ROWS FETCH NEXT 50 ROWS ONLY'));
  assert.ok(T.build('select-paging', ctx('pg')).includes('LIMIT 50 OFFSET 0'));
  assert.match(T.build('upsert', ctx('ms')), /MERGE/);
  assert.match(T.build('upsert', ctx('pg')), /ON CONFLICT \(id\) DO UPDATE/);
});

test('identifiers are quoted only when needed', () => {
  assert.equal(T.ident('pg', 'orders'), 'orders');
  assert.equal(T.ident('pg', 'Order'), '"Order"');
  assert.equal(T.ident('pg', 'order'), '"order"');
  assert.equal(T.ident('ms', 'order'), '[order]');
  assert.equal(T.ident('ms', 'a]b'), '[a]]b]');
});

test('missing column kinds become blanks', () => {
  const t = { schema: 'public', name: 't', columns: [{ name: 'id', type: 'int' }] };
  assert.ok(T.build('group-sum', { dialect: 'pg', table: t }).includes('<number_column>'));
  assert.ok(T.build('select-date-range', { dialect: 'pg', table: t }).includes('<date_column>'));
  assert.ok(T.build('inner-join', { dialect: 'pg', table: t }).includes('<other_table>'));
});

test('SQL Server transaction is one batch', () => {
  const ms = T.build('transaction', { dialect: 'ms' });
  const body = ms.slice(ms.indexOf('BEGIN TRAN'), ms.indexOf('COMMIT TRAN'));
  assert.ok(!body.includes(';'));
  const pg = T.build('transaction', { dialect: 'pg' });
  assert.match(pg, /^BEGIN;/m);
  assert.match(pg, /COMMIT;/);
});

test('TEMPLATES lists each id once with a category and a registry icon', () => {
  const ids = T.TEMPLATES.map((t) => t.id);
  assert.deepEqual([...ids].sort(), [...IDS].sort());
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'icons.js'), 'utf8');
  const m = src.match(/var DATA = (\{.*\});/);
  const names = Object.keys(JSON.parse(m[1]));
  for (const t of T.TEMPLATES) {
    assert.ok(T.CATEGORIES.includes(t.category), t.id);
    assert.ok(names.includes(t.icon), `${t.id} icon ${t.icon}`);
    assert.ok(t.label);
  }
});


test('upsert omits an identity key from INSERT but keeps a plain key', () => {
  for (const dialect of ['ms', 'pg']) {
    const sql = T.build('upsert', { dialect, table: sample });
    const insert = dialect === 'ms'
      ? sql.slice(sql.indexOf('NOT MATCHED'))
      : sql.slice(sql.indexOf('INSERT INTO'), sql.indexOf('ON CONFLICT'));
    assert.ok(!/\bid\b/.test(insert), `${dialect}\n${sql}`);
    assert.ok(/INSERT[^(]*\(customer_id, total, created_at, note\)/.test(insert), `${dialect}\n${sql}`);
    const plain = { schema: 'public', name: 'codes', columns: [{ name: 'code', type: 'text' }, { name: 'label', type: 'text' }] };
    assert.ok(/INSERT[^(]*\(code, label\)/.test(T.build('upsert', { dialect, table: plain })));
  }
  assert.match(T.build('upsert', { dialect: 'ms', table: sample }), /ON target\.id = source\.id/);
});

test('blanks from awkward column names stay single tokens', () => {
  const t = { schema: 'dbo', name: 'T', columns: [{ name: 'Order ID', type: 'int' }, { name: 'a<b>', type: 'text' }] };
  for (const dialect of ['ms', 'pg']) {
    for (const id of ['insert-values', 'upsert']) {
      const sql = T.build(id, { dialect, table: t });
      assert.ok(sql.includes('<Order_ID>'), sql);
      for (const m of sql.match(/<[^>\n]*>/g) || []) assert.match(m, /^<[^<>\s]+>$/, m);
    }
  }
});

test('reserved words are per dialect', () => {
  assert.equal(T.ident('ms', 'percent'), '[percent]');
  assert.equal(T.ident('pg', 'window'), '"window"');
  assert.equal(T.ident('ms', 'Window'), 'Window');
  assert.equal(T.ident('pg', 'percent'), 'percent');
  assert.equal(T.ident('ms', 'OrderId'), 'OrderId');
});

test('type heuristics ignore interval/point and ms timestamp', () => {
  const cols = [{ name: 'id', type: 'int' }, { name: 'span', type: 'interval' }, { name: 'pt', type: 'point' },
    { name: 'v', type: 'timestamp' }, { name: 'n', type: 'bigint' }];
  assert.equal(T.pickColumns(cols, 'pg').number, 'n');
  assert.equal(T.pickColumns(cols.slice(0, 3), 'pg').number, null);
  assert.equal(T.pickColumns(cols, 'ms').date, null);
  assert.equal(T.pickColumns(cols, 'pg').date, 'v');
  assert.equal(T.pickColumns(cols).date, 'v');
});

test('aliases are always valid identifiers', () => {
  const mk = (name, cols) => ({ schema: 'public', name, columns: cols || [{ name: 'id', type: 'int' }, { name: 'org_id', type: 'int', fk: {} }] });
  const rel = { schema: 'public', name: 'organizations', fkColumn: 'org_id', refColumn: 'id', columns: [{ name: 'id', type: 'int' }, { name: 'name', type: 'text' }] };
  for (const dialect of ['ms', 'pg']) {
    const sql = T.build('inner-join', { dialect, table: mk('orders'), related: rel });
    const aliases = [...sql.matchAll(/ AS ([a-z_][a-z0-9_]*)\b/g)].map((m) => m[1]);
    assert.ok(!aliases.includes('or'), sql);
    assert.ok(/FROM \S+\.orders AS o\nINNER JOIN \S+\.organizations AS r /.test(sql), sql);
    const s2 = T.build('select-where', { dialect, table: mk('2024_sales') });
    assert.match(s2, /FROM [^\n]+ AS t\n/);
  }
});

const cols = (...defs) => defs.map(([name, type, extra]) => Object.assign({ name, type }, extra || {}));

test('I1: rowversion, computed and generated columns are never written', () => {
  const ms = { schema: 'dbo', name: 'Items', pk: ['ItemID'], columns: cols(
    ['ItemID', 'int', { identity: true }], ['Name', 'nvarchar'], ['Total', 'int', { identity: true }],
    ['Qty', 'int'], ['RowVer', 'timestamp'], ['Stamp', 'rowversion']) };
  for (const id of ['insert-values', 'insert-select', 'upsert']) {
    const sql = T.build(id, { dialect: 'ms', table: ms });
    assert.ok(!/RowVer|Stamp|Total/.test(sql), `${id}\n${sql}`);
  }
  const pg = { schema: 'public', name: 'items', pk: ['id'], columns: cols(
    ['id', 'integer', { identity: true }], ['name', 'text'], ['total', 'numeric', { identity: true }], ['qty', 'integer']) };
  for (const id of ['insert-values', 'insert-select', 'upsert']) {
    assert.ok(!/total/.test(T.build(id, { dialect: 'pg', table: pg })), id);
  }
  // SET targets skip computed/generated and rowversion columns
  const onlyComputed = { schema: 'public', name: 'c', pk: ['id'], columns: cols(['id', 'int'], ['calc', 'numeric', { identity: true }]) };
  for (const id of ['update-where', 'transaction']) {
    const sql = T.build(id, { dialect: 'pg', table: onlyComputed });
    assert.ok(!/calc/.test(sql), sql);
    assert.ok(sql.includes('SET <column> ='), sql);
  }
  const ver = { schema: 'dbo', name: 'v', pk: ['id'], columns: cols(['id', 'int'], ['rv', 'timestamp'], ['label', 'varchar']) };
  assert.ok(T.build('update-where', { dialect: 'ms', table: ver }).includes('SET label ='));
  // still readable
  assert.ok(T.build('select-where', { dialect: 'ms', table: ms }).includes('Total'));
});

test('I2: composite primary key scopes every destructive template', () => {
  const t = { schema: 'dbo', name: 'OrderLines', pk: ['OrderID', 'LineNo'], columns: cols(
    ['OrderID', 'int'], ['LineNo', 'int'], ['Sku', 'varchar'], ['Qty', 'int']) };
  for (const dialect of ['ms', 'pg']) {
    for (const id of ['delete-where', 'update-where', 'transaction']) {
      const sql = T.build(id, { dialect, table: t });
      assert.match(sql, /OrderID"? = [^\n]+\n\s+AND ["[]?LineNo["\]]? = /i, `${dialect} ${id}\n${sql}`);
      assert.ok(!/no primary key found/.test(sql), sql);
    }
  }
  const ms = T.build('upsert', { dialect: 'ms', table: t });
  assert.ok(ms.includes('ON target.OrderID = source.OrderID AND target.[LineNo] = source.[LineNo]'), ms);
  const pg = T.build('upsert', { dialect: 'pg', table: t });
  assert.ok(pg.includes('ON CONFLICT ("OrderID", "LineNo")'), pg);
});

test('I2: without a primary key the key is never a computed column and a comment warns', () => {
  const t = { schema: 'public', name: 'ev', columns: cols(['calc', 'numeric', { identity: true }], ['code', 'varchar'], ['n', 'integer']) };
  for (const dialect of ['ms', 'pg']) {
    for (const id of ['delete-where', 'update-where', 'transaction']) {
      const sql = T.build(id, { dialect, table: t });
      assert.ok(sql.includes('-- no primary key found: check this WHERE matches one row'), sql);
      assert.ok(/WHERE code = /.test(sql), sql);
    }
  }
  // a column named id wins even when flagged identity
  const named = { schema: 'public', name: 'ev', columns: cols(['calc', 'numeric'], ['id', 'integer', { identity: true }]) };
  assert.ok(/WHERE id = /.test(T.build('delete-where', { dialect: 'pg', table: named })));
  // upsert with no PK uses a blank conflict target
  assert.ok(T.build('upsert', { dialect: 'pg', table: t }).includes('ON CONFLICT (<unique_column>)'));
  assert.ok(T.build('upsert', { dialect: 'ms', table: t }).includes('ON target.<unique_column> = source.<unique_column>'));
  // an empty pk array means unknown
  assert.ok(T.build('delete-where', { dialect: 'pg', table: Object.assign({}, t, { pk: [] }) }).includes('no primary key found'));
});

test('I3: a wide table projects every column a template references', () => {
  const c = Array.from({ length: 18 }, (_, i) => ({ name: `c${i + 1}`, type: 'integer' }));
  c[0] = { name: 'id', type: 'integer' };
  c[14] = { name: 'user_id', type: 'integer', fk: { refSchema: 'public', refTable: 'u', refColumn: 'id' } };
  c[16] = { name: 'created_at', type: 'timestamp' };
  c[17] = { name: 'label', type: 'text' };
  const table = { schema: 'public', name: 'events', pk: ['id'], columns: c };
  const refs = (sql, a) => [...sql.matchAll(new RegExp('\\b' + a + '\\.(\\w+)', 'g'))].map((m) => m[1]);
  for (const dialect of ['ms', 'pg']) {
    const rn = T.build('row-number', { dialect, table });
    const rnInner = rn.slice(rn.indexOf('WITH ranked AS ('), rn.indexOf('ROW_NUMBER'));
    for (const col of refs(rn, 'r').filter((n) => n !== 'rn')) assert.ok(rnInner.includes('.' + col), `${col}\n${rn}`);
    for (const col of refs(rn.slice(rn.indexOf('ROW_NUMBER'), rn.indexOf('AS rn')), 'e')) assert.ok(rnInner.includes('.' + col), `${col}\n${rn}`);
    const cte = T.build('cte', { dialect, table });
    const base = cte.slice(0, cte.indexOf('FROM'));
    const gb = cte.match(/GROUP BY (\w+)/)[1];
    assert.ok(base.includes(gb), `${gb}\n${cte}`);
    const dup = T.build('find-duplicates', { dialect, table });
    const list = dup.slice(dup.indexOf('SELECT', dup.indexOf('FROM (')), dup.indexOf('COUNT'));
    for (const col of refs(dup, 'd').filter((n) => n !== 'dup_count')) assert.ok(new RegExp('\\b' + col + '\\b').test(list), `${col}\n${dup}`);
    assert.ok(/\bid\b/.test(list), dup);
  }
});

test('M1: a table whose alias is x does not alias the placeholder table to x too', () => {
  const t = { schema: 'public', name: 'xrefs', columns: cols(['id', 'int'], ['v', 'text']) };
  for (const id of ['inner-join', 'exists', 'subquery-in']) {
    const sql = T.build(id, { dialect: 'pg', table: t });
    const as = [...sql.matchAll(/ AS ([a-z_][a-z0-9_]*)\b/g)].map((m) => m[1]);
    assert.ok(as.includes('x'), sql);
    assert.equal(as.filter((a) => a === 'x').length, 1, sql);
  }
});

test('M2: blanks and values are quoted by their own column type', () => {
  const t = { schema: 'public', name: 'people', pk: ['id'], columns: cols(['id', 'int'], ['name', 'text'], ['born', 'date'], ['age', 'int']) };
  const ins = T.build('insert-values', { dialect: 'pg', table: t });
  assert.ok(ins.includes("VALUES (<id>, '<name>', '<born>', <age>)"), ins);
  const up = T.build('upsert', { dialect: 'pg', table: t });
  assert.ok(up.includes("'<name>'") && !up.includes("'<age>'"), up);
  // related column type comes from the related table
  const pets = { schema: 'public', name: 'pets', columns: cols(['id', 'int'], ['owner_id', 'int', { fk: { refSchema: 'public', refTable: 'owners', refColumn: 'id' } }]) };
  const rel = { schema: 'public', name: 'owners', fkColumn: 'owner_id', refColumn: 'id', columns: cols(['id', 'int'], ['name', 'text']) };
  assert.ok(T.build('subquery-in', { dialect: 'pg', table: pets, related: rel }).includes("o.name = '<value>'"));
  const withNick = Object.assign({}, pets, { columns: pets.columns.concat([{ name: 'nick', type: 'text' }]) });
  const uj = T.build('update-join', { dialect: 'pg', table: withNick, related: rel });
  assert.ok(uj.includes("o.name = '<value>'") && uj.includes("SET nick = '<value>'"), uj);
});

test('M3: SQL Server text, ntext and image are not the text column', () => {
  const c = cols(['id', 'int'], ['body', 'ntext'], ['legacy', 'text'], ['pic', 'image'], ['title', 'nvarchar']);
  assert.equal(T.pickColumns(c, 'ms').text, 'title');
  assert.equal(T.pickColumns(c.slice(0, 4), 'ms').text, null);
  assert.equal(T.pickColumns(cols(['id', 'int'], ['t', 'text']), 'pg').text, 't');
});

test('P3: find-duplicates never repeats a column in ORDER BY', () => {
  const table = { schema: 'dbo', name: 'OrderLines', pk: ['OrderID', 'LineNo'], columns: [
    { name: 'OrderID', type: 'int', fk: { refSchema: 'dbo', refTable: 'Orders', refColumn: 'OrderID' } },
    { name: 'LineNo', type: 'int' },
  ] };
  for (const dialect of ['ms', 'pg']) {
    const sql = T.build('find-duplicates', { dialect, table });
    const order = sql.match(/ORDER BY (.*);/)[1].split(', ');
    assert.equal(new Set(order).size, order.length, sql);
  }
});

test('P4: no-PK fallback key skips LOB and non-comparable types', () => {
  const ms = { schema: 'dbo', name: 'Docs', pk: [], columns: [
    { name: 'Body', type: 'text' }, { name: 'Doc', type: 'xml' }, { name: 'Name', type: 'nvarchar' }] };
  assert.equal(T.pickColumns(ms.columns, 'ms', []).key, 'Name');
  const pg = [{ name: 'j', type: 'json' }, { name: 'b', type: 'bytea' }, { name: 'x', type: 'xml' }, { name: 'n', type: 'text' }];
  assert.equal(T.pickColumns(pg, 'pg', []).key, 'n');
  const none = T.build('delete-where', { dialect: 'ms', table: { schema: 'dbo', name: 'D', pk: [], columns: [{ name: 'Body', type: 'image' }] } });
  assert.ok(!/\bBody\b\s*=/.test(none), none);
  assert.ok(none.includes('<column>'), none);
});

test('P5: uuid, xml, interval, json and network blanks are quoted', () => {
  const cases = [['ms', 'uniqueidentifier'], ['ms', 'xml'], ['pg', 'uuid'], ['pg', 'interval'], ['pg', 'json'],
    ['pg', 'jsonb'], ['pg', 'inet'], ['pg', 'cidr'], ['pg', 'macaddr'], ['pg', 'xml']];
  const ctx = (dialect, type) => ({ dialect, table: { schema: 's', name: 't', pk: ['v'], columns: [{ name: 'v', type }] } });
  for (const [dialect, type] of cases) {
    assert.ok(T.build('delete-where', ctx(dialect, type)).includes("'<value>'"), `${dialect}/${type}`);
  }
});
