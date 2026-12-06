const axios = require('axios');
const { Transaction, VersionedTransaction } = require('@solana/web3.js');
const bs58Raw = require('bs58');
const bs58 = bs58Raw.default || bs58Raw;
const config = require('./config');
const { requireMint } = require('./validation');

function decodePortalTransaction(entry) {
  if (entry == null) throw new Error('PumpPortal returned an empty transaction');
  if (Buffer.isBuffer(entry) || entry instanceof Uint8Array) {
    return VersionedTransaction.deserialize(new Uint8Array(entry));
  }
  if (typeof entry !== 'string' || !entry.trim()) {
    throw new Error('PumpPortal returned an unexpected transaction encoding');
  }
  const trimmed = entry.trim();
  try {
    return VersionedTransaction.deserialize(Uint8Array.from(bs58.decode(trimmed)));
  } catch (err) {
    try {
      return VersionedTransaction.deserialize(new Uint8Array(Buffer.from(trimmed, 'base64')));
    } catch (inner) {
      throw new Error('PumpPortal response was not a serialized VersionedTransaction');
    }
  }
}

function portalErrorText(data, limit = 500) {
  let text = '';
  if (data == null) text = '';
  else if (typeof data === 'string') text = data;
  else if (Buffer.isBuffer(data) || data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
    text = Buffer.from(data).toString('utf8');
  } else {
    try {
      text = JSON.stringify(data);
    } catch (err) {
      text = String(data);
    }
  }
  if (Number.isFinite(limit) && text.length > limit) return text.slice(0, limit);
  return text;
}

// Logged and toasted with the trade. Never includes the wallet key or the raw body.
function tradeContext(body) {
  if (Array.isArray(body)) return body.map(tradeContext).join('; ');
  const row = body && typeof body === 'object' ? body : {};
  const amount = row.amount == null ? '?' : row.amount;
  return `action=${row.action || '?'} mint=${row.mint || '?'} amount=${amount} pool=${row.pool || '?'}`;
}

function portalTradeError(response, body) {
  const text = portalErrorText(response && response.data, Infinity);
  const message = `PumpPortal trade-local failed (${response && response.status}): ${text} (${tradeContext(body)})`;
  console.error(`[PumpPortal] ${message}`);
  return new Error(message);
}

const MAX_PORTAL_AMOUNT_DECIMALS = 9;

function normalizePortalAmount(amount) {
  if (typeof amount === 'string') {
    const text = amount.trim();
    const pct = text.match(/^(\d+(?:\.\d{1,4})?)%$/);
    if (pct) {
      const value = Number(pct[1]);
      if (!Number.isFinite(value) || value <= 0 || value > 100) return null;
      return `${pct[1]}%`;
    }
    if (!text) return null;
    return normalizeNumericAmount(text);
  }
  return normalizeNumericAmount(amount);
}

function normalizeNumericAmount(amount) {
  const num = typeof amount === 'number' ? amount : Number(amount);
  if (!Number.isFinite(num) || num <= 0) return null;
  const scale = 10 ** MAX_PORTAL_AMOUNT_DECIMALS;
  const rounded = Math.round(num * scale) / scale;
  if (!Number.isFinite(rounded) || rounded <= 0) return null;
  if (Math.abs(rounded - num) > 1e-8) return null;
  return rounded;
}

function checkedPortalTrade(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    const message = 'PumpPortal trade is missing action, mint, amount, and pool';
    console.error(`[PumpPortal] ${message}`);
    throw new Error(message);
  }
  let mint = '';
  try {
    mint = requireMint(body.mint);
  } catch (err) {
    const message = `PumpPortal mint is invalid for ${body.action || 'trade'}: ${err.message} (${tradeContext(body)})`;
    console.error(`[PumpPortal] ${message}`);
    throw new Error(message);
  }
  const amount = normalizePortalAmount(body.amount);
  if (amount == null) {
    const message = `PumpPortal amount must be a finite number greater than 0 with at most ${MAX_PORTAL_AMOUNT_DECIMALS} decimal places, or a sell percent from 0 to 100 (got ${JSON.stringify(body.amount)}) (${tradeContext({ ...body, mint })})`;
    console.error(`[PumpPortal] ${message}`);
    throw new Error(message);
  }
  return { ...body, mint, amount };
}

