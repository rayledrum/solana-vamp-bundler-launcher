const fs = require('fs');
const path = require('path');
const config = require('./config');
const { ValidationError } = require('./validation');
const { freshState } = require('./research/exitLadder');
const { buildSocialsPreview, storablePreview, presentSocials, publicLaunchRow } = require('./socialsPreview');
const { topRisingCluster } = require('./research/metaSummary');
const { readConceptImage } = require('./safeImage');
const {
  DEFAULT_FILE: DEFAULT_BRIEF_FILE,
  normalizeBrief,
  briefActive,
  briefSummary,
  identityKey,
  conceptKeys,
  matchesUsed,
  nextQueuedConcept,
  markConceptStaged,
  markConceptLaunched,
  readBrief,
  writeBrief,
  clearBrief
} = require('./research/metaBrief');

// Exact status surfaced when the desk is in live mode.
const LIVE_STATUS = 'Live mode: alerts only, auto-launch disabled';

const DEFAULT_CONFIG = Object.freeze({
  source: 'both',
  cooldownMinutes: 30,
  maxLaunchesPerDay: 4,
  checkIntervalSeconds: 60,
  minMetaScore: 3,
  devBuySol: 0.05,
  subWalletCount: 2,
  subWalletBuySol: 0.02,
  launchMode: 'jito',
  minMcap: 10000,
  minLiquidity: 5000,
  minVolume: 8000,
  recentWindowHours: 24
});

const DANGER_CHECK_IDS = new Set(['blacklist', 'rugHistory', 'rugcheck', 'serialDev', 'creatorFlags']);

function finiteIn(value, name, min, max) {
  const parsed = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new ValidationError(`${name} must be between ${min} and ${max}`);
  }
  return parsed;
}

function integerIn(value, name, min, max) {
  const parsed = finiteIn(value, name, min, max);
  if (!Number.isInteger(parsed)) throw new ValidationError(`${name} must be an integer`);
  return parsed;
}

function normalizeConfig(input = {}) {
  const sourceRaw = String(input.source == null ? DEFAULT_CONFIG.source : input.source).trim().toLowerCase();
  if (!['both', 'vamp', 'meta'].includes(sourceRaw)) {
    throw new ValidationError('source must be both, vamp, or meta');
  }
  const modeRaw = String(input.launchMode == null ? DEFAULT_CONFIG.launchMode : input.launchMode).trim().toLowerCase();
  const launchMode = modeRaw === 'bundle' || modeRaw === 'jito' ? 'jito' : modeRaw;
  if (launchMode !== 'jito' && launchMode !== 'standard') {
    throw new ValidationError('launchMode must be jito or standard');
  }
  const subWalletCount = integerIn(
    input.subWalletCount == null ? DEFAULT_CONFIG.subWalletCount : input.subWalletCount,
    'subWalletCount',
    0,
    12
  );
  const subWalletBuySol = finiteIn(
    input.subWalletBuySol == null ? DEFAULT_CONFIG.subWalletBuySol : input.subWalletBuySol,
    'subWalletBuySol',
    subWalletCount > 0 ? 0.000001 : 0,
    config.AUTO_LAUNCH_MAX_SUB_SOL
  );
  const devBuySol = finiteIn(
    input.devBuySol == null ? DEFAULT_CONFIG.devBuySol : input.devBuySol,
    'devBuySol',
    0.000001,
    config.AUTO_LAUNCH_MAX_DEV_SOL
  );
  const traded = devBuySol + (subWalletCount * subWalletBuySol);
  if (traded > config.AUTO_LAUNCH_MAX_TOTAL_SOL + 1e-9) {
    throw new ValidationError(`Launch spend ${traded} SOL exceeds the auto-launch total cap of ${config.AUTO_LAUNCH_MAX_TOTAL_SOL} SOL`);
  }
  return {
    source: sourceRaw,
    cooldownMinutes: integerIn(input.cooldownMinutes == null ? DEFAULT_CONFIG.cooldownMinutes : input.cooldownMinutes, 'cooldownMinutes', 1, 1440),
    maxLaunchesPerDay: integerIn(input.maxLaunchesPerDay == null ? DEFAULT_CONFIG.maxLaunchesPerDay : input.maxLaunchesPerDay, 'maxLaunchesPerDay', 1, 48),
    checkIntervalSeconds: integerIn(input.checkIntervalSeconds == null ? DEFAULT_CONFIG.checkIntervalSeconds : input.checkIntervalSeconds, 'checkIntervalSeconds', 5, 3600),
    minMetaScore: finiteIn(input.minMetaScore == null ? DEFAULT_CONFIG.minMetaScore : input.minMetaScore, 'minMetaScore', 0, 10000),
    devBuySol,
    subWalletCount,
    subWalletBuySol,
    launchMode,
    minMcap: finiteIn(input.minMcap == null ? DEFAULT_CONFIG.minMcap : input.minMcap, 'minMcap', 0, 1e12),
    minLiquidity: finiteIn(input.minLiquidity == null ? DEFAULT_CONFIG.minLiquidity : input.minLiquidity, 'minLiquidity', 0, 1e12),
    minVolume: finiteIn(input.minVolume == null ? DEFAULT_CONFIG.minVolume : input.minVolume, 'minVolume', 0, 1e12),
    recentWindowHours: integerIn(input.recentWindowHours == null ? DEFAULT_CONFIG.recentWindowHours : input.recentWindowHours, 'recentWindowHours', 1, 168)
  };
}

function utcDay(now) {
  const at = Number(now);
  if (!Number.isFinite(at)) return '';
  return new Date(at).toISOString().slice(0, 10);
}

