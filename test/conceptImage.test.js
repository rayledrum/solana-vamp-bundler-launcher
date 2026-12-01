const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { createAuthMiddleware } = require('../src/auth');
const { createAutoLauncher } = require('../src/autoLauncher');
const { readConceptImage, sendConceptImage, MAX_IMAGE_BYTES } = require('../src/safeImage');

const T0 = Date.parse('2026-06-01T12:00:00.000Z');

function png(size = 16) {
  const buffer = Buffer.alloc(size, 0);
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

function jpeg() {
  const buffer = Buffer.alloc(16, 0);
  buffer[0] = 0xff;
  buffer[1] = 0xd8;
  buffer[2] = 0xff;
  return buffer;
}

function webp() {
  const buffer = Buffer.alloc(16, 0);
  buffer.write('RIFF', 0);
  buffer.write('WEBP', 8);
  return buffer;
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'concept-art-'));
}

function brief(concepts) {
  return {
    updatedAt: new Date(T0).toISOString(),
    expiresAt: new Date(T0 + 3 * 60 * 60 * 1000).toISOString(),
    theme: 'Cats',
    rationale: 'Cats are moving together.',
    concepts
  };
}

function harness({ dir, stateFile } = {}) {
  const file = path.join(tempDir(), 'meta-brief.json');
  const launcher = createAutoLauncher({
    isSimulation: () => true,
    now: () => T0,
    metaBriefFile: file,
    metaImagesDir: dir,
    stateFile,
    loadMeta: async () => ({ windows: { '1h': [] } }),
    launchSim: async (spec) => ({
      success: true,
      simulation: true,
      launched: true,
      mint: 'MintArt',
      symbol: spec.symbol,
      name: spec.name,
      source: spec.source,
      theme: spec.theme,
      exitLadderArmed: false
    })
  });
  launcher.updateConfig({ source: 'meta', minMetaScore: 3, cooldownMinutes: 30, subWalletCount: 0 });
  return launcher;
}

