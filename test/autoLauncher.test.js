const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.WALLETS_FILE = path.join(os.tmpdir(), `auto-launch-wallets-${process.pid}.json`);

const { ValidationError } = require('../src/validation');
const { freshState, DEFAULT_LADDER } = require('../src/research/exitLadder');
const { createSafetyChecks } = require('../src/safetyChecks');
const walletManager = require('../src/walletManager');
const bundler = require('../src/bundler');
const tradingEngine = require('../src/tradingEngine');
const {
  LIVE_STATUS,
  normalizeConfig,
  cadenceBlock,
  safetyBlockReason,
  assessTrackedMint,
  pickMetaTheme,
  buildOriginalMetadata,
  buildVampMetadata,
  armSimExitLadder,
  executeSimLaunch,
  createAutoLauncher
} = require('../src/autoLauncher');

const T0 = Date.parse('2026-06-01T12:00:00Z');

function goodToken(mint, extra = {}) {
  return {
    tokenAddress: mint,
    name: extra.name || mint,
    symbol: extra.symbol || mint.slice(0, 4).toUpperCase(),
    mcap: 25000,
    liquidityUsd: 12000,
    volume24h: 20000,
    ...extra
  };
}

function launcher(overrides = {}) {
  const calls = [];
  let sim = overrides.sim !== false;
  const bot = createAutoLauncher({
    isSimulation: () => (overrides.isSimulation ? overrides.isSimulation() : sim),
    now: () => (overrides.now ? overrides.now() : T0),
    stateFile: overrides.stateFile,
    metaBriefFile: overrides.metaBriefFile || path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'auto-launch-brief-')), 'meta-brief.json'),
    listVampCandidates: overrides.listVampCandidates || (async () => []),
    assessMint: overrides.assessMint || (async () => ({ ok: true })),
    loadMeta: overrides.loadMeta || (async () => ({ windows: { '1h': [] } })),
    mutateVamp: overrides.mutateVamp || ((token) => ({
      name: token.name,
      symbol: token.symbol,
      description: token.description || token.name || token.symbol
    })),
    subWalletLimit: overrides.subWalletLimit,
    exitLadderStatus: overrides.exitLadderStatus,
    launchSim: async (spec) => {
      calls.push(spec);
      if (overrides.launchSim) return overrides.launchSim(spec);
      return {
        success: true,
        simulation: true,
        launched: true,
        mint: `Mint${calls.length}`,
        symbol: spec.symbol,
        name: spec.name,
        source: spec.source,
        sourceMint: spec.sourceMint,
        theme: spec.theme,
        exitLadderArmed: true
      };
    }
  });
  return {
    bot,
    calls,
    setSim(next) { sim = next; }
  };
}

