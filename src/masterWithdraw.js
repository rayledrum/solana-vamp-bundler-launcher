const {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction
} = require('@solana/web3.js');
const withdrawMath = require('../public/js/withdrawMath');
const { ValidationError, requirePublicKey } = require('./validation');
const { assertSpendAllowed } = require('./walletBlocklist');
const { sendAndConfirmVersioned } = require('./portalTx');

const SOLSCAN_TX = 'https://solscan.io/tx/';

function amountError(value) {
  if (value == null || (typeof value === 'string' && value.trim() === '')) {
    return 'Amount must be greater than 0';
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'Amount must be a finite number';
    return 'Amount must be greater than 0';
  }
  if (typeof value !== 'string') return 'Amount must be a finite number';
  const text = value.trim();
  if (!/^\d+(\.\d+)?$/.test(text)) return 'Amount must be a finite number';
  const frac = text.split('.')[1] || '';
  if (frac.length > 9) return 'Amount supports at most 9 decimal places';
  return 'Amount must be greater than 0';
}

function requireAmountLamports(value) {
  const lamports = withdrawMath.solToLamports(value);
  if (lamports == null || lamports <= 0) throw new ValidationError(amountError(value));
  return lamports;
}

function isClosableSystemAccount(info) {
  if (!info) return true;
  const owner = info.owner;
  const ownerText = owner && typeof owner.toBase58 === 'function' ? owner.toBase58() : String(owner || '');
  if (!ownerText) return true;
  if (ownerText !== SystemProgram.programId.toBase58()) return false;
  const data = info.data;
  const len = data && typeof data.length === 'number' ? data.length : 0;
  return len === 0;
}

async function rentExemptLamports(connection, dataLength) {
  const length = Math.max(0, Math.floor(Number(dataLength) || 0));
  if (connection && typeof connection.getMinimumBalanceForRentExemption === 'function') {
    try {
      const value = Number(await connection.getMinimumBalanceForRentExemption(length));
      if (Number.isFinite(value) && value >= 0) return value;
    } catch (err) { /* fall through to the empty-account default or a hard refusal */ }
  }
  if (length === 0) return withdrawMath.DEFAULT_RENT_EXEMPT_LAMPORTS;
  const error = new ValidationError('Rent-exempt minimum is unavailable, so this withdrawal was refused');
  throw error;
}

async function readMasterAccount(manager) {
  if (manager.simulationMode) {
    const address = manager.masterWallet.publicKey.toBase58();
    const lamports = withdrawMath.solToLamports(manager.simBalanceOf(address));
    return {
      lamports: lamports == null ? 0 : lamports,
      closable: true,
      rentExemptLamports: withdrawMath.DEFAULT_RENT_EXEMPT_LAMPORTS
    };
  }
  const connection = manager.connection;
  const pubkey = manager.masterWallet.publicKey;
  try {
    if (connection && typeof connection.getAccountInfo === 'function') {
      const info = await connection.getAccountInfo(pubkey, 'confirmed');
      const lamports = info && Number.isFinite(Number(info.lamports)) ? Number(info.lamports) : 0;
      const closable = isClosableSystemAccount(info);
      const dataLength = info && info.data && typeof info.data.length === 'number' ? info.data.length : 0;
      return {
        lamports,
        closable,
        rentExemptLamports: await rentExemptLamports(connection, closable ? 0 : dataLength)
      };
    }
    if (!connection || typeof connection.getBalance !== 'function') {
      throw new Error('no RPC connection');
    }
    const lamports = Number(await connection.getBalance(pubkey, 'confirmed'));
    return {
      lamports: Number.isFinite(lamports) ? lamports : 0,
      closable: true,
      rentExemptLamports: await rentExemptLamports(connection, 0)
    };
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    const wrapped = new Error(`Master balance unavailable: ${err.message || 'RPC balance read failed'}`);
    wrapped.statusCode = 400;
    throw wrapped;
  }
}

