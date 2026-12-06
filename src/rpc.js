const { AsyncLocalStorage } = require('async_hooks');
const { Connection, VersionedTransaction, Transaction } = require('@solana/web3.js');
const { ValidationError } = require('./validation');
const bs58Raw = require('bs58');
const bs58 = bs58Raw.default || bs58Raw;
const config = require('./config');

const READ_COOLDOWN_MS = 5 * 60 * 1000;
const CREDIT_COOLDOWN_MS = 30 * 60 * 1000;
const RATE_SUSTAINED_MS = 30 * 1000;
const RATE_FAILOVER_MS = 30 * 1000;
const WS_COOLDOWN_MS = 30 * 60 * 1000;
const WS_FAILS_BEFORE_COOLDOWN = 3;
const PUBLIC_WS_URL = 'wss://api.mainnet.solana.com';
const ACCOUNT_POLL_MS = 400;
const CHART_STALL_MS = 800;
const RATE_RETRIES = 3;
const MAX_LOG_SUBS = 8;
const LIVE_TRADING_PAUSED = 'Live trading paused: only public RPC available';
const callLane = new AsyncLocalStorage();
const PRIORITY_METHODS = new Set([
  'sendTransaction',
  'sendRawTransaction',
  'confirmTransaction',
  'getSignatureStatuses',
  'getLatestBlockhash',
  'simulateTransaction',
  'getFeeForMessage'
]);

