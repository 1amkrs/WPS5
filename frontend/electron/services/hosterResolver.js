'use strict';

const { URL } = require('url');
const { BROWSER_USER_AGENT, fetchBufferWithFallback } = require('./networkHelper');

const HTML_ONLY_HOSTERS = [
  '1fichier.com',
  'rapidgator.net',
  'katfile.com',
  'nitroflare.com',
  'turbobit.net',
  'mega.nz',
  'megaup.net',
  'ddownload.com',
  'krakenfiles.com',
  'uploadhaven.com',
  'datanodes.to',
  'qiwi.gg',
  'vikingfile.com',
  'ranoz.gg',
  'send.cm',
  'fuckingfast.co',
  'rootz.so',
  'filecrypt.cc',
  'linkvertise.com',
];

const RESOLVABLE_HOSTERS = [
  'pixeldrain.com',
  'pixeldrain.net',
  'gofile.io',
  'mediafire.com',
  'buzzheavier.com',
  'bzzhr.co',
];

function getHostname(rawUrl) {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

function matchesDomain(hostname, domains) {
  return domains.some((d) => hostname === d || hostname.endsWith(`.${d}`));
}

function isKnownHtmlOnlyHoster(rawUrl) {
  const host = getHostname(rawUrl);
  return host ? matchesDomain(host, HTML_ONLY_HOSTERS) : false;
}

function isResolvableHoster(rawUrl) {
  const host = getHostname(rawUrl);
  return host ? matchesDomain(host, RESOLVABLE_HOSTERS) : false;
}

/**
 * Prioritize candidate URIs from Hydra JSON sources so zero-config downloads succeed first try:
 * 1. Resolvable single-file hosters (Pixeldrain/Buzzheavier/MediaFire/Gofile) or direct binary URLs
 * 2. Magnet / .torrent links (handled natively by built-in aria2c)
 * 3. Remaining HTTP/HTTPS links as fallback
 */
function prioritizeSourceUris(rawUris) {
  const seen = new Set();
  const unique = [];
  for (const u of Array.isArray(rawUris) ? rawUris : []) {
    const trimmed = String(u || '').trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
  }

  const scoreUri = (u) => {
    if (/^magnet:/i.test(u) || /\.torrent(?:$|\?)/i.test(u)) return 2;
    if (!/^https?:\/\//i.test(u)) return 9;
    if (isKnownHtmlOnlyHoster(u)) return 5;
    if (isResolvableHoster(u)) return 1;
    if (/\.(?:zip|rar|7z|tar|gz|iso|exe|msi|bin)(?:$|\?)/i.test(u)) return 0;
    return 3;
  };

  return unique.sort((a, b) => scoreUri(a) - scoreUri(b));
}

async function resolvePixeldrain(targetUrl) {
  const parsed = new URL(targetUrl);
  const m = parsed.pathname.match(/^\/u\/([A-Za-z0-9_-]+)/);
  if (!m) return null;
  const fileId = m[1];
  const origin = `${parsed.protocol}//${parsed.hostname}`;
  let fileName = null;
  try {
    const infoRes = await fetchBufferWithFallback(`${origin}/api/file/${fileId}/info`, { timeoutMs: 8000 });
    if (infoRes.ok) {
      const info = JSON.parse(infoRes.buffer.toString('utf8'));
      if (info?.success === false) return null;
      if (info?.name) fileName = String(info.name);
    }
  } catch {
    // ignore info failure and still try direct API URL
  }
  return {
    url: `${origin}/api/file/${fileId}?download`,
    fileName,
    headers: {},
  };
}

async function resolveGofile(targetUrl) {
  const parsed = new URL(targetUrl);
  const m = parsed.pathname.match(/^\/d\/([A-Za-z0-9_-]+)/);
  if (!m) return null;
  const contentId = m[1];

  const accRes = await fetch('https://api.gofile.io/accounts', {
    method: 'POST',
    headers: {
      'User-Agent': BROWSER_USER_AGENT,
      Accept: 'application/json',
    },
  });
  if (!accRes.ok) return null;
  const accJson = await accRes.json();
  const token = accJson?.data?.token;
  if (!token) return null;

  const contentRes = await fetch(`https://api.gofile.io/contents/${contentId}?wt=4fd6sg89d7s6`, {
    headers: {
      'User-Agent': BROWSER_USER_AGENT,
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    },
  });
  if (!contentRes.ok) return null;
  const contentJson = await contentRes.json();
  if (contentJson?.status !== 'ok') return null;

  const children = contentJson?.data?.children;
  if (!children || typeof children !== 'object') return null;
  const files = Object.values(children).filter((c) => c && c.type === 'file' && c.link);
  if (files.length === 0) return null;

  // Pick largest file (main archive/installer)
  files.sort((a, b) => Number(b.size || 0) - Number(a.size || 0));
  const best = files[0];
  return {
    url: best.link,
    fileName: best.name || null,
    headers: {
      Cookie: `accountToken=${token}`,
      Authorization: `Bearer ${token}`,
    },
  };
}

async function resolveMediafire(targetUrl) {
  const res = await fetchBufferWithFallback(targetUrl, { timeoutMs: 12000 });
  if (!res.ok) return null;
  const html = res.buffer.toString('utf8');
  const directMatch =
    html.match(/id=["']downloadButton["'][^>]*href=["'](https?:\/\/[^"']+)["']/i) ||
    html.match(/href=["'](https?:\/\/download\d+\.mediafire\.com\/[^"']+)["']/i);
  if (!directMatch?.[1]) return null;
  return {
    url: directMatch[1].replace(/&amp;/g, '&'),
    fileName: null,
    headers: { Referer: targetUrl },
  };
}

async function resolveBuzzheavier(targetUrl) {
  const cleanUrl = targetUrl.replace(/\/+$/, '');
  const downloadEndpoint = cleanUrl.endsWith('/download') ? cleanUrl : `${cleanUrl}/download`;
  const res = await fetch(downloadEndpoint, {
    method: 'GET',
    redirect: 'manual',
    headers: {
      'User-Agent': BROWSER_USER_AGENT,
      Referer: cleanUrl,
      'HX-Request': 'true',
      'HX-Current-URL': cleanUrl,
    },
  });
  const hxRedirect = res.headers.get('hx-redirect') || res.headers.get('location');
  if (hxRedirect) {
    const nextUrl = new URL(hxRedirect, cleanUrl).toString();
    return {
      url: nextUrl,
      fileName: null,
      headers: { Referer: cleanUrl },
    };
  }
  return null;
}

/**
 * Attempts to resolve a known file-hoster web page into a direct downloadable file URL.
 * Returns `{ url, fileName, headers }` or `null` if not applicable/resolvable.
 */
async function resolveHosterUrl(targetUrl) {
  const host = getHostname(targetUrl);
  if (!host) return null;

  try {
    if (matchesDomain(host, ['pixeldrain.com', 'pixeldrain.net'])) {
      return await resolvePixeldrain(targetUrl);
    }
    if (matchesDomain(host, ['gofile.io'])) {
      return await resolveGofile(targetUrl);
    }
    if (matchesDomain(host, ['mediafire.com'])) {
      return await resolveMediafire(targetUrl);
    }
    if (matchesDomain(host, ['buzzheavier.com', 'bzzhr.co'])) {
      return await resolveBuzzheavier(targetUrl);
    }
  } catch {
    return null;
  }
  return null;
}

module.exports = {
  isKnownHtmlOnlyHoster,
  isResolvableHoster,
  prioritizeSourceUris,
  resolveHosterUrl,
};
