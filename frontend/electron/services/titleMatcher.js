'use strict';

/**
 * Limpieza de títulos y puntuación difusa para Electron main process.
 * Refleja la lógica de frontend/services/titleMatcher.ts en CommonJS.
 */

const REGION_OR_ROM_TAG_RE =
  /\((?:usa|eur|europe|jpn|japan|world|uk|pal|ntsc|ntsc-u|ntsc-j|rev\s*[a-z0-9.]+|v\.?\d[\d.\s+a-z-]*|build\s*\d+[^)]*|beta|proto|demo|sample|unl|pirate|disc\s*\d+|disk\s*\d+|side\s*[ab]|track\s*\d+|en(?:,[a-z]{2})*|multi\d*|64-?bit|32-?bit|x64|x86)\)/gi;
const SQUARE_BRACKET_TAG_RE = /\[[^\]]*\]/g;
const SCENE_GROUP_SUFFIX_RE =
  /(?:\s*-\s*|\s+)(?:codex|rune|flt|empress|skidrow|plaza|tinyiso|cpy|reloaded|prophet|razor1911|gog|elamigos|fitgirl(?:\s+repack)?|dodi(?:\s+repack)?)$/i;
const RELEASE_NOISE_RE =
  /(?:\s+free\s+downl(?:oad|od)|(?:\s*\+\s*(?:co-?op|multiplayer|online|\d+\s*dlcs?))+|\s+repack|\s+версия\s+модификации\s*:\s*[\d.\-a-z]+|\s+modification\s+version\s*:\s*[\d.\-a-z]+)/gi;
const VERSION_SUFFIX_RE = /(?:\s+(?:v|ver\.?|build)\s*\d+(?:\.\d+)*(?:[a-z])?|\s+\d+(?:\.\d+){1,3}(?:-[a-z0-9]+)?)$/i;
const EDITION_SUFFIX_RE =
  /(?:\s*[:\-–—]\s*|\s+)(?:game of the year edition|goty edition|goty|definitive edition|complete edition|ultimate edition|deluxe edition|digital deluxe edition|standard edition|gold edition|legendary edition|anniversary edition|enhanced edition|director'?s cut|remastered|hd remaster|hd collection|special edition|collector'?s edition)$/i;

const NOISE_TERMS = [
  'soundtrack',
  'ost',
  'original score',
  'artbook',
  'art book',
  'digital artbook',
  'season pass',
  'expansion pass',
  'starter pack',
  'upgrade pack',
  'dlc',
  'add on',
  'addon',
  'virtual currency',
  'coins',
  'credits',
  'demo',
  'trial',
  'beta',
  'benchmark',
  'dedicated server',
  'mod tools',
  'sdk',
  'wallpaper',
  'avatar pack',
  'theme',
];

const ROMAN_MAP = {
  ii: '2',
  iii: '3',
  iv: '4',
  v: '5',
  vi: '6',
  vii: '7',
  viii: '8',
  ix: '9',
  x: '10',
  xi: '11',
  xii: '12',
  xiii: '13',
  xiv: '14',
  xv: '15',
};

