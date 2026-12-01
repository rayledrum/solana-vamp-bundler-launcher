const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAutoLauncher, LIVE_STATUS } = require('../src/autoLauncher');

const T0 = Date.parse('2026-06-01T12:00:00.000Z');

function briefFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'run-once-')), 'meta-brief.json');
}

function sampleBrief() {
  return {
    updatedAt: new Date(T0).toISOString(),
    expiresAt: new Date(T0 + 3 * 60 * 60 * 1000).toISOString(),
    theme: 'Cats',
    rationale: 'Cats are moving together.',
    concepts: [
      { id: 'cat', name: 'Cat', symbol: 'CAT', description: 'Original cat lore', status: 'queued' },
      { id: 'dog', name: 'Dog', symbol: 'DOG', description: 'Original dog lore', status: 'queued' }
    ]
  };
}

function harness({ sim = true } = {}) {
  let clock = T0;
  let simulation = sim;
  const calls = [];
  const launcher = createAutoLauncher({
    isSimulation: () => simulation,
    now: () => clock,
    metaBriefFile: briefFile(),
    loadMeta: async () => ({ windows: { '1h': [] } }),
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
  launcher.saveMetaBrief(sampleBrief());
  return {
    launcher,
    calls,
    setNow(value) { clock = value; },
    setSim(value) { simulation = value; }
  };
}

describe('manual Run 1 Cycle cooldown', () => {
  test('a manual cycle can launch inside the cooldown window and steps to the next concept', async () => {
    const { launcher, calls, setNow } = harness();
    const first = await launcher.runOnce({ manual: true });
    assert.equal(first.launched, true);
    assert.equal(first.symbol, 'CAT');

    setNow(T0 + 60 * 1000);
    const held = await launcher.runOnce({ manual: true });
    assert.equal(held.launched, false);
    assert.match(held.reason, /cooldown/);
    assert.equal(calls.length, 1);

    const forced = await launcher.runOnce({ manual: true, bypassCooldown: true });
    assert.equal(forced.launched, true);
    assert.equal(forced.symbol, 'DOG');
    assert.equal(calls.length, 2);
    assert.equal(calls[1].symbol, 'DOG');
    assert.equal(launcher.snapshot().launches[0].symbol, 'DOG');
    assert.equal(launcher.snapshot().launches[0].at, T0 + 60 * 1000);
  });

  test('the scheduled cycle still waits, and the next automatic cycle waits again after a manual launch', async () => {
    const { launcher, calls, setNow } = harness();
    await launcher.runOnce({ manual: true });
    setNow(T0 + 60 * 1000);
    try {
      const started = await launcher.start();
      assert.equal(started.lastDecision.launched, false);
      assert.match(started.lastDecision.reason, /cooldown/);
      assert.equal(calls.length, 1);

      const forced = await launcher.runOnce({ manual: true, bypassCooldown: true });
      assert.equal(forced.launched, true);
      assert.equal(forced.symbol, 'DOG');
      const scheduled = await launcher.runOnce({ manual: false });
      assert.equal(scheduled.launched, false);
      assert.match(scheduled.reason, /cooldown/);
      assert.equal(calls.length, 2);
    } finally {
      launcher.stop();
    }
  });

  test('the daily cap and live mode still block a manual cycle that bypasses cooldown', async () => {
    const capped = harness();
    capped.launcher.updateConfig({ maxLaunchesPerDay: 1 });
    assert.equal((await capped.launcher.runOnce({ manual: true })).symbol, 'CAT');
    capped.setNow(T0 + 60 * 1000);
    const blocked = await capped.launcher.runOnce({ manual: true, bypassCooldown: true });
    assert.equal(blocked.launched, false);
    assert.match(blocked.reason, /daily max 1/);
    assert.equal(capped.calls.length, 1);

    const live = harness({ sim: false });
    const refused = await live.launcher.runOnce({ manual: true, bypassCooldown: true });
    assert.equal(live.calls.length, 0);
    assert.equal(refused.launched, false);
    assert.equal(refused.status, LIVE_STATUS);
    assert.equal(live.launcher.snapshot().metaBrief.concepts[0].status, 'queued');
  });

  test('the Run 1 Cycle route asks for a cooldown bypass', () => {
    const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
    assert.match(server, /runOnce\(\{ manual: true, bypassCooldown: true \}\)/);
  });
});
