const crypto = require('crypto');
const { buildLiveXPost } = require('./socialsPreview');
const { redact } = require('./coinSite');

function rfc3986(value) {
  return encodeURIComponent(String(value))
    .replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function readXKeys(env = process.env) {
  const apiKey = String(env.X_API_KEY || '').trim();
  const apiSecret = String(env.X_API_SECRET || '').trim();
  const accessToken = String(env.X_ACCESS_TOKEN || '').trim();
  const accessSecret = String(env.X_ACCESS_TOKEN_SECRET || '').trim();
  return {
    ok: Boolean(apiKey && apiSecret && accessToken && accessSecret),
    apiKey,
    apiSecret,
    accessToken,
    accessSecret,
    secrets: [apiKey, apiSecret, accessToken, accessSecret].filter(value => value.length >= 4)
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

function createXPoster(options = {}) {
  const keys = options.keys || readXKeys(options.env || process.env);
  const fetchImpl = options.fetch;
  const log = typeof options.log === 'function' ? options.log : () => {};

  function safeLog(line) {
    try { log(redact(line, keys.secrets)); } catch (err) { /* logging must not throw */ }
  }

  async function uploadMedia(image) {
    const url = 'https://upload.twitter.com/1.1/media/upload.json';
    const form = new FormData();
    const mime = image.mime || 'image/png';
    form.append('media', new Blob([image.buffer], { type: mime }), image.fileName || 'logo.png');
    const response = await fetchImpl(url, {
      method: 'POST',
      redirect: 'manual',
      headers: { Authorization: oauthHeader({ method: 'POST', url, keys }) },
      body: form
    });
    if (!response || response.ok !== true) {
      throw new Error(`media ${response && response.status ? response.status : 'failed'}`);
    }
    const json = await response.json();
    const id = json && (json.media_id_string || json.media_id);
    if (!id) throw new Error('media returned no id');
    return String(id);
  }

  async function postTweet({ text, image } = {}) {
    if (!keys.ok) {
      const err = new Error('X keys not set');
      err.code = 'NO_KEYS';
      throw err;
    }
    if (typeof fetchImpl !== 'function') throw new Error('X HTTP client is not configured');
    const body = { text: String(text || '').slice(0, 280) };
    if (image && image.buffer) {
      try {
        const mediaId = await uploadMedia(image);
        if (mediaId) body.media = { media_ids: [mediaId] };
      } catch (err) {
        safeLog(`X image skipped: ${err && err.message ? err.message : 'media failed'}`);
      }
    }
    const url = 'https://api.x.com/2/tweets';
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          Authorization: oauthHeader({ method: 'POST', url, keys }),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
      });
    } catch (err) {
      throw new Error(redact(err && err.message ? err.message : 'X post failed', keys.secrets));
    }
    if (!response || response.status < 200 || response.status >= 300) {
      throw new Error(`X post failed (${response && response.status ? response.status : 'no response'})`);
    }
    const json = await response.json();
    const id = json && json.data && json.data.id;
    if (!id) throw new Error('X post returned no id');
    const tweetUrl = `https://x.com/i/web/status/${id}`;
    safeLog(`X post: ${tweetUrl}`);
    return { id: String(id), url: tweetUrl, text: body.text, media: Boolean(body.media) };
  }

  return {
    keysSet: () => keys.ok === true,
    postTweet,
    draft: buildLiveXPost
  };
}

module.exports = {
  rfc3986,
  readXKeys,
  oauthHeader,
  createXPoster,
  buildLiveXPost
};
