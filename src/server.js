const express = require('express');
const http = require('http');
const path = require('path');
const multer = require('multer');
const { WebSocketServer } = require('ws');
const config = require('./config');
const { rpc, startupLine, liveTradingPaused, describeRpcAccount, LIVE_TRADING_PAUSED } = require('./rpc');
const walletManager = require('./walletManager');
const bundler = require('./bundler');
const vampScanner = require('./vampScanner');
const pumpfun = require('./pumpfun');
const tradingEngine = require('./tradingEngine');
const { createAuthMiddleware, loadOrCreateApiToken, tokenAccepted } = require('./auth');
const { fetchHttpsImage, sendConceptImage, readConceptImage } = require('./safeImage');
const { applySimulationChange, ignoredModeMessage } = require('./simulationMode');
const { assessLiveReadiness } = require('./liveReadiness');
const { LiveAccountFeed } = require('./liveFeed');
const { CurveFeed } = require('./curveFeed');
const { readOnlyFeedsForMint, accountFeedEnabled } = require('./chartFeedMode');
const { resolveMintTokenProgram, readMintSupply } = require('./tokenAccounts');
const { readPumpGlobal, spotPrice } = require('./bondingCurve');
const { PumpSwapFeed } = require('./pumpSwap');
const { marketCapFromFeed } = require('../public/js/chartScale');
const { safetyChecks } = require('./safetyChecks');
const { createStore } = require('./research/store');
const { loadMeta } = require('./research/meta');
const { summarizeMetaWindow } = require('./research/metaSummary');
const { freshState } = require('./research/exitLadder');
const { createLiveExitLadder } = require('./liveExitLadder');
const { ownLaunchSnipers } = require('./research/snipers');
const {
  createAutoLauncher,
  executeSimLaunch,
  executeLiveLaunch,
  assessTrackedMint,
  attachLaunchpadRoutes,
  attachMetaBriefRoutes
} = require('./autoLauncher');
const { sendSocialsJson, sendSocialsPage, renderLandingPage } = require('./socialsPreview');
const { createCoinSite, redact, DEFAULT_REPO, DEFAULT_BASE_URL } = require('./coinSite');
const { createXPoster, readXKeys, publicXStatus } = require('./xPost');
const { createCollectorManager } = require('./collectorManager');
const { createFarmRideScanner, defaultReadResearch } = require('./farmRideScanner');
const { createMutationLock } = require('./mutationLock');
const { attachMasterWithdrawRoute } = require('./masterWithdraw');
const { BLOCKED_ADDRESSES } = require('./walletBlocklist');
const {
  parseStrictBoolean,
  requirePositive,
  requireManualSolAmount,
  requireSolTradeAmount,
  requireSellPct,
  requirePublicKey,
  requireMint,
  requireLaunchAmounts,
  requireSlippage,
  requirePriorityFee,
  ValidationError
} = require('./validation');

process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
  process.exit(1);
});

const apiAuth = loadOrCreateApiToken({ envToken: process.env.API_TOKEN });
const requireApiToken = createAuthMiddleware(apiAuth.token);

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

const mutationLock = createMutationLock();
tradingEngine.walletGate = mutationLock;

app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self' https://cdn.jsdelivr.net https://cdn.tailwindcss.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' https: data: blob:",
    "frame-src 'self' blob:",
    "connect-src 'self' https://cdn.jsdelivr.net https://cdn.tailwindcss.com",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "form-action 'self'"
  ].join('; '));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.get('/socials.html', (req, res) => {
  const query = req.query || {};
  let image = null;
  if (query.imageFile) {
    const art = readConceptImage(String(query.imageFile));
    if (art) image = art.dataUrl;
  }
  const landing = renderLandingPage({
    name: query.name,
    symbol: query.symbol,
    description: query.description,
    theme: query.theme,
    source: 'meta',
    mint: 'pending',
    image
  });
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.set('Content-Security-Policy', "default-src 'none'; script-src 'none'; img-src https: data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'");
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Cache-Control', 'no-store');
  res.send(landing.html);
});
app.use(express.static(path.join(__dirname, '..', 'public')));
app.use('/api', requireApiToken);

const { METADATA_IMAGE_MAX_BYTES } = require('./metadataUpload');
const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: { fileSize: METADATA_IMAGE_MAX_BYTES }
});

function uploadLogo(req, res, next) {
  upload.single('logo')(req, res, (err) => {
    if (!err) return next();
    const tooBig = err && err.code === 'LIMIT_FILE_SIZE';
    err.statusCode = 400;
    if (tooBig) err.message = 'image exceeds the 15MB limit';
    sendError(res, err);
  });
}

function broadcast(data) {
  const payload = JSON.stringify(data);
  wss.clients.forEach(client => {
    if (client.readyState === 1) client.send(payload);
  });
}
tradingEngine.setBroadcaster(broadcast);
bundler.setBroadcaster(broadcast);

const collectorManager = createCollectorManager({
  onUpdate: (status) => broadcast({ type: 'COLLECTOR_STATUS', payload: status })
});
collectorManager.attachShutdownHooks();
server.on('close', () => collectorManager.shutdown());

const farmRideScanner = createFarmRideScanner({
  isSimulation: () => walletManager.simulationMode === true,
  readResearch: defaultReadResearch,
  stateFile: path.join(__dirname, '..', 'data', 'farm-ride-sim.json'),
  onUpdate: (status) => broadcast({ type: 'FARM_RIDE_UPDATE', payload: status })
});

function autoLaunchWalletBook() {
  return {
    master: walletManager.masterWallet ? walletManager.masterWallet.publicKey.toBase58() : '',
    subs: walletManager.subWallets.map(wallet => wallet.publicKey.toBase58())
  };
}

async function autoLaunchBalances() {
  const live = await walletManager.readLiveSolMap(true);
  const book = autoLaunchWalletBook();
  const solOf = (address) => {
    if (!address || !live || live.error || !live.values || !Object.prototype.hasOwnProperty.call(live.values, address)) return null;
    const amount = Number(live.values[address]);
    return Number.isFinite(amount) ? amount : null;
  };
  return {
    master: { address: book.master, sol: solOf(book.master) },
    subs: book.subs.map(address => ({ address, sol: solOf(address) }))
  };
}

function autoLaunchExitStatus() {
  return {
    enabled: Boolean(tradingEngine.exitLadder && tradingEngine.exitLadder.enabled),
    simulation: walletManager.simulationMode === true
  };
}

let liveExit = null;

const xTokenFile = path.join(__dirname, '..', 'data', 'x-oauth2-tokens.json');

function launchSecrets() {
  const keys = readXKeys(process.env, { tokenFile: xTokenFile });
  const token = String(process.env.COIN_SITE_GITHUB_TOKEN || '').trim();
  const pinata = String(process.env.PINATA_JWT || '').trim();
  return [...keys.secrets, token, pinata].filter(value => value.length >= 4);
}

function quiet(line) {
  console.log(`[AutoLaunch] ${redact(line, launchSecrets())}`);
}

