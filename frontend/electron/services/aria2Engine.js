'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { BROWSER_USER_AGENT, fetchBufferWithFallback } = require('./networkHelper');

const ARIA2_WIN64_RELEASE_URL =
  'https://github.com/aria2/aria2/releases/download/release-1.37.0/aria2-1.37.0-win-64bit-build1.zip';

// Curated public trackers so magnet links find peers even if embedded trackers are dead or ISP-blocked.
const FALLBACK_BT_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://tracker.bittor.pw:1337/announce',
  'udp://public.popcorn-tracker.org:6969/announce',
  'udp://tracker.dler.org:6969/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://tracker.moeking.me:6969/announce',
  'udp://explodie.org:6969/announce',
  'http://tracker.openbittorrent.com:80/announce',
  'https://tracker.tamersunion.org:443/announce',
];

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      server.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error('Could not allocate free RPC port'));
      });
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Self-contained headless aria2c JSON-RPC engine for WPS5.
 * Supports magnet/BitTorrent and multi-connection HTTP/HTTPS downloads with zero user config.
 */
class Aria2Engine {
  constructor({ userDataDir, defaultDownloadDir }) {
    this.userDataDir = userDataDir;
    this.defaultDownloadDir = defaultDownloadDir;

    this.proc = null;
    this.port = null;
    this.secret = crypto.randomBytes(16).toString('hex');
    this.ready = false;
    this.startPromise = null;
    this.shuttingDown = false;
    this.rpcSeq = 1;
  }

