import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  ScrollView,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import {
  addStoreSourceUrl,
  getStoreSources,
  pickAndAddStoreSourceFile,
  removeStoreSource,
  syncStoreSource,
  toggleStoreSource,
  type StoreSourceSummary,
} from '@/services/storeSourcesService';
import { useStoreDownloads } from '@/hooks/useStoreDownloads';
import { soundService } from '@/services/soundService';
import { toastService } from '@/services/toastService';

interface StoreSettingsSectionProps {
  s: (px: number) => number;
  styles: any;
  isFocused?: boolean;
  onExitRight?: () => void;
}

export default function StoreSettingsSection({
  s,
  styles,
  isFocused = false,
  onExitRight,
}: StoreSettingsSectionProps) {
  const [sources, setSources] = useState<StoreSourceSummary[]>([]);
  const [urlInput, setUrlInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const { downloadDir, selectDownloadDir } = useStoreDownloads();

  const [focusRow, setFocusRow] = useState(0); // 0=Select Folder, 1=Add Source row, 2+=Sources
  const [focusCol, setFocusCol] = useState(0); // Row 1: 0=URL, 1=Add URL, 2=Import JSON; Row 2+: 0=Toggle, 1=Sync, 2=Remove
  const inputRef = useRef<TextInput>(null);

  useEffect(() => {
    getStoreSources().then(setSources);
  }, []);

  useEffect(() => {
    if (isFocused) {
      setFocusRow(0);
      setFocusCol(0);
    }
  }, [isFocused]);

  useEffect(() => {
    const maxRow = 1 + sources.length;
    if (focusRow > maxRow) {
      setFocusRow(maxRow);
      setFocusCol(0);
    }
  }, [sources.length, focusRow]);

  const handleAddUrl = async () => {
    const trimmed = urlInput.trim();
    if (!trimmed || busy) return;
    if (Platform.OS === 'web' && !(window as any).electronAPI?.addStoreSourceUrl) {
      setErrorMsg('Adding download sources requires running the WPS5 desktop app.');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    const res = await addStoreSourceUrl(trimmed);
    setBusy(false);
    if (res?.success && res.sources) {
      setUrlInput('');
      setSources(res.sources);
      soundService.playActivation?.();
      toastService.show('Download source added');
    } else {
      setErrorMsg(res?.error || 'Could not load JSON manifest');
    }
  };

  const handlePickFile = async () => {
    if (busy) return;
    if (Platform.OS === 'web' && !(window as any).electronAPI?.pickStoreSourceFile) {
      setErrorMsg('Local JSON file import requires running the WPS5 desktop app.');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    const res = await pickAndAddStoreSourceFile();
    setBusy(false);
    if (res?.success && res.sources) {
      setSources(res.sources);
      soundService.playActivation?.();
      toastService.show('Local JSON manifest imported');
    } else if (!res?.canceled) {
      setErrorMsg(res?.error || 'Could not import JSON file');
    }
  };

  const handleSync = async (id: string) => {
    setSyncingId(id);
    setErrorMsg(null);
    const res = await syncStoreSource(id);
    setSyncingId(null);
    if (res?.success && res.sources) {
      setSources(res.sources);
      toastService.show('Source synced');
    } else {
      setErrorMsg(res?.error || 'Error syncing source');
    }
  };

  const handleToggle = async (src: StoreSourceSummary) => {
    const next = await toggleStoreSource(src.id, !src.enabled);
    setSources(next);
    soundService.playNavigation?.();
  };

  const handleRemove = async (id: string) => {
    const next = await removeStoreSource(id);
    setSources(next);
    soundService.playBack?.();
  };

  useEffect(() => {
    if (!isFocused || Platform.OS !== 'web') return;

    const getMaxCol = (r: number) => (r === 0 ? 0 : 2);

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isInput = target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA';

      if (isInput) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          inputRef.current?.blur();
          soundService.playBack?.();
        }
        return;
      }

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        const maxRow = 1 + sources.length;
        setFocusRow((prev) => {
          const next = Math.min(prev + 1, maxRow);
          setFocusCol((c) => Math.min(c, getMaxCol(next)));
          return next;
        });
        soundService.playNavigation?.();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        setFocusRow((prev) => {
          const next = Math.max(prev - 1, 0);
          setFocusCol((c) => Math.min(c, getMaxCol(next)));
          return next;
        });
        soundService.playNavigation?.();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        const maxC = getMaxCol(focusRow);
        setFocusCol((prev) => Math.min(prev + 1, maxC));
        soundService.playNavigation?.();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        e.stopPropagation();
        if (focusCol > 0) {
          setFocusCol((prev) => prev - 1);
          soundService.playNavigation?.();
        } else {
          soundService.playNavigation?.();
          onExitRight?.();
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        if (focusRow === 0) {
          selectDownloadDir();
          soundService.playActivation?.();
        } else if (focusRow === 1) {
          if (focusCol === 0) {
            inputRef.current?.focus();
            soundService.playActivation?.();
          } else if (focusCol === 1) {
            handleAddUrl();
          } else if (focusCol === 2) {
            handlePickFile();
          }
        } else {
          const src = sources[focusRow - 2];
          if (src) {
            if (focusCol === 0) handleToggle(src);
            else if (focusCol === 1) handleSync(src.id);
            else if (focusCol === 2) handleRemove(src.id);
          }
        }
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isFocused, focusRow, focusCol, sources, urlInput, busy, onExitRight]);

  const controlHeight = s(44);
  const controlBoxStyle = {
    height: controlHeight,
    paddingVertical: 0,
    justifyContent: 'center' as const,
  };
  const isItemFocused = (row: number, col = 0) => isFocused && focusRow === row && focusCol === col;

  return (
    <ScrollView
      showsVerticalScrollIndicator={false}
      style={styles.borderBleedScroll}
      contentContainerStyle={styles.borderBleedContent}
    >
      <Text style={styles.rightSectionTitle}>Store & Downloads</Text>
      <Text style={[styles.pathDesc, { marginBottom: 16 }]}>
        Configure your download destination folder and external JSON manifests so you can download directly from the Store.
      </Text>

      {/* Download Folder */}
      <View style={styles.cardSection}>
        <Text style={styles.sectionLabel}>Download Location</Text>
        <Text style={styles.pathDesc}>
          Current path: {downloadDir || 'Downloads / WPS5 Downloads'}
        </Text>
        <View style={{ flexDirection: 'row', gap: s(10), marginTop: 8 }}>
          <TouchableOpacity
            style={[
              styles.actionBtnSecondary,
              controlBoxStyle,
              isItemFocused(0, 0) && styles.rightItemFocused,
            ]}
            onPress={() => {
              setFocusRow(0);
              setFocusCol(0);
              selectDownloadDir();
            }}
          >
            <Ionicons name="folder-open-outline" size={s(18)} color="#FFF" />
            <Text style={styles.actionBtnSecondaryText}>Select Folder</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Add JSON Source */}
      <View style={styles.cardSection}>
        <Text style={styles.sectionLabel}>Add JSON Download Source</Text>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: s(10), marginTop: 6 }}>
          <TextInput
            ref={inputRef}
            value={urlInput}
            onChangeText={setUrlInput}
            onFocus={() => {
              setFocusRow(1);
              setFocusCol(0);
            }}
            placeholder="https://example.com/manifest.json"
            placeholderTextColor="rgba(255,255,255,0.35)"
            style={[
              styles.actionBtnSecondary,
              controlBoxStyle,
              {
                flex: 1,
                alignSelf: 'auto',
                paddingHorizontal: s(16),
                color: '#FFF',
                fontSize: s(15),
                fontFamily: 'SSTLight',
              },
              isItemFocused(1, 0) && styles.rightItemFocused,
            ]}
            onSubmitEditing={handleAddUrl}
            autoCapitalize="none"
            autoCorrect={false}
          />
          <TouchableOpacity
            style={[
              styles.actionBtnSecondary,
              controlBoxStyle,
              { opacity: (!urlInput.trim() || busy) ? 0.5 : 1 },
              isItemFocused(1, 1) && styles.rightItemFocused,
            ]}
            onPress={() => {
              setFocusRow(1);
              setFocusCol(1);
              handleAddUrl();
            }}
            disabled={!urlInput.trim() || busy}
          >
            {busy ? (
              <ActivityIndicator size="small" color="#FFF" />
            ) : (
              <>
                <Ionicons name="add-outline" size={s(18)} color="#FFF" />
                <Text style={styles.actionBtnSecondaryText}>Add URL</Text>
              </>
            )}
          </TouchableOpacity>
          <TouchableOpacity
            style={[
              styles.actionBtnSecondary,
              controlBoxStyle,
              isItemFocused(1, 2) && styles.rightItemFocused,
            ]}
            onPress={() => {
              setFocusRow(1);
              setFocusCol(2);
              handlePickFile();
            }}
            disabled={busy}
          >
            <Ionicons name="document-outline" size={s(18)} color="#FFF" />
            <Text style={styles.actionBtnSecondaryText}>Import JSON</Text>
          </TouchableOpacity>
        </View>

        {errorMsg ? (
          <Text style={{ color: '#FF7A7A', fontSize: s(13), fontFamily: 'SSTRg', marginTop: 8 }}>
            {errorMsg}
          </Text>
        ) : null}
      </View>

      {/* Configured Sources List */}
      <View style={styles.cardSection}>
        <Text style={styles.sectionLabel}>Configured Sources ({sources.length})</Text>

        {sources.length === 0 ? (
          <Text style={[styles.pathDesc, { opacity: 0.65 }]}>
            No sources configured yet. Add a JSON URL or import a local JSON file above to enable one-click downloads in the Store.
          </Text>
        ) : (
          <View style={{ gap: 10, marginTop: 6 }}>
            {sources.map((src, idx) => {
              const rowIdx = 2 + idx;
              return (
                <View
                  key={src.id}
                  style={[
                    styles.toggleRowSection,
                    { paddingVertical: s(12), paddingHorizontal: s(14), backgroundColor: 'rgba(255,255,255,0.03)', borderRadius: 0 },
                  ]}
                >
                  <View style={{ flex: 1, paddingRight: 16 }}>
                    <Text style={styles.toggleRowTitle} numberOfLines={1}>{src.name}</Text>
                    <Text style={styles.toggleRowDesc} numberOfLines={1}>
                      {src.entriesCount} titles · {src.url || src.filePath || 'Local file'}
                    </Text>
                  </View>

                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                    <TouchableOpacity
                      style={[
                        styles.psSwitch,
                        src.enabled && styles.psSwitchActive,
                        isItemFocused(rowIdx, 0) && styles.rightItemFocused,
                      ]}
                      onPress={() => handleToggle(src)}
                    >
                      <View style={[styles.psSwitchThumb, src.enabled && styles.psSwitchThumbActive]} />
                    </TouchableOpacity>

                    <TouchableOpacity
                      style={[
                        styles.actionBtnSecondary,
                        controlBoxStyle,
                        { paddingHorizontal: s(12) },
                        isItemFocused(rowIdx, 1) && styles.rightItemFocused,
                      ]}
                      onPress={() => handleSync(src.id)}
                      disabled={syncingId === src.id}
                    >
                      {syncingId === src.id ? (
                        <ActivityIndicator size="small" color="#FFF" />
                      ) : (
                        <Ionicons name="refresh" size={s(16)} color="#FFF" />
                      )}
                    </TouchableOpacity>

                    <TouchableOpacity
                      style={[
                        styles.actionBtnSecondary,
                        controlBoxStyle,
                        { borderColor: '#772233', backgroundColor: '#3D1E24', paddingHorizontal: s(12) },
                        isItemFocused(rowIdx, 2) && styles.rightItemFocused,
                      ]}
                      onPress={() => handleRemove(src.id)}
                    >
                      <Ionicons name="trash-outline" size={s(16)} color="#FF5566" />
                    </TouchableOpacity>
                  </View>
                </View>
              );
            })}
          </View>
        )}
      </View>
    </ScrollView>
  );
}