function planWithdrawal(account, priorityFeeSol) {
  const feeReserveLamports = withdrawMath.feeReserveLamports(priorityFeeSol);
  const rentHoldLamports = account.closable ? 0 : account.rentExemptLamports;
  const maxLamports = withdrawMath.maxWithdrawLamports(account.lamports, feeReserveLamports, rentHoldLamports);
  return {
    balanceLamports: account.lamports,
    feeReserveLamports,
    rentExemptLamports: account.rentExemptLamports,
    rentHoldLamports,
    closable: account.closable,
    maxLamports
  };
}

function activityLine(result) {
  const signature = result.signature || (result.simulation ? 'simulation' : 'none');
  return `[Withdraw] ${result.simulation ? 'SIM' : 'LIVE'} amount=${result.amountSol} SOL destination=${result.destination} signature=${signature}`;
}

function publicWithdrawResult(result) {
  return {
    success: true,
    simulation: result.simulation === true,
    amountSol: result.amountSol,
    amountLamports: result.amountLamports,
    destination: result.destination,
    master: result.master,
    signature: result.signature || null,
    solscanUrl: result.solscanUrl || null,
    maxLamports: result.maxLamports,
    maxSol: result.maxSol,
    feeReserveLamports: result.feeReserveLamports,
    balanceLamports: result.balanceLamports,
    ownSubWallet: result.ownSubWallet === true,
    note: result.note
  };
}

function computeUnitPriceMicroLamports(priorityFeeSol) {
  const lamports = withdrawMath.priorityFeeLamports(priorityFeeSol);
  if (lamports <= 0) return 0;
  return Math.ceil((lamports * 1000000) / withdrawMath.COMPUTE_UNIT_LIMIT);
}

async function sendMasterTransfer(manager, { destination, amountLamports, priorityFeeSol }) {
  const connection = manager.connection;
  if (!connection || typeof connection.getLatestBlockhash !== 'function') {
    const error = new Error('No RPC connection is available');
    error.statusCode = 400;
    throw error;
  }
  const latest = await connection.getLatestBlockhash('confirmed');
  const block = latest && latest.value && latest.value.blockhash ? latest.value : latest;
  if (!block || !block.blockhash) {
    const error = new Error('RPC did not return a recent blockhash');
    error.statusCode = 502;
    throw error;
  }
  const instructions = [];
  const microLamports = computeUnitPriceMicroLamports(priorityFeeSol);
  if (microLamports > 0) {
    instructions.push(
      ComputeBudgetProgram.setComputeUnitLimit({ units: withdrawMath.COMPUTE_UNIT_LIMIT }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports })
    );
  }
  instructions.push(SystemProgram.transfer({
    fromPubkey: manager.masterWallet.publicKey,
    toPubkey: new PublicKey(destination),
    lamports: amountLamports
  }));
  const message = new TransactionMessage({
    payerKey: manager.masterWallet.publicKey,
    recentBlockhash: block.blockhash,
    instructions
  }).compileToV0Message();
  const tx = new VersionedTransaction(message);
  tx.sign([manager.masterWallet]);
  const signature = await sendAndConfirmVersioned(connection, tx, {
    lastValidBlockHeight: Number(block.lastValidBlockHeight)
  });
  manager.invalidateLiveBalances();
  return signature;
}

