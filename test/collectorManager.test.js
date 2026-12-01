const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const express = require('express');
const { createAuthMiddleware } = require('../src/auth');
const {
  DEFAULT_SCRIPT,
  redactSecrets,
  createCollectorManager
} = require('../src/collectorManager');

function harness({ ignoreTerm = false, maxLogs = 80, graceMs = 20 } = {}) {
  const spawned = [];
  function spawnFn(execPath, args, opts) {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 5000 + spawned.length;
    child.signals = [];
    child.kill = (signal) => {
      child.signals.push(signal);
      if (signal === 'SIGKILL' || !ignoreTerm) {
        process.nextTick(() => child.emit('exit', signal === 'SIGKILL' ? null : 0, signal));
      }
      return true;
    };
    child.spawnArgs = { execPath, args, opts };
    spawned.push(child);
    return child;
  }
  const manager = createCollectorManager({
    spawn: spawnFn,
    script: '/tmp/collect.js',
    execPath: '/usr/bin/node',
    env: { API_KEY: 'keep-in-env', PATH: '/usr/bin' },
    maxLogs,
    graceMs,
    now: () => '2026-06-01T00:00:00.000Z'
  });
  return { manager, spawned };
}

describe('launch collector manager', () => {
  test('starts off, spawns the watch script once, and keeps a bounded redacted log', () => {
    assert.match(DEFAULT_SCRIPT, /research[/\\]collect\.js$/);
    const { manager, spawned } = harness({ maxLogs: 3 });
    assert.equal(manager.status().running, false);
    assert.equal(manager.status().pid, null);

    const first = manager.start();
    assert.equal(first.running, true);
    assert.equal(first.pid, 5000);
    assert.equal(spawned.length, 1);
    const second = manager.start();
    assert.equal(second.running, true);
    assert.equal(second.pid, 5000);
    assert.equal(spawned.length, 1);

    const spec = spawned[0].spawnArgs;
    assert.equal(spec.execPath, '/usr/bin/node');
    assert.deepEqual(spec.args, ['/tmp/collect.js', '--watch']);
    assert.equal(spec.opts.shell, false);
    assert.equal(spec.opts.env.API_KEY, 'keep-in-env');
    assert.equal(JSON.stringify(spec.args).includes('keep-in-env'), false);

    spawned[0].stdout.emit('data', 'watching via https://rpc.example/?api-key=supersecret\n');
    spawned[0].stderr.emit('data', 'Bearer abcdef123456 failed\n');
    const secretLogs = manager.status().logs.map(row => row.line).join('\n');
    assert.match(secretLogs, /api-key=\[redacted\]/);
    assert.equal(secretLogs.includes('supersecret'), false);
    assert.match(secretLogs, /Bearer \[redacted\]/);
    spawned[0].stdout.emit('data', 'line-3\nline-4\nline-extra\n');
    const logs = manager.status().logs;
    assert.equal(logs.length, 3);
    assert.equal(logs[logs.length - 1].line, 'line-extra');
    assert.equal(logs[0].at, '2026-06-01T00:00:00.000Z');
  });

  test('stop sends SIGTERM and SIGKILL after the grace period', async () => {
    const { manager, spawned } = harness({ ignoreTerm: true, graceMs: 15 });
    manager.start();
    const stopped = await manager.stop();
    assert.deepEqual(spawned[0].signals, ['SIGTERM', 'SIGKILL']);
    assert.equal(stopped.running, false);
    assert.equal(stopped.pid, null);
    assert.equal(stopped.lastSignal, 'SIGKILL');
    assert.equal(stopped.stoppedAt, '2026-06-01T00:00:00.000Z');
  });

  test('an unexpected exit clears the running state', () => {
    const { manager, spawned } = harness();
    manager.start();
    spawned[0].emit('exit', 2, null);
    const status = manager.status();
    assert.equal(status.running, false);
    assert.equal(status.pid, null);
    assert.equal(status.lastExitCode, 2);
    assert.equal(status.lastSignal, null);
    assert.match(status.logs[status.logs.length - 1].line, /exited code 2/);
  });

  test('a shutdown hook stops the child when the parent is signaled', () => {
    const { manager, spawned } = harness();
    const proc = new EventEmitter();
    manager.start();
    const detach = manager.attachShutdownHooks(proc);
    proc.emit('SIGTERM');
    assert.deepEqual(spawned[0].signals, ['SIGTERM']);
    proc.emit('exit');
    detach();
  });

  test('redacts query tokens without touching the rest of the line', () => {
    const line = redactSecrets('poll https://mainnet.helius-rpc.com/?api-key=abc-123 kept');
    assert.match(line, /api-key=\[redacted\]/);
    assert.equal(line.includes('abc-123'), false);
    assert.match(line, /poll https:\/\/mainnet\.helius-rpc\.com\/\?api-key=\[redacted\] kept/);
  });

  test('collector routes require the API token', async () => {
    const { manager } = harness();
    const app = express();
    app.use(express.json());
    app.use('/api', createAuthMiddleware('desk-token'));
    manager.mountRoutes(app);
    const server = await new Promise((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    try {
      const port = server.address().port;
      const base = `http://127.0.0.1:${port}`;
      const denied = await fetch(`${base}/api/collector/status`);
      assert.equal(denied.status, 401);

      const headers = { Authorization: 'Bearer desk-token', 'Content-Type': 'application/json' };
      const idle = await fetch(`${base}/api/collector/status`, { headers });
      assert.equal(idle.status, 200);
      const idleBody = await idle.json();
      assert.equal(idleBody.running, false);

      const started = await fetch(`${base}/api/collector/start`, { method: 'POST', headers, body: '{}' });
      assert.equal(started.status, 200);
      const startedBody = await started.json();
      assert.equal(startedBody.success, true);
      assert.equal(startedBody.running, true);
      assert.equal(startedBody.pid, 5000);

      const again = await fetch(`${base}/api/collector/start`, { method: 'POST', headers, body: '{}' });
      const againBody = await again.json();
      assert.equal(againBody.pid, 5000);

      const stopped = await fetch(`${base}/api/collector/stop`, { method: 'POST', headers, body: '{}' });
      const stoppedBody = await stopped.json();
      assert.equal(stopped.status, 200);
      assert.equal(stoppedBody.running, false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('the auto-launch panel exposes the collector toggle and log', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
    const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
    const panel = html.slice(html.indexOf('id="autoLaunchPanel"'), html.indexOf('id="researchDock"'));
    assert.match(panel, /Launch Collector/);
    assert.match(panel, /id="collectorToggle"/);
    assert.match(panel, /id="collectorLogs"/);
    assert.match(panel, /id="collectorPill"/);
    assert.match(app, /function toggleCollector/);
    assert.match(app, /function paintCollector/);
    assert.match(app, /escapeHtml/);
    assert.match(app, /\/api\/collector\/status/);
    assert.match(app, /COLLECTOR_STATUS/);
    assert.match(server, /collectorManager\.mountRoutes\(app\)/);
    assert.match(server, /collectorManager\.attachShutdownHooks\(\)/);
    assert.match(server, /Launch collector: off/);
    const authAt = server.indexOf("app.use('/api', requireApiToken)");
    const routeAt = server.indexOf('collectorManager.mountRoutes(app)');
    assert.ok(authAt > 0 && routeAt > authAt);
  });
});
