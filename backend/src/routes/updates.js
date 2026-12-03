import express from 'express';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const router = express.Router();

const DEFAULT_OWNER = '1amkrs';
const DEFAULT_REPO = 'WPS5';
const DEFAULT_BRANCH = 'main';

export function parseGitHubRepo(remoteUrl) {
  if (!remoteUrl || typeof remoteUrl !== 'string') {
    return { owner: DEFAULT_OWNER, repo: DEFAULT_REPO };
  }
  const clean = remoteUrl.trim().replace(/\.git$/i, '');
  const match = clean.match(/github\.com[:/]([^/\s]+)\/([^/\s]+)$/i);
  if (!match) {
    return { owner: DEFAULT_OWNER, repo: DEFAULT_REPO };
  }
  return { owner: match[1], repo: match[2] };
}

export function compareSemver(a, b) {
  const norm = (val) =>
    String(val || '0')
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => parseInt(n, 10) || 0);
  const aParts = norm(a);
  const bParts = norm(b);
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    const av = aParts[i] || 0;
    const bv = bParts[i] || 0;
    if (av > bv) return 1;
    if (av < bv) return -1;
  }
  return 0;
}

function readLocalGitInfo(repoRoot) {
  if (!repoRoot || !fs.existsSync(path.join(repoRoot, '.git'))) {
    return { remoteUrl: null, headSha: null, branch: DEFAULT_BRANCH };
  }
  const runGit = (args) => {
    try {
      return execFileSync('git', args, {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2000,
      }).trim();
    } catch {
      return null;
    }
  };
  const remoteUrl = runGit(['config', '--get', 'remote.origin.url']);
  const headSha = runGit(['rev-parse', 'HEAD']);
  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  return {
    remoteUrl,
    headSha,
    branch: branch && branch !== 'HEAD' ? branch : DEFAULT_BRANCH,
  };
}

function readPackageVersion(frontendPkgPath) {
  try {
    if (fs.existsSync(frontendPkgPath)) {
      const parsed = JSON.parse(fs.readFileSync(frontendPkgPath, 'utf8'));
      if (parsed?.version) return String(parsed.version);
    }
  } catch {
    // ignore invalid json
  }
  return '1.1.7';
}

async function fetchJsonSafe(url, headers = {}) {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'WPS5-Launcher',
        Accept: 'application/vnd.github+json',
        ...headers,
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { ok: false, status: res.status, data: null };
    }
    const data = await res.json();
    return { ok: true, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, error: err?.message || 'Fetch error', data: null };
  }
}

router.get('/check', async (req, res) => {
  try {
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = path.dirname(__filename);
    const repoRoot = path.resolve(__dirname, '..', '..', '..');
    const frontendPkgPath = path.join(repoRoot, 'frontend', 'package.json');

    const requestedVersion =
      typeof req.query.currentVersion === 'string' && req.query.currentVersion.trim()
        ? req.query.currentVersion.trim().replace(/^v/i, '')
        : null;
    const currentVersion = requestedVersion || readPackageVersion(frontendPkgPath);

    const localGit = readLocalGitInfo(repoRoot);
    const { owner, repo } = parseGitHubRepo(localGit.remoteUrl);
    const branch = localGit.branch || DEFAULT_BRANCH;
    const localCommitSha =
      typeof req.query.currentCommit === 'string' && req.query.currentCommit.trim()
        ? req.query.currentCommit.trim()
        : localGit.headSha;

    const [releaseRes, pkgRes, commitRes] = await Promise.all([
      fetchJsonSafe(`https://api.github.com/repos/${owner}/${repo}/releases/latest`),
      fetchJsonSafe(`https://raw.githubusercontent.com/${owner}/${repo}/${branch}/frontend/package.json`, {
        Accept: 'application/json',
      }),
      fetchJsonSafe(`https://api.github.com/repos/${owner}/${repo}/commits/${branch}`),
    ]);

    if (!releaseRes.ok && !pkgRes.ok && !commitRes.ok) {
      return res.status(502).json({
        success: false,
        error: 'Unable to reach GitHub repository',
      });
    }

    const releaseData = releaseRes.ok ? releaseRes.data : null;
    const releaseVersion = releaseData?.tag_name
      ? String(releaseData.tag_name).replace(/^v/i, '')
      : null;
    const remotePkgVersion = pkgRes.ok && pkgRes.data?.version ? String(pkgRes.data.version).replace(/^v/i, '') : null;

    let latestVersion = currentVersion;
    if (releaseVersion && compareSemver(releaseVersion, latestVersion) > 0) {
      latestVersion = releaseVersion;
    }
    if (remotePkgVersion && compareSemver(remotePkgVersion, latestVersion) > 0) {
      latestVersion = remotePkgVersion;
    }

    const versionUpdateAvailable = compareSemver(latestVersion, currentVersion) > 0;

    const remoteCommitSha = commitRes.ok ? commitRes.data?.sha || null : null;
    const commitMessage = commitRes.ok
      ? String(commitRes.data?.commit?.message || '').split('\n')[0].trim() || null
      : null;

    let commitUpdateAvailable = false;
    let behindBy = 0;
    let compareStatus = null;

    if (localCommitSha && remoteCommitSha && localCommitSha !== remoteCommitSha) {
      const compareRes = await fetchJsonSafe(
        `https://api.github.com/repos/${owner}/${repo}/compare/${localCommitSha}...${branch}`
      );
      if (compareRes.ok && compareRes.data) {
        compareStatus = compareRes.data.status || null;
        behindBy = Number(compareRes.data.ahead_by || 0);
        // In compare base...head (local...remote), ahead_by counts commits in remote missing from local.
        if (behindBy > 0 || compareStatus === 'ahead' || compareStatus === 'diverged') {
          commitUpdateAvailable = behindBy > 0;
        }
      }
    }

    const updateAvailable = versionUpdateAvailable || commitUpdateAvailable;

    let downloadUrl = `https://github.com/${owner}/${repo}`;
    if (releaseData && releaseVersion && compareSemver(releaseVersion, currentVersion) > 0) {
      const exeAsset = Array.isArray(releaseData.assets)
        ? releaseData.assets.find((a) => /\.exe$/i.test(String(a?.name || '')))
        : null;
      downloadUrl = exeAsset?.browser_download_url || releaseData.html_url || downloadUrl;
    } else if (versionUpdateAvailable) {
      downloadUrl = `https://github.com/${owner}/${repo}/actions/workflows/build-setup.yml`;
    } else if (commitUpdateAvailable && remoteCommitSha) {
      downloadUrl = `https://github.com/${owner}/${repo}/commit/${remoteCommitSha}`;
    } else if (releaseData?.html_url) {
      downloadUrl = releaseData.html_url;
    }

    res.json({
      success: true,
      repo: `${owner}/${repo}`,
      branch,
      currentVersion,
      latestVersion,
      versionUpdateAvailable,
      commitUpdateAvailable,
      updateAvailable,
      currentCommit: localCommitSha ? localCommitSha.slice(0, 7) : null,
      latestCommit: remoteCommitSha ? remoteCommitSha.slice(0, 7) : null,
      behindBy,
      compareStatus,
      commitMessage,
      releaseUrl: releaseData?.html_url || null,
      downloadUrl,
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err?.message || 'Error checking for updates',
    });
  }
});

export default router;
