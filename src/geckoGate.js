const axios = require('axios');

const MIN_INTERVAL_MS = 2500;
const BASE_COOLDOWN_MS = 60_000;
const MAX_COOLDOWN_MS = 5 * 60_000;
const MISS_TTL_MS = 3 * 60_000;

function headerValue(headers, name) {
  if (!headers) return null;
  const value = headers[name] != null ? headers[name] : headers[String(name).toLowerCase()];
  if (Array.isArray(value)) return value[0] == null ? null : String(value[0]);
  return value == null ? null : String(value);
}

function parseRetryAfterMs(err, now = Date.now()) {
  const header = headerValue(err && err.response && err.response.headers, 'retry-after');
  if (header == null || header === '') return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(header);
  if (Number.isFinite(at)) return Math.max(0, at - now);
  return null;
}

function statusOf(err) {
  return err && err.response && err.response.status;
}

function quietError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function isQuietGecko(err) {
  return Boolean(err && (err.code === 'GECKO_COOLDOWN' || err.code === 'GECKO_NOT_INDEXED' || err.code === 'GECKO_RATE_LIMIT'));
}

function createGeckoGate() {
  const gate = {
    minIntervalMs: MIN_INTERVAL_MS,
    missTtlMs: MISS_TTL_MS,
    now: () => Date.now(),
    sleep: (ms) => new Promise(resolve => setTimeout(resolve, ms)),
    nextAt: 0,
    chain: Promise.resolve(),
    cooldownUntil: 0,
    consecutive429: 0,
    logged: false,
    misses: new Map(),
    reset() {
      this.nextAt = 0;
      this.chain = Promise.resolve();
      this.cooldownUntil = 0;
      this.consecutive429 = 0;
      this.logged = false;
      this.misses = new Map();
    },
    cooling() {
      if (this.cooldownUntil && this.now() >= this.cooldownUntil) {
        this.cooldownUntil = 0;
        this.logged = false;
      }
      return this.cooldownUntil > this.now();
    },
    cooldownWait(err) {
      const header = parseRetryAfterMs(err, this.now());
      if (header != null) return header;
      const step = Math.max(0, this.consecutive429 - 1);
      return Math.min(MAX_COOLDOWN_MS, BASE_COOLDOWN_MS * (2 ** step));
    },
    note429(err) {
      this.consecutive429 += 1;
      const wait = this.cooldownWait(err);
      this.cooldownUntil = this.now() + wait;
      if (!this.logged) {
        this.logged = true;
        const seconds = Math.max(1, Math.round(wait / 1000));
        console.warn(`[GeckoTerminal] rate limited; backing off ${seconds}s`);
      }
    },
    noteSuccess() {
      this.consecutive429 = 0;
    },
    missed(key) {
      if (!key) return false;
      const until = this.misses.get(key);
      if (until == null) return false;
      if (this.now() >= until) {
        this.misses.delete(key);
        return false;
      }
      return true;
    },
    rememberMiss(key) {
      if (!key) return;
      this.misses.set(key, this.now() + this.missTtlMs);
    },
    async pace() {
      const interval = Number(this.minIntervalMs) || 0;
      if (!(interval > 0)) return;
      const run = this.chain.then(async () => {
        const wait = Math.max(0, (this.nextAt || 0) - this.now());
        if (wait) await this.sleep(wait);
        this.nextAt = this.now() + interval;
      });
      this.chain = run.catch(() => {});
      return run;
    }
  };

  async function geckoGet(url, options = {}) {
    const missKey = options.missKey || url;
    if (gate.cooling()) throw quietError('GECKO_COOLDOWN', 'GeckoTerminal rate limit cooldown');
    if (gate.missed(missKey)) throw quietError('GECKO_NOT_INDEXED', 'GeckoTerminal not indexed');
    await gate.pace();
    if (gate.cooling()) throw quietError('GECKO_COOLDOWN', 'GeckoTerminal rate limit cooldown');
    if (gate.missed(missKey)) throw quietError('GECKO_NOT_INDEXED', 'GeckoTerminal not indexed');
    try {
      const res = await axios.get(url, {
        timeout: options.timeout || 8000,
        headers: { Accept: 'application/json' },
        params: options.params
      });
      gate.noteSuccess();
      return res.data;
    } catch (err) {
      const status = statusOf(err);
      if (status === 404) {
        gate.rememberMiss(missKey);
        throw quietError('GECKO_NOT_INDEXED', 'GeckoTerminal not indexed');
      }
      if (status === 429) {
        gate.note429(err);
        const wrapped = quietError('GECKO_COOLDOWN', 'GeckoTerminal rate limit');
        wrapped.status = 429;
        throw wrapped;
      }
      throw err;
    }
  }

  gate.get = geckoGet;
  return gate;
}

const geckoGate = createGeckoGate();

module.exports = {
  MIN_INTERVAL_MS,
  BASE_COOLDOWN_MS,
  MAX_COOLDOWN_MS,
  MISS_TTL_MS,
  parseRetryAfterMs,
  isQuietGecko,
  createGeckoGate,
  geckoGate
};
