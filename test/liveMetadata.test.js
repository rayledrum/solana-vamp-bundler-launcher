const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Keypair } = require('@solana/web3.js');
const {
  normalizeConfig,
  buildOriginalMetadata,
  buildVampMetadata,
  executeLiveLaunch,
  executeSimLaunch,
  createAutoLauncher
} = require('../src/autoLauncher');
const { checkImageBuffer, resolveAttachedSocials } = require('../src/launchMetadata');
const { buildLiveXPost } = require('../src/socialsPreview');
const { createGitHubPages, createCoinSite, renderCoinPage, DEFAULT_REPO, DEFAULT_BASE_URL } = require('../src/coinSite');
const { createXPoster } = require('../src/xPost');

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const MASTER = 'FreshMaster111111111111111111111111111';
const SUB = 'FreshSub1111111111111111111111111111111';
const SECRET = 'SUPERSECRETVALUE123456';

function gates(extra = {}) {
  return {
    isSimulation: () => false,
    walletAddresses: () => ({ master: MASTER, subs: [SUB] }),
    readBalances: async () => ({ master: { address: MASTER, sol: 10 }, subs: [{ address: SUB, sol: 10 }] }),
    assessReadiness: async () => ({ ready: true, blockers: [] }),
    tryLaunchLock: () => ({ ok: true, release() {} }),
    launchBundle: async (args) => ({
      success: true,
      simulation: false,
      mint: args.mintKeypair ? args.mintKeypair.publicKey.toBase58() : 'LiveMint111',
      devBuy: { sol: args.devSolBuy, tokens: 10 },
      subWallets: []
    }),
    ...extra
  };
}

function liveSpec(extra = {}) {
  return {
    ...buildOriginalMetadata({ theme: 'cat' }),
    devBuySol: 0.05,
    subWalletBuys: [],
    launchMode: 'jito',
    maxDevSol: 2,
    maxSubSol: 2,
    maxTotalSol: 5,
    autoPostX: false,
    autoCreateWebsite: false,
    requireWebsite: false,
    maxXPostsPerDay: 4,
    defaultSocials: { twitter: '', telegram: '', website: '' },
    ...extra
  };
}

