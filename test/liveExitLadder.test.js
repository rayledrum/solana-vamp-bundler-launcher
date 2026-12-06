const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createLiveExitLadder } = require('../src/liveExitLadder');
const { createAutoLauncher } = require('../src/autoLauncher');
const { planExit, freshState, normalizeLadderSettings } = require('../src/research/exitLadder');
const { isBlockedAddress } = require('../src/walletBlocklist');

const LEAKED = 'FLAgPA3VzRhAC8auZAoS4FNeqah4vKuf5CEL49i2SMcy';
const MASTER = 'LiveMaster11111111111111111111111111111';
const SUB = 'LiveSub111111111111111111111111111111111';
const MINT = 'LiveMint111111111111111111111111111111111';

function levels(overrides = {}) {
  return {
    milestones: [{ mcapUsd: 10000, sellPct: 25 }, { mcapUsd: 20000, sellPct: 25 }, { mcapUsd: 30000, sellPct: 25 }],
    moonbagPct: 0,
    stallMinutes: 20,
    stallAboveEntryPct: 0,
    maxCurvePct: 100,
    minSellGapMs: 0,
    ...overrides
  };
}

function harness(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-exit-'));
  const file = path.join(dir, 'live-exit-ladder.json');
  let live = overrides.live === true;
  let clock = overrides.now || 1_000_000;
  const sells = [];
  let active = 0;
  let maxActive = 0;
  const holdings = overrides.holdings || (() => 100);
  const ladder = createLiveExitLadder({
    file,
    now: () => clock,
    isLive: () => live,
    isBlocked: isBlockedAddress,
    ladderParams: () => (overrides.params ? overrides.params() : levels()),
    holding: async (address) => holdings(address),
    sell: async (request) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      sells.push({ ...request, at: clock });
      await new Promise(resolve => setTimeout(resolve, 15));
      active -= 1;
      const implied = holdings(request.address) * (request.pct / 100);
      if (overrides.fail) throw new Error('network down');
      return {
        success: true,
        unconfirmed: false,
        results: [{
          address: request.address,
          tokensSold: implied,
          txSignature: `sig-${request.address.slice(0, 6)}`
        }]
      };
    }
  });
  return {
    ladder,
    file,
    sells,
    maxActive: () => maxActive,
    setLive(next) { live = next === true; },
    setNow(value) { clock = value; }
  };
}

const quote = { mcapUsd: 12000, liquiditySol: 50, priceSol: 0.001 };

