const { escapeHtml } = require('../public/js/escapeHtml');

// Local sim drafts only. This module does not post, upload, or call out.

const PAGE_CSP = [
  "default-src 'none'",
  "script-src 'none'",
  "img-src https: data:",
  "style-src 'unsafe-inline'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'"
].join('; ');

const MAX_IMAGE_CHARS = 80000;

function plain(value) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/\r/g, '');
}

function clip(value, max) {
  const text = plain(value).replace(/[ \t]+/g, ' ').trim();
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - 1)).trimEnd() + '…';
}

function rasterDataUrl(raw) {
  const match = /^data:image\/(png|jpeg|jpg|webp);base64,([a-z0-9+/=\s]+)$/i.exec(raw);
  if (!match || raw.length > 3_000_000) return null;
  let buffer;
  try { buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64'); } catch (err) { return null; }
  const ext = match[1].toLowerCase() === 'jpg' ? '.jpg' : `.${match[1].toLowerCase()}`;
  const png = ext === '.png' && buffer[0] === 0x89 && buffer[1] === 0x50;
  const jpg = (ext === '.jpg' || ext === '.jpeg') && buffer[0] === 0xff && buffer[1] === 0xd8;
  const webp = ext === '.webp' && buffer.slice(0, 4).toString('ascii') === 'RIFF';
  return png || jpg || webp ? raw : null;
}

function safePreviewImage(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  if (raw.length > MAX_IMAGE_CHARS) return rasterDataUrl(raw);
  if (/^javascript:/i.test(raw) || /^data:text\/html/i.test(raw)) return null;
  if (/^https:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      if (url.protocol !== 'https:') return null;
      if (url.username || url.password) return null;
      return url.href;
    } catch (err) {
      return null;
    }
  }
  const match = /^data:image\/([a-z0-9.+-]+)((?:;[a-z0-9.+-]+=[^;,]+)*)?(;base64)?,(.*)$/i.exec(raw);
  if (!match) return null;
  const subtype = match[1].toLowerCase();
  const isBase64 = Boolean(match[3]);
  const payload = match[4] || '';
  const allowed = new Set(['png', 'jpeg', 'jpg', 'gif', 'webp', 'svg+xml']);
  if (!allowed.has(subtype)) return null;
  if (subtype === 'svg+xml') {
    let decoded = payload;
    try {
      decoded = isBase64 ? Buffer.from(payload, 'base64').toString('utf8') : decodeURIComponent(payload);
    } catch (err) {
      return null;
    }
    if (/<script|javascript:|on[a-z]+\s*=|<foreignObject/i.test(decoded)) return null;
    return raw;
  }
  if (!isBase64 || !/^[a-z0-9+/=\s]+$/i.test(payload)) return null;
  return `data:image/${subtype};base64,${payload.replace(/\s+/g, '')}`;
}

function imageSource(image) {
  if (!image) return null;
  if (typeof image === 'string') return safePreviewImage(image);
  if (image.kind === 'https' || image.url) return safePreviewImage(image.url);
  if (image.kind === 'generated' || image.dataUri) return safePreviewImage(image.dataUri);
  return null;
}

function buildXPost({ symbol, mint, source, theme }) {
  const sym = String(symbol || 'COIN').replace(/\s+/g, '').slice(0, 12) || 'COIN';
  const tag = sym.replace(/[^A-Za-z0-9]/g, '') || 'Solana';
  const ca = `CA: ${String(mint || 'pending').replace(/\s+/g, '').slice(0, 64) || 'pending'}`;
  const tags = `#${tag} #Solana`;
  const themeWord = plain(theme).replace(/\s+/g, ' ').trim();
  let hook = source === 'vamp'
    ? 'Selective vamp. New ticker, cleaner launch.'
    : (themeWord ? `Fresh original on the ${themeWord} meta.` : 'Fresh original sim launch.');
  let text = '';
  do {
    text = hook
      ? `$${sym} is live.\n\n${hook}\n\n${ca}\n\n${tags}`
      : `$${sym} is live.\n\n${ca}\n\n${tags}`;
    if (text.length <= 280) break;
    hook = hook.slice(0, -1).trimEnd();
  } while (hook.length > 0);
  if (text.length > 280) text = text.slice(0, 280);
  return { text, chars: text.length };
}

function telegramHandle(symbol) {
  const slug = String(symbol || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20) || 'coin';
  const handle = `${slug}_sim`.slice(0, 32);
  return `@${handle.length >= 5 ? handle : 'coin_sim'}`;
}

