const fs = require('fs');
const path = require('path');
const { PublicKey } = require('@solana/web3.js');
const { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, unpackMint, getExtensionData, ExtensionType } = require('@solana/spl-token');
const { bondingCurvePda } = require('./curveFeed');
const { decodeBondingCurve } = require('./curveFeed');
const { canonicalPoolPda, decodePool } = require('./pumpSwap');
const { bondingProgress, DEFAULT_GLOBAL } = require('./bondingCurve');
const config = require('./config');
const { createStore } = require('./research/store');
const { pumpUrl, fetchPumpJson, fetchPumpCoin, fetchCreatedCoins, isPumpFrontendUrl, hostOf } = require('./pumpApi');
const { readMintMetadata } = require('./tokenMetadata');
const { linkSerialDevs } = require('./research/serialDev');
const { assessMint } = require('./research/bleedExit');
const { ValidationError } = require('./validation');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DEFAULT_BLACKLIST = path.join(DATA_DIR, 'dev-blacklist.json');
const DEFAULT_LAUNCHED = path.join(DATA_DIR, 'launched-mints.json');
function pumpCoinUrl(mint) {
  return pumpUrl(`/coins/search-unrestricted?searchTerm=${encodeURIComponent(mint)}&offset=0&limit=10&includeNsfw=true`);
}

function pumpUserUrl(creator, offset) {
  return pumpUrl(`/coins/search-unrestricted?creator=${encodeURIComponent(creator)}&offset=${offset}&limit=50&includeNsfw=false&sort=created_timestamp&order=DESC&program=pump`);
}
const RUGCHECK = 'https://api.rugcheck.xyz/v1/tokens/';

const DEFAULT_AUTO = {
  enabled: true,
  rugHistory: true,
  devHoldPct: 10,
  rugcheckDanger: true,
  distributionCampaign: true,
  serialDev: true
};

function check(id, label, status, reason) {
  return { id, label, status, reason: reason || '', at: Date.now() };
}

function overallFromChecks(checks) {
  const rows = checks || [];
  const unknown = rows.filter(row => row && row.status === 'unknown').length;
  const redsAll = rows.filter(row => row && row.status === 'red').length;
  const scored = rows.filter(row => row && row.status && row.status !== 'unknown' && row.status !== 'na');
  if (!scored.length) return { overall: 'unknown', score: null, unknown, reds: redsAll };
  const reds = scored.filter(row => row.status === 'red').length;
  const yellows = scored.filter(row => row.status === 'yellow').length;
  let overall = reds ? 'red' : yellows ? 'yellow' : 'green';
  if (overall !== 'red' && unknown >= 8) overall = 'incomplete';
  return {
    overall,
    score: Math.max(0, 100 - reds * 25 - yellows * 10),
    unknown,
    reds: redsAll
  };
}

function num(value) {
  if (value == null || value === '') return null;
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : null;
}

function classifyRugcheck(report) {
  if (!report || typeof report !== 'object') {
    return check('rugcheck', 'RugCheck', 'unknown', 'RugCheck returned no report');
  }
  const risks = Array.isArray(report.risks) ? report.risks : [];
  const danger = risks.filter(row => String(row.level || '').toLowerCase() === 'danger');
  const warn = risks.filter(row => String(row.level || '').toLowerCase() === 'warn');
  const score = num(report.score_normalised != null ? report.score_normalised : report.score);
  let status = 'green';
  if (report.rugged === true || danger.length || (score != null && score >= 60)) status = 'red';
  else if (warn.length || (score != null && score >= 30)) status = 'yellow';
  const names = danger.concat(warn).map(row => row.name || row.description).filter(Boolean).slice(0, 3);
  const parts = [];
  if (score != null) parts.push(`normalised score ${score}`);
  if (names.length) parts.push(names.join(', '));
  if (!parts.length) parts.push('No listed risks');
  return check('rugcheck', 'RugCheck', status, parts.join(' · '));
}

function classifyAuthorities(info) {
  if (!info) return check('authorities', 'Mint and freeze authority', 'unknown', 'Mint account was not read');
  const problems = [];
  if (info.mintAuthority) problems.push('mint authority is still set');
  if (info.freezeAuthority) problems.push('freeze authority is still set');
  const risky = info.extensions || [];
  if (risky.includes('permanentDelegate')) problems.push('Token-2022 permanent delegate');
  if (risky.includes('transferFee')) problems.push('Token-2022 transfer fee');
  if (risky.includes('transferHook')) problems.push('Token-2022 transfer hook');
  if (!problems.length) return check('authorities', 'Mint and freeze authority', 'green', 'Mint and freeze authority are revoked');
  const severe = info.mintAuthority || info.freezeAuthority || risky.includes('permanentDelegate') || risky.includes('transferFee');
  return check('authorities', 'Mint and freeze authority', severe ? 'red' : 'yellow', problems.join('; '));
}

function classifyHolders(input) {
  if (!input || !Array.isArray(input.accounts) || input.supplyRaw == null) {
    return check('holders', 'Holders', 'unknown', 'Holder list or supply was not read');
  }
  const exclude = new Set(input.exclude || []);
  const rows = input.accounts.filter(row => row && row.address && !exclude.has(row.address));
  const supply = BigInt(input.supplyRaw);
  if (supply <= 0n) return check('holders', 'Holders', 'unknown', 'Mint supply is zero');
  const amounts = rows.map(row => BigInt(row.amount || 0));
  const top = amounts.slice(0, 10).reduce((sum, amount) => sum + amount, 0n);
  const largest = amounts.reduce((max, amount) => (amount > max ? amount : max), 0n);
  const topPct = Number((top * 10000n) / supply) / 100;
  const largestPct = Number((largest * 10000n) / supply) / 100;
  const countText = input.holderCount != null ? `${input.holderCount} holders` : 'holder count not provided';
  let status = 'green';
  if (topPct >= 50 || largestPct >= 20) status = 'red';
  else if (topPct >= 30 || largestPct >= 10) status = 'yellow';
  return check('holders', 'Holders', status, `${countText}; top 10 ${topPct.toFixed(1)}%; largest non-pool ${largestPct.toFixed(1)}%`);
}

function classifySnipers(cluster) {
  if (!cluster || cluster.unknown || cluster.pct == null) {
    return check('snipers', 'Launch bundle', 'unknown', (cluster && cluster.reason) || 'First-block buyers were not read');
  }
  const pct = Number(cluster.pct);
  const status = pct >= 30 ? 'red' : pct >= 10 ? 'yellow' : 'green';
  const buyers = cluster.buyers == null ? null : Number(cluster.buyers);
  const reason = buyers == null
    ? `${pct.toFixed(1)}% of supply bought in the first block`
    : `${pct.toFixed(1)}% of supply bought in the first block by ${buyers} wallets`;
  return check('snipers', 'Launch bundle', status, reason);
}

function classifyCurve(decoded) {
  if (!decoded) return check('bonding', 'Bonding curve', 'unknown', 'Bonding curve account was not read');
  if (decoded.complete) return check('bonding', 'Bonding curve', 'green', 'Graduated to PumpSwap');
  const progress = bondingProgress(decoded.realTokenReserves, DEFAULT_GLOBAL.initialRealTokenReserves, false);
  const status = progress >= 90 ? 'yellow' : 'green';
  return check('bonding', 'Bonding curve', status, `${progress.toFixed(1)}% of the curve is filled`);
}

function classifyMarket(pair) {
  if (!pair) return check('market', 'Liquidity and volume', 'unknown', 'DexScreener has no pair');
  const liq = num(pair.liquidity && pair.liquidity.usd);
  const volume = pair.volume || {};
  const txns = pair.txns || {};
  const parts = [];
  if (liq != null) parts.push(`liquidity $${Math.round(liq)}`);
  ['m5', 'h1', 'h24'].forEach(key => {
    const label = key === 'm5' ? '5m' : key === 'h1' ? '1h' : '24h';
    if (num(volume[key]) != null) parts.push(`${label} vol $${Math.round(volume[key])}`);
    const side = txns[key] || {};
    if (num(side.buys) != null || num(side.sells) != null) {
      parts.push(`${label} ${side.buys == null ? '—' : side.buys} buys / ${side.sells == null ? '—' : side.sells} sells`);
    }
  });
  if (!parts.length) return check('market', 'Liquidity and volume', 'unknown', 'DexScreener pair has no liquidity or volume fields');
  let status = 'green';
  if (liq != null && liq < 1000) status = 'red';
  else if (liq != null && liq < 10000) status = 'yellow';
  return check('market', 'Liquidity and volume', status, parts.join(' · '));
}

