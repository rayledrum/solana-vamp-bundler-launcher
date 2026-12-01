const test = require('node:test');
const assert = require('node:assert/strict');
const { Keypair, PublicKey } = require('@solana/web3.js');
const { CurveFeed, BONDING_CURVE_DISCRIMINATOR } = require('../src/curveFeed');
const { PumpSwapFeed } = require('../src/pumpSwap');
const { readOnlyFeedsForMint, accountFeedEnabled } = require('../src/chartFeedMode');
const ChartFeed = require('../public/js/chartFeed');
const tradingEngine = require('../src/tradingEngine');

const PROGRAM = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');

function fakeConnection() {
  let next = 1;
  return {
    removedAccounts: [],
    removedLogs: [],
    accountHandlers: [],
    onAccountChange(_key, handler) {
      const id = next;
      next += 1;
      this.accountHandlers.push(handler);
      return id;
    },
    removeAccountChangeListener(id) {
      this.removedAccounts.push(id);
    },
    onLogs() {
      const id = next;
      next += 1;
      return id;
    },
    removeOnLogsListener(id) {
      this.removedLogs.push(id);
    }
  };
}

function curveAccount(priceSol) {
  const tokenUi = 1_000_000;
  const solUi = priceSol * tokenUi;
  const buf = Buffer.alloc(49);
  BONDING_CURVE_DISCRIMINATOR.copy(buf, 0);
  buf.writeBigUInt64LE(BigInt(tokenUi * 1e6), 8);
  buf.writeBigUInt64LE(BigInt(Math.round(solUi * 1e9)), 16);
  buf.writeBigUInt64LE(793_100_000_000_000n, 24);
  buf.writeBigUInt64LE(5_000_000_000n, 32);
  buf.writeBigUInt64LE(1_000_000_000_000_000n, 40);
  buf[48] = 0;
  return { data: buf };
}

test('read-only chart sockets follow a real mint in simulation and skip a local sim mint', () => {
  assert.equal(readOnlyFeedsForMint({ mint: 'real', localSim: false }), true);
  assert.equal(readOnlyFeedsForMint({ mint: 'paper', localSim: true }), false);
  assert.equal(readOnlyFeedsForMint({ mint: '', localSim: false }), false);
  assert.equal(accountFeedEnabled(true), false);
  assert.equal(accountFeedEnabled(false), true);

  const connection = fakeConnection();
  const real = Keypair.generate().publicKey.toBase58();
  const localMint = Keypair.generate().publicKey.toBase58();
  const live = new CurveFeed({
    connection,
    programId: PROGRAM,
    isLive: () => readOnlyFeedsForMint({ mint: real, localSim: false })
  });
  live.start();
  live.setMint(real);
  assert.ok(live.accountSub);
  assert.ok(live.logsSub);
  live.stop();

  const before = connection.accountHandlers.length;
  const local = new CurveFeed({
    connection,
    programId: PROGRAM,
    isLive: () => readOnlyFeedsForMint({ mint: localMint, localSim: true })
  });
  local.start();
  local.setMint(localMint);
  assert.equal(local.accountSub, null);
  assert.equal(local.logsSub, null);
  assert.equal(connection.accountHandlers.length, before);
});

test('PumpSwap does not subscribe a local sim mint and a real sim mint still does', async () => {
  let calls = 0;
  const blocked = new PumpSwapFeed({
    connection: {
      onAccountChange() { calls += 1; return 1; },
      onLogs() { calls += 1; return 2; },
      async getAccountInfo() { throw new Error('should not read'); }
    },
    isLive: () => readOnlyFeedsForMint({ mint: 'paper', localSim: true }),
    schedule: () => 1
  });
  assert.equal(await blocked.start('paper'), false);
  assert.equal(calls, 0);
  assert.equal(blocked.running, false);
  assert.equal(blocked.subs.length, 0);
});

