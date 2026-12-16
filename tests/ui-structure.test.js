const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const htmlPath = path.join(root, 'public', 'index.html');
const readHtml = () => fs.readFileSync(htmlPath, 'utf8');
const count = (text, pattern) => (text.match(pattern) || []).length;

test('index.html contains no NUL bytes', () => {
  const htmlBytes = fs.readFileSync(htmlPath);

  assert.equal(htmlBytes.includes(0), false);
});

test('index.html ends with exactly one final HTML newline', () => {
  const html = readHtml();

  assert.match(html, /<\/html>\r?\n$/);
  assert.doesNotMatch(html, /<\/html>\r?\n\r?\n$/);
});

test('public shell uses SQL Management branding without changing compatibility identifiers', () => {
  const html = readHtml();

  assert.match(html, /<title>SQL Management<\/title>/);
  assert.match(html, /<h1>SQL Management<\/h1>/);
  assert.match(html, /SQL Management could not start the query editor\./);
  assert.match(html, /sql-management-workspace-/);
  assert.match(html, /SQLConnectUX/);
  assert.match(html, /sqlconnectWorkspacePanels:v1/);
  assert.match(html, /sqlconnectWorkspaceBackup:v1/);
});

test('runtime assets use the complete local vendor set', () => {
  const html = readHtml();
  const expectedAssets = [
    '/vendor/codemirror/lib/codemirror.min.css',
    '/vendor/codemirror/theme/dracula.min.css',
    '/vendor/codemirror/theme/eclipse.min.css',
    '/vendor/codemirror/lib/codemirror.min.js',
    '/vendor/codemirror/mode/sql/sql.min.js',
    '/vendor/codemirror/addon/edit/matchbrackets.min.js',
    '/vendor/codemirror/addon/display/placeholder.min.js',
    '/vendor/codemirror/addon/comment/comment.min.js',
    '/vendor/sql-formatter/dist/sql-formatter.min.js',
  ];

  for (const asset of expectedAssets) {
    assert.match(html, new RegExp(`(?:src|href)=["']${asset}["']`));
  }

  assert.match(html, /["']\/vendor\/chart\.js\/dist\/chart\.umd\.js["']/);
  assert.doesNotMatch(html, /\/vendor\/xlsx\//);
  assert.doesNotMatch(html, /\bdownloadXLSX\b/);
  assert.doesNotMatch(html, /\bXlsxBtn\b/);
  assert.doesNotMatch(html, />↓ XLSX</);
});

test('runtime scripts and stylesheets do not use remote URLs', () => {
  const remoteAssetCount = count(
    readHtml(),
    /<(?:script|link)\b[^>]+(?:src|href)=["']https:\/\//gi,
  );

  assert.equal(remoteAssetCount, 0);
});

test('charts derive UI colors, refresh open charts, and invalidate stale async renders', () => {
  const html = readHtml();
  const chartStart = html.indexOf('function chartThemeColors()');
  const chartTheme = html.slice(chartStart, html.indexOf('async function explainSide', chartStart));
  const applyThemeStart = html.indexOf('function applyTheme(pref)');
  const applyTheme = html.slice(applyThemeStart, html.indexOf('function cycleTheme()', applyThemeStart));

  assert.ok(chartStart >= 0, 'chartThemeColors is available to the chart renderer');
  assert.match(chartTheme, /getComputedStyle\(document\.documentElement\)/);
  for (const variable of ['--text', '--text-muted', '--border', '--blue', '--surface']) {
    assert.match(chartTheme, new RegExp(variable));
  }
  assert.doesNotMatch(chartTheme, /#c9d1d9|#8b949e/);
  assert.match(chartTheme, /legend[\s\S]*?labels[\s\S]*?color\s*:\s*theme\./);
  assert.match(chartTheme, /ticks\s*:\s*\{\s*color\s*:\s*theme\./);
  assert.match(chartTheme, /grid\s*:\s*\{\s*color\s*:\s*theme\./);
  assert.match(applyTheme, /_chartInstance[\s\S]*?renderChart\(\)/);
  assert.match(html, /_chartRenderVersion\s*=\s*0/);
  assert.match(chartTheme, /const\s+renderVersion\s*=\s*\+\+_chartRenderVersion/);
  assert.match(chartTheme, /await\s+loadScriptOnce\(CHART_CDN\);[\s\S]*?renderVersion\s*!==\s*_chartRenderVersion[\s\S]*?return/);
  const close = html.slice(html.indexOf('function closeChart()'), html.indexOf('async function renderChart()', chartStart));
  assert.match(close, /\+\+_chartRenderVersion/);
  assert.match(close, /_chartSide\s*=\s*null/);
});

test('startup dependency failures are visible and stop editor initialization', () => {
  const html = readHtml();
  const startupStart = html.indexOf('function checkStartupDependencies()');
  const startup = html.slice(startupStart, html.indexOf('// â”€â”€ Init', startupStart));
  const initStart = html.indexOf("window.addEventListener('DOMContentLoaded', async () => {");
  const init = html.slice(initStart, html.indexOf('// â”€â”€ Table browser', initStart));

  assert.match(html, /id=["']startupError["'][^>]*role=["']alert["'][^>]*hidden/i);
  assert.match(html, /id=["']startupErrorMessage["']/i);
  assert.match(html, /<button[^>]*onclick=["']location\.reload\(\)["'][^>]*>\s*Reload\s*<\/button>/i);
  assert.ok(startupStart >= 0, 'startup dependency check is defined');
  for (const globalName of ['CodeMirror', 'sqlFormatter', 'SQLConnectUX']) {
    assert.match(startup, new RegExp(globalName));
  }
  assert.match(startup, /CodeMirror\.defaults[\s\S]*?matchBrackets/);
  assert.match(startup, /CodeMirror matchBrackets addon/);
  assert.match(startup, /startupError[\s\S]*?hidden\s*=\s*false/);
  assert.match(startup, /startupErrorMessage[\s\S]*?local assets/i);
  assert.match(init, /const\s+missingDependencies\s*=\s*checkStartupDependencies\(\);\s*if\s*\(missingDependencies\.length\)\s*return;[\s\S]*?initEditors\(\)/);
});

test('accessible workbench shell and active-pane contracts are present', () => {
  const html = readHtml();
  const header = html.match(/<header\b[\s\S]*?<\/header>/i)?.[0] || '';
  const directHeader = header.replace(/<div\b[^>]*id=["']appToolsMenu["'][\s\S]*?<\/div>/i, '');

  assert.match(html, /<main\b[^>]*>/i);
  assert.match(html, /<button\b[^>]*id=["']modeMsBtn["'][^>]*>\s*SQL Server\s*<\/button>/i);
  assert.match(html, /<button\b[^>]*id=["']modePgBtn["'][^>]*>\s*PostgreSQL\s*<\/button>/i);
  assert.match(html, /id=["']appToolsBtn["'][^>]*aria-haspopup=["']menu["'][^>]*aria-controls=["']appToolsMenu["'][^>]*aria-expanded=/i);
  assert.match(html, /<div\b[^>]*id=["']appToolsMenu["'][^>]*role=["']menu["']/i);
  for (const label of ['Decompress', 'Text compare', 'Query Library', 'Keyboard shortcuts', 'Theme']) {
    // A menu item may lead with one decorative sprite icon before its label.
    assert.match(header, new RegExp(`<[^>]+role=["']menuitem["'][^>]*>(?:<svg\\b[^>]*aria-hidden="true"><use\\b[^>]*\\/><\\/svg>)?[^<]*${label}`, 'i'));
    assert.doesNotMatch(directHeader, new RegExp(`>[^<]*${label}`, 'i'));
  }
  for (const side of ['ms', 'pg']) {
    const ledger = new RegExp(`<[^>]+class=["'][^"']*connection-ledger[^"']*["'][^>]*id=["']${side}Ledger["'][^>]*aria-live=["']polite["'][^>]*>[\\s\\S]*?id=["']${side}LedgerEnv["'][\\s\\S]*?id=["']${side}LedgerConnection["'][\\s\\S]*?id=["']${side}LedgerDatabase["'][\\s\\S]*?id=["']${side}LedgerSafety["'][\\s\\S]*?id=["']${side}LedgerHealth["']`, 'i');
    assert.equal(count(html, new RegExp(`class=["'][^"']*connection-ledger[^"']*["'][^>]*id=["']${side}Ledger["']`, 'gi')), 1);
    assert.match(html, ledger);
  }
  assert.match(html, /id=["']toast-container["'][^>]*aria-live=["']polite["'][^>]*aria-atomic=["']false["']/i);
  for (const name of ['let activePanelId', 'setActivePanel', 'visiblePanelIds', 'targetSide', 'toggleAppMenu', 'closeAppMenus', 'renderConnectionLedger']) {
    assert.match(html, new RegExp(name.replace(/[()]/g, '\\$&')));
  }
  assert.match(html, /function\s+_targetSide\s*\(\s*\)\s*\{\s*return\s+targetSide\s*\(\s*\)\s*;?\s*\}/);
});

test('workspace comparison and visible execution contracts are present', () => {
  const html = readHtml();
  const compare = html.match(/<section\b[^>]*id=["']comparePanel["'][\s\S]*?<\/section>/i)?.[0] || '';
  const menu = html.match(/<div\b[^>]*id=["']appToolsMenu["'][\s\S]*?<\/div>/i)?.[0] || '';
  const comparableStart = html.indexOf('function listComparableResults()');
  const comparable = html.slice(comparableStart, html.indexOf('function resolveSource', comparableStart));
  const executionStart = html.indexOf('async function executeVisible()');
  const visibleExecution = html.slice(executionStart, html.indexOf('// ── Table browser', executionStart));

  for (const id of ['comparePanel', 'srcASelect', 'srcBSelect', 'aKeyCol', 'bKeyCol', 'diffOnly', 'mappingRows', 'compareStats', 'compareScroll']) {
    assert.equal(count(html, new RegExp(`id=["']${id}["']`, 'gi')), 1, `${id} is unique`);
  }
  assert.match(compare, /role=["']region["'][^>]*aria-labelledby=["']compareTitle["']/i);
  for (const control of ['closeCompare', 'onCompareSourceChange', 'renderComparison', 'addMapping', 'compareStats', 'compareScroll']) {
    assert.match(compare, new RegExp(control));
  }
  // Comparison survives the removal of multi-pane view: it reads explicitly
  // captured snapshots, not live panes, so it works one pane at a time.
  assert.match(menu, /role=["']menuitem["'][^>]*onclick=["']openCompare\(\)["'][^>]*>\s*(?:<svg\b[^>]*aria-hidden="true"><use\b[^>]*\/><\/svg>)?Compare results/i);
  assert.match(comparable, /for\s*\(const\s+side\s+of\s+panelIds\(\)\)/);
  assert.match(comparable, /compareSnapshots/);
  assert.doesNotMatch(comparable, /Object\.keys\(state\)|\[['"]ms['"],\s*['"]pg['"]\]/);
  assert.match(visibleExecution, /visiblePanelIds\(\)/);
  assert.match(visibleExecution, /detectDestructive/);
  assert.match(visibleExecution, /openVisibleDestructiveReview\(targets/);
  assert.match(visibleExecution, /Promise\.allSettled/);
  assert.match(html, /function\s+setMode\s*\(mode\)[\s\S]*?dynamicPanels/);
  assert.match(html, /function\s+setMode\s*\(mode\)[\s\S]*?updateWorkspaceActions\(/);
});

test('recovery, query library, and workspace portability contracts are present', () => {
  const html = readHtml();
  const tools = html.match(/<div\b[^>]*id=["']appToolsMenu["'][\s\S]*?<\/div>/i)?.[0] || '';

  assert.match(html, /function\s+showToast\s*\(\s*message\s*,\s*type\s*=\s*'info'\s*,\s*persist\s*=\s*false\s*,\s*action\s*=\s*null\s*\)/);
  assert.match(html, /toast-action/);
  assert.match(html, /function\s+undoClear\s*\(/);
  assert.match(html, /function\s+reopenClosedTab\s*\(/);
  assert.match(html, /sqlconnectRecentlyClosedTabs:v1/);
  assert.match(html, /SQLConnectUX\.pushRecovery/);
  assert.match(html, /function\s+openQueryLibrary\s*\(/);
  assert.match(html, /openSavedQueries\s*\(\)\s*\{\s*openQueryLibrary\('saved'\)/);
  assert.match(html, /id=["']queryLibraryTitle["']/);
  assert.match(html, /Saved queries.*Snippets.*History.*Recently closed/s);
  assert.match(html, /Download \.sql/);
  assert.match(tools, /Export workspace/);
  assert.match(tools, /Import workspace/);
  assert.match(html, /id=["']workspaceImportInput["'][^>]*type=["']file["']/);
  assert.match(html, /Passwords are excluded/);
  for (const name of ['exportWorkspace', 'previewWorkspaceImport', 'applyWorkspaceImport', 'buildWorkspacePayload', 'validateWorkspacePayload', 'mergeWorkspaceData']) {
    assert.match(html, new RegExp(name));
  }
  assert.match(html, /id=["']workspaceImportDialog["']/);
  assert.match(html, /sqlconnectWorkspaceBackup:v1/);
});

test('Task 7 recovery and import hardening contracts are present', () => {
  const html = readHtml();
  assert.match(html, /originalTabId/);
  assert.match(html, /engine:\s*srvType\(side\)/);
  assert.match(html, /findCompatibleReopenSide/);
  assert.match(html, /sanitizeWorkspacePaneIds/);
  assert.match(html, /applyWorkspaceOperations/);
  assert.match(html, /mergeProfilesPreservingSecrets/);
  assert.match(html, /New profiles need credentials/);
  assert.doesNotMatch(html, /_libraryInsert\(_getSavedQueries\(\)\.find\(x=>x\.id===\$\{/);
  assert.doesNotMatch(html, /loadSavedQuery\(\$\{q\.id\}\)/);
});

test('Task 7 Fix Round 2 profile and backup recovery contracts are present', () => {
  const html = readHtml();
  assert.match(html, /function\s+restoreWorkspaceBackup\s*\(/);
  assert.match(html, /Restore pre-import backup/);
  assert.match(html, /WORKSPACE_BACKUP_KEY/);
  assert.match(html, /panelRatio/);
  assert.match(html, /function\s+escAttr\s*\(/);
  assert.match(html, /dataset\.profile/);
  assert.match(html, /tabResult.*view|view:.*tabResult/s);
});

test('undoClear keeps recovered view state with its tab result, not the active pane state', () => {
  const html = readHtml();
  const start = html.indexOf('function undoClear(side)');
  const undo = html.slice(start, html.indexOf('function clearSide(side)', start));

  assert.match(undo, /tabResult.*view|view:.*snapshot\.view/s);
  assert.doesNotMatch(undo, /if\s*\(snapshot\.view\)\s*viewState\[side \+ 'Results'\]\s*=/);
});

test('tab result recovery preserves the outer and statement-level view namespace', () => {
  const html = readHtml();
  const saveStart = html.indexOf('function _saveTabResult(');
  const save = html.slice(saveStart, html.indexOf('function _restoreTabResult(', saveStart));
  const restoreStart = html.indexOf('function _restoreTabResult(');
  const restore = html.slice(restoreStart, html.indexOf('function saveEditorToTab(', restoreStart));

  assert.match(html, /__stmt/);
  assert.match(save, /viewNamespace/);
  assert.match(restore, /viewNamespace/);
  assert.match(html, /function\s+restoreResultViewNamespace[\s\S]*?rerenderResults/);
});

test('result namespace cleanup prevents a stale second statement view from leaking', () => {
  const html = readHtml();
  const captureStart = html.indexOf('function captureResultViewNamespace(');
  const capture = html.slice(captureStart, html.indexOf('function restoreResultViewNamespace(', captureStart));
  const renderStart = html.indexOf('function renderMultiResults(');
  const render = html.slice(renderStart, html.indexOf('function setupHScrollOverlay(', renderStart));

  assert.match(capture, /results.*columns/);
  assert.match(capture, /stmt\$\{index\}/);
  assert.match(render, /delete viewState\[k\]/);
  assert.match(render, /delete renderState\[k\]/);
});

test('result sets expose a durable comparison snapshot action', () => {
  const html = readHtml();
  const renderStart = html.indexOf('function renderMultiResults(');
  const renderer = html.slice(renderStart, html.indexOf('// Sticky horizontal scrollbar', renderStart));
  const captureStart = html.indexOf('function captureResultSnapshot(');
  const capture = html.slice(captureStart, html.indexOf('// ── Query Tabs', captureStart));

  assert.match(renderer, /captureResultSnapshot\(side,\s*idx\)/);
  assert.match(renderer, /Snapshot/);
  assert.match(capture, /compareSnapshots\.push/);
  assert.match(capture, /structuredClone/);
  assert.match(capture, /engine:\s*srvType\(side\)/);
  assert.match(capture, /updateWorkspaceActions\(\)/);
});

test('dynamic panes use the shared profile workflow and expose fixed-pane controls', () => {
  const html = readHtml();
  const template = html.match(/function\s+panelTemplateHTML\s*\(id\)\s*\{[\s\S]*?\n\}/)?.[0] || '';

  for (const name of ['WORKSPACE_PANELS_KEY', 'savePanelLayout', 'restorePanelLayout', 'openDynamicConnModal', 'connectDynamicPanel', 'renderDynamicProfilePicker']) {
    assert.match(html, new RegExp(name));
  }
  for (const suffix of ['SrvTypeSelect', 'ProfileSelect', 'ConnectBtn', 'DbSelect', 'RecentDbs', 'Ledger', 'LedgerEnv', 'LedgerConnection', 'LedgerDatabase', 'LedgerSafety', 'LedgerHealth', 'Sidebar', 'SidebarResize', 'Search', 'TabBar', 'HistoryPopover', 'SnippetsPopover', 'SqlEditor', 'Results', 'FindInput', 'CellPreview', 'CopyBtn', 'DownloadBtn', 'CopyJsonBtn', 'DownloadJsonBtn', 'ChartBtn']) {
    assert.match(template, new RegExp(`\\$\\{id\\}${suffix}`));
  }
  for (const control of ['History', 'Snippets', 'Format', 'Download .sql', 'Open', 'Explain', 'Run', 'Cancel', 'Clear', 'Paste as VALUES', 'connection-ledger', 'editor-divider', 'sidebar-resize']) {
    assert.match(template, new RegExp(control.replace('.', '\\.')));
  }
  assert.match(template, /aria-live="polite"/);
  assert.doesNotMatch(template, /Conn(?:Host|User|Pass)|type="password"|connection-string/i);
  assert.match(html, /function\s+addPanel\s*\(engine\s*=\s*'ms',\s*options\s*=\s*\{\}\)/);
  assert.match(html, /wirePanelActivation\(id\)[\s\S]*?savePanelLayout\(\)/);
  assert.match(html, /initEditors\(\)[\s\S]*?await\s+restorePanelLayout\(\)/);
  assert.match(html, /async\s+function\s+closePanel[\s\S]*?confirm\([^)]*query tabs/i);
});

test('dynamic pane sidebar, profile, and engine lifecycles stay pane-scoped', () => {
  const html = readHtml();
  const init = html.match(/function\s+initPanelState\s*\([^)]*\)\s*\{[\s\S]*?\n\}/)?.[0] || '';
  const close = html.match(/async\s+function\s+closePanel\s*\([^)]*\)\s*\{[\s\S]*?\n\}/)?.[0] || '';
  const setType = html.match(/function\s+setPanelSrvType\s*\([^)]*\)\s*\{[\s\S]*?\n\}/)?.[0] || '';
  const profileConnect = html.match(/async\s+function\s+connectDynamicProfile\s*\([^)]*\)\s*\{[\s\S]*?\n\}/)?.[0] || '';
  const modal = html.match(/async\s+function\s+openDynamicConnModal\s*\([^)]*\)\s*\{[\s\S]*?\n\}/)?.[0] || '';
  const connect = html.match(/async\s+function\s+connectDynamicPanel\s*\([^)]*\)\s*\{[\s\S]*?\n\}/)?.[0] || '';

  for (const map of ['expandedTables', 'collapsedSchemas', 'collapsedGroups']) {
    assert.match(init, new RegExp(`${map}\\[id\\]`));
    assert.match(close, new RegExp(`delete\\s+${map}\\[id\\]`));
  }
  assert.match(html, /const\s+all\s*=\s*state\[side\]\?\.tables\s*\|\|\s*\[\]/);
  assert.match(html, /const\s+tables\s*=\s*state\[side\]\?\.tables\s*\|\|\s*\[\]/);
  assert.match(profileConnect, /try\s*\{\s*(?:return\s+)?await\s+connectDynamicPanel/);
  assert.match(profileConnect, /showToast\([^)]*Connect failed/);
  assert.match(modal, /ProfileName.*profile(?:Input)?\.name|profile(?:Input)?\.name.*ProfileName/s);
  assert.match(connect, /existingProfile.*password|password.*existingProfile/s);
  assert.match(setType, /if\s*\(dynamicPanels\[side\]\)\s*\{[\s\S]*?renderConnectionLedger\(side\)[\s\S]*?return;/);
});

test('Task 8 accessible workbench interaction contracts are present', () => {
  const html = readHtml();
  const template = html.match(/function\s+panelTemplateHTML\s*\(id\)\s*\{[\s\S]*?\n\}/)?.[0] || '';

  for (const name of ['openAppDialog', 'closeAppDialog', 'trapDialogFocus', 'enhancePaneAccessibility', 'resizeByKeyboard']) {
    assert.match(html, new RegExp(`function\\s+${name}\\s*\\(`));
  }
  for (const id of ['connModal', 'inspectorModal', 'decompressToolModal', 'compareToolModal', 'shortcutsModal', 'savedQModal', 'workspaceImportDialog', 'chartModal']) {
    assert.match(html, new RegExp(`id=["']${id}["'][^>]*role=["']dialog["'][^>]*aria-modal=["']true["'][^>]*aria-labelledby=["']`, 'i'));
  }
  assert.match(html, /role=["']tablist["']/i);
  assert.match(html, /role=["']tab["'][\s\S]*?aria-selected[\s\S]*?aria-controls/i);
  assert.match(html, /role=["']tabpanel["'][\s\S]*?aria-labelledby/i);
  assert.match(html, /role=["']tree["']/i);
  assert.match(html, /aria-expanded=/i);
  assert.match(html, /aria-label=["'](?:Table|Result) actions/i);
  assert.match(template, /aria-label=["'](?:Table|Result) actions/i);
  for (const selector of ['.panel-divider', '.sidebar-resize', '.editor-divider']) {
    assert.match(html, new RegExp(`${selector.replace('.', '\\.')}`));
  }
  assert.match(html, /role=["']separator["'][\s\S]*?aria-valuenow[\s\S]*?resizeByKeyboard/i);
  for (const query of ['@media (max-width: 1199px)', '@media (max-width: 799px)', '@media (prefers-reduced-motion: reduce)']) {
    assert.match(html, new RegExp(query.replace(/[()]/g, '\\$&')));
  }
  assert.match(html, /:focus-visible[\s\S]*?(?:button|input|select|\[role=["']menuitem)/i);
  assert.match(html, /\.sr-only\s*\{/);
});

test('Task 8 Fix Round 1 keeps browser actions data-safe and keyboard complete', () => {
  const html = readHtml();
  const browserStart = html.indexOf('function renderTableItems(');
  const browser = html.slice(browserStart, html.indexOf('// ── Search/filter', browserStart));
  const resizeStart = html.indexOf('function resizeByKeyboard(');
  const resize = html.slice(resizeStart, html.indexOf('function renderTabs(', resizeStart));
  const closeStart = html.indexOf('function closeTab(');
  const close = html.slice(closeStart, html.indexOf('function findCompatibleReopenSide', closeStart));
  const actionsStart = html.indexOf('function showResultActions(');
  const actions = html.slice(actionsStart, html.indexOf('function _quoteIdent', actionsStart));
  const addStart = html.indexOf('function addPanel(');
  const add = html.slice(addStart, html.indexOf('async function closePanel', addStart));

  assert.match(html, /function\s+browserActionFromElement\s*\(/);
  assert.match(html, /function\s+safeBrowserKeydown\s*\(/);
  assert.match(browser, /data-schema=.*escAttr/);
  assert.match(browser, /data-name=.*escAttr/);
  assert.doesNotMatch(browser, /onclick=["'][^"']*insert(?:Table|View|Proc)Query\([^)]*\$\{/);
  assert.match(browser, /role="treeitem"[^>]*tabindex="0"/);
  assert.match(browser, /column-item[^>]*role="treeitem"[^>]*tabindex="0"/);
  assert.match(add, /dynamic-divider/);
  assert.match(add, /setAttribute\('role', 'separator'\)/);
  assert.match(add, /aria-orientation.*vertical/);
  assert.match(resize, /dynamic-divider/);
  assert.match(resize, /savePanelLayout\(\)/);
  assert.match(close, /replacement.*focus|focus\(\)/);
  assert.match(actions, /lastIndex.*columns|findLastIndex/);
  assert.match(html, /ArrowDown.*ArrowUp.*Home.*End/s);
  assert.match(html, /const invoker = _contextInvoker[\s\S]*?invoker\.focus/);
  assert.match(actions, /insertProcQuery/);
});

test('browser identifier attribute escaping neutralizes hostile names', () => {
  const html = readHtml();
  const helper = html.match(/function esc\(s\)\s*\{[\s\S]*?\}\s*function escAttr\(s\)\s*\{[\s\S]*?\}/)?.[0] || '';
  const escAttr = Function(`${helper}; return escAttr;`)();
  for (const hostile of ["x');alert(1);//", '"/><img src=x>', 'schema\\name']) {
    const value = escAttr(hostile);
    assert.doesNotMatch(value, /[<>"']/);
  }
});

test('Task 8 Fix Round 2 keeps fixed separator values synchronized and bounded', () => {
  const html = readHtml();
  const sidebar = html.slice(html.indexOf('function initSidebarResizer('), html.indexOf('// ── Sidebar keyboard navigation', html.indexOf('function initSidebarResizer(')));
  const panel = html.slice(html.indexOf('function initPanelSplitter('), html.indexOf('// ── Editor / results splitter', html.indexOf('function initPanelSplitter(')));
  const editor = html.slice(html.indexOf('function initEditorSplitter('), html.indexOf('// ── Connection health probes', html.indexOf('function initEditorSplitter(')));
  const keyboard = html.slice(html.indexOf('function resizeByKeyboard('), html.indexOf('function renderTabs(', html.indexOf('function resizeByKeyboard(')));

  for (const source of [sidebar, panel, editor]) {
    assert.match(source, /aria-valuenow/);
    assert.match(source, /setAttribute\('aria-valuenow'/);
  }
  assert.match(sidebar, /dblclick[\s\S]*?aria-valuenow/);
  assert.match(panel, /onDoubleClick[\s\S]*?aria-valuenow/);
  assert.match(editor, /onDoubleClick[\s\S]*?aria-valuenow/);
  assert.match(keyboard, /getAttribute\('aria-valuemin'\)/);
  assert.match(keyboard, /getAttribute\('aria-valuemax'\)/);
  assert.match(keyboard, /Math\.min\(max/);
});

test('Task 8 Fix Round 3 clamps fixed splitter restore and pointer bounds to ARIA limits', () => {
  const html = readHtml();
  const availability = html.slice(html.indexOf('function syncPanelDividerAvailability('), html.indexOf('function initPanelSplitter(', html.indexOf('function syncPanelDividerAvailability(')));
  const panel = html.slice(html.indexOf('function initPanelSplitter('), html.indexOf('// ── Editor / results splitter', html.indexOf('function initPanelSplitter(')));
  const editor = html.slice(html.indexOf('function initEditorSplitter('), html.indexOf('// ── Connection health probes', html.indexOf('function initEditorSplitter(')));

  assert.match(availability, /Math\.max\(0\.2, Math\.min\(0\.8, Number\.isFinite\(saved\) \? saved/);
  assert.match(panel, /Math\.max\(PANEL_MIN_PX, totalWidth \* 0\.2\)/);
  assert.match(panel, /Math\.min\(totalWidth - PANEL_MIN_PX, totalWidth \* 0\.8\)/);
  assert.match(panel, /localStorage\.setItem\('panelRatio'/);
  assert.match(editor, /getAttribute\('aria-valuemin'\)/);
  assert.match(editor, /getAttribute\('aria-valuemax'\)/);
  assert.match(editor, /Math\.max\(min, Math\.min\(max, saved\)\)/);
  assert.match(editor, /localStorage\.setItem\(`\$\{EDITOR_HEIGHT_KEY\}:\$\{side\}`/);
});

test('Task 8 Fix Round 4 disables fixed splitting when responsive width is impossible', () => {
  const html = readHtml();
  const panel = html.slice(html.indexOf('function syncPanelDividerAvailability('), html.indexOf('// ── Editor / results splitter', html.indexOf('function syncPanelDividerAvailability(')));
  const keyboard = html.slice(html.indexOf('function resizeByKeyboard('), html.indexOf('function renderTabs(', html.indexOf('function resizeByKeyboard(')));

  assert.match(html, /function\s+syncPanelDividerAvailability\s*\(/);
  assert.match(panel, /2 \* PANEL_MIN_PX/);
  assert.match(panel, /aria-disabled/);
  assert.match(panel, /msPanel\.style\.flex = ''/);
  assert.match(panel, /pgPanel\.style\.flex = ''/);
  assert.match(panel, /window\.addEventListener\('resize'/);
  assert.match(panel, /setTimeout/);
  assert.match(panel, /Math\.max\(0\.2, Math\.min\(0\.8/);
  assert.match(keyboard, /aria-disabled.*true/);
  assert.match(panel, /onMouseDown[\s\S]*?aria-disabled/);
});

test('Final Fix B keeps a dynamic pane alive until an in-flight query settles', () => {
  const html = readHtml();
  const execution = html.slice(html.indexOf('async function executeSide('), html.indexOf('function executeMs()', html.indexOf('async function executeSide(')));
  const close = html.slice(html.indexOf('async function closePanel('), html.indexOf('// └── NEW FEATURES', html.indexOf('async function closePanel(')));

  assert.match(execution, /runState\[side\]\.inFlight\s*=\s*true/);
  assert.match(execution, /runState\[side\]\.inFlight\s*=\s*true;[\s\S]*?await\s+defaultQueryForActive\(side\)/);
  assert.match(execution, /finally\s*\{[\s\S]*?runState\[side\]\.inFlight\s*=\s*false/);
  assert.match(close, /runState\[id\]\?\.inFlight/);
  assert.match(close, /Cancel.*wait.*close|query is running/i);
  assert.match(close, /panel\.closing\s*=\s*true/);
});

test('Final Fix B reviews every visible target in an escaped application dialog', () => {
  const html = readHtml();
  const executionStart = html.indexOf('async function executeVisible()');
  const execution = html.slice(executionStart, html.indexOf('async function runVisibleTargets(', executionStart));
  const review = html.slice(html.indexOf('function openVisibleDestructiveReview('), html.indexOf('async function runVisibleTargets(', html.indexOf('function openVisibleDestructiveReview(')));

  assert.match(html, /id=["']visibleDestructiveReview["'][^>]*role=["']dialog["'][^>]*aria-modal=["']true["']/i);
  assert.match(html, /id=["']visibleDestructiveReviewTargets["']/i);
  assert.match(html, /Cancel[\s\S]*Run all/i);
  assert.doesNotMatch(execution, /confirm\(/);
  assert.match(execution, /openVisibleDestructiveReview\(targets/);
  for (const field of ['comparePaneLabel', 'srvLabel', 'profile', 'danger', 'sqlPreview', 'esc\\(']) {
    assert.match(review, new RegExp(field));
  }
  assert.match(review, /state\[side\]\?\.db/);
  assert.match(review, /openAppDialog\('visibleDestructiveReview'/);
  assert.match(html, /function\s+runVisibleDestructiveReview\s*\(/);
});

test('Final Fix B makes dynamic database failures pane-local and recoverable', () => {
  const html = readHtml();
  const load = html.slice(html.indexOf('async function loadDatabasesFor('), html.indexOf('async function closePanel(', html.indexOf('async function loadDatabasesFor(')));

  assert.match(html, /function\s+renderDynamicDatabaseError\s*\(/);
  assert.match(load, /renderDynamicDatabaseError\(side, e\)/);
  assert.match(load, /databaseError\s*=\s*null/);
  assert.match(html, /function\s+retryDynamicDatabases\s*\(/);
  assert.match(html, /function\s+copyDynamicDatabaseError\s*\(/);
  assert.match(html, /if\s*\(!navigator\.clipboard\?\.writeText\)\s*return\s+showToast/);
  assert.match(html, /Retry[\s\S]*Edit connection[\s\S]*Copy details/i);
  assert.match(html, /textContent\s*=\s*String\(error/);
});

test('Final Fix B Fix 1 invalidates stale dynamic database-list continuations', () => {
  const html = readHtml();
  const load = html.slice(html.indexOf('async function loadDatabasesFor('), html.indexOf('async function closePanel(', html.indexOf('async function loadDatabasesFor(')));
  const modal = html.slice(html.indexOf('async function openDynamicConnModal('), html.indexOf('async function connectDynamicProfile(', html.indexOf('async function openDynamicConnModal(')));
  const close = html.slice(html.indexOf('async function closePanel('), html.indexOf('// ── NEW FEATURES', html.indexOf('async function closePanel(')));

  assert.match(html, /function\s+beginPaneLoad\s*\(/);
  assert.match(html, /function\s+isPaneLoadCurrent\s*\(/);
  assert.match(load, /const\s+generation\s*=\s*beginPaneLoad\(side\)/);
  assert.match(load, /await\s+api[\s\S]*?if\s*\(!isPaneLoadCurrent\(side, generation\)\)\s*return\s+false/);
  assert.match(load, /catch[\s\S]*?if\s*\(!isPaneLoadCurrent\(side, generation\)\)\s*return\s+false/);
  assert.match(modal, /invalidatePaneLoads\(side\)/);
  assert.match(close, /invalidatePaneLoads\(id\)[\s\S]*?await\s+api/);
});

test('Final Fix B Fix 1 ignores stale table-list results for every pane', () => {
  const html = readHtml();
  const start = html.indexOf('async function onDbChange(');
  const change = html.slice(start, html.indexOf('async function onMsDbChange(', start));

  assert.match(change, /const\s+generation\s*=\s*beginPaneLoad\(side\)/);
  assert.match(change, /await\s+loadObjectLists\(side, db\)[\s\S]*?if\s*\(!isPaneLoadCurrent\(side, generation\)\)\s*return/);
  assert.match(change, /catch[\s\S]*?if\s*\(!isPaneLoadCurrent\(side, generation\)\)\s*return/);
  assert.doesNotMatch(change, /dynamicPanels\[side\][\s\S]*?isPaneLoadCurrent/);
});

test('Final Fix B Fix 1 routes destructive-review Escape through cancellation cleanup', () => {
  const html = readHtml();
  const start = html.indexOf('function trapDialogFocus(');
  const trap = html.slice(start, html.indexOf('document.addEventListener', start));

  assert.match(trap, /event\.key\s*===\s*'Escape'[\s\S]*?dialog\.id\s*===\s*'visibleDestructiveReview'[\s\S]*?cancelVisibleDestructiveReview\(\)/);
});

test('Final Fix B Fix 1 releases preparation inFlight before destructive confirmation', () => {
  const html = readHtml();
  const start = html.indexOf('async function executeSide(');
  const execution = html.slice(start, html.indexOf('function executeMs()', start));
  const preparationEnd = execution.indexOf('const danger = detectDestructive(query)');
  const preparation = execution.slice(0, preparationEnd);

  assert.match(preparation, /try\s*\{[\s\S]*?await\s+defaultQueryForActive\(side\)[\s\S]*?\}\s*finally\s*\{[\s\S]*?inFlight\s*=\s*false/);
  assert.doesNotMatch(preparation, /catch\s*\(error\)[\s\S]*?throw error/);
  assert.match(execution.slice(preparationEnd), /confirm\(/);
});

test('Final Fix B Fix 2 invalidates loads before every dynamic connection identity change', () => {
  const html = readHtml();
  const engineStart = html.indexOf('async function changeDynamicEngine(');
  const engine = html.slice(engineStart, html.indexOf('async function openDynamicConnModal(', engineStart));
  const profileStart = html.indexOf('async function connectDynamicProfile(');
  const profile = html.slice(profileStart, html.indexOf('async function connectDynamicPanel(', profileStart));
  const connectStart = html.indexOf('async function connectDynamicPanel(');
  const connect = html.slice(connectStart, html.indexOf('function _panelExtraKeys(', connectStart));

  assert.match(engine, /invalidatePaneLoads\(side\)[\s\S]*?await\s+api/);
  assert.match(profile, /invalidatePaneLoads\(side\)[\s\S]*?if\s*\(!profile\)/);
  assert.match(connect, /invalidatePaneLoads\(side\)[\s\S]*?await\s+api\([^)]*\/connect/);
});

test('Final Fix B Fix 3 serializes connection identity operations per pane', () => {
  const html = readHtml();

  assert.match(html, /const\s+paneIdentityOperations\s*=\s*\{\}/);
  assert.match(html, /function\s+beginPaneIdentityOperation\s*\(/);
  assert.match(html, /function\s+queuePaneIdentityOperation\s*\(/);
  assert.match(html, /function\s+isPaneIdentityCurrent\s*\(/);
  assert.match(html, /control\.tail[\s\S]*?\.then\(/);
});

test('Final Fix B Fix 3 captures connection input and validates ownership after awaits', () => {
  const html = readHtml();
  const engineStart = html.indexOf('async function changeDynamicEngine(');
  const engine = html.slice(engineStart, html.indexOf('async function openDynamicConnModal(', engineStart));
  const profileStart = html.indexOf('async function connectDynamicProfile(');
  const profile = html.slice(profileStart, html.indexOf('async function connectDynamicPanel(', profileStart));
  const connectStart = html.indexOf('async function connectDynamicPanel(');
  const connect = html.slice(connectStart, html.indexOf('function _panelExtraKeys(', connectStart));

  assert.match(engine, /beginPaneIdentityOperation\(side\)[\s\S]*?queuePaneIdentityOperation/);
  assert.match(engine, /await\s+api[\s\S]*?if\s*\(!isPaneIdentityCurrent\(side, operation\)\)\s*return\s+false/);
  assert.match(profile, /const\s+profileInput\s*=\s*\{\s*\.\.\.profile\s*\}/);
  assert.match(profile, /if\s*\(!profile\)[\s\S]*?queuePaneIdentityOperation/);
  const queueAt = connect.indexOf('queuePaneIdentityOperation');
  assert.ok(queueAt > connect.indexOf('const source ='), 'connection input is captured before queueing');
  assert.ok(queueAt > connect.indexOf('const saveProfile ='), 'save-profile choice is captured before queueing');
  assert.match(connect, /await\s+api\([^)]*\/connect[\s\S]*?if\s*\(!isPaneIdentityCurrent\(side, operation\)\)\s*return\s+false/);
  assert.match(connect, /await\s+loadDatabasesFor\(side\)[\s\S]*?if\s*\(!isPaneIdentityCurrent\(side, operation\)\)\s*return\s+false/);
});

test('Final Fix B Fix 3 makes pane close the final queued identity operation', () => {
  const html = readHtml();
  const start = html.indexOf('async function closePanel(');
  const close = html.slice(start, html.indexOf('// ── NEW FEATURES', start));

  assert.match(close, /invalidatePaneIdentityOperations\(id\)/);
  assert.match(close, /await\s+waitForPaneIdentityOperations\(id\)[\s\S]*?await\s+api\([^)]*\/disconnect/);
  assert.match(close, /await\s+api[\s\S]*?dynamicPanels\[id\]\s*!==\s*panel[\s\S]*?return/);
});

test('Final Fix B Fix 4 makes dynamic modal setup queued and newest-owned', () => {
  const html = readHtml();
  const modalStart = html.indexOf('async function openConnModal(');
  const modal = html.slice(modalStart, html.indexOf('function closeConnModal(', modalStart));
  const dynamicStart = html.indexOf('async function openDynamicConnModal(');
  const dynamic = html.slice(dynamicStart, html.indexOf('async function connectDynamicProfile(', dynamicStart));

  assert.match(html, /let\s+connModalOwner\s*=\s*null/);
  assert.match(modal, /modalOwner\s*=\s*null/);
  assert.match(modal, /beginConnModalRequest\(modalOwner\)/);
  assert.match(modal, /await\s+api\('\/api\/status'\)[\s\S]*?isConnModalRequestCurrent\(requestGeneration, panel, modalOwner\)/);
  assert.match(dynamic, /const\s+engine\s*=\s*panel\.engine/);
  assert.match(dynamic, /const\s+profileInput\s*=\s*profile\s*\?\s*\{\s*\.\.\.profile\s*\}\s*:\s*null/);
  assert.match(dynamic, /beginPaneIdentityOperation\(side\)[\s\S]*?queuePaneIdentityOperation/);
  assert.match(dynamic, /await\s+openConnModal\([^;]*modalRequest\)[\s\S]*?if\s*\(!isPaneIdentityCurrent\(side, operation\)/);
  assert.match(dynamic, /isConnModalRequestOwnerCurrent\(modalRequest, operation\)[\s\S]*?closeConnModal\(\)/);
  assert.match(dynamic, /isPaneIdentityCurrent[\s\S]*?connModalTitle/);
});

test('Final Fix B Fix 5 versions fixed and dynamic connection modal requests', () => {
  const html = readHtml();
  const modalStart = html.indexOf('async function openConnModal(');
  const modal = html.slice(modalStart, html.indexOf('async function saveConn(', modalStart));
  const dynamicStart = html.indexOf('async function openDynamicConnModal(');
  const dynamic = html.slice(dynamicStart, html.indexOf('async function connectDynamicProfile(', dynamicStart));
  const dialogStart = html.indexOf('function trapDialogFocus(');
  const dialog = html.slice(dialogStart, html.indexOf('document.addEventListener', dialogStart));

  assert.match(html, /let\s+connModalRequestGeneration\s*=\s*0/);
  assert.match(html, /function\s+beginConnModalRequest\([^)]*\)[\s\S]*?\+\+connModalRequestGeneration/);
  assert.match(html, /function\s+isConnModalRequestOwnerCurrent\([^)]*\)[\s\S]*?requestGeneration\s*===\s*connModalRequestGeneration/);
  assert.match(modal, /modalRequest\s*=\s*null[\s\S]*?modalRequest\s*\?\?\s*beginConnModalRequest\(modalOwner\)/);
  assert.match(modal, /await\s+api\('\/api\/status'\)[\s\S]*?if\s*\(!isConnModalRequestCurrent\(requestGeneration, panel, modalOwner\)\)\s*return\s+false/);
  assert.match(modal, /function\s+closeConnModal\(\)[\s\S]*?invalidateConnModalRequest\(\)[\s\S]*?closeAppDialog\('connModal'\)/);
  assert.match(dialog, /dialog\.id\s*===\s*'connModal'[\s\S]*?closeConnModal\(\)/);
  assert.match(dynamic, /const\s+modalRequest\s*=\s*beginConnModalRequest\(operation\)[\s\S]*?queuePaneIdentityOperation/);
  assert.match(dynamic, /isConnModalRequestCurrent\(modalRequest, side, operation\)[\s\S]*?await\s+openConnModal\([^;]*modalRequest\)/);
  assert.match(dynamic, /isConnModalRequestOwnerCurrent\(modalRequest, operation\)[\s\S]*?closeConnModal\(\)/);
});

test('connection submission only closes or writes errors to its captured modal owner', () => {
  const html = readHtml();
  const start = html.indexOf('async function connectDynamicPanel(');
  const connect = html.slice(start, html.indexOf('function _panelExtraKeys(', start));

  assert.match(connect, /submittedFromModal[\s\S]*?beginPaneIdentityOperation\(side\)/);
  assert.match(connect, /modalRequest[\s\S]*?beginConnModalRequest\(operation\)/);
  assert.match(connect, /ownsSubmittedModal[\s\S]*?isConnModalRequestCurrent\(modalRequest, side, operation\)/);
  assert.match(connect, /await\s+api\([^;]+\/connect[\s\S]*?ownsSubmittedModal\(\)[\s\S]*?closeConnModal\(\)/);
  assert.match(connect, /catch\s*\(error\)[\s\S]*?ownsSubmittedModal\(\)[\s\S]*?connError/);
  assert.doesNotMatch(connect, /closeModalOnSuccess/);
});

test('fixed connection submission captures modal context across its connect await', () => {
  const html = readHtml();
  const start = html.indexOf('async function saveConn()');
  const save = html.slice(start, html.indexOf('function resultsToCSV', start));
  const openStart = html.indexOf('async function openConnModal(');
  const open = html.slice(openStart, start);

  assert.match(open, /connSaveBtn[\s\S]*?disabled\s*=\s*false[\s\S]*?textContent\s*=\s*'Connect'/);
  assert.match(save, /submittedSide\s*=\s*connModalSide/);
  assert.match(save, /submittedPanel\s*=\s*connModalPanel\s*\|\|\s*_panelForSlot\(submittedSide\)/);
  assert.match(save, /fixedModalRequest\s*=\s*beginConnModalRequest\(null\)/);
  assert.match(save, /ownsFixedSubmission[\s\S]*?isConnModalRequestCurrent\(fixedModalRequest, submittedPanel, null\)/);
  assert.match(save, /await\s+api\([^;]+\);[\s\S]*?if\s*\(!ownsFixedSubmission\(\)\)[\s\S]*?return\s+false/);
  assert.doesNotMatch(save, /connCache\[connModalSide\]/);
  assert.match(save, /catch\s*\([^)]*\)[\s\S]*?ownsFixedSubmission\(\)[\s\S]*?errEl/);
});

test('re-rendering results refreshes statement blocks without detaching them', () => {
  const html = readHtml();
  const all = html.slice(html.indexOf('function rerenderAllResults(side)'), html.indexOf('function _looksLikeTSV('));
  const render = html.slice(html.indexOf('function renderResults(containerId'), html.indexOf('function fmtCell('));

  // Re-rendering the outer container replaces its innerHTML and detaches the
  // per-statement blocks, so refreshing those must not follow it.
  assert.match(all, /const stmtKeys = keys\.filter\(k => k !== mainId\)/);
  assert.match(all, /\(stmtKeys\.length \? stmtKeys : keys\)\.forEach/);
  // Defence in depth: never dereference a container that has been replaced.
  assert.match(render, /if \(!el\) \{ delete virtState\[containerId\]; return; \}/);
  assert.match(render, /if \(!el\)[\s\S]*?el\.removeEventListener/);
});

test('comparison snapshots are bounded so a long session cannot grow forever', () => {
  const html = readHtml();
  const capture = html.slice(html.indexOf('function captureResultSnapshot('), html.indexOf('// ── Query Tabs'));

  assert.match(html, /const SNAPSHOT_LIMIT = \d+/);
  assert.match(capture, /compareSnapshots\.length > SNAPSHOT_LIMIT/);
  assert.match(capture, /compareSnapshots\.splice\(0, compareSnapshots\.length - SNAPSHOT_LIMIT\)/);
  // Dropping ids must stay safe for anything still pointing at them.
  const resolve = html.slice(html.indexOf('function resolveSource(slot)'), html.indexOf('function _cmpSideLabel('));
  assert.match(resolve, /sn \? \{[\s\S]*?\} : null/);
});

test('the snippets popover closes from one shared listener, not one per open', () => {
  const html = readHtml();
  const toggle = html.slice(html.indexOf('function toggleSnippets(side, e)'), html.indexOf('// ── Paste as VALUES'));

  // The old per-open handler removed itself only if a click reached document,
  // which the toggle button's stopPropagation() prevented — so opens leaked.
  assert.doesNotMatch(toggle, /document\.addEventListener\('click', function handler/);
  assert.doesNotMatch(toggle, /removeEventListener/);
  assert.match(toggle, /document\.addEventListener\('click'[\s\S]*?snippets-popover\.open[\s\S]*?p\.contains\(e\.target\)/);
});

test('find-in-results is debounced and cancels pending work when cleared', () => {
  const html = readHtml();
  const clear = html.slice(html.indexOf('function clearGlobalFilter(side)'), html.indexOf('// ── Row counts'));

  assert.equal(count(html, /oninput="applyGlobalFilter\(/g), 0, 'no input filters undebounced');
  assert.equal(count(html, /oninput="scheduleGlobalFilter\(/g), 3, 'all three find inputs debounced');
  assert.match(html, /function scheduleGlobalFilter\(side, q\)[\s\S]*?clearTimeout\(_globalFilterTimer\[side\]\)[\s\S]*?setTimeout\(\(\) => applyGlobalFilter\(side, q\), \d+\)/);
  assert.match(clear, /clearTimeout\(_globalFilterTimer\[side\]\)[\s\S]*?applyGlobalFilter\(side, ''\)/);
});

test('the multi-pane Workspace view is gone and its controls go with it', () => {
  const html = readHtml();
  const header = html.match(/<header\b[\s\S]*?<\/header>/i)?.[0] || '';
  const selector = html.match(/<div class="mode-selector"[\s\S]*?<\/div>/i)?.[0] || '';

  for (const id of ['modeBothBtn', 'addPanelBtn', 'workspaceRunBtn', 'swapPanelsBtn', 'syncScrollBtn', 'workspaceBar', 'closeExtraPanesBtn']) {
    assert.equal(count(html, new RegExp(`id=["']${id}["']`, 'gi')), 0, `${id} is removed`);
  }
  assert.equal(count(selector, /<button/g), 2, 'exactly SQL Server and PostgreSQL remain');
  assert.doesNotMatch(header, />\s*Workspace\s*</);
  assert.doesNotMatch(html, /setMode\('both'\)"/);
});

test('code that survived the Workspace removal never dereferences a removed element', () => {
  const html = readHtml();
  const setMode = html.slice(html.indexOf('function setMode(mode)'), html.indexOf('function swapPanels()'));
  const syncScroll = html.slice(html.indexOf('function toggleSyncScroll()'), html.indexOf('function toggleSyncScroll()') + 400);

  // setMode ran on every boot and threw on the deleted modeBothBtn, which killed
  // the rest of DOMContentLoaded: no /api/status, no databases, no pollStatus.
  assert.doesNotMatch(setMode, /modeBothBtn/);
  assert.match(setMode, /\['modeMsBtn','modePgBtn'\]\.forEach/);
  assert.match(setMode, /const button = document\.getElementById\(id\);\s*\r?\n\s*if \(!button\) return;/);
  assert.match(syncScroll, /if \(!btn\) return;/);
  // Nothing may reference the removed id at all, in markup, script, or CSS.
  assert.equal(count(html, /modeBothBtn/g), 0);
});

test('the clients panel and its count are reachable from every view', () => {
  const html = readHtml();
  const poll = html.slice(html.indexOf('async function pollStatus()'), html.indexOf('function closeClientsPanel()'));
  const header = html.match(/<header\b[\s\S]*?<\/header>/i)?.[0] || '';
  const main = html.slice(html.indexOf('<main id="appMain"'), html.indexOf('id="pgPanel"'));

  // Both used to live inside pgPanel, so SQL Server view hid the online-client
  // count entirely and the panel could not be opened at all.
  assert.match(header, /id="headerPgClients"[^>]*onclick="toggleClientsPanel\(\)"/);
  assert.match(main, /id="clientsPanel"/, 'clients panel is a child of main, not pgPanel');
  assert.ok(html.indexOf('id="clientsPanel"') < html.indexOf('id="pgPanel"'), 'clients panel is outside pgPanel');
  assert.match(html, /<main id="appMain"[^>]*position:relative/);
  assert.match(poll, /const hdrEl = document\.getElementById\('headerPgClients'\)/);
  assert.match(poll, /hdrEl\.textContent = clientsText/);
});

test('a stored Workspace mode is coerced rather than honoured at boot', () => {
  const html = readHtml();
  const initStart = html.indexOf("window.addEventListener('DOMContentLoaded', async () => {");
  const init = html.slice(initStart, html.indexOf('// ── Table browser', initStart));

  assert.match(init, /storedMode\s*===\s*'ms'\s*\|\|\s*storedMode\s*===\s*'pg'\s*\?\s*storedMode\s*:\s*'ms'/);
  assert.doesNotMatch(init, /localStorage\.getItem\('lastMode'\)\s*\|\|\s*'both'/);
  assert.doesNotMatch(init, /panelsSwapped/);
});

test('stored panes are not silently reconnected now that they cannot be shown', () => {
  const html = readHtml();
  const restore = html.slice(html.indexOf('async function restorePanelLayout()'), html.indexOf('function dynamicProfile(side)'));

  // Restoring them would hold pooled connections for panes nobody can see or close.
  assert.doesNotMatch(restore, /connectDynamicPanel/);
  assert.doesNotMatch(restore, /addPanel\(/);
  assert.match(restore, /setActivePanel\(activePanelId\)/);
});

test('profiles are renamable by double-click, with the name kept unique', () => {
  const html = readHtml();
  const rename = html.slice(html.indexOf('function renameProfile(engine, oldName)'), html.indexOf('function deletePgProfile('));

  for (const engine of ['ms', 'pg']) {
    assert.match(html, new RegExp(`ondblclick="renameProfile\\('${engine}', this\\.dataset\\.profile\\)"`));
  }
  assert.match(html, /Double-click to rename · Right-click to delete/);
  assert.match(rename, /const name = input\.trim\(\)/);
  assert.match(rename, /if \(!name\)/);
  assert.match(rename, /PROFILE_NAME_MAX/);
  assert.match(rename, /p\.name\.toLowerCase\(\) === name\.toLowerCase\(\)/);
  // Rename carries the password and every other field; only `name` changes.
  assert.match(rename, /\{ \.\.\.p, name \}/);
  // Renaming a profile whose connect is still in flight must still adopt the new
  // name — the switch's own post-await guard declines to set the stale old one.
  assert.match(rename, /const switching = _profileSwitchInFlight === engine \+ ':' \+ oldName/);
  assert.match(rename, /activeMsProfile === oldName \|\| switching\)\) activeMsProfile = name/);
  assert.match(rename, /activePgProfile === oldName \|\| switching\)\) activePgProfile = name/);
  assert.match(rename, /panel\.profileName === oldName\) panel\.profileName = name/);
});

test('a double-click does not fire two connects or race the rename it triggers', () => {
  const html = readHtml();
  const ms = html.slice(html.indexOf('async function switchMsProfile(name)'), html.indexOf('function deleteMsProfile('));
  const pg = html.slice(html.indexOf('async function switchPgProfile(name)'), html.indexOf('function deletePgProfile('));

  assert.match(html, /let _profileSwitchInFlight = null/);
  for (const [engine, source] of [['ms', ms], ['pg', pg]]) {
    const active = engine === 'ms' ? 'activeMsProfile' : 'activePgProfile';
    const load = engine === 'ms' ? 'loadMsProfiles' : 'loadPgProfiles';
    assert.match(source, new RegExp(`if \\(${active} === name \\|\\| _profileSwitchInFlight === '${engine}:' \\+ name\\) return`));
    assert.match(source, new RegExp(`_profileSwitchInFlight = '${engine}:' \\+ name`));
    // A rename landing mid-connect must not resurrect the old name.
    assert.match(source, new RegExp(`if \\(${load}\\(\\)\\.some\\(p => p\\.name === name\\)\\) ${active} = name`));
    assert.match(source, /finally \{\s*_profileSwitchInFlight = null/);
  }
});

test('the clients panel is hidden by class, so visibility is never read from inline style', () => {
  const html = readHtml();
  const toggle = html.slice(html.indexOf('function toggleClientsPanel()'), html.indexOf('function renderClientsTable()'));

  assert.match(html, /\.clients-panel\s*\{[^}]*display:\s*none/);
  assert.match(html, /\.clients-panel\.visible\s*\{\s*display:\s*flex/);
  assert.match(toggle, /classList\.contains\(['"]visible['"]\)/);
  assert.doesNotMatch(toggle, /\.style\.display/);
});

test('the status poll skips renderClientsTable while the panel is closed', () => {
  const html = readHtml();
  const poll = html.slice(html.indexOf('async function pollStatus()'), html.indexOf('function toggleClientsPanel()'));
  const once = html.slice(html.indexOf('async function pollStatusOnce()'), html.indexOf('async function disconnectPg()'));

  // `clientsPanel.style.display` is only ever '' — the panel is hidden by a CSS
  // class — so an inline-style guard never blocks and the poll rebuilds a
  // multi-thousand-node table into a display:none panel every 5 seconds.
  for (const source of [poll, once]) {
    assert.doesNotMatch(source, /clientsPanel['"]\)\.style\.display/);
    assert.match(source, /clientsOpen\s*=\s*!!document\.getElementById\('clientsPanel'\)\?\.classList\.contains\('visible'\)/);
    assert.match(source, /if\s*\(clientsOpen\)\s*renderClientsTable\(\)/);
  }
});

test('the clients row list is fetched only while the panel is open', () => {
  const html = readHtml();
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  const poll = html.slice(html.indexOf('async function pollStatus()'), html.indexOf('function toggleClientsPanel()'));
  const toggle = html.slice(html.indexOf('function toggleClientsPanel()'), html.indexOf('function renderClientsTable()'));
  const status = server.slice(server.indexOf('const wantClientRows'), server.indexOf('const msPools = {}'));

  assert.match(poll, /api\('\/api\/status'\s*\+\s*\(clientsOpen\s*\?\s*'\?clients=full'\s*:\s*''\)\)/);
  assert.match(toggle, /classList\.add\('visible'\)[\s\S]*?pollStatusOnce\(\)/);
  // Every close path drops the rendered rows instead of parking them hidden.
  const close = html.slice(html.indexOf('function closeClientsPanel()'), html.indexOf('function toggleClientsPanel()'));
  assert.match(close, /clientsTable'\)\.innerHTML\s*=\s*''/);
  assert.equal(count(html, /classList\.remove\('visible', 'expanded'\)/g), 1, 'a single close path');
  assert.match(toggle, /if\s*\(isOpen\)\s*\{\s*closeClientsPanel\(\);/);
  assert.match(html, /async function disconnectPg\(\)[\s\S]*?closeClientsPanel\(\)/);
  assert.match(status, /req\.query\.clients\s*===\s*'full'/);
  // The count is always needed for the header; only the aggregate is opt-in.
  assert.match(status, /if\s*\(!wantClientRows\)[\s\S]*?SELECT count\(\*\)::int AS n FROM pg_stat_activity/);
  assert.match(status, /rows:\s*null/);
  assert.match(status, /else\s*\{[\s\S]*?json_agg[\s\S]*?rdnsLookup/);
});

test('Tab in the editor stays in the editor and cannot collapse the results pane', () => {
  const html = readHtml();

  // getSearchCursor comes from the searchcursor addon, which is not loaded. A
  // call in the Tab path threw, so the browser moved focus onto the editor
  // divider and the next End/ArrowDown resized the editor over the results.
  if (!/\/addon\/search\/searchcursor/.test(html)) {
    assert.doesNotMatch(html, /\.getSearchCursor\(/);
  }
  // Even at the 1200px keyboard max (persisted in localStorage), the editor
  // must shrink before the results pane drops below its 80px minimum.
  assert.match(html, /\.cm-editor-wrap \{\s*flex-shrink: 1;/);
  assert.match(html, /\.editor-area > \.results-area \{ min-height: 80px; \}/);
});

test('index.html loads the PostgreSQL transaction module after the admin module', () => {
  const html = readHtml();

  assert.ok(html.indexOf('/pg-tx-ui.js') > html.indexOf('/pg-admin-ui.js'));
  assert.ok(html.indexOf('/pg-admin-ui.js') > 0);
});

test('query runs send the tab transaction key and report the result back', () => {
  const html = readHtml();

  assert.match(html, /PgTx\.requestExtras\(side, runTabId\)/);
  assert.match(html, /PgTx\.applyResult\(side, runTabId, data\.tx\)/);
  assert.match(html, /PgTx\.applyError\(side, runTabId, e\)/);
});

test('tabs show the TX badge and the panel renders the transaction bar', () => {
  const html = readHtml();

  assert.match(html, /PgTx\.tabBadge\(side, t\.id\)/);
  assert.match(html, /PgTx\.renderBar\(side\)/);
});

test('closing a tab with an open transaction asks first; DB rebind skips it', () => {
  const html = readHtml();
  const closeTab = html.slice(html.indexOf('function closeTab(side, id)'), html.indexOf('function findCompatibleReopenSide'));

  assert.match(closeTab, /PgTx\.isOpen\(side, id\)/);
  assert.match(html, /!PgTx\.isOpen\(side, at\.id\)/);
});

test('pg-tx-ui.js releases the page on pagehide with a keepalive request', () => {
  const js = fs.readFileSync(path.join(root, 'public', 'pg-tx-ui.js'), 'utf8');

  assert.match(js, /pagehide/);
  assert.match(js, /keepalive:\s*true/);
  assert.match(js, /\/api\/tx\/release/);
});

test('results bar has a full-window toggle in static and dynamic panels', () => {
  const html = readHtml();

  for (const id of ['msFullBtn', 'pgFullBtn']) assert.match(html, new RegExp(`id="${id}"`));
  assert.match(html, /id="\$\{id\}FullBtn"/);
  assert.match(html, /id="\$\{id\}FullCloseBtn"/);
  assert.equal(count(html, /toggleResultsFullscreen\(/g) >= 4, true);
  assert.match(html, /side \+ 'FullBtn'/);
  for (const fn of ['openResultsFullscreen', 'closeResultsFullscreen', 'toggleResultsFullscreen']) {
    assert.match(html, new RegExp(`function ${fn}\\(`));
  }
  assert.match(html, /\.results-area\.results-fullscreen\s*\{/);
  assert.match(html, /prefers-reduced-motion: reduce\) \{ \.results-area\.results-fullscreen/);
});

test('query editor has a full-window toggle in static and dynamic panels', () => {
  const html = readHtml();

  for (const id of ['msEditorFullBtn', 'pgEditorFullBtn']) assert.match(html, new RegExp(`id="${id}"`));
  assert.match(html, /id="\$\{id\}EditorFullBtn"/);
  assert.match(html, /id="\$\{id\}EditorFullCloseBtn"/);
  assert.equal(count(html, /toggleEditorFullscreen\(/g) >= 4, true);
  assert.equal(count(html, /class="editor-fs-head"/g), 3);
  for (const fn of ['openEditorFullscreen', 'closeEditorFullscreen', 'toggleEditorFullscreen', 'renderEditorFsHead']) {
    assert.match(html, new RegExp(`function ${fn}\\(`));
  }
  assert.match(html, /\.editor-area\.editor-fullscreen\s*\{/);
  assert.match(html, /prefers-reduced-motion: reduce\) \{ \.editor-area\.editor-fullscreen/);
  // state is declared before renderConnectionLedger can run during init
  assert.ok(html.indexOf('let _editorFs = null') < html.indexOf('function renderConnectionLedger('));
});

test('a height set in full-window editor mode never overwrites the saved split', () => {
  const html = readHtml();

  assert.match(html, /function _saveEditorHeight\(side, height\)/);
  assert.equal(count(html, /localStorage\.setItem\(`\$\{EDITOR_HEIGHT_KEY\}:\$\{side\}`, String\((?:wrap\.offsetHeight|value|height)\)\)/g), 1);
  // the splitter drag and the keyboard resize both go through it (the definition is the third match)
  assert.equal(count(html, /(?<!function )_saveEditorHeight\(side,/g), 2);
});

test('CodeMirror binds the suggestion-closing key as Esc, the name CodeMirror 5 uses', () => {
  const html = readHtml();

  assert.equal(count(html, /'Esc': \(cm\) => \{ if \(AC\.isOpen\(\)\)/g), 2);
  assert.doesNotMatch(html, /'Escape': \(cm\) => \{ if \(AC\.isOpen\(\)\)/);
});

test('result table header stays frozen: no later rule turns th back to position:relative', () => {
  const html = readHtml();

  assert.doesNotMatch(html, /table\.result-table th\s*\{[^}]*position:\s*relative/);
  assert.match(html, /table\.result-table th\s*\{\s*position:\s*sticky;\s*top:\s*0/);
  assert.match(html, /\.stmt-body\s*\{\s*max-height:\s*min\(50vh,[^}]*100cqh/);
});

test('SQL autocomplete keeps one engine-aware keyword/function list with the common terms', () => {
  const html = readHtml().replace(/\r\n/g, '\n');
  const vm = require('node:vm');

  assert.equal(count(html, /const SQL_KEYWORDS\s*=/g), 1);
  assert.equal(count(html, /const SQL_FUNCTIONS\s*=/g), 1);
  assert.match(html, /\.ac-fn\s*\{/);
  assert.match(html, /item\.type === 'fn' \? 'FN'/);

  const startAt = html.indexOf('const SQL_KEYWORDS');
  const endAt = html.indexOf('function sqlTermMatches');
  const fnEnd = html.indexOf('\n}\n', endAt) + 3;
  assert.ok(startAt > 0 && endAt > startAt);
  const ctx = vm.createContext({});
  vm.runInContext(html.slice(startAt, fnEnd).replace(/^const /gm, 'var ') + '\nthis.sqlTermsFor = sqlTermsFor; this.sqlTermMatches = sqlTermMatches;', ctx);
  const labels = (engine) => new Set(ctx.sqlTermsFor(engine).map(t => t.label.toLowerCase()));
  const ms = labels('ms'), pg = labels('pg');

  for (const k of ['select', 'group by', 'left outer join', 'union all', 'case', 'row_number', 'string_agg']) {
    assert.ok(ms.has(k) && pg.has(k), `${k} offered to both engines`);
  }
  for (const k of ['dateadd', 'datediff', 'eomonth', 'charindex', 'isnull', 'iif', 'string_split', 'openjson', 'json_value', 'try_cast', 'newid', 'cross apply', 'go', 'top']) {
    assert.ok(ms.has(k), `${k} offered to SQL Server`);
    assert.ok(!pg.has(k), `${k} not offered to PostgreSQL`);
  }
  for (const k of ['ilike', 'unnest', 'generate_series', 'date_trunc', 'returning', 'on conflict', 'lateral', 'jsonb_build_object', 'to_char', 'gen_random_uuid', 'savepoint', 'limit']) {
    assert.ok(pg.has(k), `${k} offered to PostgreSQL`);
    assert.ok(!ms.has(k), `${k} not offered to SQL Server`);
  }
  assert.ok(!ms.has('group_concat') && !pg.has('group_concat'), 'MySQL-only GROUP_CONCAT is gone');

  const dup = ctx.sqlTermsFor('pg').map(t => t.label.toLowerCase());
  assert.equal(new Set(dup).size, dup.length, 'no duplicate terms');
  assert.equal(ctx.sqlTermMatches('ms', 'select', 8)[0].label, 'SELECT', 'exact match ranks first');
  assert.equal(ctx.sqlTermMatches('ms', 'd', 8).length, 8, 'results are capped');
  assert.ok(ctx.sqlTermMatches('ms', 'dateadd', 8)[0].fn, 'functions are flagged for the FN badge');
});

test('table and database action menus expose the generated-SQL actions for every pane', () => {
  const html = readHtml();
  const pgAdmin = fs.readFileSync(path.join(root, 'public', 'pg-admin-ui.js'), 'utf8');

  for (const label of ['Count rows', 'Script columns', 'Script DROP TABLE', 'Script TRUNCATE TABLE', 'Copy database name', 'Refresh databases', 'List tables']) {
    assert.ok(html.includes(`label: '${label}'`), `${label} menu entry`);
  }
  assert.match(html, /label: `Copy \$\{kind\} name`/, 'unqualified table/view name copy');
  for (const fn of ['relationMenuItems', 'msTableDangerItems', 'showDatabaseActions', 'refreshDatabases', 'listTablesSql', 'openScriptTab']) {
    assert.match(html, new RegExp(`function ${fn}\\(`), `${fn} exists`);
  }
  // Database menu button beside every picker: static panels and the dynamic pane template.
  assert.match(html, /id="msDbMenuBtn"[^>]*showDatabaseActions\(event,'ms'\)/);
  assert.match(html, /id="pgDbMenuBtn"[^>]*showDatabaseActions\(event,'pg'\)/);
  assert.match(html, /id="\$\{id\}DbMenuBtn"[^>]*showDatabaseActions\(event,'\$\{id\}'\)/);
  // Destructive scripts are marked danger and sit after a separator; the SQL is scripted, never run.
  assert.match(html, /label: 'Script DROP TABLE', danger: true/);
  assert.match(html, /\{ sep: true \}, \.\.\.danger/);
  assert.match(pgAdmin, /label: 'Script TRUNCATE TABLE', danger: true/);
  assert.match(html, /\.cell-ctx-menu \[role="menuitem"\]\.danger:hover/);
});

test('result grid formats temporal cells by column type without touching raw values', () => {
  const html = readHtml();
  const cell = html.slice(html.indexOf('function fmtCell('), html.indexOf('function valEq('));

  assert.match(cell, /function fmtCell\(v, kind, tm\)/);
  assert.match(cell, /function temporalDisplay\(v, kind, tm\)/);
  assert.match(cell, /SQLConnectUX\.formatTemporalValue/);
  assert.match(cell, /title="\$\{escAttr\(t\.title\)\}"/, 'tooltip carries the raw value and region');
  assert.doesNotMatch(html, /fmtUtcToGmt8|\+08`/, 'no hard-coded GMT+8 conversion');
  // the per-result metadata is stored for the grid and passed to every cell
  assert.match(html, /viewState\[subId\]\._temporal = r\.temporal \|\| null;/);
  assert.equal(count(html, /fmtCell\(row\[c\], kinds\[ci\], tm\)/g), 2, 'plain and virtualized rows');
  // sort and export read row values, never the formatted text
  const exportFn = html.slice(html.indexOf('function resultsToCSV('), html.indexOf('function resultsToCSV(') + 1500);
  assert.doesNotMatch(exportFn, /fmtCell|temporalDisplay/);
});

test('SQL Server Admin is wired into the Tools menu, the sidebar menu and the Docker image', () => {
  const html = readHtml();
  const ui = fs.readFileSync(path.join(root, 'public', 'mssql-admin-ui.js'), 'utf8');
  const docker = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');

  assert.match(html, /onclick="MsAdmin\.open\(\)">(?:<svg\b[^>]*aria-hidden="true"><use\b[^>]*\/><\/svg>)?SQL Server Admin</);
  assert.ok(html.indexOf('/mssql-admin-ui.js') > html.indexOf('/pg-admin-ui.js'), 'loads after the stylesheet owner');
  assert.match(html, /window\.MsAdmin\) items\.push\(\.\.\.MsAdmin\.objectMenuItems\(side, kind, schema, name\)\)/);
  assert.match(docker, /COPY server\.js pg-admin\.js mssql-admin\.js /);

  assert.match(ui, /window\.MsAdmin = \{ open, close, objectMenuItems \}/);
  assert.match(ui, /srvApi\(side \|\| msa\.side\) \+ '\/sqlserver-admin'/);
  for (const tab of ['dashboard', 'databases', 'sessions', 'queries', 'waits', 'indexes', 'missing', 'backups', 'jobs']) {
    assert.match(ui, new RegExp(`VIEWS\\.${tab} = \\{`), `${tab} view`);
  }
  // Destructive changes confirm first and never run from a scripted entry.
  assert.match(ui, /confirmText: `Kill session/);
  assert.match(ui, /function script\(sql, title\)/);
  // The PostgreSQL window exposes the shared stylesheet the SQL Server window reuses.
  const pg = fs.readFileSync(path.join(root, 'public', 'pg-admin-ui.js'), 'utf8');
  assert.match(pg, /window\.PgAdmin = \{ open, close, objectMenuItems, ensureStyles \}/);
  assert.match(pg, /\['queries', 'Queries', 'gauge']/);
});

// ── Icon system (Task 2): every main-window icon comes from public/icons.js ──
test('icons.js loads first in body', () => {
  const html = readHtml();
  const body = html.indexOf('<body');
  const script = html.indexOf('<script src="/icons.js">');
  const header = html.indexOf('<header');

  assert.ok(body >= 0 && header > body, 'body and header exist');
  assert.ok(script > body && script < header, 'icons.js is the first thing in <body>, before any markup that uses #i- symbols');
});

test('no inline hand-drawn 16-grid SVGs remain', () => {
  assert.equal(count(readHtml(), /viewBox="0 0 16 16"/g), 0);
});

test('no data-URI menu icons remain', () => {
  assert.doesNotMatch(readHtml(), /\[data-ico="[^"]+"\]\s*\{\s*--ico/);
});

test('buttons and menus use no glyph icons', () => {
  const html = readHtml();

  assert.doesNotMatch(html, />\s*(✕|×|⋯|▸|▾)\s*</);
  assert.doesNotMatch(html, /'[▸▾]'/);
  assert.doesNotMatch(html, /label: '[✏✕📌]/);
});

test('dynamic panel template matches the fixed panels', () => {
  const html = readHtml();
  const line = html.split(/\r?\n/).find((l) => l.includes('id="${id}ExecBtn"')) || '';

  assert.ok(line, 'the dynamic pane template has a Run button');
  assert.ok(line.includes('#i-play') || line.includes("Ico.svg('play'"), 'dynamic Run uses the play icon');
});

test('theme toggle maps dark/light/system to moon/sun/monitor', () => {
  const html = readHtml();

  assert.match(html, /dark:\s*'moon'/);
  assert.match(html, /light:\s*'sun'/);
  assert.match(html, /system:\s*'monitor'/);
});

test('context menus render an optional leading icon per item', () => {
  const html = readHtml();
  const open = html.slice(html.indexOf('function openContextMenu('), html.indexOf('function showResultActions('));
  const tab = html.slice(html.indexOf('function showTabContextMenu('), html.indexOf('function duplicateTab('));
  const cell = html.slice(html.indexOf('function showCellContextMenu('), html.indexOf('(function wireCellContextMenu()'));

  for (const source of [open, tab, cell]) assert.match(source, /menuIcon\(/);
  assert.match(html, /function menuIcon\([^)]*\)\s*\{[\s\S]*?Ico\.svg\([^)]*'ico-sm'\)/);
  assert.match(html, /label: 'Script DROP TABLE', danger: true, icon: 'trash-2'/);
});

test('tree chevrons and JSON toggles flip state with a class, not text', () => {
  const html = readHtml();
  const jv = html.slice(html.indexOf('function jvToggle('), html.indexOf('function jvToggle(') + 900);

  assert.match(jv, /classList\.toggle\('open'/);
  assert.doesNotMatch(jv, /textContent\s*=/);
  assert.match(html, /\.open > \.chev-rot\s*\{[^}]*rotate\(90deg\)/);
  assert.ok(count(html, /chevron-right/g) >= 3, 'object groups, schemas, tables and JSON nodes use chevron-right');
});

test('add buttons use the plus icon, not a + glyph', () => {
  const html = readHtml();

  assert.doesNotMatch(html, /＋/);
  assert.doesNotMatch(html, /<button\b[^>]*>\s*\+/);
  assert.ok(count(html, /#i-plus|Ico\.svg\('plus'/g) >= 5, 'new tab, add connection (ms/pg), add mapping, save query/snippet');
});

test('main-window dialog titles lead with a muted ico-lg icon', () => {
  const html = readHtml();
  const titles = {
    compareTitle: 'git-compare-arrows', connModalTitle: 'settings', visibleDestructiveReviewTitle: 'triangle-alert',
    inspectorModalTitle: 'eye', decompressToolModalTitle: 'package-open', compareToolModalTitle: 'file-diff',
    shortcutsModalTitle: 'keyboard', queryLibraryTitle: 'library-big', workspaceImportTitle: 'file-down', chartModalTitle: 'chart-column',
  };

  for (const [id, icon] of Object.entries(titles)) {
    assert.match(html, new RegExp(`<h3 id="${id}"[^>]*><svg class="ico ico-lg" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-${icon}"/></svg>`), `${id} leads with ${icon}`);
  }
  assert.match(html, /h3 > \.ico-lg\s*\{[^}]*color:\s*var\(--text-muted\)/);
  // Retitling a dialog replaces only its text, so the icon survives.
  assert.match(html, /function setDialogTitle\(/);
  assert.doesNotMatch(html, /getElementById\('connModalTitle'\)\.textContent\s*=/);
  assert.doesNotMatch(html, /if \(title\) title\.textContent\s*=/);
});

test('icon sizes come from classes: 12px is .ico-xs and nothing else', () => {
  const html = readHtml();
  const css = html.slice(html.indexOf('<style>'), html.indexOf('</head>'));
  const offenders = [];
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = m[1].trim();
    if (/\.ico\b/.test(selector) && /(?:^|[;\s])width:\s*12px/.test(m[2]) && selector !== '.ico-xs') offenders.push(selector);
  }

  assert.deepEqual(offenders, [], 'no descendant 12px icon overrides');
  assert.match(css, /\.ico-xs\s*\{\s*width:\s*12px;\s*height:\s*12px;/);
  assert.match(html, /<span class="tab-close"[^>]*>\$\{Ico\.svg\('x', 'ico-xs'\)\}<\/span>/, 'tab close uses ico-xs');
  assert.match(html, /statusGlyph = Ico\.svg\('check', 'ico-sm'\)/, 'compare status cells stay at the 14px table-cell size');
});

test('no data-URI SVG icons remain; search and filter fields use registry icons', () => {
  const html = readHtml();

  assert.doesNotMatch(html, /data:image\/svg\+xml/);
  assert.equal(count(html, /<div class="search-wrap">\s*<svg class="ico ico-sm search-ico" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-search"\/><\/svg>\s*<input/g), 3, 'ms, pg and dynamic sidebars');
  assert.match(html, /\.search-wrap > \.search-ico\s*\{[^}]*color:\s*var\(--text-muted\)/);
  assert.match(html, /<span class="th-filter-wrap">\$\{Ico\.svg\('filter', 'ico-xs th-filter-ico'\)\}<input class="th-filter"/);
  assert.match(html, /\.th-filter-ico\s*\{[^}]*color:\s*var\(--text-muted\)/);
});

test('the sorted result column header carries aria-sort', () => {
  const html = readHtml();

  assert.match(html, /<th data-col="\$\{esc\(c\)\}"\$\{isSorted \? ` aria-sort="\$\{vs\.sortDir > 0 \? 'ascending' : 'descending'\}"` : ''\}/);
});

test('cell context menu copy items use distinct icons', () => {
  const html = readHtml();

  assert.match(html, /label: 'Copy value', icon: 'copy'/);
  assert.match(html, /label: 'Copy column name', icon: 'type'/);
  assert.match(html, /label: 'Copy as WHERE …', icon: 'code'/);
  assert.match(html, /label: 'Copy row as JSON', icon: 'braces'/);
  assert.match(html, /label: 'Copy row as INSERT', icon: 'file-code'/);
});

const vm = require('node:vm');

// A top-level function of the main script: declared at column 0 and closed by the first `}` line.
function topLevelFunction(html, name) {
  const m = html.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\r?\\n\\}\\r?\\n`));
  assert.ok(m, `${name} exists`);
  return m[0];
}

test('sql-templates.js loads before the main script', () => {
  const html = readHtml();
  const tag = html.indexOf('<script src="/sql-templates.js"></script>');
  const main = html.lastIndexOf('<script>', html.indexOf('async function executeSide('));

  assert.ok(tag > html.indexOf('<script src="/ux-helpers.js"></script>'), 'after ux-helpers.js');
  assert.ok(tag > 0 && tag < main, 'before the main inline script that defines executeSide');
});

test('snippets popover has a Templates tab with a table picker', () => {
  const html = readHtml();
  const render = topLevelFunction(html, 'renderSnippets');

  assert.match(render, /Templates/);
  assert.match(render, /My snippets/);
  assert.match(render, /<select class="tpl-table"/);
  assert.match(render, /No table — use placeholders/);
  // Tabs follow the ARIA tabs pattern; the picker has a visible label.
  assert.match(render, /role="tablist"/);
  assert.match(render, /role="tab"[^>]*aria-selected="\$\{/);
  assert.match(render, /role="tabpanel"/);
  assert.match(render, /<label for="\$\{side\}TplTable"/);
  assert.match(render, /id="\$\{side\}TplTable"/);
  // One row per template, grouped by category, each with its registry icon.
  assert.match(render, /SqlTemplates\.CATEGORIES/);
  assert.match(render, /Ico\.svg\(t\.icon, 'ico-sm'\)/);
  assert.match(render, /onclick="insertTemplate\('\$\{side\}', '\$\{t\.id\}'\)"/);
  // The popover scrolls its list, not the page.
  assert.match(html, /\.snippets-popover \{[^}]*max-height:/);
  assert.match(html, /\.snip-panel \{[^}]*min-height: 0/);
});

test('table menu offers Templates…', () => {
  const html = readHtml();
  const menus = topLevelFunction(html, 'showTableActions') + topLevelFunction(html, 'relationMenuItems');

  assert.match(menus, /label: 'Templates…', icon: 'file-code'/);
  assert.match(menus, /openTemplates\(side, schema, name\)/);
  assert.match(html, /function openTemplates\(side, schema, name\)/);
});

test('every panel sidebar has a refresh button', () => {
  const html = readHtml();
  const buttons = html.match(/<button [^>]*onclick="refreshObjects\('(ms|pg|\$\{id\})'\)"[^>]*>/g) || [];

  assert.equal(buttons.length, 3, 'ms, pg and the dynamic pane template');
  for (const b of buttons) {
    assert.match(b, /^<button class="history-btn counts-btn refresh-objects-btn" /);
    assert.match(b, /aria-label="Refresh tables, views and functions"/);
    assert.match(b, /title="Refresh objects"/);
  }
  // Beside Row counts, icon only.
  assert.equal(count(html, /onclick="loadRowCounts\('(ms|pg|\$\{id\})'\)"[^\n]*?<\/button>\s*<button class="history-btn counts-btn refresh-objects-btn"[^>]*><svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-refresh-cw"\/><\/svg><\/button>/g), 3);
  // Spins while loading (aria-busy), and holds still for reduced motion.
  assert.match(html, /\.refresh-objects-btn\[aria-busy="true"\] \.ico \{[^}]*animation: spin/);
  assert.match(html, /prefers-reduced-motion: reduce\) \{ \.refresh-objects-btn\[aria-busy="true"\] \.ico \{ animation: none/);
});

test('refreshObjects reloads the lists, keeps live selections and reports counts', () => {
  const html = readHtml();
  const refresh = topLevelFunction(html, 'refreshObjects');

  assert.match(refresh, /if \(_refreshingObjects\[side\]\) return;/, 'clicks while loading are ignored');
  assert.match(refresh, /if \(!db\) \{ showToast\([^)]*'info'\); return; \}/);
  assert.match(refresh, /setAttribute\('aria-busy', 'true'\)/);
  assert.match(refresh, /removeAttribute\('aria-busy'\)/);
  assert.match(refresh, /await loadObjectLists\(side, db\)/, 'the same lists, with the same tolerance, as a database switch');
  assert.match(refresh, /showToast\(`Refreshed · \$\{countNoun\(tables\.length, 'table'\)\}, \$\{countNoun\(views\.length, 'view'\)\}, \$\{countNoun\(procedures\.length, procNoun\)\}`, 'success'\)/);
  assert.match(refresh, /showToast\(`Refresh failed: \$\{e\.message\}`, 'error'\)/);
  assert.match(refresh, /renderTableList\(side, getFilteredTables\(side\)\)/);
  // The refresh must not touch editor tabs or the persisted schema/group collapse state.
  assert.doesNotMatch(refresh, /setValue|saveTabs|renderTabs|collapsedSchemas|collapsedGroups/);

  const sandbox = {
    state: {
      pg: { db: 'app', tables: [{ schema: 'public', name: 'orders' }, { schema: 'public', name: 'gone' }], views: [{ schema: 'public', name: 'v_old' }], procedures: [] },
      ms: { db: 'm', tables: [{ schema: 'dbo', name: 'keep' }], views: [], procedures: [] },
    },
    colCache: { 'pg:public.orders': [{ name: 'id' }], 'pg:public.gone': [{ name: 'id' }], 'ms:dbo.keep': [{ name: 'id' }] },
    pkCache: new Map([['pg:public.orders', ['id']], ['ms:dbo.keep', ['id']]]),
    activeTableKey: { pg: 'public.orders', ms: 'dbo.keep' },
    expandedTables: { pg: new Set(['public.orders', 'public.gone']), ms: new Set(['dbo.keep']) },
  };
  vm.runInNewContext(topLevelFunction(html, 'countNoun') + topLevelFunction(html, 'clearPaneSchemaCache') + topLevelFunction(html, 'applyRefreshedObjects'), sandbox);
  const plain = (v) => JSON.parse(JSON.stringify(v));

  assert.equal(sandbox.countNoun(1, 'table'), '1 table');
  assert.equal(sandbox.countNoun(0, 'view'), '0 views');
  assert.equal(sandbox.countNoun(3, 'function'), '3 functions');

  const tables = [{ schema: 'public', name: 'orders' }, { schema: 'public', name: 'added' }];
  const views = [{ schema: 'public', name: 'v_new' }];
  const procs = [{ schema: 'public', name: 'f', kind: 'FUNCTION' }];
  const wanted = sandbox.applyRefreshedObjects('pg', tables, views, procs);

  assert.deepEqual(plain(sandbox.state.pg), { db: 'app', tables, views, procedures: procs });
  assert.deepEqual(Object.keys(sandbox.colCache), ['ms:dbo.keep'], 'only this pane\'s column cache is dropped');
  assert.deepEqual([...sandbox.pkCache.keys()], ['ms:dbo.keep']);
  assert.equal(sandbox.activeTableKey.pg, 'public.orders', 'an active table that still exists stays active');
  assert.deepEqual([...sandbox.expandedTables.pg], ['public.orders'], 'a dropped table is no longer expanded');
  assert.deepEqual([...sandbox.expandedTables.ms], ['dbo.keep'], 'other panes are untouched');
  assert.deepEqual(plain(wanted), [{ schema: 'public', name: 'orders' }], 'columns reload once for the expanded, active table');

  sandbox.activeTableKey.pg = 'public.added';
  sandbox.applyRefreshedObjects('pg', [{ schema: 'public', name: 'orders' }], views, procs);
  assert.equal(sandbox.activeTableKey.pg, null, 'a dropped active table is cleared');

  sandbox.activeTableKey.pg = 'view:public.v_new';
  assert.deepEqual(plain(sandbox.applyRefreshedObjects('pg', [], views, procs)), [{ schema: 'public', name: 'v_new' }], 'an active view keeps its columns loaded');
  assert.equal(sandbox.activeTableKey.pg, 'view:public.v_new');
  sandbox.activeTableKey.pg = 'proc:public.f';
  sandbox.applyRefreshedObjects('pg', [], [], procs);
  assert.equal(sandbox.activeTableKey.pg, 'proc:public.f', 'an active function that still exists stays active');
});

test('Tab placeholder search is scoped to the inserted template', () => {
  const html = readHtml();
  const select = topLevelFunction(html, 'selectNextPlaceholder');
  const insert = topLevelFunction(html, 'insertTemplateText');

  assert.match(select, /templateRangeAt\(editor, start\)/, 'the search knows the template range marker');
  assert.match(insert, /clearTemplateRange\(editor\);/, 'a new template replaces the old marker');
  assert.match(insert, /editor\._tplRange = editor\.markText\(from, to, \{ className: 'tpl-range', inclusiveLeft: true, inclusiveRight: false \}\)/);
  // Outside a template, Tab still picks a suggestion or indents.
  assert.match(html, /'Tab':\s+\(cm\) => \{\s*if \(AC\.isOpen\(\)\) \{ AC\.select\(\); return; \}\s*if \(selectNextPlaceholder\(cm\)\) return;\s*cm\.replaceSelection\('  '\);/);
  assert.match(html, /'Tab':\s+\(cm\) => \{ if \(AC\.isOpen\(\)\) \{ AC\.select\(\); return; \} if \(templateRangeAt\(cm, cm\.getCursor\(\)\) && selectNextPlaceholder\(cm\)\) return; cm\.replaceSelection\('  '\); \}/);

  const lines = [
    '-- before <x>',                 // 0: outside the template
    'SELECT <column>',               // 1: template start
    'FROM <table> AS t',             // 2
    'WHERE t.<column> = <value>;',   // 3: template end
    '',                              // 4: outside again
    'SELECT <later>',                // 5: within the old four-line window of line 3
  ];
  let range = { from: { line: 1, ch: 0 }, to: { line: 3, ch: lines[3].length } };
  const mark = { cleared: false, find: () => range, clear() { this.cleared = true; range = undefined; } };
  const ed = {
    cursor: { line: 1, ch: 0 }, sel: null, _tplRange: mark,
    getCursor: () => ed.cursor,
    getLine: (n) => lines[n],
    lastLine: () => lines.length - 1,
    setSelection(a, b) { ed.sel = [a, b]; ed.cursor = b; },
    getRange(a, b) {
      if (a.line === b.line) return lines[a.line].slice(a.ch, b.ch);
      return [lines[a.line].slice(a.ch), ...lines.slice(a.line + 1, b.line), lines[b.line].slice(0, b.ch)].join('\n');
    },
  };
  const sandbox = { CodeMirror: { cmpPos: (a, b) => a.line - b.line || a.ch - b.ch } };
  vm.runInNewContext(['templateRangeAt', 'clearTemplateRange', 'selectPlaceholderBetween', 'selectNextPlaceholder'].map((n) => topLevelFunction(html, n)).join('\n'), sandbox);
  const next = () => (sandbox.selectNextPlaceholder(ed) ? lines[ed.sel[0].line].slice(ed.sel[0].ch, ed.sel[1].ch) + '@' + ed.sel[0].line : false);

  assert.equal(next(), '<column>@1');
  assert.equal(next(), '<table>@2');
  assert.equal(next(), '<column>@3');
  assert.equal(next(), '<value>@3');
  assert.equal(next(), '<column>@1', 'past the last blank Tab goes back to the template\'s first one, never to <later> below it');
  assert.equal(mark.cleared, false, 'blanks are left, so the template keeps scoping Tab');
  lines[1] = 'SELECT id'; lines[2] = 'FROM orders AS t'; lines[3] = 'WHERE t.id = <value>;';
  range.to = { line: 3, ch: lines[3].length };
  ed.cursor = { line: 3, ch: lines[3].length };
  assert.equal(next(), '<value>@3', 'the one blank left stays selected instead of being typed over');

  ed.cursor = { line: 0, ch: 0 };
  assert.equal(next(), '<x>@0', 'outside the template the old window applies');
  ed.cursor = { line: 4, ch: 0 };
  assert.equal(next(), '<later>@5');

  lines[1] = 'SELECT id'; lines[2] = 'FROM orders AS t'; lines[3] = 'WHERE t.id = 1;';
  range.to = { line: 3, ch: lines[3].length };
  ed.cursor = { line: 2, ch: 0 };
  assert.equal(next(), '<later>@5', 'a filled-in template stops scoping Tab: the old window applies again');
  assert.equal(mark.cleared, true);
  assert.equal(ed._tplRange, null);
});

test('database switch and refresh load the object lists through one helper', async () => {
  const html = readHtml();
  const load = topLevelFunction(html, 'loadObjectLists');

  assert.match(topLevelFunction(html, 'onDbChange'), /await loadObjectLists\(side, db\)/);
  assert.match(topLevelFunction(html, 'refreshObjects'), /await loadObjectLists\(side, db\)/);
  assert.equal(count(html, /\/(?:tables|views|procedures)\?db=\$\{encodeURIComponent\(db\)\}/g), 0, 'no second copy of the list fetches');

  // Tables must load; a login without rights to list views or procedures still gets its tables.
  const run = async (failing) => {
    const sandbox = {
      srvApi: (side) => `/api/${side}`,
      api: async (url) => {
        const kind = url.match(/\/(tables|views|procedures)\?/)[1];
        if (failing.includes(kind)) throw new Error(`${kind} denied`);
        return [{ schema: 's', name: kind }];
      },
    };
    vm.runInNewContext(load, sandbox);
    return JSON.parse(JSON.stringify(await sandbox.loadObjectLists('pg', 'my db')));
  };
  const one = (name) => [{ schema: 's', name }];

  assert.deepEqual(await run([]), { tables: one('tables'), views: one('views'), procedures: one('procedures') });
  assert.deepEqual(await run(['views', 'procedures']), { tables: one('tables'), views: [], procedures: [] });
  await assert.rejects(run(['tables']), /tables denied/);
  assert.match(load, /encodeURIComponent\(db\)/);
});


test('I5: esc escapes quotes so attribute values cannot break out', () => {
  const html = readHtml();
  const sandbox = {};
  vm.runInNewContext(topLevelFunction(html, 'esc'), sandbox);
  const out = sandbox.esc('" onmouseover=x \'');
  assert.ok(!out.includes('"') && !out.includes("'"), out);
  assert.equal(out, '&quot; onmouseover=x &#39;');
  assert.equal(sandbox.esc('<a href="x">&</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;');
  assert.equal(sandbox.esc(5), '5');
  assert.match(html, /data-col="\$\{esc\(c\)\}"/);
});

test('I4: row counts post the query field, quote names, use the pane database and stop on a switch', async () => {
  const html = readHtml();
  const tables = Array.from({ length: 12 }, (_, i) => ({ schema: 'dbo', name: i === 0 ? 'we]ird' : `t${i}` }));
  const make = (engine, onCall) => {
    const calls = [];
    const toasts = [];
    const sandbox = {
      state: { [engine]: { db: 'app' } },
      tableRowCounts: { [engine]: new Map() },
      srvType: () => engine,
      srvApi: (side) => `/api/${side}`,
      getFilteredTables: () => tables,
      showToast: (m, t) => toasts.push([m, t]),
      renderTableList: (side, list) => { if (!Array.isArray(list)) throw new Error('renderTableList needs tables'); },
      api: async (url, method, body) => {
        calls.push({ url, method, body });
        if (onCall) onCall(sandbox, calls);
        return { results: [{ rows: [{ n: calls.length }] }] };
      },
    };
    vm.runInNewContext(topLevelFunction(html, '_quoteIdent') + topLevelFunction(html, 'loadRowCounts'), sandbox);
    return { sandbox, calls, toasts };
  };

  const ms = make('ms');
  await ms.sandbox.loadRowCounts('ms');
  assert.equal(ms.calls.length, 12);
  assert.equal(ms.calls[0].url, '/api/ms/query');
  assert.equal(ms.calls[0].method, 'POST');
  assert.equal(ms.calls[0].body.database, 'app');
  assert.equal(ms.calls[0].body.query, 'SELECT COUNT(*) AS n FROM [dbo].[we]]ird] WITH (NOLOCK)');
  assert.equal(ms.calls[0].body.sql, undefined);
  assert.equal(ms.sandbox.tableRowCounts.ms.size, 12);
  assert.deepEqual(ms.toasts.at(-1), ['Row counts loaded', 'success']);

  const pg = make('pg');
  await pg.sandbox.loadRowCounts('pg');
  assert.equal(pg.calls[0].body.query, 'SELECT COUNT(*) AS n FROM "dbo"."we]ird"');
  assert.equal(pg.calls[0].body.database, 'app');

  const moved = make('pg', (sb, calls) => { if (calls.length === 5) sb.state.pg.db = 'other'; });
  await moved.sandbox.loadRowCounts('pg');
  assert.equal(moved.calls.length, 5, 'no further batches after the database switched');
  assert.ok(!moved.toasts.some(([m]) => m === 'Row counts loaded'));
  assert.ok(!moved.toasts.some(([, t]) => t === 'error'));
  assert.doesNotMatch(topLevelFunction(html, 'loadRowCounts'), /msDbSelect|pgDbSelect|fetch\(/);
});

test('M4: switching database or connection drops the pane\'s cached columns and keys', () => {
  const html = readHtml();
  const sandbox = {
    paneLoadGeneration: { ms: 0, pg: 0 },
    colCache: { 'pg:public.a': [], 'ms:dbo.b': [], 'pg2:public.c': [] },
    pkCache: new Map([['pg:public.a', ['id']], ['ms:dbo.b', ['id']]]),
  };
  vm.runInNewContext(topLevelFunction(html, 'clearPaneSchemaCache') + topLevelFunction(html, 'beginPaneLoad'), sandbox);
  assert.equal(sandbox.beginPaneLoad('pg'), 1);
  assert.deepEqual(Object.keys(sandbox.colCache), ['ms:dbo.b', 'pg2:public.c']);
  assert.deepEqual([...sandbox.pkCache.keys()], ['ms:dbo.b']);
  // every database change, profile switch and reconnect starts with beginPaneLoad
  assert.match(topLevelFunction(html, 'onDbChange'), /const generation = beginPaneLoad\(side\)/);
  assert.match(topLevelFunction(html, 'connectDynamicProfile'), /invalidatePaneLoads\(side\)/);
  assert.match(topLevelFunction(html, 'connectDynamicPanel'), /invalidatePaneLoads\(side\)/);
  assert.match(topLevelFunction(html, 'applyRefreshedObjects'), /clearPaneSchemaCache\(side\)/);
});

test('M7/I2: insertTemplate passes the primary key, tolerates a PK failure and drops a stale tab', async () => {
  const html = readHtml();
  const SqlTemplates = require('../public/sql-templates.js');
  const columns = [{ name: 'a', type: 'int' }, { name: 'b', type: 'int' }, { name: 'c', type: 'text' }];
  const make = (over = {}) => {
    const inserted = [];
    const toasts = [];
    const editor = {};
    let tab = { id: 1 };
    const sandbox = {
      SqlTemplates, _tplBusy: {}, _tplTable: { pg: { kind: 'table', schema: 'public', name: 't' } },
      state: { pg: { db: 'app' } },
      editorFor: () => editor, getActiveTab: () => tab, srvType: () => 'pg',
      document: { getElementById: () => ({ setAttribute() {}, removeAttribute() {}, classList: { remove() {} } }) },
      fetchTableCols: async () => columns,
      fetchPk: async () => ['a', 'b'],
      insertTemplateText: (e, sql) => inserted.push(sql),
      showToast: (m, t) => toasts.push([m, t]),
      switchTab: () => { tab = { id: 2 }; },
      ...over,
    };
    vm.runInNewContext(topLevelFunction(html, 'insertTemplate'), sandbox);
    return { sandbox, inserted, toasts };
  };

  const ok = make();
  await ok.sandbox.insertTemplate('pg', 'delete-where');
  assert.match(ok.inserted[0], /WHERE a = <a>\n {2}AND b = <b>/);
  assert.ok(!ok.inserted[0].includes('no primary key found'));

  const failing = make({ fetchPk: async () => { throw new Error('pk denied'); } });
  await failing.sandbox.insertTemplate('pg', 'delete-where');
  assert.ok(failing.inserted[0].includes('no primary key found'), 'a PK failure never blocks the template');
  assert.equal(failing.toasts.length, 0);

  const stale = make();
  stale.sandbox.fetchPk = async () => { stale.sandbox.switchTab(); return ['a']; };
  await stale.sandbox.insertTemplate('pg', 'delete-where');
  assert.equal(stale.inserted.length, 0, 'a tab switched during the awaits: nothing is inserted');
  assert.equal(stale.toasts.length, 0, 'and nothing is announced');
  assert.equal(stale.sandbox._tplBusy.pg, false);

  const moved = make();
  moved.sandbox.fetchTableCols = async () => { moved.sandbox.state.pg.db = 'other'; return columns; };
  await moved.sandbox.insertTemplate('pg', 'delete-where');
  assert.equal(moved.inserted.length, 0);
});

test('M8: the refresh toast names functions for PostgreSQL and procedures for SQL Server', () => {
  const html = readHtml();
  const refresh = topLevelFunction(html, 'refreshObjects');
  assert.match(refresh, /srvType\(side\) === 'ms' \? 'procedure' : 'function'/);
  assert.match(refresh, /countNoun\(procedures\.length, procNoun\)/);
});

test('M10: no dead cell-context shortcut style', () => {
  assert.doesNotMatch(readHtml(), /ctx-shortcut/);
});

test('M5: every columns route merges foreign keys, so slot-2 panes get joins', () => {
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  const route = (p) => {
    const at = server.indexOf(`app.get('${p}'`);
    assert.ok(at >= 0, p);
    return server.slice(at, server.indexOf('\napp.', at + 10));
  };
  for (const p of ['/api/mssql/columns', '/api/mssql2/columns']) {
    assert.match(route(p), /mssqlFkMap\(pool, schema \|\| 'dbo', table\)/, p);
    assert.match(route(p), /fk: fks\[row\.COLUMN_NAME\] \|\| null/, p);
  }
  for (const p of ['/api/pg/columns', '/api/pg2/columns']) {
    assert.match(route(p), /pgFkMap\(pool, schema \|\| 'public', table\)/, p);
    assert.match(route(p), /fk: fks\[row\.column_name\] \|\| null/, p);
  }
});

test('P1: a database switch refetches expanded tables that still exist and drops the rest', async () => {
  const html = readHtml();
  const fetched = [];
  const sandbox = {
    state: { ms: { db: null } }, activeTableKey: {}, tableRowCounts: { ms: new Map() },
    expandedTables: { ms: new Set(['dbo.keep', 'dbo.gone']) },
    beginPaneLoad: () => 1, isPaneLoadCurrent: () => true, ensureTabsLoaded() {}, saveEditorToTab() {}, bindOrAddDbTab() {},
    getActiveTab: () => ({ content: '' }), renderConnectionLedger() {}, updateWorkspaceActions() {}, setLastDb() {},
    pushRecentDb() {}, renderRecentDbs() {}, editorFor: () => null, saveTabs() {}, renderTabs() {}, getLastTbl: () => null,
    document: { getElementById: () => ({ innerHTML: '' }) }, esc: (s) => s,
    loadObjectLists: async () => ({ tables: [{ schema: 'dbo', name: 'keep' }], views: [], procedures: [] }),
    fetchTableCols: async (side, db, schema, name) => { fetched.push(`${db}:${schema}.${name}`); return []; },
    renderTableList() {}, getFilteredTables: () => [],
  };
  vm.runInNewContext(topLevelFunction(html, 'onDbChange'), sandbox);
  await sandbox.onDbChange('ms', 'other', { initial: true });
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual([...sandbox.expandedTables.ms], ['dbo.keep']);
  assert.deepEqual(fetched, ['other:dbo.keep']);
});

test('P2: fetchTableCols does not cache columns that arrive after a database switch', async () => {
  const html = readHtml();
  let release;
  const sandbox = {
    colCache: {}, state: { ms: { db: 'old' } }, srvApi: () => '/api/ms',
    api: () => new Promise((r) => { release = () => r([{ name: 'a' }]); }),
  };
  vm.runInNewContext(topLevelFunction(html, 'fetchTableCols'), sandbox);
  const p = sandbox.fetchTableCols('ms', 'old', 'dbo', 't');
  sandbox.state.ms.db = 'new';
  release();
  assert.deepEqual(JSON.parse(JSON.stringify(await p)), [{ name: 'a' }]);
  assert.deepEqual(Object.keys(sandbox.colCache), []);
  sandbox.state.ms.db = 'old';
  const p2 = sandbox.fetchTableCols('ms', 'old', 'dbo', 't');
  release();
  await p2;
  assert.deepEqual(Object.keys(sandbox.colCache), ['ms:dbo.t']);
});

test('P6: INSERT autofill skips identity, timestamp and rowversion columns', () => {
  const html = readHtml();
  const sandbox = {};
  vm.runInNewContext(topLevelFunction(html, 'isInsertableColumn'), sandbox);
  const ok = (c, d) => sandbox.isInsertableColumn(c, d);
  assert.equal(ok({ name: 'id', type: 'int', identity: true }, 'ms'), false);
  assert.equal(ok({ name: 'rv', type: 'timestamp' }, 'ms'), false);
  assert.equal(ok({ name: 'rv', type: 'rowversion' }, 'ms'), false);
  assert.equal(ok({ name: 'at', type: 'timestamp' }, 'pg'), true);
  assert.equal(ok({ name: 'n', type: 'int' }, 'ms'), true);
  assert.match(topLevelFunction(html, 'maybeAutofillInsert'), /cols\.filter\(c => isInsertableColumn\(c,/);
});

test('P7: database pickers, their error path and workspace import labels escape text', async () => {
  const html = readHtml();
  const evil = '<img src=x onerror=alert(1)>';
  for (const [fn, id, side] of [['loadMsDatabases', 'msDbSelect', 'ms'], ['loadPgDatabases', 'pgDbSelect', 'pg']]) {
    const els = {};
    const el = (k) => (els[k] ||= { innerHTML: '', value: '' });
    const sandbox = {
      document: { getElementById: el }, srvApi: () => '/x', ensureTabsLoaded() {}, getActiveTab: () => null,
      getLastDb: () => '', window: {}, onMsDbChange() {}, onPgDbChange() {}, onDbChange() {},
      api: async () => [evil],
    };
    vm.runInNewContext(`${topLevelFunction(html, 'esc')}${topLevelFunction(html, 'escAttr')}${topLevelFunction(html, fn)}`, sandbox);
    await sandbox[fn]();
    assert.ok(!els[id].innerHTML.includes('<img'), `${fn} options: ${els[id].innerHTML}`);
    sandbox.api = async () => { throw new Error(evil); };
    await sandbox[fn](3);
    if (side === 'ms') assert.ok(!els.msTableList.innerHTML.includes('<img'), els.msTableList.innerHTML);
  }
  const lines = html.split(/\r?\n/).filter((l) => l.includes('name="workspaceCategory" value='));
  assert.ok(lines.length >= 2);
  for (const l of lines) assert.ok(/esc(Attr)?\(category\)/.test(l) && !/>\s*\$\{category\}/.test(l) && !/value="\$\{category\}"/.test(l), l);
});

test('P8: _quoteIdent is defined once', () => {
  assert.equal(count(readHtml(), /function _quoteIdent\(/g), 1);
});

test('index.html loads the editor extras after CodeMirror and before the app script', () => {
  const html = readHtml();
  const head = html.slice(0, html.indexOf('</head>'));
  assert.match(head, /<link[^>]+addon\/fold\/foldgutter\.css/);
  const tags = ['addon/comment/comment.min.js', 'addon/fold/foldcode.js', 'addon/fold/foldgutter.js', 'addon/fold/brace-fold.js',
    'addon/fold/comment-fold.js', 'addon/search/match-highlighter.js', '/editor-plus.js'];
  let prev = html.indexOf('/vendor/codemirror/lib/codemirror.min.js');
  assert.ok(prev > 0);
  for (const t of tags) {
    const i = html.indexOf(`src="${t.startsWith('/') ? '' : '/vendor/codemirror/'}${t}"`);
    assert.ok(i > prev, `${t} should load after the previous tag`);
    prev = i;
  }
  assert.ok(!html.includes('annotatescrollbar.js'), 'the find bar draws its own match ticks; annotatescrollbar is not loaded');
  const pgTx = html.indexOf('src="/pg-tx-ui.js"');
  assert.ok(pgTx > 0 && pgTx < prev, 'editor-plus.js after pg-tx-ui.js');
  const inline = html.indexOf('<script>', prev);
  assert.ok(inline > prev && !html.slice(prev, inline).includes('<script src'), 'editor-plus.js is the last external script before the app script');
});

test('existing editor keys are unchanged', () => {
  const html = readHtml();
  const common = html.slice(html.indexOf('const commonKeys = {'), html.indexOf('const commonKeys = {') + 1500);
  for (const k of ["'Tab':", "'Ctrl-Space':", "'Esc':", "'Ctrl-/':"]) assert.ok(common.includes(k), k);
  const init = html.slice(html.indexOf('function initEditors()'), html.indexOf('function initEditors()') + 4000);
  for (const k of ["'Ctrl-Enter'", "'Shift-Ctrl-F'", "'Shift-Ctrl-E'"]) assert.equal(count(init, new RegExp(k, 'g')) >= 2, true, k);
});

test('full-window editor Esc leaves an open find bar to the editor extras', () => {
  const html = readHtml();
  const start = html.indexOf("if (e.key !== 'Escape' || !_editorFs || _resultsFs) return;");
  assert.ok(start > 0, 'full-window editor Esc handler');
  const body = html.slice(start, html.indexOf('}, true);', start));
  const check = body.indexOf('if (window.EditorPlus && EditorPlus.isFindOpenIn(area)) return;');
  assert.ok(check > 0, 'the handler asks EditorPlus whether a find bar is open');
  assert.ok(check < body.indexOf('closeEditorFullscreen();'), 'before leaving full window');
});

test('editor change handlers do not open autocomplete for find-bar replacements', () => {
  const html = readHtml();
  for (const head of ["msEditor.on('change', (cm, change) => {", "pgEditor.on('change', (cm, change) => {", "ed.on('change', (cm, change) => {"]) {
    const at = html.indexOf(head);
    assert.ok(at > 0, head);
    const body = html.slice(at, html.indexOf('\n  });', at));
    assert.match(body, /if \(change\.origin !== '\+ep-replace'\) AC\.trigger\(/, head);
    assert.equal(count(body, /AC\.trigger\(/g), 1, head);
    assert.match(body, /scheduleAutoSave\(/, `${head} still autosaves`);
  }
});

test('Editor options: Tools menu item, dialog with six settings, shortcut rows', () => {
  const html = readHtml();
  assert.match(html, /<button type="button" role="menuitem" onclick="window\.EditorPlus && EditorPlus\.openOptions\(\)"><svg[^>]*><use href="#i-sliders-horizontal"\/><\/svg>Editor options…<\/button>/);
  assert.match(html, /id="editorOptionsModal"[^>]*role="dialog"[^>]*aria-modal="true"[^>]*aria-labelledby="editorOptionsTitle"/);
  assert.match(html, /<h3 id="editorOptionsTitle"[^>]*><svg class="ico ico-lg" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-sliders-horizontal"\/>/);
  const labels = {
    enabled: 'Notepad++ extras (master switch)',
    find: 'Find / Replace (Ctrl+F, Ctrl+H, F3, Ctrl+G)',
    highlight: 'Highlight matches of the selected word',
    fold: 'Code folding',
    wrap: 'Word wrap (Alt+Z)',
    whitespace: 'Show whitespace',
  };
  for (const [key, text] of Object.entries(labels)) {
    const re = new RegExp(`<label[^>]*><input type="checkbox" data-ep-setting="${key}"[^>]*>\\s*${text.replace(/[()+/]/g, '\\$&')}</label>`);
    assert.match(html, re, key);
  }
  assert.match(html, /Off = the editor works exactly as before\./);
  const table = html.match(/id="shortcutsModal"[\s\S]*?<\/table>/)[0];
  for (const keys of [['Ctrl', 'F'], ['Ctrl', 'H'], ['F3'], ['Ctrl', 'G'], ['Alt', 'Z']]) {
    const re = new RegExp(keys.map((k) => `<kbd>${k}</kbd>`).join('\\+'));
    assert.match(table, re, keys.join('+'));
  }
});
