const { PublicKey } = require('@solana/web3.js');
const { TOKEN_2022_PROGRAM_ID } = require('@solana/spl-token');
const walletManager = require('./walletManager');
const pumpfun = require('./pumpfun');
const config = require('./config');
const { assertLiveTrading } = require('./rpc');
const { assertSpendAllowed } = require('./walletBlocklist');
const {
  readOwnerTokenBalance,
  readMintTokenBalances,
  solSpentFromMeta,
  tokenChangeFromMeta,
  accountKeysFromTransaction,
  noTokensMessage
} = require('./tokenAccounts');
const WebSocket = require('ws');
const {
  requireManualSolAmount,
  requireSolTradeAmount,
  requireSellPct,
  requireBumperInterval,
  ValidationError
} = require('./validation');
const { fetchSingleVersionedTx, sendAndConfirmVersioned } = require('./portalTx');
const { emptyBook, applyBuy, applySell, quotePosition, priceFromTrade, knownTradeFeeSol } = require('./pnl');
const { pumpPortalFeedEvent } = require('./curveFeed');
const { curveState, MIGRATION_DESTINATION, ammOut } = require('./bondingCurve');
const { safetyChecks } = require('./safetyChecks');
const { DEFAULT_LADDER, freshState, planExit, noteFill, normalizeLadderSettings } = require('./research/exitLadder');
const { buildExitAlert, planBleedExit, applyEntryGate, assessMint, entryDecision } = require('./research/bleedExit');
const { scoreFarmEntry, planFarmExit } = require('./research/farmRide');
const { createVolumeStrategy, readBumpLimits, delayMs } = require('./volumeStrategy');

const ATA_RENT_SOL = 0.002;
const LIVE_BUY_BUFFER_SOL = 0.003;

class TradingEngine {
  constructor() {
    this.activeToken = null;
    this.positions = new Map();
    this.isBumping = false;
    this.bumpInterval = null;
    this.wsBroadcaster = null;
    this.pumpWs = null;
    this.simTicker = null;
    this.pumpRetry = 0;
    this.pumpRetryTimer = null;
    this.pumpMint = null;
    this.sessionSpentSol = 0;
    this.costBooks = new Map();
    this.priceSol = null;
    this.priceMint = null;
    this.curve = null;
    this.simRealSol = 0;
    this.onMintChange = null;
    this.onChainSnapshot = null;
    this.snapshotMint = null;
    this.snapshotPromise = null;
    this.snapshotAt = 0;
    this.snapshotTtlMs = 5000;
    this.seededMint = null;
    this.seedPromise = null;
    this.seedPromiseMint = null;
    this.portalFetch = fetchSingleVersionedTx;
    this.safetyBlock = (mint) => safetyChecks.buyBlockReason(mint);
    this.exitLadder = { ...DEFAULT_LADDER, enabled: false };
    this.exitState = {};
    this.bleedState = {};
    this.farmRideEnabled = config.FARM_RIDE_ENABLED;
    this.entryGate = (mint) => {
      try { return entryDecision(assessMint(mint)); }
      catch (err) { return { action: 'allow', reasons: [] }; }
    };
    this.seenTradeSigs = new Set();
    this.pumpPortalNotice = '';
  }

  rememberTrade(signature) {
    if (!signature) return false;
    if (this.seenTradeSigs.has(signature)) return true;
    this.seenTradeSigs.add(signature);
    if (this.seenTradeSigs.size > 500) {
      this.seenTradeSigs.delete(this.seenTradeSigs.values().next().value);
    }
    return false;
  }

  isLocalSimMint(mint) {
    return safetyChecks.isSimLaunch(mint || this.activeToken);
  }

  onChainChartLive() {
    return this.chartFeedConnected === true;
  }

  notePumpPortalStatus(message, connected) {
    this.pumpPortalConnected = Boolean(connected);
    if (this.pumpPortalNotice === message) return;
    this.pumpPortalNotice = message;
    console.warn(`[TradingEngine] PumpPortal: ${message}`);
    this.broadcast('FEED_STATUS', {
      channel: 'pumpportal',
      connected: Boolean(connected),
      message,
      label: 'PumpPortal'
    });
  }

  fillLabel(side, sol, address) {
    const master = walletManager.masterWallet && walletManager.masterWallet.publicKey.toBase58();
    const who = address && address === master ? 'DEV' : 'BOT';
    const verb = side === 'sell' ? 'SELL' : 'BUY';
    const amount = Number(sol);
    return `${who} ${verb} ${Number.isFinite(amount) ? amount.toFixed(4) : '0.0000'}`;
  }

  tradePayload(trade, own) {
    const mint = trade.mint || this.activeToken;
    const solAmount = Number(trade.solAmount) || 0;
    const txType = trade.txType || 'buy';
    const address = trade.traderPublicKey || trade.user || '';
    return {
      txType,
      solAmount,
      tokenAmount: Number(trade.tokenAmount) || 0,
      traderPublicKey: address || 'Unknown',
      signature: trade.signature || '',
      marketCapSol: trade.marketCapSol || 0,
      priceSol: trade.priceSol || null,
      mint,
      simulated: false,
      source: trade.source || 'helius',
      onChain: trade.onChain === true || trade.source === 'Helius bonding curve' || trade.source === 'Helius PumpSwap pool',
      chartPrice: trade.chartPrice !== false,
      own: Boolean(own),
      label: own ? (trade.label || this.fillLabel(txType, solAmount, address)) : '',
      timestamp: trade.timestamp || Date.now()
    };
  }

  ingestExternalTrade(trade) {
    if (!trade || trade.simulated) return;
    if (trade.source === 'PumpPortal' && this.onChainChartLive()) {
      trade = { ...trade, chartPrice: false, onChain: false };
    }
    const signature = trade.signature || '';
    const own = Boolean(trade.own) || (signature && this.ownTrades && this.ownTrades.has(signature));
    if (signature && own) {
      if (!this.ownTrades) this.ownTrades = new Map();
      this.ownTrades.set(signature, trade.label || this.fillLabel(trade.txType, trade.solAmount, trade.traderPublicKey || trade.user));
      if (this.ownTrades.size > 200) this.ownTrades.delete(this.ownTrades.keys().next().value);
    }
    if (signature && this.rememberTrade(signature)) {
      if (own) this.broadcast('PUBLIC_TRADE', this.tradePayload(trade, true));
      return;
    }
    const payload = this.tradePayload(trade, own);
    this.broadcast('PUBLIC_TRADE', payload);
    if (payload.chartPrice === false) return;
    const price = Number(trade.priceSol) > 0 ? Number(trade.priceSol) : priceFromTrade(trade);
    if (price) this.noteMarketPrice(payload.mint, price, { simulated: false });
  }

  noteCurve(tick) {
    if (!tick || tick.simulated || !tick.mint || tick.mint !== this.activeToken) return;
    const progressPct = tick.complete ? 100 : Number(tick.progressPct);
    if (!Number.isFinite(progressPct) && !tick.complete) return;
    this.curve = {
      mint: tick.mint,
      progressPct: Number.isFinite(progressPct) ? progressPct : 100,
      realSol: Number(tick.realSol) || 0,
      complete: Boolean(tick.complete),
      destination: tick.destination || MIGRATION_DESTINATION,
      source: tick.source || '',
      priceSol: Number(tick.priceSol) > 0 ? Number(tick.priceSol) : null,
      marketCapSol: Number(tick.marketCapSol) > 0 ? Number(tick.marketCapSol) : null,
      virtualSolReserves: Number(tick.virtualSolReserves) || 0,
      virtualTokenReserves: Number(tick.virtualTokenReserves) || 0,
      poolBaseRaw: Number(tick.poolBaseRaw) || 0,
      poolQuoteRaw: Number(tick.poolQuoteRaw) || 0
    };
    this.broadcast('CURVE_PROGRESS', this.curve);
  }

  tradePool() {
    const curve = this.curve && this.curve.mint === this.activeToken ? this.curve : null;
    if (curve && curve.complete) return walletManager.simulationMode ? 'pump' : 'pump-amm';
    if (curve && curve.complete === false) return 'pump';
    if (walletManager.simulationMode) return 'pump';
    return 'auto';
  }

  noteChartFeed(status) {
    if (!status || (status.channel && status.channel !== 'chart')) return;
    this.chartFeedConnected = status.connected !== false;
    if (this.chartFeedConnected) this.chartFeedAt = Date.now();
  }

  ingestCurvePrice(tick) {
    if (!tick || tick.simulated) return;
    this.chartFeedAt = Date.now();
    this.chartFeedConnected = true;
    this.noteCurve(tick);
    if (!(Number(tick.priceSol) > 0)) return;
    this.broadcast('PUBLIC_TRADE', {
      mint: tick.mint,
      priceSol: tick.priceSol,
      marketCapSol: tick.marketCapSol || 0,
      solUsd: tick.solUsd || null,
      priceOnly: true,
      onChain: true,
      chartPrice: true,
      simulated: false,
      source: tick.source || 'Helius bonding curve',
      txType: 'buy',
      solAmount: 0,
      tokenAmount: 0,
      virtualSolReserves: tick.virtualSolReserves || null,
      virtualTokenReserves: tick.virtualTokenReserves || null,
      timestamp: Date.now()
    });
    this.noteMarketPrice(tick.mint, tick.priceSol, { simulated: false });
    if (typeof this.onLiveExitPrice === 'function') {
      Promise.resolve(this.onLiveExitPrice(tick)).catch(() => {});
    }
  }

  bookKey(mint, address) {
    return `${mint}:${address}`;
  }

  clearMintBooks(mint) {
    const prefix = `${mint}:`;
    for (const key of [...this.costBooks.keys()]) {
      if (key.startsWith(prefix)) this.costBooks.delete(key);
    }
  }

  noteFill(mint, address, fill) {
    if (!mint || !address) return;
    const key = this.bookKey(mint, address);
    const book = this.costBooks.get(key) || emptyBook();
    const position = this.positions.get(address);
    const unknown = Boolean(position && position.costKnown === false);
    const next = fill.side === 'sell' ? applySell(book, fill) : applyBuy(book, fill);
    next.costKnown = !unknown;
    this.costBooks.set(key, next);
    if (position && next.costKnown) {
      position.costKnown = true;
      position.solInvested = next.costBasisSol;
      this.positions.set(address, position);
    }
    if (walletManager.simulationMode && position) position.source = 'sim';
    this.publishPnl(mint);
  }

  noteOnChainTokens(address, mint, tokenAmount) {
    this.applyOnChainBalance(address, mint, tokenAmount);
    if (!walletManager.simulationMode && mint === this.activeToken) this.publishPnl(mint);
  }

  applyOnChainBalance(address, mint, tokenAmount) {
    if (!mint || mint !== this.activeToken || !address) return;
    const tokens = Math.max(0, Number(tokenAmount) || 0);
    const key = this.bookKey(mint, address);
    const book = this.costBooks.get(key);
    const existing = this.positions.get(address);
    const position = existing || { tokens: 0, solInvested: 0, costKnown: true };
    if (!existing) {
      if (book && book.costKnown === true) {
        position.costKnown = true;
        position.solInvested = book.costBasisSol;
      } else if (tokens > 0) {
        position.costKnown = false;
        position.solInvested = null;
      } else {
        position.costKnown = true;
        position.solInvested = 0;
      }
    }
    position.tokens = tokens;
    if (tokens <= 0 && position.costKnown === false) {
      position.costKnown = true;
      position.solInvested = 0;
      this.costBooks.delete(key);
    } else if (position.costKnown === false) {
      position.solInvested = null;
    } else {
      const book = this.costBooks.get(key);
      if (book && book.costKnown === true) position.solInvested = book.costBasisSol;
    }
    if (!walletManager.simulationMode) position.source = 'live';
    this.positions.set(address, position);
    walletManager.noteTokenBalance(address, mint, tokens);
  }

