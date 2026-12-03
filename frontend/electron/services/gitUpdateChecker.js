const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { fetchBufferWithFallback } = require('./networkHelper');

const DEFAULT_OWNER = '1amkrs';
const DEFAULT_REPO = 'WPS5';
const DEFAULT_BRANCH = 'main';

function parseGitHubRepo(remoteUrl) {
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

function compareSemver(a, b) {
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

function readBuildInfo(buildInfoPath) {
  try {
    if (buildInfoPath && fs.existsSync(buildInfoPath)) {
      return JSON.parse(fs.readFileSync(buildInfoPath, 'utf8'));
    }
  } catch {
    // ignore missing or malformed build-info.json
  }
  return null;
}

async function fetchJsonSafe(url, headers = {}) {
  try {
    const res = await fetchBufferWithFallback(url, {
      timeoutMs: 8000,
      headers: {
        Accept: 'application/vnd.github+json',
        ...headers,
      },
    });
    if (!res.ok) {
      return { ok: false, status: res.status, data: null };
    }
    const data = JSON.parse(res.buffer.toString('utf8'));
    return { ok: true, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, error: err?.message || 'Fetch error', data: null };
  }
}

async function checkGitUpdates({ currentVersion, repoRoot, buildInfoPath } = {}) {
  const cleanCurrentVersion = String(currentVersion || '1.1.7').replace(/^v/i, '');
  const buildInfo = readBuildInfo(buildInfoPath);
  const localGit = readLocalGitInfo(repoRoot);

  const parsedRepo = localGit.remoteUrl
    ? parseGitHubRepo(localGit.remoteUrl)
    : buildInfo?.repo && String(buildInfo.repo).includes('/')
      ? {
          owner: String(buildInfo.repo).split('/')[0],
          repo: String(buildInfo.repo).split('/')[1],
        }
      : { owner: DEFAULT_OWNER, repo: DEFAULT_REPO };

  const owner = parsedRepo.owner || DEFAULT_OWNER;
  const repo = parsedRepo.repo || DEFAULT_REPO;
  const branch = localGit.branch || buildInfo?.branch || DEFAULT_BRANCH;
  const localCommitSha = localGit.headSha || buildInfo?.commitSha || null;

  const [releaseRes, pkgRes, commitRes] = await Promise.all([
    fetchJsonSafe(`https://api.github.com/repos/${owner}/${repo}/releases/latest`),
    fetchJsonSafe(`https://raw.githubusercontent.com/${owner}/${repo}/${branch}/frontend/package.json`, {
      Accept: 'application/json',
    }),
    fetchJsonSafe(`https://api.github.com/repos/${owner}/${repo}/commits/${branch}`),
  ]);

  if (!releaseRes.ok && !pkgRes.ok && !commitRes.ok) {
    return {
      success: false,
      error: 'Unable to reach GitHub repository',
    };
  }

  const releaseData = releaseRes.ok ? releaseRes.data : null;
  const releaseVersion = releaseData?.tag_name
    ? String(releaseData.tag_name).replace(/^v/i, '')
    : null;
  const remotePkgVersion =
    pkgRes.ok && pkgRes.data?.version ? String(pkgRes.data.version).replace(/^v/i, '') : null;

  let latestVersion = cleanCurrentVersion;
  if (releaseVersion && compareSemver(releaseVersion, latestVersion) > 0) {
    latestVersion = releaseVersion;
  }
  if (remotePkgVersion && compareSemver(remotePkgVersion, latestVersion) > 0) {
    latestVersion = remotePkgVersion;
  }

  const versionUpdateAvailable = compareSemver(latestVersion, cleanCurrentVersion) > 0;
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
      if (behindBy > 0) {
        commitUpdateAvailable = true;
      }
    }
  }

  const updateAvailable = versionUpdateAvailable || commitUpdateAvailable;

  let downloadUrl = `https://github.com/${owner}/${repo}`;
  if (releaseData && releaseVersion && compareSemver(releaseVersion, cleanCurrentVersion) > 0) {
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

  return {
    success: true,
    repo: `${owner}/${repo}`,
    branch,
    currentVersion: cleanCurrentVersion,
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
  };
}

module.exports = {
  checkGitUpdates,
  compareSemver,
  parseGitHubRepo,
};
