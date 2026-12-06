const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('node:child_process');
const { Keypair, PublicKey } = require('@solana/web3.js');
const { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } = require('@solana/spl-token');
const config = require('../src/config');
const { requirePriorityFee } = require('../src/validation');
const { requiredMasterSol } = require('../src/liveReadiness');
const {
  fetchSingleVersionedTx,
  sendAndConfirmVersioned,
  setPortalPoster,
  UnconfirmedTransactionError
} = require('../src/portalTx');
const { createMutationLock } = require('../src/mutationLock');
const { tradeToasts } = require('../public/js/tradeToasts');
const {
  readMintTokenBalances,
  ataAddress,
  TOKEN_2022_PROGRAM
} = require('../src/tokenAccounts');
const { createSafetyChecks } = require('../src/safetyChecks');
const { WalletManager } = require('../src/walletManager');
const tradingEngine = require('../src/tradingEngine');
const walletManager = require('../src/walletManager');
const { setLiveTradingOverride } = require('../src/rpc');

const MINT = '9RSewUHPjcDhXtSJk97XsTMGbmNbeLQnfY7Y3az219t5';

function tokenAmountBuffer(raw) {
  const data = Buffer.alloc(165);
  data.writeBigUInt64LE(BigInt(raw), 64);
  return data;
}

