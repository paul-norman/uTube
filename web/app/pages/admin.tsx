// Administration: accounts, household defaults, and what guests may do.
import type { JSX }                                           from 'preact';
import { useEffect, useState }                                from 'preact/hooks';
import { useLocation }                                        from 'preact-iso';
import { api, type SettingDef, type SettingValue, type User } from '../api.ts';
import { fmtDate, fmtNumber, t, type MessageKey }             from '../i18n.ts';
import { SettingField, SettingsGroups }                       from '../settings-form.tsx';
import { isAdmin, loadMe, me }                                from '../state.ts';
import { ErrorBox, Spinner, Toggle }                          from '../ui.tsx';
import { useAsync }                                           from '../util.ts';
import { Speakers }                                           from './admin-speakers.tsx';

const SECTIONS = [
    'users',
    'defaults',
    'guests',
    'speakers',
    'status',
] as const;

/** The Server section's state (Windows desktop mode only: elsewhere the command line sets these). */
interface ServerState {
    port:        number;
    lan:         boolean;
    /** The port in use now: a fallback when the chosen one was taken at start. */
    runningPort: number;
    runningLan:  boolean;
    /** This computer's local network addresses. */
    addresses:   string[];
    /** Null when μTube can't start with Windows (running from source). */
    autostart:   boolean | null;
    restarting?: boolean;
}

/**
 * The administration page: users, defaults, guests and the status, one section at a time.
 *
 * @return {JSX.Element}
 */
export function Admin(): JSX.Element {
    const { query } = useLocation();
    const section   = query.section ?? 'users';
    const schema    = useAsync(() => api<SettingDef[]>('/settings/schema'), []);
    // Only Windows desktop mode answers this, so only there is there a Server section.
    const server    = useAsync(() => api<ServerState>('/admin/server').catch(() => null), []);
    const sections  = server.data ? [...SECTIONS, 'server' as const] : SECTIONS;

    if (!isAdmin.value) {
        return <p class="muted">{t('admin.only')}</p>;
    }

    return (
        <div class="page">
            <h1 class="page-title">{t('nav.administration')}</h1>
            <nav class="tabs">
                {sections.map((k) => (
                    <a key={k} href={`/admin?section=${k}`} class={k === section ? 'on' : ''}>
                        {t(`admin.section.${k}`)}
                    </a>
                ))}
            </nav>
            {section === 'status' ? (
                <Status />
            ) : section === 'server' ? (
                <Server />
            ) : section === 'speakers' ? (
                <Speakers />
            ) : !schema.data ? (
                <Spinner />
            ) : section === 'defaults' ? (
                <Defaults schema={schema.data} />
            ) : section === 'guests' ? (
                <Guests schema={schema.data} />
            ) : (
                <Users schema={schema.data} />
            )}
        </div>
    );
}

/**
 * The accounts: create, change role, disable, reset passwords, delete, and each account's locks.
 *
 * @param {{ schema: SettingDef[] }} props The settings' definitions
 *
 * @return {JSX.Element}
 */
