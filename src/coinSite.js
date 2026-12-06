const { optionalSocialUrl } = require('./launchMetadata');

const DEFAULT_REPO = 'rayledrum/coins';
const DEFAULT_BASE_URL = 'https://rayledrum.github.io/coins';

function redact(text, secrets) {
  let out = String(text == null ? '' : text);
  const list = (secrets || []).filter(secret => typeof secret === 'string' && secret.length >= 4);
  list.sort((a, b) => b.length - a.length);
  for (const secret of list) out = out.split(secret).join('[redacted]');
  return out;
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function coinSlug(mint) {
  return String(mint || '').replace(/[^1-9A-HJ-NP-Za-km-z]/g, '').slice(0, 44);
}

function parseRepo(value) {
  const raw = String(value || DEFAULT_REPO).trim();
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(raw);
  if (!match) return null;
  return { owner: match[1], repo: match[2], full: `${match[1]}/${match[2]}` };
}

function projectBase(owner, repo, configured) {
  const custom = String(configured || '').trim().replace(/\/$/, '');
  if (custom) {
    try {
      const url = new URL(custom);
      if (url.protocol === 'https:') return url.href.replace(/\/$/, '');
    } catch (err) { /* fall through to the GitHub Pages default */ }
  }
  if (`${owner}/${repo}` === DEFAULT_REPO) return DEFAULT_BASE_URL;
  return `https://${owner}.github.io/${repo}`;
}

function logoAssetName(fileName) {
  const raw = String(fileName || '').toLowerCase();
  if (raw.endsWith('.jpg') || raw.endsWith('.jpeg')) return 'logo.jpg';
  if (raw.endsWith('.gif')) return 'logo.gif';
  if (raw.endsWith('.webp')) return 'logo.webp';
  return 'logo.png';
}

function imageSrc(image) {
  if (!image) return '';
  if (typeof image === 'string') {
    if (image.startsWith('https://') || image.startsWith('data:image/')) return image;
    return '';
  }
  if (typeof image.url === 'string' && image.url.startsWith('https://')) return image.url;
  if (typeof image.dataUri === 'string' && image.dataUri.startsWith('data:image/')) return image.dataUri;
  return '';
}

function renderCoinPage(input = {}) {
  const name = String(input.name || 'Coin').replace(/\s+/g, ' ').trim().slice(0, 64) || 'Coin';
  const symbol = String(input.symbol || 'COIN').replace(/\s+/g, '').slice(0, 12) || 'COIN';
  const mint = String(input.mint || '').replace(/\s+/g, '').slice(0, 64);
  const slug = coinSlug(mint);
  const description = String(input.description || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  const twitter = optionalSocialUrl('twitter', input.twitter || input.xUrl || '');
  const useFile = input.preview !== true && input.image && (input.image.buffer || input.image.file === true);
  const src = useFile
    ? logoAssetName(input.imageFileName || (input.image && input.image.fileName))
    : imageSrc(input.image);
  const pump = mint ? `https://pump.fun/coin/${mint}` : '';
  const dex = mint ? `https://dexscreener.com/solana/${mint}` : '';
  const img = src ? `<img class="logo" alt="" src="${escapeHtml(src)}">` : '';
  const xLine = twitter
    ? `<p><a href="${escapeHtml(twitter)}">X</a></p>`
    : '<p>X: not set</p>';
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(`${name} ($${symbol})`)}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #080b12; color: #cfd8dc; font-family: "Segoe UI", sans-serif; }
  main { max-width: 560px; margin: 0 auto; padding: 28px 20px 48px; }
  .badge { display: inline-block; margin: 0 0 16px; padding: 3px 8px; border-radius: 999px; border: 1px solid rgba(0,212,255,0.45); color: #00d4ff; font-size: 11px; font-weight: 800; letter-spacing: 0.08em; }
  .logo { width: 96px; height: 96px; border-radius: 18px; object-fit: cover; background: #111827; }
  h1 { margin: 14px 0 0; font-size: 32px; }
  .sym { margin: 4px 0 0; color: #00c48c; font-weight: 800; }
  a { color: #00d4ff; }
  input, button { font: inherit; }
  input { width: 100%; margin-top: 6px; padding: 10px 12px; border-radius: 8px; border: 1px solid #1a2338; background: #090d17; color: #cfd8dc; }
  button { margin-top: 8px; padding: 8px 12px; border-radius: 8px; border: 1px solid #1a2338; background: #111827; color: #cfd8dc; cursor: pointer; }
  .note { margin-top: 18px; color: #78909c; font-size: 13px; }
</style>
</head>
<body>
<main>
  <p class="badge">PUMP.FUN MEMECOIN</p>
  ${img}
  <h1>${escapeHtml(name)}</h1>
  <p class="sym">$${escapeHtml(symbol)}</p>
  <p>${escapeHtml(description)}</p>
  <label for="ca">Contract address</label>
  <input id="ca" readonly value="${escapeHtml(mint)}">
  <button type="button" onclick="navigator.clipboard.writeText(document.getElementById('ca').value)">Copy</button>
  <p><a href="${escapeHtml(pump)}">pump.fun</a></p>
  ${xLine}
  <p><a href="${escapeHtml(dex)}">DexScreener</a></p>
  <p class="note">This is a pump.fun memecoin page. It is not a promise of a team, a roadmap, or utility.</p>
</main>
</body>
</html>`;
  return { slug, html, mint, name, symbol };
}

function createGitHubPages(options = {}) {
  const token = String(options.token || '').trim();
  const parsed = parseRepo(options.repo || DEFAULT_REPO);
  const secrets = [token].filter(secret => secret.length >= 4);
  const base = parsed ? projectBase(parsed.owner, parsed.repo, options.baseUrl) : '';
  const fetchImpl = options.fetch;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const branch = 'main';

  function safeLog(line) {
    try { log(redact(line, secrets)); } catch (err) { /* logging must not throw */ }
  }

  async function request(urlPath, { method = 'GET', body } = {}) {
    if (!token) {
      const err = new Error('coin site token is not set');
      err.code = 'NO_TOKEN';
      throw err;
    }
    if (!parsed) throw new Error('coin site repo must look like owner/name');
    if (typeof fetchImpl !== 'function') throw new Error('coin site HTTP client is not configured');
    const url = urlPath.startsWith('https://')
      ? urlPath
      : `https://api.github.com/repos/${parsed.full}${urlPath}`;
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        redirect: 'manual',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'solana-vamp-bundler-launcher',
          ...(body ? { 'Content-Type': 'application/json' } : {})
        },
        body: body ? JSON.stringify(body) : undefined
      });
    } catch (err) {
      throw new Error(redact(err && err.message ? err.message : 'GitHub request failed', secrets));
    }
    if (response.status >= 300 && response.status < 400) {
      throw new Error(`GitHub redirect ${response.status} blocked`);
    }
    return response;
  }

  async function status() {
    const report = {
      provider: 'github-pages',
      repo: parsed ? parsed.full : null,
      baseUrl: base || null,
      tokenSet: Boolean(token),
      repoFound: false,
      pagesEnabled: false,
      tokenOk: false,
      note: 'token missing'
    };
    if (!token) return report;
    if (!parsed) {
      report.note = 'repo must look like owner/name';
      return report;
    }
    try {
      const repoRes = await request('');
      if (repoRes.status === 401 || repoRes.status === 403) {
        report.note = 'token rejected';
        return report;
      }
      if (repoRes.status === 404) {
        report.tokenOk = true;
        report.note = 'repo not found';
        return report;
      }
      if (repoRes.status !== 200) {
        report.note = `repo check failed (${repoRes.status})`;
        return report;
      }
      report.repoFound = true;
      report.tokenOk = true;
      const pages = await request('/pages');
      report.pagesEnabled = pages.status === 200;
      report.note = report.pagesEnabled
        ? 'repo found, Pages enabled, token ok'
        : 'repo found, Pages off, token ok';
      return report;
    } catch (err) {
      report.note = redact(err.message || 'setup check failed', secrets);
      return report;
    }
  }

  async function putContents(filePath, bytes, message) {
    const encoded = Buffer.from(bytes).toString('base64');
    const existing = await request(`/contents/${filePath}?ref=${encodeURIComponent(branch)}`);
    let sha = null;
    if (existing.status === 200) {
      const json = await existing.json();
      sha = json && json.sha ? json.sha : null;
    } else if (existing.status !== 404) {
      throw new Error(`GitHub read failed (${existing.status})`);
    }
    const body = { message, content: encoded, branch };
    if (sha) body.sha = sha;
    const saved = await request(`/contents/${filePath}`, { method: 'PUT', body });
    if (saved.status !== 200 && saved.status !== 201) {
      throw new Error(`GitHub write failed (${saved.status})`);
    }
    let commitSha = '';
    try {
      if (typeof saved.json === 'function') {
        const json = await saved.json();
        const value = json && json.commit && json.commit.sha;
        if (typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value)) commitSha = value.toLowerCase();
      }
    } catch (err) { /* a page publish still counts when the response has no commit sha */ }
    return { sha: commitSha, path: filePath };
  }

  async function publish(input) {
    if (options.live === false || (typeof options.isLive === 'function' && options.isLive() !== true)) {
      throw new Error('SIM does not publish a coin website');
    }
    const mint = input && input.mint;
    const slug = coinSlug(mint);
    if (!slug) throw new Error('coin website needs a mint');
    const logoFile = logoAssetName(input.image && input.image.fileName);
    let imageOk = false;
    let logoSha = '';
    if (input.image && input.image.buffer) {
      try {
        const saved = await putContents(`${slug}/${logoFile}`, input.image.buffer, `Add ${input.symbol || 'coin'} image`);
        imageOk = true;
        logoSha = saved && saved.sha ? saved.sha : '';
      } catch (err) {
        safeLog(`coin image skipped: ${err.message}`);
      }
    }
    const page = renderCoinPage({
      name: input.name,
      symbol: input.symbol,
      description: input.description,
      mint,
      twitter: input.twitter,
      preview: false,
      imageFileName: imageOk ? logoFile : '',
      image: imageOk ? { file: true, fileName: logoFile } : null
    });
    await putContents(`${slug}/index.html`, Buffer.from(page.html, 'utf8'), `Add ${input.symbol || 'coin'} page`);
    const url = `${base}/${slug}/`;
    let metadataUri = null;
    let metadataSha = null;
    // The logo commit SHA cannot be embedded in a file inside that same commit.
    // metadata.json is the next commit and points its image field at the logo SHA.
    if (imageOk && logoSha && parsed && typeof input.buildMetadata === 'function') {
      try {
        const imageUrl = `https://raw.githubusercontent.com/${parsed.full}/${logoSha}/${slug}/${logoFile}`;
        const doc = input.buildMetadata(imageUrl, url);
        if (!doc || typeof doc !== 'object') throw new Error('metadata document was empty');
        const saved = await putContents(
          `${slug}/metadata.json`,
          Buffer.from(JSON.stringify(doc)),
          `Add ${input.symbol || 'coin'} metadata`
        );
        if (saved && saved.sha) {
          metadataSha = saved.sha;
          metadataUri = `https://raw.githubusercontent.com/${parsed.full}/${saved.sha}/${slug}/metadata.json`;
        }
      } catch (err) {
        safeLog(`coin metadata skipped: ${err.message}`);
      }
    }
    // The Contents API commit is the publish. GitHub Pages takes about
    // 30-60s to serve the new path. Do not GET the Pages URL or poll builds.
    // raw.githubusercontent.com pinned to the commit SHA serves immediately.
    safeLog(`coin website committed ${url}. Pages can take about a minute to show it; the launch does not wait.`);
    return {
      url,
      slug,
      provider: 'github-pages',
      committed: true,
      metadataUri,
      metadataSha,
      logoSha: logoSha || null
    };
  }

  return {
    id: 'github-pages',
    status,
    publish,
    putFile: putContents,
    repoFull() { return parsed ? parsed.full : null; },
    tokenSet() { return Boolean(token); },
    pageUrl(slug) { return `${base}/${coinSlug(slug)}/`; }
  };
}

function createCoinSite(options = {}) {
  const provider = options.provider || createGitHubPages(options);
  const pages = new Map();
  return {
    provider: provider.id || 'github-pages',
    render: renderCoinPage,
    rememberSim(slug, html) {
      const key = coinSlug(slug);
      if (!key || typeof html !== 'string') return;
      pages.set(key, html);
    },
    readSim(slug) {
      return pages.get(coinSlug(slug)) || null;
    },
    status() { return provider.status(); },
    publish(input) { return provider.publish(input); },
    writeFile(filePath, bytes, message) {
      if (typeof provider.putFile !== 'function') throw new Error('metadata file storage is not configured');
      return provider.putFile(filePath, bytes, message);
    },
    repo() {
      return typeof provider.repoFull === 'function' ? provider.repoFull() : null;
    },
    tokenSet() {
      return typeof provider.tokenSet === 'function' && provider.tokenSet() === true;
    },
    pageUrl(slug) { return provider.pageUrl(slug); }
  };
}

module.exports = {
  DEFAULT_REPO,
  DEFAULT_BASE_URL,
  redact,
  coinSlug,
  parseRepo,
  renderCoinPage,
  createGitHubPages,
  createCoinSite
};
