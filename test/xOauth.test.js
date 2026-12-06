const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { createXPoster, publicXStatus, writeTokenFile } = require('../src/xPost');
const { startXAuth, codeChallengeS256, SCOPES, DEFAULT_REDIRECT_URI } = require('../src/xAuth');
const { executeLiveLaunch, buildOriginalMetadata, createAutoLauncher } = require('../src/autoLauncher');

const ACCESS = 'access-token-AAAAsecret1111';
const REFRESH = 'refresh-token-BBBBsecret2222';
const SECRET = 'client-secret-CCCCsecret3333';
const CLIENT = 'client-id-DDDD4444';
const ACCESS2 = 'access-token-EEEEsecret5555';
const REFRESH2 = 'refresh-token-FFFFsecret6666';
const ENV_ACCESS = 'env-access-GGGGsecret7777';
const ENV_REFRESH = 'env-refresh-HHHHsecret8888';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'x-oauth-'));
}

function noSecrets(text, extra = []) {
  const raw = String(text == null ? '' : text);
  for (const secret of [ACCESS, REFRESH, SECRET, ACCESS2, REFRESH2, ENV_ACCESS, ENV_REFRESH, ...extra]) {
    if (secret && secret.length >= 4) assert.equal(raw.includes(secret), false, `secret leaked: ${secret.slice(0, 8)}…`);
  }
}

