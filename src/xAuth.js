const crypto = require('crypto');
const http = require('http');
const { redact } = require('./coinSite');
const {
  requestToken,
  writeTokenFile,
  sanitizeUsername,
  DEFAULT_TOKEN_FILE,
  USER_ME_URL
} = require('./xPost');

const DEFAULT_REDIRECT_URI = 'http://127.0.0.1:3939/callback';
const SCOPES = 'tweet.read tweet.write users.read offline.access';
const AUTHORIZE_URL = 'https://x.com/i/oauth2/authorize';
const AUTH_TIMEOUT_MS = 10 * 60 * 1000;

function base64url(value) {
  return Buffer.from(value).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function codeChallengeS256(verifier) {
  return base64url(crypto.createHash('sha256').update(String(verifier)).digest());
}

function createPkce() {
  const verifier = base64url(crypto.randomBytes(32));
  return { verifier, challenge: codeChallengeS256(verifier) };
}

function buildAuthorizeUrl({ clientId, redirectUri, state, challenge }) {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', SCOPES);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

function statesMatch(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseRedirect(value) {
  let parsed;
  try { parsed = new URL(strOr(value, DEFAULT_REDIRECT_URI)); } catch (err) {
    throw new Error('X_REDIRECT_URI must be http://127.0.0.1:3939/callback or another http://127.0.0.1 or http://localhost URL');
  }
  const host = parsed.hostname;
  if (parsed.protocol !== 'http:' || (host !== '127.0.0.1' && host !== 'localhost') || parsed.username || parsed.password) {
    throw new Error('X_REDIRECT_URI must be an http://127.0.0.1 or http://localhost URL');
  }
  const port = Number(parsed.port || 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('X_REDIRECT_URI has no usable port');
  }
  return { href: parsed.origin + parsed.pathname, port, path: parsed.pathname || '/', host };
}

function strOr(value, fallback) {
  const text = String(value || '').trim();
  return text || fallback;
}

function sendPage(res, status, message, onDone) {
  const safe = String(message || 'X authorization failed.').replace(/[<>&]/g, '');
  const html = `<!doctype html><meta charset="utf-8"><title>X</title><p>${safe}</p>`;
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(html, () => { if (typeof onDone === 'function') onDone(); });
}

async function readUsername(accessToken, fetchImpl) {
  if (!accessToken || typeof fetchImpl !== 'function') return '';
  const response = await fetchImpl(USER_ME_URL, {
    method: 'GET',
    redirect: 'manual',
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  if (!response || response.status < 200 || response.status >= 300 || typeof response.json !== 'function') return '';
  const json = await response.json();
  return sanitizeUsername(json && json.data && json.data.username);
}

async function startXAuth(options = {}) {
  const env = options.env || process.env;
  const log = typeof options.log === 'function' ? options.log : console.log;
  const fetchImpl = typeof options.fetch === 'function'
    ? options.fetch
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  const tokenFile = options.tokenFile || DEFAULT_TOKEN_FILE;
  const clientId = String(env.X_CLIENT_ID || '').trim();
  const clientSecret = String(env.X_CLIENT_SECRET || '').trim();
  if (!clientId) throw new Error('Set X_CLIENT_ID in .env before running npm run x:auth');
  const redirect = parseRedirect(env.X_REDIRECT_URI || DEFAULT_REDIRECT_URI);
  const { verifier, challenge } = createPkce();
  const state = base64url(crypto.randomBytes(16));
  const authorizeUrl = buildAuthorizeUrl({
    clientId,
    redirectUri: redirect.href,
    state,
    challenge
  });
  const secrets = [clientSecret, verifier].filter(value => value && value.length >= 4);

  log('Register this callback URL in the X app settings (User authentication settings):');
  log(redirect.href);
  log('Open this URL to authorize tweet.read, tweet.write, users.read, and offline.access:');
  log(authorizeUrl);

  let finishOk;
  let finishErr;
  let settled = false;
  let started = false;
  const finished = new Promise((resolve, reject) => {
    finishOk = resolve;
    finishErr = reject;
  });
  const done = (err, result) => {
    if (settled) return;
    settled = true;
    if (err) finishErr(err);
    else finishOk(result || { username: null, file: tokenFile });
  };

  const server = http.createServer((req, res) => {
    let parsed;
    try { parsed = new URL(req.url, redirect.href); } catch (err) {
      sendPage(res, 400, 'X authorization failed. Tokens were not saved.');
      return;
    }
    if (parsed.pathname !== redirect.path) {
      sendPage(res, 404, 'Not found.');
      return;
    }
    if (req.method !== 'GET') {
      sendPage(res, 405, 'Not found.');
      return;
    }
    if (started || settled) {
      sendPage(res, 409, 'X authorization already finished. You can close this tab.');
      return;
    }
    const fail = (status, message) => {
      started = true;
      sendPage(res, status, message, () => done(new Error(message)));
    };
    if (parsed.searchParams.get('error')) {
      fail(400, 'X authorization was declined. Tokens were not saved.');
      return;
    }
    const code = String(parsed.searchParams.get('code') || '');
    if (!parsed.searchParams.get('state') && !code) {
      sendPage(res, 404, 'Not found.');
      return;
    }
    if (!statesMatch(state, parsed.searchParams.get('state')) || !code || code.length > 512) {
      fail(400, 'X authorization did not match this login. Tokens were not saved.');
      return;
    }
    started = true;
    Promise.resolve().then(async () => {
      const issued = await requestToken({
        fetchImpl,
        clientId,
        clientSecret,
        purpose: 'auth',
        remember: (accessToken, refreshToken) => {
          if (accessToken && accessToken.length >= 4) secrets.push(accessToken);
          if (refreshToken && refreshToken.length >= 4) secrets.push(refreshToken);
        },
        params: {
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirect.href,
          code_verifier: verifier
        }
      });
      secrets.push(issued.accessToken, issued.refreshToken);
      let username = '';
      try { username = await readUsername(issued.accessToken, fetchImpl); } catch (err) { username = ''; }
      const expiresAt = Date.now() + (issued.expiresIn * 1000);
      writeTokenFile(tokenFile, {
        accessToken: issued.accessToken,
        refreshToken: issued.refreshToken,
        expiresAt,
        username
      });
      const connected = username
        ? `X is connected as @${username}. You can close this tab.`
        : 'X is connected. You can close this tab.';
      sendPage(res, 200, connected, () => {
        log(username
          ? `X connected as @${username}. Tokens saved to ${tokenFile}.`
          : `X connected. Tokens saved to ${tokenFile}.`);
        done(null, { username: username || null, file: tokenFile });
      });
    }).catch((err) => {
      const message = 'X authorization failed. Tokens were not saved.';
      try { log(redact(err && err.message ? err.message : message, secrets)); } catch (logErr) { /* ignore */ }
      sendPage(res, 500, message, () => done(new Error(message)));
    });
  });

  await new Promise((resolve, reject) => {
    let listening = false;
    server.once('error', () => {
      if (listening) return;
      listening = true;
      reject(new Error(`Could not listen for the X callback at ${redirect.href}. Register that URL in the X app, or set X_REDIRECT_URI to a free localhost port.`));
    });
    server.listen(redirect.port, redirect.host === 'localhost' ? '127.0.0.1' : redirect.host, () => {
      if (listening) return;
      listening = true;
      resolve();
    });
  });

  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : AUTH_TIMEOUT_MS;
  const timer = setTimeout(() => {
    done(new Error('X authorization timed out. Run npm run x:auth again.'));
  }, timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  finished.then(() => clearTimeout(timer), () => clearTimeout(timer));

  return {
    authorizeUrl,
    redirectUri: redirect.href,
    finished,
    close() {
      clearTimeout(timer);
      if (server.listening) server.close();
    }
  };
}

async function main() {
  require('dotenv').config();
  let session;
  try {
    session = await startXAuth();
    await session.finished;
  } catch (err) {
    console.error(err && err.message ? err.message : 'X authorization failed.');
    process.exitCode = 1;
  } finally {
    if (session) session.close();
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  DEFAULT_REDIRECT_URI,
  SCOPES,
  buildAuthorizeUrl,
  codeChallengeS256,
  createPkce,
  startXAuth
};