function cleanGameTitle(rawTitle) {
  const raw = String(rawTitle || '').trim();
  if (!raw) return { clean: '', base: '', year: null };

  let year = null;
  const yearMatch = raw.match(/(?:\(|\[|\b)(19[7-9]\d|20[0-3]\d)(?:\)|\]|\b)/);
  if (yearMatch) {
    const parsed = Number(yearMatch[1]);
    if (parsed >= 1970 && parsed <= 2039) {
      if (raw.includes(`(${yearMatch[1]})`) || raw.includes(`[${yearMatch[1]}]`)) {
        year = parsed;
      }
    }
  }

  let s = raw
    .replace(/[®™©]/g, '')
    .replace(SQUARE_BRACKET_TAG_RE, ' ')
    .replace(REGION_OR_ROM_TAG_RE, ' ');

  if (year !== null) {
    s = s.replace(new RegExp(`\\(${year}\\)`, 'g'), ' ');
  }

  if (!s.includes(' ') && (s.includes('_') || s.includes('.'))) {
    s = s.replace(/[._]+/g, ' ');
  } else {
    s = s.replace(/_/g, ' ');
  }

  s = s
    .replace(RELEASE_NOISE_RE, ' ')
    .replace(SCENE_GROUP_SUFFIX_RE, '')
    .replace(VERSION_SUFFIX_RE, '')
    .replace(/\(\s*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—:]+|[\s\-–—:]+$/g, '')
    .trim();

  const clean = s || raw;
  const stripped = clean.replace(EDITION_SUFFIX_RE, '').trim();
  const base = stripped.length >= 2 ? stripped : clean;

  return { clean, base, year };
}

function buildSearchQueries(rawTitle) {
  const { clean, base } = cleanGameTitle(rawTitle);
  const queries = [];
  if (clean) queries.push(clean);
  if (base && base.toLowerCase() !== clean.toLowerCase()) {
    queries.push(base);
  }
  return queries;
}

function normalizeForMatch(value) {
  const ascii = String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[®™©]/g, '')
    .replace(/&/g, ' and ')
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

  if (!ascii) return '';
  return ascii
    .split(/\s+/)
    .map((tok) => ROMAN_MAP[tok] || tok)
    .join(' ');
}

function diceBigrams(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;

  const bigramsA = new Map();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    bigramsA.set(bg, (bigramsA.get(bg) || 0) + 1);
  }

  let matches = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const count = bigramsA.get(bg) || 0;
    if (count > 0) {
      bigramsA.set(bg, count - 1);
      matches++;
    }
  }

  return (2 * matches) / (a.length - 1 + (b.length - 1));
}

function scoreTitleMatch(query, candidateName, opts = {}) {
  const { clean, base, year } = cleanGameTitle(query);
  const candCleaned = cleanGameTitle(candidateName);
  const qNorm = normalizeForMatch(clean);
  const qBaseNorm = normalizeForMatch(base);
  const cNorm = normalizeForMatch(candCleaned.clean || candidateName);

  if (!qNorm || !cNorm) return 0;

  const qYear = opts.queryYear ?? year;
  const cYear = opts.candidateYear ?? candCleaned.year;
  let score = 0;

  if (cNorm === qNorm) {
    score = 100;
  } else if (qBaseNorm && cNorm === qBaseNorm) {
    score = 96;
  } else {
    const qTokens = qNorm.split(' ').filter(Boolean);
    const cTokens = cNorm.split(' ').filter(Boolean);
    const qSet = new Set(qTokens);
    const cSet = new Set(cTokens);

    let overlap = 0;
    for (const t of qSet) {
      if (cSet.has(t)) overlap++;
    }
    const union = new Set([...qTokens, ...cTokens]).size || 1;
    const jaccard = overlap / union;
    const recall = overlap / (qSet.size || 1);
    const dice = diceBigrams(qNorm.replace(/\s+/g, ''), cNorm.replace(/\s+/g, ''));

    score = recall * 45 + jaccard * 28 + dice * 24;

    if (cNorm.startsWith(qNorm) || qNorm.startsWith(cNorm)) {
      const lenRatio = Math.min(qNorm.length, cNorm.length) / Math.max(qNorm.length, cNorm.length);
      score += 8 * lenRatio;
    }

    const qNums = qTokens.filter((t) => /^\d+$/.test(t));
    const cNums = cTokens.filter((t) => /^\d+$/.test(t));
    if (qNums.length > 0 && cNums.length > 0 && qNums.join(',') !== cNums.join(',')) {
      score -= 22;
    } else if (qNums.length === 0 && cNums.length > 0) {
      const extraNum = cNums.find((n) => Number(n) >= 2 && Number(n) <= 20);
      if (extraNum) score -= 14;
    }
  }

  for (const term of NOISE_TERMS) {
    const termNorm = ` ${term} `;
    if (` ${cNorm} `.includes(termNorm) && !` ${qNorm} `.includes(termNorm)) {
      score -= 28;
      break;
    }
  }

  if (opts.isNonMainGame) score -= 25;

  if (qYear && cYear) {
    const diff = Math.abs(qYear - cYear);
    if (diff === 0) score += 8;
    else if (diff >= 3) score -= 12;
  }

  if (opts.hasRichData) score += 2;

  return Math.max(0, Math.round(score * 10) / 10);
}

