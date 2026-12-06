const DEFAULT_HOSTS = [
  'https://frontend-api-v3.pump.fun',
  'https://frontend-api-v2.pump.fun',
  'https://frontend-api.pump.fun'
];

const BROWSER_HEADERS = {
  accept: 'application/json',
  origin: 'https://pump.fun',
  referer: 'https://pump.fun/',
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
};

function pumpApiBase() {
  const raw = String(process.env.PUMP_API_BASE || '').trim().replace(/\/+$/, '');
  if (!raw) return DEFAULT_HOSTS[0];
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return DEFAULT_HOSTS[0];
    return `${url.protocol}//${url.host}`;
  } catch (err) {
    return DEFAULT_HOSTS[0];
  }
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch (err) {
    return String(url || '');
  }
}

function isPumpFrontendUrl(value) {
  const host = hostOf(value);
  return /^frontend-api(-v\d+)?\.pump\.fun$/i.test(host);
}

function hostList() {
  const preferred = pumpApiBase();
  return [preferred, ...DEFAULT_HOSTS.filter(host => host !== preferred)];
}

function pumpUrl(path) {
  const suffix = String(path || '').startsWith('/') ? String(path) : `/${path || ''}`;
  return `${pumpApiBase()}${suffix}`;
}

function urlsFor(input) {
  const value = String(input || '');
  if (/^https?:\/\//i.test(value)) {
    if (!isPumpFrontendUrl(value)) return [value];
    const url = new URL(value);
    return hostList().map(base => `${base}${url.pathname}${url.search}`);
  }
  const path = value.startsWith('/') ? value : `/${value}`;
  return hostList().map(base => `${base}${path}`);
}

const NEWEST_COINS_PATH = '/coins/search-unrestricted?offset=0&limit=40&sort=created_timestamp&order=DESC&includeNsfw=false&program=pump';
const LEGACY_NEWEST_COINS_PATH = '/coins?offset=0&limit=40&sort=created_timestamp&order=DESC&includeNsfw=false';

const RETIRED_ROUTES = new Set([
  '/coins',
  '/coins/:mint',
  '/coins/search',
  '/coins/search-unrestricted',
  '/coins/latest',
  '/coins/user-created-coins/:creator',
  '/coins-v2/:mint',
  '/coins/v2/:mint',
  '/coins-v2/user-created-coins/:creator'
]);

const goneNotices = new Set();

function resetPumpNotices() {
  goneNotices.clear();
}

