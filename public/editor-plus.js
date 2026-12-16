(function attachEditorPlus(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.EditorPlus = api;
}(typeof window !== 'undefined' ? window : null, function createEditorPlus() {
  const STORAGE_KEY = 'editorPlus';
  const DEFAULTS = { enabled: true, find: true, highlight: true, fold: true, wrap: false, whitespace: false };

  const WORD_CHAR = 'A-Za-z0-9_@#$';

  function buildSearchRegExp(text, opts) {
    const o = opts || {};
    if (!text) return { re: null, error: null };
    let src = o.regex ? text : text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (o.wholeWord) src = `(?<![${WORD_CHAR}])(?:${src})(?![${WORD_CHAR}])`;
    try {
      return { re: new RegExp(src, 'gm' + (o.caseSensitive ? '' : 'i')), error: null };
    } catch (e) {
      return { re: null, error: 'Invalid regex' };
    }
  }

  function findMatches(text, re, opts) {
    const o = opts || {};
    const from = o.from || 0;
    const to = o.to == null ? text.length : o.to;
    const max = o.max || 10000;
    const matches = [];
    let truncated = false;
    re.lastIndex = from;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m.index >= to) break;
      if (m[0].length === 0) { re.lastIndex = m.index + 1; continue; }
      const end = m.index + m[0].length;
      if (end > to) break;
      if (matches.length >= max) { truncated = true; break; }
      matches.push({ start: m.index, end, text: m[0], groups: m.slice(1), named: m.groups || null });
    }
    return { matches, truncated };
  }

  function expandReplacement(match, replacement, isRegex) {
    if (!isRegex) return replacement;
    return replacement.replace(/\$(\$|&|\d{1,2}|<([^>]*)>)/g, (all, tok, name) => {
      if (tok === '$') return '$';
      if (tok === '&') return match.text;
      if (name !== undefined) return match.named && match.named[name] !== undefined ? match.named[name] : '';
      const g = match.groups[Number(tok) - 1];
      return g === undefined ? '' : g;
    });
  }

  function parseGotoLine(input, lineCount) {
    const s = String(input).trim();
    if (!/^\d+$/.test(s)) return null;
    const n = Number(s);
    return n >= 1 && n <= lineCount ? n - 1 : null;
  }

  // ---- SQL fold ranges -------------------------------------------------

  const NOT_A_BLOCK = new Set(['TRAN', 'TRANSACTION', 'WORK', 'DISTRIBUTED', 'ISOLATION', ';']);
  const NOT_A_CLOSER = new Set(['IF', 'LOOP', 'WHILE', 'REPEAT']);
  const MAX_FOLD_LINES = 2000;

  // Tokens of one line (words and ';' only); state = { comment, str } carries across lines.
  function tokenizeLine(s, state) {
    const out = [];
    let i = 0;
    while (i < s.length) {
      if (state.comment) {
        const k = s.indexOf('*/', i);
        if (k < 0) return out;
        state.comment = false; i = k + 2; continue;
      }
      if (state.str) {
        const k = s.indexOf("'", i);
        if (k < 0) return out;
        if (s[k + 1] === "'") { i = k + 2; continue; }
        state.str = false; i = k + 1; continue;
      }
      const c = s[i];
      if (c === '-' && s[i + 1] === '-') return out;
      if (c === '/' && s[i + 1] === '*') { state.comment = true; i += 2; continue; }
      if (c === "'") { state.str = true; i++; continue; }
      if (c === '"' || c === '[') {
        const k = s.indexOf(c === '[' ? ']' : '"', i + 1);
        i = k < 0 ? s.length : k + 1; continue;
      }
      if (c === ';') { out.push({ word: ';', ch: i, end: i + 1 }); i++; continue; }
      if (/[A-Za-z0-9_$#@]/.test(c)) {
        let k = i;
        while (k < s.length && /[A-Za-z0-9_$#@]/.test(s[k])) k++;
        out.push({ word: s.slice(i, k).toUpperCase(), ch: i, end: k });
        i = k; continue;
      }
      i++;
    }
    return out;
  }

  // Block openers/closers of one line, in order.
  function blockTokens(toks) {
    const res = [];
    toks.forEach((t, idx) => {
      const next = toks[idx + 1];
      if (t.word === 'CASE') res.push({ open: true, ch: t.ch, end: t.end });
      else if (t.word === 'BEGIN' && !(next && NOT_A_BLOCK.has(next.word))) res.push({ open: true, ch: t.ch, end: t.end });
      else if (t.word === 'END' && !(next && NOT_A_CLOSER.has(next.word))) res.push({ open: false, ch: t.ch, end: t.end });
    });
    return res;
  }

  function sqlFoldRange(getLine, lineCount, lineNo, startInComment) {
    const state = { comment: !!startInComment, str: false };
    const first = blockTokens(tokenizeLine(getLine(lineNo) || '', state));
    const last = Math.min(lineCount, lineNo + MAX_FOLD_LINES + 1);
    for (let k = 0; k < first.length; k++) {
      if (!first[k].open) continue;
      let depth = 1;
      const st = { comment: state.comment, str: state.str };
      for (let j = k + 1; j < first.length && depth > 0; j++) depth += first[j].open ? 1 : -1;
      if (depth === 0) continue;
      for (let ln = lineNo + 1; ln < last; ln++) {
        for (const t of blockTokens(tokenizeLine(getLine(ln) || '', st))) {
          depth += t.open ? 1 : -1;
          if (depth === 0) return { from: { line: lineNo, ch: first[k].end }, to: { line: ln, ch: t.ch } };
        }
      }
      return null;
    }
    return null;
  }

  return { STORAGE_KEY, DEFAULTS, buildSearchRegExp, findMatches, expandReplacement, parseGotoLine, sqlFoldRange };
}));
