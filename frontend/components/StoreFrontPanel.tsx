import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import {
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { Image } from 'expo-image';
import Animated, { FadeIn, FadeInDown } from 'react-native-reanimated';
import { Ionicons, MaterialCommunityIcons } from '@expo/vector-icons';
import { StoreOffer } from '../services/storeService';
import {
  fetchStoreCatalog,
  type StoreCatalogItem,
  type StoreTabId,
} from '../services/storeCatalogService';
import { useTranslation } from '@/contexts/LanguageContext';
import { useAnimClockReady, useLauncherSettled } from '@/hooks/useLauncherSettled';
import { useStoreDownloads } from '@/hooks/useStoreDownloads';
import StoreGameDetailModal from './StoreGameDetailModal';

export interface StoreFrontPanelHandle {
  cycleTab: (dir: -1 | 1) => void;
  selectTabIndex: (idx: number) => void;
  focusSearch: () => void;
  openDownloads: () => void;
}

interface StoreFrontPanelProps {
  windowWidth: number;
  windowHeight: number;
  gameInfoPanelStyle: any;
  focusArea: string;
  gamePanelFocusIndex: number;
  offers: StoreOffer[];
  loading: boolean;
  language?: string;
  /** Disparo externo desde teclado/mando (Enter en la fila) */
  externalOpenItem?: StoreCatalogItem | null;
  onClearExternalOpenItem?: () => void;
  onOpenStoreSettings?: () => void;
  onOpenDownloads?: () => void;
  onFocusedItemChange?: (item: StoreCatalogItem | null) => void;
  onCatalogRowsChange?: (featured: StoreCatalogItem[], secondary: StoreCatalogItem[]) => void;
  onModalOpenChange?: (isOpen: boolean) => void;
}

const STORE_TABS: Array<{ id: StoreTabId; label: string; icon: keyof typeof Ionicons.glyphMap }> = [
  { id: 'discover', label: 'Discover', icon: 'sparkles-outline' },
  { id: 'deals', label: 'Deals', icon: 'pricetag-outline' },
  { id: 'free', label: 'Free', icon: 'gift-outline' },
  { id: 'upcoming', label: 'Upcoming', icon: 'calendar-outline' },
  { id: 'wishlist', label: 'Wishlist', icon: 'heart-outline' },
];

const SPINNING_CSS = `
@keyframes wc-spin-border {
  0%   { transform: translate3d(-50%, -50%, 0) rotate(0deg); }
  100% { transform: translate3d(-50%, -50%, 0) rotate(360deg); }
}
.wc-spinning-container2 {
  position: absolute;
  top: -2px;
  left: -2px;
  right: -2px;
  bottom: -2px;
  border-radius: 2px;
  z-index: 9999;
  overflow: visible !important;
  -webkit-mask-image: linear-gradient(#fff, #fff), linear-gradient(#fff, #fff);
  mask-image: linear-gradient(#fff, #fff), linear-gradient(#fff, #fff);
  -webkit-mask-clip: border-box, padding-box;
  mask-clip: border-box, padding-box;
  -webkit-mask-composite: destination-out;
  mask-composite: exclude;
  border: 3px solid transparent;
}
.wc-spinning-inner {
  position: absolute;
  top: 50%;
  left: 50%;
  width: 200%;
  height: 200%;
  animation: wc-spin-border 9.8s linear infinite;
  background: conic-gradient(
    from 0deg,
    rgba(255, 255, 255, 0.15) 0%,
    rgba(255, 255, 255, 0.79) 28%,
    rgba(180, 210, 255, 0.86) 33%,
    rgba(220, 235, 255, 0.95) 48%,
    rgba(255, 255, 255, 1.0) 50%,
    rgba(223, 248, 182, 0.95) 52%,
    rgba(180, 210, 255, 0.88) 57%,
    rgba(255, 255, 255, 0.75) 62%,
    rgba(255, 255, 255, 0.15) 100%
  );
  border-radius: 50%;
}
@keyframes wc-content-shimmer {
  0% { transform: translate3d(-160%, -50%, 0) rotate(48deg); opacity: 0; }
  15% { opacity: 1; }
  50% { opacity: 1; }
  70% { transform: translate3d(130%, -50%, 0) rotate(48deg); opacity: 0; }
  100% { transform: translate3d(130%, -50%, 0) rotate(48deg); opacity: 0; }
}
.wc-shimmer-line2 {
  position: absolute;
  top: 50%;
  left: 50%;
  width: 160%;
  height: 420%;
  background: linear-gradient(
    to right,
    transparent 0%,
    rgba(255, 255, 255, 0.01) 20%,
    rgba(255, 255, 255, 0.18) 50%,
    rgba(255, 255, 255, 0.01) 80%,
    transparent 100%
  );
  animation: wc-content-shimmer 5s cubic-bezier(0.42, 0, 0.58, 1) infinite;
}
`;

export const StoreFrontPanel = forwardRef<StoreFrontPanelHandle, StoreFrontPanelProps>(({
  windowWidth,
  windowHeight,
  gameInfoPanelStyle,
  focusArea,
  gamePanelFocusIndex,
  offers,
  loading: parentLoading,
  language = 'en',
  externalOpenItem,
  onClearExternalOpenItem,
  onOpenStoreSettings,
  onOpenDownloads,
  onFocusedItemChange,
  onCatalogRowsChange,
  onModalOpenChange,
}, ref) => {
  const primaryScrollRef = useRef<ScrollView>(null);
  const secondaryScrollRef = useRef<ScrollView>(null);
  const searchInputRef = useRef<TextInput>(null);
  const { t } = useTranslation();
  const { activeDownloads } = useStoreDownloads();

  const [failedLogos, setFailedLogos] = useState<Record<string, boolean>>({});
  const [activeTab, setActiveTab] = useState<StoreTabId>('discover');
  const [searchText, setSearchText] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');

  useImperativeHandle(ref, () => ({
    cycleTab: (dir: -1 | 1) => {
      setSearchText('');
      setDebouncedQuery('');
      setActiveTab((prev) => {
        const idx = STORE_TABS.findIndex((tb) => tb.id === prev);
        const baseIdx = idx >= 0 ? idx : 0;
        const nextIdx = (baseIdx + dir + STORE_TABS.length) % STORE_TABS.length;
        return STORE_TABS[nextIdx].id;
      });
    },
    selectTabIndex: (idx: number) => {
      const tb = STORE_TABS[idx];
      if (!tb) return;
      setSearchText('');
      setDebouncedQuery('');
      setActiveTab(tb.id);
    },
    focusSearch: () => {
      searchInputRef.current?.focus();
    },
    openDownloads: () => {
      onOpenDownloads?.();
    },
  }), [onOpenDownloads]);
  const [catalogFeatured, setCatalogFeatured] = useState<StoreCatalogItem[] | null>(null);
  const [catalogSecondary, setCatalogSecondary] = useState<StoreCatalogItem[] | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);

  const [detailItem, setDetailItem] = useState<StoreCatalogItem | null>(null);
  const [wishlistTick, setWishlistTick] = useState(0);

  const scale = Math.min(Math.max(Math.max(windowWidth / 1920, windowHeight / 1080), 0.6), 1.25);
  const s = (v: number) => Math.round(v * scale);

  const CARD_W = s(294);
  const CARD_H = s(160);
  const CARD_RADIUS = s(0);

  // Debounce búsqueda
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(searchText.trim()), 380);
    return () => clearTimeout(timer);
  }, [searchText]);

  // Notificar al padre si algún modal de tienda está abierto
  useEffect(() => {
    onModalOpenChange?.(Boolean(detailItem));
  }, [detailItem, onModalOpenChange]);

  // Abrir detalle desde teclado/mando en useFocusNavigation
  useEffect(() => {
    if (externalOpenItem) {
      setDetailItem(externalOpenItem);
      onClearExternalOpenItem?.();
    }
  }, [externalOpenItem, onClearExternalOpenItem]);

  // Cargar catálogo multi-fuente (Hydra-style)
  const loadCatalog = useCallback(async () => {
    setCatalogLoading(true);
    try {
      const res = await fetchStoreCatalog({
        tab: activeTab,
        query: debouncedQuery,
        language,
      });
      setCatalogFeatured(res.featured || []);
      setCatalogSecondary(res.secondary || []);
    } catch {
      setCatalogFeatured(null);
      setCatalogSecondary(null);
    } finally {
      setCatalogLoading(false);
    }
  }, [activeTab, debouncedQuery, language, wishlistTick]);

  useEffect(() => {
    loadCatalog();
  }, [loadCatalog]);

  const fallbackDeals = useMemo(() => offers.filter((o) => o.type === 'offer') as StoreCatalogItem[], [offers]);
  const fallbackUpcoming = useMemo(() => offers.filter((o) => o.type === 'release') as StoreCatalogItem[], [offers]);

  const primaryList: StoreCatalogItem[] = useMemo(() => {
    if (catalogFeatured !== null) return catalogFeatured;
    return fallbackDeals;
  }, [catalogFeatured, fallbackDeals]);

  const secondaryList: StoreCatalogItem[] = useMemo(() => {
    if (catalogSecondary !== null) return catalogSecondary;
    return fallbackUpcoming;
  }, [catalogSecondary, fallbackUpcoming]);

  const isPrimaryFocused = (index: number) => focusArea === 'game_panel' && gamePanelFocusIndex === index;
  const isSecondaryFocused = (index: number) => focusArea === 'game_panel' && gamePanelFocusIndex === 10 + index;
  const isFooterFocused = () => focusArea === 'game_panel' && gamePanelFocusIndex === 20;

  const focusedItem = useMemo(() => {
    if (gamePanelFocusIndex < 10) return primaryList[gamePanelFocusIndex] || primaryList[0] || null;
    if (gamePanelFocusIndex >= 10 && gamePanelFocusIndex < 20) {
      return secondaryList[gamePanelFocusIndex - 10] || primaryList[0] || null;
    }
    return primaryList[0] || null;
  }, [gamePanelFocusIndex, primaryList, secondaryList]);

  useEffect(() => {
    onFocusedItemChange?.(focusedItem);
  }, [focusedItem, onFocusedItemChange]);

  useEffect(() => {
    onCatalogRowsChange?.(primaryList, secondaryList);
  }, [primaryList, secondaryList, onCatalogRowsChange]);

  const focusedLogo = focusedItem?.logo || null;
  const focusedTitle = focusedItem?.title || '';
  const hasValidLogo = !!focusedLogo && !failedLogos[focusedLogo];
  const settled = useLauncherSettled();
  const animReady = useAnimClockReady();
  const isLoading = catalogLoading && primaryList.length === 0 && parentLoading;

  useEffect(() => {
    if (focusArea === 'game_panel') {
      const cardStep = CARD_W + s(35);
      if (gamePanelFocusIndex < 10) {
        const idx = gamePanelFocusIndex;
        primaryScrollRef.current?.scrollTo({ x: idx > 1 ? (idx - 1) * cardStep : 0, animated: true });
      } else if (gamePanelFocusIndex >= 10 && gamePanelFocusIndex < 20) {
        const idx = gamePanelFocusIndex - 10;
        secondaryScrollRef.current?.scrollTo({ x: idx > 1 ? (idx - 1) * cardStep : 0, animated: true });
      }
    }
  }, [gamePanelFocusIndex, focusArea, CARD_W, scale]);

  if (!settled) {
    return <Animated.View style={[styles.container, { paddingLeft: s(150), paddingTop: s(250), opacity: 0 }]} />;
  }

  const primaryTitle = debouncedQuery
    ? `PC / Steam Results (${primaryList.length})`
    : activeTab === 'deals'
      ? 'Featured Deals'
      : activeTab === 'free'
        ? 'Free Games (Epic & PC)'
        : activeTab === 'upcoming'
          ? t('store.nextLaunch')
          : activeTab === 'wishlist'
            ? 'Your Wishlist'
            : 'Trending & Popular';

  const secondaryTitle = debouncedQuery
    ? `PlayStation Store Results (${secondaryList.length})`
    : activeTab === 'deals'
      ? 'PlayStation Store Deals'
      : activeTab === 'free'
        ? 'Popular Free-to-Play'
        : activeTab === 'upcoming'
          ? 'Upcoming on PlayStation'
          : 'Free & Upcoming Releases';

  const renderCard = (offer: StoreCatalogItem, index: number, isSecondaryRow: boolean) => {
    const focused = isSecondaryRow ? isSecondaryFocused(index) : isPrimaryFocused(index);
    const sourceLabel = offer.source ? offer.source.toUpperCase() : null;
    return (
      <TouchableOpacity
        key={offer.id}
        activeOpacity={0.85}
        onPress={() => setDetailItem(offer)}
        style={[
          styles.card,
          { width: CARD_W, borderRadius: CARD_RADIUS },
          focused && styles.cardFocused,
        ]}
      >
        {Platform.OS === 'web' && focused && (
          <>
            <style>{SPINNING_CSS}</style>
            <div className="wc-spinning-container2">
              <div className="wc-spinning-inner" />
            </div>
            <View
              style={{
                position: 'absolute',
                top: 0,
                left: 1,
                right: 1,
                bottom: 0,
                zIndex: 5,
                overflow: 'hidden',
              } as any}
              pointerEvents="none"
            >
              {/* @ts-ignore */}
              <div className="wc-shimmer-line2" />
            </View>
          </>
        )}

        <Image
          source={{ uri: offer.image }}
          style={[styles.cardImage, { height: CARD_H, borderRadius: CARD_RADIUS }]}
          contentFit="cover"
        />

        {offer.discountPercent != null && offer.discountPercent > 0 ? (
          <View style={[styles.discountBadge, { borderRadius: s(5), padding: s(4) }]}>
            <Text style={[styles.discountText, { fontSize: s(12) }]}>-{offer.discountPercent}%</Text>
          </View>
        ) : offer.type === 'release' ? (
          <View style={[styles.soonBadge, { borderRadius: s(5), padding: s(4) }]}>
            <Text style={[styles.soonText, { fontSize: s(11) }]}>{t('store.comingSoon')}</Text>
          </View>
        ) : null}

        {sourceLabel ? (
          <View style={[styles.sourcePill, { borderRadius: s(4), paddingHorizontal: s(6), paddingVertical: s(2) }]}>
            <Text style={[styles.sourcePillText, { fontSize: s(10) }]}>{sourceLabel}</Text>
          </View>
        ) : null}

        <View style={[styles.cardInfo, { paddingHorizontal: s(10), paddingVertical: s(7), gap: s(2) }]}>
          <Text style={[styles.cardTitle, { fontSize: s(13) }]} numberOfLines={1}>
            {offer.title}
          </Text>
          <View style={styles.priceRow}>
            {offer.originalPrice ? (
              <Text style={[styles.originalPrice, { fontSize: s(11) }]}>{offer.originalPrice}</Text>
            ) : null}
            <Text style={[styles.finalPrice, { fontSize: s(13) }]}>{offer.price}</Text>
          </View>
        </View>

        {Platform.OS === 'web' && (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              borderRadius: CARD_RADIUS,
              background: 'linear-gradient(180deg, rgba(0,0,0,0) 55%, rgba(0,0,0,0.65) 100%)',
              pointerEvents: 'none',
            }}
          />
        )}
      </TouchableOpacity>
    );
  };

  return (
    <Animated.View
      key={animReady ? 'intro' : 'pre'}
      style={[styles.container, { paddingLeft: s(150), paddingTop: s(240) }, !animReady && { opacity: 0 }]}
      entering={animReady ? FadeInDown.duration(400) : undefined}
    >
      <Animated.View style={gameInfoPanelStyle}>
        {/* Header con Logo/Título del juego enfocado */}
        <View
          style={{
            height: s(150),
            width: s(680),
            justifyContent: 'flex-end',
            alignItems: 'flex-start',
            marginBottom: s(14),
          }}
        >
          {hasValidLogo ? (
            <Animated.View
              key={`logo-${focusedItem?.id || focusedLogo}`}
              entering={FadeIn.duration(250)}
              style={{ width: s(520), height: s(150), justifyContent: 'flex-end', alignItems: 'flex-start' }}
            >
              <Image
                source={{ uri: focusedLogo }}
                style={{ width: s(520), height: s(150) }}
                contentFit="contain"
                contentPosition="left bottom"
                onError={() => {
                  if (focusedLogo) setFailedLogos((prev) => ({ ...prev, [focusedLogo]: true }));
                }}
              />
            </Animated.View>
          ) : focusedTitle ? (
            <Animated.View
              key={`title-${focusedItem?.id || focusedTitle}`}
              entering={FadeIn.duration(250)}
              style={{ width: s(680), justifyContent: 'flex-end', alignItems: 'flex-start' }}
            >
              <Text style={[styles.focusedGameTitle, { fontSize: s(40), lineHeight: s(46) }]} numberOfLines={2}>
                {focusedTitle}
              </Text>
            </Animated.View>
          ) : null}
        </View>

        {/* Barra PS5 de categorías, búsqueda y fuentes estilo Hydra */}
        <View style={[styles.toolbarRow, { marginBottom: s(18), gap: s(10), paddingRight: s(60) }]}>
          <View style={[styles.tabsRow, { gap: s(8) }]}>
            {STORE_TABS.map((tab, tabIdx) => {
              const isActive = activeTab === tab.id && !debouncedQuery;
              const isCtrlFocused = focusArea === 'game_panel' && gamePanelFocusIndex === 20 + tabIdx;
              return (
                <TouchableOpacity
                  key={tab.id}
                  onPress={() => {
                    setSearchText('');
                    setDebouncedQuery('');
                    setActiveTab(tab.id);
                  }}
                  style={[
                    styles.tabPill,
                    isActive && styles.tabPillActive,
                    isCtrlFocused && styles.toolbarItemFocused,
                    { paddingHorizontal: s(14), paddingVertical: s(7) },
                  ]}
                >
                  <Ionicons
                    name={tab.icon}
                    size={s(14)}
                    color={isActive ? '#0A0E1A' : 'rgba(255,255,255,0.75)'}
                  />
                  <Text style={[styles.tabPillText, isActive && styles.tabPillTextActive, { fontSize: s(13) }]}>
                    {tab.label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>

          <View style={[styles.rightToolbar, { gap: s(10) }]}>
            <View
              style={[
                styles.searchBox,
                focusArea === 'game_panel' && gamePanelFocusIndex === 25 && styles.toolbarItemFocused,
                { width: s(260), height: s(36), paddingHorizontal: s(12) },
              ]}
            >
              <Ionicons name="search" size={s(15)} color="rgba(255,255,255,0.55)" />
              <TextInput
                ref={searchInputRef}
                value={searchText}
                onChangeText={setSearchText}
                placeholder="Search store..."
                placeholderTextColor="rgba(255,255,255,0.4)"
                style={[styles.searchInput, { fontSize: s(13) }]}
              />
              {searchText ? (
                <TouchableOpacity onPress={() => { setSearchText(''); setDebouncedQuery(''); }}>
                  <Ionicons name="close-circle" size={s(15)} color="rgba(255,255,255,0.6)" />
                </TouchableOpacity>
              ) : null}
            </View>

            {onOpenDownloads ? (
              <TouchableOpacity
                onPress={onOpenDownloads}
                style={[
                  styles.sourcesBtn,
                  focusArea === 'game_panel' && gamePanelFocusIndex === 26 && styles.toolbarItemFocused,
                  { height: s(36), paddingHorizontal: s(14) },
                ]}
              >
                <Ionicons name="cloud-download-outline" size={s(15)} color="#FFF" />
                <Text style={[styles.sourcesBtnText, { fontSize: s(13) }]}>
                  {activeDownloads.length > 0 ? `Downloads (${activeDownloads.length})` : 'Downloads'}
                </Text>
              </TouchableOpacity>
            ) : null}
          </View>
        </View>

        {/* Fila 1: Catálogo principal */}
        <Animated.View entering={FadeInDown.duration(400).delay(60)}>
          <Text style={[styles.sectionTitle, { fontSize: s(24), marginBottom: s(12) }]}>
            {primaryTitle}
          </Text>

          {isLoading ? (
            <View style={styles.loadingRow}>
              <MaterialCommunityIcons name="loading" size={16} color="rgba(255,255,255,0.4)" />
              <Text style={styles.loadingText}>{t('store.loadingOffers')}</Text>
            </View>
          ) : primaryList.length === 0 ? (
            <Text style={styles.emptyShelfText}>
              {activeTab === 'wishlist'
                ? 'Your wishlist is empty. Open any game and tap the heart icon to save it.'
                : 'No games found in this section.'}
            </Text>
          ) : (
            <ScrollView
              ref={primaryScrollRef}
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={{ gap: s(35), paddingRight: s(60) }}
            >
              {primaryList.map((offer, index) => renderCard(offer, index, false))}
            </ScrollView>
          )}
        </Animated.View>

        {/* Fila 2: Secundaria */}
        {secondaryList.length > 0 && (
          <Animated.View entering={FadeInDown.duration(400).delay(120)} style={{ marginTop: s(22) }}>
            <Text style={[styles.sectionTitle, { fontSize: s(24), marginBottom: s(12) }]}>
              {secondaryTitle}
            </Text>

            <ScrollView
              ref={secondaryScrollRef}
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={{ gap: s(35), paddingRight: s(60) }}
            >
              {secondaryList.map((offer, index) => renderCard(offer, index, true))}
            </ScrollView>
          </Animated.View>
        )}
      </Animated.View>

      <StoreGameDetailModal
        visible={Boolean(detailItem)}
        item={detailItem}
        language={language}
        onClose={() => setDetailItem(null)}
        onOpenStoreSettings={onOpenStoreSettings}
        onOpenDownloads={onOpenDownloads}
        onWishlistChanged={() => setWishlistTick((n) => n + 1)}
      />
    </Animated.View>
  );
});

const styles = StyleSheet.create({
  container: {
    paddingTop: 2,
    maxWidth: '100%' as any,
  },
  toolbarRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  tabsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
  },
  tabPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderRadius: 20,
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.1)',
  },
  tabPillActive: {
    backgroundColor: '#FFFFFF',
    borderColor: '#FFFFFF',
  },
  tabPillText: {
    color: 'rgba(255,255,255,0.82)',
    fontFamily: 'SSTMedium',
  },
  tabPillTextActive: {
    color: '#0A0E1A',
    fontFamily: 'SSTBold',
  },
  rightToolbar: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderRadius: 18,
    backgroundColor: 'rgba(0,0,0,0.45)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.15)',
  },
  searchInput: {
    flex: 1,
    color: '#FFF',
    fontFamily: 'SSTRg',
  },
  sourcesBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderRadius: 18,
    backgroundColor: 'rgba(255,255,255,0.1)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.16)',
  },
  sourcesBtnText: {
    color: '#FFF',
    fontFamily: 'SSTMedium',
  },
  toolbarItemFocused: {
    borderWidth: 2,
    borderColor: '#FFFFFF',
    transform: [{ scale: 1.04 }],
  } as any,
  sectionTitle: {
    color: '#FFFFFF',
    fontFamily: 'SSTLight',
    fontWeight: '200',
    letterSpacing: 0.2,
  },
  loadingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 8,
  },
  loadingText: {
    color: 'rgba(255,255,255,0.35)',
    fontSize: 13,
    fontStyle: 'italic',
  },
  emptyShelfText: {
    color: 'rgba(255,255,255,0.55)',
    fontSize: 14,
    fontFamily: 'SSTLight',
    paddingVertical: 14,
  },
  card: {
    backgroundColor: 'rgba(255,255,255,0.05)',
    overflow: 'visible',
    position: 'relative',
    borderWidth: 2,
    borderColor: 'transparent',
  } as any,
  cardFocused: {
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.35,
    shadowRadius: 10,
  } as any,
  cardImage: {
    width: '100%',
  },
  discountBadge: {
    position: 'absolute',
    top: 8,
    left: 8,
    backgroundColor: '#1a9c3e',
    zIndex: 10,
  },
  discountText: {
    color: '#FFFFFF',
    fontWeight: '700',
  },
  soonBadge: {
    position: 'absolute',
    top: 8,
    left: 8,
    backgroundColor: 'rgba(60,100,200,0.85)',
    zIndex: 10,
  },
  soonText: {
    color: '#FFFFFF',
    fontWeight: '600',
  },
  sourcePill: {
    position: 'absolute',
    top: 8,
    right: 8,
    backgroundColor: 'rgba(0,0,0,0.68)',
    zIndex: 10,
  },
  sourcePillText: {
    color: 'rgba(255,255,255,0.85)',
    fontFamily: 'SSTBold',
    letterSpacing: 0.5,
  },
  cardInfo: {
    backgroundColor: 'rgba(15,20,35,0.95)',
  },
  cardTitle: {
    color: '#FFFFFF',
    fontFamily: 'SSTMedium',
    fontWeight: '500',
  },
  priceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  originalPrice: {
    color: 'rgba(255,255,255,0.4)',
    textDecorationLine: 'line-through',
  },
  finalPrice: {
    color: '#4fc3f7',
    fontFamily: 'SSTBold',
    fontWeight: '700',
  },
  storeLink: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  storeLinkText: {
    color: 'rgba(255,255,255,0.45)',
    textDecorationLine: 'underline',
  },
  storeLinkFocused: {
    opacity: 1,
    transform: [{ scale: 1.02 }],
  } as any,
  storeLinkTextFocused: {
    color: '#FFFFFF',
    textDecorationLine: 'underline',
  },
  focusedGameTitle: {
    color: '#FFFFFF',
    fontFamily: 'SSTBold',
    fontWeight: '700',
    letterSpacing: 0.5,
    textShadowColor: 'rgba(0,0,0,0.85)',
    textShadowOffset: { width: 0, height: 2 },
    textShadowRadius: 8,
  },
});

export default StoreFrontPanel;
