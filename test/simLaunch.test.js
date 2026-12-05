const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');

process.env.WALLETS_FILE = path.join(os.tmpdir(), `sim-launch-${process.pid}.json`);

const walletManager = require('../src/walletManager');
const bundler = require('../src/bundler');
const config = require('../src/config');
const { requireLaunchAmounts } = require('../src/validation');
const { preflightOutcome, clampedJitterBuy } = require('../public/js/bundleForm');

function quietRpc() {
  walletManager.connection.getMultipleAccountsInfo = async (keys) => keys.map(() => null);
}

function fundSim() {
  walletManager.setSimulationMode(true);
  quietRpc();
  walletManager.setSimSol(walletManager.masterWallet.publicKey.toBase58(), 15);
  walletManager.subWallets.forEach(wallet => {
    walletManager.setSimSol(wallet.publicKey.toBase58(), 0.2);
  });
}

describe('sim-mode launch and preflight', { concurrency: false }, () => {
  test('manual launch amounts are uncapped in sim and live and still reject a bad tip', () => {
    assert.equal(config.MAX_SOL_PER_TRADE, 0.1);
    assert.equal(config.MAX_SOL_PER_SESSION, 0.5);

    const live = requireLaunchAmounts({
      devSolBuy: 1.5,
      subWalletBuys: [0.4, 0.4],
      jitoTipSol: 0.005,
      simulation: false
    });
    assert.equal(live.simulation, false);
    assert.equal(live.devSolBuy, 1.5);
    assert.equal(live.tradedSol, 2.3);

    const sim = requireLaunchAmounts({
      devSolBuy: config.SIM_MAX_SOL_PER_TRADE + 1,
      subWalletBuys: [1, 1, 1],
      jitoTipSol: 0.005,
      simulation: true
    });
    assert.equal(sim.simulation, true);
    assert.equal(sim.devSolBuy, config.SIM_MAX_SOL_PER_TRADE + 1);
    assert.ok(sim.tradedSol > config.MAX_SOL_PER_SESSION);

    assert.throws(() => requireLaunchAmounts({
      devSolBuy: 0,
      subWalletBuys: [],
      jitoTipSol: 0.001,
      simulation: false
    }), /greater than 0/);

    assert.throws(() => requireLaunchAmounts({
      devSolBuy: 0.2,
      subWalletBuys: [0.15],
      jitoTipSol: 0.02,
      simulation: true
    }), /Jito tip exceeds the maximum/);
  });

  test('a validation error payload does not crash the preflight summary', () => {
    const crashed = preflightOutcome({ error: 'SOL amount exceeds the maximum of 0.1' }, { ok: false });
    assert.equal(crashed.level, 'error');
    assert.match(crashed.message, /exceeds the maximum of 0\.1/);
    assert.equal(crashed.message.includes("reading '0'"), false);

    const missing = preflightOutcome({ passed: false });
    assert.equal(missing.level, 'warning');
    assert.match(missing.message, /did not pass/);

    const listed = preflightOutcome({ passed: false, issues: ['Master balance unavailable'] });
    assert.equal(listed.message, 'Pre-flight issues: Master balance unavailable');

    const passed = preflightOutcome({ passed: true, totalBundleSol: 0.2, supplyPct: 1.2, issues: [] });
    assert.equal(passed.level, 'success');
    assert.match(passed.message, /0\.2 SOL/);
  });

  test('jitter cannot emit a buy above the active cap', () => {
    assert.equal(clampedJitterBuy(() => 1, 0.1), 0.1);
    assert.equal(clampedJitterBuy(() => 1, config.SIM_MAX_SOL_PER_TRADE), 0.13);
    assert.equal(clampedJitterBuy(() => 0, 0.1), 0.05);
  });

  test('sim preflight ignores a missing wallet list and a row without an address', async () => {
    fundSim();
    const originalMaster = walletManager.getMasterInfo.bind(walletManager);
    const originalSubs = walletManager.getSubWalletsInfo.bind(walletManager);
    walletManager.getMasterInfo = async () => ({
      address: walletManager.masterWallet.publicKey.toBase58(),
      balance: 15,
      simBalance: 15,
      liveBalance: null,
      liveError: null
    });
    try {
      walletManager.getSubWalletsInfo = async () => undefined;
      const missing = await bundler.preflightCheck({
        devSolBuy: 0.2,
        subWalletBuys: [0.15],
        jitoTipSol: 0.004
      });
      assert.equal(missing.simulation, true);
      assert.equal(missing.passed, false);
      assert.match(missing.issues[0], /does not exist/);

      walletManager.getSubWalletsInfo = async () => [{ solBalance: 0 }];
      const blank = await bundler.preflightCheck({
        devSolBuy: 0.05,
        subWalletBuys: [0.05],
        jitoTipSol: 0.002
      });
      assert.equal(blank.passed, false);
      assert.match(blank.issues.join(' '), /unknown/);

      walletManager.getSubWalletsInfo = async () => [{ address: 'SubWallet111', solBalance: 0.2 }];
      const ready = await bundler.preflightCheck({
        devSolBuy: 0.2,
        subWalletBuys: [0.15],
        jitoTipSol: 0.004
      });
      assert.equal(ready.passed, true);
      assert.equal(ready.devSolBuy, 0.2);
      assert.equal(ready.totalSubSol, 0.15);
    } finally {
      walletManager.getMasterInfo = originalMaster;
      walletManager.getSubWalletsInfo = originalSubs;
    }
  });

  test('master info does not index an undefined balance row list', async () => {
    fundSim();
    const original = walletManager.balanceBook.bind(walletManager);
    walletManager.balanceBook = async () => ({ totals: { simBalance: 15 } });
    try {
      const info = await walletManager.getMasterInfo();
      assert.equal(info.address, walletManager.masterWallet.publicKey.toBase58());
      assert.equal(info.balance, 15);
      const subs = await walletManager.getSubWalletsInfo();
      assert.equal(subs.length, walletManager.subWallets.length);
      assert.ok(subs.every(row => row.address && Number.isFinite(row.solBalance)));
    } finally {
      walletManager.balanceBook = original;
    }
  });

  test('a sim bundle above the old 0.1 cap launches, and live mode still refuses an unaffordable buy', async () => {
    fundSim();
    const lines = [];
    const original = console.log;
    console.log = (...args) => lines.push(args.join(' '));
    try {
      const launched = await bundler.launchBundle({
        tokenName: 'Paper',
        tokenSymbol: 'PAPER',
        devSolBuy: 0.2,
        subWalletBuys: [0.15],
        jitoTipSol: 0.004
      });
      assert.equal(launched.success, true);
      assert.equal(launched.simulation, true);
      assert.equal(launched.devBuy.sol, 0.2);
      assert.equal(launched.subWallets.length, 1);
      assert.equal(launched.subWallets[0].solSpent, 0.15);
      assert.match(launched.bundleId, /^jito_sim_/);

      fundSim();
      const standard = await bundler.launchStandard({
        tokenName: 'Plain',
        tokenSymbol: 'PLAIN',
        devSolBuy: 0.25,
        subWalletBuys: [0.1],
        priorityFeeSol: 0.0001
      });
      assert.equal(standard.success, true);
      assert.equal(standard.simulation, true);
      assert.equal(standard.devBuy.sol, 0.25);

      walletManager.setSimulationMode(false);
      walletManager.invalidateLiveBalances();
      await assert.rejects(
        () => bundler.launchBundle({
          tokenName: 'Live',
          tokenSymbol: 'LIVE',
          devSolBuy: 1.2,
          subWalletBuys: [0.4],
          jitoTipSol: 0.002
        }),
        /Preflight failed/
      );
    } finally {
      console.log = original;
      walletManager.setSimulationMode(true);
    }
  });
});
