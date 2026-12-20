// The web app's text in the viewer's language. English (i18n/en.json) is built in and is the fallback for anything a
// translation lacks; another language's file is fetched from the server before the app first draws.
//
// A message is a string with {name} placeholders, or for counts an object of plural forms ("one", "other", and for
// some languages "zero", "two", "few", "many") chosen by the browser's own plural rules for the number in {n}.
import type { ComponentChildren }      from 'preact';
import { signal }                      from '@preact/signals';
import type { Locale }                 from '../../src/i18n/languages.ts';
import { DEFAULT_LANGUAGE, LANGUAGES } from '../../src/i18n/languages.ts';
import en                              from './i18n/en.json';

/** The name of a message: every key of the English file. */
export type MessageKey = keyof typeof en;

/** Values for a message's placeholders. Numbers are written the viewer's way (1,234 or 1.234). */
export type Params = Record<string, string | number>;

/** One message: plain text, or its plural forms. */
type Message = string | Partial<Record<Intl.LDMLPluralRule, string>>;

let catalog: Record<string, Message> = en;

let tag     = 'en-US';
let plurals = new Intl.PluralRules(tag);
let numbers = new Intl.NumberFormat(tag);

/**
 * Bumped by each language switch. Every message and format reads it, so a component that shows any of them is redrawn
 * when the language changes without a reload (with a video open).
 */
const switches = signal(0);

/**
 * The tag Intl formats with, read so that the component drawing it follows a language switch.
 *
 * @return {string}
 */
function tagNow(): string {
    void switches.value;

    return tag;
}

/**
 * The tag Intl formats with: the language and the viewer's region ("vi-VN", "en-GB", "zh-Hant-TW").
 *
 * @param {Locale} locale The viewer's locale
 *
 * @return {string}
 */
function intlTag(locale: Locale): string {
    try {
        return Intl.getCanonicalLocales(`${locale.lang}-${locale.gl}`)[0]!;
    } catch {
        return locale.lang;
    }
}

/**
 * Switches the app to a language: fetches its messages (English is built in), and sets the page's language and
 * writing direction. If the file can't be fetched, the app stays in English.
 *
 * @param {Locale} locale The viewer's locale, as /me gives it
 *
 * @return {Promise<void>}
 */
export async function setLanguage(locale: Locale): Promise<void> {
    const known = LANGUAGES.some((l) => l.code === locale.lang);
    let next    = en as Record<string, Message>;

    if (known && locale.lang !== DEFAULT_LANGUAGE.code) {
        try {
            const res = await fetch(`/i18n/${locale.lang}.json`);

            if (res.ok) {
                next = await res.json();
            }
        } catch {
            next = en;
        }
    }

    catalog = next;
    tag     = intlTag(locale);
    plurals = new Intl.PluralRules(tag);
    numbers = new Intl.NumberFormat(tag);
    document.documentElement.lang = locale.lang;
    document.documentElement.dir  = next === en ? 'ltr' : locale.dir;
    switches.value++;
}

/**
 * The text of one message, in the viewer's language (English when the translation lacks it).
 *
 * @param {MessageKey} key      The message's name
 * @param {Params}     [params] Values for its placeholders; {n} also picks the plural form
 *
 * @return {string}
 */
export function t(key: MessageKey, params?: Params): string {
    void switches.value;

    return fill(pick(catalog[key] ?? en[key], params), params);
}

/**
 * Whether a message exists, in English at least (for names made at run time, such as error codes).
 *
 * @param {string} key The message's name
 *
 * @return {key is MessageKey}
 */
export function hasMessage(key: string): key is MessageKey {
    return key in en;
}

/**
 * A message with parts that are elements rather than text, such as a link: each {name} becomes the matching part.
 *
 * @param {MessageKey}                        key   The message's name
 * @param {Record<string, ComponentChildren>} parts The elements, by placeholder name
 *
 * @return {ComponentChildren[]}
 */
export function tj(key: MessageKey, parts: Record<string, ComponentChildren>): ComponentChildren[] {
    void switches.value;

    const text = pick(catalog[key] ?? en[key]);

    return text.split(/(\{\w+\})/).map((piece) => {
        const name = /^\{(\w+)\}$/.exec(piece)?.[1];

        return name && name in parts ? parts[name] : piece;
    });
}