function Users({ schema }: { schema: SettingDef[] }): JSX.Element {
    const { data, error, reload } = useAsync(() => api<User[]>('/admin/users'), []);
    const [msg, setMsg]           = useState('');
    const [open, setOpen]         = useState<number | null>(null);

    if (error) {
        return <ErrorBox error={error} retry={reload} />;
    }

    if (!data) {
        return <Spinner />;
    }

    const act = async (fn: () => Promise<unknown>, done?: string) => {
        try {
            await fn();
            setMsg(done ?? '');
            reload();
            await loadMe();
        } catch (e) {
            setMsg((e as Error).message);
        }
    };
    const create = (e: Event) => {
        e.preventDefault();

        const form = e.target as HTMLFormElement;
        const f    = new FormData(form);

        void act(async () => {
            await api('/admin/users', {
                method: 'POST',
                body: {
                    username:    f.get('username'),
                    password:    f.get('password'),
                    displayName: f.get('displayName') || undefined,
                    role:        f.get('role'),
                },
            });
            form.reset();
        }, t('admin.created'));
    };

    return (
        <>
            {msg && <p class="notice">{msg}</p>}
            <ul class="rows users">
                {data.map((u) => (
                    <li key={u.id} class="user-row">
                        <div class="user-main">
                            <span>
                                <strong>{u.displayName}</strong> <span class="muted">@{u.username}</span>
                                {u.id === me.value?.user?.id && <span class="tag">{t('admin.you')}</span>}
                            </span>
                            <select
                                value={u.role}
                                onChange={(e) =>
                                    act(() =>
                                        api(`/admin/users/${u.id}`, {
                                            method: 'PATCH',
                                            body:   { role: (e.target as HTMLSelectElement).value },
                                        }),
                                    )
                                }
                                aria-label={t('admin.role')}
                            >
                                <option value="admin">{t('role.admin')}</option>
                                <option value="member">{t('role.member')}</option>
                                <option value="child">{t('role.child')}</option>
                            </select>
                            <label class="small">
                                <Toggle
                                    checked={!u.disabled}
                                    onChange={(on) =>
                                        act(() =>
                                            api(`/admin/users/${u.id}`, { method: 'PATCH', body: { disabled: !on } }),
                                        )
                                    }
                                    label={t('admin.enabledLabel')}
                                />{' '}
                                {t('admin.enabled')}
                            </label>
                            <button class="link" onClick={() => setOpen(open === u.id ? null : u.id)}>
                                {open === u.id ? t('admin.close') : t('admin.locksAndPassword')}
                            </button>
                        </div>
                        {open === u.id && (
                            <div class="user-detail">
                                <form
                                    class="inline-form"
                                    onSubmit={(e) => {
                                        e.preventDefault();

                                        const pw = new FormData(e.target as HTMLFormElement).get('password');

                                        void act(
                                            () =>
                                                api(`/admin/users/${u.id}/password`, {
                                                    method: 'POST',
                                                    body:   { password: pw },
                                                }),
                                            t('admin.passwordSet', { user: u.username }),
                                        );
                                    }}
                                >
                                    <input
                                        name="password"
                                        type="password"
                                        placeholder={t('account.newPassword')}
                                        minLength={8}
                                        autocomplete="new-password"
                                        required
                                    />
                                    <button>{t('admin.setPassword')}</button>
                                    {u.id !== me.value?.user?.id && (
                                        <button
                                            type="button"
                                            class="danger"
                                            onClick={() =>
                                                confirm(t('admin.deleteConfirm', { user: u.username })) &&
                                                act(
                                                    () => api(`/admin/users/${u.id}`, { method: 'DELETE' }),
                                                    t('admin.deleted'),
                                                )
                                            }
                                        >
                                            {t('admin.deleteAccount')}
                                        </button>
                                    )}
                                </form>
                                <LockEditor
                                    schema={schema}
                                    path={`/admin/users/${u.id}/locks`}
                                    note={
                                        u.role === 'child' ? t('admin.childLocks') : undefined
                                    }
                                />
                            </div>
                        )}
                    </li>
                ))}
            </ul>
            <section class="panel">
                <h2>{t('admin.newAccount')}</h2>
                <form class="inline-form" onSubmit={create}>
                    <input
                        name="username"
                        placeholder={t('login.username')}
                        autocomplete="off"
                        autocapitalize="none"
                        autoCorrect="off"
                        spellcheck={false}
                        required
                    />
                    <input name="displayName" placeholder={t('admin.displayName')} />
                    <input
                        name="password"
                        type="password"
                        placeholder={t('admin.password')}
                        minLength={8}
                        autocomplete="new-password"
                        required
                    />
                    <select name="role">
                        <option value="member">{t('role.member')}</option>
                        <option value="child">{t('role.child')}</option>
                        <option value="admin">{t('role.admin')}</option>
                    </select>
                    <button class="primary">{t('library.create')}</button>
                </form>
            </section>
        </>
    );
}

