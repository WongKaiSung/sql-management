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
      if (tok === '&' || Number(tok) === 0) return match.text; // $& and $0: the whole match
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

  // Block openers/closers of one line, in order. PL/pgSQL `END CASE` (only spaces between, same
  // line) is one closer: its CASE does not open a new block. `END, CASE` stays two tokens.
  function blockTokens(line, state) {
    const toks = tokenizeLine(line, state);
    const res = [];
    for (let idx = 0; idx < toks.length; idx++) {
      const t = toks[idx], next = toks[idx + 1];
      if (t.word === 'CASE') res.push({ open: true, ch: t.ch, end: t.end });
      else if (t.word === 'BEGIN' && !(next && NOT_A_BLOCK.has(next.word))) res.push({ open: true, ch: t.ch, end: t.end });
      else if (t.word === 'END' && !(next && NOT_A_CLOSER.has(next.word))) {
        res.push({ open: false, ch: t.ch, end: t.end });
        if (next && next.word === 'CASE' && /^\s+$/.test(line.slice(t.end, next.ch))) idx++;
      }
    }
    return res;
  }

  function sqlFoldRange(getLine, lineCount, lineNo, startInComment) {
    const state = { comment: !!startInComment, str: false };
    const first = blockTokens(getLine(lineNo) || '', state);
    const last = Math.min(lineCount, lineNo + MAX_FOLD_LINES + 1);
    for (let k = 0; k < first.length; k++) {
      if (!first[k].open) continue;
      let depth = 1;
      const st = { comment: state.comment, str: state.str };
      for (let j = k + 1; j < first.length && depth > 0; j++) depth += first[j].open ? 1 : -1;
      if (depth === 0) continue;
      for (let ln = lineNo + 1; ln < last; ln++) {
        for (const t of blockTokens(getLine(ln) || '', st)) {
          depth += t.open ? 1 : -1;
          if (depth === 0) return { from: { line: lineNo, ch: first[k].end }, to: { line: ln, ch: t.ch } };
        }
      }
      return null;
    }
    return null;
  }

  // ---- Settings --------------------------------------------------------

  function getSettings() {
    let stored = null;
    try { stored = JSON.parse(localStorage.getItem(STORAGE_KEY)); } catch (e) { stored = null; }
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return { ...DEFAULTS };
    return { ...DEFAULTS, ...stored };
  }

  function setSettings(partial) {
    const next = { ...getSettings(), ...(partial || {}) };
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch (e) { /* storage unavailable */ }
    editors().forEach((cm) => apply(cm, next));
    return next;
  }

  // Gutters with the fold gutter on the right of the line numbers. CodeMirror appends
  // CodeMirror-linenumbers at the END when the list leaves it out, which would put it to the
  // right of an appended fold gutter, so it is listed explicitly. orig is never changed.
  function foldGutters(orig) {
    const name = (g) => (typeof g === 'string' ? g : g && g.className);
    const list = (orig || []).filter((g) => name(g) !== 'CodeMirror-foldgutter');
    if (!list.some((g) => name(g) === 'CodeMirror-linenumbers')) list.push('CodeMirror-linenumbers');
    return [...list, 'CodeMirror-foldgutter'];
  }

  // Find-bar keys by platform. On macOS CodeMirror binds Ctrl-F / Ctrl-H to emacs-style
  // goCharRight / delCharBefore, and text boxes do the same, so a Mac gets only the Cmd keys
  // (Cmd-Alt-F = replace, as in CodeMirror's own Mac keymap) and no go-to-line key.
  function findKeyNames(mac) {
    return mac
      ? { 'Cmd-F': 'find', 'Cmd-Alt-F': 'replace' }
      : { 'Ctrl-F': 'find', 'Cmd-F': 'find', 'Ctrl-H': 'replace', 'Ctrl-G': 'goto' };
  }
  const isMac = () => typeof navigator !== 'undefined' && /Mac/.test(navigator.platform || '');

  // ---- Attach / apply --------------------------------------------------

  const attached = new Set();

  function injectStyles() {
    if (document.getElementById('editor-plus-styles')) return;
    const st = document.createElement('style');
    st.id = 'editor-plus-styles';
    st.textContent = [
      // an outline, no fill: a fill would look like the selection (--blue-dim)
      '.cm-matchhighlight{box-shadow:inset 0 0 0 1px var(--text-muted);border-radius:2px}',
      '.cm-ep-space,.cm-ep-tab{position:relative}',
      '.cm-ep-space::before,.cm-ep-tab::before{position:absolute;left:0;top:0;color:var(--text-muted);opacity:.55;pointer-events:none}',
      '.cm-ep-space::before{content:"\\00b7";width:100%;text-align:center}',
      '.cm-ep-tab::before{content:"\\2192"}',
      '.CodeMirror-foldgutter{width:14px}',
      '.CodeMirror-foldgutter-open,.CodeMirror-foldgutter-folded{color:var(--text-muted);cursor:pointer}',
      '.CodeMirror-foldgutter-open:hover,.CodeMirror-foldgutter-folded:hover{color:var(--text)}',
      '.CodeMirror-foldmarker{color:var(--text-muted);background:var(--surface);border:1px solid var(--border);border-radius:3px;padding:0 4px;margin:0 2px;font-family:inherit;text-shadow:none;cursor:pointer}',
      '.ep-find{position:absolute;top:4px;right:18px;z-index:10;box-sizing:border-box;max-width:min(560px,calc(100% - 24px));display:flex;flex-direction:column;gap:4px;padding:4px 5px;background:var(--surface);color:var(--text);border:1px solid var(--border);border-radius:6px;box-shadow:var(--shadow-md);font-family:var(--font-ui,sans-serif);font-size:12px;line-height:1.4;cursor:default}',
      '.ep-find-row{display:flex;align-items:center;gap:3px;min-width:0}',
      '.ep-find:not([data-mode="replace"]) .ep-replace-row,.ep-find[data-mode="goto"] .ep-search-row,.ep-find:not([data-mode="goto"]) .ep-goto-row{display:none}',
      '.ep-find input[type="text"]{flex:1 1 200px;width:200px;min-width:60px;height:24px;box-sizing:border-box;margin:0;padding:0 6px;background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:4px;font-family:"Cascadia Code","Fira Code",Consolas,monospace;font-size:12px}',
      '.ep-find input[type="text"]:focus,.ep-find input[type="text"]:focus-visible{outline:none;border-color:var(--blue);box-shadow:var(--ring)}',
      '.ep-find input.ep-invalid,.ep-find input.ep-invalid:focus{border-color:var(--red)}',
      '.ep-find button{display:inline-flex;align-items:center;justify-content:center;flex:none;height:24px;min-width:24px;margin:0;padding:0 5px;background:transparent;color:var(--text-muted);border:1px solid transparent;border-radius:4px;font:inherit;cursor:pointer}',
      '.ep-find button:hover{background:var(--surface2);color:var(--text)}',
      '.ep-find button:focus-visible{outline:2px solid var(--blue);outline-offset:-2px}',
      '.ep-find .ep-find-tog{font-family:"Cascadia Code","Fira Code",Consolas,monospace;font-size:11px}',
      '.ep-find .ep-find-tog[aria-pressed="true"]{background:var(--blue-dim);color:var(--blue);border-color:var(--blue)}',
      '.ep-find .ep-find-btn{background:var(--surface2);color:var(--text);border-color:var(--border);padding:0 8px}',
      '.ep-find .ep-find-btn:hover{border-color:var(--text-muted)}',
      '.ep-find-count{flex:none;min-width:64px;padding:0 4px;color:var(--text-muted);font-size:11px;text-align:center;white-space:nowrap}',
      '.ep-find-count.ep-find-error{color:var(--red)}',
      '.ep-find-scope{display:inline-flex;align-items:center;gap:4px;flex:none;padding:0 2px;color:var(--text-muted);font-size:11px;white-space:nowrap;cursor:pointer}',
      '.ep-find-scope input{margin:0}',
      // scope before match: a match inside the scope keeps its yellow
      '.ep-scope{background:var(--surface2)}',
      '.ep-match{background:var(--yellow-dim);border-radius:2px}',
      '.ep-match-current{outline:1px solid var(--blue)}',
      '.ep-ticks{position:absolute;top:0;right:0;bottom:0;width:6px;z-index:7;pointer-events:none}',
      '.ep-match-tick{position:absolute;left:0;right:0;height:2px;background:var(--yellow);opacity:.9}',
      '.ep-match-tick-current{height:3px;background:var(--blue);opacity:1}',
    ].join('\n');
    document.head.appendChild(st);
  }

  // null when foldcode.js is missing; a fold helper whose addon did not load is left out.
  function makeRangeFinder() {
    const fold = CodeMirror.fold;
    if (!fold || typeof fold.combine !== 'function') return null;
    const sqlFold = (cm, start) => {
      const tok = cm.getTokenAt(CodeMirror.Pos(start.line, (cm.getLine(start.line).match(/^\s*/)[0].length) + 1));
      const trimmed = cm.getLine(start.line).trim();
      const startInComment = tok.type === 'comment' && !trimmed.startsWith('--') && !trimmed.startsWith('/*');
      const r = sqlFoldRange((i) => cm.getLine(i), cm.lineCount(), start.line, startInComment);
      return r ? { from: CodeMirror.Pos(r.from.line, r.from.ch), to: CodeMirror.Pos(r.to.line, r.to.ch) } : null;
    };
    const finders = [fold['brace-paren'] || fold.brace, fold.comment, sqlFold].filter((f) => typeof f === 'function');
    return finders.length ? fold.combine(...finders) : null;
  }

  // One span per space / tab, so each gets its own glyph: without flattenSpans:false CodeMirror
  // merges a run of same-style tokens into one span (one dot for four spaces).
  const wsOverlay = {
    flattenSpans: false,
    token(stream) {
      const c = stream.next();
      if (c === ' ') return 'ep-space';
      if (c === '\t') return 'ep-tab';
      stream.eatWhile(/[^ \t]/);
      return null;
    },
  };

  function editors() {
    return [...attached].filter((cm) => cm.getWrapperElement().isConnected);
  }

  function attach(cm) {
    if (cm.state.ep) return;
    injectStyles();
    cm.state.ep = {
      keyMap: { 'Alt-Z': () => { setSettings({ wrap: !getSettings().wrap }); }, ...findKeys() },
      origGutters: cm.getOption('gutters'),
      wsOverlay,
      wsOn: false,
      keyOn: false,
      findOn: false,
      find: null,
    };
    attached.add(cm);
    apply(cm, getSettings());
  }

  function clearExtras(cm) {
    const ep = cm.state.ep;
    if (CodeMirror.optionHandlers.highlightSelectionMatches) cm.setOption('highlightSelectionMatches', false);
    if (cm.getOption('foldGutter')) {
      CodeMirror.commands.unfoldAll && CodeMirror.commands.unfoldAll(cm);
      cm.setOption('foldGutter', false);
    }
    if (cm.getOption('gutters') !== ep.origGutters) cm.setOption('gutters', ep.origGutters);
    cm.setOption('lineWrapping', false);
    if (ep.wsOn) { cm.removeOverlay(ep.wsOverlay); ep.wsOn = false; }
    if (ep.keyOn) { cm.removeKeyMap(ep.keyMap); ep.keyOn = false; }
    ep.findOn = false;
    if (ep.find && ep.find.close) ep.find.close();
  }

  function apply(cm, s) {
    const ep = cm.state.ep;
    if (!ep) return;
    if (!s.enabled) { clearExtras(cm); return; }

    if (CodeMirror.optionHandlers.highlightSelectionMatches) {
      cm.setOption('highlightSelectionMatches', s.highlight
        ? { minChars: 2, wordsOnly: true, showToken: false } : false);
    }

    const rangeFinder = s.fold && CodeMirror.optionHandlers.foldGutter ? makeRangeFinder() : null;
    if (rangeFinder) {
      cm.setOption('gutters', foldGutters(ep.origGutters));
      cm.setOption('foldOptions', { rangeFinder, widget: '…' });
      cm.setOption('foldGutter', { rangeFinder });
    } else if (cm.getOption('foldGutter')) {
      if (CodeMirror.commands.unfoldAll) CodeMirror.commands.unfoldAll(cm);
      cm.setOption('foldGutter', false);
      cm.setOption('gutters', ep.origGutters);
    }

    cm.setOption('lineWrapping', !!s.wrap);

    if (s.whitespace && !ep.wsOn) { cm.addOverlay(ep.wsOverlay); ep.wsOn = true; }
    else if (!s.whitespace && ep.wsOn) { cm.removeOverlay(ep.wsOverlay); ep.wsOn = false; }

    ep.findOn = !!s.find;
    if (!s.find && ep.find) ep.find.close();

    if (!ep.keyOn) { cm.addKeyMap(ep.keyMap, true); ep.keyOn = true; }
  }

  function detach(cm) {
    if (!cm.state.ep) return;
    clearExtras(cm);
    attached.delete(cm);
    cm.state.ep = null;
  }

  // ---- Find / Replace bar and Go to line --------------------------------

  const FIND_DELAY_MS = 120;
  const FIND_MAX = 10000;
  const FIND_MAX_MARKS = 1000;
  const FIND_MARGIN_PX = 60;
  const FIND_TOGGLES = [['caseSensitive', 'Aa', 'Match case'], ['wholeWord', 'ab', 'Whole word'], ['regex', '.*', 'Regular expression']];

  // Start offset of every line of text ("\n"-joined, as cm.getValue gives it).
  function lineStarts(text) {
    const starts = [0];
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
    return starts;
  }

  // Offset -> {line, ch} by binary search; CodeMirror's posFromIndex walks every line from the top.
  function posAt(starts, index) {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= index) lo = mid; else hi = mid - 1;
    }
    return { line: lo, ch: index - starts[lo] };
  }

  // Where offset i lands after sorted, non-overlapping edits {start, end, text}: inside an edit
  // (or at its start) -> the start of its new text; at or after its end -> shifted by its change.
  function mapIndex(i, edits) {
    let delta = 0;
    for (const e of edits) {
      if (i < e.start) break;
      if (i < e.end) return e.start + delta;
      delta += e.text.length - (e.end - e.start);
    }
    return i + delta;
  }

  // Folded code hides a match or line: open the folds that cover it.
  function unfoldAt(cm, from, to) {
    cm.findMarks(from, to).forEach((mk) => { if (mk.__isFold) mk.clear(); });
  }

  function findBarHtml() {
    const ico = typeof Ico !== 'undefined';
    const close = `<button type="button" data-act="close" title="Close (Esc)" aria-label="Close">${ico ? Ico.svg('x', 'ico-sm') : '&times;'}</button>`;
    const text = (cls, label, extra) => `<input type="text" class="${cls}" aria-label="${label}" spellcheck="false" autocomplete="off"${extra}>`;
    return '<div class="ep-find-row ep-search-row">'
      + text('ep-find-input', 'Find', ' placeholder="Find"')
      + FIND_TOGGLES.map(([opt, label, title]) => `<button type="button" class="ep-find-tog" data-opt="${opt}" aria-pressed="false" title="${title}" aria-label="${title}">${label}</button>`).join('')
      + '<span class="ep-find-count" aria-live="polite"></span>'
      + `<button type="button" data-act="prev" title="Previous match (Shift+Enter)" aria-label="Previous match">${ico ? Ico.svg('arrow-up', 'ico-sm') : '&uarr;'}</button>`
      + `<button type="button" data-act="next" title="Next match (Enter)" aria-label="Next match">${ico ? Ico.svg('arrow-down', 'ico-sm') : '&darr;'}</button>`
      + close + '</div>'
      + '<div class="ep-find-row ep-replace-row">'
      + text('ep-replace-input', 'Replace', ' placeholder="Replace"')
      + '<button type="button" class="ep-find-btn" data-act="replace">Replace</button>'
      + '<button type="button" class="ep-find-btn" data-act="replaceAll">Replace all</button>'
      + '<label class="ep-find-scope"><input type="checkbox" class="ep-scope-box">In selection</label></div>'
      + '<div class="ep-find-row ep-goto-row">'
      + text('ep-goto-input', 'Go to line', ' inputmode="numeric"')
      + close + '</div>';
  }

  // One bar per editor, kept in cm.state.ep.find. It floats over the text (absolute, top-right
  // of the CodeMirror wrapper), so editor height, the splitter and editorHeight:<side> never change.
  // Showing a match moves the cursor to it but never selects it: Ctrl-Enter runs only the
  // selection when there is one.
  function createFindBar(cm) {
    const s = {
      el: null, mode: null, last: '', replaceText: '',
      opts: { caseSensitive: false, wholeWord: false, regex: false },
      matches: [], truncated: false, error: null, cur: -1, starts: [0],
      marks: [], curMark: null, strip: null, scope: null, timer: 0,
    };
    const $ = (sel) => s.el.querySelector(sel);
    const cursorIndex = () => cm.indexFromPos(cm.getCursor('from'));
    const onChanges = () => { if (s.mode && s.mode !== 'goto') schedule(); };
    const onRefresh = () => { if (s.strip) drawTicks(); };

    function build() {
      const el = document.createElement('div');
      el.className = 'ep-find';
      el.setAttribute('role', 'search');
      el.innerHTML = findBarHtml();
      el.querySelectorAll('.ep-find-tog').forEach((b) => b.setAttribute('aria-pressed', String(s.opts[b.dataset.opt])));
      el.querySelector('.ep-replace-input').value = s.replaceText;
      el.addEventListener('keydown', onKey);
      el.addEventListener('input', onInput);
      el.addEventListener('click', onClick);
      el.addEventListener('change', onScopeChange);
      // Buttons act without taking focus from the find box or the editor.
      el.addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
      // The editor's hover tooltips read the text under the pointer, which the bar covers.
      el.addEventListener('mousemove', (e) => e.stopPropagation());
      cm.getWrapperElement().appendChild(el);
      cm.on('changes', onChanges);
      cm.on('refresh', onRefresh);
      s.el = el;
    }

    // Selection on one line, else the word at the cursor, else the last search of this editor.
    function seedText() {
      if (cm.somethingSelected()) {
        const sel = cm.getSelection();
        if (!/[\r\n]/.test(sel)) return sel;
      }
      const w = cm.findWordAt(cm.getCursor());
      const word = cm.getRange(w.anchor, w.head);
      return /[\w\u00c0-\uffff]/.test(word) ? word : s.last;
    }

    function open(mode, seed) {
      const text = seed ? seedText() : null;
      if (!s.el) build();
      s.mode = mode;
      s.el.dataset.mode = mode;
      s.el.setAttribute('aria-label', mode === 'goto' ? 'Go to line' : mode === 'replace' ? 'Find and replace' : 'Find');
      if (mode !== 'replace') setScope(false);
      if (mode === 'goto') {
        clearTimeout(s.timer); s.timer = 0;
        clearHighlights();
        const input = $('.ep-goto-input');
        input.placeholder = `Go to line (1–${cm.lineCount()})`;
        input.value = '';
        setInvalid(input, false);
        input.focus({ preventScroll: true });
        return;
      }
      const input = $('.ep-find-input');
      if (text !== null) input.value = text;
      input.focus({ preventScroll: true });
      input.select();
      runSearch();
    }

    function close() {
      if (!s.el) return;
      clearTimeout(s.timer); s.timer = 0;
      cm.off('changes', onChanges);
      cm.off('refresh', onRefresh);
      clearHighlights();
      setScope(false);
      s.replaceText = $('.ep-replace-input').value;
      s.el.remove();
      s.el = null; s.mode = null;
    }

    function schedule() {
      clearTimeout(s.timer);
      s.timer = setTimeout(() => { s.timer = 0; runSearch(); }, FIND_DELAY_MS);
    }
    function flush() { if (s.timer) runSearch(); }

    function setInvalid(input, bad) {
      input.classList.toggle('ep-invalid', bad);
      input.setAttribute('aria-invalid', String(bad));
    }

    // In selection: a marked range that follows edits.
    function setScope(on) {
      if (s.scope) { s.scope.clear(); s.scope = null; }
      if (on && cm.somethingSelected()) {
        s.scope = cm.markText(cm.getCursor('from'), cm.getCursor('to'), { className: 'ep-scope', inclusiveLeft: true, inclusiveRight: true });
      }
      if (s.el) $('.ep-scope-box').checked = !!s.scope;
      return !!s.scope;
    }
    // The scope's offsets, or undefined = whole text. setValue (tab switch, Format, history) or
    // deleting the scoped text removes the mark: the box is unticked and the whole text searched.
    function scopeRange() {
      if (!s.scope) return undefined;
      const r = s.scope.find();
      if (!r) { setScope(false); return undefined; }
      return { from: cm.indexFromPos(r.from), to: cm.indexFromPos(r.to) };
    }

    function collect(max) {
      const text = cm.getValue('\n');
      const { re, error } = buildSearchRegExp($('.ep-find-input').value, s.opts);
      const range = scopeRange();
      const found = re
        ? findMatches(text, re, { from: range ? range.from : 0, to: range ? range.to : undefined, max })
        : { matches: [], truncated: false };
      return { matches: found.matches, truncated: found.truncated, error, text, starts: lineStarts(text) };
    }

    // Current = first match that ends after `at` (so a match holding the cursor counts),
    // or with startAfter the first one starting at or after it; wraps to the first.
    function runSearch(at, startAfter) {
      clearTimeout(s.timer); s.timer = 0;
      if (!s.el || s.mode === 'goto') return;
      const input = $('.ep-find-input');
      const res = collect(FIND_MAX);
      Object.assign(s, { matches: res.matches, truncated: res.truncated, error: res.error, starts: res.starts });
      const from = at == null ? cursorIndex() : at;
      const i = s.matches.findIndex((m) => (startAfter ? m.start >= from : m.end > from));
      s.cur = s.matches.length ? Math.max(i, 0) : -1;
      if (input.value) s.last = input.value;
      setInvalid(input, !!s.error);
      draw();
      updateCount();
    }

    function clearMarks() {
      s.marks.forEach((mk) => mk.clear());
      if (s.curMark) s.curMark.clear();
      s.marks = []; s.curMark = null;
    }
    function clearHighlights() {
      cm.operation(clearMarks);
      if (s.strip) { s.strip.remove(); s.strip = null; }
      Object.assign(s, { matches: [], truncated: false, error: null, cur: -1 });
    }
    function markCurrent() {
      if (s.curMark) { s.curMark.clear(); s.curMark = null; }
      const m = s.matches[s.cur];
      if (m) {
        const cls = s.cur < FIND_MAX_MARKS ? 'ep-match-current' : 'ep-match ep-match-current';
        s.curMark = cm.markText(posAt(s.starts, m.start), posAt(s.starts, m.end), { className: cls });
      }
      placeCurrentTick();
    }
    function draw() {
      const ms = s.matches;
      cm.operation(() => {
        clearMarks();
        for (let i = 0; i < Math.min(ms.length, FIND_MAX_MARKS); i++) {
          s.marks.push(cm.markText(posAt(s.starts, ms[i].start), posAt(s.starts, ms[i].end), { className: 'ep-match' }));
        }
        markCurrent();
      });
      drawTicks();
    }

    // Match ticks along the right edge, drawn here because CodeMirror's annotatescrollbar
    // draws nothing in this app (its CSS leaves CodeMirror measuring a 0px scrollbar).
    // One tick per match line, one per pixel row; the strip ignores the pointer.
    function tickTop(line, total, height) {
      return Math.max(0, Math.min(height - 2, Math.round(cm.heightAtLine(line, 'local') / total * height)));
    }
    function drawTicks() {
      if (!s.strip) {
        s.strip = document.createElement('div');
        s.strip.className = 'ep-ticks';
        s.strip.setAttribute('aria-hidden', 'true');
        cm.getWrapperElement().appendChild(s.strip);
      }
      const height = s.strip.clientHeight, total = cm.getScrollInfo().height || 1;
      const rows = new Set();
      let prevLine = -1;
      for (const m of s.matches) {
        const line = posAt(s.starts, m.start).line;
        if (line !== prevLine) rows.add(tickTop(line, total, height));
        prevLine = line;
      }
      let html = '';
      rows.forEach((top) => { html += `<div class="ep-match-tick" style="top:${top}px"></div>`; });
      s.strip.innerHTML = html + '<div class="ep-match-tick ep-match-tick-current" hidden></div>';
      placeCurrentTick();
    }
    function placeCurrentTick() {
      const tick = s.strip && s.strip.lastElementChild;
      if (!tick) return;
      const m = s.matches[s.cur];
      tick.hidden = !m;
      if (m) tick.style.top = tickTop(posAt(s.starts, m.start).line, cm.getScrollInfo().height || 1, s.strip.clientHeight) + 'px';
    }

    function setCount(msg, isError) {
      const el = $('.ep-find-count');
      el.textContent = msg;
      el.classList.toggle('ep-find-error', isError);
    }
    function updateCount() {
      const n = s.matches.length;
      if (s.error) setCount(s.error, true);
      else if (!$('.ep-find-input').value) setCount('', false);
      else setCount(n ? `${s.cur + 1} of ${s.truncated ? FIND_MAX + '+' : n}` : 'No results', false);
    }

    // Cursor to the match start and scroll it into view; never a selection.
    function show(i) {
      const m = s.matches[i];
      if (!m) return;
      s.cur = i;
      const from = posAt(s.starts, m.start), to = posAt(s.starts, m.end);
      cm.operation(() => {
        unfoldAt(cm, from, to);
        cm.setCursor(from, null, { scroll: false });
        cm.scrollIntoView({ from, to }, FIND_MARGIN_PX);
        markCurrent();
      });
      updateCount();
    }

    // On the current match (cursor inside it): move one. Cursor elsewhere: nearest match that way.
    function step(dir) {
      if (!s.el || s.mode === 'goto') return;
      flush();
      const ms = s.matches, n = ms.length;
      if (!n) return;
      const at = cursorIndex(), cur = ms[s.cur];
      let i;
      if (cur && at >= cur.start && at <= cur.end) i = (s.cur + dir + n) % n;
      else if (dir > 0) i = Math.max(ms.findIndex((m) => m.end > at), 0);
      else {
        i = n - 1;
        for (let k = n - 1; k >= 0; k--) if (ms[k].start < at) { i = k; break; }
      }
      show(i);
    }

    // Like Notepad++: a current match the cursor is not on (e.g. just found by typing, maybe off
    // screen) is shown first; the next Replace replaces it.
    function replaceOne() {
      if (s.mode !== 'replace') return;
      flush();
      const m = s.matches[s.cur];
      if (!m) return;
      const from = posAt(s.starts, m.start), to = posAt(s.starts, m.end);
      if (cm.getRange(from, to) !== m.text) { runSearch(); return; }
      const at = cursorIndex();
      if (at < m.start || at > m.end) { show(s.cur); return; }
      const text = expandReplacement(m, $('.ep-replace-input').value, s.opts.regex);
      cm.changeGeneration(true); // its own undo step: '+' origins otherwise merge within 1.25 s
      cm.replaceRange(text, from, to, '+ep-replace');
      runSearch(m.start + text.length, true);
      if (s.cur >= 0) show(s.cur);
    }

    // Every match (not only the first 10,000) as ONE replaceRange over first.start..last.end,
    // the gaps between matches kept as they are: one change event (the app's change handlers
    // run once, not once per match) and one undo step. Selections are mapped through the edits
    // so they stay where they were rather than jumping to the end of the span.
    function replaceAll() {
      if (s.mode !== 'replace') return;
      const scoped = !!s.scope;
      flush();
      if (!s.matches.length) return;
      const all = collect(Infinity);
      // In selection lost its text since the count was drawn: show the whole-text count, replace nothing
      if (scoped && !s.scope) { runSearch(); return; }
      if (!all.matches.length) return;
      const rep = $('.ep-replace-input').value;
      const edits = all.matches.map((m) => ({ start: m.start, end: m.end, text: expandReplacement(m, rep, s.opts.regex) }));
      const parts = [];
      let at = edits[0].start;
      for (const e of edits) { parts.push(all.text.slice(at, e.start), e.text); at = e.end; }
      const sels = cm.listSelections().map((r) => [cm.indexFromPos(r.anchor), cm.indexFromPos(r.head)]);
      cm.changeGeneration(true); // never merged with a Replace just before it
      cm.operation(() => {
        clearMarks();
        cm.replaceRange(parts.join(''), posAt(all.starts, edits[0].start), posAt(all.starts, at), '+ep-replace');
        cm.setSelections(sels.map(([a, h]) => ({ anchor: cm.posFromIndex(mapIndex(a, edits)), head: cm.posFromIndex(mapIndex(h, edits)) })), undefined, { scroll: false });
      });
      runSearch();
      if (typeof showToast === 'function') showToast(`Replaced ${edits.length}`, 'success');
    }

    function gotoLine() {
      const input = $('.ep-goto-input');
      const line = parseGotoLine(input.value, cm.lineCount());
      if (line === null) { setInvalid(input, true); return; }
      cm.operation(() => {
        unfoldAt(cm, { line, ch: 0 }, { line, ch: 0 });
        cm.setCursor({ line, ch: 0 });
        cm.scrollIntoView(null, cm.getScrollInfo().clientHeight / 2);
      });
      close();
      cm.focus();
    }

    function onKey(e) {
      if (e.isComposing) return;
      const t = e.target;
      if (e.key === 'Escape') {
        if (e.defaultPrevented) return; // already used, e.g. the full-window editor closed a popover
        e.preventDefault(); close(); cm.focus(); return;
      }
      if (e.key === 'F3') { e.preventDefault(); step(e.shiftKey ? -1 : 1); return; }
      // the bar's own copies of the editor keys (Ctrl-H would open the browser history here)
      const mode = CodeMirror.keyName && findKeyNames(isMac())[CodeMirror.keyName(e)];
      if (mode) { e.preventDefault(); open(mode, false); return; }
      if (!e.altKey && !e.shiftKey && (e.ctrlKey || e.metaKey)) return;
      if (e.key !== 'Enter' || e.altKey) return;
      if (t.classList.contains('ep-find-input')) { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
      else if (t.classList.contains('ep-replace-input')) { e.preventDefault(); replaceOne(); }
      else if (t.classList.contains('ep-goto-input')) { e.preventDefault(); gotoLine(); }
    }

    function onInput(e) {
      if (e.target.classList.contains('ep-find-input')) schedule();
      else if (e.target.classList.contains('ep-goto-input')) setInvalid(e.target, false);
    }

    function onClick(e) {
      const b = e.target.closest('button');
      if (!b) return;
      const opt = b.dataset.opt, act = b.dataset.act;
      if (opt) {
        s.opts[opt] = !s.opts[opt];
        b.setAttribute('aria-pressed', String(s.opts[opt]));
        schedule();
      } else if (act === 'prev' || act === 'next') step(act === 'next' ? 1 : -1);
      else if (act === 'replace') replaceOne();
      else if (act === 'replaceAll') replaceAll();
      else if (act === 'close') { close(); cm.focus(); }
    }

    function onScopeChange(e) {
      if (!e.target.classList.contains('ep-scope-box')) return;
      const want = e.target.checked;
      setScope(want);
      runSearch();
      if (want && !s.scope) setCount('Select text first', false);
    }

    return {
      open, close, step,
      isOpen: () => !!s.el,
      mode: () => s.mode,
      hasFocus: () => !!s.el && s.el.contains(document.activeElement),
    };
  }

  function findBar(cm) {
    const ep = cm && cm.state.ep;
    if (!ep || !ep.findOn) return null;
    return ep.find || (ep.find = createFindBar(cm));
  }

  function openFind(cm, opts) {
    const f = findBar(cm);
    if (f) f.open(opts && opts.replace ? 'replace' : 'find', true);
    return !!f;
  }

  function openGoto(cm) {
    const f = findBar(cm);
    if (f) f.open('goto', false);
    return !!f;
  }

  function closeFind(cm) {
    const f = cm && cm.state.ep && cm.state.ep.find;
    if (f) f.close();
  }

  // F3 / Shift-F3: next / previous, opening the bar first when it is closed.
  function findStep(cm, dir) {
    const f = findBar(cm);
    if (!f) return false;
    if (!f.isOpen() || f.mode() === 'goto') f.open('find', true);
    f.step(dir);
    return true;
  }

  // Is a find bar open inside el that takes the next key (focus in the bar or its editor)?
  // The full-window editor asks this before Esc leaves full window.
  function isFindOpenIn(el) {
    if (!el || typeof el.contains !== 'function') return false;
    return editors().some((cm) => {
      const f = cm.state.ep && cm.state.ep.find;
      return !!f && f.isOpen() && el.contains(cm.getWrapperElement()) && (f.hasFocus() || cm.hasFocus());
    });
  }

  // Joins the Task 2 keymap (cm.addKeyMap(map, true)); every key passes through when find is off.
  function findKeys() {
    const pass = (done) => (done ? undefined : CodeMirror.Pass);
    const actions = {
      find: (cm) => pass(openFind(cm)),
      replace: (cm) => pass(openFind(cm, { replace: true })),
      goto: (cm) => pass(openGoto(cm)),
    };
    const keys = {};
    Object.entries(findKeyNames(isMac())).forEach(([key, act]) => { keys[key] = actions[act]; });
    return {
      ...keys,
      'F3': (cm) => pass(findStep(cm, 1)),
      'Shift-F3': (cm) => pass(findStep(cm, -1)),
      'Esc': (cm) => {
        const f = cm.state.ep && cm.state.ep.find;
        // the editor's own Esc closes its suggestion list first
        if (!f || !f.isOpen() || (typeof AC !== 'undefined' && AC.isOpen())) return CodeMirror.Pass;
        f.close();
        return undefined;
      },
    };
  }

  // ---- Editor options dialog (Tools > Editor options…) ----
  const OPTION_KEYS = ['enabled', 'find', 'highlight', 'fold', 'wrap', 'whitespace'];
  function optionBoxes() {
    return typeof document === 'undefined' ? [] : Array.from(document.querySelectorAll('#editorOptionsModal input[data-ep-setting]'));
  }
  function syncOptions() {
    const s = getSettings();
    optionBoxes().forEach((box) => {
      const key = box.getAttribute('data-ep-setting');
      box.checked = !!s[key];
      box.disabled = key !== 'enabled' && !s.enabled;
    });
  }
  function openOptions() {
    syncOptions();
    if (typeof openAppDialog === 'function') openAppDialog('editorOptionsModal');
  }
  if (typeof document !== 'undefined') {
    const wire = () => optionBoxes().forEach((box) => {
      box.addEventListener('change', () => {
        const key = box.getAttribute('data-ep-setting');
        if (OPTION_KEYS.indexOf(key) < 0) return;
        setSettings({ [key]: box.checked });
        syncOptions();
      });
    });
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire); else wire();
  }

  if (typeof window !== 'undefined' && typeof CodeMirror === 'function') {
    CodeMirror.defineInitHook((cm) => {
      if (cm.getWrapperElement().closest('.cm-editor-wrap')) attach(cm);
    });
  }

  return { STORAGE_KEY, DEFAULTS, buildSearchRegExp, findMatches, expandReplacement, parseGotoLine, sqlFoldRange,
    foldGutters, findKeyNames, getSettings, setSettings, openOptions, attach, detach, editors, openFind, openGoto, closeFind, isFindOpenIn };
}));
