const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  METADATA_IMAGE_MAX_BYTES,
  providerOrder,
  validateMetadataImage,
  uploadLiveMetadata
} = require('../src/metadataUpload');
const { createGitHubPages, createCoinSite } = require('../src/coinSite');
const { buildTokenMetadata } = require('../src/metadataUpload');
const { publicLaunchRow } = require('../src/socialsPreview');
const { buildOriginalMetadata, executeLiveLaunch, createAutoLauncher } = require('../src/autoLauncher');

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const JWT = 'pinata-jwt-SUPERSECRETVALUE123456';
const GH = 'ghp_SUPERSECRETVALUE123456';
const LOGO_SHA = 'a'.repeat(40);
const PAGE_SHA = 'b'.repeat(40);
const META_SHA = 'c'.repeat(40);
const BLOB_SHA = 'd'.repeat(40);
const MASTER = 'FreshMaster111111111111111111111111111';
const SUB = 'FreshSub1111111111111111111111111111111';

function githubFetch(writes, shas = [LOGO_SHA, META_SHA]) {
  let n = 0;
  return async (url, opts = {}) => {
    const target = String(url);
    if (target.includes('pump.fun') || target.includes('pumpportal')) {
      throw new Error(`retired upload was called ${target}`);
    }
    if (opts.method === 'PUT') {
      const sha = shas[n] || META_SHA;
      n += 1;
      writes.push({ url: target, body: JSON.parse(opts.body), sha });
      return {
        status: 201,
        json: async () => ({ content: { sha: BLOB_SHA }, commit: { sha } })
      };
    }
    return { status: 404, json: async () => ({}) };
  };
}

function fields(extra = {}) {
  return {
    name: 'Cat',
    symbol: 'CAT',
    description: 'Original cat coin.',
    twitter: 'https://x.com/owner',
    fileBuffer: PNG,
    fileName: 'logo.png',
    ...extra
  };
}

