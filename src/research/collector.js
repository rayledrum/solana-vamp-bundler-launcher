const { pumpUrl, NEWEST_COINS_PATH, fetchNewestCoins } = require('../pumpApi');

const SNAPSHOT_MINUTES = [1, 5, 15, 30, 60, 240];
const COINS_PATH = NEWEST_COINS_PATH;
const GECKO_NEW_POOLS = 'https://api.geckoterminal.com/api/v2/networks/solana/new_pools?page=1&include=base_token,quote_token';
const DEX_LATEST_PROFILES = 'https://api.dexscreener.com/token-profiles/latest/v1';
const SOL_MINT = 'So11111111111111111111111111111111111111112';

function coinsPollUrl() {
  return pumpUrl(COINS_PATH);
}

function finite(value) {
  if (value == null || value === '') return null;
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : null;
}

function boolOrNull(value) {
  if (value === true || value === false) return value;
  return null;
}

function launchedMs(coin) {
  const raw = finite(coin && coin.created_timestamp);
  if (raw == null) return null;
  return raw < 1e12 ? raw * 1000 : raw;
}

function staticRecord(coin, extra = {}) {
  const ms = launchedMs(coin);
  const when = ms == null ? null : new Date(ms);
  return {
    mint: coin && coin.mint ? String(coin.mint) : null,
    name: coin && coin.name != null ? String(coin.name) : null,
    symbol: coin && coin.symbol != null ? String(coin.symbol) : null,
    description: coin && coin.description != null ? String(coin.description) : null,
    socials: {
      twitter: (coin && (coin.twitter || coin.x)) || null,
      telegram: (coin && coin.telegram) || null,
      website: (coin && coin.website) || null
    },
    launchedAt: when ? when.toISOString() : null,
    hourUtc: when ? when.getUTCHours() : null,
    weekdayUtc: when ? when.getUTCDay() : null,
    dev: (coin && coin.creator) || null,
    devHistory: extra.devHistory == null ? null : extra.devHistory,
    safetyScore: finite(extra.safetyScore),
    initialDevBuySol: finite(coin && (coin.initial_buy_sol != null ? coin.initial_buy_sol : coin.dev_buy_sol))
  };
}

function observationFromSources({ coin, candles, supplyUi, solUsd, curve, dex } = {}) {
  const fromCoin = finite(coin && coin.usd_market_cap);
  let mcapUsd = fromCoin;
  const supply = finite(supplyUi);
  const sol = finite(solUsd);
  if (mcapUsd == null && Array.isArray(candles) && candles.length && supply != null && sol != null) {
    const last = candles[candles.length - 1];
    const close = finite(last && (last.close != null ? last.close : last.c));
    if (close != null) mcapUsd = close * supply * sol;
  }
  if (mcapUsd == null && dex) mcapUsd = finite(dex.marketCap != null ? dex.marketCap : dex.fdv);
  let curveProgress = null;
  if (curve && curve.complete === true) curveProgress = 100;
  else if (curve && finite(curve.realTokenReserves) != null) {
    const { bondingProgress, DEFAULT_GLOBAL } = require('../bondingCurve');
    curveProgress = bondingProgress(curve.realTokenReserves, DEFAULT_GLOBAL.initialRealTokenReserves, false);
  }
  let graduated = null;
  if (coin && (coin.complete === true || coin.complete === false)) graduated = coin.complete;
  else if (curve && (curve.complete === true || curve.complete === false)) graduated = curve.complete;
  else if (dex && dex.dexId === 'pumpswap') graduated = true;
  else if (dex && dex.dexId === 'pumpfun') graduated = false;
  return {
    mcapUsd,
    curveProgress,
    graduated,
    buys: finite(coin && coin.buys),
    sells: finite(coin && coin.sells),
    uniqueBuyers: finite(coin && coin.unique_buyers),
    holderCount: finite(coin && coin.holder_count),
    top10Pct: finite(coin && coin.top10_pct),
    devHoldPct: finite(coin && coin.dev_hold_pct),
    devSold: coin && (coin.dev_sold === true || coin.dev_sold === false) ? coin.dev_sold : null
  };
}

