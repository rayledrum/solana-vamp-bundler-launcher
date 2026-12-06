const DEFAULT_WATCHDOG_MS = 150000;

function labelAction(action) {
  const names = {
    buy: 'Buy',
    sell: 'Sell',
    'cascade-sell': 'Cascade sell',
    launch: 'Launch',
    disperse: 'Disperse',
    drain: 'Drain',
    withdraw: 'Withdraw',
    'reclaim-rent': 'Reclaim rent'
  };
  return names[action] || String(action || 'Request');
}

function runningForMs(hold, now) {
  return Math.max(0, now - hold.at);
}

function describeHold(hold, now) {
  const seconds = Math.round(runningForMs(hold, now) / 1000);
  if (hold.scope === 'global') return `${labelAction(hold.action)} is already running (${seconds}s)`;
  const who = hold.wallets.length ? hold.wallets.join(', ') : 'wallet';
  return `${labelAction(hold.action)} on ${who} is already running (${seconds}s)`;
}

function conflictPayload(hold, now) {
  return {
    ok: false,
    statusCode: 409,
    error: describeHold(hold, now),
    conflict: {
      action: hold.action,
      scope: hold.scope,
      wallets: hold.wallets.slice(),
      runningForMs: runningForMs(hold, now)
    }
  };
}

function createMutationLock(options = {}) {
  const watchdogMs = Number.isFinite(Number(options.watchdogMs)) ? Number(options.watchdogMs) : DEFAULT_WATCHDOG_MS;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const log = typeof options.log === 'function' ? options.log : console.warn;
  const walletHolds = new Map();
  let globalHold = null;
  let seq = 0;

  function drop(record) {
    if (!record || record.released) return;
    record.released = true;
    if (record.timer) clearTimeout(record.timer);
    if (record.scope === 'global') {
      if (globalHold && globalHold.token === record.token) globalHold = null;
      return;
    }
    for (const wallet of record.wallets) {
      const current = walletHolds.get(wallet);
      if (current && current.token === record.token) walletHolds.delete(wallet);
    }
  }

  function arm(record) {
    if (!(watchdogMs > 0)) return;
    record.timer = setTimeout(() => {
      if (record.released) return;
      const seconds = Math.round(runningForMs(record, now()) / 1000);
      const who = record.scope === 'global' ? 'global' : (record.wallets.join(', ') || 'wallet');
      log(`[Lock] Released ${labelAction(record.action)} on ${who} after ${seconds}s because the handler did not finish`);
      drop(record);
    }, watchdogMs);
    if (record.timer && typeof record.timer.unref === 'function') record.timer.unref();
  }

  function begin(scope, action, wallets) {
    const record = {
      token: ++seq,
      scope,
      action,
      wallets,
      at: now(),
      released: false,
      timer: null
    };
    if (scope === 'global') globalHold = record;
    else wallets.forEach(wallet => walletHolds.set(wallet, record));
    arm(record);
    return {
      ok: true,
      release() { drop(record); }
    };
  }

  function activeWalletHolds() {
    const seen = new Set();
    const holds = [];
    for (const hold of walletHolds.values()) {
      if (!hold || hold.released || seen.has(hold.token)) continue;
      seen.add(hold.token);
      holds.push(hold);
    }
    return holds;
  }

  function tryGlobal(action) {
    if (globalHold && !globalHold.released) return conflictPayload(globalHold, now());
    const busy = activeWalletHolds();
    if (busy.length) {
      const message = busy.map(hold => describeHold(hold, now())).join('; ');
      const first = busy[0];
      return {
        ok: false,
        statusCode: 409,
        error: message,
        conflict: {
          action: first.action,
          scope: 'wallet',
          wallets: busy.flatMap(hold => hold.wallets),
          runningForMs: runningForMs(first, now()),
          holds: busy.map(hold => ({
            action: hold.action,
            wallets: hold.wallets.slice(),
            runningForMs: runningForMs(hold, now())
          }))
        }
      };
    }
    return begin('global', action, []);
  }

  function tryWallets(addresses, action) {
    const wallets = [];
    for (const address of addresses || []) {
      const text = String(address || '').trim();
      if (text && !wallets.includes(text)) wallets.push(text);
    }
    if (!wallets.length) return begin('wallet', action, []);
    if (globalHold && !globalHold.released) return conflictPayload(globalHold, now());
    for (const wallet of wallets) {
      const held = walletHolds.get(wallet);
      if (held && !held.released) return conflictPayload(held, now());
    }
    return begin('wallet', action, wallets);
  }

  function snapshot() {
    return {
      global: globalHold && !globalHold.released ? {
        action: globalHold.action,
        runningForMs: runningForMs(globalHold, now())
      } : null,
      wallets: activeWalletHolds().map(hold => ({
        action: hold.action,
        wallets: hold.wallets.slice(),
        runningForMs: runningForMs(hold, now())
      }))
    };
  }

  return { tryGlobal, tryWallets, snapshot, describeHold };
}

module.exports = {
  createMutationLock,
  describeHold,
  labelAction,
  DEFAULT_WATCHDOG_MS
};
