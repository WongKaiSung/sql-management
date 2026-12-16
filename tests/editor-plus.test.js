const test = require('node:test');
const assert = require('node:assert/strict');
const EP = require('../public/editor-plus.js');

const starts = (text, re, o) => EP.findMatches(text, re, o).matches.map(m => m.start);
const L = lines => [i => lines[i], lines.length];

test('empty search text gives no regexp and no error', () => {
  assert.deepEqual(EP.buildSearchRegExp('', {}), { re: null, error: null });
});
test('literal search escapes regex characters', () => {
  const { re } = EP.buildSearchRegExp('a.b', {});
  assert.deepEqual(starts('axb a.b', re), [4]);
});
test('case-insensitive by default, case-sensitive on request', () => {
  assert.deepEqual(starts('SELECT select', EP.buildSearchRegExp('select', {}).re), [0, 7]);
  assert.deepEqual(starts('SELECT select', EP.buildSearchRegExp('select', { caseSensitive: true }).re), [7]);
});
test('whole word respects SQL identifier characters', () => {
  assert.deepEqual(starts('id, id_x, xid, [id]', EP.buildSearchRegExp('id', { wholeWord: true }).re), [0, 16]);
  assert.deepEqual(starts('SET @id = 1, @idx = 2', EP.buildSearchRegExp('@id', { wholeWord: true }).re), [4]);
});
test('invalid regex reports an error', () => {
  assert.deepEqual(EP.buildSearchRegExp('(', { regex: true }), { re: null, error: 'Invalid regex' });
});
test('regex ^ matches per line', () => {
  assert.deepEqual(starts('ab\nab', EP.buildSearchRegExp('^a', { regex: true }).re), [0, 3]);
});
test('zero-length matches are skipped and do not hang', () => {
  assert.deepEqual(starts('abc', /x*/gm), []);
  assert.deepEqual(starts('a\nb', /^/gm), []);
});
test('from/to limit matches to a range', () => {
  assert.deepEqual(starts('a a a', /a/g, { from: 1, to: 4 }), [2]);
});
test('max caps the result and marks it truncated', () => {
  const r = EP.findMatches('aaaa', /a/g, { max: 2 });
  assert.equal(r.matches.length, 2);
  assert.equal(r.truncated, true);
});
test('replacement expansion', () => {
  const m = EP.findMatches('cust_id', /cust_(?<n>\w+)/g).matches[0];
  assert.equal(EP.expandReplacement(m, '$1x', false), '$1x');
  assert.equal(EP.expandReplacement(m, '$1x', true), 'idx');
  assert.equal(EP.expandReplacement(m, '[$&]', true), '[cust_id]');
  assert.equal(EP.expandReplacement(m, '[$0]', true), '[cust_id]');
  assert.equal(EP.expandReplacement(m, '$$', true), '$');
  assert.equal(EP.expandReplacement(m, '$9', true), '');
  assert.equal(EP.expandReplacement(m, '$<n>!', true), 'id!');
});
test('parseGotoLine', () => {
  assert.equal(EP.parseGotoLine('12', 50), 11);
  assert.equal(EP.parseGotoLine(' 3 ', 50), 2);
  for (const bad of ['0', '51', 'abc', '', '2.5']) assert.equal(EP.parseGotoLine(bad, 50), null);
});
test('sqlFoldRange: BEGIN … END', () => {
  assert.deepEqual(EP.sqlFoldRange(...L(['BEGIN', '  SELECT 1', 'END']), 0), { from: { line: 0, ch: 5 }, to: { line: 2, ch: 0 } });
});
test('sqlFoldRange: multi-line CASE, single-line CASE does not fold', () => {
  assert.deepEqual(EP.sqlFoldRange(...L(['SELECT CASE', '  WHEN a THEN 1', 'END AS x']), 0), { from: { line: 0, ch: 11 }, to: { line: 2, ch: 0 } });
  assert.equal(EP.sqlFoldRange(...L(['SELECT CASE WHEN a THEN 1 END', 'FROM t']), 0), null);
});
test('sqlFoldRange: transaction BEGIN is not a block', () => {
  for (const first of ['BEGIN TRAN', 'BEGIN TRANSACTION', 'BEGIN;', 'begin work']) {
    assert.equal(EP.sqlFoldRange(...L([first, 'UPDATE t SET a = 1', 'COMMIT']), 0), null, first);
  }
});
test('sqlFoldRange: nesting, strings, comments, PL/pgSQL END IF, BEGIN TRY', () => {
  const nested = ['BEGIN', '  IF 1=1', '  BEGIN', '    SELECT 1', '  END', 'END'];
  assert.deepEqual(EP.sqlFoldRange(...L(nested), 0).to, { line: 5, ch: 0 });
  assert.deepEqual(EP.sqlFoldRange(...L(nested), 2), { from: { line: 2, ch: 7 }, to: { line: 4, ch: 2 } });
  assert.deepEqual(EP.sqlFoldRange(...L(['BEGIN', "  SELECT 'END' -- END", '  /* END */', 'END']), 0).to, { line: 3, ch: 0 });
  assert.deepEqual(EP.sqlFoldRange(...L(['BEGIN', '  IF x THEN', '    RETURN 1;', '  END IF;', 'END;']), 0).to, { line: 4, ch: 0 });
  assert.deepEqual(EP.sqlFoldRange(...L(['begin try', '  select 1', 'end try']), 0), { from: { line: 0, ch: 5 }, to: { line: 2, ch: 0 } });
  assert.equal(EP.sqlFoldRange(...L(['SELECT end_date', 'FROM t']), 0), null);
  assert.equal(EP.sqlFoldRange(...L(['/* BEGIN', '*/ SELECT 1']), 0), null);
  assert.equal(EP.sqlFoldRange(...L(['  BEGIN still comment', '*/']), 0, true), null);
  assert.equal(EP.sqlFoldRange(...L(['BEGIN', '  SELECT 1']), 0), null);
});
test('sqlFoldRange: PL/pgSQL END CASE closes one CASE; END, CASE stays two tokens', () => {
  const plpg = ['BEGIN', '  CASE x', '    WHEN 1 THEN y := 1;', '  END CASE;', 'END;'];
  assert.deepEqual(EP.sqlFoldRange(...L(plpg), 0), { from: { line: 0, ch: 5 }, to: { line: 4, ch: 0 } });
  assert.deepEqual(EP.sqlFoldRange(...L(plpg), 1), { from: { line: 1, ch: 6 }, to: { line: 3, ch: 2 } });
  assert.deepEqual(EP.sqlFoldRange(...L(['BEGIN', '  CASE WHEN a THEN b := 1; END   CASE;', 'END;']), 0).to, { line: 2, ch: 0 });
  const twoCases = ['SELECT CASE', '  WHEN a THEN 1', 'END, CASE', '  WHEN b THEN 2', 'END AS y'];
  assert.deepEqual(EP.sqlFoldRange(...L(twoCases), 0), { from: { line: 0, ch: 11 }, to: { line: 2, ch: 0 } });
  assert.deepEqual(EP.sqlFoldRange(...L(twoCases), 2), { from: { line: 2, ch: 9 }, to: { line: 4, ch: 0 } });
});
test('foldGutters: fold gutter right of the line numbers; input unchanged', () => {
  const orig = [];
  assert.deepEqual(EP.foldGutters(orig), ['CodeMirror-linenumbers', 'CodeMirror-foldgutter']);
  assert.deepEqual(orig, []);
  assert.deepEqual(EP.foldGutters(undefined), ['CodeMirror-linenumbers', 'CodeMirror-foldgutter']);
  assert.deepEqual(EP.foldGutters(['lint', 'CodeMirror-linenumbers']), ['lint', 'CodeMirror-linenumbers', 'CodeMirror-foldgutter']);
  assert.deepEqual(EP.foldGutters(['x', { className: 'CodeMirror-linenumbers' }, 'CodeMirror-foldgutter']),
    ['x', { className: 'CodeMirror-linenumbers' }, 'CodeMirror-foldgutter']);
  for (const g of [[], ['lint'], ['CodeMirror-linenumbers', 'lint']]) {
    const out = EP.foldGutters(g);
    const at = (n) => out.findIndex((x) => (typeof x === 'string' ? x : x.className) === n);
    assert.ok(at('CodeMirror-linenumbers') >= 0 && at('CodeMirror-linenumbers') < at('CodeMirror-foldgutter'), JSON.stringify(g));
  }
});
test('findKeyNames: Mac keeps CodeMirror\'s emacs-style Ctrl keys', () => {
  assert.deepEqual(EP.findKeyNames(false), { 'Ctrl-F': 'find', 'Cmd-F': 'find', 'Ctrl-H': 'replace', 'Ctrl-G': 'goto' });
  const mac = EP.findKeyNames(true);
  for (const k of ['Ctrl-F', 'Ctrl-H', 'Ctrl-G']) assert.equal(mac[k], undefined, k);
  assert.equal(mac['Cmd-F'], 'find');
  assert.equal(mac['Cmd-Alt-F'], 'replace');
});
test('getSettings falls back to the defaults', () => {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'localStorage');
  const saved = globalThis.localStorage;
  const use = (getItem) => { globalThis.localStorage = { getItem, setItem() {} }; return EP.getSettings(); };
  try {
    for (const [label, raw] of [['missing key', null], ['null', 'null'], ['bad JSON', '{oops'], ['array', '[1]'], ['number', '7'], ['string', '"x"']]) {
      assert.deepEqual(use((k) => (k === EP.STORAGE_KEY ? raw : null)), EP.DEFAULTS, label);
    }
    assert.deepEqual(use(() => { throw new Error('denied'); }), EP.DEFAULTS, 'throwing storage');
    assert.deepEqual(use(() => '{"wrap":true,"fold":false}'), { ...EP.DEFAULTS, wrap: true, fold: false }, 'partial object');
    const s = use(() => null);
    s.enabled = false;
    assert.equal(EP.DEFAULTS.enabled, true, 'a copy, not DEFAULTS itself');
    delete globalThis.localStorage;
    assert.deepEqual(EP.getSettings(), EP.DEFAULTS, 'no localStorage at all');
  } finally {
    if (had) globalThis.localStorage = saved; else delete globalThis.localStorage;
  }
});
