const crypto = require('crypto');
const zlib = require('zlib');
const { ValidationError } = require('./validation');
const { redact } = require('./coinSite');

// Probed 6 Dec 2026 from this environment. pump.fun/api/ipfs returns HTTP 400
// "Invalid Server Action request." frontend-api-v3 has no ipfs route (404, or
// 401 from Cloudflare on /api/*). PumpPortal documents that the old upload is
// retired and exposes no replacement. Do not send metadata there.

const METADATA_IMAGE_MAX_BYTES = 15 * 1024 * 1024;
const DEFAULT_GATEWAY = 'https://ipfs.io';
const DEFAULT_PROVIDERS = ['pinata', 'github'];
const KNOWN_PROVIDERS = new Set(DEFAULT_PROVIDERS);
const SLUG_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function secretValues(env, extra) {
  const source = env || {};
  return [source.PINATA_JWT, source.COIN_SITE_GITHUB_TOKEN, ...(extra || [])]
    .map(value => String(value || '').trim())
    .filter(value => value.length >= 4);
}

function logSafe(options, secrets, line) {
  const safe = redact(line, secrets);
  if (options && typeof options.log === 'function') options.log(safe);
  else console.log(`[Metadata] ${safe}`);
}

function isHttpsUri(value) {
  try {
    const url = new URL(String(value || '').trim());
    return url.protocol === 'https:' && !url.username && !url.password && Boolean(url.hostname);
  } catch (err) {
    return false;
  }
}

function httpsField(value) {
  const raw = String(value || '').trim();
  if (!isHttpsUri(raw)) return '';
  return new URL(raw).href;
}

function providerOrder(env) {
  const raw = env && Object.prototype.hasOwnProperty.call(env, 'METADATA_PROVIDERS')
    ? env.METADATA_PROVIDERS
    : (env || process.env).METADATA_PROVIDERS;
  const parsed = String(raw == null ? '' : raw)
    .split(',')
    .map(name => name.trim().toLowerCase())
    .filter(Boolean)
    .filter(name => KNOWN_PROVIDERS.has(name));
  return parsed.length ? parsed : DEFAULT_PROVIDERS.slice();
}

