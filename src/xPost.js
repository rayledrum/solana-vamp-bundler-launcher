const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { buildLiveXPost } = require('./socialsPreview');
const { redact } = require('./coinSite');

const TWEET_URL = 'https://api.x.com/2/tweets';
const TOKEN_URL = 'https://api.x.com/2/oauth2/token';
const USER_ME_URL = 'https://api.x.com/2/users/me';
const MEDIA_V2_URL = 'https://api.x.com/2/media/upload';
const MEDIA_V1_URL = 'https://upload.twitter.com/1.1/media/upload.json';
const DEFAULT_TOKEN_FILE = path.join(__dirname, '..', 'data', 'x-oauth2-tokens.json');
const REFRESH_SKEW_MS = 60 * 1000;
const TOKEN_FILE_MAX_BYTES = 64 * 1024;

// Serializes refresh and token-file writes per file. A second refresh must see
// the rotated token and skip the network, or it would burn the refresh token.
const tokenChains = new Map();

function exclusive(key, fn) {
  const prev = tokenChains.get(key) || Promise.resolve();
  const run = prev.then(() => fn());
  tokenChains.set(key, run.then(() => {}, () => {}));
  return run;
}

function rfc3986(value) {
  return encodeURIComponent(String(value))
    .replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function str(value) {
  return String(value || '').trim();
}

function sanitizeUsername(value) {
  const name = str(value);
  return /^[A-Za-z0-9_]{1,15}$/.test(name) ? name : '';
}

function rememberSecret(bucket, value) {
  const secret = str(value);
  if (secret.length >= 4) bucket.add(secret);
}

function readOAuth1(env) {
  const apiKey = str(env && env.X_API_KEY);
  const apiSecret = str(env && env.X_API_SECRET);
  const accessToken = str(env && env.X_ACCESS_TOKEN);
  const accessSecret = str(env && env.X_ACCESS_TOKEN_SECRET);
  return {
    ok: Boolean(apiKey && apiSecret && accessToken && accessSecret),
    apiKey,
    apiSecret,
    accessToken,
    accessSecret
  };
}

function readTokenFile(file) {
  const target = file || DEFAULT_TOKEN_FILE;
  try {
    if (!target || !fs.existsSync(target)) return { exists: false, valid: false, data: null };
    const stat = fs.statSync(target);
    if (!stat.isFile() || stat.size > TOKEN_FILE_MAX_BYTES) return { exists: true, valid: false, data: null };
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, valid: false, data: null };
    }
    const accessToken = str(parsed.accessToken);
    const refreshToken = str(parsed.refreshToken);
    if (!accessToken && !refreshToken) return { exists: true, valid: false, data: null };
    const expiresAt = Number(parsed.expiresAt);
    return {
      exists: true,
      valid: true,
      data: {
        accessToken,
        refreshToken,
        expiresAt: Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : null,
        username: sanitizeUsername(parsed.username),
        updatedAt: Number(parsed.updatedAt) || 0
      }
    };
  } catch (err) {
    return { exists: true, valid: false, data: null };
  }
}

