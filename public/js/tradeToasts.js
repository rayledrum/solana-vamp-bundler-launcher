(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.tradeToasts = api.tradeToasts;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function solMoved(row) {
    if (!row) return 0;
    const spent = Number(row.solSpent);
    if (Number.isFinite(spent) && row.solSpent != null) return spent;
    const received = Number(row.solReceived);
    return Number.isFinite(received) ? received : 0;
  }

  function walletLabel(address) {
    const text = String(address || '');
    if (text.length < 8) return text || 'wallet';
    return `${text.slice(0, 4)}…${text.slice(-4)}`;
  }

  // One toast per wallet. A failed row or a 0 SOL fill is never a success.
  function tradeToasts(label, payload) {
    const side = label === 'Sell' ? 'Sell' : 'Buy';
    const rows = payload && Array.isArray(payload.results) ? payload.results : [];
    if (!rows.length) {
      const total = Number(payload && (payload.totalSpentSol != null ? payload.totalSpentSol : payload.totalReceivedSol)) || 0;
      if (total > 0) {
        return [{ type: side === 'Sell' ? 'warning' : 'success', text: `${side === 'Sell' ? 'Sold' : 'Bought'} ${total} SOL` }];
      }
      return [{ type: 'warning', text: `${side} did not land` }];
    }
    return rows.map(row => {
      const who = walletLabel(row && row.address);
      const status = String(row && row.status || '');
      const sol = solMoved(row);
      if ((row && row.unconfirmed) || /^unconfirmed/i.test(status)) {
        return { type: 'warning', text: `${side} unconfirmed for ${who}` };
      }
      if ((row && row.skipped) || /^skipped:/i.test(status)) {
        return { type: 'warning', text: `${side} skipped for ${who}: ${status || 'no tokens'}` };
      }
      if (/success/i.test(status) && sol > 0) {
        const verb = side === 'Sell' ? 'Sold' : 'Bought';
        return { type: side === 'Sell' ? 'warning' : 'success', text: `${verb} ${sol} SOL on ${who}` };
      }
      if (/success/i.test(status)) {
        return { type: 'warning', text: `${side} on ${who} moved 0 SOL` };
      }
      return { type: 'error', text: `${side} failed for ${who}: ${status || 'trade failed'}` };
    });
  }

  return { tradeToasts };
});
