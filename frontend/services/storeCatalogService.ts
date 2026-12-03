/**
 * Servicio de catálogo enriquecido para la tienda estilo Hydra en UI PS5.
 * Soporta pestañas (discover, deals, free, upcoming, wishlist), búsqueda en vivo,
 * ficha completa de juego (screenshots, trailers, requisitos PC, metacritic)
 * y lista de deseos local.
 */
import { Platform } from 'react-native';
import { psnLocaleForLanguage } from './psnMetadataService';
import { STEAM_API_LANG } from './steamLanguage';
import { extractSteamAppId, LOCAL_FALLBACK_OFFERS, StoreOffer } from './storeService';

export type StoreTabId = 'discover' | 'deals' | 'free' | 'upcoming' | 'wishlist';

export interface StoreCatalogItem extends StoreOffer {
  source?: 'steam' | 'epic' | 'psn';
  steamAppId?: number;
  psnId?: string;
  psnRoute?: 'product' | 'concept';
  isFree?: boolean;
  platforms?: string[];
  releaseDate?: string;
}

export interface StoreCatalogResponse {
  tab: string;
  query?: string;
  featured: StoreCatalogItem[];
  secondary: StoreCatalogItem[];
  items: StoreCatalogItem[];
}

export interface StoreScreenshot {
  id: number | string;
  thumbnail: string;
  full: string;
}

export interface StoreMovie {
  id: number | string;
  name: string;
  thumbnail: string;
  mp4: string | null;
  webm: string | null;
}

export interface StoreGameDetails {
  title: string;
  description: string;
  detailedDescription: string;
  developers: string[];
  publishers: string[];
  releaseDate: string | null;
  genres: string[];
  categories: string[];
  steamAppId: number | null;
  headerImage: string | null;
  backgroundImage: string | null;
  logo: string | null;
  screenshots: StoreScreenshot[];
  movies: StoreMovie[];
  pcRequirements: {
    minimum: string;
    recommended: string;
  };
  metacritic: number | null;
  communityScore: number | null;
  price: string | null;
  originalPrice: string | null;
  discountPercent: number | null;
  url: string | null;
}

const STORE_API_URL =
  (typeof process !== 'undefined' && process.env?.EXPO_PUBLIC_STORE_API_URL) ||
  'http://localhost:3000';

const WISHLIST_STORAGE_KEY = 'wps5_store_wishlist_v1';

async function fetchJson<T>(url: string, timeoutMs = 9000): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Fallback directo a Steam en caso de que el backend local aún esté iniciando. */
async function fallbackCatalogFromSteam(tab: StoreTabId, query: string, _language: string): Promise<StoreCatalogResponse> {
  const steamLang = STEAM_API_LANG.en;

  if (query.trim()) {
    const isPlainBrowser = typeof window !== 'undefined' && !(window as any).electronAPI;
    const searchUrl = isPlainBrowser
      ? `${STORE_API_URL}/api/store/steam-search?term=${encodeURIComponent(query.trim())}&l=${encodeURIComponent(steamLang)}`
      : `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(query.trim())}&l=${steamLang}&cc=US`;
    const raw = await fetchJson<any>(searchUrl);
    const items: StoreCatalogItem[] = (raw?.items || []).slice(0, 18).map((it: any) => {
      const appId = Number(it.id);
      const cents = it.price?.final;
      const isFree = cents === 0 && !it.price?.discount_percent;
      return {
        id: `steam_search_${appId}`,
        title: it.name,
        price: isFree ? 'Free' : (cents != null ? `US$${(cents / 100).toFixed(2)}` : 'View Price'),
        discountPercent: it.price?.discount_percent || undefined,
        image: it.tiny_image || `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appId}/header.jpg`,
        backgroundImage: `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appId}/library_hero.jpg`,
        logo: `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appId}/logo.png`,
        type: 'offer',
        url: `https://store.steampowered.com/app/${appId}`,
        source: 'steam',
        steamAppId: appId,
        isFree,
      };
    });
    return { tab: 'search', query, featured: items, secondary: [], items };
  }

  if (Platform.OS === 'web' && (window as any).electronAPI?.fetchSteamSpecials) {
    try {
      const raw = await (window as any).electronAPI.fetchSteamSpecials();
      const mapItem = (it: any, type: 'offer' | 'release'): StoreCatalogItem => ({
        id: `steam_${type}_${it.id}`,
        title: it.name,
        price: it.final_price === 0 ? 'Free' : (it.final_price != null ? `US$${(it.final_price / 100).toFixed(2)}` : 'Coming Soon'),
        originalPrice: it.discounted && it.original_price ? `US$${(it.original_price / 100).toFixed(2)}` : undefined,
        discountPercent: it.discounted ? it.discount_percent : undefined,
        image: it.large_capsule_image || it.header_image || '',
        backgroundImage: `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${it.id}/library_hero.jpg`,
        logo: `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${it.id}/logo.png`,
        type,
        url: `https://store.steampowered.com/app/${it.id}`,
        source: 'steam',
        steamAppId: Number(it.id),
      });

      const specials = (raw?.specials?.items || []).filter((i: any) => i.discounted).map((i: any) => mapItem(i, 'offer'));
      const top = (raw?.top_sellers?.items || []).map((i: any) => mapItem(i, 'offer'));
      const soon = (raw?.coming_soon?.items || []).slice(0, 12).map((i: any) => mapItem(i, 'release'));
      const featured = tab === 'deals' ? specials : (tab === 'upcoming' ? soon : (top.length ? top : specials));
      const secondary = tab === 'upcoming' ? [] : soon;
      if (featured.length > 0 || secondary.length > 0) {
        return { tab, featured, secondary, items: [...featured, ...secondary] };
      }
    } catch {
      // ignore
    }
  }

  return {
    tab,
    featured: LOCAL_FALLBACK_OFFERS.filter((o) => o.type === 'offer'),
    secondary: LOCAL_FALLBACK_OFFERS.filter((o) => o.type === 'release'),
    items: LOCAL_FALLBACK_OFFERS,
  };
}