const xPoster = createXPoster({
  log: quiet,
  fetch: (...args) => fetch(...args),
  tokenFile: xTokenFile
});
const coinSite = createCoinSite({
  token: process.env.COIN_SITE_GITHUB_TOKEN,
  repo: process.env.COIN_SITE_REPO || DEFAULT_REPO,
  baseUrl: process.env.COIN_SITE_BASE_URL || DEFAULT_BASE_URL,
  fetch: (...args) => fetch(...args),
  isLive: () => walletManager.simulationMode !== true,
  log: quiet
});

const autoLauncher = createAutoLauncher({
  isSimulation: () => walletManager.simulationMode === true,
  onLiveArm: () => {
    if (liveExit) liveExit.setEnabled(true);
  },
  stateFile: path.join(__dirname, '..', 'data', 'auto-launch.json'),
  walletAddresses: autoLaunchWalletBook,
  readBalances: autoLaunchBalances,
  assessReadiness: () => assessLiveReadiness({ simulation: walletManager.simulationMode === true }),
  onDecision: (row) => {
    const reason = row && (row.reason || row.status) ? String(row.reason || row.status) : 'update';
    console.log(`[AutoLaunch] ${row && row.action ? row.action : 'decision'}: ${reason}`);
    broadcast({
      type: 'AUTO_LAUNCH',
      payload: {
        action: row && row.action,
        reason,
        status: row && row.status,
        launched: Boolean(row && row.launched),
        disarmed: Boolean(row && row.disarmed),
        symbol: row && row.symbol || null,
        mint: row && row.mint || null
      }
    });
  },
  listVampCandidates: (cfg) => vampScanner.getTrendingSolanaTokens(24, {
    minMcap: cfg.minMcap,
    minLiquidity: cfg.minLiquidity,
    minVolume: cfg.minVolume
  }),
  assessMint: (mint) => assessTrackedMint(safetyChecks, mint, { live: walletManager.simulationMode !== true }),
  loadMeta: () => loadMeta({ store: createStore() }),
  loadClusterSummary: () => {
    const store = createStore();
    return summarizeMetaWindow({
      launches: store.readJsonl('launches.jsonl'),
      snapshots: store.readJsonl('snapshots.jsonl'),
      now: Date.now(),
      windowMin: 60
    });
  },
  mutateVamp: (token) => vampScanner.generateVampMutation(token, 'spin'),
  subWalletLimit: () => walletManager.subWallets.length,
  xKeysSet: () => xPoster.keysSet(),
  xStatus: () => xPoster.status(),
  rememberSimPage: (slug, html) => coinSite.rememberSim(slug, html),
  exitLadderStatus: autoLaunchExitStatus,
  ownLaunchRecords: () => safetyChecks.listOwnLaunchRecords(),
  launchLive: (spec) => executeLiveLaunch(spec, {
    isSimulation: () => walletManager.simulationMode === true,
    launchStandard: (args) => bundler.launchStandard(args),
    launchBundle: (args) => bundler.launchBundle(args),
    noteOwnLaunch: (mint, meta) => safetyChecks.noteOwnLaunch(mint, meta),
    spotPrice,
    masterAddress: () => walletManager.masterWallet.publicKey.toBase58(),
    subAddresses: () => walletManager.subWallets.map(wallet => wallet.publicKey.toBase58()),
    walletAddresses: autoLaunchWalletBook,
    readBalances: autoLaunchBalances,
    assessReadiness: () => assessLiveReadiness({ simulation: walletManager.simulationMode === true }),
    tryLaunchLock: () => mutationLock.tryGlobal('launch'),
    setActiveToken: (mint, holdings) => tradingEngine.setActiveToken(mint, holdings),
    noteCurve: (row) => tradingEngine.noteCurve(row),
    exitLadderStatus: autoLaunchExitStatus,
    attachLiveExit: (input) => (liveExit ? liveExit.attach({
      mint: input.mint,
      symbol: input.symbol,
      name: input.name,
      source: 'auto',
      wallets: (input.holdings || []).map(row => ({
        address: row.address,
        tokens: row.tokens
      }))
    }) : null),
    uploadMetadata: (body) => pumpfun.uploadMetadata(body),
    fetchImage: (url) => fetchHttpsImage(url),
    metaImagesDir: path.join(__dirname, '..', 'data', 'research', 'meta-images'),
    publishCoinSite: (input) => coinSite.publish(input),
    postTweet: (input) => xPoster.postTweet(input),
    xKeysSet: () => xPoster.keysSet(),
    postsToday: () => autoLauncher.xPostsToday(),
    log: quiet,
    redact: (line) => redact(line, launchSecrets()),
    broadcast
  }),
  launchSim: (spec) => executeSimLaunch(spec, {
    isSimulation: () => walletManager.simulationMode === true,
    launchStandard: (args) => bundler.launchStandard(args),
    launchBundle: (args) => bundler.launchBundle(args),
    noteOwnLaunch: (mint, meta) => safetyChecks.noteOwnLaunch(mint, meta),
    spotPrice,
    masterAddress: () => walletManager.masterWallet.publicKey.toBase58(),
    subAddresses: () => walletManager.subWallets.map(wallet => wallet.publicKey.toBase58()),
    configureExitLadder: (input) => tradingEngine.configureExitLadder(input),
    exitLadder: () => tradingEngine.exitLadder,
    setActiveToken: (mint, holdings) => tradingEngine.setActiveToken(mint, holdings),
    exitState: () => tradingEngine.exitState,
    freshState,
    broadcast
  })
});

function quoteFromTick(tick) {
  const priceSol = Number(tick && tick.priceSol);
  const marketCapSol = Number(tick && tick.marketCapSol);
  let solUsd = Number(tick && tick.solUsd);
  if (!(solUsd > 0)) solUsd = Number(pumpfun.solPriceUsd());
  let mcapUsd = Number(tick && tick.mcapUsd);
  if (!(mcapUsd > 0) && marketCapSol > 0 && solUsd > 0) mcapUsd = marketCapSol * solUsd;
  return {
    mcapUsd: mcapUsd > 0 ? mcapUsd : null,
    liquiditySol: Number(tick && (tick.realSol || tick.liquiditySol)) || 0,
    priceSol: priceSol > 0 ? priceSol : 0
  };
}

liveExit = createLiveExitLadder({
  file: path.join(__dirname, '..', 'data', 'live-exit-ladder.json'),
  isLive: () => walletManager.simulationMode !== true,
  ladderParams: () => tradingEngine.exitLadder,
  applyParams: (settings) => tradingEngine.updateLadderSettings(settings),
  holding: (address, mint) => tradingEngine.onChainTokenUi(address, mint),
  sell: ({ mint, address, pct }) => tradingEngine.withWalletGate([address], 'sell', () => (
    tradingEngine.executeSell({ pct, walletAddresses: [address], mint, fromLadder: true })
  )),
  onAction: (row) => {
    const sig = row && row.signature ? ` https://solscan.io/tx/${row.signature}` : '';
    const who = row && row.address ? ` ${String(row.address).slice(0, 4)}` : '';
    console.log(`[LiveExit] ${row && row.reason ? row.reason : row.action}${who}${sig}`);
    broadcast({
      type: 'LIVE_EXIT',
      payload: {
        action: row.action,
        reason: row.reason,
        mint: row.mint || null,
        symbol: row.symbol || null,
        address: row.address || null,
        signature: row.signature || null,
        ok: row.ok === true,
        tokens: row.tokens
      }
    });
  }
});
tradingEngine.onLiveExitPrice = (tick) => {
  if (!tick || !tick.mint) return null;
  return liveExit.review(tick.mint, quoteFromTick(tick));
};
const liveExitTimer = setInterval(() => {
  if (!liveExit || walletManager.simulationMode) return;
  liveExit.reviewTracked().catch(() => {});
}, 30000);
if (typeof liveExitTimer.unref === 'function') liveExitTimer.unref();

