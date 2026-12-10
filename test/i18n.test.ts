import { describe, expect, test } from 'bun:test';
import { Glob }                   from 'bun';
import { MESSAGES }               from '../src/i18n/catalogs.ts';

import { LANGUAGES, languageOfTag, resolveLocale, viewerLocale } from '../src/i18n/languages.ts';

import { SETTINGS } from '../src/settings/schema.ts';
import en           from '../web/app/i18n/en.json';

/** A message: text, or its plural forms by CLDR category. */
type Message = string | Record<string, string>;

const english = en as Record<string, Message>;

/** Settings whose choices aren't translated: languages name themselves, and the browser names YouTube's. */
const NAMED_ELSEWHERE = new Set(['appearance.language', 'appearance.youtubeLanguage', 'appearance.youtubeRegion']);

/**
 * The {placeholders} a message uses, across all its plural forms.
 *
 * @param {Message} m The message
 *
 * @return {string[]} The placeholder names, sorted
 */
function placeholders(m: Message): string[] {
    const texts = typeof m === 'string' ? [m] : Object.values(m);
    const names = new Set(texts.flatMap((t) => [...t.matchAll(/\{(\w+)\}/g)].map((x) => x[1]!)));

    return [...names].sort();
}

/**
 * The error codes the server can send: the codes given to StreamError and AccountError, and the reason codes of videos
 * that can't be played. A code built from a template ("`${tab}Off`") is left out; the test below covers its values.
 *
 * @return {Promise<Set<string>>}
 */