let portalPoster = null;

function setPortalPoster(fn) {
  portalPoster = typeof fn === 'function' ? fn : null;
}

async function postPortal(url, body, options) {
  if (portalPoster) return portalPoster(url, body, options);
  return axios.post(url, body, options);
}

// trade-local returns raw VersionedTransaction bytes for one request.
async function fetchSingleVersionedTx(body) {
  const trade = checkedPortalTrade(body);
  const response = await postPortal(`${config.PUMPPORTAL_API}/trade-local`, trade, {
    responseType: 'arraybuffer',
    timeout: config.HTTP_TIMEOUT_MS,
    headers: { 'Content-Type': 'application/json', Accept: '*/*' },
    maxContentLength: 2 * 1024 * 1024,
    maxBodyLength: 1024 * 1024,
    validateStatus: () => true
  });
  if (response.status !== 200) throw portalTradeError(response, trade);
  return decodePortalTransaction(Buffer.from(response.data));
}

// An array body asks PumpPortal for one VersionedTransaction per trade, returned
// as base58 strings (see the Jito bundle example on the local trading API).
async function fetchBundleVersionedTxs(bodies) {
  if (!Array.isArray(bodies) || bodies.length < 1 || bodies.length > 5) {
    throw new Error(`PumpPortal bundle requests must contain 1 to 5 trades (got ${bodies && bodies.length})`);
  }
  const trades = bodies.map(checkedPortalTrade);
  const response = await postPortal(`${config.PUMPPORTAL_API}/trade-local`, trades, {
    timeout: config.HTTP_TIMEOUT_MS,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    maxContentLength: 4 * 1024 * 1024,
    validateStatus: () => true
  });
  if (response.status !== 200) throw portalTradeError(response, trades);
  const payload = typeof response.data === 'string' ? JSON.parse(response.data) : response.data;
  const encoded = Array.isArray(payload) ? payload : payload && payload.transactions;
  if (!Array.isArray(encoded) || encoded.length !== bodies.length) {
    throw new Error('PumpPortal bundle response did not include one transaction per request');
  }
  return encoded.map(decodePortalTransaction);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

const REBROADCAST_INTERVAL_MS = 2000;
const CONFIRM_TIMEOUT_MS = 90000;

class UnconfirmedTransactionError extends Error {
  constructor(signature, detail) {
    super(`Transaction ${signature} was not confirmed: ${detail || 'blockhash expired'}`);
    this.name = 'UnconfirmedTransactionError';
    this.code = 'UNCONFIRMED';
    this.unconfirmed = true;
    this.signature = signature;
  }
}

function statusRow(payload) {
  if (!payload || !payload.value) return null;
  return payload.value[0] || null;
}

// Confirmed from signature status only. Do not pass the portal blockhash to
// confirmTransaction with a newer lastValidBlockHeight: that pair reports a
// false expiry when the height check and the signature disagree.
function outcomeFromStatus(signature, row) {
  if (!row) return { kind: 'pending' };
  if (row.err) {
    return {
      kind: 'failed',
      error: new Error(`Transaction ${signature} failed on-chain: ${JSON.stringify(row.err)}`)
    };
  }
  const confirmation = row.confirmationStatus;
  if (confirmation === 'confirmed' || confirmation === 'finalized') return { kind: 'confirmed' };
  if (confirmation !== 'processed' && (row.confirmations == null || row.confirmations >= 1)) {
    return { kind: 'confirmed' };
  }
  return { kind: 'pending' };
}

async function readSignatureOutcome(connection, signature, searchHistory) {
  try {
    const payload = searchHistory
      ? await connection.getSignatureStatuses([signature], { searchTransactionHistory: true })
      : await connection.getSignatureStatuses([signature]);
    return outcomeFromStatus(signature, statusRow(payload));
  } catch (err) {
    if (err && /failed on-chain/.test(String(err.message))) return { kind: 'failed', error: err };
    return { kind: 'error', message: err && err.message ? err.message : 'status read failed' };
  }
}

async function readLastValidBlockHeight(connection) {
  if (typeof connection.getLatestBlockhash !== 'function') return NaN;
  const latest = await connection.getLatestBlockhash('confirmed');
  const value = latest && latest.value && latest.value.lastValidBlockHeight != null ? latest.value : latest;
  const height = Number(value && value.lastValidBlockHeight);
  return Number.isFinite(height) ? height : NaN;
}

async function blockhashPast(connection, lastValidBlockHeight) {
  if (!Number.isFinite(lastValidBlockHeight) || typeof connection.getBlockHeight !== 'function') {
    return { known: false, past: false };
  }
  try {
    const height = Number(await connection.getBlockHeight('confirmed'));
    if (!Number.isFinite(height)) return { known: false, past: false };
    return { known: true, past: height > lastValidBlockHeight };
  } catch (err) {
    return { known: false, past: false, message: err && err.message ? err.message : 'block height read failed' };
  }
}

function sendOpts(skipPreflight) {
  return {
    skipPreflight: Boolean(skipPreflight),
    preflightCommitment: 'confirmed',
    maxRetries: 0
  };
}

// Rebroadcast the same signed bytes on the connection that was passed in.
// That connection is the RPC failover pool from the live send path.
async function sendAndConfirmVersioned(connection, tx, options = {}) {
  if (!connection || typeof connection.sendRawTransaction !== 'function') {
    throw new Error('No RPC connection is available');
  }
  const raw = tx && typeof tx.serialize === 'function' ? tx.serialize() : tx;
  const sleepFn = options.sleep || sleep;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const intervalMs = Number.isFinite(Number(options.rebroadcastMs))
    ? Number(options.rebroadcastMs)
    : REBROADCAST_INTERVAL_MS;
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : CONFIRM_TIMEOUT_MS;
  let lastValidBlockHeight = Number(options.lastValidBlockHeight);
  if (!Number.isFinite(lastValidBlockHeight)) {
    try {
      lastValidBlockHeight = await readLastValidBlockHeight(connection);
    } catch (err) {
      lastValidBlockHeight = NaN;
    }
  }

  const signature = await connection.sendRawTransaction(raw, sendOpts(false));
  if (!signature || typeof signature !== 'string') {
    throw new Error('RPC send did not return a transaction signature');
  }

  const started = now();
  let lastError = 'blockhash expired';
  let sawHeight = false;
  let expired = false;

  while (!expired) {
    const state = await readSignatureOutcome(connection, signature, false);
    if (state.kind === 'confirmed') return signature;
    if (state.kind === 'failed') throw state.error;
    if (state.kind === 'error') lastError = state.message;

    const height = await blockhashPast(connection, lastValidBlockHeight);
    if (height.known) sawHeight = true;
    if (height.message) lastError = height.message;
    if (height.past) {
      expired = true;
      lastError = 'blockhash expired';
      break;
    }
    if (now() - started >= timeoutMs) {
      expired = true;
      lastError = 'timed out';
      break;
    }

    await sleepFn(intervalMs);

    const afterWait = await blockhashPast(connection, lastValidBlockHeight);
    if (afterWait.known) sawHeight = true;
    if (afterWait.past) {
      expired = true;
      lastError = 'blockhash expired';
      break;
    }
    if (now() - started >= timeoutMs) {
      expired = true;
      lastError = 'timed out';
      break;
    }

    try {
      await connection.sendRawTransaction(raw, sendOpts(true));
    } catch (err) {
      const message = String(err && err.message || '');
      if (/blockhash not found|block height exceeded|has expired|expired/i.test(message)) {
        expired = true;
        lastError = 'blockhash expired';
        break;
      }
      if (!/already processed|duplicate/i.test(message)) lastError = message || lastError;
    }
  }

  const finalState = await readSignatureOutcome(connection, signature, true);
  if (finalState.kind === 'confirmed') return signature;
  if (finalState.kind === 'failed') throw finalState.error;
  if (finalState.kind === 'error' && finalState.message) lastError = finalState.message;
  throw new UnconfirmedTransactionError(signature, lastError);
}

const JITO_MIN_TIP_LAMPORTS = 1000;

let jitoPoster = null;
const bundleEndpoints = new Map();

function setJitoPoster(fn) {
  jitoPoster = typeof fn === 'function' ? fn : null;
}

function jitoUrls() {
  const primary = String(config.JITO_BLOCK_ENGINE_URL || '').trim();
  const extras = Array.isArray(config.JITO_ENDPOINTS) ? config.JITO_ENDPOINTS : [];
  const urls = [];
  for (const candidate of [primary, ...extras]) {
    const url = String(candidate || '').trim();
    if (url && !urls.includes(url)) urls.push(url);
  }
  return urls;
}

function jitoEndpoint(kind) {
  if (kind !== 'send' && kind !== 'inflight' && kind !== 'status') {
    throw new Error(`Unknown Jito endpoint ${kind}`);
  }
  const urls = jitoUrls();
  if (!urls.length) throw new Error('Jito block engine URL is not configured');
  return urls[0];
}

function retryableJito(err) {
  const status = Number(err && err.statusCode);
  if (status === 429 || status >= 500) return true;
  const msg = String(err && err.message || '').toLowerCase();
  return /timeout|timed out|econn|enotfound|eai_again|socket|network|fetch failed/.test(msg);
}

async function postJito(url, method, params) {
  const body = { jsonrpc: '2.0', id: 1, method, params };
  const response = jitoPoster
    ? await jitoPoster(url, body)
    : await axios.post(url, body, {
      timeout: config.HTTP_TIMEOUT_MS,
      headers: { 'Content-Type': 'application/json' },
      validateStatus: () => true
    });
  const status = response && response.status;
  const data = response && response.data;
  if (status !== 200) {
    const err = new Error(`Jito ${method} HTTP ${status}: ${portalErrorText(data)}`);
    err.statusCode = status;
    throw err;
  }
  if (data && data.error) {
    const detail = JSON.stringify(data.error).slice(0, 800);
    console.error(`[Jito] ${method} error: ${detail}`);
    const err = new Error(`Jito ${method} error: ${detail}`);
    err.statusCode = 200;
    throw err;
  }
  return data || {};
}

function tipLamports(sol) {
  const lamports = Math.floor(Number(sol) * 1_000_000_000);
  if (!Number.isInteger(lamports) || lamports < JITO_MIN_TIP_LAMPORTS) {
    throw new Error(`Jito tip must be at least ${JITO_MIN_TIP_LAMPORTS} lamports`);
  }
  return lamports;
}

function transactionBlockhash(encoded) {
  const bytes = Uint8Array.from(Buffer.from(encoded, 'base64'));
  try {
    return VersionedTransaction.deserialize(bytes).message.recentBlockhash;
  } catch (err) {
    return Transaction.from(bytes).recentBlockhash;
  }
}

function bundleBlockhash(encodedTxs) {
  if (!Array.isArray(encodedTxs) || encodedTxs.length < 1) {
    throw new Error('Bundle has no transactions');
  }
  if (encodedTxs.length > config.JITO_MAX_TXS) {
    throw new Error(`Refusing a Jito bundle of ${encodedTxs.length} transactions (max ${config.JITO_MAX_TXS})`);
  }
  const hashes = encodedTxs.map(transactionBlockhash);
  const first = hashes[0];
  if (!first || hashes.some(hash => hash !== first)) {
    throw new Error('Bundle transactions do not share one recent blockhash');
  }
  return first;
}

async function jitoRpc(kind, method, params, url) {
  return postJito(url || jitoEndpoint(kind), method, params);
}

// Read-only block-engine call. Never sendBundle.
async function jitoRead(method, params) {
  const endpoint = jitoEndpoint('status');
  const data = await postJito(endpoint, method, params || []);
  return { endpoint, data };
}

async function sendBundle(base64Transactions) {
  if (!Array.isArray(base64Transactions) || base64Transactions.length < 1 || base64Transactions.length > config.JITO_MAX_TXS) {
    throw new Error(`Jito accepts at most ${config.JITO_MAX_TXS} transactions per bundle`);
  }
  const urls = jitoUrls();
  if (!urls.length) throw new Error('Jito block engine URL is not configured');
  let lastErr = null;
  for (let i = 0; i < urls.length; i += 1) {
    try {
      const data = await postJito(urls[i], 'sendBundle', [base64Transactions, { encoding: 'base64' }]);
      if (!data.result || typeof data.result !== 'string') {
        throw new Error('Jito sendBundle did not return a bundle id');
      }
      bundleEndpoints.set(data.result, urls[i]);
      return data.result;
    } catch (err) {
      lastErr = err;
      if (i === urls.length - 1 || !retryableJito(err)) throw err;
      console.error('[Jito] endpoint failed, trying the next region');
    }
  }
  throw lastErr || new Error('Jito sendBundle failed');
}

async function pollBundleUntilSettled(bundleId) {
  const url = bundleEndpoints.get(bundleId) || jitoEndpoint('status');
  const deadline = Date.now() + config.BUNDLE_POLL_TIMEOUT_MS;
  let last = 'Pending';
  while (Date.now() < deadline) {
    const inflight = await jitoRpc('inflight', 'getInflightBundleStatuses', [[bundleId]], url);
    const row = inflight.result && inflight.result.value ? inflight.result.value[0] : null;
    const status = row && row.status ? row.status : 'Pending';
    last = status;
    if (status === 'Failed' || status === 'Invalid') {
      let details = null;
      try {
        const landed = await jitoRpc('status', 'getBundleStatuses', [[bundleId]], url);
        details = landed.result && landed.result.value ? landed.result.value[0] : null;
      } catch (err) {
        details = { lookupError: err.message };
      }
      console.error(`[Jito] bundle ${bundleId} ${status}: ${JSON.stringify({ inflight: row, details }).slice(0, 800)}`);
      return { landed: false, status, inflight: row, details };
    }
    if (status === 'Landed') {
      let details = null;
      try {
        const landed = await jitoRpc('status', 'getBundleStatuses', [[bundleId]], url);
        details = landed.result && landed.result.value ? landed.result.value[0] : null;
      } catch (err) {
        details = { lookupError: err.message };
      }
      return { landed: true, status: 'Landed', inflight: row, details };
    }
    await sleep(config.BUNDLE_POLL_INTERVAL_MS);
  }
  return { landed: false, status: 'Timeout', last };
}

module.exports = {
  decodePortalTransaction,
  fetchSingleVersionedTx,
  fetchBundleVersionedTxs,
  setPortalPoster,
  checkedPortalTrade,
  sendAndConfirmVersioned,
  UnconfirmedTransactionError,
  REBROADCAST_INTERVAL_MS,
  sendBundle,
  pollBundleUntilSettled,
  jitoEndpoint,
  jitoRead,
  setJitoPoster,
  tipLamports,
  bundleBlockhash,
  JITO_MIN_TIP_LAMPORTS
};