function cadenceBlock(cfg, launches, now, options = {}) {
  const today = (launches || []).filter(row => row && utcDay(row.at) === utcDay(now)).length;
  if (today >= cfg.maxLaunchesPerDay) return `daily max ${cfg.maxLaunchesPerDay} reached`;
  if (options && options.bypassCooldown === true) return null;
  const last = launches && launches.length ? Number(launches[launches.length - 1].at) : 0;
  if (last) {
    const remain = last + cfg.cooldownMinutes * 60 * 1000 - now;
    if (remain > 0) return `cooldown ${Math.ceil(remain / 60000)}m remaining`;
  }
  return null;
}

function tokenMint(token) {
  return String(token && (token.tokenAddress || token.address || token.mint) || '').trim();
}

function metric(token, keys) {
  for (const key of keys) {
    if (!token || token[key] == null || token[key] === '') continue;
    const value = Number(token[key]);
    if (Number.isFinite(value)) return value;
  }
  return null;
}

function floorReason(token, cfg) {
  if (cfg.minMcap > 0 && !(metric(token, ['mcap', 'marketCap', 'fdv']) >= cfg.minMcap)) {
    return `market cap below ${cfg.minMcap}`;
  }
  if (cfg.minLiquidity > 0 && !(metric(token, ['liquidityUsd', 'liquidity']) >= cfg.minLiquidity)) {
    return `liquidity below ${cfg.minLiquidity}`;
  }
  if (cfg.minVolume > 0 && !(metric(token, ['volume24h', 'volume']) >= cfg.minVolume)) {
    return `volume below ${cfg.minVolume}`;
  }
  return null;
}

function safetyBlockReason(report) {
  if (!report || typeof report !== 'object') return 'safety report missing';
  if (report.blacklisted) return report.blacklistReason || 'dev blacklisted';
  const checks = Array.isArray(report.checks) ? report.checks : [];
  for (const row of checks) {
    if (row && row.status === 'red' && DANGER_CHECK_IDS.has(row.id)) {
      return row.reason || `${row.id} flagged`;
    }
  }
  if (report.overall === 'red') return 'safety overall red';
  return null;
}

async function assessTrackedMint(safety, mint) {
  const key = String(mint || '').trim();
  if (!key) return { ok: false, reason: 'missing mint' };
  if (safety && typeof safety.isOwnLaunch === 'function' && safety.isOwnLaunch(key)) {
    return { ok: false, reason: 'already launched' };
  }
  if (safety && typeof safety.isMintFlagged === 'function' && safety.isMintFlagged(key)) {
    return { ok: false, reason: 'mint flagged' };
  }
  if (safety && typeof safety.buyBlockReason === 'function') {
    const block = safety.buyBlockReason(key);
    if (block) return { ok: false, reason: block };
  }
  if (!safety || typeof safety.report !== 'function') return { ok: false, reason: 'safety report missing' };
  let report;
  try {
    report = await safety.report(key);
  } catch (err) {
    return { ok: false, reason: `safety check failed: ${err.message}` };
  }
  const reason = safetyBlockReason(report);
  if (reason) return { ok: false, reason };
  return { ok: true, report };
}

function pickMetaTheme(report, { minMetaScore, recentThemes }) {
  const hour = report && report.windows && Array.isArray(report.windows['1h']) ? report.windows['1h'] : [];
  const ranked = hour.filter(row => row && row.theme);
  if (!ranked.length) return { theme: null, reason: 'market quiet: no trending theme' };
  const ready = ranked.filter(row => Number(row.momentum) >= Number(minMetaScore));
  if (!ready.length) {
    const top = ranked[0];
    return { theme: null, reason: `market quiet: ${top.theme} score ${Number(top.momentum) || 0} below ${minMetaScore}` };
  }
  const used = recentThemes || new Set();
  for (const row of ready) {
    const key = String(row.theme).toLowerCase();
    if (used.has(key)) continue;
    return { theme: row, reason: null };
  }
  return { theme: null, reason: `theme ${ready[0].theme} already used recently` };
}

function cleanSymbol(value) {
  const raw = String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return (raw || 'META').slice(0, 10);
}

function cleanName(value) {
  const text = String(value || '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
  return (text || 'Meta').slice(0, 32);
}

function cleanText(value) {
  return String(value || '').replace(/[<>]/g, ' ').replace(/\s+/g, ' ').trim();
}

function uniqueSymbol(base, recentSymbols) {
  const used = recentSymbols || new Set();
  let symbol = cleanSymbol(base);
  let n = 2;
  while (used.has(symbol) && n < 100) {
    symbol = cleanSymbol(String(base || 'META').slice(0, 8) + String(n));
    n += 1;
  }
  return symbol;
}

function escapeXml(value) {
  return String(value || '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;'
  }[ch]));
}

function safeRemoteImage(url) {
  try {
    const parsed = new URL(String(url || '').trim());
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.href;
  } catch (err) {
    return null;
  }
}