  seedOnChainHoldings(mint) {
    if (walletManager.simulationMode || !mint || mint !== this.activeToken) return Promise.resolve();
    if (this.seededMint === mint) return Promise.resolve();
    if (this.seedPromise && this.seedPromiseMint === mint) return this.seedPromise;
    this.seedPromiseMint = mint;
    const run = (async () => {
      const wallets = walletManager.walletList();
      let failed = false;
      let balances = new Map();
      try {
        balances = await readMintTokenBalances(
          walletManager.connection,
          wallets.map(wallet => wallet.publicKey.toBase58()),
          mint
        );
      } catch (err) {
        failed = true;
        console.warn(`[Tokens] ${mint} balance read failed: ${err.message}`);
      }
      if (this.activeToken === mint) {
        for (const wallet of wallets) {
          const address = wallet.publicKey.toBase58();
          const balance = balances.get(address);
          if (!balance) continue;
          const existing = this.positions.get(address);
          if (existing && existing.costKnown === true) {
            existing.tokens = balance.ui;
            this.positions.set(address, existing);
          } else {
            const position = existing || { tokens: 0, solInvested: null, costKnown: false };
            position.tokens = balance.ui;
            if (balance.ui > 0) {
              position.costKnown = false;
              position.solInvested = null;
            } else {
              position.costKnown = true;
              position.solInvested = 0;
              position.tokens = 0;
            }
            this.positions.set(address, position);
          }
          walletManager.noteTokenBalance(address, mint, balance.ui);
        }
      }
      if (this.activeToken !== mint) return;
      const held = [...balances.values()].some(row => row && Number(row.ui) > 0);
      if (!failed && held) this.seededMint = mint;
      this.publishPnl(mint);
      this.broadcast('HOLDINGS_SEEDED', { mint });
    })();
    this.seedPromise = run.finally(() => {
      if (this.seedPromiseMint === mint) this.seedPromise = null;
    });
    return this.seedPromise;
  }

  noteMarketPrice(mint, price, meta = {}) {
    if (meta.simulated) return;
    if (!mint || mint !== this.activeToken) return;
    if (!Number.isFinite(price) || price <= 0) return;
    this.priceSol = price;
    this.priceMint = mint;
    this.publishPnl(mint);
  }

  // Same mark getLiveStats uses for a simulated holding. Reserves win when the
  // curve snapshot is loaded. A spot price covers ticks that have not carried
  // reserves. Nothing here reads the network.
  simHoldingValue(tokens) {
    const qty = Math.max(0, Number(tokens) || 0);
    const quoted = this.simSolOut(qty);
    if (quoted != null) return quoted;
    if (this.priceMint === this.activeToken && Number(this.priceSol) > 0) return qty * Number(this.priceSol);
    return pumpfun.calculateSellOutput(qty, this.simRealSol);
  }

  publishPnl(mint) {
    if (!mint || mint !== this.activeToken) return;
    if (walletManager.simulationMode) {
      this.publishSimPnl(mint);
      return;
    }
    const price = this.priceMint === mint ? this.priceSol : null;
    const addresses = new Set(walletManager.walletList().map(wallet => wallet.publicKey.toBase58()));
    for (const key of this.costBooks.keys()) {
      if (key.startsWith(`${mint}:`)) addresses.add(key.slice(mint.length + 1));
    }
    const wallets = [];
    let realizedSol = 0;
    let unrealizedSol = 0;
    let costBasisSol = 0;
    let tokens = 0;
    let valueSol = 0;
    let priced = price != null;
    let unknownCost = false;
    for (const address of addresses) {
      const book = { ...(this.costBooks.get(this.bookKey(mint, address)) || emptyBook()) };
      const position = this.positions.get(address);
      if (position && position.costKnown === false) book.costKnown = false;
      const onChain = position ? position.tokens : null;
      const quote = quotePosition(book, onChain, price);
      wallets.push({ address, ...quote });
      tokens += quote.tokens;
      if (quote.valueSol == null) priced = false;
      else valueSol += quote.valueSol;
      if (quote.costKnown === false && quote.tokens > 0) unknownCost = true;
      if (quote.unrealizedSol == null) priced = false;
      else unrealizedSol += quote.unrealizedSol;
      if (quote.costBasisSol != null) costBasisSol += quote.costBasisSol;
      if (quote.realizedSol != null) realizedSol += quote.realizedSol;
    }
    const pnlSol = !unknownCost && priced ? realizedSol + unrealizedSol : null;
    const pnlPct = pnlSol == null || costBasisSol <= 0 ? null : (pnlSol / costBasisSol) * 100;
    this.broadcast('PNL_UPDATE', {
      mint,
      priceSol: price,
      wallets,
      total: {
        tokens,
        costBasisSol: unknownCost ? null : costBasisSol,
        realizedSol: unknownCost ? null : realizedSol,
        unrealizedSol: !unknownCost && priced ? unrealizedSol : null,
        pnlSol,
        pnlPct,
        valueSol: price != null ? valueSol : null
      }
    });
  }

  publishSimPnl(mint) {
    const price = this.priceMint === mint && Number(this.priceSol) > 0 ? Number(this.priceSol) : null;
    const wallets = [];
    let costBasisSol = 0;
    let tokens = 0;
    let valueSol = 0;
    let realizedSol = 0;
    let unknownCost = false;
    for (const wallet of walletManager.walletList()) {
      const address = wallet.publicKey.toBase58();
      const position = this.positions.get(address);
      if (position && position.source === 'live') {
        wallets.push({
          address,
          tokens: 0,
          costBasisSol: 0,
          realizedSol: 0,
          unrealizedSol: 0,
          pnlSol: 0,
          pnlPct: 0,
          valueSol: 0,
          costKnown: true
        });
        continue;
      }
      const held = position || { tokens: 0, solInvested: 0, costKnown: true };
      const book = this.costBooks.get(this.bookKey(mint, address)) || emptyBook();
      const qty = Math.max(0, Number(held.tokens) || 0);
      const costKnown = held.costKnown !== false;
      const invested = costKnown ? Number((Number(held.solInvested) || 0).toFixed(4)) : null;
      const currentValue = Number(this.simHoldingValue(qty).toFixed(4));
      const realized = costKnown ? Number((Number(book.realizedSol) || 0).toFixed(4)) : null;
      const unrealized = costKnown ? Number((currentValue - invested).toFixed(4)) : null;
      const pnlSol = unrealized;
      const pnlPct = pnlSol == null || !(invested > 0) ? (costKnown ? 0 : null) : Number(((pnlSol / invested) * 100).toFixed(2));
      wallets.push({
        address,
        tokens: qty,
        costBasisSol: invested,
        realizedSol: realized,
        unrealizedSol: unrealized,
        pnlSol,
        pnlPct,
        valueSol: currentValue,
        costKnown
      });
      tokens += qty;
      if (!costKnown && qty > 0) unknownCost = true;
      else if (costKnown) {
        valueSol += currentValue;
        costBasisSol += invested;
        realizedSol += realized;
      }
    }
    const pnlSol = unknownCost ? null : Number((valueSol - costBasisSol).toFixed(4));
    const pnlPct = pnlSol == null || costBasisSol <= 0 ? null : Number(((pnlSol / costBasisSol) * 100).toFixed(2));
    this.broadcast('PNL_UPDATE', {
      mint,
      simulation: true,
      priceSol: price,
      wallets,
      total: {
        tokens,
        costBasisSol: unknownCost ? null : Number(costBasisSol.toFixed(4)),
        realizedSol: unknownCost ? null : Number(realizedSol.toFixed(4)),
        unrealizedSol: pnlSol,
        pnlSol,
        pnlPct,
        valueSol: Number(valueSol.toFixed(4))
      }
    });
  }

  setBroadcaster(fn) {
    this.wsBroadcaster = fn;
  }

  broadcast(type, payload) {
    if (this.wsBroadcaster) {
      this.wsBroadcaster({ type, payload, timestamp: Date.now() });
    }
  }

  stopPumpFeed() {
    if (this.pumpRetryTimer) {
      clearTimeout(this.pumpRetryTimer);
      this.pumpRetryTimer = null;
    }
    if (this.pumpWs) {
      const socket = this.pumpWs;
      this.pumpWs = null;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try { socket.close(); } catch (err) { /* already closed */ }
    }
    if (this.simTicker) {
      clearInterval(this.simTicker);
      this.simTicker = null;
    }
  }

  connectPumpPortal(mint) {
    this.stopPumpFeed();
    this.pumpMint = mint || null;
    this.pumpRetry = 0;
    if (!mint || this.isLocalSimMint(mint)) return;
    this.openPumpSocket(mint);
  }

  openPumpSocket(mint) {
    if (this.pumpMint !== mint) return;
    const apiKey = String(config.PUMPPORTAL_API_KEY || '').trim();
    if (!apiKey) {
      if (!walletManager.simulationMode) {
        this.notePumpPortalStatus('PumpPortal trade stream needs PUMPPORTAL_API_KEY. Chart prices come from the Helius bonding curve.', false);
      }
      return;
    }
    let socket;
    const url = `${config.PUMPPORTAL_WS}?api-key=${encodeURIComponent(apiKey)}`;
    try {
      socket = new WebSocket(url);
    } catch (err) {
      this.schedulePumpReconnect(mint, err.message);
      return;
    }
    this.pumpWs = socket;
    socket.on('open', () => {
      if (this.pumpMint !== mint || this.pumpWs !== socket) return;
      this.pumpRetry = 0;
      console.log(`[TradingEngine] Subscribed to PumpPortal trades for ${mint}`);
      socket.send(JSON.stringify({ method: 'subscribeTokenTrade', keys: [mint] }));
    });
    socket.on('message', (data) => {
      try {
        const trade = JSON.parse(data.toString());
        const event = pumpPortalFeedEvent(trade);
        if (event && event.type === 'FEED_STATUS') {
          this.notePumpPortalStatus(event.payload.message, false);
          return;
        }
        if (!event || event.type !== 'PUBLIC_TRADE') return;
        this.ingestExternalTrade({
          txType: (trade.txType || 'buy').toLowerCase(),
          solAmount: parseFloat(trade.solAmount || 0),
          tokenAmount: parseFloat(trade.tokenAmount || 0),
          traderPublicKey: trade.traderPublicKey || trade.user || 'Unknown',
          signature: trade.signature || '',
          marketCapSol: trade.marketCapSol || 0,
          mint,
          simulated: false,
          source: 'PumpPortal',
          timestamp: Date.now()
        });
      } catch (err) { /* ignore malformed feed messages */ }
    });
    socket.on('error', (err) => {
      console.warn('[TradingEngine] PumpPortal WS error:', err.message);
    });
    socket.on('close', () => {
      if (this.pumpWs === socket) this.pumpWs = null;
      this.schedulePumpReconnect(mint, 'closed');
    });
  }