function classifyAge(createdMs, now) {
  if (!Number.isFinite(createdMs)) return check('age', 'Age', 'unknown', 'Creation time was not found');
  const minutes = Math.max(0, (now - createdMs) / 60000);
  const text = minutes < 120 ? `${minutes.toFixed(0)} minutes old` : `${(minutes / 60).toFixed(1)} hours old`;
  const status = minutes < 10 ? 'red' : minutes < 60 ? 'yellow' : 'green';
  return check('age', 'Age', status, text);
}

function classifySocials(source) {
  if (!source || source.ok === false) return check('socials', 'Socials', 'unknown', 'Social links were not read');
  const present = ['twitter', 'telegram', 'website'].filter(key => source[key]);
  if (!present.length) return check('socials', 'Socials', 'yellow', 'No Twitter, Telegram, or website');
  return check('socials', 'Socials', 'green', present.join(', '));
}

function classifyCoordinated(row) {
  if (!row || row.coordinatedSupplyPct == null) {
    return check('coordinated', 'Coordinated early wallets', 'unknown', 'Early-wallet behavior was not read');
  }
  const pct = Number(row.coordinatedSupplyPct);
  const status = pct >= 20 ? 'red' : pct >= 8 ? 'yellow' : 'green';
  const why = Array.isArray(row.reasons) && row.reasons.length ? row.reasons.slice(0, 3).join('; ') : 'no shared pattern';
  return check('coordinated', 'Coordinated early wallets', status, `${pct.toFixed(1)}% of supply. ${why}`);
}

function classifyDistribution(row) {
  if (!row || row.recipientCount == null) {
    return check('distribution', 'Token distribution', 'unknown', 'Token transfers from the dev were not read');
  }
  const share = row.supplyPct == null ? 'unknown share' : `${Number(row.supplyPct).toFixed(1)}%`;
  const parts = [`Supply sent to ${row.recipientCount} wallets: ${share}`];
  if (row.campaign === true) parts.push('Dev running multi-coin distribution campaign');
  const status = row.campaign === true || (row.supplyPct != null && row.supplyPct >= 15) ? 'red' : row.recipientCount >= 10 ? 'yellow' : 'green';
  return check('distribution', 'Token distribution', status, parts.join('. '));
}

function classifyWash(row) {
  if (!row || (row.washVolumePct == null && row.microBuyTxShare == null)) {
    return check('wash', 'Wash trading', 'unknown', 'Buy and sell tape was not read');
  }
  const wash = row.washVolumePct == null ? null : Number(row.washVolumePct);
  const micro = row.microBuyTxShare == null ? null : Number(row.microBuyTxShare);
  const status = (wash != null && wash >= 30) || (micro != null && micro >= 50) ? 'red' : (wash != null && wash >= 10) || (micro != null && micro >= 25) ? 'yellow' : 'green';
  const parts = [];
  if (wash != null) parts.push(`wash volume ${wash.toFixed(1)}%`);
  if (micro != null) parts.push(`micro-buy txs ${micro.toFixed(1)}%`);
  const why = Array.isArray(row.reasons) && row.reasons.length ? row.reasons.join('; ') : '';
  return check('wash', 'Wash trading', status, [parts.join('; '), why].filter(Boolean).join('. '));
}

function classifyHolderPadding(row) {
  if (!row || (row.noBuyHolderPct == null && row.dustHolderCount == null && row.paddedHolderPct == null)) {
    return check('holderPadding', 'Holder padding', 'unknown', 'Holder transfers were not read');
  }
  const padded = row.paddedHolderPct == null ? null : Number(row.paddedHolderPct);
  const noBuy = row.noBuyHolderPct == null ? null : Number(row.noBuyHolderPct);
  const dust = row.dustHolderCount == null ? null : Number(row.dustHolderCount);
  const status = (padded != null && padded >= 30) || (noBuy != null && noBuy >= 40) ? 'red' : (padded != null && padded >= 10) || (dust != null && dust >= 20) ? 'yellow' : 'green';
  const parts = [];
  if (dust != null) parts.push(`${dust} dust holders`);
  if (noBuy != null) parts.push(`${noBuy.toFixed(1)}% of holders have no buy`);
  if (padded != null) parts.push(`padded holders ${padded.toFixed(1)}%`);
  return check('holderPadding', 'Holder padding', status, parts.join('; '));
}

function classifyLadder(row) {
  if (!row || row.flagged == null) return check('ladderDump', 'Ladder dump', 'unknown', 'Dev and cluster sells were not read');
  if (!row.flagged) return check('ladderDump', 'Ladder dump', 'green', 'No even sell cadence across dev-linked wallets');
  const sol = row.soldSol == null ? 'unknown SOL' : `${Number(row.soldSol).toFixed(3)} SOL`;
  const supply = row.soldSupplyPct == null ? 'unknown supply' : `${Number(row.soldSupplyPct).toFixed(1)}% of supply`;
  const cadence = row.cadence || 'even slices';
  const heavy = row.soldSupplyPct != null && row.soldSupplyPct >= 10;
  return check('ladderDump', 'Ladder dump', heavy ? 'red' : 'yellow', `Sold ${sol} (${supply}) on cadence ${cadence}`);
}

function classifyMigration(row) {
  if (row && row.na) return check('migrationDump', 'Migration dump', 'na', 'has not graduated');
  if (!row || (row.flagged == null && row.dumpedSupplyPct == null)) {
    return check('migrationDump', 'Migration dump', 'unknown', 'Post-migration pool trades were not read');
  }
  if (row.flagged === false && row.dumpedSupplyPct === 0) {
    return check('migrationDump', 'Migration dump', 'green', 'No early or coordinated dump in the post-migration window');
  }
  const pct = row.dumpedSupplyPct == null ? 'unknown supply' : `${Number(row.dumpedSupplyPct).toFixed(1)}%`;
  const timing = row.firstDumpMs == null ? 'timing unknown' : `${Math.round(row.firstDumpMs / 60000)} min after graduation`;
  const heavy = row.dumpedSupplyPct != null && row.dumpedSupplyPct >= 10;
  return check('migrationDump', 'Migration dump', heavy || row.flagged ? 'red' : 'yellow', `Dumped ${pct} ${timing}`);
}

function classifySerial(row, blacklisted) {
  if (!row || row.linkedPriorCoins == null) return check('serialDev', 'Serial dev', 'unknown', 'Dev links across coins were not read');
  const listed = (row.linkedDevs || []).filter(address => blacklisted && blacklisted.has(address));
  const rugged = row.linkedPriorCoins.filter(coin => coin && coin.rugged === true);
  if (listed.length || rugged.length) {
    const parts = [];
    if (listed.length) parts.push(`Linked to blacklisted dev ${listed[0]}`);
    if (rugged.length) parts.push(`${rugged.length} linked prior coin${rugged.length === 1 ? '' : 's'} rugged`);
    const outcomes = row.linkedPriorCoins.slice(0, 3).map(coin => `${coin.mint} ${coin.peakMcapUsd == null ? 'peak unknown' : `peak $${coin.peakMcapUsd}`}`);
    return check('serialDev', 'Serial dev', 'red', `${parts.join('. ')}. ${outcomes.join('; ')}`);
  }
  if (row.linkedPriorCoins.length) {
    return check('serialDev', 'Serial dev', 'yellow', `Linked to ${row.linkedPriorCoins.length} prior coin${row.linkedPriorCoins.length === 1 ? '' : 's'} from a fresh dev wallet`);
  }
  return check('serialDev', 'Serial dev', 'green', 'No fresh dev wallet shares this treasury or metadata');
}