async function withdrawFromMaster(manager, { destination, amountSol, priorityFeeSol } = {}) {
  if (!manager || !manager.masterWallet) {
    const error = new Error('No master wallet configured');
    error.statusCode = 400;
    throw error;
  }
  const master = manager.masterWallet.publicKey.toBase58();
  assertSpendAllowed(master, 'fund');
  const dest = requirePublicKey(destination, 'Destination');
  assertSpendAllowed(dest, 'fund');
  if (dest === master) {
    throw new ValidationError('Destination is the master wallet itself. Choose a different address.');
  }
  const amountLamports = requireAmountLamports(amountSol);
  const account = await readMasterAccount(manager);
  const plan = planWithdrawal(account, priorityFeeSol);
  const refusal = withdrawMath.withdrawalRefusal({
    balanceLamports: plan.balanceLamports,
    amountLamports,
    feeReserveLamports: plan.feeReserveLamports,
    rentExemptLamports: plan.rentExemptLamports,
    closable: plan.closable
  });
  if (refusal) throw new ValidationError(refusal);

  const ownSubWallet = (manager.subWallets || []).some(wallet => wallet.publicKey.toBase58() === dest);
  const amountSolText = withdrawMath.formatLamports(amountLamports);
  const shared = {
    amountSol: amountSolText,
    amountLamports,
    destination: dest,
    master,
    maxLamports: plan.maxLamports,
    maxSol: withdrawMath.formatLamports(plan.maxLamports),
    feeReserveLamports: plan.feeReserveLamports,
    balanceLamports: plan.balanceLamports,
    ownSubWallet
  };

  if (manager.simulationMode) {
    const next = plan.balanceLamports - amountLamports;
    manager.setSimSol(master, next / withdrawMath.LAMPORTS_PER_SOL);
    if (ownSubWallet) {
      const prev = withdrawMath.solToLamports(manager.simBalanceOf(dest)) || 0;
      manager.setSimSol(dest, (prev + amountLamports) / withdrawMath.LAMPORTS_PER_SOL);
    }
    manager.save();
    return {
      ...shared,
      simulation: true,
      signature: null,
      solscanUrl: null,
      note: 'Simulation only. No on-chain transaction was sent.'
    };
  }

  const signature = await sendMasterTransfer(manager, {
    destination: dest,
    amountLamports,
    priorityFeeSol
  });
  return {
    ...shared,
    simulation: false,
    signature,
    solscanUrl: `${SOLSCAN_TX}${signature}`,
    note: 'Sent from the master wallet on mainnet.'
  };
}

function attachMasterWithdrawRoute(app, deps) {
  const walletManager = deps && deps.walletManager;
  const mutationLock = deps && deps.mutationLock;
  app.post('/api/wallets/withdraw', async (req, res) => {
    if (!walletManager || !walletManager.masterWallet) {
      return res.status(400).json({ error: 'No master wallet configured' });
    }
    if (!mutationLock || typeof mutationLock.tryWallets !== 'function') {
      return res.status(500).json({ error: 'Wallet lock is unavailable' });
    }
    const master = walletManager.masterWallet.publicKey.toBase58();
    const gate = mutationLock.tryWallets([master], 'withdraw');
    if (!gate.ok) {
      return res.status(gate.statusCode || 409).json({
        error: gate.error,
        conflict: gate.conflict || null
      });
    }
    try {
      const body = req.body || {};
      const priorityFeeSol = typeof deps.priorityFeeSol === 'function'
        ? deps.priorityFeeSol()
        : deps.priorityFeeSol;
      const result = await withdrawFromMaster(walletManager, {
        destination: body.destination,
        amountSol: body.amountSol,
        priorityFeeSol
      });
      const payload = publicWithdrawResult(result);
      if (typeof deps.broadcast === 'function') {
        deps.broadcast({ type: 'SOL_WITHDRAWN', payload });
      }
      if (typeof deps.log === 'function') deps.log(activityLine(payload));
      res.json(payload);
    } catch (err) {
      const status = err.statusCode || (err instanceof ValidationError ? 400 : 500);
      if (!res.headersSent) res.status(status).json({ error: err.message || 'Withdraw failed' });
    } finally {
      gate.release();
    }
  });
}

module.exports = {
  attachMasterWithdrawRoute,
  withdrawFromMaster,
  publicWithdrawResult,
  activityLine,
  requireAmountLamports,
  isClosableSystemAccount,
  planWithdrawal
};