  schedulePumpReconnect(mint, reason) {
    if (this.pumpMint !== mint) return;
    const delay = Math.min(30000, 1000 * (2 ** this.pumpRetry));
    this.pumpRetry += 1;
    console.warn(`[TradingEngine] PumpPortal WS ${reason}. Reconnecting in ${delay}ms.`);
    this.pumpRetryTimer = setTimeout(() => {
      this.pumpRetryTimer = null;
      this.openPumpSocket(mint);
    }, delay);
  }

  setActiveToken(mint, initialInvestments = []) {
    if (mint !== this.activeToken) this.haltBumper('Stopped: token changed', { broadcast: true });
    this.activeToken = mint;
    this.seededMint = null;
    this.seedPromise = null;
    this.seedPromiseMint = null;
    this.positions.clear();
    this.clearMintBooks(mint);
    this.priceSol = null;
    this.priceMint = null;
    this.curve = null;
    this.simRealSol = 0;
    this.sessionSpentSol = 0;
    this.snapshotMint = null;
    this.snapshotPromise = null;
    this.snapshotAt = 0;
    initialInvestments.forEach(item => {
      this.positions.set(item.address, {
        tokens: item.tokens,
        solInvested: item.sol
      });
      if ((item.tokens || 0) > 0 || (item.sol || 0) > 0) {
        this.noteFill(mint, item.address, {
          side: 'buy',
          tokensBought: item.tokens || 0,
          solSpent: item.sol || 0
        });
      }
    });
    if (!initialInvestments.length && walletManager.simulationMode) this.restoreSimPositions(mint);
    else if (walletManager.simulationMode) this.persistSimMint(mint);
    this.broadcast('TOKEN_TRACKED', { mint, positionsCount: this.positions.size, simLaunch: Boolean(mint && safetyChecks.isSimLaunch(mint)) });
    if (walletManager.simulationMode && mint) this.publishPnl(mint);
    this.connectPumpPortal(mint);
    if (this.onMintChange) this.onMintChange(mint);
  }

  async releaseSimTokenForLive() {
    const mint = this.activeToken;
    if (!mint || !safetyChecks.isSimLaunch(mint)) return null;
    const onChain = await this.mintAccountExists(mint);
    if (onChain === true) {
      if (typeof safetyChecks.clearSimLaunch === 'function') safetyChecks.clearSimLaunch(mint);
      return null;
    }
    if (onChain !== false) return null;
    this.setActiveToken(null);
    return mint;
  }

  async mintAccountExists(mint) {
    const connection = walletManager.connection;
    if (!connection || typeof connection.getAccountInfo !== 'function') return null;
    try {
      const info = await connection.getAccountInfo(new PublicKey(mint), 'confirmed');
      if (!info || !info.owner || typeof info.owner.equals !== 'function') return false;
      return info.owner.equals(config.TOKEN_PROGRAM_ID) || info.owner.equals(TOKEN_2022_PROGRAM_ID);
    } catch (err) {
      return null;
    }
  }

  async liveMintRefusal(mint) {
    if (typeof this.liveMintCheck === 'function') return this.liveMintCheck(mint);
    const onChain = await this.mintAccountExists(mint);
    if (onChain === true) {
      if (safetyChecks.isSimLaunch(mint) && typeof safetyChecks.clearSimLaunch === 'function') {
        safetyChecks.clearSimLaunch(mint);
      }
      return null;
    }
    if (onChain === false && safetyChecks.isSimLaunch(mint)) {
      return 'This token is a SIM launch — load a real CA to trade live';
    }
    if (onChain === false) return 'This mint was not found on-chain. Load a real CA to trade live.';
    return 'Could not verify this mint on-chain. Live trade was not sent.';
  }

  async getLiveStats() {
    const mint = this.activeToken;
    const subWallets = await walletManager.getSubWalletsInfo(mint);
    const master = await walletManager.getMasterInfo();
    if (this.activeToken !== mint) {
      return {
        activeToken: mint,
        stale: true,
        currentMint: this.activeToken,
        wallets: []
      };
    }

    if (!mint) {
      const walletRows = [];
      walletRows.push({
        role: 'Master Dev',
        address: master.address,
        solBalance: master.balance,
        simBalance: master.simBalance,
        liveBalance: master.liveBalance,
        liveError: master.liveError || null,
        tokens: 0,
        solInvested: 0,
        currentValue: 0,
        pnlSol: 0,
        pnlPct: 0
      });
      for (const wallet of subWallets) {
        walletRows.push({
          role: `Sub #${wallet.index}`,
          address: wallet.address,
          solBalance: wallet.solBalance,
          simBalance: wallet.simBalance,
          liveBalance: wallet.liveBalance,
          liveError: wallet.liveError || null,
          tokens: 0,
          solInvested: 0,
          currentValue: 0,
          pnlSol: 0,
          pnlPct: 0
        });
      }
      return {
        activeToken: null,
        stale: false,
        totalTokens: 0,
        totalSolInvested: 0,
        currentSolValue: 0,
        pnlSol: 0,
        pnlPct: 0,
        curveProgressPct: 0,
        wallets: walletRows
      };
    }

    if (walletManager.simulationMode) {
      try {
        await this.requestChainSnapshot(mint);
      } catch (err) {
        console.warn('[Curve] Snapshot failed:', err.message);
      }
      if (this.activeToken !== mint) {
        return {
          activeToken: mint,
          stale: true,
          currentMint: this.activeToken,
          wallets: []
        };
      }
    } else {
      try {
        await this.seedOnChainHoldings(mint);
      } catch (err) {
        console.warn('[Tokens] Holding seed failed:', err.message);
      }
      if (this.activeToken !== mint) {
        return {
          activeToken: mint,
          stale: true,
          currentMint: this.activeToken,
          wallets: []
        };
      }
    }

    const dexInfo = await pumpfun.getTokenDexInfo(mint);
    if (this.activeToken !== mint) {
      return {
        activeToken: mint,
        stale: true,
        currentMint: this.activeToken,
        wallets: []
      };
    }

    let totalTokens = 0;
    let totalInvested = 0;
    const walletRows = [];

    const devPos = this.positions.get(master.address) || { tokens: 0, solInvested: 0, costKnown: true };
    const livePrice = !walletManager.simulationMode && this.priceMint === mint && this.priceSol > 0 ? this.priceSol : null;
    const curvePrice = !walletManager.simulationMode && this.curve && this.curve.mint === mint && Number(this.curve.priceSol) > 0
      ? Number(this.curve.priceSol)
      : null;
    const mark = livePrice != null ? livePrice : curvePrice;
    const valueOf = (tokens) => {
      if (mark != null) return tokens * mark;
      if (!walletManager.simulationMode) return 0;
      return this.simHoldingValue(tokens);
    };
    const present = (address, position) => {
      const tokens = Math.max(0, Number(position.tokens) || 0);
      const currentValue = valueOf(tokens);
      if (!walletManager.simulationMode) {
        const book = { ...(this.costBooks.get(this.bookKey(mint, address)) || emptyBook()) };
        if (position.costKnown === false) book.costKnown = false;
        const quote = quotePosition(book, tokens, mark);
        return {
          tokens,
          solInvested: quote.costKnown ? Number((quote.costBasisSol || 0).toFixed(4)) : null,
          currentValue: quote.valueSol == null ? 0 : Number(quote.valueSol.toFixed(4)),
          pnlSol: quote.pnlSol == null ? null : Number(quote.pnlSol.toFixed(4)),
          pnlPct: quote.pnlPct == null ? null : Number(quote.pnlPct.toFixed(2))
        };
      }
      const invested = Number(position.solInvested) || 0;
      const pnlSol = currentValue - invested;
      const pnlPct = invested > 0 ? (pnlSol / invested) * 100 : 0;
      return {
        tokens,
        solInvested: Number(invested.toFixed(4)),
        currentValue: Number(currentValue.toFixed(4)),
        pnlSol: Number(pnlSol.toFixed(4)),
        pnlPct: Number(pnlPct.toFixed(2))
      };
    };
    const devPresented = present(master.address, devPos);
    totalTokens += devPresented.tokens;
    if (devPresented.solInvested != null) totalInvested += devPresented.solInvested;

    walletRows.push({
      role: 'Master Dev',
      address: master.address,
      solBalance: master.balance,
      simBalance: master.simBalance,
      liveBalance: master.liveBalance,
      liveError: master.liveError || null,
      ...devPresented
    });

    for (const wallet of subWallets) {
      const position = this.positions.get(wallet.address) || { tokens: wallet.tokenBalance, solInvested: 0, costKnown: true };
      const presented = present(wallet.address, position);
      totalTokens += presented.tokens;
      if (presented.solInvested != null) totalInvested += presented.solInvested;

      walletRows.push({
        role: `Sub #${wallet.index}`,
        address: wallet.address,
        solBalance: wallet.solBalance,
        simBalance: wallet.simBalance,
        liveBalance: wallet.liveBalance,
        liveError: wallet.liveError || null,
        ...presented
      });
    }

    const unknownCost = walletRows.some(row => row.solInvested == null && row.tokens > 0);
    const currentSolValue = walletRows.reduce((sum, row) => sum + (Number(row.currentValue) || 0), 0);
    const pnlSol = unknownCost ? null : currentSolValue - totalInvested;
    const pnlPct = pnlSol == null || totalInvested <= 0 ? null : (pnlSol / totalInvested) * 100;
    const modeled = curveState(this.simRealSol);
    const liveCurve = this.curve && this.curve.mint === mint ? this.curve : null;
    const curveProgressPct = liveCurve ? liveCurve.progressPct : modeled.progressPct;
    const curveRealSol = liveCurve ? liveCurve.realSol : modeled.realSol;
    const curveComplete = liveCurve ? liveCurve.complete : modeled.complete;
    const curveDestination = liveCurve ? liveCurve.destination : modeled.destination;

    return {
      activeToken: mint,
      stale: false,
      totalTokens: Math.floor(totalTokens),
      totalSolInvested: unknownCost ? null : Number(totalInvested.toFixed(4)),
      currentSolValue: Number(currentSolValue.toFixed(4)),
      pnlSol: pnlSol == null ? null : Number(pnlSol.toFixed(4)),
      pnlPct: pnlPct == null ? null : Number(pnlPct.toFixed(2)),
      curveProgressPct,
      curveRealSol,
      curveComplete,
      curveDestination,
      curvePriceSol: liveCurve && liveCurve.priceSol > 0 ? liveCurve.priceSol : null,
      curveMarketCapSol: liveCurve && liveCurve.marketCapSol > 0 ? liveCurve.marketCapSol : null,
      dexInfo,
      wallets: walletRows
    };
  }

  latestChartTick() {
    const curve = this.curve;
    const mint = this.activeToken;
    if (!curve || !mint || curve.mint !== mint || this.isLocalSimMint(mint)) return null;
    if (!(Number(curve.priceSol) > 0)) return null;
    return {
      mint,
      priceSol: curve.priceSol,
      marketCapSol: curve.marketCapSol || 0,
      priceOnly: true,
      onChain: true,
      chartPrice: true,
      simulated: false,
      source: curve.source || 'Helius bonding curve',
      txType: 'buy',
      solAmount: 0,
      tokenAmount: 0,
      virtualSolReserves: curve.virtualSolReserves || null,
      virtualTokenReserves: curve.virtualTokenReserves || null,
      timestamp: Date.now()
    };
  }