describe('live metadata upload', () => {
  test('a live launch uploads an https URI and keeps socials only when they are set', async () => {
    const uploads = [];
    const result = await executeLiveLaunch(liveSpec({
      defaultSocials: { twitter: 'https://x.com/owner', telegram: '', website: 'https://example.com/cat' }
    }), gates({
      uploadMetadata: async (payload) => {
        uploads.push(payload);
        return { metadataUri: 'https://ipfs.io/ipfs/bafytest' };
      }
    }));
    assert.equal(result.launched, true);
    assert.equal(result.metadataUri, 'https://ipfs.io/ipfs/bafytest');
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].twitter, 'https://x.com/owner');
    assert.equal(uploads[0].website, 'https://example.com/cat');
    assert.equal(uploads[0].telegram, undefined);
    assert.equal(Object.values(uploads[0]).join(' ').includes('_sim'), false);
    assert.ok(uploads[0].fileBuffer.length > 0);
  });

  test('invalid social URLs are rejected and a vamp does not copy the source coin', () => {
    assert.throws(() => normalizeConfig({ defaultXUrl: 'https://evil.example/x', subWalletCount: 0 }), /Default X URL/);
    assert.throws(() => normalizeConfig({ defaultTelegramUrl: '@cat_sim', subWalletCount: 0 }), /Default Telegram URL/);
    assert.throws(() => normalizeConfig({ defaultWebsiteUrl: 'http://example.com', subWalletCount: 0 }), /Default Website URL/);
    assert.equal(normalizeConfig({ defaultXUrl: '', subWalletCount: 0 }).defaultXUrl, '');
    assert.equal(normalizeConfig({ defaultXUrl: 'https://twitter.com/owner', subWalletCount: 0 }).defaultXUrl, 'https://twitter.com/owner');
    const vamp = buildVampMetadata({
      name: 'Source',
      symbol: 'SRC',
      description: 'source lore',
      twitter: 'https://x.com/sourcecoin',
      telegram: 'https://t.me/sourcecoin',
      website: 'https://source.example',
      imageUrl: 'https://cdn.example/src.png'
    });
    assert.equal(vamp.twitter, undefined);
    assert.equal(vamp.telegram, undefined);
    assert.equal(vamp.website, undefined);
    const attached = resolveAttachedSocials({
      source: 'vamp',
      twitter: 'https://x.com/sourcecoin',
      telegram: 'https://t.me/sourcecoin',
      website: 'https://source.example',
      conceptSocials: {
        twitter: 'https://x.com/sourcecoin',
        telegram: 'https://t.me/sourcecoin',
        website: 'https://source.example'
      },
      defaultSocials: { twitter: 'https://x.com/owner', telegram: '', website: '' }
    });
    assert.equal(attached.twitter, 'https://x.com/owner');
    assert.equal(attached.telegram, '');
    assert.equal(attached.website, '');
  });

  test('a vamp live launch uploads the source image and the owner X URL only', async () => {
    const fetched = [];
    const uploads = [];
    const result = await executeLiveLaunch({
      ...liveSpec(),
      source: 'vamp',
      name: 'Good',
      symbol: 'GOOD',
      description: 'Clean chart and a new ticker.',
      twitter: 'https://x.com/sourcecoin',
      telegram: 'https://t.me/sourcecoin',
      website: 'https://source.example/coin',
      image: { kind: 'https', url: 'https://cdn.example/logo.png' },
      defaultSocials: { twitter: 'https://x.com/owner', telegram: '', website: '' }
    }, gates({
      fetchImage: async (url) => {
        fetched.push(url);
        return { buffer: PNG, fileName: 'logo.png' };
      },
      uploadMetadata: async (payload) => {
        uploads.push(payload);
        return { metadataUri: 'https://ipfs.io/ipfs/vampmeta' };
      }
    }));
    assert.equal(result.launched, true);
    assert.deepEqual(fetched, ['https://cdn.example/logo.png']);
    assert.equal(uploads[0].twitter, 'https://x.com/owner');
    assert.equal(uploads[0].telegram, undefined);
    assert.equal(uploads[0].website, undefined);
    assert.equal(uploads[0].fileName, 'logo.png');
    assert.equal(JSON.stringify(uploads[0]).includes('sourcecoin'), false);
    assert.equal(JSON.stringify(uploads[0]).includes('_sim'), false);
  });

  test('metadata upload failure or a bad image refuses the launch and does not fire it', async () => {
    let launched = 0;
    const failed = await executeLiveLaunch(liveSpec(), gates({
      uploadMetadata: async () => { throw new Error('ipfs down'); },
      launchBundle: async () => { launched += 1; throw new Error('should not launch'); }
    }));
    assert.equal(failed.launched, false);
    assert.equal(failed.fatal, false);
    assert.match(failed.reason, /metadata upload failed/);
    assert.equal(launched, 0);

    const empty = await executeLiveLaunch(liveSpec(), gates({
      uploadMetadata: async () => ({ metadataUri: '' }),
      launchBundle: async () => { launched += 1; throw new Error('should not launch'); }
    }));
    assert.equal(empty.launched, false);
    assert.match(empty.reason, /no https URI/);
    assert.equal(launched, 0);

    const huge = Buffer.alloc(2 * 1024 * 1024 + 1, 1);
    huge[0] = 0x89; huge[1] = 0x50; huge[2] = 0x4e; huge[3] = 0x47;
    assert.equal(checkImageBuffer(huge, 'logo.png').ok, false);
    assert.match(checkImageBuffer(huge, 'logo.png').reason, /2MB/);
    assert.equal(checkImageBuffer(Buffer.from('not-an-image'), 'logo.png').ok, false);
  });

  test('a concept X URL overrides the default and an invalid one does not', () => {
    const overridden = resolveAttachedSocials({
      source: 'meta',
      defaultSocials: { twitter: 'https://x.com/owner', telegram: 'https://t.me/owner', website: '' },
      conceptSocials: { twitter: 'https://x.com/concept', telegram: 'not a url', website: '' }
    });
    assert.equal(overridden.twitter, 'https://x.com/concept');
    assert.equal(overridden.telegram, 'https://t.me/owner');
  });
});

