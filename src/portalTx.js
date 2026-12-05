const axios = require('axios');
const { Transaction, VersionedTransaction } = require('@solana/web3.js');
const bs58Raw = require('bs58');
const bs58 = bs58Raw.default || bs58Raw;
const config = require('./config');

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

function portalErrorText(data) {
  if (data == null) return '';
  if (typeof data === 'string') return data.slice(0, 500);
  if (Buffer.isBuffer(data) || data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
    return Buffer.from(data).toString('utf8').slice(0, 500);
  }
  try {
    return JSON.stringify(data).slice(0, 500);
  } catch (err) {
    return String(data).slice(0, 500);
  }
}

// trade-local returns raw VersionedTransaction bytes for one request.
async function fetchSingleVersionedTx(body) {
  const response = await axios.post(`${config.PUMPPORTAL_API}/trade-local`, body, {
    responseType: 'arraybuffer',
    timeout: config.HTTP_TIMEOUT_MS,
    headers: { 'Content-Type': 'application/json', Accept: '*/*' },
    maxContentLength: 2 * 1024 * 1024,
    maxBodyLength: 1024 * 1024,
    validateStatus: () => true
  });
  if (response.status !== 200) {
    throw new Error(`PumpPortal trade-local failed (${response.status}): ${portalErrorText(response.data)}`);
  }
  return decodePortalTransaction(Buffer.from(response.data));
}

// An array body asks PumpPortal for one VersionedTransaction per trade, returned
// as base58 strings (see the Jito bundle example on the local trading API).
async function fetchBundleVersionedTxs(bodies) {
  if (!Array.isArray(bodies) || bodies.length < 1 || bodies.length > 5) {
    throw new Error(`PumpPortal bundle requests must contain 1 to 5 trades (got ${bodies && bodies.length})`);
  }
  const response = await axios.post(`${config.PUMPPORTAL_API}/trade-local`, bodies, {
    timeout: config.HTTP_TIMEOUT_MS,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    maxContentLength: 4 * 1024 * 1024,
    validateStatus: () => true
  });
  if (response.status !== 200) {
    throw new Error(`PumpPortal trade-local bundle failed (${response.status}): ${portalErrorText(response.data)}`);
  }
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

// Confirm from signature status. The portal transaction already carries its
// blockhash, so pairing that hash with a newer lastValidBlockHeight reports a
// false expiry when the height check and the signature disagree.
async function sendAndConfirmVersioned(connection, tx) {
  const signature = await connection.sendRawTransaction(tx.serialize(), {
    skipPreflight: false,
    preflightCommitment: 'confirmed',
    maxRetries: 3
  });
  const deadline = Date.now() + 60000;
  let lastError = 'timed out';
  while (Date.now() < deadline) {
    try {
      const status = await connection.getSignatureStatuses([signature]);
      const row = status && status.value ? status.value[0] : null;
      if (row) {
        if (row.err) {
          throw new Error(`Transaction ${signature} failed on-chain: ${JSON.stringify(row.err)}`);
        }
        const confirmation = row.confirmationStatus;
        if (confirmation === 'confirmed' || confirmation === 'finalized') return signature;
        if (confirmation !== 'processed' && (row.confirmations == null || row.confirmations >= 1)) {
          return signature;
        }
      }
    } catch (err) {
      if (err && /failed on-chain/.test(String(err.message))) throw err;
      lastError = err && err.message ? err.message : 'status read failed';
    }
    await sleep(1500);
  }
  throw new Error(`Transaction ${signature} was not confirmed: ${lastError}`);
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
  sendAndConfirmVersioned,
  sendBundle,
  pollBundleUntilSettled,
  jitoEndpoint,
  jitoRead,
  setJitoPoster,
  tipLamports,
  bundleBlockhash,
  JITO_MIN_TIP_LAMPORTS
};
