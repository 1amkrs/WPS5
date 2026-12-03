import type { Language } from '@/i18n/translations';

/** Steam Store API `l=` parameter */
export const STEAM_API_LANG: Record<Language, string> = {
    en: 'english',
};

/** Steam numeric language ID (`lang_list` in events/news) */
export const STEAM_LANG_ID: Record<Language, number> = {
    en: 0,
};

/** Intl locale (relative dates) */
export const STEAM_LOCALE: Record<Language, string> = {
    en: 'en',
};
