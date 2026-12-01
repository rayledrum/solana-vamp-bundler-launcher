const fs = require('fs');
const path = require('path');
const config = require('./config');
const { createStore } = require('./research/store');
const { loadKolList } = require('./research/distribution');
const { scoreFarmEntry, planFarmExit } = require('./research/farmRide');

const DEFAULT_FILE = path.join(__dirname, '..', 'data', 'farm-ride-sim.json');
const EMPTY_MESSAGE = 'No collected research tapes yet — start Launch Collector';
const LIVE_MESSAGE = 'Live mode: alerts only, farm-ride execution disabled';

function finite(value) {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : null;
}

function latestByMint(rows) {
  const map = new Map();
  (rows || []).forEach((row) => {
    if (row && row.mint) map.set(row.mint, row);
  });
  return map;
}

function groupByMint(rows) {
  const map = new Map();
  (rows || []).forEach((row) => {
    if (!row || !row.mint) return;
    const list = map.get(row.mint) || [];
    list.push(row);
    map.set(row.mint, list);
  });
  return map;
}

function researchHasRows(research) {
  if (!research) return false;
  if (Array.isArray(research.coins) && research.coins.length) return true;
  return ['launches', 'snapshots', 'tapes'].some(name => Array.isArray(research[name]) && research[name].length);
}

function seriesFrom(launch, snapshots) {
  const started = Date.parse(launch && launch.launchedAt);
  return (snapshots || []).slice().sort((a, b) => Number(a.atMin) - Number(b.atMin)).map((row) => {
    const direct = finite(row.time);
    const atMin = finite(row.atMin);
    const time = direct != null ? direct : (Number.isFinite(started) && atMin != null ? started + atMin * 60000 : null);
    return {
      time,
      mcapUsd: finite(row.mcapUsd),
      curveProgress: finite(row.curveProgress),
      graduated: row.graduated === true
    };
  }).filter(row => row.mcapUsd != null && row.time != null);
}

function clusterWalletsOf(row) {
  if (!row) return null;
  if (Array.isArray(row.clusterWallets)) return row.clusterWallets;
  if (!Array.isArray(row.clusters)) return null;
  return [...new Set(row.clusters.flatMap(item => (item && item.wallets) || []))];
}

function shadowWalletsOf(row) {
  if (!row) return null;
  if (Array.isArray(row.shadowWallets)) return row.shadowWallets;
  if (!Array.isArray(row.wallets)) return null;
  return row.wallets.map(item => (typeof item === 'string' ? item : item && item.wallet)).filter(Boolean);
}

