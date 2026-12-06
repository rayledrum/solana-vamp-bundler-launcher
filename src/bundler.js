const {
  Keypair,
  PublicKey,
  Transaction,
  SystemProgram
} = require('@solana/web3.js');
const config = require('./config');
const { assertLiveTrading } = require('./rpc');
const pumpfun = require('./pumpfun');
const walletManager = require('./walletManager');
const { ValidationError, planBundleChunks, requireLaunchAmounts, bundleTipCount } = require('./validation');
const { assertSpendAllowed, isBlockedAddress, blockReason } = require('./walletBlocklist');
const { createLaunchLock, signaturesOfEncoded, confirmLaunchOnChain } = require('./launchLanding');
const {
  fetchBundleVersionedTxs,
  fetchSingleVersionedTx,
  sendAndConfirmVersioned,
  sendBundle,
  pollBundleUntilSettled,
  tipLamports,
  bundleBlockhash
} = require('./portalTx');

// Auto-launch passes simulationOnly so a live desk cannot fall through into a real send.
function simOnlyGuard(simulationOnly) {
  const isSim = walletManager.simulationMode === true;
  if (simulationOnly === true && !isSim) {
    const error = new ValidationError('Live mode: alerts only, auto-launch disabled');
    error.code = 'LIVE_AUTO_LAUNCH_BLOCKED';
    throw error;
  }
  return isSim;
}

function mintFromArgs(args) {
  const given = args && args.mintKeypair;
  if (given && given.publicKey && typeof given.publicKey.toBase58 === 'function') {
    return { mintKeypair: given, mintAddress: given.publicKey.toBase58() };
  }
  const mintKeypair = Keypair.generate();
  return { mintKeypair, mintAddress: mintKeypair.publicKey.toBase58() };
}

function assertLaunchWallets(subWalletBuys) {
  if (!walletManager.masterWallet || !walletManager.masterWallet.publicKey) {
    throw new ValidationError('No master wallet is loaded');
  }
  assertSpendAllowed(walletManager.masterWallet.publicKey.toBase58(), 'launch');
  const buys = Array.isArray(subWalletBuys) ? subWalletBuys : [];
  buys.forEach((amount, index) => {
    if (!(Number(amount) > 0)) return;
    const wallet = walletManager.subWallets[index];
    if (!wallet || !wallet.publicKey) return;
    assertSpendAllowed(wallet.publicKey.toBase58(), 'launch');
  });
}

class BundlerService {
  constructor() {
    this.connection = walletManager.connection;
    this.wsBroadcaster = null;
    this.launchLock = createLaunchLock();
    this.sendBundle = sendBundle;
    this.pollBundle = pollBundleUntilSettled;
    this.now = Date.now;
    this.sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
  }

  setBroadcaster(fn) {
    this.wsBroadcaster = fn;
  }

  getRandomTipAccount() {
    const list = config.JITO_TIP_ACCOUNTS;
    const choice = list[Math.floor(Math.random() * list.length)];
    return new PublicKey(choice);
  }