/** Which locks to edit and how to describe them. */
interface LockEditorProps {
    /** The settings' definitions. */
    schema: SettingDef[];

    /** The API path of the locks to edit (everyone's, the guests' or one account's). */
    path: string;

    /** Shown above the settings. */
    note?: string;
}

/**
 * Locks: changing a value here locks it to that value; "Clear" unlocks.
 *
 * @param {LockEditorProps} props Which locks to edit and how to describe them
 *
 * @return {JSX.Element}
 */
function LockEditor({ schema, path, note }: LockEditorProps): JSX.Element {
    const { data, error, reload } = useAsync(() => api<Record<string, SettingValue>>(path), [path]);

    if (error) {
        return <ErrorBox error={error} retry={reload} />;
    }

    if (!data) {
        return <Spinner />;
    }

    const set = async (key: string, value: SettingValue | null) => {
        await api(path, { method: 'PATCH', body: { [key]: value } });
        reload();
    };

    return (
        <div class="locks">
            <p class="muted small">
                {t('admin.locksNote')} {note}
            </p>
            <SettingsGroups
                schema={schema}
                render={(def) => (
                    <SettingField
                        key={def.key}
                        def={def}
                        state={{
                            value: data[def.key],
                            hint:  def.key in data ? t('admin.locked') : t('admin.notLocked'),
                        }}
                        onChange={(v) => set(def.key, v)}
                        onClear={def.key in data ? () => set(def.key, null) : undefined}
                    />
                )}
            />
        </div>
    );
}

/**
 * The admin's defaults for every setting.
 *
 * @param {{ schema: SettingDef[] }} props The settings' definitions
 *
 * @return {JSX.Element}
 */
function Defaults({ schema }: { schema: SettingDef[] }): JSX.Element {
    const { data, error, reload } = useAsync(() => api<Record<string, SettingValue>>('/admin/defaults'), []);

    if (error) {
        return <ErrorBox error={error} retry={reload} />;
    }

    if (!data) {
        return <Spinner />;
    }

    const set = async (key: string, value: SettingValue | null) => {
        await api('/admin/defaults', { method: 'PATCH', body: { [key]: value } });
        reload();
        await loadMe();
    };
    // The list has every setting, built-in values included: only a different value counts as changed.
    const changed = (def: SettingDef) => data[def.key] !== undefined && data[def.key] !== def.default;

    return (
        <>
            <p class="muted">{t('admin.defaultsNote')}</p>
            <SettingsGroups
                nav
                schema={schema}
                render={(def) =>
                    def.adminOnly ? null : (
                        <SettingField
                            key={def.key}
                            def={def}
                            state={{
                                value: data[def.key] ?? def.default,
                                hint:  changed(def) ? t('admin.changedFromBuiltIn') : undefined,
                            }}
                            onChange={(v) => set(def.key, v)}
                            onClear={changed(def) ? () => set(def.key, null) : undefined}
                        />
                    )
                }
            />
        </>
    );
}

/**
 * Whether guests may use μTube (and only from the local network), their settings and their locks.
 *
 * @param {{ schema: SettingDef[] }} props The settings' definitions
 *
 * @return {JSX.Element}
 */
function Guests({ schema }: { schema: SettingDef[] }): JSX.Element {
    const { data, error, reload } = useAsync(
        () => api<{ guestsEnabled: boolean; guestsLanOnly: boolean }>('/admin/instance'),
        [],
    );

    if (error) {
        return <ErrorBox error={error} retry={reload} />;
    }

    if (!data) {
        return <Spinner />;
    }

    const set = async (patch: Record<string, boolean>) => {
        await api('/admin/instance', { method: 'PATCH', body: patch });
        reload();
    };

    return (
        <>
            <section class="panel">
                <div class="setting">
                    <div class="setting-label">
                        <span>{t('admin.guestsAllowed')}</span>
                    </div>
                    <Toggle checked={data.guestsEnabled} onChange={(v) => set({ guestsEnabled: v })} />
                </div>
                <div class={`setting ${data.guestsEnabled ? '' : 'disabled'}`}>
                    <div class="setting-label">
                        <span>{t('admin.guestsLan')}</span>
                        <span class="muted small">{t('admin.guestsLanNote')}</span>
                    </div>
                    <Toggle
                        checked={data.guestsLanOnly}
                        disabled={!data.guestsEnabled}
                        onChange={(v) => set({ guestsLanOnly: v })}
                    />
                </div>
            </section>
            <h2>{t('admin.guestLocks')}</h2>
            <LockEditor schema={schema.filter((d) => !d.accountOnly)} path="/admin/guest-locks" />
        </>
    );
}