describe('metadata provider chain', () => {
  test('provider order ignores the retired pump route and defaults to pinata then github', () => {
    assert.deepEqual(providerOrder({ METADATA_PROVIDERS: 'pump, pinata, github' }), ['pinata', 'github']);
    assert.deepEqual(providerOrder({ METADATA_PROVIDERS: 'github' }), ['github']);
    assert.deepEqual(providerOrder({}), ['pinata', 'github']);
    const pump = fs.readFileSync(path.join(__dirname, '..', 'src', 'pumpfun.js'), 'utf8');
    assert.equal(pump.includes('pump.fun/api/ipfs'), false);
    assert.match(pump, /uploadLiveMetadata/);
    const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
    assert.equal(server.split('pumpfun.uploadMetadata').length - 1, 2);
  });

  test('image type and the 15MB ceiling are checked before any provider is called', async () => {
    let calls = 0;
    const fetch = async () => { calls += 1; throw new Error('should not upload'); };
    const huge = Buffer.alloc(METADATA_IMAGE_MAX_BYTES + 1);
    huge[0] = 0x89; huge[1] = 0x50; huge[2] = 0x4e; huge[3] = 0x47;
    await assert.rejects(
      () => uploadLiveMetadata(fields({ fileBuffer: huge }), { simulation: false, env: {}, fetch }),
      /15MB/
    );
    const gif = Buffer.from('GIF89a0123456789');
    const webp = Buffer.alloc(12);
    webp.write('RIFF', 0);
    webp.write('WEBP', 8);
    const jpeg = Buffer.alloc(12);
    jpeg[0] = 0xff; jpeg[1] = 0xd8; jpeg[2] = 0xff;
    assert.equal(validateMetadataImage(gif).fileName, 'logo.gif');
    assert.equal(validateMetadataImage(webp).fileName, 'logo.webp');
    assert.equal(validateMetadataImage(jpeg).fileName, 'logo.jpg');
    assert.equal(validateMetadataImage(PNG).fileName, 'logo.png');
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect fill="#112233"/></svg>');
    const raster = validateMetadataImage(svg);
    assert.equal(raster.converted, true);
    assert.equal(raster.fileName, 'logo.png');
    assert.equal(raster.buffer[0], 0x89);
    await assert.rejects(
      () => uploadLiveMetadata(fields({ fileBuffer: Buffer.from('<svg><script></script></svg>') }), { simulation: false, env: {}, fetch }),
      /type check/
    );
    await assert.rejects(
      () => uploadLiveMetadata(fields({ fileBuffer: Buffer.from('not-an-image-file!!') }), { simulation: false, env: {}, fetch }),
      /png, jpg, gif, or webp/
    );
    assert.equal(calls, 0);
  });

  test('a pinata failure falls through to github and a pinata success is not followed by github', async () => {
    const writes = [];
    const logs = [];
    const seen = [];
    const failed = await uploadLiveMetadata(fields(), {
      simulation: false,
      env: { METADATA_PROVIDERS: 'pinata,github', PINATA_JWT: JWT, PINATA_GATEWAY: 'https://ipfs.io/' },
      log: (line) => logs.push(line),
      fetch: async (url) => {
        seen.push(String(url));
        return { ok: false, status: 500, text: async () => `no ${JWT}` };
      },
      storage: {
        tokenSet: () => true,
        repo: () => 'rayledrum/coins',
        writeFile: async (filePath, bytes) => {
          writes.push({ filePath, bytes });
          return { sha: writes.length === 1 ? LOGO_SHA : META_SHA };
        }
      }
    });
    assert.equal(failed.provider, 'github');
    assert.equal(seen.length, 1);
    assert.match(seen[0], /pinFileToIPFS/);
    assert.match(failed.metadataUri, new RegExp(`^https://raw\\.githubusercontent\\.com/rayledrum/coins/${META_SHA}/[1-9A-HJ-NP-Za-km-z]+/metadata\\.json$`));
    assert.doesNotMatch(failed.metadataUri, new RegExp(BLOB_SHA));
    const doc = failed.metadata;
    assert.equal(doc.name, 'Cat');
    assert.equal(doc.symbol, 'CAT');
    assert.equal(doc.description, 'Original cat coin.');
    assert.equal(doc.showName, true);
    assert.equal(doc.createdOn, 'https://pump.fun');
    assert.equal(doc.twitter, 'https://x.com/owner');
    assert.equal(doc.telegram, undefined);
    assert.equal(doc.website, undefined);
    assert.match(doc.image, new RegExp(`/${LOGO_SHA}/.+/logo\\.png$`));
    assert.equal(logs.join('\n').includes(JWT), false);
    assert.equal(JSON.stringify(failed).includes(JWT), false);

    let githubWrites = 0;
    const pinned = [];
    const ok = await uploadLiveMetadata(fields({ telegram: 'https://t.me/owner', website: 'https://example.com/cat' }), {
      simulation: false,
      env: { METADATA_PROVIDERS: 'pinata,github', PINATA_JWT: JWT, PINATA_GATEWAY: 'https://gateway.pinata.cloud' },
      fetch: async (url, opts) => {
        pinned.push({ url: String(url), body: opts.body, headers: opts.headers });
        if (String(url).includes('pinJSONToIPFS')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ IpfsHash: 'bafymetadataok' }) };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ IpfsHash: 'bafyimageok12' }) };
      },
      storage: {
        tokenSet: () => true,
        repo: () => 'rayledrum/coins',
        writeFile: async () => { githubWrites += 1; throw new Error('github should not run'); }
      }
    });
    assert.equal(ok.provider, 'pinata');
    assert.equal(ok.metadataUri, 'https://gateway.pinata.cloud/ipfs/bafymetadataok');
    assert.equal(githubWrites, 0);
    assert.equal(pinned[0].headers.Authorization, `Bearer ${JWT}`);
    const json = JSON.parse(pinned[1].body);
    assert.equal(json.pinataContent.image, 'https://gateway.pinata.cloud/ipfs/bafyimageok12');
    assert.equal(json.pinataContent.showName, true);
    assert.equal(json.pinataContent.createdOn, 'https://pump.fun');
    assert.equal(json.pinataContent.telegram, 'https://t.me/owner');
    assert.equal(json.pinataContent.website, 'https://example.com/cat');
    assert.match(pinned[0].url, /pinFileToIPFS$/);
    assert.match(pinned[1].url, /pinJSONToIPFS$/);
  });

  test('the github raw url is pinned to the commit SHA and the coin-site commit is reused', async () => {
    const writes = [];
    const logs = [];
    const fetch = githubFetch(writes);
    const pages = createGitHubPages({
      token: GH,
      repo: 'rayledrum/coins',
      isLive: () => true,
      fetch,
      log: (line) => logs.push(line)
    });
    const site = createCoinSite({ provider: pages });
    const uploaded = await uploadLiveMetadata(fields({ slug: 'Cats111111111111' }), {
      simulation: false,
      env: { METADATA_PROVIDERS: 'github', COIN_SITE_GITHUB_TOKEN: GH },
      storage: site,
      log: (line) => logs.push(line)
    });
    assert.equal(writes.length, 2);
    assert.match(writes[0].url, /\/contents\/Cats111111111111\/logo\.png$/);
    assert.match(writes[1].url, /\/contents\/Cats111111111111\/metadata\.json$/);
    const stored = JSON.parse(Buffer.from(writes[1].body.content, 'base64').toString('utf8'));
    assert.equal(stored.image, `https://raw.githubusercontent.com/rayledrum/coins/${LOGO_SHA}/Cats111111111111/logo.png`);
    assert.equal(stored.showName, true);
    assert.equal(stored.createdOn, 'https://pump.fun');
    assert.equal(uploaded.metadataUri, `https://raw.githubusercontent.com/rayledrum/coins/${META_SHA}/Cats111111111111/metadata.json`);
    assert.equal(uploaded.metadataUri.includes(BLOB_SHA), false);
    assert.equal(stored.image.includes(BLOB_SHA), false);
    assert.equal(logs.join('\n').includes(GH), false);

    const minted = 'Cats111111111111111111111111111111';
    const foldedWrites = [];
    let fold = 0;
    const foldShas = [LOGO_SHA, PAGE_SHA, META_SHA];
    const folder = createGitHubPages({
      token: GH,
      repo: 'rayledrum/coins',
      isLive: () => true,
      fetch: async (url, opts = {}) => {
        if (opts.method === 'PUT') {
          const sha = foldShas[fold] || META_SHA;
          fold += 1;
          foldedWrites.push({ url: String(url), body: JSON.parse(opts.body), sha });
          return { status: 201, json: async () => ({ content: { sha: BLOB_SHA }, commit: { sha } }) };
        }
        return { status: 404, json: async () => ({}) };
      }
    });
    const published = await folder.publish({
      name: 'Cat',
      symbol: 'CAT',
      description: 'Original cat coin.',
      mint: minted,
      twitter: 'https://x.com/owner',
      image: { buffer: PNG, fileName: 'logo.png', mime: 'image/png' },
      buildMetadata: (imageUrl, pageUrl) => buildTokenMetadata({
        name: 'Cat',
        symbol: 'CAT',
        description: 'Original cat coin.',
        image: imageUrl,
        twitter: 'https://x.com/owner',
        website: pageUrl
      })
    });
    assert.equal(foldedWrites.length, 3);
    assert.equal(published.metadataUri, `https://raw.githubusercontent.com/rayledrum/coins/${META_SHA}/${minted}/metadata.json`);
    const folded = JSON.parse(Buffer.from(foldedWrites[2].body.content, 'base64').toString('utf8'));
    assert.equal(folded.image, `https://raw.githubusercontent.com/rayledrum/coins/${LOGO_SHA}/${minted}/logo.png`);
    assert.equal(folded.website, `https://rayledrum.github.io/coins/${minted}/`);
    assert.equal(folded.showName, true);
    let reusedWrites = 0;
    const reused = await uploadLiveMetadata(fields({
      committedMetadata: { metadataUri: published.metadataUri, sha: published.metadataSha }
    }), {
      simulation: false,
      env: { METADATA_PROVIDERS: 'pinata,github', PINATA_JWT: JWT },
      fetch: async () => ({ ok: false, status: 502, text: async () => `pinata down ${JWT}` }),
      storage: {
        tokenSet: () => true,
        repo: () => 'rayledrum/coins',
        writeFile: async () => { reusedWrites += 1; throw new Error(`should reuse ${GH}`); }
      }
    });
    assert.equal(reused.provider, 'github');
    assert.equal(reused.reused, true);
    assert.equal(reused.metadataUri, published.metadataUri);
    assert.equal(reusedWrites, 0);
  });

  test('every provider failing refuses the live launch and simulation does not call them', async () => {
    const logs = [];
    let launched = 0;
    const failed = await executeLiveLaunch({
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
      defaultSocials: { twitter: '', telegram: '', website: '' }
    }, {
      isSimulation: () => false,
      walletAddresses: () => ({ master: MASTER, subs: [SUB] }),
      readBalances: async () => ({ master: { address: MASTER, sol: 10 }, subs: [{ address: SUB, sol: 10 }] }),
      assessReadiness: async () => ({ ready: true, blockers: [] }),
      tryLaunchLock: () => ({ ok: true, release() {} }),
      log: (line) => logs.push(line),
      uploadMetadata: (body) => uploadLiveMetadata(body, {
        simulation: false,
        env: { METADATA_PROVIDERS: 'pinata,github', PINATA_JWT: JWT, COIN_SITE_GITHUB_TOKEN: GH },
        log: (line) => logs.push(line),
        fetch: async () => ({ ok: false, status: 400, text: async () => `bad ${JWT}` }),
        storage: {
          tokenSet: () => true,
          repo: () => 'rayledrum/coins',
          writeFile: async () => { throw new Error(`github down ${GH}`); }
        }
      }),
      launchBundle: async () => { launched += 1; throw new Error('should not launch'); }
    });
    assert.equal(failed.launched, false);
    assert.equal(failed.fatal, false);
    assert.match(failed.reason, /metadata upload failed/);
    assert.match(failed.reason, /pinata: HTTP 400/);
    assert.match(failed.reason, /github down/);
    assert.equal(launched, 0);
    assert.equal(logs.join('\n').includes(JWT), false);
    assert.equal(logs.join('\n').includes(GH), false);
    assert.equal(failed.reason.includes(JWT), false);
    assert.equal(failed.reason.includes(GH), false);

    await assert.rejects(
      () => uploadLiveMetadata(fields(), {
        simulation: false,
        env: { METADATA_PROVIDERS: 'pinata,github', PINATA_JWT: '', COIN_SITE_GITHUB_TOKEN: '' },
        fetch: async () => { throw new Error('should not be called'); }
      }),
      /PINATA_JWT is not set/
    );
  });

  test('simulation keeps the placeholder and the dashboard names the provider that worked', async () => {
    let calls = 0;
    const sim = await uploadLiveMetadata(fields(), {
      simulation: true,
      fetch: async () => { calls += 1; throw new Error('sim uploaded'); }
    });
    assert.equal(calls, 0);
    assert.equal(sim.simulated, true);
    assert.equal(sim.provider, 'sim');
    assert.match(sim.metadataUri, /^https:\/\/ipfs\.io\/ipfs\/sim-/);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-provider-'));
    const logs = [];
    const bot = createAutoLauncher({
      isSimulation: () => false,
      now: () => Date.parse('2026-06-01T12:00:00Z'),
      stateFile: path.join(dir, 'auto-launch.json'),
      metaBriefFile: path.join(dir, 'meta-brief.json'),
      walletAddresses: () => ({ master: MASTER, subs: [SUB] }),
      readBalances: async () => ({ master: { address: MASTER, sol: 10 }, subs: [{ address: SUB, sol: 10 }] }),
      assessReadiness: async () => ({ ready: true, blockers: [] }),
      loadMeta: async () => ({ windows: { '1h': [{ theme: 'cat', momentum: 8, count: 2 }] } }),
      launchLive: (spec) => executeLiveLaunch(spec, {
        isSimulation: () => false,
        walletAddresses: () => ({ master: MASTER, subs: [SUB] }),
        readBalances: async () => ({ master: { address: MASTER, sol: 10 }, subs: [{ address: SUB, sol: 10 }] }),
        assessReadiness: async () => ({ ready: true, blockers: [] }),
        tryLaunchLock: () => ({ ok: true, release() {} }),
        log: (line) => logs.push(line),
        uploadMetadata: async () => ({ metadataUri: 'https://ipfs.io/ipfs/pinned', provider: 'pinata' }),
        launchBundle: async (args) => ({
          success: true,
          simulation: false,
          mint: 'LiveMint111',
          devBuy: { sol: args.devSolBuy, tokens: 10 },
          subWallets: []
        })
      })
    });
    bot.updateConfig({ source: 'meta', minMetaScore: 1, cooldownMinutes: 1, subWalletCount: 0, autoPostX: false, autoCreateWebsite: false });
    bot.setLiveArmed(true, { confirm: true });
    const result = await bot.runOnce({ manual: true });
    assert.equal(result.launched, true);
    assert.match(result.reason, /metadata via pinata/);
    assert.match(logs.join('\n'), /metadata uploaded via pinata/);
    const row = bot.snapshot().launches[0];
    assert.equal(row.metadataProvider, 'pinata');
    assert.equal(row.metadataUri, 'https://ipfs.io/ipfs/pinned');
    const card = publicLaunchRow({ ...row, simulation: false });
    assert.equal(card.metadataProvider, 'pinata');
    const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
    assert.match(app, /Metadata: \$\{row\.metadataProvider\}/);
    assert.match(app, /Uploaded \$\{tokenSymbol\} via \$\{metaData\.provider\}/);
    const example = fs.readFileSync(path.join(__dirname, '..', '.env.example'), 'utf8');
    assert.match(example, /PINATA_JWT=/);
    assert.match(example, /PINATA_GATEWAY=/);
    assert.match(example, /METADATA_PROVIDERS=pinata,github/);
  });
});
