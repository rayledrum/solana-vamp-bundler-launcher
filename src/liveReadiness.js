const config = require('./config');
const { rpc } = require('./rpc');
const walletManager = require('./walletManager');
const { jitoEndpoint, jitoRead } = require('./portalTx');
const { isBlockedAddress, blockReason } = require('./walletBlocklist');

const TYPICAL_BUY_SOL = 0.05;
const SUB_FEE_RESERVE_SOL = 0.005;
const MASTER_RENT_RESERVE_SOL = 0.04;

function roundSol(value) {
  return Math.round(Number(value) * 1e9) / 1e9;
}

function requiredMasterSol(cfg = config) {
  return roundSol(
    TYPICAL_BUY_SOL
    + Number(cfg.DEFAULT_JITO_TIP || 0)
    + Number(cfg.PRIORITY_FEE_SOL || 0)
    + MASTER_RENT_RESERVE_SOL
  );
}

function requiredSubSol(cfg = config) {
  const priority = Number(cfg && cfg.PRIORITY_FEE_SOL);
  const fee = Number.isFinite(priority) && priority > 0 ? priority : 0;
  // The flat reserve already covers the default priority fee. A higher fee raises it.
  const reserve = Math.max(SUB_FEE_RESERVE_SOL, fee);
  return roundSol(TYPICAL_BUY_SOL + reserve);
}

function walletRow({ role, index, address, liveBalance, requiredSol }) {
  const blocked = isBlockedAddress(address);
  const known = liveBalance != null && Number.isFinite(Number(liveBalance));
  const balance = known ? Number(liveBalance) : null;
  const canCover = !blocked && known && balance + 1e-9 >= requiredSol;
  return {
    role,
    index: index == null ? null : index,
    address: address || '',
    liveBalanceSol: balance,
    typicalBuySol: TYPICAL_BUY_SOL,
    requiredSol,
    canCoverTypicalBuy: canCover,
    blocked
  };
}

function defaultWallets() {
  return {
    master: walletManager.masterWallet ? walletManager.masterWallet.publicKey.toBase58() : '',
    subs: walletManager.subWallets.map(wallet => wallet.publicKey.toBase58())
  };
}

async function defaultProbeJito() {
  let endpoint = '';
  try {
    endpoint = jitoEndpoint('send');
  } catch (err) {
    return { configured: false, reachable: false, endpoint: '' };
  }
  if (!endpoint) return { configured: false, reachable: false, endpoint: '' };
  try {
    const read = await jitoRead('getTipAccounts', []);
    return { configured: true, reachable: true, endpoint: read.endpoint || endpoint };
  } catch (err) {
    return { configured: true, reachable: false, endpoint };
  }
}

// Read-only. getSlot, getMultipleAccountsInfo, and Jito getTipAccounts only.
async function assessLiveReadiness(options = {}) {
  const cfg = options.config || config;
  const statusFn = options.rpcStatus || (() => rpc.status());
  const getSlot = options.getSlot || (async () => rpc.connection.getSlot('confirmed'));
  const readBalances = options.readBalances || (async () => walletManager.readLiveSolMap(true));
  const walletSource = options.wallets || defaultWallets;
  const probeJito = options.probeJito || defaultProbeJito;
  const blockers = [];

  let provider = null;
  let reachable = false;
  let slot = null;
  try {
    const status = statusFn() || {};
    provider = status.active || null;
    slot = await getSlot();
    reachable = slot != null && Number.isFinite(Number(slot));
    if (!reachable) blockers.push('RPC is not reachable');
    else if (!provider || provider === 'Public') {
      blockers.push('RPC is the public endpoint. Live sends stay paused until Helius, QuickNode, or Alchemy is healthy');
    }
  } catch (err) {
    reachable = false;
    blockers.push('RPC is not reachable');
  }

  let jito = { configured: false, reachable: false, endpoint: '' };
  try {
    jito = await probeJito() || jito;
  } catch (err) {
    jito = { configured: false, reachable: false, endpoint: '' };
  }
  if (!jito.configured) blockers.push('Jito endpoint is not configured');
  else if (!jito.reachable) blockers.push('Jito endpoint is configured but not reachable');

  const book = walletSource() || { master: '', subs: [] };
  let liveMap = { values: null, error: 'Live balance unavailable' };
  try {
    liveMap = await readBalances() || liveMap;
  } catch (err) {
    liveMap = { values: null, error: 'Live balance unavailable' };
  }
  const values = liveMap && liveMap.values && !liveMap.error ? liveMap.values : null;
  const balanceOf = (address) => {
    if (!address || !values || !Object.prototype.hasOwnProperty.call(values, address)) return null;
    const amount = Number(values[address]);
    return Number.isFinite(amount) ? amount : null;
  };

  const masterRequired = requiredMasterSol(cfg);
  const subRequired = requiredSubSol(cfg);
  const master = walletRow({
    role: 'master',
    address: book.master,
    liveBalance: balanceOf(book.master),
    requiredSol: masterRequired
  });
  if (!master.address) blockers.push('No master wallet is loaded');
  else if (master.blocked) blockers.push(blockReason(master.address, 'trade'));
  else if (master.liveBalanceSol == null) blockers.push('Master live SOL balance is unavailable');
  else if (!master.canCoverTypicalBuy) {
    blockers.push(`Master has ${master.liveBalanceSol} SOL, which cannot cover a ${TYPICAL_BUY_SOL} SOL buy plus fees (${masterRequired} SOL)`);
  }

  const subs = (Array.isArray(book.subs) ? book.subs : []).map((address, index) => {
    const row = walletRow({
      role: 'sub',
      index: index + 1,
      address,
      liveBalance: balanceOf(address),
      requiredSol: subRequired
    });
    if (row.blocked) blockers.push(`Sub-wallet #${row.index} ${blockReason(address, 'trade')}`);
    else if (row.liveBalanceSol == null) blockers.push(`Sub-wallet #${row.index} live SOL balance is unavailable`);
    else if (!row.canCoverTypicalBuy) {
      blockers.push(`Sub-wallet #${row.index} has ${row.liveBalanceSol} SOL, which cannot cover a ${TYPICAL_BUY_SOL} SOL buy plus fees (${subRequired} SOL)`);
    }
    return row;
  });

  const simulation = options.simulation != null
    ? options.simulation === true
    : walletManager.simulationMode === true;

  return {
    success: true,
    simulation,
    ready: blockers.length === 0,
    transactionsSent: 0,
    typicalBuySol: TYPICAL_BUY_SOL,
    rpc: { reachable, provider: provider || null, slot: reachable ? Number(slot) : null },
    jito: {
      configured: Boolean(jito.configured),
      reachable: Boolean(jito.reachable),
      endpoint: jito.endpoint ? String(jito.endpoint) : ''
    },
    master,
    subs,
    blockers
  };
}

module.exports = {
  assessLiveReadiness,
  TYPICAL_BUY_SOL,
  requiredMasterSol,
  requiredSubSol
};