function buildTelegram({ name, symbol, mint, source, theme }) {
  const title = clip(`${symbol} | ${name}`, 64);
  const handle = telegramHandle(symbol);
  const angle = source === 'vamp'
    ? 'Selective vamp preview.'
    : (theme ? `Original ${theme} meta preview.` : 'Original sim preview.');
  const description = clip(`${title}. ${angle} Simulation only. Nothing has been posted.`, 255);
  const welcome = [
    `Welcome to ${name} ($${symbol}).`,
    '',
    'This is a SIM preview. No group was created and nothing was posted.',
    '',
    `CA: ${mint || 'pending'}`
  ].join('\n');
  return {
    name: title,
    handle,
    description,
    welcome: clip(welcome, 700)
  };
}

function renderLandingPage(input) {
  const name = clip(input.name, 64) || 'Coin';
  const symbol = String(input.symbol || 'COIN').replace(/\s+/g, '').slice(0, 12) || 'COIN';
  const description = clip(input.description, 500) || `${name} sim preview.`;
  const mint = plain(input.mint).replace(/\s+/g, '').slice(0, 64);
  const theme = clip(input.theme, 40);
  const source = input.source === 'vamp' ? 'vamp' : (input.source === 'meta' ? 'meta' : 'sim');
  const image = imageSource(input.image);
  const safeName = escapeHtml(name);
  const safeSymbol = escapeHtml(symbol);
  const safeDescription = escapeHtml(description);
  const safeMint = escapeHtml(mint);
  const safeTheme = escapeHtml(theme);
  const safeImage = image ? escapeHtml(image) : '';
  const logo = safeImage
    ? `<img class="logo" alt="" src="${safeImage}">`
    : `<div class="logo placeholder">${safeSymbol.slice(0, 4)}</div>`;
  const themeLine = theme ? `<p class="theme">${source === 'vamp' ? 'Selective vamp' : 'Meta'} · ${safeTheme}</p>` : '';
  const title = `SIM PREVIEW · $${symbol}`;
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${PAGE_CSP}">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #080b12; color: #cfd8dc; font-family: "Segoe UI", sans-serif; }
  main { max-width: 560px; margin: 0 auto; padding: 28px 20px 40px; }
  .badge { display: inline-block; margin: 0 0 16px; padding: 3px 8px; border-radius: 999px; border: 1px solid rgba(0,212,255,0.45); color: #00d4ff; font-size: 11px; font-weight: 800; letter-spacing: 0.08em; }
  .logo { width: 84px; height: 84px; border-radius: 18px; object-fit: cover; background: #111827; border: 1px solid #1a2338; }
  .placeholder { display: flex; align-items: center; justify-content: center; font-weight: 800; color: #00d4ff; }
  h1 { margin: 14px 0 0; font-size: 32px; line-height: 1.1; }
  .sym { margin: 4px 0 0; color: #00c48c; font-size: 18px; font-weight: 800; }
  .theme { margin: 8px 0 0; color: #78909c; font-size: 13px; }
  .lore { margin: 16px 0; line-height: 1.5; font-size: 15px; }
  label { display: block; font-size: 11px; letter-spacing: 0.08em; color: #78909c; font-weight: 800; }
  input { width: 100%; margin-top: 6px; padding: 10px 12px; border-radius: 8px; border: 1px solid #1a2338; background: #090d17; color: #cfd8dc; font-family: ui-monospace, monospace; font-size: 12px; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
  .mock { padding: 8px 12px; border-radius: 8px; border: 1px solid #1a2338; background: #111827; color: #94a3b8; font-size: 13px; font-weight: 700; }
  .note { margin-top: 18px; color: #546e7a; font-size: 12px; }
</style>
</head>
<body>
<main>
  <p class="badge">SIM PREVIEW</p>
  ${logo}
  <h1>${safeName}</h1>
  <p class="sym">$${safeSymbol}</p>
  ${themeLine}
  <p class="lore">${safeDescription}</p>
  <label for="ca">Contract address</label>
  <input id="ca" readonly value="${safeMint}">
  <div class="actions">
    <span class="mock" title="Sim preview only. Nothing is posted.">Website</span>
    <span class="mock" title="Sim preview only. Nothing is posted.">X post</span>
    <span class="mock" title="Sim preview only. Nothing is posted.">Telegram</span>
  </div>
  <p class="note">Local simulation preview. No X, Telegram, or website account was contacted.</p>
</main>
</body>
</html>`;
  return {
    title,
    html,
    name,
    symbol,
    description,
    theme: theme || null,
    source,
    image,
    mint
  };
}

function buildSocialsPreview(input = {}) {
  const landing = renderLandingPage(input);
  const x = buildXPost({
    symbol: landing.symbol,
    mint: landing.mint,
    source: landing.source,
    theme: landing.theme
  });
  const telegram = buildTelegram({
    name: landing.name,
    symbol: landing.symbol,
    mint: landing.mint,
    source: landing.source,
    theme: landing.theme
  });
  return {
    simOnly: true,
    mint: landing.mint,
    name: landing.name,
    symbol: landing.symbol,
    description: landing.description,
    theme: landing.theme,
    source: landing.source,
    image: landing.image,
    x,
    telegram,
    landing: { title: landing.title, html: landing.html }
  };
}

function summarizeSocials(preview) {
  if (!preview || !preview.x || !preview.telegram) return null;
  return {
    simOnly: true,
    xChars: preview.x.chars,
    telegramName: preview.telegram.name,
    telegramHandle: preview.telegram.handle,
    hasLanding: true
  };
}

function storablePreview(preview) {
  if (!preview) return null;
  return {
    simOnly: true,
    mint: preview.mint,
    name: preview.name,
    symbol: preview.symbol,
    description: preview.description,
    theme: preview.theme,
    source: preview.source,
    image: preview.image,
    x: preview.x,
    telegram: preview.telegram
  };
}

function presentSocials(row) {
  if (!row || !row.mint) return null;
  const stored = row.socialsPreview;
  const base = stored && stored.x && stored.telegram ? stored : buildSocialsPreview(row);
  const landing = renderLandingPage({
    mint: row.mint,
    name: base.name || row.name,
    symbol: base.symbol || row.symbol,
    description: base.description || row.description || '',
    theme: base.theme || row.theme,
    source: base.source || row.source,
    image: base.image || row.image
  });
  return {
    simOnly: true,
    mint: row.mint,
    name: landing.name,
    symbol: landing.symbol,
    description: landing.description,
    theme: landing.theme,
    source: landing.source,
    image: landing.image,
    x: base.x,
    telegram: base.telegram,
    landing: { title: landing.title, html: landing.html }
  };
}

function imageValue(image) {
  if (!image) return null;
  if (typeof image === 'string') return safePreviewImage(image);
  if (typeof image === 'object') return safePreviewImage(image.dataUri || image.url || '');
  return null;
}

function publicLaunchRow(row) {
  const sourceRow = row || {};
  const live = sourceRow.simulation === false;
  const preview = live
    ? null
    : (sourceRow.socialsPreview && sourceRow.socialsPreview.x
      ? sourceRow.socialsPreview
      : buildSocialsPreview(sourceRow));
  const image = imageValue(sourceRow.image) || imageValue(preview && preview.image);
  const description = String(sourceRow.description || (preview && preview.description) || '').slice(0, 180);
  return {
    at: sourceRow.at,
    mint: sourceRow.mint,
    source: sourceRow.source || null,
    sourceMint: sourceRow.sourceMint || null,
    theme: sourceRow.theme || null,
    symbol: sourceRow.symbol || (preview && preview.symbol) || null,
    name: sourceRow.name || (preview && preview.name) || null,
    description,
    image: image && image.length > 60000 ? null : image,
    imageDataUrl: image && image.startsWith('data:image/') && image.length <= 60000 ? image : null,
    imageUrl: image && image.startsWith('https://') ? image : null,
    imageFile: /^[A-Za-z0-9._-]{1,80}$/.test(String(sourceRow.imageFile || '')) ? sourceRow.imageFile : null,
    exitLadderArmed: sourceRow.exitLadderArmed === true,
    exitNote: sourceRow.exitNote || null,
    solSpent: Number.isFinite(Number(sourceRow.solSpent)) ? Number(sourceRow.solSpent) : null,
    simulation: sourceRow.simulation !== false,
    launchMode: sourceRow.launchMode || null,
    socialsPreview: summarizeSocials(preview)
  };
}

function sendSocialsJson(res, launcher, mint) {
  const preview = launcher && typeof launcher.socialsPreview === 'function'
    ? launcher.socialsPreview(mint)
    : null;
  if (!preview) {
    res.status(404).json({ error: 'No sim auto-launch socials for that mint' });
    return;
  }
  res.json({ success: true, simulation: true, posted: false, mint: preview.mint, socialsPreview: preview });
}

function sendSocialsPage(res, launcher, mint) {
  const preview = launcher && typeof launcher.socialsPreview === 'function'
    ? launcher.socialsPreview(mint)
    : null;
  if (!preview || !preview.landing || !preview.landing.html) {
    res.status(404).json({ error: 'No sim auto-launch socials for that mint' });
    return;
  }
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.set('Content-Security-Policy', PAGE_CSP);
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('Cache-Control', 'no-store');
  res.send(preview.landing.html);
}

module.exports = {
  PAGE_CSP,
  escapeHtml,
  safePreviewImage,
  buildSocialsPreview,
  summarizeSocials,
  storablePreview,
  presentSocials,
  publicLaunchRow,
  renderLandingPage,
  sendSocialsJson,
  sendSocialsPage
};