function magicKind(buffer) {
  if (!buffer || buffer.length < 12) {
    if (buffer && buffer.length >= 6) {
      const head = buffer.slice(0, 6).toString('ascii');
      if (head === 'GIF87a' || head === 'GIF89a') return 'gif';
    }
    return '';
  }
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
  if (buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP') return 'webp';
  const gif = buffer.slice(0, 6).toString('ascii');
  if (gif === 'GIF87a' || gif === 'GIF89a') return 'gif';
  return '';
}

function crc32(buffer) {
  let crc = ~0;
  for (let i = 0; i < buffer.length; i++) {
    crc ^= buffer[i];
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (~crc) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

function solidPng(red, green, blue) {
  const size = 64;
  const row = Buffer.alloc(1 + size * 3);
  for (let x = 0; x < size; x++) {
    row[1 + x * 3] = red;
    row[2 + x * 3] = green;
    row[3 + x * 3] = blue;
  }
  const raw = Buffer.alloc(row.length * size);
  for (let y = 0; y < size; y++) row.copy(raw, y * row.length);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function svgFill(text) {
  const match = /fill="#([0-9a-fA-F]{6})"/.exec(text);
  if (!match) return [0x11, 0x18, 0x27];
  const hex = match[1];
  return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
}

function safeSvg(buffer) {
  const text = buffer.toString('utf8');
  if (!/<svg[\s>]/i.test(text)) return null;
  if (/<script|javascript:|on[a-z]+\s*=|<foreignObject/i.test(text)) return false;
  return text;
}

function validateMetadataImage(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { ok: false, reason: 'metadata image is required' };
  }
  if (buffer.length > METADATA_IMAGE_MAX_BYTES) {
    return { ok: false, reason: 'image exceeds the 15MB limit' };
  }
  const kind = magicKind(buffer);
  if (kind) {
    const ext = kind === 'jpeg' ? 'jpg' : kind;
    return {
      ok: true,
      buffer,
      ext,
      mime: kind === 'jpeg' ? 'image/jpeg' : `image/${kind}`,
      fileName: `logo.${ext}`,
      converted: false
    };
  }
  const svg = safeSvg(buffer);
  if (svg === false) return { ok: false, reason: 'image failed the type check' };
  if (typeof svg === 'string') {
    const [red, green, blue] = svgFill(svg);
    return {
      ok: true,
      buffer: solidPng(red, green, blue),
      ext: 'png',
      mime: 'image/png',
      fileName: 'logo.png',
      converted: true
    };
  }
  return { ok: false, reason: 'image type is not png, jpg, gif, or webp' };
}

function buildTokenMetadata({ name, symbol, description, image, twitter, telegram, website } = {}) {
  const doc = {
    name: String(name || '').trim(),
    symbol: String(symbol || '').trim(),
    description: String(description || ''),
    image: String(image || ''),
    showName: true,
    createdOn: 'https://pump.fun'
  };
  const x = httpsField(twitter);
  const tg = httpsField(telegram);
  const site = httpsField(website);
  if (x) doc.twitter = x;
  if (tg) doc.telegram = tg;
  if (site) doc.website = site;
  return doc;
}

function gatewayOrigin(env) {
  const raw = String((env && env.PINATA_GATEWAY) || '').trim() || DEFAULT_GATEWAY;
  let url;
  try {
    url = new URL(raw);
  } catch (err) {
    throw new Error('pinata: PINATA_GATEWAY must be an https URL');
  }
  if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) {
    throw new Error('pinata: PINATA_GATEWAY must be an https URL');
  }
  return url.origin;
}

function cleanCid(value) {
  const cid = String(value || '').trim();
  if (!/^[A-Za-z0-9]+$/.test(cid) || cid.length < 10 || cid.length > 128) return '';
  return cid;
}

function usableSlug(value) {
  const slug = String(value || '').replace(/[^1-9A-HJ-NP-Za-km-z]/g, '');
  if (slug.length < 8 || slug.length > 44) return '';
  return slug;
}

function independentSlug() {
  const bytes = crypto.randomBytes(16);
  let slug = 'm';
  for (const byte of bytes) slug += SLUG_ALPHABET[byte % SLUG_ALPHABET.length];
  return slug;
}

function rawUrl(repo, sha, filePath) {
  return `https://raw.githubusercontent.com/${repo}/${String(sha).toLowerCase()}/${filePath}`;
}

async function readBody(response) {
  if (!response || typeof response.text !== 'function') return '';
  try {
    return await response.text();
  } catch (err) {
    return '';
  }
}

async function pinataRequest(fetchImpl, url, options, secrets) {
  let response;
  try {
    response = await fetchImpl(url, {
      ...options,
      redirect: 'manual',
      signal: AbortSignal.timeout(25000)
    });
  } catch (err) {
    throw new Error(redact(`pinata: ${err && err.message ? err.message : 'request failed'}`, secrets));
  }
  const text = await readBody(response);
  if (response.status >= 300 && response.status < 400) throw new Error('pinata: redirect blocked');
  if (!response.ok) {
    const body = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    throw new Error(redact(`pinata: HTTP ${response.status}${body ? ` ${body}` : ''}`, secrets));
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error('pinata: response was not JSON');
  }
}

async function uploadPinata(input, image, options, env, secrets) {
  const jwt = String((env && env.PINATA_JWT) || '').trim();
  if (!jwt) throw new Error('pinata skipped: PINATA_JWT is not set');
  const fetchImpl = options.fetch || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('pinata: HTTP client is not configured');
  const origin = gatewayOrigin(env);
  const form = new FormData();
  form.append('file', new Blob([image.buffer], { type: image.mime }), image.fileName);
  const pinnedFile = await pinataRequest(fetchImpl, 'https://api.pinata.cloud/pinning/pinFileToIPFS', {
    method: 'POST',
    headers: { Authorization: `Bearer ${jwt}` },
    body: form
  }, secrets);
  const imageCid = cleanCid(pinnedFile && (pinnedFile.IpfsHash || pinnedFile.cid));
  if (!imageCid) throw new Error('pinata: image pin returned no CID');
  const imageUrl = `${origin}/ipfs/${imageCid}`;
  const metadata = buildTokenMetadata({
    name: input.name,
    symbol: input.symbol,
    description: input.description,
    image: imageUrl,
    twitter: input.twitter,
    telegram: input.telegram,
    website: input.website
  });
  const pinnedJson = await pinataRequest(fetchImpl, 'https://api.pinata.cloud/pinning/pinJSONToIPFS', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${jwt}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ pinataContent: metadata })
  }, secrets);
  const metaCid = cleanCid(pinnedJson && (pinnedJson.IpfsHash || pinnedJson.cid));
  if (!metaCid) throw new Error('pinata: metadata pin returned no CID');
  return {
    provider: 'pinata',
    metadataUri: `${origin}/ipfs/${metaCid}`,
    metadata,
    reused: false
  };
}

function resolveStorage(options, env) {
  if (options.storage) return options.storage;
  const { createCoinSite } = require('./coinSite');
  return createCoinSite({
    token: env.COIN_SITE_GITHUB_TOKEN,
    repo: env.COIN_SITE_REPO,
    baseUrl: env.COIN_SITE_BASE_URL,
    fetch: options.fetch || globalThis.fetch,
    isLive: () => true,
    log: (line) => logSafe(options, secretValues(env, options.secrets), line)
  });
}