// ---- status -----------------------------------------------------------------------------------

/** What /api/v1/admin/status reports. */
interface StatusData {
    version:    string;
    uptimeSecs: number;
    playback: {
        plain:       number;
        sabr:        number;
        fallbacks:   number;
        failed:      number;
        bytesServed: { direct: number; sabr: number };
    };
    direct: { resolved: number; failed: number; upstream403: number; refreshes: number };
    sabr:   { resolved: number; failed: number; fetcherRestarts: number };
    poTokens: {
        backend:               string;
        state:                 string;
        generation?:           number;
        ageSecs?:              number;
        expiresInSecs?:        number;
        verdicts?:             string[];
        integrityTokenLength?: number;
        pausedForSecs?:        number;
        creationsLast10Min:    number;
        rejectionsInARow:      number;
        mintersCreated:        number;
        mintersGood:           number;
        mintersBad:            number;
        mintersFailed:         number;
        tokensMinted:          number;
    };
    active: {
        directVideos:       number;
        directBrokenVideos: number;
        sabrVideos:         number;
        sabrFetchers:       number;
        sabrCacheMB:        number;
        liveStreams:        number;
        downloads:          number;
        maxDownloads:       number;
    };
    content:       Record<string, number>;
    subscriptions: Record<string, number>;
    problems:      Array<{ at: string; level: 'warn' | 'error'; scope: string; message: string; details: string }>;
    /** The log file (--log-file), and whether it keeps what was watched; null when there's none. */
    logFile:       { path: string; full: boolean } | null;
}

const REFRESH_MS = 5000;

/**
 * A number of seconds as days, hours and minutes.
 *
 * @param {number} secs The seconds
 *
 * @return {string}
 */
const duration = (secs: number): string => {
    const d = Math.floor(secs / 86400),
        h = Math.floor((secs % 86400) / 3600),
        m = Math.floor((secs % 3600) / 60);

    return d ? t('time.daysHours', { d, h }) : h ? t('time.hoursMinutes', { h, m }) : t('time.minutes', { m });
};

/**
 * A byte count as megabytes or gigabytes.
 *
 * @param {number} bytes The bytes
 *
 * @return {string}
 */
const size = (bytes: number): string =>
    bytes >= 1e9 ? t('size.gb', { n: Math.round(bytes / 1e8) / 10 }) : t('size.mb', { n: Math.round(bytes / 1e6) });

/**
 * A message for a value the server names (a verdict, a minter state), or the value itself if there's none.
 *
 * @param {string} prefix The messages' common start
 * @param {string} value  The value
 *
 * @return {string}
 */
const named = (prefix: string, value: string): string => {
    const key = `${prefix}${value}` as MessageKey;

    return t(key) || value;
};

/**
 * How μTube is doing: playback by source, what's playing now, the PO token minter, and recent problems. Refreshes every
 * 5 seconds while visible.
 *
 * @return {JSX.Element}
 */
