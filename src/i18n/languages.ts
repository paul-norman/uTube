// The languages μTube speaks. Each has a translation file in web/app/i18n/ (the web app's text) and a line here.
// Adding a language: copy web/app/i18n/en.json to <code>.json, translate the values, and add a line below.
//
// Used by the server (the language setting's choices, and which language and region to ask YouTube for) and by the
// web app (each language's own name, and its writing direction).

/** One language: its code, its own name, which way it's written, and what YouTube calls it. */
export interface Language {
    /** Its code: the file name in web/app/i18n/, and the language setting's value. */
    code: string;
    /** Its name, written in itself (so anyone can find their own). */
    name: string;
    /** Right to left (Arabic, Hebrew...) or left to right. */
    dir:  'ltr' | 'rtl';
    /** YouTube's code for it (its `hl` parameter). */
    hl:   string;
    /** The region to ask YouTube for when the browser doesn't say (YouTube's `gl`: trends, availability). */
    gl:   string;
}

/** Every language, English first (the fallback for anything missing from a translation). */
export const LANGUAGES: readonly Language[] = [
    { code: 'en', name: 'English', dir: 'ltr', hl: 'en', gl: 'US' },
    { code: 'vi', name: 'Tiếng Việt', dir: 'ltr', hl: 'vi', gl: 'VN' },
    { code: 'fr', name: 'Français', dir: 'ltr', hl: 'fr', gl: 'FR' },
    { code: 'es', name: 'Español', dir: 'ltr', hl: 'es', gl: 'ES' },
    { code: 'de', name: 'Deutsch', dir: 'ltr', hl: 'de', gl: 'DE' },
    { code: 'it', name: 'Italiano', dir: 'ltr', hl: 'it', gl: 'IT' },
    // Brazilian Portuguese, which is what YouTube's "pt" is; Portugal's browsers ("pt-PT") get it too.
    { code: 'pt', name: 'Português', dir: 'ltr', hl: 'pt', gl: 'BR' },
    { code: 'ru', name: 'Русский', dir: 'ltr', hl: 'ru', gl: 'RU' },
    { code: 'ja', name: '日本語', dir: 'ltr', hl: 'ja', gl: 'JP' },
    { code: 'ko', name: '한국어', dir: 'ltr', hl: 'ko', gl: 'KR' },
    { code: 'zh-Hans', name: '简体中文', dir: 'ltr', hl: 'zh-CN', gl: 'SG' },
    { code: 'zh-Hant', name: '繁體中文', dir: 'ltr', hl: 'zh-TW', gl: 'TW' },
    { code: 'ar', name: 'العربية', dir: 'rtl', hl: 'ar', gl: 'EG' },
];

/** The fallback language. */
export const DEFAULT_LANGUAGE: Language = LANGUAGES[0]!;

/** Every language, by code. */
export const LANGUAGES_BY_CODE: ReadonlyMap<string, Language> = new Map(LANGUAGES.map((l) => [l.code, l]));

/**
 * The languages YouTube offers (its `hl` codes), for the "YouTube language" setting. Taken from YouTube's own language
 * menu (December 2026); the names are the browser's, in the viewer's language.
 */
export const YOUTUBE_LANGUAGES: readonly string[] = [
    'af', 'am', 'ar', 'as', 'az', 'be', 'bg', 'bn', 'bs', 'ca', 'cs', 'da', 'de', 'el', 'en', 'en-GB', 'en-IN', 'es',
    'es-419', 'es-US', 'et', 'eu', 'fa', 'fi', 'fil', 'fr', 'fr-CA', 'gl', 'gu', 'hi', 'hr', 'hu', 'hy', 'id', 'is',
    'it', 'iw', 'ja', 'ka', 'kk', 'km', 'kn', 'ko', 'ky', 'lo', 'lt', 'lv', 'mk', 'ml', 'mn', 'mr', 'ms', 'my', 'ne',
    'nl', 'no', 'or', 'pa', 'pl', 'pt', 'pt-PT', 'ro', 'ru', 'si', 'sk', 'sl', 'sq', 'sr', 'sr-Latn', 'sv', 'sw', 'ta',
    'te', 'th', 'tr', 'uk', 'ur', 'uz', 'vi', 'zh-CN', 'zh-HK', 'zh-TW', 'zu',
];

/** The regions YouTube offers (its `gl` codes), for the "YouTube region" setting. From its menu (December 2026). */
export const YOUTUBE_REGIONS: readonly string[] = [
    'AE', 'AM', 'AR', 'AT', 'AU', 'AZ', 'BA', 'BD', 'BE', 'BG', 'BH', 'BO', 'BR', 'BY', 'CA', 'CH', 'CL', 'CO', 'CR',
    'CY', 'CZ', 'DE', 'DK', 'DO', 'DZ', 'EC', 'EE', 'EG', 'ES', 'FI', 'FR', 'GB', 'GE', 'GH', 'GR', 'GT', 'HK', 'HN',
    'HR', 'HU', 'ID', 'IE', 'IL', 'IN', 'IQ', 'IS', 'IT', 'JM', 'JO', 'JP', 'KE', 'KH', 'KR', 'KW', 'KZ', 'LA', 'LB',
    'LI', 'LK', 'LT', 'LU', 'LV', 'LY', 'MA', 'MD', 'ME', 'MK', 'MT', 'MX', 'MY', 'NG', 'NI', 'NL', 'NO', 'NP', 'NZ',
    'OM', 'PA', 'PE', 'PG', 'PH', 'PK', 'PL', 'PR', 'PT', 'PY', 'QA', 'RO', 'RS', 'RU', 'SA', 'SE', 'SG', 'SI', 'SK',
    'SN', 'SV', 'TH', 'TN', 'TR', 'TW', 'TZ', 'UA', 'UG', 'US', 'UY', 'VE', 'VN', 'YE', 'ZA', 'ZW',
];