function classifyKolShadow(row) {
  if (!row || row.shadowCount == null) return check('kolShadow', 'KOL shadow sells', 'unknown', 'KOL buys and shadow wallets were not read');
  const count = Number(row.shadowCount);
  const share = row.supplyPct == null ? 'unknown supply' : `${Number(row.supplyPct).toFixed(1)}%`;
  const why = Array.isArray(row.reasons) && row.reasons.length ? row.reasons.join('; ') : 'none';
  const status = row.repeat || (row.supplyPct != null && row.supplyPct >= 10) || count >= 3 ? 'red' : count > 0 ? 'yellow' : 'green';
  return check('kolShadow', 'KOL shadow sells', status, `${count} shadow wallets; ${share}. ${why}`);
}

function classifyMcRun(row) {
  if (!row || row.flagged == null) return check('mcRun', 'Same-timestamp market cap', 'unknown', 'Same-slot buys and market cap were not both read');
  if (!row.flagged) return check('mcRun', 'Same-timestamp market cap', 'green', 'No same-timestamp buy run');
  return check('mcRun', 'Same-timestamp market cap', 'red', `${row.buyCount} buys from $${Number(row.mcapLow)} to $${Number(row.mcapHigh)}`);
}

function classifyScaleOut(row) {
  if (!row || row.flagged == null) return check('scaleOut', 'Scale-out into a rising chart', 'unknown', 'Sell trail and market cap were not both read');
  if (!row.flagged) return check('scaleOut', 'Scale-out into a rising chart', 'green', 'No dense sell trail while market cap was rising');
  const sol = row.soldSol == null ? 'unknown SOL' : `${Number(row.soldSol).toFixed(3)} SOL`;
  const supply = row.soldSupplyPct == null ? 'unknown supply' : `${Number(row.soldSupplyPct).toFixed(1)}% of supply`;
  const change = row.mcapChange == null ? 'MC change unknown' : `MC ${row.mcapChange >= 0 ? '+' : ''}${row.mcapChange}`;
  return check('scaleOut', 'Scale-out into a rising chart', 'yellow', `${row.sellCount} sells, ${sol}, ${supply}, ${change}`);
}

function classifyInstantBond(row) {
  if (row && row.na) return check('instantBond', 'Near-instant bonding', 'na', 'has not graduated');
  if (!row || row.flagged == null) {
    const why = row && row.durationMs != null ? 'Snipe burst was not read' : 'Create and graduation times were not both read';
    return check('instantBond', 'Near-instant bonding', 'unknown', why);
  }
  if (!row.flagged) {
    const seen = row.durationMs == null ? 'Coin has not graduated' : `Graduated in ${Math.round(row.durationMs / 1000)}s`;
    return check('instantBond', 'Near-instant bonding', 'green', seen);
  }
  const seconds = Math.round(row.durationMs / 1000);
  const reason = row.rushed === true
    ? `Rushed bonding: graduated in ${seconds}s with a failed-snipe burst`
    : `Graduated in ${seconds}s`;
  return check('instantBond', 'Near-instant bonding', 'red', reason);
}

function classifyTopTraders(row) {
  if (!row || row.linkedProfitPct == null) {
    return check('topTraders', 'Top traders', 'unknown', 'Wallet profit from the tape was not read');
  }
  const pct = Number(row.linkedProfitPct);
  const organic = row.organicProfitPct == null ? 'unknown' : `${Number(row.organicProfitPct).toFixed(1)}%`;
  const status = pct >= 50 ? 'red' : pct >= 25 ? 'yellow' : 'green';
  const count = Array.isArray(row.wallets) ? row.wallets.length : 0;
  return check('topTraders', 'Top traders', status, `${count} wallets. ${pct.toFixed(1)}% of profit to linked wallets, ${organic} organic`);
}

function classifyNonMigrator(row) {
  if (!row || row.nonMigrator == null) {
    return check('nonMigrator', 'Non-migrator', 'unknown', 'Prior coins near migration were not read');
  }
  if (!row.nonMigrator) return check('nonMigrator', 'Non-migrator', 'green', 'No prior coin stalled at the migration line');
  const history = Array.isArray(row.history) ? row.history : [];
  const detail = history.map(item => {
    const parts = [];
    if (item.nearMigration) parts.push('near migration');
    if (item.forcedDump) parts.push('forced migration dump');
    return `${item.mint} ${parts.join(' and ') || 'pattern'}`;
  }).join('; ');
  return check('nonMigrator', 'Non-migrator', 'red', `Dev is a non-migrator. ${detail || 'Prior coins showed the pattern'}`);
}

function classifyOrigin(row) {
  if (!row || row.status == null || row.status === 'unknown') {
    return check('origin', 'OG or vamp', 'unknown', (row && row.reason) || 'Lookalike search was not read');
  }
  if (row.status === 'og') return check('origin', 'OG or vamp', 'green', `${row.label}. ${row.reason || ''}`.trim());
  if (row.status === 'possible') return check('origin', 'OG or vamp', 'yellow', `${row.label}. ${row.reason || ''}`.trim());
  const buying = row.ogDevBuying === true ? ' OG dev is buying this vamp.' : '';
  return check('origin', 'OG or vamp', row.ogDevBuying === true ? 'red' : 'yellow', `${row.label}. ${row.reason || ''}${buying}`.trim());
}

function classifyPump(row) {
  if (!row || !Array.isArray(row.pumps) || row.aboveSecondPumpThreshold == null) {
    return check('pumpPhase', 'Pump phase', 'unknown', 'Market cap series was not read in USD');
  }
  const rule = row.armAfterPump === 1
    ? 'peak stayed below the second-pump threshold, so pump 1 arms the exit'
    : 'peak cleared the second-pump threshold, so pump 2 arms the exit';
  return check('pumpPhase', 'Pump phase', row.armed ? 'yellow' : 'green', `${row.pumps.length} pumps. ${rule}`);
}

function classifyBleed(row) {
  if (!row || row.flagged == null) return check('bleed', 'Slow bleed', 'unknown', (row && row.reason) || 'Linked sells after the armed pump were not read');
  if (!row.flagged) return check('bleed', 'Slow bleed', 'green', 'No slow bleed after the armed pump');
  const sol = row.soldSol == null ? 'unknown SOL' : `${Number(row.soldSol).toFixed(3)} SOL`;
  const supply = row.soldSupplyPct == null ? 'unknown supply' : `${Number(row.soldSupplyPct).toFixed(1)}% of supply`;
  const absorb = row.buyAbsorptionRatio == null ? 'absorption unknown' : `buy absorption ${Number(row.buyAbsorptionRatio).toFixed(2)}`;
  const fromPeak = row.mcapFromPeak == null ? 'MC from peak unknown' : `MC at ${Math.round(row.mcapFromPeak * 100)}% of peak`;
  return check('bleed', 'Slow bleed', 'red', `Started ${row.bleedStart}. Sold ${sol} (${supply}). ${absorb}. ${fromPeak}`);
}

function classifyFundingClusters(row) {
  if (!row || row.largestClusterSupplyPct == null) {
    return check('fundingClusters', 'Funding clusters', 'unknown', (row && row.reason) || 'Early-buyer funding was not read');
  }
  const pct = Number(row.largestClusterSupplyPct);
  const devPct = row.devLinkedClusterSupplyPct == null ? null : Number(row.devLinkedClusterSupplyPct);
  const status = pct >= 20 || (devPct != null && devPct >= 10) ? 'red' : pct >= 8 ? 'yellow' : 'green';
  const count = row.clusterCount == null ? 'unknown count' : `${row.clusterCount} cluster${row.clusterCount === 1 ? '' : 's'}`;
  const dev = devPct == null ? '' : `; dev-linked ${devPct.toFixed(1)}%`;
  return check('fundingClusters', 'Funding clusters', status, `${count}; largest ${pct.toFixed(1)}% of supply${dev}`);
}