describe('auto-launch simulation loop', { concurrency: false }, () => {
  test('boots stopped and ignores a saved running flag', () => {
    const file = path.join(os.tmpdir(), `auto-launch-state-${process.pid}.json`);
    fs.writeFileSync(file, JSON.stringify({
      running: true,
      config: { cooldownMinutes: 5, source: 'meta' },
      launches: [{ at: T0, mint: 'SavedMint', source: 'meta', symbol: 'CAT', theme: 'cat', exitLadderArmed: true }]
    }));
    const { bot } = launcher({ stateFile: file, sim: true });
    const snap = bot.snapshot();
    assert.equal(snap.running, false);
    assert.equal(snap.config.source, 'meta');
    assert.equal(snap.config.cooldownMinutes, 5);
    assert.equal(snap.config.maxLaunchesPerDay, 4);
    assert.equal(snap.launches.length, 1);
    assert.equal(snap.launches[0].mint, 'SavedMint');
    fs.unlinkSync(file);
  });

  test('config rejects a cooldown under 1 minute and accepts the fast-sim minimum', () => {
    assert.throws(() => normalizeConfig({ cooldownMinutes: 0 }), /cooldownMinutes/);
    assert.equal(normalizeConfig({}).source, 'both');
    assert.equal(normalizeConfig({ cooldownMinutes: 1, launchMode: 'bundle' }).launchMode, 'jito');
    assert.equal(normalizeConfig({ cooldownMinutes: 1 }).cooldownMinutes, 1);
  });

  test('safety gating blocks blacklisted and dangerous devs and passes a clean report', () => {
    assert.equal(safetyBlockReason({ blacklisted: true, blacklistReason: 'dev blacklisted' }), 'dev blacklisted');
    assert.match(safetyBlockReason({
      checks: [{ id: 'rugHistory', status: 'red', reason: '2 prior coins fell more than 90% from the recorded peak' }]
    }), /90%/);
    assert.match(safetyBlockReason({
      checks: [{ id: 'rugcheck', status: 'red', reason: 'danger flag' }]
    }), /danger flag/);
    assert.equal(safetyBlockReason({
      blacklisted: false,
      overall: 'green',
      checks: [{ id: 'rugHistory', status: 'green', reason: 'clean' }]
    }), null);
    const missing = {
      blacklisted: false,
      overall: 'green',
      coinDataAvailable: false,
      devHistoryAvailable: false,
      checks: [
        { id: 'devCoins', status: 'unknown', reason: 'Creator coin list was not read' },
        { id: 'rugHistory', status: 'unknown', reason: 'Prior coins were not read' }
      ]
    };
    assert.equal(safetyBlockReason(missing), null);
    assert.equal(safetyBlockReason(missing, { live: true }), 'coin data and dev history unavailable; live auto-launch refused');
    assert.equal(safetyBlockReason({ ...missing, coinDataAvailable: true }, { live: true }), 'dev history unavailable; live auto-launch refused');
    assert.equal(safetyBlockReason({ ...missing, devHistoryAvailable: true }, { live: true }), 'coin data unavailable; live auto-launch refused');
  });

  test('tracked-mint assessment uses blacklist, flags, and the safety report', async () => {
    const reports = [];
    const safety = {
      isOwnLaunch: (mint) => mint === 'ours',
      isMintFlagged: (mint) => mint === 'flagged',
      buyBlockReason: (mint) => (mint === 'listed' ? 'Buys blocked: dev DEV is blacklisted (rug)' : null),
      report: async (mint) => {
        reports.push(mint);
        if (mint === 'rug') {
          return { checks: [{ id: 'rugHistory', status: 'red', reason: '2 prior coins fell more than 90% from the recorded peak' }] };
        }
        return { blacklisted: false, overall: 'green', checks: [{ id: 'rugHistory', status: 'green', reason: 'clean' }] };
      }
    };
    assert.equal((await assessTrackedMint(safety, 'ours')).reason, 'already launched');
    assert.equal((await assessTrackedMint(safety, 'flagged')).reason, 'mint flagged');
    assert.match((await assessTrackedMint(safety, 'listed')).reason, /blacklisted/);
    assert.match((await assessTrackedMint(safety, 'rug')).reason, /90%/);
    assert.equal((await assessTrackedMint(safety, 'clean')).ok, true);
    assert.deepEqual(reports, ['rug', 'clean']);
    const unavailable = {
      report: async () => ({
        blacklisted: false,
        overall: 'green',
        coinDataAvailable: false,
        devHistoryAvailable: false,
        checks: [{ id: 'rugHistory', status: 'unknown', reason: 'Prior coins were not read' }]
      })
    };
    const refused = await assessTrackedMint(unavailable, 'MintLive', { live: true });
    assert.equal(refused.ok, false);
    assert.match(refused.reason, /coin data and dev history unavailable; live auto-launch refused/);
    assert.equal((await assessTrackedMint(unavailable, 'MintLive', { live: false })).ok, true);
  });

  test('live auto-launch records the fail-closed reason and does not launch', async () => {
    const logs = [];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-live-refuse-'));
    const bot = createAutoLauncher({
      isSimulation: () => false,
      now: () => T0,
      stateFile: path.join(dir, 'state.json'),
      metaBriefFile: path.join(dir, 'brief.json'),
      listVampCandidates: async () => [goodToken('MintLive', { name: 'Live', symbol: 'LIVE' })],
      assessMint: (mint) => assessTrackedMint({
        report: async () => ({
          blacklisted: false,
          overall: 'green',
          coinDataAvailable: false,
          devHistoryAvailable: true,
          checks: [{ id: 'age', status: 'unknown', reason: 'Creation time was not found' }]
        })
      }, mint, { live: true }),
      loadMeta: async () => ({ windows: { '1h': [] } }),
      launchLive: async () => { throw new Error('should not launch'); },
      launchSim: async () => { throw new Error('should not sim launch'); },
      onDecision: (row) => logs.push(`${row.action}: ${row.reason}`)
    });
    bot.setLiveArmed(true, { confirm: true });
    bot.updateConfig({ source: 'vamp', minMcap: 1000, minLiquidity: 1000, minVolume: 1000, cooldownMinutes: 1 });
    const decision = await bot.runOnce({ manual: true });
    assert.equal(decision.launched, false);
    assert.match(decision.reason, /coin data unavailable; live auto-launch refused/);
    assert.match(logs.join('\n'), /coin data unavailable; live auto-launch refused/);
    assert.equal(bot.snapshot().lastDecision.launched, false);
  });

  test('meta theme stays quiet below the score and launches only above it', () => {
    const quiet = pickMetaTheme({ windows: { '1h': [] } }, { minMetaScore: 3, recentThemes: new Set() });
    assert.match(quiet.reason, /market quiet: no trending theme/);
    const low = pickMetaTheme(
      { windows: { '1h': [{ theme: 'dog', momentum: 1, count: 1 }] } },
      { minMetaScore: 3, recentThemes: new Set() }
    );
    assert.match(low.reason, /market quiet: dog score 1 below 3/);
    const hot = pickMetaTheme(
      { windows: { '1h': [{ theme: 'cat', momentum: 6, count: 2 }] } },
      { minMetaScore: 3, recentThemes: new Set(['dog']) }
    );
    assert.equal(hot.theme.theme, 'cat');
    const used = pickMetaTheme(
      { windows: { '1h': [{ theme: 'cat', momentum: 9, count: 3 }] } },
      { minMetaScore: 3, recentThemes: new Set(['cat']) }
    );
    assert.match(used.reason, /already used recently/);
  });

  test('original metadata is a safe generated image and avoids a used symbol', () => {
    const row = buildOriginalMetadata({ theme: 'cat', momentum: 6 }, { recentSymbols: new Set(['CAT']) });
    assert.equal(row.symbol, 'CAT2');
    assert.equal(row.theme, 'cat');
    assert.equal(row.image.safe, true);
    assert.equal(row.image.kind, 'generated');
    assert.match(row.image.dataUri, /^data:image\/svg\+xml,/);
    assert.equal(row.image.url, undefined);
    assert.match(row.description, /not a copy/);

    const remote = buildVampMetadata(goodToken('MintA', { icon: 'http://127.0.0.1/logo.png', symbol: 'AAA' }));
    assert.equal(remote.image.kind, 'none');
    const https = buildVampMetadata(goodToken('MintA', { icon: 'https://cdn.example/logo.png', symbol: 'AAA' }));
    assert.equal(https.image.kind, 'https');
    assert.equal(https.image.url, 'https://cdn.example/logo.png');
  });

  test('cadence helper enforces cooldown and the daily cap', () => {
    const cfg = normalizeConfig({ cooldownMinutes: 30, maxLaunchesPerDay: 2 });
    assert.equal(cadenceBlock(cfg, [], T0), null);
    assert.match(cadenceBlock(cfg, [{ at: T0 }], T0 + 60 * 1000), /cooldown/);
    assert.equal(cadenceBlock(cfg, [{ at: T0 }], T0 + 31 * 60 * 1000), null);
    const two = [{ at: T0 }, { at: T0 + 31 * 60 * 1000 }];
    assert.match(cadenceBlock(cfg, two, T0 + 120 * 60 * 1000), /daily max 2 reached/);
  });

  test('live mode records an alert and never calls the launch path', async () => {
    const { bot, calls } = launcher({
      sim: false,
      listVampCandidates: async () => [goodToken('GoodMint', { name: 'Good', symbol: 'GOOD' })]
    });
    bot.updateConfig({ source: 'vamp', minMcap: 1000, minLiquidity: 1000, minVolume: 1000, cooldownMinutes: 1 });
    const result = await bot.runOnce({ manual: true });
    assert.equal(calls.length, 0);
    assert.equal(result.launched, false);
    assert.equal(result.action, 'alert');
    assert.equal(result.status, LIVE_STATUS);
    assert.equal(result.reason, LIVE_STATUS);
    const snap = bot.snapshot();
    assert.equal(snap.status, LIVE_STATUS);
    assert.equal(snap.mode, 'live');
    assert.equal(snap.launches.length, 0);
    assert.equal(snap.todayCount, 0);
    assert.equal(snap.alerts.length, 1);
    assert.equal(snap.alerts[0].symbol, 'GOOD');
  });

  test('switching to live while the loop is active blocks the next launch', async () => {
    let now = T0;
    const tokens = [goodToken('FirstMint', { symbol: 'ONE' }), goodToken('SecondMint', { symbol: 'TWO' })];
    const { bot, calls, setSim } = launcher({
      now: () => now,
      listVampCandidates: async () => tokens
    });
    bot.updateConfig({ source: 'vamp', minMcap: 1000, minLiquidity: 1000, minVolume: 1000, cooldownMinutes: 1, maxLaunchesPerDay: 4 });
    const first = await bot.runOnce({ manual: true });
    assert.equal(first.launched, true);
    assert.equal(calls.length, 1);
    setSim(false);
    now += 2 * 60 * 1000;
    const second = await bot.runOnce({ manual: true });
    assert.equal(calls.length, 1);
    assert.equal(second.launched, false);
    assert.equal(second.status, LIVE_STATUS);
    assert.equal(second.action, 'alert');
    assert.equal(second.symbol, 'TWO');
    assert.equal(bot.snapshot().launches.length, 1);
    assert.equal(bot.snapshot().todayCount, 1);
  });

  test('selective vamps skip unsafe devs, low floors, and recent duplicates', async () => {
    let now = T0;
    const safety = {
      isOwnLaunch: (mint) => mint === 'ours',
      isMintFlagged: (mint) => mint === 'flagged',
      buyBlockReason: (mint) => (mint === 'listed' ? 'Buys blocked: dev DEV is blacklisted (rug)' : null),
      report: async (mint) => {
        if (mint === 'rug') {
          return { checks: [{ id: 'rugHistory', status: 'red', reason: '2 prior coins fell more than 90% from the recorded peak' }] };
        }
        if (mint === 'danger') {
          return { overall: 'red', checks: [{ id: 'rugcheck', status: 'red', reason: 'danger flag' }] };
        }
        return { blacklisted: false, overall: 'green', checks: [{ id: 'rugHistory', status: 'green', reason: 'clean' }] };
      }
    };
    const assessed = [];
    const tokens = [
      goodToken('ours', { symbol: 'OURS' }),
      goodToken('flagged', { symbol: 'FLAG' }),
      goodToken('listed', { symbol: 'LIST' }),
      goodToken('low', { symbol: 'LOW', mcap: 100 }),
      goodToken('rug', { symbol: 'RUG' }),
      goodToken('danger', { symbol: 'DANG' }),
      goodToken('clean', { name: 'Clean Coin', symbol: 'CLEAN' })
    ];
    const { bot, calls } = launcher({
      now: () => now,
      listVampCandidates: async () => tokens,
      assessMint: async (mint) => {
        assessed.push(mint);
        return assessTrackedMint(safety, mint);
      },
      mutateVamp: (token) => ({ name: token.name, symbol: token.symbol, description: token.name })
    });
    bot.updateConfig({ source: 'vamp', minMcap: 10000, minLiquidity: 5000, minVolume: 8000, cooldownMinutes: 1, maxLaunchesPerDay: 4 });
    const first = await bot.runOnce({ manual: true });
    assert.equal(first.launched, true);
    assert.equal(first.symbol, 'CLEAN');
    assert.equal(first.source, 'vamp');
    assert.equal(first.exitLadderArmed, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sourceMint, 'clean');
    assert.ok(first.skips.some(row => row.mint === 'ours' && row.reason === 'already launched'));
    assert.ok(first.skips.some(row => row.mint === 'flagged' && row.reason === 'mint flagged'));
    assert.ok(first.skips.some(row => row.mint === 'listed' && /blacklisted/.test(row.reason)));
    assert.ok(first.skips.some(row => row.mint === 'low' && /market cap below/.test(row.reason)));
    assert.ok(first.skips.some(row => row.mint === 'rug' && /90%/.test(row.reason)));
    assert.ok(first.skips.some(row => row.mint === 'danger' && /danger flag/.test(row.reason)));
    assert.equal(assessed.includes('low'), false);

    now += 2 * 60 * 1000;
    const second = await bot.runOnce({ manual: true });
    assert.equal(second.launched, false);
    assert.match(second.reason, /recently vamped/);
    assert.equal(calls.length, 1);
  });

  test('a quiet meta launches nothing and a hot meta launches an original', async () => {
    let themes = [{ theme: 'dog', momentum: 1, count: 1 }];
    const { bot, calls } = launcher({
      loadMeta: async () => ({ windows: { '1h': themes } })
    });
    bot.updateConfig({ source: 'meta', minMetaScore: 3, cooldownMinutes: 1 });
    const quiet = await bot.runOnce({ manual: true });
    assert.equal(quiet.launched, false);
    assert.match(quiet.reason, /market quiet: dog score 1 below 3/);
    assert.equal(calls.length, 0);
    assert.equal(bot.snapshot().launches.length, 0);

    themes = [{ theme: 'cat', momentum: 6, count: 2 }];
    const hot = await bot.runOnce({ manual: true });
    assert.equal(hot.launched, true);
    assert.equal(hot.source, 'meta');
    assert.equal(hot.symbol, 'CAT');
    assert.equal(hot.theme, 'cat');
    assert.equal(calls[0].image.safe, true);
    assert.equal(calls[0].image.kind, 'generated');
    assert.match(calls[0].description, /not a copy/);
    assert.equal(bot.snapshot().launches[0].exitLadderArmed, true);
  });

  test('cooldown and the daily cap stop later sim launches', async () => {
    let now = T0;
    let n = 0;
    const { bot, calls } = launcher({
      now: () => now,
      loadMeta: async () => ({ windows: { '1h': [{ theme: `theme${n}`, momentum: 8, count: 2 }] } })
    });
    bot.updateConfig({ source: 'meta', minMetaScore: 3, cooldownMinutes: 30, maxLaunchesPerDay: 2 });
    n = 1;
    const first = await bot.runOnce({ manual: true });
    assert.equal(first.launched, true);
    now += 60 * 1000;
    n = 2;
    const cooled = await bot.runOnce({ manual: true });
    assert.equal(cooled.launched, false);
    assert.match(cooled.reason, /cooldown/);
    assert.equal(calls.length, 1);

    now += 31 * 60 * 1000;
    n = 3;
    const second = await bot.runOnce({ manual: true });
    assert.equal(second.launched, true);
    assert.equal(calls.length, 2);

    now += 31 * 60 * 1000;
    n = 4;
    const capped = await bot.runOnce({ manual: true });
    assert.equal(capped.launched, false);
    assert.match(capped.reason, /daily max 2 reached/);
    assert.equal(calls.length, 2);
    assert.equal(bot.snapshot().todayCount, 2);
  });

  test('a preflight failure does not count a launch or arm the ladder', async () => {
    const { bot, calls } = launcher({
      listVampCandidates: async () => [goodToken('RichMint')],
      launchSim: async () => {
        throw new ValidationError('Preflight failed: Master Dev wallet has 0.000 SOL, needs 0.093 SOL (Buy + Rent + Jito Tip)');
      }
    });
    bot.updateConfig({ source: 'vamp', minMcap: 1, minLiquidity: 1, minVolume: 1 });
    const result = await bot.runOnce({ manual: true });
    assert.equal(result.launched, false);
    assert.equal(result.exitLadderArmed, false);
    assert.match(result.reason, /Preflight failed/);
    assert.equal(calls.length, 1);
    assert.equal(bot.snapshot().launches.length, 0);
    assert.equal(bot.snapshot().todayCount, 0);
  });

  test('executeSimLaunch refuses live mode and a non-sim result before noting or arming', async () => {
    let called = false;
    const live = await executeSimLaunch({ name: 'A', symbol: 'A', launchMode: 'jito' }, {
      isSimulation: () => false,
      launchBundle: async () => { called = true; return { success: true, simulation: false }; }
    });
    assert.equal(called, false);
    assert.equal(live.launched, false);
    assert.equal(live.status, LIVE_STATUS);

    const notes = [];
    let armed = false;
    const refused = await executeSimLaunch(
      { name: 'A', symbol: 'A', launchMode: 'jito', devBuySol: 0.05, subWalletBuys: [] },
      {
        isSimulation: () => true,
        launchBundle: async (args) => {
          assert.equal(args.simulationOnly, true);
          return { success: true, simulation: false, mint: 'WouldBeLive' };
        },
        noteOwnLaunch: () => notes.push('note'),
        configureExitLadder: () => { armed = true; }
      }
    );
    assert.equal(refused.launched, false);
    assert.equal(refused.status, LIVE_STATUS);
    assert.equal(notes.length, 0);
    assert.equal(armed, false);

    await assert.rejects(
      () => executeSimLaunch(
        { name: 'A', symbol: 'A', launchMode: 'jito', devBuySol: 0.05, subWalletBuys: [] },
        {
          isSimulation: () => true,
          launchBundle: async () => {
            throw new ValidationError('Preflight failed: Master Dev wallet has 0.000 SOL');
          },
          configureExitLadder: () => { armed = true; }
        }
      ),
      /Preflight failed/
    );
    assert.equal(armed, false);
  });

  test('a successful sim auto-launch notes a local sim mint and arms the exit ladder', async () => {
    const order = [];
    const engine = {
      simulation: true,
      exitLadder: { ...DEFAULT_LADDER, enabled: false },
      exitState: {},
      active: null,
      configureExitLadder(input) {
        if (this.simulation !== true) {
          throw new ValidationError('Exit ladder is simulation-only and stays off in live mode');
        }
        this.exitLadder = { ...DEFAULT_LADDER, ...this.exitLadder, ...input, enabled: Boolean(input.enabled) };
        return this.exitLadder;
      },
      setActiveToken(mint) {
        order.push(`track:${mint}`);
        this.active = mint;
      }
    };
    const { bot } = launcher({
      loadMeta: async () => ({ windows: { '1h': [{ theme: 'cat', momentum: 6, count: 2 }] } }),
      launchSim: (spec) => executeSimLaunch(spec, {
        isSimulation: () => engine.simulation,
        launchBundle: async (args) => {
          order.push('launch');
          assert.equal(args.simulationOnly, true);
          assert.equal(args.tokenSymbol, spec.symbol);
          return {
            success: true,
            simulation: true,
            mint: 'SimMint111',
            curveSol: 0.05,
            devBuy: { sol: args.devSolBuy, tokens: 1000 },
            subWallets: []
          };
        },
        noteOwnLaunch: (mint, meta) => {
          order.push('note');
          assert.equal(mint, 'SimMint111');
          assert.equal(meta.simulated, true);
          assert.equal(meta.symbol, 'CAT');
        },
        spotPrice: () => 0.00000003,
        masterAddress: () => 'Master111',
        subAddresses: () => [],
        configureExitLadder: (input) => engine.configureExitLadder(input),
        exitLadder: () => engine.exitLadder,
        setActiveToken: (mint, holdings) => engine.setActiveToken(mint, holdings),
        exitState: () => engine.exitState,
        freshState,
        broadcast: (msg) => {
          order.push('broadcast');
          assert.equal(msg.type, 'LAUNCH_SUCCESS');
          assert.equal(msg.payload.simulation, true);
          assert.equal(msg.payload.autoLaunch, true);
        }
      })
    });
    bot.updateConfig({ source: 'meta', minMetaScore: 3, devBuySol: 0.05, subWalletCount: 0 });
    const result = await bot.runOnce({ manual: true });
    assert.equal(result.launched, true);
    assert.equal(result.exitLadderArmed, true);
    assert.equal(result.mint, 'SimMint111');
    assert.equal(engine.exitLadder.enabled, true);
    assert.equal(engine.active, 'SimMint111');
    assert.ok(engine.exitState.SimMint111);
    assert.deepEqual(order, ['launch', 'note', 'track:SimMint111', 'broadcast']);

    engine.simulation = false;
    const refused = armSimExitLadder({
      simulation: false,
      configureExitLadder: () => { throw new Error('should not arm'); },
      mint: 'Other'
    });
    assert.equal(refused.armed, false);
    assert.equal(engine.exitLadder.enabled, true);
  });

  test('the real exit ladder arms in simulation and stays off in live mode', () => {
    const mint = `auto-ladder-${process.pid}`;
    const previous = { ...tradingEngine.exitLadder };
    walletManager.setSimulationMode(false);
    try {
      assert.throws(
        () => tradingEngine.configureExitLadder({ enabled: true }),
        /simulation-only/
      );
      const refused = armSimExitLadder({
        simulation: false,
        configureExitLadder: () => { throw new Error('should not arm'); },
        mint
      });
      assert.equal(refused.armed, false);

      walletManager.setSimulationMode(true);
      const armed = armSimExitLadder({
        simulation: true,
        configureExitLadder: (input) => tradingEngine.configureExitLadder(input),
        exitLadder: tradingEngine.exitLadder,
        setActiveToken: () => {},
        exitState: tradingEngine.exitState,
        freshState,
        mint,
        holdings: []
      });
      assert.equal(armed.armed, true);
      assert.equal(tradingEngine.exitLadder.enabled, true);
      assert.ok(tradingEngine.exitState[mint]);
      assert.equal(tradingEngine.exitState[mint].soldTokens, 0);
    } finally {
      walletManager.setSimulationMode(true);
      tradingEngine.configureExitLadder({ ...previous, enabled: false });
      delete tradingEngine.exitState[mint];
    }
  });

  test('bundler simulationOnly refuses a live launch before spending a balance', async () => {
    const address = walletManager.masterWallet.publicKey.toBase58();
    walletManager.setSimulationMode(true);
    walletManager.setSimSol(address, 15);
    const before = walletManager.simBalanceOf(address);
    walletManager.setSimulationMode(false);
    try {
      await assert.rejects(
        () => bundler.launchBundle({
          tokenName: 'Nope',
          tokenSymbol: 'NOPE',
          devSolBuy: 0.05,
          subWalletBuys: [],
          simulationOnly: true
        }),
        (err) => err instanceof ValidationError && err.message === LIVE_STATUS
      );
      await assert.rejects(
        () => bundler.launchStandard({
          tokenName: 'Nope',
          tokenSymbol: 'NOPE',
          devSolBuy: 0.05,
          subWalletBuys: [],
          simulationOnly: true
        }),
        (err) => err instanceof ValidationError && err.message === LIVE_STATUS
      );
      assert.equal(walletManager.simBalanceOf(address), before);
    } finally {
      walletManager.setSimulationMode(true);
    }
  });

  test('a real sim bundle is marked simulated so the chart does not look it up', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-launch-safety-'));
    const safety = createSafetyChecks({
      blacklistFile: path.join(dir, 'dev-blacklist.json'),
      launchedFile: path.join(dir, 'launched-mints.json'),
      connection: null,
      originLookup: async () => null,
      fetchJson: async () => { throw new Error('safety network should not be called'); }
    });
    const originalRead = walletManager.connection.getMultipleAccountsInfo;
    walletManager.connection.getMultipleAccountsInfo = async (keys) => keys.map(() => null);
    walletManager.setSimulationMode(true);
    const master = walletManager.masterWallet.publicKey.toBase58();
    walletManager.setSimSol(master, 15);
    const previous = { ...tradingEngine.exitLadder };
    try {
      const out = await executeSimLaunch({
        name: 'Cat',
        symbol: 'CAT',
        description: 'Original Cat coin',
        source: 'meta',
        theme: 'cat',
        devBuySol: 0.05,
        subWalletBuys: [],
        launchMode: 'jito'
      }, {
        isSimulation: () => walletManager.simulationMode === true,
        launchBundle: (args) => bundler.launchBundle(args),
        launchStandard: (args) => bundler.launchStandard(args),
        noteOwnLaunch: (mint, meta) => safety.noteOwnLaunch(mint, meta),
        spotPrice: (sol) => sol,
        masterAddress: () => master,
        subAddresses: () => walletManager.subWallets.map(wallet => wallet.publicKey.toBase58()),
        configureExitLadder: (input) => tradingEngine.configureExitLadder(input),
        exitLadder: () => tradingEngine.exitLadder,
        setActiveToken: () => {},
        exitState: () => tradingEngine.exitState,
        freshState,
        broadcast: () => {}
      });
      assert.equal(out.success, true);
      assert.equal(out.simulation, true);
      assert.equal(out.exitLadderArmed, true);
      assert.equal(safety.isSimLaunch(out.mint), true);
      const chart = safety.simLaunchChart(out.mint, '1m');
      assert.equal(chart.simulated, true);
      assert.equal(chart.source, 'Simulated');
      assert.equal(chart.symbol, 'CAT');
      assert.equal(tradingEngine.exitLadder.enabled, true);
      assert.ok(tradingEngine.exitState[out.mint]);
      delete tradingEngine.exitState[out.mint];
    } finally {
      walletManager.connection.getMultipleAccountsInfo = originalRead;
      walletManager.setSimulationMode(true);
      tradingEngine.configureExitLadder({ ...previous, enabled: false });
    }
  });

  test('dashboard exposes the sim auto-launch controls and authenticated routes', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
    const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
    assert.match(html, /Auto-Launch \(SIM\)/);
    assert.match(html, /id="autoLaunchOnce"/);
    assert.match(html, /Selective Vamps/);
    assert.match(html, /Meta Originals/);
    assert.match(app, /\/api\/auto-launch\/status/);
    assert.match(app, /\/api\/auto-launch\/run-once/);
    assert.match(app, /function trackAutoMint/);
    assert.match(server, /app\.get\('\/api\/auto-launch\/status'/);
    assert.match(server, /app\.post\('\/api\/auto-launch\/start'/);
    assert.match(server, /app\.post\('\/api\/auto-launch\/stop'/);
    assert.match(server, /app\.post\('\/api\/auto-launch\/config'/);
    assert.match(server, /app\.post\('\/api\/auto-launch\/run-once'/);
    assert.match(server, /Auto-launch: off/);
    assert.equal(server.includes('autoLauncher.start()'), true);
    const boot = server.slice(server.lastIndexOf('function startServer'));
    assert.equal(boot.includes('autoLauncher.start'), false);
  });
});
