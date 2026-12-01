const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const pumpfun = require('../src/pumpfun');
const { geckoGate, isQuietGecko, BASE_COOLDOWN_MS, MISS_TTL_MS } = require('../src/geckoGate');

const MINT = 'Mint111111111111111111111111111111111111111';

function httpError(status, headers = {}) {
  const err = new Error(`Request failed with status code ${status}`);
  err.response = { status, headers };
  return err;
}

describe('GeckoTerminal pacing', () => {
  let clock;
  let originalGet;
  let originalWarn;
  let originalError;
  const warns = [];
  const errors = [];

  beforeEach(() => {
    clock = 0;
    warns.length = 0;
    errors.length = 0;
    geckoGate.reset();
    geckoGate.now = () => clock;
    geckoGate.sleep = async (ms) => { clock += ms; };
    originalGet = axios.get;
    originalWarn = console.warn;
    originalError = console.error;
    console.warn = (...args) => warns.push(args.join(' '));
    console.error = (...args) => errors.push(args.join(' '));
  });

  afterEach(() => {
    axios.get = originalGet;
    console.warn = originalWarn;
    console.error = originalError;
    geckoGate.reset();
    geckoGate.now = () => Date.now();
    geckoGate.sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
  });

  test('back-to-back GeckoTerminal requests are spaced by at least 2500ms', async () => {
    const times = [];
    axios.get = async () => {
      times.push(clock);
      return { data: { data: [] } };
    };
    await geckoGate.get('https://api.geckoterminal.com/api/v2/networks/solana/tokens/a/pools');
    await geckoGate.get('https://api.geckoterminal.com/api/v2/networks/solana/tokens/b/pools');
    assert.deepEqual(times, [0, 2500]);
    assert.equal(warns.length, 0);
    assert.equal(errors.length, 0);
  });

  test('a 429 opens a process-wide cooldown and the next call does not hit the network', async () => {
    let calls = 0;
    axios.get = async () => {
      calls += 1;
      throw httpError(429);
    };
    await assert.rejects(() => geckoGate.get('https://api.geckoterminal.com/api/v2/a'), (err) => isQuietGecko(err));
    assert.equal(calls, 1);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /backing off 60s/);
    await assert.rejects(() => geckoGate.get('https://api.geckoterminal.com/api/v2/b'), (err) => err.code === 'GECKO_COOLDOWN');
    clock += 16_000;
    await assert.rejects(() => geckoGate.get('https://api.geckoterminal.com/api/v2/c'), (err) => err.code === 'GECKO_COOLDOWN');
    assert.equal(calls, 1);
    assert.equal(warns.length, 1);
    assert.equal(errors.length, 0);

    clock += BASE_COOLDOWN_MS;
    await assert.rejects(() => geckoGate.get('https://api.geckoterminal.com/api/v2/d'), (err) => err.code === 'GECKO_COOLDOWN');
    assert.equal(calls, 2);
    assert.match(warns[1], /backing off 120s/);
  });

  test('Retry-After sets the cooldown and still suppresses the follow-up request', async () => {
    let calls = 0;
    axios.get = async () => {
      calls += 1;
      throw httpError(429, { 'retry-after': '2' });
    };
    await assert.rejects(() => geckoGate.get('https://api.geckoterminal.com/api/v2/a'));
    clock += 1999;
    await assert.rejects(() => geckoGate.get('https://api.geckoterminal.com/api/v2/b'), (err) => err.code === 'GECKO_COOLDOWN');
    assert.equal(calls, 1);
    assert.match(warns[0], /backing off 2s/);
    clock += 1;
    axios.get = async () => {
      calls += 1;
      return { data: { ok: true } };
    };
    const body = await geckoGate.get('https://api.geckoterminal.com/api/v2/c');
    assert.equal(body.ok, true);
    assert.equal(calls, 2);
  });

  test('a routine 404 is cached and does not warn', async () => {
    let calls = 0;
    axios.get = async () => {
      calls += 1;
      throw httpError(404);
    };
    const pools = `https://api.geckoterminal.com/api/v2/networks/solana/tokens/${MINT}/pools?page=1`;
    assert.equal(await pumpfun.getGeckoChartCandles(MINT, '1m'), null);
    assert.equal(await pumpfun.getGeckoChartCandles(MINT, '1m'), null);
    assert.equal(calls, 1);
    assert.equal(warns.length, 0);
    assert.equal(errors.length, 0);
    clock += MISS_TTL_MS;
    await assert.rejects(() => geckoGate.get(pools, { missKey: `mint:${MINT}` }));
    assert.equal(calls, 2);
  });

  test('an unexpected GeckoTerminal error is still logged by the candle fallback', async () => {
    const originalPump = pumpfun.getPumpChartCandles;
    const originalLookup = pumpfun.lookupMintMetadata;
    pumpfun.getPumpChartCandles = async () => null;
    pumpfun.lookupMintMetadata = async () => null;
    axios.get = async () => { throw httpError(503); };
    try {
      const result = await pumpfun.getChartCandles(MINT, '1m');
      assert.equal(result.source, 'empty');
      assert.equal(warns.filter(line => line.includes('GeckoTerminal candle fetch failed')).length, 1);
      assert.equal(warns.some(line => line.includes('status code 404')), false);
      assert.equal(errors.length, 0);
    } finally {
      pumpfun.getPumpChartCandles = originalPump;
      pumpfun.lookupMintMetadata = originalLookup;
    }
  });
});
