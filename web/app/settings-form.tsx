// One settings form, used for your own settings, the admin's defaults, and locks (per account or
// for guests). Grouped like the schema's keys; names, groups and choices come from the translations.
import type { JSX }                      from 'preact';
import { useEffect, useState }           from 'preact/hooks';
import { LANGUAGES_BY_CODE }             from '../../src/i18n/languages.ts';
import type { SettingDef, SettingValue } from './api.ts';
import { hasMessage, locale, t }         from './i18n.ts';
import { SB_COLOURS, Toggle }            from './ui.tsx';

/**
 * A setting's name on the settings page, in the viewer's language (the server's English label if there's none).
 *
 * @param {SettingDef} def The setting
 *
 * @return {string}
 */
export const settingLabel = (def: SettingDef): string => {
    const key = `setting.${def.key}`;

    return hasMessage(key) ? t(key) : def.label;
};

/**
 * A group of settings' heading: the first part of their keys.
 *
 * @param {string} group The group ("show", "playback"...)
 *
 * @return {string}
 */
const groupLabel = (group: string): string => {
    const key = `settings.group.${group}`;

    return hasMessage(key) ? t(key) : group;
};

/** The settings whose choices are YouTube's languages or regions, named by the browser rather than translated. */
const YOUTUBE_CHOICES: Readonly<Record<string, 'language' | 'region'>> = {
    'appearance.youtubeLanguage': 'language',
    'appearance.youtubeRegion':   'region',
};

/** The browser's names for languages and regions, per language of the app. */
const displayNames = new Map<string, Intl.DisplayNames | null>();

/**
 * A YouTube language or region's name in the app's language ("vi" → "Vietnamese", "VN" → "Vietnam"), from the
 * browser; the code itself if the browser doesn't know it.
 *
 * @param {'language' | 'region'} type A language (YouTube's `hl`) or a region (its `gl`)
 * @param {string}                code Its code
 *
 * @return {string}
 */
function youtubeName(type: 'language' | 'region', code: string): string {
    const key = `${locale()}:${type}`;

    if (!displayNames.has(key)) {
        try {
            displayNames.set(key, new Intl.DisplayNames([locale()], { type }));
        } catch {
            displayNames.set(key, null);
        }
    }

    try {
        // YouTube still calls Hebrew by its old code.
        return displayNames.get(key)?.of(code === 'iw' ? 'he' : code) ?? code;
    } catch {
        return code;
    }
}

/**
 * How a choice is shown: qualities get a "p", languages their own name, YouTube's languages and regions the browser's
 * name for them, and the rest come from the option.<choice> messages.
 *
 * @param {string} key The setting's key
 * @param {string} o   The choice
 *
 * @return {string}
 */
const optionLabel = (key: string, o: string): string => {
    if (key === 'playback.quality' && /^\d+$/.test(o)) {
        return t('option.quality', { height: o });
    }

    if (key === 'playback.sleep' && o !== 'off') {
        return Number(o) < 120 ? t('option.minutes', { n: o }) : t('option.hours', { n: Number(o) / 60 });
    }

    if (key === 'appearance.language') {
        return LANGUAGES_BY_CODE.get(o)?.name ?? t('option.language.auto');
    }

    const youtube = YOUTUBE_CHOICES[key];

    if (youtube) {
        if (o !== 'auto') {
            return youtubeName(youtube, o);
        }

        return youtube === 'language' ? t('option.youtubeLanguage.auto') : t('option.youtubeRegion.auto');
    }

    const msg = `option.${o}`;

    return hasMessage(msg) ? t(msg) : o;
};

/**
 * A setting's choices in the order they're offered: as the schema lists them, except YouTube's languages and regions,
 * which are sorted by their names in the app's language (after "automatic").
 *
 * @param {SettingDef} def The setting
 *
 * @return {readonly string[]}
 */
const optionsOf = (def: SettingDef): readonly string[] => {
    const options = def.options ?? [];

    if (!YOUTUBE_CHOICES[def.key]) {
        return options;
    }

    const names = new Map(options.map((o) => [o, optionLabel(def.key, o)]));

    return [...options].sort((a, b) =>
        a === 'auto' ? -1 : b === 'auto' ? 1 : names.get(a)!.localeCompare(names.get(b)!, locale()),
    );
};

/** A setting's value on one form, and whether and why it can't be changed there. */
export interface FieldState {
    value:         SettingValue | undefined;
    /** Can't be changed (without saying why on every row). */
    disabled?:     boolean;
    /** Can't be changed here, and why. */
    lockedReason?: string;
    /** Shown beside the field: e.g. "default", "locked to Dark". */
    hint?:         string;
}

/** One setting, its state on this form, and how to change or clear it. */
export interface SettingFieldProps {
    /** The setting. */
    def: SettingDef;

    /** Its value, and whether it's locked or inherited. */
    state: FieldState;

    /** Called with a new value. */
    onChange: (v: SettingValue) => void;

    /** Goes back to the inherited value; without it there's no clear button. */
    onClear?: () => void;
}

/**
 * One setting as a form row: a switch, a choice, a text box or a number.
 *
 * @param {SettingFieldProps} props The setting, its state, and how to change or clear it
 *
 * @return {JSX.Element}
 */