  requestChainSnapshot(mint, now = Date.now()) {
    if (!mint || this.isLocalSimMint(mint) || !walletManager.simulationMode || typeof this.onChainSnapshot !== 'function') return null;
    const ttl = walletManager.simulationMode ? 30000 : (this.snapshotTtlMs || 5000);
    const fresh = this.snapshotMint === mint && this.snapshotPromise && (now - (this.snapshotAt || 0)) < ttl;
    if (fresh) return this.snapshotPromise;
    this.snapshotMint = mint;
    this.snapshotAt = now;
    this.snapshotPromise = Promise.resolve()
      .then(() => this.onChainSnapshot(mint))
      .catch(err => {
        console.warn('[Curve] Snapshot failed:', err.message);
        return null;
      });
    return this.snapshotPromise;
  }

  simReservePair() {
    const curve = this.curve && this.curve.mint === this.activeToken ? this.curve : null;
    if (!curve) return null;
    if (curve.complete && curve.poolBaseRaw > 0 && curve.poolQuoteRaw > 0) {
      return { tokenRaw: curve.poolBaseRaw, solRaw: curve.poolQuoteRaw, pool: true };
    }
    if (!curve.complete && curve.virtualTokenReserves > 0 && curve.virtualSolReserves > 0) {
      return { tokenRaw: curve.virtualTokenReserves, solRaw: curve.virtualSolReserves, pool: false };
    }
    return null;
  }

  simTokensOut(solAmount) {
    const reserves = this.simReservePair();
    if (!reserves) return null;
    const lamports = BigInt(Math.max(0, Math.round(Number(solAmount) * 1e9)));
    return Number(ammOut(lamports, reserves.solRaw, reserves.tokenRaw)) / 1e6;
  }

  simSolOut(tokenUi) {
    const reserves = this.simReservePair();
    if (!reserves) return null;
    const raw = BigInt(Math.max(0, Math.floor(Number(tokenUi) * 1e6)));
    return Number(ammOut(raw, reserves.tokenRaw, reserves.solRaw)) / 1e9;
  }

  applySimReserves(side, solUi, tokenUi) {
    const curve = this.curve && this.curve.mint === this.activeToken ? this.curve : null;
    const reserves = this.simReservePair();
    if (!curve || !reserves) return;
    const solRaw = Math.round(Number(solUi) * 1e9);
    const tokenRaw = Math.floor(Number(tokenUi) * 1e6);
    if (reserves.pool) {
      curve.poolQuoteRaw = Math.max(0, curve.poolQuoteRaw + (side === 'buy' ? solRaw : -solRaw));
      curve.poolBaseRaw = Math.max(0, curve.poolBaseRaw + (side === 'buy' ? -tokenRaw : tokenRaw));
    } else {
      curve.virtualSolReserves = Math.max(0, curve.virtualSolReserves + (side === 'buy' ? solRaw : -solRaw));
      curve.virtualTokenReserves = Math.max(0, curve.virtualTokenReserves + (side === 'buy' ? -tokenRaw : tokenRaw));
    }
    const next = this.simReservePair();
    if (next && next.tokenRaw > 0) curve.priceSol = (next.solRaw / 1e9) / (next.tokenRaw / 1e6);
  }

  persistSimMint(mint) {
    if (!walletManager.simulationMode || !mint || typeof walletManager.noteSimPositions !== 'function') return;
    const positions = {};
    for (const [address, position] of this.positions.entries()) {
      positions[address] = {
        tokens: Number(position.tokens) || 0,
        solInvested: Number(position.solInvested) || 0,
        costKnown: position.costKnown !== false
      };
    }
    const books = {};
    const prefix = `${mint}:`;
    for (const [key, book] of this.costBooks.entries()) {
      if (key.startsWith(prefix)) books[key.slice(prefix.length)] = book;
    }
    walletManager.noteSimPositions(mint, { positions, books });
  }

  restoreSimPositions(mint) {
    const saved = walletManager.simPositions && walletManager.simPositions[mint];
    if (!saved) return;
    for (const [address, position] of Object.entries(saved.positions || {})) {
      this.positions.set(address, {
        tokens: Number(position.tokens) || 0,
        solInvested: Number(position.solInvested) || 0,
        costKnown: position.costKnown !== false,
        source: 'sim'
      });
    }
    for (const [address, book] of Object.entries(saved.books || {})) {
      this.costBooks.set(this.bookKey(mint, address), book);
    }
  }

  fundedSimWallets() {
    return walletManager.walletList()
      .map(wallet => wallet.publicKey.toBase58())
      .filter(address => walletManager.simBalanceOf(address) > 0);
  }

  knownTargets(walletAddresses) {
    if (Array.isArray(walletAddresses) && walletAddresses.length > 0) return walletAddresses;
    if (!walletManager.simulationMode) {
      const loaded = walletManager.walletList().map(wallet => wallet.publicKey.toBase58());
      if (loaded.length) return loaded;
    }
    return Array.from(this.positions.keys());
  }

  async onChainTokenUi(owner, mint) {
    const ownerKey = owner.publicKey ? owner.publicKey.toBase58() : String(owner);
    const balance = await readOwnerTokenBalance(walletManager.connection, ownerKey, mint);
    return balance.ui;
  }

