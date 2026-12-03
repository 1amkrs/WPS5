/**
 * Limpieza inteligente de títulos (ROMs, repacks, ediciones, símbolos) y
 * puntuación difusa de candidatos entre fuentes (Steam, IGDB, RAWG, PSN, SteamGridDB).
 */

export interface CleanedTitle {
  /** Título limpio listo para mostrar o buscar (conserva subtítulo y edición si aplica). */
  clean: string;
  /** Título sin sufijos de edición ("GOTY", "Remastered", "Definitive Edition", etc.). */
  base: string;
  /** Año detectado en el título original si existía, ej. "(2018)". */
  year: number | null;
}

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

const ROMAN_MAP: Record<string, string> = {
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

/** Limpia etiquetas de ROMs, repacks, versiones y símbolos de marca registrada. */
export function cleanGameTitle(rawTitle: string): CleanedTitle {
  const raw = String(rawTitle || '').trim();
  if (!raw) return { clean: '', base: '', year: null };

  // Extraer año explícito antes de limpiar paréntesis.
  let year: number | null = null;
  const yearMatch = raw.match(/(?:\(|\[|\b)(19[7-9]\d|20[0-3]\d)(?:\)|\]|\b)/);
  if (yearMatch) {
    const parsed = Number(yearMatch[1]);
    if (parsed >= 1970 && parsed <= 2039) {
      // Solo tratar como metadato de año si estaba entre paréntesis/corchetes
      // (evita confundir títulos como "Cyberpunk 2077" o "Metro 2033").
      if (raw.includes(`(${yearMatch[1]})`) || raw.includes(`[${yearMatch[1]}]`)) {
        year = parsed;
      }
    }
  }

  let s = raw
    .replace(/[®™©]/g, '')
    .replace(SQUARE_BRACKET_TAG_RE, ' ')
    .replace(REGION_OR_ROM_TAG_RE, ' ');

  // Quitar paréntesis de año solo si había paréntesis explícitos "(2018)".
  if (year !== null) {
    s = s.replace(new RegExp(`\\(${year}\\)`, 'g'), ' ');
  }

  // Reemplazar guiones bajos y puntos sueltos típicos de nombres de archivo.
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

/** Genera variantes de búsqueda ordenadas de más específica a más amplia. */
export function buildSearchQueries(rawTitle: string): string[] {
  const { clean, base } = cleanGameTitle(rawTitle);
  const queries: string[] = [];
  if (clean) queries.push(clean);
  if (base && base.toLowerCase() !== clean.toLowerCase()) {
    queries.push(base);
  }
  return queries;
}

/** Normaliza texto para comparación: sin tildes, '&' -> 'and', romanos -> arábigos. */
export function normalizeForMatch(value: string): string {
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
    .map((tok) => ROMAN_MAP[tok] ?? tok)
    .join(' ');
}

function diceBigrams(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;

  const bigramsA = new Map<string, number>();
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

export interface MatchScoreOptions {
  /** Año buscado (si se conoce). */
  queryYear?: number | null;
  /** Año del candidato (si la fuente lo reporta). */
  candidateYear?: number | null;
  /** true si el candidato es DLC, add-on, bundle o moneda virtual. */
  isNonMainGame?: boolean;
  /** Bonus suave si el candidato tiene carátula/medios completos. */
  hasRichData?: boolean;
}

/**
 * Puntúa qué tan bien coincide `candidateName` con `query` (0..115 aprox).
 * - 100 = coincidencia exacta normalizada
 * - < 45 = probablemente el juego equivocado
 */
export function scoreTitleMatch(
  query: string,
  candidateName: string,
  opts: MatchScoreOptions = {},
): number {
  const { clean, base, year } = cleanGameTitle(query);
  const candCleaned = cleanGameTitle(candidateName);
  const qNorm = normalizeForMatch(clean);
  const qBaseNorm = normalizeForMatch(base);
  const cNorm = normalizeForMatch(candCleaned.clean || candidateName);

  if (!qNorm || !cNorm) return 0;

  const qYear = opts.queryYear ?? year;
  const cYear = opts.candidateYear ?? candCleaned.year;

  // Coincidencia exacta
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

    // Mezcla equilibrada: cobertura de tokens buscados + similitud global + bigrams
    score = recall * 45 + jaccard * 28 + dice * 24;

    if (cNorm.startsWith(qNorm) || qNorm.startsWith(cNorm)) {
      const lenRatio = Math.min(qNorm.length, cNorm.length) / Math.max(qNorm.length, cNorm.length);
      score += 8 * lenRatio;
    }

    // Penalización por tokens numéricos/secuela distintos (evitar "Witcher 2" == "Witcher 3").
    const qNums = qTokens.filter((t) => /^\d+$/.test(t));
    const cNums = cTokens.filter((t) => /^\d+$/.test(t));
    if (qNums.length > 0 && cNums.length > 0 && qNums.join(',') !== cNums.join(',')) {
      score -= 22;
    } else if (qNums.length === 0 && cNums.length > 0) {
      // Si el usuario buscó "God of War" y el candidato es "God of War 2" / "God of War 3"
      const extraNum = cNums.find((n) => Number(n) >= 2 && Number(n) <= 20);
      if (extraNum) score -= 14;
    }
  }

  // Penalizar DLCs, soundtracks, packs, demos si el usuario no los pidió explícitamente.
  for (const term of NOISE_TERMS) {
    const termNorm = ` ${term} `;
    const cPadded = ` ${cNorm} `;
    const qPadded = ` ${qNorm} `;
    if (cPadded.includes(termNorm) && !qPadded.includes(termNorm)) {
      score -= 28;
      break;
    }
  }

  if (opts.isNonMainGame) {
    score -= 25;
  }

  if (qYear && cYear) {
    const diff = Math.abs(qYear - cYear);
    if (diff === 0) score += 8;
    else if (diff >= 3) score -= 12;
  }

  if (opts.hasRichData) {
    score += 2;
  }

  return Math.max(0, Math.round(score * 10) / 10);
}

export interface ScoredMatch<T> {
  item: T;
  score: number;
}

/** Elige el mejor candidato de una lista o `null` si ninguno supera `minScore`. */
export function pickBestMatch<T>(
  query: string,
  candidates: T[],
  getName: (item: T) => string,
  getOpts?: (item: T) => MatchScoreOptions,
  minScore = 45,
): ScoredMatch<T> | null {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;

  let best: ScoredMatch<T> | null = null;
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
