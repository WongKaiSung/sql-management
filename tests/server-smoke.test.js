const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, waitForReady } = require('./helpers/spawn-server');

const root = path.resolve(__dirname, '..');
const chartAsset = fs.existsSync(path.join(root, 'node_modules', 'chart.js', 'dist', 'chart.umd.min.js'))
  ? '/vendor/chart.js/dist/chart.umd.min.js'
  : '/vendor/chart.js/dist/chart.umd.js';

test('readiness polling aborts a hung fetch attempt', { timeout: 500 }, async () => {
  let aborted = false;
  await assert.rejects(
    waitForReady('http://127.0.0.1:1', { exitCode: null }, {
      attemptTimeoutMs: 20,
      overallTimeoutMs: 100,
      fetchFn: (url, options) => new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('request aborted'));
        }, { once: true });
      }),
    }),
    /server did not become ready/,
  );
  assert.equal(aborted, true);
});

test('readiness failure reports the exit code and the server stderr', async () => {
  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, ['-e', "console.error('boom: port in use'); process.exit(3)"], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  await new Promise(resolve => child.once('exit', resolve));
  await assert.rejects(
    waitForReady('http://127.0.0.1:1', child, { getStderr: () => stderr }),
    /code 3[\s\S]*server stderr[\s\S]*boom: port in use/,
  );
});

test('server serves the application, status, and local runtime assets', { timeout: 35000 }, async t => {
  const server = await startServer({ readyPath: '/' });
  t.after(() => server.stop());
  const baseUrl = server.baseUrl;

  for (const route of [
    '/',
    '/api/status',
    '/vendor/codemirror/lib/codemirror.js',
    '/vendor/codemirror/addon/fold/foldgutter.js',
    '/vendor/codemirror/addon/search/match-highlighter.js',
    '/vendor/codemirror/addon/scroll/annotatescrollbar.js',
    '/editor-plus.js',
    '/vendor/sql-formatter/dist/sql-formatter.min.js',
    chartAsset,
  ]) {
    const response = await fetch(`${baseUrl}${route}`);
    assert.equal(response.status, 200, `${route} should return HTTP 200`);
  }

  const removedXlsxResponse = await fetch(`${baseUrl}/vendor/xlsx/dist/xlsx.full.min.js`);
  assert.equal(removedXlsxResponse.status, 404);
});