function writeTokenFile(file, data) {
  const target = file || DEFAULT_TOKEN_FILE;
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch (err) { /* data/ may already exist */ }
  const payload = {
    accessToken: str(data && data.accessToken),
    refreshToken: str(data && data.refreshToken),
    expiresAt: Number(data && data.expiresAt) || 0,
    username: sanitizeUsername(data && data.username),
    updatedAt: Date.now()
  };
  if (!payload.accessToken || !payload.refreshToken || !payload.expiresAt) {
    const err = new Error('X token file was not written');
    err.code = 'REFRESH_FAILED';
    throw err;
  }
  const tmp = `${target}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const body = `${JSON.stringify(payload)}\n`;
  try {
    fs.writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, target);
    fs.chmodSync(target, 0o600);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (unlinkErr) { /* tmp may already be gone */ }
    throw err;
  }
  return payload;
}

function oauth2FromEnv(env) {
  return {
    clientId: str(env && env.X_CLIENT_ID),
    clientSecret: str(env && env.X_CLIENT_SECRET),
    accessToken: str(env && env.X_OAUTH2_ACCESS_TOKEN),
    refreshToken: str(env && env.X_OAUTH2_REFRESH_TOKEN)
  };
}

// The token file wins over .env. The .env refresh token is stale after the first rotation.
function loadOAuth2(env, tokenFile) {
  const fromEnv = oauth2FromEnv(env);
  const stored = readTokenFile(tokenFile);
  if (stored.exists) {
    if (!stored.valid) {
      return {
        configured: true,
        broken: true,
        source: 'file',
        clientId: fromEnv.clientId,
        clientSecret: fromEnv.clientSecret,
        accessToken: '',
        refreshToken: '',
        expiresAt: null,
        username: '',
        updatedAt: 0
      };
    }
    return {
      configured: true,
      broken: false,
      source: 'file',
      clientId: fromEnv.clientId,
      clientSecret: fromEnv.clientSecret,
      ...stored.data
    };
  }
  const configured = Boolean(fromEnv.clientId && (fromEnv.accessToken || fromEnv.refreshToken));
  return {
    configured,
    broken: false,
    source: 'env',
    clientId: fromEnv.clientId,
    clientSecret: fromEnv.clientSecret,
    accessToken: fromEnv.accessToken,
    refreshToken: fromEnv.refreshToken,
    expiresAt: null,
    username: '',
    updatedAt: 0
  };
}

function readXKeys(env = process.env, options = {}) {
  const oauth1 = readOAuth1(env);
  const oauth2 = loadOAuth2(env, options.tokenFile || DEFAULT_TOKEN_FILE);
  const basic = oauth2.clientId && oauth2.clientSecret
    ? Buffer.from(`${oauth2.clientId}:${oauth2.clientSecret}`).toString('base64')
    : '';
  const secrets = [
    oauth1.apiKey,
    oauth1.apiSecret,
    oauth1.accessToken,
    oauth1.accessSecret,
    oauth2.clientSecret,
    oauth2.accessToken,
    oauth2.refreshToken,
    basic
  ].filter(value => value && value.length >= 4);
  return {
    ...oauth1,
    oauth2: oauth2.configured === true,
    secrets: [...new Set(secrets)]
  };
}

function oauthHeader({ method, url, keys }) {
  const oauth = {
    oauth_consumer_key: keys.apiKey,
    oauth_nonce: crypto.randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_token: keys.accessToken,
    oauth_version: '1.0'
  };
  const paramString = Object.keys(oauth).sort()
    .map(key => `${rfc3986(key)}=${rfc3986(oauth[key])}`)
    .join('&');
  const base = `${String(method || 'POST').toUpperCase()}&${rfc3986(url)}&${rfc3986(paramString)}`;
  const signingKey = `${rfc3986(keys.apiSecret)}&${rfc3986(keys.accessSecret)}`;
  oauth.oauth_signature = crypto.createHmac('sha1', signingKey).update(base).digest('base64');
  return `OAuth ${Object.keys(oauth).sort().map(key => `${rfc3986(key)}="${rfc3986(oauth[key])}"`).join(', ')}`;
}

function publicXStatus(input) {
  if (!input || typeof input !== 'object') return null;
  const state = ['connected', 'not_configured', 'refresh_failed', 'needs_reauth'].includes(input.state)
    ? input.state
    : 'not_configured';
  const username = sanitizeUsername(input.username);
  const mode = input.mode === 'oauth1' || input.mode === 'oauth2' ? input.mode : null;
  let label = 'X not configured';
  let error = null;
  if (state === 'connected' && username) label = `Connected as @${username}`;
  else if (state === 'connected' && mode === 'oauth1') label = 'Connected (OAuth 1.0a)';
  else if (state === 'connected') label = 'Connected';
  else if (state === 'refresh_failed') {
    label = 'X refresh failed / needs re-auth';
    error = 'X refresh failed. Run npm run x:auth to connect again.';
  } else if (state === 'needs_reauth') {
    label = 'X needs re-auth';
    error = 'X needs re-auth. Run npm run x:auth to connect again.';
  }
  return { state, username: username || null, mode, label, error };
}

function httpOk(response) {
  if (!response) return false;
  if (typeof response.status === 'number') return response.status >= 200 && response.status < 300;
  return response.ok === true;
}

async function readJson(response) {
  if (!response || typeof response.json !== 'function') return null;
  try { return await response.json(); } catch (err) { return null; }
}

function tokenFailure(purpose) {
  const err = new Error(purpose === 'auth'
    ? 'X authorization failed. Tokens were not saved.'
    : 'X refresh failed. Run npm run x:auth to connect again.');
  err.code = purpose === 'auth' ? 'AUTH_FAILED' : 'REFRESH_FAILED';
  return err;
}

function needsReauth(message) {
  const err = new Error(message || 'X needs re-auth. Run npm run x:auth to connect again.');
  err.code = 'NEEDS_REAUTH';
  return err;
}

async function requestToken({ fetchImpl, clientId, clientSecret, params, purpose, remember }) {
  if (typeof fetchImpl !== 'function') {
    const err = new Error('X HTTP client is not configured');
    err.code = 'NO_FETCH';
    throw err;
  }
  if (!clientId) throw needsReauth('X needs re-auth. Set X_CLIENT_ID and run npm run x:auth.');
  const body = new URLSearchParams();
  const fields = params || {};
  for (const key of Object.keys(fields)) {
    if (fields[key] != null && String(fields[key]) !== '') body.set(key, String(fields[key]));
  }
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (clientSecret) {
    headers.Authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
  } else {
    body.set('client_id', clientId);
  }
  let response;
  try {
    response = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      redirect: 'manual',
      headers,
      body: body.toString()
    });
  } catch (err) {
    const wrapped = tokenFailure(purpose);
    wrapped.message = purpose === 'auth'
      ? 'X authorization failed. Tokens were not saved.'
      : 'X refresh failed. Run npm run x:auth to connect again.';
    throw wrapped;
  }
  if (!httpOk(response)) throw tokenFailure(purpose);
  const json = await readJson(response);
  const accessToken = json && typeof json.access_token === 'string' ? json.access_token.trim() : '';
  const refreshToken = json && typeof json.refresh_token === 'string' ? json.refresh_token.trim() : '';
  const expiresIn = Number(json && json.expires_in);
  if (typeof remember === 'function') remember(accessToken, refreshToken);
  if (!accessToken || !refreshToken) throw tokenFailure(purpose);
  return {
    accessToken,
    refreshToken,
    expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 7200
  };
}

function createXPoster(options = {}) {
  const env = options.env || process.env;
  const tokenFile = options.tokenFile || DEFAULT_TOKEN_FILE;
  const keysForced = Object.prototype.hasOwnProperty.call(options, 'keys');
  const forcedKeys = keysForced ? options.keys : null;
  const fetchImpl = typeof options.fetch === 'function'
    ? options.fetch
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  const log = typeof options.log === 'function' ? options.log : () => {};
  const clock = typeof options.now === 'function' ? options.now : () => Date.now();
  const skewMs = Number.isFinite(Number(options.skewMs)) ? Number(options.skewMs) : REFRESH_SKEW_MS;
  const seen = new Set();
  let lastFailure = null;
  let knownUsername = '';

  function noteSecretsFrom(snap) {
    if (!snap) return;
    rememberSecret(seen, snap.clientSecret);
    rememberSecret(seen, snap.accessToken);
    rememberSecret(seen, snap.refreshToken);
    if (snap.clientId && snap.clientSecret) {
      rememberSecret(seen, Buffer.from(`${snap.clientId}:${snap.clientSecret}`).toString('base64'));
    }
  }

  function secretList() {
    if (forcedKeys) {
      return [...new Set([...(forcedKeys.secrets || []), ...seen])].filter(value => value && value.length >= 4);
    }
    const keys = readXKeys(env, { tokenFile });
    return [...new Set([...keys.secrets, ...seen])].filter(value => value && value.length >= 4);
  }

  function safeLog(line) {
    try { log(redact(String(line == null ? '' : line), secretList())); } catch (err) { /* logging must not throw */ }
  }

  function safeError(err, fallback) {
    const code = err && err.code;
    if (code === 'REFRESH_FAILED' || code === 'NEEDS_REAUTH' || code === 'NO_KEYS' || code === 'NO_FETCH' || code === 'AUTH_FAILED') {
      return err;
    }
    const wrapped = new Error(redact(err && err.message ? err.message : (fallback || 'X request failed'), secretList()));
    return wrapped;
  }

  function load() {
    const snap = loadOAuth2(env, tokenFile);
    noteSecretsFrom(snap);
    return snap;
  }

  function expired(snap) {
    if (!snap || snap.broken || !snap.accessToken) return true;
    if (snap.expiresAt == null) return false;
    const exp = Number(snap.expiresAt);
    if (!Number.isFinite(exp) || exp <= 0) return false;
    return clock() >= exp - skewMs;
  }

  function usable(snap) {
    return Boolean(snap && !snap.broken && snap.accessToken && !expired(snap));
  }

  function selectMode() {
    if (keysForced) return forcedKeys && forcedKeys.ok ? 'oauth1' : 'none';
    const snap = load();
    if (snap.configured || snap.broken) return 'oauth2';
    if (readOAuth1(env).ok) return 'oauth1';
    return 'none';
  }

  function noteFailure(err) {
    if (!err || (err.code !== 'REFRESH_FAILED' && err.code !== 'NEEDS_REAUTH')) return;
    lastFailure = { at: clock(), code: err.code };
  }

  function clearFailureIfReauthed(snap) {
    if (lastFailure && snap && snap.updatedAt && snap.updatedAt > lastFailure.at) lastFailure = null;
  }

  function rawStatus() {
    const mode = selectMode();
    if (mode === 'none') return { state: 'not_configured', username: null, mode: null };
    if (mode === 'oauth1') return { state: 'connected', username: null, mode: 'oauth1' };
    const snap = load();
    clearFailureIfReauthed(snap);
    if (snap.broken || (!snap.accessToken && !snap.refreshToken)) {
      return { state: 'needs_reauth', username: snap.username || knownUsername || null, mode: 'oauth2' };
    }
    if (lastFailure && lastFailure.code === 'NEEDS_REAUTH') {
      return { state: 'needs_reauth', username: snap.username || knownUsername || null, mode: 'oauth2' };
    }
    if (lastFailure && lastFailure.code === 'REFRESH_FAILED') {
      return { state: 'refresh_failed', username: snap.username || knownUsername || null, mode: 'oauth2' };
    }
    return { state: 'connected', username: snap.username || knownUsername || null, mode: 'oauth2' };
  }

  function status() {
    return publicXStatus(rawStatus());
  }

  const lockKey = `oauth2:${path.resolve(tokenFile)}`;

  async function performRefresh(snap) {
    noteSecretsFrom(snap);
    if (snap.broken) throw needsReauth();
    if (!snap.refreshToken) throw needsReauth();
    if (!snap.clientId) throw needsReauth('X needs re-auth. Set X_CLIENT_ID and run npm run x:auth.');
    const issued = await requestToken({
      fetchImpl,
      clientId: snap.clientId,
      clientSecret: snap.clientSecret,
      purpose: 'refresh',
      remember: (accessToken, refreshToken) => {
        rememberSecret(seen, accessToken);
        rememberSecret(seen, refreshToken);
      },
      params: {
        grant_type: 'refresh_token',
        refresh_token: snap.refreshToken
      }
    });
    const saved = writeTokenFile(tokenFile, {
      accessToken: issued.accessToken,
      refreshToken: issued.refreshToken,
      expiresAt: clock() + (issued.expiresIn * 1000),
      username: snap.username
    });
    noteSecretsFrom({ ...snap, ...saved });
    lastFailure = null;
    return { ...snap, ...saved, broken: false, configured: true, source: 'file' };
  }

  function refreshShared(reason) {
    return exclusive(lockKey, async () => {
      const again = load();
      if (reason === 'expiry' && usable(again)) return again;
      if (reason && reason.failedAccess && again.accessToken && again.accessToken !== reason.failedAccess && usable(again)) {
        return again;
      }
      return performRefresh(again);
    });
  }

  async function ensureFresh() {
    const snap = load();
    if (snap.broken) throw needsReauth();
    if (usable(snap)) return snap;
    try {
      return await refreshShared('expiry');
    } catch (err) {
      const safe = safeError(err);
      noteFailure(safe);
      throw safe;
    }
  }

  async function forceRefresh(failedAccess) {
    try {
      return await refreshShared({ failedAccess });
    } catch (err) {
      const safe = safeError(err);
      noteFailure(safe);
      throw safe;
    }
  }

  async function withBearer(url, init, allowRefresh) {
    const snap = await ensureFresh();
    const headers = { ...(init && init.headers ? init.headers : {}), Authorization: `Bearer ${snap.accessToken}` };
    let response;
    try {
      response = await fetchImpl(url, {
        ...(init || {}),
        method: (init && init.method) || 'GET',
        redirect: 'manual',
        headers
      });
    } catch (err) {
      throw safeError(err, 'X request failed');
    }
    if (response && response.status === 401 && allowRefresh !== false) {
      await forceRefresh(snap.accessToken);
      return withBearer(url, init, false);
    }
    return response;
  }

  async function uploadMediaOAuth2(image) {
    const form = new FormData();
    const mime = image.mime || 'image/png';
    form.append('media', new Blob([image.buffer], { type: mime }), image.fileName || 'logo.png');
    form.append('media_category', 'tweet_image');
    const response = await withBearer(MEDIA_V2_URL, { method: 'POST', body: form });
    if (!httpOk(response)) {
      throw new Error(`media ${response && response.status ? response.status : 'failed'}`);
    }
    const json = await readJson(response);
    const id = json && ((json.data && json.data.id) || json.media_id_string || json.media_id);
    if (!id) throw new Error('media returned no id');
    return String(id);
  }

  async function uploadMediaOAuth1(image, keys) {
    const form = new FormData();
    const mime = image.mime || 'image/png';
    form.append('media', new Blob([image.buffer], { type: mime }), image.fileName || 'logo.png');
    const response = await fetchImpl(MEDIA_V1_URL, {
      method: 'POST',
      redirect: 'manual',
      headers: { Authorization: oauthHeader({ method: 'POST', url: MEDIA_V1_URL, keys }) },
      body: form
    });
    if (!httpOk(response)) {
      throw new Error(`media ${response && response.status ? response.status : 'failed'}`);
    }
    const json = await readJson(response);
    const id = json && (json.media_id_string || json.media_id);
    if (!id) throw new Error('media returned no id');
    return String(id);
  }

  async function postOAuth1({ text, image }) {
    const keys = forcedKeys || { ...readOAuth1(env), ok: true, secrets: secretList() };
    if (typeof fetchImpl !== 'function') {
      const err = new Error('X HTTP client is not configured');
      err.code = 'NO_FETCH';
      throw err;
    }
    const body = { text: String(text || '').slice(0, 280) };
    if (image && image.buffer) {
      try {
        const mediaId = await uploadMediaOAuth1(image, keys);
        if (mediaId) body.media = { media_ids: [mediaId] };
      } catch (err) {
        safeLog(`X image skipped: ${err && err.message ? err.message : 'media failed'}`);
      }
    }
    let response;
    try {
      response = await fetchImpl(TWEET_URL, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          Authorization: oauthHeader({ method: 'POST', url: TWEET_URL, keys }),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
      });
    } catch (err) {
      throw safeError(err, 'X post failed');
    }
    if (!httpOk(response)) {
      throw new Error(`X post failed (${response && response.status ? response.status : 'no response'})`);
    }
    const json = await readJson(response);
    const id = json && json.data && json.data.id;
    if (!id) throw new Error('X post returned no id');
    const tweetUrl = `https://x.com/i/web/status/${id}`;
    safeLog(`X post: ${tweetUrl}`);
    return { id: String(id), url: tweetUrl, text: body.text, media: Boolean(body.media) };
  }

  async function postOAuth2({ text, image }) {
    if (typeof fetchImpl !== 'function') {
      const err = new Error('X HTTP client is not configured');
      err.code = 'NO_FETCH';
      throw err;
    }
    const body = { text: String(text || '').slice(0, 280) };
    if (image && image.buffer) {
      try {
        const mediaId = await uploadMediaOAuth2(image);
        if (mediaId) body.media = { media_ids: [mediaId] };
      } catch (err) {
        safeLog(`X image skipped: ${err && err.message ? err.message : 'media failed'}`);
      }
    }
    let response;
    try {
      response = await withBearer(TWEET_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
    } catch (err) {
      const safe = safeError(err, 'X post failed');
      noteFailure(safe);
      throw safe;
    }
    if (!httpOk(response)) {
      if (response && response.status === 401) {
        const err = needsReauth();
        noteFailure(err);
        throw err;
      }
      throw new Error(`X post failed (${response && response.status ? response.status : 'no response'})`);
    }
    const json = await readJson(response);
    const id = json && json.data && json.data.id;
    if (!id) throw new Error('X post returned no id');
    lastFailure = null;
    const tweetUrl = `https://x.com/i/web/status/${id}`;
    safeLog(`X post: ${tweetUrl}`);
    return { id: String(id), url: tweetUrl, text: body.text, media: Boolean(body.media) };
  }

  async function postTweet(input) {
    const mode = selectMode();
    if (mode === 'none') {
      const err = new Error('X keys not set');
      err.code = 'NO_KEYS';
      throw err;
    }
    if (mode === 'oauth1') return postOAuth1(input || {});
    return postOAuth2(input || {});
  }

  async function describe() {
    if (selectMode() !== 'oauth2') return status();
    const snap = load();
    clearFailureIfReauthed(snap);
    const recentFailure = lastFailure && (clock() - lastFailure.at) < 30000;
    if (recentFailure) return status();
    try {
      const fresh = usable(snap) ? snap : await ensureFresh();
      if (fresh && fresh.accessToken && !sanitizeUsername(fresh.username || knownUsername) && typeof fetchImpl === 'function') {
        const response = await withBearer(USER_ME_URL, { method: 'GET' });
        if (httpOk(response)) {
          const json = await readJson(response);
          const username = sanitizeUsername(json && json.data && json.data.username);
          if (username) {
            knownUsername = username;
            await exclusive(lockKey, async () => {
              const current = load();
              if (!current.accessToken || !current.refreshToken) return;
              if (sanitizeUsername(current.username) === username) return;
              writeTokenFile(tokenFile, {
                accessToken: current.accessToken,
                refreshToken: current.refreshToken,
                expiresAt: current.expiresAt || (clock() + (7200 * 1000)),
                username
              });
            });
          }
        }
      }
      lastFailure = null;
    } catch (err) {
      noteFailure(safeError(err));
    }
    return status();
  }

  return {
    keysSet: () => selectMode() !== 'none',
    status,
    describe,
    postTweet,
    draft: buildLiveXPost
  };
}

module.exports = {
  rfc3986,
  readXKeys,
  oauthHeader,
  createXPoster,
  buildLiveXPost,
  publicXStatus,
  sanitizeUsername,
  readTokenFile,
  writeTokenFile,
  requestToken,
  DEFAULT_TOKEN_FILE,
  TWEET_URL,
  TOKEN_URL,
  USER_ME_URL
};