export async function fetchStoreCatalog(opts: {
  tab?: StoreTabId;
  query?: string;
  language?: string;
}): Promise<StoreCatalogResponse> {
  const tab = opts.tab || 'discover';
  const query = (opts.query || '').trim();
  const locale = psnLocaleForLanguage(opts.language);

  if (tab === 'wishlist' && !query) {
    const wl = loadStoreWishlist();
    return {
      tab: 'wishlist',
      featured: wl,
      secondary: [],
      items: wl,
    };
  }

  const params = new URLSearchParams({ tab, locale });
  if (query) params.set('q', query);

  const remote = await fetchJson<StoreCatalogResponse>(`${STORE_API_URL}/api/store/catalog?${params.toString()}`);
  if (remote && (remote.featured?.length || remote.secondary?.length || query)) {
    return remote;
  }

  return fallbackCatalogFromSteam(tab, query, opts.language || 'en');
}

export async function fetchStoreGameDetails(
  item: StoreCatalogItem,
  language?: string,
): Promise<StoreGameDetails | null> {
  const locale = psnLocaleForLanguage(language);
  const steamAppId = item.steamAppId ?? extractSteamAppId(item);
  const params = new URLSearchParams({
    title: item.title,
    locale,
  });
  if (steamAppId) params.set('steamAppId', String(steamAppId));
  if (item.psnId) params.set('psnId', item.psnId);
  if (item.psnRoute) params.set('psnRoute', item.psnRoute);

  const remote = await fetchJson<StoreGameDetails>(`${STORE_API_URL}/api/store/details?${params.toString()}`, 10000);
  if (remote) return remote;

  // Fallback minimal detail if backend offline
  return {
    title: item.title,
    description: '',
    detailedDescription: '',
    developers: [],
    publishers: [],
    releaseDate: item.releaseDate || null,
    genres: [],
    categories: [],
    steamAppId: steamAppId || null,
    headerImage: item.image || null,
    backgroundImage: item.backgroundImage || item.image || null,
    logo: item.logo || null,
    screenshots: [],
    movies: [],
    pcRequirements: { minimum: '', recommended: '' },
    metacritic: null,
    communityScore: null,
    price: item.price || null,
    originalPrice: item.originalPrice || null,
    discountPercent: item.discountPercent || null,
    url: item.url || null,
  };
}

export function loadStoreWishlist(): StoreCatalogItem[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(WISHLIST_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function isInStoreWishlist(item: Pick<StoreCatalogItem, 'id' | 'title'>): boolean {
  const list = loadStoreWishlist();
  const norm = item.title.trim().toLowerCase();
  return list.some((w) => w.id === item.id || w.title.trim().toLowerCase() === norm);
}

export function toggleStoreWishlist(item: StoreCatalogItem): { added: boolean; items: StoreCatalogItem[] } {
  const list = loadStoreWishlist();
  const norm = item.title.trim().toLowerCase();
  const existsIdx = list.findIndex((w) => w.id === item.id || w.title.trim().toLowerCase() === norm);
  let next: StoreCatalogItem[];
  let added = false;
  if (existsIdx >= 0) {
    next = list.filter((_, i) => i !== existsIdx);
  } else {
    added = true;
    next = [item, ...list];
  }
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(WISHLIST_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  }
  return { added, items: next };
}
