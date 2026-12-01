const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { createAuthMiddleware } = require('../src/auth');
const { createAutoLauncher, attachLaunchpadRoutes } = require('../src/autoLauncher');
const { normalizeBrief, MAX_CONCEPTS, readBrief } = require('../src/research/metaBrief');

const T0 = Date.parse('2026-06-01T12:00:00.000Z');

function png() {
  const buffer = Buffer.alloc(16, 0);
  buffer[0] = 0x89;
  buffer[1] = 0x50;
  buffer[2] = 0x4e;
  buffer[3] = 0x47;
  buffer[4] = 0x0d;
  buffer[5] = 0x0a;
  buffer[6] = 0x1a;
  buffer[7] = 0x0a;
  return buffer;
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'generate-coin-'));
}

function brief(concepts, extra = {}) {
  return {
    updatedAt: new Date(T0).toISOString(),
    expiresAt: new Date(T0 + 3 * 60 * 60 * 1000).toISOString(),
    theme: 'Cats',
    rationale: 'Cats are moving together.',
    concepts,
    ...extra
  };
}

function harness({ sim = true, dir = tempDir() } = {}) {
  const calls = [];
  const launcher = createAutoLauncher({
    isSimulation: () => sim,
    now: () => T0,
    metaBriefFile: path.join(dir, 'meta-brief.json'),
    metaImagesDir: dir,
    loadMeta: async () => ({ windows: { '1h': [{ theme: 'frog', momentum: 8, count: 2 }] } }),
    launchSim: async () => {
      calls.push('launch');
      throw new Error('generate must not launch');
    }
  });
  return { launcher, calls, dir };
}

