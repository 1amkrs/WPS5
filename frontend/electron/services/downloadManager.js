'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const { scoreTitleMatch, cleanGameTitle } = require('./titleMatcher');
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
 * Gestor de fuentes JSON (formato Hydra) y descargas HTTP/HTTPS para la tienda de WPS5.
 * No incluye fuentes precargadas: el usuario importa sus propias listas JSON o archivos locales.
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

    this.activeRequests = new Map(); // id -> { req, fileStream, aborted }
    this.lastEmitAt = 0;
    this.persistTimer = null;

    this.load();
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
          this.downloads = parsed.map((d) =>
            d.status === 'downloading' ? { ...d, status: 'paused', speedBps: 0 } : d
          );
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

  // ── Gestor de descargas HTTP/HTTPS ────────────────────────────────────────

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
    return String(name || 'download')
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
      .replace(/\s+/g, ' ')
      .trim() || 'download';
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

  startDownload(opts = {}) {
    const url = String(opts.url || '').trim();
    if (!/^https?:\/\//i.test(url)) {
      throw new Error('Only direct HTTP/HTTPS downloads are supported in the built-in queue.');
    }

    const id = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const title = String(opts.title || 'Download').trim();
    const gameDir = path.join(this.downloadDir, this.sanitizeFileName(title));
    fs.mkdirSync(gameDir, { recursive: true });

    const fileName = this.inferFilename(url, title, null);
    const destPath = path.join(gameDir, fileName);

    const record = {
      id,
      title,
      url,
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
      status: 'downloading',
      error: null,
      createdAt: Date.now(),
      completedAt: null,
    };

    this.downloads.unshift(record);
    this.saveDownloads(true);
    this.emit(true);
    this._runHttpDownload(record);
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
    record.speedBps = 0;
    record.error = message;
    this.saveDownloads(true);
    this.emit(true);
  }

  _handleDownloadResponse({
    record,
    state,
    res,
    targetUrl,
    existingBytes,
    redirectDepth,
    mode,
    onRedirect,
    onFallback403,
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

    if (statusCode !== 200 && statusCode !== 206) {
      try { res.resume?.(); } catch { /* ignore */ }
      this._failDownload(record, `HTTP ${statusCode}`);
      return;
    }

    const ctRaw = res.headers?.['content-type'];
    const contentType = String(Array.isArray(ctRaw) ? ctRaw[0] : ctRaw || '').toLowerCase();
    if (existingBytes === 0 && contentType.includes('text/html')) {
      try { res.resume?.(); } catch { /* ignore */ }
      this._failDownload(record, 'Web page link — use Open Link to download in browser');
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
        this._runHttpDownload(record, redirectDepth, targetUrl, { mode: 'doh' });
        return;
      }
      this._failDownload(record, this._formatDownloadError(err));
    });
  }

  _runElectronNetDownload(record, redirectDepth = 0, targetUrl) {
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
    if (existingBytes > 0) {
      req.setHeader('Range', `bytes=${existingBytes}-`);
    }

    // Compatible abort alias so pause/cancel works identically with Electron ClientRequest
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
        onRedirect: (nextUrl) => this._runHttpDownload(record, redirectDepth + 1, nextUrl, { mode: 'electron' }),
        onFallback403: null,
      });
    });

    req.on('error', (err) => {
      if (state.abortedByUser) {
        this.activeRequests.delete(record.id);
        return;
      }
      this._failDownload(record, this._formatDownloadError(err));
    });

    req.end();
    return true;
  }

  _runHttpDownload(record, redirectDepth = 0, activeUrl = null, options = {}) {
    const targetUrl = activeUrl || record.url;
    const mode = options.mode || 'direct';

    if (redirectDepth > 6) {
      this._failDownload(record, 'Too many redirects');
      return;
    }

    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch {
      this._failDownload(record, 'Invalid URL');
      return;
    }

    if (mode === 'electron') {
      if (this._runElectronNetDownload(record, redirectDepth, targetUrl)) return;
    }

    const existingBytes = fs.existsSync(record.destPath) ? fs.statSync(record.destPath).size : 0;
    record.bytesDownloaded = existingBytes;

    const client = parsed.protocol === 'https:' ? https : http;
    const headers = {
      'User-Agent': BROWSER_USER_AGENT,
      Accept: '*/*',
      'Accept-Language': 'en-US,en;q=0.9',
      Referer: `${parsed.origin}/`,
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
        onRedirect: (nextUrl) =>
          this._runHttpDownload(record, redirectDepth + 1, nextUrl, {
            mode: mode === 'doh' ? 'doh' : 'direct',
            lookup: options.lookup,
          }),
        onFallback403: () => {
          this.activeRequests.delete(record.id);
          if (!this._runElectronNetDownload(record, redirectDepth, targetUrl)) {
            this._failDownload(record, 'HTTP 403');
          }
        },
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
        this._runHttpDownload(record, redirectDepth, targetUrl, { mode: 'doh' });
        return;
      }

      if (mode === 'doh' && isRetryableNetworkError(err)) {
        console.warn(`[StoreDownloads] DoH download error (${err.message}); trying Chromium net stack...`);
        if (this._runElectronNetDownload(record, redirectDepth, targetUrl)) return;
      }

      this._failDownload(record, this._formatDownloadError(err));
    });
  }

  _abortActive(id) {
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
    this._abortActive(id);
    record.status = 'paused';
    record.speedBps = 0;
    this.saveDownloads(true);
    this.emit(true);
    return record;
  }

  resumeDownload(id) {
    const record = this.downloads.find((d) => d.id === id);
    if (!record || (record.status !== 'paused' && record.status !== 'error')) return null;
    record.status = 'downloading';
    record.error = null;
    this.saveDownloads(true);
    this.emit(true);
    this._runHttpDownload(record);
    return record;
  }

  cancelDownload(id) {
    const record = this.downloads.find((d) => d.id === id);
    if (!record) return false;
    this._abortActive(id);
    record.status = 'cancelled';
    record.speedBps = 0;
    try {
      if (record.destPath && fs.existsSync(record.destPath)) fs.unlinkSync(record.destPath);
    } catch { /* ignore */ }
    this.saveDownloads(true);
    this.emit(true);
    return true;
  }

  removeDownload(id) {
    this._abortActive(id);
    this.downloads = this.downloads.filter((d) => d.id !== id);
    this.saveDownloads(true);
    this.emit(true);
    return true;
  }

  _collectExecutables(rootDir, maxDepth = 4) {
    const found = [];
    const IGNORED = /^(?:unins\d+|uninstall|setup|dxsetup|vcredist.*|ue\d*prereq.*|crashhandler.*|crashpad.*|unitycrashhandler.*|dotnetfx.*)\.exe$/i;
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
        } else if (ent.isFile() && /\.exe$/i.test(ent.name) && !IGNORED.test(ent.name)) {
          try {
            const st = fs.statSync(full);
            found.push({ path: full, size: st.size, depth });
          } catch {
            // ignore
          }
        }
      }
    };
    walk(rootDir, 0);
    found.sort((a, b) => (a.depth !== b.depth ? a.depth - b.depth : b.size - a.size));
    return found[0]?.path || null;
  }

  async prepareDownloadForLibrary(id) {
    const record = this.downloads.find((d) => d.id === id);
    if (!record) return { success: false, error: 'Download not found' };

    const targetDir = record.folderPath || (record.destPath ? path.dirname(record.destPath) : null);
    if (!targetDir || !fs.existsSync(targetDir)) {
      return { success: false, error: 'Download folder not found' };
    }

    let extracted = false;
    let detectedExe = this._collectExecutables(targetDir);

    if (!detectedExe && record.destPath && fs.existsSync(record.destPath) && /\.zip$/i.test(record.destPath)) {
      const { execFile } = require('child_process');
      const psEsc = (p) => String(p).replace(/'/g, "''");
      await new Promise((resolve, reject) => {
        execFile(
          'powershell',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `Expand-Archive -LiteralPath '${psEsc(record.destPath)}' -DestinationPath '${psEsc(targetDir)}' -Force`,
          ],
          { windowsHide: true, timeout: 180000 },
          (err) => (err ? reject(err) : resolve())
        );
      });
      extracted = true;
      detectedExe = this._collectExecutables(targetDir);
    }

    const launchPath = detectedExe || record.destPath;
    record.launchPath = launchPath;
    this.saveDownloads(true);
    this.emit(true);

    return {
      success: true,
      launchPath,
      detectedExe: Boolean(detectedExe),
      extracted,
    };
  }

  shutdown() {
    for (const id of Array.from(this.activeRequests.keys())) {
      this._abortActive(id);
    }
    this.downloads = this.downloads.map((d) =>
      d.status === 'downloading' ? { ...d, status: 'paused', speedBps: 0 } : d
    );
    this.saveDownloads(true);
  }
}

module.exports = StoreDownloadManager;
