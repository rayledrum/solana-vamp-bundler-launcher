const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const {
  Keypair,
  PublicKey,
  SystemProgram,
  VersionedTransaction
} = require('@solana/web3.js');

process.env.WALLETS_FILE = path.join(os.tmpdir(), `withdraw-singleton-${process.pid}.json`);
const { WalletManager } = require('../src/walletManager');
const { createAuthMiddleware } = require('../src/auth');
const { createMutationLock } = require('../src/mutationLock');
const { BLOCKED_ADDRESSES } = require('../src/walletBlocklist');
const { attachMasterWithdrawRoute } = require('../src/masterWithdraw');
const withdrawMath = require('../public/js/withdrawMath');

const LEAKED = 'FLAgPA3VzRhAC8auZAoS4FNeqah4vKuf5CEL49i2SMcy';
const LEAKED_SUB = 'B34nqTN8ShriKW1gVqvJomn2pjkR3bPxrTxQewEK1Zjb';

function deadConnection() {
  const calls = [];
  const fail = (name) => () => {
    calls.push(name);
    throw new Error(`chain call ${name} is not allowed`);
  };
  return {
    calls,
    getBalance: fail('getBalance'),
    getAccountInfo: fail('getAccountInfo'),
    getLatestBlockhash: fail('getLatestBlockhash'),
    sendRawTransaction: fail('sendRawTransaction'),
    getSignatureStatuses: fail('getSignatureStatuses'),
    getMinimumBalanceForRentExemption: fail('getMinimumBalanceForRentExemption')
  };
}

function liveConnection(lamports, { owner = SystemProgram.programId, data = Buffer.alloc(0), rent = 890880 } = {}) {
  const sent = [];
  const connection = {
    sent,
    async getAccountInfo() {
      return { lamports, owner, data };
    },
    async getBalance() {
      return lamports;
    },
    async getMinimumBalanceForRentExemption() {
      return rent;
    },
    async getLatestBlockhash() {
      return { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 400 };
    },
    async sendRawTransaction(raw) {
      sent.push(Buffer.from(raw));
      return 'withdrawSig111111111111111111111111111111111111111111111111111111';
    },
    async getSignatureStatuses() {
      return { value: [{ confirmationStatus: 'confirmed', err: null }] };
    }
  };
  return connection;
}

function manager(connection, simulationMode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'withdraw-'));
  return new WalletManager({
    dataFile: path.join(dir, 'wallets.json'),
    connection,
    simulationMode
  });
}

function decodeTransfer(raw) {
  const tx = VersionedTransaction.deserialize(raw);
  const keys = tx.message.staticAccountKeys;
  const instructions = tx.message.compiledInstructions.map(ix => ({
    program: keys[ix.programIdIndex].toBase58(),
    data: Buffer.from(ix.data),
    accounts: ix.accountKeyIndexes.map(index => keys[index].toBase58())
  }));
  const transfer = instructions.find(ix => ix.program === SystemProgram.programId.toBase58());
  return {
    instructions,
    lamports: transfer ? Number(transfer.data.readBigUInt64LE(4)) : null,
    from: transfer ? transfer.accounts[0] : null,
    to: transfer ? transfer.accounts[1] : null,
    kind: transfer ? transfer.data.readUInt32LE(0) : null
  };
}