export function SettingField({ def, state, onChange, onClear }: SettingFieldProps): JSX.Element {
    const disabled = !!state.lockedReason || !!state.disabled;
    const v        = state.value ?? def.default;
    let input;

    if (def.type === 'boolean') {
        input = <Toggle checked={v === true} disabled={disabled} onChange={onChange} label={settingLabel(def)} />;
    } else if (def.type === 'enum') {
        // SponsorBlock categories carry their seek-bar colour, so the two can be matched up.
        const colour = def.key.startsWith('sponsorblock.') ? SB_COLOURS[def.key.slice(13)] : undefined;

        input = (
            <select
                class={colour ? 'sb-colour' : undefined}
                style={colour ? { '--sb': colour } : undefined}
                value={String(v)}
                disabled={disabled}
                onChange={(e) => onChange((e.target as HTMLSelectElement).value)}
            >
                {optionsOf(def).map((o) => (
                    <option key={o} value={o}>
                        {optionLabel(def.key, o)}
                    </option>
                ))}
            </select>
        );
    } else {
        const onInput = (e: Event) => {
            const t = (e.target as HTMLInputElement).value;

            onChange(def.type === 'number' ? Number(t) : t);
        };

        input =
            def.type === 'number' ? (
                <input
                    type="number"
                    value={String(v)}
                    disabled={disabled}
                    step={0.25}
                    min={def.min}
                    max={def.max}
                    size={6}
                    onChange={onInput}
                />
            ) : (
                <input
                    type="text"
                    list={undefined}
                    value={String(v)}
                    disabled={disabled}
                    size={10}
                    onChange={onInput}
                />
            );
    }

    return (
        <div class={`setting ${disabled ? 'disabled' : ''}`}>
            <div class="setting-label">
                <span>{settingLabel(def)}</span>
                {(state.lockedReason || state.hint) && (
                    <span class="muted small">{state.lockedReason ?? state.hint}</span>
                )}
            </div>
            <div class="setting-input">
                {/* Before the control, so the controls line up down the page whether or not a row has one. */}
                {onClear && (
                    <button class="link small" onClick={onClear}>
                        {t('settings.clear')}
                    </button>
                )}
                {input}
            </div>
        </div>
    );
}

/** The settings, how to draw each, and whether to add a jump list. */
export interface SettingsGroupsProps {
    /** The settings' definitions. */
    schema: SettingDef[];

    /** Draws one setting. */
    render: (def: SettingDef) => preact.ComponentChildren;

    /** Add links to each group at the top. */
    nav?: boolean;

    /** What follows the groups, in line with them. */
    children?: preact.ComponentChildren;
}

/**
 * The settings, grouped by their key's first part. With `nav`, a side menu lists the groups (jumping to one, and
 * showing which one you're reading); it folds away on narrow screens.
 *
 * @param {SettingsGroupsProps} props The settings, how to draw each, and whether to add a jump list
 *
 * @return {JSX.Element}
 */
export function SettingsGroups({ schema, render, nav = false, children }: SettingsGroupsProps): JSX.Element {
    const groups = new Map<string, SettingDef[]>();

    for (const def of schema) {
        const g = def.key.split('.')[0]!;

        groups.set(g, [...(groups.get(g) ?? []), def]);
    }

    const shown = [...groups]
        .map(([g, defs]) => [g, defs.map(render).filter(Boolean)] as const)
        .filter(([, rows]) => rows.length > 0);
    const [current, setCurrent] = useState<string | undefined>(shown[0]?.[0]);

    useEffect(() => {
        if (!nav) {
            return;
        }

        let frame = 0;
        const onScroll = () => {
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(() => {
                // The last section whose heading has scrolled up to just below the header; at the very
                // bottom of the page, the last section (it may be too short to reach the top).
                const atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
                let cur        = shown[0]?.[0];

                for (const [g] of shown) {
                    const el = document.getElementById(`settings-${g}`);

                    if (el && el.getBoundingClientRect().top <= 120) {
                        cur = g;
                    }
                }

                setCurrent(atBottom ? shown.at(-1)?.[0] : cur);
            });
        };

        onScroll();
        window.addEventListener('scroll', onScroll, { passive: true });

        return () => (cancelAnimationFrame(frame), window.removeEventListener('scroll', onScroll));
    }, [nav, shown.map(([g]) => g).join()]);

    const sections = shown.map(([g, rows]) => (
        <section key={g} id={`settings-${g}`} class="settings-group">
            <h2>{groupLabel(g)}</h2>
            {rows}
        </section>
    ));

    if (!nav) {
        return (
            <>
                {sections}
                {children}
            </>
        );
    }

    return (
        <div class="settings-layout">
            <nav class="settings-nav" aria-label={t('settings.sections')}>
                {shown.map(([g]) => (
                    <button
                        key={g}
                        class={g === current ? 'on' : ''}
                        onClick={() => document.getElementById(`settings-${g}`)?.scrollIntoView({ behavior: 'smooth' })}
                    >
                        {groupLabel(g)}
                    </button>
                ))}
            </nav>
            <div class="settings-body">
                {sections}
                {children}
            </div>
        </div>
    );
}

export { optionLabel };