function storageReady(storage, env) {
  if (storage && typeof storage.tokenSet === 'function') return storage.tokenSet() === true;
  return Boolean(String((env && env.COIN_SITE_GITHUB_TOKEN) || '').trim());
}

async function uploadGitHub(input, image, options, env, secrets) {
  const committed = input && input.committedMetadata;
  if (committed && isHttpsUri(committed.metadataUri)) {
    return {
      provider: 'github',
      metadataUri: String(committed.metadataUri).trim(),
      metadata: committed.metadata || null,
      sha: committed.sha || null,
      reused: true
    };
  }
  const storage = resolveStorage(options, env);
  if (!storageReady(storage, env)) throw new Error('github skipped: COIN_SITE_GITHUB_TOKEN is not set');
  if (!storage || typeof storage.writeFile !== 'function' || typeof storage.repo !== 'function') {
    throw new Error('github: metadata storage is not configured');
  }
  const repo = String(storage.repo() || '').trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error('github: coin site repo is not configured');
  const slug = usableSlug(input && input.slug) || independentSlug();
  const label = String((input && input.symbol) || 'coin').replace(/[\r\n]/g, ' ').slice(0, 32) || 'coin';
  let logo;
  try {
    logo = await storage.writeFile(`${slug}/${image.fileName}`, image.buffer, `Add ${label} image`);
  } catch (err) {
    throw new Error(redact(err && err.message ? err.message : 'github image write failed', secrets));
  }
  const logoSha = logo && typeof logo.sha === 'string' ? logo.sha.toLowerCase() : '';
  if (!/^[0-9a-f]{40}$/.test(logoSha)) throw new Error('github: image commit returned no SHA');
  const imageUrl = rawUrl(repo, logoSha, `${slug}/${image.fileName}`);
  const metadata = buildTokenMetadata({
    name: input.name,
    symbol: input.symbol,
    description: input.description,
    image: imageUrl,
    twitter: input.twitter,
    telegram: input.telegram,
    website: input.website
  });
  let saved;
  try {
    saved = await storage.writeFile(
      `${slug}/metadata.json`,
      Buffer.from(JSON.stringify(metadata)),
      `Add ${label} metadata`
    );
  } catch (err) {
    throw new Error(redact(err && err.message ? err.message : 'github metadata write failed', secrets));
  }
  const sha = saved && typeof saved.sha === 'string' ? saved.sha.toLowerCase() : '';
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('github: metadata commit returned no SHA');
  return {
    provider: 'github',
    metadataUri: rawUrl(repo, sha, `${slug}/metadata.json`),
    metadata,
    sha,
    slug,
    reused: false
  };
}

async function runProvider(name, input, image, options, env, secrets) {
  if (name === 'pinata') return uploadPinata(input, image, options, env, secrets);
  if (name === 'github') return uploadGitHub(input, image, options, env, secrets);
  throw new Error(`${name}: unknown metadata provider`);
}

async function uploadLiveMetadata(input, options = {}) {
  const env = options.env || process.env;
  const secrets = secretValues(env, options.secrets);
  if (options.simulation === true) {
    return {
      metadataUri: `https://ipfs.io/ipfs/sim-${Date.now()}`,
      metadata: {
        name: input && input.name,
        symbol: input && input.symbol,
        description: (input && input.description) || ''
      },
      provider: 'sim',
      simulated: true
    };
  }
  const fields = input || {};
  if (!String(fields.name || '').trim() || !String(fields.symbol || '').trim()) {
    throw new ValidationError('Token name and symbol are required');
  }
  const image = validateMetadataImage(fields.fileBuffer);
  if (!image.ok) throw new ValidationError(image.reason);
  const names = providerOrder(env);
  const attempts = [];
  for (const name of names) {
    try {
      const result = await runProvider(name, fields, image, options, env, secrets);
      if (result && isHttpsUri(result.metadataUri)) {
        const metadataUri = String(result.metadataUri).trim();
        const via = result.reused ? `${result.provider} (coin-site commit)` : result.provider;
        logSafe(options, secrets, `uploaded via ${via}: ${metadataUri}`);
        return {
          metadataUri,
          metadata: result.metadata || null,
          provider: result.provider,
          reused: result.reused === true,
          simulated: false
        };
      }
      attempts.push(`${name}: returned no https URI`);
    } catch (err) {
      if (err instanceof ValidationError) throw err;
      const message = err && err.message ? String(err.message) : `${name} failed`;
      const labeled = message.startsWith(name) ? message : `${name}: ${message}`;
      attempts.push(redact(labeled, secrets));
    }
  }
  const error = new Error(`metadata upload failed in live mode: ${attempts.join('; ') || 'no metadata providers configured'}`);
  error.statusCode = 502;
  throw error;
}

module.exports = {
  METADATA_IMAGE_MAX_BYTES,
  providerOrder,
  validateMetadataImage,
  buildTokenMetadata,
  uploadLiveMetadata
};