function noticeKey(path) {
  let pathname = String(path || '').split('?')[0];
  try {
    if (/^https?:\/\//i.test(String(path))) pathname = new URL(path).pathname;
  } catch (err) { /* a relative path is already the key */ }
  if (!pathname.startsWith('/')) pathname = `/${pathname}`;
  const parts = pathname.split('/').filter(Boolean);
  if (parts[0] === 'coins-v2' && parts[1] === 'user-created-coins') return '/coins-v2/user-created-coins/:creator';
  if (parts[0] === 'coins' && parts[1] === 'user-created-coins') return '/coins/user-created-coins/:creator';
  if (parts[0] === 'coins' && parts[1] === 'v2' && parts[2]) return '/coins/v2/:mint';
  if (parts[0] === 'coins-v2' && parts[1]) return '/coins-v2/:mint';
  if (parts[0] === 'coins' && parts.length === 1) return '/coins';
  if (parts[0] === 'coins' && (parts[1] === 'search-unrestricted' || parts[1] === 'search' || parts[1] === 'latest')) {
    return `/coins/${parts[1]}`;
  }
  if (parts[0] === 'coins' && parts.length === 2) return '/coins/:mint';
  return pathname;
}

function noteGoneEndpoint(path, err) {
  if (Number(err && err.status) !== 404) return;
  const key = noticeKey(path);
  if (!RETIRED_ROUTES.has(key) || goneNotices.has(key)) return;
  goneNotices.add(key);
  const host = (err && err.host) || hostOf(pumpUrl(path));
  console.warn(`[pump] ${host} ${key} is gone (HTTP 404); using fallback`);
}

function fallbackStatus(status) {
  return status === 403 || status >= 500;
}

function hasCoinList(body) {
  return Array.isArray(body) || Boolean(body && Array.isArray(body.coins));
}

function coinFromBody(body, mint) {
  if (Array.isArray(body)) return body.find(row => row && row.mint === mint) || null;
  if (body && Array.isArray(body.coins)) return body.coins.find(row => row && row.mint === mint) || null;
  if (!body || typeof body !== 'object') return null;
  if (body.mint && mint && body.mint !== mint) return null;
  if (body.mint || body.name || body.symbol || body.creator || body.created_timestamp != null) return body;
  return null;
}

async function fetchPumpJson(input, options = {}) {
  const fetchImpl = options.fetch || global.fetch;
  const urls = urlsFor(input);
  const failures = [];
  for (let index = 0; index < urls.length; index += 1) {
    const url = urls[index];
    const host = hostOf(url);
    const last = index === urls.length - 1;
    let response;
    try {
      response = await fetchImpl(url, { headers: { ...BROWSER_HEADERS, ...(options.headers || {}) } });
    } catch (err) {
      const error = new Error(`${err.message} from ${host}`);
      error.host = host;
      failures.push(error);
      if (last || urls.length === 1) break;
      continue;
    }
    if (response.ok) return response.json();
    const error = new Error(`HTTP ${response.status} from ${host}`);
    error.status = response.status;
    error.host = host;
    if (!fallbackStatus(response.status) || last || urls.length === 1) {
      if (failures.length) error.message = [...failures.map(item => item.message), error.message].join('; ');
      throw error;
    }
    failures.push(error);
  }
  const error = new Error(failures.map(item => item.message).join('; ') || 'Pump API request failed');
  error.host = failures.length ? failures[failures.length - 1].host : hostOf(urls[0]);
  throw error;
}

function isRoutineNotFound(err) {
  return Number(err && err.status) === 404;
}

function warnPumpFailure(path, err, logged) {
  if (isRoutineNotFound(err) || (err && err.soft === true)) return;
  const host = err.host || hostOf(pumpUrl(path));
  const endpoint = String(path).split('?')[0];
  const line = `[pump] ${host} ${endpoint}: ${err.message}`;
  if (logged.has(line)) return;
  logged.add(line);
  console.warn(line);
}

async function fetchPumpPaths(paths, options) {
  const failures = [];
  const logged = new Set();
  for (const path of paths) {
    try {
      const body = await fetchPumpJson(path, options);
      failures.forEach(item => warnPumpFailure(item.path, item.err, logged));
      return body;
    } catch (err) {
      noteGoneEndpoint(path, err);
      failures.push({ path, err });
    }
  }
  failures.forEach(item => warnPumpFailure(item.path, item.err, logged));
  const errors = failures.map(item => item.err);
  const error = new Error(errors.map(err => err.message).join('; ') || 'Pump request failed');
  error.host = errors.length ? errors[errors.length - 1].host : null;
  error.status = errors.length ? errors[errors.length - 1].status : null;
  throw error;
}

async function fetchListed(paths, options, pick) {
  const failures = [];
  const logged = new Set();
  for (const path of paths) {
    try {
      const body = await fetchPumpJson(path, options);
      const picked = pick(body);
      if (picked) {
        failures.forEach(item => warnPumpFailure(item.path, item.err, logged));
        return picked;
      }
      const miss = new Error(`unexpected pump payload from ${hostOf(pumpUrl(path))}`);
      miss.soft = true;
      miss.host = hostOf(pumpUrl(path));
      failures.push({ path, err: miss });
    } catch (err) {
      noteGoneEndpoint(path, err);
      failures.push({ path, err });
    }
  }
  failures.forEach(item => warnPumpFailure(item.path, item.err, logged));
  const errors = failures.map(item => item.err);
  const error = new Error(errors.map(err => err.message).join('; ') || 'Pump request failed');
  error.host = errors.length ? errors[errors.length - 1].host : null;
  error.status = errors.reduce((status, err) => (err && err.status ? err.status : status), null);
  throw error;
}

function fetchPumpCoin(mint, options) {
  const id = encodeURIComponent(mint);
  return fetchListed([
    `/coins/search-unrestricted?searchTerm=${id}&offset=0&limit=10&includeNsfw=true`,
    `/coins/${id}`,
    `/coins/${id}?sync=true`,
    `/coins-v2/${id}`,
    `/coins/v2/${id}`
  ], options, body => coinFromBody(body, mint));
}

function fetchCreatedCoins(creator, offset = 0, options) {
  const id = encodeURIComponent(creator);
  const query = `offset=${offset}&limit=50&includeNsfw=false`;
  return fetchListed([
    `/coins/search-unrestricted?creator=${id}&${query}&sort=created_timestamp&order=DESC&program=pump`,
    `/coins-v2/user-created-coins/${id}?${query}`,
    `/coins/user-created-coins/${id}?${query}`
  ], options, body => (hasCoinList(body) ? body : null));
}

function fetchNewestCoins(options) {
  return fetchListed([
    NEWEST_COINS_PATH,
    LEGACY_NEWEST_COINS_PATH
  ], options, body => (hasCoinList(body) ? body : null));
}

module.exports = {
  BROWSER_HEADERS,
  NEWEST_COINS_PATH,
  LEGACY_NEWEST_COINS_PATH,
  pumpApiBase,
  pumpUrl,
  isPumpFrontendUrl,
  fetchPumpJson,
  fetchPumpPaths,
  fetchPumpCoin,
  fetchCreatedCoins,
  fetchNewestCoins,
  resetPumpNotices,
  hostOf
};