function redactUrl(url) {
  const value = String(url || '').trim();
  if (!value) return '';
  try {
    const parsed = new URL(value);
    return `${parsed.protocol}//${parsed.host}/…`;
  } catch (err) {
    return value.replace(/([/?#].*)$/, '/…');
  }
}

function redactText(text) {
  return String(text || '').replace(/\b(?:https?|wss?):\/\/[^\s'")]+/gi, (url) => redactUrl(url));
}

function errorCodes(err) {
  const nested = err && err.error && typeof err.error === 'object' ? err.error : null;
  return [err && err.code, err && err.errno, err && err.statusCode, err && err.status, nested && nested.code]
    .filter(code => code != null);
}

function isQuotaCode(code) {
  return code === -32003 || code === '-32003';
}

function msUntilNextUtcDay(at) {
  const when = new Date(at);
  const next = Date.UTC(when.getUTCFullYear(), when.getUTCMonth(), when.getUTCDate() + 1);
  return Math.max(1000, next - at);
}

function classifyRpcError(err) {
  if (!err) return null;
  const nested = err.error && typeof err.error === 'object' ? err.error : null;
  const msg = `${err.message || err} ${nested && nested.message || ''}`.toLowerCase();
  const codes = errorCodes(err);
  const code = codes[0];
  if (codes.some(isQuotaCode) || /daily request limit|-32003/.test(msg)) return 'quota';
  if (/-32601|method not found|method not allowed|unsupported method|is not available/.test(msg)) return null;
  if (code === 'ECONNRESET' || code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'EAI_AGAIN' || code === 'ENOTFOUND' || code === 'EPIPE' || code === 'UND_ERR_CONNECT_TIMEOUT') {
    return 'transport';
  }
  if (/econnreset|econnrefused|etimedout|socket hang up|network error|fetch failed|timed out|timeout|aborted/.test(msg)) return 'transport';
  if (/max usage reached|max usage|credit|exhausted|insufficient credits/.test(msg)) return 'credit';
  if (code === 401 || code === 402 || code === 403 || /\b401\b|\b402\b|\b403\b|unauthorized|forbidden|payment required/.test(msg)) return 'credit';
  if (code === 429 || code === -32429 || code === '-32429' || code === -32007 || code === '-32007' || /\b429\b|-32429|-32007|too many requests|rate limit|request limit/.test(msg)) return 'rate';
  return null;
}

function defaultRps(name, cfg = config) {
  if (name === 'QuickNode') return cfg.QUICKNODE_RPS;
  if (name === 'Alchemy') return cfg.ALCHEMY_RPS;
  if (name === 'Helius') return cfg.HELIUS_RPS;
  return cfg.PUBLIC_RPS;
}

function createTokenBucket({ rps = 12, now = Date.now, sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const unlimited = !Number.isFinite(rps) || rps <= 0;
  const limit = unlimited ? 0 : Math.max(1, Math.floor(rps));
  const stamps = [];
  const recent = [];
  const queue = [];
  let seq = 0;
  let pumping = false;

  function prune(at) {
    while (stamps.length && at - stamps[0] >= 1000) stamps.shift();
    const cutoff = at - 60_000;
    while (recent.length && recent[0] < cutoff) recent.shift();
  }

  function note(at) {
    recent.push(at);
  }

  function grant(at) {
    stamps.push(at);
    note(at);
  }

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (queue.length) {
        const at = now();
        prune(at);
        if (stamps.length < limit) {
          grant(at);
          queue.shift().resolve();
          continue;
        }
        await sleep(Math.max(1, 1000 - (at - stamps[0])));
      }
    } finally {
      pumping = false;
      if (queue.length) pump();
    }
  }

  function acquire(priority = false) {
    if (unlimited) {
      note(now());
      return Promise.resolve();
    }
    const at = now();
    prune(at);
    const priorityWaiting = queue.some(item => item.priority);
    if (stamps.length < limit && (priority || !priorityWaiting)) {
      grant(at);
      return Promise.resolve();
    }
    return new Promise(resolve => {
      queue.push({ priority: priority ? 1 : 0, seq: seq++, resolve });
      queue.sort((a, b) => b.priority - a.priority || a.seq - b.seq);
      pump();
    });
  }

  return {
    acquire,
    requestsInLastMinute() {
      const cutoff = now() - 60_000;
      return recent.filter(at => at >= cutoff).length;
    }
  };
}

function connectionOptions(provider) {
  const options = {
    commitment: 'confirmed',
    disableRetryOnRateLimit: true,
    wsEndpoint: provider && provider.wsUrl ? provider.wsUrl : undefined
  };
  if (provider && provider.limiter && provider.limitInFetch) {
    const baseFetch = globalThis.fetch;
    options.fetch = (input, init) => provider.limiter.acquire(callLane.getStore() === true).then(() => baseFetch(input, init));
  }
  return options;
}

function failoverLabel(kind) {
  if (kind === 'quota') return 'daily quota exhausted';
  if (kind === 'budget') return 'daily budget reached';
  if (kind === 'credit') return 'credit exhausted';
  if (kind === 'rate') return 'rate limited';
  return 'unreachable';
}

function isVersionedTx(value) {
  if (value instanceof VersionedTransaction) return true;
  return Boolean(
    value
    && typeof value === 'object'
    && typeof value.serialize === 'function'
    && Array.isArray(value.signatures)
    && value.message
    && !Array.isArray(value.instructions)
  );
}

function isLegacyTx(value) {
  if (value instanceof Transaction) return true;
  return Boolean(
    value
    && typeof value === 'object'
    && typeof value.sign === 'function'
    && Array.isArray(value.instructions)
  );
}

function encodeSig(sig) {
  if (!sig || sig.length === 0) return null;
  return bs58.encode(sig);
}

function toBytes(raw) {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw);
  if (Array.isArray(raw)) {
    if (!raw.every(item => typeof item === 'number')) return null;
    return Buffer.from(raw);
  }
  if (typeof raw === 'string' && raw) return Buffer.from(raw, 'base64');
  return null;
}

function signatureOf(raw) {
  try {
    if (raw == null || typeof raw === 'number' || typeof raw === 'boolean') return null;
    if (isVersionedTx(raw)) return encodeSig(raw.signatures && raw.signatures[0]);
    if (isLegacyTx(raw)) return encodeSig(raw.signature);
    const buf = toBytes(raw);
    if (!buf || buf.length === 0) return null;
    try {
      const versioned = VersionedTransaction.deserialize(buf);
      if (versioned.signatures && versioned.signatures[0]) return encodeSig(versioned.signatures[0]);
    } catch (err) { /* legacy tx next */ }
    try {
      const legacy = Transaction.from(buf);
      if (legacy.signature) return encodeSig(legacy.signature);
    } catch (err) { /* not a transaction */ }
    return null;
  } catch (err) {
    return null;
  }
}

function dailyBudgetFor(name, env = process.env) {
  const raw = env[`${String(name || '').toUpperCase()}_DAILY_BUDGET`];
  if (raw == null || String(raw).trim() === '') return Infinity;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : Infinity;
}

function providersFromConfig(cfg = config) {
  const list = [];
  if (cfg.HELIUS_CONFIGURED && cfg.HELIUS_RPC_URL) {
    list.push({
      name: 'Helius',
      httpUrl: cfg.HELIUS_RPC_URL,
      wsUrl: cfg.HELIUS_WS_URL || '',
      configured: true
    });
  }
  if (cfg.QUICKNODE_CONFIGURED && cfg.QUICKNODE_RPC_URL) {
    list.push({
      name: 'QuickNode',
      httpUrl: cfg.QUICKNODE_RPC_URL,
      wsUrl: cfg.QUICKNODE_WS_URL || '',
      configured: true
    });
  }
  if (cfg.ALCHEMY_CONFIGURED && cfg.ALCHEMY_RPC_URL) {
    list.push({
      name: 'Alchemy',
      httpUrl: cfg.ALCHEMY_RPC_URL,
      wsUrl: cfg.ALCHEMY_WS_URL || '',
      configured: true
    });
  }
  list.push({
    name: 'Public',
    httpUrl: cfg.SOLANA_PUBLIC_RPC_URL,
    wsUrl: cfg.PUBLIC_WS_URL || PUBLIC_WS_URL,
    configured: true
  });
  return list;
}

function createRpcPool(options = {}) {
  const now = options.now || Date.now;
  const cooldownMs = options.cooldownMs == null ? READ_COOLDOWN_MS : options.cooldownMs;
  const creditCooldownMs = options.creditCooldownMs == null ? CREDIT_COOLDOWN_MS : options.creditCooldownMs;
  const sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const rateRetries = options.rateRetries == null ? RATE_RETRIES : options.rateRetries;
  const rateSustainedMs = options.rateSustainedMs == null ? RATE_SUSTAINED_MS : options.rateSustainedMs;
  const armTimer = options.armTimer === true;
  const pollMs = options.pollMs == null ? ACCOUNT_POLL_MS : options.pollMs;
  const stallMs = options.stallMs == null ? CHART_STALL_MS : options.stallMs;
  const usingDefaultConnect = options.connect == null;
  const providers = (options.providers || providersFromConfig()).map(row => {
    const rps = row.rps != null ? row.rps : defaultRps(row.name);
    return {
      ...row,
      rps,
      unhealthyUntil: 0,
      lastKind: null,
      rateSince: 0,
      wsCooldownUntil: 0,
      wsFailures: 0,
      wsLogged: false,
      callsToday: 0,
      callDay: null,
      dailyBudget: row.dailyBudget != null ? Number(row.dailyBudget) : dailyBudgetFor(row.name),
      limiter: createTokenBucket({ rps, now, sleep }),
      limitInFetch: usingDefaultConnect && Number.isFinite(rps)
    };
  });
  const log = options.log || (line => console.log(line));
  const connect = options.connect || ((provider) => new Connection(provider.httpUrl, connectionOptions(provider)));
  const connections = new Map();
  const watched = new Set();
  const socketFailures = new Map();
  const subscriptions = [];
  let subSeq = 0;

  function connectionFor(provider) {
    if (!connections.has(provider.name)) {
      const conn = connect(provider);
      connections.set(provider.name, conn);
      watchSocket(provider, conn);
    }
    return connections.get(provider.name);
  }

  function healthy(provider, at = now()) {
    return provider.unhealthyUntil <= at;
  }

  function pick(at = now()) {
    const ready = providers.find(row => healthy(row, at));
    if (ready) return ready;
    return providers.slice().sort((a, b) => a.unhealthyUntil - b.unhealthyUntil)[0] || null;
  }

  function markUnhealthy(name, kind) {
    const before = pick();
    const provider = providers.find(row => row.name === name);
    if (!provider) return null;
    const quotaCooldownMs = options.quotaCooldownMs == null ? msUntilNextUtcDay(now()) : options.quotaCooldownMs;
    const wait = kind === 'quota' || kind === 'budget'
      ? quotaCooldownMs
      : (kind === 'credit' ? creditCooldownMs : (kind === 'rate' ? (options.rateFailoverMs == null ? RATE_FAILOVER_MS : options.rateFailoverMs) : cooldownMs));
    provider.unhealthyUntil = now() + wait;
    provider.lastKind = kind || 'rate';
    const after = pick();
    if (before && after && before.name !== after.name) {
      log(`RPC failover: ${before.name} -> ${after.name} (${failoverLabel(kind)})`);
      retargetSubscriptions();
    }
    return provider;
  }

  function wsUrlOf(provider) {
    if (!provider) return '';
    if (provider.wsUrl) return provider.wsUrl;
    if (provider.name === 'Public') return PUBLIC_WS_URL;
    return '';
  }

  function wsAvailable(provider, at = now()) {
    if (!provider || !wsUrlOf(provider)) return false;
    if ((provider.wsCooldownUntil || 0) > at) return false;
    if (provider.wsLogged && (provider.wsCooldownUntil || 0) <= at) {
      provider.wsLogged = false;
      provider.wsFailures = 0;
    }
    return true;
  }

  function pickWs(at = now()) {
    const http = pick(at);
    if (http && wsAvailable(http, at)) return http;
    return providers.find(row => wsAvailable(row, at)) || null;
  }

  function wsSnapshot(at = now()) {
    const socket = pickWs(at);
    if (socket) return { mode: 'socket', provider: socket.name, status: 'open' };
    const cooling = providers.some(row => (row.wsCooldownUntil || 0) > at);
    return { mode: 'poll', provider: null, status: cooling ? 'rejected' : 'polling' };
  }

  function status(at = now()) {
    const active = pick(at);
    return {
      active: active ? active.name : null,
      ws: wsSnapshot(at),
      providers: providers.map(row => ({
        name: row.name,
        configured: row.configured !== false,
        healthy: healthy(row, at),
        cooldownMs: Math.max(0, row.unhealthyUntil - at),
        wsCooldownMs: Math.max(0, (row.wsCooldownUntil || 0) - at),
        callsToday: row.callsToday || 0,
        dailyBudget: Number.isFinite(row.dailyBudget) ? row.dailyBudget : null
      }))
    };
  }

  function backoffMs(tryIndex) {
    const base = Math.min(2000, 200 * (2 ** tryIndex));
    return base + Math.floor(Math.random() * 50);
  }

  function noteCall(provider) {
    const day = new Date(now()).toISOString().slice(0, 10);
    if (provider.callDay !== day) {
      provider.callDay = day;
      provider.callsToday = 0;
      if (provider.lastKind === 'budget') {
        provider.unhealthyUntil = 0;
        provider.lastKind = null;
      }
    }
    provider.callsToday = (provider.callsToday || 0) + 1;
    const budget = Number(provider.dailyBudget);
    if (Number.isFinite(budget) && provider.callsToday >= budget && provider.lastKind !== 'budget') {
      markUnhealthy(provider.name, 'budget');
    }
  }

  async function invoke(provider, method, args, priority) {
    noteCall(provider);
    if (provider.limiter && !provider.limitInFetch) await provider.limiter.acquire(priority);
    return callLane.run(Boolean(priority), () => {
      const conn = connectionFor(provider);
      const fn = conn[method];
      if (typeof fn !== 'function') throw new Error(`${provider.name} has no ${method}`);
      return fn.apply(conn, args);
    });
  }

  async function runWith(provider, method, args, { priority = false, rateTries = 0, failover = true } = {}) {
    try {
      const result = await invoke(provider, method, args, priority);
      provider.rateSince = 0;
      return result;
    } catch (err) {
      const kind = classifyRpcError(err);
      if (kind === 'quota') {
        markUnhealthy(provider.name, 'quota');
        const next = pick();
        if (!next || next.name === provider.name) throw scrub(err);
        return runWith(next, method, args, { priority, rateTries: 0, failover });
      }
      if (kind === 'rate') {
        if (!provider.rateSince) provider.rateSince = now();
        const sustained = now() - provider.rateSince >= rateSustainedMs;
        if (!sustained && rateTries < rateRetries) {
          await sleep(backoffMs(rateTries));
          return runWith(provider, method, args, { priority, rateTries: rateTries + 1, failover });
        }
        if (!(sustained && failover)) throw scrub(err);
        markUnhealthy(provider.name, 'rate');
      } else if (!kind || !failover) {
        throw scrub(err);
      } else {
        markUnhealthy(provider.name, kind);
      }
      const next = pick();
      if (!next || next.name === provider.name) throw scrub(err);
      return runWith(next, method, args, { priority, rateTries: 0, failover });
    }
  }

  async function call(method, args, priority = false) {
    const first = pick();
    if (!first) throw new Error('No RPC provider is configured');
    return runWith(first, method, args, { priority: priority || PRIORITY_METHODS.has(method) });
  }

  async function signatureLanded(provider, signature) {
    try {
      const result = await invoke(provider, 'getSignatureStatuses', [[signature]]);
      const row = result && result.value && result.value[0];
      return Boolean(row);
    } catch (err) {
      return null;
    }
  }

  async function prepareSend(method, args) {
    const list = args || [];
    if (method !== 'sendTransaction') {
      return { method, args: list, signature: signatureOf(list[0]) };
    }
    const tx = list[0];
    if (isVersionedTx(tx)) {
      if (Array.isArray(list[1])) throw new Error('Invalid arguments');
      const raw = tx.serialize();
      return { method: 'sendRawTransaction', args: [raw, list[1]], signature: signatureOf(tx) || signatureOf(raw) };
    }
    if (isLegacyTx(tx)) {
      const signers = list[1];
      if (!Array.isArray(signers)) throw new Error('Invalid arguments');
      if (!tx.recentBlockhash && !tx.nonceInfo) {
        const latest = await call('getLatestBlockhash', ['confirmed']);
        const value = latest && latest.blockhash ? latest : latest && latest.value;
        if (!value || !value.blockhash) throw new Error('failed to get recent blockhash');
        tx.recentBlockhash = value.blockhash;
        tx.lastValidBlockHeight = value.lastValidBlockHeight;
      }
      if (!tx.feePayer) {
        const payer = signers[0] && signers[0].publicKey;
        if (!payer) throw new Error('sendTransaction needs a fee payer');
        tx.feePayer = payer;
      }
      tx.sign(...signers);
      const raw = tx.serialize();
      return { method: 'sendRawTransaction', args: [raw, list[2]], signature: signatureOf(raw) };
    }
    return { method, args: list, signature: signatureOf(tx) };
  }

  async function send(method, args) {
    const first = pick();
    if (!first) throw new Error('No RPC provider is configured');
    // Sign a Transaction once, then every attempt uses those exact bytes.
    const prepared = await prepareSend(method, args);
    const deliver = async (provider, rateTries) => {
      try {
        const sent = await invoke(provider, prepared.method, prepared.args, true);
        provider.rateSince = 0;
        return sent;
      } catch (err) {
        const kind = classifyRpcError(err);
        if (kind === 'quota') {
          markUnhealthy(provider.name, 'quota');
          const next = pick();
          if (!next || next.name === provider.name) throw scrub(err);
          return deliver(next, 0);
        }
        if (kind === 'rate') {
          if (prepared.signature) {
            const landed = await signatureLanded(provider, prepared.signature);
            if (landed === true) return prepared.signature;
            if (landed == null) throw scrub(err);
          }
          if (!provider.rateSince) provider.rateSince = now();
          const sustained = now() - provider.rateSince >= rateSustainedMs;
          if (!sustained && rateTries < rateRetries) {
            await sleep(backoffMs(rateTries));
            return deliver(provider, rateTries + 1);
          }
          if (!sustained) throw scrub(err);
          markUnhealthy(provider.name, 'rate');
          const next = pick();
          if (!next || next.name === provider.name) throw scrub(err);
          return deliver(next, 0);
        }
        if (!kind) throw scrub(err);
        markUnhealthy(provider.name, kind);
        if (kind !== 'transport') throw scrub(err);
        const next = pick();
        if (!next || next.name === provider.name) throw scrub(err);
        if (prepared.signature) {
          const landed = await signatureLanded(next, prepared.signature);
          if (landed === true) return prepared.signature;
          if (landed == null) throw scrub(err);
        }
        return invoke(next, prepared.method, prepared.args, true);
      }
    };
    return deliver(first, 0);
  }

  const lastWsError = new Map();
  let pollTimer = null;
  let polling = false;
  let watch = { clients: 0, visible: true, mint: null, chartAccounts: [] };

  function setWatch(next) {
    watch = {
      clients: next && next.clients != null ? Number(next.clients) || 0 : watch.clients,
      visible: next && next.visible != null ? Boolean(next.visible) : watch.visible,
      mint: next && Object.prototype.hasOwnProperty.call(next, 'mint') ? (next.mint || null) : watch.mint,
      chartAccounts: next && Object.prototype.hasOwnProperty.call(next, 'chartAccounts')
        ? (Array.isArray(next.chartAccounts) ? next.chartAccounts.map(accountKey).filter(Boolean) : [])
        : (watch.chartAccounts || [])
    };
  }

  function watchSocket(provider, conn) {
    if (watched.has(provider.name)) return;
    const ws = conn && conn._rpcWebSocket;
    if (!ws || typeof ws.on !== 'function') return;
    watched.add(provider.name);
    ws.on('error', (err) => {
      const message = err && err.message ? err.message : String(err || '');
      lastWsError.set(provider.name, message);
      if (/403/.test(message)) {
        silenceSocket(conn);
        noteWsFailure(provider.name, message);
      }
    });
    ws.on('close', () => noteWsFailure(provider.name, lastWsError.get(provider.name) || ''));
  }

  function silenceSocket(conn) {
    const ws = conn && conn._rpcWebSocket;
    if (!ws) return;
    try {
      ws.max_reconnects = 0;
      ws.reconnect = false;
      if (ws.socket) {
        ws.socket.max_reconnects = 0;
        ws.socket.reconnect = false;
      }
      if (typeof ws.close === 'function') ws.close();
    } catch (err) { /* already closed */ }
  }

  function noteWsFailure(name, message) {
    const provider = providers.find(row => row.name === name);
    if (!provider) return;
    const text = String(message || '');
    if ((provider.wsCooldownUntil || 0) > now()) {
      silenceSocket(connections.get(name));
      return;
    }
    const rejected = /403/.test(text);
    provider.wsFailures = (provider.wsFailures || 0) + 1;
    if (!rejected && provider.wsFailures < WS_FAILS_BEFORE_COOLDOWN) return;
    const cooldown = options.wsCooldownMs == null ? WS_COOLDOWN_MS : options.wsCooldownMs;
    provider.wsCooldownUntil = now() + cooldown;
    silenceSocket(connections.get(name));
    if (!provider.wsLogged) {
      provider.wsLogged = true;
      const httpName = pick() ? pick().name : 'the current HTTP provider';
      log(`RPC ${name} websocket rejected (${/403/.test(text) ? '403' : 'closed'}); HTTP stays on ${httpName}. Not retrying that socket until the cooldown ends.`);
    }
    retargetSubscriptions();
  }

  function noteSocketClosed(name) {
    noteWsFailure(name, lastWsError.get(name) || '');
  }

  async function probe(probeOptions = {}) {
    const timeoutMs = probeOptions.timeoutMs == null ? 2500 : probeOptions.timeoutMs;
    const method = probeOptions.method || 'getSlot';
    const args = method === 'getHealth' ? [] : ['processed'];
    for (const provider of providers) {
      if (!healthy(provider)) continue;
      let timer;
      try {
        await Promise.race([
          invoke(provider, method, args),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              const err = new Error('timeout');
              err.code = 'ETIMEDOUT';
              reject(err);
            }, timeoutMs);
          })
        ]);
        clearTimeout(timer);
        return provider;
      } catch (err) {
        clearTimeout(timer);
        const kind = classifyRpcError(err);
        if (kind === 'quota') {
          markUnhealthy(provider.name, 'quota');
          continue;
        }
        if (kind === 'rate') continue;
        markUnhealthy(provider.name, kind || 'transport');
      }
    }
    return pick();
  }

  function detachSubscription(sub) {
    if (!sub || sub.remoteId == null) return;
    const previous = providers.find(row => row.name === sub.provider);
    const previousConn = previous && connections.get(previous.name);
    const remove = sub.method === 'onLogs' ? 'removeOnLogsListener' : 'removeAccountChangeListener';
    if (previousConn && typeof previousConn[remove] === 'function') {
      try { previousConn[remove](sub.remoteId); } catch (err) { /* already closed */ }
    }
    sub.remoteId = null;
  }

  function accountKey(value) {
    if (!value) return '';
    if (typeof value.toBase58 === 'function') return value.toBase58();
    return String(value);
  }

  function stopPoll() {
    if (subscriptions.length || !pollTimer) return;
    clearInterval(pollTimer);
    pollTimer = null;
  }

  function trackedCurve() {
    if (!watch.mint) return '';
    try {
      const { bondingCurvePda } = require('./curveFeed');
      return bondingCurvePda(watch.mint, config.PUMP_PROGRAM_ID).toBase58();
    } catch (err) {
      return '';
    }
  }

  function accountFingerprint(info) {
    if (!info) return 'null';
    const data = info.data;
    let body = '';
    if (typeof data === 'string') body = data;
    else if (Buffer.isBuffer(data) || data instanceof Uint8Array) body = Buffer.from(data).toString('base64');
    else if (Array.isArray(data)) body = String(data[0] || '');
    else if (data && typeof data.length === 'number') {
      try { body = Buffer.from(data).toString('base64'); } catch (err) { body = String(data.length); }
    }
    return `${info.lamports}|${body}`;
  }

  function slotOf(context) {
    const slot = context && context.slot;
    const n = Number(slot);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  function noteAccount(sub, info, context, via) {
    const slot = slotOf(context);
    if (slot != null) sub.lastSlot = slot;
    sub.lastFingerprint = accountFingerprint(info);
    sub.lastNoteAt = now();
    sub.lastVia = via;
  }

  function shouldDropSocket(sub, context) {
    const slot = slotOf(context);
    if (slot != null && sub.lastSlot != null && slot < sub.lastSlot) return true;
    if (slot == null && sub.lastVia === 'poll' && now() - (sub.lastNoteAt || 0) < stallMs) return true;
    return false;
  }

  function chartTargets() {
    const keys = new Set(watch.chartAccounts || []);
    const curve = trackedCurve();
    if (curve) keys.add(curve);
    return keys;
  }

  function chartSubs() {
    const wanted = chartTargets();
    if (!wanted.size) return [];
    return subscriptions.filter(sub => sub.method === 'onAccountChange' && wanted.has(accountKey(sub.args[0])));
  }

  function dueChartSubs(at) {
    const socketUp = Boolean(pickWs());
    return chartSubs().filter(sub => {
      if (!socketUp || sub.mode === 'poll') return true;
      const last = Math.max(sub.lastNoteAt || 0, sub.lastProbeAt || 0);
      return !last || at - last >= stallMs;
    });
  }

  function deliverPolled(sub, info, context, started) {
    const slot = slotOf(context);
    if (slot != null && sub.lastSlot != null && slot < sub.lastSlot) return false;
    if (sub.lastNoteAt && sub.lastNoteAt > started) return false;
    const next = accountFingerprint(info);
    if (next === sub.lastFingerprint) {
      sub.lastProbeAt = now();
      return false;
    }
    const hadBaseline = sub.lastFingerprint != null;
    const gap = started - (sub.lastNoteAt || 0);
    const slotGap = slot != null && sub.lastSlot != null ? slot - sub.lastSlot : 0;
    const behind = Boolean(hadBaseline && sub.provider && (gap >= stallMs || slotGap >= 3));
    noteAccount(sub, info, context, 'poll');
    sub.lastProbeAt = now();
    const callback = sub.original || sub.args[1];
    if (typeof callback === 'function') callback(info, context);
    return behind;
  }

  async function readAccounts(keys) {
    const attempt = async (provider) => {
      const conn = connectionFor(provider);
      if (conn && typeof conn.getMultipleAccountsInfoAndContext === 'function') {
        const result = await invoke(provider, 'getMultipleAccountsInfoAndContext', [keys, 'processed'], true);
        const slot = slotOf(result && result.context);
        return { slot, infos: (result && result.value) || [] };
      }
      const infos = await invoke(provider, 'getMultipleAccountsInfo', [keys, 'processed'], true);
      return { slot: null, infos: infos || [] };
    };
    const first = pick();
    if (!first) throw new Error('No RPC provider is configured');
    try {
      return await attempt(first);
    } catch (err) {
      const kind = classifyRpcError(err);
      if (!kind) throw err;
      const next = providers.find(row => row !== first && healthy(row) && row.name !== 'Public')
        || providers.find(row => row !== first && healthy(row));
      if (!next) throw err;
      if (kind !== 'rate') markUnhealthy(first.name, kind);
      return attempt(next);
    }
  }

  function noteWsStall(name) {
    const provider = providers.find(row => row.name === name);
    if (!provider) return;
    const cooldown = options.wsStallCooldownMs == null ? 60_000 : options.wsStallCooldownMs;
    if ((provider.wsCooldownUntil || 0) > now()) return;
    provider.wsCooldownUntil = now() + cooldown;
    provider.wsFailures = Math.max(provider.wsFailures || 0, WS_FAILS_BEFORE_COOLDOWN);
    log(`RPC ${name} websocket stalled; chart feed moving to the next socket.`);
    retargetSubscriptions();
  }

  async function pollSubscriptions() {
    if (polling) return;
    polling = true;
    try {
      const preferred = pickWs();
      if (preferred) {
        const drifted = subscriptions.some(sub => sub.mode !== 'socket' || sub.provider !== preferred.name || sub.remoteId == null);
        if (drifted) retargetSubscriptions();
      }
      if (!(watch.clients > 0) || watch.visible === false) return;
      const due = dueChartSubs(now());
      if (!due.length || !pick()) return;
      const started = now();
      let stallProvider = null;
      try {
        const { slot, infos } = await readAccounts(due.map(sub => sub.args[0]));
        due.forEach((sub, index) => {
          const behind = deliverPolled(sub, infos ? infos[index] : null, { slot }, started);
          if (behind && sub.provider) stallProvider = sub.provider;
        });
      } catch (err) {
        const kind = classifyRpcError(err);
        if (kind && kind !== 'rate') {
          const active = pick();
          if (active) markUnhealthy(active.name, kind);
        }
      }
      if (stallProvider) noteWsStall(stallProvider);
    } finally {
      polling = false;
    }
  }

  function ensurePoll() {
    if (!armTimer || pollTimer || !subscriptions.length) return;
    pollTimer = setInterval(() => { pollSubscriptions().catch(() => {}); }, pollMs);
    if (typeof pollTimer.unref === 'function') pollTimer.unref();
  }

  function attachSubscription(sub, provider) {
    sub.mode = 'socket';
    sub.provider = provider.name;
    const conn = connectionFor(provider);
    if (typeof conn[sub.method] !== 'function') return;
    try {
      sub.remoteId = conn[sub.method](...sub.args);
    } catch (err) {
      sub.remoteId = null;
    }
  }

  function retargetSubscriptions() {
    const http = pick();
    const socket = (http && wsAvailable(http) && http) || pickWs();
    if (!socket) {
      subscriptions.forEach(sub => {
        detachSubscription(sub);
        sub.mode = 'poll';
        sub.provider = null;
      });
      ensurePoll();
      return;
    }
    subscriptions.forEach(sub => {
      if (sub.mode === 'socket' && sub.provider === socket.name && sub.remoteId != null) return;
      detachSubscription(sub);
      attachSubscription(sub, socket);
    });
  }

  function resubscribe() {
    retargetSubscriptions();
  }

  function subscriptionKey(method, args) {
    const target = args && args[0];
    const id = target && target.toBase58 ? target.toBase58() : String(target == null ? '' : target);
    const commitment = typeof args[2] === 'string' ? args[2] : (typeof args[1] === 'string' ? args[1] : '');
    return `${method}:${id}:${commitment}`;
  }

  function openSubscription(sub, attempt) {
    const provider = pickWs() || (pick() && wsAvailable(pick()) ? pick() : null);
    if (!provider) {
      sub.mode = 'poll';
      sub.provider = null;
      ensurePoll();
      return;
    }
    const start = () => {
      if (!subscriptions.includes(sub)) return;
      attachSubscription(sub, provider);
      if (sub.remoteId == null && classifyRpcError(sub.lastError) === 'rate' && attempt < rateRetries) {
        sleep(backoffMs(attempt)).then(() => openSubscription(sub, attempt + 1));
      }
    };
    if (!provider.limiter || !Number.isFinite(provider.rps)) {
      start();
      return;
    }
    provider.limiter.acquire(false).then(start);
  }

  function subscribe(method, args) {
    if (!pick()) throw new Error('No RPC provider is configured');
    const key = subscriptionKey(method, args);
    const existing = subscriptions.find(row => row.key === key);
    if (existing) return existing.localId;
    if (method === 'onLogs' && subscriptions.filter(row => row.method === 'onLogs').length >= MAX_LOG_SUBS) {
      log('RPC logsSubscribe skipped: subscription cap reached');
      return 0;
    }
    const localId = ++subSeq;
    const sub = {
      localId,
      remoteId: null,
      method,
      args: args.slice(),
      provider: null,
      key,
      mode: 'socket',
      lastPolled: null,
      lastFingerprint: null,
      lastNoteAt: 0,
      lastProbeAt: 0,
      lastSlot: null,
      lastVia: null,
      original: null
    };
    if (method === 'onAccountChange' && typeof sub.args[1] === 'function') {
      const original = sub.args[1];
      sub.original = original;
      sub.args[1] = (info, context) => {
        if (shouldDropSocket(sub, context)) return;
        noteAccount(sub, info, context, 'socket');
        return original(info, context);
      };
    }
    subscriptions.push(sub);
    openSubscription(sub, 0);
    ensurePoll();
    return localId;
  }

  function unsubscribe(method, localId) {
    const index = subscriptions.findIndex(row => row.localId === localId);
    if (index < 0) return;
    const sub = subscriptions[index];
    const conn = connections.get(sub.provider);
    const remove = method === 'onLogs' ? 'removeOnLogsListener' : 'removeAccountChangeListener';
    if (conn && typeof conn[remove] === 'function' && sub.remoteId != null) {
      try { conn[remove](sub.remoteId); } catch (err) { /* already closed */ }
    }
    subscriptions.splice(index, 1);
    stopPoll();
  }

  const connection = new Proxy({}, {
    get(target, prop) {
      if (prop === 'rpcPool') return api;
      if (Object.prototype.hasOwnProperty.call(target, prop)) return target[prop];
      if (prop === 'onAccountChange') return (...args) => subscribe('onAccountChange', args);
      if (prop === 'onLogs') return (...args) => subscribe('onLogs', args);
      if (prop === 'removeAccountChangeListener') return (id) => unsubscribe('onAccountChange', id);
      if (prop === 'removeOnLogsListener') return (id) => unsubscribe('onLogs', id);
      if (prop === 'sendRawTransaction' || prop === 'sendTransaction') return (...args) => send(prop, args);
      // Transaction and Message objects must reach the connection unchanged.
      // They are not raw bytes, and they are not signed here.
      if (prop === 'simulateTransaction' || prop === 'getFeeForMessage') return (...args) => call(prop, args);
      if (prop === 'then') return undefined;
      const active = pick();
      const conn = active ? connectionFor(active) : null;
      const value = conn ? conn[prop] : undefined;
      if (typeof value !== 'function') return value;
      return (...args) => call(prop, args);
    },
    set(target, prop, value) {
      target[prop] = value;
      return true;
    }
  });

  async function reprobe() {
    const active = pick();
    if (!active) return null;
    const activeIndex = providers.indexOf(active);
    for (let index = 0; index < activeIndex; index += 1) {
      const provider = providers[index];
      if (healthy(provider)) continue;
      if (provider.lastKind === 'quota') continue;
      try {
        await invoke(provider, 'getSlot', ['processed'], false);
        provider.unhealthyUntil = 0;
        provider.lastKind = null;
        provider.rateSince = 0;
        const next = pick();
        if (next && next.name !== active.name) {
          log(`RPC failback: ${active.name} -> ${next.name}`);
          retargetSubscriptions();
        }
        return next;
      } catch (err) {
        const kind = classifyRpcError(err);
        if (kind) markUnhealthy(provider.name, kind);
      }
    }
    return pick();
  }

  const api = {
    connection,
    call,
    send,
    pick,
    markUnhealthy,
    status,
    noteSocketClosed,
    probe,
    reprobe,
    pollSubscriptions,
    setWatch,
    providers
  };
  if (process.env.RPC_DEBUG === '1') {
    const timer = setInterval(() => {
      log(`RPC requests last 60s: ${providers.map(row => `${row.name} ${row.limiter ? row.limiter.requestsInLastMinute() : 0}/min`).join(', ')}`);
    }, 60_000);
    if (typeof timer.unref === 'function') timer.unref();
  }
  return api;
}

