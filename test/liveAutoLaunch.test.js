const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { ValidationError, requireLaunchAmounts } = require('../src/validation');
const { createSafetyChecks } = require('../src/safetyChecks');
const { isBlockedAddress, assertSpendAllowed, BLOCKED_ADDRESSES } = require('../src/walletBlocklist');
const {
  LIVE_STATUS,
  normalizeConfig,
  assertAutoLaunchCaps,
  executeLiveLaunch,
  createAutoLauncher
} = require('../src/autoLauncher');

const T0 = Date.parse('2026-06-01T12:00:00Z');
const LEAKED = 'FLAgPA3VzRhAC8auZAoS4FNeqah4vKuf5CEL49i2SMcy';
const LEAKED_SUBS = [
  'B34nqTN8ShriKW1gVqvJomn2pjkR3bPxrTxQewEK1Zjb',
  '3cG7JidV6ssGugokAzm63pvThQhpbCiZTNcEBG3UqEe1',
  'Eqj7HGCRomtQTQyS8FiRm6wdSq5AaYpVSd6Zr6jVPvCF',
  'Eitydr65s4jR3TXPMeEGwFKbMoLZs4BDdpZquDfS6Pik',
  'FEoLLKrF1eYXm2xTkaLWkcRVmv3rrEh7AN7N37SjoGHN',
  'Gdio8kW3pYn3hg5N39TR9k4JJ9dfYfsvRfYsZGkYLFai'
];
const MASTER = 'FreshMaster111111111111111111111111111';
const SUB = 'FreshSub1111111111111111111111111111111';

function readyReport() {
  return { ready: true, blockers: [], transactionsSent: 0 };
}

function fundedBook() {
  return {
    master: { address: MASTER, sol: 10 },
    subs: [{ address: SUB, sol: 10 }]
  };
}

function launcher(overrides = {}) {
  let sim = overrides.sim === true;
  let clock = overrides.now ? overrides.now() : T0;
  const liveCalls = [];
  const bundleCalls = [];
  const notes = [];
  const tracked = [];
  const sells = [];
  let ladderConfigured = false;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-auto-'));
  const launchedFile = path.join(dir, 'launched-mints.json');
  const safety = createSafetyChecks({
    blacklistFile: path.join(dir, 'dev-blacklist.json'),
    launchedFile,
    connection: null,
    originLookup: async () => null,
    fetchJson: async () => { throw new Error('safety network should not be called'); }
  });
  const addresses = overrides.addresses || (() => ({ master: MASTER, subs: [SUB] }));
  const balances = overrides.balances || (async () => fundedBook());
  const readiness = overrides.readiness || (async () => readyReport());
  const gateDeps = {
    isSimulation: () => sim === true,
    walletAddresses: addresses,
    readBalances: balances,
    assessReadiness: readiness,
    masterAddress: () => addresses().master,
    subAddresses: () => addresses().subs,
    exitLadderStatus: () => ({ enabled: false, simulation: true }),
    configureExitLadder: () => { ladderConfigured = true; throw new Error('should not arm the ladder'); },
    executeSell: () => { sells.push('sell'); throw new Error('should not sell'); },
    setActiveToken: (mint) => { tracked.push(mint); },
    noteOwnLaunch: (mint, meta) => {
      notes.push(meta);
      safety.noteOwnLaunch(mint, meta);
    },
    spotPrice: () => 0.00000003,
    tryLaunchLock: () => ({ ok: true, release() {} }),
    uploadMetadata: async () => ({ metadataUri: 'https://ipfs.io/ipfs/live-meta-test' }),
    launchBundle: async (args) => {
      bundleCalls.push(args);
      if (overrides.failBundle) throw new Error(overrides.failBundle);
      return {
        success: true,
        simulation: false,
        mint: 'LiveMint111',
        curveSol: args.devSolBuy,
        devBuy: { sol: args.devSolBuy, tokens: 1000 },
        subWallets: (args.subWalletBuys || []).filter(amount => amount > 0).map((sol, index) => ({
          walletIndex: index + 1,
          solSpent: sol,
          tokensBought: 100,
          landed: true
        }))
      };
    },
    launchStandard: async (args) => {
      bundleCalls.push({ ...args, standard: true });
      return {
        success: true,
        simulation: false,
        mint: 'LiveMintStd',
        devBuy: { sol: args.devSolBuy, tokens: 1000 },
        subWallets: []
      };
    }
  };
  const bot = createAutoLauncher({
    isSimulation: () => sim === true,
    now: () => clock,
    stateFile: overrides.stateFile || path.join(dir, 'auto-launch.json'),
    metaBriefFile: path.join(dir, 'meta-brief.json'),
    walletAddresses: addresses,
    readBalances: balances,
    assessReadiness: readiness,
    loadMeta: overrides.loadMeta || (async () => ({ windows: { '1h': [{ theme: 'cat', momentum: 8, count: 2 }] } })),
    listVampCandidates: overrides.listVampCandidates || (async () => []),
    assessMint: overrides.assessMint || (async () => ({ ok: true })),
    launchSim: overrides.launchSim || (async () => { throw new Error('sim launch should not run in this live test'); }),
    launchLive: async (spec) => {
      liveCalls.push(spec);
      if (overrides.launchLive) return overrides.launchLive(spec);
      return executeLiveLaunch(spec, gateDeps);
    }
  });
  return {
    bot,
    dir,
    launchedFile,
    safety,
    liveCalls,
    bundleCalls,
    notes,
    tracked,
    sells,
    ladderConfigured: () => ladderConfigured,
    setSim(next) { sim = next === true; },
    setNow(value) { clock = value; }
  };
}