async function withRoute(walletManager, fn, { priorityFeeSol = 0, lock } = {}) {
  const logs = [];
  const broadcasts = [];
  const mutationLock = lock || createMutationLock();
  const app = express();
  app.use(express.json());
  app.use('/api', createAuthMiddleware('desk-token'));
  attachMasterWithdrawRoute(app, {
    walletManager,
    mutationLock,
    priorityFeeSol: () => priorityFeeSol,
    broadcast: (event) => broadcasts.push(event),
    log: (line) => logs.push(line)
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function post(body, token = 'desk-token') {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${base}/api/wallets/withdraw`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body || {})
    });
    const payload = await res.json().catch(() => ({}));
    return { status: res.status, body: payload };
  }
  try {
    await fn({ post, logs, broadcasts, mutationLock });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function outsideAddress() {
  return Keypair.generate().publicKey.toBase58();
}

test('withdraw lamport math reserves the fee and can sweep a system account to 0', () => {
  const fee = withdrawMath.feeReserveLamports(0.002);
  assert.equal(fee, 5000 + 2000000);
  const balance = 15 * withdrawMath.LAMPORTS_PER_SOL;
  const max = withdrawMath.maxWithdrawLamports(balance, fee, 0);
  assert.equal(max, balance - fee);
  assert.equal(withdrawMath.formatLamports(max), '14.997995');
  assert.equal(withdrawMath.solToLamports('14.997995'), max);
  const rentHold = withdrawMath.DEFAULT_RENT_EXEMPT_LAMPORTS;
  assert.equal(withdrawMath.maxWithdrawLamports(balance, fee, rentHold), balance - fee - rentHold);
  assert.equal(withdrawMath.withdrawalRefusal({
    balanceLamports: balance,
    amountLamports: 0,
    feeReserveLamports: fee,
    closable: true
  }), 'Amount must be greater than 0');
});

test('withdraw rejects a bad address, the leaked wallet, the master itself, zero, and an amount over max', async () => {
  const connection = deadConnection();
  const book = manager(connection, true);
  const master = book.masterWallet.publicKey.toBase58();
  const secret = require('bs58');
  const encode = secret.default ? secret.default.encode : secret.encode;
  const secretKey = encode(book.masterWallet.secretKey);
  await withRoute(book, async ({ post, logs }) => {
    const bad = await post({ destination: 'not-a-key', amountSol: '1' });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /not a valid Solana address/);

    const leaked = await post({ destination: LEAKED, amountSol: '1' });
    assert.equal(leaked.status, 400);
    assert.match(leaked.body.error, /blocklisted/);
    assert.match(leaked.body.error, new RegExp(LEAKED));

    const leakedSub = await post({ destination: LEAKED_SUB, amountSol: '1' });
    assert.equal(leakedSub.status, 400);
    assert.match(leakedSub.body.error, /blocklisted/);

    const self = await post({ destination: master, amountSol: '1' });
    assert.equal(self.status, 400);
    assert.match(self.body.error, /master wallet itself/);

    const zero = await post({ destination: outsideAddress(), amountSol: '0' });
    assert.equal(zero.status, 400);
    assert.match(zero.body.error, /greater than 0/);

    const negative = await post({ destination: outsideAddress(), amountSol: -1 });
    assert.equal(negative.status, 400);
    assert.match(negative.body.error, /greater than 0/);

    const over = await post({ destination: outsideAddress(), amountSol: '15' });
    assert.equal(over.status, 400);
    assert.match(over.body.error, /exceeds the maximum/);
    assert.match(over.body.error, /reserved for the transaction fee/);

    assert.equal(logs.length, 0);
    assert.equal(connection.calls.length, 0);
    assert.equal(JSON.stringify([bad, leaked, self, zero, over]).includes(secretKey), false);
  }, { priorityFeeSol: 0.002 });
});

test('simulation withdraw does not send and labels itself as simulation', async () => {
  const connection = deadConnection();
  const book = manager(connection, true);
  const master = book.masterWallet.publicKey.toBase58();
  const sub = book.subWallets[0].publicKey.toBase58();
  const before = book.simBalanceOf(master);
  const subBefore = book.simBalanceOf(sub);
  const secret = require('bs58');
  const encode = secret.default ? secret.default.encode : secret.encode;
  const secretKey = encode(book.masterWallet.secretKey);
  await withRoute(book, async ({ post, logs, broadcasts }) => {
    const external = outsideAddress();
    const sim = await post({ destination: external, amountSol: '1' });
    assert.equal(sim.status, 200);
    assert.equal(sim.body.success, true);
    assert.equal(sim.body.simulation, true);
    assert.equal(sim.body.signature, null);
    assert.equal(sim.body.solscanUrl, null);
    assert.equal(sim.body.amountLamports, withdrawMath.LAMPORTS_PER_SOL);
    assert.match(sim.body.note, /Simulation only/);
    assert.match(sim.body.note, /No on-chain transaction was sent/);
    assert.equal(sim.body.ownSubWallet, false);
    assert.equal(book.simBalanceOf(master), before - 1);
    assert.equal(connection.calls.length, 0);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /SIM/);
    assert.match(logs[0], /amount=1 SOL/);
    assert.match(logs[0], new RegExp(external));
    assert.match(logs[0], /signature=simulation/);
    assert.equal(logs[0].includes(secretKey), false);
    assert.equal(JSON.stringify(sim.body).includes(secretKey), false);
    assert.equal(broadcasts[0].type, 'SOL_WITHDRAWN');

    const again = await post({ destination: sub, amountSol: '0.5' });
    assert.equal(again.status, 200);
    assert.equal(again.body.ownSubWallet, true);
    assert.equal(again.body.simulation, true);
    assert.equal(book.simBalanceOf(master), before - 1.5);
    assert.equal(book.simBalanceOf(sub), subBefore + 0.5);
    assert.equal(connection.calls.length, 0);
  }, { priorityFeeSol: 0 });
});

test('live withdraw sends the requested lamports from the master and can sweep to 0', async () => {
  const balance = 5 * withdrawMath.LAMPORTS_PER_SOL;
  const connection = liveConnection(balance);
  const book = manager(connection, false);
  const master = book.masterWallet.publicKey.toBase58();
  const destination = outsideAddress();
  const secret = require('bs58');
  const encode = secret.default ? secret.default.encode : secret.encode;
  const secretKey = encode(book.masterWallet.secretKey);
  await withRoute(book, async ({ post, logs }) => {
    const live = await post({ destination, amountSol: '1' });
    assert.equal(live.status, 200);
    assert.equal(live.body.simulation, false);
    assert.equal(live.body.amountLamports, withdrawMath.LAMPORTS_PER_SOL);
    assert.equal(live.body.signature, 'withdrawSig111111111111111111111111111111111111111111111111111111');
    assert.equal(live.body.solscanUrl, `https://solscan.io/tx/${live.body.signature}`);
    assert.match(live.body.note, /mainnet/);
    const decoded = decodeTransfer(connection.sent[0]);
    assert.equal(decoded.kind, 2);
    assert.equal(decoded.lamports, withdrawMath.LAMPORTS_PER_SOL);
    assert.equal(decoded.from, master);
    assert.equal(decoded.to, destination);
    const price = decoded.instructions.find(ix => ix.program.startsWith('ComputeBudget') && ix.data[0] === 3);
    assert.ok(price);
    assert.equal(Number(price.data.readBigUInt64LE(1)), Math.ceil((2000000 * 1000000) / 1000));
    assert.match(logs[0], /LIVE/);
    assert.match(logs[0], /amount=1 SOL/);
    assert.match(logs[0], new RegExp(destination));
    assert.match(logs[0], new RegExp(live.body.signature));
    assert.equal(logs[0].includes(secretKey), false);
    assert.equal(JSON.stringify(live.body).includes(secretKey), false);
    assert.equal(Object.hasOwn(live.body, 'secretKey'), false);
    assert.equal(Object.hasOwn(live.body, 'privateKey'), false);
  }, { priorityFeeSol: 0.002 });

  const sweepBalance = 1000000;
  const sweepConnection = liveConnection(sweepBalance);
  const sweepBook = manager(sweepConnection, false);
  const sweepTo = outsideAddress();
  const sweepLamports = sweepBalance - withdrawMath.feeReserveLamports(0);
  await withRoute(sweepBook, async ({ post }) => {
    const swept = await post({
      destination: sweepTo,
      amountSol: withdrawMath.formatLamports(sweepLamports)
    });
    assert.equal(swept.status, 200, swept.body.error);
    assert.equal(swept.body.simulation, false);
    const decoded = decodeTransfer(sweepConnection.sent[0]);
    assert.equal(decoded.lamports, sweepLamports);
    assert.equal(decoded.to, sweepTo);
    assert.equal(decoded.instructions.some(ix => ix.program.startsWith('ComputeBudget')), false);
  }, { priorityFeeSol: 0 });
});

