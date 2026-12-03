import React, { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Linking,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  useWindowDimensions,
} from 'react-native';
import { Image } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import { Ionicons } from '@expo/vector-icons';
import Animated, { FadeIn, FadeInDown } from 'react-native-reanimated';
import PSIcon from './PSIcon';
import { PSIcons } from '@/constants/psIcons';
import { useTranslation } from '@/contexts/LanguageContext';
import { soundService } from '@/services/soundService';
import { toastService } from '@/services/toastService';
import { useSteamDownloads, type SteamDownloadItem } from '@/hooks/useSteamDownloads';
import { useStoreDownloads, type StoreDownloadItem } from '@/hooks/useStoreDownloads';
import { fetchAggregatedGameMetadata } from '@/services/metadataAggregator';

type DownloadFilter = 'all' | 'active' | 'completed' | 'issues';
type FocusZone = 'header' | 'tabs' | 'list' | 'empty';

interface DownloadsViewProps {
  visible: boolean;
  onClose: () => void;
  onOpenStoreSettings?: () => void;
  onOpenStore?: () => void;
}

const FILTER_ORDER: DownloadFilter[] = ['all', 'active', 'completed', 'issues'];

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  const kb = bytes / 1024;
  return `${Math.round(kb)} KB`;
}

function formatSpeedBps(bps: number): string {
  if (!bps || bps <= 0) return '';
  const mbps = bps / (1024 * 1024);
  if (mbps >= 1) return `${mbps.toFixed(1)} MB/s`;
  const kbps = bps / 1024;
  return `${Math.round(kbps)} KB/s`;
}

function formatSteamSpeed(speedMbps: number): string {
  if (!speedMbps || speedMbps <= 0) return '';
  if (speedMbps >= 1) return `${speedMbps.toFixed(1)} Mbps`;
  return `${Math.round(speedMbps * 1000)} Kbps`;
}