function Status(): JSX.Element {
    const { data, error, reload } = useAsync(() => api<StatusData>('/admin/status'), []);

    useEffect(() => {
        const timer = setInterval(() => document.visibilityState === 'visible' && reload(), REFRESH_MS);

        return () => clearInterval(timer);
    }, []);

    if (error && !data) {
        return <ErrorBox error={error} retry={reload} />;
    }

    if (!data) {
        return <Spinner />;
    }

    const { playback: p, poTokens: pot, active: a } = data;

    const served      = p.plain + p.sabr;
    const share       = (n: number) => (served ? fmtNumber(n / served, { style: 'percent' }) : '–');
    const minterClass = pot.state === 'bad' || pot.state === 'failed' ? 'bad' : pot.state === 'good' ? 'good' : '';

    return (
        <div class="status">
            <p class="muted">
                {t('status.intro', { version: data.version, uptime: duration(data.uptimeSecs) })}
                {error && <span> {t('status.refreshFailed', { error: error.message })}</span>}
            </p>

            <section>
                <h2>{t('status.playback')}</h2>
                <dl>
                    <dt>{t('status.videosStarted')}</dt>
                    <dd>
                        {t('status.videosStartedValue', {
                            total:       served,
                            direct:      p.plain,
                            directShare: share(p.plain),
                            sabr:        p.sabr,
                            sabrShare:   share(p.sabr),
                        })}
                    </dd>
                    <dt>{t('status.fallbacks')}</dt>
                    <dd>{t('status.fallbacksValue', { n: p.fallbacks })}</dd>
                    <dt>{t('status.failed')}</dt>
                    <dd class={p.failed ? 'bad' : ''}>{fmtNumber(p.failed)}</dd>
                    <dt>{t('status.dataServed')}</dt>
                    <dd>
                        {t('status.dataServedValue', {
                            direct: size(p.bytesServed.direct),
                            sabr:   size(p.bytesServed.sabr),
                        })}
                    </dd>
                    <dt>{t('status.directLinks')}</dt>
                    <dd>
                        {t('status.directLinksValue', {
                            refused:   data.direct.upstream403,
                            refreshed: data.direct.refreshes,
                        })}
                    </dd>
                    <dt>{t('status.sabrRestarts')}</dt>
                    <dd>{data.sabr.fetcherRestarts}</dd>
                </dl>
            </section>

            <section>
                <h2>{t('status.playingNow')}</h2>
                <dl>
                    <dt>{t('status.direct')}</dt>
                    <dd>
                        {a.directVideos}{' '}
                        {a.directBrokenVideos ? (
                            <span class="bad">{t('status.switchedToSabr', { n: a.directBrokenVideos })}</span>
                        ) : null}
                    </dd>
                    <dt>{t('status.sabr')}</dt>
                    <dd>
                        {t('status.sabrValue', { videos: a.sabrVideos, fetching: a.sabrFetchers, mb: a.sabrCacheMB })}
                    </dd>
                    <dt>{t('status.live')}</dt>
                    <dd>{fmtNumber(a.liveStreams)}</dd>
                    <dt>{t('status.downloads')}</dt>
                    <dd>{t('status.downloadsValue', { n: a.downloads, max: a.maxDownloads })}</dd>
                </dl>
            </section>

            <section>
                <h2>{t('status.poTokens')}</h2>
                <dl>
                    <dt>{t('status.mintedBy')}</dt>
                    <dd>{pot.backend === 'jsdom' ? t('status.backend.jsdom') : t('status.backend.browser')}</dd>
                    <dt>{t('status.minter')}</dt>
                    <dd class={minterClass}>
                        {named('status.minter.', pot.state)}
                        {pot.ageSecs !== undefined && pot.state !== 'none'
                            ? t('status.minterAge', { age: duration(pot.ageSecs) })
                            : ''}
                        {pot.expiresInSecs !== undefined && pot.expiresInSecs > 0 && pot.state !== 'bad'
                            ? t('status.minterExpires', { time: duration(pot.expiresInSecs) })
                            : ''}
                    </dd>
                    {!!pot.verdicts?.length && (
                        <>
                            <dt>{t('status.verdicts')}</dt>
                            <dd>
                                {pot.verdicts
                                    .slice(-10)
                                    .map((v) => named('status.verdict.', v))
                                    .join(', ')}
                            </dd>
                        </>
                    )}
                    {!!pot.integrityTokenLength && (
                        <>
                            <dt>{t('status.integrityToken')}</dt>
                            <dd>
                                {t('status.integrityTokenValue', { n: pot.integrityTokenLength })}{' '}
                                {pot.integrityTokenLength === 92 ? t('status.integrityTokenRejected') : ''}
                            </dd>
                        </>
                    )}
                    {!!pot.pausedForSecs && (
                        <>
                            <dt>{t('status.paused')}</dt>
                            <dd class="bad">
                                {t('status.pausedValue', {
                                    time: duration(pot.pausedForSecs),
                                    n:    pot.rejectionsInARow,
                                })}
                            </dd>
                        </>
                    )}
                    <dt>{t('status.minters')}</dt>
                    <dd>
                        {t('status.mintersValue', {
                            opened: pot.mintersCreated,
                            good:   pot.mintersGood,
                            bad:    pot.mintersBad,
                            failed: pot.mintersFailed,
                            recent: pot.creationsLast10Min,
                        })}
                    </dd>
                    <dt>{t('status.tokens')}</dt>
                    <dd>{t('status.tokensValue', { n: pot.tokensMinted })}</dd>
                </dl>
            </section>

            <section>
                <h2>{t('status.other')}</h2>
                <dl>
                    <dt>{t('nav.subscriptions')}</dt>
                    <dd>
                        {t('status.subscriptionsValue', {
                            channels: t('status.channelCount', { n: data.subscriptions.channels ?? 0 }),
                            failing:  data.subscriptions.failing ?? 0,
                            videos:   data.subscriptions.videos ?? 0,
                        })}
                    </dd>
                    <dt>{t('status.pageCache')}</dt>
                    <dd>{t('status.pageCacheValue', { n: data.content.cached ?? 0 })}</dd>
                </dl>
            </section>

            <section>
                <h2>{t('status.problems')}</h2>
                <p class="muted">
                    {!data.logFile
                        ? t('status.logFileOff')
                        : data.logFile.full
                            ? t('status.logFileFull', { path: data.logFile.path })
                            : t('status.logFile', { path: data.logFile.path })}
                </p>
                {!data.problems.length ? (
                    <p class="muted">{t('status.noProblems')}</p>
                ) : (
                    <ul class="problems">
                        {data.problems.map((x, i) => (
                            <li key={`${x.at}-${i}`} class={x.level}>
                                <time>{fmtDate(new Date(x.at), { dateStyle: 'short', timeStyle: 'medium' })}</time>{' '}
                                <b>{x.level === 'error' ? t('status.error') : t('status.warning')}</b> [{x.scope}]{' '}
                                {x.message}
                                {x.details && <div class="muted">{x.details}</div>}
                            </li>
                        ))}
                    </ul>
                )}
            </section>
        </div>
    );
}

