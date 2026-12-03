import type { Language } from '@/i18n/translations';
import { resolveFieldSyncPreferences } from './metadataPreferences';
import { STEAM_API_LANG } from './steamLanguage';
import { buildSearchQueries, pickBestMatch } from './titleMatcher';

const CACHE_TTL_MS = 15 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 8000;

interface TimedEntry<T> {
    value: T;
    ts: number;
}

const appIdCache = new Map<string, TimedEntry<number | null>>();
const ratingCache = new Map<number, TimedEntry<number | null>>();
const detailsCache = new Map<string, TimedEntry<SteamAppDetailsData | null>>();

function getTimed<T>(map: Map<any, TimedEntry<T>>, key: any): T | undefined {
    const entry = map.get(key);
    if (!entry) return undefined;
    if (Date.now() - entry.ts > CACHE_TTL_MS) {
        map.delete(key);
        return undefined;
    }
    return entry.value;
}

const stripHtml = (s: string) =>
    s
        .replace(/<[^>]*>/g, ' ')
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, '&')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/\s+/g, ' ')
        .trim();

const MONTH_MAP: Record<string, number> = {
    jan: 1, january: 1, ene: 1, enero: 1, janv: 1,
    feb: 2, february: 2, febr: 2, febrero: 2, fev: 2,
    mar: 3, march: 3, marzo: 3, marco: 3,
    apr: 4, april: 4, abr: 4, abril: 4,
    may: 5, mayo: 5, mai: 5, maio: 5,
    jun: 6, june: 6, junio: 6, junho: 6,
    jul: 7, july: 7, julio: 7, julho: 7,
    aug: 8, august: 8, ago: 8, agosto: 8,
    sep: 9, sept: 9, september: 9, set: 9, septiembre: 9, setembro: 9,
    oct: 10, october: 10, octub: 10, octubre: 10, out: 10, outubro: 10,
    nov: 11, november: 11, noviembre: 11, novembro: 11,
    dec: 12, december: 12, dic: 12, diciembre: 12, dez: 12, dezembro: 12,
};

/** Convierte fechas de Steam ("20 Apr, 2018", "20 abr. 2018", "20 de abr. de 2018", etc.) a YYYY-MM-DD. */
function parseSteamReleaseDate(raw: unknown): string | null {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const text = raw.trim();

    const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;

    const normalized = text
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\bde\b/g, ' ')
        .replace(/[.,]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    // "20 apr 2018" o "apr 20 2018"
    let m = normalized.match(/^(\d{1,2})\s+([a-z]+)\s+(\d{4})$/);
    if (m && MONTH_MAP[m[2]]) {
        const d = String(Number(m[1])).padStart(2, '0');
        const mo = String(MONTH_MAP[m[2]]).padStart(2, '0');
        return `${m[3]}-${mo}-${d}`;
    }

    m = normalized.match(/^([a-z]+)\s+(\d{1,2})\s+(\d{4})$/);
    if (m && MONTH_MAP[m[1]]) {
        const d = String(Number(m[2])).padStart(2, '0');
        const mo = String(MONTH_MAP[m[1]]).padStart(2, '0');
        return `${m[3]}-${mo}-${d}`;
    }

    // Fallback: al menos capturar el año si es solo "2018" o "Q3 2018"
    const parsed = Date.parse(text);
    if (!Number.isNaN(parsed)) {
        const dt = new Date(parsed);
        return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
    }
    return null;
}

