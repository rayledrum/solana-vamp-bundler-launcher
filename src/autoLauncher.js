const fs = require('fs');
const path = require('path');
const { Keypair } = require('@solana/web3.js');
const config = require('./config');
const { ValidationError, bundleTipCount } = require('./validation');
const { isBlockedAddress, blockReason } = require('./walletBlocklist');
const { freshState } = require('./research/exitLadder');
const { buildSocialsPreview, storablePreview, presentSocials, publicLaunchRow, publicAttached, buildLiveXPost } = require('./socialsPreview');
const { socialSetting, prepareLiveMetadata, resolveLaunchImage, resolveAttachedSocials, isHttpsUri } = require('./launchMetadata');
const { buildTokenMetadata, validateMetadataImage } = require('./metadataUpload');
const { renderCoinPage } = require('./coinSite');
const { publicXStatus } = require('./xPost');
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
  recentWindowHours: 24,
  // Defaults match AUTO_LAUNCH_MAX_* (2 / 2 / 5). The panel can edit them.
  maxDevSol: config.AUTO_LAUNCH_MAX_DEV_SOL,
  maxSubSol: config.AUTO_LAUNCH_MAX_SUB_SOL,
  maxTotalSol: config.AUTO_LAUNCH_MAX_TOTAL_SOL,
  defaultXUrl: '',
  defaultTelegramUrl: '',
  defaultWebsiteUrl: '',
  autoPostX: false,
  maxXPostsPerDay: 4,
  autoCreateWebsite: false,
  requireWebsite: false
});

// Panel edits stay inside this ceiling. The env defaults are well under it.
const CAP_SOL_LIMIT = Math.max(
  1000,
  config.AUTO_LAUNCH_MAX_DEV_SOL,
  config.AUTO_LAUNCH_MAX_SUB_SOL,
  config.AUTO_LAUNCH_MAX_TOTAL_SOL
);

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

function flag(value, name, fallback) {
  if (value == null || value === '') return fallback;
  if (value === true || value === 'true' || value === 1 || value === '1') return true;
  if (value === false || value === 'false' || value === 0 || value === '0') return false;
  throw new ValidationError(`${name} must be true or false`);
}

function clean(deps, message) {
  const text = String(message || '');
  return deps && typeof deps.redact === 'function' ? deps.redact(text) : text;
}

