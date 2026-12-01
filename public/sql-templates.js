(function attachSqlTemplates(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.SqlTemplates = api;
}(typeof window !== 'undefined' ? window : null, function createSqlTemplates() {
  const CATEGORIES = ['Query', 'Join', 'Group', 'Advanced', 'Change data'];

  const TEMPLATES = [
    { id: 'select-where', category: 'Query', label: 'Select with filter', icon: 'filter' },
    { id: 'select-distinct', category: 'Query', label: 'Distinct values', icon: 'list-tree' },
    { id: 'select-paging', category: 'Query', label: 'Paged select', icon: 'table' },
    { id: 'select-date-range', category: 'Query', label: 'Date range', icon: 'calendar-clock' },
    { id: 'inner-join', category: 'Join', label: 'Inner join', icon: 'link-2' },
    { id: 'left-join', category: 'Join', label: 'Left join', icon: 'git-compare-arrows' },
    { id: 'update-join', category: 'Join', label: 'Update from join', icon: 'arrow-left-right' },
    { id: 'group-count', category: 'Group', label: 'Group and count', icon: 'hash' },
    { id: 'group-sum', category: 'Group', label: 'Group and sum', icon: 'sigma' },
    { id: 'group-having', category: 'Group', label: 'Group with HAVING', icon: 'chart-column' },
    { id: 'find-duplicates', category: 'Group', label: 'Find duplicates', icon: 'copy' },
    { id: 'cte', category: 'Advanced', label: 'Common table expression', icon: 'braces' },
    { id: 'row-number', category: 'Advanced', label: 'Latest row per group', icon: 'square-function' },
    { id: 'subquery-in', category: 'Advanced', label: 'Subquery with IN', icon: 'code' },
    { id: 'exists', category: 'Advanced', label: 'EXISTS check', icon: 'search' },
    { id: 'union-all', category: 'Advanced', label: 'Union all', icon: 'layout-dashboard' },
    { id: 'case-when', category: 'Advanced', label: 'CASE expression', icon: 'lightbulb' },
    { id: 'insert-values', category: 'Change data', label: 'Insert row', icon: 'plus' },
    { id: 'insert-select', category: 'Change data', label: 'Insert from select', icon: 'file-down' },
    { id: 'update-where', category: 'Change data', label: 'Update rows', icon: 'pencil' },
    { id: 'delete-where', category: 'Change data', label: 'Delete rows', icon: 'trash-2' },
    { id: 'upsert', category: 'Change data', label: 'Upsert', icon: 'refresh-cw' },
    { id: 'transaction', category: 'Change data', label: 'Transaction', icon: 'rotate-ccw' },
  ];

  // SQL Server: the T-SQL reserved keyword list (Microsoft docs). Other names stay unquoted, PascalCase included.
  const MS_RESERVED = new Set(('add all alter and any as asc authorization backup begin between break browse bulk by ' +
    'cascade case check checkpoint close clustered coalesce collate column commit compute constraint contains ' +
    'containstable continue convert create cross current current_date current_time current_timestamp current_user ' +
    'cursor database dbcc deallocate declare default delete deny desc disk distinct distributed double drop dump ' +
    'else end errlvl escape except exec execute exists exit external fetch file fillfactor for foreign freetext ' +
    'freetexttable from full function goto grant group having holdlock identity identity_insert identitycol if in ' +
    'index inner insert intersect into is join key kill left like lineno load merge national nocheck nonclustered ' +
    'not null nullif of off offsets on open opendatasource openquery openrowset openxml option or order outer over ' +
    'percent pivot plan precision primary print proc procedure public raiserror read readtext reconfigure ' +
    'references replication restore restrict return revert revoke right rollback rowcount rowguidcol rule save ' +
    'schema securityaudit select semantickeyphrasetable semanticsimilaritydetailstable semanticsimilaritytable ' +
    'session_user set setuser shutdown some statistics system_user table tablesample textsize then to top tran ' +
    'transaction trigger truncate try_convert tsequal union unique unpivot update updatetext use user values ' +
    'varying view waitfor when where while with within writetext').split(' '));

  // PostgreSQL: key words marked "reserved" or "reserved (can be function or type)" in the SQL Key Words appendix.
  const PG_RESERVED = new Set(('all analyse analyze and any array as asc asymmetric both case cast check collate ' +
    'column constraint create current_catalog current_date current_role current_time current_timestamp current_user ' +
    'default deferrable desc distinct do else end except false fetch for foreign from grant group having in ' +
    'initially intersect into lateral leading limit localtime localtimestamp not null offset on only or order ' +
    'placing primary references returning select session_user some symmetric system_user table then to trailing ' +
    'true union unique user using variadic when where window with authorization binary collation concurrently ' +
    'cross current_schema freeze full ilike inner is isnull join left like natural notnull outer overlaps right ' +
    'similar tablesample verbose').split(' '));

  function isReserved(dialect, s) {
    return (dialect === 'ms' ? MS_RESERVED : PG_RESERVED).has(String(s).toLowerCase());
  }

  function ident(dialect, name) {
    const s = String(name);
    const plain = dialect === 'ms' ? /^[A-Za-z_][A-Za-z0-9_]*$/ : /^[a-z_][a-z0-9_]*$/;
    if (plain.test(s) && !isReserved(dialect, s)) return s;
    return dialect === 'ms' ? '[' + s.replace(/]/g, ']]') + ']' : '"' + s.replace(/"/g, '""') + '"';
  }

  // A blank (placeholder) derived from a column name: never contains whitespace or angle brackets.
  function blankOf(name) {
    return '<' + String(name).replace(/[\s<>]+/g, '_') + '>';
  }

  // First candidate that is a plain lower-case identifier, not reserved in either dialect, and not already taken.
  function pickAlias(candidates, taken) {
    for (const cand of candidates) {
      if (/^[a-z_][a-z0-9_]*$/.test(cand) && !isReserved('ms', cand) && !isReserved('pg', cand) && cand !== taken) return cand;
    }
    return null;
  }

  // A column a statement may write: not computed/generated/identity (all arrive flagged identity) and not a SQL Server rowversion.
  function isWritable(col, dialect) {
    return !col.identity && !(dialect === 'ms' && /^(timestamp|rowversion)$/i.test(String(col.type || '').trim()));
  }

  function unique(list) {
    return list.filter((n, i) => n && list.indexOf(n) === i);
  }

  // pk: the real primary key columns (may be empty/unknown). With one, every key column is used; without,
  // the key is a column named id, else the first column that is not computed/generated.
  function pickColumns(columns, dialect, pk) {
    const cols = Array.isArray(columns) ? columns : [];
    const picks = { key: null, keys: [], hasPk: false, fk: null, text: null, number: null, date: null, list: [], writable: { number: null, text: null, date: null } };
    if (!cols.length) return picks;
    const pkCols = (Array.isArray(pk) ? pk : []).filter((n) => cols.some((c) => c.name === n));
    let keyCols;
    if (pkCols.length) {
      keyCols = pkCols.map((n) => cols.find((c) => c.name === n));
      picks.hasPk = true;
    } else {
      const keyable = (c) => !(dialect === 'ms' ? /^(text|ntext|image|xml|geography|geometry|hierarchyid)$/i : /^(json|xml|bytea)$/i).test(String(c.type || '').trim());
      const fallback = cols.find((c) => String(c.name).toLowerCase() === 'id') || cols.find((c) => !c.identity && keyable(c));
      keyCols = fallback ? [fallback] : [];
    }
    const fkCol = cols.find((c) => c.fk) || null;
    picks.key = keyCols.length ? keyCols[0].name : null;
    picks.keys = keyCols.map((c) => c.name);
    picks.fk = fkCol ? fkCol.name : null;
    const other = (re, not, onlyWritable) => {
      const c = cols.find((x) => !keyCols.includes(x) && x !== fkCol && re.test(String(x.type || '')) &&
        !(not && not.test(String(x.type || '').trim())) && (!onlyWritable || isWritable(x, dialect)));
      return c ? c.name : null;
    };
    const textRe = /char|text|uuid|citext/i;
    const textNot = dialect === 'ms' ? /^(text|ntext|image)$/i : null;
    const numRe = /^((tiny|small|big)?int(eger)?|int[2468]|(small|big)?serial[248]?)\b|numeric|decimal|money|float|real|double/i;
    const dateNot = dialect === 'ms' ? /^timestamp$/i : null;
    picks.text = other(textRe, textNot);
    picks.number = other(numRe);
    picks.date = other(/date|time/i, dateNot);
    picks.writable = { number: other(numRe, null, true), text: other(textRe, textNot, true), date: other(/date|time/i, dateNot, true) };
    // Projection for wide tables: every column a template references comes first, then the rest, up to a cap.
    const required = unique(picks.keys.concat([picks.fk, picks.text, picks.number, picks.date]));
    const rest = cols.map((c) => c.name).filter((n) => !required.includes(n));
    picks.list = required.concat(rest).slice(0, Math.max(5, required.length));
    return picks;
  }

  function typeOf(cols, name) {
    const x = cols.find((k) => k.name === name);
    return x ? String(x.type || '') : '';
  }

  function prepare(ctx) {
    const d = ctx && ctx.dialect === 'ms' ? 'ms' : 'pg';
    const t = ctx && ctx.table ? ctx.table : null;
    const rel = t && ctx.related ? ctx.related : null;
    const id = (n) => ident(d, n);
    const qual = (x) => id(x.schema) + '.' + id(x.name);
    const cols = t ? t.columns || [] : [];
    const picks = pickColumns(cols, d, t && t.pk);
    const first = (n) => String(n).charAt(0).toLowerCase();
    const alias = t ? pickAlias([first(t.name), 't'], null) : 't';
    const ralias = rel
      ? pickAlias([first(rel.name), String(rel.name).slice(0, 2).toLowerCase(), 'r', 'r2', 'r3'], alias)
      : pickAlias(['x', 'x2', 'o2'], alias);
    const c = {
      d, t, rel, picks, id, alias, ralias,
      from: t ? qual(t) : '<table>',
      relFrom: rel ? qual(rel) : '<other_table>',
      col: (name, blank) => (name ? id(name) : blank || '<column>'),
      ref: (a, name, blank) => a + '.' + (name ? id(name) : blank || '<column>'),
    };
    // Columns for a SELECT list: all of them for small tables, the key plus four for wide ones.
    const sel = cols.length > 12 ? picks.list : cols.map((x) => x.name);
    c.selCols = (a) => (sel.length ? sel.map((n) => a + '.' + id(n)) : [a + '.<column>']);
    c.key = (a) => c.ref(a, picks.key);
    c.top = (n) => (d === 'ms' ? ' TOP ' + n : '');
    c.limit = (n) => (d === 'pg' ? '\nLIMIT ' + n : '');
    c.head = (items, top) => {
      const h = 'SELECT' + (top ? c.top(top) : '');
      return items.length <= 3 && !items.some((i) => i.includes('\n'))
        ? h + ' ' + items.join(', ') : h + '\n' + items.map((i) => '    ' + i).join(',\n');
    };
    // Text and date values (and blanks) are quoted; the type comes from the column's own table.
    const quoted = (name, list) => !!name && /char|text|uuid|uniqueidentifier|xml|interval|json|inet|cidr|macaddr|citext|date|time/i.test(typeOf(list || cols, name));
    c.val = (name, list) => (quoted(name, list) ? "'<value>'" : '<value>');
    c.blank = (name, list) => (quoted(name, list) ? `'${blankOf(name)}'` : blankOf(name));
    c.writable = (x) => isWritable(x, d);
    c.setName = (order) => order.map((k) => picks.writable[k]).find(Boolean) || null;
    c.pkNote = t && !picks.hasPk ? '-- no primary key found: check this WHERE matches one row\n' : '';
    // WHERE conditions that pick exactly the key's row: all primary key columns when known.
    c.where = () => {
      if (!picks.keys.length) return '<column> = <value>';
      if (picks.keys.length === 1) return `${id(picks.key)} = ${c.val(picks.key)}`;
      return picks.keys.map((k) => `${id(k)} = ${c.blank(k)}`).join('\n  AND ');
    };
    c.orderLatest = (a) => c.ref(a, picks.date || picks.key);
    return c;
  }

  // Related-table side of a join: ON condition and one extra column to show.
  function joinParts(c) {
    const { rel, picks } = c;
    const a = c.alias; const r = c.ralias;
    let on; let extra;
    if (rel) {
      on = `${c.ref(r, rel.refColumn)} = ${c.ref(a, rel.fkColumn)}`;
      const show = (rel.columns || []).find((x) => x.name !== rel.refColumn);
      extra = show ? `${c.ref(r, show.name)} AS ${c.id(rel.name + '_' + show.name)}` : null;
    } else {
      on = `${r}.<column> = ${c.ref(a, picks.fk || picks.key)}`;
      extra = `${r}.<column>`;
    }
    return { on, extra };
  }

  function relFilterCol(c) {
    const x = c.rel ? (c.rel.columns || []).find((k) => k.name !== c.rel.refColumn) : null;
    return x ? x.name : null;
  }

  function whereCol(c, a) {
    const p = c.picks;
    const name = p.text || p.fk || p.number || p.date;
    return { ref: c.ref(a, name), val: c.val(name) };
  }

  function insertCols(c) {
    if (!c.t) return [];
    return c.t.columns.filter(c.writable).map((x) => x.name);
  }

  function joinSelect(c, kind) {
    const a = c.alias; const r = c.ralias;
    const { on, extra } = joinParts(c);
    const items = c.selCols(a).concat(extra ? [extra] : []);
    const hint = kind === 'LEFT JOIN'
      ? `\n-- WHERE ${c.rel ? c.ref(r, c.rel.refColumn) : r + '.<column>'} IS NULL  -- uncomment to find rows with no match`
      : '';
    return `${c.head(items, 100)}\nFROM ${c.from} AS ${a}\n${kind} ${c.relFrom} AS ${r} ON ${on}${hint}\nORDER BY ${c.key(a)} DESC${c.limit(100)}`;
  }

  function indent(items, n) {
    const pad = ' '.repeat(n);
    return items.map((s) => pad + s).join(',\n');
  }

  const B = {
    'select-where': (c) => {
      const w = whereCol(c, c.alias);
      return `${c.head(c.selCols(c.alias), 100)}\nFROM ${c.from} AS ${c.alias}\nWHERE ${w.ref} = ${w.val}\nORDER BY ${c.key(c.alias)} DESC${c.limit(100)}`;
    },
    'select-distinct': (c) => {
      const x = c.ref(c.alias, c.picks.text || c.picks.fk);
      return `SELECT DISTINCT ${x}\nFROM ${c.from} AS ${c.alias}\nORDER BY ${x}`;
    },
    'select-paging': (c) => {
      const page = c.d === 'ms' ? '\nOFFSET 0 ROWS FETCH NEXT 50 ROWS ONLY' : '\nLIMIT 50 OFFSET 0';
      return `${c.head(c.selCols(c.alias))}\nFROM ${c.from} AS ${c.alias}\nORDER BY ${c.key(c.alias)}${page}`;
    },
    'select-date-range': (c) => {
      const x = c.ref(c.alias, c.picks.date, '<date_column>');
      return `${c.head(c.selCols(c.alias))}\nFROM ${c.from} AS ${c.alias}\nWHERE ${x} >= '<start_date>'\n  AND ${x} < '<end_date>'\nORDER BY ${x}`;
    },
    'inner-join': (c) => joinSelect(c, 'INNER JOIN'),
    'left-join': (c) => joinSelect(c, 'LEFT JOIN'),
    'update-join': (c) => {
      const a = c.alias; const r = c.ralias;
      const { on } = joinParts(c);
      const setName = c.setName(['number', 'text']);
      const fc = relFilterCol(c);
      const cond = `${c.ref(r, fc)} = ${c.val(fc, c.rel && c.rel.columns)}`;
      const setVal = c.val(setName);
      if (c.d === 'ms') {
        return `-- review before running\nUPDATE ${a}\nSET ${c.ref(a, setName)} = ${setVal}\nFROM ${c.from} AS ${a}\nINNER JOIN ${c.relFrom} AS ${r} ON ${on}\nWHERE ${cond}`;
      }
      return `-- review before running\nUPDATE ${c.from} AS ${a}\nSET ${c.col(setName)} = ${setVal}\nFROM ${c.relFrom} AS ${r}\nWHERE ${on}\n  AND ${cond}`;
    },
    'group-count': (c) => {
      const g = c.ref(c.alias, c.picks.fk || c.picks.text);
      return `SELECT ${g}, COUNT(*) AS row_count\nFROM ${c.from} AS ${c.alias}\nGROUP BY ${g}\nORDER BY row_count DESC`;
    },
    'group-sum': (c) => {
      const g = c.ref(c.alias, c.picks.fk || c.picks.text);
      const n = c.ref(c.alias, c.picks.number, '<number_column>');
      const al = c.id('sum_' + (c.picks.number || 'value'));
      return `SELECT ${g}, COUNT(*) AS row_count, SUM(${n}) AS ${al}\nFROM ${c.from} AS ${c.alias}\nGROUP BY ${g}\nORDER BY ${al} DESC`;
    },
    'group-having': (c) => {
      const g = c.ref(c.alias, c.picks.fk || c.picks.text);
      return `SELECT ${g}, COUNT(*) AS row_count\nFROM ${c.from} AS ${c.alias}\nGROUP BY ${g}\nHAVING COUNT(*) > <value>\nORDER BY row_count DESC`;
    },
    'find-duplicates': (c) => {
      const k = c.col(c.picks.text || c.picks.fk);
      // every column the outer query references (partition column, key) stays in the projection
      const need = unique([c.picks.text || c.picks.fk].concat(c.picks.keys));
      const names = c.t ? unique(need.concat(c.t.columns.map((x) => x.name))) : [];
      const items = c.t ? (c.t.columns.length > 12 ? names.slice(0, Math.max(12, need.length)) : c.t.columns.map((x) => x.name)).map(c.id) : ['<column>'];
      return `${c.head(items.map((i) => 'd.' + i))}\nFROM (\n    SELECT ${items.join(', ')},\n           COUNT(*) OVER (PARTITION BY ${k}) AS dup_count\n    FROM ${c.from}\n) AS d\nWHERE d.dup_count > 1\nORDER BY ${unique(['d.' + k, 'd.' + c.col(c.picks.key)]).join(', ')}`;
    },
    cte: (c) => {
      const w = whereCol(c, c.alias);
      const g = c.col(c.picks.fk || c.picks.text);
      return `WITH base AS (\n    SELECT\n${indent(c.selCols(c.alias), 8)}\n    FROM ${c.from} AS ${c.alias}\n    WHERE ${w.ref} = ${w.val}\n)\nSELECT ${g}, COUNT(*) AS row_count\nFROM base\nGROUP BY ${g}\nORDER BY row_count DESC`;
    },
    'row-number': (c) => {
      const a = c.alias;
      const g = c.ref(a, c.picks.fk || c.picks.text);
      return `-- latest row per group\nWITH ranked AS (\n    SELECT\n${indent(c.selCols(a), 8)},\n        ROW_NUMBER() OVER (PARTITION BY ${g} ORDER BY ${c.orderLatest(a)} DESC) AS rn\n    FROM ${c.from} AS ${a}\n)\n${c.head(c.selCols('r'))}\nFROM ranked AS r\nWHERE r.rn = 1\nORDER BY ${c.orderLatest('r')} DESC`;
    },
    'subquery-in': (c) => {
      const a = c.alias; const r = c.ralias;
      const rk = c.rel ? c.ref(r, c.rel.refColumn) : `${r}.<column>`;
      const fk = c.ref(a, c.picks.fk || c.picks.key);
      const fc = relFilterCol(c);
      return `${c.head(c.selCols(a))}\nFROM ${c.from} AS ${a}\nWHERE ${fk} IN (\n    SELECT ${rk}\n    FROM ${c.relFrom} AS ${r}\n    WHERE ${c.ref(r, fc)} = ${c.val(fc, c.rel && c.rel.columns)}\n)\nORDER BY ${c.key(a)} DESC`;
    },
    exists: (c) => {
      const a = c.alias; const r = c.ralias;
      const { on } = joinParts(c);
      return `${c.head(c.selCols(a))}\nFROM ${c.from} AS ${a}\nWHERE EXISTS (\n    SELECT 1\n    FROM ${c.relFrom} AS ${r}\n    WHERE ${on}\n)\nORDER BY ${c.key(a)} DESC`;
    },
    'union-all': (c) => {
      const a = c.alias;
      const w = whereCol(c, a);
      const part = (label) => `${c.head([`'${label}' AS source`, c.key(a), c.ref(a, c.picks.text || c.picks.number || c.picks.fk)])}\nFROM ${c.from} AS ${a}\nWHERE ${w.ref} = ${w.val}`;
      return `${part('first')}\nUNION ALL\n${part('second')}\nORDER BY source, 2`;
    },
    'case-when': (c) => {
      const a = c.alias;
      const n = c.ref(a, c.picks.number, '<number_column>');
      const kase = `CASE\n        WHEN ${n} IS NULL THEN 'unknown'\n        WHEN ${n} > <value> THEN 'high'\n        ELSE 'low'\n    END AS bucket`;
      return `${c.head(c.selCols(a).concat([kase]))}\nFROM ${c.from} AS ${a}\nORDER BY ${c.key(a)} DESC`;
    },
    'insert-values': (c) => {
      const names = c.t ? insertCols(c) : [];
      const real = names.length > 0;
      const list = real ? names.map(c.id) : ['<column>', '<column>'];
      const vals = real ? names.map((n) => c.blank(n)) : ['<value>', '<value>'];
      return `INSERT INTO ${c.from} (${list.join(', ')})\nVALUES (${vals.join(', ')})`;
    },
    'insert-select': (c) => {
      const names = c.t ? insertCols(c) : [];
      const list = names.length ? names.map(c.id) : ['<column>', '<column>'];
      return `INSERT INTO ${c.from} (${list.join(', ')})\nSELECT ${list.map((n) => 's.' + n).join(', ')}\nFROM <other_table> AS s\nWHERE s.<column> = <value>`;
    },
    'update-where': (c) => {
      const setName = c.setName(['number', 'text', 'date']);
      return `-- review before running\n${c.pkNote}UPDATE ${c.from}\nSET ${c.col(setName)} = ${c.val(setName)}\nWHERE ${c.where()}`;
    },
    'delete-where': (c) => `-- review before running\n${c.pkNote}DELETE FROM ${c.from}\nWHERE ${c.where()}`,
    upsert: (c) => {
      const noPk = !!c.t && !c.picks.hasPk;
      const keys = c.t ? (noPk ? [] : c.picks.keys) : ['<key_column>'];
      let rest;
      if (!c.t) rest = ['<column>'];
      else rest = c.t.columns.filter((x) => c.writable(x) && !keys.includes(x.name)).map((x) => x.name);
      const names = keys.concat(rest);
      const srcNames = names.length ? names : ['<column>'];
      const idents = c.t && names.length ? srcNames.map(c.id) : srcNames;
      const vals = c.t && names.length ? srcNames.map((n) => c.blank(n)) : srcNames.map(() => '<value>');
      // Computed/generated/identity columns only match rows: they cannot be inserted (SQL Server needs IDENTITY_INSERT, PostgreSQL ALWAYS refuses).
      const canInsert = (n) => !c.t || !names.length || c.writable(c.t.columns.find((x) => x.name === n));
      const insIdx = srcNames.map((n, i) => (canInsert(n) ? i : -1)).filter((i) => i >= 0);
      const insNames = insIdx.map((i) => idents[i]);
      const insVals = insIdx.map((i) => vals[i]);
      const keyBlocked = c.t && keys.some((n) => !canInsert(n));
      const onKeys = noPk ? ['<unique_column>'] : (c.t ? keys.map(c.id) : keys);
      const upd = (c.t ? rest.map(c.id) : rest);
      const note = noPk ? '-- no primary key found: replace <unique_column> with a column that has a unique constraint\n' : '';
      if (c.d === 'ms') {
        const matched = upd.length ? `WHEN MATCHED THEN\n    UPDATE SET ${upd.map((u) => `target.${u} = source.${u}`).join(',\n               ')}\n` : '';
        const on = onKeys.map((k) => `target.${k} = source.${k}`).join(' AND ');
        return `-- review before running\n${note}MERGE ${c.from} AS target\nUSING (VALUES (${vals.join(', ')})) AS source (${idents.join(', ')})\n    ON ${on}\n${matched}WHEN NOT MATCHED THEN\n    INSERT (${insNames.join(', ')})\n    VALUES (${insNames.map((i) => 'source.' + i).join(', ')})`;
      }
      const action = upd.length ? `DO UPDATE\nSET ${upd.map((u) => `${u} = EXCLUDED.${u}`).join(',\n    ')}` : 'DO NOTHING';
      const idNote = keyBlocked ? `-- ${onKeys.join(', ')} is generated, so it is not inserted: use a unique column as the conflict target for a real upsert\n` : '';
      return `-- review before running\n${note}${idNote}INSERT INTO ${c.from} (${insNames.join(', ')})\nVALUES (${insVals.join(', ')})\nON CONFLICT (${onKeys.join(', ')}) ${action}`;
    },
    transaction: (c) => {
      const setName = c.setName(['number', 'text', 'date']);
      const upd = `UPDATE ${c.from}\nSET ${c.col(setName)} = ${c.val(setName)}\nWHERE ${c.where()}`;
      if (c.d === 'ms') {
        // One batch: no semicolons between BEGIN TRAN and COMMIT TRAN, so it runs as a single statement.
        return `-- review before running, then swap the last line for ROLLBACK TRAN to undo\n${c.pkNote}BEGIN TRAN\n${upd}\nSELECT @@ROWCOUNT AS rows_affected\nCOMMIT TRAN`;
      }
      return `-- review before running, then swap the last line for ROLLBACK to undo\n${c.pkNote}BEGIN;\n${upd};\nCOMMIT`;
    },
  };

  function build(id, ctx) {
    const fn = Object.prototype.hasOwnProperty.call(B, id) ? B[id] : null;
    if (!fn) throw new Error('Unknown SQL template: ' + id);
    return fn(prepare(ctx || {})) + ';\n';
  }

  return { CATEGORIES, TEMPLATES, build, ident, pickColumns };
}));
