// Shared state: who is signed in and their settings. Components read these signals and re-render
// when they change.
import { computed, signal } from '@preact/signals';
import { resolveLocale }    from '../../src/i18n/languages.ts';
import { api, type Me, type SettingValue } from './api.ts';
import { setLanguage } from './i18n.ts';

/** The language the app is drawn in ('' until the first is loaded). */
let shownLanguage = '';

/** Who the viewer is, with their settings; null until loaded (or when the server refuses them). */
export const me = signal<Me | null>(null);

/** Whether first-run setup is needed and whether guests are allowed here; null until loaded. */
export const instance = signal<{ setupRequired: boolean; guests: { enabled: boolean; allowedHere: boolean } } | null>(
    null,
);

/** Whether a video is open, on its page or in the small player: a language change then switches without a reload. */
export const playerOpen = signal(false);

/** The left menu: open (full) or closed. */
export const guideOpen = signal(typeof window !== 'undefined' && window.innerWidth > 1300);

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

    if (cur?.kind !== 'user' || cur.settings.locked.includes(key) || cur.settings.values[key] === value) return;
    await api('/me/settings', { method: 'PATCH', body: { [key]: value } });
    me.value = {
        ...cur,
        settings: {
            ...cur.settings,
            values:  { ...cur.settings.values, [key]: value },
            sources: { ...cur.settings.sources, [key]: 'user' },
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
        me.value = await api<Me>('/me');
    } catch {
        me.value = null;
    }
    applyTheme();
    const locale = me.value?.locale ?? resolveLocale('auto', navigator.languages.join(','));

    if (shownLanguage === locale.lang) return;

    // A reload would stop the video, so with one open only μTube's own words change now; YouTube's titles and dates
    // follow as each page is next opened.
    if (shownLanguage && !playerOpen.value) return location.reload();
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

    if (theme === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
}
