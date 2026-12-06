// Decide whether a live tick may move the chart.
// A gap, a zero, or one print far from the reserves price keeps the last good price.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.ChartFeed = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const GAP_MS = 5000;
  const SKEW_MS = 15000;
  const OUTLIER_RATIO = 2;

  function positive(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  function far(price, reference) {
    if (!(price > 0) || !(reference > 0)) return false;
    const ratio = price / reference;
    return ratio >= OUTLIER_RATIO || ratio <= 1 / OUTLIER_RATIO;
  }

  function create() {
    return {
      lastPrice: null,
      reserve: null,
      suspect: null,
      lastGoodAt: null,
      watchedAt: null,
      lastTickAt: null,
      lastReceiptAt: null,
      simulated: false,
      connected: null,
      channels: {}
    };
  }

  function connectionState(state) {
    if (!state) return null;
    const channels = state.channels;
    if (!channels) {
      if (state.connected === true) return true;
      if (state.connected === false) return false;
      return null;
    }
    if (channels.browser === false) return false;
    if (channels.chart === true || channels.pumpportal === true) return true;
    if (channels.chart === false && channels.pumpportal !== true) return false;
    return null;
  }

  function noteConnection(state, connected, channel) {
    if (!state) return state;
    if (!state.channels) state.channels = {};
    state.channels[String(channel || 'chart')] = connected !== false;
    state.connected = connectionState(state);
    return state;
  }

  function watch(state, now) {
    state.simulated = false;
    state.lastPrice = null;
    state.reserve = null;
    state.suspect = null;
    state.lastGoodAt = null;
    state.lastTickAt = null;
    state.lastReceiptAt = null;
    state.watchedAt = now;
    return state;
  }

  function seed(state, price, now) {
    const good = positive(price);
    if (!good) return state;
    state.lastPrice = good;
    state.reserve = good;
    state.suspect = null;
    state.lastGoodAt = now;
    if (state.lastTickAt == null) state.lastTickAt = now;
    return state;
  }

  // A mint this desk created in simulation has no bonding curve to subscribe to.
  function markSimLaunch(state, price, now) {
    state.simulated = true;
    state.watchedAt = now;
    const good = positive(price);
    if (good) {
      state.lastPrice = good;
      state.reserve = good;
      state.suspect = null;
      state.lastGoodAt = now;
      state.lastTickAt = now;
    } else if (state.lastGoodAt == null) {
      state.lastGoodAt = now;
    }
    return state;
  }

  function isReconnecting(state, now, gapMs) {
    if (!state || state.simulated === true) return false;
    const link = connectionState(state);
    if (link === true) return false;
    if (link === false) return true;
    if (state.lastGoodAt != null) return false;
    const gap = gapMs == null ? GAP_MS : gapMs;
    const since = state.watchedAt;
    if (since == null) return false;
    return now - since >= gap;
  }

  function sourceStamp(at, now) {
    let stamp = Number(at);
    if (!Number.isFinite(stamp) || stamp <= 0) return now;
    if (stamp >= 1e9 && stamp < 1e12) stamp *= 1000;
    if (stamp > now + SKEW_MS) return now;
    return stamp;
  }

  function tickAge(state, now) {
    if (!state || state.simulated === true) return null;
    const at = state.lastReceiptAt;
    if (at == null || !Number.isFinite(Number(now))) return null;
    return Math.max(0, Number(now) - Number(at));
  }

  function formatTickAge(ms) {
    if (ms == null || !Number.isFinite(Number(ms))) return '';
    const age = Math.max(0, Number(ms));
    if (age < 10000) return `${(age / 1000).toFixed(1)}s`;
    return `${Math.round(age / 1000)}s`;
  }

  function feedStatus(state, now) {
    if (state && state.simulated === true) {
      return { reconnecting: false, text: 'SIM launch', source: 'Simulated' };
    }
    const reconnecting = isReconnecting(state, now);
    return { reconnecting, text: reconnecting ? 'feed reconnecting' : '', source: '' };
  }

  function reservesPrice(trade) {
    const vSol = Number(trade && trade.virtualSolReserves);
    const vTok = Number(trade && trade.virtualTokenReserves);
    if (vSol > 0 && vTok > 0) return (vSol / 1e9) / (vTok / 1e6);
    if (trade && trade.priceOnly) return positive(trade.priceSol);
    return null;
  }

  function consider(state, tick) {
    const now = Number(tick && tick.now) || 0;
    const reconnecting = isReconnecting(state, now);
    const onChain = Boolean(tick && (tick.onChain === true || tick.trusted === true));
    const reserve = positive(tick && tick.reservePrice);
    if (reserve) {
      if (onChain || !state.reserve || !far(reserve, state.reserve)) {
        state.reserve = reserve;
        state.suspect = null;
      } else if (state.suspect && !far(reserve, state.suspect)) {
        state.reserve = reserve;
        state.suspect = null;
      } else {
        state.suspect = reserve;
      }
    }
    const price = positive(tick && tick.price);
    const at = sourceStamp(tick && tick.at != null ? tick.at : now, now);
    if (!price) {
      return { plot: false, price: state.lastPrice, reason: 'empty', reconnecting };
    }
    if (state.lastTickAt != null && at + SKEW_MS < state.lastTickAt) {
      const freshOnChain = onChain && Math.abs(now - at) <= SKEW_MS;
      if (!freshOnChain) {
        return { plot: false, price: state.lastPrice, reason: 'stale', reconnecting };
      }
    }
    const reference = state.reserve || state.lastPrice;
    if (reference && far(price, reference)) {
      return { plot: false, price: state.lastPrice, reason: 'outlier', reconnecting };
    }
    state.lastPrice = price;
    state.lastGoodAt = now;
    state.lastTickAt = Math.max(state.lastTickAt || 0, at);
    state.lastReceiptAt = now;
    if (!state.reserve) state.reserve = price;
    return { plot: true, price, reason: 'ok', reconnecting: false };
  }

  return {
    GAP_MS,
    SKEW_MS,
    OUTLIER_RATIO,
    create,
    watch,
    seed,
    markSimLaunch,
    noteConnection,
    consider,
    isReconnecting,
    tickAge,
    formatTickAge,
    feedStatus,
    reservesPrice,
    positive
  };
});
