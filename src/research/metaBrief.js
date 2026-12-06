const fs = require('fs');
const path = require('path');
const { optionalSocialUrl } = require('../launchMetadata');

const MAX_CONCEPTS = 12;
const DEFAULT_TTL_MS = 3 * 60 * 60 * 1000;
const DEFAULT_FILE = path.join(__dirname, '..', '..', 'data', 'research', 'meta-brief.json');
const INACTIVE = {
  active: false,
  expired: false,
  note: 'No active meta brief (using local detector)',
  theme: null,
  rationale: null,
  expiresAt: null,
  queued: 0,
  launched: 0,
  concepts: []
};

function parseTime(value) {
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
}

function cleanLine(value, max) {
  return String(value || '').replace(/[\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function httpsConceptUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return url.href;
  } catch (err) {
    return null;
  }
}

function conceptId(row, symbol) {
  const raw = String(row && row.id || symbol || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40);
  return raw || symbol.toLowerCase();
}

function normalizeBrief(input, now = Date.now()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, reason: 'meta brief must be an object' };
  }
  const updatedAt = parseTime(input.updatedAt) || now;
  const explicitExpiry = parseTime(input.expiresAt);
  const expiresAt = explicitExpiry == null ? updatedAt + DEFAULT_TTL_MS : explicitExpiry;
  const theme = cleanLine(input.theme, 40);
  if (!theme) return { ok: false, reason: 'meta brief theme is required' };
  const concepts = [];
  const rows = Array.isArray(input.concepts) ? input.concepts.slice(0, MAX_CONCEPTS) : [];
  rows.forEach((row) => {
    if (!row || typeof row !== 'object') return;
    const name = cleanLine(row.name, 32);
    const symbol = String(row.symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
    if (!name || symbol.length < 2) return;
    const status = row.status === 'launched' ? 'launched' : (row.status === 'staged' ? 'staged' : 'queued');
    concepts.push({
      id: conceptId(row, symbol),
      name,
      symbol,
      description: cleanLine(row.description, 180),
      imagePath: cleanLine(row.imagePath, 240) || null,
      imageUrl: httpsConceptUrl(row.imageUrl),
      twitter: optionalSocialUrl('twitter', row.twitter),
      telegram: optionalSocialUrl('telegram', row.telegram),
      website: optionalSocialUrl('website', row.website),
      status,
      used: row.used === true,
      launchedAt: status === 'launched' && row.launchedAt ? String(row.launchedAt) : (row.launchedAt ? String(row.launchedAt) : null),
      stagedAt: status === 'staged' && row.stagedAt ? String(row.stagedAt) : null,
      mint: status === 'launched' && row.mint ? String(row.mint) : null
    });
  });
  return {
    ok: true,
    brief: {
      updatedAt: new Date(updatedAt).toISOString(),
      expiresAt: new Date(expiresAt).toISOString(),
      theme,
      rationale: cleanLine(input.rationale, 180),
      concepts
    }
  };
}

function briefActive(brief, now = Date.now()) {
  if (!brief || !brief.theme) return false;
  const expires = parseTime(brief.expiresAt);
  return Number.isFinite(expires) && expires > now;
}

function briefSummary(brief, now = Date.now()) {
  if (!brief || !brief.theme) return { ...INACTIVE, concepts: [] };
  const concepts = Array.isArray(brief.concepts) ? brief.concepts : [];
  const queued = concepts.filter(row => row.status !== 'launched' && row.status !== 'staged');
  const launched = concepts.filter(row => row.status === 'launched');
  if (!briefActive(brief, now)) {
    return {
      ...INACTIVE,
      expired: true,
      theme: brief.theme,
      rationale: brief.rationale || null,
      expiresAt: brief.expiresAt || null,
      concepts: concepts.map(publicConcept)
    };
  }
  return {
    active: true,
    expired: false,
    note: null,
    theme: brief.theme,
    rationale: brief.rationale || null,
    expiresAt: brief.expiresAt,
    queued: queued.length,
    launched: launched.length,
    concepts: concepts.map(publicConcept)
  };
}

function publicConcept(row) {
  return {
    id: row.id,
    name: row.name,
    symbol: row.symbol,
    status: row.status === 'launched' ? 'launched' : (row.status === 'staged' ? 'staged' : 'queued'),
    mint: row.mint || null,
    imagePath: row.imagePath || null,
    imageUrl: row.imageUrl || null,
    twitter: row.twitter || '',
    telegram: row.telegram || '',
    website: row.website || ''
  };
}

function identityKey(kind, value) {
  const text = String(value || '');
  if (kind === 'symbol') return text.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (kind === 'slug') return text.toLowerCase().replace(/[^a-z0-9]/g, '');
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

function conceptKeys(row) {
  return {
    symbol: identityKey('symbol', row && row.symbol),
    name: identityKey('name', row && row.name),
    slug: identityKey('slug', row && (row.slug || row.id || row.symbol))
  };
}

function conceptMarkedLaunched(row) {
  if (!row) return false;
  return row.status === 'launched' || row.used === true || Boolean(row.launchedAt);
}

function matchesUsed(row, used = {}) {
  if (conceptMarkedLaunched(row)) return true;
  const keys = conceptKeys(row);
  if (keys.symbol && used.symbols && used.symbols.has(keys.symbol)) return true;
  if (keys.name && used.names && used.names.has(keys.name)) return true;
  if (keys.slug && used.slugs && used.slugs.has(keys.slug)) return true;
  return false;
}

function nextQueuedConcept(brief, { symbols = new Set(), names = new Set(), slugs = new Set() } = {}) {
  const rows = brief && Array.isArray(brief.concepts) ? brief.concepts : [];
  const used = { symbols, names, slugs };
  for (const row of rows) {
    if (!row || row.status === 'staged') continue;
    if (matchesUsed(row, used)) continue;
    return row;
  }
  return null;
}

function markConceptStaged(brief, id, at) {
  const key = String(id || '');
  const concepts = (brief.concepts || []).map((row) => {
    if (row.id !== key && row.symbol !== key) return row;
    return { ...row, status: 'staged', stagedAt: new Date(at).toISOString() };
  });
  return { ...brief, concepts };
}

function markConceptLaunched(brief, id, { mint, at }) {
  const key = String(id || '');
  const concepts = (brief.concepts || []).map((row) => {
    if (row.id !== key && row.symbol !== key) return row;
    return {
      ...row,
      status: 'launched',
      launchedAt: new Date(at).toISOString(),
      mint: mint || null
    };
  });
  return { ...brief, concepts };
}

function readBrief(file) {
  try {
    if (!file || !fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    return null;
  }
}

function writeBrief(file, brief) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(brief, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

function clearBrief(file) {
  try {
    if (file && fs.existsSync(file)) fs.unlinkSync(file);
  } catch (err) { /* already gone */ }
}

module.exports = {
  MAX_CONCEPTS,
  DEFAULT_TTL_MS,
  DEFAULT_FILE,
  INACTIVE,
  normalizeBrief,
  briefActive,
  briefSummary,
  identityKey,
  conceptKeys,
  matchesUsed,
  nextQueuedConcept,
  markConceptStaged,
  markConceptLaunched,
  readBrief,
  writeBrief,
  clearBrief
};