function snapshotRecord(mint, atMin, obs = {}) {
  return {
    mint: mint || null,
    atMin,
    capturedAt: obs.capturedAt || new Date().toISOString(),
    mcapUsd: finite(obs.mcapUsd != null ? obs.mcapUsd : obs.usd_market_cap),
    curveProgress: finite(obs.curveProgress != null ? obs.curveProgress : obs.progress),
    graduated: boolOrNull(obs.graduated != null ? obs.graduated : obs.complete),
    buys: finite(obs.buys),
    sells: finite(obs.sells),
    uniqueBuyers: finite(obs.uniqueBuyers),
    holderCount: finite(obs.holderCount),
    top10Pct: finite(obs.top10Pct),
    devHoldPct: finite(obs.devHoldPct),
    devSold: boolOrNull(obs.devSold)
  };
}

async function ingestLaunches({ coins, store, enrich, now = Date.now() }) {
  const state = store.readState();
  const added = [];
  for (const coin of coins || []) {
    if (!coin || !coin.mint || state.mints[coin.mint]) continue;
    const ms = launchedMs(coin);
    let extra = { devHistory: null, safetyScore: null };
    if (enrich) {
      try {
        const got = await enrich(coin);
        extra = {
          devHistory: got && got.devHistory != null ? got.devHistory : null,
          safetyScore: got && got.safetyScore != null ? got.safetyScore : null
        };
      } catch (err) {
        extra = { devHistory: null, safetyScore: null };
      }
    }
    const row = staticRecord(coin, extra);
    store.append('launches.jsonl', row);
    state.mints[coin.mint] = {
      launchedAt: ms,
      snapshots: [],
      addedAt: now
    };
    added.push(row);
  }
  store.writeState(state);
  return added;
}

function dueSnapshots(state, now) {
  const due = [];
  for (const [mint, row] of Object.entries(state.mints || {})) {
    if (row.launchedAt == null) continue;
    const ageMin = (now - row.launchedAt) / 60000;
    const done = new Set(row.snapshots || []);
    for (const minute of SNAPSHOT_MINUTES) {
      if (ageMin + 1e-9 >= minute && !done.has(minute)) due.push({ mint, atMin: minute });
    }
  }
  return due;
}

async function takeDueSnapshots({ store, observe, now = Date.now(), pace }) {
  const state = store.readState();
  const due = dueSnapshots(state, now);
  const written = [];
  for (const item of due) {
    if (pace) await pace();
    let obs = {};
    try {
      obs = observe ? await observe(item.mint, item.atMin) : {};
    } catch (err) {
      const host = err && err.host ? ` ${err.host}` : '';
      console.error(`[collect] snapshot ${item.mint} failed${host}: ${err && err.message ? err.message : err}`);
      continue;
    }
    const row = snapshotRecord(item.mint, item.atMin, obs || {});
    store.append('snapshots.jsonl', row);
    const slot = state.mints[item.mint];
    slot.snapshots = (slot.snapshots || []).concat(item.atMin);
    written.push(row);
  }
  store.writeState(state);
  return written;
}

async function backfill({ coins, candlesFor, store, pace }) {
  const saved = [];
  const candleBook = {};
  for (const coin of coins || []) {
    if (pace) await pace();
    if (coin && coin.mint) {
      const state = store.readState();
      if (!state.mints[coin.mint]) {
        store.append('launches.jsonl', staticRecord(coin, {}));
        state.mints[coin.mint] = { launchedAt: launchedMs(coin), snapshots: [], backfilled: true };
        store.writeState(state);
      }
    }
    let candles = null;
    if (candlesFor && coin && coin.mint) {
      try {
        const rows = await candlesFor(coin.mint);
        candles = Array.isArray(rows) && rows.length ? rows : null;
      } catch (err) {
        candles = null;
      }
    }
    if (coin && coin.mint) candleBook[coin.mint] = candles;
    saved.push({ mint: coin && coin.mint, candles: candles ? candles.length : null });
  }
  store.writeJson('backfill-candles.json', candleBook);
  return saved;
}

