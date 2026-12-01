const path = require('path');
const { spawn } = require('child_process');

// npm run collect -- --watch is `node src/research/collect.js --watch`.
const DEFAULT_SCRIPT = path.join(__dirname, 'research', 'collect.js');
const DEFAULT_MAX_LOGS = 80;

function redactSecrets(text) {
  return String(text == null ? '' : text)
    .replace(/((?:api[-_]?key|access_token|token)=)[^&\s'"<>]+/gi, '$1[redacted]')
    .replace(/(Bearer\s+)[A-Za-z0-9._\-~+/]+=*/gi, '$1[redacted]');
}

function createCollectorManager(options = {}) {
  const spawnProcess = options.spawn || spawn;
  const script = options.script || DEFAULT_SCRIPT;
  const execPath = options.execPath || process.execPath;
  const env = options.env || process.env;
  const cwd = options.cwd || path.join(__dirname, '..');
  const maxLogs = Number.isInteger(options.maxLogs) && options.maxLogs > 0 ? options.maxLogs : DEFAULT_MAX_LOGS;
  const graceMs = Number.isFinite(options.graceMs) ? options.graceMs : 2000;
  const now = options.now || (() => new Date().toISOString());
  const onUpdate = typeof options.onUpdate === 'function' ? options.onUpdate : () => {};

  const state = {
    running: false,
    pid: null,
    startedAt: null,
    stoppedAt: null,
    lastExitCode: null,
    lastSignal: null,
    lastError: null,
    logs: [],
    child: null,
    stopping: false
  };

  function status() {
    return {
      running: state.running,
      pid: state.pid,
      startedAt: state.startedAt,
      stoppedAt: state.stoppedAt,
      lastExitCode: state.lastExitCode,
      lastSignal: state.lastSignal,
      lastError: state.lastError,
      logs: state.logs.slice()
    };
  }

  function publish() {
    onUpdate(status());
  }

  function pushLog(stream, text) {
    const parts = String(text == null ? '' : text).split(/\r?\n/);
    parts.forEach((part) => {
      const line = redactSecrets(part).trimEnd();
      if (!line) return;
      state.logs.push({ at: now(), stream, line });
    });
    if (state.logs.length > maxLogs) state.logs.splice(0, state.logs.length - maxLogs);
    publish();
  }

  function start() {
    if (state.child && (state.running || state.stopping)) return status();
    let child;
    try {
      child = spawnProcess(execPath, [script, '--watch'], {
        cwd,
        env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (err) {
      state.running = false;
      state.lastError = err.message;
      state.stoppedAt = now();
      pushLog('stderr', err.message);
      return status();
    }
    state.child = child;
    state.running = true;
    state.stopping = false;
    state.pid = child && child.pid != null ? child.pid : null;
    state.startedAt = now();
    state.stoppedAt = null;
    state.lastExitCode = null;
    state.lastSignal = null;
    state.lastError = null;
    pushLog('system', `collector started pid ${state.pid == null ? 'unknown' : state.pid}`);
    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', (buf) => pushLog('stdout', buf.toString()));
    }
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (buf) => pushLog('stderr', buf.toString()));
    }
    if (typeof child.on === 'function') {
      child.on('error', (err) => {
        state.lastError = err && err.message ? err.message : String(err);
        pushLog('stderr', state.lastError);
      });
      child.on('exit', (code, signal) => {
        if (state.child === child) state.child = null;
        state.running = false;
        state.stopping = false;
        state.pid = null;
        state.stoppedAt = now();
        state.lastExitCode = code == null ? null : code;
        state.lastSignal = signal || null;
        pushLog('system', `collector exited code ${code == null ? 'null' : code} signal ${signal || 'none'}`);
      });
    }
    return status();
  }

  function killChild(child, signal) {
    if (!child || typeof child.kill !== 'function') return;
    child.kill(signal);
  }

  function stop() {
    const child = state.child;
    if (!child) {
      state.running = false;
      state.stopping = false;
      return Promise.resolve(status());
    }
    state.stopping = true;
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(status());
      };
      const timer = setTimeout(() => {
        if (state.child === child) {
          try { killChild(child, 'SIGKILL'); } catch (err) { state.lastError = err.message; }
        }
      }, Math.max(0, graceMs));
      if (typeof child.once === 'function') child.once('exit', finish);
      else if (typeof child.on === 'function') child.on('exit', finish);
      try {
        killChild(child, 'SIGTERM');
      } catch (err) {
        state.lastError = err.message;
        finish();
      }
    });
  }

  function shutdown() {
    const child = state.child;
    if (!child) return;
    try { killChild(child, 'SIGTERM'); } catch (err) { state.lastError = err.message; }
  }

  function clearLogs() {
    state.logs = [];
    publish();
    return status();
  }

  function attachShutdownHooks(proc = process) {
    const onSignal = () => shutdown();
    proc.once('SIGINT', onSignal);
    proc.once('SIGTERM', onSignal);
    proc.on('exit', onSignal);
    return function detach() {
      if (typeof proc.removeListener === 'function') {
        proc.removeListener('SIGINT', onSignal);
        proc.removeListener('SIGTERM', onSignal);
        proc.removeListener('exit', onSignal);
      }
    };
  }

  function mountRoutes(app) {
    app.get('/api/collector/status', (req, res) => {
      res.json({ success: true, ...status() });
    });
    app.post('/api/collector/start', (req, res) => {
      try {
        res.json({ success: true, ...start() });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });
    app.post('/api/collector/stop', async (req, res) => {
      try {
        res.json({ success: true, ...(await stop()) });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });
    app.post('/api/collector/clear', (req, res) => {
      res.json({ success: true, ...clearLogs() });
    });
  }

  return {
    start,
    stop,
    status,
    clearLogs,
    shutdown,
    attachShutdownHooks,
    mountRoutes,
    script,
    execPath
  };
}

module.exports = {
  DEFAULT_SCRIPT,
  DEFAULT_MAX_LOGS,
  redactSecrets,
  createCollectorManager
};
