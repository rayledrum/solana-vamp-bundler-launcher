const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('node:child_process');
const { Keypair, LAMPORTS_PER_SOL } = require('@solana/web3.js');
const bs58Raw = require('bs58');
const bs58 = bs58Raw.default || bs58Raw;

process.env.WALLETS_FILE = path.join(os.tmpdir(), `live-launch-${process.pid}.json`);

const config = require('../src/config');
const walletManager = require('../src/walletManager');
const bundler = require('../src/bundler');
const tradingEngine = require('../src/tradingEngine');
const { requireLaunchAmounts, requireSolTradeAmount } = require('../src/validation');
const { normalizeConfig } = require('../src/autoLauncher');
const { readBumpLimits } = require('../src/volumeStrategy');
const { assessLiveReadiness } = require('../src/liveReadiness');
const { sendAndConfirmVersioned, jitoRead, setJitoPoster } = require('../src/portalTx');
const { setLiveTradingOverride } = require('../src/rpc');
const { BLOCKED_ADDRESSES } = require('../src/walletBlocklist');

const LEAKED = 'FLAgPA3VzRhAC8auZAoS4FNeqah4vKuf5CEL49i2SMcy';

function quiet() {
  walletManager.setSimulationMode(true);
  tradingEngine.connectPumpPortal = () => {};
  tradingEngine.onMintChange = () => {};
  tradingEngine.entryGate = async () => ({ action: 'allow' });
  tradingEngine.safetyBlock = () => null;
  tradingEngine.curve = null;
}

function fundLive(lamports) {
  walletManager.invalidateLiveBalances();
  walletManager.connection.getMultipleAccountsInfo = async (keys) => keys.map(() => ({ lamports }));
}

