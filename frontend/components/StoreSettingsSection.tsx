import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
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
}

export default function StoreSettingsSection({ s, styles }: StoreSettingsSectionProps) {
  const [sources, setSources] = useState<StoreSourceSummary[]>([]);
  const [urlInput, setUrlInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const { downloadDir, selectDownloadDir } = useStoreDownloads();

  useEffect(() => {
    getStoreSources().then(setSources);
  }, []);

  const handleAddUrl = async () => {
    const trimmed = urlInput.trim();
    if (!trimmed || busy) return;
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
        <View style={{ flexDirection: 'row', gap: 12, marginTop: 8 }}>
          <TouchableOpacity
            style={styles.actionBtnSecondary}
            onPress={() => selectDownloadDir()}
          >
            <Ionicons name="folder-open-outline" size={s(20)} color="#FFF" />
            <Text style={styles.actionBtnSecondaryText}>Select Folder</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Add JSON Source */}
      <View style={styles.cardSection}>
        <Text style={styles.sectionLabel}>Add JSON Download Source</Text>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 6 }}>
          <TextInput
            value={urlInput}
            onChangeText={setUrlInput}
            placeholder="https://example.com/manifest.json"
            placeholderTextColor="rgba(255,255,255,0.35)"
            style={[styles.raInput, { flex: 1, marginBottom: 0 }]}
            onSubmitEditing={handleAddUrl}
            autoCapitalize="none"
            autoCorrect={false}
          />
          <TouchableOpacity
            style={[
              styles.platformBtn,
              styles.platformBtnActive,
              { height: s(44), justifyContent: 'center', paddingHorizontal: s(18), opacity: (!urlInput.trim() || busy) ? 0.5 : 1 },
            ]}
            onPress={handleAddUrl}
            disabled={!urlInput.trim() || busy}
          >
            {busy ? (
              <ActivityIndicator size="small" color="#FFF" />
            ) : (
              <Text style={[styles.platformBtnText, styles.platformBtnTextActive]}>Add URL</Text>
            )}
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.actionBtnSecondary, { height: s(44), paddingVertical: 0 }]}
            onPress={handlePickFile}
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
            {sources.map((src) => (
              <View
                key={src.id}
                style={[
                  styles.toggleRowSection,
                  { paddingVertical: s(12), paddingHorizontal: s(14), backgroundColor: 'rgba(255,255,255,0.03)', borderRadius: 6 },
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
                    style={[styles.psSwitch, src.enabled && styles.psSwitchActive]}
                    onPress={() => handleToggle(src)}
                  >
                    <View style={[styles.psSwitchThumb, src.enabled && styles.psSwitchThumbActive]} />
                  </TouchableOpacity>

                  <TouchableOpacity
                    style={[styles.platformBtn, { paddingHorizontal: s(10), paddingVertical: s(8) }]}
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
                    style={[styles.platformBtn, { borderColor: '#772233', backgroundColor: '#3D1E24', paddingHorizontal: s(10), paddingVertical: s(8) }]}
                    onPress={() => handleRemove(src.id)}
                  >
                    <Ionicons name="trash-outline" size={s(16)} color="#FF5566" />
                  </TouchableOpacity>
                </View>
              </View>
            ))}
          </View>
        )}
      </View>
    </ScrollView>
  );
}