tradingEngine.onOwnSell = ({ mint, results }) => {
  (results || []).forEach(row => {
    if (row && row.address && Number(row.tokensSold) > 0) {
      liveExit.noteManualSell(mint, row.address, row.tokensSold);
    }
  });
};

function chartFeedsLive() {
  const mint = tradingEngine.activeToken;
  return readOnlyFeedsForMint({
    mint,
    localSim: Boolean(mint && tradingEngine.isLocalSimMint(mint))
  });
}

const liveFeed = new LiveAccountFeed({
  connection: walletManager.connection,
  isLive: () => accountFeedEnabled(walletManager.simulationMode),
  onSol: (row) => {
    walletManager.noteLiveSol(row.address, row.liveBalance);
    broadcast({ type: 'BALANCE_UPDATE', payload: row });
  },
  onToken: (row) => {
    walletManager.noteTokenBalance(row.address, row.mint, row.tokenAmount);
    tradingEngine.noteOnChainTokens(row.address, row.mint, row.tokenAmount);
    broadcast({ type: 'TOKEN_BALANCE_UPDATE', payload: row });
  },
  onStatus: (status) => {
    tradingEngine.noteChartFeed(status);
    broadcast({ type: 'FEED_STATUS', payload: status });
  }
});

const pumpSwap = new PumpSwapFeed({
  connection: walletManager.connection,
  isLive: () => chartFeedsLive(),
  onPrice: (tick) => tradingEngine.ingestCurvePrice(tick),
  onTrade: (trade) => tradingEngine.ingestExternalTrade(trade),
  onStatus: (status) => {
    tradingEngine.noteChartFeed(status);
    broadcast({ type: 'FEED_STATUS', payload: status });
  },
  onAccounts: (addresses) => rpc.setWatch({ chartAccounts: addresses }),
  supplyUi: async (mint) => (await readMintSupply(walletManager.connection, mint)).ui
});

const curveFeed = new CurveFeed({
  connection: walletManager.connection,
  programId: config.PUMP_PROGRAM_ID,
  isLive: () => chartFeedsLive(),
  sourceName: () => {
    const current = rpc.status();
    const ws = current && current.ws;
    const provider = (ws && ws.provider) || (current && current.active) || 'RPC';
    const mode = ws && ws.mode === 'socket' ? 'ws' : 'poll';
    return `${provider} bonding curve (${mode})`;
  },
  onPrice: (tick) => tradingEngine.ingestCurvePrice(tick),
  onTrade: (trade) => tradingEngine.ingestExternalTrade(trade),
  onStatus: (status) => {
    tradingEngine.noteChartFeed(status);
    broadcast({ type: 'FEED_STATUS', payload: status });
  },
  pumpSwap,
  readGlobal: () => readPumpGlobal(walletManager.connection),
  fetchMigratedPrice: async (mint) => {
    const info = await pumpfun.getTokenDexInfo(mint);
    if (!info || !(info.priceNative > 0)) return null;
    const supply = await readMintSupply(walletManager.connection, mint);
    const solUsd = info.priceUsd > 0 ? info.priceUsd / info.priceNative : null;
    return {
      priceSol: info.priceNative,
      marketCapSol: marketCapFromFeed({
        priceSol: info.priceNative,
        supplyUi: supply.ui,
        supplySource: supply.source,
        solUsd,
        fdvUsd: info.fdv,
        marketCapUsd: info.marketCap
      }),
      solUsd
    };
  }
});

tradingEngine.onChainSnapshot = (mint) => curveFeed.snapshot(mint);

function paceLiveStep() {
  return new Promise(resolve => setTimeout(resolve, 150));
}

function syncChartFeed() {
  const mint = tradingEngine.activeToken || null;
  if (!chartFeedsLive()) {
    curveFeed.stop();
    return;
  }
  curveFeed.setMint(mint);
  curveFeed.start();
}

function sendTo(ws, type, payload) {
  if (!ws || ws.readyState !== 1) return;
  ws.send(JSON.stringify({ type, payload, timestamp: Date.now() }));
}

function seedViewerChart(ws) {
  const mint = tradingEngine.activeToken;
  if (!mint || !chartFeedsLive()) return;
  const subscribed = !curveFeed.stopped && (curveFeed.accountSub != null || Boolean(curveFeed.pumpSwap && curveFeed.pumpSwap.running));
  sendTo(ws, 'FEED_STATUS', {
    channel: 'chart',
    connected: subscribed,
    label: curveFeed.source,
    mint: curveFeed.mint
  });
  if (tradingEngine.curve && tradingEngine.curve.mint === mint) {
    sendTo(ws, 'CURVE_PROGRESS', tradingEngine.curve);
  }
  const tick = tradingEngine.latestChartTick();
  if (tick) sendTo(ws, 'PUBLIC_TRADE', tick);
  curveFeed.snapshot(mint).catch(() => {});
}

// Switching to live does not rerun the startup provider probe. Wallet account
// reads stay staggered. The read-only chart sockets start immediately in both
// modes so a quiet or simulated desk still tracks the real curve.
async function syncLiveFeed() {
  syncChartFeed();
  if (!accountFeedEnabled(walletManager.simulationMode)) {
    liveFeed.stop();
    if (chartFeedsLive()) tradingEngine.requestChainSnapshot(tradingEngine.activeToken);
    return;
  }
  if (tradingEngine.activeToken) {
    try {
      const program = await resolveMintTokenProgram(walletManager.connection, tradingEngine.activeToken);
      liveFeed.setTokenProgram(program);
    } catch (err) {
      console.warn('[Tokens] Could not read mint owner program:', err.message);
    }
  }
  await paceLiveStep();
  if (tradingEngine.activeToken) {
    try {
      await tradingEngine.seedOnChainHoldings(tradingEngine.activeToken);
    } catch (err) {
      console.warn('[Tokens] Holding seed failed:', err.message);
    }
  }
  await paceLiveStep();
  liveFeed.setWallets(walletManager.walletList().map(wallet => wallet.publicKey.toBase58()));
  liveFeed.setMint(tradingEngine.activeToken);
  liveFeed.start();
  await paceLiveStep();
  try {
    await liveFeed.resync();
  } catch (err) {
    console.warn('[Tokens] Account resync failed:', err.message);
  }
  await paceLiveStep();
  syncChartFeed();
}
tradingEngine.onMintChange = () => {
  publishRpcWatch();
  syncLiveFeed();
};

function sendError(res, err) {
  const status = err.statusCode || (err instanceof ValidationError ? 400 : 500);
  if (!res.headersSent) res.status(status).json({ error: err.message });
}

function sendConflict(res, denied) {
  return res.status(409).json({
    error: denied.error,
    conflict: denied.conflict || null
  });
}

