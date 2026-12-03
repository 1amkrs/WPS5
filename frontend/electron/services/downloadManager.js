'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const { execFile } = require('child_process');
const { scoreTitleMatch, cleanGameTitle } = require('./titleMatcher');
const Aria2Engine = require('./aria2Engine');
const { prioritizeSourceUris, resolveHosterUrl } = require('./hosterResolver');
const {
  BROWSER_USER_AGENT,
  createDoHLookup,
  fetchBufferWithFallback,
  getElectronNet,
  isRetryableNetworkError,
} = require('./networkHelper');

function stripBom(text) {
  return String(text || '').replace(/^\uFEFF/, '');
}

async function fetchJsonManifest(targetUrl) {
  const res = await fetchBufferWithFallback(targetUrl, {
    timeoutMs: 20000,
    headers: {
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });
  if (!res.ok) {
    const err = new Error(`Source responded with status ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return JSON.parse(stripBom(res.buffer.toString('utf8')));
}

/**
 * Gestor de fuentes JSON (formato Hydra) y descargas integradas (aria2c torrent/HTTP + fallback DoH/Chromium) para WPS5.
 */
class StoreDownloadManager {
  constructor({ userDataDir, defaultDownloadDir, onBroadcast }) {
    this.userDataDir = userDataDir;
    this.defaultDownloadDir = defaultDownloadDir;
    this.onBroadcast = typeof onBroadcast === 'function' ? onBroadcast : () => {};

    this.sourcesPath = path.join(userDataDir, 'store-sources.json');
    this.downloadsPath = path.join(userDataDir, 'store-downloads.json');
    this.settingsPath = path.join(userDataDir, 'store-download-settings.json');

    this.sources = [];
    this.downloads = [];
    this.downloadDir = defaultDownloadDir;

    this.activeRequests = new Map(); // id -> { req, fileStream, abortedByUser }
    this.abortedIds = new Set();
    this.aria2Poller = null;
    this.aria2PollingBusy = false;
    this.lastEmitAt = 0;
    this.persistTimer = null;

    this.load();
    this.aria2 = new Aria2Engine({
      userDataDir: this.userDataDir,
      defaultDownloadDir: this.downloadDir,
    });
  }

  load() {
    try {
      if (fs.existsSync(this.settingsPath)) {
        const s = JSON.parse(fs.readFileSync(this.settingsPath, 'utf8'));
        if (s?.downloadDir && typeof s.downloadDir === 'string') {
          this.downloadDir = s.downloadDir;
        }
      }
    } catch {
      this.downloadDir = this.defaultDownloadDir;
    }

    try {
      if (fs.existsSync(this.sourcesPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.sourcesPath, 'utf8'));
        if (Array.isArray(parsed)) this.sources = parsed;
      }
    } catch {
      this.sources = [];
    }

    try {
      if (fs.existsSync(this.downloadsPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.downloadsPath, 'utf8'));
        if (Array.isArray(parsed)) {
          // Cualquier descarga que quedase "downloading" tras cerrar la app pasa a "paused".
          this.downloads = parsed.map((d) => ({
            ...d,
            aria2Gid: null, // GIDs are per aria2 daemon session
            status: d.status === 'downloading' ? 'paused' : d.status,
            speedBps: d.status === 'downloading' ? 0 : d.speedBps,
          }));
        }
      }
    } catch {
      this.downloads = [];
    }
  }

  saveSources() {
    try {
      fs.writeFileSync(this.sourcesPath, JSON.stringify(this.sources, null, 2));
    } catch (err) {
      console.warn('[StoreSources] Error guardando fuentes:', err.message);
    }
  }

  saveDownloads(immediate = false) {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    const write = () => {
      try {
        fs.writeFileSync(this.downloadsPath, JSON.stringify(this.downloads, null, 2));
      } catch (err) {
        console.warn('[StoreDownloads] Error guardando descargas:', err.message);
      }
    };
    if (immediate) {
      write();
    } else {
      this.persistTimer = setTimeout(write, 500);
    }
  }

  saveSettings() {
    try {
      fs.writeFileSync(this.settingsPath, JSON.stringify({ downloadDir: this.downloadDir }, null, 2));
    } catch (err) {
      console.warn('[StoreDownloads] Error guardando configuración:', err.message);
    }
  }

  getDownloadDir() {
    return this.downloadDir;
  }

  setDownloadDir(dir) {
    if (!dir || typeof dir !== 'string') return this.downloadDir;
    this.downloadDir = dir;
    if (this.aria2) this.aria2.defaultDownloadDir = dir;
    this.saveSettings();
    this.emit(true);
    return this.downloadDir;
  }

  // ── Fuentes estilo Hydra (JSON manifests) ─────────────────────────────────

  normalizeManifest(raw, fallbackName) {
    const downloadsList = Array.isArray(raw) ? raw : raw?.downloads;
    if (!raw || typeof raw !== 'object' || !Array.isArray(downloadsList)) {
      throw new Error('Invalid source format: expected { name, downloads: [...] }');
    }
    const name = String((!Array.isArray(raw) && raw.name) || fallbackName || 'Custom Source').trim();
    const entries = downloadsList
      .filter((it) => it && typeof it.title === 'string' && Array.isArray(it.uris) && it.uris.length > 0)
      .map((it) => ({
        title: it.title.trim(),
        uris: it.uris.filter((u) => typeof u === 'string' && u.trim().length > 0),
        fileSize: typeof it.fileSize === 'string' ? it.fileSize.trim() : '',
        uploadDate: typeof it.uploadDate === 'string' ? it.uploadDate.trim() : '',
      }))
      .filter((it) => it.uris.length > 0);

    return { name, entries };
  }

  getSourcesSummary() {
    return this.sources.map((s) => ({
      id: s.id,
      name: s.name,
      url: s.url || null,
      filePath: s.filePath || null,
      enabled: s.enabled !== false,
      entriesCount: Array.isArray(s.entries) ? s.entries.length : 0,
      lastSyncedAt: s.lastSyncedAt || null,
    }));
  }

  async addSourceFromUrl(sourceUrl) {
    const trimmed = String(sourceUrl || '').trim();
    if (!/^https?:\/\//i.test(trimmed)) {
      throw new Error('Source URL must start with http:// or https://');
    }
    const raw = await fetchJsonManifest(trimmed);

    const { name, entries } = this.normalizeManifest(raw, new URL(trimmed).hostname);
    const existingIdx = this.sources.findIndex((s) => s.url && s.url.toLowerCase() === trimmed.toLowerCase());
    const record = {
      id: existingIdx >= 0 ? this.sources[existingIdx].id : `src_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      name,
      url: trimmed,
      filePath: null,
      enabled: existingIdx >= 0 ? this.sources[existingIdx].enabled : true,
      lastSyncedAt: Date.now(),
      entries,
    };

    if (existingIdx >= 0) this.sources[existingIdx] = record;
    else this.sources.push(record);
    this.saveSources();
    return this.getSourcesSummary();
  }

  addSourceFromFile(filePath) {
    if (!filePath || !fs.existsSync(filePath)) {
      throw new Error('JSON file not found');
    }
    const raw = JSON.parse(stripBom(fs.readFileSync(filePath, 'utf8')));
    const { name, entries } = this.normalizeManifest(raw, path.basename(filePath, '.json'));
    const record = {
      id: `src_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      name,
      url: null,
      filePath,
      enabled: true,
      lastSyncedAt: Date.now(),
      entries,
    };
    this.sources.push(record);
    this.saveSources();
    return this.getSourcesSummary();
  }

  async syncSource(id) {
    const src = this.sources.find((s) => s.id === id);
    if (!src) throw new Error('Source not found');
    if (src.url) {
      return await this.addSourceFromUrl(src.url);
    }
    if (src.filePath) {
      const raw = JSON.parse(stripBom(fs.readFileSync(src.filePath, 'utf8')));
      const { name, entries } = this.normalizeManifest(raw, src.name);
      src.name = name;
      src.entries = entries;
      src.lastSyncedAt = Date.now();
      this.saveSources();
    }
    return this.getSourcesSummary();
  }

  toggleSource(id, enabled) {
    const src = this.sources.find((s) => s.id === id);
    if (src) {
      src.enabled = Boolean(enabled);
      this.saveSources();
    }
    return this.getSourcesSummary();
  }

  removeSource(id) {
    this.sources = this.sources.filter((s) => s.id !== id);
    this.saveSources();
    return this.getSourcesSummary();
  }

  matchSourcesForGame(title) {
    const { clean } = cleanGameTitle(title);
    const query = clean || String(title || '').trim();
    if (!query) return [];

    const matches = [];
    for (const src of this.sources) {
      if (src.enabled === false || !Array.isArray(src.entries)) continue;
      for (const entry of src.entries) {
        const score = scoreTitleMatch(query, entry.title);
        if (score >= 55) {
          matches.push({
            sourceId: src.id,
            sourceName: src.name,
            title: entry.title,
            uris: entry.uris,
            fileSize: entry.fileSize || '',
            uploadDate: entry.uploadDate || '',
            score,
          });
        }
      }
    }

    matches.sort((a, b) => b.score - a.score);
    return matches.slice(0, 30);
  }

  // ── Gestor unificado de descargas (aria2c magnet/HTTP + fallback) ─────────

  getPublicDownloads() {
    return this.downloads.map(({ ...d }) => d);
  }

  emit(force = false) {
    const now = Date.now();
    if (!force && now - this.lastEmitAt < 400) return;
    this.lastEmitAt = now;
    this.onBroadcast({
      downloads: this.getPublicDownloads(),
      downloadDir: this.downloadDir,
    });
  }

  sanitizeFileName(name) {
    return (
      String(name || 'download')
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
        .replace(/\s+/g, ' ')
        .trim() || 'download'
    );
  }

  inferFilename(targetUrl, fallbackTitle, contentDisposition) {
    if (contentDisposition) {
      const m = contentDisposition.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)["']?/i);
      if (m?.[1]) {
        try {
          return this.sanitizeFileName(decodeURIComponent(m[1]));
        } catch {
          return this.sanitizeFileName(m[1]);
        }
      }
    }
    if (/^magnet:/i.test(targetUrl)) {
      try {
        const parsed = new URL(targetUrl);
        const dn = parsed.searchParams.get('dn');
        if (dn) return this.sanitizeFileName(dn);
      } catch {
        // ignore
      }
      return this.sanitizeFileName(fallbackTitle);
    }
    try {
      const parsed = new URL(targetUrl);
      const base = path.basename(parsed.pathname);
      if (base && base !== '/' && base.includes('.')) {
        return this.sanitizeFileName(decodeURIComponent(base));
      }
    } catch {
      // ignore
    }
    return `${this.sanitizeFileName(fallbackTitle)}.bin`;
  }

  _isSupportedUri(uri) {
    return /^(?:https?|magnet):/i.test(String(uri || '').trim());
  }

  startDownload(opts = {}) {
    const rawList = [];
    if (Array.isArray(opts.uris)) rawList.push(...opts.uris);
    if (opts.url) rawList.push(opts.url);

    const candidateUris = prioritizeSourceUris(rawList).filter((u) => this._isSupportedUri(u));
    if (candidateUris.length === 0) {
      throw new Error('No supported download URL or magnet link found.');
    }

    const firstUri = candidateUris[0];
    const id = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const title = String(opts.title || 'Download').trim();
    const gameDir = path.join(this.downloadDir, this.sanitizeFileName(title));
    fs.mkdirSync(gameDir, { recursive: true });

    const fileName = this.inferFilename(firstUri, title, null);
    const destPath = path.join(gameDir, fileName);

    const record = {
      id,
      title,
      url: firstUri,
      candidateUris,
      uriIndex: 0,
      image: opts.image || null,
      backgroundImage: opts.backgroundImage || null,
      logo: opts.logo || null,
      steamAppId: opts.steamAppId ?? null,
      sourceName: opts.sourceName || 'Store',
      fileSizeLabel: opts.fileSizeLabel || '',
      destPath,
      folderPath: gameDir,
      fileName,
      bytesDownloaded: 0,
      totalBytes: 0,
      percent: 0,
      speedBps: 0,
      peers: 0,
      seeders: 0,
      phase: /^magnet:/i.test(firstUri) ? 'metadata' : 'resolving',
      engine: /^magnet:/i.test(firstUri) ? 'aria2' : 'http',
      aria2Gid: null,
      status: 'downloading',
      error: null,
      createdAt: Date.now(),
      completedAt: null,
    };

    this.abortedIds.delete(id);
    this.downloads.unshift(record);
    this.saveDownloads(true);
    this.emit(true);

    this._startCandidateAtIndex(record, 0).catch((err) => {
      if (!this.abortedIds.has(record.id) && record.status === 'downloading') {
        this._failDownload(record, this._formatDownloadError(err));
      }
    });

    return record;
  }

  _formatDownloadError(err) {
    const rawMsg = String(err?.message || err || 'Download error');
    if (rawMsg.includes('49.44.79.236')) {
      return `${rawMsg} (Blocked by ISP DNS; DoH & Chromium fallbacks also failed)`;
    }
    return rawMsg;
  }

  _failDownload(record, message) {
    this.activeRequests.delete(record.id);
    record.status = 'error';
    record.phase = 'error';
    record.speedBps = 0;
    record.peers = 0;
    record.seeders = 0;
    record.error = message;
    this.saveDownloads(true);
    this.emit(true);
  }

  async _startCandidateAtIndex(record, index, lastError = null) {
    if (this.abortedIds.has(record.id) || record.status !== 'downloading') return;

    const candidates = Array.isArray(record.candidateUris) && record.candidateUris.length > 0
      ? record.candidateUris
      : [record.url];

    if (index >= candidates.length) {
      this._failDownload(record, lastError || 'All download mirrors failed');
      return;
    }

    const rawUri = candidates[index];
    record.uriIndex = index;
    record.url = rawUri;
    record.error = null;
    record.speedBps = 0;
    record.peers = 0;
    record.seeders = 0;

    const isMagnet = /^magnet:/i.test(rawUri);
    const isTorrentUrl = /\.torrent(?:$|\?)/i.test(rawUri);

    if (isMagnet || isTorrentUrl) {
      record.engine = 'aria2';
      record.phase = 'metadata';
      record.fileName = this.inferFilename(rawUri, record.title, null);
      record.destPath = path.join(record.folderPath, record.fileName);
      this.emit(true);
      this.saveDownloads(false);

      try {
        const gid = await this.aria2.addUri(rawUri, {
          dir: record.folderPath,
        });
        if (this.abortedIds.has(record.id) || record.status !== 'downloading') {
          await this.aria2.remove(gid).catch(() => {});
          return;
        }
        record.aria2Gid = gid;
        this.saveDownloads(true);
        this.emit(true);
        this._ensureAria2Poller();
      } catch (err) {
        await this._startCandidateAtIndex(record, index + 1, this._formatDownloadError(err));
      }
      return;
    }

    // HTTP / HTTPS link: try hoster resolution, verify it serves binary content (not HTML), then download
    record.phase = 'resolving';
    this.emit(true);

    let effectiveUrl = rawUri;
    let extraHeaders = {};
    let resolvedName = null;

    try {
      const resolved = await resolveHosterUrl(rawUri);
      if (resolved?.url) {
        effectiveUrl = resolved.url;
        extraHeaders = resolved.headers || {};
        resolvedName = resolved.fileName || null;
      }
    } catch {
      // fall through with rawUri
    }

    if (this.abortedIds.has(record.id) || record.status !== 'downloading') return;

    let probe;
    try {
      probe = await this._probeHttpUrl(effectiveUrl, extraHeaders);
    } catch (err) {
      await this._startCandidateAtIndex(record, index + 1, this._formatDownloadError(err));
      return;
    }

    if (this.abortedIds.has(record.id) || record.status !== 'downloading') return;

    if (!probe.ok) {
      await this._startCandidateAtIndex(record, index + 1, probe.error || 'Mirror unavailable');
      return;
    }

    const finalUrl = probe.finalUrl || effectiveUrl;
    const betterName =
      resolvedName
        ? this.sanitizeFileName(resolvedName)
        : this.inferFilename(finalUrl, record.title, probe.contentDisposition);

    record.fileName = betterName;
    record.destPath = path.join(record.folderPath, betterName);
    if (probe.totalBytes > 0) record.totalBytes = probe.totalBytes;

    // If Chromium net or DoH was needed during probe, stream directly via Node HTTP/DoH/Chromium stack;
    // otherwise use aria2c multi-connection acceleration!
    if (probe.viaMode === 'direct') {
      try {
        record.engine = 'aria2';
        record.phase = 'downloading';
        const headersList = Object.entries({
          Referer: `${new URL(finalUrl).origin}/`,
          ...extraHeaders,
        }).map(([k, v]) => `${k}: ${v}`);

        const gid = await this.aria2.addUri(finalUrl, {
          dir: record.folderPath,
          out: betterName,
          header: headersList,
        });
        if (this.abortedIds.has(record.id) || record.status !== 'downloading') {
          await this.aria2.remove(gid).catch(() => {});
          return;
        }
        record.aria2Gid = gid;
        this.saveDownloads(true);
        this.emit(true);
        this._ensureAria2Poller();
        return;
      } catch {
        // Fall through to built-in Node HTTP/DoH/Chromium downloader
      }
    }

    record.engine = 'http';
    record.phase = 'downloading';
    this.saveDownloads(true);
    this.emit(true);
    this._runHttpDownload(record, 0, finalUrl, {
      mode: probe.viaMode || 'direct',
      extraHeaders,
      onFailFallback: (errMsg) => {
        this._startCandidateAtIndex(record, index + 1, errMsg);
      },
    });
  }

  _probeHttpUrl(targetUrl, extraHeaders = {}) {
    return new Promise((resolve) => {
      const tryNode = (currentUrl, depth, mode) => {
        if (depth > 6) {
          resolve({ ok: false, error: 'Too many redirects' });
          return;
        }
        let parsed;
        try {
          parsed = new URL(currentUrl);
        } catch {
          resolve({ ok: false, error: 'Invalid URL' });
          return;
        }
        const client = parsed.protocol === 'https:' ? https : http;
        const headers = {
          'User-Agent': BROWSER_USER_AGENT,
          Accept: '*/*',
          'Accept-Language': 'en-US,en;q=0.9',
          Referer: `${parsed.origin}/`,
          Range: 'bytes=0-0',
          ...extraHeaders,
        };
        const reqOptions = { headers, timeout: 12000 };
        if (mode === 'doh') {
          reqOptions.lookup = createDoHLookup();
          if (parsed.protocol === 'https:') reqOptions.servername = parsed.hostname;
        }

        const req = client.get(currentUrl, reqOptions, (res) => {
          const code = Number(res.statusCode || 0);
          const loc = Array.isArray(res.headers?.location) ? res.headers.location[0] : res.headers?.location;
          try { res.destroy(); } catch { /* ignore */ }

          if ([301, 302, 303, 307, 308].includes(code) && loc) {
            tryNode(new URL(loc, currentUrl).toString(), depth + 1, mode);
            return;
          }

          if (code === 403 && mode !== 'electron') {
            tryElectron(currentUrl, depth);
            return;
          }

          if (code !== 200 && code !== 206) {
            resolve({ ok: false, error: `HTTP ${code}` });
            return;
          }

          const ctRaw = res.headers?.['content-type'];
          const ct = String(Array.isArray(ctRaw) ? ctRaw[0] : ctRaw || '').toLowerCase();
          if (ct.includes('text/html')) {
            resolve({ ok: false, error: 'Web page link (not a direct file)' });
            return;
          }

          const cdRaw = res.headers?.['content-disposition'];
          const cd = Array.isArray(cdRaw) ? cdRaw[0] : cdRaw;
          const crRaw = res.headers?.['content-range'];
          const cr = String(Array.isArray(crRaw) ? crRaw[0] : crRaw || '');
          const crMatch = cr.match(/\/(\d+)$/);
          const clRaw = res.headers?.['content-length'];
          const cl = Number(Array.isArray(clRaw) ? clRaw[0] : clRaw || 0);
          const totalBytes = crMatch ? Number(crMatch[1]) : (code === 200 ? cl : 0);

          resolve({
            ok: true,
            finalUrl: currentUrl,
            contentDisposition: cd || null,
            totalBytes,
            viaMode: mode,
          });
        });

        req.on('timeout', () => req.destroy(Object.assign(new Error('Connection timed out'), { code: 'ETIMEDOUT' })));
        req.on('error', (err) => {
          if (mode === 'direct' && isRetryableNetworkError(err)) {
            tryNode(currentUrl, depth, 'doh');
            return;
          }
          if (mode === 'doh' && isRetryableNetworkError(err)) {
            tryElectron(currentUrl, depth);
            return;
          }
          resolve({ ok: false, error: this._formatDownloadError(err) });
        });
      };

      const tryElectron = (currentUrl, depth) => {
        const electronNet = getElectronNet();
        if (!electronNet || typeof electronNet.request !== 'function' || depth > 6) {
          resolve({ ok: false, error: 'HTTP 403' });
          return;
        }
        let parsed;
        try {
          parsed = new URL(currentUrl);
        } catch {
          resolve({ ok: false, error: 'Invalid URL' });
          return;
        }
        const req = electronNet.request({
          method: 'GET',
          url: currentUrl,
          redirect: 'manual',
        });
        req.setHeader('User-Agent', BROWSER_USER_AGENT);
        req.setHeader('Accept', '*/*');
        req.setHeader('Referer', `${parsed.origin}/`);
        req.setHeader('Range', 'bytes=0-0');
        for (const [k, v] of Object.entries(extraHeaders || {})) {
          req.setHeader(k, String(v));
        }

        const timer = setTimeout(() => {
          try { req.abort(); } catch { /* ignore */ }
          resolve({ ok: false, error: 'Connection timed out' });
        }, 12000);

        req.on('response', (res) => {
          clearTimeout(timer);
          const code = Number(res.statusCode || 0);
          const loc = Array.isArray(res.headers?.location) ? res.headers.location[0] : res.headers?.location;
          try { req.abort(); } catch { /* ignore */ }

          if ([301, 302, 303, 307, 308].includes(code) && loc) {
            tryElectron(new URL(loc, currentUrl).toString(), depth + 1);
            return;
          }
          if (code !== 200 && code !== 206) {
            resolve({ ok: false, error: `HTTP ${code}` });
            return;
          }
          const ctRaw = res.headers?.['content-type'];
          const ct = String(Array.isArray(ctRaw) ? ctRaw[0] : ctRaw || '').toLowerCase();
          if (ct.includes('text/html')) {
            resolve({ ok: false, error: 'Web page link (not a direct file)' });
            return;
          }
          const cdRaw = res.headers?.['content-disposition'];
          const cd = Array.isArray(cdRaw) ? cdRaw[0] : cdRaw;
          resolve({
            ok: true,
            finalUrl: currentUrl,
            contentDisposition: cd || null,
            totalBytes: 0,
            viaMode: 'electron',
          });
        });

        req.on('error', (err) => {
          clearTimeout(timer);
          resolve({ ok: false, error: this._formatDownloadError(err) });
        });
        req.end();
      };

      tryNode(targetUrl, 0, 'direct');
    });
  }

  // ── Polling de aria2c ─────────────────────────────────────────────────────

  _ensureAria2Poller() {
    if (this.aria2Poller) return;
    this.aria2Poller = setInterval(() => {
      this._pollAria2().catch(() => {});
    }, 750);
  }

  _stopAria2PollerIfIdle() {
    const anyAria2Active = this.downloads.some(
      (d) => d.status === 'downloading' && d.engine === 'aria2' && d.aria2Gid
    );
    if (!anyAria2Active && this.aria2Poller) {
      clearInterval(this.aria2Poller);
      this.aria2Poller = null;
    }
  }

  async _pollAria2() {
    if (this.aria2PollingBusy) return;
    this.aria2PollingBusy = true;
    try {
      const activeAria2 = this.downloads.filter(
        (d) => d.status === 'downloading' && d.engine === 'aria2' && d.aria2Gid
      );
      if (activeAria2.length === 0) {
        this._stopAria2PollerIfIdle();
        return;
      }

      let changed = false;

      for (const record of activeAria2) {
        if (this.abortedIds.has(record.id) || record.status !== 'downloading' || !record.aria2Gid) {
          continue;
        }

        let st;
        try {
          st = await this.aria2.tellStatus(record.aria2Gid);
        } catch {
          continue;
        }

        // Magnet metadata phase finished -> follow the spawned torrent GID
        if (Array.isArray(st.followedBy) && st.followedBy.length > 0) {
          const oldGid = record.aria2Gid;
          record.aria2Gid = st.followedBy[0];
          this.aria2.removeResult(oldGid).catch(() => {});
          try {
            st = await this.aria2.tellStatus(record.aria2Gid);
          } catch {
            changed = true;
            continue;
          }
        }

        if (st.status === 'active' || st.status === 'waiting') {
          const completed = Number(st.completedLength || 0);
          const total = Number(st.totalLength || 0);
          const speed = Number(st.downloadSpeed || 0);

          record.bytesDownloaded = completed;
          if (total > 0) record.totalBytes = total;
          record.speedBps = speed;
          record.peers = Number(st.connections || 0);
          record.seeders = Number(st.numSeeders || 0);

          const isMetadata =
            (/^magnet:/i.test(record.url) && total === 0) ||
            (st.bittorrent && !st.bittorrent.info);
          record.phase = isMetadata ? 'metadata' : 'downloading';

          if (total > 0) {
            record.percent = Math.min(100, Math.round((completed / total) * 1000) / 10);
          }

          const btName = st.bittorrent?.info?.name;
          if (btName) {
            record.fileName = String(btName);
            record.destPath = path.join(record.folderPath, String(btName));
          } else if (Array.isArray(st.files) && st.files[0]?.path && !isMetadata) {
            record.destPath = st.files[0].path;
            record.fileName = path.basename(st.files[0].path);
          }

          changed = true;
        } else if (st.status === 'complete') {
          const completed = Number(st.completedLength || 0);
          const total = Number(st.totalLength || 0);
          const btName = st.bittorrent?.info?.name;
          if (btName) {
            record.fileName = String(btName);
            record.destPath = path.join(record.folderPath, String(btName));
          } else if (Array.isArray(st.files) && st.files[0]?.path) {
            record.destPath = st.files[0].path;
            record.fileName = path.basename(st.files[0].path);
          }

          record.bytesDownloaded = total > 0 ? total : completed;
          record.totalBytes = total > 0 ? total : record.bytesDownloaded;
          record.percent = 100;
          record.speedBps = 0;
          record.peers = 0;
          record.seeders = 0;
          record.phase = 'completed';
          record.status = 'completed';
          record.completedAt = Date.now();

          const doneGid = record.aria2Gid;
          record.aria2Gid = null;
          this.aria2.removeResult(doneGid).catch(() => {});
          this.saveDownloads(true);
          this.emit(true);
          changed = false; // already emitted force=true
        } else if (st.status === 'error' || st.status === 'removed') {
          const deadGid = record.aria2Gid;
          record.aria2Gid = null;
          this.aria2.removeResult(deadGid).catch(() => {});

          if (this.abortedIds.has(record.id) || record.status !== 'downloading') {
            continue;
          }

          const errMsg = st.errorMessage || `aria2 error ${st.errorCode || ''}`.trim();
          // If aria2 failed on an HTTP link (e.g. DNS sinkhole), try Node HTTP/DoH/Chromium before advancing mirrors
          if (/^https?:\/\//i.test(record.url)) {
            record.engine = 'http';
            record.phase = 'downloading';
            this.saveDownloads(true);
            this.emit(true);
            this._runHttpDownload(record, 0, record.url, {
              mode: 'doh',
              onFailFallback: (httpErr) => {
                this._startCandidateAtIndex(record, record.uriIndex + 1, httpErr || errMsg);
              },
            });
          } else {
            await this._startCandidateAtIndex(record, record.uriIndex + 1, errMsg);
          }
          changed = false;
        }
      }

      if (changed) {
        this.emit(false);
        this.saveDownloads(false);
      }
      this._stopAria2PollerIfIdle();
    } finally {
      this.aria2PollingBusy = false;
    }
  }

  // ── Fallback HTTP/HTTPS directo con DoH y Chromium net ────────────────────

  _handleDownloadResponse({
    record,
    state,
    res,
    targetUrl,
    existingBytes,
    redirectDepth,
    mode,
    extraHeaders,
    onRedirect,
    onFallback403,
    onFailFallback,
  }) {
    const statusCode = Number(res.statusCode || 0);
    const locationHeader = res.headers?.location;
    const redirectLocation = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader;
    if ([301, 302, 303, 307, 308].includes(statusCode) && redirectLocation) {
      try { res.resume?.(); } catch { /* ignore */ }
      const nextUrl = new URL(redirectLocation, targetUrl).toString();
      onRedirect(nextUrl);
      return;
    }

    if (statusCode === 403 && onFallback403) {
      try { res.resume?.(); } catch { /* ignore */ }
      onFallback403();
      return;
    }

    const failOrFallback = (msg) => {
      this.activeRequests.delete(record.id);
      if (typeof onFailFallback === 'function') {
        onFailFallback(msg);
      } else {
        this._failDownload(record, msg);
      }
    };

    if (statusCode !== 200 && statusCode !== 206) {
      try { res.resume?.(); } catch { /* ignore */ }
      failOrFallback(`HTTP ${statusCode}`);
      return;
    }

    const ctRaw = res.headers?.['content-type'];
    const contentType = String(Array.isArray(ctRaw) ? ctRaw[0] : ctRaw || '').toLowerCase();
    if (existingBytes === 0 && contentType.includes('text/html')) {
      try { res.resume?.(); } catch { /* ignore */ }
      failOrFallback('Web page link — use Open Link to download in browser');
      return;
    }

    const cdRaw = res.headers?.['content-disposition'];
    const contentDisposition = Array.isArray(cdRaw) ? cdRaw[0] : cdRaw;
    if (existingBytes === 0 && contentDisposition) {
      const betterName = this.inferFilename(targetUrl, record.title, contentDisposition);
      if (betterName && betterName !== record.fileName) {
        record.fileName = betterName;
        record.destPath = path.join(record.folderPath, betterName);
      }
    }

    const clRaw = res.headers?.['content-length'];
    const contentLen = Number(Array.isArray(clRaw) ? clRaw[0] : clRaw || 0);
    const isAppend = statusCode === 206 && existingBytes > 0;
    if (!isAppend && existingBytes > 0) {
      record.bytesDownloaded = 0;
    }
    record.totalBytes = isAppend
      ? (contentLen > 0 ? existingBytes + contentLen : record.totalBytes)
      : contentLen;

    const fileStream = fs.createWriteStream(record.destPath, {
      flags: isAppend ? 'a' : 'w',
    });
    state.fileStream = fileStream;

    let speedWindowBytes = 0;
    let speedWindowStart = Date.now();

    res.on('data', (chunk) => {
      if (state.abortedByUser) return;
      const ok = fileStream.write(chunk);
      if (!ok && typeof res.pause === 'function') res.pause();

      record.bytesDownloaded += chunk.length;
      speedWindowBytes += chunk.length;

      const elapsed = Date.now() - speedWindowStart;
      if (elapsed >= 500) {
        record.speedBps = Math.round((speedWindowBytes * 1000) / elapsed);
        speedWindowBytes = 0;
        speedWindowStart = Date.now();
      }
      if (record.totalBytes > 0) {
        record.percent = Math.min(100, Math.round((record.bytesDownloaded / record.totalBytes) * 1000) / 10);
      }
      this.emit(false);
      this.saveDownloads(false);
    });

    fileStream.on('drain', () => {
      if (!state.abortedByUser && typeof res.resume === 'function') res.resume();
    });

    res.on('end', () => {
      fileStream.end(() => {
        this.activeRequests.delete(record.id);
        if (state.abortedByUser) return;
        record.status = 'completed';
        record.phase = 'completed';
        record.speedBps = 0;
        record.percent = 100;
        if (record.totalBytes <= 0) record.totalBytes = record.bytesDownloaded;
        record.completedAt = Date.now();
        this.saveDownloads(true);
        this.emit(true);
      });
    });

    res.on('error', (err) => {
      try { fileStream.close(); } catch { /* ignore */ }
      if (state.abortedByUser) {
        this.activeRequests.delete(record.id);
        return;
      }
      if (mode === 'direct' && isRetryableNetworkError(err)) {
        this.activeRequests.delete(record.id);
        console.warn(`[StoreDownloads] Stream interrupted (${err.message}); retrying via DoH...`);
        this._runHttpDownload(record, redirectDepth, targetUrl, { mode: 'doh', extraHeaders, onFailFallback });
        return;
      }
      failOrFallback(this._formatDownloadError(err));
    });
  }

  _runElectronNetDownload(record, redirectDepth = 0, targetUrl, options = {}) {
    const electronNet = getElectronNet();
    if (!electronNet || typeof electronNet.request !== 'function') {
      return false;
    }

    const parsed = new URL(targetUrl);
    const existingBytes = fs.existsSync(record.destPath) ? fs.statSync(record.destPath).size : 0;
    record.bytesDownloaded = existingBytes;

    const state = { req: null, fileStream: null, abortedByUser: false };
    this.activeRequests.set(record.id, state);

    const req = electronNet.request({
      method: 'GET',
      url: targetUrl,
      redirect: 'manual',
    });
    req.setHeader('User-Agent', BROWSER_USER_AGENT);
    req.setHeader('Accept', '*/*');
    req.setHeader('Accept-Language', 'en-US,en;q=0.9');
    req.setHeader('Referer', `${parsed.origin}/`);
    for (const [k, v] of Object.entries(options.extraHeaders || {})) {
      req.setHeader(k, String(v));
    }
    if (existingBytes > 0) {
      req.setHeader('Range', `bytes=${existingBytes}-`);
    }

    state.req = {
      destroy: () => {
        try { req.abort(); } catch { /* ignore */ }
      },
    };

    req.on('response', (res) => {
      this._handleDownloadResponse({
        record,
        state,
        res,
        targetUrl,
        existingBytes,
        redirectDepth,
        mode: 'electron',
        extraHeaders: options.extraHeaders,
        onRedirect: (nextUrl) =>
          this._runHttpDownload(record, redirectDepth + 1, nextUrl, {
            mode: 'electron',
            extraHeaders: options.extraHeaders,
            onFailFallback: options.onFailFallback,
          }),
        onFallback403: null,
        onFailFallback: options.onFailFallback,
      });
    });

    req.on('error', (err) => {
      this.activeRequests.delete(record.id);
      if (state.abortedByUser) return;
      const msg = this._formatDownloadError(err);
      if (typeof options.onFailFallback === 'function') options.onFailFallback(msg);
      else this._failDownload(record, msg);
    });

    req.end();
    return true;
  }

  _runHttpDownload(record, redirectDepth = 0, activeUrl = null, options = {}) {
    const targetUrl = activeUrl || record.url;
    const mode = options.mode || 'direct';

    const failOrFallback = (msg) => {
      if (typeof options.onFailFallback === 'function') {
        options.onFailFallback(msg);
      } else {
        this._failDownload(record, msg);
      }
    };

    if (redirectDepth > 6) {
      failOrFallback('Too many redirects');
      return;
    }

    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch {
      failOrFallback('Invalid URL');
      return;
    }

    if (mode === 'electron') {
      if (this._runElectronNetDownload(record, redirectDepth, targetUrl, options)) return;
    }

    const existingBytes = fs.existsSync(record.destPath) ? fs.statSync(record.destPath).size : 0;
    record.bytesDownloaded = existingBytes;

    const client = parsed.protocol === 'https:' ? https : http;
    const headers = {
      'User-Agent': BROWSER_USER_AGENT,
      Accept: '*/*',
      'Accept-Language': 'en-US,en;q=0.9',
      Referer: `${parsed.origin}/`,
      ...(options.extraHeaders || {}),
    };
    if (existingBytes > 0) {
      headers.Range = `bytes=${existingBytes}-`;
    }

    const reqOptions = {
      headers,
      timeout: 30000,
    };
    if (options.lookup) {
      reqOptions.lookup = options.lookup;
      if (parsed.protocol === 'https:') reqOptions.servername = parsed.hostname;
    } else if (mode === 'doh') {
      reqOptions.lookup = createDoHLookup();
      if (parsed.protocol === 'https:') reqOptions.servername = parsed.hostname;
    }

    const state = { req: null, fileStream: null, abortedByUser: false };
    this.activeRequests.set(record.id, state);

    const req = client.get(targetUrl, reqOptions, (res) => {
      this._handleDownloadResponse({
        record,
        state,
        res,
        targetUrl,
        existingBytes,
        redirectDepth,
        mode,
        extraHeaders: options.extraHeaders,
        onRedirect: (nextUrl) =>
          this._runHttpDownload(record, redirectDepth + 1, nextUrl, {
            mode: mode === 'doh' ? 'doh' : 'direct',
            lookup: options.lookup,
            extraHeaders: options.extraHeaders,
            onFailFallback: options.onFailFallback,
          }),
        onFallback403: () => {
          this.activeRequests.delete(record.id);
          if (!this._runElectronNetDownload(record, redirectDepth, targetUrl, options)) {
            failOrFallback('HTTP 403');
          }
        },
        onFailFallback: options.onFailFallback,
      });
    });

    state.req = req;
    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('Connection timed out'), { code: 'ETIMEDOUT' }));
    });
    req.on('error', (err) => {
      this.activeRequests.delete(record.id);
      if (state.abortedByUser) return;

      if (mode === 'direct' && isRetryableNetworkError(err)) {
        console.warn(`[StoreDownloads] Direct download error (${err.message}); retrying via DoH...`);
        this._runHttpDownload(record, redirectDepth, targetUrl, { ...options, mode: 'doh' });
        return;
      }

      if (mode === 'doh' && isRetryableNetworkError(err)) {
        console.warn(`[StoreDownloads] DoH download error (${err.message}); trying Chromium net stack...`);
        if (this._runElectronNetDownload(record, redirectDepth, targetUrl, options)) return;
      }

      failOrFallback(this._formatDownloadError(err));
    });
  }

  _abortActive(id) {
    this.abortedIds.add(id);
    const state = this.activeRequests.get(id);
    if (!state) return;
    state.abortedByUser = true;
    try { state.req?.destroy(); } catch { /* ignore */ }
    try { state.fileStream?.end(); } catch { /* ignore */ }
    this.activeRequests.delete(id);
  }

  pauseDownload(id) {
    const record = this.downloads.find((d) => d.id === id);
    if (!record || record.status !== 'downloading') return null;

    if (record.engine === 'aria2' && record.aria2Gid) {
      this.aria2.pause(record.aria2Gid).catch(() => {});
    } else {
      this._abortActive(id);
    }

    record.status = 'paused';
    record.speedBps = 0;
    this.saveDownloads(true);
    this.emit(true);
    this._stopAria2PollerIfIdle();
    return record;
  }

  resumeDownload(id) {
    const record = this.downloads.find((d) => d.id === id);
    if (!record || (record.status !== 'paused' && record.status !== 'error')) return null;

    const wasError = record.status === 'error';
    this.abortedIds.delete(id);
    record.status = 'downloading';
    record.error = null;
    this.saveDownloads(true);
    this.emit(true);

    if (!wasError && record.engine === 'aria2' && record.aria2Gid) {
      this.aria2
        .unpause(record.aria2Gid)
        .then(() => {
          this._ensureAria2Poller();
        })
        .catch(() => {
          // GID lost (e.g., after app restart) -> re-submit via aria2 with --continue=true
          record.aria2Gid = null;
          this._startCandidateAtIndex(record, record.uriIndex || 0).catch((err) => {
            this._failDownload(record, this._formatDownloadError(err));
          });
        });
      return record;
    }

    const startIndex = wasError ? 0 : (record.uriIndex || 0);
    this._startCandidateAtIndex(record, startIndex).catch((err) => {
      if (!this.abortedIds.has(record.id) && record.status === 'downloading') {
        this._failDownload(record, this._formatDownloadError(err));
      }
    });
    return record;
  }

  cancelDownload(id) {
    const record = this.downloads.find((d) => d.id === id);
    if (!record) return false;
    this._abortActive(id);
    if (record.aria2Gid) {
      const gid = record.aria2Gid;
      record.aria2Gid = null;
      this.aria2.remove(gid).catch(() => {});
    }
    record.status = 'cancelled';
    record.phase = 'cancelled';
    record.speedBps = 0;
    try {
      if (record.destPath && fs.existsSync(record.destPath)) {
        fs.rmSync(record.destPath, { recursive: true, force: true });
      }
    } catch { /* ignore */ }
    this.saveDownloads(true);
    this.emit(true);
    this._stopAria2PollerIfIdle();
    return true;
  }

  removeDownload(id) {
    const record = this.downloads.find((d) => d.id === id);
    this._abortActive(id);
    if (record?.aria2Gid) {
      this.aria2.remove(record.aria2Gid).catch(() => {});
    }
    this.downloads = this.downloads.filter((d) => d.id !== id);
    this.saveDownloads(true);
    this.emit(true);
    this._stopAria2PollerIfIdle();
    return true;
  }

  _collectExecutables(rootDir, maxDepth = 6) {
    const games = [];
    const installers = [];
    const IGNORED = /^(?:unins\d+|uninstall|dxsetup|vcredist.*|ue\d*prereq.*|crashhandler.*|crashpad.*|unitycrashhandler.*|dotnetfx.*)\.exe$/i;
    const INSTALLER = /^(?:setup|install|installer)\.exe$/i;

    const walk = (dir, depth) => {
      if (depth > maxDepth) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (!/^_?(?:redist|commonredist|__macosx)$/i.test(ent.name)) {
            walk(full, depth + 1);
          }
        } else if (ent.isFile() && /\.exe$/i.test(ent.name)) {
          try {
            const st = fs.statSync(full);
            if (INSTALLER.test(ent.name)) {
              installers.push({ path: full, size: st.size, depth });
            } else if (!IGNORED.test(ent.name)) {
              games.push({ path: full, size: st.size, depth });
            }
          } catch {
            // ignore
          }
        }
      }
    };
    walk(rootDir, 0);
    games.sort((a, b) => (a.depth !== b.depth ? a.depth - b.depth : b.size - a.size));
    installers.sort((a, b) => (a.depth !== b.depth ? a.depth - b.depth : b.size - a.size));
    return {
      gameExe: games[0]?.path || null,
      installerExe: installers[0]?.path || null,
    };
  }

  _findExtractableArchive(rootDir) {
    const candidates = [];
    const walk = (dir, depth) => {
      if (depth > 2) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full, depth + 1);
        else if (ent.isFile() && /\.(?:zip|7z)$/i.test(ent.name)) {
          candidates.push(full);
        }
      }
    };
    walk(rootDir, 0);
    return candidates[0] || null;
  }

  async _extractArchive(archivePath, destDir) {
    // Windows 10/11 includes bsdtar (supports .zip, .7z, .tar, .iso)
    const runTar = () =>
      new Promise((resolve, reject) => {
        execFile(
          'tar',
          ['-xf', archivePath, '-C', destDir],
          { windowsHide: true, timeout: 300000 },
          (err) => (err ? reject(err) : resolve())
        );
      });

    try {
      await runTar();
      return true;
    } catch (tarErr) {
      if (/\.zip$/i.test(archivePath)) {
        const psEsc = (p) => String(p).replace(/'/g, "''");
        await new Promise((resolve, reject) => {
          execFile(
            'powershell',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              `Expand-Archive -LiteralPath '${psEsc(archivePath)}' -DestinationPath '${psEsc(destDir)}' -Force`,
            ],
            { windowsHide: true, timeout: 300000 },
            (err) => (err ? reject(err) : resolve())
          );
        });
        return true;
      }
      throw tarErr;
    }
  }

  async prepareDownloadForLibrary(id) {
    const record = this.downloads.find((d) => d.id === id);
    if (!record) return { success: false, error: 'Download not found' };

    const targetDir = record.folderPath || (record.destPath ? path.dirname(record.destPath) : null);
    if (!targetDir || !fs.existsSync(targetDir)) {
      return { success: false, error: 'Download folder not found' };
    }

    let extracted = false;
    let found = this._collectExecutables(targetDir);

    if (!found.gameExe && !found.installerExe) {
      const archivePath =
        (record.destPath && fs.existsSync(record.destPath) && /\.(?:zip|7z)$/i.test(record.destPath)
          ? record.destPath
          : this._findExtractableArchive(targetDir));

      if (archivePath) {
        await this._extractArchive(archivePath, targetDir);
        extracted = true;
        found = this._collectExecutables(targetDir);
      }
    }

    const detectedExe = found.gameExe || found.installerExe;
    const launchPath = detectedExe || record.destPath;
    record.launchPath = launchPath;
    this.saveDownloads(true);
    this.emit(true);

    return {
      success: true,
      launchPath,
      detectedExe: Boolean(detectedExe),
      isInstaller: Boolean(!found.gameExe && found.installerExe),
      extracted,
    };
  }

  shutdown() {
    if (this.aria2Poller) {
      clearInterval(this.aria2Poller);
      this.aria2Poller = null;
    }
    for (const id of Array.from(this.activeRequests.keys())) {
      this._abortActive(id);
    }
    this.downloads = this.downloads.map((d) =>
      d.status === 'downloading'
        ? { ...d, status: 'paused', speedBps: 0, aria2Gid: null }
        : { ...d, aria2Gid: null }
    );
    this.saveDownloads(true);
    try {
      this.aria2?.shutdown();
    } catch {
      // ignore
    }
  }
}

module.exports = StoreDownloadManager;