describe('X post and coin website', () => {
  test('the live post stays within 280 characters, names the CA, and is not a sim draft', () => {
    const mint = Keypair.generate().publicKey.toBase58();
    const draft = buildLiveXPost({
      name: 'Cat',
      symbol: 'CAT',
      description: 'Original cat coin for the cat theme.',
      mint,
      website: 'https://rayledrum.github.io/coins/' + mint + '/'
    });
    assert.ok(draft.chars <= 280);
    assert.equal(draft.chars, draft.text.length);
    assert.equal(draft.text.includes(mint), true);
    assert.match(draft.text, /https:\/\/pump\.fun\/coin\//);
    assert.equal(/\bSIM\b/.test(draft.text), false);
    assert.equal(draft.text.includes('_sim'), false);
  });

  test('simulation does not upload metadata or post, and a failed post does not block the launch', async () => {
    let posts = 0;
    let uploads = 0;
    const sim = await executeSimLaunch(liveSpec({ autoPostX: true }), {
      isSimulation: () => true,
      postTweet: async () => { posts += 1; throw new Error('should not post'); },
      uploadMetadata: async () => { uploads += 1; throw new Error('should not upload'); },
      launchBundle: async (args) => {
        assert.equal(args.tokenMetadataUri, '');
        return {
          success: true,
          simulation: true,
          mint: 'SimMint111',
          devBuy: { sol: 0.05, tokens: 10 },
          subWallets: []
        };
      }
    });
    assert.equal(sim.launched, true);
    assert.equal(sim.simulation, true);
    assert.equal(posts, 0);
    assert.equal(uploads, 0);

    const logs = [];
    const live = await executeLiveLaunch(liveSpec({ autoPostX: true, maxXPostsPerDay: 4 }), gates({
      log: (line) => logs.push(line),
      redact: (line) => String(line).split(SECRET).join('[redacted]'),
      xKeysSet: () => true,
      postsToday: () => 0,
      uploadMetadata: async () => ({ metadataUri: 'https://ipfs.io/ipfs/ok' }),
      postTweet: async () => { throw new Error(`down ${SECRET}`); }
    }));
    assert.equal(live.launched, true);
    assert.equal(live.xPost.status, 'failed');
    assert.equal(logs.join('\n').includes(SECRET), false);
  });

  test('one post per mint, a daily cap, and no post when X keys are missing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x-post-'));
    const posts = [];
    let sim = false;
    const sharedGates = {
      walletAddresses: () => ({ master: MASTER, subs: [SUB] }),
      readBalances: async () => ({ master: { address: MASTER, sol: 10 }, subs: [{ address: SUB, sol: 10 }] }),
      assessReadiness: async () => ({ ready: true, blockers: [] })
    };
    const bot = createAutoLauncher({
      isSimulation: () => sim,
      now: () => Date.parse('2026-06-01T12:00:00Z'),
      stateFile: path.join(dir, 'auto-launch.json'),
      metaBriefFile: path.join(dir, 'meta-brief.json'),
      ...sharedGates,
      xKeysSet: () => true,
      postTweet: async (body) => {
        posts.push(body);
        return { id: String(posts.length), url: `https://x.com/i/web/status/${posts.length}` };
      },
      postsToday: () => bot.xPostsToday(),
      loadMeta: async () => ({ windows: { '1h': [{ theme: 'cat', momentum: 8, count: 2 }] } }),
      launchLive: (spec) => executeLiveLaunch(spec, gates({
        isSimulation: () => sim,
        xKeysSet: () => true,
        postsToday: () => bot.xPostsToday(),
        uploadMetadata: async () => ({ metadataUri: 'https://ipfs.io/ipfs/posted' }),
        postTweet: async (body) => {
          posts.push(body);
          assert.ok(body.text.length <= 280);
          assert.equal(body.text.includes('_sim'), false);
          return { id: String(posts.length), url: `https://x.com/i/web/status/${posts.length}` };
        }
      }))
    });
    bot.updateConfig({
      source: 'meta',
      minMetaScore: 3,
      cooldownMinutes: 1,
      maxLaunchesPerDay: 4,
      maxXPostsPerDay: 1,
      subWalletCount: 0,
      autoPostX: true,
      defaultXUrl: 'https://x.com/owner'
    });
    bot.setLiveArmed(true, { confirm: true });
    const first = await bot.runOnce({ manual: true });
    assert.equal(first.launched, true);
    assert.match(first.reason, /https:\/\/x\.com\/i\/web\/status\/1/);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].text.includes(first.mint), true);
    assert.ok(posts[0].text.length <= 280);
    const again = await bot.postToX(first.mint);
    assert.equal(again.deduped, true);
    assert.equal(again.tweetUrl, 'https://x.com/i/web/status/1');
    assert.equal(posts.length, 1);
    const capped = await executeLiveLaunch(liveSpec({ autoPostX: true, maxXPostsPerDay: 1 }), gates({
      xKeysSet: () => true,
      postsToday: () => 1,
      uploadMetadata: async () => ({ metadataUri: 'https://ipfs.io/ipfs/capped' }),
      postTweet: async () => { throw new Error('daily cap should not post'); }
    }));
    assert.equal(capped.launched, true);
    assert.equal(capped.xPost.status, 'skipped');
    assert.match(capped.xPost.reason, /daily max 1/);

    bot.setNow && bot.updateConfig({ minMetaScore: 1 });
    const secondClock = Date.parse('2026-06-01T13:00:00Z');
    const later = createAutoLauncher({
      isSimulation: () => false,
      now: () => secondClock,
      stateFile: path.join(dir, 'auto-launch.json'),
      metaBriefFile: path.join(dir, 'meta-brief.json'),
      ...sharedGates,
      xKeysSet: () => false,
      loadMeta: async () => ({ windows: { '1h': [{ theme: 'dog', momentum: 9, count: 2 }] } }),
      launchLive: (spec) => executeLiveLaunch(spec, gates({
        xKeysSet: () => false,
        postsToday: () => 1,
        uploadMetadata: async () => ({ metadataUri: 'https://ipfs.io/ipfs/next' }),
        postTweet: async () => { throw new Error('keys missing should not post'); }
      }))
    });
    later.updateConfig({ source: 'meta', minMetaScore: 1, cooldownMinutes: 1, subWalletCount: 0, autoPostX: true });
    later.setLiveArmed(true, { confirm: true });
    const skipped = await later.runOnce({ manual: true, bypassCooldown: true });
    assert.equal(skipped.launched, true);
    assert.match(skipped.reason, /X keys not set/);
    sim = true;
    const simBot = createAutoLauncher({
      isSimulation: () => true,
      now: () => secondClock,
      stateFile: path.join(dir, 'sim.json'),
      metaBriefFile: path.join(dir, 'sim-brief.json'),
      postTweet: async () => { throw new Error('sim posted'); },
      publishCoinSite: async () => { throw new Error('sim committed'); },
      loadMeta: async () => ({ windows: { '1h': [{ theme: 'owl', momentum: 9, count: 2 }] } }),
      launchSim: async (spec) => ({
        success: true,
        simulation: true,
        launched: true,
        mint: Keypair.generate().publicKey.toBase58(),
        symbol: spec.symbol,
        name: spec.name,
        source: spec.source
      })
    });
    simBot.updateConfig({ source: 'meta', minMetaScore: 1, cooldownMinutes: 1, subWalletCount: 0, autoPostX: true, autoCreateWebsite: true });
    const preview = await simBot.runOnce({ manual: true });
    assert.equal(preview.launched, true);
    assert.equal(preview.reason.includes('X post'), false);
  });

  test('the website is committed before metadata and its URL is the website field', async () => {
    const order = [];
    let planned = '';
    const result = await executeLiveLaunch(liveSpec({
      autoCreateWebsite: true,
      defaultSocials: { twitter: 'https://x.com/owner', telegram: '', website: 'https://example.com/fallback' }
    }), gates({
      publishCoinSite: async (input) => {
        order.push('site');
        planned = input.mint;
        assert.equal(input.twitter, 'https://x.com/owner');
        return { url: `https://rayledrum.github.io/coins/${input.mint}/` };
      },
      uploadMetadata: async (payload) => {
        order.push('meta');
        assert.equal(payload.website, `https://rayledrum.github.io/coins/${planned}/`);
        assert.equal(payload.twitter, 'https://x.com/owner');
        return { metadataUri: 'https://ipfs.io/ipfs/withsite' };
      },
      launchBundle: async (args) => {
        order.push('launch');
        assert.equal(args.tokenMetadataUri, 'https://ipfs.io/ipfs/withsite');
        assert.equal(args.mintKeypair.publicKey.toBase58(), planned);
        return {
          success: true,
          simulation: false,
          mint: planned,
          devBuy: { sol: args.devSolBuy, tokens: 10 },
          subWallets: []
        };
      }
    }));
    assert.deepEqual(order, ['site', 'meta', 'launch']);
    assert.equal(result.launched, true);
    assert.equal(result.attachedSocials.website, `https://rayledrum.github.io/coins/${planned}/`);
  });

  test('a website failure still launches unless require website is on', async () => {
    let launches = 0;
    const soft = await executeLiveLaunch(liveSpec({ autoCreateWebsite: true, requireWebsite: false }), gates({
      publishCoinSite: async () => { throw new Error(`pages down ${SECRET}`); },
      uploadMetadata: async (payload) => {
        assert.equal(payload.website, undefined);
        return { metadataUri: 'https://ipfs.io/ipfs/nosite' };
      },
      launchBundle: async (args) => {
        launches += 1;
        return { success: true, simulation: false, mint: 'LiveMint111', devBuy: { sol: 0.05, tokens: 1 }, subWallets: [] };
      },
      redact: (line) => String(line).split(SECRET).join('[redacted]'),
      log: (line) => { assert.equal(String(line).includes(SECRET), false); }
    }));
    assert.equal(soft.launched, true);
    assert.equal(soft.fatal, false);
    assert.match(soft.siteNote, /website omitted/);
    assert.equal(launches, 1);
    assert.equal(soft.attachedSocials.website, null);

    const hard = await executeLiveLaunch(liveSpec({ autoCreateWebsite: true, requireWebsite: true }), gates({
      publishCoinSite: async () => { throw new Error('pages down'); },
      uploadMetadata: async () => { throw new Error('should not upload'); },
      launchBundle: async () => { throw new Error('should not launch'); }
    }));
    assert.equal(hard.launched, false);
    assert.equal(hard.fatal, false);
    assert.match(hard.reason, /coin website was not published/);
  });

  test('GitHub Pages commits the page and X skips a failed image without leaking secrets', async () => {
    assert.equal(DEFAULT_REPO, 'rayledrum/coins');
    assert.equal(DEFAULT_BASE_URL, 'https://rayledrum.github.io/coins');
    const token = `ghp_${SECRET}`;
    const logs = [];
    const files = [];
    const hits = [];
    const pages = createGitHubPages({
      token,
      repo: 'rayledrum/coins',
      isLive: () => true,
      log: (line) => logs.push(line),
      fetch: async (url, opts) => {
        const target = String(url);
        hits.push(target);
        if (opts.method === 'PUT') {
          const body = JSON.parse(opts.body);
          files.push({ url: target, body });
          assert.equal(opts.headers.Authorization.includes(token), true);
          return { status: 201, json: async () => ({ content: { path: target } }) };
        }
        if (target.endsWith('/pages')) return { status: 200, json: async () => ({ html_url: 'https://rayledrum.github.io/coins/' }) };
        if (target.includes('/contents/')) return { status: 404, json: async () => ({}) };
        if (target.endsWith('/rayledrum/coins')) return { status: 200, json: async () => ({ full_name: 'rayledrum/coins' }) };
        throw new Error(`unexpected ${target} ${token}`);
      }
    });
    const mint = Keypair.generate().publicKey.toBase58();
    const published = await pages.publish({
      name: 'Cat',
      symbol: 'CAT',
      description: 'Original cat coin.',
      mint,
      twitter: 'https://x.com/owner',
      image: { buffer: PNG, fileName: 'logo.png', mime: 'image/png' }
    });
    assert.equal(published.url, `https://rayledrum.github.io/coins/${mint}/`);
    assert.equal(published.committed, true);
    assert.ok(hits.length > 0);
    assert.equal(hits.every(url => url.startsWith('https://api.github.com/')), true);
    assert.equal(hits.some(url => url.includes('github.io') || url.includes('/pages/builds')), false);
    const htmlPut = files.find(file => file.url.endsWith('/index.html'));
    const html = Buffer.from(htmlPut.body.content, 'base64').toString('utf8');
    assert.match(html, /PUMP\.FUN MEMECOIN/);
    assert.match(html, new RegExp(mint));
    assert.match(html, /https:\/\/pump\.fun\/coin\//);
    assert.match(html, /https:\/\/x\.com\/owner/);
    assert.match(html, /not a promise of a team, a roadmap, or utility/);
    assert.equal(/our team|the roadmap|real utility/i.test(html), false);
    assert.equal(logs.join('\n').includes(token), false);
    const status = await pages.status();
    assert.equal(status.repoFound, true);
    assert.equal(status.pagesEnabled, true);
    assert.equal(status.tokenOk, true);
    assert.equal(JSON.stringify(status).includes(token), false);

    const broken = createGitHubPages({
      token,
      repo: 'rayledrum/coins',
      isLive: () => true,
      log: (line) => logs.push(line),
      fetch: async () => { throw new Error(`network ${token}`); }
    });
    const report = await broken.status();
    assert.equal(report.note.includes(token), false);
    assert.match(report.note, /redacted/);

    const quiet = [];
    const poster = createXPoster({
      keys: {
        ok: true,
        apiKey: SECRET,
        apiSecret: `${SECRET}s`,
        accessToken: `${SECRET}t`,
        accessSecret: `${SECRET}a`,
        secrets: [SECRET, `${SECRET}s`, `${SECRET}t`, `${SECRET}a`]
      },
      log: (line) => quiet.push(line),
      fetch: async (url) => {
        if (String(url).includes('media')) return { ok: false, status: 500, json: async () => ({}) };
        return { ok: true, status: 201, statusCode: 201, json: async () => ({ data: { id: '77' } }) };
      }
    });
    const tweet = await poster.postTweet({
      text: buildLiveXPost({ name: 'Cat', symbol: 'CAT', description: 'Original.', mint, website: published.url }).text,
      image: { buffer: PNG, fileName: 'logo.png', mime: 'image/png' }
    });
    assert.equal(tweet.url, 'https://x.com/i/web/status/77');
    assert.equal(tweet.media, false);
    assert.ok(tweet.text.length <= 280);
    assert.equal(tweet.text.includes(mint), true);
    assert.equal(quiet.join('\n').includes(SECRET), false);

    const simSite = createCoinSite({ provider: pages });
    const preview = renderCoinPage({ name: 'Cat', symbol: 'CAT', description: 'Original.', mint, preview: true });
    simSite.rememberSim(preview.slug, preview.html);
    assert.match(simSite.readSim(mint), /PUMP\.FUN MEMECOIN/);
    let fetched = 0;
    const blocked = createGitHubPages({
      token,
      repo: 'rayledrum/coins',
      isLive: () => false,
      fetch: async () => { fetched += 1; throw new Error('should not call GitHub'); }
    });
    await assert.rejects(() => blocked.publish({ mint, name: 'Cat', symbol: 'CAT' }), /SIM does not publish/);
    assert.equal(fetched, 0);
  });

  test('the panel exposes the social fields and the X and website toggles', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
    for (const id of ['autoLaunchDefaultX', 'autoLaunchDefaultTelegram', 'autoLaunchDefaultWebsite', 'autoLaunchAutoPostX', 'autoLaunchMaxXPosts', 'autoLaunchAutoSite', 'autoLaunchRequireSite', 'autoLaunchSiteSetup']) {
      assert.match(html, new RegExp(`id="${id}"`));
    }
    assert.match(html, /Default X URL/);
    assert.match(html, /Default Telegram URL/);
    assert.match(html, /Default Website URL/);
    assert.match(html, /Auto-post to X on live launch/);
    assert.match(html, /Auto-create coin website/);
    assert.match(html, /Require website/);
    assert.match(app, /defaultXUrl: autoLaunchField\('autoLaunchDefaultX'\)/);
    assert.match(app, /autoPostX: autoLaunchChecked\('autoLaunchAutoPostX'\)/);
    assert.match(app, /Live socials:/);
    assert.match(app, /Post now/);
    assert.match(app, /Retry post/);
    assert.match(app, /SIM preview/);
  });
});