function buildOriginalMetadata(theme, { recentSymbols } = {}) {
  const word = String(theme && (theme.theme || theme) || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const title = word ? word.charAt(0).toUpperCase() + word.slice(1) : 'Meta';
  const symbol = uniqueSymbol(word || 'META', recentSymbols);
  const name = cleanName(title);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#111827"/><text x="32" y="38" text-anchor="middle" fill="#00d4ff" font-size="14" font-family="sans-serif">${escapeXml(symbol.slice(0, 4))}</text></svg>`;
  return {
    source: 'meta',
    sourceMint: null,
    theme: word,
    name,
    symbol,
    description: `Original ${name} coin for the ${word || 'meta'} theme. New name and symbol, not a copy of an existing mint.`,
    image: {
      safe: true,
      kind: 'generated',
      dataUri: `data:image/svg+xml,${encodeURIComponent(svg)}`
    }
  };
}

function buildVampMetadata(token, { recentSymbols, mutate } = {}) {
  const twisted = typeof mutate === 'function' ? mutate(token) : null;
  const baseSymbol = (twisted && twisted.symbol) || `V${token && token.symbol || 'COIN'}`;
  const symbol = uniqueSymbol(baseSymbol, recentSymbols);
  const name = cleanName((twisted && twisted.name) || (token && token.name) || 'Vamp');
  const description = cleanText((twisted && twisted.description) || (token && token.description) || name).slice(0, 180);
  const imageUrl = safeRemoteImage((twisted && (twisted.icon || twisted.imageUrl)) || (token && (token.icon || token.imageUrl)));
  return {
    source: 'vamp',
    sourceMint: tokenMint(token),
    theme: null,
    name,
    symbol,
    description,
    image: imageUrl ? { safe: true, kind: 'https', url: imageUrl } : { safe: true, kind: 'none' }
  };
}

function holdingsFromLaunch(result, addresses = {}) {
  const rows = [];
  const master = addresses.master || null;
  if (master && result && result.devBuy && Number.isFinite(Number(result.devBuy.tokens))) {
    rows.push({
      address: master,
      tokens: Number(result.devBuy.tokens),
      sol: Number(result.devBuy.sol)
    });
  }
  const subs = Array.isArray(addresses.subs) ? addresses.subs : [];
  for (const row of (result && result.subWallets) || []) {
    if (!row || row.landed === false || !Number.isFinite(Number(row.tokensBought))) continue;
    const wallet = subs[(row.walletIndex || 1) - 1];
    if (!wallet) continue;
    rows.push({
      address: wallet,
      tokens: Number(row.tokensBought),
      sol: Number(row.solSpent)
    });
  }
  return rows;
}

function armSimExitLadder({
  simulation,
  configureExitLadder,
  exitLadder,
  setActiveToken,
  exitState,
  freshState: makeState,
  mint,
  holdings
}) {
  if (simulation !== true) return { armed: false, reason: 'live', mint: mint || null };
  if (typeof configureExitLadder !== 'function') return { armed: false, reason: 'no ladder', mint: mint || null };
  const current = exitLadder && typeof exitLadder === 'object' ? exitLadder : {};
  const ladder = configureExitLadder({ ...current, enabled: true });
  if (typeof setActiveToken === 'function') setActiveToken(mint, holdings || []);
  const book = exitState && typeof exitState === 'object' ? exitState : null;
  if (book && mint && !book[mint]) book[mint] = (typeof makeState === 'function' ? makeState : freshState)();
  return { armed: Boolean(ladder && ladder.enabled === true), ladder, mint };
}

async function executeSimLaunch(spec, deps) {
  if (!deps || typeof deps.isSimulation !== 'function' || deps.isSimulation() !== true) {
    return { success: false, simulation: false, launched: false, status: LIVE_STATUS };
  }
  const args = {
    tokenName: spec.name,
    tokenSymbol: spec.symbol,
    tokenDescription: spec.description || '',
    tokenMetadataUri: '',
    devSolBuy: spec.devBuySol,
    subWalletBuys: spec.subWalletBuys || [],
    subWalletDelaySec: 0,
    simulationOnly: true
  };
  const run = spec.launchMode === 'standard' ? deps.launchStandard : deps.launchBundle;
  if (typeof run !== 'function') throw new ValidationError('Sim launch path is not configured');
  const result = await run(args);
  if (deps.isSimulation() !== true || !result || result.simulation !== true || result.success !== true) {
    return {
      success: false,
      simulation: false,
      launched: false,
      status: LIVE_STATUS,
      error: 'Refused a non-simulation launch result'
    };
  }
  const curveSol = Number(result.curveSol);
  const priceSol = typeof deps.spotPrice === 'function'
    ? deps.spotPrice(Number.isFinite(curveSol) ? curveSol : 0)
    : null;
  if (typeof deps.noteOwnLaunch === 'function') {
    deps.noteOwnLaunch(result.mint, {
      simulated: true,
      curveSol: Number.isFinite(curveSol) ? curveSol : 0,
      priceSol: Number.isFinite(Number(priceSol)) ? Number(priceSol) : null,
      symbol: spec.symbol,
      name: spec.name
    });
  }
  const holdings = holdingsFromLaunch(result, {
    master: typeof deps.masterAddress === 'function' ? deps.masterAddress() : null,
    subs: typeof deps.subAddresses === 'function' ? deps.subAddresses() : []
  });
  let armed = { armed: false };
  try {
    armed = armSimExitLadder({
      simulation: deps.isSimulation() === true,
      configureExitLadder: deps.configureExitLadder,
      exitLadder: typeof deps.exitLadder === 'function' ? deps.exitLadder() : deps.exitLadder,
      setActiveToken: deps.setActiveToken,
      exitState: typeof deps.exitState === 'function' ? deps.exitState() : deps.exitState,
      freshState: deps.freshState || freshState,
      mint: result.mint,
      holdings
    });
  } catch (err) {
    armed = { armed: false, reason: err.message };
  }
  if (typeof deps.broadcast === 'function') {
    deps.broadcast({
      type: 'LAUNCH_SUCCESS',
      payload: { ...result, simulation: true, autoLaunch: true }
    });
  }
  return {
    success: true,
    simulation: true,
    launched: true,
    mint: result.mint,
    symbol: spec.symbol,
    name: spec.name,
    source: spec.source,
    sourceMint: spec.sourceMint || null,
    theme: spec.theme || null,
    exitLadderArmed: armed.armed === true,
    armReason: armed.reason || null,
    curveSol: Number.isFinite(curveSol) ? curveSol : null,
    launchMode: spec.launchMode
  };
}

function readStateFile(file) {
  try {
    if (!file || !fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    return null;
  }
}

function writeStateFile(file, data) {
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

function createAutoLauncher(deps = {}) {
  const state = {
    running: false,
    config: { ...DEFAULT_CONFIG },
    launches: [],
    usedMetaBriefConcepts: [],
    decisions: [],
    alerts: [],
    lastDecision: null,
    timer: null,
    inFlight: false
  };
  const stateFile = deps.stateFile || null;

  function isSimulation() {
    return typeof deps.isSimulation === 'function' && deps.isSimulation() === true;
  }

  function now() {
    return typeof deps.now === 'function' ? Number(deps.now()) : Date.now();
  }

  function addUsed(target, symbol, name, slug) {
    const sym = identityKey('symbol', symbol);
    const nm = identityKey('name', name);
    const sl = identityKey('slug', slug || symbol);
    if (sym) target.symbols.add(sym);
    if (nm) target.names.add(nm);
    if (sl) target.slugs.add(sl);
  }

  function usedConceptKeys() {
    const used = { symbols: new Set(), names: new Set(), slugs: new Set() };
    state.launches.forEach(row => addUsed(used, row && row.symbol, row && row.name, row && row.symbol));
    (state.usedMetaBriefConcepts || []).forEach(row => addUsed(used, row && row.symbol, row && row.name, row && (row.slug || row.symbol)));
    if (typeof deps.ownLaunchRecords === 'function') {
      const records = deps.ownLaunchRecords();
      (Array.isArray(records) ? records : []).forEach(row => addUsed(used, row && row.symbol, row && row.name, row && (row.slug || row.symbol)));
    }
    return used;
  }

  function recentSets(at) {
    const windowMs = state.config.recentWindowHours * 3600 * 1000;
    const rows = state.launches.filter(row => at - Number(row.at) <= windowMs);
    return {
      sourceMints: new Set(rows.map(row => row.sourceMint).filter(Boolean)),
      themes: new Set(rows.map(row => String(row.theme || '').toLowerCase()).filter(Boolean)),
      symbols: new Set(rows.map(row => String(row.symbol || '').toUpperCase()).filter(Boolean)),
      names: new Set(rows.map(row => String(row.name || '').toLowerCase()).filter(Boolean)),
      mints: new Set(state.launches.map(row => row.mint).filter(Boolean))
    };
  }

  function persist() {
    writeStateFile(stateFile, {
      config: state.config,
      launches: state.launches.slice(-50),
      usedMetaBriefConcepts: (state.usedMetaBriefConcepts || []).slice(-200),
      decisions: state.decisions.slice(-40),
      alerts: state.alerts.slice(-20)
    });
  }

  function load() {
    const saved = readStateFile(stateFile);
    if (!saved) return;
    try {
      state.config = normalizeConfig({ ...DEFAULT_CONFIG, ...(saved.config || {}) });
    } catch (err) {
      state.config = { ...DEFAULT_CONFIG };
    }
    if (Array.isArray(saved.launches)) {
      state.launches = saved.launches.filter(row => row && row.mint && Number.isFinite(Number(row.at))).slice(-50);
    }
    if (Array.isArray(saved.usedMetaBriefConcepts)) {
      state.usedMetaBriefConcepts = saved.usedMetaBriefConcepts.filter(row => row && (row.symbol || row.name)).slice(-200);
    }
    if (Array.isArray(saved.decisions)) state.decisions = saved.decisions.slice(-40);
    if (Array.isArray(saved.alerts)) state.alerts = saved.alerts.slice(-20);
    state.lastDecision = state.decisions.length ? state.decisions[state.decisions.length - 1] : null;
    state.running = false;
    state.timer = null;
  }

  function cooldownRemainingMs(at) {
    if (!state.launches.length) return 0;
    const last = Number(state.launches[state.launches.length - 1].at);
    return Math.max(0, last + state.config.cooldownMinutes * 60 * 1000 - at);
  }

  function snapshot() {
    const at = now();
    const sim = isSimulation();
    const todayCount = state.launches.filter(row => utcDay(row.at) === utcDay(at)).length;
    const remain = cooldownRemainingMs(at);
    let status = 'Stopped';
    if (!sim) status = LIVE_STATUS;
    else if (state.lastDecision && state.lastDecision.reason) status = state.lastDecision.reason;
    else if (state.running) status = 'Running in simulation';
    return {
      running: state.running,
      simulation: sim,
      mode: sim ? 'sim' : 'live',
      status,
      config: { ...state.config },
      spendLimits: {
        maxDevSol: config.AUTO_LAUNCH_MAX_DEV_SOL,
        maxSubSol: config.AUTO_LAUNCH_MAX_SUB_SOL,
        maxTotalSol: config.AUTO_LAUNCH_MAX_TOTAL_SOL
      },
      todayCount,
      maxLaunchesPerDay: state.config.maxLaunchesPerDay,
      cooldownRemainingMs: remain,
      cooldownRemainingSec: Math.ceil(remain / 1000),
      lastDecision: state.lastDecision,
      decisions: state.decisions.slice(-12),
      launches: state.launches.slice(-8).reverse().map(publicLaunchRow),
      alerts: state.alerts.slice(-8).reverse(),
      exitLadder: typeof deps.exitLadderStatus === 'function' ? deps.exitLadderStatus() : null,
      metaBrief: metaBriefSummary()
    };
  }

  function commit(decision) {
    const row = {
      at: now(),
      action: decision.action,
      reason: decision.reason,
      status: decision.status || decision.reason,
      launched: decision.launched === true,
      source: decision.source || null,
      sourceMint: decision.sourceMint || null,
      theme: decision.theme || null,
      symbol: decision.symbol || null,
      name: decision.name || null,
      mint: decision.mint || null,
      skips: Array.isArray(decision.skips) ? decision.skips.slice(0, 12) : [],
      exitLadderArmed: decision.exitLadderArmed === true
    };
    if (!isSimulation()) row.status = LIVE_STATUS;
    state.lastDecision = row;
    state.decisions.push(row);
    if (state.decisions.length > 40) state.decisions.splice(0, state.decisions.length - 40);
    if (row.action === 'alert') {
      state.alerts.push(row);
      if (state.alerts.length > 20) state.alerts.splice(0, state.alerts.length - 20);
    }
    if (row.launched && row.mint && isSimulation()) {
      const launchRow = {
        at: row.at,
        mint: row.mint,
        source: row.source,
        sourceMint: row.sourceMint,
        theme: row.theme,
        symbol: row.symbol,
        name: row.name,
        description: decision.description || '',
        image: decision.image || null,
        imageFile: decision.imageFile || null,
        exitLadderArmed: row.exitLadderArmed,
        simulation: true,
        launchMode: state.config.launchMode
      };
      const preview = storablePreview(buildSocialsPreview(launchRow));
      launchRow.image = preview.image;
      launchRow.description = preview.description;
      launchRow.socialsPreview = preview;
      if (launchRow.imageFile && typeof launchRow.image === 'string' && launchRow.image.length > 60000) {
        launchRow.image = null;
        if (launchRow.socialsPreview) launchRow.socialsPreview.image = null;
      }
      state.launches.push(launchRow);
      if (decision.fromBrief && decision.briefConceptId) {
        noteBriefLaunch(decision.briefConceptId, row.mint, row.at);
      }
      if (state.launches.length > 50) state.launches.splice(0, state.launches.length - 50);
    }
    persist();
    return row;
  }

  function subBuys() {
    let count = state.config.subWalletCount;
    if (state.config.launchMode === 'jito') count = Math.min(count, 3);
    if (typeof deps.subWalletLimit === 'function') {
      const available = Number(deps.subWalletLimit());
      if (Number.isFinite(available) && available >= 0) count = Math.min(count, available);
    }
    if (count <= 0) return [];
    return Array.from({ length: count }, () => state.config.subWalletBuySol);
  }

  function specFrom(metadata) {
    return {
      ...metadata,
      devBuySol: state.config.devBuySol,
      subWalletBuys: subBuys(),
      launchMode: state.config.launchMode
    };
  }

  async function selectVamp(recent, skips) {
    let tokens = [];
    if (typeof deps.listVampCandidates !== 'function') {
      skips.push({ mint: null, reason: 'no vamp candidates' });
      return null;
    }
    try {
      const loaded = await deps.listVampCandidates(state.config);
      tokens = Array.isArray(loaded) ? loaded : [];
    } catch (err) {
      skips.push({ mint: null, reason: `vamp scan failed: ${err.message}` });
      return null;
    }
    if (!tokens.length) {
      skips.push({ mint: null, reason: 'no vamp candidates' });
      return null;
    }
    for (const token of tokens) {
      const mint = tokenMint(token);
      if (!mint) {
        skips.push({ mint: null, reason: 'candidate missing mint' });
        continue;
      }
      if (recent.mints.has(mint)) {
        skips.push({ mint, reason: 'already launched' });
        continue;
      }
      if (recent.sourceMints.has(mint)) {
        skips.push({ mint, reason: 'recently vamped' });
        continue;
      }
      const floor = floorReason(token, state.config);
      if (floor) {
        skips.push({ mint, reason: floor });
        continue;
      }
      if (typeof deps.assessMint !== 'function') {
        skips.push({ mint, reason: 'safety report missing' });
        continue;
      }
      let assessment;
      try {
        assessment = await deps.assessMint(mint, token);
      } catch (err) {
        skips.push({ mint, reason: `safety check failed: ${err.message}` });
        continue;
      }
      if (!assessment || assessment.ok !== true) {
        skips.push({ mint, reason: (assessment && assessment.reason) || 'failed safety checks' });
        continue;
      }
      return specFrom(buildVampMetadata(token, { recentSymbols: recent.symbols, mutate: deps.mutateVamp }));
    }
    return null;
  }

  function briefFile() {
    return deps.metaBriefFile || DEFAULT_BRIEF_FILE;
  }

  function imagesDir() {
    return deps.metaImagesDir || null;
  }

  function conceptArt(imagePath) {
    if (!imagePath) return null;
    try {
      return readConceptImage(imagePath, imagesDir() ? { dir: imagesDir() } : {});
    } catch (err) {
      return null;
    }
  }

  function metaBriefSummary() {
    const raw = readBrief(briefFile());
    if (!raw) return briefSummary(null, now());
    const parsed = normalizeBrief(raw, now());
    if (!parsed.ok) return briefSummary(null, now());
    const summary = briefSummary(parsed.brief, now());
    const used = usedConceptKeys();
    summary.concepts = (summary.concepts || []).map((row) => {
      const art = conceptArt(row.imagePath);
      const launched = matchesUsed(row, used);
      return {
        ...row,
        status: launched ? 'launched' : row.status,
        imageFile: art ? art.fileName : null
      };
    });
    summary.queued = summary.concepts.filter(row => row.status !== 'launched' && row.status !== 'staged').length;
    summary.launched = summary.concepts.filter(row => row.status === 'launched').length;
    return summary;
  }

  function saveMetaBrief(input) {
    const parsed = normalizeBrief(input, now());
    if (!parsed.ok) throw new ValidationError(parsed.reason);
    writeBrief(briefFile(), parsed.brief);
    return metaBriefSummary();
  }

  function clearMetaBrief() {
    clearBrief(briefFile());
    return briefSummary(null, now());
  }

  function noteBriefLaunch(id, mint, at) {
    const file = briefFile();
    const raw = readBrief(file);
    if (!raw) return;
    const parsed = normalizeBrief(raw, at);
    if (!parsed.ok) return;
    writeBrief(file, markConceptLaunched(parsed.brief, id, { mint, at }));
  }

  function takeBriefConcept(recent) {
    const raw = readBrief(briefFile());
    if (!raw) return null;
    const parsed = normalizeBrief(raw, now());
    if (!parsed.ok || !parsed.brief) return null;
    if (Date.parse(parsed.brief.expiresAt) <= now()) return null;
    const used = usedConceptKeys();
    const concept = nextQueuedConcept(parsed.brief, {
      symbols: new Set([...recent.symbols, ...used.symbols]),
      names: new Set([...(recent.names || []), ...used.names]),
      slugs: used.slugs
    });
    if (!concept) return null;
    const base = buildOriginalMetadata({ theme: parsed.brief.theme }, { recentSymbols: recent.symbols });
    const art = conceptArt(concept.imagePath);
    const remote = concept.imageUrl || null;
    return {
      ...base,
      name: concept.name,
      symbol: concept.symbol,
      description: concept.description || parsed.brief.rationale || base.description,
      theme: String(parsed.brief.theme || '').toLowerCase(),
      source: 'meta',
      fromBrief: true,
      briefConceptId: concept.id,
      image: art ? art.dataUrl : (remote || base.image),
      imageFile: art ? art.fileName : null
    };
  }

  async function selectCluster(recent) {
    if (typeof deps.loadClusterSummary !== 'function') return null;
    try {
      const summary = await deps.loadClusterSummary();
      const cluster = topRisingCluster(summary);
      if (!cluster || !(Number(cluster.momentum) >= state.config.minMetaScore)) return null;
      if (recent.themes.has(String(cluster.theme || '').toLowerCase())) return null;
      return specFrom(buildOriginalMetadata({ theme: cluster.theme }, { recentSymbols: recent.symbols }));
    } catch (err) {
      return null;
    }
  }

  async function selectMeta(recent) {
    const brief = takeBriefConcept(recent);
    if (brief) return { metadata: specFrom(brief), reason: null };
    const cluster = await selectCluster(recent);
    if (cluster) return { metadata: cluster, reason: null };
    if (typeof deps.loadMeta !== 'function') {
      return { metadata: null, reason: 'market quiet: no trending theme' };
    }
    let report;
    try {
      report = await deps.loadMeta();
    } catch (err) {
      return { metadata: null, reason: `meta scan failed: ${err.message}` };
    }
    const picked = pickMetaTheme(report, { minMetaScore: state.config.minMetaScore, recentThemes: recent.themes });
    if (!picked.theme) return { metadata: null, reason: picked.reason };
    return { metadata: specFrom(buildOriginalMetadata(picked.theme, { recentSymbols: recent.symbols })), reason: null };
  }

  async function selectCandidate(recent) {
    const skips = [];
    const wantVamp = state.config.source === 'vamp' || state.config.source === 'both';
    const wantMeta = state.config.source === 'meta' || state.config.source === 'both';
    if (wantVamp) {
      const vamp = await selectVamp(recent, skips);
      if (vamp) return { spec: vamp, skips, reason: null };
    }
    let metaReason = null;
    if (wantMeta) {
      const meta = await selectMeta(recent);
      if (meta.metadata) return { spec: meta.metadata, skips, reason: null };
      metaReason = meta.reason;
    }
    const vampReason = skips.length ? skips[skips.length - 1].reason : (wantVamp ? 'no selective vamp passed the floors and safety checks' : null);
    const parts = [];
    if (vampReason) parts.push(wantMeta ? `vamp: ${vampReason}` : vampReason);
    if (metaReason) parts.push(wantVamp ? `meta: ${metaReason}` : metaReason);
    return { spec: null, skips, reason: parts.join('; ') || 'no candidate' };
  }

  async function cycle(manual, options = {}) {
    const sim = isSimulation();
    const cadenceOptions = { bypassCooldown: options.bypassCooldown === true };
    if (!manual && !state.running) {
      return commit({ action: 'skip', reason: 'stopped', launched: false, status: sim ? 'Stopped' : LIVE_STATUS });
    }
    if (sim) {
      const blocked = cadenceBlock(state.config, state.launches, now(), cadenceOptions);
      if (blocked) return commit({ action: 'skip', reason: blocked, launched: false, status: blocked });
    }
    const selected = await selectCandidate(recentSets(now()));
    if (!selected.spec) {
      return commit({
        action: 'skip',
        reason: selected.reason,
        launched: false,
        status: sim ? selected.reason : LIVE_STATUS,
        skips: selected.skips
      });
    }
    if (!manual && !state.running) {
      return commit({ action: 'skip', reason: 'stopped', launched: false, status: sim ? 'Stopped' : LIVE_STATUS, skips: selected.skips });
    }
    if (isSimulation() !== true) {
      return commit({
        action: 'alert',
        reason: LIVE_STATUS,
        status: LIVE_STATUS,
        launched: false,
        source: selected.spec.source,
        sourceMint: selected.spec.sourceMint,
        theme: selected.spec.theme,
        symbol: selected.spec.symbol,
        name: selected.spec.name,
        skips: selected.skips
      });
    }
    const blockedAgain = cadenceBlock(state.config, state.launches, now(), cadenceOptions);
    if (blockedAgain) {
      return commit({ action: 'skip', reason: blockedAgain, launched: false, status: blockedAgain, skips: selected.skips });
    }
    if (isSimulation() !== true) {
      return commit({
        action: 'alert',
        reason: LIVE_STATUS,
        status: LIVE_STATUS,
        launched: false,
        source: selected.spec.source,
        sourceMint: selected.spec.sourceMint,
        theme: selected.spec.theme,
        symbol: selected.spec.symbol,
        name: selected.spec.name,
        skips: selected.skips
      });
    }
    let out;
    try {
      out = await deps.launchSim(selected.spec);
    } catch (err) {
      return commit({
        action: 'skip',
        reason: err.message || 'sim launch failed',
        launched: false,
        status: err.message || 'sim launch failed',
        source: selected.spec.source,
        sourceMint: selected.spec.sourceMint,
        theme: selected.spec.theme,
        symbol: selected.spec.symbol,
        name: selected.spec.name,
        skips: selected.skips
      });
    }
    if (isSimulation() !== true || !out || out.simulation !== true || out.success !== true || out.launched !== true) {
      if (isSimulation() !== true) {
        return commit({
          action: 'alert',
          reason: LIVE_STATUS,
          status: LIVE_STATUS,
          launched: false,
          source: selected.spec.source,
          sourceMint: selected.spec.sourceMint,
          theme: selected.spec.theme,
          symbol: selected.spec.symbol,
          name: selected.spec.name,
          skips: selected.skips
        });
      }
      return commit({
        action: 'skip',
        reason: (out && (out.error || out.reason)) || 'sim launch failed',
        launched: false,
        source: selected.spec.source,
        sourceMint: selected.spec.sourceMint,
        theme: selected.spec.theme,
        symbol: selected.spec.symbol,
        name: selected.spec.name,
        skips: selected.skips
      });
    }
    return commit({
      action: 'launch',
      reason: `Simulated ${out.source || selected.spec.source} launch`,
      status: 'Simulated launch',
      launched: true,
      source: out.source || selected.spec.source,
      sourceMint: out.sourceMint || selected.spec.sourceMint,
      theme: out.theme || selected.spec.theme,
      symbol: out.symbol || selected.spec.symbol,
      name: out.name || selected.spec.name,
      mint: out.mint,
      description: selected.spec.description || '',
      image: selected.spec.image || null,
      imageFile: selected.spec.imageFile || null,
      fromBrief: selected.spec.fromBrief === true,
      briefConceptId: selected.spec.briefConceptId || null,
      exitLadderArmed: out.exitLadderArmed === true,
      skips: selected.skips
    });
  }

  async function runOnce({ manual = false, bypassCooldown = false } = {}) {
    if (state.inFlight) {
      return commit({ action: 'skip', reason: 'cycle already running', launched: false });
    }
    state.inFlight = true;
    try {
      return await cycle(manual === true, { bypassCooldown: bypassCooldown === true });
    } finally {
      state.inFlight = false;
    }
  }

  function clearTimer() {
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
  }

  function schedule() {
    clearTimer();
    if (!state.running) return;
    const seconds = Math.max(5, Number(state.config.checkIntervalSeconds) || 60);
    state.timer = setTimeout(() => {
      state.timer = null;
      runOnce({ manual: false }).finally(() => {
        if (state.running) schedule();
      });
    }, seconds * 1000);
    if (state.timer && typeof state.timer.unref === 'function') state.timer.unref();
  }

  function updateConfig(patch) {
    state.config = normalizeConfig({ ...state.config, ...(patch || {}) });
    persist();
    if (state.running) schedule();
    return snapshot();
  }

  async function start() {
    if (state.running) return snapshot();
    state.running = true;
    try {
      await runOnce({ manual: false });
    } finally {
      if (state.running) schedule();
    }
    return snapshot();
  }

  function stop() {
    state.running = false;
    clearTimer();
    persist();
    return snapshot();
  }

  function queuedLeft(brief, exceptId) {
    const used = usedConceptKeys();
    return (brief.concepts || []).filter(row => {
      if (!row || row.id === exceptId || row.status === 'staged') return false;
      return !matchesUsed(row, used);
    }).length;
  }

  function noteManualLaunch(input = {}) {
    const symbol = identityKey('symbol', input.symbol);
    const name = identityKey('name', input.name);
    const slug = identityKey('slug', input.slug || input.symbol);
    if (!symbol && !name && !slug) return snapshot();
    state.usedMetaBriefConcepts.push({ symbol, name, slug, at: now() });
    if (state.usedMetaBriefConcepts.length > 200) {
      state.usedMetaBriefConcepts.splice(0, state.usedMetaBriefConcepts.length - 200);
    }
    const raw = readBrief(briefFile());
    const parsed = raw ? normalizeBrief(raw, now()) : null;
    if (parsed && parsed.ok && parsed.brief) {
      const used = usedConceptKeys();
      const ids = parsed.brief.concepts
        .filter(row => row && row.status !== 'launched' && matchesUsed(row, used))
        .map(row => row.id);
      let brief = parsed.brief;
      ids.forEach(id => {
        brief = markConceptLaunched(brief, id, { mint: input.mint || null, at: now() });
      });
      if (ids.length) writeBrief(briefFile(), brief);
    }
    persist();
    return snapshot();
  }

  async function fallbackConcept(recent) {
    let theme = null;
    if (typeof deps.loadMeta === 'function') {
      try {
        const picked = pickMetaTheme(await deps.loadMeta(), {
          minMetaScore: state.config.minMetaScore,
          recentThemes: recent.themes
        });
        theme = picked && picked.theme;
      } catch (err) {
        theme = null;
      }
    }
    const base = buildOriginalMetadata(theme || { theme: 'meta' }, { recentSymbols: recent.symbols });
    return {
      name: base.name,
      symbol: base.symbol,
      description: base.description,
      theme: base.theme,
      imageDataUrl: svgBadgeDataUrl(base.symbol),
      imageFileName: null,
      left: 0
    };
  }

  async function generateCoin() {
    const at = now();
    const recent = recentSets(at);
    const used = usedConceptKeys();
    const raw = readBrief(briefFile());
    const parsed = raw ? normalizeBrief(raw, at) : null;
    const brief = parsed && parsed.ok && briefActive(parsed.brief, at) ? parsed.brief : null;
    const concept = brief ? nextQueuedConcept(brief, {
      symbols: new Set([...recent.symbols, ...used.symbols]),
      names: new Set([...(recent.names || []), ...used.names]),
      slugs: used.slugs
    }) : null;
    if (!concept) return presentGeneratedCoin(await fallbackConcept(recent), 'fallback');
    const art = conceptArt(concept.imagePath);
    writeBrief(briefFile(), markConceptStaged(brief, concept.id, at));
    return presentGeneratedCoin({
      name: concept.name,
      symbol: concept.symbol,
      description: concept.description || brief.rationale || '',
      theme: String(brief.theme || '').toLowerCase(),
      imageDataUrl: art ? art.dataUrl : svgBadgeDataUrl(concept.symbol),
      imageFileName: art ? art.fileName : null,
      left: queuedLeft(brief, concept.id)
    }, 'meta-brief');
  }

  function socialsPreview(mint) {
    const key = String(mint || '').trim();
    if (!key) return null;
    const row = state.launches.find(item => item && item.mint === key && item.simulation !== false);
    if (!row) return null;
    const view = { ...row, socialsPreview: row.socialsPreview ? { ...row.socialsPreview } : null };
    if (view.imageFile && !view.image) {
      const art = conceptArt(view.imageFile);
      if (art) {
        view.image = art.dataUrl;
        if (view.socialsPreview) view.socialsPreview.image = art.dataUrl;
      }
    }
    return presentSocials(view);
  }

  load();

  return {
    snapshot,
    updateConfig,
    start,
    stop,
    runOnce,
    socialsPreview,
    metaBriefSummary,
    saveMetaBrief,
    clearMetaBrief,
    generateCoin,
    noteManualLaunch
  };
}

function svgBadgeDataUrl(symbol) {
  const label = escapeXml(String(symbol || 'COIN').slice(0, 4));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#111827"/><text x="32" y="38" text-anchor="middle" fill="#00d4ff" font-size="14" font-family="sans-serif">${label}</text></svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}

function presentGeneratedCoin(spec, source) {
  const preview = buildSocialsPreview({
    mint: 'pending',
    name: spec.name,
    symbol: spec.symbol,
    description: spec.description,
    theme: spec.theme,
    source: 'meta',
    image: spec.imageDataUrl
  });
  const params = new URLSearchParams({
    name: spec.name,
    symbol: spec.symbol,
    description: spec.description || '',
    theme: spec.theme || '',
    source
  });
  if (spec.imageFileName) params.set('imageFile', spec.imageFileName);
  return {
    name: spec.name,
    symbol: spec.symbol,
    description: spec.description,
    theme: spec.theme || null,
    source,
    imageDataUrl: spec.imageDataUrl,
    imageUrl: spec.imageFileName ? `/api/auto-launch/concept-image/${encodeURIComponent(spec.imageFileName)}` : null,
    imageFileName: spec.imageFileName || null,
    socials: {
      x: preview.x,
      telegram: preview.telegram,
      description: preview.description
    },
    socialsUrl: `/socials.html?${params.toString()}`,
    note: source === 'meta-brief'
      ? `Loaded from Meta Scout queue (${spec.left} left)`
      : 'Meta brief queue empty — used local generator',
    queuedLeft: source === 'meta-brief' ? spec.left : 0,
    launched: false
  };
}

function attachLaunchpadRoutes(app, launcher) {
  app.post('/api/launchpad/generate-coin', async (req, res) => {
    try {
      const coin = await launcher.generateCoin();
      res.json({ success: true, ...coin, launched: false });
    } catch (err) {
      const status = err.statusCode || 500;
      res.status(status).json({ error: err.message || 'Could not generate a coin' });
    }
  });
}

function attachMetaBriefRoutes(app, launcher) {
  app.get('/api/auto-launch/meta-brief', (req, res) => {
    res.json({ success: true, metaBrief: launcher.metaBriefSummary() });
  });
  app.post('/api/auto-launch/meta-brief', (req, res) => {
    try {
      const body = req.body || {};
      const metaBrief = body.clear === true ? launcher.clearMetaBrief() : launcher.saveMetaBrief(body);
      res.json({ success: true, metaBrief });
    } catch (err) {
      const status = err.statusCode || 400;
      res.status(status).json({ error: err.message });
    }
  });
}

module.exports = {
  LIVE_STATUS,
  DEFAULT_CONFIG,
  normalizeConfig,
  cadenceBlock,
  safetyBlockReason,
  assessTrackedMint,
  pickMetaTheme,
  buildOriginalMetadata,
  buildVampMetadata,
  holdingsFromLaunch,
  armSimExitLadder,
  executeSimLaunch,
  createAutoLauncher,
  attachLaunchpadRoutes,
  attachMetaBriefRoutes
};