describe('live exit ladder', () => {
  test('sells in LIVE with the toggle on, pauses in SIM, and keeps the position', async () => {
    const bot = harness({ live: false });
    bot.ladder.setEnabled(true);
    bot.ladder.attach({
      mint: MINT,
      symbol: 'CAT',
      source: 'auto',
      wallets: [{ address: MASTER, tokens: 100 }, { address: SUB, tokens: 100 }]
    });
    const paused = await bot.ladder.review(MINT, quote);
    assert.equal(paused.paused, true);
    assert.equal(paused.executed, false);
    assert.equal(bot.sells.length, 0);
    assert.equal(bot.ladder.snapshot().positions.length, 1);
    assert.equal(bot.ladder.snapshot().paused, true);

    bot.setLive(true);
    const below = await bot.ladder.review(MINT, { ...quote, mcapUsd: 4000 });
    assert.equal(below.executed, false);
    assert.equal(bot.sells.length, 0);
    const sold = await bot.ladder.review(MINT, quote);
    assert.equal(sold.executed, true);
    assert.equal(bot.sells.length, 2);
    assert.equal(bot.maxActive(), 2);
    assert.equal(bot.sells[0].mint, MINT);
    assert.ok(bot.sells.every(row => row.pct <= 100));
    const view = bot.ladder.snapshot().positions[0];
    assert.match(view.history.map(row => row.signature).join(' '), /sig-/);
    assert.match(view.nextStep, /20000/);
    assert.ok(view.multiple > 1);

    bot.ladder.setEnabled(false);
    bot.setNow(quote && 1_200_000);
    const off = await bot.ladder.review(MINT, { ...quote, mcapUsd: 25000 });
    assert.equal(off.enabled, false);
    assert.equal(bot.sells.length, 2);
    assert.equal(bot.ladder.snapshot().positions.length, 1);
  });

  test('a reloaded book stays quiet in simulation and sells again in LIVE', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'live-exit-boot-')), 'book.json');
    let live = false;
    const make = (isLive) => createLiveExitLadder({
      file,
      now: () => 5_000_000,
      isLive,
      ladderParams: () => levels(),
      holding: async () => 80,
      sell: async (request) => ({
        success: true,
        results: [{ address: request.address, tokensSold: 20, txSignature: 'sig-boot' }]
      })
    });
    const started = make(() => true);
    started.setEnabled(true);
    started.attach({ mint: MINT, symbol: 'CAT', wallets: [{ address: MASTER, tokens: 80 }] });
    const booted = make(() => live);
    assert.equal(booted.snapshot().enabled, true);
    assert.equal(booted.snapshot().paused, true);
    assert.equal(booted.snapshot().positions[0].mint, MINT);
    const quiet = await booted.review(MINT, quote);
    assert.equal(quiet.paused, true);
    live = true;
    const resumed = await booted.review(MINT, quote);
    assert.equal(resumed.executed, true);
    assert.equal(resumed.sells[0].signature, 'sig-boot');
  });

  test('never sells more than the wallet holds, and a manual sell shrinks the bag', async () => {
    const bags = { [MASTER]: 10 };
    const bot = harness({
      live: true,
      holdings: (address) => bags[address]
    });
    bot.ladder.setEnabled(true);
    bot.ladder.attach({
      mint: MINT,
      symbol: 'CAT',
      wallets: [{ address: MASTER, tokens: 100 }]
    });
    await bot.ladder.review(MINT, quote);
    assert.equal(bot.sells.length, 1);
    const soldTokens = bags[MASTER] * (bot.sells[0].pct / 100);
    assert.ok(soldTokens <= bags[MASTER]);
    assert.ok(soldTokens < 25);

    const again = harness({ live: true, holdings: () => 100 });
    again.ladder.setEnabled(true);
    again.ladder.attach({
      mint: MINT,
      symbol: 'DOG',
      wallets: [{ address: MASTER, tokens: 100 }]
    });
    again.ladder.noteManualSell(MINT, MASTER, 90);
    assert.equal(again.ladder.snapshot().positions[0].wallets[0].remainingTokens, 10);
    await again.ladder.review(MINT, quote);
    const manualTokens = 10 * (again.sells[0].pct / 100);
    assert.ok(manualTokens <= 10);
    assert.ok(manualTokens < 25);
  });

  test('ignores the leaked wallet and uses the edited ladder levels', async () => {
    const params = levels();
    const bot = harness({
      live: true,
      params: () => params
    });
    bot.ladder.setEnabled(true);
    bot.ladder.attach({
      mint: MINT,
      symbol: 'CAT',
      wallets: [{ address: MASTER, tokens: 100 }, { address: LEAKED, tokens: 100 }]
    });
    assert.equal(bot.ladder.snapshot().positions[0].wallets.length, 1);
    params.milestones = [{ mcapUsd: 50000, sellPct: 25 }, { mcapUsd: 80000, sellPct: 25 }, { mcapUsd: 90000, sellPct: 25 }];
    const quiet = await bot.ladder.review(MINT, quote);
    assert.equal(quiet.executed, false);
    assert.equal(bot.sells.length, 0);
    params.milestones = [{ mcapUsd: 10000, sellPct: 25 }, { mcapUsd: 20000, sellPct: 25 }, { mcapUsd: 30000, sellPct: 25 }];
    const sold = await bot.ladder.review(MINT, quote);
    assert.equal(sold.executed, true);
    assert.equal(bot.sells.length, 1);
    assert.equal(bot.sells[0].address, MASTER);

    const shared = normalizeLadderSettings(params);
    const sim = planExit({
      ladder: { ...shared, enabled: true },
      state: freshState(),
      mcapUsd: quote.mcapUsd,
      liquiditySol: quote.liquiditySol,
      priceSol: quote.priceSol,
      positionTokens: 100,
      now: 1
    });
    assert.equal(sim.action, 'sell');
  });

  test('arming live auto-launch turns the ladder on and disarming does not turn it off', () => {
    let enabled = false;
    const bot = createAutoLauncher({
      isSimulation: () => false,
      now: () => Date.parse('2026-06-01T12:00:00Z'),
      metaBriefFile: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'arm-ladder-')), 'brief.json'),
      onLiveArm: () => { enabled = true; }
    });
    assert.equal(enabled, false);
    bot.setLiveArmed(true, { confirm: true });
    assert.equal(enabled, true);
    bot.setLiveArmed(false);
    assert.equal(enabled, true);
    bot.noteSimulationMode(true);
    assert.equal(enabled, true);
  });

  test('the dashboard exposes the shared ladder inputs, live toggle, and attach button', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
    const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
    for (const id of ['ladderMcap1', 'ladderSell1', 'ladderMoonbag', 'ladderStall', 'ladderCurve', 'ladderGap', 'liveExitEnabled', 'attachLiveExit', 'liveExitList']) {
      assert.match(html, new RegExp(`id="${id}"`));
    }
    assert.match(app, /\/api\/live-exit\/settings/);
    assert.match(app, /\/api\/live-exit\/attach/);
    assert.match(app, /\[Live exit\]/);
    assert.match(server, /withWalletGate\(\[address\], 'sell'/);
    assert.match(server, /fromLadder: true/);
    assert.match(server, /onLiveArm:/);
  });
});