test('a non-system master keeps the rent-exempt minimum out of the max', async () => {
  const balance = withdrawMath.LAMPORTS_PER_SOL;
  const connection = liveConnection(balance, {
    owner: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
    data: Buffer.alloc(0)
  });
  const book = manager(connection, false);
  const sweep = withdrawMath.formatLamports(balance - withdrawMath.feeReserveLamports(0));
  await withRoute(book, async ({ post }) => {
    const refused = await post({ destination: outsideAddress(), amountSol: sweep });
    assert.equal(refused.status, 400);
    assert.match(refused.body.error, /exceeds the maximum/);
    assert.match(refused.body.error, /rent-exempt/);
    assert.equal(connection.sent.length, 0);
  }, { priorityFeeSol: 0 });
});

test('a master lock conflict is refused and does not send', async () => {
  const connection = liveConnection(5 * withdrawMath.LAMPORTS_PER_SOL);
  const book = manager(connection, false);
  const master = book.masterWallet.publicKey.toBase58();
  const lock = createMutationLock();
  const held = lock.tryWallets([master], 'buy');
  assert.equal(held.ok, true);
  await withRoute(book, async ({ post, logs, mutationLock }) => {
    const denied = await post({ destination: outsideAddress(), amountSol: '1' });
    assert.equal(denied.status, 409);
    assert.match(denied.body.error, new RegExp(`Buy on ${master}`));
    assert.match(denied.body.error, /already running/);
    assert.equal(connection.sent.length, 0);
    assert.equal(logs.length, 0);

    held.release();
    const launch = mutationLock.tryGlobal('launch');
    assert.equal(launch.ok, true);
    const duringLaunch = await post({ destination: outsideAddress(), amountSol: '1' });
    assert.equal(duringLaunch.status, 409);
    assert.match(duringLaunch.body.error, /Launch is already running/);
    assert.equal(connection.sent.length, 0);
    launch.release();

    const ok = await post({ destination: outsideAddress(), amountSol: '0.25' });
    assert.equal(ok.status, 200, ok.body.error);
    assert.equal(ok.body.amountLamports, 250000000);
    assert.equal(connection.sent.length, 1);
  }, { priorityFeeSol: 0, lock });
});

