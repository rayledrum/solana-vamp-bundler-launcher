const fs = require('fs');
const path = require('path');
const { isBlockedAddress } = require('./walletBlocklist');
const {
  DEFAULT_LADDER,
  freshState,
  planExit,
  noteFill,
  normalizeLadderSettings,
  nextLadderStep
} = require('./research/exitLadder');

function readFile(file) {
  try {
    if (!file || !fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    return null;
  }
}

function writeFile(file, data) {
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

function signatureOf(result) {
  const rows = result && Array.isArray(result.results) ? result.results : [];
  for (const row of rows) {
    if (row && (row.txSignature || row.signature)) return row.txSignature || row.signature;
  }
  return result && (result.txSignature || result.signature) ? (result.txSignature || result.signature) : null;
}

function tokensSoldOf(result) {
  const rows = result && Array.isArray(result.results) ? result.results : [];
  return rows.reduce((sum, row) => sum + (Number(row && row.tokensSold) || 0), 0);
}

function walletView(address, wallet, ladder, mcapUsd) {
  const state = wallet && wallet.state ? wallet.state : freshState();
  const entry = Number(state.entryMcapUsd);
  const multiple = entry > 0 && mcapUsd > 0 ? mcapUsd / entry : null;
  const next = nextLadderStep(state, ladder);
  return {
    address,
    remainingTokens: wallet && wallet.remainingTokens != null ? wallet.remainingTokens : null,
    originalTokens: state.originalTokens,
    multiple,
    nextStep: next.label,
    nextKey: next.key
  };
}

function createLiveExitLadder(deps = {}) {
  const file = deps.file || path.join(__dirname, '..', 'data', 'live-exit-ladder.json');
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const isLive = typeof deps.isLive === 'function' ? deps.isLive : () => false;
  const blocked = typeof deps.isBlocked === 'function' ? deps.isBlocked : isBlockedAddress;
  const book = {
    enabled: false,
    positions: {}
  };

  function params() {
    const raw = typeof deps.ladderParams === 'function' ? deps.ladderParams() : deps.ladderParams;
    try {
      return normalizeLadderSettings(raw || {});
    } catch (err) {
      return normalizeLadderSettings(DEFAULT_LADDER);
    }
  }

  function persist() {
    const ladder = params();
    writeFile(file, {
      enabled: book.enabled === true,
      params: ladder,
      positions: book.positions
    });
  }

  function load() {
    const saved = readFile(file);
    if (!saved) return;
    book.enabled = saved.enabled === true;
    if (saved.params && typeof deps.applyParams === 'function') {
      try { deps.applyParams(saved.params); } catch (err) { /* keep the in-memory defaults */ }
    }
    const positions = saved.positions && typeof saved.positions === 'object' ? saved.positions : {};
    book.positions = {};
    Object.keys(positions).forEach(mint => {
      const row = positions[mint];
      if (!row || typeof row !== 'object' || !row.wallets) return;
      book.positions[mint] = row;
    });
  }

  function emit(payload) {
    const row = {
      at: now(),
      action: payload.action || 'hold',
      reason: payload.reason || '',
      mint: payload.mint || null,
      symbol: payload.symbol || null,
      address: payload.address || null,
      signature: payload.signature || null,
      ok: payload.ok === true,
      tokens: Number.isFinite(Number(payload.tokens)) ? Number(payload.tokens) : null
    };
    if (payload.mint && book.positions[payload.mint]) {
      const history = book.positions[payload.mint].history || [];
      history.push(row);
      book.positions[payload.mint].history = history.slice(-30);
    }
    if (typeof deps.onAction === 'function') {
      try { deps.onAction(row); } catch (err) { /* logging must not block a sell */ }
    }
    return row;
  }

  function snapshot() {
    const ladder = params();
    const live = isLive() === true;
    const positions = Object.keys(book.positions).map(mint => {
      const row = book.positions[mint];
      const mcap = Number(row.lastMcapUsd);
      const wallets = Object.keys(row.wallets || {}).map(address => walletView(address, row.wallets[address], ladder, mcap));
      const lead = wallets[0] || null;
      return {
        mint,
        symbol: row.symbol || null,
        name: row.name || null,
        source: row.source || null,
        attachedAt: row.attachedAt || null,
        lastMcapUsd: Number.isFinite(mcap) ? mcap : null,
        multiple: lead ? lead.multiple : null,
        nextStep: lead ? lead.nextStep : null,
        wallets,
        history: (row.history || []).slice(-8)
      };
    });
    return {
      enabled: book.enabled === true,
      live,
      paused: live !== true,
      executing: live === true && book.enabled === true,
      params: ladder,
      positions
    };
  }

  function setEnabled(enabled) {
    book.enabled = enabled === true;
    emit({
      action: book.enabled ? 'enable' : 'disable',
      reason: book.enabled
        ? 'Live exit ladder on. Open positions stay protected while the desk is LIVE.'
        : 'Live exit ladder off. Open positions stay tracked and are not sold until it is turned back on.',
      ok: true
    });
    persist();
    return snapshot();
  }

  function attach(input = {}) {
    const mint = String(input.mint || '').trim();
    if (!mint) {
      const err = new Error('A mint is required to attach the live exit ladder');
      err.statusCode = 400;
      throw err;
    }
    if (book.positions[mint]) return { attached: true, existing: true, mint, snapshot: snapshot() };
    const wallets = {};
    const skipped = [];
    (Array.isArray(input.wallets) ? input.wallets : []).forEach(row => {
      const address = row && row.address ? String(row.address) : '';
      if (!address) return;
      if (blocked(address)) {
        skipped.push(address);
        return;
      }
      const tokens = Number(row.tokens);
      const known = row.tokens != null && row.tokens !== '' && Number.isFinite(tokens) && tokens >= 0;
      const state = freshState();
      if (known && tokens > 0) state.originalTokens = tokens;
      wallets[address] = {
        remainingTokens: known ? tokens : null,
        state
      };
    });
    if (!Object.keys(wallets).length) {
      const err = new Error(skipped.length
        ? 'Live exit ladder refused: every wallet is on the leaked blocklist'
        : 'Live exit ladder needs at least one wallet');
      err.statusCode = 400;
      throw err;
    }
    book.positions[mint] = {
      mint,
      symbol: input.symbol ? String(input.symbol).slice(0, 16) : null,
      name: input.name ? String(input.name).slice(0, 32) : null,
      source: input.source === 'manual' ? 'manual' : 'auto',
      attachedAt: now(),
      lastMcapUsd: null,
      wallets,
      history: []
    };
    emit({
      action: 'attach',
      mint,
      symbol: book.positions[mint].symbol,
      reason: `Live exit ladder attached (${book.positions[mint].source}). Sells wait for LIVE mode and the ladder toggle.`,
      ok: true
    });
    skipped.forEach(address => emit({
      action: 'skip',
      mint,
      address,
      reason: 'Skipped a leaked wallet. The live ladder will not sell or track it.',
      ok: false
    }));
    persist();
    return { attached: true, existing: false, mint, snapshot: snapshot() };
  }

  function noteManualSell(mint, address, tokensSold) {
    const position = book.positions[String(mint || '')];
    if (!position || !position.wallets || !position.wallets[address]) return snapshot();
    const sold = Math.max(0, Number(tokensSold) || 0);
    const wallet = position.wallets[address];
    if (sold > 0 && wallet.remainingTokens != null) {
      wallet.remainingTokens = Math.max(0, wallet.remainingTokens - sold);
    }
    emit({
      action: 'manual-sell',
      mint: position.mint,
      symbol: position.symbol,
      address,
      tokens: sold,
      reason: `Manual sell reduced the live ladder bag by ${sold} tokens`,
      ok: true
    });
    persist();
    return snapshot();
  }

  async function reviewPosition(position, quote, at) {
    const mcapUsd = Number(quote && quote.mcapUsd);
    const liquiditySol = Number(quote && quote.liquiditySol);
    const priceSol = Number(quote && quote.priceSol);
    if (mcapUsd > 0) {
      position.lastMcapUsd = mcapUsd;
      position.lastQuote = {
        mcapUsd,
        liquiditySol: liquiditySol > 0 ? liquiditySol : 0,
        priceSol: priceSol > 0 ? priceSol : 0
      };
    }
    if (isLive() !== true) {
      return { mint: position.mint, paused: true, executed: false, sells: [] };
    }
    if (book.enabled !== true) {
      return { mint: position.mint, paused: false, enabled: false, executed: false, sells: [] };
    }
    if (!(mcapUsd > 0)) {
      return { mint: position.mint, executed: false, reason: 'no-quote', sells: [] };
    }
    const ladder = { ...params(), enabled: true };
    const jobs = [];
    let dirty = false;
    for (const address of Object.keys(position.wallets || {})) {
      if (blocked(address)) continue;
      const wallet = position.wallets[address];
      if (!wallet.state) wallet.state = freshState();
      let chain = null;
      try {
        chain = typeof deps.holding === 'function' ? await deps.holding(address, position.mint) : wallet.remainingTokens;
      } catch (err) {
        emit({
          action: 'skip',
          mint: position.mint,
          symbol: position.symbol,
          address,
          reason: `Balance read failed, so this wallet was not sold: ${err.message}`,
          ok: false
        });
        continue;
      }
      const chainTokens = Number(chain);
      if (!Number.isFinite(chainTokens) || chainTokens < 0) continue;
      const tracked = wallet.remainingTokens == null ? chainTokens : Math.min(chainTokens, wallet.remainingTokens);
      const held = Math.max(0, tracked);
      if (wallet.remainingTokens !== held) dirty = true;
      wallet.remainingTokens = held;
      if (!(held > 0)) continue;
      const plan = planExit({
        ladder,
        state: wallet.state,
        mcapUsd,
        liquiditySol: liquiditySol > 0 ? liquiditySol : 0,
        priceSol: priceSol > 0 ? priceSol : 0,
        positionTokens: held,
        now: at
      });
      if (!plan || plan.action !== 'sell') continue;
      const tokens = Math.min(Number(plan.sellTokens) || 0, held);
      if (!(tokens > 0)) continue;
      jobs.push({
        address,
        wallet,
        held,
        plan: { ...plan, sellTokens: tokens, sellPct: Math.min(100, (tokens / held) * 100) }
      });
    }
    const settled = await Promise.all(jobs.map(async job => {
      try {
        const result = await deps.sell({
          mint: position.mint,
          address: job.address,
          pct: job.plan.sellPct
        });
        return { job, result };
      } catch (err) {
        return { job, error: err };
      }
    }));
    const sells = [];
    settled.forEach(row => {
      const signature = signatureOf(row.result);
      const sold = tokensSoldOf(row.result);
      const ok = Boolean(row.result && row.result.success === true && row.result.unconfirmed !== true && !row.error);
      if (ok) {
        const taken = Math.min(sold > 0 ? sold : row.job.plan.sellTokens, row.job.held);
        noteFill(row.job.wallet.state, { ...row.job.plan, sellTokens: taken }, at);
        row.job.wallet.remainingTokens = Math.max(0, row.job.held - taken);
      }
      const reason = row.error
        ? `Live ladder sell failed: ${row.error.message}`
        : (ok
          ? `${row.job.plan.reason}`
          : ((row.result && (row.result.error || row.result.message)) || 'Live ladder sell did not land'));
      const entry = emit({
        action: ok ? 'sell' : 'sell-failed',
        mint: position.mint,
        symbol: position.symbol,
        address: row.job.address,
        signature,
        tokens: ok ? Math.min(sold > 0 ? sold : row.job.plan.sellTokens, row.job.held) : 0,
        reason,
        ok
      });
      sells.push(entry);
    });
    if (dirty || sells.length) persist();
    return { mint: position.mint, paused: false, executed: sells.some(row => row.ok), sells };
  }

  const inflight = new Set();

  async function review(mint, quote, at = now()) {
    const key = String(mint || '');
    const position = book.positions[key];
    if (!position) return { executed: false, reason: 'not-attached', sells: [] };
    if (inflight.has(key)) return { executed: false, reason: 'busy', sells: [] };
    inflight.add(key);
    try {
      return await reviewPosition(position, quote || {}, at);
    } finally {
      inflight.delete(key);
    }
  }

  async function reviewTracked() {
    if (isLive() !== true || book.enabled !== true) return [];
    const results = [];
    for (const mint of Object.keys(book.positions)) {
      const quote = book.positions[mint].lastQuote;
      if (!quote || !(Number(quote.mcapUsd) > 0)) continue;
      results.push(await review(mint, quote));
    }
    return results;
  }

  function save() {
    persist();
    return snapshot();
  }

  load();

  return {
    snapshot,
    setEnabled,
    attach,
    noteManualSell,
    review,
    reviewTracked,
    save,
    params
  };
}

module.exports = { createLiveExitLadder };