function buildFarmCoins(research, now, windowMs) {
  if (research && Array.isArray(research.coins)) return research.coins.filter(Boolean);
  const launches = research && research.launches || [];
  const snaps = groupByMint(research && research.snapshots);
  const tapes = latestByMint(research && research.tapes);
  const coordination = latestByMint(research && research.coordination);
  const shadows = latestByMint(research && research.kolShadows);
  const devExits = latestByMint(research && research.devExits);
  const bonding = latestByMint(research && research.bonding);
  const nonMigrators = latestByMint(research && research.nonMigrators);
  const ladders = latestByMint(research && research.ladderDumps);
  const scaleOuts = latestByMint(research && research.scaleOuts);
  const serials = latestByMint(research && research.serialDevs);
  const kolWallets = Array.isArray(research && research.kolWallets) ? research.kolWallets : [];
  const start = now - windowMs;
  const coins = [];
  launches.forEach((launch) => {
    if (!launch || !launch.mint) return;
    const launchedAt = Date.parse(launch.launchedAt);
    if (!Number.isFinite(launchedAt) || launchedAt > now || launchedAt < start) return;
    const series = seriesFrom(launch, snaps.get(launch.mint) || []);
    if (series.length < 2) return;
    const last = series[series.length - 1];
    const tape = tapes.get(launch.mint) || {};
    const trades = Array.isArray(tape.trades) ? tape.trades : [];
    const clusterWallets = clusterWalletsOf(coordination.get(launch.mint));
    const shadowWallets = shadowWalletsOf(shadows.get(launch.mint));
    const devRow = devExits.get(launch.mint);
    const bondRow = bonding.get(launch.mint);
    const nonRow = nonMigrators.get(launch.mint);
    const ladderRow = ladders.get(launch.mint);
    const scaleRow = scaleOuts.get(launch.mint);
    const serialRow = serials.get(launch.mint);
    const cluster = new Set(clusterWallets || []);
    const shadowsSet = new Set(shadowWallets || []);
    coins.push({
      mint: launch.mint,
      symbol: launch.symbol || null,
      name: launch.name || null,
      mcapUsd: last.mcapUsd,
      curveProgress: last.curveProgress != null ? last.curveProgress : (nonRow && nonRow.curveProgress),
      graduated: last.graduated === true || (nonRow && nonRow.graduated === true),
      clusterSold: trades.some(row => row && row.side === 'sell' && cluster.has(row.wallet)),
      shadowSold: trades.some(row => row && row.side === 'sell' && shadowsSet.has(row.wallet)),
      entry: {
        series,
        now: last.time,
        trades,
        clusterWallets,
        kolWallets,
        shadowWallets,
        bleed: { flagged: false },
        nonMigrator: nonRow ? { nonMigrator: nonRow.nonMigrator === true || nonRow.nearMigration === true } : null,
        curveProgress: last.curveProgress != null ? last.curveProgress : (nonRow && finite(nonRow.curveProgress)),
        graduated: last.graduated === true,
        devExit: devRow || null,
        serial: serialRow ? { linkedPriorCoins: serialRow.linkedPriorCoins || [] } : null,
        bonding: bondRow ? { flagged: bondRow.flagged === true } : null
      }
    });
  });
  return coins;
}

function roundSol(value) {
  return Math.round(Number(value) * 1e8) / 1e8;
}

