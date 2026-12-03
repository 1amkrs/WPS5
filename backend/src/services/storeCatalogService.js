import { getDeals } from './playstationService.js';
import { getProductDetails, searchGames } from './psnMetadataService.js';

const REQUEST_TIMEOUT_MS = 10000;
const CATALOG_CACHE_MS = 15 * 60 * 1000;

const catalogCache = new Map();
const detailCache = new Map();

function getCached(map, key, ttlMs = CATALOG_CACHE_MS) {
  const entry = map.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > ttlMs) {
    map.delete(key);
    return null;
  }
  return entry.data;
}

function setCached(map, key, data) {
  map.set(key, { data, ts: Date.now() });
  if (map.size > 150) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

async function fetchJsonWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function steamLangFromLocale(_locale) {
  return { steamLang: 'english', cc: 'US', epicLocale: 'en-US' };
}

function formatSteamPrice(cents, currency = 'USD', isFree = false) {
  if (isFree || cents === 0) return 'Free';
  if (cents == null) return 'View Price';
  const amount = (cents / 100).toFixed(2);
  const symbol = currency === 'USD' ? 'US$' : `${currency} `;
  return `${symbol}${amount}`;
}

function mapSteamFeaturedItem(item, type = 'offer', categoryTag = 'trending') {
  const appId = Number(item?.id);
  if (!appId || !item?.name) return null;
  const discounted = Boolean(item.discounted && item.discount_percent > 0);
  const isFree = item.final_price === 0 && !discounted;
  return {
    id: `steam_${categoryTag}_${appId}`,
    title: item.name,
    price: type === 'release' && !item.final_price
      ? 'Coming Soon'
      : formatSteamPrice(item.final_price, item.currency, isFree),
    originalPrice: discounted ? formatSteamPrice(item.original_price, item.currency, false) : undefined,
    discountPercent: discounted ? item.discount_percent : undefined,
    image: item.large_capsule_image || item.header_image || item.small_capsule_image ||
      `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appId}/header.jpg`,
    backgroundImage: `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appId}/library_hero.jpg`,
    logo: `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appId}/logo.png`,
    type,
    url: `https://store.steampowered.com/app/${appId}`,
    source: 'steam',
    steamAppId: appId,
    isFree,
    platforms: ['PC'],
  };
}

async function fetchSteamFeaturedCatalog(locale) {
  const { steamLang, cc } = steamLangFromLocale(locale);
  const data = await fetchJsonWithTimeout(
    `https://store.steampowered.com/api/featuredgcategories/?l=${steamLang}&cc=${cc}`
  );
  if (!data) return { trending: [], deals: [], upcoming: [], topSellers: [] };

  const mapList = (arr, type, tag, limit = 18) =>
    (Array.isArray(arr) ? arr : [])
      .map((item) => mapSteamFeaturedItem(item, type, tag))
      .filter(Boolean)
      .slice(0, limit);

  const specials = mapList(
    (data.specials?.items || []).filter((i) => i.discounted),
    'offer',
    'special',
    20,
  );
  const topSellers = mapList(data.top_sellers?.items, 'offer', 'top', 20);
  const newReleases = mapList(data.new_releases?.items, 'offer', 'new', 16);
  const comingSoon = mapList(data.coming_soon?.items, 'release', 'soon', 16);

  // Deduplicate trending from topSellers + newReleases
  const seen = new Set();
  const trending = [];
  for (const item of [...topSellers, ...newReleases]) {
    if (!seen.has(item.steamAppId)) {
      seen.add(item.steamAppId);
      trending.push(item);
    }
  }

  return { trending, deals: specials, upcoming: comingSoon, topSellers };
}

async function fetchEpicFreeGames(locale) {
  const { epicLocale } = steamLangFromLocale(locale);
  const data = await fetchJsonWithTimeout(
    `https://store-site-backend-static.ak.epicgames.com/freeGamesPromotions?locale=${epicLocale}&country=US&allowCountries=US`
  );
  const elements = data?.data?.Catalog?.searchStore?.elements;
  if (!Array.isArray(elements)) return [];

  const items = [];
  for (const el of elements) {
    if (!el?.title || !el?.id) continue;
    const promo = el.promotions?.promotionalOffers?.[0]?.promotionalOffers?.[0];
    const upcomingPromo = el.promotions?.upcomingPromotionalOffers?.[0]?.promotionalOffers?.[0];
    const isCurrentlyFree = Boolean(
      promo && promo.discountSetting?.discountPercentage === 0
    );
    const isUpcomingFree = Boolean(
      !isCurrentlyFree && upcomingPromo && upcomingPromo.discountSetting?.discountPercentage === 0
    );
    if (!isCurrentlyFree && !isUpcomingFree && el.price?.totalPrice?.discountPrice !== 0) {
      continue;
    }

    const keyImages = Array.isArray(el.keyImages) ? el.keyImages : [];
    const pickImg = (types) => {
      for (const t of types) {
        const hit = keyImages.find((img) => img.type === t && img.url);
        if (hit?.url) return hit.url;
      }
      return keyImages[0]?.url || '';
    };

    const slug = el.catalogNs?.mappings?.[0]?.pageSlug || el.productSlug || el.urlSlug;
    const url = slug
      ? `https://store.epicgames.com/p/${encodeURIComponent(slug)}`
      : 'https://store.epicgames.com/free-games';

    const origFmt = el.price?.totalPrice?.fmtPrice?.originalPrice;
    items.push({
      id: `epic_${el.id}`,
      title: el.title,
      price: isCurrentlyFree ? 'Free' : (isUpcomingFree ? 'Free soon' : 'Free'),
      originalPrice: isCurrentlyFree && origFmt && origFmt !== '0' ? origFmt : undefined,
      discountPercent: isCurrentlyFree ? 100 : undefined,
      image: pickImg(['OfferImageWide', 'DieselStoreFrontWide', 'Thumbnail', 'OfferImageTall']),
      backgroundImage: pickImg(['DieselStoreFrontWide', 'OfferImageWide', 'Featured']),
      type: isUpcomingFree ? 'release' : 'offer',
      url,
      source: 'epic',
      isFree: true,
      platforms: ['PC'],
      releaseDate: el.effectiveDate ? String(el.effectiveDate).slice(0, 10) : undefined,
    });
  }
  return items;
}

async function searchSteamCatalog(query, locale) {
  const { steamLang, cc } = steamLangFromLocale(locale);
  const data = await fetchJsonWithTimeout(
    `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(query)}&l=${steamLang}&cc=${cc}`
  );
  const items = Array.isArray(data?.items) ? data.items : [];
  return items
    .filter((it) => it?.id && it?.name)
    .slice(0, 18)
    .map((it) => {
      const appId = Number(it.id);
      const p = it.price || {};
      const discounted = Boolean(p.discount_percent > 0);
      const isFree = p.final === 0 && !discounted;
      return {
        id: `steam_search_${appId}`,
        title: it.name,
        price: p.final != null ? formatSteamPrice(p.final, p.currency || 'USD', isFree) : 'View Price',
        originalPrice: discounted && p.initial != null ? formatSteamPrice(p.initial, p.currency || 'USD', false) : undefined,
        discountPercent: discounted ? p.discount_percent : undefined,
        image: it.tiny_image || `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appId}/header.jpg`,
        backgroundImage: `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appId}/library_hero.jpg`,
        logo: `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appId}/logo.png`,
        type: 'offer',
        url: `https://store.steampowered.com/app/${appId}`,
        source: 'steam',
        steamAppId: appId,
        isFree,
        platforms: ['PC'],
      };
    });
}

export async function getStoreCatalog({ tab = 'discover', q = '', locale = 'en-US' } = {}) {
  const cleanQ = String(q || '').trim();
  const normalizedTab = String(tab || 'discover').toLowerCase();
  const cacheKey = `catalog:${normalizedTab}:${cleanQ.toLowerCase()}:${locale}`;
  const cached = getCached(catalogCache, cacheKey);
  if (cached) return cached;

  if (cleanQ) {
    const [steamResults, psnRes] = await Promise.all([
      searchSteamCatalog(cleanQ, locale),
      searchGames(cleanQ, { locale, limit: 8 }).catch(() => ({ results: [] })),
    ]);

    const psnItems = (psnRes?.results || []).map((r) => ({
      id: `psn_search_${r.id}`,
      title: r.name,
      price: r.classificationLabel || 'PS Store',
      image: r.coverUrl,
      backgroundImage: r.backgroundUrl || r.coverUrl,
      type: 'offer',
      url: r.url,
      source: 'psn',
      psnId: r.id,
      psnRoute: r.route,
      platforms: r.platforms || ['PS5'],
    }));

    const payload = {
      tab: 'search',
      query: cleanQ,
      featured: steamResults,
      secondary: psnItems,
      items: [...steamResults, ...psnItems],
    };
    setCached(catalogCache, cacheKey, payload, 5 * 60 * 1000);
    return payload;
  }

  const [steamCatalog, epicFree, psnDeals] = await Promise.all([
    fetchSteamFeaturedCatalog(locale),
    fetchEpicFreeGames(locale),
    getDeals().catch(() => []),
  ]);

  const psnNormalized = (Array.isArray(psnDeals) ? psnDeals : []).map((d) => ({
    ...d,
    source: 'psn',
  }));

  let featured = [];
  let secondary = [];

  if (normalizedTab === 'deals') {
    featured = steamCatalog.deals;
    secondary = psnNormalized.filter((d) => d.type === 'offer');
  } else if (normalizedTab === 'free') {
    featured = epicFree;
    secondary = steamCatalog.trending.filter((g) => g.isFree);
  } else if (normalizedTab === 'upcoming') {
    featured = steamCatalog.upcoming;
    secondary = psnNormalized.filter((d) => d.type === 'release');
  } else {
    // discover: Steam trending/deals + Epic free + PSN upcoming
    featured = steamCatalog.trending.length > 0 ? steamCatalog.trending : psnNormalized.filter((d) => d.type === 'offer');
    secondary = [...epicFree, ...steamCatalog.upcoming].slice(0, 18);
  }

  const payload = {
    tab: normalizedTab,
    featured,
    secondary,
    psnDeals: psnNormalized,
    items: [...featured, ...secondary],
  };
  setCached(catalogCache, cacheKey, payload);
  return payload;
}

function stripHtmlBlock(html) {
  if (!html) return '';
  return String(html)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/li>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]*>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function cleanTitleForSteamLookup(rawTitle) {
  return String(rawTitle || '')
    .replace(/[®™©]/g, '')
    .replace(/\((?:ps4|ps5|ps4\s*[&y/]\s*ps5|xbox[^)]*|pc|standard|ultimate|deluxe)[^)]*\)/gi, ' ')
    .replace(/\b(?:para|for)\s+ps4\s*(?:y|and|&)\s*ps5\b/gi, ' ')
    .replace(/\b(?:ps4|ps5)\s+version\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function getStoreItemDetails({ steamAppId, psnId, psnRoute = 'product', title = '', locale = 'en-US' } = {}) {
  const cacheKey = `detail:${steamAppId || ''}:${psnId || ''}:${title.toLowerCase()}:${locale}`;
  const cached = getCached(detailCache, cacheKey);
  if (cached) return cached;

  const { steamLang, cc } = steamLangFromLocale(locale);
  let resolvedAppId = steamAppId ? Number(steamAppId) : null;

  // If no Steam AppID yet but we have a title, try quick Steam search with cleaned title
  if (!resolvedAppId && title) {
    const cleaned = cleanTitleForSteamLookup(title);
    const search = await fetchJsonWithTimeout(
      `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(cleaned || title)}&l=${steamLang}&cc=${cc}`
    );
    const first = search?.items?.[0];
    if (first?.id) resolvedAppId = Number(first.id);
  }

  let steamDetails = null;
  if (resolvedAppId) {
    const raw = await fetchJsonWithTimeout(
      `https://store.steampowered.com/api/appdetails?appids=${resolvedAppId}&l=${steamLang}&cc=${cc}`
    );
    const entry = raw?.[String(resolvedAppId)];
    if (entry?.success && entry.data) {
      const d = entry.data;
      steamDetails = {
        steamAppId: resolvedAppId,
        title: d.name,
        description: stripHtmlBlock(d.short_description || d.about_the_game),
        detailedDescription: stripHtmlBlock(d.about_the_game || d.detailed_description),
        developers: Array.isArray(d.developers) ? d.developers : [],
        publishers: Array.isArray(d.publishers) ? d.publishers : [],
        releaseDate: d.release_date?.date || null,
        comingSoon: Boolean(d.release_date?.coming_soon),
        genres: Array.isArray(d.genres) ? d.genres.map((g) => g.description).filter(Boolean) : [],
        categories: Array.isArray(d.categories) ? d.categories.map((c) => c.description).filter(Boolean) : [],
        headerImage: d.header_image || null,
        backgroundImage: `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${resolvedAppId}/library_hero.jpg`,
        logo: `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${resolvedAppId}/logo.png`,
        screenshots: Array.isArray(d.screenshots)
          ? d.screenshots.slice(0, 10).map((s) => ({
            id: s.id,
            thumbnail: s.path_thumbnail,
            full: s.path_full,
          }))
          : [],
        movies: Array.isArray(d.movies)
          ? d.movies.slice(0, 4).map((m) => ({
            id: m.id,
            name: m.name,
            thumbnail: m.thumbnail,
            mp4: m.mp4?.max || m.mp4?.['480'] || null,
            webm: m.webm?.max || m.webm?.['480'] || null,
          }))
          : [],
        pcRequirements: {
          minimum: stripHtmlBlock(d.pc_requirements?.minimum),
          recommended: stripHtmlBlock(d.pc_requirements?.recommended),
        },
        metacritic: d.metacritic?.score ?? null,
        price: d.is_free
          ? 'Free'
          : (d.price_overview?.final_formatted || null),
        originalPrice: d.price_overview?.discount_percent > 0
          ? d.price_overview?.initial_formatted
          : null,
        discountPercent: d.price_overview?.discount_percent || null,
        url: `https://store.steampowered.com/app/${resolvedAppId}`,
      };
    }
  }

  let psnDetails = null;
  if (psnId) {
    psnDetails = await getProductDetails(psnId, { locale, route: psnRoute }).catch(() => null);
  }

  const combined = {
    title: steamDetails?.title || psnDetails?.name || title,
    description: steamDetails?.description || psnDetails?.description || '',
    detailedDescription: steamDetails?.detailedDescription || psnDetails?.description || '',
    developers: steamDetails?.developers || [],
    publishers: steamDetails?.publishers?.length
      ? steamDetails.publishers
      : (psnDetails?.publisher ? [psnDetails.publisher] : []),
    releaseDate: steamDetails?.releaseDate || psnDetails?.releaseDate || null,
    genres: steamDetails?.genres?.length ? steamDetails.genres : (psnDetails?.genres || []),
    categories: steamDetails?.categories || [],
    steamAppId: steamDetails?.steamAppId || resolvedAppId || null,
    headerImage: steamDetails?.headerImage || psnDetails?.coverUrl || null,
    backgroundImage: steamDetails?.backgroundImage || psnDetails?.backgroundUrl || null,
    logo: steamDetails?.logo || null,
    screenshots: steamDetails?.screenshots || [],
    movies: steamDetails?.movies || [],
    pcRequirements: steamDetails?.pcRequirements || { minimum: '', recommended: '' },
    metacritic: steamDetails?.metacritic ?? null,
    communityScore: psnDetails?.communityScore ?? null,
    price: steamDetails?.price || null,
    originalPrice: steamDetails?.originalPrice || null,
    discountPercent: steamDetails?.discountPercent || null,
    url: psnDetails?.url || steamDetails?.url || null,
  };

  setCached(detailCache, cacheKey, combined);
  return combined;
}