function createPacer(minIntervalMs) {
  let last = 0;
  return async function pace() {
    const wait = minIntervalMs - (Date.now() - last);
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    last = Date.now();
  };
}

function finiteNumber(value) {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : null;
}

function solanaCoin(coin) {
  if (!coin || !coin.mint) return false;
  if (coin.chain_id && !String(coin.chain_id).startsWith('solana')) return false;
  return true;
}

function coinsFromGeckoPools(body) {
  const included = {};
  for (const item of (body && body.included) || []) included[item.id] = item.attributes || {};
  const rows = [];
  for (const pool of (body && body.data) || []) {
    const rel = pool.relationships || {};
    const baseId = rel.base_token && rel.base_token.data && rel.base_token.data.id;
    const quoteId = rel.quote_token && rel.quote_token.data && rel.quote_token.data.id;
    const base = included[baseId] || {};
    const quote = included[quoteId] || {};
    if (!base.address) continue;
    if (quote.address && quote.address !== SOL_MINT) continue;
    const attrs = pool.attributes || {};
    const created = attrs.pool_created_at ? Date.parse(attrs.pool_created_at) : null;
    rows.push({
      mint: base.address,
      name: base.name || null,
      symbol: base.symbol || null,
      image_uri: base.image_url || null,
      created_timestamp: Number.isFinite(created) ? created : null,
      usd_market_cap: finiteNumber(attrs.market_cap_usd != null ? attrs.market_cap_usd : attrs.fdv_usd),
      complete: null
    });
  }
  return rows;
}

function coinsFromDexProfiles(body) {
  if (!Array.isArray(body)) return [];
  return body.filter(item => item && item.chainId === 'solana' && item.tokenAddress).map(item => ({
    mint: item.tokenAddress,
    name: item.name || item.tokenAddress.slice(0, 6),
    symbol: item.symbol || null,
    description: item.description || null,
    image_uri: item.icon || null,
    created_timestamp: null
  }));
}

async function fallbackNewCoins(fetchJson) {
  try {
    const gecko = await fetchJson(GECKO_NEW_POOLS);
    const rows = coinsFromGeckoPools(gecko);
    if (rows.length) return rows;
  } catch (err) { /* DexScreener is the next public list */ }
  try {
    return coinsFromDexProfiles(await fetchJson(DEX_LATEST_PROFILES));
  } catch (err) {
    return [];
  }
}

function adaptFetch(fetchJson) {
  return async (url) => {
    try {
      const body = await fetchJson(url);
      return { ok: true, status: 200, json: async () => body };
    } catch (err) {
      const matched = /HTTP (\d+)/.exec(err && err.message || '');
      const status = Number(err && err.status) || (matched ? Number(matched[1]) : 500);
      return { ok: false, status, json: async () => ({}) };
    }
  };
}

async function pollNewCoins(fetchJson) {
  const reader = fetchJson || (async (url) => {
    const { fetchPumpJson } = require('../pumpApi');
    return fetchPumpJson(url);
  });
  try {
    const body = await fetchNewestCoins({ fetch: adaptFetch(reader) });
    const rows = Array.isArray(body) ? body : (body && Array.isArray(body.coins) ? body.coins : []);
    return rows.filter(solanaCoin);
  } catch (err) {
    const fallback = await fallbackNewCoins(reader);
    if (fallback.length) return fallback;
    throw err;
  }
}

module.exports = {
  SNAPSHOT_MINUTES,
  COINS_PATH,
  coinsPollUrl,
  get POLL_URL() { return coinsPollUrl(); },
  finite,
  staticRecord,
  snapshotRecord,
  observationFromSources,
  ingestLaunches,
  dueSnapshots,
  takeDueSnapshots,
  backfill,
  createPacer,
  pollNewCoins,
  coinsFromGeckoPools,
  coinsFromDexProfiles,
  launchedMs
};