  async preflightCheck({ devSolBuy, subWalletBuys, jitoTipSol, priorityFeeSol = 0, subWalletDelaySec = 0 } = {}) {
    const devInfo = (await walletManager.getMasterInfo()) || {};
    const loaded = await walletManager.getSubWalletsInfo();
    const buys = Array.isArray(subWalletBuys) ? subWalletBuys : [];
    const subWallets = Array.isArray(loaded) ? loaded : [];

    const issues = [];
    const devBuy = Number(devSolBuy);
    const tip = Number.isFinite(Number(jitoTipSol)) ? Number(jitoTipSol) : 0;
    const priority = Number.isFinite(Number(priorityFeeSol)) ? Number(priorityFeeSol) : 0;
    const positiveSubs = buys.filter(amount => Number(amount) > 0).length;
    const tipCount = tip > 0
      ? bundleTipCount(1 + positiveSubs, {
        delayedSubs: Number(subWalletDelaySec) > 0,
        subBuyCount: positiveSubs
      })
      : 0;
    const neededDevSol = (Number.isFinite(devBuy) ? devBuy : 0) + (tip * tipCount) + priority + 0.04;
    if (devInfo.address && isBlockedAddress(devInfo.address)) {
      issues.push(blockReason(devInfo.address, 'launch'));
    }
    const devBalance = Number(devInfo.balance);
    if (!Number.isFinite(devBalance)) {
      issues.push(`Master balance unavailable${devInfo.liveError ? `: ${devInfo.liveError}` : ''}`);
    } else if (devBalance < neededDevSol) {
      const extra = tip > 0 ? ' + Jito Tip' : (priority > 0 ? ' + priority fee' : '');
      issues.push(`Master Dev wallet has ${devBalance.toFixed(3)} SOL, needs ${neededDevSol.toFixed(3)} SOL (Buy + Rent${extra})`);
    }

    let totalSubSol = 0;
    buys.forEach((amount, i) => {
      const buy = Number(amount);
      const spend = Number.isFinite(buy) ? buy : 0;
      totalSubSol += spend;
      const wallet = subWallets[i];
      if (spend > 0 && !wallet) {
        issues.push(`Sub-wallet #${i + 1} does not exist for a ${spend} SOL buy`);
        return;
      }
      if (!wallet) return;
      if (wallet.address && isBlockedAddress(wallet.address)) {
        issues.push(`Sub-wallet #${i + 1}: ${blockReason(wallet.address, 'launch')}`);
      }
      const balance = Number(wallet.solBalance);
      if (!Number.isFinite(balance)) {
        issues.push(`Sub-wallet #${i + 1} balance unavailable${wallet.liveError ? `: ${wallet.liveError}` : ''}`);
        return;
      }
      const needed = spend + (spend > 0 ? 0.005 : 0);
      if (balance < needed) {
        const label = wallet.address ? String(wallet.address).slice(0, 6) : 'unknown';
        issues.push(`Sub-wallet #${i + 1} (${label}...) has ${balance.toFixed(3)} SOL, needs ${needed.toFixed(3)} SOL`);
      }
    });

    const totalBundleSol = (Number.isFinite(devBuy) ? devBuy : 0) + totalSubSol;
    const estimatedTokens = pumpfun.calculateBuyOutput(totalBundleSol, 0);
    const supplyPct = ((estimatedTokens / 1000000000) * 100).toFixed(2);

    return {
      passed: issues.length === 0,
      issues,
      devSolBuy: Number.isFinite(devBuy) ? devBuy : devSolBuy,
      totalSubSol,
      totalBundleSol,
      jitoTipSol: tip,
      estimatedTokens: Math.floor(estimatedTokens),
      supplyPct: Number(supplyPct),
      simulation: walletManager.simulationMode
    };
  }

  tradeBody({ publicKey, action, mint, amount, metadata, priorityFee }) {
    const body = {
      publicKey,
      action,
      mint,
      denominatedInSol: 'true',
      amount,
      slippage: config.SLIPPAGE_PCT,
      priorityFee: priorityFee != null ? priorityFee : config.PRIORITY_FEE_SOL,
      pool: 'pump'
    };
    if (action === 'create') body.tokenMetadata = metadata;
    return body;
  }

