'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const { scoreTitleMatch, cleanGameTitle } = require('./titleMatcher');

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function stripBom(text) {
  return String(text || '').replace(/^\uFEFF/, '');
}

async function fetchJsonManifest(targetUrl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  const headers = {
    'User-Agent': BROWSER_USER_AGENT,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'en-US,en;q=0.9',
  };

  try {
    let netFetch = null;
    try {
      const electron = require('electron');
      if (typeof electron?.net?.fetch === 'function') {
        netFetch = electron.net.fetch;
      }
    } catch {
      // not running inside Electron main process
    }

    const performFetch = async (fn) => {
      const res = await fn(targetUrl, { signal: controller.signal, headers });
      if (!res.ok) {
        const err = new Error(`Source responded with status ${res.status}`);
        err.status = res.status;
        throw err;
      }
      const text = await res.text();
      return JSON.parse(stripBom(text));
    };

    try {
      return await performFetch(fetch);
    } catch (err) {
      if (netFetch && (err?.status === 403 || !err?.status)) {
        return await performFetch(netFetch);
      }
      throw err;
    }
  } finally {
    clearTimeout(timer);
  }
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

  _runHttpDownload(record, redirectDepth = 0, activeUrl = null) {
    const targetUrl = activeUrl || record.url;
    if (redirectDepth > 5) {
      record.status = 'error';
      record.speedBps = 0;
      record.error = 'Too many redirects';
      this.saveDownloads(true);
      this.emit(true);
      return;
    }

    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch {
      record.status = 'error';
      record.speedBps = 0;
      record.error = 'Invalid URL';
      this.saveDownloads(true);
      this.emit(true);
      return;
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

    const state = { req: null, fileStream: null, abortedByUser: false };
    this.activeRequests.set(record.id, state);

    const req = client.get(targetUrl, { headers }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        const nextUrl = new URL(res.headers.location, targetUrl).toString();
        this._runHttpDownload(record, redirectDepth + 1, nextUrl);
        return;
      }

      if (res.statusCode !== 200 && res.statusCode !== 206) {
        res.resume();
        record.status = 'error';
        record.speedBps = 0;
        record.error = `HTTP ${res.statusCode}`;
        this.activeRequests.delete(record.id);
        this.saveDownloads(true);
        this.emit(true);
        return;
      }

      const contentType = String(res.headers['content-type'] || '').toLowerCase();
      if (existingBytes === 0 && contentType.includes('text/html')) {
        res.resume();
        record.status = 'error';
        record.speedBps = 0;
        record.error = 'Web page link — use Open Link to download in browser';
        this.activeRequests.delete(record.id);
        this.saveDownloads(true);
        this.emit(true);
        return;
      }

      // Actualizar nombre real si viene en Content-Disposition (solo antes de escribir)
      if (existingBytes === 0 && res.headers['content-disposition']) {
        const betterName = this.inferFilename(targetUrl, record.title, res.headers['content-disposition']);
        if (betterName && betterName !== record.fileName) {
          record.fileName = betterName;
          record.destPath = path.join(record.folderPath, betterName);
        }
      }

      const contentLen = Number(res.headers['content-length'] || 0);
      const isAppend = res.statusCode === 206 && existingBytes > 0;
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
        if (!ok) res.pause();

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
        if (!state.abortedByUser) res.resume();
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
        this.activeRequests.delete(record.id);
        if (state.abortedByUser) return;
        record.status = 'error';
        record.speedBps = 0;
        record.error = err.message;
        this.saveDownloads(true);
        this.emit(true);
      });
    });

    state.req = req;
    req.on('error', (err) => {
      this.activeRequests.delete(record.id);
      if (state.abortedByUser) return;
      record.status = 'error';
      record.speedBps = 0;
      record.error = err.message;
      this.saveDownloads(true);
      this.emit(true);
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