function pickBestMatch(query, candidates, getName, getOpts, minScore = 45) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  let best = null;
  for (const item of candidates) {
    const name = getName(item);
    if (!name) continue;
    const score = scoreTitleMatch(query, name, getOpts ? getOpts(item) : undefined);
    if (!best || score > best.score) {
      best = { item, score };
    }
  }
  if (!best || best.score < minScore) return null;
  return best;
}

/**
 * Elige los mejores assets de SteamGridDB evitando NSFW/humor si hay limpios,
 * ordenando por votos y resolución adecuada.
 */
function pickBestSteamGridAssets(json) {
  const safeFilter = (arr) => {
    if (!Array.isArray(arr) || arr.length === 0) return [];
    const clean = arr.filter((a) => !a?.nsfw && !a?.humor && !a?.epilepsy);
    return clean.length > 0 ? clean : arr;
  };

  const grids = safeFilter(json?.grids);
  const scoredGrids = [...grids].sort((a, b) => {
    const aw = Number(a?.width) || 0;
    const ah = Number(a?.height) || 0;
    const bw = Number(b?.width) || 0;
    const bh = Number(b?.height) || 0;
    const aSquare = aw > 0 && aw === ah ? 2 : (ah > aw ? 1 : 0);
    const bSquare = bw > 0 && bw === bh ? 2 : (bh > bw ? 1 : 0);
    if (aSquare !== bSquare) return bSquare - aSquare;
    const aVotes = Number(a?.upvotes ?? a?.score ?? 0);
    const bVotes = Number(b?.upvotes ?? b?.score ?? 0);
    if (aVotes !== bVotes) return bVotes - aVotes;
    return (bw * bh) - (aw * ah);
  });

  const heroes = safeFilter(json?.heroes);
  const scoredHeroes = [...heroes].sort((a, b) => {
    const aVotes = Number(a?.upvotes ?? a?.score ?? 0);
    const bVotes = Number(b?.upvotes ?? b?.score ?? 0);
    if (aVotes !== bVotes) return bVotes - aVotes;
    return ((Number(b?.width) || 0) * (Number(b?.height) || 0)) - ((Number(a?.width) || 0) * (Number(a?.height) || 0));
  });

  const logos = safeFilter(json?.logos);
  const scoredLogos = [...logos].sort((a, b) => {
    const aVotes = Number(a?.upvotes ?? a?.score ?? 0);
    const bVotes = Number(b?.upvotes ?? b?.score ?? 0);
    if (aVotes !== bVotes) return bVotes - aVotes;
    return ((Number(b?.width) || 0) * (Number(b?.height) || 0)) - ((Number(a?.width) || 0) * (Number(a?.height) || 0));
  });

  const chosenGrid = scoredGrids[0] || null;
  const chosenHero = scoredHeroes[0] || null;
  const chosenLogo = scoredLogos[0] || null;

  return {
    grid: chosenGrid?.url || chosenGrid?.thumb || null,
    hero: chosenHero?.url || chosenHero?.thumb || null,
    logo: chosenLogo?.url || chosenLogo?.thumb || null,
  };
}

module.exports = {
  cleanGameTitle,
  buildSearchQueries,
  normalizeForMatch,
  scoreTitleMatch,
  pickBestMatch,
  pickBestSteamGridAssets,
};
