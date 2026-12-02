// Shared harness for tests that run server.js as a child process.
// Several test files start a server at the same moment when the suite begins, and a cold
// first start can take a while, so readiness gets a generous budget, every probe is aborted
// after a short time (a hung connection must not eat the budget) and the child's stderr is
// kept (bounded) so a failed start says why.
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..', '..');
const STDERR_LIMIT = 8192;

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(error => (error ? reject(error) : resolve(port)));
    });
  });
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise(resolve => {
    const onExit = () => { clearTimeout(timer); resolve(true); };
    const timer = setTimeout(() => { child.removeListener('exit', onExit); resolve(false); }, timeoutMs);
    child.once('exit', onExit);
  });
}

// Polls `url` until it answers 2xx. `getStderr` (optional) adds the child's stderr to a failure message.
async function waitForReady(url, child, {
  attemptTimeoutMs = 1000,
  overallTimeoutMs = 30000,
  fetchFn = fetch,
  getStderr = () => '',
} = {}) {
  const deadline = Date.now() + overallTimeoutMs;
  const withStderr = message => {
    const err = getStderr().trim();
    return err ? `${message}\n--- server stderr ---\n${err}` : message;
  };
  let lastError;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(withStderr(`server exited before readiness (code ${child.exitCode})`));
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), Math.min(attemptTimeoutMs, Math.max(1, deadline - Date.now())));
    try {
      const response = await fetchFn(url, { signal: controller.signal });
      if (response.ok) return;
    } catch (error) {
      lastError = error;
    } finally {
      clearTimeout(abortTimer);
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(50, Math.max(0, deadline - Date.now()))));
  }
  throw new Error(withStderr(`server did not become ready: ${lastError?.message || 'timeout'}`));
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  if (await waitForExit(child, 1000)) return;
  child.kill('SIGKILL');
  if (!await waitForExit(child, 1000)) throw new Error('server did not exit after SIGTERM and SIGKILL');
}

// Starts server.js on a free port and resolves once `readyPath` answers.
//   preload  module passed as `node -r <preload>` (a fake driver), or none
//   env      extra environment variables
// Returns { baseUrl, port, child, stderr(), stop() }; call stop() (e.g. from t.after) when done.
async function startServer({ preload, env = {}, readyPath = '/api/status', readyTimeoutMs = 30000 } = {}) {
  const port = await getFreePort();
  const args = (preload ? ['-r', preload] : []).concat('server.js');
  const child = spawn(process.execPath, args, {
    cwd: root,
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), ...env },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-STDERR_LIMIT); });
  const server = {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    child,
    stderr: () => stderr,
    stop: () => stopChild(child),
  };
  try {
    await waitForReady(`${server.baseUrl}${readyPath}`, child, { overallTimeoutMs: readyTimeoutMs, getStderr: server.stderr });
  } catch (error) {
    await stopChild(child).catch(() => {});
    throw error;
  }
  return server;
}

module.exports = { root, getFreePort, waitForExit, waitForReady, startServer };
