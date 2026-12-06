const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Keypair } = require('@solana/web3.js');

const ChartFeed = require('../public/js/chartFeed');
const { createSafetyChecks, safetyChecks } = require('../src/safetyChecks');
const { spotPrice } = require('../src/bondingCurve');
const tradingEngine = require('../src/tradingEngine');
const walletManager = require('../src/walletManager');

describe('local sim launch chart and safety', { concurrency: false }, () => {
  test('a local sim mint does not show feed reconnecting, and a stalled real mint still does', () => {
    const real = ChartFeed.create();
    ChartFeed.watch(real, 1000);
    const stalledAt = 1000 + ChartFeed.GAP_MS;
    assert.equal(ChartFeed.isReconnecting(real, stalledAt), true);
    const stalled = ChartFeed.feedStatus(real, stalledAt);
    assert.equal(stalled.reconnecting, true);
    assert.equal(stalled.text, 'feed reconnecting');
    assert.equal(ChartFeed.isReconnecting(real, 1000 + 1000), false);

    const sim = ChartFeed.create();
    const price = spotPrice(0.2);
    ChartFeed.markSimLaunch(sim, price, 1000);
    const later = 1000 + ChartFeed.GAP_MS * 4;
    assert.equal(ChartFeed.isReconnecting(sim, later), false);
    const local = ChartFeed.feedStatus(sim, later);
    assert.equal(local.reconnecting, false);
    assert.equal(local.text, 'SIM launch');
    assert.equal(local.source, 'Simulated');
    assert.equal(sim.lastPrice, price);

    ChartFeed.seed(sim, price * 1.01, later);
    assert.equal(sim.simulated, true);
    assert.equal(ChartFeed.feedStatus(sim, later + ChartFeed.GAP_MS).text, 'SIM launch');

    ChartFeed.watch(sim, later);
    assert.equal(sim.simulated, false);
    assert.equal(ChartFeed.feedStatus(sim, later + ChartFeed.GAP_MS).text, 'feed reconnecting');
  });

  test('a local sim mint skips Pump.fun and a real own launch still runs safety checks', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-safety-'));
    const calls = [];
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    const creator = Keypair.generate().publicKey.toBase58();
    const api = createSafetyChecks({
      blacklistFile: path.join(dir, 'blacklist.json'),
      launchedFile: path.join(dir, 'launched.json'),
      ttlMs: 60_000,
      minIntervalMs: 0,
      connection: {
        async getAccountInfo() { calls.push('rpc'); return null; },
        async getTokenSupply() { calls.push('supply'); return { value: { amount: '1' } }; },
        async getTokenLargestAccounts() { calls.push('holders'); return { value: [] }; },
        async getTokenAccountsByOwner() { calls.push('owner'); return { value: [] }; }
      },
      async fetchJson(url) {
        calls.push(String(url));
        if (String(url).includes('pump.fun')) throw new Error('HTTP 404 from frontend-api-v3.pump.fun');
        return { creator, created_timestamp: Date.now() - 3_600_000, pairs: [] };
      },
      candleLookup: async () => { calls.push('candles'); return null; },
      originLookup: async () => { calls.push('origin'); return { status: 'unknown', reason: 'not read' }; },
      sniperLookup: () => null,
      devLookup: () => null,
      fundingLookup: () => null,
      coordinationLookup: () => null,
      washLookup: () => null,
      holderLookup: () => null,
      ladderLookup: () => null,
      migrationLookup: () => null,
      kolShadowLookup: () => null,
      mcRunLookup: () => null,
      scaleOutLookup: () => null,
      bondingLookup: () => null,
      distributionLookup: () => null,
      topTraderLookup: () => null,
      serialLookup: () => null
    });
    try {
      const simMint = Keypair.generate().publicKey.toBase58();
      const price = spotPrice(0.35);
      api.noteOwnLaunch(simMint, { simulated: true, curveSol: 0.35, priceSol: price, symbol: 'SIM', name: 'Paper' });
      const report = await api.report(simMint);
      assert.equal(api.isSimLaunch(simMint), true);
      assert.deepEqual(calls, ['rpc']);
      assert.equal(warnings.some(line => /\[pump\]|HTTP 404/.test(line)), false);
      assert.equal(report.simulated, true);
      assert.equal(report.ownLaunch, true);
      assert.equal(report.label, 'Simulated launch — not on-chain');
      assert.match(report.checks[0].reason, /Simulated launch — not on-chain/);
      const chart = api.simLaunchChart(simMint, '5s', 1234);
      assert.equal(chart.simulated, true);
      assert.equal(chart.source, 'Simulated');
      assert.equal(chart.candles.length, 1);
      assert.equal(chart.candles[0].close, price);
      assert.equal(chart.symbol, 'SIM');

      const realMint = Keypair.generate().publicKey.toBase58();
      api.noteOwnLaunch(realMint);
      assert.equal(api.isSimLaunch(realMint), false);
      assert.equal(api.isOwnLaunch(realMint), true);
      const live = await api.report(realMint);
      assert.equal(live.ownLaunch, true);
      assert.equal(live.simulated, undefined);
      assert.ok(live.checks.length > 1);
      assert.ok(calls.length > 0);
      assert.ok(calls.some(item => item === 'origin' || item === 'candles' || item === 'rpc' || String(item).includes('rugcheck') || String(item).includes('pump.fun')));
    } finally {
      console.warn = originalWarn;
    }
  });

  test('the engine does not snapshot or subscribe a local sim mint, and still snapshots a real one', async () => {
    const simMint = Keypair.generate().publicKey.toBase58();
    const realMint = Keypair.generate().publicKey.toBase58();
    const originalIsSim = safetyChecks.isSimLaunch;
    const originalSnap = tradingEngine.onChainSnapshot;
    const snaps = [];
    walletManager.setSimulationMode(true);
    tradingEngine.onChainSnapshot = async (mint) => {
      snaps.push(mint);
      return null;
    };
    safetyChecks.isSimLaunch = (mint) => mint === simMint;
    try {
      tradingEngine.connectPumpPortal(simMint);
      assert.equal(tradingEngine.pumpWs, null);
      assert.equal(tradingEngine.requestChainSnapshot(simMint), null);
      assert.deepEqual(snaps, []);

      const pending = tradingEngine.requestChainSnapshot(realMint);
      assert.ok(pending);
      await pending;
      assert.deepEqual(snaps, [realMint]);
    } finally {
      safetyChecks.isSimLaunch = originalIsSim;
      tradingEngine.onChainSnapshot = originalSnap;
      tradingEngine.stopPumpFeed();
      walletManager.setSimulationMode(true);
    }
  });
});
