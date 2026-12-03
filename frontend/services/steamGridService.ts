/**
 * Servicio para obtener assets (grids, heroes, logos, iconos) de SteamGridDB.
 * Funciona directamente desde el frontend — en Electron con webSecurity:false
 * no hay problemas de CORS.  Si se ejecuta en el navegador normal y la API
 * rechaza la petición, se devuelven arrays vacíos.
 */

import { buildSearchQueries } from './titleMatcher';

const WORKER_API_BASE = 'https://wps5-api.wps5-api.workers.dev';

export interface SteamGridAsset {
  id: number;
  url: string;
  thumb: string;
  width: number;
  height: number;
  author: { name: string; avatar: string };
}

export interface SteamGridAssetsResult {
  grids: SteamGridAsset[];
  heroes: SteamGridAsset[];
  logos: SteamGridAsset[];
  icons: SteamGridAsset[];
}

/**
 * Mapea un item crudo de la API a nuestro tipo SteamGridAsset.
 */
function mapAsset(raw: any): SteamGridAsset {
  return {
    id: raw.id,
    url: raw.url || raw.thumb || '',
    thumb: raw.thumb || raw.url || '',
    width: raw.width || 0,
    height: raw.height || 0,
    author: {
      name: raw.author?.name || 'Anonymous',
      avatar: raw.author?.avatar || '',
    },
  };
}

function safeCleanAssets(items: any[]): any[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const clean = items.filter((a) => !a?.nsfw && !a?.humor && !a?.epilepsy);
  return clean.length > 0 ? clean : items;
}

/**
 * Elige la portada: evita NSFW/humor si hay limpios, prioriza 1:1 luego 2:3,
 * y ordena por votos y resolución.
 */
function pickPreferredGrid(grids: any[]): any | null {
  const pool = safeCleanAssets(grids);
  if (pool.length === 0) return null;
  const sorted = [...pool].sort((a, b) => {
    const aw = Number(a?.width) || 0;
    const ah = Number(a?.height) || 0;
    const bw = Number(b?.width) || 0;
    const bh = Number(b?.height) || 0;
    const aShape = aw > 0 && aw === ah ? 2 : (ah > aw ? 1 : 0);
    const bShape = bw > 0 && bw === bh ? 2 : (bh > bw ? 1 : 0);
    if (aShape !== bShape) return bShape - aShape;
    const aVotes = Number(a?.upvotes ?? a?.score ?? 0);
    const bVotes = Number(b?.upvotes ?? b?.score ?? 0);
    if (aVotes !== bVotes) return bVotes - aVotes;
    return (bw * bh) - (aw * ah);
  });
  return sorted[0];
}

function pickPreferredByQuality(items: any[]): any | null {
  const pool = safeCleanAssets(items);
  if (pool.length === 0) return null;
  const sorted = [...pool].sort((a, b) => {
    const aVotes = Number(a?.upvotes ?? a?.score ?? 0);
    const bVotes = Number(b?.upvotes ?? b?.score ?? 0);
    if (aVotes !== bVotes) return bVotes - aVotes;
    return ((Number(b?.width) || 0) * (Number(b?.height) || 0)) - ((Number(a?.width) || 0) * (Number(a?.height) || 0));
  });
  return sorted[0];
}

export interface SteamGridDataResult {
  success: boolean;
  data?: {
    grid: string | null;
    hero: string | null;
    logo: string | null;
  };
  error?: string;
}

/**
  * Obtiene la portada (priorizando 1:1, luego 2:3, luego cualquiera), el fondo (hero) y el logo de un juego desde SteamGridDB.
  */
export async function fetchSteamGridData(
  title: string
): Promise<SteamGridDataResult> {
  if (!title) return { success: false, error: 'Título no proporcionado' };

  const queries = buildSearchQueries(title);
  if (queries.length === 0) return { success: false, error: 'Título no proporcionado' };

  if (typeof window !== 'undefined' && (window as any).electronAPI?.fetchSteamGridData) {
    try {
      const res = await (window as any).electronAPI.fetchSteamGridData(title);
      if (res.success) return res;
    } catch (err) {
      console.warn('[SteamGrid] electronAPI fetchSteamGridData failed, trying direct fetch:', err);
    }
  }

  for (const q of queries) {
    try {
      const res = await fetch(`${WORKER_API_BASE}/api/steamgrid?title=${encodeURIComponent(q)}`);
      if (!res.ok) continue;
      const json = await res.json();
      if (!json.success || !json.game) continue;

      const chosenGrid = pickPreferredGrid(json.grids);
      const chosenHero = pickPreferredByQuality(json.heroes);
      const chosenLogo = pickPreferredByQuality(json.logos);
      const grid = chosenGrid?.url || chosenGrid?.thumb || null;
      const hero = chosenHero?.url || chosenHero?.thumb || null;
      const logo = chosenLogo?.url || chosenLogo?.thumb || null;

      if (grid || hero || logo) {
        return {
          success: true,
          data: { grid, hero, logo },
        };
      }
    } catch (err: any) {
      console.error('[SteamGrid] Direct Worker fetch failed:', err);
    }
  }

  return { success: false, error: 'Juego no encontrado en SteamGridDB' };
}

/**
 * Obtiene TODOS los assets de un juego dado su nombre.
 */
export async function fetchSteamGridAssets(
  title: string
): Promise<SteamGridAssetsResult> {
  const empty: SteamGridAssetsResult = {
    grids: [],
    heroes: [],
    logos: [],
    icons: [],
  };

  if (!title) return empty;

  // 1. Intentar vía electronAPI (proceso principal de Electron)
  if (typeof window !== 'undefined' && (window as any).electronAPI) {
    try {
      const res = await (window as any).electronAPI.fetchSteamGridAssets(title);
      if (res.success) {
        return {
          grids: (res.data.grids || []).map(mapAsset),
          heroes: (res.data.heroes || []).map(mapAsset),
          logos: (res.data.logos || []).map(mapAsset),
          icons: (res.data.icons || []).map(mapAsset),
        };
      }
    } catch (err) {
      console.warn('[SteamGrid] electronAPI call failed, trying direct fetch:', err);
    }
  }

  // 2. Fetch directo al Worker API
  try {
    const res = await fetch(`${WORKER_API_BASE}/api/steamgrid?title=${encodeURIComponent(title)}`);
    if (!res.ok) return empty;
    const json = await res.json();
    if (!json.success || !json.game) return empty;

    return {
      grids: (json.grids || []).map(mapAsset),
      heroes: (json.heroes || []).map(mapAsset),
      logos: (json.logos || []).map(mapAsset),
      icons: (json.icons || []).map(mapAsset),
    };
  } catch (err) {
    console.error('[SteamGrid] Direct Worker fetch failed:', err);
    return empty;
  }
}
