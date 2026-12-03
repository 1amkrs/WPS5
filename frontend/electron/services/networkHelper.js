'use strict';

const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');
const { URL } = require('url');

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Known ISP DNS sinkhole / block-page IPv4 addresses that return ECONNREFUSED on :443
const SINKHOLE_IPS = new Set(['0.0.0.0', '49.44.79.236']);

const DOH_ENDPOINTS = [
  (host) => `https://1.1.1.1/dns-query?name=${encodeURIComponent(host)}&type=A`,
  (host) => `https://8.8.8.8/resolve?name=${encodeURIComponent(host)}&type=A`,
  (host) => `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=A`,
];

const dohCache = new Map(); // hostname -> { ips: string[], expiresAt: number }

function isValidPublicIpv4(ip) {
  if (!net.isIPv4(ip)) return false;
  if (SINKHOLE_IPS.has(ip)) return false;
  if (ip.startsWith('127.')) return false;
  return true;
}

function isRetryableNetworkError(err) {
  if (!err) return false;
  const code = String(err.code || err.cause?.code || '').toUpperCase();
  if (
    [
      'ECONNREFUSED',
      'ENOTFOUND',
      'EAI_AGAIN',
      'ETIMEDOUT',
      'ECONNRESET',
      'EHOSTUNREACH',
      'ENETUNREACH',
      'EPROTO',
      'ERR_TLS_CERT_ALTNAME_INVALID',
      'DEPTH_ZERO_SELF_SIGNED_CERT',
    ].includes(code)
  ) {
    return true;
  }
  const msg = String(err.message || '').toLowerCase();
  return (
    msg.includes('econnrefused') ||
    msg.includes('enotfound') ||
    msg.includes('etimedout') ||
    msg.includes('econnreset') ||
    msg.includes('fetch failed') ||
    msg.includes('socket hang up')
  );
}

function httpsGetJsonRaw(urlStr, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      urlStr,
      {
        headers: {
          Accept: 'application/dns-json',
          'User-Agent': BROWSER_USER_AGENT,
        },
        timeout: timeoutMs,
      },
      (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          reject(new Error(`DoH HTTP ${res.statusCode}`));
          return;
        }
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (e) {
            reject(e);
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('DoH timeout')));
    req.on('error', reject);
  });
}

async function resolveHostnameViaDoH(hostname) {
  const host = String(hostname || '').trim().toLowerCase();
  if (!host) return [];
  if (net.isIP(host)) return [host];

  const cached = dohCache.get(host);
  if (cached && cached.expiresAt > Date.now() && cached.ips.length > 0) {
    return cached.ips;
  }

  for (const buildUrl of DOH_ENDPOINTS) {
    try {
      const json = await httpsGetJsonRaw(buildUrl(host), 5000);
      const answers = Array.isArray(json?.Answer) ? json.Answer : [];
      const ips = answers
        .filter((a) => a && a.type === 1 && isValidPublicIpv4(String(a.data || '').trim()))
        .map((a) => String(a.data).trim());

      if (ips.length > 0) {
        const minTtl = Math.max(60, Math.min(3600, Number(answers[0]?.TTL || 300)));
        dohCache.set(host, { ips, expiresAt: Date.now() + minTtl * 1000 });
        return ips;
      }
    } catch {
      // Try next DoH endpoint
    }
  }

  return [];
}

function createDoHLookup(resolver = resolveHostnameViaDoH) {
  return function dohLookup(hostname, options, callback) {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    const wantAll = Boolean(options && options.all);

    resolver(hostname)
      .then((ips) => {
        if (ips && ips.length > 0) {
          if (wantAll) {
            callback(
              null,
              ips.map((address) => ({ address, family: 4 }))
            );
          } else {
            callback(null, ips[0], 4);
          }
          return;
        }
        // Fallback to OS DNS if DoH returned nothing
        dns.lookup(hostname, options, callback);
      })
      .catch(() => {
        dns.lookup(hostname, options, callback);
      });
  };
}

