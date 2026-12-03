/**
 * Agregador de fuentes de metadatos por campo. Cada fuente devuelve la misma
 * forma normalizada para que el sync y la ficha la consuman por igual:
 * - rating en escala 0-5
 * - releaseDate como 'YYYY-MM-DD'
 */
import { fetchPsnMetadata, psnLocaleForLanguage } from './psnMetadataService';
import { fetchRawgGameData } from './rawgService';
import { clearSteamMetadataCaches, fetchSteamInfo } from './steamDescriptionService';
import { cleanGameTitle } from './titleMatcher';
import type { Language } from '@/i18n/translations';

export interface SourceFieldData {
  description: string | null;
  rating: number | null;
  publisher: string | null;
  genres: string[];
  releaseDate: string | null;
  coverUrl: string | null;
  backgroundUrl: string | null;
  logoUrl: string | null;
  /** Etiqueta de clasificación del Store (solo PSN, ej. "Juego completo"). */
  classification: string | null;
  /** Video de YouTube (solo IGDB). */
  youtubeId: string | null;
}

const emptyData = (): SourceFieldData => ({
  description: null,
  rating: null,
  publisher: null,
  genres: [],
  releaseDate: null,
  coverUrl: null,
  backgroundUrl: null,
  logoUrl: null,
  classification: null,
  youtubeId: null,
});

const CACHE_HIT_TTL_MS = 15 * 60 * 1000;
const CACHE_MISS_TTL_MS = 2 * 60 * 1000;

interface CacheEntry {
  data: SourceFieldData | null;
  ts: number;
}

const steamCache = new Map<string, CacheEntry>();
const igdbCache = new Map<string, CacheEntry>();
const rawgCache = new Map<string, CacheEntry>();
const psnCache = new Map<string, CacheEntry>();

// ── Deduplicación de peticiones in-flight ─────────────────────────────────────
const steamInFlight = new Map<string, Promise<SourceFieldData | null>>();
const igdbInFlight = new Map<string, Promise<SourceFieldData | null>>();
const rawgInFlight = new Map<string, Promise<SourceFieldData | null>>();
const psnInFlight = new Map<string, Promise<SourceFieldData | null>>();

function cacheGet(map: Map<string, CacheEntry>, key: string): SourceFieldData | null | undefined {
  const entry = map.get(key);
  if (!entry) return undefined;
  const ttl = entry.data ? CACHE_HIT_TTL_MS : CACHE_MISS_TTL_MS;
  if (Date.now() - entry.ts > ttl) {
    map.delete(key);
    return undefined;
  }
  return entry.data;
}

function cacheSet(map: Map<string, CacheEntry>, key: string, data: SourceFieldData | null): void {
  map.set(key, { data, ts: Date.now() });
}

export function clearMetadataFieldCaches(): void {
  steamCache.clear();
  igdbCache.clear();
  rawgCache.clear();
  psnCache.clear();
  clearSteamMetadataCaches();
}

