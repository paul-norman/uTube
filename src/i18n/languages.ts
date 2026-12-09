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

    if (/^zh\b/i.test(t)) return LANGUAGES_BY_CODE.get(TRADITIONAL.test(t) ? 'zh-Hant' : 'zh-Hans');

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

/**
 * Works out a viewer's language and YouTube region. The language is the setting's, or with "auto" the first of the
 * browser's languages that μTube has (English if none). The region is the first one the browser names ("vi-VN" → VN),
 * or the language's usual one.
 *
 * @param {string}             setting        The language setting: "auto" or a language code
 * @param {string | undefined} acceptLanguage The browser's Accept-Language header
 *
 * @return {Locale}
 */
export function resolveLocale(setting: string, acceptLanguage: string | undefined): Locale {
    const tags     = acceptedTags(acceptLanguage);
    const chosen   = setting === 'auto' ? undefined : LANGUAGES_BY_CODE.get(setting);
    const language = chosen ?? tags.map(languageOfTag).find(Boolean) ?? DEFAULT_LANGUAGE;
    const region   = tags.map((t) => /^[a-z]{2,3}(?:-[A-Za-z]{4})?-([A-Za-z]{2})\b/i.exec(t)?.[1]).find(Boolean);

    return { lang: language.code, dir: language.dir, hl: language.hl, gl: region?.toUpperCase() ?? language.gl };
}
