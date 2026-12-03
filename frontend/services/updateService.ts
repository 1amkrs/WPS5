import { Linking } from 'react-native';

// Read version from package.json so UI, startup check, and settings stay in sync.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const appPackage = require('../package.json') as { version?: string };

export const CURRENT_APP_VERSION = String(appPackage?.version || '1.1.7').replace(/^v/i, '');
export const GIT_REPO_OWNER = '1amkrs';
export const GIT_REPO_NAME = 'WPS5';
export const GIT_REPO_BRANCH = 'main';

const STORE_API_URL =
  (typeof process !== 'undefined' && process.env?.EXPO_PUBLIC_STORE_API_URL) ||
  'http://localhost:3000';

export interface GitUpdateCheckResult {
  success: boolean;
  repo: string;
  branch: string;
  currentVersion: string;
  latestVersion: string;
  versionUpdateAvailable: boolean;
  commitUpdateAvailable: boolean;
  updateAvailable: boolean;
  currentCommit: string | null;
  latestCommit: string | null;
  behindBy: number;
  compareStatus: string | null;
  commitMessage: string | null;
  releaseUrl: string | null;
  downloadUrl: string;
  error?: string;
}

export function compareVersions(a: string, b: string): number {
  const norm = (val: string) =>
    String(val || '0')
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => parseInt(n, 10) || 0);
  const aParts = norm(a);
  const bParts = norm(b);
  const length = Math.max(aParts.length, bParts.length);

  for (let i = 0; i < length; i++) {
    const aNum = aParts[i] || 0;
    const bNum = bParts[i] || 0;
    if (aNum > bNum) return 1;
    if (aNum < bNum) return -1;
  }
  return 0;
}

async function fetchJsonWithTimeout<T>(url: string, timeoutMs = 8000): Promise<{ ok: boolean; data: T | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, data: null };
    const data = (await res.json()) as T;
    return { ok: true, data };
  } catch {
    return { ok: false, data: null };
  } finally {
    clearTimeout(timer);
  }
}

async function checkDirectFromGitHub(): Promise<GitUpdateCheckResult> {
  const owner = GIT_REPO_OWNER;
  const repo = GIT_REPO_NAME;
  const branch = GIT_REPO_BRANCH;

  const [releaseRes, pkgRes, commitRes] = await Promise.all([
    fetchJsonWithTimeout<{
      tag_name?: string;
      html_url?: string;
      assets?: { name?: string; browser_download_url?: string }[];
    }>(`https://api.github.com/repos/${owner}/${repo}/releases/latest`),
    fetchJsonWithTimeout<{ version?: string }>(
      `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/frontend/package.json`
    ),
    fetchJsonWithTimeout<{ sha?: string; commit?: { message?: string } }>(
      `https://api.github.com/repos/${owner}/${repo}/commits/${branch}`
    ),
  ]);

  if (!releaseRes.ok && !pkgRes.ok && !commitRes.ok) {
    throw new Error('Unable to reach GitHub repository');
  }

  const releaseVersion = releaseRes.data?.tag_name
    ? String(releaseRes.data.tag_name).replace(/^v/i, '')
    : null;
  const remotePkgVersion = pkgRes.data?.version
    ? String(pkgRes.data.version).replace(/^v/i, '')
    : null;

  let latestVersion = CURRENT_APP_VERSION;
  if (releaseVersion && compareVersions(releaseVersion, latestVersion) > 0) {
    latestVersion = releaseVersion;
  }
  if (remotePkgVersion && compareVersions(remotePkgVersion, latestVersion) > 0) {
    latestVersion = remotePkgVersion;
  }

  const versionUpdateAvailable = compareVersions(latestVersion, CURRENT_APP_VERSION) > 0;
  const remoteCommitSha = commitRes.data?.sha || null;
  const commitMessage = commitRes.data?.commit?.message
    ? String(commitRes.data.commit.message).split('\n')[0].trim() || null
    : null;

  let downloadUrl = `https://github.com/${owner}/${repo}`;
  if (releaseRes.data && releaseVersion && compareVersions(releaseVersion, CURRENT_APP_VERSION) > 0) {
    const exeAsset = Array.isArray(releaseRes.data.assets)
      ? releaseRes.data.assets.find((a) => /\.exe$/i.test(String(a?.name || '')))
      : null;
    downloadUrl = exeAsset?.browser_download_url || releaseRes.data.html_url || downloadUrl;
  } else if (versionUpdateAvailable) {
    downloadUrl = `https://github.com/${owner}/${repo}/actions/workflows/build-setup.yml`;
  } else if (releaseRes.data?.html_url) {
    downloadUrl = releaseRes.data.html_url;
  }

  return {
    success: true,
    repo: `${owner}/${repo}`,
    branch,
    currentVersion: CURRENT_APP_VERSION,
    latestVersion,
    versionUpdateAvailable,
    commitUpdateAvailable: false,
    updateAvailable: versionUpdateAvailable,
    currentCommit: null,
    latestCommit: remoteCommitSha ? remoteCommitSha.slice(0, 7) : null,
    behindBy: 0,
    compareStatus: null,
    commitMessage,
    releaseUrl: releaseRes.data?.html_url || null,
    downloadUrl,
  };
}

export async function checkForGitUpdates(): Promise<GitUpdateCheckResult> {
  if (typeof window !== 'undefined' && (window as any).electronAPI?.checkGitUpdates) {
    const ipcRes = await (window as any).electronAPI.checkGitUpdates();
    if (ipcRes?.success) {
      return ipcRes as GitUpdateCheckResult;
    }
    throw new Error(ipcRes?.error || 'Error checking for updates');
  }

  const backendRes = await fetchJsonWithTimeout<GitUpdateCheckResult>(
    `${STORE_API_URL}/api/updates/check?currentVersion=${encodeURIComponent(CURRENT_APP_VERSION)}`,
    6000
  );
  if (backendRes.ok && backendRes.data?.success) {
    return backendRes.data;
  }

  return checkDirectFromGitHub();
}

export function formatUpdateDetails(result: GitUpdateCheckResult): string {
  if (result.versionUpdateAvailable) {
    return `v${result.latestVersion}`;
  }
  if (result.commitUpdateAvailable) {
    const countText =
      result.behindBy > 0
        ? `${result.behindBy} new commit${result.behindBy === 1 ? '' : 's'}`
        : 'New commit available';
    const shaSuffix = result.latestCommit ? ` (${result.latestCommit})` : '';
    return `${countText}${shaSuffix}`;
  }
  return result.latestCommit
    ? `v${result.currentVersion} (${result.latestCommit})`
    : `v${result.currentVersion}`;
}

export async function openUpdateDestination(url: string): Promise<void> {
  if (!url) return;
  if (typeof window !== 'undefined' && (window as any).electronAPI?.openExternalUrl) {
    const res = await (window as any).electronAPI.openExternalUrl(url);
    if (res?.success) return;
  }
  await Linking.openURL(url);
}
