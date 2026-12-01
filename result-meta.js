'use strict';
// Optional display metadata for result sets.
//
// The drivers flatten temporal values into JSON-friendly shapes that lose what
// the column actually was: pg returns timestamp, timestamptz and date as JS Date
// objects (serialised as UTC ISO strings), and mssql does the same for datetime,
// datetime2, date and datetimeoffset. The grid needs to know which kind each
// column is so it can show a time zone offset only where the value has one.
//
// The metadata is an optional `temporal` field on a result entry:
//   { types: [kind|null, ...],   one entry per column, parallel to `columns`
//     wallZone: 'Asia/Kuala_Lumpur' | 'UTC',   zone the driver used to build
//                                              the Date of a zone-less value
//     sessionZone: 'Asia/Kuala_Lumpur' }       pg session TimeZone (when known)
// `kind` is one of: timestamp, timestamptz, date, time, timetz, datetimeoffset.
// Returns undefined when the result has no temporal column.

const PG_TEMPORAL_OIDS = {
  1082: 'date',
  1083: 'time',
  1114: 'timestamp',
  1184: 'timestamptz',
  1266: 'timetz',
};

const MSSQL_TEMPORAL_TYPES = {
  date: 'date',
  time: 'time',
  smalldatetime: 'timestamp',
  datetime: 'timestamp',
  datetime2: 'timestamp',
  datetimeoffset: 'datetimeoffset',
};

// Kinds whose value is an absolute instant, shown in the session time zone.
function isInstantKind(kind) {
  return kind === 'timestamptz' || kind === 'datetimeoffset';
}

function nodeTimeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

function pgNeedsSessionZone(fields) {
  return Array.isArray(fields) && fields.some(f => f && isInstantKind(PG_TEMPORAL_OIDS[f.dataTypeID]));
}

function pgTemporalMeta(fields, sessionZone) {
  if (!Array.isArray(fields)) return undefined;
  const types = fields.map(f => (f && PG_TEMPORAL_OIDS[f.dataTypeID]) || null);
  if (!types.some(Boolean)) return undefined;
  const meta = { types, wallZone: nodeTimeZone() };
  if (sessionZone && types.some(isInstantKind)) meta.sessionZone = String(sessionZone);
  return meta;
}

// `columns` is the mssql recordset.columns object: { name: { type: sql.<Type> } }.
function mssqlTemporalMeta(columns) {
  if (!columns || typeof columns !== 'object') return undefined;
  const types = Object.keys(columns).map(name => {
    const t = columns[name] && columns[name].type;
    const decl = t && typeof t.declaration === 'string' ? t.declaration.toLowerCase() : '';
    return MSSQL_TEMPORAL_TYPES[decl] || null;
  });
  if (!types.some(Boolean)) return undefined;
  // tedious runs with useUTC (default), so zone-less values arrive as the UTC
  // reading of the wall-clock value.
  return { types, wallZone: 'UTC' };
}

module.exports = { pgTemporalMeta, pgNeedsSessionZone, mssqlTemporalMeta };