test('withdraw uses the same bearer token as other wallet mutations', async () => {
  const book = manager(deadConnection(), true);
  await withRoute(book, async ({ post }) => {
    const missing = await post({ destination: outsideAddress(), amountSol: '1' }, '');
    assert.equal(missing.status, 401);
    const wrong = await post({ destination: outsideAddress(), amountSol: '1' }, 'nope');
    assert.equal(wrong.status, 401);
  });
});

test('the wallets page withdraw controls sit with the drain button', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  const route = fs.readFileSync(path.join(__dirname, '..', 'src', 'masterWithdraw.js'), 'utf8');
  assert.match(html, /Drain All Sub-Wallets to Master/);
  assert.match(html, /Withdraw from Master/);
  assert.match(html, /id="withdrawDestination"/);
  assert.match(html, /id="withdrawAmount"/);
  assert.match(html, /id="withdrawBalanceLine"/);
  assert.match(html, /id="withdrawMaxLine"/);
  assert.match(html, /data-fn="fillWithdrawMax"/);
  assert.match(html, />Max</);
  assert.match(html, /data-fn="executeWithdrawSol"/);
  assert.ok(html.indexOf('executeDrainSol') < html.indexOf('withdrawDestination'));
  assert.match(app, /Mode: SIMULATION\. No transaction will be sent\./);
  assert.match(app, /Mode: LIVE\. This sends a real transfer on mainnet\./);
  assert.match(app, /one of this bot's sub-wallets/);
  assert.match(app, /solscan\.io\/tx\//);
  assert.match(app, /blockedAddresses/);
  assert.ok(server.indexOf("app.use('/api', requireApiToken)") < server.indexOf('attachMasterWithdrawRoute(app'));
  assert.match(server, /attachMasterWithdrawRoute\(app/);
  assert.match(route, /\/api\/wallets\/withdraw/);
  assert.equal(/api-token|secretKey|privateKey/.test(route), false);
  assert.equal(BLOCKED_ADDRESSES.includes(LEAKED), true);
  assert.equal(BLOCKED_ADDRESSES.includes(LEAKED_SUB), true);
});