/**
 * Asks whether μTube answers at an address yet. Another port is another origin, whose answer the page may not read;
 * that it answers at all is enough.
 *
 * @param {string} base The address, without a trailing slash
 *
 * @return {Promise<boolean>}
 */
async function answers(base: string): Promise<boolean> {
    try {
        await fetch(`${base}/healthz`, { mode: 'no-cors', cache: 'no-store', signal: AbortSignal.timeout(1500) });

        return true;
    } catch {
        return false;
    }
}

/**
 * Windows desktop mode's server: the port, whether other devices may connect, and starting with Windows. A new port
 * or network setting restarts μTube; the page follows it to its new address.
 *
 * @return {JSX.Element}
 */
function Server(): JSX.Element {
    const { data, error, reload } = useAsync(() => api<ServerState>('/admin/server'), []);
    const [port, setPort]         = useState('');
    const [lan, setLan]           = useState(false);
    const [busy, setBusy]         = useState(false);
    const [failure, setFailure]   = useState<Error | null>(null);
    const [moving, setMoving]     = useState<{ url: string; lost: boolean } | null>(null);

    useEffect(() => {
        if (data) {
            setPort(String(data.port));
            setLan(data.lan);
        }
    }, [data]);

    if (error) {
        return <ErrorBox error={error} retry={reload} />;
    }

    if (!data) {
        return <Spinner />;
    }

    if (moving) {
        return (
            <section class="panel">
                <p>{t(moving.lost ? 'server.restartLost' : 'server.restarting', { url: moving.url })}</p>
                {!moving.lost && <Spinner />}
            </section>
        );
    }

    const portNumber = Number(port);
    const portValid  = Number.isInteger(portNumber) && portNumber >= 1 && portNumber <= 65535;
    const changed    = portNumber !== data.port || lan !== data.lan;
    const here       = `http://localhost:${data.runningPort}/`;

    /** Follows μTube to its new address once it answers there, or says where to find it after 20 seconds. */
    const follow = async (next: ServerState): Promise<void> => {
        const host = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) ? location.hostname : null;
        // Seen from another device, turning network access off leaves nothing to follow.
        const base = host || next.lan ? `http://${host ?? location.hostname}:${next.port}` : null;
        const url  = base ? `${base}/admin?section=server` : `http://localhost:${next.port}/`;

        setMoving({ url, lost: false });
        await new Promise((r) => setTimeout(r, 2000));

        for (let i = 0; base && i < 18; i++) {
            if (await answers(base)) {
                location.href = url;

                return;
            }

            await new Promise((r) => setTimeout(r, 1000));
        }

        setMoving({ url, lost: true });
    };

    /** Saves the port and network setting (restarting μTube), or Start with Windows (at once). */
    const save = async (patch: Record<string, unknown>): Promise<void> => {
        setBusy(true);
        setFailure(null);

        try {
            const next = await api<ServerState>('/admin/server', { method: 'PATCH', body: patch });

            if (next.restarting) {
                await follow(next);
            } else {
                reload();
            }
        } catch (err) {
            setFailure(err as Error);
        } finally {
            setBusy(false);
        }
    };

    return (
        <>
            <p class="muted">{t('server.intro')}</p>
            {data.runningPort !== data.port && (
                <p class="notice">{t('server.portFallback', { port: data.port, running: data.runningPort })}</p>
            )}
            <section class="panel">
                <div class="setting">
                    <div class="setting-label">
                        <span>{t('server.port')}</span>
                        <span class="muted small">{t('server.portNote', { url: here })}</span>
                    </div>
                    <div class="setting-input">
                        <input
                            type="number"
                            min={1}
                            max={65535}
                            size={6}
                            value={port}
                            disabled={busy}
                            onInput={(e) => setPort((e.target as HTMLInputElement).value)}
                        />
                    </div>
                </div>
                <div class="setting">
                    <div class="setting-label">
                        <span>{t('server.lan')}</span>
                        <span class="muted small">{t('server.lanNote')}</span>
                    </div>
                    <Toggle checked={lan} disabled={busy} onChange={setLan} />
                </div>
                {data.runningLan && data.addresses.length > 0 && (
                    <div class="setting">
                        <div class="setting-label">
                            <span>{t('server.otherDevices')}</span>
                            {data.addresses.map((a) => (
                                <span key={a} class="small">{`http://${a}:${data.runningPort}/`}</span>
                            ))}
                        </div>
                    </div>
                )}
                <div class="setting">
                    <span />
                    <button
                        class="primary"
                        disabled={busy || !changed || !portValid}
                        onClick={() => save({ port: portNumber, lan })}
                    >
                        {t('server.save')}
                    </button>
                </div>
            </section>
            {data.autostart !== null && (
                <section class="panel">
                    <div class="setting">
                        <div class="setting-label">
                            <span>{t('server.autostart')}</span>
                            <span class="muted small">{t('server.autostartNote')}</span>
                        </div>
                        <Toggle checked={data.autostart} disabled={busy} onChange={(v) => save({ autostart: v })} />
                    </div>
                </section>
            )}
            {failure && <ErrorBox error={failure} />}
        </>
    );
}
