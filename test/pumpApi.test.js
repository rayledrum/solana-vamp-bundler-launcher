const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.WALLETS_FILE = path.join(os.tmpdir(), `pump-api-wallets-${process.pid}.json`);

const { fetchPumpJson, fetchPumpCoin, fetchPumpPaths, fetchCreatedCoins, pumpApiBase, BROWSER_HEADERS, resetPumpNotices, NEWEST_COINS_PATH } = require('../src/pumpApi');
const { coinsPollUrl, pollNewCoins } = require('../src/research/collector');
const { createStore } = require('../src/research/store');
const { runCollect, runCollectLoop, WATCH_BACKOFF_CAP_MS } = require('../src/research/collect');

function tempStore() {
  return createStore(fs.mkdtempSync(path.join(os.tmpdir(), 'pump-api-')));
}

describe('pump frontend api', { concurrency: 1 }, () => {

test('the client prefers v3, sends browser headers, and falls back on 530 and 403', async () => {
  const calls = [];
  const body = await fetchPumpJson('/coins?offset=0&limit=1', {
    fetch: async (url, init) => {
      calls.push({ url, headers: init.headers });
      const host = new URL(url).host;
      if (host === 'frontend-api-v3.pump.fun') return { ok: false, status: 530 };
      if (host === 'frontend-api-v2.pump.fun') return { ok: false, status: 403 };
      return { ok: true, status: 200, json: async () => [{ mint: 'MintA' }] };
    }
  });
  assert.equal(body[0].mint, 'MintA');
  assert.deepEqual(calls.map(call => new URL(call.url).host), [
    'frontend-api-v3.pump.fun',
    'frontend-api-v2.pump.fun',
    'frontend-api.pump.fun'
  ]);
  assert.equal(calls[0].headers.origin, 'https://pump.fun');
  assert.equal(calls[0].headers.referer, 'https://pump.fun/');
  assert.equal(calls[0].headers['user-agent'], BROWSER_HEADERS['user-agent']);
  assert.equal(calls[0].url.startsWith(pumpApiBase()), true);
});

test('a 404 names the host and does not try another host', async () => {
  let calls = 0;
  await assert.rejects(
    () => fetchPumpJson('/coins/missing', {
      fetch: async () => {
        calls += 1;
        return { ok: false, status: 404 };
      }
    }),
    /HTTP 404 from frontend-api-v3\.pump\.fun/
  );
  assert.equal(calls, 1);
});

test('PUMP_API_BASE is tried first and a 5xx still names every host', async () => {
  const previous = process.env.PUMP_API_BASE;
  process.env.PUMP_API_BASE = 'https://frontend-api.pump.fun';
  const hosts = [];
  try {
    await assert.rejects(
      () => fetchPumpJson('/coins?offset=0&limit=40', {
        fetch: async (url) => {
          hosts.push(new URL(url).host);
          return { ok: false, status: 500 };
        }
      }),
      /HTTP 500 from frontend-api\.pump\.fun/
    );
  } finally {
    if (previous == null) delete process.env.PUMP_API_BASE;
    else process.env.PUMP_API_BASE = previous;
  }
  assert.equal(hosts[0], 'frontend-api.pump.fun');
  assert.ok(hosts.includes('frontend-api-v3.pump.fun'));
  assert.equal(coinsPollUrl(), `https://frontend-api-v3.pump.fun${NEWEST_COINS_PATH}`);
  assert.match(coinsPollUrl(), /\/coins\/search-unrestricted\?/);
  assert.match(coinsPollUrl(), /program=pump/);
  assert.match(coinsPollUrl(), /sort=created_timestamp/);
});

test('poll requests the configured coins URL', async () => {
  let seen = null;
  const rows = await pollNewCoins(async (url) => {
    seen = url;
    return [{ mint: 'MintA' }];
  });
  assert.equal(rows.length, 1);
  assert.equal(seen, coinsPollUrl());
  assert.match(seen, /^https:\/\/frontend-api-v3\.pump\.fun\/coins\/search-unrestricted\?/);
});

test('watch logs a failed poll and retries with backoff instead of exiting', async () => {
  const waits = [];
  const errors = [];
  let calls = 0;
  const result = await runCollectLoop({
    once: false,
    interval: 1000,
    backoffStart: 15000,
    backoffCap: WATCH_BACKOFF_CAP_MS,
    sleep: async (ms) => { waits.push(ms); },
    log: { error(line) { errors.push(line); }, log() {} },
    stop: () => calls >= 3,
    collect: async () => {
      calls += 1;
      if (calls < 3) {
        const err = new Error('HTTP 530 from frontend-api.pump.fun');
        err.host = 'frontend-api.pump.fun';
        throw err;
      }
      return { added: 1 };
    }
  });
  assert.equal(result.added, 1);
  assert.deepEqual(waits, [15000, 30000]);
  assert.match(errors[0], /frontend-api\.pump\.fun/);
  assert.match(errors[1], /retrying in 15000ms/);
  assert.equal(WATCH_BACKOFF_CAP_MS, 300000);
});

test('backoff caps at five minutes', async () => {
  const waits = [];
  let calls = 0;
  await runCollectLoop({
    once: false,
    backoffStart: 200000,
    backoffCap: WATCH_BACKOFF_CAP_MS,
    sleep: async (ms) => { waits.push(ms); },
    log: { error() {}, log() {} },
    stop: () => calls >= 3,
    collect: async () => {
      calls += 1;
      if (calls < 3) throw new Error('HTTP 503 from frontend-api-v3.pump.fun');
      return { added: 0 };
    }
  });
  assert.deepEqual(waits, [200000, 300000]);
});

test('one mint failing does not abort the rest of the pass', async () => {
  const store = tempStore();
  const seen = [];
  const now = Date.now();
  const result = await runCollect({
    store,
    now,
    listCoins: async () => [
      { mint: 'MintBad', name: 'Bad', creator: 'Dev', created_timestamp: now - 10 * 60 * 1000 },
      { mint: 'MintOk', name: 'Ok', creator: 'Dev', created_timestamp: now - 10 * 60 * 1000 }
    ],
    enrich: async () => ({ safetyScore: null, devHistory: null }),
    earlyTrades: async (coin) => {
      if (coin.mint === 'MintBad') {
        const err = new Error('HTTP 530 from frontend-api-v3.pump.fun');
        err.host = 'frontend-api-v3.pump.fun';
        throw err;
      }
      return { trades: [], dev: 'Dev', createTime: now, supply: 1 };
    },
    readTape: async (mint) => {
      if (mint === 'MintBad') {
        const err = new Error('HTTP 530 from frontend-api-v3.pump.fun');
        err.host = 'frontend-api-v3.pump.fun';
        throw err;
      }
      return { trades: [], createSlot: 1, createTime: now, supply: 1 };
    },
    observe: async (mint) => {
      seen.push(mint);
      if (mint === 'MintBad') {
        const err = new Error('HTTP 530 from frontend-api-v3.pump.fun');
        err.host = 'frontend-api-v3.pump.fun';
        throw err;
      }
      return { mcapUsd: 1000 };
    }
  });
  assert.equal(result.added, 2);
  assert.ok(seen.includes('MintOk'));
  const state = store.readState().mints;
  assert.ok((state.MintOk.snapshots || []).length > 0);
  assert.equal((state.MintBad.snapshots || []).length, 0);
  assert.equal(state.MintOk.tape, true);
  assert.equal(state.MintBad.tape, undefined);
  assert.ok(store.readJsonl('snipers.jsonl').some(row => row.mint === 'MintOk'));
  assert.equal(store.readJsonl('snipers.jsonl').some(row => row.mint === 'MintBad'), false);
});

test('a retired coin route warns once and a later hit still returns the coin', async () => {
  resetPumpNotices();
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  const calls = [];
  try {
    const fetchImpl = async (url) => {
      calls.push(url);
      if (String(url).includes('/coins/v2/')) return { ok: true, status: 200, json: async () => ({ mint: 'MissingMint', name: 'Found' }) };
      return { ok: false, status: 404 };
    };
    const coin = await fetchPumpCoin('MissingMint', { fetch: fetchImpl });
    assert.equal(coin.name, 'Found');
    assert.equal(calls.length, 5);
    assert.equal(calls[0].includes('/coins/search-unrestricted?'), true);
    assert.ok(warnings.length >= 1);
    assert.match(warnings[0], /search-unrestricted is gone \(HTTP 404\); using fallback/);
    assert.equal(warnings.filter(line => /HTTP 404/.test(line)).length, warnings.length);
    const before = warnings.length;
    const again = await fetchPumpCoin('MissingMint', { fetch: fetchImpl });
    assert.equal(again.name, 'Found');
    assert.equal(warnings.length, before);
  } finally {
    console.warn = original;
  }
});

test('search-unrestricted exact mint is preferred over the retired coin route', async () => {
  const calls = [];
  const coin = await fetchPumpCoin('MintExact', {
    fetch: async (url) => {
      calls.push(String(url));
      if (String(url).includes('searchTerm=MintExact')) {
        return { ok: true, status: 200, json: async () => [{ mint: 'Other' }, { mint: 'MintExact', name: 'Exact', creator: 'Dev' }] };
      }
      return { ok: true, status: 200, json: async () => ({ mint: 'MintExact', name: 'Legacy' }) };
    }
  });
  assert.equal(coin.name, 'Exact');
  assert.equal(coin.creator, 'Dev');
  assert.equal(calls.length, 1);
});

test('created coins try the creator search, then coins-v2', async () => {
  const calls = [];
  const page = await fetchCreatedCoins('DevWallet', 0, {
    fetch: async (url) => {
      calls.push(String(url));
      if (String(url).includes('creator=DevWallet')) return { ok: false, status: 404 };
      if (String(url).includes('/coins-v2/user-created-coins/')) {
        return { ok: true, status: 200, json: async () => ({ coins: [{ mint: 'Made', creator: 'DevWallet' }], count: 1 }) };
      }
      return { ok: false, status: 404 };
    }
  });
  assert.equal(page.coins[0].mint, 'Made');
  assert.match(calls[0], /search-unrestricted\?creator=DevWallet/);
  assert.match(calls[1], /\/coins-v2\/user-created-coins\/DevWallet/);
});

test('a gone coin list warns once and the next poll uses the public fallback', async () => {
  resetPumpNotices();
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  const fetchJson = async (url) => {
    const value = String(url);
    if (value.includes('pump.fun')) {
      const err = new Error('HTTP 404 from frontend-api-v3.pump.fun');
      err.status = 404;
      err.host = 'frontend-api-v3.pump.fun';
      throw err;
    }
    if (value.includes('geckoterminal')) {
      return {
        data: [{
          relationships: {
            base_token: { data: { id: 'base' } },
            quote_token: { data: { id: 'quote' } }
          },
          attributes: { pool_created_at: '2026-12-06T08:28:46Z', fdv_usd: '1500' }
        }],
        included: [
          { id: 'base', attributes: { address: 'MintGecko', name: 'Gecko', symbol: 'G' } },
          { id: 'quote', attributes: { address: 'So11111111111111111111111111111111111111112', symbol: 'SOL' } }
        ]
      };
    }
    if (value.includes('dexscreener')) return [{ chainId: 'solana', tokenAddress: 'MintDex', description: 'dex' }];
    throw new Error(`unexpected ${value}`);
  };
  try {
    const first = await pollNewCoins(fetchJson);
    assert.equal(first[0].mint, 'MintGecko');
    assert.equal(first[0].name, 'Gecko');
    assert.equal(Number.isFinite(first[0].created_timestamp), true);
    assert.ok(warnings.some(line => /is gone \(HTTP 404\); using fallback/.test(line)));
    const before = warnings.length;
    const second = await pollNewCoins(fetchJson);
    assert.equal(second[0].mint, 'MintGecko');
    assert.equal(warnings.length, before);
  } finally {
    console.warn = original;
  }
});

test('dexscreener profiles are used when pump and gecko both miss', async () => {
  resetPumpNotices();
  const rows = await pollNewCoins(async (url) => {
    const value = String(url);
    if (value.includes('pump.fun')) {
      const err = new Error('HTTP 404 from frontend-api-v3.pump.fun');
      err.status = 404;
      throw err;
    }
    if (value.includes('geckoterminal')) throw new Error('gecko down');
    if (value.includes('dexscreener')) {
      return [
        { chainId: 'solana', tokenAddress: 'MintDex', name: 'Dex', symbol: 'DEX', description: 'from dex' },
        { chainId: 'ethereum', tokenAddress: '0xabc', name: 'Eth' }
      ];
    }
    throw new Error(`unexpected ${value}`);
  });
  assert.deepEqual(rows.map(row => row.mint), ['MintDex']);
  assert.equal(rows[0].symbol, 'DEX');
});

test('a repeated 404 does not keep logging or growing the backoff', async () => {
  const waits = [];
  const errors = [];
  let calls = 0;
  await runCollectLoop({
    once: false,
    interval: 1000,
    backoffStart: 15000,
    backoffCap: WATCH_BACKOFF_CAP_MS,
    sleep: async (ms) => { waits.push(ms); },
    log: { error(line) { errors.push(line); }, log() {} },
    stop: () => calls >= 3,
    collect: async () => {
      calls += 1;
      if (calls < 3) {
        const err = new Error('HTTP 404 from frontend-api-v3.pump.fun');
        err.status = 404;
        err.host = 'frontend-api-v3.pump.fun';
        throw err;
      }
      return { added: 0 };
    }
  });
  assert.deepEqual(waits, [1000, 1000]);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /pump coin list is gone/);
  assert.match(errors[1], /retrying in 1000ms/);
});

test('every candidate 404 throws and warns once per retired route', async () => {
  resetPumpNotices();
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  try {
    const attempt = () => fetchPumpPaths(['/coins/abc', '/coins-v2/abc', '/coins/v2/abc'], {
      fetch: async () => ({ ok: false, status: 404 })
    });
    await assert.rejects(attempt, /HTTP 404 from frontend-api-v3\.pump\.fun/);
    assert.equal(warnings.length, 3);
    assert.match(warnings[0], /\/coins\/:mint is gone \(HTTP 404\); using fallback/);
    await assert.rejects(attempt, /HTTP 404/);
    assert.equal(warnings.length, 3);
  } finally {
    console.warn = original;
  }
});

test('a 500 and a network error are still warned, including when a later path succeeds', async () => {
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  try {
    const body = await fetchPumpPaths(['/missing/abc', '/coins/abc', '/coins-v2/abc'], {
      fetch: async (url) => {
        const value = String(url);
        if (value.includes('/coins-v2/')) return { ok: true, status: 200, json: async () => ({ mint: 'abc' }) };
        if (value.includes('/missing/')) return { ok: false, status: 404 };
        if (value.includes('frontend-api-v3')) throw new Error('socket hang up');
        return { ok: false, status: 500 };
      }
    });
    assert.equal(body.mint, 'abc');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /socket hang up/);
    assert.match(warnings[0], /HTTP 500/);
    assert.equal(warnings.some(line => /HTTP 404/.test(line)), false);

    warnings.length = 0;
    await assert.rejects(
      () => fetchPumpPaths(['/coins/abc', '/coins/abc'], {
        fetch: async () => ({ ok: false, status: 500 })
      }),
      /HTTP 500/
    );
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /HTTP 500/);
  } finally {
    console.warn = original;
  }
});

});
