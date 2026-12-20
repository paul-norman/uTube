import type { JSX }                                from 'preact';
import { useState }                                from 'preact/hooks';
import { api, type SettingDef, type SettingValue } from '../api.ts';
import { t, tj }                                   from '../i18n.ts';
import { SettingField, SettingsGroups }            from '../settings-form.tsx';
import { isUser, loadMe, me }                      from '../state.ts';
import { clearPlayLog, playLog, playLogText }      from '../play-log.ts';
import { ErrorBox, Spinner }                       from '../ui.tsx';
import { Presets }                                 from './welcome.tsx';
import { copyText, MOBILE, useAsync }              from '../util.ts';

/**
 * The viewer's settings, saved as they're changed.
 *
 * @return {JSX.Element}
 */
export function Settings(): JSX.Element {
    // The values come from the signed-in state, which updates in place after each change, so the
    // page never blanks (and the scroll position is kept).
    const { data: schema, error, reload } = useAsync(() => api<SettingDef[]>('/settings/schema'), []);
    const [status, setStatus]             = useState<{ text: string; n: number } | null>(null);
    const flash = (text: string) => {
        const n = Date.now();

        setStatus({ text, n });
        setTimeout(() => setStatus((s) => (s?.n === n ? null : s)), 2500);
    };
    const mine = me.value?.settings;

    if (error) {
        return <ErrorBox error={error} retry={reload} />;
    }

    if (!schema || !mine) {
        return <Spinner />;
    }

    const save = async (key: string, value: SettingValue | null) => {
        try {
            await api('/me/settings', { method: 'PATCH', body: { [key]: value } });
            flash(t('settings.saved'));
            await loadMe();
        } catch (e) {
            flash((e as Error).message);
        }
    };

    return (
        <div class="page">
            <h1 class="page-title">{t('nav.settings')}</h1>
            {status && (
                <div class="toast" role="status">
                    {status.text}
                </div>
            )}
            {!isUser.value && (
                <p class="notice">
                    {tj('settings.guestNotice', { signIn: <a href="/login">{t('nav.signIn')}</a> })}
                </p>
            )}
            <SettingsGroups
                nav
                schema={schema}
                render={(def) => {
                    const locked = mine.locked.includes(def.key);

                    if (def.adminOnly && !locked && !isUser.value) {
                        return null;
                    }

                    const reason =
                        locked && isUser.value
                            ? t(def.adminOnly ? 'settings.setByAdmin' : 'settings.lockedByAdmin')
                            : undefined;

                    return (
                        <SettingField
                            key={def.key}
                            def={def}
                            state={{
                                value:        mine.values[def.key],
                                disabled:     !isUser.value,
                                lockedReason: reason,
                                hint:         mine.sources[def.key] === 'user' ? t('settings.changed') : undefined,
                            }}
                            onChange={(v) => save(def.key, v)}
                            onClear={
                                isUser.value && !reason && mine.sources[def.key] === 'user'
                                    ? () => save(def.key, null)
                                    : undefined
                            }
                        />
                    );
                }}
            >
                {MOBILE && <PlayLog flash={flash} />}
                {isUser.value && (
                    <section class="settings-group">
                        <h2>{t('preset.title')}</h2>
                        <p class="muted">{t('preset.about')}</p>
                        <Presets
                            small
                            ask={(p) => confirm(`${t(`preset.${p}About`)}\n\n${t('preset.confirm')}`)}
                            onDone={(failed) => flash(failed ?? t('settings.saved'))}
                        />
                    </section>
                )}
            </SettingsGroups>
        </div>
    );
}

/**
 * The background playback log of this phone or tablet, to copy or clear.
 *
 * @param {{ flash: (text: string) => void }} props Shows a short message
 *
 * @return {JSX.Element}
 */
function PlayLog({ flash }: { flash: (text: string) => void }): JSX.Element {
    const [lines, setLines] = useState(() => playLog().length);

    return (
        <section class="settings-group">
            <h2>{t('settings.playLog')}</h2>
            <p class="muted">{t('settings.playLogAbout')}</p>
            <div class="row-actions">
                <button
                    disabled={!lines}
                    onClick={async () => {
                        await copyText(await playLogText());
                        flash(t('settings.playLogCopied'));
                    }}
                >
                    {t('settings.playLogCopy')}
                </button>
                <button
                    disabled={!lines}
                    onClick={() => {
                        clearPlayLog();
                        setLines(0);
                    }}
                >
                    {t('settings.clear')}
                </button>
            </div>
        </section>
    );
}
