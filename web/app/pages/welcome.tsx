// How μTube starts out: minimal, or much as YouTube looks. New accounts are asked when they first sign in, and the
// settings page offers the same.
import type { JSX }    from 'preact';
import { useState }    from 'preact/hooks';
import type { Preset } from '../../../src/settings/schema.ts';
import { api }         from '../api.ts';
import { t }           from '../i18n.ts';
import { loadMe, me }  from '../state.ts';

/** The presets, as offered. */
const PRESETS: readonly Preset[] = ['minimal', 'youtube'];

/** The preset buttons, and what to do once one is applied. */
interface PresetsProps {
    /** Also keep a history and resume positions. */
    record?: boolean;

    /** As small buttons with only the names (the settings page), rather than cards that say what each is like. */
    small?: boolean;

    /** Asked before changing anything; the preset isn't applied when it returns false. */
    ask?: (preset: Preset) => boolean;

    /** Called with an error's message, or with none once it's done. */
    onDone: (error?: string) => void;
}

/**
 * A button for each preset.
 *
 * @param {PresetsProps} props What else to switch on, and what to do once one is applied
 *
 * @return {JSX.Element}
 */
export function Presets({ record = false, small = false, ask, onDone }: PresetsProps): JSX.Element {
    const [busy, setBusy] = useState(false);
    const choose = async (preset: Preset) => {
        if (ask && !ask(preset)) {
            return;
        }

        setBusy(true);

        try {
            await api('/me/preset', { method: 'POST', body: { preset, record } });
            await loadMe();
            onDone();
        } catch (e) {
            onDone((e as Error).message);
        } finally {
            setBusy(false);
        }
    };

    if (small) {
        return (
            <div class="row-actions">
                {PRESETS.map((p) => (
                    <button key={p} disabled={busy} onClick={() => choose(p)}>
                        {t(`preset.${p}`)}
                    </button>
                ))}
            </div>
        );
    }

    return (
        <div class="presets">
            {PRESETS.map((p) => (
                <button key={p} class="preset" disabled={busy} onClick={() => choose(p)}>
                    <strong>{t(`preset.${p}`)}</strong>
                    <span>{t(`preset.${p}About`)}</span>
                </button>
            ))}
        </div>
    );
}

/**
 * What a new account sees first, in place of the page it opened: how μTube should start out for it.
 *
 * @return {JSX.Element}
 */
export function Welcome(): JSX.Element {
    const [record, setRecord] = useState(false);
    const [error, setError]   = useState('');
    const locked              = me.value?.settings.locked ?? [];
    const canRecord           = !locked.includes('privacy.history') || !locked.includes('privacy.resume');

    return (
        <div class="page welcome">
            <h1>{t('preset.welcome', { name: me.value?.user?.displayName ?? '' })}</h1>
            <p class="muted">{t('preset.intro')}</p>
            {canRecord && (
                <label class="preset-record">
                    <input
                        type="checkbox"
                        checked={record}
                        onChange={(e) => setRecord((e.target as HTMLInputElement).checked)}
                    />
                    <span>{t('preset.record')}</span>
                </label>
            )}
            <Presets record={record} onDone={(e) => setError(e ?? '')} />
            {error && <p class="error">{error}</p>}
        </div>
    );
}
