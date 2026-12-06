const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { Keypair } = require('@solana/web3.js');
const { createRpcPool } = require('../src/rpc');
const { bondingCurvePda, BONDING_CURVE_DISCRIMINATOR, TRADE_EVENT_DISCRIMINATOR, CurveFeed, CHART_COMMITMENT } = require('../src/curveFeed');
const { PUMP_PROGRAM_ID } = require('../src/config');
const ChartFeed = require('../public/js/chartFeed');

const PROGRAM = PUMP_PROGRAM_ID;

function curveAccount(priceSol) {
  const tokenUi = 1_000_000;
  const solUi = priceSol * tokenUi;
  const buf = Buffer.alloc(49);
  BONDING_CURVE_DISCRIMINATOR.copy(buf, 0);
  buf.writeBigUInt64LE(BigInt(tokenUi * 1e6), 8);
  buf.writeBigUInt64LE(BigInt(Math.round(solUi * 1e9)), 16);
  buf.writeBigUInt64LE(793_100_000_000_000n, 24);
  buf.writeBigUInt64LE(5_000_000_000n, 32);
  buf.writeBigUInt64LE(1_000_000_000_000_000n, 40);
  buf[48] = 0;
  return buf;
}

function trackedCurve(api) {
  const mint = Keypair.generate().publicKey;
  const curve = bondingCurvePda(mint, PROGRAM);
  api.setWatch({ clients: 1, visible: true, mint: mint.toBase58() });
  return { mint, curve };
}

test('chart polling notices reserve bytes when the account length stays the same', async () => {
  const commitments = [];
  const seen = [];
  let n = 0;
  const first = curveAccount(0.00003);
  const second = curveAccount(0.00004);
  assert.equal(first.length, second.length);
  const api = createRpcPool({
    now: () => 0,
    sleep: async () => {},
    providers: [
      { name: 'Helius', httpUrl: 'https://h.example/unused', wsUrl: '', rps: Infinity }
    ],
    connect: () => ({
      async getMultipleAccountsInfo(_keys, commitment) {
        commitments.push(commitment);
        n += 1;
        return [{ lamports: 1, data: n === 1 ? first : second }];
      }
    })
  });
  const { curve } = trackedCurve(api);
  api.connection.onAccountChange(curve, (info) => seen.push(info.data.readBigUInt64LE(16).toString()), 'processed');
  await api.pollSubscriptions();
  await api.pollSubscriptions();
  assert.deepEqual(commitments, ['processed', 'processed']);
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0], seen[1]);
  await api.pollSubscriptions();
  assert.equal(seen.length, 2);
});

test('a stalled chart socket yields to the next provider and a cooled socket comes back', async () => {
  let clock = 0;
  const opened = [];
  const lines = [];
  const seen = [];
  let n = 0;
  const api = createRpcPool({
    now: () => clock,
    sleep: async () => {},
    log: (line) => lines.push(line),
    providers: [
      { name: 'Helius', httpUrl: 'https://h.example/unused', wsUrl: 'wss://h.example/unused', rps: Infinity },
      { name: 'QuickNode', httpUrl: 'https://q.example/unused', wsUrl: 'wss://q.example/unused', rps: Infinity }
    ],
    connect: (provider) => ({
      _rpcWebSocket: new EventEmitter(),
      async getMultipleAccountsInfo() {
        n += 1;
        return [{ lamports: 1, data: curveAccount(n === 1 ? 0.00003 : 0.00005) }];
      },
      onAccountChange() {
        opened.push(provider.name);
        return opened.length;
      },
      removeAccountChangeListener() {}
    })
  });
  const { curve } = trackedCurve(api);
  api.connection.onAccountChange(curve, (info) => seen.push(info.data.readBigUInt64LE(16).toString()), 'processed');
  assert.equal(opened[0], 'Helius');
  await api.pollSubscriptions();
  assert.equal(seen.length, 1);
  assert.equal(api.status().ws.provider, 'Helius');
  clock = 800;
  await api.pollSubscriptions();
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0], seen[1]);
  assert.equal(opened.at(-1), 'QuickNode');
  assert.equal(api.status().active, 'Helius');
  assert.equal(api.status().ws.provider, 'QuickNode');
  assert.equal(lines.some(line => line.includes('websocket stalled') && !line.includes('wss://') && !line.includes('api-key')), true);
  clock = 800 + 60_000 + 1;
  await api.pollSubscriptions();
  assert.equal(opened.at(-1), 'Helius');
  assert.equal(api.status().ws.provider, 'Helius');
});

test('chart sockets return to the preferred provider after its websocket cooldown', async () => {
  let clock = 0;
  const opened = [];
  const sockets = {};
  const api = createRpcPool({
    now: () => clock,
    sleep: async () => {},
    wsCooldownMs: 1000,
    providers: [
      { name: 'Helius', httpUrl: 'https://h.example/unused', wsUrl: 'wss://h.example/unused', rps: Infinity },
      { name: 'QuickNode', httpUrl: 'https://q.example/unused', wsUrl: 'wss://q.example/unused', rps: Infinity }
    ],
    connect: (provider) => {
      const ws = new EventEmitter();
      sockets[provider.name] = ws;
      return {
        _rpcWebSocket: ws,
        async getMultipleAccountsInfo() { return [null]; },
        onAccountChange() {
          opened.push(provider.name);
          return opened.length;
        },
        removeAccountChangeListener() {}
      };
    }
  });
  const { curve } = trackedCurve(api);
  api.connection.onAccountChange(curve, () => {}, 'processed');
  assert.equal(opened[0], 'Helius');
  sockets.Helius.emit('close');
  sockets.Helius.emit('close');
  sockets.Helius.emit('close');
  assert.equal(opened.at(-1), 'QuickNode');
  assert.equal(api.status().active, 'Helius');
  clock = 1001;
  await api.pollSubscriptions();
  assert.equal(opened.at(-1), 'Helius');
  assert.equal(api.status().ws.provider, 'Helius');
});

