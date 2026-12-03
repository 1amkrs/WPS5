/**
 * Agregador unificado de metadatos para WPS5.
 * Centraliza la resolución por campo (descripción, puntuación, publicadora,
 * géneros, fecha, portada, fondo, logo y trailer) con:
 * - Limpieza de títulos (vía titleMatcher + fetchers)
 * - Preferencias por campo del usuario (resolveFieldSyncPreferences)
 * - Cadenas de fallback automáticas cuando la fuente principal falla o no tiene el dato
 * - Ejecución en 2 oleadas (solo consulta fallbacks si falta algún campo)
 */
import type { Language } from '@/i18n/translations';
import {
  clearMetadataFieldCaches,
  fetchIgdbFieldData,
  fetchPsnFieldData,
  fetchRawgFieldData,
  fetchSteamFieldData,
  type SourceFieldData,
} from './metadataFields';
import {
  resolveFieldSyncPreferences,
  type FieldSyncPreferences,
  type SyncFieldKey,
} from './metadataPreferences';
import { isPsnEligiblePlatform } from './psnMetadataService';
import { fetchSteamGridData } from './steamGridService';
import { cleanGameTitle } from './titleMatcher';

export type MetadataSourceId = 'steam' | 'steamgrid' | 'igdb' | 'rawg' | 'psn';

export interface FetchGameMetadataOptions {
  title: string;
  steamAppId?: number | string | null;
  platform?: string | null;
  language?: string | null;
  syncPreferences?: unknown;
  allowSteam?: boolean;
  includeArt?: boolean;
  forceRefresh?: boolean;
}

export interface AggregatedGameMetadata {
  description?: string;
  rating?: number;
  publisher?: string;
  genres?: string[];
  releaseDate?: string;
  image?: string;
  backgroundImage?: string;
  logo?: string;
  youtubeId?: string;
  classification?: string;
  resolvedSources: Partial<Record<SyncFieldKey, MetadataSourceId>>;
}

interface SteamGridArt {
  coverUrl: string | null;
  backgroundUrl: string | null;
  logoUrl: string | null;
}

function normalizeLang(_language?: string | null): Language {
  return 'en';
}

function buildChain(
  preferred: string,
  defaults: MetadataSourceId[],
  allowed: Set<MetadataSourceId>,
): MetadataSourceId[] {
  if (preferred === 'none') return [];
  const list: MetadataSourceId[] = [];
  const pushIfValid = (src: string) => {
    if (allowed.has(src as MetadataSourceId) && !list.includes(src as MetadataSourceId)) {
      list.push(src as MetadataSourceId);
    }
  };
  pushIfValid(preferred);
  for (const d of defaults) pushIfValid(d);
  return list;
}

async function querySource(
  source: MetadataSourceId,
  opts: {
    cleanedTitle: string;
    steamKey: number | string;
    language: Language;
  },
): Promise<{ fieldData?: SourceFieldData | null; steamGrid?: SteamGridArt | null }> {
  if (source === 'steam') {
    return { fieldData: await fetchSteamFieldData(opts.steamKey, opts.language).catch(() => null) };
  }
  if (source === 'igdb') {
    return { fieldData: await fetchIgdbFieldData(opts.cleanedTitle).catch(() => null) };
  }
  if (source === 'rawg') {
    return { fieldData: await fetchRawgFieldData(opts.cleanedTitle).catch(() => null) };
  }
  if (source === 'psn') {
    return { fieldData: await fetchPsnFieldData(opts.cleanedTitle, opts.language).catch(() => null) };
  }
  // steamgrid
  try {
    const res = await fetchSteamGridData(opts.cleanedTitle);
    if (res?.success && res.data) {
      return {
        steamGrid: {
          coverUrl: res.data.grid || null,
          backgroundUrl: res.data.hero || null,
          logoUrl: res.data.logo || null,
        },
      };
    }
  } catch {
    // ignore
  }
  return { steamGrid: null };
}

