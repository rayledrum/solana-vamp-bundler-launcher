const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { createAuthMiddleware } = require('../src/auth');
const { createAutoLauncher, attachMetaBriefRoutes, LIVE_STATUS } = require('../src/autoLauncher');
const { readBrief } = require('../src/research/metaBrief');

const T0 = Date.parse('2026-06-01T12:00:00.000Z');

function briefFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'meta-brief-')), 'meta-brief.json');
}

function harness({ sim = true, file = briefFile(), loadMeta, loadClusterSummary } = {}) {
  let clock = T0;
  let simulation = sim;
  const calls = [];
  const launcher = createAutoLauncher({
    isSimulation: () => simulation,
    now: () => clock,
    metaBriefFile: file,
    loadMeta: loadMeta || (async () => ({ windows: { '1h': [] } })),
    loadClusterSummary,
    launchSim: async (spec) => {
      calls.push(spec);
      if (simulation !== true) {
        return { success: false, simulation: false, launched: false, status: LIVE_STATUS };
      }
      return {
        success: true,
        simulation: true,
        launched: true,
        mint: `Mint${calls.length}`,
        symbol: spec.symbol,
        name: spec.name,
        source: spec.source,
        theme: spec.theme,
        exitLadderArmed: false
      };
    }
  });
  launcher.updateConfig({
    source: 'meta',
    minMetaScore: 3,
    cooldownMinutes: 30,
    maxLaunchesPerDay: 4,
    subWalletCount: 0
  });
  return {
    launcher,
    calls,
    file,
    setNow(value) { clock = value; },
    setSim(value) { simulation = value; }
  };
}

function sampleBrief(extra = {}) {
  return {
    updatedAt: new Date(T0).toISOString(),
    expiresAt: new Date(T0 + 3 * 60 * 60 * 1000).toISOString(),
    theme: 'Cats',
    rationale: 'Cats are moving together.',
    concepts: [
      { id: 'cat', name: 'Cat', symbol: 'CAT', description: 'Original cat lore', status: 'queued' },
      { id: 'dog', name: 'Dog', symbol: 'DOG', description: 'Original dog lore', status: 'queued' }
    ],
    ...extra
  };
}

