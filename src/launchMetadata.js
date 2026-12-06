const path = require('path');
const { ValidationError } = require('./validation');
const { MAX_IMAGE_BYTES, readConceptImage, fetchHttpsImage } = require('./safeImage');

const FIELD_KINDS = {
  defaultXUrl: 'twitter',
  defaultTelegramUrl: 'telegram',
  defaultWebsiteUrl: 'website'
};

const FIELD_LABELS = {
  defaultXUrl: 'Default X URL',
  defaultTelegramUrl: 'Default Telegram URL',
  defaultWebsiteUrl: 'Default Website URL'
};

function parseSocialUrl(kind, value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return { ok: true, url: '' };
  let url;
  try {
    url = new URL(raw);
  } catch (err) {
    return { ok: false, reason: 'must be a valid https URL' };
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    return { ok: false, reason: 'must be a valid https URL' };
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
  if (!host) return { ok: false, reason: 'must be a valid https URL' };
  if (kind === 'twitter') {
    const allowed = host === 'x.com' || host === 'twitter.com' || host === 'mobile.twitter.com' || host === 'mobile.x.com';
    if (!allowed) return { ok: false, reason: 'must be an https URL on x.com or twitter.com' };
  } else if (kind === 'telegram') {
    if (host !== 't.me') return { ok: false, reason: 'must be an https URL on t.me' };
  } else if (kind === 'website') {
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
      return { ok: false, reason: 'must be an https URL' };
    }
  } else {
    return { ok: false, reason: 'must be a valid https URL' };
  }
  return { ok: true, url: url.href };
}

function socialSetting(name, value) {
  const kind = FIELD_KINDS[name];
  const label = FIELD_LABELS[name] || name;
  const parsed = parseSocialUrl(kind, value);
  if (!parsed.ok) throw new ValidationError(`${label} ${parsed.reason}`);
  return parsed.url;
}

function optionalSocialUrl(kind, value) {
  const parsed = parseSocialUrl(kind, value);
  return parsed.ok ? parsed.url : '';
}

function resolveAttachedSocials(spec) {
  const defaults = spec && spec.defaultSocials ? spec.defaultSocials : {};
  const attached = {
    twitter: optionalSocialUrl('twitter', defaults.twitter),
    telegram: optionalSocialUrl('telegram', defaults.telegram),
    website: optionalSocialUrl('website', defaults.website)
  };
  // Selective vamps stay honest: the source coin's socials are never copied.
  // The owner's default X, Telegram, and website still apply.
  if (spec && spec.source !== 'vamp') {
    const over = spec.conceptSocials && typeof spec.conceptSocials === 'object' ? spec.conceptSocials : {};
    const twitter = optionalSocialUrl('twitter', over.twitter);
    const telegram = optionalSocialUrl('telegram', over.telegram);
    const website = optionalSocialUrl('website', over.website);
    if (twitter) attached.twitter = twitter;
    if (telegram) attached.telegram = telegram;
    if (website) attached.website = website;
  }
  if (spec && spec.omitWebsite === true) {
    attached.website = '';
  } else if (spec && spec.publishedWebsite) {
    const site = optionalSocialUrl('website', spec.publishedWebsite);
    if (site) attached.website = site;
  }
  return attached;
}

function isHttpsUri(value) {
  try {
    const url = new URL(String(value || '').trim());
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch (err) {
    return false;
  }
}

function magicKind(buffer) {
  if (!buffer || buffer.length < 12) return '';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
  if (buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP') return 'webp';
  if (buffer.slice(0, 6).toString('ascii') === 'GIF87a' || buffer.slice(0, 6).toString('ascii') === 'GIF89a') return 'gif';
  return '';
}

function checkImageBuffer(buffer, fileName) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { ok: false, reason: 'image is empty' };
  }
  if (buffer.length > MAX_IMAGE_BYTES) {
    return { ok: false, reason: 'image exceeds the 2MB limit' };
  }
  const ext = path.extname(String(fileName || '')).toLowerCase();
  if (ext === '.svg') {
    const text = buffer.toString('utf8');
    if (!/<svg[\s>]/i.test(text)) return { ok: false, reason: 'image type is not png, jpeg, webp, gif, or svg' };
    if (/<script|javascript:|on[a-z]+\s*=|<foreignObject/i.test(text)) {
      return { ok: false, reason: 'image failed the type check' };
    }
    return { ok: true, buffer, fileName: 'logo.svg', mime: 'image/svg+xml' };
  }
  const kind = magicKind(buffer);
  if (!kind) return { ok: false, reason: 'image type is not png, jpeg, webp, gif, or svg' };
  const names = { png: 'logo.png', jpeg: 'logo.jpg', webp: 'logo.webp', gif: 'logo.gif' };
  const mime = kind === 'jpeg' ? 'image/jpeg' : `image/${kind}`;
  return { ok: true, buffer, fileName: names[kind], mime };
}

function imageHttps(image) {
  const raw = typeof image === 'string' ? image : (image && image.url) || '';
  if (!isHttpsUri(raw)) return '';
  return String(raw).trim();
}

function dataUriOf(image) {
  if (!image) return '';
  if (typeof image === 'string' && image.startsWith('data:image/')) return image;
  if (typeof image === 'object' && typeof image.dataUri === 'string' && image.dataUri.startsWith('data:image/')) {
    return image.dataUri;
  }
  return '';
}

