const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const { Keypair } = require('@solana/web3.js');

process.env.WALLETS_FILE = path.join(os.tmpdir(), `manual-size-${process.pid}.json`);
const walletManager = require('../src/walletManager');
const tradingEngine = require('../src/tradingEngine');
const config = require('../src/config');
const { setLiveTradingOverride } = require('../src/rpc');
const { requireManualSolAmount, requireSolTradeAmount, requireSellPct, ValidationError } = require('../src/validation');

function quiet() {
  walletManager.setSimulationMode(true);
  tradingEngine.connectPumpPortal = () => {};
  tradingEngine.onMintChange = () => {};
  tradingEngine.entryGate = async () => ({ action: 'allow' });
  tradingEngine.safetyBlock = () => null;
  tradingEngine.curve = null;
}

describe('manual trade size', () => {
  test('manual amounts stay positive and uncapped while automated amounts keep the trade cap', () => {
    assert.equal(requireManualSolAmount(25), 25);
    assert.equal(requireManualSolAmount('100'), 100);
    assert.equal(requireSolTradeAmount(100, { manual: true }), 100);
    assert.throws(() => requireManualSolAmount(0), ValidationError);
    assert.throws(() => requireManualSolAmount(-1), ValidationError);
    assert.throws(() => requireManualSolAmount(NaN), ValidationError);
    assert.throws(() => requireManualSolAmount('nope'), ValidationError);
    assert.throws(() => requireSolTradeAmount(25), /maximum of 0\.1/);
    assert.equal(requireSellPct(100), 100);
    assert.throws(() => requireSellPct(101), ValidationError);
  });

  test('a sim manual buy of 25 and 100 SOL ignores the trade and session caps', async () => {
    quiet();
    const address = walletManager.masterWallet.publicKey.toBase58();
    const mint = Keypair.generate().publicKey.toBase58();
    tradingEngine.setActiveToken(mint);
    walletManager.setSimSol(address, 200);
    tradingEngine.sessionSpentSol = config.MAX_SOL_PER_SESSION;

    const first = await tradingEngine.executeBuy({ solAmount: 25, walletAddresses: [address], manual: true });
    assert.equal(first.success, true);
    assert.equal(first.amountPerWallet, 25);
    assert.equal(walletManager.simBalanceOf(address), 175);
    assert.doesNotMatch(JSON.stringify(first), /maximum|Session spend/);

    tradingEngine.sessionSpentSol = config.MAX_SOL_PER_SESSION + 10;
    const second = await tradingEngine.executeBuy({ solAmount: 100, walletAddresses: [address], manual: true });
    assert.equal(second.success, true);
    assert.equal(second.amountPerWallet, 100);
    assert.equal(walletManager.simBalanceOf(address), 75);
  });

  test('manual buys still reject an empty, invalid, or unaffordable amount', async () => {
    quiet();
    const address = walletManager.masterWallet.publicKey.toBase58();
    const mint = Keypair.generate().publicKey.toBase58();
    tradingEngine.setActiveToken(mint);
    walletManager.setSimSol(address, 1);
    await assert.rejects(
      () => tradingEngine.executeBuy({ solAmount: 0, walletAddresses: [address], manual: true }),
      /greater than 0/
    );
    await assert.rejects(
      () => tradingEngine.executeBuy({ solAmount: 'nope', walletAddresses: [address], manual: true }),
      /finite number/
    );
    const denied = await tradingEngine.executeBuy({ solAmount: 25, walletAddresses: [address], manual: true });
    assert.equal(denied.success, false);
    assert.match(denied.error, /Insufficient SOL/);
    assert.equal(walletManager.simBalanceOf(address), 1);
  });

  test('a live manual buy passes validation when the wallet can cover it and the session is already over the cap', async () => {
    quiet();
    const address = walletManager.masterWallet.publicKey.toBase58();
    const mint = Keypair.generate().publicKey.toBase58();
    tradingEngine.setActiveToken(mint);
    const originalFetch = tradingEngine.portalFetch;
    walletManager.setSimulationMode(false);
    setLiveTradingOverride('allow');
    walletManager.liveBalanceCache = { at: Date.now(), key: 'manual', values: { [address]: 150 }, error: null };
    tradingEngine.sessionSpentSol = config.MAX_SOL_PER_SESSION + 4;
    let seen = null;
    tradingEngine.portalFetch = async (body) => {
      seen = body;
      throw new Error('stop-after-validate');
    };
    const previousMintCheck = tradingEngine.liveMintCheck;
    tradingEngine.liveMintCheck = async () => null;
    try {
      const live = await tradingEngine.executeBuy({ solAmount: 100, walletAddresses: [address], manual: true });
      assert.equal(seen.amount, 100);
      assert.equal(seen.action, 'buy');
      assert.match(live.error, /stop-after-validate/);
      assert.doesNotMatch(live.error, /maximum|Session spend/);

      walletManager.liveBalanceCache.values[address] = 1;
      seen = null;
      const poor = await tradingEngine.executeBuy({ solAmount: 100, walletAddresses: [address], manual: true });
      assert.equal(seen, null);
      assert.equal(poor.success, false);
      assert.match(poor.error, /Insufficient SOL/);
    } finally {
      tradingEngine.portalFetch = originalFetch;
      tradingEngine.liveMintCheck = previousMintCheck;
      setLiveTradingOverride(null);
      walletManager.setSimulationMode(true);
    }
  });

  test('a 100 percent manual sell closes a large position', async () => {
    quiet();
    const address = walletManager.masterWallet.publicKey.toBase58();
    const mint = Keypair.generate().publicKey.toBase58();
    const tokens = 8_000_000_000;
    tradingEngine.setActiveToken(mint, [{ address, tokens, sol: 40 }]);
    const sold = await tradingEngine.executeSell({ pct: 100, walletAddresses: [address] });
    assert.equal(sold.success, true);
    assert.equal(sold.results[0].tokensSold, tokens);
    assert.equal(tradingEngine.positions.get(address).tokens, 0);

    tradingEngine.positions.set(address, { tokens, solInvested: 40 });
    const cascade = await tradingEngine.executeCascadeSell(0, 100);
    assert.equal(cascade.success, true);
    assert.equal(tradingEngine.positions.get(address).tokens, 0);
  });

  test('an automated bumper buy above the trade cap is still refused', async () => {
    quiet();
    const mint = Keypair.generate().publicKey.toBase58();
    tradingEngine.setActiveToken(mint);
    assert.throws(() => tradingEngine.startVolumeBumper(25), /maximum of 0\.1/);
    assert.equal(tradingEngine.isBumping, false);
    const address = walletManager.masterWallet.publicKey.toBase58();
    await assert.rejects(
      () => tradingEngine.executeBuy({ solAmount: 1, walletAddresses: [address] }),
      /maximum of 0\.1/
    );
    walletManager.setSimSol(address, 1);
    tradingEngine.sessionSpentSol = config.MAX_SOL_PER_SESSION;
    const blocked = await tradingEngine.executeBuy({ solAmount: 0.01, walletAddresses: [address] });
    assert.equal(blocked.success, false);
    assert.match(blocked.error, /Session spend/);
  });
});