  _resolveBundledBinary() {
    const exeName = process.platform === 'win32' ? 'aria2c.exe' : 'aria2c';
    const candidates = [
      path.join(__dirname, '..', 'bin', exeName),
      path.join(__dirname, '..', 'bin', exeName).replace(/app\.asar([\\/])/i, 'app.asar.unpacked$1'),
      path.join(this.userDataDir, 'bin', exeName),
    ];
    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // ignore
      }
    }
    return null;
  }

  async _bootstrapBinaryIfMissing() {
    const existing = this._resolveBundledBinary();
    if (existing) return existing;

    if (process.platform !== 'win32') {
      return 'aria2c'; // rely on system PATH on macOS/Linux
    }

    const binDir = path.join(this.userDataDir, 'bin');
    const targetExe = path.join(binDir, 'aria2c.exe');
    fs.mkdirSync(binDir, { recursive: true });

    const res = await fetchBufferWithFallback(ARIA2_WIN64_RELEASE_URL, { timeoutMs: 45000 });
    if (!res.ok || !res.buffer || res.buffer.length < 100000) {
      throw new Error('Could not download built-in aria2c engine');
    }

    const tempZip = path.join(binDir, 'aria2-download.zip');
    const tempExtract = path.join(binDir, 'aria2-extract');
    fs.writeFileSync(tempZip, res.buffer);

    try {
      const psEsc = (p) => String(p).replace(/'/g, "''");
      await new Promise((resolve, reject) => {
        execFile(
          'powershell',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `Expand-Archive -LiteralPath '${psEsc(tempZip)}' -DestinationPath '${psEsc(tempExtract)}' -Force`,
          ],
          { windowsHide: true, timeout: 60000 },
          (err) => (err ? reject(err) : resolve())
        );
      });

      const findExe = (dir) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            const nested = findExe(full);
            if (nested) return nested;
          } else if (ent.isFile() && ent.name.toLowerCase() === 'aria2c.exe') {
            return full;
          }
        }
        return null;
      };

      const extractedExe = findExe(tempExtract);
      if (!extractedExe) {
        throw new Error('aria2c.exe missing from downloaded archive');
      }
      fs.copyFileSync(extractedExe, targetExe);
      return targetExe;
    } finally {
      try { fs.rmSync(tempZip, { force: true }); } catch { /* ignore */ }
      try { fs.rmSync(tempExtract, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  async ensureRunning() {
    if (this.shuttingDown) {
      throw new Error('Download engine is shutting down');
    }
    if (this.ready && this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    this.startPromise = this._startDaemon().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  async _startDaemon() {
    const binPath = await this._bootstrapBinaryIfMissing();
    const port = await getFreePort();
    this.port = port;
    this.ready = false;

    fs.mkdirSync(this.userDataDir, { recursive: true });
    fs.mkdirSync(this.defaultDownloadDir, { recursive: true });

    const args = [
      '--enable-rpc=true',
      '--rpc-listen-all=false',
      `--rpc-listen-port=${port}`,
      `--rpc-secret=${this.secret}`,
      `--dir=${this.defaultDownloadDir}`,
      '--continue=true',
      '--allow-overwrite=true',
      '--auto-file-renaming=false',
      '--file-allocation=none',
      '--max-concurrent-downloads=4',
      '--max-connection-per-server=8',
      '--split=8',
      '--min-split-size=4M',
      '--connect-timeout=20',
      '--timeout=30',
      '--max-tries=3',
      '--retry-wait=2',
      '--enable-dht=true',
      '--enable-dht6=true',
      `--dht-file-path=${path.join(this.userDataDir, 'aria2.dht.dat')}`,
      `--dht-file-path6=${path.join(this.userDataDir, 'aria2.dht6.dat')}`,
      '--bt-enable-lpd=true',
      '--enable-peer-exchange=true',
      '--bt-max-peers=80',
      '--bt-request-peer-speed-limit=500K',
      '--seed-time=0',
      '--follow-torrent=true',
      '--bt-save-metadata=true',
      '--bt-metadata-only=false',
      '--bt-stop-timeout=120',
      `--bt-tracker=${FALLBACK_BT_TRACKERS.join(',')}`,
      `--user-agent=${BROWSER_USER_AGENT}`,
      '--no-proxy=127.0.0.1,localhost,::1',
      '--quiet=true',
    ];

    const proc = spawn(binPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.proc = proc;

    let spawnError = null;
    proc.on('error', (err) => {
      spawnError = err;
      this.ready = false;
    });
    proc.on('exit', () => {
      this.ready = false;
      if (this.proc === proc) this.proc = null;
    });

    // Poll aria2.getVersion until RPC server is listening
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      if (proc.exitCode !== null) {
        throw new Error(`aria2c exited early with code ${proc.exitCode}`);
      }
      try {
        await this._rpcRaw('aria2.getVersion', []);
        this.ready = true;
        return;
      } catch {
        await sleep(120);
      }
    }
    throw new Error('Timed out waiting for built-in download engine');
  }

  _rpcRaw(method, params = []) {
    return new Promise((resolve, reject) => {
      if (!this.port) {
        reject(new Error('aria2c RPC port not assigned'));
        return;
      }
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        id: String(this.rpcSeq++),
        method,
        params: [`token:${this.secret}`, ...params],
      });

      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: this.port,
          path: '/jsonrpc',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          },
          timeout: 8000,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              if (body.error) {
                const err = new Error(body.error.message || `RPC error ${body.error.code}`);
                err.code = body.error.code;
                reject(err);
              } else {
                resolve(body.result);
              }
            } catch (e) {
              reject(e);
            }
          });
        }
      );
      req.on('timeout', () => req.destroy(new Error('aria2c RPC timeout')));
      req.on('error', reject);
      req.end(payload);
    });
  }

  async call(method, ...params) {
    await this.ensureRunning();
    return this._rpcRaw(method, params);
  }

  async addUri(uri, options = {}) {
    const uris = Array.isArray(uri) ? uri : [uri];
    return this.call('aria2.addUri', uris, options);
  }

  async tellStatus(gid) {
    return this.call('aria2.tellStatus', gid, [
      'gid',
      'status',
      'totalLength',
      'completedLength',
      'downloadSpeed',
      'uploadSpeed',
      'connections',
      'numSeeders',
      'errorCode',
      'errorMessage',
      'followedBy',
      'files',
      'bittorrent',
      'dir',
    ]);
  }

  async pause(gid) {
    try {
      return await this.call('aria2.forcePause', gid);
    } catch {
      return await this.call('aria2.pause', gid);
    }
  }

  async unpause(gid) {
    return this.call('aria2.unpause', gid);
  }

  async removeResult(gid) {
    try {
      await this.call('aria2.removeDownloadResult', gid);
    } catch {
      // ignore
    }
  }

  async remove(gid) {
    try {
      await this.call('aria2.forceRemove', gid);
    } catch {
      // already stopped/not found
    }
    await this.removeResult(gid);
  }

  async shutdown() {
    this.shuttingDown = true;
    const proc = this.proc;
    if (this.ready && proc) {
      try {
        await this._rpcRaw('aria2.forceShutdown', []);
      } catch {
        // ignore
      }
    }
    if (proc && proc.exitCode === null) {
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }
    this.proc = null;
    this.ready = false;
  }
}

module.exports = Aria2Engine;