function getElectronNet() {
  try {
    const electron = require('electron');
    if (electron && electron.net) return electron.net;
  } catch {
    // Not in Electron main process
  }
  return null;
}

function fetchBufferViaNode(targetUrl, { headers = {}, timeoutMs = 20000, useDoH = false, maxRedirects = 6 } = {}) {
  return new Promise((resolve, reject) => {
    const attempt = (currentUrl, depth) => {
      if (depth > maxRedirects) {
        reject(new Error('Too many redirects'));
        return;
      }

      let parsed;
      try {
        parsed = new URL(currentUrl);
      } catch {
        reject(new Error('Invalid URL'));
        return;
      }

      const client = parsed.protocol === 'https:' ? https : http;
      const reqOptions = {
        headers: {
          'User-Agent': BROWSER_USER_AGENT,
          ...headers,
        },
        timeout: timeoutMs,
      };
      if (useDoH) {
        reqOptions.lookup = createDoHLookup();
        if (parsed.protocol === 'https:') {
          reqOptions.servername = parsed.hostname;
        }
      }

      const req = client.get(currentUrl, reqOptions, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          const nextUrl = new URL(res.headers.location, currentUrl).toString();
          attempt(nextUrl, depth + 1);
          return;
        }

        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            statusText: res.statusMessage || '',
            headers: res.headers,
            buffer: Buffer.concat(chunks),
          });
        });
        res.on('error', reject);
      });

      req.on('timeout', () => req.destroy(new Error(`Request timeout after ${timeoutMs}ms`)));
      req.on('error', reject);
    };

    attempt(targetUrl, 0);
  });
}

async function fetchBufferWithFallback(targetUrl, { headers = {}, timeoutMs = 20000 } = {}) {
  const mergedHeaders = {
    'User-Agent': BROWSER_USER_AGENT,
    ...headers,
  };

  let firstError = null;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(targetUrl, { signal: controller.signal, headers: mergedHeaders });
      const arrayBuf = await res.arrayBuffer();
      if (res.ok || (res.status !== 403 && res.status < 500)) {
        return {
          ok: res.ok,
          status: res.status,
          statusText: res.statusText || '',
          buffer: Buffer.from(arrayBuf),
        };
      }
      firstError = Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    firstError = err;
  }

  // Try DoH node fallback if network failed (e.g. ISP DNS ECONNREFUSED 49.44.79.236:443)
  if (!firstError?.status || isRetryableNetworkError(firstError)) {
    try {
      const dohRes = await fetchBufferViaNode(targetUrl, {
        headers: mergedHeaders,
        timeoutMs,
        useDoH: true,
      });
      if (dohRes.ok || dohRes.status !== 403) {
        return dohRes;
      }
      firstError = Object.assign(new Error(`HTTP ${dohRes.status}`), { status: dohRes.status });
    } catch (dohErr) {
      firstError = dohErr;
    }
  }

  // Try Chromium's electron.net stack as final fallback (for proxy setups or TLS fingerprint 403s)
  const electronNet = getElectronNet();
  if (electronNet && typeof electronNet.fetch === 'function') {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await electronNet.fetch(targetUrl, { signal: controller.signal, headers: mergedHeaders });
      const arrayBuf = await res.arrayBuffer();
      return {
        ok: res.ok,
        status: res.status,
        statusText: res.statusText || '',
        buffer: Buffer.from(arrayBuf),
      };
    } catch (netErr) {
      firstError = netErr;
    } finally {
      clearTimeout(timer);
    }
  }

  throw firstError || new Error('Download failed');
}

module.exports = {
  BROWSER_USER_AGENT,
  SINKHOLE_IPS,
  createDoHLookup,
  fetchBufferViaNode,
  fetchBufferWithFallback,
  getElectronNet,
  isRetryableNetworkError,
  resolveHostnameViaDoH,
};
