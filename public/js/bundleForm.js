(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.emptyBundleForm = api.emptyBundleForm;
    root.bundleFormFromStorage = api.bundleFormFromStorage;
    root.rememberField = api.rememberField;
    root.noteAppliedTip = api.noteAppliedTip;
    root.displayValue = api.displayValue;
    root.launchAmounts = api.launchAmounts;
    root.clampedJitterBuy = api.clampedJitterBuy;
    root.preflightOutcome = api.preflightOutcome;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function emptyBundleForm() {
    return {
      devSolBuy: '0.05',
      devEdited: false,
      tipDraft: '',
      tipEdited: false,
      walletCount: '6',
      countEdited: false,
      buys: {}
    };
  }

  function cloneForm(form) {
    const source = form || emptyBundleForm();
    const buys = {};
    for (const [key, row] of Object.entries(source.buys || {})) {
      if (!key || !row) continue;
      buys[key] = { value: String(row.value), edited: row.edited === true };
    }
    return {
      devSolBuy: source.devSolBuy == null ? '0.05' : String(source.devSolBuy),
      devEdited: source.devEdited === true,
      tipDraft: source.tipDraft == null ? '' : String(source.tipDraft),
      tipEdited: source.tipEdited === true,
      walletCount: source.walletCount == null ? '6' : String(source.walletCount),
      countEdited: source.countEdited === true,
      buys
    };
  }

  function bundleFormFromStorage(raw) {
    if (!raw || typeof raw !== 'object') return emptyBundleForm();
    return cloneForm(raw);
  }

  function rememberField(form, field, value) {
    const next = cloneForm(form);
    const text = value == null ? '' : String(value);
    if (field === 'devSolBuy') {
      next.devSolBuy = text;
      next.devEdited = true;
      return next;
    }
    if (field === 'tip') {
      next.tipDraft = text;
      next.tipEdited = true;
      return next;
    }
    if (field === 'walletCount') {
      next.walletCount = text;
      next.countEdited = true;
      return next;
    }
    const key = field && field.buyKey;
    if (key) next.buys[key] = { value: text, edited: true };
    return next;
  }

  function noteAppliedTip(form, value) {
    const next = cloneForm(form);
    next.tipDraft = value == null ? '' : String(value);
    next.tipEdited = false;
    return next;
  }

  function displayValue(form, field, options) {
    const focused = Boolean(options && options.focused);
    if (focused) return { write: false, value: null };
    const current = cloneForm(form);
    if (field === 'devSolBuy') return { write: true, value: current.devSolBuy };
    if (field === 'walletCount') {
      return current.countEdited
        ? { write: true, value: current.walletCount }
        : { write: false, value: null };
    }
    if (field === 'tip') {
      return current.tipEdited
        ? { write: true, value: current.tipDraft }
        : { write: false, value: null };
    }
    const key = field && field.buyKey;
    const row = key && current.buys[key];
    if (row) return { write: true, value: row.value };
    return { write: true, value: '0' };
  }

  function launchAmounts(form, wallets) {
    const current = cloneForm(form);
    const dev = Number(current.devSolBuy);
    const buys = (wallets || []).map((wallet, index) => {
      const key = wallet && (wallet.address || wallet.pubkey) ? (wallet.address || wallet.pubkey) : ('#' + index);
      const row = current.buys[key];
      const amount = Number(row ? row.value : '0');
      return Number.isFinite(amount) && amount >= 0 ? amount : 0;
    });
    const tip = current.tipEdited ? Number(current.tipDraft) : null;
    return {
      devSolBuy: Number.isFinite(dev) && dev >= 0 ? dev : 0,
      subWalletBuys: buys,
      jitoTipSol: tip != null && Number.isFinite(tip) && tip > 0 ? tip : null
    };
  }

  // Jitter is 0.05 ± 0.08, which peaks at 0.13. Clamp to the active cap so a
  // live launch cannot submit a buy the 0.1 SOL guard will reject.
  function clampedJitterBuy(random, cap) {
    const roll = typeof random === 'function' ? Number(random()) : Number(random);
    const unit = Number.isFinite(roll) ? Math.min(1, Math.max(0, roll)) : 0.5;
    const jitter = (unit * 0.16) - 0.08;
    const raw = Math.max(0.05, Number((0.05 + jitter).toFixed(3)));
    const limit = Number(cap);
    if (Number.isFinite(limit) && limit > 0) return Math.min(limit, raw);
    return raw;
  }

  // A failed preflight is `{ error }` with no issues array. Reading issues[0]
  // throws "Cannot read properties of undefined (reading '0')".
  function preflightOutcome(payload, options) {
    const data = payload && typeof payload === 'object' ? payload : {};
    const httpOk = !options || options.ok !== false;
    const issues = Array.isArray(data.issues) ? data.issues.map(item => String(item)) : [];
    if (data.passed === true && httpOk && !data.error) {
      const total = data.totalBundleSol != null ? data.totalBundleSol : '?';
      const pct = data.supplyPct != null ? data.supplyPct : '?';
      return {
        level: 'success',
        message: `Pre-flight Passed! Total: ${total} SOL (~${pct}% supply)`,
        issues
      };
    }
    if (!httpOk || data.error) {
      const message = data.error ? String(data.error) : (issues[0] || 'Pre-flight failed');
      return { level: 'error', message, issues };
    }
    const first = issues[0] || 'Pre-flight did not pass';
    return { level: 'warning', message: `Pre-flight issues: ${first}`, issues };
  }

  return {
    emptyBundleForm,
    bundleFormFromStorage,
    rememberField,
    noteAppliedTip,
    displayValue,
    launchAmounts,
    clampedJitterBuy,
    preflightOutcome
  };
});
