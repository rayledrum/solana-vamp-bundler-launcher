const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const { VampScanner, retryAfterMs } = require('../src/vampScanner');
const { geckoGate } = require('../src/geckoGate');

function rateLimit(retryAfter) {
  const err = new Error('Request failed with status code 429');
  err.response = { status: 429, headers: { 'retry-after': String(retryAfter) } };
  return err;
}

function scanner() {
  geckoGate.reset();
  const instance = new VampScanner();
  let clock = 0;
  const sleeps = [];
  const now = () => clock;
  const sleep = async (ms) => {
    sleeps.push(ms);
    clock += ms;
  };
  instance.now = now;
  instance.sleep = sleep;
  geckoGate.now = now;
  geckoGate.sleep = sleep;
  return { instance, sleeps, clock: () => clock, advance: (ms) => { clock += ms; } };
}

test('Retry-After is honored without the old 8 second cap', () => {
  const err = rateLimit(2);
  assert.equal(retryAfterMs(err, 0), 2000);
  assert.equal(retryAfterMs(rateLimit(90), 0), 90000);
  const dated = rateLimit(new Date(5000).toUTCString());
  assert.equal(retryAfterMs(dated, 1000), 4000);
  assert.equal(retryAfterMs({ response: { status: 429, headers: {} } }, 0), null);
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
    assert.deepEqual(times, [0, 2500]);
  } finally {
    axios.get = original;
    geckoGate.reset();
  }
});

test('a 429 honors Retry-After and does not send the next page during the cooldown', async () => {
  const { instance, advance } = scanner();
  const originalGet = axios.get;
  const originalWarn = console.warn;
  const warns = [];
  let calls = 0;
  console.warn = (...args) => warns.push(args.join(' '));
  axios.get = async () => {
    calls += 1;
    throw rateLimit(2);
  };
  try {
    const tokens = await instance.getGeckoPools('pumpswap', [2, 3], 'pumpswap');
    assert.equal(calls, 1);
    assert.deepEqual(tokens, []);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /backing off 2s/);
    advance(1999);
    await instance.getGeckoPools('pumpswap', [4], 'pumpswap');
    assert.equal(calls, 1);
    assert.equal(warns.length, 1);
  } finally {
    axios.get = originalGet;
    console.warn = originalWarn;
    geckoGate.reset();
  }
});

test('a 429 without Retry-After backs off for 60s and logs once', async () => {
  const { instance, advance } = scanner();
  const originalGet = axios.get;
  const originalWarn = console.warn;
  const warns = [];
  let calls = 0;
  console.warn = (...args) => warns.push(args.join(' '));
  axios.get = async () => {
    calls += 1;
    const err = new Error('Request failed with status code 429');
    err.response = { status: 429, headers: {} };
    throw err;
  };
  try {
    const tokens = await instance.getGeckoPools('pumpswap', [2, 3], 'pumpswap');
    assert.equal(calls, 1);
    assert.deepEqual(tokens, []);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /backing off 60s/);
    advance(16_000);
    await instance.getGeckoPools('pumpswap', [4], 'pumpswap');
    assert.equal(calls, 1);
    assert.equal(warns.length, 1);
  } finally {
    axios.get = originalGet;
    console.warn = originalWarn;
    geckoGate.reset();
  }
});