  async fetchConfirmedTransaction(signature) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const tx = await walletManager.connection.getTransaction(signature, {
        maxSupportedTransactionVersion: 0,
        commitment: 'confirmed'
      });
      if (tx && tx.meta) return tx;
      await new Promise(resolve => setTimeout(resolve, 400));
    }
    return null;
  }

  async confirmedFill(signature, owner, mint) {
    const tx = await this.fetchConfirmedTransaction(signature);
    if (!tx) return null;
    const keys = accountKeysFromTransaction(tx);
    const solDelta = solSpentFromMeta(tx.meta, keys, owner);
    const tokens = tokenChangeFromMeta(tx.meta, owner, mint);
    return { solDelta, ...tokens };
  }

  tradeError(result) {
    if (result.success) return result;
    const lines = [];
    const walk = (rows) => {
      (rows || []).forEach(row => {
        if (row && Array.isArray(row.results)) walk(row.results);
        else if (row && row.status && !/success/i.test(String(row.status))) lines.push(String(row.status));
      });
    };
    walk(result.results);
    if (!result.error) result.error = lines.join('; ') || 'Trade failed';
    return result;
  }

  reserveSession(sol) {
    if (this.sessionBuyWouldExceed(sol)) {
      throw new ValidationError(
        `Session spend would be ${(this.sessionSpentSol + sol).toFixed(4)} SOL, above the cap of ${config.MAX_SOL_PER_SESSION} SOL`
      );
    }
  }

  sessionBuyWouldExceed(sol) {
    const next = (Number(this.sessionSpentSol) || 0)
      + (Number(this.sessionReservedSol) || 0)
      + Math.max(0, Number(sol) || 0);
    return next > config.MAX_SOL_PER_SESSION + 1e-9;
  }

  holdSession(sol) {
    const amount = Math.max(0, Number(sol) || 0);
    this.sessionReservedSol = (Number(this.sessionReservedSol) || 0) + amount;
    return amount;
  }

  releaseSessionHold(sol) {
    const amount = Math.max(0, Number(sol) || 0);
    this.sessionReservedSol = Math.max(0, (Number(this.sessionReservedSol) || 0) - amount);
  }

  tallyTradeResults(results) {
    let failures = 0;
    let unconfirmed = 0;
    let skipped = 0;
    let successCount = 0;
    for (const row of results || []) {
      if (!row) continue;
      if (row.unconfirmed) unconfirmed += 1;
      else if (row.skipped) skipped += 1;
      else if (/success/i.test(String(row.status || ''))) successCount += 1;
      else failures += 1;
    }
    return { failures, unconfirmed, skipped, successCount };
  }

  async readSellBalance(signer, mint, sellPct) {
    let uiBalance = await this.onChainTokenUi(signer, mint);
    if (uiBalance > 0 || sellPct !== 100) return uiBalance;
    const retries = this.zeroBalanceRetries == null ? 2 : this.zeroBalanceRetries;
    const delay = this.zeroBalanceDelayMs == null ? 500 : this.zeroBalanceDelayMs;
    for (let attempt = 0; attempt < retries; attempt += 1) {
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
      uiBalance = await this.onChainTokenUi(signer, mint);
      if (uiBalance > 0) return uiBalance;
    }
    return uiBalance;
  }

  emptySellResult(addr, sellPct) {
    const recorded = Number((this.positions.get(addr) || {}).tokens) || 0;
    if (sellPct === 100 && recorded > 0) {
      return {
        address: addr,
        tokensSold: 0,
        status: `Failed: chain balance is 0 after retries but the recorded position is ${recorded} tokens`
      };
    }
    if (sellPct === 100) {
      return {
        address: addr,
        tokensSold: 0,
        skipped: true,
        status: 'Skipped: chain balance is 0 and the recorded position is 0'
      };
    }
    return null;
  }

  noteUnconfirmed(entry) {
    if (!entry || !entry.signature || walletManager.simulationMode) return;
    if (!this.unconfirmedFills) this.unconfirmedFills = [];
    if (this.unconfirmedFills.some(row => row.signature === entry.signature)) return;
    this.unconfirmedFills.push({
      signature: entry.signature,
      address: entry.address,
      mint: entry.mint,
      side: entry.side,
      solAmount: entry.solAmount == null ? null : entry.solAmount,
      at: entry.at || Date.now()
    });
    this.scheduleReconcile();
  }

  scheduleReconcile() {
    if (this.reconcileTimer || walletManager.simulationMode) return;
    const delay = this.reconcileDelayMs == null ? 4000 : this.reconcileDelayMs;
    if (!(delay >= 0)) return;
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null;
      this.reconcileUnconfirmed().catch(() => {});
    }, delay);
    if (this.reconcileTimer && typeof this.reconcileTimer.unref === 'function') this.reconcileTimer.unref();
  }

  async reconcileUnconfirmed() {
    const pending = (this.unconfirmedFills || []).slice();
    if (!pending.length || walletManager.simulationMode) return { checked: 0, landed: 0 };
    if (!this.reconcilingSigs) this.reconcilingSigs = new Set();
    let payload = null;
    try {
      payload = await walletManager.connection.getSignatureStatuses(
        pending.map(row => row.signature),
        { searchTransactionHistory: true }
      );
    } catch (err) {
      this.scheduleReconcile();
      return { checked: pending.length, landed: 0 };
    }
    const rows = payload && payload.value ? payload.value : [];
    const keep = [];
    let landed = 0;
    for (let i = 0; i < pending.length; i += 1) {
      const entry = pending[i];
      const row = rows[i];
      if (!row) {
        if (Date.now() - entry.at < (this.unconfirmedTtlMs || 180000)) keep.push(entry);
        continue;
      }
      if (row.err) {
        this.broadcast('TRADE_RECONCILED', {
          signature: entry.signature,
          address: entry.address,
          mint: entry.mint,
          side: entry.side,
          status: 'failed'
        });
        continue;
      }
      const confirmation = row.confirmationStatus;
      const confirmed = confirmation === 'confirmed' || confirmation === 'finalized'
        || (confirmation !== 'processed' && (row.confirmations == null || row.confirmations >= 1));
      if (!confirmed) {
        keep.push(entry);
        continue;
      }
      if (this.reconcilingSigs.has(entry.signature)) {
        keep.push(entry);
        continue;
      }
      this.reconcilingSigs.add(entry.signature);
      let applied = false;
      try {
        applied = await this.applyReconciledFill(entry);
      } catch (err) {
        applied = false;
      } finally {
        this.reconcilingSigs.delete(entry.signature);
      }
      if (applied) landed += 1;
      else keep.push(entry);
    }
    this.unconfirmedFills = keep;
    if (keep.length) this.scheduleReconcile();
    return { checked: pending.length, landed };
  }

  async applyReconciledFill(entry) {
    if (!entry || !entry.signature) return false;
    if (!this.appliedLiveSigs) this.appliedLiveSigs = new Set();
    if (this.appliedLiveSigs.has(entry.signature)) return true;
    const settled = await this.confirmedFill(entry.signature, entry.address, entry.mint);
    if (!settled) return false;
    this.appliedLiveSigs.add(entry.signature);
    const sameMint = this.activeToken === entry.mint;
    const previous = this.positions.get(entry.address) || { tokens: 0, solInvested: 0, costKnown: true };
    if (entry.side === 'sell') {
      let postTokens = settled.postUi;
      if (postTokens == null && sameMint) {
        const signer = walletManager.resolveSigner(entry.address);
        if (signer) postTokens = await this.onChainTokenUi(signer, entry.mint);
      }
      if (postTokens == null) postTokens = Math.max(0, (Number(previous.tokens) || 0) - Math.max(0, -(settled.delta || 0)));
      const sold = Math.max(0, settled.delta != null ? -settled.delta : (Number(previous.tokens) || 0) - postTokens);
      const solReceived = settled.solDelta != null
        ? Math.max(0, -settled.solDelta)
        : Math.max(0, pumpfun.calculateSellOutput(sold, 15) - knownTradeFeeSol(config.PRIORITY_FEE_SOL));
      if (sameMint) {
        const position = this.positions.get(entry.address) || { tokens: postTokens, solInvested: 0, costKnown: true };
        position.tokens = postTokens;
        this.positions.set(entry.address, position);
        this.noteSessionSell(solReceived);
        walletManager.invalidateLiveBalances();
        walletManager.noteTokenBalance(entry.address, entry.mint, postTokens);
        this.noteFill(entry.mint, entry.address, { side: 'sell', tokensSold: sold, solReceived });
      }
      this.ingestExternalTrade({
        txType: 'sell',
        solAmount: solReceived,
        tokenAmount: sold,
        priceSol: sold > 0 ? solReceived / sold : null,
        traderPublicKey: entry.address,
        signature: entry.signature,
        mint: entry.mint,
        own: true,
        label: this.fillLabel('sell', solReceived, entry.address),
        simulated: false,
        source: 'wallet'
      });
    } else {
      let postTokens = settled.postUi;
      if (postTokens == null && sameMint) {
        const signer = walletManager.resolveSigner(entry.address);
        if (signer) postTokens = await this.onChainTokenUi(signer, entry.mint);
      }
      const tokensOut = Math.max(0, settled.delta != null ? settled.delta : 0);
      if (postTokens == null) postTokens = (Number(previous.tokens) || 0) + tokensOut;
      const solSpent = settled.solDelta != null
        ? Math.max(0, settled.solDelta)
        : (Number(entry.solAmount) || 0) + knownTradeFeeSol(config.PRIORITY_FEE_SOL);
      if (sameMint) {
        const position = this.positions.get(entry.address) || { tokens: 0, solInvested: 0, costKnown: true };
        position.tokens = postTokens;
        if (position.costKnown === false) position.solInvested = null;
        else position.solInvested = (Number(position.solInvested) || 0) + solSpent;
        this.positions.set(entry.address, position);
        this.noteSessionBuy(solSpent);
        walletManager.invalidateLiveBalances();
        walletManager.noteTokenBalance(entry.address, entry.mint, postTokens);
        this.noteFill(entry.mint, entry.address, { side: 'buy', tokensBought: tokensOut, solSpent });
      }
      this.ingestExternalTrade({
        txType: 'buy',
        solAmount: solSpent,
        tokenAmount: tokensOut,
        priceSol: tokensOut > 0 ? solSpent / tokensOut : null,
        traderPublicKey: entry.address,
        signature: entry.signature,
        mint: entry.mint,
        own: true,
        label: this.fillLabel('buy', solSpent, entry.address),
        simulated: false,
        source: 'wallet'
      });
    }
    this.broadcast('TRADE_RECONCILED', {
      signature: entry.signature,
      address: entry.address,
      mint: entry.mint,
      side: entry.side,
      status: 'confirmed'
    });
    return true;
  }

  async liveBuyWallet({ address, signer, mint, amountPerWallet, reserved }) {
    try {
      if (this.activeToken !== mint) {
        return { address, solSpent: 0, tokensBought: 0, status: 'Error: active token changed' };
      }
      const tx = await this.portalFetch({
        publicKey: address,
        action: 'buy',
        mint,
        denominatedInSol: 'true',
        amount: amountPerWallet,
        slippage: config.SLIPPAGE_PCT,
        priorityFee: config.PRIORITY_FEE_SOL,
        pool: this.tradePool()
      });
      tx.sign([signer]);
      const signature = await sendAndConfirmVersioned(walletManager.connection, tx);
      const settled = await this.confirmedFill(signature, address, mint);
      const previous = (this.positions.get(address) || { tokens: 0, solInvested: 0 });
      let postTokens = settled ? settled.postUi : null;
      if (postTokens == null) postTokens = await this.onChainTokenUi(signer, mint);
      const tokensOut = settled ? Math.max(0, settled.delta) : Math.max(0, postTokens - previous.tokens);
      const solSpent = settled && settled.solDelta != null
        ? Math.max(0, settled.solDelta)
        : amountPerWallet + knownTradeFeeSol(config.PRIORITY_FEE_SOL);
      const position = this.positions.get(address) || { tokens: 0, solInvested: 0, costKnown: true };
      position.tokens = postTokens;
      if (position.costKnown === false) position.solInvested = null;
      else position.solInvested = (Number(position.solInvested) || 0) + solSpent;
      this.positions.set(address, position);
      this.noteSessionBuy(solSpent);
      walletManager.invalidateLiveBalances();
      walletManager.noteTokenBalance(address, mint, postTokens);
      this.noteFill(mint, address, { side: 'buy', tokensBought: tokensOut, solSpent });
      if (!this.appliedLiveSigs) this.appliedLiveSigs = new Set();
      this.appliedLiveSigs.add(signature);
      this.ingestExternalTrade({
        txType: 'buy',
        solAmount: solSpent,
        tokenAmount: tokensOut,
        priceSol: tokensOut > 0 ? solSpent / tokensOut : null,
        traderPublicKey: address,
        signature,
        mint,
        own: true,
        label: this.fillLabel('buy', solSpent, address),
        simulated: false,
        source: 'wallet'
      });
      return {
        address,
        solSpent,
        tokensBought: tokensOut,
        txSignature: signature,
        status: 'Success'
      };
    } catch (err) {
      if (err && err.unconfirmed && err.signature) {
        this.noteUnconfirmed({
          signature: err.signature,
          address,
          mint,
          side: 'buy',
          solAmount: amountPerWallet
        });
        walletManager.invalidateLiveBalances();
        return {
          address,
          solSpent: 0,
          tokensBought: 0,
          txSignature: err.signature,
          status: 'Unconfirmed',
          unconfirmed: true
        };
      }
      return {
        address,
        solSpent: 0,
        tokensBought: 0,
        status: 'Failed: ' + (err && err.message ? err.message : 'trade failed')
      };
    } finally {
      if (reserved) this.releaseSessionHold(reserved);
    }
  }

  async liveSellWallet({ address, signer, mint, sellPct, fraction, pinned, reserved }) {
    try {
      if (!pinned && this.activeToken !== mint) {
        return { address, tokensSold: 0, status: 'Error: active token changed' };
      }
      const uiBalance = await this.readSellBalance(signer, mint, sellPct);
      if (!(uiBalance > 0)) {
        const empty = this.emptySellResult(address, sellPct);
        if (empty) return empty;
        return { address, tokensSold: 0, status: noTokensMessage(address, mint) };
      }
      const sellAll = sellPct === 100;
      const tokensToSell = sellAll ? uiBalance : uiBalance * fraction;
      const tx = await this.portalFetch({
        publicKey: address,
        action: 'sell',
        mint,
        denominatedInSol: 'false',
        amount: sellAll ? '100%' : tokensToSell,
        slippage: config.SLIPPAGE_PCT,
        priorityFee: config.PRIORITY_FEE_SOL,
        pool: this.tradePool()
      });
      tx.sign([signer]);
      const signature = await sendAndConfirmVersioned(walletManager.connection, tx);
      const settled = await this.confirmedFill(signature, address, mint);
      const postTokens = settled ? settled.postUi : await this.onChainTokenUi(signer, mint);
      const sold = settled ? Math.max(0, -settled.delta) : Math.max(0, uiBalance - postTokens);
      const solReceived = settled && settled.solDelta != null
        ? Math.max(0, -settled.solDelta)
        : Math.max(0, pumpfun.calculateSellOutput(sold || tokensToSell, 15) - knownTradeFeeSol(config.PRIORITY_FEE_SOL));
      const position = this.positions.get(address) || { tokens: uiBalance, solInvested: 0 };
      position.tokens = postTokens;
      this.positions.set(address, position);
      this.noteSessionSell(solReceived);
      walletManager.invalidateLiveBalances();
      walletManager.noteTokenBalance(address, mint, postTokens);
      this.noteFill(mint, address, { side: 'sell', tokensSold: sold, solReceived });
      if (!this.appliedLiveSigs) this.appliedLiveSigs = new Set();
      this.appliedLiveSigs.add(signature);
      this.ingestExternalTrade({
        txType: 'sell',
        solAmount: solReceived,
        tokenAmount: sold,
        priceSol: sold > 0 ? solReceived / sold : null,
        traderPublicKey: address,
        signature,
        mint,
        own: true,
        label: this.fillLabel('sell', solReceived, address),
        simulated: false,
        source: 'wallet'
      });
      return {
        address,
        tokensSold: sold,
        solReceived: Number(solReceived.toFixed(4)),
        txSignature: signature,
        status: 'Success'
      };
    } catch (err) {
      if (err && err.unconfirmed && err.signature) {
        this.noteUnconfirmed({
          signature: err.signature,
          address,
          mint,
          side: 'sell',
          solAmount: null
        });
        walletManager.invalidateLiveBalances();
        return {
          address,
          tokensSold: 0,
          txSignature: err.signature,
          status: 'Unconfirmed',
          unconfirmed: true
        };
      }
      return {
        address,
        tokensSold: 0,
        status: 'Failed: ' + (err && err.message ? err.message : 'trade failed')
      };
    } finally {
      if (reserved) this.releaseSessionHold(reserved);
    }
  }

  noteSessionBuy(sol) {
    this.sessionSpentSol = Math.max(0, (Number(this.sessionSpentSol) || 0) + Math.max(0, Number(sol) || 0));
  }

  noteSessionSell(sol) {
    this.sessionSpentSol = Math.max(0, (Number(this.sessionSpentSol) || 0) - Math.max(0, Number(sol) || 0));
  }

  liveBuyOverheadSol() {
    const priority = Number(config.PRIORITY_FEE_SOL);
    const fee = Number.isFinite(priority) && priority > 0 ? priority : 0;
    return fee + ATA_RENT_SOL + LIVE_BUY_BUFFER_SOL;
  }

  spendableSol(address) {
    const balance = this.walletSol(address);
    if (balance == null || !Number.isFinite(balance)) return null;
    if (walletManager.simulationMode) return balance - knownTradeFeeSol(config.PRIORITY_FEE_SOL);
    return balance - this.liveBuyOverheadSol();
  }

  async executeBuy({ solAmount, walletAddresses = [], manual = false } = {}) {
    const mint = this.activeToken;
    if (!mint) throw new ValidationError('No active token is currently selected');
    let amountPerWallet = manual ? requireManualSolAmount(solAmount) : requireSolTradeAmount(solAmount);
    if (typeof this.safetyBlock === 'function') {
      const blocked = await this.safetyBlock(mint);
      if (blocked) throw new ValidationError(blocked);
    }
    const isSim = walletManager.simulationMode;
    if (!isSim) assertLiveTrading();
    if (isSim && typeof this.entryGate === 'function') {
      const gated = applyEntryGate(true, await this.entryGate(mint), amountPerWallet);
      if (gated.action === 'skip') {
        throw new ValidationError(`Buy skipped: ${(gated.reasons || []).join('; ') || 'entry filter'}`);
      }
      amountPerWallet = gated.amount;
    }
    const targets = walletAddresses.length ? this.knownTargets(walletAddresses) : (isSim ? this.fundedSimWallets() : this.knownTargets([]));
    for (const addr of targets) assertSpendAllowed(addr, 'trade');
    if (!isSim && targets.some(addr => this.walletSol(addr) == null)) {
      try { await walletManager.readLiveSolMap(); } catch (err) { /* the spend check reports an unavailable balance */ }
    }
    if (!isSim) {
      const refusal = await this.liveMintRefusal(mint);
      if (refusal) throw new ValidationError(refusal);
    }

    const slots = [];
    for (const addr of targets) {
      if (this.activeToken !== mint) break;
      const slot = { result: null, run: null };
      slots.push(slot);
      const signer = walletManager.resolveSigner(addr);
      if (!signer) {
        slot.result = { address: addr, solSpent: 0, tokensBought: 0, status: 'Error: unknown wallet' };
        continue;
      }
      const spendable = this.spendableSol(addr);
      if (spendable == null || amountPerWallet > spendable + 1e-9) {
        const held = this.walletSol(addr);
        const needed = amountPerWallet + (isSim ? knownTradeFeeSol(config.PRIORITY_FEE_SOL) : this.liveBuyOverheadSol());
        const status = spendable == null
          ? 'Error: SOL balance is unavailable'
          : `Insufficient SOL: wallet holds ${held} SOL, which cannot cover ${amountPerWallet} SOL plus the priority fee, ATA rent, and buffer (${Number(needed.toFixed(6))} SOL needed)`;
        slot.result = { address: addr, solSpent: 0, tokensBought: 0, status };
        continue;
      }
      let reserved = 0;
      if (!manual) {
        try {
          this.reserveSession(amountPerWallet);
        } catch (err) {
          slot.result = { address: addr, solSpent: 0, tokensBought: 0, status: 'Error: ' + err.message };
          continue;
        }
        if (!isSim) reserved = this.holdSession(amountPerWallet);
      }

      if (isSim) {
        const quoted = this.simTokensOut(amountPerWallet);
        const tokensOut = Math.floor(quoted != null ? quoted : pumpfun.calculateBuyOutput(amountPerWallet, this.simRealSol));
        const position = this.positions.get(addr) || { tokens: 0, solInvested: 0 };
        position.tokens += tokensOut;
        position.solInvested += amountPerWallet;
        this.positions.set(addr, position);
        this.simRealSol += amountPerWallet;
        this.applySimReserves('buy', amountPerWallet, tokensOut);
        const current = walletManager.simBalanceOf(addr) || 0;
        walletManager.setSimSol(addr, current - amountPerWallet);
        this.persistSimMint(mint);
        walletManager.save();
        this.noteSessionBuy(amountPerWallet);
        this.noteFill(mint, addr, { side: 'buy', tokensBought: tokensOut, solSpent: amountPerWallet });
        this.broadcast('PUBLIC_TRADE', {
          txType: 'buy',
          solAmount: amountPerWallet,
          tokenAmount: tokensOut,
          traderPublicKey: addr,
          signature: 'sim_' + Date.now().toString(36),
          mint,
          simulated: true,
          own: true,
          label: this.fillLabel('buy', amountPerWallet, addr),
          confirmed: true,
          timestamp: Date.now()
        });
        slot.result = {
          address: addr,
          solSpent: amountPerWallet,
          tokensBought: tokensOut,
          status: 'Simulated Success'
        };
        continue;
      }

      slot.run = () => this.liveBuyWallet({ address: addr, signer, mint, amountPerWallet, reserved });
    }

    const pending = slots.filter(slot => slot.run);
    if (pending.length) {
      await Promise.all(pending.map(async slot => {
        slot.result = await slot.run();
      }));
    }
    const results = slots.map(slot => slot.result).filter(Boolean);
    let totalBoughtTokens = 0;
    let totalSpentSol = 0;
    for (const row of results) {
      if (!row || !/success/i.test(String(row.status || ''))) continue;
      totalBoughtTokens += Number(row.tokensBought) || 0;
      totalSpentSol += Number(row.solSpent) || 0;
    }
    const tally = this.tallyTradeResults(results);
    this.broadcast('BUY_EXECUTED', {
      mint,
      amountPerWallet,
      totalBoughtTokens,
      totalSpentSol: Number(totalSpentSol.toFixed(4)),
      priceSol: totalBoughtTokens > 0 ? totalSpentSol / totalBoughtTokens : null,
      resultsCount: tally.successCount,
      results
    });

    return this.tradeError({
      success: tally.failures === 0 && tally.unconfirmed === 0 && tally.successCount > 0,
      unconfirmed: tally.unconfirmed > 0,
      simulation: isSim,
      amountPerWallet,
      totalBoughtTokens,
      totalSpentSol: Number(totalSpentSol.toFixed(4)),
      results
    });
  }

  noteDeskSell(mint, results, fromLadder, isSim) {
    if (fromLadder || isSim || typeof this.onOwnSell !== 'function') return;
    try {
      this.onOwnSell({ mint, results: Array.isArray(results) ? results : [] });
    } catch (err) { /* a ladder book update must not fail the sell response */ }
  }

  // Levels are shared with the live ladder and can be edited in either mode.
  // The sim `enabled` switch still cannot turn on while the desk is live.
  updateLadderSettings(input = {}) {
    const settings = normalizeLadderSettings(input, this.exitLadder || DEFAULT_LADDER);
    this.exitLadder = {
      ...DEFAULT_LADDER,
      ...(this.exitLadder || {}),
      ...settings,
      enabled: Boolean(this.exitLadder && this.exitLadder.enabled)
    };
    return this.exitLadder;
  }

  configureExitLadder(input = {}) {
    if (!walletManager.simulationMode) {
      throw new ValidationError('Exit ladder is simulation-only and stays off in live mode');
    }
    const settings = normalizeLadderSettings(
      { ...(this.exitLadder || {}), ...(input || {}) },
      this.exitLadder || DEFAULT_LADDER
    );
    this.exitLadder = {
      ...DEFAULT_LADDER,
      ...settings,
      enabled: Boolean(input.enabled)
    };
    return this.exitLadder;
  }

  async reviewExitLadder(mint, quote = {}, now = Date.now()) {
    if (!walletManager.simulationMode) return { action: 'hold', reason: 'live', sellTokens: 0 };
    if (!this.exitLadder || !this.exitLadder.enabled) return { action: 'hold', reason: 'disabled', sellTokens: 0 };
    if (!mint || !safetyChecks.isOwnLaunch(mint)) return { action: 'hold', reason: 'not-own-launch', sellTokens: 0 };
    const master = walletManager.masterWallet.publicKey.toBase58();
    const position = this.positions.get(master);
    const tokens = position ? Number(position.tokens) || 0 : 0;
    const state = this.exitState[mint] || freshState();
    this.exitState[mint] = state;
    const plan = planExit({
      ladder: this.exitLadder,
      state,
      mcapUsd: quote.mcapUsd,
      liquiditySol: quote.liquiditySol,
      priceSol: quote.priceSol,
      positionTokens: tokens,
      now
    });
    if (plan.action !== 'sell') return plan;
    const result = await this.executeSell({
      pct: plan.sellPct,
      walletAddresses: [master],
      fromLadder: true
    });
    if (result && result.success) noteFill(state, plan, now);
    return { ...plan, result };
  }

  async reviewBleedExit(mint, context = {}, now = Date.now()) {
    const alert = buildExitAlert({
      ...context,
      floorUsd: context.floorUsd == null ? config.BLEED_FLOOR_MCAP_USD : context.floorUsd
    });
    const master = walletManager.masterWallet && walletManager.masterWallet.publicKey.toBase58();
    const position = master ? this.positions.get(master) : null;
    const tokens = position ? Number(position.tokens) || 0 : 0;
    const state = this.bleedState[mint] || { step: 0, originalTokens: null };
    const plan = planBleedExit({
      alert,
      state,
      mcapUsd: context.mcapUsd,
      mcapSol: context.mcapSol,
      solPriceUsd: context.solPriceUsd,
      floorUsd: context.floorUsd == null ? config.BLEED_FLOOR_MCAP_USD : context.floorUsd,
      positionTokens: tokens,
      slices: context.slices,
      now,
      minSliceGapMs: context.minSliceGapMs,
      minSliceDrawdownPct: context.minSliceDrawdownPct,
      linkedSells: context.linkedSells
    });
    this.bleedState[mint] = plan.state;
    if (!walletManager.simulationMode || plan.action !== 'sell') {
      return { ...alert, ...plan, acted: false, at: now };
    }
    const result = await this.executeSell({
      pct: plan.sellPct,
      walletAddresses: master ? [master] : [],
      fromLadder: true
    });
    if (result && result.success) {
      plan.state.step = plan.nextStep;
      plan.state.lastSellAt = now;
      plan.state.lastMcapUsd = context.mcapUsd;
      plan.state.linkedSells = context.linkedSells;
    }
    return { ...alert, ...plan, acted: Boolean(result && result.success), result, at: now };
  }

  reviewFarmRide(mint, context = {}, now = Date.now()) {
    const enabled = context.enabled != null ? Boolean(context.enabled) : this.farmRideEnabled === true;
    const remaining = Math.max(0, config.MAX_SOL_PER_SESSION - (Number(this.sessionSpentSol) || 0));
    const decision = scoreFarmEntry({
      ...context,
      now,
      sessionRemaining: remaining,
      maxSol: context.maxSol == null ? config.FARM_RIDE_MAX_SOL : context.maxSol,
      secondPumpMcapUsd: context.secondPumpMcapUsd == null ? config.SECOND_PUMP_MCAP_USD : context.secondPumpMcapUsd,
      kolWindowMs: context.kolWindowMs == null ? config.FARM_RIDE_KOL_WINDOW_MS : context.kolWindowMs,
      progressThreshold: context.progressThreshold == null ? config.NEAR_MIGRATION_PCT : context.progressThreshold
    });
    const master = walletManager.masterWallet && walletManager.masterWallet.publicKey.toBase58();
    const position = master ? this.positions.get(master) : null;
    const tokens = position ? Number(position.tokens) || 0 : 0;
    const state = this.farmState && this.farmState[mint] || { step: 0, originalTokens: null, enteredAt: null, entryMcapUsd: null };
    const exit = planFarmExit({
      ...context,
      now,
      enteredAt: state.enteredAt,
      entryMcapUsd: state.entryMcapUsd,
      positionTokens: tokens,
      state,
      floorUsd: context.floorUsd == null ? config.BLEED_FLOOR_MCAP_USD : context.floorUsd,
      stopLossPct: context.stopLossPct == null ? config.FARM_RIDE_STOP_PCT : context.stopLossPct,
      maxHoldMs: context.maxHoldMs == null ? config.FARM_RIDE_MAX_HOLD_MS : context.maxHoldMs,
      progressThreshold: context.progressThreshold == null ? config.NEAR_MIGRATION_PCT : context.progressThreshold
    });
    return { enabled, simulation: walletManager.simulationMode, decision, exit, acted: false, mint };
  }

  async actOnFarmRide(mint, context = {}, now = Date.now()) {
    const plan = this.reviewFarmRide(mint, context, now);
    if (!plan.simulation || !plan.enabled) return plan;
    const master = walletManager.masterWallet && walletManager.masterWallet.publicKey.toBase58();
    const position = master ? this.positions.get(master) : null;
    const tokens = position ? Number(position.tokens) || 0 : 0;
    if (tokens > 0 && plan.exit && plan.exit.action === 'sell') {
      const result = await this.executeSell({
        pct: plan.exit.sellPct,
        walletAddresses: master ? [master] : [],
        fromLadder: true
      });
      plan.acted = Boolean(result && result.success);
      plan.result = result;
      return plan;
    }
    if (!(tokens > 0) && plan.decision && plan.decision.eligible === true && plan.decision.sizeSol > 0) {
      const result = await this.executeBuy({ solAmount: plan.decision.sizeSol, walletAddresses: master ? [master] : [] });
      plan.acted = Boolean(result && result.success);
      if (plan.acted) {
        this.farmState = this.farmState || {};
        this.farmState[mint] = { step: 0, originalTokens: null, enteredAt: now, entryMcapUsd: context.mcapUsd || null };
      }
      plan.result = result;
    }
    return plan;
  }

  async executeSell({ pct, walletAddresses = [], mint: mintOverride, fromBumper = false, fromLadder = false } = {}) {
    const mint = mintOverride || this.activeToken;
    const pinned = Boolean(mintOverride);
    if (!mint) throw new ValidationError('No active token is currently selected');
    const sellPct = requireSellPct(pct);
    const fraction = sellPct / 100;
    const isSim = walletManager.simulationMode;
    if (!isSim) assertLiveTrading();
    const targets = this.knownTargets(walletAddresses);
    for (const addr of targets) assertSpendAllowed(addr, 'trade');
    if (!isSim) {
      const refusal = await this.liveMintRefusal(mint);
      if (refusal) throw new ValidationError(refusal);
    }

    const slots = [];
    for (const addr of targets) {
      if (!pinned && this.activeToken !== mint) break;
      const signer = walletManager.resolveSigner(addr);
      if (!signer) {
        slots.push({ result: { address: addr, tokensSold: 0, status: 'Error: unknown wallet' } });
        continue;
      }

      if (isSim) {
        const position = this.positions.get(addr);
        if (!position || position.tokens <= 0) {
          if (sellPct === 100) continue;
          slots.push({ result: { address: addr, tokensSold: 0, status: 'Error: no tokens to sell' } });
          continue;
        }
        const tokensToSell = Math.floor(position.tokens * fraction);
        if (tokensToSell <= 0) {
          if (sellPct === 100) continue;
          slots.push({ result: { address: addr, tokensSold: 0, status: 'Error: sell size rounded to 0' } });
          continue;
        }
        const quoted = this.simSolOut(tokensToSell);
        const solGained = quoted != null ? quoted : pumpfun.calculateSellOutput(tokensToSell, this.simRealSol);
        position.tokens -= tokensToSell;
        this.positions.set(addr, position);
        const currentBal = walletManager.simBalanceOf(addr) || 0;
        walletManager.setSimSol(addr, currentBal + solGained);
        this.simRealSol = Math.max(0, this.simRealSol - solGained);
        this.applySimReserves('sell', solGained, tokensToSell);
        this.persistSimMint(mint);
        walletManager.save();
        this.noteSessionSell(solGained);
        this.noteFill(mint, addr, { side: 'sell', tokensSold: tokensToSell, solReceived: solGained });
        this.broadcast('PUBLIC_TRADE', {
          txType: 'sell',
          solAmount: Number(solGained.toFixed(4)),
          tokenAmount: tokensToSell,
          traderPublicKey: addr,
          signature: 'sim_' + Date.now().toString(36),
          mint,
          simulated: true,
          own: true,
          label: this.fillLabel('sell', solGained, addr),
          confirmed: true,
          timestamp: Date.now()
        });
        slots.push({
          result: {
            address: addr,
            tokensSold: tokensToSell,
            solReceived: Number(solGained.toFixed(4)),
            status: 'Simulated Success'
          }
        });
        continue;
      }

      slots.push({
        run: () => this.liveSellWallet({ address: addr, signer, mint, sellPct, fraction, pinned })
      });
    }

    const pending = slots.filter(slot => slot.run);
    if (pending.length) {
      await Promise.all(pending.map(async slot => {
        slot.result = await slot.run();
      }));
    }
    const results = slots.map(slot => slot.result).filter(Boolean);
    let totalSoldTokens = 0;
    let totalReceivedSol = 0;
    for (const row of results) {
      if (!row || !/success/i.test(String(row.status || ''))) continue;
      totalSoldTokens += Number(row.tokensSold) || 0;
      totalReceivedSol += Number(row.solReceived) || 0;
    }
    const tally = this.tallyTradeResults(results);
    this.broadcast('SELL_EXECUTED', {
      mint,
      pct: sellPct,
      totalSoldTokens,
      totalReceivedSol: Number(totalReceivedSol.toFixed(4)),
      priceSol: totalSoldTokens > 0 ? totalReceivedSol / totalSoldTokens : null,
      resultsCount: tally.successCount,
      results
    });

    if (!fromBumper) this.reconcileBumpLots(targets, sellPct);
    this.noteDeskSell(mint, results, fromLadder, isSim);
    if (!fromBumper && !fromLadder && sellPct === 100 && this.bumperActiveOn(mint)) {
      await this.haltBumper('Stopped: user sold out');
    }
    if (sellPct === 100 && totalSoldTokens <= 0 && tally.failures === 0 && tally.unconfirmed === 0) {
      const noted = results.map(row => row && row.status).filter(Boolean);
      return {
        success: true,
        noop: true,
        message: noted.length ? noted.join('; ') : 'No tokens to sell.',
        simulation: isSim,
        pct: sellPct,
        totalSoldTokens: 0,
        totalReceivedSol: 0,
        results
      };
    }
    return this.tradeError({
      success: tally.failures === 0 && tally.unconfirmed === 0 && tally.successCount > 0,
      unconfirmed: tally.unconfirmed > 0,
      simulation: isSim,
      pct: sellPct,
      totalSoldTokens,
      totalReceivedSol: Number(totalReceivedSol.toFixed(4)),
      results
    });
  }

  async withWalletGate(addresses, action, fn) {
    const gate = this.walletGate;
    if (!gate || typeof gate.tryWallets !== 'function') return fn();
    const acquired = gate.tryWallets(addresses, action);
    if (!acquired.ok) {
      const err = new Error(acquired.error || 'Wallet is busy');
      err.statusCode = 409;
      err.conflict = acquired.conflict || null;
      throw err;
    }
    try {
      return await fn();
    } finally {
      acquired.release();
    }
  }

  async executeCascadeSell(delayMs = 1200, pct = 100) {
    if (!walletManager.simulationMode) assertLiveTrading();
    const mint = this.activeToken;
    if (this.bumperActiveOn(mint)) await this.haltBumper('Stopped: user sold out');
    if (!mint) throw new ValidationError('No active token is currently selected');
    const sellPct = requireSellPct(pct);
    const delay = Number(delayMs);
    if (!Number.isFinite(delay) || delay < 0 || delay > 60000) {
      throw new ValidationError('Cascade delay must be between 0 and 60000 ms');
    }
    const addrs = walletManager.simulationMode
      ? Array.from(this.positions.keys()).filter(addr => (this.positions.get(addr)?.tokens || 0) > 0)
      : walletManager.walletList().map(wallet => wallet.publicKey.toBase58());
    if (!addrs.length) {
      return this.tradeError({
        success: false,
        error: 'No tokens found to sell.',
        simulation: walletManager.simulationMode,
        executedCount: 0,
        results: []
      });
    }

    this.broadcast('CASCADE_STARTED', { mint, walletsCount: addrs.length, delayMs: delay, pct: sellPct });

    const stepResults = [];
    for (let i = 0; i < addrs.length; i++) {
      if (this.activeToken !== mint) break;
      const addr = addrs[i];
      let res;
      try {
        res = await this.withWalletGate([addr], 'cascade-sell', () => (
          this.executeSell({ pct: sellPct, walletAddresses: [addr] })
        ));
      } catch (err) {
        if (!err || err.statusCode !== 409) throw err;
        res = this.tradeError({
          success: false,
          error: err.message,
          simulation: walletManager.simulationMode,
          results: [{ address: addr, tokensSold: 0, status: err.message }]
        });
        stepResults.push(res);
        this.broadcast('CASCADE_STEP', { mint, step: i + 1, total: addrs.length, address: addr, blocked: true });
        if (err.conflict && err.conflict.scope === 'global') break;
        if (i < addrs.length - 1) await new Promise(resolve => setTimeout(resolve, delay));
        continue;
      }
      stepResults.push(res);
      this.broadcast('CASCADE_STEP', { mint, step: i + 1, total: addrs.length, address: addr });
      if (i < addrs.length - 1) {
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }

    this.broadcast('CASCADE_COMPLETED', { mint, totalExecuted: stepResults.length });
    return this.tradeError({
      success: stepResults.length > 0 && stepResults.every(step => step.success),
      simulation: walletManager.simulationMode,
      executedCount: stepResults.length,
      results: stepResults
    });
  }

  walletSol(address) {
    if (walletManager.simulationMode) return walletManager.simBalanceOf(address);
    const values = walletManager.liveBalanceCache && walletManager.liveBalanceCache.values;
    if (!values || values[address] == null || !Number.isFinite(Number(values[address]))) return null;
    return Number(values[address]);
  }

  bumpSubWallets(amount) {
    const reserve = this.bumpLimits ? this.bumpLimits.reserveSol : 0;
    const need = amount + reserve;
    return walletManager.subWallets
      .map(wallet => wallet.publicKey.toBase58())
      .filter(address => {
        const sol = this.walletSol(address);
        return sol != null && sol >= need;
      });
  }

  canBumpBuy() {
    const limits = this.bumpLimits;
    if (!this.isBumping || !limits) return false;
    if ((this.bumpCycles || 0) > limits.maxCycles) return false;
    if ((this.bumpNetSol || 0) + this.bumpSol > limits.sessionBudget + 1e-9) return false;
    if ((this.bumpErrors || 0) >= limits.maxErrors) return false;
    return true;
  }

  bumpSnapshot() {
    return {
      cycles: this.bumpCycles || 0,
      volumeSol: Number((this.bumpVolumeSol || 0).toFixed(4)),
      netSolCost: Number((this.bumpNetSol || 0).toFixed(4)),
      sessionSpentSol: Number((this.sessionSpentSol || 0).toFixed(4)),
      sessionCapSol: config.MAX_SOL_PER_SESSION,
      lastAction: this.bumpLastAction || '',
      lastError: this.bumpLastError || '',
      lastTx: this.bumpLastTx || '',
      strategy: this.bumpStrategy ? this.bumpStrategy.name : 'round-trip',
      simulated: walletManager.simulationMode
    };
  }

  noteBumpAction(action) {
    const result = action.result || {};
    const signature = (result.results || []).map(row => row && row.txSignature).find(Boolean);
    if (signature) this.bumpLastTx = signature;
    if (!result.success) {
      this.bumpLastError = result.error || `${action.side} failed`;
      return `${action.side.toUpperCase()} failed`;
    }
    if (action.side === 'buy') {
      this.bumpVolumeSol += this.bumpSol;
      this.bumpNetSol += this.bumpSol;
      return `BUY ${this.bumpSol.toFixed(4)}`;
    }
    const received = Number(result.totalReceivedSol) || 0;
    this.bumpVolumeSol += received;
    this.bumpNetSol -= received;
    return `SELL ${received.toFixed(4)}`;
  }

  bumpStopReason() {
    const curve = this.curve && this.curve.mint === this.activeToken ? this.curve : null;
    if (curve && curve.complete) {
      const hasPool = curve.priceSol > 0 || (curve.poolBaseRaw > 0 && curve.poolQuoteRaw > 0);
      if (!hasPool) return 'Graduated coin has no PumpSwap pool. Bumper stopped.';
    }
    if (!walletManager.simulationMode) {
      const since = this.chartFeedAt || this.bumpStartedAt || 0;
      const stallMs = (this.bumpLimits && this.bumpLimits.stallSeconds || 30) * 1000;
      if (since && Date.now() - since > stallMs) return 'Chart feed stalled. Bumper stopped.';
    }
    if (this.bumpLimits && (this.bumpNetSol || 0) >= this.bumpLimits.sessionBudget - 1e-9) {
      return 'Session SOL budget reached. Bumper stopped.';
    }
    if (this.bumpLimits && (this.bumpCycles || 0) >= this.bumpLimits.maxCycles) {
      return 'Max cycles reached. Bumper stopped.';
    }
    if (this.bumpLimits && (this.bumpErrors || 0) >= this.bumpLimits.maxErrors) {
      return 'Too many consecutive errors. Bumper stopped.';
    }
    return '';
  }

  async flattenBump(sellMint) {
    if (!this.bumpStrategy || typeof this.bumpStrategy.closeOpen !== 'function') return [];
    const previous = this.bumpMint;
    if (sellMint) this.bumpMint = sellMint;
    const actions = await this.bumpStrategy.closeOpen(this);
    this.bumpMint = previous;
    const notes = actions.map(action => this.noteBumpAction(action));
    if (notes.length) this.bumpLastAction = `Stop · ${notes.join(' · ')}`;
    return actions;
  }

  reconcileBumpLots(addresses, pct) {
    const open = this.bumpStrategy && this.bumpStrategy.open;
    if (!open || !open.length) return;
    const fraction = Math.min(1, Math.max(0, Number(pct) / 100));
    const selected = new Set(addresses || []);
    open.forEach(lot => {
      if (!selected.has(lot.address)) return;
      lot.tokensBought = Math.max(0, (Number(lot.tokensBought) || 0) * (1 - fraction));
    });
    for (let i = open.length - 1; i >= 0; i -= 1) {
      if (!(open[i].tokensBought > 1e-6)) open.splice(i, 1);
    }
  }

  async runBumpCycle() {
    if (this.bumpBusy || !this.isBumping) return null;
    const epoch = this.bumpEpoch || 0;
    this.bumpBusy = true;
    const mint = this.activeToken;
    const amount = this.bumpSol;
    const simulated = walletManager.simulationMode;
    try {
      if (!mint) throw new ValidationError('No active token is currently selected');
      if (!this.bumpStrategy) this.bumpStrategy = createRoundTripStrategy(this.bumpLimits || {});
      const phase = this.bumpPhase || 'buy';
      const early = phase === 'buy' ? this.bumpStopReason() : '';
      if (early && (this.bumpCycles || 0) > 0) {
        this.isBumping = false;
        this.clearBumpTimer();
        this.bumpLastError = early;
        this.bumpStopRequested = true;
        const payload = { mint, solAmount: amount, simulated, actions: [], error: early, ...this.bumpSnapshot() };
        this.broadcast('BUMP_TICK', payload);
        return payload;
      }
      if (phase === 'buy') this.bumpCycles = (this.bumpCycles || 0) + 1;
      const outcome = await this.bumpStrategy.onCycle({
        engine: this,
        phase: this.bumpPhase || 'buy',
        cycle: this.bumpCycles,
        solAmount: amount,
        mint
      });
      const actions = outcome.actions || [];
      if (outcome.stopReason) {
        this.isBumping = false;
        this.clearBumpTimer();
        this.bumpLastError = outcome.stopReason;
        this.bumpStopRequested = true;
      }
      const failed = actions.filter(action => !action.result || !action.result.success);
      if (!outcome.stopReason && failed.length) this.bumpErrors = (this.bumpErrors || 0) + 1;
      else if (actions.length) this.bumpErrors = 0;
      const notes = actions.map(action => this.noteBumpAction(action));
      this.bumpLastAction = notes.length ? notes.join(' · ') : (outcome.stopReason || 'No sub-wallet above the SOL reserve');
      if (!failed.length && !outcome.stopReason) this.bumpLastError = '';
      const reason = this.bumpStopReason();
      if (reason) {
        this.isBumping = false;
        this.clearBumpTimer();
        this.bumpLastError = reason;
        this.bumpStopRequested = true;
      }
      const payload = {
        mint,
        solAmount: amount,
        simulated,
        actions,
        error: this.bumpLastError,
        ...this.bumpSnapshot()
      };
      this.broadcast('BUMP_TICK', payload);
      if ((this.bumpEpoch || 0) !== epoch || !this.isBumping) {
        if (this.bumpStrategy && this.bumpStrategy.open && this.bumpStrategy.open.length) {
          await this.flattenBump(this.bumpMint);
        }
        return payload;
      }
      this.armBump(this.nextBumpPhase());
      return payload;
    } catch (err) {
      this.bumpErrors = (this.bumpErrors || 0) + 1;
      this.bumpLastAction = 'Cycle failed';
      this.bumpLastError = err.message || 'Volume cycle failed';
      if ((this.bumpErrors || 0) >= (this.bumpLimits && this.bumpLimits.maxErrors || 3)) {
        this.isBumping = false;
        this.clearBumpTimer();
        this.bumpLastError = 'Too many consecutive errors. Bumper stopped.';
        this.bumpStopRequested = true;
      }
      const payload = {
        mint,
        solAmount: amount,
        simulated,
        error: this.bumpLastError,
        actions: [],
        ...this.bumpSnapshot()
      };
      this.broadcast('BUMP_TICK', payload);
      if (this.isBumping && (this.bumpEpoch || 0) === epoch) this.armBump('buy');
      console.warn('[VolumeBumper]', this.bumpLastError);
      return payload;
    } finally {
      this.bumpBusy = false;
      if (this.bumpStopRequested && (this.bumpEpoch || 0) === epoch) {
        this.bumpStopRequested = false;
        await this.flattenBump();
        this.broadcast('BUMPER_STOPPED', this.bumpSnapshot());
      }
    }
  }

  bumperActiveOn(mint) {
    const tracked = this.bumpMint;
    if (!tracked || (mint && tracked !== mint)) return false;
    const open = this.bumpStrategy && this.bumpStrategy.open && this.bumpStrategy.open.length;
    return Boolean(this.isBumping || open);
  }

  haltBumper(reason, options = {}) {
    if (!this.bumperActiveOn(this.bumpMint || this.activeToken) && !this.isBumping && !this.bumpTimer) {
      return Promise.resolve(this.bumpSnapshot());
    }
    const sellMint = this.bumpMint || this.activeToken;
    this.bumpEpoch = (this.bumpEpoch || 0) + 1;
    this.isBumping = false;
    this.bumpStopRequested = false;
    this.clearBumpTimer();
    this.bumpLastError = reason;
    this.bumpLastAction = reason;
    return this.flattenBump(sellMint).then(() => {
      if (options.broadcast !== false) this.broadcast('BUMPER_STOPPED', this.bumpSnapshot());
      return this.bumpSnapshot();
    });
  }

  nextBumpPhase() {
    if (this.bumpStrategy && typeof this.bumpStrategy.nextPhase === 'function') {
      return this.bumpStrategy.nextPhase();
    }
    return 'buy';
  }

  randomDelayMs() {
    return delayMs(this.bumpLimits, this.bumpRng || Math.random);
  }

  armBump(phase) {
    if (!this.isBumping) return;
    this.clearBumpTimer();
    const ms = this.randomDelayMs();
    this.bumpPhase = phase;
    const fire = () => {
      this.bumpTimer = null;
      if (!this.isBumping) return null;
      return this.runBumpCycle().catch(err => console.warn('[VolumeBumper]', err.message));
    };
    this.bumpTimer = this.bumpSchedule(fire, ms);
  }

  clearBumpTimer() {
    if (this.bumpTimer) {
      clearTimeout(this.bumpTimer);
      this.bumpTimer = null;
    }
  }

  startVolumeBumper(solAmount, options = {}) {
    if (!walletManager.simulationMode) assertLiveTrading();
    if (this.isBumping) return this.bumpSnapshot();
    const amount = requireSolTradeAmount(solAmount);
    const limits = readBumpLimits(options, amount);
    if (!this.activeToken) throw new ValidationError('No active token is currently selected');
    if (!walletManager.subWallets.length) throw new ValidationError('No sub-wallets are loaded');
    this.isBumping = true;
    this.bumpSol = amount;
    this.bumpLimits = limits;
    this.bumpRng = options.rng || Math.random;
    this.bumpSchedule = options.schedule || ((fn, ms) => setTimeout(fn, ms));
    this.bumpCycles = 0;
    this.bumpVolumeSol = 0;
    this.bumpNetSol = 0;
    this.bumpErrors = 0;
    this.bumpLastTx = '';
    this.bumpLastAction = 'Starting';
    this.bumpLastError = '';
    this.bumpStartedAt = Date.now();
    this.bumpStopRequested = false;
    this.bumpPhase = 'buy';
    this.bumpMint = this.activeToken;
    this.bumpStrategy = options.strategy && typeof options.strategy.onCycle === 'function'
      ? options.strategy
      : createVolumeStrategy({ ...options, ...limits, rng: this.bumpRng });
    const simulated = walletManager.simulationMode;
    this.broadcast('BUMPER_STARTED', {
      mint: this.activeToken,
      solAmount: amount,
      simulated,
      limits,
      ...this.bumpSnapshot()
    });
    this.armBump('buy');
    return this.bumpSnapshot();
  }

  async stopVolumeBumper() {
    if (!this.isBumping && !this.bumpTimer && !(this.bumpStrategy && this.bumpStrategy.open && this.bumpStrategy.open.length)) {
      return this.bumpSnapshot();
    }
    return this.haltBumper('Stopped');
  }
}

module.exports = new TradingEngine();