function tradeWallets(body) {
  const listed = Array.isArray(body && body.walletAddresses) ? body.walletAddresses : [];
  if (listed.length) return listed.map(address => requirePublicKey(address, 'Wallet'));
  return walletManager.walletList().map(wallet => wallet.publicKey.toBase58());
}

function withWalletTradeLock(action, handler) {
  return async (req, res) => {
    let acquired = null;
    try {
      const wallets = tradeWallets(req.body);
      if (wallets.length) {
        const gate = mutationLock.tryWallets(wallets, action);
        if (!gate.ok) return sendConflict(res, gate);
        acquired = gate;
      }
      await handler(req, res);
    } catch (err) {
      sendError(res, err);
    } finally {
      if (acquired) acquired.release();
    }
  };
}

// Launch, disperse, drain, and reclaim touch every wallet. They reject while
// any per-wallet trade is still in flight, and trades reject while one of
// these is running. The lock watchdog releases a hold whose handler never returns.
function withGlobalLock(action, handler) {
  return async (req, res) => {
    const acquired = mutationLock.tryGlobal(action);
    if (!acquired.ok) return sendConflict(res, acquired);
    try {
      await handler(req, res);
    } catch (err) {
      sendError(res, err);
    } finally {
      acquired.release();
    }
  };
}

server.on('upgrade', (request, socket, head) => {
  if (!tokenAccepted(request, apiAuth.token)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(request, socket, head, (ws) => {
    wss.emit('connection', ws, request);
  });
});

const deskViewers = new Set();

function publishRpcWatch() {
  const visible = [...deskViewers].some(viewer => viewer.visible);
  rpc.setWatch({
    clients: deskViewers.size,
    visible: deskViewers.size > 0 && visible,
    mint: tradingEngine.activeToken || null
  });
}

wss.on('connection', ws => {
  const viewer = { visible: true };
  deskViewers.add(viewer);
  publishRpcWatch();
  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (!msg || msg.type !== 'VISIBILITY') return;
      viewer.visible = msg.hidden !== true;
      publishRpcWatch();
    } catch (err) { /* ignore a bad client frame */ }
  });
  ws.on('close', () => {
    deskViewers.delete(viewer);
    publishRpcWatch();
  });
  ws.send(JSON.stringify({
    type: 'CONNECTED',
    payload: {
      message: 'Connected to Solana Vamp Launcher & Bundler Real-Time Stream',
      simulation: walletManager.simulationMode
    }
  }));
  seedViewerChart(ws);
});

let lastSlotReadAt = 0;
setInterval(async () => {
  try {
    try { await rpc.reprobe(); } catch (err) { /* the next heartbeat tries again */ }
    let slot = null;
    const slotGap = walletManager.simulationMode ? 30000 : 10000;
    if (Date.now() - lastSlotReadAt >= slotGap) {
      lastSlotReadAt = Date.now();
      try {
        slot = await slotConnection().getSlot('processed');
      } catch (err) {
        slot = null;
      }
    }
    const current = rpc.status();
    broadcast({
      type: 'HEARTBEAT',
      payload: {
        slot,
        timestamp: Date.now(),
        simulation: walletManager.simulationMode,
        rpc: describeRpcAccount(current, {
          heliusConfigured: config.HELIUS_CONFIGURED,
          quicknodeConfigured: config.QUICKNODE_CONFIGURED,
          alchemyConfigured: config.ALCHEMY_CONFIGURED
        })
      }
    });
  } catch (err) {
    console.warn('[Heartbeat]', err.message);
  }
}, 10000);

function refusePublicRpcLive(res) {
  if (walletManager.simulationMode || !liveTradingPaused()) return false;
  res.status(400).json({ success: false, error: LIVE_TRADING_PAUSED });
  return true;
}

app.get('/api/rpc/status', (req, res) => {
  const current = rpc.status();
  res.json({
    success: true,
    ...describeRpcAccount(current, {
      heliusConfigured: config.HELIUS_CONFIGURED,
      quicknodeConfigured: config.QUICKNODE_CONFIGURED,
      alchemyConfigured: config.ALCHEMY_CONFIGURED
    })
  });
});