  async buildTipTransaction(lamports, blockhash) {
    if (!Number.isInteger(lamports) || lamports < 1000) {
      throw new Error(`Jito tip must be at least 1000 lamports (got ${lamports})`);
    }
    if (!blockhash) throw new Error('Jito tip requires the same recent blockhash as the bundle');
    const tipAccount = this.getRandomTipAccount();
    const tipTx = new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: walletManager.masterWallet.publicKey,
        toPubkey: tipAccount,
        lamports
      })
    );
    tipTx.recentBlockhash = blockhash;
    tipTx.feePayer = walletManager.masterWallet.publicKey;
    tipTx.sign(walletManager.masterWallet);
    if (!config.JITO_TIP_ACCOUNTS.includes(tipAccount.toBase58())) {
      throw new Error('Jito tip account is not an official tip account');
    }
    return {
      tipAccount: tipAccount.toBase58(),
      lamports,
      blockhash,
      encoded: Buffer.from(tipTx.serialize()).toString('base64')
    };
  }

  async buildChunkTransactions(descs) {
    const errors = [];
    let txs = null;
    try {
      txs = await fetchBundleVersionedTxs(descs.map(desc => desc.body));
    } catch (bundleErr) {
      txs = [];
      for (const desc of descs) {
        try {
          txs.push(await fetchSingleVersionedTx(desc.body));
        } catch (err) {
          errors.push({
            wallet: desc.publicKey,
            action: desc.action,
            index: desc.walletIndex,
            error: err.message
          });
        }
      }
      if (errors.length) {
        const error = new Error(
          `Failed to build ${errors.length} bundle transaction(s): ` +
          errors.map(item => `${item.action} ${item.wallet}: ${item.error}`).join('; ') +
          `. Bundle request error: ${bundleErr.message}`
        );
        error.details = errors;
        error.statusCode = 502;
        throw error;
      }
    }

    descs.forEach((desc, index) => {
      const signers = desc.action === 'create'
        ? [desc.mintKeypair, desc.keypair]
        : [desc.keypair];
      txs[index].sign(signers);
    });
    return txs.map(tx => Buffer.from(tx.serialize()).toString('base64'));
  }

  async submitChunk(descs, jitoTipSol, label) {
    const encodedUsers = await this.buildChunkTransactions(descs);
    const blockhash = bundleBlockhash(encodedUsers);
    const tip = await this.buildTipTransaction(tipLamports(jitoTipSol), blockhash);
    const encoded = encodedUsers.concat(tip.encoded);
    const shared = bundleBlockhash(encoded);
    console.log(`[Bundler] Jito ${label}: ${encoded.length} txs, tip ${tip.lamports} lamports, blockhash ${shared}`);
    const bundleId = await this.sendBundle(encoded);
    const settled = await this.pollBundle(bundleId);
    if (!settled.landed) {
      const mint = descs[0] && descs[0].body && descs[0].body.mint;
      const onChain = await confirmLaunchOnChain({
        connection: this.connection,
        mint,
        signatures: signaturesOfEncoded(encoded),
        sleep: this.sleep,
        now: this.now
      });
      if (onChain.landed) {
        console.log(`Jito status said ${settled.status} but launch landed on-chain`);
        settled.landed = true;
        settled.recovered = true;
      }
    }
    if (!settled.landed) {
      const detail = settled.details ? ` ${JSON.stringify(settled.details)}` : '';
      const error = new Error(`Jito bundle ${bundleId} (${label}) did not land: ${settled.status}${detail}`);
      error.statusCode = 502;
      error.bundleId = bundleId;
      error.jitoStatus = settled;
      throw error;
    }
    return {
      bundleId,
      status: 'Landed',
      label,
      txCount: encoded.length,
      tipAccount: tip.tipAccount,
      slot: settled.details && settled.details.slot,
      wallets: descs.map(desc => ({
        action: desc.action,
        walletIndex: desc.walletIndex,
        publicKey: desc.publicKey,
        sol: desc.sol
      }))
    };
  }

  describeBuys({ mintAddress, mintKeypair, tokenName, tokenSymbol, tokenMetadataUri, devSolBuy, subWalletBuys }) {
    const metadata = { name: tokenName, symbol: tokenSymbol, uri: tokenMetadataUri || '' };
    const descs = [{
      action: 'create',
      publicKey: walletManager.masterWallet.publicKey.toBase58(),
      keypair: walletManager.masterWallet,
      mintKeypair,
      walletIndex: 0,
      sol: devSolBuy,
      body: this.tradeBody({
        publicKey: walletManager.masterWallet.publicKey.toBase58(),
        action: 'create',
        mint: mintAddress,
        amount: devSolBuy,
        metadata
      })
    }];
    const subErrors = [];
    for (let i = 0; i < subWalletBuys.length; i++) {
      const buyAmount = subWalletBuys[i];
      if (!(buyAmount > 0)) continue;
      const buyer = walletManager.subWallets[i];
      if (!buyer) {
        subErrors.push({ walletIndex: i + 1, error: 'Sub-wallet does not exist' });
        continue;
      }
      descs.push({
        action: 'buy',
        publicKey: buyer.publicKey.toBase58(),
        keypair: buyer,
        walletIndex: i + 1,
        sol: buyAmount,
        body: this.tradeBody({
          publicKey: buyer.publicKey.toBase58(),
          action: 'buy',
          mint: mintAddress,
          amount: buyAmount
        })
      });
    }
    if (subErrors.length) {
      const error = new Error('Sub-wallet bundle setup failed: ' + subErrors.map(item => `#${item.walletIndex} ${item.error}`).join('; '));
      error.details = subErrors;
      error.statusCode = 400;
      throw error;
    }
    return descs;
  }

  async launchStandard({
    tokenName,
    tokenSymbol,
    tokenDescription,
    tokenMetadataUri,
    devSolBuy = 0.05,
    subWalletBuys = [],
    priorityFeeSol = config.PRIORITY_FEE_SOL,
    subWalletDelaySec = 0,
    simulationOnly = false
  }) {
    const isSim = simOnlyGuard(simulationOnly);
    const amounts = requireLaunchAmounts({
      devSolBuy,
      subWalletBuys,
      mode: 'standard',
      priorityFeeSol,
      simulation: isSim
    });
    devSolBuy = amounts.devSolBuy;
    subWalletBuys = amounts.subWalletBuys;
    priorityFeeSol = amounts.priorityFeeSol;
    assertLaunchWallets(subWalletBuys);
    const check = await this.preflightCheck({
      devSolBuy,
      subWalletBuys,
      jitoTipSol: 0,
      priorityFeeSol
    });
    if (!check.passed) {
      const error = new ValidationError(`Preflight failed: ${check.issues.join('; ')}`);
      error.issues = check.issues;
      throw error;
    }
    if (!isSim) assertLiveTrading();
    if (!isSim) this.launchLock.begin();
    try {
    const minted = mintFromArgs(arguments[0]);
    const mintKeypair = minted.mintKeypair;
    const mintAddress = minted.mintAddress;
    if (!isSim) this.launchLock.setMint(mintAddress);
    const delaySec = Math.max(0, Math.min(10, parseFloat(subWalletDelaySec || '0') || 0));
    console.log(`[Bundler] Standard launch (no bundle) for ${tokenSymbol} (${mintAddress}). Priority fee: ${priorityFeeSol} SOL. Sub-wallet buys are not atomic and can be sniped.`);
    const devInfo = await walletManager.getMasterInfo();
    let currentCurveSol = 0;
    const devTokens = Math.floor(pumpfun.calculateBuyOutput(devSolBuy, currentCurveSol));
    currentCurveSol += devSolBuy;
    const subWalletAllocations = [];
    subWalletBuys.forEach((buySol, idx) => {
      if (!(buySol > 0)) return;
      const tokens = Math.floor(pumpfun.calculateBuyOutput(buySol, currentCurveSol));
      currentCurveSol += buySol;
      subWalletAllocations.push({
        walletIndex: idx + 1,
        solSpent: buySol,
        tokensBought: tokens,
        landed: true,
        atomic: false,
        note: 'Not atomic. This buy is snipeable.'
      });
    });
    if (isSim) {
      const devAddr = devInfo.address;
      walletManager.simulatedBalances.set(devAddr, Math.max(0, devInfo.balance - devSolBuy - priorityFeeSol - 0.02));
      subWalletBuys.forEach((buySol, idx) => {
        const wallet = walletManager.subWallets[idx];
        if (!wallet || !(buySol > 0)) return;
        const addr = wallet.publicKey.toBase58();
        const prev = walletManager.simulatedBalances.get(addr) || 0;
        walletManager.simulatedBalances.set(addr, Math.max(0, prev - buySol));
      });
      walletManager.save();
      return {
        success: true,
        simulation: true,
        mode: 'standard',
        atomic: false,
        jitoTipSol: 0,
        priorityFeeSol,
        signature: `sim_create_${mintAddress.slice(0, 8)}`,
        mint: mintAddress,
        devBuy: { sol: devSolBuy, tokens: devTokens },
        subWallets: subWalletAllocations,
        subWalletDelaySec: delaySec,
        totalTokensSniped: devTokens + subWalletAllocations.reduce((sum, row) => sum + row.tokensBought, 0),
        curveSol: Number(currentCurveSol.toFixed(4)),
        bondingProgressPct: pumpfun.calculateProgress(currentCurveSol),
        tokenDescription: tokenDescription || '',
        note: 'Simulated standard launch. No Jito bundle and no transaction was sent. Sub-wallet buys are not atomic.'
      };
    }
    const metadata = { name: tokenName, symbol: tokenSymbol, uri: tokenMetadataUri || '' };
    const createBody = this.tradeBody({
      publicKey: walletManager.masterWallet.publicKey.toBase58(),
      action: 'create',
      mint: mintAddress,
      amount: devSolBuy,
      metadata,
      priorityFee: priorityFeeSol
    });
    const createTx = await fetchSingleVersionedTx(createBody);
    createTx.sign([mintKeypair, walletManager.masterWallet]);
    const signature = await sendAndConfirmVersioned(this.connection, createTx);
    const subResults = [];
    for (let i = 0; i < subWalletBuys.length; i++) {
      const buyAmount = subWalletBuys[i];
      if (!(buyAmount > 0)) continue;
      const buyer = walletManager.subWallets[i];
      if (!buyer) continue;
      if (delaySec > 0 && subResults.length === 0) {
        await new Promise(resolve => setTimeout(resolve, delaySec * 1000));
      }
      const buyTx = await fetchSingleVersionedTx(this.tradeBody({
        publicKey: buyer.publicKey.toBase58(),
        action: 'buy',
        mint: mintAddress,
        amount: buyAmount,
        priorityFee: priorityFeeSol
      }));
      buyTx.sign([buyer]);
      const buySig = await sendAndConfirmVersioned(this.connection, buyTx);
      const planned = subWalletAllocations.find(row => row.walletIndex === i + 1);
      subResults.push({ ...(planned || { walletIndex: i + 1, solSpent: buyAmount }), signature: buySig, atomic: false, note: 'Not atomic. This buy is snipeable.' });
    }
    return {
      success: true,
      simulation: false,
      mode: 'standard',
      atomic: false,
      jitoTipSol: 0,
      priorityFeeSol,
      signature,
      mint: mintAddress,
      devBuy: { sol: devSolBuy, tokens: devTokens, estimated: true },
      subWallets: subResults,
      subWalletDelaySec: delaySec,
      note: 'Standard launch. Create and dev buy were one transaction. Sub-wallet buys were separate and can be sniped.'
    };
    } finally {
      if (!isSim) this.launchLock.finish();
    }
  }

  async launchBundle({
    tokenName,
    tokenSymbol,
    tokenDescription,
    tokenMetadataUri,
    devSolBuy = 0.05,
    subWalletBuys = [],
    jitoTipSol = config.DEFAULT_JITO_TIP,
    subWalletDelaySec = 0,
    simulationOnly = false
  }) {
    const isSim = simOnlyGuard(simulationOnly);
    const amounts = requireLaunchAmounts({ devSolBuy, subWalletBuys, jitoTipSol, simulation: isSim });
    devSolBuy = amounts.devSolBuy;
    subWalletBuys = amounts.subWalletBuys;
    jitoTipSol = amounts.jitoTipSol;
    assertLaunchWallets(subWalletBuys);
    const delaySec = Math.max(0, Math.min(10, parseFloat(subWalletDelaySec || '0') || 0));

    const check = await this.preflightCheck({ devSolBuy, subWalletBuys, jitoTipSol, subWalletDelaySec: delaySec });
    if (!check.passed) {
      const error = new ValidationError(`Preflight failed: ${check.issues.join('; ')}`);
      error.issues = check.issues;
      throw error;
    }

    if (!isSim) assertLiveTrading();
    if (!isSim) this.launchLock.begin();
    try {
    const minted = mintFromArgs(arguments[0]);
    const mintKeypair = minted.mintKeypair;
    const mintAddress = minted.mintAddress;
    if (!isSim) this.launchLock.setMint(mintAddress);

    console.log(`Jito tip: ${jitoTipSol} SOL`);
    console.log(`[Bundler] Preparing launch bundle for ${tokenSymbol} (${mintAddress}) | subWalletDelay: ${delaySec}s...`);

    if (isSim) {
      const devInfo = await walletManager.getMasterInfo();
      const devAddr = devInfo.address;

      let currentCurveSol = 0;
      const devTokens = pumpfun.calculateBuyOutput(devSolBuy, currentCurveSol);
      currentCurveSol += devSolBuy;

      const totalDevSpend = devSolBuy + jitoTipSol + 0.02;
      walletManager.simulatedBalances.set(devAddr, Math.max(0, (devInfo.balance - totalDevSpend)));

      const firstBlockSlot = 471866000 + Math.floor(Math.random() * 50);

      if (delaySec > 0) {
        if (this.wsBroadcaster) {
          this.wsBroadcaster({
            type: 'LAUNCH_STEP_DEV',
            payload: {
              mint: mintAddress,
              tokenSymbol,
              devSolBuy,
              devTokens: Math.floor(devTokens),
              slot: firstBlockSlot,
              delaySec,
              message: `Simulation: dev buy prepared. Sub-wallets wait ${delaySec}s. No transaction was sent.`
            }
          });
        }
        await new Promise(resolve => setTimeout(resolve, delaySec * 1000));
      }

      const subWalletAllocations = [];
      subWalletBuys.forEach((buySol, idx) => {
        if (buySol <= 0) return;
        const tokens = pumpfun.calculateBuyOutput(buySol, currentCurveSol);
        currentCurveSol += buySol;
        subWalletAllocations.push({
          walletIndex: idx + 1,
          solSpent: buySol,
          tokensBought: Math.floor(tokens),
          landed: true
        });
      });

      subWalletBuys.forEach((buySol, idx) => {
        const wallet = walletManager.subWallets[idx];
        if (wallet) {
          const prev = walletManager.simulatedBalances.get(wallet.publicKey.toBase58()) || 0;
          walletManager.simulatedBalances.set(wallet.publicKey.toBase58(), Math.max(0, prev - buySol));
        }
      });
      walletManager.save();

      const simulatedBundleId = 'jito_sim_' + Buffer.from(mintKeypair.publicKey.toBytes()).toString('hex').slice(0, 32);

      return {
        success: true,
        simulation: true,
        bundleId: simulatedBundleId,
        bundles: [{ bundleId: simulatedBundleId, status: 'Landed', txCount: 1 }],
        mint: mintAddress,
        slot: firstBlockSlot + (delaySec > 0 ? Math.ceil(delaySec * 2.5) : 0),
        jitoTipSol,
        subWalletDelaySec: delaySec,
        devBuy: {
          sol: devSolBuy,
          tokens: Math.floor(devTokens)
        },
        subWallets: subWalletAllocations,
        totalTokensSniped: Math.floor(devTokens + subWalletAllocations.reduce((sum, row) => sum + row.tokensBought, 0)),
        curveSol: Number(currentCurveSol.toFixed(4)),
        bondingProgressPct: pumpfun.calculateProgress(currentCurveSol),
        tokenDescription: tokenDescription || ''
      };
    }

    const descs = this.describeBuys({
      mintAddress,
      mintKeypair,
      tokenName,
      tokenSymbol,
      tokenMetadataUri,
      devSolBuy,
      subWalletBuys
    });

    const chunkDescriptors = (list) => {
      if (!list.length) return [];
      return planBundleChunks(list.length).map(chunk => list.slice(chunk.start, chunk.start + chunk.userCount));
    };
    const planned = delaySec > 0
      ? [descs.slice(0, 1)].concat(chunkDescriptors(descs.slice(1)))
      : chunkDescriptors(descs);

    const bundles = [];
    const subErrors = [];
    try {
      for (let i = 0; i < planned.length; i++) {
        if (i === 1 && delaySec > 0) {
          if (this.wsBroadcaster) {
            this.wsBroadcaster({
              type: 'LAUNCH_STEP_DEV',
              payload: {
                mint: mintAddress,
                tokenSymbol,
                devSolBuy,
                delaySec,
                bundleId: bundles[0] && bundles[0].bundleId,
                message: `Dev bundle landed. Waiting ${delaySec}s before sub-wallet bundles.`
              }
            });
          }
          await new Promise(resolve => setTimeout(resolve, delaySec * 1000));
        }
        const landed = await this.submitChunk(planned[i], jitoTipSol, `chunk-${i + 1}`);
        bundles.push(landed);
      }
    } catch (err) {
      console.error('[Bundler] Error sending Jito bundle:', err.message);
      const wrapped = new Error(`Jito bundle submission failed: ${err.message}`);
      wrapped.statusCode = err.statusCode || 502;
      wrapped.bundles = bundles;
      wrapped.mint = mintAddress;
      wrapped.subWalletErrors = err.details || subErrors;
      throw wrapped;
    }

    let currentCurveSol = 0;
    const devTokens = Math.floor(pumpfun.calculateBuyOutput(devSolBuy, currentCurveSol));
    currentCurveSol += devSolBuy;
    const subWalletAllocations = [];
    for (const desc of descs) {
      if (desc.action !== 'buy') continue;
      const tokens = Math.floor(pumpfun.calculateBuyOutput(desc.sol, currentCurveSol));
      currentCurveSol += desc.sol;
      subWalletAllocations.push({
        walletIndex: desc.walletIndex,
        solSpent: desc.sol,
        tokensBought: tokens,
        landed: true
      });
    }

    return {
      success: true,
      simulation: false,
      bundleId: bundles[0] && bundles[0].bundleId,
      bundles,
      mint: mintAddress,
      slot: bundles.map(bundle => bundle.slot).find(slot => slot != null) || null,
      jitoTipSol,
      subWalletDelaySec: delaySec,
      tipAccount: bundles[0] && bundles[0].tipAccount,
      txCount: bundles.reduce((sum, bundle) => sum + bundle.txCount, 0),
      devBuy: { sol: devSolBuy, tokens: devTokens, estimated: true },
      subWallets: subWalletAllocations,
      atomic: planned.length === 1,
      subWalletErrors: []
    };
    } finally {
      if (!isSim) this.launchLock.finish();
    }
  }

  async checkBundleStatus(bundleId) {
    if (walletManager.simulationMode || String(bundleId || '').startsWith('jito_sim_')) {
      return { status: 'Landed', slot: 471866100, confirmations: 'max' };
    }
    return pollBundleUntilSettled(bundleId);
  }
}

module.exports = new BundlerService();
