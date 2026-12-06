// Lamport math for withdrawing SOL from the master wallet.
// Max is the balance minus the transaction fee. A plain system account can
// be swept to 0. Rent-exempt lamports are held back only when the account
// cannot be closed.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.WithdrawMath = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const LAMPORTS_PER_SOL = 1000000000;
  const BASE_SIGNATURE_FEE_LAMPORTS = 5000;
  const DEFAULT_RENT_EXEMPT_LAMPORTS = 890880;
  const DEFAULT_PRIORITY_FEE_SOL = 0.002;
  const COMPUTE_UNIT_LIMIT = 1000;

  function priorityFeeLamports(priorityFeeSol) {
    const priority = Number(priorityFeeSol);
    if (!Number.isFinite(priority) || priority <= 0) return 0;
    return Math.round(priority * LAMPORTS_PER_SOL);
  }

  function feeReserveLamports(priorityFeeSol) {
    return BASE_SIGNATURE_FEE_LAMPORTS + priorityFeeLamports(priorityFeeSol);
  }

  function solToLamports(value) {
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || value < 0) return null;
      const lamports = Math.round(value * LAMPORTS_PER_SOL);
      if (!Number.isSafeInteger(lamports) || lamports < 0) return null;
      return lamports;
    }
    const text = String(value == null ? '' : value).trim();
    if (!/^\d+(\.\d{1,9})?$/.test(text)) return null;
    const parts = text.split('.');
    const whole = parts[0];
    const frac = parts[1] || '';
    const lamports = (Number(whole) * LAMPORTS_PER_SOL) + Number((frac + '000000000').slice(0, 9));
    if (!Number.isSafeInteger(lamports) || lamports < 0) return null;
    return lamports;
  }

  function formatLamports(lamports) {
    const n = Math.trunc(Number(lamports));
    if (!Number.isFinite(n)) return '0';
    const sign = n < 0 ? '-' : '';
    const abs = Math.abs(n);
    const whole = Math.floor(abs / LAMPORTS_PER_SOL);
    const frac = String(abs % LAMPORTS_PER_SOL).padStart(9, '0').replace(/0+$/, '');
    return frac ? `${sign}${whole}.${frac}` : `${sign}${whole}`;
  }

  function maxWithdrawLamports(balanceLamports, feeReserve, rentHoldLamports) {
    const balance = Math.floor(Number(balanceLamports));
    const fee = Math.floor(Number(feeReserve));
    const rent = Math.floor(Number(rentHoldLamports) || 0);
    if (!Number.isFinite(balance) || balance <= 0) return 0;
    if (!Number.isFinite(fee) || fee < 0) return 0;
    const hold = Number.isFinite(rent) && rent > 0 ? rent : 0;
    return Math.max(0, balance - fee - hold);
  }

  function withdrawalRefusal({ balanceLamports, amountLamports, feeReserveLamports: fee, rentExemptLamports, closable }) {
    if (!Number.isSafeInteger(amountLamports) || amountLamports <= 0) {
      return 'Amount must be greater than 0';
    }
    const rentHold = closable === false ? Math.max(0, Math.floor(Number(rentExemptLamports) || 0)) : 0;
    const maxLamports = maxWithdrawLamports(balanceLamports, fee, rentHold);
    if (amountLamports > maxLamports) {
      const rentNote = rentHold > 0
        ? ` plus ${formatLamports(rentHold)} SOL rent-exempt minimum`
        : '';
      return `Amount ${formatLamports(amountLamports)} SOL exceeds the maximum of ${formatLamports(maxLamports)} SOL. The master holds ${formatLamports(balanceLamports)} SOL and ${formatLamports(fee)} SOL is reserved for the transaction fee${rentNote}.`;
    }
    return null;
  }

  return {
    LAMPORTS_PER_SOL,
    BASE_SIGNATURE_FEE_LAMPORTS,
    DEFAULT_RENT_EXEMPT_LAMPORTS,
    DEFAULT_PRIORITY_FEE_SOL,
    COMPUTE_UNIT_LIMIT,
    priorityFeeLamports,
    feeReserveLamports,
    solToLamports,
    formatLamports,
    maxWithdrawLamports,
    withdrawalRefusal
  };
});