/** The language a viewer gets, and the region YouTube is asked for. */
export interface Locale {
    /** The language's code (a key of LANGUAGES_BY_CODE). */
    lang: string;
    /** Which way it's written. */
    dir:  'ltr' | 'rtl';
    /** YouTube's language code. */
    hl:   string;
    /** YouTube's region code (two capital letters). */
    gl:   string;
}

/** Chinese written in Traditional characters: Taiwan, Hong Kong and Macau, or a tag that says so. */
const TRADITIONAL = /^zh-(hant|tw|hk|mo)\b/i;

/**
 * The supported language a BCP 47 tag (as browsers send them: "vi-VN", "zh-TW", "en") asks for, if any.
 *
 * @param {string} tag The language tag
 *
 * @return {Language | undefined}
 */
export function languageOfTag(tag: string): Language | undefined {
    const t = tag.trim();

    if (/^zh\b/i.test(t)) {
        return LANGUAGES_BY_CODE.get(TRADITIONAL.test(t) ? 'zh-Hant' : 'zh-Hans');
    }

    return LANGUAGES_BY_CODE.get(t.split('-')[0]!.toLowerCase());
}

/**
 * The tags of an Accept-Language header, most wanted first.
 *
 * @param {string | undefined} header The header ("vi-VN,vi;q=0.9,en;q=0.8")
 *
 * @return {string[]}
 */
export function acceptedTags(header: string | undefined): string[] {
    return (header ?? '')
        .split(',')
        .map((part, i) => {
            const [tag = '', ...params] = part.trim().split(';');

            const q = Number(/^\s*q=([\d.]+)/.exec(params.join(';'))?.[1] ?? 1);

            return { tag: tag.trim(), q: Number.isFinite(q) ? q : 0, i };
        })
        .filter((x) => x.tag && x.tag !== '*' && x.q > 0)
        .sort((a, b) => b.q - a.q || a.i - b.i)
        .map((x) => x.tag);
}

/** The viewer's own choice of what to ask YouTube for, if not the automatic one. */
export interface YouTubeChoice {
    /** The "YouTube language" setting: "auto" (the app's language) or one of YOUTUBE_LANGUAGES. */
    language?: string;
    /** The "YouTube region" setting: "auto" (from the browser) or one of YOUTUBE_REGIONS. */
    region?:   string;
}

/**
 * Works out a viewer's language and YouTube region. The language is the setting's, or with "auto" the first of the
 * browser's languages that μTube has (English if none). YouTube is asked in that language, unless the viewer chose
 * another for YouTube; and for the region they chose, else the first one the browser names ("vi-VN" → VN), else the
 * language's usual one.
 *
 * @param {string}             setting        The language setting: "auto" or a language code
 * @param {string | undefined} acceptLanguage The browser's Accept-Language header
 * @param {YouTubeChoice}      [youtube={}]   The "YouTube language" and "YouTube region" settings
 *
 * @return {Locale}
 */
export function resolveLocale(
    setting: string,
    acceptLanguage: string | undefined,
    youtube: YouTubeChoice = {},
): Locale {
    const tags     = acceptedTags(acceptLanguage);
    const chosen   = setting === 'auto' ? undefined : LANGUAGES_BY_CODE.get(setting);
    const language = chosen ?? tags.map(languageOfTag).find(Boolean) ?? DEFAULT_LANGUAGE;
    const region   = tags.map((t) => /^[a-z]{2,3}(?:-[A-Za-z]{4})?-([A-Za-z]{2})\b/i.exec(t)?.[1]).find(Boolean);
    const hl       = youtube.language && YOUTUBE_LANGUAGES.includes(youtube.language) ? youtube.language : language.hl;
    const gl       = youtube.region && YOUTUBE_REGIONS.includes(youtube.region)
        ? youtube.region
        : (region?.toUpperCase() ?? language.gl);

    return { lang: language.code, dir: language.dir, hl, gl };
}

/**
 * A viewer's locale from their settings and browser: the app's language and what to ask YouTube for.
 *
 * @param {Readonly<Record<string, unknown>>} values         The viewer's settings
 * @param {string | undefined}                acceptLanguage The browser's Accept-Language header
 *
 * @return {Locale}
 */
export function viewerLocale(values: Readonly<Record<string, unknown>>, acceptLanguage: string | undefined): Locale {
    return resolveLocale(String(values['appearance.language'] ?? 'auto'), acceptLanguage, {
        language: String(values['appearance.youtubeLanguage'] ?? 'auto'),
        region:   String(values['appearance.youtubeRegion'] ?? 'auto'),
    });
}
