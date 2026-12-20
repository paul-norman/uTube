// Shared state: who is signed in and their settings. Components read these signals and re-render
// when they change.
import { computed, signal, type Signal }             from '@preact/signals';
import { resolveLocale }                             from '../../src/i18n/languages.ts';
import { api, ApiError, type Me, type SettingValue } from './api.ts';
import { setLanguage }                               from './i18n.ts';

/** The language the app is drawn in ('' until the first is loaded). */
let shownLanguage = '';

/** Who the viewer is, with their settings; null until loaded (or when the server refuses them). */
export const me = signal<Me | null>(null);

/** Why `me` couldn't be loaded, if the last try failed: 401 when only accounts may use this server. */
export const meError = signal<Error | null>(null);

/** Whether first-run setup is needed and whether guests are allowed here; null until loaded. */
export const instance = signal<{
    version:       string;
    setupRequired: boolean;
    guests:        { enabled: boolean; allowedHere: boolean };
} | null>(null);

/** Whether a video is open, on its page or in the small player: a language change then switches without a reload. */
export const playerOpen = signal(false);

/**
 * Whether a media query matches now, kept up to date as the window is resized or the phone turned.
 *
 * @param {string} query The media query
 *
 * @return {Signal<boolean>}
 */
function mediaSignal(query: string): Signal<boolean> {
    if (typeof window === 'undefined') {
        return signal(false);
    }

    const list = window.matchMedia(query);
    const s    = signal(list.matches);

    list.addEventListener('change', () => (s.value = list.matches));

    return s;
}

/** Narrow screens (the width style.css switches at): the left menu lies over the page, opened by the menu button. */
export const narrowScreen = mediaSignal('(max-width: 800px)');

/** Wide screens: the left menu is shown in full; between narrow and wide, as a strip of icons with labels. */
export const wideScreen = mediaSignal('(min-width: 1301px)');

/** The left menu on narrow screens: open over the page, or closed. */
export const guideOpen = signal(false);

// A menu left open on a narrow screen doesn't stay open over a wider one.
narrowScreen.subscribe(() => (guideOpen.value = false));

/** Whether the viewer is signed in. */
export const isUser = computed(() => me.value?.kind === 'user');

/** Whether the viewer is an admin. */
export const isAdmin = computed(() => me.value?.user?.role === 'admin');

/**
 * One of the viewer's settings.
 *
 * @template T The setting's type
 * @param {string} key The setting's key
 *
 * @return {T}
 */
export function setting<T extends SettingValue = boolean>(key: string): T {
    return me.value?.settings.values[key] as T;
}

/**
 * Save one of the signed-in user's settings in the background (e.g. the speed chosen in the player). Does nothing for
 * guests or when an admin has locked the setting.
 *
 * @param {string}       key   The setting's key
 * @param {SettingValue} value Its new value
 *
 * @return {Promise<void>}
 */
export async function rememberSetting(key: string, value: SettingValue): Promise<void> {
    const cur = me.value;

    if (cur?.kind !== 'user' || cur.settings.locked.includes(key) || cur.settings.values[key] === value) {
        return;
    }

    await api('/me/settings', { method: 'PATCH', body: { [key]: value } });

    const now = me.value; // another setting may have changed meanwhile

    if (now?.user?.id !== cur.user?.id || !now) {
        return;
    }

    me.value = {
        ...now,
        settings: {
            ...now.settings,
            values:  { ...now.settings.values, [key]: value },
            sources: { ...now.settings.sources, [key]: 'user' },
        },
    };
}

/**
 * Loads who the viewer is and their settings, and applies their theme and language. When the server refuses them
 * (guests not allowed), the browser's language is used. A changed language reloads the page, so that YouTube's
 * titles, dates and results come in it too (unless a video is open, which a reload would stop).
 *
 * @return {Promise<void>}
 */
export async function loadMe(): Promise<void> {
    try {
        me.value      = await api<Me>('/me');
        meError.value = null;
    } catch (err) {
        meError.value = err as Error;

        // The server couldn't be reached: whoever was signed in still is.
        if (me.value && !(err instanceof ApiError && err.status === 401)) {
            return;
        }

        me.value = null;
    }

    applyTheme();

    const locale = me.value?.locale ?? resolveLocale('auto', navigator.languages.join(','));

    if (shownLanguage === locale.lang) {
        return;
    }

    // A reload would stop the video, so with one open only μTube's own words change now; YouTube's titles and dates
    // follow as each page is next opened.
    if (shownLanguage && !playerOpen.value) {
        return location.reload();
    }

    await setLanguage(locale);
    shownLanguage = locale.lang;
}

/**
 * Loads whether setup is needed and whether guests are allowed.
 *
 * @return {Promise<void>}
 */
export async function loadInstance(): Promise<void> {
    instance.value = await api('/instance');
}

/**
 * Applies the viewer's theme (system, dark or light) to the page.
 *
 * @return {void}
 */
function applyTheme(): void {
    const theme = (me.value?.settings.values['appearance.theme'] as string) ?? 'system';

    if (theme === 'system') {
        delete document.documentElement.dataset.theme;
    } else {
        document.documentElement.dataset.theme = theme;
    }
}