test('a chart poll that is rate limited reads the next provider without cooling the first', async () => {
  const calls = [];
  const seen = [];
  const api = createRpcPool({
    now: () => 0,
    sleep: async () => {},
    providers: [
      { name: 'Helius', httpUrl: 'https://h.example/unused', wsUrl: '', rps: Infinity },
      { name: 'QuickNode', httpUrl: 'https://q.example/unused', wsUrl: '', rps: Infinity }
    ],
    connect: (provider) => ({
      async getMultipleAccountsInfo() {
        calls.push(provider.name);
        if (provider.name === 'Helius') {
          const err = new Error('429 Too Many Requests');
          err.code = 429;
          throw err;
        }
        return [{ lamports: 4, data: Buffer.from([9, 9, 9, 9]) }];
      }
    })
  });
  const { curve } = trackedCurve(api);
  api.connection.onAccountChange(curve, (info) => seen.push(info.lamports), 'processed');
  await api.pollSubscriptions();
  assert.deepEqual(calls, ['Helius', 'QuickNode']);
  assert.deepEqual(seen, [4]);
  assert.equal(api.status().active, 'Helius');
  assert.equal(api.status().providers.find(row => row.name === 'Helius').healthy, true);
});

test('trade logs push a curve price immediately and a late snapshot does not rewind it', async () => {
  const prices = [];
  const commitments = [];
  let release = () => {};
  const gate = new Promise(resolve => { release = resolve; });
  const mint = Keypair.generate().publicKey;
  const user = Keypair.generate().publicKey;
  const connection = {
    onAccountChange(_key, _cb, commitment) {
      commitments.push(commitment);
      return 1;
    },
    onLogs(_key, _cb, commitment) {
      commitments.push(commitment);
      return 2;
    },
    removeAccountChangeListener() {},
    removeOnLogsListener() {},
    getAccountInfo(_key, commitment) {
      commitments.push(commitment);
      return gate.then(() => ({ data: curveAccount(0.00001) }));
    }
  };
  const feed = new CurveFeed({
    connection,
    programId: PROGRAM,
    isLive: () => true,
    onPrice: (tick) => prices.push(tick.priceSol)
  });
  feed.start();
  feed.setMint(mint.toBase58());
  assert.equal(CHART_COMMITMENT, 'processed');
  assert.ok(commitments.includes('processed'));
  const buf = Buffer.alloc(8 + 32 + 8 + 8 + 1 + 32 + 8 + 16);
  TRADE_EVENT_DISCRIMINATOR.copy(buf, 0);
  Buffer.from(mint.toBytes()).copy(buf, 8);
  buf.writeBigUInt64LE(2_000_000_000n, 40);
  buf.writeBigUInt64LE(1_000_000_000_000n, 48);
  buf[56] = 1;
  Buffer.from(user.toBytes()).copy(buf, 57);
  buf.writeBigInt64LE(1_700_000_000n, 89);
  buf.writeBigUInt64LE(50_000_000_000n, 97);
  buf.writeBigUInt64LE(1_000_000_000_000n, 105);
  feed.onLogs({ logs: [`Program data: ${buf.toString('base64')}`], signature: 'sig-1' });
  assert.equal(prices.length, 1);
  assert.ok(Math.abs(prices[0] - 0.00005) < 1e-12);
  release();
  await gate;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(prices, [0.00005]);
});

test('a Token-2022 mint still subscribes to its bonding curve when mint logs are rejected', () => {
  const mint = Keypair.generate().publicKey.toBase58();
  const keys = [];
  const commitments = [];
  const reads = [];
  const connection = {
    onAccountChange(key, _cb, commitment) {
      keys.push(key.toBase58());
      commitments.push(commitment);
      return 7;
    },
    onLogs(key, _cb, commitment) {
      keys.push(key.toBase58());
      commitments.push(commitment);
      if (key.toBase58() === mint) throw new Error('mentions rejected for Token-2022 mint');
      return 8;
    },
    removeAccountChangeListener() {},
    removeOnLogsListener() {},
    getAccountInfo(_key, commitment) {
      reads.push(commitment);
      return Promise.resolve(null);
    }
  };
  const feed = new CurveFeed({
    connection,
    programId: PROGRAM,
    isLive: () => true
  });
  feed.start();
  feed.setMint(mint);
  assert.equal(keys[0], bondingCurvePda(mint, PROGRAM).toBase58());
  assert.equal(feed.accountSub, 7);
  assert.equal(feed.logsSub, 8);
  assert.equal(feed.mintLogsSub, null);
  assert.deepEqual(commitments, ['processed', 'processed', 'processed']);
  assert.deepEqual(reads, ['processed']);
});

test('last chart tick age is hidden for a sim launch and shown for a live tick', () => {
  const live = ChartFeed.create();
  ChartFeed.watch(live, 1_000);
  assert.equal(ChartFeed.tickAge(live, 2_000), null);
  ChartFeed.consider(live, { price: 0.00002, reservePrice: 0.00002, onChain: true, now: 5_000, at: 5_000 });
  assert.equal(ChartFeed.tickAge(live, 5_400), 400);
  assert.equal(ChartFeed.formatTickAge(400), '0.4s');
  assert.equal(ChartFeed.formatTickAge(12_000), '12s');
  const sim = ChartFeed.create();
  ChartFeed.markSimLaunch(sim, 0.00002, 1_000);
  assert.equal(ChartFeed.tickAge(sim, 9_000), null);
  assert.equal(ChartFeed.formatTickAge(null), '');
});