describe('live desk fixes', { concurrency: false }, () => {
  test('priority fee defaults to 0.002 and boot still rejects a fee above 0.01', () => {
    assert.equal(config.PRIORITY_FEE_SOL, 0.002);
    assert.equal(config.MAX_PRIORITY_FEE_SOL, 0.01);
    assert.equal(requirePriorityFee(0.002), 0.002);
    assert.equal(requirePriorityFee(0.01), 0.01);
    assert.throws(() => requirePriorityFee(0.02), /0\.01/);
    const expected = Math.round((0.05 + config.DEFAULT_JITO_TIP + config.PRIORITY_FEE_SOL + 0.04) * 1e9) / 1e9;
    assert.equal(requiredMasterSol(), expected);
    const configPath = path.join(__dirname, '..', 'src', 'config.js');
    const tooHigh = spawnSync(process.execPath, ['-e', `
      process.env.PRIORITY_FEE_SOL = '0.02';
      try { require(${JSON.stringify(configPath)}); process.exit(2); }
      catch (err) { process.stdout.write(err.message); }
    `], { encoding: 'utf8' });
    assert.equal(tooHigh.status, 0, tooHigh.stderr);
    assert.match(tooHigh.stdout, /PRIORITY_FEE_SOL/);
    assert.match(tooHigh.stdout, /0\.01/);
    const ok = spawnSync(process.execPath, ['-e', `
      process.env.PRIORITY_FEE_SOL = '0.002';
      const config = require(${JSON.stringify(configPath)});
      if (config.PRIORITY_FEE_SOL !== 0.002 || config.MAX_PRIORITY_FEE_SOL < 0.002) process.exit(2);
      process.stdout.write('ok');
    `], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout, 'ok');
  });

  test('a Token-2022 balance is read when the classic ATA is empty', async () => {
    const owner = Keypair.generate().publicKey.toBase58();
    const classic = ataAddress(owner, MINT, TOKEN_PROGRAM_ID);
    const next = ataAddress(owner, MINT, TOKEN_2022_PROGRAM_ID);
    assert.notEqual(classic, next);
    const connection = {
      async getAccountInfo() {
        return { owner: TOKEN_2022_PROGRAM_ID };
      },
      async getTokenSupply() {
        return { value: { uiAmountString: '1000000000', decimals: 6 } };
      },
      async getMultipleAccountsInfo(keys) {
        return keys.map(key => {
          if (key.toBase58() === next) return { data: tokenAmountBuffer(24470000000000) };
          return null;
        });
      }
    };
    const balances = await readMintTokenBalances(connection, [owner], MINT);
    assert.equal(balances.get(owner).ui, 24470000);
    assert.equal(balances.get(owner).programId, TOKEN_2022_PROGRAM);
  });

  test('rent reclaim asks both token programs and closes a Token-2022 account with that program', async () => {
    const file = path.join(os.tmpdir(), `reclaim-2022-${process.pid}.json`);
    const programs = [];
    const closedPrograms = [];
    const manager = new WalletManager({ dataFile: file, simulationMode: false, skipInit: true });
    manager.masterWallet = Keypair.generate();
    manager.subWallets = [];
    manager.connection = {
      async getParsedTokenAccountsByOwner(owner, filter) {
        const program = filter.programId.toBase58();
        programs.push(program);
        if (program !== TOKEN_2022_PROGRAM) return { value: [] };
        return {
          value: [{
            pubkey: Keypair.generate().publicKey,
            account: {
              lamports: 2039280,
              data: {
                parsed: {
                  info: {
                    tokenAmount: { uiAmount: 0 },
                    mint: MINT
                  }
                }
              }
            }
          }]
        };
      },
      async getLatestBlockhash() {
        return { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 50 };
      },
      async sendTransaction(tx) {
        closedPrograms.push(tx.instructions[0].programId.toBase58());
        return 'sig-close';
      },
      async confirmTransaction() {
        return { value: { err: null } };
      }
    };
    try {
      const result = await manager.reclaimRentAndRewards();
      assert.equal(result.success, true);
      assert.equal(result.accountsClosed, 1);
      assert.ok(programs.includes(TOKEN_PROGRAM_ID.toBase58()));
      assert.ok(programs.includes(TOKEN_2022_PROGRAM));
      assert.deepEqual(closedPrograms, [TOKEN_2022_PROGRAM]);
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  test('a live launch record is not kept as simulated, and an on-chain mint drops a bad sim label', async () => {
    const file = path.join(os.tmpdir(), `launched-${process.pid}.json`);
    const mint = Keypair.generate().publicKey.toBase58();
    let owner = null;
    const api = createSafetyChecks({
      launchedFile: file,
      blacklistFile: path.join(os.tmpdir(), `black-${process.pid}.json`),
      fetchJson: async () => { throw new Error('offline'); },
      originLookup: async () => ({ status: 'unknown', reason: 'offline' }),
      candleLookup: async () => null,
      persistTape: false,
      connection: {
        async getAccountInfo() {
          return owner ? { owner } : null;
        }
      }
    });
    api.noteOwnLaunch(mint, { simulated: true, symbol: 'PAPER', name: 'Paper' });
    assert.equal(api.isSimLaunch(mint), true);
    const paper = await api.report(mint);
    assert.equal(paper.simulated, true);
    assert.match(paper.label, /Simulated launch/);

    api.noteOwnLaunch(mint, { simulated: false, symbol: 'LIVE', name: 'Live' });
    assert.equal(api.isSimLaunch(mint), false);

    owner = TOKEN_2022_PROGRAM_ID;
    api.noteOwnLaunch(mint, { simulated: true, symbol: 'STALE' });
    const cleared = await api.report(mint);
    assert.equal(api.isSimLaunch(mint), false);
    assert.notEqual(cleared.simulated, true);
    assert.notEqual(cleared.label, 'Simulated launch — not on-chain');
    fs.rmSync(file, { force: true });
  });

  test('live buys refuse a missing mint and a wallet that cannot cover fee, rent, and buffer', async () => {
    walletManager.setSimulationMode(false);
    setLiveTradingOverride('allow');
    tradingEngine.connectPumpPortal = () => {};
    tradingEngine.onMintChange = () => {};
    const address = walletManager.masterWallet.publicKey.toBase58();
    const mint = Keypair.generate().publicKey.toBase58();
    tradingEngine.setActiveToken(mint);
    const originalFetch = tradingEngine.portalFetch;
    const originalCheck = tradingEngine.liveMintCheck;
    let fetched = 0;
    tradingEngine.portalFetch = async () => {
      fetched += 1;
      throw new Error('portal should not be called');
    };
    tradingEngine.liveMintCheck = async () => 'This mint was not found on-chain. Load a real CA to trade live.';
    walletManager.liveBalanceCache = { at: Date.now(), key: 'desk', values: { [address]: 0.056 }, error: null };
    try {
      await assert.rejects(
        () => tradingEngine.executeBuy({ solAmount: 0.05, walletAddresses: [address], manual: true }),
        /not found on-chain/
      );
      assert.equal(fetched, 0);

      tradingEngine.liveMintCheck = async () => null;
      const poor = await tradingEngine.executeBuy({ solAmount: 0.05, walletAddresses: [address], manual: true });
      assert.equal(fetched, 0);
      assert.equal(poor.success, false);
      assert.match(poor.results[0].status, /Insufficient SOL/);
      assert.match(poor.results[0].status, /0\.056/);
      assert.match(poor.error, /Insufficient SOL/);
    } finally {
      tradingEngine.portalFetch = originalFetch;
      tradingEngine.liveMintCheck = originalCheck;
      setLiveTradingOverride(null);
      walletManager.setSimulationMode(true);
      walletManager.invalidateLiveBalances();
    }
  });

  test('seeded Token-2022 holdings are valued from the curve', async () => {
    walletManager.setSimulationMode(false);
    setLiveTradingOverride('allow');
    tradingEngine.connectPumpPortal = () => {};
    tradingEngine.onMintChange = () => {};
    const mint = Keypair.generate().publicKey.toBase58();
    const master = walletManager.masterWallet.publicKey.toBase58();
    tradingEngine.setActiveToken(mint);
    tradingEngine.seededMint = null;
    tradingEngine.curve = { mint, priceSol: 0.0000001, complete: false, progressPct: 3, realSol: 1.2 };
    const originalRead = walletManager.connection.getMultipleAccountsInfo;
    const originalInfo = walletManager.connection.getAccountInfo;
    const originalSupply = walletManager.connection.getTokenSupply;
    walletManager.connection.getAccountInfo = async () => ({ owner: TOKEN_2022_PROGRAM_ID });
    walletManager.connection.getTokenSupply = async () => ({ value: { uiAmountString: '1000000000', decimals: 6 } });
    walletManager.connection.getMultipleAccountsInfo = async (keys) => keys.map(key => {
      const text = key.toBase58 ? key.toBase58() : '';
      if (text === master || text === walletManager.masterWallet.publicKey.toBase58()) {
        return { lamports: 1_000_000_000 };
      }
      if (text === ataAddress(master, mint, TOKEN_2022_PROGRAM_ID)) {
        return { data: tokenAmountBuffer(24_470_000_000_000) };
      }
      return { lamports: 50_000_000 };
    });
    const pumpfun = require('../src/pumpfun');
    const originalDex = pumpfun.getTokenDexInfo;
    pumpfun.getTokenDexInfo = async () => null;
    try {
      const stats = await tradingEngine.getLiveStats();
      const row = stats.wallets.find(item => item.address === master);
      assert.equal(row.tokens, 24470000);
      assert.ok(row.currentValue > 0);
      assert.equal(Number(row.currentValue.toFixed(4)), Number((24470000 * 0.0000001).toFixed(4)));
    } finally {
      walletManager.connection.getMultipleAccountsInfo = originalRead;
      walletManager.connection.getAccountInfo = originalInfo;
      walletManager.connection.getTokenSupply = originalSupply;
      pumpfun.getTokenDexInfo = originalDex;
      setLiveTradingOverride(null);
      walletManager.setSimulationMode(true);
      tradingEngine.curve = null;
      tradingEngine.seededMint = null;
    }
  });

  test('rebroadcasts the same bytes until the blockhash expires, then checks history', async () => {
    const raw = Buffer.from([9, 9, 9]);
    const sends = [];
    let height = 100;
    const history = [];
    const connection = {
      async getLatestBlockhash() {
        return { blockhash: 'newer', lastValidBlockHeight: 105 };
      },
      async getBlockHeight() {
        return height;
      },
      async sendRawTransaction(bytes, opts) {
        sends.push({ bytes, skipPreflight: opts.skipPreflight });
        return 'sig-rebroadcast';
      },
      async getSignatureStatuses(sigs, cfg) {
        history.push(cfg || null);
        assert.equal(sigs[0], 'sig-rebroadcast');
        if (cfg && cfg.searchTransactionHistory) {
          return { value: [{ err: null, confirmationStatus: 'confirmed', confirmations: 1 }] };
        }
        return { value: [null] };
      }
    };
    const signature = await sendAndConfirmVersioned(connection, {
      serialize: () => raw,
      message: { recentBlockhash: 'portal-hash' }
    }, {
      now: () => 0,
      sleep: async () => { height += 3; }
    });
    assert.equal(signature, 'sig-rebroadcast');
    assert.ok(sends.length >= 2);
    assert.equal(sends[0].skipPreflight, false);
    assert.ok(sends.slice(1).every(row => row.skipPreflight === true));
    assert.ok(sends.every(row => row.bytes === raw));
    assert.equal(history.some(cfg => cfg && cfg.searchTransactionHistory === true), true);
  });

  test('a dropped send is unconfirmed until a later status lands it', async () => {
    walletManager.setSimulationMode(false);
    setLiveTradingOverride('allow');
    tradingEngine.connectPumpPortal = () => {};
    tradingEngine.onMintChange = () => {};
    const address = walletManager.masterWallet.publicKey.toBase58();
    const mint = Keypair.generate().publicKey.toBase58();
    tradingEngine.setActiveToken(mint);
    tradingEngine.positions.clear();
    const originalFetch = tradingEngine.portalFetch;
    const originalCheck = tradingEngine.liveMintCheck;
    const originalFill = tradingEngine.confirmedFill;
    const events = [];
    const originalBroadcaster = tradingEngine.wsBroadcaster;
    tradingEngine.wsBroadcaster = (msg) => events.push(msg);
    tradingEngine.liveMintCheck = async () => null;
    tradingEngine.reconcileDelayMs = 60000;
    tradingEngine.unconfirmedFills = [];
    walletManager.liveBalanceCache = { at: Date.now(), key: 'late', values: { [address]: 2 }, error: null };
    walletManager.connection.getLatestBlockhash = async () => ({ blockhash: 'h', lastValidBlockHeight: 5 });
    walletManager.connection.getBlockHeight = async () => 9;
    walletManager.connection.sendRawTransaction = async () => 'sig-late';
    walletManager.connection.getSignatureStatuses = async () => ({ value: [null] });
    tradingEngine.portalFetch = async () => ({
      sign() {},
      serialize() { return Buffer.from([1]); },
      message: { recentBlockhash: 'h' }
    });
    try {
      const bought = await tradingEngine.executeBuy({ solAmount: 0.05, walletAddresses: [address], manual: true });
      assert.equal(bought.results[0].status, 'Unconfirmed');
      assert.equal(bought.results[0].unconfirmed, true);
      assert.equal(bought.results[0].txSignature, 'sig-late');
      tradingEngine.confirmedFill = async () => ({ solDelta: 0.05, delta: 1000, postUi: 1000 });
      walletManager.connection.getSignatureStatuses = async () => ({
        value: [{ confirmationStatus: 'confirmed', err: null, confirmations: 1 }]
      });
      const settled = await tradingEngine.reconcileUnconfirmed();
      assert.equal(settled.landed, 1);
      assert.equal(tradingEngine.positions.get(address).tokens, 1000);
      assert.equal(events.some(event => event.type === 'TRADE_RECONCILED' && event.payload.status === 'confirmed'), true);
      assert.equal(events.some(event => event.type === 'PUBLIC_TRADE' && event.payload.signature === 'sig-late'), true);
    } finally {
      if (tradingEngine.reconcileTimer) clearTimeout(tradingEngine.reconcileTimer);
      tradingEngine.portalFetch = originalFetch;
      tradingEngine.liveMintCheck = originalCheck;
      tradingEngine.confirmedFill = originalFill;
      tradingEngine.wsBroadcaster = originalBroadcaster;
      tradingEngine.unconfirmedFills = [];
      delete walletManager.connection.getLatestBlockhash;
      delete walletManager.connection.getBlockHeight;
      delete walletManager.connection.sendRawTransaction;
      delete walletManager.connection.getSignatureStatuses;
      setLiveTradingOverride(null);
      walletManager.setSimulationMode(true);
      walletManager.invalidateLiveBalances();
    }
  });

  test('per-wallet buys run together and a zero-balance 100% sell is explicit', async () => {
    walletManager.setSimulationMode(false);
    setLiveTradingOverride('allow');
    tradingEngine.connectPumpPortal = () => {};
    tradingEngine.onMintChange = () => {};
    const first = walletManager.masterWallet.publicKey.toBase58();
    const second = walletManager.subWallets[0].publicKey.toBase58();
    const mint = Keypair.generate().publicKey.toBase58();
    tradingEngine.setActiveToken(mint);
    const originalFetch = tradingEngine.portalFetch;
    const originalCheck = tradingEngine.liveMintCheck;
    const originalFill = tradingEngine.confirmedFill;
    const originalChain = tradingEngine.onChainTokenUi;
    tradingEngine.liveMintCheck = async () => null;
    tradingEngine.confirmedFill = async () => ({ solDelta: 0.05, delta: 10, postUi: 10 });
    walletManager.liveBalanceCache = {
      at: Date.now(),
      key: 'parallel',
      values: { [first]: 2, [second]: 2 },
      error: null
    };
    let started = 0;
    let releaseBoth;
    const both = new Promise(resolve => { releaseBoth = resolve; });
    walletManager.connection.getLatestBlockhash = async () => ({ blockhash: 'h', lastValidBlockHeight: 1000 });
    walletManager.connection.getBlockHeight = async () => 1;
    walletManager.connection.sendRawTransaction = async () => {
      started += 1;
      if (started === 2) releaseBoth();
      if (started === 1) await both;
      return `sig-${started}`;
    };
    walletManager.connection.getSignatureStatuses = async () => ({
      value: [{ err: null, confirmationStatus: 'confirmed', confirmations: 1 }]
    });
    const bodies = [];
    tradingEngine.portalFetch = async (body) => {
      bodies.push(body);
      return { sign() {}, serialize() { return Buffer.from([2]); }, message: { recentBlockhash: 'h' } };
    };
    try {
      const bought = await Promise.race([
        tradingEngine.executeBuy({ solAmount: 0.05, walletAddresses: [first, second], manual: true }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('buys stayed serial')), 1500))
      ]);
      assert.equal(bought.results.length, 2);
      assert.deepEqual(bought.results.map(row => row.address), [first, second]);
      assert.ok(bought.results.every(row => row.status === 'Success'));
      assert.ok(bodies.every(body => body.priorityFee === 0.002));

      tradingEngine.zeroBalanceDelayMs = 0;
      tradingEngine.positions.set(first, { tokens: 40, solInvested: 0.05, costKnown: true });
      let reads = 0;
      tradingEngine.onChainTokenUi = async () => {
        reads += 1;
        return 0;
      };
      tradingEngine.portalFetch = async () => { throw new Error('should not sell'); };
      const sold = await tradingEngine.executeSell({ pct: 100, walletAddresses: [first] });
      assert.equal(reads, 3);
      assert.match(sold.results[0].status, /recorded position is 40/);
      assert.equal(sold.success, false);

      tradingEngine.positions.set(first, { tokens: 0, solInvested: 0, costKnown: true });
      const skipped = await tradingEngine.executeSell({ pct: 100, walletAddresses: [first] });
      assert.equal(skipped.noop, true);
      assert.match(skipped.results[0].status, /^Skipped:/);
    } finally {
      tradingEngine.portalFetch = originalFetch;
      tradingEngine.liveMintCheck = originalCheck;
      tradingEngine.confirmedFill = originalFill;
      tradingEngine.onChainTokenUi = originalChain;
      delete walletManager.connection.getLatestBlockhash;
      delete walletManager.connection.getBlockHeight;
      delete walletManager.connection.sendRawTransaction;
      delete walletManager.connection.getSignatureStatuses;
      setLiveTradingOverride(null);
      walletManager.setSimulationMode(true);
      walletManager.invalidateLiveBalances();
    }
  });

  test('PumpPortal 400 includes the response and trade fields, and a bad amount never sends', async () => {
    const logs = [];
    const original = console.error;
    console.error = (...args) => logs.push(args.join(' '));
    const wallet = 'SecretWalletKeyShouldNotAppear';
    const longText = `Bad Request: ${'x'.repeat(600)}`;
    let posts = 0;
    setPortalPoster(async () => {
      posts += 1;
      return { status: 400, data: Buffer.from(longText) };
    });
    try {
      await assert.rejects(
        () => fetchSingleVersionedTx({
          publicKey: wallet,
          action: 'buy',
          mint: 'not-a-mint',
          amount: 0.05,
          pool: 'pump'
        }),
        /mint is invalid/
      );
      assert.equal(posts, 0);
      await assert.rejects(
        () => fetchSingleVersionedTx({
          publicKey: wallet,
          action: 'buy',
          mint: MINT,
          amount: 0,
          pool: 'pump'
        }),
        /amount/
      );
      assert.equal(posts, 0);
      await assert.rejects(
        () => fetchSingleVersionedTx({
          publicKey: wallet,
          action: 'buy',
          mint: MINT,
          amount: 0.05,
          pool: 'auto'
        }),
        (err) => {
          assert.match(err.message, /400/);
          assert.match(err.message, /Bad Request/);
          assert.ok(err.message.includes(longText));
          assert.match(err.message, /action=buy/);
          assert.match(err.message, new RegExp(MINT));
          assert.match(err.message, /amount=0\.05/);
          assert.match(err.message, /pool=auto/);
          assert.equal(err.message.includes(wallet), false);
          return true;
        }
      );
      assert.equal(posts, 1);
      assert.equal(logs.some(line => line.includes(longText) && line.includes('action=buy') && !line.includes(wallet)), true);
    } finally {
      console.error = original;
      setPortalPoster(null);
    }
  });

  test('wallet locks are per wallet, global work rejects them, and a watchdog releases a hang', async () => {
    const logs = [];
    const locks = createMutationLock({ watchdogMs: 30, log: (line) => logs.push(line) });
    const sub2 = locks.tryWallets(['sub-2'], 'sell');
    assert.equal(sub2.ok, true);
    const sub4 = locks.tryWallets(['sub-4'], 'buy');
    assert.equal(sub4.ok, true);
    const again = locks.tryWallets(['sub-2', 'sub-4'], 'buy');
    assert.equal(again.ok, false);
    assert.match(again.error, /Sell on sub-2 is already running \(\d+s\)/);
    const launch = locks.tryGlobal('launch');
    assert.equal(launch.ok, false);
    assert.match(launch.error, /sub-2/);
    sub2.release();
    sub4.release();
    const open = locks.tryGlobal('disperse');
    assert.equal(open.ok, true);
    const blocked = locks.tryWallets(['sub-4'], 'buy');
    assert.match(blocked.error, /Disperse is already running \(\d+s\)/);
    open.release();

    const hung = locks.tryWallets(['sub-4'], 'buy');
    assert.equal(hung.ok, true);
    await new Promise(resolve => setTimeout(resolve, 80));
    const after = locks.tryWallets(['sub-4'], 'sell');
    assert.equal(after.ok, true);
    hung.release();
    assert.equal(locks.tryWallets(['sub-4'], 'buy').ok, false);
    after.release();
    assert.match(logs.join('\n'), /Released Buy on sub-4/);
  });

  test('the chart panel has a copy button beside the active mint', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
    assert.match(html, /id="chartCopyCaBtn"/);
    assert.match(html, /data-fn="copyActiveMint"/);
    assert.match(html, /data-lucide="copy"/);
    assert.match(html, /id="chartCopyCaBtn"[^>]*style="display:none/);
    assert.match(app, /navigator\.clipboard\.writeText/);
    assert.match(app, /function fallbackCopyText/);
    assert.match(app, /paintChartCopyButton/);
    assert.match(app, /Copied/);
  });

  test('toasts follow each wallet and do not celebrate a failed or zero-SOL buy', () => {
    const failed = tradeToasts('Buy', {
      totalSpentSol: 0,
      results: [{ address: 'Sub4Wallet111111111111111111111111111111', solSpent: 0, status: 'Failed: PumpPortal trade-local failed (400): Bad Request' }]
    });
    assert.equal(failed.some(note => note.type === 'success'), false);
    assert.equal(failed.some(note => /Bought tokens/.test(note.text)), false);
    assert.match(failed[0].text, /failed/);
    assert.match(failed[0].text, /400/);
    const zero = tradeToasts('Buy', {
      totalSpentSol: 0,
      results: [{ address: 'WalletAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', solSpent: 0, status: 'Success' }]
    });
    assert.equal(zero[0].type, 'warning');
    assert.match(zero[0].text, /0 SOL/);
    const landed = tradeToasts('Buy', {
      results: [{ address: 'WalletBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', solSpent: 0.05, status: 'Success' }]
    });
    assert.equal(landed[0].type, 'success');
    assert.match(landed[0].text, /0\.05 SOL/);
  });

  test('an expired send with no landing throws unconfirmed', async () => {
    await assert.rejects(
      () => sendAndConfirmVersioned({
        async getLatestBlockhash() { return { lastValidBlockHeight: 1 }; },
        async getBlockHeight() { return 5; },
        async sendRawTransaction() { return 'sig-gone'; },
        async getSignatureStatuses() { return { value: [null] }; }
      }, { serialize: () => Buffer.from([3]) }, { now: () => 0, sleep: async () => {} }),
      (err) => err instanceof UnconfirmedTransactionError && err.signature === 'sig-gone' && err.unconfirmed === true
    );
  });
});