async function fetchWithTimeout(url: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

export async function resolveAppId(name: string, language: Language): Promise<number | null> {
    const queries = buildSearchQueries(name);
    if (queries.length === 0) return null;

    const cacheKey = `${language}:${queries[0].toLowerCase()}`;
    const cached = getTimed(appIdCache, cacheKey);
    if (cached !== undefined) return cached;

    let sawNetworkError = false;
    const isPlainBrowser = typeof window !== 'undefined' && !(window as any).electronAPI;
    const storeApiBase =
        (typeof process !== 'undefined' && process.env?.EXPO_PUBLIC_STORE_API_URL) ||
        'http://localhost:3000';
    for (const q of queries) {
        try {
            const url = isPlainBrowser
                ? `${storeApiBase}/api/store/steam-search?term=${encodeURIComponent(q)}&l=${encodeURIComponent(STEAM_API_LANG[language])}`
                : `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(q)}&l=${STEAM_API_LANG[language]}&cc=US`;
            const res = await fetchWithTimeout(url);
            if (!res.ok) {
                sawNetworkError = true;
                continue;
            }
            const data = await res.json();
            const items: any[] = Array.isArray(data?.items) ? data.items : [];
            const matched = pickBestMatch(
                q,
                items,
                (it) => String(it?.name || ''),
                (it) => ({
                    isNonMainGame: it?.type && it.type !== 'app',
                    hasRichData: Boolean(it?.tiny_image),
                }),
                45,
            );
            if (matched?.item?.id) {
                appIdCache.set(cacheKey, { value: Number(matched.item.id), ts: Date.now() });
                return Number(matched.item.id);
            }
        } catch {
            sawNetworkError = true;
        }
    }

    if (!sawNetworkError) {
        appIdCache.set(cacheKey, { value: null, ts: Date.now() });
    }
    return null;
}

export interface SteamAppDetailsData {
    description: string | null;
    publisher: string | null;
    genres: string[];
    releaseDate: string | null;
    coverUrl: string | null;
    backgroundUrl: string | null;
    logoUrl: string | null;
}

export async function fetchSteamAppDetails(
    appid: number,
    language: Language
): Promise<SteamAppDetailsData | null> {
    const cacheKey = `${appid}_${language}`;
    const cached = getTimed(detailsCache, cacheKey);
    if (cached !== undefined) return cached;

    try {
        const res = await fetchWithTimeout(
            `https://store.steampowered.com/api/appdetails?appids=${appid}&filters=basic,genres,publishers,developers,release_date&l=${STEAM_API_LANG[language]}`
        );
        if (!res.ok) return null;
        const json = await res.json();
        const entry = json?.[String(appid)];
        if (!entry?.success || !entry?.data) {
            detailsCache.set(cacheKey, { value: null, ts: Date.now() });
            return null;
        }
        const d = entry.data;
        const rawDesc: string | undefined = d.short_description || d.about_the_game || d.detailed_description;
        let description = rawDesc ? stripHtml(rawDesc) : null;
        if (description && description.length > 900) {
            description = description.slice(0, 897).trimEnd() + '…';
        }

        const publishers: string[] = Array.isArray(d.publishers) ? d.publishers.filter((p: any) => typeof p === 'string' && p.trim()) : [];
        const developers: string[] = Array.isArray(d.developers) ? d.developers.filter((p: any) => typeof p === 'string' && p.trim()) : [];
        const genres: string[] = Array.isArray(d.genres)
            ? d.genres.map((g: any) => g?.description).filter((g: any): g is string => typeof g === 'string' && g.trim().length > 0)
            : [];
        const releaseDate = d.release_date?.coming_soon ? null : parseSteamReleaseDate(d.release_date?.date);

        const result: SteamAppDetailsData = {
            description,
            publisher: publishers[0] || developers[0] || null,
            genres: [...new Set(genres)],
            releaseDate,
            coverUrl: `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appid}/library_600x900_2x.jpg`,
            backgroundUrl: `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appid}/library_hero.jpg`,
            logoUrl: `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appid}/logo.png`,
        };
        detailsCache.set(cacheKey, { value: result, ts: Date.now() });
        return result;
    } catch (e) {
        console.warn('[SteamDescription] Error:', e);
        return null;
    }
}

/**
 * Descripción corta del juego en el idioma del usuario.
 * Acepta un appid (juegos de Steam) o un nombre (juegos manuales).
 */
export async function fetchSteamDescription(
    appIdOrName: number | string | null,
    language: Language
): Promise<string | null> {
    if (!appIdOrName) return null;
    const appid =
        typeof appIdOrName === 'number' || /^\d+$/.test(String(appIdOrName))
            ? Number(appIdOrName)
            : await resolveAppId(String(appIdOrName), language);
    if (!appid) return null;
    const details = await fetchSteamAppDetails(appid, language);
    return details?.description ?? null;
}

/** true si el texto está vacío o es el placeholder "Tiempo jugado: X horas" que se guardó como descripción */
export const isPlaytimePlaceholder = (text?: string | null): boolean => {
    if (!text || !text.trim()) return true;
    return /^(tiempo jugado|time played|tempo jogado)\s*:/i.test(text.trim());
};

/** Rating 0-5 según % de reseñas positivas de Steam (null si hay < 10 reseñas) */
export async function fetchSteamRating(appid: number): Promise<number | null> {
    const cached = getTimed(ratingCache, appid);
    if (cached !== undefined) return cached;
    try {
        const res = await fetchWithTimeout(
            `https://store.steampowered.com/appreviews/${appid}?json=1&language=all&purchase_type=all&num_per_page=0`
        );
        if (!res.ok) return null;
        const q = (await res.json())?.query_summary;
        const pos = Number(q?.total_positive ?? 0);
        const neg = Number(q?.total_negative ?? 0);
        const total = pos + neg;
        const rating = total >= 10 ? Math.round((pos / total) * 5 * 10) / 10 : null;
        ratingCache.set(appid, { value: rating, ts: Date.now() });
        return rating;
    } catch {
        return null;
    }
}

export interface SteamFullInfo {
    appid: number | null;
    description: string | null;
    rating: number | null;
    publisher: string | null;
    genres: string[];
    releaseDate: string | null;
    coverUrl: string | null;
    backgroundUrl: string | null;
    logoUrl: string | null;
}

/** Descripción localizada, ficha y rating de Steam, por appid o por nombre */
export async function fetchSteamInfo(
    appIdOrName: number | string | null,
    language: Language
): Promise<SteamFullInfo> {
    const empty: SteamFullInfo = {
        appid: null,
        description: null,
        rating: null,
        publisher: null,
        genres: [],
        releaseDate: null,
        coverUrl: null,
        backgroundUrl: null,
        logoUrl: null,
    };
    if (!appIdOrName) return empty;

    const appid =
        typeof appIdOrName === 'number' || /^\d+$/.test(String(appIdOrName))
            ? Number(appIdOrName)
            : await resolveAppId(String(appIdOrName), language);
    if (!appid) return empty;

    const [details, rating] = await Promise.all([
        fetchSteamAppDetails(appid, language),
        fetchSteamRating(appid),
    ]);

    return {
        appid,
        description: details?.description ?? null,
        rating,
        publisher: details?.publisher ?? null,
        genres: details?.genres ?? [],
        releaseDate: details?.releaseDate ?? null,
        coverUrl: details?.coverUrl ?? null,
        backgroundUrl: details?.backgroundUrl ?? null,
        logoUrl: details?.logoUrl ?? null,
    };
}

export function clearSteamMetadataCaches(): void {
    appIdCache.clear();
    ratingCache.clear();
    detailsCache.clear();
}

/**
 * Al añadir un juego: si la preferencia de Descripción o Puntuación es Steam,
 * completa esos campos desde Steam. Si falla, devuelve el juego intacto.
 */
export async function enrichAppWithSteamInfo<T extends { title?: string; type?: string; description?: string; rating?: number }>(
    app: T,
    syncPreferences: unknown,
    language: Language
): Promise<T> {
    const prefs = resolveFieldSyncPreferences(syncPreferences);
    if (prefs.description !== 'steam' && prefs.rating !== 'steam') return app;
    if (app.type && app.type !== 'game') return app;
    if (!app.title) return app;
    const info = await fetchSteamInfo(app.title, language);
    return {
        ...app,
        description: prefs.description === 'steam' ? (info.description ?? app.description) : app.description,
        rating: prefs.rating === 'steam' ? (info.rating ?? app.rating) : app.rating,
    };
}