function pickFieldValue(
  field: SyncFieldKey,
  source: MetadataSourceId,
  sources: Partial<Record<MetadataSourceId, SourceFieldData | null>>,
  steamGrid: SteamGridArt | null,
): any {
  if (source === 'steamgrid') {
    if (!steamGrid) return null;
    if (field === 'cover') return steamGrid.coverUrl;
    if (field === 'background') return steamGrid.backgroundUrl;
    if (field === 'logo') return steamGrid.logoUrl;
    return null;
  }

  const data = sources[source];
  if (!data) return null;

  switch (field) {
    case 'description':
      return data.description || null;
    case 'rating':
      return data.rating != null ? data.rating : null;
    case 'publisher':
      return data.publisher || null;
    case 'genres':
      return Array.isArray(data.genres) && data.genres.length > 0 ? data.genres : null;
    case 'releaseDate':
      return data.releaseDate || null;
    case 'cover':
      return data.coverUrl || null;
    case 'background':
      return data.backgroundUrl || null;
    case 'logo':
      return data.logoUrl || null;
    default:
      return null;
  }
}

export async function fetchAggregatedGameMetadata(
  options: FetchGameMetadataOptions,
): Promise<AggregatedGameMetadata> {
  const rawTitle = String(options.title || '').trim();
  const emptyResult: AggregatedGameMetadata = { resolvedSources: {} };
  if (!rawTitle) return emptyResult;

  if (options.forceRefresh) {
    clearMetadataFieldCaches();
  }

  const language = normalizeLang(options.language);
  const prefs: FieldSyncPreferences = resolveFieldSyncPreferences(options.syncPreferences);
  const psnEligible = isPsnEligiblePlatform(options.platform);
  const allowSteam = options.allowSteam !== false;
  const includeArt = options.includeArt !== false;
  const cleanedTitle = cleanGameTitle(rawTitle).clean || rawTitle;
  const hasSteamAppId = options.steamAppId != null && String(options.steamAppId).trim() !== '';
  const steamKey: number | string = hasSteamAppId ? (options.steamAppId as number | string) : cleanedTitle;

  const allowedInfo = new Set<MetadataSourceId>(['igdb', 'rawg']);
  if (allowSteam) allowedInfo.add('steam');
  if (psnEligible) allowedInfo.add('psn');

  const allowedArt = new Set<MetadataSourceId>(['steamgrid', 'igdb', 'rawg']);
  if (allowSteam) allowedArt.add('steam');
  if (psnEligible) allowedArt.add('psn');

  const effPref = (src: string, isArt: boolean): string => {
    if (src === 'psn' && !psnEligible) return isArt ? 'steamgrid' : 'igdb';
    if (src === 'steam' && !allowSteam) return isArt ? 'steamgrid' : 'igdb';
    return src;
  };

  const textFallbackOrder: MetadataSourceId[] = hasSteamAppId
    ? ['steam', 'igdb', 'rawg', 'psn']
    : (psnEligible ? ['igdb', 'steam', 'psn', 'rawg'] : ['igdb', 'rawg', 'steam']);

  const chains: Record<SyncFieldKey, MetadataSourceId[]> = {
    description: buildChain(effPref(prefs.description, false), textFallbackOrder, allowedInfo),
    rating: buildChain(effPref(prefs.rating, false), textFallbackOrder, allowedInfo),
    publisher: buildChain(effPref(prefs.publisher, false), textFallbackOrder, allowedInfo),
    genres: buildChain(effPref(prefs.genres, false), textFallbackOrder, allowedInfo),
    releaseDate: buildChain(effPref(prefs.releaseDate, false), textFallbackOrder, allowedInfo),
    cover: includeArt
      ? buildChain(effPref(prefs.cover, true), ['steamgrid', 'igdb', 'steam', 'psn', 'rawg'], allowedArt)
      : [],
    background: includeArt
      ? buildChain(effPref(prefs.background, true), ['steamgrid', 'igdb', 'rawg', 'steam', 'psn'], allowedArt)
      : [],
    logo: includeArt
      ? buildChain(effPref(prefs.logo, true), ['steamgrid', 'steam', 'psn'], allowedArt)
      : [],
  };

  const queried = new Set<MetadataSourceId>();
  const sourceResults: Partial<Record<MetadataSourceId, SourceFieldData | null>> = {};
  let steamGridResult: SteamGridArt | null = null;

  const fetchBatch = async (toFetch: MetadataSourceId[]) => {
    const unique = toFetch.filter((s) => !queried.has(s));
    if (unique.length === 0) return;
    unique.forEach((s) => queried.add(s));
    await Promise.all(
      unique.map(async (src) => {
        const res = await querySource(src, { cleanedTitle, steamKey, language });
        if (src === 'steamgrid') {
          steamGridResult = res.steamGrid ?? null;
        } else {
          sourceResults[src] = res.fieldData ?? null;
        }
      }),
    );
  };

  // Oleada 1: consultar todas las fuentes primarias preferidas en paralelo.
  const primarySources: MetadataSourceId[] = [];
  (Object.keys(chains) as SyncFieldKey[]).forEach((field) => {
    const first = chains[field][0];
    if (first && !primarySources.includes(first)) primarySources.push(first);
  });
  await fetchBatch(primarySources);

  // Resolver campos disponibles tras Oleada 1 y detectar qué fuentes de fallback hacen falta.
  const resolveField = (field: SyncFieldKey): { value: any; source?: MetadataSourceId } => {
    for (const src of chains[field]) {
      const val = pickFieldValue(field, src, sourceResults, steamGridResult);
      if (val != null) return { value: val, source: src };
    }
    return { value: null };
  };

  const fallbackSources: MetadataSourceId[] = [];
  (Object.keys(chains) as SyncFieldKey[]).forEach((field) => {
    if (chains[field].length <= 1) return;
    const current = resolveField(field);
    if (current.value == null) {
      for (const candidateSrc of chains[field].slice(1)) {
        if (!queried.has(candidateSrc) && !fallbackSources.includes(candidateSrc)) {
          fallbackSources.push(candidateSrc);
        }
      }
    }
  });

  // Oleada 2 (solo si algún campo quedó vacío): consultar fuentes de respaldo.
  if (fallbackSources.length > 0) {
    await fetchBatch(fallbackSources);
  }

  const out: AggregatedGameMetadata = { resolvedSources: {} };

  const desc = resolveField('description');
  if (desc.value) {
    out.description = desc.value;
    if (desc.source) out.resolvedSources.description = desc.source;
  }

  const rating = resolveField('rating');
  if (rating.value != null) {
    out.rating = rating.value;
    if (rating.source) out.resolvedSources.rating = rating.source;
  }

  const publisher = resolveField('publisher');
  if (publisher.value) {
    out.publisher = publisher.value;
    if (publisher.source) out.resolvedSources.publisher = publisher.source;
  }

  const genres = resolveField('genres');
  if (genres.value) {
    out.genres = genres.value;
    if (genres.source) out.resolvedSources.genres = genres.source;
  }

  const releaseDate = resolveField('releaseDate');
  if (releaseDate.value) {
    out.releaseDate = releaseDate.value;
    if (releaseDate.source) out.resolvedSources.releaseDate = releaseDate.source;
  }

  if (includeArt) {
    const cover = resolveField('cover');
    if (cover.value) {
      out.image = cover.value;
      if (cover.source) out.resolvedSources.cover = cover.source;
    }

    const bg = resolveField('background');
    if (bg.value) {
      out.backgroundImage = bg.value;
      if (bg.source) out.resolvedSources.background = bg.source;
    }

    const logo = resolveField('logo');
    if (logo.value) {
      out.logo = logo.value;
      if (logo.source) out.resolvedSources.logo = logo.source;
    }
  }

  const yt = sourceResults.igdb?.youtubeId;
  if (yt) out.youtubeId = yt;

  const classification = sourceResults.psn?.classification;
  if (classification) out.classification = classification;

  return out;
}

/** Ejecuta tareas asíncronas con un límite de concurrencia para evitar saturar APIs. */
export async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (true) {
        const idx = nextIndex++;
        if (idx >= items.length) break;
        results[idx] = await worker(items[idx], idx);
      }
    }),
  );

  return results;
}
