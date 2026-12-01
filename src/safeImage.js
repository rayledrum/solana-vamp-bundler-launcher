const dns = require('dns').promises;
const fs = require('fs');
const net = require('net');
const path = require('path');
const axios = require('axios');

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

function isPrivateIp(ip) {
  const value = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!value) return true;
  if (value.includes(':')) {
    if (value === '::1' || value === '::') return true;
    if (value.startsWith('fc') || value.startsWith('fd') || value.startsWith('fe80')) return true;
    if (value.startsWith('::ffff:')) return isPrivateIp(value.slice(7));
    return false;
  }
  const parts = value.split('.').map(part => Number(part));
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function blockedHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (host === 'metadata.google.internal' || host.endsWith('.internal')) return true;
  return false;
}

async function assertPublicHttpsUrl(value) {
  let url;
  try {
    url = new URL(String(value || '').trim());
  } catch (err) {
    throw new Error('Image URL is not a valid URL');
  }
  if (url.protocol !== 'https:') throw new Error('Image URL must use https');
  if (url.username || url.password) throw new Error('Image URL must not include credentials');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (blockedHostname(host)) throw new Error('Image URL host is not allowed');
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('Image URL uses a private or local address');
    return url;
  }
  const records = await dns.lookup(host, { all: true, verbatim: true });
  if (!records.length) throw new Error('Image host did not resolve');
  for (const record of records) {
    if (isPrivateIp(record.address)) throw new Error('Image URL resolves to a private or local address');
  }
  return url;
}

async function fetchHttpsImage(value) {
  const url = await assertPublicHttpsUrl(value);
  const response = await axios.get(url.href, {
    responseType: 'arraybuffer',
    timeout: 8000,
    maxRedirects: 0,
    maxContentLength: MAX_IMAGE_BYTES,
    maxBodyLength: MAX_IMAGE_BYTES,
    validateStatus: () => true
  });
  if (response.status >= 300 && response.status < 400) {
    throw new Error('Image URL redirects are blocked');
  }
  if (response.status !== 200) {
    throw new Error(`Image download failed (${response.status})`);
  }
  const buffer = Buffer.from(response.data || []);
  if (buffer.length === 0) throw new Error('Image download was empty');
  if (buffer.length > MAX_IMAGE_BYTES) throw new Error('Image exceeds the 2MB limit');
  const contentType = String(response.headers && response.headers['content-type'] || '');
  if (contentType && !contentType.toLowerCase().startsWith('image/')) {
    throw new Error('Remote URL did not return an image');
  }
  return { buffer, fileName: 'logo.png', contentType };
}

const DEFAULT_CONCEPT_DIR = path.join(__dirname, '..', 'data', 'research', 'meta-images');
const CONCEPT_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp'
};

function magicMatches(buffer, ext) {
  if (!buffer || buffer.length < 12) return false;
  if (ext === '.png') {
    return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  }
  if (ext === '.jpg' || ext === '.jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (ext === '.webp') {
    return buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP';
  }
  return false;
}

function conceptFileName(imagePath) {
  const raw = String(imagePath || '').trim();
  if (!raw || raw.includes('\0')) return null;
  const parts = raw.split(/[\\/]+/).filter(Boolean);
  if (!parts.length || parts.some(part => part === '..' || part === '.')) return null;
  const fileName = parts[parts.length - 1];
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(fileName)) return null;
  const ext = path.extname(fileName).toLowerCase();
  if (!CONCEPT_TYPES[ext]) return null;
  return fileName;
}

function readConceptImage(imagePath, options = {}) {
  try {
    const fileName = conceptFileName(imagePath);
    if (!fileName) return null;
    const root = fs.realpathSync(path.resolve(options.dir || DEFAULT_CONCEPT_DIR));
    const candidate = path.resolve(root, fileName);
    if (candidate !== path.join(root, fileName)) return null;
    const listed = fs.lstatSync(candidate);
    if (!listed.isFile() && !listed.isSymbolicLink()) return null;
    const real = fs.realpathSync(candidate);
    if (real !== candidate && !real.startsWith(root + path.sep)) return null;
    const info = fs.statSync(real);
    if (!info.isFile() || info.size <= 0 || info.size > MAX_IMAGE_BYTES) return null;
    const buffer = fs.readFileSync(real);
    const ext = path.extname(fileName).toLowerCase();
    if (buffer.length > MAX_IMAGE_BYTES || !magicMatches(buffer, ext)) return null;
    const mime = CONCEPT_TYPES[ext];
    return {
      buffer,
      mime,
      fileName,
      dataUrl: `data:${mime};base64,${buffer.toString('base64')}`
    };
  } catch (err) {
    return null;
  }
}

function sendConceptImage(res, file, dir) {
  const art = readConceptImage(file, dir ? { dir } : {});
  if (!art) {
    res.status(404).json({ error: 'Concept image was not found' });
    return;
  }
  res.set('Content-Type', art.mime);
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Cache-Control', 'private, max-age=60');
  res.send(art.buffer);
}

module.exports = {
  MAX_IMAGE_BYTES,
  DEFAULT_CONCEPT_DIR,
  isPrivateIp,
  blockedHostname,
  assertPublicHttpsUrl,
  fetchHttpsImage,
  conceptFileName,
  readConceptImage,
  sendConceptImage
};