function classifyDevAssociated(pct) {
  if (pct == null || !Number.isFinite(Number(pct))) {
    return check('devAssociated', 'Dev-associated hold', 'unknown', 'Dev-linked wallets were not identified');
  }
  const value = Number(pct);
  const status = value > 10 ? 'red' : value > 2 ? 'yellow' : 'green';
  return check('devAssociated', 'Dev-associated hold', status, `Linked wallets hold ${value.toFixed(2)}% of supply`);
}

function classifyDevHolding(pct) {
  if (pct == null || !Number.isFinite(Number(pct))) return check('devHolding', 'Dev holding', 'unknown', 'Creator balance was not read');
  const value = Number(pct);
  const status = value > 10 ? 'red' : value > 2 ? 'yellow' : 'green';
  return check('devHolding', 'Dev holding', status, `Dev holds ${value.toFixed(2)}% of supply`);
}

function classifyDevFlow(flow) {
  if (!flow || flow.unknown) return check('devFlow', 'Dev buys and sells', 'unknown', (flow && flow.reason) || 'Creator trade history was not read');
  return check('devFlow', 'Dev buys and sells', flow.status || 'green', flow.reason);
}

function classifyCreatedCoins(coins) {
  if (coins && coins.emptyIndex) return check('devCoins', 'Dev created coins', 'unknown', 'Pump creator index returned no coins');
  if (!Array.isArray(coins)) return check('devCoins', 'Dev created coins', 'unknown', 'Creator coin list was not read');
  const graduated = coins.filter(coin => coin && coin.complete === true).length;
  const died = coins.filter(coin => coin && coin.complete === false && num(coin.usd_market_cap) != null && coin.usd_market_cap < 1000).length;
  const status = coins.length >= 5 && graduated === 0 ? 'yellow' : 'green';
  return check('devCoins', 'Dev created coins', status, `${coins.length} created, ${graduated} graduated, ${died} under $1k and not graduated`);
}

function classifyRugHistory(coins, rugcheck) {
  if (rugcheck && rugcheck.rugged === true) return check('rugHistory', 'Rug history', 'red', 'RugCheck marks this token rugged');
  if (coins && coins.emptyIndex) return check('rugHistory', 'Rug history', 'unknown', 'Pump creator index returned no coins, so rug history was not measured');
  if (!Array.isArray(coins)) return check('rugHistory', 'Rug history', 'unknown', 'Prior coins were not read');
  const collapsed = coins.filter(coin => {
    const peak = num(coin && (coin.peak_market_cap != null ? coin.peak_market_cap : coin.ath_market_cap));
    const now = num(coin && coin.usd_market_cap);
    return peak != null && peak > 0 && now != null && now <= peak * 0.1;
  });
  if (!coins.some(coin => num(coin && (coin.peak_market_cap != null ? coin.peak_market_cap : coin.ath_market_cap)) != null)) {
    return check('rugHistory', 'Rug history', 'unknown', 'Peak market cap is not on the creator coin list, so a dump timer cannot be measured');
  }
  if (collapsed.length) return check('rugHistory', 'Rug history', 'red', `${collapsed.length} prior coin${collapsed.length === 1 ? '' : 's'} fell more than 90% from the recorded peak`);
  return check('rugHistory', 'Rug history', 'green', 'No prior coin in this list fell more than 90% from its recorded peak');
}