function safeLine(deps, line) {
  const text = clean(deps, line);
  if (deps && typeof deps.log === 'function') {
    try { deps.log(text); } catch (err) { /* a log failure must not change the launch */ }
    return;
  }
  console.log(`[AutoLaunch] ${text}`);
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
  const maxDevSol = finiteIn(
    input.maxDevSol == null ? DEFAULT_CONFIG.maxDevSol : input.maxDevSol,
    'maxDevSol',
    0.000001,
    CAP_SOL_LIMIT
  );
  const maxSubSol = finiteIn(
    input.maxSubSol == null ? DEFAULT_CONFIG.maxSubSol : input.maxSubSol,
    'maxSubSol',
    0.000001,
    CAP_SOL_LIMIT
  );
  const maxTotalSol = finiteIn(
    input.maxTotalSol == null ? DEFAULT_CONFIG.maxTotalSol : input.maxTotalSol,
    'maxTotalSol',
    0.000001,
    CAP_SOL_LIMIT
  );
  if (maxDevSol > maxTotalSol + 1e-9 || maxSubSol > maxTotalSol + 1e-9) {
    throw new ValidationError('Master cap and per-sub cap must not exceed the overall per-launch cap');
  }
  const subWalletBuySol = finiteIn(
    input.subWalletBuySol == null ? DEFAULT_CONFIG.subWalletBuySol : input.subWalletBuySol,
    'subWalletBuySol',
    subWalletCount > 0 ? 0.000001 : 0,
    maxSubSol
  );
  const devBuySol = finiteIn(
    input.devBuySol == null ? DEFAULT_CONFIG.devBuySol : input.devBuySol,
    'devBuySol',
    0.000001,
    maxDevSol
  );
  const traded = devBuySol + (subWalletCount * subWalletBuySol);
  if (traded > maxTotalSol + 1e-9) {
    throw new ValidationError(`Launch spend ${traded} SOL exceeds the auto-launch total cap of ${maxTotalSol} SOL`);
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
    maxDevSol,
    maxSubSol,
    maxTotalSol,
    launchMode,
    minMcap: finiteIn(input.minMcap == null ? DEFAULT_CONFIG.minMcap : input.minMcap, 'minMcap', 0, 1e12),
    minLiquidity: finiteIn(input.minLiquidity == null ? DEFAULT_CONFIG.minLiquidity : input.minLiquidity, 'minLiquidity', 0, 1e12),
    minVolume: finiteIn(input.minVolume == null ? DEFAULT_CONFIG.minVolume : input.minVolume, 'minVolume', 0, 1e12),
    recentWindowHours: integerIn(input.recentWindowHours == null ? DEFAULT_CONFIG.recentWindowHours : input.recentWindowHours, 'recentWindowHours', 1, 168),
    defaultXUrl: socialSetting('defaultXUrl', input.defaultXUrl == null ? DEFAULT_CONFIG.defaultXUrl : input.defaultXUrl),
    defaultTelegramUrl: socialSetting('defaultTelegramUrl', input.defaultTelegramUrl == null ? DEFAULT_CONFIG.defaultTelegramUrl : input.defaultTelegramUrl),
    defaultWebsiteUrl: socialSetting('defaultWebsiteUrl', input.defaultWebsiteUrl == null ? DEFAULT_CONFIG.defaultWebsiteUrl : input.defaultWebsiteUrl),
    autoPostX: flag(input.autoPostX, 'autoPostX', DEFAULT_CONFIG.autoPostX === true),
    maxXPostsPerDay: input.maxXPostsPerDay == null || input.maxXPostsPerDay === ''
      ? integerIn(input.maxLaunchesPerDay == null ? DEFAULT_CONFIG.maxLaunchesPerDay : input.maxLaunchesPerDay, 'maxLaunchesPerDay', 1, 48)
      : integerIn(input.maxXPostsPerDay, 'maxXPostsPerDay', 0, 48),
    autoCreateWebsite: flag(input.autoCreateWebsite, 'autoCreateWebsite', DEFAULT_CONFIG.autoCreateWebsite === true),
    requireWebsite: flag(input.requireWebsite, 'requireWebsite', DEFAULT_CONFIG.requireWebsite === true)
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

function safetyBlockReason(report, options = {}) {
  if (!report || typeof report !== 'object') return 'safety report missing';
  if (report.blacklisted) return report.blacklistReason || 'dev blacklisted';
  const checks = Array.isArray(report.checks) ? report.checks : [];
  for (const row of checks) {
    if (row && row.status === 'red' && DANGER_CHECK_IDS.has(row.id)) {
      return row.reason || `${row.id} flagged`;
    }
  }
  if (report.overall === 'red') return 'safety overall red';
  if (options && options.live === true) {
    const coinMissing = report.coinDataAvailable === false;
    const devMissing = report.devHistoryAvailable === false;
    if (coinMissing && devMissing) return 'coin data and dev history unavailable; live auto-launch refused';
    if (coinMissing) return 'coin data unavailable; live auto-launch refused';
    if (devMissing) return 'dev history unavailable; live auto-launch refused';
  }
  return null;
}

async function assessTrackedMint(safety, mint, options = {}) {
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
  const reason = safetyBlockReason(report, { live: options.live === true });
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

function roundSol(value) {
  return Math.round(Number(value) * 1e9) / 1e9;
}

function capLimits(source) {
  const row = source && typeof source === 'object' ? source : {};
  return {
    maxDevSol: Number.isFinite(Number(row.maxDevSol)) ? Number(row.maxDevSol) : config.AUTO_LAUNCH_MAX_DEV_SOL,
    maxSubSol: Number.isFinite(Number(row.maxSubSol)) ? Number(row.maxSubSol) : config.AUTO_LAUNCH_MAX_SUB_SOL,
    maxTotalSol: Number.isFinite(Number(row.maxTotalSol)) ? Number(row.maxTotalSol) : config.AUTO_LAUNCH_MAX_TOTAL_SOL
  };
}

// Refuse. Never clamp. Caps are the panel values, which default to 2 / 2 / 5.
function assertAutoLaunchCaps(spec, limits) {
  const caps = capLimits(limits || spec);
  const dev = Number(spec && spec.devBuySol);
  const subs = Array.isArray(spec && spec.subWalletBuys) ? spec.subWalletBuys.map(amount => Number(amount) || 0) : [];
  if (!(dev > 0)) {
    throw new ValidationError('Live auto-launch refused: master buy must be greater than 0 SOL');
  }
  if (dev > caps.maxDevSol + 1e-9) {
    throw new ValidationError(`Live auto-launch refused: master buy ${dev} SOL exceeds the ${caps.maxDevSol} SOL per-launch cap`);
  }
  subs.forEach((amount, index) => {
    if (amount > caps.maxSubSol + 1e-9) {
      throw new ValidationError(`Live auto-launch refused: sub-wallet #${index + 1} buy ${amount} SOL exceeds the ${caps.maxSubSol} SOL per-launch cap`);
    }
  });
  const total = dev + subs.reduce((sum, amount) => sum + (amount > 0 ? amount : 0), 0);
  if (total > caps.maxTotalSol + 1e-9) {
    throw new ValidationError(`Live auto-launch refused: launch spend ${total} SOL exceeds the ${caps.maxTotalSol} SOL overall per-launch cap`);
  }
  return { devSol: dev, subSols: subs, totalSol: roundSol(total), ...caps };
}

function liveSpendNeed(spec, cfg = config) {
  const dev = Number(spec && spec.devBuySol) || 0;
  const subs = (Array.isArray(spec && spec.subWalletBuys) ? spec.subWalletBuys : []).map(amount => Number(amount) || 0);
  const standard = spec && spec.launchMode === 'standard';
  const tip = standard ? 0 : Number(cfg.DEFAULT_JITO_TIP) || 0;
  const priority = standard ? (Number(cfg.PRIORITY_FEE_SOL) || 0) : 0;
  const positive = subs.filter(amount => amount > 0).length;
  const tipCount = !standard && tip > 0
    ? bundleTipCount(1 + positive, { delayedSubs: false, subBuyCount: positive })
    : 0;
  return {
    master: roundSol(dev + (tip * tipCount) + priority + 0.04),
    subs: subs.map(amount => (amount > 0 ? roundSol(amount + 0.005) : 0))
  };
}

function walletBook(deps) {
  if (deps && typeof deps.walletAddresses === 'function') {
    const book = deps.walletAddresses() || {};
    return {
      master: book.master ? String(book.master) : '',
      subs: Array.isArray(book.subs) ? book.subs.map(address => String(address || '')) : []
    };
  }
  return {
    master: deps && typeof deps.masterAddress === 'function' ? String(deps.masterAddress() || '') : '',
    subs: deps && typeof deps.subAddresses === 'function' ? (deps.subAddresses() || []).map(address => String(address || '')) : []
  };
}

function leakedLaunchReason(addresses) {
  const master = addresses && addresses.master ? String(addresses.master) : '';
  if (master && isBlockedAddress(master)) return blockReason(master, 'launch');
  const subs = Array.isArray(addresses && addresses.subs) ? addresses.subs : [];
  for (let i = 0; i < subs.length; i += 1) {
    if (subs[i] && isBlockedAddress(subs[i])) {
      return `Sub-wallet #${i + 1}: ${blockReason(subs[i], 'launch')}`;
    }
  }
  return null;
}

async function assessLaunchBalances(spec, deps) {
  if (!deps || typeof deps.readBalances !== 'function') {
    return { ok: false, reason: 'Live auto-launch refused: SOL balance pre-check is not configured' };
  }
  const need = liveSpendNeed(spec);
  let book;
  try {
    book = await deps.readBalances();
  } catch (err) {
    return { ok: false, reason: `Live auto-launch refused: SOL balance pre-check failed: ${err.message}` };
  }
  const master = book && book.master ? book.master : {};
  const masterSol = Number(master.sol);
  if (!Number.isFinite(masterSol)) {
    return { ok: false, reason: 'Live auto-launch refused: master SOL balance is unavailable' };
  }
  if (masterSol + 1e-9 < need.master) {
    return { ok: false, reason: `Live auto-launch refused: master has ${masterSol} SOL and needs ${need.master} SOL before the launch is built` };
  }
  const subs = Array.isArray(book && book.subs) ? book.subs : [];
  for (let i = 0; i < need.subs.length; i += 1) {
    if (!(need.subs[i] > 0)) continue;
    const row = subs[i] || {};
    const sol = Number(row.sol);
    if (!Number.isFinite(sol)) {
      return { ok: false, reason: `Live auto-launch refused: sub-wallet #${i + 1} SOL balance is unavailable` };
    }
    if (sol + 1e-9 < need.subs[i]) {
      return { ok: false, reason: `Live auto-launch refused: sub-wallet #${i + 1} has ${sol} SOL and needs ${need.subs[i]} SOL before the launch is built` };
    }
  }
  return { ok: true, need };
}

// Read-only gates that must pass before a live auto-launch builds a transaction.
async function liveAutoLaunchGates(spec, deps) {
  if (!deps || typeof deps.walletAddresses !== 'function') {
    return { ok: false, reason: 'Live auto-launch refused: wallet list is not configured' };
  }
  const leaked = leakedLaunchReason(walletBook(deps));
  if (leaked) return { ok: false, reason: leaked };
  let spend;
  try {
    spend = assertAutoLaunchCaps(spec, capLimits(spec));
  } catch (err) {
    return { ok: false, reason: err.message };
  }
  if (typeof deps.assessReadiness !== 'function') {
    return { ok: false, reason: 'Live auto-launch refused: live readiness check is not configured' };
  }
  let readiness;
  try {
    readiness = await deps.assessReadiness();
  } catch (err) {
    return { ok: false, reason: `Live auto-launch refused: readiness check failed: ${err.message}` };
  }
  const blockers = readiness && Array.isArray(readiness.blockers) ? readiness.blockers.filter(Boolean) : [];
  if (!readiness || readiness.ready !== true || blockers.length) {
    return { ok: false, reason: `Live auto-launch refused: ${blockers.join('; ') || 'readiness failed'}` };
  }
  const balances = await assessLaunchBalances(spec, deps);
  if (!balances.ok) return { ok: false, reason: balances.reason };
  return { ok: true, spend };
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

function liveExitNote(deps) {
  const status = deps && typeof deps.exitLadderStatus === 'function' ? deps.exitLadderStatus() : null;
  if (status && status.simulation === false && status.enabled === true) {
    return {
      armed: false,
      reason: 'A live exit ladder is already enabled. Auto-launch left the position on that ladder and did not sell.'
    };
  }
  return {
    armed: false,
    reason: 'Exit ladder is simulation-only, so this position was left for the manual trading desk'
  };
}

async function attachCoinWebsite(spec, image, deps) {
  if (!spec || spec.autoCreateWebsite !== true) return { spec, note: null };
  if (!deps || typeof deps.publishCoinSite !== 'function') {
    if (spec.requireWebsite === true) {
      return { refused: 'Live auto-launch refused: coin website publish is not configured' };
    }
    const note = 'coin website was not published (publisher is not configured); website omitted';
    safeLine(deps, note);
    return { spec: { ...spec, omitWebsite: true }, note };
  }
  const mintKeypair = Keypair.generate();
  const plannedMint = mintKeypair.publicKey.toBase58();
  const next = { ...spec, mintKeypair, plannedMint };
  const socials = resolveAttachedSocials(spec);
  const raster = image && image.buffer ? validateMetadataImage(image.buffer) : { ok: false };
  try {
    const published = await deps.publishCoinSite({
      name: spec.name,
      symbol: spec.symbol,
      description: spec.description || '',
      mint: plannedMint,
      twitter: spec.defaultSocials && spec.defaultSocials.twitter,
      image: image && image.buffer ? { buffer: image.buffer, fileName: image.fileName, mime: image.mime } : null,
      // Raster logos are committed with the page. The metadata JSON is the
      // following commit so its image URL can name that logo SHA. SVG badges
      // are rasterized later by the upload chain, which has no logo SHA yet.
      buildMetadata: raster.ok && raster.converted !== true
        ? (imageUrl, pageUrl) => buildTokenMetadata({
          name: spec.name,
          symbol: spec.symbol,
          description: spec.description || '',
          image: imageUrl,
          twitter: socials.twitter,
          telegram: socials.telegram,
          website: pageUrl
        })
        : undefined
    });
    const url = published && published.url;
    if (!isHttpsUri(url)) throw new Error('coin website publish returned no https URL');
    const note = `website committed at ${url}. Pages can take about a minute to show it; the launch does not wait`;
    safeLine(deps, note);
    const committedMetadata = published && isHttpsUri(published.metadataUri)
      ? { metadataUri: String(published.metadataUri).trim(), sha: published.metadataSha || null, provider: 'github' }
      : null;
    return { spec: { ...next, publishedWebsite: url, omitWebsite: false, committedMetadata }, note };
  } catch (err) {
    const message = clean(deps, err && err.message ? err.message : 'coin website publish failed');
    if (spec.requireWebsite === true) {
      return { refused: `Live auto-launch refused: coin website was not published (${message})` };
    }
    const note = `coin website was not published (${message}); website omitted`;
    safeLine(deps, note);
    return { spec: { ...next, omitWebsite: true, publishedWebsite: '' }, note };
  }
}

async function postLaunchToX(spec, { mint, image, socials, deps, manual } = {}) {
  if (manual !== true && (!spec || spec.autoPostX !== true)) {
    return { status: 'skipped', tweetUrl: null, reason: 'X auto-post is off' };
  }
  if (deps && typeof deps.isSimulation === 'function' && deps.isSimulation() !== false) {
    return { status: 'skipped', tweetUrl: null, reason: 'SIM does not post to X' };
  }
  const keysSet = deps && typeof deps.xKeysSet === 'function' ? deps.xKeysSet() === true : false;
  if (!keysSet || !deps || typeof deps.postTweet !== 'function') {
    safeLine(deps, 'X keys not set');
    return { status: 'skipped', tweetUrl: null, reason: 'X keys not set' };
  }
  const cap = Number(spec && spec.maxXPostsPerDay);
  const today = deps && typeof deps.postsToday === 'function' ? Number(deps.postsToday()) || 0 : 0;
  if (Number.isFinite(cap) && today >= cap) {
    const reason = `X daily max ${cap} reached`;
    safeLine(deps, reason);
    return { status: 'skipped', tweetUrl: null, reason };
  }
  const draft = buildLiveXPost({
    name: spec && spec.name,
    symbol: spec && spec.symbol,
    description: spec && spec.description,
    mint,
    website: socials && socials.website
  });
  if (!draft.text || draft.chars > 280 || !String(mint || '') || !draft.text.includes(String(mint))) {
    return { status: 'failed', tweetUrl: null, reason: 'X post text was not usable' };
  }
  try {
    const posted = await deps.postTweet({
      text: draft.text,
      image: image && image.buffer ? image : null
    });
    const url = posted && posted.url;
    if (!isHttpsUri(url)) throw new Error('X post returned no URL');
    safeLine(deps, `X post: ${url}`);
    return { status: 'posted', tweetUrl: url, tweetId: posted.id || null, reason: null };
  } catch (err) {
    const reason = clean(deps, `X post failed: ${err && err.message ? err.message : 'X post failed'}`);
    safeLine(deps, reason);
    return { status: 'failed', tweetUrl: null, reason };
  }
}

// Same bundler entry as a manual live launch. simulationOnly stays false so
// rebroadcast, confirmation, the launch lock, and Token-2022 handling run.
// This function does not enable the exit ladder and does not sell.
async function executeLiveLaunch(spec, deps) {
  if (!deps || typeof deps.isSimulation !== 'function' || deps.isSimulation() !== false) {
    return {
      success: false,
      simulation: true,
      launched: false,
      fatal: false,
      reason: 'Live auto-launch refused: the desk is not in LIVE mode'
    };
  }
  const gates = await liveAutoLaunchGates(spec, deps);
  if (!gates.ok) {
    return { success: false, simulation: false, launched: false, fatal: false, reason: gates.reason };
  }
  let release = () => {};
  if (typeof deps.tryLaunchLock === 'function') {
    const lock = deps.tryLaunchLock();
    if (!lock || lock.ok === false) {
      return {
        success: false,
        simulation: false,
        launched: false,
        fatal: false,
        reason: (lock && lock.error) || 'Live auto-launch refused: a launch or trade is already running'
      };
    }
    release = typeof lock.release === 'function' ? lock.release : release;
  }
  try {
    const image = await resolveLaunchImage(spec, deps);
    if (!image.ok) {
      return {
        success: false,
        simulation: false,
        launched: false,
        fatal: false,
        reason: `Live auto-launch refused: ${image.reason}`
      };
    }
    const site = await attachCoinWebsite(spec, image, deps);
    if (site.refused) {
      return {
        success: false,
        simulation: false,
        launched: false,
        fatal: false,
        reason: site.refused
      };
    }
    const working = site.spec || spec;
    const prepared = await prepareLiveMetadata(working, { ...deps, preparedImage: image });
    if (prepared.ok) {
      const via = prepared.metadataProvider
        ? ` via ${prepared.metadataProvider}${prepared.metadataReused ? ' (coin-site commit)' : ''}`
        : '';
      safeLine(deps, `metadata uploaded${via}: ${prepared.metadataUri}`);
    }
    if (!prepared.ok) {
      return {
        success: false,
        simulation: false,
        launched: false,
        fatal: false,
        reason: prepared.reason
      };
    }
    const args = {
      tokenName: working.name,
      tokenSymbol: working.symbol,
      tokenDescription: working.description || '',
      tokenMetadataUri: prepared.metadataUri,
      devSolBuy: working.devBuySol,
      subWalletBuys: working.subWalletBuys || [],
      subWalletDelaySec: 0,
      simulationOnly: false
    };
    if (working.mintKeypair) args.mintKeypair = working.mintKeypair;
    const run = spec.launchMode === 'standard' ? deps.launchStandard : deps.launchBundle;
    if (typeof run !== 'function') throw new ValidationError('Live launch path is not configured');
    const result = await run(args);
    if (!result || result.success !== true || result.simulation !== false || !result.mint) {
      return {
        success: false,
        simulation: false,
        launched: false,
        fatal: true,
        reason: (result && (result.error || result.reason)) || 'Live launch did not land'
      };
    }
    const curveSol = Number(result.curveSol);
    const priceSol = typeof deps.spotPrice === 'function'
      ? deps.spotPrice(Number.isFinite(curveSol) ? curveSol : 0)
      : null;
    if (typeof deps.noteOwnLaunch === 'function') {
      deps.noteOwnLaunch(result.mint, {
        simulated: false,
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
    if (typeof deps.setActiveToken === 'function') deps.setActiveToken(result.mint, holdings);
    if (typeof deps.noteCurve === 'function') {
      deps.noteCurve({
        mint: result.mint,
        priceSol: Number.isFinite(Number(priceSol)) ? Number(priceSol) : null,
        realSol: Number.isFinite(curveSol) ? curveSol : 0,
        complete: false,
        simulated: false,
        progressPct: Number.isFinite(Number(result.bondingProgressPct)) ? Number(result.bondingProgressPct) : 0
      });
    }
    let exit = liveExitNote(deps);
    if (typeof deps.attachLiveExit === 'function') {
      try {
        const attached = await Promise.resolve(deps.attachLiveExit({
          mint: result.mint,
          symbol: spec.symbol,
          name: spec.name,
          source: 'auto',
          holdings
        }));
        if (attached && attached.attached) {
          exit = {
            armed: true,
            reason: 'Live exit ladder is tracking this mint. It sells only while the desk is LIVE and the live ladder toggle is on.'
          };
        }
      } catch (err) {
        exit = { armed: false, reason: `Live exit ladder was not attached: ${err.message}` };
      }
    }
    let xPost = { status: 'skipped', tweetUrl: null, reason: 'X auto-post is off' };
    try {
      xPost = await postLaunchToX(working, {
        mint: result.mint,
        image,
        socials: prepared.attachedSocials,
        deps
      });
    } catch (err) {
      xPost = { status: 'failed', tweetUrl: null, reason: `X post failed: ${err.message || 'X post failed'}` };
    }
    if (typeof deps.broadcast === 'function') {
      deps.broadcast({
        type: 'LAUNCH_SUCCESS',
        payload: { ...result, simulation: false, autoLaunch: true }
      });
    }
    return {
      success: true,
      simulation: false,
      launched: true,
      fatal: false,
      mint: result.mint,
      symbol: spec.symbol,
      name: spec.name,
      source: spec.source,
      sourceMint: spec.sourceMint || null,
      theme: spec.theme || null,
      exitLadderArmed: exit.armed === true,
      exitNote: exit.reason,
      solSpent: gates.spend.totalSol,
      curveSol: Number.isFinite(curveSol) ? curveSol : null,
      launchMode: spec.launchMode,
      metadataUri: prepared.metadataUri,
      metadataProvider: prepared.metadataProvider || null,
      attachedSocials: prepared.attachedSocials,
      siteNote: site.note || null,
      xPost
    };
  } catch (err) {
    const fatal = !(err instanceof ValidationError);
    return {
      success: false,
      simulation: false,
      launched: false,
      fatal,
      reason: err.message || 'live launch failed'
    };
  } finally {
    release();
  }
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
    inFlight: false,
    // In memory only. A restart and a saved state file both leave this off.
    liveArmed: false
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
    state.liveArmed = false;
  }

  function cadenceRows(sim) {
    if (sim) return state.launches.filter(row => row && row.simulation !== false);
    return state.launches.filter(row => row && row.simulation === false);
  }

  function cooldownRemainingMs(at, rows) {
    const list = rows || cadenceRows(isSimulation());
    if (!list.length) return 0;
    const last = Number(list[list.length - 1].at);
    return Math.max(0, last + state.config.cooldownMinutes * 60 * 1000 - at);
  }

  function postedXStatus(deps) {
    if (!deps || typeof deps.xStatus !== 'function') return null;
    try {
      return publicXStatus(deps.xStatus());
    } catch (err) {
      return publicXStatus({ state: 'not_configured' });
    }
  }

  function snapshot() {
    const at = now();
    const sim = isSimulation();
    const todayCount = state.launches.filter(row => utcDay(row.at) === utcDay(at)).length;
    const todayLive = state.launches.filter(row => row && row.simulation === false && utcDay(row.at) === utcDay(at));
    const todayLiveSol = roundSol(todayLive.reduce((sum, row) => sum + (Number(row.solSpent) || 0), 0));
    const remain = cooldownRemainingMs(at);
    const armed = sim !== true && state.liveArmed === true;
    let status = 'Stopped';
    if (!sim && !armed) status = LIVE_STATUS;
    else if (state.lastDecision && state.lastDecision.reason) status = state.lastDecision.reason;
    else if (armed) status = 'LIVE auto-launch armed';
    else if (state.running) status = 'Running in simulation';
    const subCount = Math.max(0, Number(state.config.subWalletCount) || 0);
    const perSub = Number(state.config.subWalletBuySol) || 0;
    const devSol = Number(state.config.devBuySol) || 0;
    return {
      running: state.running,
      simulation: sim,
      mode: sim ? 'sim' : 'live',
      liveArmed: armed,
      status,
      config: { ...state.config },
      spendLimits: {
        maxDevSol: state.config.maxDevSol,
        maxSubSol: state.config.maxSubSol,
        maxTotalSol: state.config.maxTotalSol
      },
      spend: {
        devSol,
        subSol: perSub,
        subCount,
        totalSol: roundSol(devSol + (subCount * perSub)),
        maxDevSol: state.config.maxDevSol,
        maxSubSol: state.config.maxSubSol,
        maxTotalSol: state.config.maxTotalSol,
        todayLiveSol
      },
      todayCount,
      todayLiveCount: todayLive.length,
      todayLiveSol,
      maxLaunchesPerDay: state.config.maxLaunchesPerDay,
      cooldownRemainingMs: remain,
      cooldownRemainingSec: Math.ceil(remain / 1000),
      lastDecision: state.lastDecision,
      decisions: state.decisions.slice(-12),
      launches: state.launches.slice(-8).reverse().map(publicLaunchRow),
      alerts: state.alerts.slice(-8).reverse(),
      exitLadder: typeof deps.exitLadderStatus === 'function' ? deps.exitLadderStatus() : null,
      metaBrief: metaBriefSummary(),
      xKeysSet: typeof deps.xKeysSet === 'function' ? deps.xKeysSet() === true : false,
      x: postedXStatus(deps)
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
      exitLadderArmed: decision.exitLadderArmed === true,
      disarmed: decision.disarmed === true,
      simulation: decision.simulation === false ? false : undefined
    };
    // Disarmed live mode keeps the historical alert status. Armed refusals keep their reason.
    if (!isSimulation() && state.liveArmed !== true && decision.disarmed !== true && decision.launched !== true && decision.action === 'alert') {
      row.status = LIVE_STATUS;
    }
    state.lastDecision = row;
    state.decisions.push(row);
    if (state.decisions.length > 40) state.decisions.splice(0, state.decisions.length - 40);
    if (row.action === 'alert') {
      state.alerts.push(row);
      if (state.alerts.length > 20) state.alerts.splice(0, state.alerts.length - 20);
    }
    const liveLaunch = row.launched === true && decision.simulation === false && isSimulation() !== true;
    if (row.launched && row.mint && (isSimulation() || liveLaunch)) {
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
        exitLadderArmed: liveLaunch ? false : row.exitLadderArmed,
        simulation: liveLaunch ? false : true,
        solSpent: liveLaunch ? (Number(decision.solSpent) || 0) : null,
        exitNote: liveLaunch ? (decision.exitNote || null) : null,
        launchMode: state.config.launchMode,
        metadataUri: liveLaunch ? (decision.metadataUri || null) : null,
        metadataProvider: liveLaunch ? (decision.metadataProvider || null) : null,
        attachedSocials: liveLaunch ? (decision.attachedSocials || null) : null,
        xPost: liveLaunch && decision.xPost ? {
          status: decision.xPost.status || null,
          tweetUrl: decision.xPost.tweetUrl || null,
          reason: decision.xPost.reason || null,
          at: row.at
        } : null,
        simSiteSlug: liveLaunch ? null : (decision.simSiteSlug || null)
      };
      if (!liveLaunch) {
        const preview = storablePreview(buildSocialsPreview(launchRow));
        launchRow.image = preview.image;
        launchRow.description = preview.description;
        launchRow.socialsPreview = preview;
        if (launchRow.imageFile && typeof launchRow.image === 'string' && launchRow.image.length > 60000) {
          launchRow.image = null;
          if (launchRow.socialsPreview) launchRow.socialsPreview.image = null;
        }
      }
      state.launches.push(launchRow);
      if (decision.fromBrief && decision.briefConceptId) {
        noteBriefLaunch(decision.briefConceptId, row.mint, row.at);
      }
      if (state.launches.length > 50) state.launches.splice(0, state.launches.length - 50);
    }
    persist();
    if (typeof deps.onDecision === 'function') {
      try { deps.onDecision(row); } catch (err) { /* a log failure must not change the decision */ }
    }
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
      launchMode: state.config.launchMode,
      maxDevSol: state.config.maxDevSol,
      maxSubSol: state.config.maxSubSol,
      maxTotalSol: state.config.maxTotalSol,
      defaultSocials: {
        twitter: state.config.defaultXUrl,
        telegram: state.config.defaultTelegramUrl,
        website: state.config.defaultWebsiteUrl
      },
      autoPostX: state.config.autoPostX === true,
      maxXPostsPerDay: state.config.maxXPostsPerDay,
      autoCreateWebsite: state.config.autoCreateWebsite === true,
      requireWebsite: state.config.requireWebsite === true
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
      imageFile: art ? art.fileName : null,
      conceptSocials: {
        twitter: concept.twitter || '',
        telegram: concept.telegram || '',
        website: concept.website || ''
      }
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

  function candidateFields(spec, skips) {
    return {
      source: spec.source,
      sourceMint: spec.sourceMint,
      theme: spec.theme,
      symbol: spec.symbol,
      name: spec.name,
      skips
    };
  }

  async function runLiveCycle(spec, skips) {
    const fields = candidateFields(spec, skips);
    if (isSimulation() !== false || state.liveArmed !== true) {
      state.liveArmed = false;
      return commit({
        action: 'alert',
        reason: LIVE_STATUS,
        status: LIVE_STATUS,
        launched: false,
        ...fields
      });
    }
    const gates = await liveAutoLaunchGates(spec, deps);
    if (!gates.ok) {
      return commit({
        action: 'skip',
        reason: gates.reason,
        status: gates.reason,
        launched: false,
        ...fields
      });
    }
    if (isSimulation() !== false || state.liveArmed !== true) {
      state.liveArmed = false;
      return commit({
        action: 'alert',
        reason: LIVE_STATUS,
        status: LIVE_STATUS,
        launched: false,
        ...fields
      });
    }
    let out;
    try {
      if (typeof deps.launchLive !== 'function') {
        throw new Error('Live launch path is not configured');
      }
      out = await deps.launchLive(spec);
    } catch (err) {
      state.liveArmed = false;
      const reason = `Live auto-launch failed and was disarmed: ${err.message || 'live launch failed'}`;
      return commit({
        action: 'skip',
        reason,
        status: reason,
        launched: false,
        disarmed: true,
        ...fields
      });
    }
    if (!out || out.success !== true || out.launched !== true || out.simulation !== false || !out.mint) {
      const fatal = !out || out.fatal !== false;
      if (fatal) state.liveArmed = false;
      const why = (out && (out.reason || out.error)) || 'live launch failed';
      const reason = fatal ? `Live auto-launch failed and was disarmed: ${why}` : why;
      return commit({
        action: 'skip',
        reason,
        status: reason,
        launched: false,
        disarmed: fatal,
        ...fields
      });
    }
    const notes = [];
    if (out.metadataProvider) notes.push(`metadata via ${out.metadataProvider}`);
    if (out.siteNote) notes.push(out.siteNote);
    if (out.xPost && out.xPost.tweetUrl) notes.push(`X: ${out.xPost.tweetUrl}`);
    else if (out.xPost && out.xPost.reason && spec.autoPostX === true) notes.push(out.xPost.reason);
    return commit({
      action: 'launch',
      reason: [`Live ${out.source || spec.source} launch`, ...notes].join('. '),
      status: 'Live launch',
      launched: true,
      simulation: false,
      solSpent: out.solSpent,
      exitNote: out.exitNote,
      source: out.source || spec.source,
      sourceMint: out.sourceMint || spec.sourceMint,
      theme: out.theme || spec.theme,
      symbol: out.symbol || spec.symbol,
      name: out.name || spec.name,
      mint: out.mint,
      description: spec.description || '',
      image: spec.image || null,
      imageFile: spec.imageFile || null,
      metadataUri: out.metadataUri || null,
      metadataProvider: out.metadataProvider || null,
      attachedSocials: out.attachedSocials || null,
      xPost: out.xPost || null,
      fromBrief: spec.fromBrief === true,
      briefConceptId: spec.briefConceptId || null,
      exitLadderArmed: out.exitLadderArmed === true,
      skips
    });
  }

  async function cycle(manual, options = {}) {
    const sim = isSimulation();
    if (sim && state.liveArmed) {
      state.liveArmed = false;
      commit({
        action: 'disarm',
        reason: 'LIVE auto-launch disarmed: mode switched to simulation',
        status: 'Disarmed',
        launched: false,
        disarmed: true
      });
    }
    const armed = isSimulation() !== true && state.liveArmed === true;
    const cadenceOptions = { bypassCooldown: options.bypassCooldown === true };
    const idleStatus = sim || armed ? 'Stopped' : LIVE_STATUS;
    if (!manual && !state.running) {
      return commit({ action: 'skip', reason: 'stopped', launched: false, status: idleStatus });
    }
    if (sim || armed) {
      const blocked = cadenceBlock(state.config, cadenceRows(sim), now(), cadenceOptions);
      if (blocked) return commit({ action: 'skip', reason: blocked, launched: false, status: blocked });
    }
    const selected = await selectCandidate(recentSets(now()));
    if (!selected.spec) {
      return commit({
        action: 'skip',
        reason: selected.reason,
        launched: false,
        status: (sim || armed) ? selected.reason : LIVE_STATUS,
        skips: selected.skips
      });
    }
    if (!manual && !state.running) {
      return commit({ action: 'skip', reason: 'stopped', launched: false, status: idleStatus, skips: selected.skips });
    }
    if (isSimulation() !== true && state.liveArmed !== true) {
      return commit({
        action: 'alert',
        reason: LIVE_STATUS,
        status: LIVE_STATUS,
        launched: false,
        ...candidateFields(selected.spec, selected.skips)
      });
    }
    const blockedAgain = cadenceBlock(state.config, cadenceRows(isSimulation()), now(), cadenceOptions);
    if (blockedAgain) {
      return commit({ action: 'skip', reason: blockedAgain, launched: false, status: blockedAgain, skips: selected.skips });
    }
    if (isSimulation() !== true) {
      return runLiveCycle(selected.spec, selected.skips);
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
        ...candidateFields(selected.spec, selected.skips)
      });
    }
    if (isSimulation() !== true || !out || out.simulation !== true || out.success !== true || out.launched !== true) {
      if (isSimulation() !== true) {
        state.liveArmed = false;
        return commit({
          action: 'alert',
          reason: LIVE_STATUS,
          status: LIVE_STATUS,
          launched: false,
          ...candidateFields(selected.spec, selected.skips)
        });
      }
      return commit({
        action: 'skip',
        reason: (out && (out.error || out.reason)) || 'sim launch failed',
        launched: false,
        ...candidateFields(selected.spec, selected.skips)
      });
    }
    let simSiteSlug = null;
    if (typeof deps.rememberSimPage === 'function') {
      try {
        const page = renderCoinPage({
          name: selected.spec.name,
          symbol: selected.spec.symbol,
          description: selected.spec.description,
          mint: out.mint,
          twitter: selected.spec.defaultSocials && selected.spec.defaultSocials.twitter,
          image: selected.spec.image,
          preview: true
        });
        if (page.slug && page.html) {
          deps.rememberSimPage(page.slug, page.html);
          simSiteSlug = page.slug;
        }
      } catch (err) { /* a preview failure must not fail the sim launch */ }
    }
    return commit({
      action: 'launch',
      reason: `Simulated ${out.source || selected.spec.source} launch`,
      status: 'Simulated launch',
      launched: true,
      simSiteSlug,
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

  function setLiveArmed(armed, options = {}) {
    if (armed !== true && armed !== false) {
      const err = new ValidationError('armed must be true or false');
      err.statusCode = 400;
      throw err;
    }
    if (armed !== true) {
      state.liveArmed = false;
      return snapshot();
    }
    if (!options || options.confirm !== true) {
      const err = new ValidationError('Arming LIVE auto-launch requires confirm: true');
      err.statusCode = 400;
      throw err;
    }
    if (isSimulation() !== false) {
      const err = new ValidationError('LIVE auto-launch can only be armed while the desk is in LIVE mode');
      err.statusCode = 400;
      throw err;
    }
    state.liveArmed = true;
    if (typeof deps.onLiveArm === 'function') {
      try { deps.onLiveArm(); } catch (err) { /* arming the launch loop still succeeds */ }
    }
    return snapshot();
  }

  function noteSimulationMode(simulation) {
    if (simulation === true && state.liveArmed) {
      state.liveArmed = false;
      return commit({
        action: 'disarm',
        reason: 'LIVE auto-launch disarmed: mode switched to simulation',
        status: 'Disarmed',
        launched: false,
        disarmed: true
      });
    }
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

  function xPostsToday() {
    const day = utcDay(now());
    return state.launches.filter(row => (
      row && row.simulation === false && row.xPost && row.xPost.status === 'posted' && utcDay(row.xPost.at || row.at) === day
    )).length;
  }

  async function postToX(mint) {
    if (isSimulation()) return { posted: false, reason: 'SIM does not post to X' };
    const key = String(mint || '').trim();
    const row = state.launches.find(item => item && item.mint === key && item.simulation === false);
    if (!row) return { posted: false, reason: 'No live auto-launch for that mint' };
    if (row.xPost && isHttpsUri(row.xPost.tweetUrl)) {
      return { posted: true, deduped: true, tweetUrl: row.xPost.tweetUrl, reason: 'already posted' };
    }
    const result = await postLaunchToX({
      name: row.name,
      symbol: row.symbol,
      description: row.description,
      autoPostX: true,
      maxXPostsPerDay: state.config.maxXPostsPerDay,
      defaultSocials: {
        twitter: state.config.defaultXUrl,
        telegram: state.config.defaultTelegramUrl,
        website: state.config.defaultWebsiteUrl
      }
    }, {
      mint: row.mint,
      image: null,
      socials: row.attachedSocials,
      deps,
      manual: true
    });
    row.xPost = {
      status: result.status,
      tweetUrl: result.tweetUrl || null,
      reason: result.reason || null,
      at: now()
    };
    persist();
    const line = result.tweetUrl ? `X post: ${result.tweetUrl}` : (result.reason || 'X post skipped');
    if (typeof deps.onDecision === 'function') {
      try {
        deps.onDecision({ action: 'x-post', reason: line, mint: row.mint, symbol: row.symbol, launched: false });
      } catch (err) { /* a log failure must not hide the post result */ }
    }
    return {
      posted: result.status === 'posted',
      deduped: false,
      tweetUrl: result.tweetUrl || null,
      reason: result.reason || null
    };
  }

  function socialsDetail(mint) {
    const key = String(mint || '').trim();
    if (!key) return null;
    const row = state.launches.find(item => item && item.mint === key);
    if (!row) return null;
    if (row.simulation === false) {
      return {
        kind: 'live',
        mint: row.mint,
        name: row.name || '',
        symbol: row.symbol || '',
        description: row.description || '',
        metadataUri: row.metadataUri || null,
        metadataProvider: row.metadataProvider === 'pinata' || row.metadataProvider === 'github' ? row.metadataProvider : null,
        attachedSocials: publicAttached(row.attachedSocials)
      };
    }
    const preview = socialsPreview(key);
    return preview ? { kind: 'sim', preview } : null;
  }

  load();

  return {
    snapshot,
    updateConfig,
    setLiveArmed,
    noteSimulationMode,
    start,
    stop,
    runOnce,
    socialsPreview,
    socialsDetail,
    postToX,
    xPostsToday,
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
  assertAutoLaunchCaps,
  executeSimLaunch,
  executeLiveLaunch,
  createAutoLauncher,
  attachLaunchpadRoutes,
  attachMetaBriefRoutes
};