async function serverCodes(): Promise<Set<string>> {
    const codes = new Set<string>();

    for await (const file of new Glob('src/**/*.ts').scan('.')) {
        // The language list's "code" fields are language codes, not error codes. (Windows gives backslashes.)
        if (file.replaceAll('\\', '/').startsWith('src/i18n/')) {
            continue;
        }

        const src = await Bun.file(file).text();

        for (const m of src.matchAll(/\b(?:reasonCode|code):\s*'([a-zA-Z]+)'/g)) {
            codes.add(m[1]!);
        }

        // The code is the fourth argument of a StreamError, the third of an AccountError.
        for (const m of src.matchAll(/new (StreamError|AccountError)\(/g)) {
            const args = topLevelArgs(src, m.index! + m[0].length);
            const code = args[m[1] === 'StreamError' ? 3 : 2]?.trim();

            if (code && /^'[a-zA-Z]+'$/.test(code)) {
                codes.add(code.slice(1, -1));
            }
        }
    }

    return codes;
}

/**
 * The arguments of a call, split at its top-level commas.
 *
 * @param {string} src   The source
 * @param {number} start Where the arguments start, just after the "("
 *
 * @return {string[]}
 */
function topLevelArgs(src: string, start: number): string[] {
    const args: string[] = [];
    let depth            = 0;
    let quote            = '';
    let current          = '';

    for (let i = start; i < src.length; i++) {
        const ch = src[i]!;

        if (quote) {
            if (ch === '\\') {
                current += ch + src[++i];

                continue;
            }

            if (ch === quote) {
                quote = '';
            }
        } else if (ch === "'" || ch === '"' || ch === '`') {
            quote = ch;
        } else if ('([{'.includes(ch)) {
            depth++;
        } else if (')]}'.includes(ch)) {
            if (depth === 0) {
                break;
            }

            depth--;
        } else if (ch === ',' && depth === 0) {
            args.push(current);
            current = '';

            continue;
        }

        current += ch;
    }

    args.push(current);

    return args.filter((a) => a.trim() !== '');
}

describe('translations', () => {
    test('every language has a catalog, and every catalog a language', () => {
        expect(Object.keys(MESSAGES).sort()).toEqual(LANGUAGES.map((l) => l.code).sort());
    });

    for (const { code } of LANGUAGES) {
        test(`${code} has every message, with the same placeholders and its language's plural forms`, () => {
            const messages           = MESSAGES[code] as Record<string, Message>;
            const categories         = new Intl.PluralRules(code).resolvedOptions().pluralCategories.slice().sort();
            const problems: string[] = [];

            expect(Object.keys(messages).sort()).toEqual(Object.keys(english).sort());

            for (const [key, source] of Object.entries(english)) {
                const m = messages[key]!;

                if (placeholders(m).join() !== placeholders(source).join()) {
                    problems.push(`${key}: placeholders`);
                }

                // A plural message may be a plain string where the language doesn't change words for numbers.
                if (typeof source === 'string' && typeof m !== 'string') {
                    problems.push(`${key}: not a string`);
                }

                if (typeof m === 'object' && Object.keys(m).sort().join() !== categories.join()) {
                    const forms = Object.keys(m).sort().join();

                    problems.push(`${key}: plural forms ${forms}, expected ${categories.join()}`);
                }
            }

            expect(problems).toEqual([]);
        });
    }

    test('every error code the server sends has a message', async () => {
        const codes   = await serverCodes();
        const missing = [...codes, 'shortsOff', 'liveOff', 'network', 'http'].filter((c) => !(`error.${c}` in english));

        expect(codes.size).toBeGreaterThan(30);
        expect(missing).toEqual([]);
    });

    test('every setting, settings group and choice has a label', () => {
        const missing: string[] = [];

        for (const def of SETTINGS) {
            const group = def.key.split('.')[0];

            if (!(`setting.${def.key}` in english)) {
                missing.push(`setting.${def.key}`);
            }

            if (!(`settings.group.${group}` in english)) {
                missing.push(`settings.group.${group}`);
            }

            if (def.type !== 'enum' || NAMED_ELSEWHERE.has(def.key)) {
                continue;
            }

            for (const o of def.options) {
                if (!/^\d+$/.test(o) && !(`option.${o}` in english)) {
                    missing.push(`option.${o}`);
                }
            }
        }

        expect([...new Set(missing)]).toEqual([]);
    });
});

describe('resolveLocale', () => {
    test('follows the setting over the browser', () => {
        expect(resolveLocale('vi', 'fr-FR,fr;q=0.9')).toEqual({ lang: 'vi', dir: 'ltr', hl: 'vi', gl: 'FR' });
    });

    test('with "auto", takes the first language μTube has', () => {
        const locale = resolveLocale('auto', 'nl-BE,nl;q=0.9,de;q=0.8');

        expect(locale).toEqual({ lang: 'de', dir: 'ltr', hl: 'de', gl: 'BE' });
        expect(resolveLocale('auto', 'en;q=0.5,ja;q=0.9').lang).toBe('ja');
    });

    test('falls back to English, and to the language\'s usual region', () => {
        expect(resolveLocale('auto', undefined)).toEqual({ lang: 'en', dir: 'ltr', hl: 'en', gl: 'US' });
        expect(resolveLocale('auto', 'pl')).toEqual({ lang: 'en', dir: 'ltr', hl: 'en', gl: 'US' });
        expect(resolveLocale('ko', undefined).gl).toBe('KR');
    });

    test('asks YouTube in and for what the viewer chose, else the app\'s language and the browser\'s region', () => {
        // An English app, with Vietnamese searches from Vietnam.
        expect(resolveLocale('en', 'en-GB', { language: 'vi', region: 'VN' })).toEqual({
            lang: 'en',
            dir:  'ltr',
            hl:   'vi',
            gl:   'VN',
        });
        // Only one of them chosen.
        expect(resolveLocale('en', 'en-GB', { language: 'auto', region: 'VN' })).toMatchObject({ hl: 'en', gl: 'VN' });
        expect(resolveLocale('en', 'en-GB', { language: 'vi', region: 'auto' })).toMatchObject({ hl: 'vi', gl: 'GB' });
        // Anything YouTube doesn't offer is ignored.
        expect(resolveLocale('en', 'en-GB', { language: 'xx', region: 'ZZ' })).toMatchObject({ hl: 'en', gl: 'GB' });
    });

    test('takes the YouTube settings from a viewer\'s settings', () => {
        const values = {
            'appearance.language':        'en',
            'appearance.youtubeLanguage': 'vi',
            'appearance.youtubeRegion':   'auto',
        };

        expect(viewerLocale(values, 'en-GB')).toEqual({ lang: 'en', dir: 'ltr', hl: 'vi', gl: 'GB' });
        expect(viewerLocale({}, 'en-GB')).toEqual({ lang: 'en', dir: 'ltr', hl: 'en', gl: 'GB' });
    });

    test('gives Portugal\'s browsers Portuguese, in their own region', () => {
        expect(resolveLocale('auto', 'pt-PT,pt;q=0.9')).toEqual({ lang: 'pt', dir: 'ltr', hl: 'pt', gl: 'PT' });
    });

    test('gives Arabic right to left', () => {
        expect(resolveLocale('auto', 'ar-SA')).toEqual({ lang: 'ar', dir: 'rtl', hl: 'ar', gl: 'SA' });
    });

    test('tells Simplified from Traditional Chinese', () => {
        expect(languageOfTag('zh-CN')?.code).toBe('zh-Hans');
        expect(languageOfTag('zh')?.code).toBe('zh-Hans');
        expect(languageOfTag('zh-TW')?.code).toBe('zh-Hant');
        expect(languageOfTag('zh-HK')?.code).toBe('zh-Hant');
        expect(languageOfTag('zh-Hant-SG')?.code).toBe('zh-Hant');
        expect(resolveLocale('auto', 'zh-Hant-TW').gl).toBe('TW');
    });

    test('skips a refused language, and reads a malformed weight as a full one', () => {
        expect(resolveLocale('auto', 'fr;q=0,it').lang).toBe('it');
        expect(resolveLocale('auto', 'de;q=0.5,es;q=abc').lang).toBe('es');
    });
});