function createFarmRideScanner(options = {}) {
  const isSimulation = options.isSimulation || (() => false);
  const readResearch = options.readResearch || (() => ({}));
  const now = options.now || (() => Date.now());
  const score = options.scoreFarmEntry || scoreFarmEntry;
  const plan = options.planFarmExit || planFarmExit;
  const intervalMs = finite(options.intervalMs) || 30000;
  const maxOpen = finite(options.maxOpenPositions) || 3;
  const sessionCap = finite(options.sessionCapSol) == null ? 0.25 : finite(options.sessionCapSol);
  const maxSol = finite(options.maxSol) == null ? config.FARM_RIDE_MAX_SOL : finite(options.maxSol);
  const windowMs = finite(options.windowMs) || 2 * 60 * 60 * 1000;
  const dedupeMs = finite(options.dedupeMs) || 24 * 60 * 60 * 1000;
  const stateFile = options.stateFile || null;
  const onUpdate = typeof options.onUpdate === 'function' ? options.onUpdate : () => {};

  const state = {
    running: false,
    open: [],
    closed: [],
    alerts: [],
    sessionSpentSol: 0,
    lastScanAt: null,
    scannedCount: 0,
    lastMessage: '',
    timer: null,
    inFlight: false
  };

  function load() {
    if (!stateFile || !fs.existsSync(stateFile)) return;
    try {
      const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (!saved || typeof saved !== 'object') return;
      if (Array.isArray(saved.open)) state.open = saved.open;
      if (Array.isArray(saved.closed)) state.closed = saved.closed.slice(0, 50);
      if (Array.isArray(saved.alerts)) state.alerts = saved.alerts.slice(0, 20);
      const spent = finite(saved.sessionSpentSol);
      if (spent != null) state.sessionSpentSol = spent;
      if (saved.lastMessage) state.lastMessage = String(saved.lastMessage);
    } catch (err) { /* a bad file boots empty and stopped */ }
    state.running = false;
    state.timer = null;
  }

  function persist() {
    if (!stateFile) return;
    const body = {
      open: state.open,
      closed: state.closed.slice(0, 50),
      alerts: state.alerts.slice(0, 20),
      sessionSpentSol: state.sessionSpentSol,
      lastScanAt: state.lastScanAt,
      scannedCount: state.scannedCount,
      lastMessage: state.lastMessage
    };
    fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    const tmp = `${stateFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, stateFile);
  }

  function stats() {
    const closed = state.closed;
    const wins = closed.filter(row => Number(row.pnlSol) > 0).length;
    const losses = closed.filter(row => Number(row.pnlSol) <= 0).length;
    const net = closed.reduce((sum, row) => sum + (Number(row.pnlSol) || 0), 0);
    const avg = closed.length ? closed.reduce((sum, row) => sum + (Number(row.pnlPct) || 0), 0) / closed.length : null;
    return {
      trades: closed.length,
      wins,
      losses,
      winRate: closed.length ? wins / closed.length : null,
      netPnlSol: roundSol(net),
      avgPnlPct: avg == null ? null : Math.round(avg * 100) / 100,
      openCount: state.open.length
    };
  }

  function status() {
    const sim = isSimulation() === true;
    return {
      running: state.running,
      simulation: sim,
      mode: sim ? 'sim' : 'live',
      intervalMs,
      maxOpenPositions: maxOpen,
      sessionCapSol: sessionCap,
      maxSol,
      sessionSpentSol: roundSol(state.sessionSpentSol),
      lastScanAt: state.lastScanAt,
      scannedCount: state.scannedCount,
      lastMessage: state.lastMessage,
      stats: stats(),
      open: state.open.map(publicOpen),
      closed: state.closed.slice(0, 12),
      alerts: state.alerts.slice(0, 12)
    };
  }

  function publicOpen(row) {
    return {
      mint: row.mint,
      symbol: row.symbol,
      name: row.name,
      sizeSol: row.sizeSol,
      remainingSol: roundSol(row.remainingSol),
      entryMcapUsd: row.entryMcapUsd,
      lastMcapUsd: row.lastMcapUsd,
      enteredAt: row.enteredAt,
      entryReasons: row.entryReasons,
      realizedSol: roundSol(row.realizedSol || 0)
    };
  }

  function publish() {
    onUpdate(status());
  }

  function noteAlert(alert) {
    state.alerts.unshift({ at: now(), ...alert });
    if (state.alerts.length > 20) state.alerts.length = 20;
  }

  function closePosition(pos, mcap, at, reasons, hard) {
    const pnlSol = roundSol(pos.realizedSol || 0);
    const pnlPct = pos.sizeSol > 0 ? (pnlSol / pos.sizeSol) * 100 : 0;
    state.closed.unshift({
      mint: pos.mint,
      symbol: pos.symbol,
      name: pos.name,
      sizeSol: pos.sizeSol,
      entryMcapUsd: pos.entryMcapUsd,
      exitMcapUsd: mcap,
      pnlSol,
      pnlPct: Math.round(pnlPct * 100) / 100,
      enteredAt: pos.enteredAt,
      closedAt: at,
      exitReasons: reasons || [],
      hard: hard === true
    });
    if (state.closed.length > 50) state.closed.length = 50;
    state.open = state.open.filter(row => row.mint !== pos.mint);
  }

  function applyExit(pos, exitPlan, mcap, at) {
    const sellPct = Number(exitPlan.sellPct) || 0;
    if (!(sellPct > 0) || !(mcap > 0) || !(pos.entryMcapUsd > 0) || !(pos.remainingSol > 0)) return false;
    const portion = pos.remainingSol * (Math.min(100, sellPct) / 100);
    const pnlSol = portion * (mcap / pos.entryMcapUsd - 1);
    pos.realizedSol = (Number(pos.realizedSol) || 0) + pnlSol;
    pos.remainingSol = Math.max(0, pos.remainingSol - portion);
    pos.lastMcapUsd = mcap;
    if (exitPlan.state) {
      pos.exitState = {
        ...exitPlan.state,
        step: exitPlan.nextStep != null ? exitPlan.nextStep : exitPlan.state.step,
        lastSellAt: at,
        lastMcapUsd: mcap
      };
    }
    const finished = exitPlan.hard === true || sellPct >= 99.9 || pos.remainingSol <= 1e-8;
    if (finished) closePosition(pos, mcap, at, exitPlan.reasons, exitPlan.hard === true);
    return true;
  }

  function tradedRecently(mint, at) {
    if (state.open.some(row => row.mint === mint)) return true;
    return state.closed.some(row => row.mint === mint && at - Number(row.enteredAt || row.closedAt || 0) <= dedupeMs);
  }

  function runOnce() {
    if (state.inFlight) {
      return status();
    }
    state.inFlight = true;
    try {
      const at = now();
      const sim = isSimulation() === true;
      let research = {};
      try {
        research = readResearch() || {};
      } catch (err) {
        state.lastMessage = EMPTY_MESSAGE;
        state.lastScanAt = at;
        state.scannedCount = 0;
        persist();
        publish();
        return status();
      }
      const coins = buildFarmCoins(research, at, windowMs);
      state.scannedCount = coins.length;
      state.lastScanAt = at;
      if (!researchHasRows(research) && !coins.length) {
        state.lastMessage = EMPTY_MESSAGE;
        persist();
        publish();
        return status();
      }
      let opened = 0;
      let closed = 0;
      state.open.slice().forEach((pos) => {
        const coin = coins.find(row => row.mint === pos.mint);
        const mcap = coin && finite(coin.mcapUsd) != null ? coin.mcapUsd : pos.lastMcapUsd;
        const exitPlan = plan({
          entryMcapUsd: pos.entryMcapUsd,
          mcapUsd: mcap,
          enteredAt: pos.enteredAt,
          now: at,
          clusterSold: coin ? coin.clusterSold === true : false,
          shadowSold: coin ? coin.shadowSold === true : false,
          bleed: coin && coin.entry ? coin.entry.bleed : { flagged: false },
          ladderDump: coin && coin.ladderDump,
          scaleOut: coin && coin.scaleOut,
          nonMigrator: coin && coin.entry ? coin.entry.nonMigrator : null,
          curveProgress: coin ? coin.curveProgress : null,
          graduated: coin ? coin.graduated : false,
          positionTokens: pos.tokens,
          floorUsd: 1,
          state: pos.exitState || { step: 0, originalTokens: null },
          stopLossPct: pos.stopLossPct,
          maxHoldMs: pos.maxHoldMs
        });
        if (!exitPlan || exitPlan.action !== 'sell') {
          if (mcap != null) pos.lastMcapUsd = mcap;
          return;
        }
        if (!sim) {
          noteAlert({ kind: 'exit', mint: pos.mint, symbol: pos.symbol, message: LIVE_MESSAGE, reasons: exitPlan.reasons });
          return;
        }
        const before = state.open.length;
        applyExit(pos, exitPlan, mcap, at);
        if (state.open.length < before) closed += 1;
      });
      coins.forEach((coin) => {
        if (state.open.length >= maxOpen) return;
        if (tradedRecently(coin.mint, at)) return;
        if (!(finite(coin.mcapUsd) > 0)) return;
        const remaining = Math.max(0, sessionCap - state.sessionSpentSol);
        const decision = score({
          ...(coin.entry || {}),
          now: coin.entry && coin.entry.now != null ? coin.entry.now : at,
          sessionRemaining: remaining,
          maxSol
        });
        if (decision.eligible !== true || !(decision.sizeSol > 0)) return;
        if (!sim) {
          noteAlert({
            kind: 'entry',
            mint: coin.mint,
            symbol: coin.symbol,
            name: coin.name,
            message: LIVE_MESSAGE,
            reasons: decision.reasons
          });
          return;
        }
        const size = Math.min(decision.sizeSol, remaining, maxSol);
        if (!(size > 0)) return;
        state.open.push({
          mint: coin.mint,
          symbol: coin.symbol || null,
          name: coin.name || null,
          sizeSol: roundSol(size),
          remainingSol: roundSol(size),
          tokens: 100,
          entryMcapUsd: coin.mcapUsd,
          lastMcapUsd: coin.mcapUsd,
          enteredAt: at,
          entryReasons: decision.reasons || [],
          realizedSol: 0,
          exitState: { step: 0, originalTokens: null },
          ladderDump: coin.ladderDump || null,
          scaleOut: coin.scaleOut || null
        });
        state.sessionSpentSol = roundSol(state.sessionSpentSol + size);
        opened += 1;
      });
      state.lastMessage = sim
        ? (coins.length ? `Scanned ${coins.length}. Opened ${opened}. Closed ${closed}.` : EMPTY_MESSAGE)
        : LIVE_MESSAGE;
      persist();
      publish();
      return status();
    } finally {
      state.inFlight = false;
    }
  }

  function schedule() {
    if (state.timer) clearInterval(state.timer);
    if (!state.running) return;
    state.timer = setInterval(() => {
      try { runOnce(); } catch (err) { state.lastMessage = err.message; }
    }, intervalMs);
    if (state.timer.unref) state.timer.unref();
  }

  function start() {
    if (state.running) return status();
    state.running = true;
    runOnce();
    schedule();
    return status();
  }

  function stop() {
    state.running = false;
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
    persist();
    publish();
    return status();
  }

  function reset() {
    state.open = [];
    state.closed = [];
    state.alerts = [];
    state.sessionSpentSol = 0;
    state.scannedCount = 0;
    state.lastMessage = 'SIM farm-ride history cleared';
    persist();
    publish();
    return status();
  }

  function mountRoutes(app) {
    app.get('/api/research/farm-ride/scanner', (req, res) => {
      res.json({ success: true, ...status() });
    });
    app.post('/api/research/farm-ride/scanner/start', (req, res) => {
      res.json({ success: true, ...start() });
    });
    app.post('/api/research/farm-ride/scanner/stop', (req, res) => {
      res.json({ success: true, ...stop() });
    });
    app.post('/api/research/farm-ride/scanner/run-once', (req, res) => {
      res.json({ success: true, ...runOnce() });
    });
    app.post('/api/research/farm-ride/scanner/reset', (req, res) => {
      res.json({ success: true, ...reset() });
    });
  }

  load();

  return { start, stop, runOnce, reset, status, mountRoutes };
}

function defaultReadResearch() {
  const store = createStore();
  return {
    launches: store.readJsonl('launches.jsonl'),
    snapshots: store.readJsonl('snapshots.jsonl'),
    tapes: store.readJsonl('tapes.jsonl'),
    coordination: store.readJsonl('coordination.jsonl'),
    kolShadows: store.readJsonl('kol-shadows.jsonl'),
    devExits: store.readJsonl('dev-exits.jsonl'),
    bonding: store.readJsonl('bonding.jsonl'),
    nonMigrators: store.readJsonl('non-migrators.jsonl'),
    ladderDumps: store.readJsonl('ladder-dumps.jsonl'),
    scaleOuts: store.readJsonl('scale-outs.jsonl'),
    serialDevs: store.readJsonl('serial-devs.jsonl'),
    kolWallets: loadKolList()
  };
}

module.exports = {
  EMPTY_MESSAGE,
  LIVE_MESSAGE,
  buildFarmCoins,
  createFarmRideScanner,
  defaultReadResearch
};
