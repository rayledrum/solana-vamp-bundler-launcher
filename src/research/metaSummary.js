const path = require('path');
const { createStore } = require('./store');

const STOP = new Set(['the', 'and', 'for', 'coin', 'token', 'sol', 'solana', 'pump', 'fun', 'inu', 'official', 'with', 'from', 'your', 'this', 'that', 'new', 'meme', 'just', 'into', 'onto', 'over', 'under']);

function stem(word) {
  let value = String(word || '').toLowerCase();
  if (value.length > 5 && value.endsWith('ing')) value = value.slice(0, -3);
  else if (value.length > 4 && value.endsWith('ed')) value = value.slice(0, -2);
  else if (value.length >= 4 && value.endsWith('s') && !value.endsWith('ss')) value = value.slice(0, -1);
  return value;
}

function tokensOf(text) {
  const raw = String(text || '').toLowerCase().match(/[a-z][a-z0-9]{1,}/g) || [];
  const tokens = [];
  for (const word of raw) {
    if (word.length < 2 || STOP.has(word)) continue;
    const stemmed = stem(word);
    if (stemmed.length < 2 || STOP.has(stemmed)) continue;
    tokens.push(stemmed);
  }
  return tokens;
}

function featuresOf(coin) {
  const raw = tokensOf(`${coin.name || ''} ${coin.description || ''}`);
  const tokens = [];
  raw.forEach((token) => {
    if (tokens[tokens.length - 1] !== token) tokens.push(token);
  });
  const bigrams = [];
  for (let index = 0; index < tokens.length - 1; index += 1) {
    bigrams.push(`${tokens[index]} ${tokens[index + 1]}`);
  }
  const symbol = String(coin.symbol || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (symbol.length >= 2 && symbol.length <= 12) tokens.push(symbol);
  return { tokens: [...new Set(tokens)], bigrams: [...new Set(bigrams)] };
}

function launchTime(row) {
  const at = Date.parse(row && row.launchedAt);
  return Number.isFinite(at) ? at : null;
}

function snapshotStats(rows) {
  const series = (rows || []).slice().sort((a, b) => Number(a.atMin) - Number(b.atMin));
  if (!series.length) return { graduated: false, climbed: false };
  const first = Number(series[0].mcapUsd);
  const last = Number(series[series.length - 1].mcapUsd);
  const climbed = Number.isFinite(first) && first > 0 && Number.isFinite(last) && last >= first * 1.5;
  const graduated = series.some(row => row && row.graduated === true);
  return { graduated, climbed };
}

function coinsInWindow({ launches, snapshots, now, windowMin }) {
  const start = now - windowMin * 60 * 1000;
  const byMint = new Map();
  for (const row of snapshots || []) {
    if (!row || !row.mint) continue;
    const list = byMint.get(row.mint) || [];
    list.push(row);
    byMint.set(row.mint, list);
  }
  const coins = [];
  for (const launch of launches || []) {
    const at = launchTime(launch);
    if (at == null || at > now || at < start) continue;
    const stats = snapshotStats(byMint.get(launch.mint));
    coins.push({
      mint: launch.mint,
      name: launch.name || '',
      symbol: launch.symbol || '',
      description: launch.description || '',
      at,
      graduated: stats.graduated,
      climbed: stats.climbed
    });
  }
  return coins;
}

function clusterLaunches(coins, now, windowMin) {
  const featured = coins.map(coin => ({ coin, ...featuresOf(coin) }));
  const terms = new Map();
  featured.forEach((row, index) => {
    const keys = row.bigrams.map(term => ({ term, bigram: true })).concat(row.tokens.map(term => ({ term, bigram: false })));
    keys.forEach((item) => {
      const slot = terms.get(item.term) || { term: item.term, bigram: item.bigram, indexes: new Set() };
      slot.indexes.add(index);
      if (item.bigram) slot.bigram = true;
      terms.set(item.term, slot);
    });
  });
  const shared = [...terms.values()].filter(slot => slot.indexes.size >= 2);
  const assignment = new Map();
  featured.forEach((row, index) => {
    const options = shared.filter(slot => slot.indexes.has(index));
    if (!options.length) return;
    options.sort((a, b) => b.indexes.size - a.indexes.size || Number(b.bigram) - Number(a.bigram) || a.term.localeCompare(b.term));
    assignment.set(index, options[0].term);
  });
  const groups = new Map();
  assignment.forEach((term, index) => {
    const list = groups.get(term) || [];
    list.push(featured[index].coin);
    groups.set(term, list);
  });
  const recentCut = now - 15 * 60 * 1000;
  const priorSpan = Math.max(15, windowMin - 15);
  const clusters = [];
  groups.forEach((members, label) => {
    if (members.length < 2) return;
    const recent = members.filter(coin => coin.at >= recentCut).length;
    const prior = members.length - recent;
    const recentRate = recent / 15;
    const priorRate = prior / priorSpan;
    let velocity = 'flat';
    if (recentRate > priorRate && recent > 0) velocity = 'rising';
    else if (priorRate > recentRate) velocity = 'cooling';
    const graduated = members.filter(coin => coin.graduated).length;
    const climbers = members.filter(coin => coin.climbed).length;
    const examples = [];
    members.forEach((coin) => {
      const ticker = String(coin.symbol || coin.name || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
      if (ticker && !examples.includes(ticker)) examples.push(ticker);
    });
    clusters.push({
      label,
      launches: members.length,
      velocity,
      graduated,
      climbers,
      examples: examples.slice(0, 4),
      score: members.length + graduated + climbers
    });
  });
  clusters.sort((a, b) => Number(b.velocity === 'rising') - Number(a.velocity === 'rising') || b.score - a.score || b.launches - a.launches || a.label.localeCompare(b.label));
  return clusters;
}

function summarizeMetaWindow({ launches, snapshots, now = Date.now(), windowMin = 60 } = {}) {
  const span = Number(windowMin) > 0 ? Number(windowMin) : 60;
  const coins = coinsInWindow({ launches, snapshots, now, windowMin: span });
  return {
    windowMin: span,
    launches: coins.length,
    clusters: clusterLaunches(coins, now, span)
  };
}

function topRisingCluster(summary) {
  const rows = (summary && summary.clusters || []).filter(row => row && row.velocity === 'rising' && row.launches >= 2);
  if (!rows.length) return null;
  const top = rows[0];
  return {
    theme: String(top.label || '').toLowerCase(),
    momentum: Number(top.score) || top.launches,
    count: top.launches
  };
}

function formatMetaSummary(summary) {
  const span = summary && summary.windowMin ? summary.windowMin : 60;
  const rising = (summary && summary.clusters || []).filter(row => row.velocity === 'rising');
  if (!rising.length) return `No rising multi-coin metas in the last ${span}m.`;
  const lines = [`${summary.launches} launches in ${span}m.`];
  rising.slice(0, 8).forEach((row) => {
    const tickers = row.examples.length ? row.examples.join(', ') : 'none';
    lines.push(`${row.label}: ${row.launches} coins, rising, ${row.graduated} graduated, ${row.climbers} climbers, tickers ${tickers}`);
  });
  return lines.join('\n');
}

function main(argv = process.argv.slice(2)) {
  const json = argv.includes('--json');
  const windowAt = argv.indexOf('--window-min');
  const windowMin = windowAt >= 0 ? Number(argv[windowAt + 1]) : 60;
  const dirAt = argv.indexOf('--dir');
  const dir = dirAt >= 0 ? argv[dirAt + 1] : path.join(__dirname, '..', '..', 'data', 'research');
  const store = createStore(dir);
  const summary = summarizeMetaWindow({
    launches: store.readJsonl('launches.jsonl'),
    snapshots: store.readJsonl('snapshots.jsonl'),
    now: Date.now(),
    windowMin
  });
  process.stdout.write(json ? `${JSON.stringify(summary)}\n` : `${formatMetaSummary(summary)}\n`);
}

if (require.main === module) main();

module.exports = {
  stem,
  tokensOf,
  clusterLaunches,
  summarizeMetaWindow,
  topRisingCluster,
  formatMetaSummary,
  main
};