function scrub(err) {
  if (err && err.message) err.message = redactText(err.message);
  return err;
}

const rpc = createRpcPool({ armTimer: true, pollMs: ACCOUNT_POLL_MS });
let liveOverride = null;
let boundPool = null;

function bindLiveTradingPool(pool) {
  boundPool = pool || null;
}

function describeRpcAccount(status, flags = {}) {
  const active = status && status.active ? status.active : null;
  const heliusConfigured = Boolean(flags.heliusConfigured);
  let account = 'n/a';
  if (active === 'Helius' && heliusConfigured) account = 'Helius configured';
  else if (active === 'QuickNode') account = 'QuickNode';
  else if (active === 'Alchemy') account = 'Alchemy';
  else if (active === 'Public') account = 'live paused';
  const ws = status && status.ws;
  const wsLabel = !ws ? 'polling' : (ws.mode === 'socket' && ws.provider ? ws.provider : 'polling');
  return {
    active: active || 'Public',
    paused: !status || active == null || active === 'Public',
    account,
    ws: wsLabel,
    wsMode: ws && ws.mode ? ws.mode : 'poll',
    providers: ((status && status.providers) || []).map(row => ({
      name: row.name,
      configured: row.configured !== false,
      healthy: row.healthy !== false,
      cooldownMs: row.cooldownMs || 0,
      callsToday: row.callsToday || 0,
      dailyBudget: row.dailyBudget == null ? null : row.dailyBudget
    }))
  };
}

function liveTradingPaused(snapshot) {
  if (liveOverride === 'allow') return false;
  if (liveOverride === 'pause') return true;
  const current = snapshot || (boundPool || rpc).status();
  return !current || current.active == null || current.active === 'Public';
}

function assertLiveTrading() {
  if (!liveTradingPaused()) return;
  throw new ValidationError(LIVE_TRADING_PAUSED);
}

function setLiveTradingOverride(mode) {
  liveOverride = mode == null ? null : mode;
}

function startupLine() {
  const rows = rpc.status().providers;
  const names = rows.map(row => row.name).join(', ');
  return `RPC providers: ${names}. Active: ${rpc.status().active}`;
}

module.exports = {
  createRpcPool,
  createTokenBucket,
  classifyRpcError,
  connectionOptions,
  redactUrl,
  redactText,
  signatureOf,
  providersFromConfig,
  rpc,
  startupLine,
  describeRpcAccount,
  liveTradingPaused,
  assertLiveTrading,
  setLiveTradingOverride,
  bindLiveTradingPool,
  LIVE_TRADING_PAUSED,
  READ_COOLDOWN_MS,
  CREDIT_COOLDOWN_MS
};
