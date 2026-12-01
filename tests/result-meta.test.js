const test = require('node:test');
const assert = require('node:assert/strict');
const { pgTemporalMeta, pgNeedsSessionZone, mssqlTemporalMeta } = require('../result-meta');

test('pgTemporalMeta maps temporal OIDs and omits the field for other results', () => {
  assert.equal(pgTemporalMeta([{ dataTypeID: 23 }, { dataTypeID: 25 }]), undefined);
  assert.equal(pgTemporalMeta(undefined), undefined);
  const meta = pgTemporalMeta(
    [{ dataTypeID: 1184 }, { dataTypeID: 1114 }, { dataTypeID: 1083 }, { dataTypeID: 1266 }, { dataTypeID: 1082 }, { dataTypeID: 23 }],
    'Asia/Kuala_Lumpur');
  assert.deepEqual(meta.types, ['timestamptz', 'timestamp', 'time', 'timetz', 'date', null]);
  assert.equal(meta.sessionZone, 'Asia/Kuala_Lumpur');
  assert.equal(typeof meta.wallZone, 'string');
});

test('pgTemporalMeta only reports a session zone when an instant column exists', () => {
  assert.equal(pgTemporalMeta([{ dataTypeID: 1114 }], 'UTC').sessionZone, undefined);
  assert.equal(pgNeedsSessionZone([{ dataTypeID: 1114 }]), false);
  assert.equal(pgNeedsSessionZone([{ dataTypeID: 1184 }]), true);
  assert.equal(pgNeedsSessionZone([{ dataTypeID: 1266 }]), false, 'timetz arrives as a string with its own offset');
});

test('mssqlTemporalMeta maps recordset column types', () => {
  const col = (declaration) => ({ type: { declaration } });
  assert.equal(mssqlTemporalMeta({ a: col('int') }), undefined);
  const meta = mssqlTemporalMeta({
    dto: col('datetimeoffset'), dt2: col('datetime2'), dt: col('datetime'), sd: col('smalldatetime'),
    d: col('date'), t: col('time'), n: col('int'),
  });
  assert.deepEqual(meta.types, ['datetimeoffset', 'timestamp', 'timestamp', 'timestamp', 'date', 'time', null]);
  assert.equal(meta.wallZone, 'UTC');
});