function classifyCreatorFlags(report) {
  if (!report) return check('creatorFlags', 'RugCheck creator flags', 'unknown', 'RugCheck creator flags were not read');
  const insider = report.insiderNetworks || report.graphInsiders || report.insiders;
  const danger = Array.isArray(report.risks) && report.risks.some(row => /creator|insider/i.test(`${row.name || ''} ${row.description || ''}`) && String(row.level || '').toLowerCase() === 'danger');
  if (danger || (Array.isArray(insider) && insider.length)) {
    return check('creatorFlags', 'RugCheck creator flags', 'red', 'RugCheck lists a creator or insider warning');
  }
  return check('creatorFlags', 'RugCheck creator flags', 'green', 'No creator or insider flag on the RugCheck report');
}

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch (err) {
    return fallback;
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readDevAssociated(mint) {
  try {
    const rows = createStore().readJsonl('dev-exits.jsonl');
    const row = rows.filter(item => item && item.mint === mint).pop();
    if (!row || row.associatedHoldPct == null) return null;
    return row.associatedHoldPct;
  } catch (err) {
    return null;
  }
}

function readBehavior(name, mint) {
  try {
    const rows = createStore().readJsonl(name);
    return rows.filter(item => item && item.mint === mint).pop() || null;
  } catch (err) {
    return null;
  }
}

function readFundingClusters(mint) {
  try {
    const rows = createStore().readJsonl('funding-clusters.jsonl');
    const row = rows.filter(item => item && item.mint === mint).pop();
    if (!row || row.largestClusterSupplyPct == null) return null;
    return row;
  } catch (err) {
    return null;
  }
}

function readSniperCluster(mint) {
  try {
    const rows = createStore().readJsonl('snipers.jsonl');
    const row = rows.filter(item => item && item.mint === mint).pop();
    if (!row || row.sameBlockSupplyPct == null) return null;
    return { pct: row.sameBlockSupplyPct, buyers: row.sameBlockCount };
  } catch (err) {
    return null;
  }
}

function defaultResearchConnection() {
  const { rpc } = require('./rpc');
  return rpc.connection;
}

function authoritiesFromRug(rug) {
  if (!rug || typeof rug !== 'object') return null;
  const token = rug.tokenMeta && typeof rug.tokenMeta === 'object' ? rug.tokenMeta : {};
  const hasMint = Object.prototype.hasOwnProperty.call(rug, 'mintAuthority') || Object.prototype.hasOwnProperty.call(token, 'mintAuthority');
  const hasFreeze = Object.prototype.hasOwnProperty.call(rug, 'freezeAuthority') || Object.prototype.hasOwnProperty.call(token, 'freezeAuthority');
  if (!hasMint || !hasFreeze) return null;
  return {
    mintAuthority: rug.mintAuthority || token.mintAuthority || null,
    freezeAuthority: rug.freezeAuthority || token.freezeAuthority || null,
    extensions: Array.isArray(rug.extensions) ? rug.extensions : []
  };
}

function holdersFromRug(rug) {
  const list = rug && Array.isArray(rug.topHolders) ? rug.topHolders : null;
  if (!list || !list.length) return null;
  const supply = num(rug.supply != null ? rug.supply : rug.token && rug.token.supply);
  if (supply == null || supply <= 0) return null;
  const accounts = list.map(row => {
    if (!row || !row.address) return null;
    const amount = row.amount != null ? row.amount : (row.pct != null ? Math.round(supply * Number(row.pct) / 100) : null);
    if (amount == null || !Number.isFinite(Number(amount))) return null;
    return { address: String(row.address), amount: String(amount) };
  }).filter(Boolean);
  if (!accounts.length) return null;
  return { accounts, supplyRaw: String(Math.round(supply)), holderCount: num(rug.totalHolders), exclude: [] };
}

function emptyBlacklist() {
  return { devs: [], flaggedMints: {}, auto: { ...DEFAULT_AUTO } };
}

function createSafetyChecks(options = {}) {
  const blacklistFile = options.blacklistFile || DEFAULT_BLACKLIST;
  const launchedFile = options.launchedFile || DEFAULT_LAUNCHED;
  const ttlMs = options.ttlMs || 60_000;
  const minIntervalMs = options.minIntervalMs == null ? 250 : options.minIntervalMs;
  const fetchJson = options.fetchJson || defaultFetchJson;
  const sniperLookup = options.sniperLookup || readSniperCluster;
  const devLookup = options.devLookup || readDevAssociated;
  const fundingLookup = options.fundingLookup || readFundingClusters;
  const coordinationLookup = options.coordinationLookup || (mint => readBehavior('coordination.jsonl', mint));
  const readNamed = (name, mint) => readBehavior(name, mint);
  const washLookup = options.washLookup || (mint => readNamed('wash.jsonl', mint));
  const holderLookup = options.holderLookup || (mint => readNamed('holder-padding.jsonl', mint));
  const ladderLookup = options.ladderLookup || (mint => readNamed('ladder-dumps.jsonl', mint));
  const migrationLookup = options.migrationLookup || (mint => readNamed('migration-dumps.jsonl', mint));
  const kolShadowLookup = options.kolShadowLookup || (mint => readNamed('kol-shadows.jsonl', mint));
  const mcRunLookup = options.mcRunLookup || (mint => readNamed('mc-runs.jsonl', mint));
  const scaleOutLookup = options.scaleOutLookup || (mint => readNamed('scale-outs.jsonl', mint));
  const bondingLookup = options.bondingLookup || (mint => readNamed('bonding.jsonl', mint));
  const topTraderLookup = options.topTraderLookup || (mint => readNamed('top-traders.jsonl', mint));
  const originLookup = options.originLookup || (async () => ({ status: 'unknown', reason: 'Lookalike search was not run' }));
  const serialLookup = options.serialLookup || (mint => {
    try {
      const rows = linkSerialDevs(createStore().readJsonl('serial-devs.jsonl'));
      return rows ? rows.filter(item => item && item.mint === mint).pop() || null : null;
    } catch (err) {
      return null;
    }
  });
  const distributionLookup = options.distributionLookup || (mint => {
    const { markCampaigns } = require('./research/distribution');
    try {
      const rows = markCampaigns(createStore().readJsonl('distributions.jsonl'));
      return rows.filter(item => item && item.mint === mint).pop() || null;
    } catch (err) {
      return null;
    }
  });
  const connection = Object.prototype.hasOwnProperty.call(options, 'connection') ? options.connection : defaultResearchConnection();
  const candleLookup = options.candleLookup || (async () => null);
  const persistTape = options.persistTape === true;
  const cache = new Map();
  let lastCall = 0;

  async function pace() {
    const wait = minIntervalMs - (Date.now() - lastCall);
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    lastCall = Date.now();
  }

  async function external(url) {
    await pace();
    return fetchJson(url);
  }

  function loadBlacklist() {
    const data = readJson(blacklistFile, emptyBlacklist());
    if (!Array.isArray(data.devs)) data.devs = [];
    if (!data.flaggedMints || typeof data.flaggedMints !== 'object') data.flaggedMints = {};
    data.auto = { ...DEFAULT_AUTO, ...(data.auto || {}) };
    return data;
  }

  function saveBlacklist(data) {
    writeJson(blacklistFile, data);
  }

  function loadLaunched() {
    const data = readJson(launchedFile, { mints: [], simulated: {}, identities: {} });
    if (!Array.isArray(data.mints)) data.mints = [];
    if (!data.simulated || typeof data.simulated !== 'object' || Array.isArray(data.simulated)) data.simulated = {};
    if (!data.identities || typeof data.identities !== 'object' || Array.isArray(data.identities)) data.identities = {};
    return data;
  }

  function isOwnLaunch(mint) {
    const data = loadLaunched();
    return data.mints.includes(mint);
  }

  function listOwnLaunches() {
    return loadLaunched().mints;
  }

  function listOwnLaunchRecords() {
    const data = loadLaunched();
    return data.mints.map(mint => {
      const identity = data.identities[mint] || {};
      const simulated = data.simulated[mint] || {};
      return {
        mint,
        symbol: identity.symbol || simulated.symbol || null,
        name: identity.name || simulated.name || null,
        slug: identity.slug || identity.symbol || simulated.symbol || null
      };
    });
  }

  function isSimLaunch(mint) {
    if (!mint) return false;
    return Object.prototype.hasOwnProperty.call(loadLaunched().simulated, mint);
  }

  function simLaunchMeta(mint) {
    if (!isSimLaunch(mint)) return null;
    return loadLaunched().simulated[mint];
  }

  function noteOwnLaunch(mint, meta) {
    if (!mint) return;
    const data = loadLaunched();
    if (!data.mints.includes(mint)) data.mints.push(mint);
    const previous = data.identities[mint] || {};
    const symbol = meta && meta.symbol ? String(meta.symbol) : (previous.symbol || null);
    const name = meta && meta.name ? String(meta.name) : (previous.name || null);
    if (symbol || name) {
      data.identities[mint] = { symbol, name, slug: symbol, at: Date.now() };
    }
    if (meta && meta.simulated === true) {
      const curveSol = Number(meta.curveSol);
      const priceSol = Number(meta.priceSol);
      data.simulated[mint] = {
        at: Date.now(),
        curveSol: Number.isFinite(curveSol) ? curveSol : null,
        priceSol: Number.isFinite(priceSol) && priceSol > 0 ? priceSol : null,
        symbol,
        name
      };
    } else if (meta && meta.simulated === false) {
      delete data.simulated[mint];
    }
    writeJson(launchedFile, { mints: data.mints, simulated: data.simulated, identities: data.identities });
  }

  function clearSimLaunch(mint) {
    if (!mint || !isSimLaunch(mint)) return false;
    const data = loadLaunched();
    delete data.simulated[mint];
    writeJson(launchedFile, { mints: data.mints, simulated: data.simulated, identities: data.identities });
    cache.delete(String(mint));
    return true;
  }

  async function mintExistsOnChain(mint) {
    if (!connection || typeof connection.getAccountInfo !== 'function') return null;
    try {
      const info = await connection.getAccountInfo(new PublicKey(mint), 'confirmed');
      if (!info || !info.owner || typeof info.owner.equals !== 'function') return false;
      return info.owner.equals(TOKEN_PROGRAM_ID) || info.owner.equals(TOKEN_2022_PROGRAM_ID);
    } catch (err) {
      return null;
    }
  }

  function simLaunchReport(mint) {
    const checks = [
      check('onchain', 'On-chain safety', 'na', 'Simulated launch — not on-chain')
    ];
    return {
      mint,
      ownLaunch: true,
      simulated: true,
      label: 'Simulated launch — not on-chain',
      checkedAt: Date.now(),
      overall: 'na',
      score: null,
      unknown: 0,
      reds: 0,
      pending: false,
      creator: null,
      blacklisted: false,
      blacklistReason: null,
      checks,
      exitAlert: { action: null, reasons: null, armAfterPump: null },
      topTraders: null,
      auto: loadBlacklist().auto
    };
  }

  function simLaunchChart(mint, timeframe, now = Date.now()) {
    const meta = simLaunchMeta(mint);
    if (!meta) return null;
    const price = Number(meta.priceSol) > 0 ? Number(meta.priceSol) : null;
    const tf = String(timeframe || '1m');
    const candle = price
      ? { time: now, open: price, high: price, low: price, close: price, volume: Number(meta.curveSol) || 0 }
      : null;
    return {
      mint,
      simulated: true,
      source: 'Simulated',
      symbol: meta.symbol || null,
      name: meta.name || null,
      priceNative: price,
      servedRes: tf,
      timeframe: tf,
      candles: candle ? [candle] : [],
      supplyUi: 1000000000,
      supplySource: 'sim',
      solUsd: null,
      marketCapSol: price ? price * 1000000000 : null
    };
  }

  function listBlacklist() {
    return loadBlacklist();
  }

  function addBlacklist(address, reason, source) {
    const key = String(address || '').trim();
    if (!key) throw new Error('A dev address is required');
    new PublicKey(key);
    const data = loadBlacklist();
    if (!data.devs.some(row => row.address === key)) {
      data.devs.push({ address: key, reason: reason || 'Manual', source: source || 'manual', at: Date.now() });
      saveBlacklist(data);
    }
    return data;
  }

  function removeBlacklist(address, confirm) {
    if (confirm !== true) throw new ValidationError('Removing a dev requires confirm: true');
    const key = String(address || '').trim();
    const data = loadBlacklist();
    data.devs = data.devs.filter(row => row.address !== key);
    saveBlacklist(data);
    return data;
  }

  function updateSettings(auto) {
    const data = loadBlacklist();
    data.auto = {
      enabled: auto && auto.enabled !== undefined ? Boolean(auto.enabled) : data.auto.enabled,
      rugHistory: auto && auto.rugHistory !== undefined ? Boolean(auto.rugHistory) : data.auto.rugHistory,
      devHoldPct: auto && auto.devHoldPct != null ? Number(auto.devHoldPct) : data.auto.devHoldPct,
      rugcheckDanger: auto && auto.rugcheckDanger !== undefined ? Boolean(auto.rugcheckDanger) : data.auto.rugcheckDanger,
      distributionCampaign: auto && auto.distributionCampaign !== undefined ? Boolean(auto.distributionCampaign) : data.auto.distributionCampaign,
      serialDev: auto && auto.serialDev !== undefined ? Boolean(auto.serialDev) : data.auto.serialDev
    };
    saveBlacklist(data);
    return data.auto;
  }

  function isMintFlagged(mint) {
    const data = loadBlacklist();
    return Boolean(data.flaggedMints[mint]);
  }

  function flagMint(mint, creator) {
    if (!mint) return;
    const data = loadBlacklist();
    data.flaggedMints[mint] = { creator: creator || null, at: Date.now() };
    saveBlacklist(data);
  }

  async function readAuthorities(mint) {
    if (!connection || typeof connection.getAccountInfo !== 'function') return null;
    try {
      const info = await connection.getAccountInfo(new PublicKey(mint), 'confirmed');
      if (!info) return null;
      const program = info.owner.equals(TOKEN_2022_PROGRAM_ID) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
      const unpacked = unpackMint(new PublicKey(mint), info, program);
      const extensions = [];
      const tlv = unpacked.tlvData || Buffer.alloc(0);
      if (getExtensionData(ExtensionType.PermanentDelegate, tlv)) extensions.push('permanentDelegate');
      if (getExtensionData(ExtensionType.TransferFeeConfig, tlv)) extensions.push('transferFee');
      if (getExtensionData(ExtensionType.TransferHook, tlv)) extensions.push('transferHook');
      return {
        mintAuthority: unpacked.mintAuthority ? unpacked.mintAuthority.toBase58() : null,
        freezeAuthority: unpacked.freezeAuthority ? unpacked.freezeAuthority.toBase58() : null,
        extensions
      };
    } catch (err) {
      return null;
    }
  }

  async function readHolders(mint) {
    if (!connection) return null;
    try {
      const supply = await connection.getTokenSupply(new PublicKey(mint), 'confirmed');
      const largest = await connection.getTokenLargestAccounts(new PublicKey(mint), 'confirmed');
      const curve = bondingCurvePda(mint, config.PUMP_PROGRAM_ID);
      let program = TOKEN_PROGRAM_ID;
      try {
        const info = await connection.getAccountInfo(new PublicKey(mint), 'confirmed');
        if (info && info.owner.equals(TOKEN_2022_PROGRAM_ID)) program = TOKEN_2022_PROGRAM_ID;
      } catch (err) { /* classic ATA is the fallback */ }
      const curveAta = getAssociatedTokenAddressSync(new PublicKey(mint), curve, true, program).toBase58();
      const exclude = [curve.toBase58(), curveAta];
      try {
        const poolInfo = await connection.getAccountInfo(canonicalPoolPda(mint), 'confirmed');
        const pool = decodePool(poolInfo && poolInfo.data);
        if (pool && pool.baseVault) exclude.push(pool.baseVault);
      } catch (err) { /* an open curve has no pool vault */ }
      const value = supply && supply.value;
      return {
        accounts: (largest && largest.value || []).map(row => ({
          address: row.address && row.address.toBase58 ? row.address.toBase58() : String(row.address),
          amount: row.amount
        })),
        supplyRaw: value && value.amount,
        holderCount: null,
        exclude
      };
    } catch (err) {
      return null;
    }
  }

  async function readCurve(mint) {
    if (!connection || typeof connection.getAccountInfo !== 'function') return null;
    try {
      const info = await connection.getAccountInfo(bondingCurvePda(mint, config.PUMP_PROGRAM_ID), 'confirmed');
      return decodeBondingCurve(info && info.data);
    } catch (err) {
      return null;
    }
  }

  async function creatorBalancePct(creator, mint, supplyRaw) {
    if (!connection || !creator || !supplyRaw) return null;
    if (typeof connection.getMultipleAccountsInfo === 'function') {
      try {
        const { readMintTokenBalances } = require('./tokenAccounts');
        const balances = await readMintTokenBalances(connection, [creator], mint);
        const row = balances.get(creator);
        if (row) return Number(BigInt(row.raw) * 10000n / BigInt(supplyRaw)) / 100;
      } catch (err) { /* the owner scan below still answers */ }
    }
    try {
      const accounts = await connection.getTokenAccountsByOwner(new PublicKey(creator), { mint: new PublicKey(mint) }, 'confirmed');
      let raw = 0n;
      for (const row of accounts.value || []) {
        const data = row.account && row.account.data;
        if (data && data.length >= 72) raw += data.readBigUInt64LE(64);
      }
      return Number((raw * 10000n) / BigInt(supplyRaw)) / 100;
    } catch (err) {
      return null;
    }
  }

  async function report(mint) {
    const key = String(mint || '').trim();
    if (!key) throw new Error('A mint is required');
    if (isSimLaunch(key)) {
      const exists = await mintExistsOnChain(key);
      if (exists === true) clearSimLaunch(key);
      else {
        const row = simLaunchReport(key);
        cache.set(key, { at: Date.now(), report: row });
        return row;
      }
    }
    const cached = cache.get(key);
    if (cached && Date.now() - cached.at < ttlMs) return cached.report;

    let rug = null;
    let coin = null;
    let coinError = null;
    let dex = null;
    try { rug = await external(`${RUGCHECK}${key}/report/summary`); } catch (err) { rug = null; }
    if (!rug || !(rug.creator || rug.creatorAddress)) {
      try {
        const full = await external(`${RUGCHECK}${key}/report`);
        if (full && typeof full === 'object') rug = { ...(rug || {}), ...full };
      } catch (err) { /* summary remains */ }
    }
    const pumpFetch = async (url) => {
      try {
        const body = await fetchJson(url);
        return { ok: true, status: 200, json: async () => body };
      } catch (err) {
        const matched = /HTTP (\d+)/.exec(err && err.message || '');
        return { ok: false, status: matched ? Number(matched[1]) : 500, json: async () => ({}) };
      }
    };
    try { coin = await fetchPumpCoin(key, { fetch: pumpFetch }); } catch (err) { coinError = err.message; coin = null; }
    if (Array.isArray(coin)) coin = coin.find(row => row && row.mint === key) || null;
    try {
      const body = await external(`https://api.dexscreener.com/latest/dex/tokens/${key}`);
      dex = body && Array.isArray(body.pairs) ? body.pairs[0] : null;
    } catch (err) { dex = null; }

    let creator = (coin && coin.creator) || (rug && (rug.creator || rug.creatorAddress)) || null;
    let coins = null;
    async function loadCreatedCoins(address) {
      const collected = [];
      try {
        for (let offset = 0; offset < 250; offset += 50) {
          const page = await fetchCreatedCoins(address, offset, { fetch: pumpFetch });
          const rows = Array.isArray(page) ? page : (page && Array.isArray(page.coins) ? page.coins : null);
          if (!rows) return null;
          if (!rows.length) return collected.length ? collected : { emptyIndex: true };
          collected.push(...rows);
          if (rows.length < 50) break;
        }
      } catch (err) {
        return null;
      }
      return collected;
    }
    if (creator) coins = await loadCreatedCoins(creator);
    if ((!coins || !coins.length || coins.emptyIndex) && rug && Array.isArray(rug.creatorTokens) && rug.creatorTokens.length) {
      coins = rug.creatorTokens;
    }

    let authorities = await readAuthorities(key);
    if (!authorities) authorities = authoritiesFromRug(rug);
    let holders = await readHolders(key);
    if (!holders) holders = holdersFromRug(rug);
    if (holders && rug && num(rug.totalHolders) != null) holders.holderCount = rug.totalHolders;
    const curve = await readCurve(key);
    if (!creator && curve && curve.creator) {
      creator = curve.creator;
      if (coins == null) coins = await loadCreatedCoins(creator);
    }
    if (connection && (!coin || (!coin.name && !coin.symbol))) {
      try {
        const meta = await readMintMetadata(connection, key);
        if (meta && (meta.name || meta.symbol)) {
          coin = {
            ...(coin || {}),
            mint: (coin && coin.mint) || key,
            name: (coin && coin.name) || meta.name || null,
            symbol: (coin && coin.symbol) || meta.symbol || null
          };
        }
      } catch (err) { /* on-chain metadata is optional when Pump and Dex both miss */ }
    }
    if ((!coin || !coin.creator) && curve && curve.creator) {
      coin = { ...(coin || {}), mint: (coin && coin.mint) || key, creator: (coin && coin.creator) || curve.creator };
    }
    if ((!coin || coin.created_timestamp == null) && dex && dex.pairCreatedAt) {
      coin = { ...(coin || {}), created_timestamp: dex.pairCreatedAt, usd_market_cap: coin && coin.usd_market_cap != null ? coin.usd_market_cap : dex.marketCap, name: (coin && coin.name) || (dex.baseToken && dex.baseToken.name) || null, symbol: (coin && coin.symbol) || (dex.baseToken && dex.baseToken.symbol) || null, creator: (coin && coin.creator) || creator };
    }
    if (coins == null && rug && Array.isArray(rug.creatorTokens)) {
      coins = rug.creatorTokens.length ? rug.creatorTokens : { emptyIndex: true };
    }
    const supplyRaw = holders && holders.supplyRaw;
    const devPct = await creatorBalancePct(creator, key, supplyRaw);
    const createdMs = coin && num(coin.created_timestamp)
      ? (coin.created_timestamp < 1e12 ? coin.created_timestamp * 1000 : coin.created_timestamp)
      : null;
    const socials = dex && dex.info && Array.isArray(dex.info.socials) ? dex.info.socials : [];
    const socialSource = (coin || dex)
      ? {
        ok: true,
        twitter: (coin && (coin.twitter || coin.x)) || (socials.find(row => /twitter|x\.com/i.test(`${row.type || ''} ${row.url || ''}`)) || {}).url || '',
        telegram: (coin && coin.telegram) || (socials.find(row => /telegram|t\.me/i.test(`${row.type || ''} ${row.url || ''}`)) || {}).url || '',
        website: (coin && coin.website) || (dex && dex.info && Array.isArray(dex.info.websites) && (dex.info.websites[0] && (dex.info.websites[0].url || dex.info.websites[0]))) || ''
      }
      : { ok: false };

    const { readOnDemandTape, analyzeTape, rememberTape } = require('./research/liveTape');
    const tapePromise = readOnDemandTape({ connection, mint: key, maxFetches: 150 });
    let tapeTimer;
    const tapePack = await Promise.race([
      tapePromise.then(pack => ({ ready: true, pack })),
      new Promise(resolve => { tapeTimer = setTimeout(() => resolve({ ready: false }), 12000); })
    ]);
    clearTimeout(tapeTimer);
    const tapeNow = tapePack.ready ? tapePack.pack : { tape: null, source: 'pending' };
    if (persistTape && tapeNow.source === 'chain' && tapeNow.tape) rememberTape(key, tapeNow.tape);

    let chart = null;
    try { chart = await candleLookup(key); } catch (err) { chart = null; }
    const supplyUi = curve && curve.tokenTotalSupply > 0
      ? curve.tokenTotalSupply / 1e6
      : (holders && holders.supplyRaw ? Number(holders.supplyRaw) / 1e6 : null);
    const lastClose = chart && Array.isArray(chart.candles) && chart.candles.length ? Number(chart.candles[chart.candles.length - 1].close) : null;
    const dexPriceUsd = dex && num(dex.priceUsd);
    const dexPriceNative = dex && num(dex.priceNative);
    const solUsd = lastClose > 0 && dexPriceUsd > 0 && dexPriceNative > 0 ? dexPriceUsd / dexPriceNative : null;
    const candleSeries = chart && Array.isArray(chart.candles) && supplyUi > 0 && solUsd > 0
      ? chart.candles.map(row => ({
        time: row.time,
        mcapUsd: Number(row.close) * supplyUi * solUsd,
        mcapSol: Number(row.close) * supplyUi
      })).filter(row => Number.isFinite(row.mcapUsd))
      : null;
    const priceSol = lastClose > 0 ? lastClose : (dexPriceNative > 0 ? dexPriceNative : null);
    const graduated = curve ? curve.complete === true : (dex && dex.dexId === 'pumpswap' ? true : dex && dex.dexId === 'pumpfun' ? false : null);
    let born = createdMs;
    if (!Number.isFinite(born) && tapeNow.tape && num(tapeNow.tape.createTime) != null) born = num(tapeNow.tape.createTime);
    if (!Number.isFinite(born) && chart && Array.isArray(chart.candles) && chart.candles[0] && num(chart.candles[0].time) != null) {
      born = num(chart.candles[0].time);
    }

    let phase = null;
    try {
      phase = assessMint(key, undefined, {
        snapshots: candleSeries || undefined,
        tape: tapeNow.tape || undefined
      });
    } catch (err) { phase = null; }
    const fresh = tapeNow.tape ? analyzeTape({
      mint: key,
      tape: tapeNow.tape,
      creator,
      supply: supplyUi,
      priceSol,
      graduated,
      graduatedAt: null
    }) : null;

    const tapePending = !tapePack.ready;
    const loading = { unknown: true, reason: 'Tape is still loading' };
    const liveOr = (stored, live, fallback) => stored || live || (tapePending ? loading : fallback);

    const checks = [
      rug ? classifyRugcheck(rug) : check('rugcheck', 'RugCheck', 'unknown', 'RugCheck request failed'),
      classifyAuthorities(authorities),
      classifyHolders(holders),
      classifySnipers(liveOr(sniperLookup(key), fresh && fresh.snipers, { unknown: true, reason: 'First-block buyers were not read' })),
      classifyFundingClusters(fundingLookup(key) || (fresh ? fresh.funding : (tapePending ? loading : null))),
      classifyCoordinated(coordinationLookup(key)),
      classifyDistribution(distributionLookup(key)),
      classifyWash(liveOr(washLookup(key), fresh && fresh.wash, null)),
      classifyHolderPadding(liveOr(holderLookup(key), fresh && fresh.holderPadding, null)),
      classifyLadder(liveOr(ladderLookup(key), fresh && fresh.ladder, null)),
      classifyMigration(liveOr(migrationLookup(key), fresh && fresh.migration, graduated === false ? { na: true } : null)),
      classifyKolShadow(liveOr(kolShadowLookup(key), fresh && fresh.kolShadow, null)),
      classifyMcRun(liveOr(mcRunLookup(key), fresh && fresh.mcRun, phase && phase.mcRun)),
      classifyScaleOut(liveOr(scaleOutLookup(key), fresh && fresh.scaleOut, phase && phase.scaleOut)),
      classifyInstantBond(liveOr(bondingLookup(key), fresh && fresh.instantBond, (phase && phase.instantBond) || (graduated === false ? { na: true } : null))),
      classifyPump(phase && phase.pumps),
      classifyBleed(phase && phase.bleed),
      classifyNonMigrator(phase && phase.nonMigrator),
      classifyTopTraders(topTraderLookup(key) || (fresh && fresh.topTraders)),
      classifyOrigin(await originLookup(key, { createdAt: born })),
      classifySerial(serialLookup(key), new Set((loadBlacklist().devs || []).map(item => item.address))),
      classifyCurve(curve),
      classifyMarket(dex),
      classifyAge(born, Date.now()),
      classifySocials(socialSource),
      classifyDevHolding(devPct),
      classifyDevAssociated(devLookup(key)),
      classifyDevFlow(fresh ? fresh.devFlow : { unknown: true, reason: tapePending ? 'Tape is still loading' : 'Creator trades were not read' }),
      classifyCreatedCoins(coins),
      classifyRugHistory(coins, rug),
      rug ? classifyCreatorFlags(rug) : check('creatorFlags', 'RugCheck creator flags', 'unknown', 'RugCheck request failed'),
      check('blacklist', 'Local blacklist', 'green', 'Dev is not on the local blacklist')
    ];
    if (coinError && !Number.isFinite(born)) {
      const age = checks.find(row => row.id === 'age');
      if (age && age.status === 'unknown') age.reason = `Pump API 404. ${coinError}`;
    }

    const book = loadBlacklist();
    const listed = creator && book.devs.find(row => row.address === creator);
    if (listed) {
      checks[checks.length - 1] = check('blacklist', 'Local blacklist', 'red', `Dev is blacklisted: ${listed.reason}`);
      flagMint(key, creator);
    }

    const summary = overallFromChecks(checks);
    const ours = isOwnLaunch(key);
    const coinDataAvailable = Boolean(coin && (
      coin.name || coin.symbol || coin.creator || coin.created_timestamp != null || coin.usd_market_cap != null || coin.image_uri
    ));
    const devHistoryAvailable = Array.isArray(coins);
    const row = {
      mint: key,
      ownLaunch: ours,
      coinDataAvailable,
      devHistoryAvailable,
      label: ours ? 'Own launch' : null,
      checkedAt: Date.now(),
      overall: summary.overall,
      score: summary.score,
      unknown: summary.unknown,
      reds: summary.reds,
      pending: tapePending,
      creator,
      blacklisted: Boolean(listed),
      blacklistReason: listed ? listed.reason : null,
      checks,
      exitAlert: phase && phase.exitAlert ? phase.exitAlert : { action: null, reasons: null, armAfterPump: null },
      topTraders: (fresh && fresh.topTraders) || topTraderLookup(key)
    };
    maybeAutoBlacklist(row, book);
    row.auto = loadBlacklist().auto;
    cache.set(key, { at: Date.now(), report: row });
    if (tapePending) {
      tapePromise.then(pack => {
        if (persistTape && pack && pack.source === 'chain' && pack.tape) rememberTape(key, pack.tape);
        const later = pack && pack.tape ? analyzeTape({
          mint: key,
          tape: pack.tape,
          creator,
          supply: supplyUi,
          priceSol,
          graduated,
          graduatedAt: null
        }) : null;
        if (later) {
          const replace = {
            snipers: classifySnipers(later.snipers),
            fundingClusters: classifyFundingClusters(fundingLookup(key) || later.funding),
            wash: classifyWash(later.wash),
            holderPadding: classifyHolderPadding(later.holderPadding),
            ladderDump: classifyLadder(later.ladder),
            migrationDump: classifyMigration(later.migration),
            kolShadow: classifyKolShadow(later.kolShadow),
            mcRun: classifyMcRun(later.mcRun),
            scaleOut: classifyScaleOut(later.scaleOut),
            instantBond: classifyInstantBond(later.instantBond),
            topTraders: classifyTopTraders(later.topTraders),
            devFlow: classifyDevFlow(later.devFlow)
          };
          row.checks = row.checks.map(item => (item && item.reason === 'Tape is still loading' && replace[item.id]) ? replace[item.id] : item);
          row.topTraders = later.topTraders;
          if (!Number.isFinite(born) && num(pack.tape.createTime) != null) {
            row.checks = row.checks.map(item => item.id === 'age' && item.status === 'unknown' ? classifyAge(num(pack.tape.createTime), Date.now()) : item);
          }
        }
        const again = overallFromChecks(row.checks);
        row.overall = again.overall;
        row.score = again.score;
        row.unknown = again.unknown;
        row.reds = again.reds;
        row.pending = false;
        row.checkedAt = Date.now();
      }).catch(() => { row.pending = false; });
    }
    return row;
  }

  function maybeAutoBlacklist(row, book) {
    const auto = book.auto || DEFAULT_AUTO;
    if (!auto.enabled || !row.creator || book.devs.some(item => item.address === row.creator)) return;
    const byId = Object.fromEntries(row.checks.map(item => [item.id, item]));
    const reasons = [];
    if (auto.rugHistory && byId.rugHistory && byId.rugHistory.status === 'red') reasons.push(byId.rugHistory.reason);
    if (auto.rugcheckDanger && byId.rugcheck && byId.rugcheck.status === 'red') reasons.push(byId.rugcheck.reason);
    if (auto.distributionCampaign !== false && byId.distribution && /multi-coin distribution campaign/.test(byId.distribution.reason || '')) {
      reasons.push(byId.distribution.reason);
    }
    if (auto.serialDev !== false && byId.serialDev && byId.serialDev.status === 'red') reasons.push(byId.serialDev.reason);
    const hold = byId.devHolding;
    const holdPct = hold && /([\d.]+)%/.exec(hold.reason);
    if (auto.devHoldPct != null && holdPct && Number(holdPct[1]) > Number(auto.devHoldPct) && hold.status === 'red') {
      reasons.push(hold.reason);
    }
    if (!reasons.length) return;
    addBlacklist(row.creator, reasons[0], 'auto');
    row.blacklisted = true;
    row.blacklistReason = reasons[0];
    row.checks = row.checks.map(item => item.id === 'blacklist'
      ? check('blacklist', 'Local blacklist', 'red', `Dev was auto-blacklisted: ${reasons[0]}`)
      : item);
    const again = overallFromChecks(row.checks);
    row.overall = again.overall;
    row.score = again.score;
    flagMint(row.mint, row.creator);
  }

  function buyBlockReason(mint) {
    if (!mint || isOwnLaunch(mint)) return null;
    const data = loadBlacklist();
    const serial = serialLookup(mint);
    const flagged = data.flaggedMints[mint];
    const creator = (flagged && flagged.creator) || (serial && serial.dev) || null;
    const row = creator && data.devs.find(item => item.address === creator);
    if (row) return `Buys blocked: dev ${creator} is blacklisted (${row.reason}). Existing positions are not sold automatically.`;
    const linked = serial && Array.isArray(serial.linkedDevs)
      ? serial.linkedDevs.map(address => data.devs.find(item => item.address === address)).find(Boolean)
      : null;
    if (!linked) return null;
    return `Buys blocked: dev ${creator || 'unknown'} is linked to blacklisted dev ${linked.address} (${linked.reason}). Existing positions are not sold automatically.`;
  }

  return {
    report,
    buyBlockReason,
    isOwnLaunch,
    isSimLaunch,
    clearSimLaunch,
    mintExistsOnChain,
    simLaunchMeta,
    simLaunchChart,
    listOwnLaunches,
    listOwnLaunchRecords,
    noteOwnLaunch,
    listBlacklist,
    addBlacklist,
    removeBlacklist,
    updateSettings,
    isMintFlagged,
    cache
  };
}

async function defaultFetchJson(url) {
  if (isPumpFrontendUrl(url)) return fetchPumpJson(url);
  const response = await fetch(url, { headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${hostOf(url)}`);
  return response.json();
}

const { originLookup } = require('./research/origin');
const safetyChecks = createSafetyChecks({
  originLookup: (mint, hints) => originLookup.get(mint, hints),
  persistTape: true,
  candleLookup: async (mint) => {
    try {
      return await require('./pumpfun').getChartCandles(mint, '1m');
    } catch (err) {
      return null;
    }
  }
});

module.exports = {
  createSafetyChecks,
  overallFromChecks,
  classifyRugcheck,
  classifyAuthorities,
  classifyHolders,
  classifySnipers,
  classifyCurve,
  classifyMarket,
  classifyAge,
  classifySocials,
  classifyDevHolding,
  classifyDevAssociated,
  classifyCreatedCoins,
  classifyRugHistory,
  classifyInstantBond,
  classifyMigration,
  safetyChecks
};