describe('concept artwork', () => {
  test('loads png, jpeg, and webp that stay inside the images folder', () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'cat.png'), png());
    fs.writeFileSync(path.join(dir, 'cat.jpg'), jpeg());
    fs.writeFileSync(path.join(dir, 'cat.webp'), webp());
    fs.writeFileSync(path.join(dir, 'nested.png'), png());

    const loaded = readConceptImage('data/research/meta-images/cat.png', { dir });
    assert.equal(loaded.mime, 'image/png');
    assert.equal(loaded.fileName, 'cat.png');
    assert.ok(loaded.dataUrl.startsWith('data:image/png;base64,'));
    assert.equal(readConceptImage('cat.jpg', { dir }).mime, 'image/jpeg');
    assert.equal(readConceptImage('cat.webp', { dir }).mime, 'image/webp');
    assert.equal(readConceptImage('nested.png', { dir }).fileName, 'nested.png');
  });

  test('rejects traversal, wrong types, oversize files, missing files, and escaping symlinks', () => {
    const dir = tempDir();
    const outside = tempDir();
    fs.writeFileSync(path.join(outside, 'secret.png'), png());
    fs.writeFileSync(path.join(dir, 'note.txt'), Buffer.from('not an image file'));
    fs.writeFileSync(path.join(dir, 'badge.svg'), Buffer.from('<svg><script>alert(1)</script></svg>'));
    fs.writeFileSync(path.join(dir, 'fake.png'), Buffer.from('not a real png file'));
    fs.writeFileSync(path.join(dir, 'huge.png'), png(MAX_IMAGE_BYTES + 1));
    fs.symlinkSync(path.join(outside, 'secret.png'), path.join(dir, 'link.png'));

    for (const bad of ['../../.env', '/etc/passwd', path.join(outside, 'secret.png'), 'note.txt', 'badge.svg', 'fake.png', 'huge.png', 'missing.png', 'link.png', 'cat.png\0.jpg']) {
      assert.equal(readConceptImage(bad, { dir }), null, bad);
    }
    assert.equal(fs.existsSync(path.join(outside, 'secret.png')), true);
  });

  test('a valid local image shows on the launch card and the socials page', async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'cat.png'), png());
    const launcher = harness({ dir });
    launcher.saveMetaBrief(brief([
      { id: 'cat', name: 'Cat', symbol: 'CAT', description: 'Original cat lore', imagePath: 'data/research/meta-images/cat.png', status: 'queued' }
    ]));
    const result = await launcher.runOnce({ manual: true });
    assert.equal(result.launched, true);
    const card = launcher.snapshot().launches[0];
    assert.equal(card.imageFile, 'cat.png');
    assert.match(card.imageDataUrl, /^data:image\/png;base64,/);
    const page = launcher.socialsPreview(card.mint);
    assert.match(page.landing.html, /src="data:image\/png;base64,/);
    assert.equal(page.landing.html.includes('image/svg+xml'), false);
    const queued = launcher.snapshot().metaBrief.concepts.find(row => row.symbol === 'CAT');
    assert.equal(queued.imageFile, 'cat.png');
  });

  test('jpeg and webp artwork also render, and a remote https image is kept', async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'dog.jpg'), jpeg());
    fs.writeFileSync(path.join(dir, 'fox.webp'), webp());
    const jpegBot = harness({ dir });
    jpegBot.saveMetaBrief(brief([
      { id: 'dog', name: 'Dog', symbol: 'DOG', description: 'Dog lore', imagePath: 'dog.jpg', status: 'queued' }
    ]));
    await jpegBot.runOnce({ manual: true });
    const jpegCard = jpegBot.snapshot().launches[0];
    assert.match(jpegCard.imageDataUrl, /^data:image\/jpeg;base64,/);
    assert.match(jpegBot.socialsPreview(jpegCard.mint).landing.html, /data:image\/jpeg;base64,/);

    const webpBot = harness({ dir });
    webpBot.saveMetaBrief(brief([
      { id: 'fox', name: 'Fox', symbol: 'FOX', description: 'Fox lore', imagePath: 'fox.webp', status: 'queued' }
    ]));
    await webpBot.runOnce({ manual: true });
    const webpCard = webpBot.snapshot().launches[0];
    assert.match(webpCard.imageDataUrl, /^data:image\/webp;base64,/);

    const remote = harness({ dir });
    remote.saveMetaBrief(brief([
      { id: 'owl', name: 'Owl', symbol: 'OWL', description: 'Owl lore', imageUrl: 'https://cdn.example/owl.png', status: 'queued' }
    ]));
    await remote.runOnce({ manual: true });
    const owl = remote.snapshot().launches[0];
    assert.equal(owl.imageUrl, 'https://cdn.example/owl.png');
    assert.match(remote.socialsPreview(owl.mint).landing.html, /src="https:\/\/cdn.example\/owl.png"/);
  });

  test('rejected artwork falls back to the svg badge and the launch still succeeds', async () => {
    const dir = tempDir();
    const stateFile = path.join(tempDir(), 'auto-launch.json');
    const launcher = harness({ dir, stateFile });
    launcher.saveMetaBrief(brief([
      { id: 'bad', name: 'Bad', symbol: 'BAD', description: 'Unsafe art', imagePath: '../../.env', imageUrl: 'javascript:alert(1)', status: 'queued' }
    ]));
    const result = await launcher.runOnce({ manual: true });
    assert.equal(result.launched, true);
    assert.equal(result.symbol, 'BAD');
    const card = launcher.snapshot().launches[0];
    assert.equal(card.imageFile, null);
    assert.match(card.imageDataUrl, /^data:image\/svg\+xml,/);
    const html = launcher.socialsPreview(card.mint).landing.html;
    assert.match(html, /data:image\/svg\+xml,/);
    assert.equal(html.includes('../../.env'), false);
    assert.equal(html.includes('javascript:'), false);
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.match(saved.launches[0].image, /^data:image\/svg\+xml,/);
  });

  test('a large valid image stays out of auto-launch.json and is served by the safe route', async () => {
    const dir = tempDir();
    const stateFile = path.join(tempDir(), 'auto-launch.json');
    fs.writeFileSync(path.join(dir, 'big.png'), png(50000));
    const launcher = harness({ dir, stateFile });
    launcher.saveMetaBrief(brief([
      { id: 'big', name: 'Big', symbol: 'BIG', description: 'Large art', imagePath: 'big.png', status: 'queued' }
    ]));
    await launcher.runOnce({ manual: true });
    const card = launcher.snapshot().launches[0];
    assert.equal(card.imageFile, 'big.png');
    assert.equal(card.imageDataUrl, null);
    const saved = fs.readFileSync(stateFile, 'utf8');
    assert.equal(saved.includes('data:image/png'), false);
    assert.match(launcher.socialsPreview(card.mint).landing.html, /data:image\/png;base64,/);

    const app = express();
    app.use('/api', createAuthMiddleware('desk-token'));
    app.get('/api/auto-launch/concept-image/:file', (req, res) => sendConceptImage(res, req.params.file, dir));
    const server = await new Promise((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      const denied = await fetch(`${base}/api/auto-launch/concept-image/big.png`);
      assert.equal(denied.status, 401);
      const ok = await fetch(`${base}/api/auto-launch/concept-image/big.png`, {
        headers: { Authorization: 'Bearer desk-token' }
      });
      assert.equal(ok.status, 200);
      assert.equal(ok.headers.get('content-type'), 'image/png');
      const body = Buffer.from(await ok.arrayBuffer());
      assert.equal(body[0], 0x89);
      const escape = await fetch(`${base}/api/auto-launch/concept-image/${encodeURIComponent('../../.env')}`, {
        headers: { Authorization: 'Bearer desk-token' }
      });
      assert.equal(escape.status, 404);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