describe('generate coin', () => {
  test('a meta brief keeps at least 10 concepts', () => {
    assert.ok(MAX_CONCEPTS >= 10);
    const concepts = Array.from({ length: 10 }, (_, index) => ({
      id: `coin${index}`,
      name: `Coin ${index}`,
      symbol: `C${index}X`,
      description: `Lore ${index}`,
      status: 'queued'
    }));
    const parsed = normalizeBrief(brief(concepts), T0);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.brief.concepts.length, 10);
    const overflow = concepts.concat([
      { id: 'extra1', name: 'Extra One', symbol: 'EX1', status: 'queued' },
      { id: 'extra2', name: 'Extra Two', symbol: 'EX2', status: 'queued' },
      { id: 'extra3', name: 'Extra Three', symbol: 'EX3', status: 'queued' }
    ]);
    assert.equal(normalizeBrief(brief(overflow), T0).brief.concepts.length, MAX_CONCEPTS);
  });

  test('generate coin serves the next unused concept with artwork and socials, then the one after it', async () => {
    const { launcher, calls, dir } = harness();
    fs.writeFileSync(path.join(dir, 'cat.png'), png());
    fs.writeFileSync(path.join(dir, 'dog.png'), png());
    launcher.saveMetaBrief(brief([
      { id: 'cat', name: 'Cat', symbol: 'CAT', description: 'Original cat lore', imagePath: 'cat.png', status: 'queued' },
      { id: 'dog', name: 'Dog', symbol: 'DOG', description: 'Original dog lore', imagePath: 'data/research/meta-images/dog.png', status: 'queued' }
    ]));
    const first = await launcher.generateCoin();
    assert.equal(first.launched, false);
    assert.equal(first.source, 'meta-brief');
    assert.equal(first.symbol, 'CAT');
    assert.equal(first.name, 'Cat');
    assert.match(first.description, /cat lore/);
    assert.equal(first.theme, 'cats');
    assert.match(first.imageDataUrl, /^data:image\/png;base64,/);
    assert.equal(first.imageFileName, 'cat.png');
    assert.equal(first.imageUrl, '/api/auto-launch/concept-image/cat.png');
    assert.match(first.socialsUrl, /^\/socials\.html\?/);
    assert.match(first.socialsUrl, /symbol=CAT/);
    assert.match(first.socialsUrl, /imageFile=cat\.png/);
    assert.ok(first.socials.x.text);
    assert.ok(first.socials.x.chars <= 280);
    assert.match(first.socials.telegram.welcome, /CAT/);
    assert.match(first.note, /Meta Scout queue \(1 left\)/);
    assert.equal(calls.length, 0);
    assert.equal(readBrief(path.join(dir, 'meta-brief.json')).concepts[0].status, 'staged');

    const second = await launcher.generateCoin();
    assert.equal(second.source, 'meta-brief');
    assert.equal(second.symbol, 'DOG');
    assert.match(second.imageDataUrl, /^data:image\/png;base64,/);
    assert.match(second.note, /0 left/);
    assert.equal(calls.length, 0);

    const empty = await launcher.generateCoin();
    assert.equal(empty.source, 'fallback');
    assert.equal(empty.launched, false);
    assert.equal(empty.note, 'Meta brief queue empty — used local generator');
    assert.match(empty.imageDataUrl, /^data:image\/svg\+xml;base64,/);
    assert.equal(empty.imageFileName, null);
    assert.ok(empty.socials.telegram.handle);
    assert.equal(calls.length, 0);
  });

  test('a missing, expired, or exhausted brief falls back without launching, in sim and live', async () => {
    const missing = harness();
    const generated = await missing.launcher.generateCoin();
    assert.equal(generated.source, 'fallback');
    assert.equal(generated.symbol, 'FROG');
    assert.equal(missing.calls.length, 0);

    const expired = harness();
    expired.launcher.saveMetaBrief(brief(
      [{ id: 'cat', name: 'Cat', symbol: 'CAT', description: 'stale', status: 'queued' }],
      { expiresAt: new Date(T0 - 60 * 1000).toISOString() }
    ));
    const stale = await expired.launcher.generateCoin();
    assert.equal(stale.source, 'fallback');
    assert.equal(readBrief(path.join(expired.dir, 'meta-brief.json')).concepts[0].status, 'queued');
    assert.equal(expired.calls.length, 0);

    const live = harness({ sim: false });
    fs.writeFileSync(path.join(live.dir, 'owl.png'), png());
    live.launcher.saveMetaBrief(brief([
      { id: 'owl', name: 'Owl', symbol: 'OWL', description: 'Owl lore', imagePath: 'owl.png', status: 'queued' }
    ]));
    const coin = await live.launcher.generateCoin();
    assert.equal(coin.source, 'meta-brief');
    assert.equal(coin.symbol, 'OWL');
    assert.match(coin.imageDataUrl, /^data:image\/png;base64,/);
    assert.equal(live.calls.length, 0);
  });

  test('the generate route requires auth and does not launch', async () => {
    const { launcher, calls } = harness();
    launcher.saveMetaBrief(brief([
      { id: 'fox', name: 'Fox', symbol: 'FOX', description: 'Fox lore', status: 'queued' }
    ]));
    const app = express();
    app.use(express.json());
    app.use('/api', createAuthMiddleware('desk-token'));
    attachLaunchpadRoutes(app, launcher);
    const server = await new Promise((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      const denied = await fetch(`${base}/api/launchpad/generate-coin`, { method: 'POST' });
      assert.equal(denied.status, 401);
      const ok = await fetch(`${base}/api/launchpad/generate-coin`, {
        method: 'POST',
        headers: { Authorization: 'Bearer desk-token', 'Content-Type': 'application/json' },
        body: '{}'
      });
      const body = await ok.json();
      assert.equal(ok.status, 200);
      assert.equal(body.success, true);
      assert.equal(body.launched, false);
      assert.equal(body.source, 'meta-brief');
      assert.equal(body.symbol, 'FOX');
      assert.match(body.imageDataUrl, /^data:image\/svg\+xml;base64,/);
      assert.equal(calls.length, 0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
