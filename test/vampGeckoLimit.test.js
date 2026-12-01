const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const { VampScanner, retryAfterMs } = require('../src/vampScanner');

function rateLimit(retryAfter) {
  const err = new Error('Request failed with status code 429');
  err.response = { status: 429, headers: { 'retry-after': String(retryAfter) } };
  return err;
}

function scanner() {
  const instance = new VampScanner();
  let clock = 0;
  const sleeps = [];
  instance.now = () => clock;
  instance.sleep = async (ms) => {
    sleeps.push(ms);
    clock += ms;
  };
  instance.geckoIntervalMs = 1000;
  instance.geckoNextAt = 0;
  instance.geckoChain = Promise.resolve();
  instance.geckoCooldownUntil = 0;
  instance.geckoCooldownLogged = false;
  return { instance, sleeps, clock: () => clock };
}

test('Retry-After is honored and capped', () => {
  const err = rateLimit(2);
  assert.equal(retryAfterMs(err, 0, 8000), 2000);
  assert.equal(retryAfterMs(rateLimit(90), 0, 8000), 8000);
  const dated = rateLimit(new Date(5000).toUTCString());
  assert.equal(retryAfterMs(dated, 1000, 8000), 4000);
});

test('GeckoTerminal pages are spaced so a scan does not burst the free limit', async () => {
  const { instance } = scanner();
  const times = [];
  const original = axios.get;
  axios.get = async () => {
    times.push(instance.now());
    return { data: { data: [], included: [] } };
  };
  try {
    await instance.cachedGet('https://api.geckoterminal.com/api/v2/networks/solana/dexes/pumpswap/pools?page=2');
    await instance.cachedGet('https://api.geckoterminal.com/api/v2/networks/solana/dexes/pumpswap/pools?page=3');
    assert.deepEqual(times, [0, 1000]);
  } finally {
    axios.get = original;
  }
});

test('a 429 is retried once using Retry-After and then a page is not logged', async () => {
  const { instance, sleeps } = scanner();
  const originalGet = axios.get;
  const originalWarn = console.warn;
  const warns = [];
  let calls = 0;
  console.warn = (...args) => warns.push(args.join(' '));
  axios.get = async (url) => {
    calls += 1;
    if (String(url).includes('page=3') && calls < 2) throw rateLimit(2);
    return { data: { data: [], included: [] } };
  };
  try {
    const tokens = await instance.getGeckoPools('pumpswap', [3], 'pumpswap');
    assert.equal(calls, 2);
    assert.deepEqual(sleeps, [2000]);
    assert.equal(warns.length, 0);
    assert.equal(Array.isArray(tokens), true);
  } finally {
    axios.get = originalGet;
    console.warn = originalWarn;
  }
});

test('a 429 that keeps failing backs off once and skips the next page quietly', async () => {
  const { instance } = scanner();
  const originalGet = axios.get;
  const originalWarn = console.warn;
  const warns = [];
  let calls = 0;
  console.warn = (...args) => warns.push(args.join(' '));
  axios.get = async () => {
    calls += 1;
    throw rateLimit(1);
  };
  try {
    const tokens = await instance.getGeckoPools('pumpswap', [2, 3], 'pumpswap');
    assert.equal(calls, 3);
    assert.deepEqual(tokens, []);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /GeckoTerminal rate limited; backing off/);
    assert.equal(warns.some(line => line.includes('page 3 failed')), false);
    assert.equal(warns.some(line => line.includes('page 2 failed')), false);
  } finally {
    axios.get = originalGet;
    console.warn = originalWarn;
  }
});
