import { useCallback, useEffect, useState } from 'react';
import { Platform } from 'react-native';

export type StoreDownloadStatus =
  | 'downloading'
  | 'paused'
  | 'completed'
  | 'error'
  | 'cancelled';

export interface StoreDownloadItem {
  id: string;
  title: string;
  url: string;
  candidateUris?: string[];
  image?: string | null;
  backgroundImage?: string | null;
  logo?: string | null;
  steamAppId?: number | null;
  sourceName: string;
  fileSizeLabel?: string;
  destPath: string;
  folderPath: string;
  fileName: string;
  bytesDownloaded: number;
  totalBytes: number;
  percent: number;
  speedBps: number;
  peers?: number;
  seeders?: number;
  phase?: string;
  engine?: string;
  status: StoreDownloadStatus;
  error?: string | null;
  launchPath?: string | null;
  createdAt: number;
  completedAt?: number | null;
}

const api = () => (Platform.OS === 'web' && typeof window !== 'undefined' ? (window as any).electronAPI : null);

export function useStoreDownloads() {
  const [downloads, setDownloads] = useState<StoreDownloadItem[]>([]);
  const [downloadDir, setDownloadDir] = useState<string>('');

  const refresh = useCallback(async () => {
    try {
      const res = await api()?.getStoreDownloads?.();
      if (res) {
        setDownloads(Array.isArray(res.downloads) ? res.downloads : []);
        if (res.downloadDir) setDownloadDir(res.downloadDir);
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    refresh();
    const unsub = api()?.onStoreDownloadUpdated?.((payload: any) => {
      if (payload) {
        setDownloads(Array.isArray(payload.downloads) ? payload.downloads : []);
        if (payload.downloadDir) setDownloadDir(payload.downloadDir);
      }
    });
    return () => {
      if (typeof unsub === 'function') unsub();
    };
  }, [refresh]);

  const startDownload = useCallback(async (opts: {
    title: string;
    url?: string;
    uris?: string[];
    image?: string | null;
    backgroundImage?: string | null;
    logo?: string | null;
    steamAppId?: number | null;
    sourceName?: string;
    fileSizeLabel?: string;
  }) => {
    return await api()?.startStoreDownload?.(opts);
  }, []);

  const pauseDownload = useCallback(async (id: string) => api()?.pauseStoreDownload?.(id), []);
  const resumeDownload = useCallback(async (id: string) => api()?.resumeStoreDownload?.(id), []);
  const cancelDownload = useCallback(async (id: string) => api()?.cancelStoreDownload?.(id), []);
  const removeDownload = useCallback(async (id: string) => api()?.removeStoreDownload?.(id), []);
  const prepareDownload = useCallback(async (id: string) => api()?.prepareStoreDownload?.(id), []);
  const openFolder = useCallback(async (id: string) => api()?.openStoreDownloadFolder?.(id), []);
  const selectDownloadDir = useCallback(async () => {
    const res = await api()?.selectStoreDownloadDir?.();
    if (res?.downloadDir) setDownloadDir(res.downloadDir);
    return res;
  }, []);

  const activeDownloads = downloads.filter((d) => d.status === 'downloading' || d.status === 'paused' || d.status === 'error');
  const completedDownloads = downloads.filter((d) => d.status === 'completed');

  return {
    downloads,
    activeDownloads,
    completedDownloads,
    downloadDir,
    refresh,
    startDownload,
    pauseDownload,
    resumeDownload,
    cancelDownload,
    removeDownload,
    prepareDownload,
    openFolder,
    selectDownloadDir,
  };
}