/**
 * The form of a message for its count: its plural form for {n}, or "other".
 *
 * @param {Message | undefined} m        The message
 * @param {Params}              [params] Its values
 *
 * @return {string}
 */
function pick(m: Message | undefined, params?: Params): string {
    if (m === undefined) {
        return '';
    }

    if (typeof m === 'string') {
        return m;
    }

    const n = Number(params?.n ?? 0);

    return m[plurals.select(n)] ?? m.other ?? '';
}

/**
 * A message's text with its placeholders filled in.
 *
 * @param {string} text     The text
 * @param {Params} [params] The values
 *
 * @return {string}
 */
function fill(text: string, params?: Params): string {
    if (!params) {
        return text;
    }

    return text.replace(/\{(\w+)\}/g, (all, name: string) => {
        const v = params[name];

        return v === undefined ? all : typeof v === 'number' ? numbers.format(v) : v;
    });
}

/**
 * A number written the viewer's way.
 *
 * @param {number}                   n         The number
 * @param {Intl.NumberFormatOptions} [options] How (e.g. compact: 1.2K)
 *
 * @return {string}
 */
export const fmtNumber = (n: number, options?: Intl.NumberFormatOptions): string =>
    new Intl.NumberFormat(tagNow(), options).format(n);

/**
 * A date (and by default the time) written the viewer's way.
 *
 * @param {number | Date}              when      The moment (ms epoch or a Date)
 * @param {Intl.DateTimeFormatOptions} [options] Which parts (default: date and time)
 *
 * @return {string}
 */
export const fmtDate = (when: number | Date, options?: Intl.DateTimeFormatOptions): string =>
    new Date(when).toLocaleString(tagNow(), options ?? { dateStyle: 'medium', timeStyle: 'short' });

/**
 * A day's name, written the viewer's way: "Today", "Yesterday", or "Friday 18 December" (with its year, if another).
 *
 * @param {string} date           The date (YYYY-MM-DD)
 * @param {Date}   [now=new Date()] The moment to measure from
 *
 * @return {string}
 */
export function fmtDay(date: string, now = new Date()): string {
    const [year, month, day] = date.split('-').map(Number) as [number, number, number];
    const ago = Math.round(
        (Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) - Date.UTC(year, month - 1, day)) / 86_400_000,
    );

    if (ago === 0 || ago === 1) {
        const name = new Intl.RelativeTimeFormat(tagNow(), { numeric: 'auto' }).format(-ago, 'day');

        return name.charAt(0).toLocaleUpperCase(tagNow()) + name.slice(1);
    }

    return fmtDate(new Date(year, month - 1, day, 12), {
        weekday: 'long',
        day:     'numeric',
        month:   'long',
        year:    year === now.getFullYear() ? undefined : 'numeric',
    });
}

/** Units for fmtAgo, largest first, with their length in seconds. */
const AGO_UNITS: ReadonlyArray<[Intl.RelativeTimeFormatUnit, number]> = [
    ['year', 365 * 86400],
    ['month', 30 * 86400],
    ['week', 7 * 86400],
    ['day', 86400],
    ['hour', 3600],
    ['minute', 60],
];

/**
 * How long ago a moment was, written the viewer's way, in its largest whole unit ("3 days ago", "il y a 3 jours").
 *
 * @param {number} when The moment (ms epoch)
 *
 * @return {string}
 */
export function fmtAgo(when: number): string {
    const rtf  = new Intl.RelativeTimeFormat(tagNow(), { numeric: 'auto' });
    const secs = Math.max(0, Math.round((Date.now() - when) / 1000));

    for (const [unit, length] of AGO_UNITS) {
        const n = Math.floor(secs / length);

        if (n >= 1) {
            return rtf.format(-n, unit);
        }
    }

    return rtf.format(0, 'second');
}

/**
 * The Intl tag the app formats with ("vi-VN"), for the few places that call Intl themselves.
 *
 * @return {string}
 */
export const locale = (): string => tagNow();