app.get('/api/status', async (req, res) => {
  try {
    let slot = null;
    let rpcHealthy = false;
    try {
      slot = await slotConnection().getSlot('confirmed');
      rpcHealthy = true;
    } catch (err) {
      rpcHealthy = false;
    }

    res.json({
      success: true,
      simulationMode: walletManager.simulationMode,
      rpcHealthy,
      currentSlot: slot,
      heliusConfigured: config.HELIUS_CONFIGURED,
      quicknodeConfigured: config.QUICKNODE_CONFIGURED,
      alchemyConfigured: config.ALCHEMY_CONFIGURED,
      rpc: rpc.status(),
      jitoEndpoints: config.JITO_ENDPOINTS,
      defaultTip: config.DEFAULT_JITO_TIP,
      limits: {
        maxSolPerTrade: config.MAX_SOL_PER_TRADE,
        maxSolPerSession: config.MAX_SOL_PER_SESSION,
        simMaxSolPerTrade: config.SIM_MAX_SOL_PER_TRADE,
        simMaxSolPerSession: config.SIM_MAX_SOL_PER_SESSION,
        maxJitoTipSol: config.MAX_JITO_TIP_SOL,
        slippagePct: config.SLIPPAGE_PCT,
        priorityFeeSol: config.PRIORITY_FEE_SOL,
        minBumpIntervalSec: config.MIN_BUMP_INTERVAL_SEC
      },
      blockedAddresses: BLOCKED_ADDRESSES
    });
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/live/readiness', async (req, res) => {
  try {
    const report = await assessLiveReadiness();
    res.json(report);
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/settings/simulation', async (req, res) => {
  try {
    const enabled = parseStrictBoolean(req.body && req.body.enabled);
    const confirm = parseStrictBoolean(req.body && req.body.confirm);
    if (enabled === null) {
      return res.status(400).json({ error: 'enabled must be a boolean (true or false)' });
    }
    const next = applySimulationChange({
      enabled,
      confirm,
      heliusConfigured: config.HELIUS_CONFIGURED,
      quicknodeConfigured: config.QUICKNODE_CONFIGURED,
      alchemyConfigured: config.ALCHEMY_CONFIGURED,
      hasWallets: Boolean(walletManager.masterWallet)
    });
    walletManager.setSimulationMode(next.simulationMode);
    if (next.simulationMode === true) autoLauncher.noteSimulationMode(true);
    let clearedSimMint = null;
    if (next.simulationMode === false) clearedSimMint = await tradingEngine.releaseSimTokenForLive();
    const clearedMessage = clearedSimMint
      ? 'This token is a SIM launch — load a real CA to trade live'
      : '';
    syncLiveFeed();
    broadcast({
      type: 'SIMULATION_TOGGLED',
      payload: {
        simulation: walletManager.simulationMode,
        clearedSimMint,
        message: clearedMessage
      }
    });
    res.json({
      success: true,
      simulationMode: walletManager.simulationMode,
      clearedSimMint,
      message: clearedMessage
    });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/settings/trading', (req, res) => {
  try {
    if (req.body && req.body.slippagePct !== undefined) {
      config.SLIPPAGE_PCT = requireSlippage(req.body.slippagePct);
    }
    if (req.body && req.body.priorityFeeSol !== undefined) {
      config.PRIORITY_FEE_SOL = requirePriorityFee(req.body.priorityFeeSol);
    }
    res.json({
      success: true,
      slippagePct: config.SLIPPAGE_PCT,
      priorityFeeSol: config.PRIORITY_FEE_SOL
    });
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/wallets/master', async (req, res) => {
  try {
    const info = await walletManager.getMasterInfo();
    res.json({ success: true, master: info, totals: info.totals });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/wallets/master/generate', async (req, res) => {
  try {
    const address = await walletManager.generateNewMaster(req.body && req.body.force === true);
    syncLiveFeed();
    broadcast({ type: 'MASTER_UPDATED', payload: { address } });
    res.json({ success: true, address });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/wallets/master/import', async (req, res) => {
  try {
    const { privateKey } = req.body || {};
    if (!privateKey) return res.status(400).json({ error: 'Private key is required' });
    const address = await walletManager.importMasterKey(privateKey, req.body.force === true);
    syncLiveFeed();
    broadcast({ type: 'MASTER_UPDATED', payload: { address } });
    res.json({ success: true, address });
  } catch (err) {
    sendError(res, err.statusCode ? err : Object.assign(err, { statusCode: 400 }));
  }
});

app.get('/api/wallets/sub', async (req, res) => {
  try {
    const tokenMint = req.query.mint ? requireMint(req.query.mint) : null;
    const list = await walletManager.getSubWalletsInfo(tokenMint);
    res.json({ success: true, count: list.length, subWallets: list, totals: list.totals });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/wallets/sub/generate', async (req, res) => {
  try {
    const count = Number(req.body && req.body.count);
    if (!Number.isInteger(count) || count < 1 || count > 24) {
      return res.status(400).json({ error: 'count must be an integer from 1 to 24' });
    }
    const addresses = await walletManager.generateSubWallets(count, req.body.force === true);
    syncLiveFeed();
    broadcast({ type: 'SUB_WALLETS_UPDATED', payload: { count: addresses.length } });
    res.json({ success: true, count: addresses.length, addresses });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/wallets/disperse', withGlobalLock('disperse', async (req, res) => {
  const totalSol = requirePositive(req.body && req.body.totalSol, 'Total SOL');
  const randomize = parseStrictBoolean(req.body && req.body.randomize) === true;
  const deviationPct = req.body && req.body.deviationPct !== undefined ? Number(req.body.deviationPct) : 20;
  if (!Number.isFinite(deviationPct) || deviationPct < 0 || deviationPct > 100) {
    throw new ValidationError('deviationPct must be between 0 and 100');
  }
  const result = await walletManager.disperseSol(totalSol, randomize, deviationPct);
  broadcast({ type: 'SOL_DISPERSED', payload: result });
  res.json(result);
}));

app.post('/api/wallets/drain', withGlobalLock('drain', async (req, res) => {
  const result = await walletManager.drainSol();
  broadcast({ type: 'SOL_DRAINED', payload: result });
  res.status(result.success ? 200 : 502).json(result);
}));

// Master-only. Trades and launches that already hold this wallet are refused,
// and a withdraw in flight refuses those same operations.
attachMasterWithdrawRoute(app, {
  walletManager,
  mutationLock,
  broadcast,
  priorityFeeSol: () => config.PRIORITY_FEE_SOL,
  log: (line) => console.log(line)
});

app.post('/api/wallets/export', (req, res) => {
  try {
    if (!req.body || req.body.confirm !== true) {
      return res.status(400).json({ error: 'Exporting private keys requires confirm: true' });
    }
    res.json({ success: true, data: walletManager.exportAll() });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/wallets/reclaim-rent', withGlobalLock('reclaim-rent', async (req, res) => {
  const mintAddress = req.body && req.body.mintAddress ? requireMint(req.body.mintAddress) : null;
  const result = await walletManager.reclaimRentAndRewards(mintAddress);
  res.json(result);
}));

app.post('/api/launch/upload-meta', uploadLogo, async (req, res) => {
  try {
    const { name, symbol, description, twitter, telegram, website, imageUrl } = req.body || {};
    if (!name || !symbol) {
      return res.status(400).json({ error: 'Token name and symbol are required' });
    }

    let fileBuffer = req.file ? req.file.buffer : null;
    let fileName = req.file ? req.file.originalname : 'logo.png';

    if (!fileBuffer && imageUrl) {
      try {
        const image = await fetchHttpsImage(imageUrl);
        fileBuffer = image.buffer;
        fileName = image.fileName;
      } catch (imgErr) {
        console.warn('[UploadMeta] Rejected remote imageUrl:', imgErr.message);
      }
    }

    const uploadRes = await pumpfun.uploadMetadata({
      name,
      symbol,
      description,
      twitter,
      telegram,
      website,
      fileBuffer,
      fileName
    });

    res.json({ success: true, ...uploadRes });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/launch/preflight', async (req, res) => {
  try {
    const mode = req.body && req.body.launchMode === 'standard' ? 'standard' : 'bundle';
    const amounts = requireLaunchAmounts({
      devSolBuy: req.body && req.body.devSolBuy,
      subWalletBuys: (req.body && req.body.subWalletBuys) || [],
      jitoTipSol: req.body && req.body.jitoTipSol,
      priorityFeeSol: req.body && req.body.priorityFeeSol,
      mode,
      simulation: walletManager.simulationMode
    });
    const delayRaw = req.body && req.body.subWalletDelaySec;
    let subWalletDelaySec = 0;
    if (delayRaw !== undefined && delayRaw !== null && delayRaw !== '') {
      subWalletDelaySec = Number(delayRaw);
      if (!Number.isFinite(subWalletDelaySec) || subWalletDelaySec < 0 || subWalletDelaySec > 10) {
        throw new ValidationError('subWalletDelaySec must be between 0 and 10');
      }
    }
    const check = await bundler.preflightCheck({ ...amounts, subWalletDelaySec });
    res.json({ success: true, ...check });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/launch/execute', withGlobalLock('launch', async (req, res) => {
  if (refusePublicRpcLive(res)) return;
  const body = req.body || {};
  const { tokenName, tokenSymbol, tokenDescription, tokenMetadataUri } = body;
  if (!tokenName || !tokenSymbol) {
    throw new ValidationError('Token Name and Symbol are required');
  }
  if (walletManager.simulationMode !== true && !tokenMetadataUri) {
    throw new ValidationError('Live launch refused: metadata upload returned no https URI');
  }
  if (tokenMetadataUri) {
    let metadataUrl;
    try { metadataUrl = new URL(String(tokenMetadataUri)); } catch (err) {
      throw new ValidationError('tokenMetadataUri must be an https URL');
    }
    if (metadataUrl.protocol !== 'https:') throw new ValidationError('tokenMetadataUri must be an https URL');
  }
  const mode = body.launchMode === 'standard' ? 'standard' : 'bundle';
  const amounts = requireLaunchAmounts({
    devSolBuy: body.devSolBuy,
    subWalletBuys: body.subWalletBuys || [],
    jitoTipSol: body.jitoTipSol,
    priorityFeeSol: body.priorityFeeSol,
    mode,
    simulation: walletManager.simulationMode
  });
  const delayRaw = body.subWalletDelaySec === undefined || body.subWalletDelaySec === '' ? 0 : Number(body.subWalletDelaySec);
  if (!Number.isFinite(delayRaw) || delayRaw < 0 || delayRaw > 10) {
    throw new ValidationError('subWalletDelaySec must be between 0 and 10');
  }

  broadcast({ type: 'LAUNCH_STARTED', payload: { tokenSymbol, tokenName, subWalletDelaySec: delayRaw } });

  let launchResult;
  try {
    const launchArgs = {
      tokenName,
      tokenSymbol,
      tokenDescription,
      tokenMetadataUri,
      devSolBuy: amounts.devSolBuy,
      subWalletBuys: amounts.subWalletBuys,
      jitoTipSol: amounts.jitoTipSol,
      priorityFeeSol: amounts.priorityFeeSol,
      subWalletDelaySec: delayRaw
    };
    launchResult = mode === 'standard'
      ? await bundler.launchStandard(launchArgs)
      : await bundler.launchBundle(launchArgs);
  } catch (err) {
    if (err.statusCode !== 409) {
      broadcast({ type: 'LAUNCH_FAILED', payload: { error: err.message, mint: err.mint || null } });
    }
    throw err;
  }

  if (!launchResult.success) {
    broadcast({ type: 'LAUNCH_FAILED', payload: { error: launchResult.error || 'Bundle did not land', mint: launchResult.mint } });
    return res.status(502).json(launchResult);
  }

  const initialHoldings = [];
  if (launchResult.devBuy && Number.isFinite(Number(launchResult.devBuy.tokens))) {
    initialHoldings.push({
      address: walletManager.masterWallet.publicKey.toBase58(),
      tokens: Number(launchResult.devBuy.tokens),
      sol: Number(launchResult.devBuy.sol)
    });
  }
  for (const row of launchResult.subWallets || []) {
    if (row.landed === false || !Number.isFinite(Number(row.tokensBought))) continue;
    const wallet = walletManager.subWallets[(row.walletIndex || 1) - 1];
    if (!wallet) continue;
    initialHoldings.push({
      address: wallet.publicKey.toBase58(),
      tokens: Number(row.tokensBought),
      sol: Number(row.solSpent)
    });
  }

  tradingEngine.setActiveToken(launchResult.mint, initialHoldings);
  const curveSol = Number(launchResult.curveSol);
  const liveDesk = walletManager.simulationMode !== true;
  const priceSol = spotPrice(Number.isFinite(curveSol) ? curveSol : 0);
  if (liveDesk && launchResult.simulation !== true) {
    tradingEngine.noteCurve({
      mint: launchResult.mint,
      priceSol,
      realSol: Number.isFinite(curveSol) ? curveSol : 0,
      complete: false,
      simulated: false,
      progressPct: Number.isFinite(Number(launchResult.bondingProgressPct)) ? Number(launchResult.bondingProgressPct) : 0
    });
  }
  const launchMeta = {
    simulated: walletManager.simulationMode === true && launchResult.simulation !== false,
    curveSol: Number.isFinite(curveSol) ? curveSol : 0,
    priceSol,
    symbol: tokenSymbol,
    name: tokenName
  };
  safetyChecks.noteOwnLaunch(launchResult.mint, launchMeta);
  if (typeof autoLauncher.noteManualLaunch === 'function') {
    autoLauncher.noteManualLaunch({ symbol: tokenSymbol, name: tokenName, mint: launchResult.mint });
  }
  broadcast({ type: 'LAUNCH_SUCCESS', payload: launchResult });
  res.json({ success: true, ...launchResult });
}));

app.get('/api/vamp/trending', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit || '12', 10);
    const capped = Number.isFinite(limit) ? Math.min(Math.max(limit, 1), 50) : 12;
    const minMcap = Number(req.query.minMcap);
    const maxMcap = Number(req.query.maxMcap);
    const minAgeMs = Number(req.query.minAgeMs);
    const maxAgeMs = Number(req.query.maxAgeMs);
    const minVolume = Number(req.query.minVolume);
    const minLiquidity = Number(req.query.minLiquidity);
    const showUnknown = req.query.showUnknown === '1' || req.query.showUnknown === 'true';
    const sort = ['closest', 'newest', 'biggest'].includes(req.query.sort) ? req.query.sort : '';
    const tokens = await vampScanner.getTrendingSolanaTokens(capped, {
      minMcap: Number.isFinite(minMcap) && minMcap > 0 ? minMcap : 0,
      maxMcap: Number.isFinite(maxMcap) && maxMcap > 0 ? maxMcap : 0,
      minAgeMs: Number.isFinite(minAgeMs) && minAgeMs > 0 ? minAgeMs : 0,
      maxAgeMs: Number.isFinite(maxAgeMs) && maxAgeMs > 0 ? maxAgeMs : 0,
      minVolume: Number.isFinite(minVolume) && minVolume > 0 ? minVolume : 0,
      minLiquidity: Number.isFinite(minLiquidity) && minLiquidity > 0 ? minLiquidity : 0,
      sort,
      showUnknown
    });
    res.json({
      success: true,
      hidden: tokens.hidden || 0,
      unknown: tokens.unknown || 0,
      scanned: tokens.scanned || 0,
      sources: tokens.sources || 0,
      matched: tokens.matched || 0,
      sort: tokens.sort || sort,
      minMcap: Number.isFinite(minMcap) && minMcap > 0 ? minMcap : 0,
      maxMcap: Number.isFinite(maxMcap) && maxMcap > 0 ? maxMcap : 0,
      tokens: tokens.map(token => ({
        ...token,
        devBlacklisted: safetyChecks.isMintFlagged(token.tokenAddress)
      }))
    });
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/vamp/inspect/:address', async (req, res) => {
  try {
    const address = requireMint(req.params.address);
    const token = await vampScanner.inspectToken(address);
    res.json({ success: true, token });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/vamp/mutate', (req, res) => {
  try {
    const { tokenData, mode } = req.body || {};
    const mutated = vampScanner.generateVampMutation(tokenData, mode);
    res.json({ success: true, mutated });
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/research/meta', async (req, res) => {
  try {
    const report = await loadMeta({ store: createStore() });
    res.json({ success: true, ...report });
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/research/snipers', (req, res) => {
  try {
    const store = createStore();
    const rows = store.readJsonl('snipers.jsonl');
    res.json({ success: true, rows, ownLaunches: ownLaunchSnipers(safetyChecks.listOwnLaunches(), rows) });
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/research/exit-ladder', (req, res) => {
  res.json({ success: true, simulation: walletManager.simulationMode, ladder: tradingEngine.exitLadder });
});

app.post('/api/research/exit-ladder', (req, res) => {
  try {
    const body = req.body || {};
    if (body.settings === true) {
      const ladder = tradingEngine.updateLadderSettings(body);
      if (liveExit) liveExit.snapshot();
      res.json({ success: true, simulation: walletManager.simulationMode, ladder, liveExit: liveExit ? liveExit.snapshot() : null });
      return;
    }
    const ladder = tradingEngine.configureExitLadder(body);
    res.json({ success: true, ladder });
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/live-exit', (req, res) => {
  res.json({ success: true, ...(liveExit ? liveExit.snapshot() : { enabled: false, positions: [] }) });
});

app.post('/api/live-exit', (req, res) => {
  try {
    if (!liveExit) throw new ValidationError('Live exit ladder is not available');
    const body = req.body || {};
    if (body.enabled !== true && body.enabled !== false) {
      throw new ValidationError('enabled must be true or false');
    }
    res.json({ success: true, ...liveExit.setEnabled(body.enabled) });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/live-exit/attach', (req, res) => {
  try {
    if (!liveExit) throw new ValidationError('Live exit ladder is not available');
    const mint = req.body && req.body.mint ? requireMint(req.body.mint) : tradingEngine.activeToken;
    if (!mint) throw new ValidationError('Load a coin before attaching the live exit ladder');
    const wallets = walletManager.walletList().map(wallet => {
      const address = wallet.publicKey.toBase58();
      const position = tradingEngine.positions.get(address);
      const tokens = position && tradingEngine.activeToken === mint ? Number(position.tokens) || 0 : 0;
      return { address, tokens };
    }).filter(row => row.tokens > 0);
    const attached = liveExit.attach({
      mint,
      symbol: req.body && req.body.symbol,
      name: req.body && req.body.name,
      source: 'manual',
      wallets: wallets.length ? wallets : walletManager.walletList().map(wallet => ({
        address: wallet.publicKey.toBase58(),
        tokens: null
      }))
    });
    res.json({ success: true, ...attached.snapshot, attached: true, mint });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/live-exit/settings', (req, res) => {
  try {
    const ladder = tradingEngine.updateLadderSettings(req.body || {});
    const saved = liveExit ? liveExit.save() : null;
    res.json({ success: true, ladder, ...(saved || {}), params: saved ? saved.params : ladder });
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/research/origin/:mint', async (req, res) => {
  try {
    const mint = requireMint(req.params.mint);
    if (safetyChecks.isSimLaunch(mint)) {
      const exists = await safetyChecks.mintExistsOnChain(mint);
      if (exists === true) safetyChecks.clearSimLaunch(mint);
      else return res.json({ success: true, origin: { status: 'na', reason: 'Simulated launch — not on-chain' } });
    }
    const { originLookup } = require('./research/origin');
    const origin = await originLookup.get(mint);
    res.json({ success: true, origin });
  } catch (err) {
    sendError(res, err);
  }
});

farmRideScanner.mountRoutes(app);

app.get('/api/research/farm-ride/:mint', async (req, res) => {
  try {
    const mint = requireMint(req.params.mint);
    if (safetyChecks.isSimLaunch(mint)) {
      const exists = await safetyChecks.mintExistsOnChain(mint);
      if (exists === true) safetyChecks.clearSimLaunch(mint);
      else {
        return res.json({
          success: true,
          enabled: false,
          simulation: true,
          decision: { eligible: false, reasons: ['Simulated launch — not on-chain'] }
        });
      }
    }
    res.json({ success: true, ...tradingEngine.reviewFarmRide(mint, {}) });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/research/farm-ride', (req, res) => {
  try {
    const enabled = Boolean(req.body && req.body.enabled);
    tradingEngine.farmRideEnabled = enabled;
    const scanner = enabled ? farmRideScanner.start() : farmRideScanner.stop();
    res.json({ success: true, enabled, simulation: walletManager.simulationMode, scanner });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/research/farm-ride/tick', async (req, res) => {
  try {
    const context = req.body || {};
    const result = await tradingEngine.actOnFarmRide(tradingEngine.activeToken, context, context.now);
    res.json({ success: true, result });
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/research/bleed-exit/:mint', (req, res) => {
  try {
    const { assessMint } = require('./research/bleedExit');
    res.json({ success: true, simulation: walletManager.simulationMode, ...assessMint(req.params.mint) });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/research/bleed-exit/tick', async (req, res) => {
  try {
    const context = req.body || {};
    const result = await tradingEngine.reviewBleedExit(tradingEngine.activeToken, context, context.now);
    res.json({ success: true, simulation: walletManager.simulationMode, result });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/research/exit-ladder/tick', async (req, res) => {
  try {
    if (!walletManager.simulationMode) {
      return res.status(400).json({ error: 'Exit ladder ticks are simulation-only' });
    }
    const quote = req.body && req.body.mcapUsd != null ? req.body : {};
    const result = await tradingEngine.reviewExitLadder(tradingEngine.activeToken, quote, req.body && req.body.now);
    res.json({ success: true, result });
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/safety/blacklist', (req, res) => {
  res.json({ success: true, ...safetyChecks.listBlacklist() });
});

app.post('/api/safety/blacklist', (req, res) => {
  try {
    const address = requirePublicKey(req.body && req.body.address, 'Dev');
    const data = safetyChecks.addBlacklist(address, req.body && req.body.reason, 'manual');
    res.json({ success: true, ...data });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/safety/blacklist/remove', (req, res) => {
  try {
    const address = requirePublicKey(req.body && req.body.address, 'Dev');
    const data = safetyChecks.removeBlacklist(address, req.body && req.body.confirm === true);
    res.json({ success: true, ...data });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/safety/settings', (req, res) => {
  try {
    const auto = safetyChecks.updateSettings((req.body && req.body.auto) || {});
    res.json({ success: true, auto });
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/safety/:mint', async (req, res) => {
  try {
    const mint = requireMint(req.params.mint);
    const report = await safetyChecks.report(mint);
    res.json({ success: true, report });
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/chart/candles', async (req, res) => {
  try {
    const mint = requireMint(req.query.mint);
    const tf = String(req.query.tf || '1m');
    if (safetyChecks.isSimLaunch(mint)) {
      const exists = await safetyChecks.mintExistsOnChain(mint);
      if (exists === true) safetyChecks.clearSimLaunch(mint);
      else return res.json({ success: true, ...safetyChecks.simLaunchChart(mint, tf) });
    }
    const data = await pumpfun.getChartCandles(mint, tf);
    const supply = await readMintSupply(walletManager.connection, mint);
    data.supplyUi = supply.ui;
    data.supplySource = supply.source;
    data.solUsd = pumpfun.solPriceUsd();
    data.marketCapSol = marketCapFromFeed({
      priceSol: data.priceNative,
      supplyUi: supply.ui,
      supplySource: supply.source,
      solUsd: data.solUsd
    });
    res.json({ success: true, ...data });
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/trading/stats', async (req, res) => {
  try {
    const requested = req.query.mint ? requireMint(req.query.mint) : null;
    if (requested && requested !== tradingEngine.activeToken) {
      return res.json({
        success: true,
        stats: {
          activeToken: requested,
          stale: true,
          currentMint: tradingEngine.activeToken,
          wallets: []
        }
      });
    }
    const stats = await tradingEngine.getLiveStats();
    if (requested && stats.activeToken !== requested) {
      stats.stale = true;
      stats.currentMint = tradingEngine.activeToken;
    }
    res.json({ success: true, stats });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/trading/track', (req, res) => {
  try {
    const mint = requireMint(req.body && req.body.mint);
    tradingEngine.setActiveToken(mint);
    const trackedLaunch = safetyChecks.isOwnLaunch(mint);
    res.json({ success: true, activeToken: mint, trackedLaunch });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/trading/buy', withWalletTradeLock('buy', async (req, res) => {
  if (refusePublicRpcLive(res)) return;
  const solAmount = requireManualSolAmount(req.body && req.body.solAmount);
  const walletAddresses = Array.isArray(req.body && req.body.walletAddresses)
    ? req.body.walletAddresses.map(address => requirePublicKey(address, 'Wallet'))
    : [];
  const result = await tradingEngine.executeBuy({ solAmount, walletAddresses, manual: true });
  res.status(result.success ? 200 : 502).json(result);
}));

app.post('/api/trading/sell', withWalletTradeLock('sell', async (req, res) => {
  if (refusePublicRpcLive(res)) return;
  const pct = requireSellPct(req.body && req.body.pct);
  const walletAddresses = Array.isArray(req.body && req.body.walletAddresses)
    ? req.body.walletAddresses.map(address => requirePublicKey(address, 'Wallet'))
    : [];
  const result = await tradingEngine.executeSell({ pct, walletAddresses });
  res.status(result.success ? 200 : 502).json(result);
}));

app.post('/api/trading/cascade-sell', async (req, res) => {
  try {
    if (refusePublicRpcLive(res)) return;
    const delayMs = req.body && req.body.delayMs !== undefined ? Number(req.body.delayMs) : 1000;
    const pct = requireSellPct(req.body && req.body.pct !== undefined ? req.body.pct : 100);
    const result = await tradingEngine.executeCascadeSell(delayMs, pct);
    res.status(result.success ? 200 : 502).json(result);
  } catch (err) {
    sendError(res, err);
  }
});

function slotConnection() {
  return rpc.connection;
}

app.get('/api/trading/bumper/status', (req, res) => {
  const stats = tradingEngine.bumpSnapshot();
  res.json({
    success: true,
    bumping: Boolean(tradingEngine.isBumping),
    simulated: walletManager.simulationMode,
    ...stats
  });
});

app.post('/api/trading/bumper/start', (req, res) => {
  try {
    if (refusePublicRpcLive(res)) return;
    if (tradingEngine.isBumping) {
      const stats = tradingEngine.bumpSnapshot();
      return res.json({
        success: true,
        bumping: true,
        alreadyRunning: true,
        simulated: walletManager.simulationMode,
        ...stats
      });
    }
    const body = req.body || {};
    const solAmount = requireSolTradeAmount(body.solAmount);
    const stats = tradingEngine.startVolumeBumper(solAmount, body);
    res.json({
      success: true,
      bumping: true,
      simulated: walletManager.simulationMode,
      ...stats
    });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/trading/bumper/stop', async (req, res) => {
  try {
    const stats = await tradingEngine.stopVolumeBumper();
    res.json({ success: true, bumping: false, simulated: walletManager.simulationMode, ...stats });
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/coin-site/:slug', (req, res) => {
  const html = coinSite.readSim(req.params.slug);
  if (!html) {
    res.status(404).type('text/plain').send('No sim coin page for that mint');
    return;
  }
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.set('Cache-Control', 'no-store');
  res.set('X-Content-Type-Options', 'nosniff');
  res.send(html);
});

app.get('/api/auto-launch/setup', async (req, res) => {
  let x = xPoster.status();
  try { x = await xPoster.describe(); } catch (err) { x = xPoster.status(); }
  try {
    const site = await coinSite.status();
    res.json({ success: true, xKeysSet: xPoster.keysSet(), x: publicXStatus(x), coinSite: site });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/auto-launch/x-post/:mint', async (req, res) => {
  try {
    const result = await autoLauncher.postToX(req.params.mint);
    res.json({ success: true, ...result });
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/auto-launch/status', (req, res) => {
  const collector = collectorManager.status();
  res.json({
    success: true,
    ...autoLauncher.snapshot(),
    collector: {
      running: collector.running,
      pid: collector.pid,
      startedAt: collector.startedAt,
      stoppedAt: collector.stoppedAt,
      lastExitCode: collector.lastExitCode,
      lastError: collector.lastError
    }
  });
});

app.post('/api/auto-launch/arm', (req, res) => {
  try {
    const body = req.body || {};
    if (body.armed !== true && body.armed !== false) {
      throw new ValidationError('armed must be true or false');
    }
    const snapshot = autoLauncher.setLiveArmed(body.armed, { confirm: body.confirm === true });
    const reason = snapshot.liveArmed ? 'LIVE auto-launch armed' : 'LIVE auto-launch disarmed';
    console.log(`[AutoLaunch] ${reason}`);
    broadcast({
      type: 'AUTO_LAUNCH',
      payload: { action: snapshot.liveArmed ? 'arm' : 'disarm', reason, status: snapshot.status, launched: false, disarmed: snapshot.liveArmed !== true }
    });
    res.json({ success: true, ...snapshot });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/auto-launch/config', (req, res) => {
  try {
    const snapshot = autoLauncher.updateConfig(req.body || {});
    res.json({ success: true, ...snapshot });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/auto-launch/start', async (req, res) => {
  try {
    if (req.body && Object.keys(req.body).length) autoLauncher.updateConfig(req.body);
    const snapshot = await autoLauncher.start();
    res.json({ success: true, ...snapshot });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/auto-launch/stop', (req, res) => {
  try {
    const snapshot = autoLauncher.stop();
    res.json({ success: true, ...snapshot });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/auto-launch/run-once', async (req, res) => {
  try {
    if (req.body && Object.keys(req.body).length) autoLauncher.updateConfig(req.body);
    const result = await autoLauncher.runOnce({ manual: true, bypassCooldown: true });
    res.json({ success: true, ...autoLauncher.snapshot(), result });
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/auto-launch/concept-image/:file', (req, res) => {
  sendConceptImage(res, req.params.file);
});

app.get('/api/auto-launch/socials/:mint/page', (req, res) => {
  sendSocialsPage(res, autoLauncher, req.params.mint);
});

app.get('/api/auto-launch/socials/:mint', (req, res) => {
  sendSocialsJson(res, autoLauncher, req.params.mint);
});

collectorManager.mountRoutes(app);
attachLaunchpadRoutes(app, autoLauncher);
attachMetaBriefRoutes(app, autoLauncher);

const PORT = config.PORT;
async function startServer() {
  try {
    await rpc.probe({ timeoutMs: 2500 });
  } catch (err) {
    console.warn('[rpc] startup probe failed');
  }
  server.listen(PORT, config.HOST, () => {
    console.log('=======================================================');
    console.log('SOLANA VAMP LAUNCHER & BUNDLER DESK');
    console.log(`URL: http://${config.HOST}:${PORT}`);
    console.log(startupLine());
    const ignored = ignoredModeMessage();
    if (ignored) console.log(ignored);
    console.log('Mode: SIMULATION (live mode is the dashboard switch and is not saved)');
    console.log('Auto-launch: off until the panel starts it. Live auto-launch boots disarmed and is not saved.');
    console.log('Launch collector: off (start it from the Auto-Launch panel)');
    console.log('=======================================================');
  });
}
startServer();