describe('staggered meta brief queue', () => {
  test('launches one queued concept per cycle, then the next after cooldown', async () => {
    const { launcher, calls, file, setNow } = harness();
    launcher.saveMetaBrief(sampleBrief());
    const first = await launcher.runOnce({ manual: true });
    assert.equal(first.launched, true);
    assert.equal(first.symbol, 'CAT');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].fromBrief, true);
    assert.match(calls[0].description, /cat lore/);
    assert.equal(calls[0].image.safe, true);
    let saved = readBrief(file);
    assert.equal(saved.concepts[0].status, 'launched');
    assert.equal(saved.concepts[0].mint, 'Mint1');
    assert.equal(saved.concepts[1].status, 'queued');

    setNow(T0 + 60 * 1000);
    const cooled = await launcher.runOnce({ manual: true });
    assert.equal(cooled.launched, false);
    assert.match(cooled.reason, /cooldown/);
    assert.equal(calls.length, 1);
    assert.equal(readBrief(file).concepts[1].status, 'queued');

    setNow(T0 + 31 * 60 * 1000);
    const second = await launcher.runOnce({ manual: true });
    assert.equal(second.launched, true);
    assert.equal(second.symbol, 'DOG');
    assert.equal(calls.length, 2);
    saved = readBrief(file);
    assert.equal(saved.concepts[1].status, 'launched');
    assert.equal(saved.concepts[1].mint, 'Mint2');
  });

  test('daily cap, expired briefs, duplicate symbols, and live mode stay safe', async () => {
    const capped = harness();
    capped.launcher.updateConfig({ maxLaunchesPerDay: 1, cooldownMinutes: 1 });
    capped.launcher.saveMetaBrief(sampleBrief());
    assert.equal((await capped.launcher.runOnce({ manual: true })).symbol, 'CAT');
    capped.setNow(T0 + 2 * 60 * 1000);
    const blocked = await capped.launcher.runOnce({ manual: true });
    assert.equal(blocked.launched, false);
    assert.match(blocked.reason, /daily max 1/);
    assert.equal(readBrief(capped.file).concepts[1].status, 'queued');

    const expired = harness({
      loadMeta: async () => ({ windows: { '1h': [{ theme: 'frog', momentum: 6, count: 2 }] } })
    });
    expired.launcher.saveMetaBrief(sampleBrief({
      expiresAt: new Date(T0 - 60 * 1000).toISOString(),
      concepts: [{ id: 'cat', name: 'Cat', symbol: 'CAT', description: 'stale', status: 'queued' }]
    }));
    const fellBack = await expired.launcher.runOnce({ manual: true });
    assert.equal(fellBack.launched, true);
    assert.equal(fellBack.symbol, 'FROG');
    assert.equal(readBrief(expired.file).concepts[0].status, 'queued');

    const dup = harness();
    dup.launcher.saveMetaBrief(sampleBrief());
    await dup.launcher.runOnce({ manual: true });
    dup.launcher.saveMetaBrief(sampleBrief());
    dup.setNow(T0 + 31 * 60 * 1000);
    const skipped = await dup.launcher.runOnce({ manual: true });
    assert.equal(skipped.symbol, 'DOG');
    assert.notEqual(skipped.symbol, 'CAT');

    const live = harness({ sim: false });
    live.launcher.saveMetaBrief(sampleBrief());
    const refused = await live.launcher.runOnce({ manual: true });
    assert.equal(live.calls.length, 0);
    assert.equal(refused.launched, false);
    assert.equal(refused.status, LIVE_STATUS);
    assert.equal(readBrief(live.file).concepts[0].status, 'queued');
    assert.equal(live.launcher.snapshot().mode, 'live');
  });

  test('an empty brief falls back to a rising multi-coin cluster', async () => {
    const { launcher, calls } = harness({
      loadMeta: async () => ({ windows: { '1h': [] } }),
      loadClusterSummary: async () => ({
        windowMin: 60,
        launches: 4,
        clusters: [{ label: 'kitty', launches: 4, velocity: 'rising', graduated: 1, climbers: 1, examples: ['KIT'], score: 6 }]
      })
    });
    const result = await launcher.runOnce({ manual: true });
    assert.equal(result.launched, true);
    assert.equal(result.symbol, 'KITTY');
    assert.equal(calls[0].fromBrief, undefined);
    assert.equal(launcher.snapshot().metaBrief.active, false);
    assert.match(launcher.snapshot().metaBrief.note, /local detector/);
  });

  test('meta brief routes require auth and the panel shows the queue', async () => {
    const { launcher } = harness();
    const app = express();
    app.use(express.json());
    app.use('/api', createAuthMiddleware('desk-token'));
    attachMetaBriefRoutes(app, launcher);
    const server = await new Promise((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      const denied = await fetch(`${base}/api/auto-launch/meta-brief`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(sampleBrief())
      });
      assert.equal(denied.status, 401);
      const headers = { Authorization: 'Bearer desk-token', 'Content-Type': 'application/json' };
      const saved = await fetch(`${base}/api/auto-launch/meta-brief`, {
        method: 'POST',
        headers,
        body: JSON.stringify(sampleBrief())
      });
      assert.equal(saved.status, 200);
      const body = await saved.json();
      assert.equal(body.metaBrief.active, true);
      assert.equal(body.metaBrief.theme, 'Cats');
      assert.equal(body.metaBrief.queued, 2);
      const read = await fetch(`${base}/api/auto-launch/meta-brief`, { headers });
      assert.equal((await read.json()).metaBrief.queued, 2);
      const cleared = await fetch(`${base}/api/auto-launch/meta-brief`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ clear: true })
      });
      assert.equal((await cleared.json()).metaBrief.active, false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
    const panel = html.slice(html.indexOf('id="autoLaunchPanel"'), html.indexOf('id="researchDock"'));
    assert.match(panel, /Meta Brief Queue/);
    assert.match(panel, /id="metaBriefSummary"/);
    assert.match(panel, /clearMetaBrief/);
    assert.match(appJs, /function paintMetaBrief/);
    assert.match(appJs, /escapeHtml/);
    assert.match(serverSrc, /attachMetaBriefRoutes\(app, autoLauncher\)/);
    const authAt = serverSrc.indexOf("app.use('/api', requireApiToken)");
    const routeAt = serverSrc.indexOf('attachMetaBriefRoutes(app, autoLauncher)');
    assert.ok(authAt > 0 && routeAt > authAt);
  });
});
