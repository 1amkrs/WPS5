import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Linking,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import { ResizeMode, Video } from './AppVideo';
import PSIcon from './PSIcon';
import { PSIcons } from '@/constants/psIcons';
import {
  fetchStoreGameDetails,
  isInStoreWishlist,
  toggleStoreWishlist,
  type StoreCatalogItem,
  type StoreGameDetails,
} from '@/services/storeCatalogService';
import { matchStoreSources, type MatchedSourceOption } from '@/services/storeSourcesService';
import { useStoreDownloads } from '@/hooks/useStoreDownloads';
import { toastService } from '@/services/toastService';
import { soundService } from '@/services/soundService';

interface StoreGameDetailModalProps {
  visible: boolean;
  item: StoreCatalogItem | null;
  language: string;
  onClose: () => void;
  onOpenStoreSettings?: () => void;
  onOpenDownloads?: () => void;
  onWishlistChanged?: () => void;
}

export default function StoreGameDetailModal({
  visible,
  item,
  language,
  onClose,
  onOpenStoreSettings,
  onOpenDownloads,
  onWishlistChanged,
}: StoreGameDetailModalProps) {
  const { width: winW, height: winH } = useWindowDimensions();
  const [details, setDetails] = useState<StoreGameDetails | null>(null);
  const [loading, setLoading] = useState(false);
  const [sourceMatches, setSourceMatches] = useState<MatchedSourceOption[]>([]);
  const [showDownloadPicker, setShowDownloadPicker] = useState(false);
  const [wishlisted, setWishlisted] = useState(false);
  const [selectedScreenshot, setSelectedScreenshot] = useState<string | null>(null);
  const [playingMovieUrl, setPlayingMovieUrl] = useState<string | null>(null);
  const [logoFailed, setLogoFailed] = useState(false);
  const [focusZone, setFocusZone] = useState<'hero' | 'mirrors'>('hero');
  const [heroFocusIdx, setHeroFocusIdx] = useState(0);
  const [mirrorFocusIdx, setMirrorFocusIdx] = useState(0);

  const { startDownload } = useStoreDownloads();

  const scale = Math.min(Math.max(Math.max(winW / 1920, winH / 1080), 0.65), 1.2);
  const s = (v: number) => Math.round(v * scale);

  useEffect(() => {
    if (!visible || !item) return;
    setLoading(true);
    setDetails(null);
    setSourceMatches([]);
    setShowDownloadPicker(false);
    setSelectedScreenshot(null);
    setPlayingMovieUrl(null);
    setLogoFailed(false);
    setFocusZone('hero');
    setHeroFocusIdx(0);
    setMirrorFocusIdx(0);
    setWishlisted(isInStoreWishlist(item));

    let cancelled = false;
    Promise.all([
      fetchStoreGameDetails(item, language),
      matchStoreSources(item.title),
    ])
      .then(([det, matches]) => {
        if (cancelled) return;
        setDetails(det);
        setSourceMatches(matches);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [visible, item, language]);

  const bgUri = item ? (details?.backgroundImage || item.backgroundImage || item.image) : '';
  const logoUri = item ? ((!logoFailed && (details?.logo || item.logo)) || null) : null;
  const displayPrice = item ? (details?.price || item.price) : '';
  const displayOriginal = item ? (details?.originalPrice || item.originalPrice) : undefined;
  const discount = item ? (details?.discountPercent ?? item.discountPercent) : undefined;
  const steamAppId = item ? (details?.steamAppId ?? item.steamAppId) : undefined;
  const officialUrl = item ? (details?.url || item.url) : undefined;

  const totalUriCount = sourceMatches.reduce((acc, m) => acc + (m.uris?.length || 0), 0);
  const primaryMatch = sourceMatches[0] || null;
  const primaryUri = primaryMatch
    ? (primaryMatch.uris.find((u) => /^https?:\/\//i.test(u)) || primaryMatch.uris[0] || null)
    : null;

  const flatMirrors: Array<{ match: MatchedSourceOption; uri: string }> = [];
  for (const m of sourceMatches) {
    for (const uri of m.uris.slice(0, 3)) {
      flatMirrors.push({ match: m, uri });
    }
  }

  const heroActions: Array<'quick' | 'mirrors' | 'steam' | 'store' | 'wishlist'> = ['quick'];
  if (totalUriCount > 1) heroActions.push('mirrors');
  if (steamAppId) heroActions.push('steam');
  if (officialUrl) heroActions.push('store');
  heroActions.push('wishlist');

  const handleToggleWishlist = () => {
    if (!item) return;
    const res = toggleStoreWishlist(item);
    setWishlisted(res.added);
    soundService.playActivation?.();
    toastService.show(res.added ? 'Added to wishlist' : 'Removed from wishlist');
    onWishlistChanged?.();
  };

  const handleInstallSteam = () => {
    if (!steamAppId) return;
    soundService.playActivation?.();
    Linking.openURL(`steam://install/${steamAppId}`);
    toastService.show('Opening Steam installer...');
  };

  const handleStartSourceUri = async (match: MatchedSourceOption, uri: string, candidateUris?: string[]) => {
    if (!item) return;
    if (/^(?:https?|magnet):/i.test(uri)) {
      const res = await startDownload({
        title: details?.title || item.title,
        url: uri,
        uris: candidateUris && candidateUris.length > 0 ? candidateUris : [uri],
        image: details?.headerImage || item.image,
        backgroundImage: bgUri,
        logo: logoUri,
        steamAppId: steamAppId ?? null,
        sourceName: match.sourceName,
        fileSizeLabel: match.fileSize,
      });
      if (res?.success) {
        soundService.playActivation?.();
        toastService.show(`Download started from ${match.sourceName}`);
        setShowDownloadPicker(false);
        if (onOpenDownloads) {
          onClose();
          onOpenDownloads();
        }
      } else {
        toastService.show(res?.error || 'Could not start download');
      }
      return;
    }

    soundService.playActivation?.();
    try {
      if (Platform.OS === 'web' && (window as any).electronAPI?.openExternalUrl) {
        const res = await (window as any).electronAPI.openExternalUrl(uri);
        if (res?.success) {
          toastService.show('Opened link in external app');
        } else {
          toastService.show(res?.error || 'Could not open external link');
        }
        return;
      }
    } catch {
      // fallback below
    }
    Linking.openURL(uri).catch(() => {});
  };

  const handleQuickDownload = () => {
    if (primaryMatch && primaryUri) {
      const allUris: string[] = [];
      for (const m of sourceMatches) {
        for (const u of m.uris || []) {
          if (u && !allUris.includes(u)) allUris.push(u);
        }
      }
      handleStartSourceUri(primaryMatch, primaryUri, allUris);
    } else if (onOpenStoreSettings) {
      onClose();
      onOpenStoreSettings();
    }
  };

  useEffect(() => {
    if (!visible || Platform.OS !== 'web') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === 'INPUT') return;

      if (e.key === 'Escape' || e.key === 'Backspace' || e.key === 'b' || e.key === 'B') {
        e.preventDefault();
        e.stopPropagation();
        if (playingMovieUrl) {
          setPlayingMovieUrl(null);
        } else if (selectedScreenshot) {
          setSelectedScreenshot(null);
        } else if (showDownloadPicker) {
          setShowDownloadPicker(false);
          setFocusZone('hero');
        } else {
          soundService.playBack?.();
          onClose();
        }
        return;
      }

      if (playingMovieUrl || selectedScreenshot) return;

      if (e.key === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        if (focusZone === 'mirrors' && flatMirrors.length > 0) {
          setMirrorFocusIdx((prev) => Math.min(prev + 1, flatMirrors.length - 1));
        } else {
          setHeroFocusIdx((prev) => Math.min(prev + 1, heroActions.length - 1));
        }
        soundService.playNavigation?.();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        e.stopPropagation();
        if (focusZone === 'mirrors' && flatMirrors.length > 0) {
          setMirrorFocusIdx((prev) => Math.max(prev - 1, 0));
        } else {
          setHeroFocusIdx((prev) => Math.max(prev - 1, 0));
        }
        soundService.playNavigation?.();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        if (focusZone === 'hero' && showDownloadPicker && flatMirrors.length > 0) {
          setFocusZone('mirrors');
          setMirrorFocusIdx(0);
          soundService.playNavigation?.();
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        if (focusZone === 'mirrors') {
          setFocusZone('hero');
          soundService.playNavigation?.();
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        if (focusZone === 'mirrors' && flatMirrors[mirrorFocusIdx]) {
          const picked = flatMirrors[mirrorFocusIdx];
          handleStartSourceUri(picked.match, picked.uri);
          return;
        }
        const action = heroActions[heroFocusIdx] || 'quick';
        if (action === 'quick') handleQuickDownload();
        else if (action === 'mirrors') {
          setShowDownloadPicker((v) => !v);
          soundService.playActivation?.();
        } else if (action === 'steam') handleInstallSteam();
        else if (action === 'store' && officialUrl) {
          soundService.playActivation?.();
          Linking.openURL(officialUrl);
        } else if (action === 'wishlist') handleToggleWishlist();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [
    visible,
    onClose,
    playingMovieUrl,
    selectedScreenshot,
    showDownloadPicker,
    focusZone,
    heroFocusIdx,
    mirrorFocusIdx,
    heroActions.length,
    flatMirrors.length,
    officialUrl,
  ]);

  if (!visible || !item) return null;

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.root}>
        {bgUri ? (
          <Image source={{ uri: bgUri }} style={StyleSheet.absoluteFill} contentFit="cover" />
        ) : null}
        <LinearGradient
          colors={['rgba(8,12,22,0.55)', 'rgba(8,12,22,0.88)', 'rgba(6,9,17,0.98)']}
          locations={[0, 0.45, 0.85]}
          style={StyleSheet.absoluteFill}
        />

          {/* Top bar PS5 */}
        <View style={[styles.topBar, { paddingHorizontal: s(70), paddingTop: s(32) }]}>
          <TouchableOpacity style={styles.backPill} onPress={onClose}>
            <PSIcon char={PSIcons.circle} size={s(18)} color="#FFF" />
            <Text style={[styles.backText, { fontSize: s(14) }]}>Back</Text>
          </TouchableOpacity>

          <View style={styles.topBadges}>
            {item.source ? (
              <View style={styles.storeTag}>
                <Text style={[styles.storeTagText, { fontSize: s(12) }]}>{item.source.toUpperCase()}</Text>
              </View>
            ) : null}
            {details?.metacritic ? (
              <View style={[styles.metaScoreBadge]}>
                <Text style={[styles.metaScoreText, { fontSize: s(13) }]}>Metacritic {details.metacritic}</Text>
              </View>
            ) : null}
            <TouchableOpacity
              style={[
                styles.wishlistBtn,
                focusZone === 'hero' && heroActions[heroFocusIdx] === 'wishlist' && styles.ctaFocused,
              ]}
              onPress={handleToggleWishlist}
            >
              <Ionicons
                name={wishlisted ? 'heart' : 'heart-outline'}
                size={s(20)}
                color={wishlisted ? '#FF5A79' : '#FFF'}
              />
            </TouchableOpacity>
          </View>
        </View>

        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ paddingHorizontal: s(70), paddingBottom: s(70), paddingTop: s(20) }}
          showsVerticalScrollIndicator={false}
        >
          {/* Hero Logo + Metadata */}
          <View style={styles.heroBlock}>
            {logoUri ? (
              <Image
                source={{ uri: logoUri }}
                style={{ width: s(440), height: s(150), marginBottom: s(12) }}
                contentFit="contain"
                contentPosition="left bottom"
                onError={() => setLogoFailed(true)}
              />
            ) : (
              <Text style={[styles.heroTitle, { fontSize: s(44) }]} numberOfLines={2}>
                {details?.title || item.title}
              </Text>
            )}

            <View style={styles.metaLine}>
              {details?.developers?.length ? (
                <Text style={[styles.metaSub, { fontSize: s(14) }]}>
                  {details.developers.join(', ')}
                </Text>
              ) : null}
              {details?.publishers?.length ? (
                <Text style={[styles.metaSub, { fontSize: s(14) }]}>
                  · {details.publishers[0]}
                </Text>
              ) : null}
              {details?.releaseDate ? (
                <Text style={[styles.metaSub, { fontSize: s(14) }]}>
                  · {details.releaseDate}
                </Text>
              ) : null}
            </View>

            {details?.genres?.length ? (
              <View style={styles.genreRow}>
                {details.genres.slice(0, 5).map((g) => (
                  <View key={g} style={styles.genreChip}>
                    <Text style={[styles.genreChipText, { fontSize: s(12) }]}>{g}</Text>
                  </View>
                ))}
              </View>
            ) : null}

            {/* Price & Primary Actions */}
            <View style={[styles.actionsRow, { marginTop: s(22) }]}>
              <View style={styles.priceBlock}>
                {discount ? (
                  <View style={styles.discountBadge}>
                    <Text style={[styles.discountText, { fontSize: s(13) }]}>-{discount}%</Text>
                  </View>
                ) : null}
                {displayOriginal ? (
                  <Text style={[styles.originalPrice, { fontSize: s(15) }]}>{displayOriginal}</Text>
                ) : null}
                {displayPrice ? (
                  <Text style={[styles.priceText, { fontSize: s(22) }]}>{displayPrice}</Text>
                ) : null}
              </View>

              <View style={styles.buttonsRow}>
                <TouchableOpacity
                  style={[
                    styles.primaryCta,
                    focusZone === 'hero' && heroActions[heroFocusIdx] === 'quick' && styles.primaryCtaFocused,
                  ]}
                  onPress={handleQuickDownload}
                >
                  <Ionicons name="download-outline" size={s(18)} color="#0A0E1A" />
                  <Text style={[styles.primaryCtaText, { fontSize: s(15) }]}>
                    {primaryMatch ? 'Download' : 'Set Sources in Settings'}
                  </Text>
                </TouchableOpacity>

                {totalUriCount > 1 ? (
                  <TouchableOpacity
                    style={[
                      styles.secondaryCta,
                      focusZone === 'hero' && heroActions[heroFocusIdx] === 'mirrors' && styles.ctaFocused,
                    ]}
                    onPress={() => setShowDownloadPicker((v) => !v)}
                  >
                    <Ionicons name="layers-outline" size={s(17)} color="#FFF" />
                    <Text style={[styles.secondaryCtaText, { fontSize: s(14) }]}>
                      Mirrors ({sourceMatches.length})
                    </Text>
                  </TouchableOpacity>
                ) : null}

                {steamAppId ? (
                  <TouchableOpacity
                    style={[
                      styles.secondaryCta,
                      focusZone === 'hero' && heroActions[heroFocusIdx] === 'steam' && styles.ctaFocused,
                    ]}
                    onPress={handleInstallSteam}
                  >
                    <Ionicons name="logo-steam" size={s(17)} color="#FFF" />
                    <Text style={[styles.secondaryCtaText, { fontSize: s(14) }]}>Install via Steam</Text>
                  </TouchableOpacity>
                ) : null}

                {officialUrl ? (
                  <TouchableOpacity
                    style={[
                      styles.secondaryCta,
                      focusZone === 'hero' && heroActions[heroFocusIdx] === 'store' && styles.ctaFocused,
                    ]}
                    onPress={() => Linking.openURL(officialUrl)}
                  >
                    <Ionicons name="open-outline" size={s(17)} color="#FFF" />
                    <Text style={[styles.secondaryCtaText, { fontSize: s(14) }]}>View in Store</Text>
                  </TouchableOpacity>
                ) : null}
              </View>
            </View>
          </View>

          {/* Download options picker */}
          {showDownloadPicker && sourceMatches.length > 0 ? (
            <View style={styles.sourcesBox}>
              <View style={styles.sourcesBoxHeader}>
                <Text style={[styles.cardTitle, { fontSize: s(17) }]}>Available Download Options</Text>
                {onOpenStoreSettings ? (
                  <TouchableOpacity
                    onPress={() => {
                      onClose();
                      onOpenStoreSettings();
                    }}
                  >
                    <Text style={{ color: '#4fc3f7', fontSize: s(13), fontFamily: 'SSTMedium' }}>
                      Settings
                    </Text>
                  </TouchableOpacity>
                ) : null}
              </View>
              {sourceMatches.map((m, idx) => (
                <View key={`${m.sourceId}_${idx}`} style={styles.matchRow}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.matchTitle} numberOfLines={1}>{m.title}</Text>
                    <Text style={styles.matchMeta}>
                      {m.sourceName}
                      {m.fileSize ? ` · ${m.fileSize}` : ''}
                      {m.uploadDate ? ` · ${m.uploadDate.slice(0, 10)}` : ''}
                    </Text>
                  </View>
                  <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
                    {m.uris.slice(0, 3).map((uri, uIdx) => {
                      const isHttp = /^https?:\/\//i.test(uri);
                      const isMagnet = /^magnet:/i.test(uri);
                      const flatIdx = flatMirrors.findIndex((fm) => fm.match === m && fm.uri === uri);
                      const isMirrorFocused = focusZone === 'mirrors' && flatIdx === mirrorFocusIdx;
                      return (
                        <TouchableOpacity
                          key={uIdx}
                          style={[styles.uriBtn, isMirrorFocused && styles.primaryCtaFocused]}
                          onPress={() => handleStartSourceUri(m, uri)}
                        >
                          <Ionicons
                            name={isHttp ? 'cloud-download-outline' : 'magnet-outline'}
                            size={15}
                            color="#0A0E1A"
                          />
                          <Text style={styles.uriBtnText}>
                            {isHttp || isMagnet ? 'Download' : 'Open Link'}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </View>
                </View>
              ))}
            </View>
          ) : null}

          {loading ? (
            <View style={{ paddingVertical: s(40), alignItems: 'center', gap: 10 }}>
              <ActivityIndicator size="large" color="#FFF" />
              <Text style={{ color: 'rgba(255,255,255,0.55)', fontFamily: 'SSTLight' }}>
                Loading store details...
              </Text>
            </View>
          ) : (
            <>
              {/* Media: Trailers + Screenshots */}
              {(details?.movies?.length || details?.screenshots?.length) ? (
                <View style={{ marginTop: s(28) }}>
                  <Text style={[styles.sectionHeading, { fontSize: s(18), marginBottom: s(12) }]}>
                    Media
                  </Text>
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: s(16) }}>
                    {(details?.movies || []).map((mv) => {
                      const videoUrl = mv.mp4 || mv.webm;
                      if (!videoUrl) return null;
                      return (
                        <TouchableOpacity
                          key={`mv_${mv.id}`}
                          style={[styles.mediaThumb, { width: s(280), height: s(158) }]}
                          onPress={() => setPlayingMovieUrl(videoUrl)}
                        >
                          <Image source={{ uri: mv.thumbnail }} style={StyleSheet.absoluteFill} contentFit="cover" />
                          <View style={styles.playOverlay}>
                            <Ionicons name="play-circle" size={s(42)} color="#FFF" />
                          </View>
                        </TouchableOpacity>
                      );
                    })}
                    {(details?.screenshots || []).map((sc) => (
                      <TouchableOpacity
                        key={`sc_${sc.id}`}
                        style={[styles.mediaThumb, { width: s(280), height: s(158) }]}
                        onPress={() => setSelectedScreenshot(sc.full)}
                      >
                        <Image source={{ uri: sc.thumbnail || sc.full }} style={StyleSheet.absoluteFill} contentFit="cover" />
                      </TouchableOpacity>
                    ))}
                  </ScrollView>
                </View>
              ) : null}

              {/* Description + System Requirements */}
              <View style={[styles.gridRow, { marginTop: s(28), gap: s(20) }]}>
                {details?.description || details?.detailedDescription ? (
                  <View style={[styles.infoCard, { flex: 1.2, padding: s(22) }]}>
                    <Text style={[styles.cardTitle, { fontSize: s(17), marginBottom: s(10) }]}>
                      About this game
                    </Text>
                    <Text style={[styles.cardBody, { fontSize: s(14), lineHeight: s(22) }]}>
                      {details.description || details.detailedDescription}
                    </Text>
                  </View>
                ) : null}

                {(details?.pcRequirements?.minimum || details?.pcRequirements?.recommended) ? (
                  <View style={[styles.infoCard, { flex: 1, padding: s(22) }]}>
                    <Text style={[styles.cardTitle, { fontSize: s(17), marginBottom: s(10) }]}>
                      PC Requirements
                    </Text>
                    {details.pcRequirements.minimum ? (
                      <Text style={[styles.reqText, { fontSize: s(13), lineHeight: s(20), marginBottom: s(12) }]}>
                        {details.pcRequirements.minimum}
                      </Text>
                    ) : null}
                    {details.pcRequirements.recommended ? (
                      <Text style={[styles.reqText, { fontSize: s(13), lineHeight: s(20), color: 'rgba(255,255,255,0.72)' }]}>
                        {details.pcRequirements.recommended}
                      </Text>
                    ) : null}
                  </View>
                ) : null}
              </View>
            </>
          )}
        </ScrollView>

        {/* Lightbox screenshot */}
        {selectedScreenshot ? (
          <View style={styles.lightbox}>
            <TouchableOpacity style={styles.lightboxClose} onPress={() => setSelectedScreenshot(null)}>
              <Ionicons name="close" size={24} color="#FFF" />
            </TouchableOpacity>
            <Image source={{ uri: selectedScreenshot }} style={{ width: '90%', height: '85%' }} contentFit="contain" />
          </View>
        ) : null}

        {/* Video Trailer player */}
        {playingMovieUrl ? (
          <View style={styles.lightbox}>
            <TouchableOpacity style={styles.lightboxClose} onPress={() => setPlayingMovieUrl(null)}>
              <Ionicons name="close" size={24} color="#FFF" />
            </TouchableOpacity>
            <Video
              source={{ uri: playingMovieUrl }}
              style={{ width: '84%', height: '78%' }}
              resizeMode={ResizeMode.CONTAIN}
              shouldPlay
              useNativeControls
            />
          </View>
        ) : null}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: '#000',
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    zIndex: 10,
  },
  backPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 6,
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.12)',
  },
  backText: {
    color: '#FFF',
    fontFamily: 'SSTMedium',
  },
  topBadges: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  storeTag: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 4,
    backgroundColor: 'rgba(255,255,255,0.1)',
  },
  storeTagText: {
    color: '#FFF',
    fontFamily: 'SSTBold',
    letterSpacing: 0.7,
  },
  metaScoreBadge: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 4,
    backgroundColor: 'rgba(26,156,62,0.85)',
  },
  metaScoreText: {
    color: '#FFF',
    fontFamily: 'SSTBold',
  },
  wishlistBtn: {
    width: 38,
    height: 38,
    borderRadius: 6,
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.12)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  ctaFocused: {
    borderWidth: 2,
    borderColor: '#FFFFFF',
    transform: [{ scale: 1.03 }],
  } as any,
  primaryCtaFocused: {
    borderWidth: 2,
    borderColor: '#4fc3f7',
    transform: [{ scale: 1.03 }],
  } as any,
  heroBlock: {
    maxWidth: 960,
  },
  heroTitle: {
    color: '#FFF',
    fontFamily: 'SSTLight',
    fontWeight: '300',
    marginBottom: 8,
  },
  metaLine: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  metaSub: {
    color: 'rgba(255,255,255,0.72)',
    fontFamily: 'SSTLight',
  },
  genreRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 12,
  },
  genreChip: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 4,
    backgroundColor: 'rgba(255,255,255,0.08)',
  },
  genreChipText: {
    color: 'rgba(255,255,255,0.85)',
    fontFamily: 'SSTMedium',
  },
  actionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 18,
  },
  priceBlock: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  discountBadge: {
    backgroundColor: '#1a9c3e',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 4,
  },
  discountText: {
    color: '#FFF',
    fontFamily: 'SSTBold',
  },
  originalPrice: {
    color: 'rgba(255,255,255,0.45)',
    textDecorationLine: 'line-through',
    fontFamily: 'SSTRg',
  },
  priceText: {
    color: '#4fc3f7',
    fontFamily: 'SSTBold',
  },
  buttonsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
  },
  primaryCta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 22,
    paddingVertical: 12,
    borderRadius: 6,
    backgroundColor: '#FFFFFF',
  },
  primaryCtaText: {
    color: '#0A0E1A',
    fontFamily: 'SSTBold',
  },
  secondaryCta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 18,
    paddingVertical: 12,
    borderRadius: 6,
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.14)',
  },
  secondaryCtaText: {
    color: '#FFF',
    fontFamily: 'SSTMedium',
  },
  sourcesBox: {
    marginTop: 22,
    backgroundColor: 'rgba(18, 21, 26, 0.92)',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.08)',
    padding: 18,
    gap: 12,
  },
  sourcesBoxHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  matchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    padding: 12,
    borderRadius: 4,
    backgroundColor: 'rgba(255,255,255,0.03)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.06)',
  },
  matchTitle: {
    color: '#FFF',
    fontSize: 14,
    fontFamily: 'SSTMedium',
  },
  matchMeta: {
    color: 'rgba(255,255,255,0.55)',
    fontSize: 12,
    fontFamily: 'SSTLight',
    marginTop: 2,
  },
  uriBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 4,
    backgroundColor: '#0070D1',
  },
  uriBtnText: {
    color: '#FFF',
    fontSize: 12,
    fontFamily: 'SSTMedium',
  },
  sectionHeading: {
    color: 'rgba(255,255,255,0.75)',
    fontFamily: 'SSTLight',
    fontWeight: '300',
  },
  mediaThumb: {
    borderRadius: 4,
    overflow: 'hidden',
    backgroundColor: 'rgba(255,255,255,0.06)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.1)',
  },
  playOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.35)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  gridRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
  infoCard: {
    backgroundColor: 'rgba(0,0,0,0.55)',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.08)',
  },
  cardTitle: {
    color: 'rgba(255,255,255,0.85)',
    fontFamily: 'SSTLight',
    fontWeight: '300',
  },
  cardBody: {
    color: 'rgba(255,255,255,0.85)',
    fontFamily: 'SSTLight',
    fontWeight: '300',
  },
  reqText: {
    color: 'rgba(255,255,255,0.82)',
    fontFamily: 'SSTLight',
  },
  lightbox: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.92)',
    justifyContent: 'center',
    alignItems: 'center',
    zIndex: 100,
  },
  lightboxClose: {
    position: 'absolute',
    top: 28,
    right: 36,
    width: 42,
    height: 42,
    borderRadius: 6,
    backgroundColor: 'rgba(255,255,255,0.12)',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 110,
  },
});
