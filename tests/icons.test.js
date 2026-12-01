const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const iconsPath = path.join(root, 'public', 'icons.js');
const src = () => fs.readFileSync(iconsPath, 'utf8');

function loadIco() {
  const warnings = [];
  const body = { prepended: [], prepend(el) { this.prepended.push(el); } };
  const document = {
    body,
    readyState: 'complete',
    getElementById: () => null,
    addEventListener() {},
    createElement: (tag) => ({ tag, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, set id(v) { this.attrs.id = v; }, set textContent(v) { this.text = v; } }),
    head: { inserted: [], firstChild: null, insertBefore(el) { this.inserted.push(el); } },
    createElementNS: (ns, tag) => ({ ns, tag, attrs: {}, children: [], setAttribute(k, v) { this.attrs[k] = v; }, appendChild(c) { this.children.push(c); } }),
  };
  const window = {};
  const ctx = vm.createContext({ window, document, console: { warn: (...a) => warnings.push(a.join(' ')) } });
  vm.runInContext(src(), ctx);
  return { Ico: window.Ico, warnings, body, document };
}

function iconNames() {
  const m = fs.readFileSync(path.join(root, 'scripts', 'build-icons.js'), 'utf8').match(/ICON_NAMES\s*=\s*`([^`]*)`/);
  return m[1].trim().split(/\s+/);
}

test('every ICON_NAMES entry is in the generated registry', () => {
  const { Ico } = loadIco();
  assert.deepEqual([...Ico.names], [...iconNames()].sort());
});

test('sprite symbols carry no presentation attributes; defaults come from a :where(.ico) rule', () => {
  const { body, document } = loadIco();
  const sprite = body.prepended[0];
  assert.equal(sprite.children.length, iconNames().length);
  const bad = [];
  for (const sym of sprite.children) {
    for (const k of Object.keys(sym.attrs)) if (/^(fill|stroke)/.test(k)) bad.push(sym.attrs.id + ':' + k);
    // shapes may keep a geometric fill (e.g. key-round's dot) but never stroke styling
    for (const el of sym.children) for (const k of Object.keys(el.attrs)) if (/^stroke/.test(k)) bad.push(sym.attrs.id + '/' + el.tag + ':' + k);
  }
  assert.deepEqual(bad, []);
  const style = document.head.inserted[0];
  assert.match(style.text, /^:where\(\.ico\)\{.*stroke-width:2/);
});

test('Ico.svg renders a 24-grid, aria-hidden, currentColor icon', () => {
  const { Ico, warnings } = loadIco();
  const out = Ico.svg('x', 'ico-sm');
  assert.match(out, /viewBox="0 0 24 24"/);
  assert.match(out, /aria-hidden="true"/);
  assert.match(out, /class="ico ico-sm"/);
  assert.match(out, /href="#i-x"/);
  assert.equal(Ico.use('x'), Ico.svg('x'));
  assert.match(Ico.svg('x'), /class="ico"/);
  assert.equal(Ico.svg('no-such-icon'), '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"></svg>');
  assert.equal(warnings.length, 1);
  assert.match(src(), /currentColor/);
});

test('every icon referenced in public/ exists in the registry, and every registry icon is referenced', () => {
  const { Ico } = loadIco();
  const known = new Set(Ico.names);
  const files = fs.readdirSync(path.join(root, 'public')).filter((f) => /\.(html|js)$/.test(f) && f !== 'icons.js');
  const seen = new Set();
  const bad = [];
  const note = (f, name) => { seen.add(name); if (!known.has(name)) bad.push(`${f}: ${name}`); };
  for (const f of files) {
    const text = fs.readFileSync(path.join(root, 'public', f), 'utf8');
    for (const m of text.matchAll(/#i-([a-z0-9-]+)/g)) note(f, m[1]);
    for (const m of text.matchAll(/\bicon:\s*['"]([a-z0-9-]+)['"]/g)) note(f, m[1]);
    // every quoted token inside Ico.svg/use/set(...) arguments, except size/modifier classes
    for (const m of text.matchAll(/Ico\.(?:svg|use|set)\(([^)]*)\)/g)) {
      // drop comparison operands (`kind === 'crit' ? 'octagon-x' : ...`): only result values are names
      const args = m[1].replace(/(?:===|!==|==|!=)\s*['"][^'"]*['"]/g, '');
      for (const t of args.matchAll(/['"]([a-z0-9-]+)['"]/g)) if (!/^ico(-|$)/.test(t[1])) note(f, t[1]);
    }
    // runtime-chosen names: [id, 'Label', 'icon'] tab tuples and THEME_ICON values
    for (const m of text.matchAll(/\['[a-z]+', '[A-Z][^']*', '([a-z0-9-]+)'\]/g)) note(f, m[1]);
    for (const m of text.matchAll(/THEME_ICON\s*=\s*\{([^}]*)\}/g)) for (const t of m[1].matchAll(/:\s*'([a-z0-9-]+)'/g)) note(f, t[1]);
  }
  assert.deepEqual(bad, []);
  const unused = [...known].filter((n) => !seen.has(n));
  assert.deepEqual(unused, []);
});

test('icons.js carries the Lucide ISC and Feather MIT licence text', () => {
  assert.match(src(), /lucide-static v1\.73\.0/);
  assert.match(src(), /Permission to use, copy/);
  assert.match(src(), /Cole Bemis/);
  assert.match(src(), /Permission is hereby granted, free of charge/);
});

test('the theme button update tolerates icons.js failing to load', () => {
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  const fn = html.match(/function applyTheme\([\s\S]*?\r?\n\}\r?\n/)[0];
  assert.match(fn, /typeof Ico !== 'undefined'/);
});

test('sr-only text accompanies admin yes cells and status icons', () => {
  for (const f of ['pg-admin-ui.js', 'mssql-admin-ui.js']) {
    const text = fs.readFileSync(path.join(root, 'public', f), 'utf8');
    for (const m of text.matchAll(/<span class="pga-yes">[^`]*?<\/span>(?!\s*held)/g)) assert.match(m[0], /sr-only/, f);
  }
  const ms = fs.readFileSync(path.join(root, 'public', 'mssql-admin-ui.js'), 'utf8');
  assert.match(ms.match(/const statusIcon[^\n]*/)[0], /sr-only/);
});

test('admin and transaction UIs use no glyph icons', () => {
  for (const f of ['pg-admin-ui.js', 'mssql-admin-ui.js', 'pg-tx-ui.js']) {
    const text = fs.readFileSync(path.join(root, 'public', f), 'utf8');
    assert.doesNotMatch(text, /['"`>]\s*(⚠|⛔|✓|✕|⋯|▲|▼|↻|⬇)/, f);
  }
});

test('PostgreSQL Admin tab strip stays scrollable with a thin scrollbar and drops tab icons on narrow viewports', () => {
  const css = fs.readFileSync(path.join(root, 'public', 'pg-admin-ui.js'), 'utf8');
  const rule = css.match(/\.pga-tabs\s*\{([^}]*)\}/)[1];
  assert.match(rule, /overflow-x:\s*auto/);
  assert.match(rule, /scrollbar-width:\s*thin/);
  assert.doesNotMatch(css, /\.pga-tabs::-webkit-scrollbar\s*\{\s*display:\s*none/);
  assert.match(css, /@media \(max-width:\s*1100px\)\s*\{\s*\.pga-tab > \.ico\s*\{\s*display:\s*none/);
});