function decodeDataImage(raw) {
  const match = /^data:image\/([a-z0-9.+-]+)((?:;[a-z0-9.+-]+=[^;,]+)*)?(;base64)?,([\s\S]*)$/i.exec(String(raw || '').trim());
  if (!match) return null;
  const subtype = match[1].toLowerCase();
  const payload = match[4] || '';
  const base64 = Boolean(match[3]);
  let buffer;
  if (base64) {
    if (!/^[a-z0-9+/=\s]+$/i.test(payload)) return null;
    buffer = Buffer.from(payload.replace(/\s+/g, ''), 'base64');
  } else {
    try {
      buffer = Buffer.from(decodeURIComponent(payload), 'utf8');
    } catch (err) {
      return null;
    }
  }
  const ext = subtype === 'svg+xml' ? '.svg'
    : subtype === 'jpeg' || subtype === 'jpg' ? '.jpg'
      : subtype === 'png' ? '.png'
        : subtype === 'webp' ? '.webp'
          : subtype === 'gif' ? '.gif'
            : '';
  if (!ext) return null;
  return { buffer, fileName: `logo${ext}` };
}

async function resolveLaunchImage(spec, deps = {}) {
  const reasons = [];
  const fileName = spec && (spec.imageFileName || spec.imageFile);
  if (fileName) {
    const art = readConceptImage(fileName, deps.metaImagesDir ? { dir: deps.metaImagesDir } : {});
    if (!art) {
      reasons.push('concept image was not found or failed the size or type check');
    } else {
      const checked = checkImageBuffer(art.buffer, art.fileName);
      if (checked.ok) return { ...checked, source: 'concept' };
      reasons.push(checked.reason);
    }
  }
  const remote = imageHttps(spec && spec.image);
  if (remote) {
    try {
      const fetchImage = typeof deps.fetchImage === 'function' ? deps.fetchImage : fetchHttpsImage;
      const fetched = await fetchImage(remote);
      const checked = checkImageBuffer(fetched && fetched.buffer, (fetched && fetched.fileName) || 'logo.png');
      if (checked.ok) return { ...checked, source: spec && spec.source === 'vamp' ? 'vamp' : 'remote' };
      reasons.push(checked.reason || 'image failed the size or type check');
    } catch (err) {
      reasons.push(err && err.message ? err.message : 'image download failed');
    }
  }
  const decoded = decodeDataImage(dataUriOf(spec && spec.image));
  if (decoded) {
    const checked = checkImageBuffer(decoded.buffer, decoded.fileName);
    if (checked.ok) return { ...checked, source: 'generated' };
    reasons.push(checked.reason);
  }
  return {
    ok: false,
    reason: reasons.length ? reasons[reasons.length - 1] : 'no image available for the metadata upload'
  };
}

function metadataPayload(spec, image) {
  const socials = resolveAttachedSocials(spec);
  const payload = {
    name: spec && spec.name,
    symbol: spec && spec.symbol,
    description: (spec && spec.description) || '',
    fileBuffer: image.buffer,
    fileName: image.fileName
  };
  if (socials.twitter) payload.twitter = socials.twitter;
  if (socials.telegram) payload.telegram = socials.telegram;
  if (socials.website) payload.website = socials.website;
  return { socials, payload };
}

async function prepareLiveMetadata(spec, deps = {}) {
  const image = deps.preparedImage && deps.preparedImage.ok
    ? deps.preparedImage
    : await resolveLaunchImage(spec, deps);
  if (!image.ok) {
    return { ok: false, reason: `Live auto-launch refused: ${image.reason}` };
  }
  if (typeof deps.uploadMetadata !== 'function') {
    return { ok: false, reason: 'Live auto-launch refused: metadata upload is not configured' };
  }
  const { socials, payload } = metadataPayload(spec, image);
  if (spec && spec.committedMetadata && isHttpsUri(spec.committedMetadata.metadataUri)) {
    payload.committedMetadata = {
      metadataUri: String(spec.committedMetadata.metadataUri).trim(),
      sha: spec.committedMetadata.sha || null,
      provider: 'github'
    };
  }
  if (spec && spec.plannedMint) payload.slug = spec.plannedMint;
  let uploaded;
  try {
    uploaded = await deps.uploadMetadata(payload);
  } catch (err) {
    const message = err && err.message ? String(err.message) : 'metadata upload failed';
    return { ok: false, reason: `Live auto-launch refused: metadata upload failed (${message})` };
  }
  const uri = uploaded && (uploaded.metadataUri || uploaded.uri);
  if (!isHttpsUri(uri)) {
    return { ok: false, reason: 'Live auto-launch refused: metadata upload returned no https URI' };
  }
  const provider = uploaded && (uploaded.provider === 'pinata' || uploaded.provider === 'github')
    ? uploaded.provider
    : null;
  return {
    ok: true,
    metadataUri: String(uri).trim(),
    metadataProvider: provider,
    metadataReused: Boolean(uploaded && uploaded.reused),
    imageSource: image.source,
    attachedSocials: {
      twitter: socials.twitter || null,
      telegram: socials.telegram || null,
      website: socials.website || null
    },
    payload
  };
}

module.exports = {
  FIELD_LABELS,
  parseSocialUrl,
  socialSetting,
  optionalSocialUrl,
  resolveAttachedSocials,
  isHttpsUri,
  checkImageBuffer,
  resolveLaunchImage,
  prepareLiveMetadata
};
