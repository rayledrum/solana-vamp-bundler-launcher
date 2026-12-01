const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { publicLaunchRow } = require('../src/socialsPreview');
const { createAutoLauncher } = require('../src/autoLauncher');

describe('auto-launch coin cards', () => {
  test('history rows keep name, symbol, mint, description, and a safe image', () => {
    const svg = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    const full = publicLaunchRow({
      at: Date.parse('2026-06-01T12:00:00.000Z'),
      mint: 'Mint111111111111111111111111111111111111',
      name: 'Cat',
      symbol: 'CAT',
      description: 'Original cat lore',
      image: svg,
      source: 'meta',
      exitLadderArmed: true,
      simulation: true,
      socialsPreview: {
        x: { text: '$CAT', chars: 4 },
        telegram: { name: 'CAT', handle: '@cat_sim' },
        image: svg,
        description: 'Original cat lore'
      }
    });
    assert.equal(full.name, 'Cat');
    assert.equal(full.symbol, 'CAT');
    assert.equal(full.mint, 'Mint111111111111111111111111111111111111');
    assert.equal(full.description, 'Original cat lore');
    assert.match(full.image, /^data:image\/svg\+xml/);
    assert.equal(full.imageDataUrl, full.image);
    assert.equal(full.imageUrl, null);

    const remote = publicLaunchRow({
      at: 1,
      mint: 'Mint2',
      name: 'Good',
      symbol: 'GOOD',
      description: 'Vamp lore',
      image: 'https://cdn.example/logo.png',
      source: 'vamp',
      socialsPreview: { x: { text: 'x', chars: 1 }, telegram: { name: 'n', handle: '@h' } }
    });
    assert.equal(remote.imageUrl, 'https://cdn.example/logo.png');
    assert.equal(remote.imageDataUrl, null);

    const unsafe = publicLaunchRow({
      at: 1,
      mint: 'Mint3',
      name: 'Bad',
      symbol: 'BAD',
      description: 'kept',
      image: 'javascript:alert(1)',
      socialsPreview: { x: { text: 'x', chars: 1 }, telegram: { name: 'n', handle: '@h' } }
    });
    assert.equal(unsafe.image, null);
    assert.equal(unsafe.imageUrl, null);
    assert.equal(unsafe.description, 'kept');

    const older = publicLaunchRow({ at: 1, mint: 'OldMint', name: 'Old', symbol: 'OLD', source: 'meta' });
    assert.equal(older.mint, 'OldMint');
    assert.equal(older.name, 'Old');
    assert.equal(older.symbol, 'OLD');
    assert.equal(typeof older.description, 'string');
  });

  test('a sim auto-launch status row carries the launched metadata', async () => {
    const bot = createAutoLauncher({
      isSimulation: () => true,
      now: () => Date.parse('2026-06-01T12:00:00.000Z'),
      metaBriefFile: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'card-brief-')), 'meta-brief.json'),
      loadMeta: async () => ({ windows: { '1h': [{ theme: 'cat', momentum: 6, count: 2 }] } }),
      launchSim: async (spec) => ({
        success: true,
        simulation: true,
        launched: true,
        mint: 'MintCard111',
        symbol: spec.symbol,
        name: spec.name,
        source: spec.source,
        theme: spec.theme,
        exitLadderArmed: true
      })
    });
    bot.updateConfig({ source: 'meta', minMetaScore: 3, cooldownMinutes: 1, subWalletCount: 0 });
    const result = await bot.runOnce({ manual: true });
    assert.equal(result.launched, true);
    const row = bot.snapshot().launches[0];
    assert.equal(row.mint, 'MintCard111');
    assert.equal(row.symbol, 'CAT');
    assert.ok(row.name);
    assert.match(row.description, /cat/i);
    assert.match(row.image, /^data:image\//);
    assert.equal(row.imageDataUrl, row.image);
  });

  test('the launch list renders a card with copy, lore, track, ladder, and socials', () => {
    const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'style.css'), 'utf8');
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    assert.match(html, /id="autoLaunchList"/);
    assert.match(css, /\.auto-launch-card/);
    assert.match(app, /function autoLaunchCard/);
    assert.match(app, /function safeLaunchImage/);
    assert.match(app, /Copy CA/);
    assert.match(app, /Copied/);
    assert.match(app, /navigator\.clipboard\.writeText/);
    assert.match(app, /stopPropagation/);
    assert.match(app, /trackAutoMint\(row\.mint\)/);
    assert.match(app, /openAutoLaunchSocials\(row\.mint\)/);
    assert.match(app, /exit ladder armed/);
    assert.match(app, /auto-launch-lore/);
    assert.match(app, /escapeHtml/);
    const card = app.slice(app.indexOf('function autoLaunchCard'), app.indexOf('function paintCollector'));
    assert.match(card, /textContent = row\.description/);
    assert.match(card, /textContent = row\.mint/);
  });
});