describe('live auto-launch arm', () => {
  test('arm defaults off, is not saved, and requires confirm while LIVE', () => {
    const file = path.join(os.tmpdir(), `live-arm-${process.pid}.json`);
    fs.writeFileSync(file, JSON.stringify({
      liveArmed: true,
      running: true,
      config: { source: 'meta', cooldownMinutes: 5, liveArmed: true }
    }));
    const { bot } = launcher({ sim: false, stateFile: file });
    const snap = bot.snapshot();
    assert.equal(snap.liveArmed, false);
    assert.equal(snap.running, false);
    assert.equal(snap.config.liveArmed, undefined);
    assert.equal(snap.config.maxDevSol, 2);
    assert.equal(snap.config.maxSubSol, 2);
    assert.equal(snap.config.maxTotalSol, 5);
    assert.throws(() => bot.setLiveArmed(true), /confirm: true/);
    assert.throws(() => bot.setLiveArmed(true, { confirm: false }), /confirm: true/);
    const armed = bot.setLiveArmed(true, { confirm: true });
    assert.equal(armed.liveArmed, true);
    bot.updateConfig({ cooldownMinutes: 6 });
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.liveArmed, undefined);
    assert.equal(saved.config.liveArmed, undefined);
    assert.equal(saved.config.cooldownMinutes, 6);
    assert.equal(saved.config.maxDevSol, 2);
    const again = launcher({ sim: false, stateFile: file });
    assert.equal(again.bot.snapshot().liveArmed, false);
    assert.equal(again.bot.snapshot().config.cooldownMinutes, 6);
    fs.unlinkSync(file);
  });

  test('arming is refused in SIM and a disarmed live cycle only alerts', async () => {
    const sim = launcher({
      sim: true,
      launchSim: async (spec) => ({
        success: true,
        simulation: true,
        launched: true,
        mint: 'SimMint',
        symbol: spec.symbol,
        name: spec.name,
        source: spec.source,
        exitLadderArmed: true
      })
    });
    assert.throws(
      () => sim.bot.setLiveArmed(true, { confirm: true }),
      /only be armed while the desk is in LIVE mode/
    );
    sim.bot.updateConfig({ source: 'meta', minMetaScore: 3, cooldownMinutes: 1, subWalletCount: 0 });
    const simResult = await sim.bot.runOnce({ manual: true });
    assert.equal(sim.liveCalls.length, 0);
    assert.equal(simResult.launched, true);
    assert.equal(simResult.status, 'Simulated launch');

    const live = launcher({ sim: false });
    live.bot.updateConfig({ source: 'meta', minMetaScore: 3, cooldownMinutes: 1, subWalletCount: 0 });
    const alert = await live.bot.runOnce({ manual: true, bypassCooldown: true });
    assert.equal(live.liveCalls.length, 0);
    assert.equal(alert.launched, false);
    assert.equal(alert.action, 'alert');
    assert.equal(alert.status, LIVE_STATUS);
    assert.equal(live.bot.snapshot().liveArmed, false);
  });

  test('switching back to SIM disarms live auto-launch', () => {
    const { bot, setSim } = launcher({ sim: false });
    bot.setLiveArmed(true, { confirm: true });
    assert.equal(bot.snapshot().liveArmed, true);
    setSim(true);
    const row = bot.noteSimulationMode(true);
    assert.equal(bot.snapshot().liveArmed, false);
    assert.equal(row.disarmed, true);
    assert.match(row.reason, /mode switched to simulation/);
    assert.throws(() => bot.setLiveArmed(true, { confirm: true }), /LIVE mode/);
  });

  test('editable caps default to 2, 2, and 5 and reject an over-cap buy', () => {
    const fresh = normalizeConfig({});
    assert.equal(fresh.maxDevSol, 2);
    assert.equal(fresh.maxSubSol, 2);
    assert.equal(fresh.maxTotalSol, 5);
    assert.equal(fresh.devBuySol, 0.05);
    const edited = normalizeConfig({
      maxDevSol: 1,
      maxSubSol: 0.5,
      maxTotalSol: 1.2,
      devBuySol: 0.4,
      subWalletCount: 1,
      subWalletBuySol: 0.4
    });
    assert.equal(edited.maxDevSol, 1);
    assert.equal(edited.devBuySol, 0.4);
    assert.equal(edited.subWalletBuySol, 0.4);
    assert.throws(() => normalizeConfig({ maxDevSol: 0.01, devBuySol: 0.05, subWalletCount: 0 }), /devBuySol/);
    assert.throws(() => normalizeConfig({ maxDevSol: 3, maxSubSol: 1, maxTotalSol: 2, devBuySol: 0.05, subWalletCount: 0 }), /overall per-launch cap/);
    assert.throws(() => normalizeConfig({ maxTotalSol: 1001, devBuySol: 0.05, subWalletCount: 0 }), /maxTotalSol/);
    assert.throws(
      () => assertAutoLaunchCaps(
        { devBuySol: 3, subWalletBuys: [1], maxDevSol: 2, maxSubSol: 2, maxTotalSol: 5 }
      ),
      /master buy 3 SOL exceeds the 2 SOL/
    );
    assert.throws(
      () => assertAutoLaunchCaps(
        { devBuySol: 0.1, subWalletBuys: [2.5], maxDevSol: 2, maxSubSol: 2, maxTotalSol: 5 }
      ),
      /sub-wallet #1 buy 2.5 SOL exceeds the 2 SOL/
    );
    assert.throws(
      () => assertAutoLaunchCaps(
        { devBuySol: 2, subWalletBuys: [2, 2], maxDevSol: 2, maxSubSol: 2, maxTotalSol: 5 }
      ),
      /exceeds the 5 SOL overall/
    );
    const manual = requireLaunchAmounts({
      devSolBuy: 9,
      subWalletBuys: [3],
      jitoTipSol: 0.001,
      simulation: false
    });
    assert.equal(manual.devSolBuy, 9);
    assert.equal(manual.subWalletBuys[0], 3);
  });

  test('a live cycle refuses caps, readiness, balance, leaked wallets, cooldown, and the daily cap', async () => {
    const harness = launcher({ sim: false });
    harness.bot.setLiveArmed(true, { confirm: true });
    harness.bot.updateConfig({
      source: 'meta',
      minMetaScore: 3,
      cooldownMinutes: 30,
      maxLaunchesPerDay: 1,
      devBuySol: 0.4,
      subWalletCount: 1,
      subWalletBuySol: 0.25,
      maxDevSol: 1,
      maxSubSol: 1,
      maxTotalSol: 2
    });

    const oversized = await executeLiveLaunch({
      name: 'Big',
      symbol: 'BIG',
      devBuySol: 1.5,
      subWalletBuys: [0.1],
      launchMode: 'jito',
      maxDevSol: 1,
      maxSubSol: 1,
      maxTotalSol: 2
    }, {
      isSimulation: () => false,
      walletAddresses: () => ({ master: MASTER, subs: [SUB] }),
      launchBundle: async () => { throw new Error('network should not be called'); }
    });
    assert.equal(oversized.launched, false);
    assert.equal(oversized.fatal, false);
    assert.match(oversized.reason, /master buy 1.5 SOL exceeds the 1 SOL/);

    const short = launcher({
      sim: false,
      balances: async () => ({ master: { address: MASTER, sol: 0.01 }, subs: [{ address: SUB, sol: 10 }] })
    });
    short.bot.setLiveArmed(true, { confirm: true });
    short.bot.updateConfig({ source: 'meta', minMetaScore: 3, cooldownMinutes: 1, subWalletCount: 0, devBuySol: 0.4 });
    const balance = await short.bot.runOnce({ manual: true });
    assert.equal(short.liveCalls.length, 0);
    assert.match(balance.reason, /master has 0.01 SOL and needs/);
    assert.match(balance.reason, /before the launch is built/);
    assert.equal(short.bot.snapshot().liveArmed, true);

    const unread = launcher({
      sim: false,
      readiness: async () => ({ ready: false, blockers: ['RPC is not reachable'] })
    });
    unread.bot.setLiveArmed(true, { confirm: true });
    unread.bot.updateConfig({ source: 'meta', minMetaScore: 3, cooldownMinutes: 1, subWalletCount: 0 });
    const blocked = await unread.bot.runOnce({ manual: true });
    assert.equal(unread.liveCalls.length, 0);
    assert.match(blocked.reason, /RPC is not reachable/);
    assert.equal(unread.bot.snapshot().liveArmed, true);

    const leaked = launcher({
      sim: false,
      addresses: () => ({ master: LEAKED, subs: [LEAKED_SUBS[0]] })
    });
    leaked.bot.setLiveArmed(true, { confirm: true });
    leaked.bot.updateConfig({ source: 'meta', minMetaScore: 3, cooldownMinutes: 1, subWalletCount: 0 });
    const leakedResult = await leaked.bot.runOnce({ manual: true });
    assert.equal(leaked.liveCalls.length, 0);
    assert.match(leakedResult.reason, new RegExp(LEAKED));
    assert.match(leakedResult.reason, /blocklisted/);

    const leakedSub = launcher({
      sim: false,
      addresses: () => ({ master: MASTER, subs: [LEAKED_SUBS[2]] })
    });
    leakedSub.bot.setLiveArmed(true, { confirm: true });
    leakedSub.bot.updateConfig({ source: 'meta', minMetaScore: 3, cooldownMinutes: 1, subWalletCount: 0 });
    const subResult = await leakedSub.bot.runOnce({ manual: true });
    assert.equal(leakedSub.liveCalls.length, 0);
    assert.match(subResult.reason, new RegExp(LEAKED_SUBS[2]));

    harness.bot.updateConfig({ maxLaunchesPerDay: 4 });
    const first = await harness.bot.runOnce({ manual: true });
    assert.equal(first.launched, true);
    assert.equal(first.status, 'Live launch');
    assert.notEqual(first.status, 'Simulated launch');
    assert.equal(harness.bundleCalls.length, 1);
    assert.equal(harness.bundleCalls[0].simulationOnly, false);
    assert.equal(harness.bundleCalls[0].devSolBuy, 0.4);
    assert.deepEqual(harness.bundleCalls[0].subWalletBuys, [0.25]);
    harness.setNow(T0 + 60 * 1000);
    const cooled = await harness.bot.runOnce({ manual: true });
    assert.equal(cooled.launched, false);
    assert.match(cooled.reason, /cooldown/);
    assert.equal(harness.bundleCalls.length, 1);

    harness.bot.updateConfig({ maxLaunchesPerDay: 1 });
    const capped = await harness.bot.runOnce({ manual: true, bypassCooldown: true });
    assert.equal(capped.launched, false);
    assert.match(capped.reason, /daily max 1 reached/);
    assert.equal(harness.bundleCalls.length, 1);
    assert.equal(harness.bot.snapshot().todayLiveCount, 1);
    assert.equal(harness.bot.snapshot().liveArmed, true);
  });

  test('all gates open on the real launch path, and a fatal error disarms', async () => {
    const harness = launcher({ sim: false });
    harness.bot.setLiveArmed(true, { confirm: true });
    harness.bot.updateConfig({
      source: 'meta',
      minMetaScore: 3,
      launchMode: 'jito',
      cooldownMinutes: 1,
      maxLaunchesPerDay: 4,
      devBuySol: 0.33,
      subWalletCount: 1,
      subWalletBuySol: 0.2,
      maxDevSol: 1,
      maxSubSol: 1,
      maxTotalSol: 2
    });
    const stopped = await harness.bot.runOnce({ manual: false });
    assert.equal(stopped.launched, false);
    assert.equal(stopped.reason, 'stopped');
    assert.equal(harness.liveCalls.length, 0);

    const result = await harness.bot.runOnce({ manual: true });
    assert.equal(result.launched, true);
    assert.equal(result.status, 'Live launch');
    assert.match(result.reason, /^Live /);
    assert.equal(harness.bundleCalls[0].devSolBuy, 0.33);
    assert.deepEqual(harness.bundleCalls[0].subWalletBuys, [0.2]);
    assert.equal(harness.bundleCalls[0].tokenSymbol, result.symbol);
    assert.equal(harness.notes.length, 1);
    assert.equal(harness.notes[0].simulated, false);
    assert.equal(harness.safety.isSimLaunch(result.mint), false);
    const stored = JSON.parse(fs.readFileSync(harness.launchedFile, 'utf8'));
    assert.equal(stored.mints.includes(result.mint), true);
    assert.equal(stored.simulated[result.mint], undefined);
    assert.equal(harness.tracked[0], result.mint);
    assert.equal(harness.ladderConfigured(), false);
    assert.equal(harness.sells.length, 0);
    assert.equal(result.exitLadderArmed, false);
    assert.match(harness.bot.snapshot().launches[0].exitNote, /simulation-only/);
    assert.match(harness.bot.snapshot().launches[0].exitNote, /manual trading desk/);
    assert.equal(harness.bot.snapshot().launches[0].simulation, false);
    assert.equal(harness.bot.snapshot().spend.devSol, 0.33);
    assert.equal(harness.bot.snapshot().spend.maxTotalSol, 2);

    const fatal = launcher({ sim: false, failBundle: 'bundle exploded' });
    fatal.bot.setLiveArmed(true, { confirm: true });
    fatal.bot.updateConfig({ source: 'meta', minMetaScore: 3, cooldownMinutes: 1, subWalletCount: 0, devBuySol: 0.05 });
    const failed = await fatal.bot.runOnce({ manual: true });
    assert.equal(failed.launched, false);
    assert.equal(failed.disarmed, true);
    assert.match(failed.reason, /disarmed/);
    assert.match(failed.reason, /bundle exploded/);
    assert.equal(fatal.bot.snapshot().liveArmed, false);
    fatal.setNow(T0 + 2 * 60 * 1000);
    const after = await fatal.bot.runOnce({ manual: true });
    assert.equal(after.action, 'alert');
    assert.equal(after.status, LIVE_STATUS);
    assert.equal(fatal.bundleCalls.length, 1);
  });

  test('a blacklisted dev is still skipped, and the leaked subs cannot be funded or used to launch', async () => {
    const harness = launcher({
      sim: false,
      listVampCandidates: async () => [{
        tokenAddress: 'RugMint',
        name: 'Rug',
        symbol: 'RUG',
        mcap: 25000,
        liquidityUsd: 12000,
        volume24h: 20000
      }],
      assessMint: async () => ({ ok: false, reason: 'dev blacklisted' }),
      loadMeta: async () => ({ windows: { '1h': [] } })
    });
    harness.bot.setLiveArmed(true, { confirm: true });
    harness.bot.updateConfig({ source: 'vamp', minMcap: 1000, minLiquidity: 1000, minVolume: 1000, cooldownMinutes: 1 });
    const skipped = await harness.bot.runOnce({ manual: true });
    assert.equal(skipped.launched, false);
    assert.match(skipped.reason, /blacklisted/);
    assert.equal(harness.liveCalls.length, 0);
    assert.equal(harness.bot.snapshot().liveArmed, true);

    assert.equal(BLOCKED_ADDRESSES[0], LEAKED);
    for (const address of LEAKED_SUBS) {
      assert.equal(BLOCKED_ADDRESSES.includes(address), true);
      assert.equal(isBlockedAddress(address), true);
      assert.throws(() => assertSpendAllowed(address, 'fund'), /blocklisted/);
      assert.throws(() => assertSpendAllowed(address, 'launch'), /blocklisted/);
    }
    assert.equal(isBlockedAddress(MASTER), false);
  });

  test('the panel keeps every existing input editable and adds the three cap fields', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
    const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
    const ids = [
      'autoLaunchSource',
      'autoLaunchLaunchMode',
      'autoLaunchCooldown',
      'autoLaunchMaxDay',
      'autoLaunchInterval',
      'autoLaunchMetaScore',
      'autoLaunchDevSol',
      'autoLaunchSubCount',
      'autoLaunchSubSol',
      'autoLaunchMinMcap',
      'autoLaunchMinLiq',
      'autoLaunchMinVol',
      'autoLaunchMaxDevSol',
      'autoLaunchMaxSubSol',
      'autoLaunchMaxTotalSol',
      'autoLaunchArm',
      'liveAutoLaunchBanner'
    ];
    for (const id of ids) {
      assert.match(html, new RegExp(`id="${id}"`));
    }
    for (const id of ['autoLaunchCooldown', 'autoLaunchDevSol', 'autoLaunchMaxDevSol', 'autoLaunchMaxTotalSol']) {
      const tag = html.match(new RegExp(`<(?:input|select) id="${id}"[^>]*>`));
      assert.ok(tag, id);
      assert.equal(tag[0].includes('disabled'), false);
    }
    assert.match(html, /LIVE AUTO-LAUNCH ARMED/);
    assert.match(html, /Selective Vamps/);
    assert.match(html, /Meta Originals/);
    assert.match(app, /maxDevSol: Number\(autoLaunchField\('autoLaunchMaxDevSol'\)\)/);
    assert.match(app, /devBuySol: Number\(autoLaunchField\('autoLaunchDevSol'\)\)/);
    assert.match(app, /cooldownMinutes: Number\(autoLaunchField\('autoLaunchCooldown'\)\)/);
    assert.match(app, /window\.confirm\(`Arm LIVE auto-launch\?/);
    assert.match(app, /logTerminal\(`\[Auto-Launch\]/);
    assert.match(server, /app\.post\('\/api\/auto-launch\/arm'/);
    assert.match(server, /noteSimulationMode\(true\)/);
    assert.match(server, /Auto-launch: off/);
    assert.equal(server.includes("disabled: true"), false);
  });
});