function toIsoDate(value: unknown): string | null {
  if (typeof value === 'string') {
    const match = value.match(/(\d{4})-(\d{2})-(\d{2})/);
    return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const date = new Date(value * 1000);
    const y = date.getUTCFullYear();
    const m = String(date.getUTCMonth() + 1).padStart(2, '0');
    const d = String(date.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return null;
}

export function parseIgdbGenres(game: any): string[] {
  const raw = game?.genres;
  if (!Array.isArray(raw)) return [];
  const names = raw
    .map((g: any) => (typeof g === 'string' ? g : g?.name))
    .filter((n: any): n is string => typeof n === 'string' && n.trim().length > 0);
  return [...new Set(names)];
}

export function parseIgdbPublishers(game: any): string[] {
  const companies = game?.involved_companies;
  if (Array.isArray(companies) && companies.length > 0) {
    const flagged = companies
      .filter((c: any) => c?.publisher)
      .map((c: any) => c?.company?.name ?? c?.name)
      .filter((n: any): n is string => typeof n === 'string' && n.trim().length > 0);
    if (flagged.length > 0) return [...new Set(flagged)];
    const devs = companies
      .filter((c: any) => c?.developer)
      .map((c: any) => c?.company?.name ?? c?.name)
      .filter((n: any): n is string => typeof n === 'string' && n.trim().length > 0);
    if (devs.length > 0) return [...new Set(devs)];
  }
  const direct = game?.publishers;
  if (Array.isArray(direct) && direct.length > 0) {
    const names = direct
      .map((p: any) => (typeof p === 'string' ? p : p?.name))
      .filter((n: any): n is string => typeof n === 'string' && n.trim().length > 0);
    if (names.length > 0) return [...new Set(names)];
  }
  return [];
}

function httpsCover(url: unknown, sizeTo: string): string | null {
  if (typeof url !== 'string' || !url) return null;
  const full = url.startsWith('//') ? `https:${url}` : url;
  return full.replace(/\/t_[^/]+\//, `/${sizeTo}/`);
}

function queryKeyFor(titleOrId: number | string): string {
  if (typeof titleOrId === 'number' || /^\d+$/.test(String(titleOrId))) {
    return String(titleOrId).trim();
  }
  const { clean } = cleanGameTitle(String(titleOrId));
  return (clean || String(titleOrId)).toLowerCase().trim();
}

/** Steam: descripción localizada, rating 0-5, ficha y arte (por AppID o nombre). */
export async function fetchSteamFieldData(
  titleOrAppId: number | string,
  language: Language,
): Promise<SourceFieldData | null> {
  const qKey = queryKeyFor(titleOrAppId);
  if (!qKey) return null;
  const key = `${language}:${qKey}`;
  const cached = cacheGet(steamCache, key);
  if (cached !== undefined) return cached;
  const inFlight = steamInFlight.get(key);
  if (inFlight) return inFlight;

  const promise = (async () => {
    try {
      const info = await fetchSteamInfo(titleOrAppId, language);
      const hasAny =
        Boolean(info.description) ||
        info.rating != null ||
        Boolean(info.publisher) ||
        info.genres.length > 0 ||
        Boolean(info.releaseDate);
      if (!hasAny) {
        cacheSet(steamCache, key, null);
        return null;
      }
      const data: SourceFieldData = {
        ...emptyData(),
        description: info.description,
        rating: info.rating,
        publisher: info.publisher,
        genres: info.genres,
        releaseDate: info.releaseDate,
        coverUrl: info.coverUrl,
        backgroundUrl: info.backgroundUrl,
        logoUrl: info.logoUrl,
      };
      cacheSet(steamCache, key, data);
      return data;
    } catch {
      return null;
    } finally {
      steamInFlight.delete(key);
    }
  })();

  steamInFlight.set(key, promise);
  return promise;
}

/** IGDB vía Electron (la API Key vive en el proceso principal). */
export async function fetchIgdbFieldData(title: string): Promise<SourceFieldData | null> {
  const cleaned = cleanGameTitle(title).clean || title;
  const key = cleaned.toLowerCase().trim();
  if (!key) return null;
  const cached = cacheGet(igdbCache, key);
  if (cached !== undefined) return cached;
  if (typeof window === 'undefined' || !(window as any).electronAPI?.fetchGameData) {
    return null;
  }
  const inFlight = igdbInFlight.get(key);
  if (inFlight) return inFlight;

  const promise = (async () => {
    try {
      const result = await (window as any).electronAPI.fetchGameData(title);
      if (!result?.success || !result.data) {
        cacheSet(igdbCache, key, null);
        return null;
      }
      const game = result.data;
      const rating = game.rating
        ? Math.round((game.rating / 20) * 10) / 10
        : (game.aggregated_rating ? Math.round((game.aggregated_rating / 20) * 10) / 10 : null);
      const data: SourceFieldData = {
        description: game.summary || game.storyline || null,
        rating,
        publisher: parseIgdbPublishers(game)[0] || null,
        genres: parseIgdbGenres(game),
        releaseDate: toIsoDate(game.first_release_date),
        coverUrl: httpsCover(game.cover?.url, 't_cover_big_2x'),
        backgroundUrl:
          httpsCover(game.artworks?.[0]?.url, 't_1080p') ||
          httpsCover(game.screenshots?.[0]?.url, 't_1080p'),
        logoUrl: null,
        classification: null,
        youtubeId: game.videos?.[0]?.video_id || null,
      };
      cacheSet(igdbCache, key, data);
      return data;
    } catch {
      return null;
    } finally {
      igdbInFlight.delete(key);
    }
  })();

  igdbInFlight.set(key, promise);
  return promise;
}

/** RAWG: rating 0-5, publicadoras, géneros y fecha tal cual. */
export async function fetchRawgFieldData(title: string): Promise<SourceFieldData | null> {
  const cleaned = cleanGameTitle(title).clean || title;
  const key = cleaned.toLowerCase().trim();
  if (!key) return null;
  const cached = cacheGet(rawgCache, key);
  if (cached !== undefined) return cached;
  const inFlight = rawgInFlight.get(key);
  if (inFlight) return inFlight;

  const promise = (async () => {
    try {
      const result = await fetchRawgGameData(cleaned);
      if (!result.success || !result.data) {
        cacheSet(rawgCache, key, null);
        return null;
      }
      const game = result.data;
      const rawDesc = game.description_raw || game.description || null;
      const cleanDesc = rawDesc
        ? rawDesc.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
        : null;
      const data: SourceFieldData = {
        description: cleanDesc,
        rating: typeof game.rating === 'number' && game.rating > 0 ? game.rating : null,
        publisher: game.publishers?.[0]?.name || game.developers?.[0]?.name || null,
        genres: (game.genres || []).map((g) => g.name).filter(Boolean),
        releaseDate: toIsoDate(game.released),
        coverUrl: game.background_image || null,
        backgroundUrl: game.background_image_additional || game.background_image || null,
        logoUrl: null,
        classification: null,
        youtubeId: null,
      };
      cacheSet(rawgCache, key, data);
      return data;
    } catch {
      return null;
    } finally {
      rawgInFlight.delete(key);
    }
  })();

  rawgInFlight.set(key, promise);
  return promise;
}

/** PSN (API propia /api/psn) con locale según el idioma de la app. */
export async function fetchPsnFieldData(title: string, language?: string | null): Promise<SourceFieldData | null> {
  const locale = psnLocaleForLanguage(language);
  const cleaned = cleanGameTitle(title).clean || title;
  const key = `${locale}:${cleaned.toLowerCase().trim()}`;
  if (!cleaned.trim()) return null;
  const cached = cacheGet(psnCache, key);
  if (cached !== undefined) return cached;
  const inFlight = psnInFlight.get(key);
  if (inFlight) return inFlight;

  const promise = (async () => {
    try {
      const result = await fetchPsnMetadata(cleaned, { locale });
      if (!result || (!result.details && !result.match)) {
        cacheSet(psnCache, key, null);
        return null;
      }
      const cover = result.details?.coverUrl || result.match?.coverUrl || null;
      const data: SourceFieldData = {
        description: result.details?.description || null,
        rating: result.details?.communityScore != null
          ? Math.round((result.details.communityScore / 20) * 10) / 10
          : null,
        publisher: result.details?.publisher || null,
        genres: result.details?.genres || [],
        releaseDate: toIsoDate(result.details?.releaseDate),
        coverUrl: cover,
        backgroundUrl: result.details?.backgroundUrl || result.match?.backgroundUrl || null,
        logoUrl: cover,
        classification: result.match?.classificationLabel || result.match?.classification || null,
        youtubeId: null,
      };
      cacheSet(psnCache, key, data);
      return data;
    } catch {
      return null;
    } finally {
      psnInFlight.delete(key);
    }
  })();

  psnInFlight.set(key, promise);
  return promise;
}
