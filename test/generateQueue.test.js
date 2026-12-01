const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAutoLauncher } = require('../src/autoLauncher');

const T0 = Date.parse('2026-06-01T12:00:00.000Z');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'generate-queue-'));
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

function concept(symbol, name) {
  return {
    id: symbol.toLowerCase(),
    name,
    symbol,
    description: `${name} lore`,
    status: 'queued'
  };
}

const LAUNCHED = [
  concept('SLAPPAW', 'Slappaw'),
  concept('CHABBY', 'Chabby'),
  concept('MEOWKING', 'Meow King')
];

function queueOf(launcher) {
  return launcher.snapshot().metaBrief.concepts.filter(row => row.status !== 'launched' && row.status !== 'staged');
}

function harness(extra = {}) {
  const dir = tempDir();
  const calls = [];
  const launcher = createAutoLauncher({
    isSimulation: () => true,
    now: () => T0,
    metaBriefFile: path.join(dir, 'meta-brief.json'),
    stateFile: extra.stateFile || path.join(dir, 'auto-launch.json'),
    ownLaunchRecords: extra.ownLaunchRecords,
    loadMeta: async () => ({ windows: { '1h': [] } }),
    launchSim: async (spec) => {
      calls.push(spec);
      return {
        success: true,
        simulation: true,
        launched: true,
        mint: `Mint${calls.length}`,
        symbol: spec.symbol,
        name: spec.name,
        source: spec.source,
        theme: spec.theme,
        exitLadderArmed: false
      };
    }
  });
  launcher.updateConfig({ source: 'meta', minMetaScore: 3, cooldownMinutes: 30, subWalletCount: 0 });
  return { launcher, calls, dir };
}

describe('generate coin unlaunched queue', () => {
  test('coins already in auto-launch history are skipped for the next queued coin', async () => {
    const dir = tempDir();
    const stateFile = path.join(dir, 'auto-launch.json');
    fs.writeFileSync(stateFile, JSON.stringify({
      launches: [
        { at: T0 - 86400000, mint: 'MintSlap', symbol: 'SLAPPAW', name: 'Slappaw' },
        { at: T0 - 86400000, mint: 'MintChab', symbol: 'CHABBY', name: 'Chabby' },
        { at: T0 - 86400000, mint: 'MintMeow', symbol: 'MEOWKING', name: 'Meow King' }
      ]
    }));
    const { launcher } = harness({ stateFile });
    launcher.saveMetaBrief(brief([
      ...LAUNCHED,
      concept('LASERPURR', 'Laser Purr'),
      concept('NEXTCAT', 'Next Cat')
    ]));
    const coin = await launcher.generateCoin();
    assert.equal(coin.symbol, 'LASERPURR');
    assert.equal(coin.source, 'meta-brief');
    assert.equal(coin.queuedLeft, 1);
    const visible = queueOf(launcher);
    assert.deepEqual(visible.map(row => row.symbol), ['NEXTCAT']);
    assert.equal(coin.queuedLeft, visible.length);
    assert.equal(launcher.snapshot().metaBrief.concepts.some(row => row.symbol === 'SLAPPAW' && row.status !== 'launched'), false);

    const next = await launcher.generateCoin();
    assert.equal(next.symbol, 'NEXTCAT');
    assert.notEqual(next.symbol, 'SLAPPAW');
    assert.notEqual(next.symbol, 'CHABBY');
    assert.notEqual(next.symbol, 'MEOWKING');
  });

  test('own-launch records and a manual launchpad launch stay out of generate and the queue', async () => {
    const { launcher, calls } = harness({
      ownLaunchRecords: () => [
        { symbol: 'SLAPPAW', name: 'Slappaw' },
        { symbol: 'CHABBY', name: 'Chabby' },
        { symbol: 'MEOWKING', name: 'Meow King' }
      ]
    });
    launcher.saveMetaBrief(brief([
      ...LAUNCHED,
      concept('LASERPURR', 'Laser Purr')
    ]));
    const coin = await launcher.generateCoin();
    assert.equal(coin.symbol, 'LASERPURR');
    assert.equal(coin.queuedLeft, 0);
    assert.equal(queueOf(launcher).length, 0);

    launcher.noteManualLaunch({ symbol: 'LASERPURR', name: 'Laser Purr', mint: 'MintManual' });
    const again = await launcher.generateCoin();
    assert.equal(again.source, 'fallback');
    assert.notEqual(again.symbol, 'LASERPURR');
    assert.equal(queueOf(launcher).some(row => row.symbol === 'LASERPURR'), false);
    const auto = await launcher.runOnce({ manual: true, bypassCooldown: true });
    assert.notEqual(auto.symbol, 'LASERPURR');
    assert.equal(calls.some(spec => spec.symbol === 'LASERPURR'), false);
  });

  test('the launchpad button is labeled Generate Coin from Queue', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    assert.match(html, /id="btnGenerateCoin"[^>]*>Generate Coin from Queue</);
  });
});