function basic(id, secret) {
  return `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
}

function jsonResponse(status, body) {
  return { status, ok: status >= 200 && status < 300, json: async () => body };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function liveGates(extra = {}) {
  return {
    isSimulation: () => false,
    walletAddresses: () => ({ master: 'FreshMaster111111111111111111111111111', subs: [] }),
    readBalances: async () => ({ master: { address: 'FreshMaster111111111111111111111111111', sol: 10 }, subs: [] }),
    assessReadiness: async () => ({ ready: true, blockers: [] }),
    tryLaunchLock: () => ({ ok: true, release() {} }),
    launchBundle: async () => ({
      success: true,
      simulation: false,
      mint: 'LiveMint11111111111111111111111111111111',
      devBuy: { sol: 0.05, tokens: 10 },
      subWallets: []
    }),
    uploadMetadata: async () => ({ metadataUri: 'https://ipfs.io/ipfs/oauthcheck' }),
    ...extra
  };
}

describe('X OAuth 2.0 user context', { concurrency: false }, () => {
  test('posts with a bearer access token and does not refresh a fresh token', async () => {
    const dir = tempDir();
    const calls = [];
    const logs = [];
    const poster = createXPoster({
      env: {
        X_CLIENT_ID: CLIENT,
        X_CLIENT_SECRET: SECRET,
        X_OAUTH2_ACCESS_TOKEN: ACCESS,
        X_OAUTH2_REFRESH_TOKEN: REFRESH
      },
      tokenFile: path.join(dir, 'none.json'),
      log: (line) => logs.push(line),
      fetch: async (url, init) => {
        calls.push({ url: String(url), auth: init.headers && init.headers.Authorization });
        return jsonResponse(201, { data: { id: '42' } });
      }
    });
    const tweet = await poster.postTweet({ text: 'hello from the desk' });
    assert.equal(tweet.id, '42');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.x.com/2/tweets');
    assert.equal(calls[0].auth, `Bearer ${ACCESS}`);
    assert.equal(calls[0].auth.startsWith('OAuth '), false);
    assert.equal(poster.keysSet(), true);
    assert.equal(poster.status().state, 'connected');
    noSecrets(logs.join('\n'));
    noSecrets(JSON.stringify(poster.status()));
  });

  test('refreshes before expiry, persists the rotated pair, and lets the file override .env', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'x-oauth2-tokens.json');
    writeTokenFile(file, {
      accessToken: ACCESS,
      refreshToken: REFRESH,
      expiresAt: Date.now() + 10_000,
      username: 'Rayledrum25'
    });
    const calls = [];
    const poster = createXPoster({
      env: {
        X_CLIENT_ID: CLIENT,
        X_CLIENT_SECRET: SECRET,
        X_OAUTH2_ACCESS_TOKEN: ENV_ACCESS,
        X_OAUTH2_REFRESH_TOKEN: ENV_REFRESH
      },
      tokenFile: file,
      fetch: async (url, init) => {
        const target = String(url);
        const body = init.body == null ? '' : String(init.body);
        calls.push({ url: target, auth: init.headers && init.headers.Authorization, body });
        if (target.includes('/oauth2/token')) {
          assert.equal(init.headers.Authorization, basic(CLIENT, SECRET));
          assert.equal(body.includes(SECRET), false);
          assert.equal(body.includes('client_id='), false);
          assert.match(body, /grant_type=refresh_token/);
          assert.match(body, new RegExp(`refresh_token=${REFRESH}`));
          assert.equal(body.includes(ENV_REFRESH), false);
          assert.equal(body.includes(ENV_ACCESS), false);
          return jsonResponse(200, {
            token_type: 'bearer',
            expires_in: 7200,
            access_token: ACCESS2,
            refresh_token: REFRESH2
          });
        }
        assert.equal(init.headers.Authorization, `Bearer ${ACCESS2}`);
        return jsonResponse(201, { data: { id: '7' } });
      }
    });
    const tweet = await poster.postTweet({ text: 'rotated' });
    assert.equal(tweet.url, 'https://x.com/i/web/status/7');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.accessToken, ACCESS2);
    assert.equal(saved.refreshToken, REFRESH2);
    assert.equal(saved.username, 'Rayledrum25');
    assert.ok(saved.expiresAt > Date.now() + (7000 * 1000));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.readdirSync(dir).some(name => name.includes('.tmp')), false);
    assert.equal(calls.filter(call => call.url.includes('/oauth2/token')).length, 1);
    await poster.postTweet({ text: 'still fresh' });
    assert.equal(calls.filter(call => call.url.includes('/oauth2/token')).length, 1);

    saved.expiresAt = Date.now() - 1000;
    fs.writeFileSync(file, `${JSON.stringify(saved)}\n`);
    const third = [];
    const again = createXPoster({
      env: {
        X_CLIENT_ID: CLIENT,
        X_OAUTH2_REFRESH_TOKEN: ENV_REFRESH,
        X_OAUTH2_ACCESS_TOKEN: ENV_ACCESS
      },
      tokenFile: file,
      fetch: async (url, init) => {
        const body = init.body == null ? '' : String(init.body);
        third.push({ url: String(url), body, auth: init.headers && init.headers.Authorization });
        if (String(url).includes('/oauth2/token')) {
          assert.match(body, new RegExp(`refresh_token=${REFRESH2}`));
          assert.equal(body.includes(REFRESH + '&'), false);
          assert.equal(body.includes(`refresh_token=${REFRESH}&`) || body.endsWith(`refresh_token=${REFRESH}`), false);
          assert.match(body, new RegExp(`client_id=${CLIENT}`));
          assert.equal(init.headers.Authorization, undefined);
          assert.equal(body.includes(ENV_REFRESH), false);
          return jsonResponse(200, { access_token: 'access-token-IIII9999abcd', refresh_token: 'refresh-token-JJJJ9999abcd', expires_in: 7200 });
        }
        assert.equal(init.headers.Authorization, 'Bearer access-token-IIII9999abcd');
        return jsonResponse(201, { data: { id: '8' } });
      }
    });
    await again.postTweet({ text: 'second rotation' });
    const rotated = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(rotated.refreshToken, 'refresh-token-JJJJ9999abcd');
    assert.equal(rotated.accessToken, 'access-token-IIII9999abcd');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    noSecrets(JSON.stringify(again.status()), ['access-token-IIII9999abcd', 'refresh-token-JJJJ9999abcd']);
  });

  test('a failed rename leaves the previous token file intact', () => {
    const dir = tempDir();
    const file = path.join(dir, 'x-oauth2-tokens.json');
    writeTokenFile(file, {
      accessToken: ACCESS,
      refreshToken: REFRESH,
      expiresAt: Date.now() + 7200_000,
      username: 'Rayledrum25'
    });
    const original = fs.readFileSync(file, 'utf8');
    const rename = fs.renameSync;
    fs.renameSync = () => { throw new Error('disk full'); };
    try {
      assert.throws(() => writeTokenFile(file, {
        accessToken: ACCESS2,
        refreshToken: REFRESH2,
        expiresAt: Date.now() + 7200_000,
        username: 'Rayledrum25'
      }), /disk full/);
    } finally {
      fs.renameSync = rename;
    }
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.equal(fs.readdirSync(dir).some(name => name.includes('.tmp')), false);
    assert.equal(original.includes(ACCESS2), false);
  });

  test('concurrent posts share one refresh', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'x-oauth2-tokens.json');
    writeTokenFile(file, {
      accessToken: ACCESS,
      refreshToken: REFRESH,
      expiresAt: Date.now() - 5000,
      username: ''
    });
    let tokenCalls = 0;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const poster = createXPoster({
      env: { X_CLIENT_ID: CLIENT, X_OAUTH2_ACCESS_TOKEN: ENV_ACCESS, X_OAUTH2_REFRESH_TOKEN: ENV_REFRESH },
      tokenFile: file,
      fetch: async (url, init) => {
        if (String(url).includes('/oauth2/token')) {
          tokenCalls += 1;
          assert.match(String(init.body), new RegExp(`refresh_token=${REFRESH}`));
          assert.match(String(init.body), new RegExp(`client_id=${CLIENT}`));
          await gate;
          return jsonResponse(200, { access_token: ACCESS2, refresh_token: REFRESH2, expires_in: 7200 });
        }
        assert.equal(init.headers.Authorization, `Bearer ${ACCESS2}`);
        return jsonResponse(201, { data: { id: '1' } });
      }
    });
    const first = poster.postTweet({ text: 'one' });
    const second = poster.postTweet({ text: 'two' });
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(tokenCalls, 1);
    release();
    const posted = await Promise.all([first, second]);
    assert.equal(posted[0].id, '1');
    assert.equal(posted[1].id, '1');
    assert.equal(tokenCalls, 1);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).refreshToken, REFRESH2);
  });

  test('a 401 refreshes once and retries with the new bearer', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'x-oauth2-tokens.json');
    writeTokenFile(file, {
      accessToken: ACCESS,
      refreshToken: REFRESH,
      expiresAt: Date.now() + (3 * 60 * 60 * 1000),
      username: 'Rayledrum25'
    });
    const auths = [];
    let tokenCalls = 0;
    const poster = createXPoster({
      env: { X_CLIENT_ID: CLIENT, X_CLIENT_SECRET: SECRET, X_OAUTH2_REFRESH_TOKEN: ENV_REFRESH },
      tokenFile: file,
      fetch: async (url, init) => {
        if (String(url).includes('/oauth2/token')) {
          tokenCalls += 1;
          assert.match(String(init.body), new RegExp(`refresh_token=${REFRESH}`));
          assert.equal(init.headers.Authorization, basic(CLIENT, SECRET));
          return jsonResponse(200, { access_token: ACCESS2, refresh_token: REFRESH2, expires_in: 7200 });
        }
        auths.push(init.headers.Authorization);
        if (init.headers.Authorization === `Bearer ${ACCESS}`) return jsonResponse(401, { detail: ACCESS });
        return jsonResponse(201, { data: { id: '55' } });
      }
    });
    const tweet = await poster.postTweet({ text: 'retry' });
    assert.equal(tweet.id, '55');
    assert.equal(tokenCalls, 1);
    assert.deepEqual(auths, [`Bearer ${ACCESS}`, `Bearer ${ACCESS2}`]);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).refreshToken, REFRESH2);
    assert.equal(poster.status().label, 'Connected as @Rayledrum25');
  });

  test('a second 401 after refresh stops and asks for re-auth', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'x-oauth2-tokens.json');
    writeTokenFile(file, {
      accessToken: ACCESS,
      refreshToken: REFRESH,
      expiresAt: Date.now() + (3 * 60 * 60 * 1000),
      username: ''
    });
    let tokenCalls = 0;
    let tweets = 0;
    const poster = createXPoster({
      env: { X_CLIENT_ID: CLIENT, X_OAUTH2_REFRESH_TOKEN: ENV_REFRESH },
      tokenFile: file,
      fetch: async (url) => {
        if (String(url).includes('/oauth2/token')) {
          tokenCalls += 1;
          return jsonResponse(200, { access_token: ACCESS2, refresh_token: REFRESH2, expires_in: 7200 });
        }
        tweets += 1;
        return jsonResponse(401, { error: ACCESS, refresh_token: REFRESH });
      }
    });
    await assert.rejects(() => poster.postTweet({ text: 'nope' }), (err) => {
      assert.match(err.message, /needs re-auth/);
      noSecrets(err.message);
      return true;
    });
    assert.equal(tokenCalls, 1);
    assert.equal(tweets, 2);
    assert.equal(poster.status().state, 'needs_reauth');
    noSecrets(JSON.stringify(poster.status()));
  });

  test('OAuth 1.0a is the fallback only when OAuth 2.0 is not configured', async () => {
    const dir = tempDir();
    const oauth1 = {
      X_API_KEY: 'oauth1-key-11111111',
      X_API_SECRET: 'oauth1-secret-22222222',
      X_ACCESS_TOKEN: 'oauth1-token-33333333',
      X_ACCESS_TOKEN_SECRET: 'oauth1-asecret-44444444'
    };
    const calls = [];
    const legacy = createXPoster({
      env: { ...oauth1 },
      tokenFile: path.join(dir, 'missing.json'),
      fetch: async (url, init) => {
        calls.push({ url: String(url), auth: init.headers.Authorization });
        if (String(url).includes('media')) return jsonResponse(500, {});
        return jsonResponse(201, { data: { id: '9' } });
      }
    });
    const tweet = await legacy.postTweet({ text: 'legacy', image: { buffer: Buffer.from('png'), fileName: 'a.png', mime: 'image/png' } });
    assert.equal(tweet.media, false);
    assert.equal(calls[0].url, 'https://upload.twitter.com/1.1/media/upload.json');
    assert.equal(calls[0].auth.startsWith('OAuth '), true);
    assert.match(calls[0].auth, /oauth_consumer_key="oauth1-key-11111111"/);
    assert.equal(calls[0].auth.includes(oauth1.X_API_SECRET), false);
    assert.equal(calls.at(-1).url, 'https://api.x.com/2/tweets');
    assert.equal(calls.at(-1).auth.startsWith('OAuth '), true);
    assert.equal(calls.some(call => call.url.includes('/oauth2/token')), false);
    assert.equal(legacy.status().label, 'Connected (OAuth 1.0a)');

    const both = [];
    const preferred = createXPoster({
      env: {
        ...oauth1,
        X_CLIENT_ID: CLIENT,
        X_OAUTH2_ACCESS_TOKEN: ACCESS,
        X_OAUTH2_REFRESH_TOKEN: REFRESH
      },
      tokenFile: path.join(dir, 'also-missing.json'),
      fetch: async (url, init) => {
        both.push(init.headers.Authorization);
        assert.equal(String(url).includes('/oauth2/token'), false);
        return jsonResponse(201, { data: { id: '10' } });
      }
    });
    await preferred.postTweet({ text: 'prefer oauth2' });
    assert.equal(both[0], `Bearer ${ACCESS}`);

    const none = createXPoster({ env: {}, tokenFile: path.join(dir, 'empty.json'), fetch: async () => { throw new Error('should not send'); } });
    assert.equal(none.keysSet(), false);
    assert.equal(none.status().state, 'not_configured');
    assert.equal(none.status().label, 'X not configured');
    await assert.rejects(() => none.postTweet({ text: 'nope' }), /X keys not set/);
  });

  test('secrets stay out of logs, thrown errors, and public status', async () => {
    const dir = tempDir();
    const logs = [];
    const basicHeader = basic(CLIENT, SECRET);
    const poster = createXPoster({
      env: {
        X_CLIENT_ID: CLIENT,
        X_CLIENT_SECRET: SECRET,
        X_OAUTH2_ACCESS_TOKEN: ACCESS,
        X_OAUTH2_REFRESH_TOKEN: REFRESH
      },
      tokenFile: path.join(dir, 'tokens.json'),
      log: (line) => logs.push(line),
      fetch: async () => {
        throw new Error(`socket down ${ACCESS} ${REFRESH} ${SECRET} ${basicHeader}`);
      }
    });
    await assert.rejects(() => poster.postTweet({ text: 'boom' }), (err) => {
      noSecrets(err.message, [basicHeader]);
      assert.match(err.message, /X request failed|X post failed|redacted/);
      return true;
    });
    noSecrets(logs.join('\n'), [basicHeader]);
    noSecrets(JSON.stringify(poster.status()), [basicHeader]);
    const poisoned = publicXStatus({
      state: 'connected',
      username: 'Rayledrum25',
      accessToken: ACCESS,
      refreshToken: REFRESH,
      clientSecret: SECRET,
      label: `Connected ${ACCESS}`,
      error: SECRET
    });
    assert.deepEqual(Object.keys(poisoned).sort(), ['error', 'label', 'mode', 'state', 'username']);
    assert.equal(poisoned.label, 'Connected as @Rayledrum25');
    assert.equal(poisoned.error, null);
    noSecrets(JSON.stringify(poisoned), [basicHeader]);

    const file = path.join(dir, 'known.json');
    writeTokenFile(file, {
      accessToken: ACCESS,
      refreshToken: REFRESH,
      expiresAt: Date.now() + (3 * 60 * 60 * 1000),
      username: ''
    });
    const described = createXPoster({
      env: { X_CLIENT_ID: CLIENT, X_CLIENT_SECRET: SECRET },
      tokenFile: file,
      log: (line) => logs.push(line),
      fetch: async (url, init) => {
        assert.equal(String(url), 'https://api.x.com/2/users/me');
        assert.equal(init.headers.Authorization, `Bearer ${ACCESS}`);
        return jsonResponse(200, { data: { id: '99', username: 'Rayledrum25' } });
      }
    });
    const status = await described.describe();
    assert.equal(status.state, 'connected');
    assert.equal(status.username, 'Rayledrum25');
    assert.equal(status.label, 'Connected as @Rayledrum25');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).username, 'Rayledrum25');
    noSecrets(JSON.stringify(status), [basicHeader]);
    noSecrets(logs.join('\n'), [basicHeader]);
  });

  test('npm run x:auth exchanges the code, writes mode 0600, and does not print tokens', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'x-oauth2-tokens.json');
    const port = await freePort();
    const redirect = `http://127.0.0.1:${port}/callback`;
    const logs = [];
    let verifier = '';
    const session = await startXAuth({
      env: { X_CLIENT_ID: CLIENT, X_CLIENT_SECRET: SECRET, X_REDIRECT_URI: redirect },
      tokenFile: file,
      log: (line) => logs.push(String(line)),
      timeoutMs: 5000,
      fetch: async (url, init) => {
        const target = String(url);
        if (target.includes('/oauth2/token')) {
          const body = String(init.body);
          const params = new URLSearchParams(body);
          verifier = params.get('code_verifier');
          assert.equal(params.get('grant_type'), 'authorization_code');
          assert.equal(params.get('redirect_uri'), redirect);
          assert.equal(params.get('code'), 'auth-code-123');
          assert.equal(params.get('client_id'), null);
          assert.equal(body.includes(SECRET), false);
          assert.equal(init.headers.Authorization, basic(CLIENT, SECRET));
          return jsonResponse(200, { access_token: ACCESS, refresh_token: REFRESH, expires_in: 7200 });
        }
        if (target.includes('/users/me')) {
          assert.equal(init.headers.Authorization, `Bearer ${ACCESS}`);
          return jsonResponse(200, { data: { username: 'Rayledrum25' } });
        }
        throw new Error(`unexpected ${target}`);
      }
    });
    try {
      const printed = logs.join('\n');
      assert.match(printed, /Register this callback URL/);
      assert.ok(printed.includes(redirect));
      assert.equal(session.redirectUri, redirect);
      const authorize = new URL(session.authorizeUrl);
      assert.equal(authorize.origin + authorize.pathname, 'https://x.com/i/oauth2/authorize');
      assert.equal(authorize.searchParams.get('response_type'), 'code');
      assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(authorize.searchParams.get('scope'), SCOPES);
      assert.equal(authorize.searchParams.get('redirect_uri'), redirect);
      const page = await fetch(`${redirect}?code=auth-code-123&state=${authorize.searchParams.get('state')}`);
      const html = await page.text();
      const result = await session.finished;
      assert.equal(result.username, 'Rayledrum25');
      assert.equal(html.includes(ACCESS), false);
      assert.equal(html.includes(REFRESH), false);
      assert.equal(html.includes(SECRET), false);
      assert.equal(html.includes(verifier), false);
      assert.equal(html.includes('auth-code-123'), false);
      assert.match(html, /connected as @Rayledrum25/i);
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(saved.accessToken, ACCESS);
      assert.equal(saved.refreshToken, REFRESH);
      assert.equal(saved.username, 'Rayledrum25');
      assert.ok(saved.expiresAt > Date.now());
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      const after = logs.join('\n');
      noSecrets(after, [verifier, 'auth-code-123', basic(CLIENT, SECRET)]);
      assert.match(after, /X connected as @Rayledrum25/);
      const challenge = authorize.searchParams.get('code_challenge');
      assert.equal(challenge, codeChallengeS256(verifier));
      assert.equal(after.includes(verifier), false);
    } finally {
      session.close();
    }
  });

  test('a mismatched callback does not save tokens or echo the code', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'x-oauth2-tokens.json');
    const port = await freePort();
    const redirect = `http://127.0.0.1:${port}/callback`;
    const logs = [];
    const session = await startXAuth({
      env: { X_CLIENT_ID: CLIENT, X_REDIRECT_URI: redirect },
      tokenFile: file,
      log: (line) => logs.push(String(line)),
      timeoutMs: 5000,
      fetch: async () => { throw new Error(`should not exchange ${ACCESS}`); }
    });
    try {
      const page = await fetch(`${redirect}?code=auth-code-123&state=not-the-state`);
      const html = await page.text();
      assert.equal(page.status, 400);
      assert.equal(html.includes('auth-code-123'), false);
      await assert.rejects(() => session.finished, /did not match/);
      assert.equal(fs.existsSync(file), false);
      noSecrets(logs.join('\n'), ['auth-code-123']);
      assert.equal(DEFAULT_REDIRECT_URI, 'http://127.0.0.1:3939/callback');
    } finally {
      session.close();
    }
  });

  test('a refresh failure does not block the launch and the status stays secret-free', async () => {
    const dir = tempDir();
    const logs = [];
    const poster = createXPoster({
      env: {
        X_CLIENT_ID: CLIENT,
        X_CLIENT_SECRET: SECRET,
        X_OAUTH2_ACCESS_TOKEN: ACCESS,
        X_OAUTH2_REFRESH_TOKEN: REFRESH,
        X_API_KEY: 'oauth1-key-11111111',
        X_API_SECRET: 'oauth1-secret-22222222',
        X_ACCESS_TOKEN: 'oauth1-token-33333333',
        X_ACCESS_TOKEN_SECRET: 'oauth1-asecret-44444444'
      },
      tokenFile: path.join(dir, 'tokens.json'),
      log: (line) => logs.push(line),
      fetch: async (url) => {
        const target = String(url);
        if (target.includes('/oauth2/token')) {
          return jsonResponse(400, { error: 'invalid_grant', refresh_token: REFRESH, client_secret: SECRET });
        }
        if (target.includes('upload.twitter.com')) return jsonResponse(500, { secret: SECRET });
        return jsonResponse(401, { detail: ACCESS, token: REFRESH });
      }
    });
    const live = await executeLiveLaunch({
      ...buildOriginalMetadata({ theme: 'cat' }),
      devBuySol: 0.05,
      subWalletBuys: [],
      launchMode: 'jito',
      maxDevSol: 2,
      maxSubSol: 2,
      maxTotalSol: 5,
      autoPostX: true,
      maxXPostsPerDay: 4,
      autoCreateWebsite: false,
      requireWebsite: false,
      defaultSocials: { twitter: '', telegram: '', website: '' }
    }, liveGates({
      log: (line) => logs.push(line),
      xKeysSet: () => poster.keysSet(),
      postsToday: () => 0,
      postTweet: (input) => poster.postTweet(input)
    }));
    assert.equal(live.launched, true);
    assert.equal(live.success, true);
    assert.equal(live.xPost.status, 'failed');
    assert.match(live.xPost.reason, /refresh failed/);
    noSecrets(JSON.stringify(live));
    noSecrets(logs.join('\n'));
    const view = poster.status();
    assert.equal(view.state, 'refresh_failed');
    assert.match(view.label, /refresh failed/);
    assert.match(view.error, /npm run x:auth/);
    noSecrets(JSON.stringify(view));
    const bot = createAutoLauncher({
      isSimulation: () => true,
      stateFile: path.join(dir, 'auto-launch.json'),
      xStatus: () => poster.status()
    });
    const snap = bot.snapshot();
    assert.equal(snap.x.state, 'refresh_failed');
    assert.equal(snap.x.username, null);
    noSecrets(JSON.stringify(snap));
    assert.equal(Object.hasOwn(snap.x, 'accessToken'), false);
    assert.equal(Object.hasOwn(snap.x, 'refreshToken'), false);
  });

  test('the dashboard copy shows connection, configuration, and re-auth', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
    const example = fs.readFileSync(path.join(__dirname, '..', '.env.example'), 'utf8');
    const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    assert.match(html, /id="autoLaunchXKeys"/);
    assert.match(html, /id="autoLaunchXError"/);
    assert.match(html, /X not configured/);
    assert.match(html, /saveAutoLaunchXToggle/);
    assert.match(app, /Connected as @/);
    assert.match(app, /X refresh failed \/ needs re-auth/);
    assert.match(app, /X needs re-auth/);
    assert.match(app, /npm run x:auth/);
    assert.match(app, /function saveAutoLaunchXToggle/);
    for (const name of ['X_CLIENT_ID', 'X_CLIENT_SECRET', 'X_OAUTH2_ACCESS_TOKEN', 'X_OAUTH2_REFRESH_TOKEN', 'X_REDIRECT_URI', 'X_API_KEY']) {
      assert.match(example, new RegExp(`^${name}=`, 'm'));
    }
    assert.match(readme, /npm run x:auth/);
    assert.match(readme, /http:\/\/127\.0\.0\.1:3939\/callback/);
    assert.match(readme, /does not undo the launch/);
    assert.equal(pkg.scripts['x:auth'], 'node src/xAuth.js');
  });
});
