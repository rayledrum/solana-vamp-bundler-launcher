const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { buildOriginalMetadata } = require('../src/autoLauncher');
const { createAutoLauncher } = require('../src/autoLauncher');
const {
  safePreviewImage,
  buildSocialsPreview,
  sendSocialsJson,
  sendSocialsPage
} = require('../src/socialsPreview');

function assertNoActiveHtml(html) {
  assert.equal(/<script/i.test(html), false);
  assert.equal(/javascript:/i.test(html), false);
  assert.equal(/onerror\s*=/i.test(html), false);
  assert.equal(/onload\s*=/i.test(html), false);
  assert.equal(/twitter\.com|t\.me|api\.telegram|intent\/tweet/i.test(html), false);
}

describe('sim socials preview', () => {
  test('meta originals and selective vamps get a landing page, a short X post, and a Telegram draft', () => {
    const original = buildOriginalMetadata({ theme: 'cat', momentum: 6 });
    const meta = buildSocialsPreview({
      ...original,
      mint: 'MetaMint11111111111111111111111111111111'
    });
    assert.equal(meta.simOnly, true);
    assert.equal(meta.source, 'meta');
    assert.match(meta.landing.html, /SIM PREVIEW/);
    assert.match(meta.landing.html, /\$CAT/);
    assert.match(meta.landing.html, /Original Cat coin/);
    assert.match(meta.landing.html, /value="MetaMint11111111111111111111111111111111"/);
    assert.match(meta.x.text, /cat meta/);
    assert.ok(meta.x.chars <= 280);
    assert.equal(meta.x.chars, meta.x.text.length);
    assert.equal(meta.telegram.handle, '@cat_sim');
    assert.match(meta.telegram.name, /CAT/);
    assert.match(meta.telegram.description, /Simulation only/);
    assert.match(meta.telegram.welcome, /SIM preview/);
    assert.match(meta.telegram.welcome, /MetaMint/);
    assert.match(meta.image, /^data:image\/svg\+xml,/);
    assertNoActiveHtml(meta.landing.html);

    const vamp = buildSocialsPreview({
      name: 'Good Coin',
      symbol: 'GOOD',
      description: 'Clean chart and a new ticker.',
      source: 'vamp',
      theme: null,
      mint: 'VampMint11111111111111111111111111111111',
      image: { kind: 'https', url: 'https://cdn.example/logo.png' }
    });
    assert.equal(vamp.source, 'vamp');
    assert.match(vamp.landing.html, /SIM PREVIEW/);
    assert.match(vamp.landing.html, /\$GOOD/);
    assert.match(vamp.landing.html, /Good Coin/);
    assert.match(vamp.landing.html, /https:\/\/cdn\.example\/logo\.png/);
    assert.match(vamp.x.text, /Selective vamp/);
    assert.ok(vamp.x.chars <= 280);
    assert.equal(vamp.telegram.handle, '@good_sim');
    assert.ok(vamp.telegram.name);
    assert.ok(vamp.telegram.description);
    assert.match(vamp.telegram.welcome, /SIM preview/);
    assertNoActiveHtml(vamp.landing.html);
  });

  test('unsafe markup and urls are escaped or dropped from the landing page', () => {
    assert.equal(safePreviewImage('javascript:alert(1)'), null);
    assert.equal(safePreviewImage('data:text/html,<script>alert(1)</script>'), null);
    assert.equal(safePreviewImage('data:image/svg+xml,' + encodeURIComponent('<svg onload="alert(1)"></svg>')), null);
    assert.equal(safePreviewImage('http://cdn.example/logo.png'), null);
    assert.equal(safePreviewImage('https://user:pass@cdn.example/logo.png'), null);

    const preview = buildSocialsPreview({
      name: '</title><script>alert(1)</script>',
      symbol: 'BAD"><img',
      description: '<img src=x onerror=alert(1)>',
      theme: 'cat"><script>',
      source: 'meta',
      mint: 'Mint111',
      image: 'javascript:alert(1)'
    });
    const html = preview.landing.html;
    assert.equal(/<script/i.test(html), false);
    assert.equal(/javascript:/i.test(html), false);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.equal(/<img/i.test(html), false);
    assert.match(html, /BAD&quot;&gt;&lt;img/);
    assert.equal(preview.image, null);
    assert.equal(html.includes('src="javascript:'), false);
    assert.ok(preview.x.chars <= 280);
    assert.match(preview.telegram.welcome, /SIM preview/);
  });

  test('a sim auto-launch stores a socials summary and the preview routes 404 an unknown mint', async () => {
    const bot = createAutoLauncher({
      isSimulation: () => true,
      now: () => Date.parse('2026-06-01T12:00:00.000Z'),
      metaBriefFile: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'socials-brief-')), 'meta-brief.json'),
      loadMeta: async () => ({ windows: { '1h': [{ theme: 'cat', momentum: 8, count: 2 }] } }),
      launchSim: async (spec) => ({
        success: true,
        simulation: true,
        launched: true,
        mint: 'MintSocial111',
        symbol: spec.symbol,
        name: spec.name,
        source: spec.source,
        theme: spec.theme,
        exitLadderArmed: true
      })
    });
    bot.updateConfig({ source: 'meta', minMetaScore: 3, cooldownMinutes: 1, subWalletCount: 0 });
    const launched = await bot.runOnce({ manual: true });
    assert.equal(launched.launched, true);
    const row = bot.snapshot().launches[0];
    assert.equal(row.socialsPreview.simOnly, true);
    assert.equal(row.socialsPreview.hasLanding, true);
    assert.ok(row.socialsPreview.xChars <= 280);
    assert.equal(row.socialsPreview.telegramHandle, '@cat_sim');
    assert.equal(JSON.stringify(row.socialsPreview).includes('<html'), false);

    const full = bot.socialsPreview('MintSocial111');
    assert.match(full.landing.html, /SIM PREVIEW/);
    assert.match(full.x.text, /\$CAT/);
    assert.equal(full.posted, undefined);
    assert.equal(bot.socialsPreview('NotALaunch'), null);

    const app = express();
    app.get('/api/auto-launch/socials/:mint/page', (req, res) => sendSocialsPage(res, bot, req.params.mint));
    app.get('/api/auto-launch/socials/:mint', (req, res) => sendSocialsJson(res, bot, req.params.mint));
    const server = await new Promise(resolve => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    try {
      const port = server.address().port;
      const found = await fetch(`http://127.0.0.1:${port}/api/auto-launch/socials/MintSocial111`);
      assert.equal(found.status, 200);
      const body = await found.json();
      assert.equal(body.success, true);
      assert.equal(body.simulation, true);
      assert.equal(body.posted, false);
      assert.match(body.socialsPreview.landing.html, /SIM PREVIEW/);
      assert.ok(body.socialsPreview.x.chars <= 280);
      assert.equal(body.socialsPreview.telegram.handle, '@cat_sim');

      const missing = await fetch(`http://127.0.0.1:${port}/api/auto-launch/socials/NotALaunch`);
      assert.equal(missing.status, 404);

      const page = await fetch(`http://127.0.0.1:${port}/api/auto-launch/socials/MintSocial111/page`);
      assert.equal(page.status, 200);
      assert.match(page.headers.get('content-type'), /text\/html/);
      assert.match(page.headers.get('content-security-policy'), /script-src 'none'/);
      const html = await page.text();
      assert.match(html, /SIM PREVIEW/);
      assert.equal(/<script/i.test(html), false);

      const missingPage = await fetch(`http://127.0.0.1:${port}/api/auto-launch/socials/NotALaunch/page`);
      assert.equal(missingPage.status, 404);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  test('the desk serves the preview routes and the Socials button', () => {
    const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
    assert.match(server, /\/api\/auto-launch\/socials\/:mint\/page/);
    assert.match(server, /\/api\/auto-launch\/socials\/:mint'/);
    assert.match(html, /id="autoLaunchSocialsModal"/);
    assert.match(html, /id="autoLaunchPreviewFrame"/);
    assert.match(app, /function openAutoLaunchSocials/);
    assert.match(app, /Socials/);
  });
});
