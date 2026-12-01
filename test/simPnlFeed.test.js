const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const { Keypair } = require('@solana/web3.js');

process.env.WALLETS_FILE = path.join(os.tmpdir(), `sim-pnl-${process.pid}.json`);
const walletManager = require('../src/walletManager');
const tradingEngine = require('../src/tradingEngine');
const pumpfun = require('../src/pumpfun');

const MINT = 'F9CwhBgSsEJuCigbodtUH257EqQpRSzKLKwHPPKNpump';

function curveTick(solRaw, tokenRaw) {
  const priceSol = (solRaw / 1e9) / (tokenRaw / 1e6);
  return {
    mint: MINT,
    priceSol,
    marketCapSol: priceSol * 1_000_000_000,
    progressPct: 25,
    realSol: solRaw / 1e9,
    virtualSolReserves: solRaw,
    virtualTokenReserves: tokenRaw,
    complete: false,
    source: 'Helius bonding curve'
  };
}

test('sim trades and price ticks push PNL_UPDATE without mixing live positions', async () => {
  const events = [];
  const master = walletManager.masterWallet.publicKey.toBase58();
  const sub = walletManager.subWallets[0] && walletManager.subWallets[0].publicKey.toBase58();
  const previous = {
    portal: tradingEngine.connectPumpPortal,
    mintChange: tradingEngine.onMintChange,
    snapshot: tradingEngine.onChainSnapshot,
    safety: tradingEngine.safetyBlock,
    gate: tradingEngine.entryGate,
    dex: pumpfun.getTokenDexInfo,
    broadcaster: tradingEngine.wsBroadcaster,
    mode: walletManager.simulationMode
  };
  walletManager.setSimulationMode(true);
  tradingEngine.connectPumpPortal = () => {};
  tradingEngine.onMintChange = () => {};
  tradingEngine.onChainSnapshot = null;
  tradingEngine.safetyBlock = () => null;
  tradingEngine.entryGate = async () => ({ action: 'allow' });
  pumpfun.getTokenDexInfo = async () => null;
  tradingEngine.setBroadcaster((event) => events.push(event));
  try {
    tradingEngine.setActiveToken(MINT);
    tradingEngine.curve = {
      mint: MINT,
      complete: false,
      progressPct: 10,
      realSol: 30,
      virtualSolReserves: 30_000_000_000,
      virtualTokenReserves: 1_073_000_000_000_000,
      priceSol: 30 / 1_073_000_000
    };
    const bought = await tradingEngine.executeBuy({ solAmount: 0.05, walletAddresses: [master] });
    assert.equal(bought.success, true);
    const buyPnl = events.filter((event) => event.type === 'PNL_UPDATE').pop();
    assert.ok(buyPnl, 'a sim buy emits PNL_UPDATE');
    assert.equal(buyPnl.payload.mint, MINT);
    assert.equal(buyPnl.payload.simulation, true);
    assert.ok(buyPnl.payload.total.tokens > 0);

    events.length = 0;
    tradingEngine.ingestCurvePrice(curveTick(42_000_000_000, 900_000_000_000_000));
    const ticked = events.filter((event) => event.type === 'PNL_UPDATE').pop();
    assert.ok(ticked, 'a price tick emits PNL_UPDATE');
    const stats = await tradingEngine.getLiveStats();
    const total = ticked.payload.total;
    assert.equal(total.valueSol, stats.currentSolValue);
    assert.equal(total.pnlSol, stats.pnlSol);
    assert.equal(total.pnlPct, stats.pnlPct);
    assert.equal(total.unrealizedSol, stats.pnlSol);
    assert.equal(total.costBasisSol, stats.totalSolInvested);
    assert.notEqual(total.valueSol, buyPnl.payload.total.valueSol);

    const held = total.tokens;
    events.length = 0;
    const sold = await tradingEngine.executeSell({ pct: 50, walletAddresses: [master] });
    assert.equal(sold.success, true);
    const afterSell = events.filter((event) => event.type === 'PNL_UPDATE').pop();
    assert.ok(afterSell, 'a sim sell emits PNL_UPDATE');
    assert.ok(afterSell.payload.total.tokens > 0);
    assert.ok(afterSell.payload.total.tokens < held);
    assert.notEqual(afterSell.payload.total.realizedSol, 0);

    if (sub) {
      const beforeLeak = afterSell.payload.total.tokens;
      tradingEngine.positions.set(sub, {
        tokens: 9_000_000,
        solInvested: 4,
        costKnown: true,
        source: 'live'
      });
      events.length = 0;
      tradingEngine.ingestCurvePrice(curveTick(42_000_000_000, 900_000_000_000_000));
      const isolated = events.filter((event) => event.type === 'PNL_UPDATE').pop();
      assert.equal(isolated.payload.total.tokens, beforeLeak);
      tradingEngine.positions.delete(sub);
    }

    walletManager.setSimulationMode(false);
    events.length = 0;
    tradingEngine.noteOnChainTokens(master, MINT, 42);
    tradingEngine.noteMarketPrice(MINT, 0.002, { simulated: false });
    const live = events.filter((event) => event.type === 'PNL_UPDATE').pop();
    assert.ok(live);
    assert.equal(live.payload.simulation, undefined);
    assert.equal(live.payload.total.tokens, 42);
    assert.ok(Math.abs(live.payload.total.valueSol - 42 * 0.002) < 1e-9);
    const other = Keypair.generate().publicKey.toBase58();
    events.length = 0;
    tradingEngine.noteMarketPrice(MINT, 0.002, { simulated: false });
    tradingEngine.publishPnl(other);
    assert.equal(events.filter((event) => event.payload && event.payload.mint === other).length, 0);
  } finally {
    tradingEngine.connectPumpPortal = previous.portal;
    tradingEngine.onMintChange = previous.mintChange;
    tradingEngine.onChainSnapshot = previous.snapshot;
    tradingEngine.safetyBlock = previous.safety;
    tradingEngine.entryGate = previous.gate;
    pumpfun.getTokenDexInfo = previous.dex;
    tradingEngine.setBroadcaster(previous.broadcaster);
    tradingEngine.stopPumpFeed();
    tradingEngine.activeToken = null;
    tradingEngine.positions.clear();
    tradingEngine.curve = null;
    tradingEngine.priceSol = null;
    tradingEngine.priceMint = null;
    walletManager.setSimulationMode(previous.mode !== false);
  }
});
