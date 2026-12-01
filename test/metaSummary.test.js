const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const {
  summarizeMetaWindow,
  clusterLaunches,
  formatMetaSummary,
  topRisingCluster
} = require('../src/research/metaSummary');

const NOW = Date.parse('2026-06-01T12:00:00.000Z');

function coin(mint, name, symbol, minutesAgo, extra = {}) {
  return {
    mint,
    name,
    symbol,
    description: extra.description || name,
    launchedAt: new Date(NOW - minutesAgo * 60 * 1000).toISOString()
  };
}

describe('multi-coin meta summary', () => {
  test('clusters shared terms, marks rising velocity, and stays compact', () => {
    const launches = [
      coin('m1', 'Super Kitty', 'KIT', 5, { description: 'fluffy pet' }),
      coin('m2', 'Mega Kitty', 'K2', 8, { description: 'bright pet' }),
      coin('m3', 'Kitty Coin', 'K3', 10, { description: 'small pet' }),
      coin('m4', 'Old Kitty', 'KOLD', 40, { description: 'quiet pet' }),
      coin('m5', 'Lone Frog', 'FROG', 4, { description: 'one frog only' })
    ];
    const snapshots = [
      { mint: 'm1', atMin: 0, mcapUsd: 1000 },
      { mint: 'm1', atMin: 5, mcapUsd: 2500, graduated: true },
      { mint: 'm2', atMin: 0, mcapUsd: 1000 },
      { mint: 'm2', atMin: 5, mcapUsd: 1100 }
    ];
    const summary = summarizeMetaWindow({ launches, snapshots, now: NOW, windowMin: 60 });
    assert.equal(summary.launches, 5);
    const kitty = summary.clusters.find(row => row.label === 'kitty');
    assert.ok(kitty);
    assert.equal(kitty.launches >= 2, true);
    assert.equal(kitty.velocity, 'rising');
    assert.equal(kitty.graduated, 1);
    assert.equal(kitty.climbers, 1);
    assert.ok(kitty.examples.includes('KIT'));
    assert.equal(summary.clusters.some(row => row.examples.includes('FROG') && row.launches < 2), false);
    const text = formatMetaSummary(summary);
    assert.match(text, /kitty: \d+ coins, rising/);
    assert.ok(text.split('\n').length <= 15);
    assert.equal(topRisingCluster(summary).theme, 'kitty');
  });

  test('a crowded earlier window is cooling and an empty window stays quiet', () => {
    const launches = [
      coin('a', 'Doge Coin', 'DOGE', 55, { description: 'moon run' }),
      coin('b', 'Baby Doge', 'BDOGE', 45, { description: 'park run' }),
      coin('c', 'Mega Doge', 'MDOGE', 35, { description: 'street run' }),
      coin('d', 'Hyper Doge', 'HDOGE', 25, { description: 'night run' }),
      coin('e', 'New Doge', 'NDOGE', 5, { description: 'fresh run' })
    ];
    const summary = summarizeMetaWindow({ launches, snapshots: [], now: NOW, windowMin: 60 });
    const doge = summary.clusters.find(row => row.label === 'doge');
    assert.ok(doge);
    assert.equal(doge.velocity, 'cooling');
    assert.equal(formatMetaSummary(summary), 'No rising multi-coin metas in the last 60m.');
    const empty = summarizeMetaWindow({ launches: [], snapshots: [], now: NOW, windowMin: 60 });
    assert.equal(empty.launches, 0);
    assert.deepEqual(empty.clusters, []);
    assert.equal(formatMetaSummary(empty), 'No rising multi-coin metas in the last 60m.');
    assert.equal(clusterLaunches([], NOW, 60).length, 0);
  });
});
