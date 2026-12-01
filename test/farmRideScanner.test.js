const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { createAuthMiddleware } = require('../src/auth');
const { createFarmRideScanner, buildFarmCoins, EMPTY_MESSAGE, LIVE_MESSAGE } = require('../src/farmRideScanner');

const T0 = Date.parse('2026-06-01T12:00:00.000Z');

function eligibleCoin(mint, mcap, extra = {}) {
  return {
    mint,
    symbol: extra.symbol || 'FARM',
    name: extra.name || 'Farm Coin',
    mcapUsd: mcap,
    curveProgress: 20,
    graduated: false,
    clusterSold: extra.clusterSold === true,
    shadowSold: false,
    ladderDump: extra.ladderDump || null,
    scaleOut: extra.scaleOut || null,
    entry: {
      series: [{ time: T0 - 1000, mcapUsd: mcap / 2 }, { time: T0, mcapUsd: mcap }],
      now: T0,
      trades: extra.trades || [],
      clusterWallets: ['Bundle'],
      kolWallets: [],
      shadowWallets: [],
      bleed: { flagged: false },
      nonMigrator: { nonMigrator: false },
      curveProgress: 20,
      graduated: false,
      devExit: { fullyExited: false },
      serial: { linkedPriorCoins: [] },
      bonding: { flagged: false }
    }
  };
}

function scanner(coins, extra = {}) {
  let clock = extra.now || T0;
  let sim = extra.sim !== false;
  const file = extra.file || path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'farm-scan-')), 'farm-ride-sim.json');
  const book = createFarmRideScanner({
    isSimulation: () => sim,
    now: () => clock,
    readResearch: () => ({ coins }),
    stateFile: file,
    intervalMs: 60000,
    maxOpenPositions: extra.maxOpenPositions || 3,
    sessionCapSol: extra.sessionCapSol == null ? 0.25 : extra.sessionCapSol,
    maxSol: extra.maxSol || 0.02,
    ...extra.options
  });
  return {
    book,
    file,
    setNow(value) { clock = value; },
    setSim(value) { sim = value; }
  };
}