function formatTimeRemaining(bytesRemaining: number, speedBps: number): string {
  if (!speedBps || speedBps <= 0 || !bytesRemaining || bytesRemaining <= 0) return '--';
  const seconds = Math.ceil(bytesRemaining / speedBps);
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (mins < 60) return `${mins}m ${secs}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

async function openUriExternally(url: string) {
  if (!url) return;
  try {
    if (Platform.OS === 'web' && (window as any).electronAPI?.openExternalUrl) {
      const res = await (window as any).electronAPI.openExternalUrl(url);
      if (res?.success) return;
    }
  } catch {
    // fallback below
  }
  Linking.openURL(url).catch(() => {});
}

export default function DownloadsView({
  visible,
  onClose,
  onOpenStoreSettings,
  onOpenStore,
}: DownloadsViewProps) {
  const { width: winW, height: winH } = useWindowDimensions();
  const { language } = useTranslation();
  const scale = Math.min(Math.max(Math.max(winW / 1920, winH / 1080), 0.65), 1.25);
  const s = (v: number) => Math.round(v * scale);

  const {
    downloads: steamActive,
    completedDownloads: steamCompleted,
    dismissCompletion: dismissSteamCompletion,
  } = useSteamDownloads(2000);

  const {
    activeDownloads: storeActive,
    completedDownloads: storeCompleted,
    downloads: allStoreDownloads,
    downloadDir,
    pauseDownload,
    resumeDownload,
    cancelDownload,
    removeDownload,
    prepareDownload,
    openFolder,
    selectDownloadDir,
  } = useStoreDownloads();

  const [filter, setFilter] = useState<DownloadFilter>('all');
  const [addingId, setAddingId] = useState<string | null>(null);
  const [preparingId, setPreparingId] = useState<string | null>(null);

  const [focusZone, setFocusZone] = useState<FocusZone>('tabs');
  const [headerIdx, setHeaderIdx] = useState(0); // 0=Change Folder, 1=Store & Download Settings
  const [listRowIdx, setListRowIdx] = useState(0);
  const [listColIdx, setListColIdx] = useState(0);
  const [emptyIdx, setEmptyIdx] = useState(0); // 0=Browse Store, 1=Configure Sources

  const headerMaxIdx = onOpenStoreSettings ? 1 : 0;
  const emptyActions = useMemo(() => {
    const acts: Array<'store' | 'settings'> = [];
    if (onOpenStore) acts.push('store');
    if (onOpenStoreSettings) acts.push('settings');
    return acts;
  }, [onOpenStore, onOpenStoreSettings]);

  const storeQueuedOrDownloading = useMemo(
    () => storeActive.filter((d) => d.status === 'downloading' || d.status === 'paused'),
    [storeActive]
  );

  const storeIssues = useMemo(
    () => allStoreDownloads.filter((d) => d.status === 'error' || d.status === 'cancelled'),
    [allStoreDownloads]
  );

  const counts = useMemo(
    () => ({
      all: steamActive.length + storeActive.length + steamCompleted.length + storeCompleted.length + storeIssues.filter((i) => !storeActive.some((a) => a.id === i.id)).length,
      active: steamActive.length + storeQueuedOrDownloading.length,
      completed: steamCompleted.length + storeCompleted.length,
      issues: storeIssues.length,
    }),
    [steamActive.length, storeActive, steamCompleted.length, storeCompleted.length, storeQueuedOrDownloading.length, storeIssues]
  );

  const visibleSteamActive = filter === 'all' || filter === 'active' ? steamActive : [];
  const visibleSteamCompleted = filter === 'all' || filter === 'completed' ? steamCompleted : [];

  const visibleStoreRows = useMemo(() => {
    if (filter === 'active') return storeQueuedOrDownloading;
    if (filter === 'completed') return storeCompleted;
    if (filter === 'issues') return storeIssues;
    const activeNonError = storeActive.filter((d) => d.status !== 'error');
    const seen = new Set<string>();
    const combined: StoreDownloadItem[] = [];
    for (const list of [activeNonError, storeIssues, storeCompleted]) {
      for (const item of list) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          combined.push(item);
        }
      }
    }
    return combined;
  }, [filter, storeActive, storeQueuedOrDownloading, storeCompleted, storeIssues]);

  const totalRows = visibleSteamActive.length + visibleStoreRows.length + visibleSteamCompleted.length;
  const hasAnyRows = totalRows > 0;

  useEffect(() => {
    if (visible) {
      setFocusZone(hasAnyRows ? 'list' : emptyActions.length > 0 ? 'empty' : 'tabs');
      setListRowIdx(0);
      setListColIdx(0);
      setEmptyIdx(0);
    }
  }, [visible]);

  useEffect(() => {
    if (listRowIdx >= totalRows && totalRows > 0) {
      setListRowIdx(totalRows - 1);
      setListColIdx(0);
    }
  }, [totalRows, listRowIdx]);

  const getStoreRowActions = (dl: StoreDownloadItem) => {
    if (dl.status === 'downloading') return ['pause', 'cancel'] as const;
    if (dl.status === 'paused') return ['resume', 'cancel'] as const;
    if (dl.status === 'error' || dl.status === 'cancelled') {
      return dl.url ? (['retry', 'openLink', 'remove'] as const) : (['retry', 'remove'] as const);
    }
    return ['addToLibrary', 'prepare', 'openFolder', 'remove'] as const;
  };

  const getRowActionCount = (rowIdx: number): number => {
    if (rowIdx < visibleSteamActive.length) return 0;
    const storeIdx = rowIdx - visibleSteamActive.length;
    if (storeIdx < visibleStoreRows.length) {
      return getStoreRowActions(visibleStoreRows[storeIdx]).length;
    }
    return 1; // steamCompleted dismiss
  };

  const handlePrepare = async (dl: StoreDownloadItem) => {
    if (preparingId === dl.id) return;
    setPreparingId(dl.id);
    try {
      const res = await prepareDownload(dl.id);
      if (res?.success) {
        soundService.playActivation?.();
        if (res.extracted && res.detectedExe) {
          toastService.show(res.isInstaller ? 'Archive extracted and installer detected' : 'Archive extracted and executable detected');
        } else if (res.detectedExe) {
          toastService.show(res.isInstaller ? 'Setup installer detected' : 'Executable detected');
        } else {
          toastService.show('No standalone .exe found yet — open folder to inspect');
        }
      } else {
        toastService.show(res?.error || 'Could not inspect download folder');
      }
    } catch {
      toastService.show('Could not prepare download');
    } finally {
      setPreparingId(null);
    }
  };

  const handleAddToLibrary = async (dl: StoreDownloadItem) => {
    if (addingId === dl.id) return;
    setAddingId(dl.id);
    try {
      let launchPath = dl.launchPath || dl.destPath;
      if (!dl.launchPath && Platform.OS === 'web' && (window as any).electronAPI?.prepareStoreDownload) {
        const prep = await prepareDownload(dl.id);
        if (prep?.success && prep.launchPath) launchPath = prep.launchPath;
      }

      const meta = await fetchAggregatedGameMetadata({
        title: dl.title,
        steamAppId: dl.steamAppId ?? undefined,
        platform: 'PC',
        language,
        includeArt: true,
      });
      const appToSave: any = {
        title: dl.title,
        path: launchPath,
        type: 'game',
        platform: 'PC',
        image: meta.image || dl.image || '',
        backgroundImage: meta.backgroundImage || dl.backgroundImage || undefined,
        logo: meta.logo || dl.logo || undefined,
        description: meta.description || undefined,
        rating: meta.rating,
        publisher: meta.publisher,
        genres: meta.genres,
        releaseDate: meta.releaseDate,
        youtubeId: meta.youtubeId,
        playtimeMinutes: 0,
        playtime_forever: 0,
      };
      if (Platform.OS === 'web' && (window as any).electronAPI?.saveApp) {
        await (window as any).electronAPI.saveApp(appToSave);
        soundService.playActivation?.();
        toastService.show(`${dl.title} added to library`);
      } else {
        toastService.show('Library saving requires the desktop app');
      }
    } catch {
      toastService.show('Could not add to library');
    } finally {
      setAddingId(null);
    }
  };

  useEffect(() => {
    if (!visible || Platform.OS !== 'web') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'b' || e.key === 'B' || e.key === 'Backspace') {
        e.preventDefault();
        e.stopPropagation();
        soundService.playBack?.();
        onClose();
        return;
      }

      if (e.key === 'q' || e.key === 'Q' || e.key === 'e' || e.key === 'E') {
        e.preventDefault();
        e.stopPropagation();
        const dir = e.key === 'q' || e.key === 'Q' ? -1 : 1;
        setFilter((prev) => FILTER_ORDER[(FILTER_ORDER.indexOf(prev) + dir + FILTER_ORDER.length) % FILTER_ORDER.length]);
        soundService.playNavigation?.();
        return;
      }

      if (e.key === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        if (focusZone === 'header') {
          setHeaderIdx((p) => Math.min(p + 1, headerMaxIdx));
        } else if (focusZone === 'tabs') {
          setFilter((prev) => FILTER_ORDER[(FILTER_ORDER.indexOf(prev) + 1) % FILTER_ORDER.length]);
        } else if (focusZone === 'empty' && emptyActions.length > 0) {
          setEmptyIdx((p) => Math.min(p + 1, emptyActions.length - 1));
        } else if (focusZone === 'list') {
          const maxCol = Math.max(0, getRowActionCount(listRowIdx) - 1);
          setListColIdx((p) => Math.min(p + 1, maxCol));
        }
        soundService.playNavigation?.();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        e.stopPropagation();
        if (focusZone === 'header') {
          setHeaderIdx((p) => Math.max(p - 1, 0));
        } else if (focusZone === 'tabs') {
          setFilter((prev) => FILTER_ORDER[(FILTER_ORDER.indexOf(prev) - 1 + FILTER_ORDER.length) % FILTER_ORDER.length]);
        } else if (focusZone === 'empty') {
          setEmptyIdx((p) => Math.max(p - 1, 0));
        } else if (focusZone === 'list') {
          setListColIdx((p) => Math.max(p - 1, 0));
        }
        soundService.playNavigation?.();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        if (focusZone === 'header') {
          setFocusZone('tabs');
        } else if (focusZone === 'tabs') {
          if (hasAnyRows) {
            setFocusZone('list');
            setListRowIdx(0);
            setListColIdx(0);
          } else if (emptyActions.length > 0) {
            setFocusZone('empty');
            setEmptyIdx(0);
          }
        } else if (focusZone === 'list') {
          if (listRowIdx < totalRows - 1) {
            setListRowIdx((p) => p + 1);
            setListColIdx(0);
          }
        }
        soundService.playNavigation?.();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        if (focusZone === 'tabs') {
          setFocusZone('header');
        } else if (focusZone === 'empty') {
          setFocusZone('tabs');
        } else if (focusZone === 'list') {
          if (listRowIdx > 0) {
            setListRowIdx((p) => p - 1);
            setListColIdx(0);
          } else {
            setFocusZone('tabs');
          }
        }
        soundService.playNavigation?.();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        if (focusZone === 'header') {
          if (headerIdx === 0) selectDownloadDir();
          else if (headerIdx === 1 && onOpenStoreSettings) {
            onClose();
            onOpenStoreSettings();
          }
        } else if (focusZone === 'empty') {
          const act = emptyActions[emptyIdx];
          if (act === 'store' && onOpenStore) {
            onClose();
            onOpenStore();
          } else if (act === 'settings' && onOpenStoreSettings) {
            onClose();
            onOpenStoreSettings();
          }
        } else if (focusZone === 'list') {
          const storeIdx = listRowIdx - visibleSteamActive.length;
          if (storeIdx >= 0 && storeIdx < visibleStoreRows.length) {
            const dl = visibleStoreRows[storeIdx];
            const actions = getStoreRowActions(dl);
            const act = actions[Math.min(listColIdx, actions.length - 1)];
            if (act === 'pause') pauseDownload(dl.id);
            else if (act === 'resume' || act === 'retry') resumeDownload(dl.id);
            else if (act === 'cancel') cancelDownload(dl.id);
            else if (act === 'openLink' && dl.url) openUriExternally(dl.url);
            else if (act === 'addToLibrary') handleAddToLibrary(dl);
            else if (act === 'prepare') handlePrepare(dl);
            else if (act === 'openFolder') openFolder(dl.id);
            else if (act === 'remove') removeDownload(dl.id);
          } else {
            const steamDoneIdx = listRowIdx - visibleSteamActive.length - visibleStoreRows.length;
            const steamDone = visibleSteamCompleted[steamDoneIdx];
            if (steamDone) dismissSteamCompletion(steamDone.appId);
          }
        }
        soundService.playActivation?.();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [
    visible,
    onClose,
    focusZone,
    headerIdx,
    headerMaxIdx,
    listRowIdx,
    listColIdx,
    emptyIdx,
    emptyActions,
    hasAnyRows,
    totalRows,
    visibleSteamActive.length,
    visibleStoreRows,
    visibleSteamCompleted,
    onOpenStore,
    onOpenStoreSettings,
  ]);

  const renderSteamCard = (item: SteamDownloadItem, rowIndex: number) => {
    const bytesRemaining = Math.max(0, (item.bytesToDownload || 0) - (item.bytesDownloaded || 0));
    const speedBytesPerSec = item.downloadSpeed > 0 ? (item.downloadSpeed * 1_000_000) / 8 : 0;
    const eta = formatTimeRemaining(bytesRemaining, speedBytesPerSec);
    const isRowFocused = focusZone === 'list' && listRowIdx === rowIndex;

    return (
      <View
        key={`steam_${item.appId}`}
        style={[styles.rowCard, isRowFocused && styles.rowCardFocused, { padding: s(18), gap: s(18) }]}
      >
        <View style={[styles.thumbBox, styles.thumbFallback, { width: s(148), height: s(84) }]}>
          <Ionicons name="logo-steam" size={s(30)} color="rgba(255,255,255,0.65)" />
        </View>

        <View style={{ flex: 1, gap: s(8) }}>
          <View style={styles.rowHeader}>
            <Text style={[styles.rowTitle, { fontSize: s(18) }]} numberOfLines={1}>{item.name}</Text>
            <View style={styles.badge}>
              <Text style={[styles.badgeText, { fontSize: s(11) }]}>STEAM</Text>
            </View>
            {item.paused ? (
              <View style={[styles.statusBadge, styles.statusPaused]}>
                <Ionicons name="pause" size={s(10)} color="rgba(255,255,255,0.72)" />
                <Text style={[styles.statusBadgeText, styles.statusPausedText, { fontSize: s(11) }]}>Paused</Text>
              </View>
            ) : null}
          </View>

          <View style={[styles.progressTrack, { height: Math.max(2, s(2)) }]}>
            <View style={[styles.progressFill, { width: `${Math.min(100, Math.max(0, item.percent || 0))}%` }]} />
          </View>

          <View style={styles.metaFooter}>
            <Text style={[styles.metaText, { fontSize: s(13) }]}>
              {(item.percent || 0).toFixed(1)}% · {formatBytes(item.bytesDownloaded)} / {formatBytes(item.bytesToDownload)}
              {item.downloadSpeed > 0 ? ` · ${formatSteamSpeed(item.downloadSpeed)}` : ''}
              {eta !== '--' ? ` · ${eta} left` : ''}
            </Text>
          </View>
        </View>
      </View>
    );
  };

  const renderStoreCard = (dl: StoreDownloadItem, rowIndex: number) => {
    const isDownloading = dl.status === 'downloading';
    const isPaused = dl.status === 'paused';
    const isCompleted = dl.status === 'completed';
    const isError = dl.status === 'error';
    const remaining = Math.max(0, (dl.totalBytes || 0) - (dl.bytesDownloaded || 0));
    const eta = isDownloading ? formatTimeRemaining(remaining, dl.speedBps) : '--';
    const isRowFocused = focusZone === 'list' && listRowIdx === rowIndex;
    const rowActions = getStoreRowActions(dl);
    const colFocused = (actionName: string) => isRowFocused && rowActions[listColIdx] === actionName;

    const statusLabel = isPaused
      ? 'Paused'
      : isCompleted
        ? 'Completed'
        : isError
          ? 'Failed'
          : dl.status === 'cancelled'
            ? 'Cancelled'
            : null;

    const statusStyle = isCompleted
      ? styles.statusDone
      : isPaused
        ? styles.statusPaused
        : styles.statusError;

    const displaySavedName = dl.launchPath
      ? dl.launchPath.split(/[\\/]/).pop()
      : dl.fileName || dl.folderPath;

    return (
      <View
        key={dl.id}
        style={[styles.rowCard, isRowFocused && styles.rowCardFocused, { padding: s(18), gap: s(18) }]}
      >
        {dl.image ? (
          <Image source={{ uri: dl.image }} style={[styles.thumbBox, { width: s(148), height: s(84) }]} contentFit="cover" />
        ) : (
          <View style={[styles.thumbBox, styles.thumbFallback, { width: s(148), height: s(84) }]}>
            <Ionicons name="cloud-download-outline" size={s(28)} color="rgba(255,255,255,0.5)" />
          </View>
        )}

        <View style={{ flex: 1, gap: s(8) }}>
          <View style={styles.rowHeader}>
            <Text style={[styles.rowTitle, { fontSize: s(18) }]} numberOfLines={1}>{dl.title}</Text>
            <View style={styles.badge}>
              <Text style={[styles.badgeText, { fontSize: s(11) }]}>{dl.sourceName || 'STORE'}</Text>
            </View>
            {statusLabel ? (
              <View style={[styles.statusBadge, statusStyle]}>
                <Ionicons
                  name={
                    isCompleted
                      ? 'checkmark'
                      : isPaused
                        ? 'pause'
                        : isError
                          ? 'alert-circle-outline'
                          : 'close'
                  }
                  size={s(11)}
                  color={isCompleted ? '#FFFFFF' : isPaused ? 'rgba(255,255,255,0.72)' : '#FF8FA3'}
                />
                <Text
                  style={[
                    styles.statusBadgeText,
                    isPaused && styles.statusPausedText,
                    (isError || dl.status === 'cancelled') && styles.statusErrorText,
                    { fontSize: s(11) },
                  ]}
                >
                  {statusLabel}
                </Text>
              </View>
            ) : null}
          </View>

          <View style={[styles.progressTrack, { height: Math.max(2, s(2)) }]}>
            <View
              style={[
                styles.progressFill,
                isPaused && { opacity: 0.55 },
                isError && { opacity: 0.35 },
                { width: `${Math.min(100, Math.max(isCompleted ? 100 : 0, dl.percent || 0))}%` },
              ]}
            />
          </View>

          <View style={styles.metaFooter}>
            {isError ? (
              <Text style={[styles.errorText, { fontSize: s(13) }]} numberOfLines={1}>
                {dl.error || 'Download failed'} {dl.error?.includes('403') ? '— site blocked direct fetch; use Open Link' : ''}
              </Text>
            ) : (
              <Text style={[styles.metaText, { fontSize: s(13) }]} numberOfLines={1}>
                {isCompleted
                  ? `${formatBytes(dl.totalBytes || dl.bytesDownloaded)} · ${dl.launchPath ? `Executable: ${displaySavedName}` : `Saved: ${displaySavedName}`}`
                  : dl.phase === 'resolving'
                    ? `Resolving mirror link...${dl.fileSizeLabel ? ` (${dl.fileSizeLabel})` : ''}`
                    : dl.phase === 'metadata' && (!dl.totalBytes || dl.totalBytes <= 0)
                      ? `Connecting to peers & fetching metadata...${dl.peers ? ` · ${dl.peers} peers` : ''}${dl.fileSizeLabel ? ` (${dl.fileSizeLabel})` : ''}`
                      : `${(dl.percent || 0).toFixed(1)}% · ${formatBytes(dl.bytesDownloaded)}${
                          dl.totalBytes > 0 ? ` / ${formatBytes(dl.totalBytes)}` : dl.fileSizeLabel ? ` (${dl.fileSizeLabel})` : ''
                        }${dl.speedBps > 0 ? ` · ${formatSpeedBps(dl.speedBps)}` : ''}${dl.peers ? ` · ${dl.peers} peers` : ''}${eta !== '--' ? ` · ${eta} left` : ''}`}
              </Text>
            )}
          </View>
        </View>

        <View style={[styles.actionsCol, { gap: s(8) }]}>
          {isDownloading && (
            <>
              <TouchableOpacity
                style={[styles.btnSecondary, colFocused('pause') && styles.controlFocused, { height: s(40), paddingHorizontal: s(14) }]}
                onPress={() => pauseDownload(dl.id)}
              >
                <Ionicons name="pause" size={s(16)} color="#FFF" />
                <Text style={[styles.btnSecondaryText, { fontSize: s(13) }]}>Pause</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.btnDanger, colFocused('cancel') && styles.controlFocused, { height: s(40), paddingHorizontal: s(14) }]}
                onPress={() => cancelDownload(dl.id)}
              >
                <Ionicons name="close" size={s(16)} color="#FF6B81" />
                <Text style={[styles.btnDangerText, { fontSize: s(13) }]}>Cancel</Text>
              </TouchableOpacity>
            </>
          )}

          {isPaused && (
            <>
              <TouchableOpacity
                style={[styles.btnSecondary, colFocused('resume') && styles.controlFocused, { height: s(40), paddingHorizontal: s(14) }]}
                onPress={() => resumeDownload(dl.id)}
              >
                <Ionicons name="play" size={s(16)} color="#FFF" />
                <Text style={[styles.btnSecondaryText, { fontSize: s(13) }]}>Resume</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.btnDanger, colFocused('cancel') && styles.controlFocused, { height: s(40), paddingHorizontal: s(14) }]}
                onPress={() => cancelDownload(dl.id)}
              >
                <Ionicons name="close" size={s(16)} color="#FF6B81" />
                <Text style={[styles.btnDangerText, { fontSize: s(13) }]}>Cancel</Text>
              </TouchableOpacity>
            </>
          )}

          {(isError || dl.status === 'cancelled') && (
            <>
              <TouchableOpacity
                style={[styles.btnSecondary, colFocused('retry') && styles.controlFocused, { height: s(40), paddingHorizontal: s(14) }]}
                onPress={() => resumeDownload(dl.id)}
              >
                <Ionicons name="refresh" size={s(16)} color="#FFF" />
                <Text style={[styles.btnSecondaryText, { fontSize: s(13) }]}>Retry</Text>
              </TouchableOpacity>
              {dl.url ? (
                <TouchableOpacity
                  style={[styles.btnSecondary, colFocused('openLink') && styles.controlFocused, { height: s(40), paddingHorizontal: s(14) }]}
                  onPress={() => openUriExternally(dl.url)}
                >
                  <Ionicons name="open-outline" size={s(16)} color="#FFF" />
                  <Text style={[styles.btnSecondaryText, { fontSize: s(13) }]}>Open Link</Text>
                </TouchableOpacity>
              ) : null}
              <TouchableOpacity
                style={[styles.btnDanger, colFocused('remove') && styles.controlFocused, { height: s(40), paddingHorizontal: s(12) }]}
                onPress={() => removeDownload(dl.id)}
              >
                <Ionicons name="trash-outline" size={s(16)} color="#FF6B81" />
              </TouchableOpacity>
            </>
          )}

          {isCompleted && (
            <>
              <TouchableOpacity
                style={[styles.btnSecondary, colFocused('addToLibrary') && styles.controlFocused, { height: s(40), paddingHorizontal: s(14) }]}
                onPress={() => handleAddToLibrary(dl)}
                disabled={addingId === dl.id}
              >
                {addingId === dl.id ? (
                  <ActivityIndicator size="small" color="#FFF" />
                ) : (
                  <Ionicons name="add-circle-outline" size={s(16)} color="#FFFFFF" />
                )}
                <Text style={[styles.btnSecondaryText, { fontSize: s(13) }]}>Add to Library</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.btnSecondary, colFocused('prepare') && styles.controlFocused, { height: s(40), paddingHorizontal: s(14) }]}
                onPress={() => handlePrepare(dl)}
                disabled={preparingId === dl.id}
              >
                {preparingId === dl.id ? (
                  <ActivityIndicator size="small" color="#FFF" />
                ) : (
                  <Ionicons name="construct-outline" size={s(16)} color="#FFF" />
                )}
                <Text style={[styles.btnSecondaryText, { fontSize: s(13) }]}>
                  {dl.launchPath ? 'Re-scan EXE' : 'Extract / EXE'}
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.btnSecondary, colFocused('openFolder') && styles.controlFocused, { height: s(40), paddingHorizontal: s(14) }]}
                onPress={() => openFolder(dl.id)}
              >
                <Ionicons name="folder-open-outline" size={s(16)} color="#FFF" />
                <Text style={[styles.btnSecondaryText, { fontSize: s(13) }]}>Folder</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.btnDanger, colFocused('remove') && styles.controlFocused, { height: s(40), paddingHorizontal: s(12) }]}
                onPress={() => removeDownload(dl.id)}
              >
                <Ionicons name="trash-outline" size={s(16)} color="#FF6B81" />
              </TouchableOpacity>
            </>
          )}
        </View>
      </View>
    );
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.root}>
        <LinearGradient
          colors={['#0B1222', '#070B16', '#04060D']}
          locations={[0, 0.45, 1]}
          style={StyleSheet.absoluteFill}
        />

        {/* Top Header */}
        <Animated.View entering={FadeIn.duration(220)} style={[styles.header, { paddingHorizontal: s(64), paddingTop: s(34), paddingBottom: s(20) }]}>
          <View style={[styles.headerLeft, { gap: s(18) }]}>
            <TouchableOpacity style={[styles.backBtn, { width: s(44), height: s(44), borderRadius: s(22) }]} onPress={onClose}>
              <Ionicons name="arrow-back" size={s(20)} color="#FFF" />
            </TouchableOpacity>
            <View>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: s(12) }}>
                <Text style={[styles.pageTitle, { fontSize: s(32) }]}>Downloads</Text>
                {counts.active > 0 ? (
                  <View style={styles.activeCountPill}>
                    <Text style={[styles.activeCountText, { fontSize: s(12) }]}>{counts.active} active</Text>
                  </View>
                ) : null}
              </View>
              <Text style={[styles.pageSub, { fontSize: s(13) }]} numberOfLines={1}>
                Destination: {downloadDir || 'Downloads / WPS5 Downloads'}
              </Text>
            </View>
          </View>

          <View style={[styles.headerRight, { gap: s(10) }]}>
            <TouchableOpacity
              style={[
                styles.btnSecondary,
                focusZone === 'header' && headerIdx === 0 && styles.controlFocused,
                { height: s(42), paddingHorizontal: s(16) },
              ]}
              onPress={() => selectDownloadDir()}
            >
              <Ionicons name="folder-open-outline" size={s(17)} color="#FFF" />
              <Text style={[styles.btnSecondaryText, { fontSize: s(14) }]}>Change Folder</Text>
            </TouchableOpacity>

            {onOpenStoreSettings ? (
              <TouchableOpacity
                style={[
                  styles.btnSecondary,
                  focusZone === 'header' && headerIdx === 1 && styles.controlFocused,
                  { height: s(42), paddingHorizontal: s(16) },
                ]}
                onPress={() => {
                  onClose();
                  onOpenStoreSettings();
                }}
              >
                <Ionicons name="settings-outline" size={s(17)} color="#FFF" />
                <Text style={[styles.btnSecondaryText, { fontSize: s(14) }]}>Store & Download Settings</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        </Animated.View>

        {/* Tabs */}
        <View style={[styles.tabsRow, { paddingHorizontal: s(64), marginBottom: s(18), gap: s(10) }]}>
          {([
            { id: 'all', label: `All (${counts.all})`, icon: 'albums-outline' },
            { id: 'active', label: `Active (${counts.active})`, icon: 'cloud-download-outline' },
            { id: 'completed', label: `Completed (${counts.completed})`, icon: 'checkmark-circle-outline' },
            { id: 'issues', label: `Issues (${counts.issues})`, icon: 'alert-circle-outline' },
          ] as Array<{ id: DownloadFilter; label: string; icon: keyof typeof Ionicons.glyphMap }>).map((tab) => {
            const active = filter === tab.id;
            const tabCtrlFocused = focusZone === 'tabs' && active;
            return (
              <TouchableOpacity
                key={tab.id}
                onPress={() => {
                  setFilter(tab.id);
                  setFocusZone('tabs');
                  soundService.playNavigation?.();
                }}
                style={[
                  styles.tabPill,
                  active && styles.tabPillActive,
                  tabCtrlFocused && styles.tabFocused,
                  { height: s(38), paddingHorizontal: s(16) },
                ]}
              >
                <Ionicons name={tab.icon} size={s(15)} color={active ? '#0A0E1A' : 'rgba(255,255,255,0.75)'} />
                <Text style={[styles.tabText, active && styles.tabTextActive, { fontSize: s(13) }]}>{tab.label}</Text>
              </TouchableOpacity>
            );
          })}
        </View>

        {/* Queue Content */}
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ paddingHorizontal: s(64), paddingBottom: s(90), gap: s(12) }}
          showsVerticalScrollIndicator={false}
        >
          {!hasAnyRows ? (
            <Animated.View entering={FadeInDown.duration(280)} style={[styles.emptyCard, { paddingVertical: s(64), paddingHorizontal: s(32), marginTop: s(20) }]}>
              <Ionicons name="cloud-download-outline" size={s(48)} color="rgba(255,255,255,0.22)" />
              <Text style={[styles.emptyTitle, { fontSize: s(20), marginTop: s(14) }]}>
                {filter === 'all' ? 'No downloads yet' : `No ${filter} downloads`}
              </Text>
              <Text style={[styles.emptySub, { fontSize: s(14), marginTop: s(6), maxWidth: s(520) }]}>
                Add your external JSON sources in Store & Download Settings, then start any download from the PlayStation Store catalog.
              </Text>
              <View style={{ flexDirection: 'row', gap: s(12), marginTop: s(22) }}>
                {onOpenStore ? (
                  <TouchableOpacity
                    style={[
                      styles.btnSecondary,
                      focusZone === 'empty' && emptyActions[emptyIdx] === 'store' && styles.controlFocused,
                      { height: s(44), paddingHorizontal: s(20) },
                    ]}
                    onPress={() => {
                      onClose();
                      onOpenStore();
                    }}
                  >
                    <Ionicons name="bag-handle-outline" size={s(18)} color="#FFF" />
                    <Text style={[styles.btnSecondaryText, { fontSize: s(15) }]}>Browse Store</Text>
                  </TouchableOpacity>
                ) : null}
                {onOpenStoreSettings ? (
                  <TouchableOpacity
                    style={[
                      styles.btnSecondary,
                      focusZone === 'empty' && emptyActions[emptyIdx] === 'settings' && styles.controlFocused,
                      { height: s(44), paddingHorizontal: s(20) },
                    ]}
                    onPress={() => {
                      onClose();
                      onOpenStoreSettings();
                    }}
                  >
                    <Ionicons name="settings-outline" size={s(18)} color="#FFF" />
                    <Text style={[styles.btnSecondaryText, { fontSize: s(15) }]}>Configure Sources</Text>
                  </TouchableOpacity>
                ) : null}
              </View>
            </Animated.View>
          ) : (
            <>
              {visibleSteamActive.map((item, idx) => renderSteamCard(item, idx))}
              {visibleStoreRows.map((dl, idx) => renderStoreCard(dl, visibleSteamActive.length + idx))}
              {visibleSteamCompleted.map((item, idx) => {
                const rowIdx = visibleSteamActive.length + visibleStoreRows.length + idx;
                const isRowFocused = focusZone === 'list' && listRowIdx === rowIdx;
                return (
                  <View
                    key={`steam_done_${item.appId}`}
                    style={[styles.rowCard, isRowFocused && styles.rowCardFocused, { padding: s(18), gap: s(18) }]}
                  >
                    <View style={[styles.thumbBox, styles.thumbFallback, { width: s(148), height: s(84) }]}>
                      <Ionicons name="checkmark-circle" size={s(28)} color="#4CD964" />
                    </View>
                    <View style={{ flex: 1, gap: s(6) }}>
                      <View style={styles.rowHeader}>
                        <Text style={[styles.rowTitle, { fontSize: s(18) }]} numberOfLines={1}>{item.name}</Text>
                        <View style={styles.badge}>
                          <Text style={[styles.badgeText, { fontSize: s(11) }]}>STEAM</Text>
                        </View>
                        <View style={[styles.statusBadge, styles.statusDone]}>
                          <Ionicons name="checkmark" size={s(11)} color="#FFFFFF" />
                          <Text style={[styles.statusBadgeText, { fontSize: s(11) }]}>Completed</Text>
                        </View>
                      </View>
                      <Text style={[styles.metaText, { fontSize: s(13) }]}>Installed via Steam</Text>
                    </View>
                    <TouchableOpacity
                      style={[styles.btnSecondary, isRowFocused && styles.controlFocused, { height: s(40), paddingHorizontal: s(14) }]}
                      onPress={() => dismissSteamCompletion(item.appId)}
                    >
                      <Text style={[styles.btnSecondaryText, { fontSize: s(13) }]}>Dismiss</Text>
                    </TouchableOpacity>
                  </View>
                );
              })}
            </>
          )}
        </ScrollView>

        {/* Footer Controls */}
        <View style={[styles.footer, { paddingHorizontal: s(64), paddingVertical: s(18) }]}>
          <TouchableOpacity style={styles.hintRow} onPress={onClose}>
            <PSIcon char={PSIcons.circle} size={s(18)} color="#FFF" />
            <Text style={[styles.hintText, { fontSize: s(14) }]}>Back</Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: '#050811',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(255,255,255,0.07)',
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
  },
  headerRight: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  backBtn: {
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.14)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  pageTitle: {
    color: '#FFF',
    fontFamily: 'SSTLight',
    letterSpacing: -0.4,
  },
  pageSub: {
    color: 'rgba(255,255,255,0.52)',
    fontFamily: 'SSTLight',
    marginTop: 2,
  },
  activeCountPill: {
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.2)',
    paddingHorizontal: 10,
    paddingVertical: 3,
  },
  activeCountText: {
    color: '#FFFFFF',
    fontFamily: 'SSTMedium',
  },
  tabsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingTop: 18,
  },
  tabPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: 'rgba(255,255,255,0.06)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.12)',
  },
  tabPillActive: {
    backgroundColor: '#FFFFFF',
    borderColor: '#FFFFFF',
  },
  tabFocused: {
    borderWidth: 2,
    borderColor: '#4fc3f7',
  },
  tabText: {
    color: 'rgba(255,255,255,0.82)',
    fontFamily: 'SSTLight',
  },
  tabTextActive: {
    color: '#0A0E1A',
    fontFamily: 'SSTBold',
  },
  rowCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(255,255,255,0.04)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.1)',
  },
  rowCardFocused: {
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderColor: 'rgba(255,255,255,0.45)',
  },
  thumbBox: {
    backgroundColor: 'rgba(255,255,255,0.05)',
    overflow: 'hidden',
  },
  thumbFallback: {
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.08)',
  },
  rowHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  rowTitle: {
    color: '#FFF',
    fontFamily: 'SSTMedium',
    flexShrink: 1,
  },
  badge: {
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.12)',
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  badgeText: {
    color: 'rgba(255,255,255,0.75)',
    fontFamily: 'SSTMedium',
  },
  statusBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderWidth: 1,
  },
  statusActive: {
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    borderColor: 'rgba(255, 255, 255, 0.16)',
  },
  statusPaused: {
    backgroundColor: 'rgba(255, 255, 255, 0.05)',
    borderColor: 'rgba(255, 255, 255, 0.16)',
  },
  statusDone: {
    backgroundColor: 'rgba(255, 255, 255, 0.13)',
    borderColor: 'rgba(255, 255, 255, 0.34)',
  },
  statusError: {
    backgroundColor: 'rgba(255, 90, 121, 0.12)',
    borderColor: 'rgba(255, 90, 121, 0.32)',
  },
  statusBadgeText: {
    color: '#FFFFFF',
    fontFamily: 'SSTMedium',
  },
  statusPausedText: {
    color: 'rgba(255, 255, 255, 0.72)',
  },
  statusErrorText: {
    color: '#FF8FA3',
  },
  progressTrack: {
    width: '100%',
    backgroundColor: 'rgba(255,255,255,0.14)',
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    backgroundColor: '#FFFFFF',
  },
  metaFooter: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  metaText: {
    color: 'rgba(255,255,255,0.62)',
    fontFamily: 'SSTLight',
  },
  errorText: {
    color: '#FF7A90',
    fontFamily: 'SSTLight',
  },
  actionsCol: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  btnSecondary: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.12)',
    borderRadius: 0,
  },
  btnSecondaryText: {
    color: '#FFF',
    fontFamily: 'SSTLight',
  },
  btnDanger: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: 'rgba(255, 85, 102, 0.1)',
    borderWidth: 1,
    borderColor: 'rgba(255, 85, 102, 0.35)',
    borderRadius: 0,
  },
  btnDangerText: {
    color: '#FF7A90',
    fontFamily: 'SSTLight',
  },
  controlFocused: {
    borderWidth: 2,
    borderColor: '#FFFFFF',
    backgroundColor: 'rgba(255, 255, 255, 0.14)',
  },
  emptyCard: {
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.03)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.08)',
  },
  emptyTitle: {
    color: '#FFF',
    fontFamily: 'SSTLight',
  },
  emptySub: {
    color: 'rgba(255,255,255,0.52)',
    fontFamily: 'SSTLight',
    textAlign: 'center',
  },
  footer: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(5,8,17,0.9)',
    borderTopWidth: 1,
    borderTopColor: 'rgba(255,255,255,0.07)',
  },
  hintRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  hintText: {
    color: 'rgba(255,255,255,0.85)',
    fontFamily: 'SSTLight',
  },
});