describe('manual launch caps and live readiness', { concurrency: false }, () => {
  test('a fresh process still boots in simulation', () => {
    assert.equal(config.SIMULATION_MODE, true);
    const script = `
      process.env.LIVE_TRADING = 'true';
      process.env.SIMULATION_MODE = 'false';
      const config = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'config.js'))});
      if (config.SIMULATION_MODE !== true) process.exit(2);
      process.stdout.write('sim');
    `;
    const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /sim/);
  });

  test('launch amounts above the old 0.1 and 0.5 caps pass in sim and live, and non-positive amounts do not', () => {
    for (const simulation of [true, false]) {
      const launch = requireLaunchAmounts({
        devSolBuy: 1.25,
        subWalletBuys: [0.8, 0.8],
        jitoTipSol: 0.004,
        simulation
      });
      assert.equal(launch.simulation, simulation);
      assert.equal(launch.devSolBuy, 1.25);
      assert.equal(launch.subWalletBuys[0], 0.8);
      assert.equal(launch.tradedSol, 2.85);
      assert.ok(launch.tradedSol > config.MAX_SOL_PER_SESSION);
      assert.ok(launch.devSolBuy > config.MAX_SOL_PER_TRADE);
      assert.throws(() => requireLaunchAmounts({
        devSolBuy: 0,
        subWalletBuys: [1],
        jitoTipSol: 0.001,
        simulation
      }), /greater than 0/);
      assert.throws(() => requireLaunchAmounts({
        devSolBuy: -1,
        subWalletBuys: [],
        jitoTipSol: 0.001,
        simulation
      }), /greater than 0/);
      assert.throws(() => requireLaunchAmounts({
        devSolBuy: 'nope',
        subWalletBuys: [],
        jitoTipSol: 0.001,
        simulation
      }), /finite number/);
    }
  });

  test('a live launch above the old caps proceeds when the wallets can pay and refuses when they cannot', async () => {
    quiet();
    walletManager.setSimulationMode(false);
    setLiveTradingOverride('allow');
    const originalBuild = bundler.buildChunkTransactions;
    const originalSend = bundler.sendBundle;
    let built = 0;
    let sent = 0;
    bundler.buildChunkTransactions = async () => {
      built += 1;
      throw new Error('stop-after-preflight');
    };
    bundler.sendBundle = async () => {
      sent += 1;
      throw new Error('sent');
    };
    try {
      fundLive(5 * LAMPORTS_PER_SOL);
      await assert.rejects(() => bundler.launchBundle({
        tokenName: 'Wide',
        tokenSymbol: 'WIDE',
        devSolBuy: 1.2,
        subWalletBuys: [0.4, 0.4],
        jitoTipSol: 0.004
      }), /stop-after-preflight/);
      assert.equal(built, 1);
      assert.equal(sent, 0);

      built = 0;
      fundLive(0.02 * LAMPORTS_PER_SOL);
      await assert.rejects(() => bundler.launchBundle({
        tokenName: 'Poor',
        tokenSymbol: 'POOR',
        devSolBuy: 1.2,
        subWalletBuys: [0.4],
        jitoTipSol: 0.004
      }), /Preflight failed/);
      assert.equal(built, 0);
      assert.equal(sent, 0);
    } finally {
      bundler.buildChunkTransactions = originalBuild;
      bundler.sendBundle = originalSend;
      setLiveTradingOverride(null);
      walletManager.setSimulationMode(true);
      delete walletManager.connection.getMultipleAccountsInfo;
      walletManager.invalidateLiveBalances();
    }
  });

  test('preflight counts a Jito tip for every bundle chunk', async () => {
    quiet();
    walletManager.connection.getMultipleAccountsInfo = async (keys) => keys.map(() => null);
    walletManager.setSimSol(walletManager.masterWallet.publicKey.toBase58(), 0.097);
    walletManager.subWallets.forEach(wallet => {
      walletManager.setSimSol(wallet.publicKey.toBase58(), 0.2);
    });
    const buys = walletManager.subWallets.map(() => 0.01);
    const tight = await bundler.preflightCheck({
      devSolBuy: 0.05,
      subWalletBuys: buys,
      jitoTipSol: 0.005
    });
    assert.equal(tight.passed, false);
    assert.match(tight.issues.join(' '), /needs/);

    walletManager.setSimSol(walletManager.masterWallet.publicKey.toBase58(), 0.2);
    const covered = await bundler.preflightCheck({
      devSolBuy: 0.05,
      subWalletBuys: buys,
      jitoTipSol: 0.005
    });
    assert.equal(covered.passed, true);
  });

  test('volume bumper and farm ride caps stay on the old limits while auto-launch accepts 2, 2, and 5', () => {
    assert.equal(config.MAX_SOL_PER_TRADE, 0.1);
    assert.equal(config.MAX_SOL_PER_SESSION, 0.5);
    assert.throws(() => requireSolTradeAmount(0.2), /maximum of 0\.1/);
    assert.throws(() => readBumpLimits({ maxPerTrade: 0.2, sessionBudget: 0.05 }, 0.01), /0\.1/);
    assert.ok(config.FARM_RIDE_MAX_SOL > 0);
    assert.ok(config.FARM_RIDE_MAX_SOL <= config.MAX_SOL_PER_TRADE);

    assert.equal(config.AUTO_LAUNCH_MAX_DEV_SOL, 2);
    assert.equal(config.AUTO_LAUNCH_MAX_SUB_SOL, 2);
    assert.equal(config.AUTO_LAUNCH_MAX_TOTAL_SOL, 5);
    assert.ok(config.AUTO_LAUNCH_MAX_DEV_SOL > config.MAX_SOL_PER_TRADE);
    assert.equal(normalizeConfig({ devBuySol: 2, subWalletCount: 0, subWalletBuySol: 0 }).devBuySol, 2);
    assert.equal(normalizeConfig({ devBuySol: 0.05, subWalletCount: 1, subWalletBuySol: 2 }).subWalletBuySol, 2);
    const atTotal = normalizeConfig({ devBuySol: 1, subWalletCount: 2, subWalletBuySol: 2 });
    assert.equal(atTotal.devBuySol + (atTotal.subWalletCount * atTotal.subWalletBuySol), 5);
    assert.throws(() => normalizeConfig({ devBuySol: 2.01, subWalletCount: 0, subWalletBuySol: 0 }), /devBuySol/);
    assert.throws(() => normalizeConfig({ devBuySol: 0.05, subWalletCount: 1, subWalletBuySol: 2.01 }), /subWalletBuySol/);
    assert.throws(
      () => normalizeConfig({ devBuySol: 2, subWalletCount: 2, subWalletBuySol: 2 }),
      /auto-launch total cap of 5/
    );
  });

  test('readiness reads balances and does not send, and a leaked master is a blocker', async () => {
    assert.equal(BLOCKED_ADDRESSES[0], LEAKED);
    let sends = 0;
    const methods = [];
    setJitoPoster(async (url, body) => {
      methods.push(body.method);
      if (body.method === 'sendBundle' || body.method === 'sendTransaction') {
        sends += 1;
        throw new Error('sent');
      }
      return { status: 200, data: { result: ['tip-account'] } };
    });
    try {
      const read = await jitoRead('getTipAccounts', []);
      assert.equal(read.data.result[0], 'tip-account');
      assert.deepEqual(methods, ['getTipAccounts']);

      const leaked = await assessLiveReadiness({
        simulation: true,
        rpcStatus: () => ({ active: 'Helius' }),
        getSlot: async () => 42,
        wallets: () => ({ master: LEAKED, subs: [] }),
        readBalances: async () => ({ values: { [LEAKED]: 10 }, error: null }),
        probeJito: async () => ({
          configured: true,
          reachable: true,
          endpoint: 'https://mainnet.block-engine.jito.wtf/api/v1/bundles'
        })
      });
      assert.equal(leaked.transactionsSent, 0);
      assert.equal(leaked.simulation, true);
      assert.equal(leaked.ready, false);
      assert.equal(leaked.master.blocked, true);
      assert.equal(leaked.master.address, LEAKED);
      assert.equal(leaked.rpc.provider, 'Helius');
      assert.equal(leaked.rpc.reachable, true);
      assert.equal(leaked.rpc.slot, 42);
      assert.equal(leaked.jito.configured, true);
      assert.match(leaked.blockers.join('\n'), new RegExp(LEAKED));
      assert.equal(sends, 0);

      const master = Keypair.generate().publicKey.toBase58();
      const sub = Keypair.generate().publicKey.toBase58();
      const funded = await assessLiveReadiness({
        simulation: true,
        rpcStatus: () => ({ active: 'Alchemy' }),
        getSlot: async () => 8,
        wallets: () => ({ master, subs: [sub] }),
        readBalances: async () => ({ values: { [master]: 2, [sub]: 1 }, error: null }),
        probeJito: async () => ({ configured: true, reachable: true, endpoint: 'https://example.invalid/bundles' })
      });
      assert.equal(funded.ready, true);
      assert.equal(funded.transactionsSent, 0);
      assert.equal(funded.rpc.provider, 'Alchemy');
      assert.equal(funded.master.canCoverTypicalBuy, true);
      assert.equal(funded.subs[0].canCoverTypicalBuy, true);
      assert.equal(funded.subs[0].liveBalanceSol, 1);
      assert.deepEqual(funded.blockers, []);
      assert.equal(sends, 0);

      methods.length = 0;
      const viaDefaultProbe = await assessLiveReadiness({
        simulation: true,
        rpcStatus: () => ({ active: 'Helius' }),
        getSlot: async () => 3,
        wallets: () => ({ master, subs: [sub] }),
        readBalances: async () => ({ values: { [master]: 2, [sub]: 1 }, error: null })
      });
      assert.deepEqual(methods, ['getTipAccounts']);
      assert.equal(viaDefaultProbe.transactionsSent, 0);
      assert.equal(viaDefaultProbe.jito.reachable, true);
      assert.equal(viaDefaultProbe.jito.configured, true);
      assert.equal(sends, 0);
    } finally {
      setJitoPoster(null);
    }
  });

  test('a blocklisted wallet cannot fund, launch, buy, or sell, and the refusal is not logged with a key', async () => {
    quiet();
    const mint = Keypair.generate().publicKey.toBase58();
    tradingEngine.setActiveToken(mint);
    const originalFetch = tradingEngine.portalFetch;
    let fetched = 0;
    tradingEngine.portalFetch = async () => {
      fetched += 1;
      throw new Error('sent');
    };
    const originalMaster = walletManager.masterWallet;
    const logs = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (...args) => logs.push(args.join(' '));
    console.error = (...args) => logs.push(args.join(' '));
    walletManager.masterWallet = { publicKey: { toBase58: () => LEAKED } };
    try {
      await assert.rejects(() => walletManager.disperseSol(0.2, false), /blocklisted/);
      await assert.rejects(() => bundler.launchBundle({
        tokenName: 'Blocked',
        tokenSymbol: 'BLK',
        devSolBuy: 1,
        subWalletBuys: [],
        jitoTipSol: 0.001
      }), /blocklisted/);
      await assert.rejects(
        () => tradingEngine.executeBuy({ solAmount: 1, walletAddresses: [LEAKED], manual: true }),
        /blocklisted/
      );
      await assert.rejects(
        () => tradingEngine.executeSell({ pct: 100, walletAddresses: [LEAKED] }),
        /blocklisted/
      );
      assert.equal(fetched, 0);
      const secret = bs58.encode(originalMaster.secretKey);
      assert.equal(logs.some(line => line.includes(secret)), false);
    } finally {
      tradingEngine.portalFetch = originalFetch;
      walletManager.masterWallet = originalMaster;
      console.log = originalLog;
      console.error = originalError;
    }
  });

  test('live sends confirm from signature status on the failover connection', async () => {
    const calls = [];
    const connection = {
      async sendRawTransaction() {
        calls.push('sendRawTransaction');
        return 'sig-live-1';
      },
      async getSignatureStatuses() {
        calls.push('getSignatureStatuses');
        return { value: [{ err: null, confirmationStatus: 'confirmed', confirmations: 1 }] };
      },
      async confirmTransaction() {
        throw new Error('mismatched blockhash confirm');
      },
      async getLatestBlockhash() {
        throw new Error('mismatched blockhash');
      }
    };
    const signature = await sendAndConfirmVersioned(connection, {
      serialize: () => Buffer.from([1, 2, 3]),
      message: { recentBlockhash: 'already-signed' }
    });
    assert.equal(signature, 'sig-live-1');
    assert.deepEqual(calls, ['sendRawTransaction', 'getSignatureStatuses']);
  });

  test('the dashboard exposes the readiness check and drops the old launch max', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
    const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
    assert.match(html, /id="liveReadiness"/);
    assert.match(html, /id="autoLaunchSpendHint"/);
    assert.match(html, /id="autoLaunchDevSol"[^>]*max="2"/);
    assert.match(html, /id="autoLaunchSubSol"[^>]*max="2"/);
    assert.doesNotMatch(html, /id="devSolBuy"[^>]*max=/);
    assert.match(app, /\/api\/live\/readiness/);
    assert.doesNotMatch(app, /dev\.max = cap/);
    const authAt = server.indexOf("app.use('/api', requireApiToken)");
    const routeAt = server.indexOf("app.get('/api/live/readiness'");
    assert.ok(authAt >= 0 && routeAt > authAt);
  });
});