describe('sim farm-ride scanner', () => {
  test('boots stopped even when the saved file says running', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'farm-boot-')), 'farm-ride-sim.json');
    fs.writeFileSync(file, JSON.stringify({ running: true, open: [{ mint: 'Old', sizeSol: 0.02, remainingSol: 0.02 }], sessionSpentSol: 0.02 }));
    const { book } = scanner([], { file });
    const status = book.status();
    assert.equal(status.running, false);
    assert.equal(status.open.length, 1);
    assert.equal(status.open[0].mint, 'Old');
  });

  test('opens a sim position, caps the book, and does not re-enter for 24h', () => {
    const coins = ['A', 'B', 'C', 'D'].map(mint => eligibleCoin(mint, 20000, { symbol: mint, name: mint }));
    const { book } = scanner(coins, { maxOpenPositions: 3, sessionCapSol: 0.25 });
    const first = book.runOnce();
    assert.equal(first.running, false);
    assert.equal(first.stats.openCount, 3);
    assert.equal(first.open.length, 3);
    assert.equal(first.open[0].sizeSol, 0.02);
    assert.equal(first.open[0].entryMcapUsd, 20000);
    assert.ok(first.open[0].entryReasons.length);

    const tight = scanner(coins, { sessionCapSol: 0.02 });
    const capped = tight.book.runOnce();
    assert.equal(capped.stats.openCount, 1);
    assert.equal(capped.sessionSpentSol, 0.02);

    const again = book.runOnce();
    assert.equal(again.stats.openCount, 3);
    assert.equal(again.stats.trades, 0);
  });

  test('a stop loss closes the position and a scale-out sells half', () => {
    const stopped = eligibleCoin('Stop', 20000);
    const stopBook = scanner([stopped]);
    stopBook.book.runOnce();
    stopped.mcapUsd = 10000;
    const closed = stopBook.book.runOnce();
    assert.equal(closed.stats.openCount, 0);
    assert.equal(closed.stats.trades, 1);
    assert.equal(closed.stats.wins, 0);
    assert.equal(closed.stats.losses, 1);
    assert.equal(closed.stats.winRate, 0);
    assert.equal(closed.closed[0].pnlSol, -0.01);
    assert.equal(closed.closed[0].pnlPct, -50);
    assert.ok(closed.closed[0].exitReasons.includes('stop loss'));
    assert.equal(closed.closed[0].exitMcapUsd, 10000);

    const scaledCoin = eligibleCoin('Scale', 20000);
    const scaleBook = scanner([scaledCoin]);
    scaleBook.book.runOnce();
    scaledCoin.mcapUsd = 80000;
    scaledCoin.scaleOut = { flagged: true };
    const half = scaleBook.book.runOnce();
    assert.equal(half.stats.openCount, 1);
    assert.equal(half.open[0].remainingSol, 0.01);
    assert.equal(half.open[0].realizedSol, 0.03);
    assert.equal(half.stats.trades, 0);

    const cluster = eligibleCoin('Exit', 20000);
    const clusterBook = scanner([cluster]);
    clusterBook.book.runOnce();
    cluster.mcapUsd = 30000;
    cluster.clusterSold = true;
    const won = clusterBook.book.runOnce();
    assert.equal(won.stats.trades, 1);
    assert.equal(won.stats.wins, 1);
    assert.equal(won.stats.winRate, 1);
    assert.equal(won.closed[0].pnlSol, 0.01);
    assert.equal(won.closed[0].pnlPct, 50);
    assert.ok(won.closed[0].exitReasons.includes('first cluster sell'));
    cluster.mcapUsd = 40000;
    cluster.clusterSold = false;
    const skipped = clusterBook.book.runOnce();
    assert.equal(skipped.stats.openCount, 0);
    assert.equal(skipped.stats.trades, 1);
  });

  test('live mode records an alert and does not open or close', () => {
    const coin = eligibleCoin('Live', 20000);
    const { book } = scanner([coin], { sim: false });
    const status = book.runOnce();
    assert.equal(status.mode, 'live');
    assert.equal(status.stats.openCount, 0);
    assert.equal(status.stats.trades, 0);
    assert.equal(status.lastMessage, LIVE_MESSAGE);
    assert.ok(status.alerts.length > 0);
  });

  test('missing research files do not crash', () => {
    const { book } = scanner([]);
    const status = book.runOnce();
    assert.equal(status.scannedCount, 0);
    assert.equal(status.lastMessage, EMPTY_MESSAGE);
    assert.equal(status.stats.openCount, 0);
  });

  test('collected jsonl rows become a farm-ride context', () => {
    const launchedAt = new Date(T0 - 60 * 1000).toISOString();
    const coins = buildFarmCoins({
      launches: [{ mint: 'MintA', name: 'Cat', symbol: 'CAT', launchedAt }],
      snapshots: [
        { mint: 'MintA', atMin: 0, mcapUsd: 10000, curveProgress: 10, graduated: false },
        { mint: 'MintA', atMin: 1, mcapUsd: 20000, curveProgress: 20, graduated: false }
      ],
      tapes: [{ mint: 'MintA', trades: [] }],
      coordination: [{ mint: 'MintA', clusters: [{ wallets: ['Bundle'] }] }],
      kolShadows: [{ mint: 'MintA', wallets: [] }],
      devExits: [{ mint: 'MintA', fullyExited: false }],
      bonding: [{ mint: 'MintA', flagged: false }],
      nonMigrators: [{ mint: 'MintA', nearMigration: false, curveProgress: 20, graduated: false }],
      ladderDumps: [{ mint: 'MintA', flagged: false }],
      scaleOuts: [{ mint: 'MintA', flagged: false }],
      serialDevs: [{ mint: 'MintA', linkedPriorCoins: [] }],
      kolWallets: []
    }, T0, 2 * 60 * 60 * 1000);
    assert.equal(coins.length, 1);
    assert.equal(coins[0].symbol, 'CAT');
    assert.equal(coins[0].mcapUsd, 20000);
    const { book } = scanner(coins);
    const status = book.runOnce();
    assert.equal(status.stats.openCount, 1);
    assert.equal(status.open[0].symbol, 'CAT');
  });

  test('scanner routes require auth and the research card exposes the controls', async () => {
    const { book } = scanner([]);
    const app = express();
    app.use(express.json());
    app.use('/api', createAuthMiddleware('desk-token'));
    book.mountRoutes(app);
    const server = await new Promise((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      const denied = await fetch(`${base}/api/research/farm-ride/scanner`);
      assert.equal(denied.status, 401);
      const headers = { Authorization: 'Bearer desk-token', 'Content-Type': 'application/json' };
      const started = await fetch(`${base}/api/research/farm-ride/scanner/start`, { method: 'POST', headers, body: '{}' });
      const body = await started.json();
      assert.equal(started.status, 200);
      assert.equal(body.running, true);
      assert.equal(body.mode, 'sim');
      const stopped = await fetch(`${base}/api/research/farm-ride/scanner/stop`, { method: 'POST', headers, body: '{}' });
      assert.equal((await stopped.json()).running, false);
      await fetch(`${base}/api/research/farm-ride/scanner/reset`, { method: 'POST', headers, body: '{}' });
    } finally {
      book.stop();
      await new Promise((resolve) => server.close(resolve));
    }
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
    assert.match(html, /id="farmRidePill"/);
    assert.match(html, /Run 1 Scan/);
    assert.match(html, /resetFarmRideScanner/);
    assert.match(html, /id="farmRideStats"/);
    assert.match(appJs, /function paintFarmRideScanner/);
    assert.match(appJs, /escapeHtml/);
    assert.match(appJs, /FARM_RIDE_UPDATE/);
    assert.match(serverSrc, /farmRideScanner\.mountRoutes\(app\)/);
    assert.match(serverSrc, /farmRideScanner\.start\(\)/);
    const authAt = serverSrc.indexOf("app.use('/api', requireApiToken)");
    const routeAt = serverSrc.indexOf('farmRideScanner.mountRoutes(app)');
    assert.ok(authAt > 0 && routeAt > authAt);
  });
});