test('a dropped curve socket resubscribes the same mint without keeping the old listeners', () => {
  const connection = fakeConnection();
  const timers = [];
  connection._rpcWebSocket = {
    listeners: [],
    on(event, fn) { this.listeners.push({ event, fn }); },
    off() {}
  };
  const feed = new CurveFeed({
    connection,
    programId: PROGRAM,
    isLive: () => true,
    schedule: (fn) => {
      timers.push(fn);
      return timers.length;
    }
  });
  const mint = Keypair.generate().publicKey.toBase58();
  feed.start();
  feed.setMint(mint);
  const firstAccount = feed.accountSub;
  const firstLogs = feed.logsSub;
  assert.equal(connection._rpcWebSocket.listeners.length, 1);
  connection._rpcWebSocket.listeners[0].fn();
  assert.equal(timers.length, 1);
  timers[0]();
  assert.ok(connection.removedAccounts.includes(firstAccount));
  assert.ok(connection.removedLogs.includes(firstLogs));
  assert.notEqual(feed.accountSub, null);
  assert.notEqual(feed.accountSub, firstAccount);
  assert.equal(feed.mint, mint);
  feed.stop();
  assert.equal(feed.accountSub, null);
});

test('bonding-curve account updates publish a price immediately', () => {
  const connection = fakeConnection();
  const prices = [];
  const feed = new CurveFeed({
    connection,
    programId: PROGRAM,
    isLive: () => true,
    onPrice: (tick) => prices.push(tick)
  });
  const mint = Keypair.generate().publicKey.toBase58();
  feed.start();
  feed.setMint(mint);
  connection.accountHandlers[0](curveAccount(0.00003));
  assert.equal(prices.length, 1);
  assert.equal(prices[0].mint, mint);
  assert.ok(Math.abs(prices[0].priceSol - 0.00003) < 1e-9);
  assert.equal(prices[0].source, 'Helius bonding curve');
  feed.stop();
});

test('a quiet connected feed does not say it is reconnecting', () => {
  const feed = ChartFeed.create();
  ChartFeed.watch(feed, 1_000);
  ChartFeed.noteConnection(feed, true, 'browser');
  ChartFeed.noteConnection(feed, true, 'chart');
  const later = 1_000 + ChartFeed.GAP_MS * 4;
  assert.equal(ChartFeed.isReconnecting(feed, later), false);
  assert.equal(ChartFeed.feedStatus(feed, later).text, '');
  ChartFeed.noteConnection(feed, false, 'chart');
  assert.equal(ChartFeed.isReconnecting(feed, later), true);
  assert.equal(ChartFeed.feedStatus(feed, later).text, 'feed reconnecting');
  ChartFeed.noteConnection(feed, true, 'pumpportal');
  assert.equal(ChartFeed.isReconnecting(feed, later), false);
});

test('on-chain reserve jumps and clock skew do not freeze the next ticks', () => {
  const feed = ChartFeed.create();
  ChartFeed.noteConnection(feed, true, 'chart');
  ChartFeed.seed(feed, 0.00002, 10_000);
  const jump = ChartFeed.consider(feed, {
    price: 0.00007,
    reservePrice: 0.00007,
    onChain: true,
    now: 11_000,
    at: 10_600
  });
  assert.equal(jump.plot, true);
  assert.equal(jump.reason, 'ok');
  assert.equal(jump.price, 0.00007);

  const behind = ChartFeed.consider(feed, {
    price: 0.000075,
    reservePrice: 0.000075,
    onChain: true,
    now: 12_000,
    at: 9_500
  });
  assert.equal(behind.plot, true);
  assert.equal(behind.reason, 'ok');

  const ahead = ChartFeed.consider(feed, {
    price: 0.000081,
    reservePrice: 0.000081,
    onChain: true,
    now: 20_000,
    at: 80_000
  });
  assert.equal(ahead.plot, true);
  const after = ChartFeed.consider(feed, {
    price: 0.000082,
    reservePrice: 0.000082,
    onChain: true,
    now: 20_100,
    at: 19_000
  });
  assert.equal(after.plot, true);
  assert.equal(ChartFeed.isReconnecting(feed, 20_100 + ChartFeed.GAP_MS), false);

  const seconds = ChartFeed.consider(feed, {
    price: 0.000083,
    reservePrice: 0.000083,
    onChain: true,
    now: 1_700_000_100_000,
    at: 1_700_000_098
  });
  assert.equal(seconds.plot, true);

  const old = ChartFeed.consider(feed, {
    price: 0.00001,
    at: 1_000,
    now: 20_100
  });
  assert.equal(old.reason, 'stale');
  const still = ChartFeed.consider(feed, {
    price: 0.000084,
    reservePrice: 0.000084,
    onChain: true,
    now: 20_400,
    at: 20_300
  });
  assert.equal(still.plot, true);

  const third = ChartFeed.create();
  ChartFeed.seed(third, 0.00002, 1_000);
  const wild = ChartFeed.consider(third, { price: 0.00008, reservePrice: 0.00008, now: 2_000, at: 2_000 });
  assert.equal(wild.plot, false);
  assert.equal(wild.reason, 'outlier');
  const confirmed = ChartFeed.consider(third, { price: 0.00008, reservePrice: 0.00008, now: 2_100, at: 2_100 });
  assert.equal(confirmed.plot, true);
});

test('PumpPortal ticks do not clobber a live on-chain chart and resume when that socket drops', () => {
  const events = [];
  const previous = {
    broadcaster: tradingEngine.wsBroadcaster,
    mint: tradingEngine.activeToken,
    connected: tradingEngine.chartFeedConnected,
    curve: tradingEngine.curve
  };
  const mint = Keypair.generate().publicKey.toBase58();
  tradingEngine.setBroadcaster((msg) => events.push(msg));
  tradingEngine.activeToken = mint;
  tradingEngine.chartFeedConnected = false;
  tradingEngine.curve = null;
  try {
    tradingEngine.noteChartFeed({ channel: 'chart', connected: true, label: 'Helius bonding curve' });
    tradingEngine.ingestCurvePrice({
      mint,
      priceSol: 0.00003,
      marketCapSol: 30000,
      progressPct: 12,
      realSol: 4,
      source: 'Helius bonding curve'
    });
    tradingEngine.ingestExternalTrade({
      txType: 'buy',
      solAmount: 1,
      tokenAmount: 10000,
      priceSol: 0.00001,
      mint,
      source: 'PumpPortal',
      signature: 'portal-stale',
      timestamp: Date.now()
    });
    const portal = events.find((event) => event.payload && event.payload.signature === 'portal-stale');
    assert.equal(portal.payload.chartPrice, false);
    assert.equal(portal.payload.onChain, false);

    const curveTick = events.find((event) => event.payload && event.payload.priceOnly);
    assert.equal(curveTick.payload.onChain, true);
    assert.equal(curveTick.payload.chartPrice, true);
    assert.equal(curveTick.payload.priceSol, 0.00003);
    assert.equal(tradingEngine.latestChartTick().priceSol, 0.00003);

    tradingEngine.noteChartFeed({ channel: 'chart', connected: false, label: 'Helius bonding curve' });
    tradingEngine.ingestExternalTrade({
      txType: 'sell',
      solAmount: 0.4,
      tokenAmount: 10000,
      priceSol: 0.00004,
      mint,
      source: 'PumpPortal',
      signature: 'portal-fallback',
      timestamp: Date.now()
    });
    const fallback = events.find((event) => event.payload && event.payload.signature === 'portal-fallback');
    assert.equal(fallback.payload.chartPrice, true);
  } finally {
    tradingEngine.setBroadcaster(previous.broadcaster);
    tradingEngine.activeToken = previous.mint;
    tradingEngine.chartFeedConnected = previous.connected;
    tradingEngine.curve = previous.curve;
  }
});
