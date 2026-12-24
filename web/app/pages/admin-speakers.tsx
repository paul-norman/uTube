// Administration → Speakers: finding speakers, the address they reach μTube at, trying one out, and who may use which.
import type { JSX }            from 'preact';
import { useEffect, useState } from 'preact/hooks';

import type { AdminSpeaker, SpeakerGroup, TestResult } from '../../../src/speakers/service.ts';

import type { Grouped } from '../../../src/speakers/sessions.ts';

import { api, type User }    from '../api.ts';
import { t }                 from '../i18n.ts';
import { ErrorBox, Spinner } from '../ui.tsx';
import { useAsync }          from '../util.ts';

/** What the section shows, as the API gives it. */
interface SpeakersState {
    /** The address speakers reach μTube at ('' when none is set). */
    url:         string;
    /** Addresses that may be it. */
    suggestions: string[];
    speakers:    AdminSpeaker[];
    groups:      SpeakerGroup[];
}

/** How a speaker's test stands: under way, or its result. */
type Test = 'testing' | TestResult | 'heard' | 'notHeard';

/** What to do about each result of a test that didn't end in a sound. */
const HELP = {
    unreachable: 'speakers.unreachable',
    notFetched:  'speakers.notFetched',
    refused:     'speakers.refused',
    notHeard:    'speakers.heardHelp',
} as const;

/** How often the speakers are asked how they're grouped, as that may change in the Sonos app (ms). */
const GROUPED_MS = 10_000;

/** A private IPv4 address: one that speakers could reach this page's μTube at too. */
const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)[\d.]+$/;

/**
 * The address to offer while none is set: this page's own when it's one on the local network, or else what the server
 * suggests.
 *
 * @param {string[]} suggestions The server's suggestions
 *
 * @return {string}
 */
const guess = (suggestions: string[]): string =>
    PRIVATE.test(location.hostname) ? location.origin : (suggestions[0] ?? '');

/**
 * The Speakers section.
 *
 * @return {JSX.Element}
 */
export function Speakers(): JSX.Element {
    const { data, error, reload } = useAsync(
        () => Promise.all([api<SpeakersState>('/admin/speakers'), api<User[]>('/admin/users')]),
        [],
    );
    const { data: grouped, loading: asking, reload: askGrouped } = useAsync(
        () => api<Grouped[]>('/admin/speakers/grouped'),
        [],
    );
    const [url, setUrl]         = useState('');
    const [address, setAddress] = useState('');
    const [busy, setBusy]       = useState(false);
    const [found, setFound]     = useState<number | null>(null);
    const [failure, setFailure] = useState<Error | null>(null);
    const state                 = data?.[0];

    useEffect(() => {
        if (state) {
            setUrl(state.url || guess(state.suggestions));
        }
    }, [state?.url, state?.suggestions[0]]);

    useEffect(() => {
        if (asking) {
            return undefined;
        }

        const timer = setInterval(() => !document.hidden && askGrouped(), GROUPED_MS);

        return () => clearInterval(timer);
    }, [asking]);

    if (error && !data) {
        return <ErrorBox error={error} retry={reload} />;
    }

    if (!data || !state) {
        return <Spinner />;
    }

    const act = async (fn: () => Promise<unknown>): Promise<void> => {
        setBusy(true);
        setFailure(null);

        try {
            await fn();
            reload();
            askGrouped();
        } catch (err) {
            setFailure(err as Error);
        } finally {
            setBusy(false);
        }
    };
    const find = (at?: string) =>
        act(async () => {
            setFound(null);
            setFound(
                (await api<{ found: number }>('/admin/speakers/find', { method: 'POST', body: { address: at } })).found,
            );
            setAddress('');
        });

    return (
        <>
            <p class="muted">{t('speakers.intro')}</p>
            <section class="panel">
                <h2>{t('speakers.url')}</h2>
                <p class="muted small">{t('speakers.urlNote')}</p>
                <form
                    class="inline-form"
                    onSubmit={(e) => {
                        e.preventDefault();
                        void act(() => api('/admin/speakers', { method: 'PATCH', body: { url } }));
                    }}
                >
                    <input
                        type="url"
                        size={32}
                        value={url}
                        placeholder="http://192.168.1.10:8095"
                        aria-label={t('speakers.url')}
                        onInput={(e) => setUrl((e.target as HTMLInputElement).value)}
                    />
                    <button class="primary" disabled={busy || url === state.url}>
                        {t('speakers.save')}
                    </button>
                </form>
            </section>
            <section class="panel">
                <h2>{t('speakers.find')}</h2>
                <form
                    class="inline-form"
                    onSubmit={(e) => {
                        e.preventDefault();
                        void find(address);
                    }}
                >
                    <button type="button" class="primary" disabled={busy} onClick={() => find()}>
                        {t('speakers.find')}
                    </button>
                    <input
                        value={address}
                        inputMode="decimal"
                        placeholder={t('speakers.address')}
                        aria-label={t('speakers.address')}
                        required
                        onInput={(e) => setAddress((e.target as HTMLInputElement).value)}
                    />
                    <button disabled={busy}>{t('speakers.add')}</button>
                </form>
                <p class="small" role="status">
                    {busy
                        ? t('speakers.finding')
                        : found
                            ? t('speakers.found', { n: found })
                            : found === 0
                                ? t('speakers.none')
                                : ''}
                </p>
            </section>
            {failure && <ErrorBox error={failure} />}
            {!state.speakers.length ? (
                <p class="muted">{t('speakers.empty')}</p>
            ) : (
                <ul class="rows">
                    {state.speakers.map((s) => (
                        <SpeakerRow
                            key={s.id}
                            speaker={s}
                            grouped={grouped?.find((g) => g.id === s.id)}
                            askGrouped={askGrouped}
                            url={state.url}
                            users={data[1].filter((u) => u.role !== 'admin')}
                            reload={reload}
                        />
                    ))}
                </ul>
            )}
            {state.speakers.length > 1 && <Groups speakers={state.speakers} groups={state.groups} reload={reload} />}
        </>
    );
}

/** The speakers and the saved groups. */
interface GroupsProps {
    speakers: AdminSpeaker[];
    groups:   SpeakerGroup[];
    /** Loads the list afresh. */
    reload:   () => void;
}

/**
 * The saved groups, and making a new one.
 *
 * @param {GroupsProps} props The speakers and the groups
 *
 * @return {JSX.Element}
 */
function Groups({ speakers, groups, reload }: GroupsProps): JSX.Element {
    const [failure, setFailure] = useState<Error | null>(null);
    const nameOf                = (id: number) => speakers.find((s) => s.id === id)?.name ?? '';

    const act = async (fn: () => Promise<unknown>): Promise<void> => {
        setFailure(null);

        try {
            await fn();
            reload();
        } catch (err) {
            setFailure(err as Error);
        }
    };
    const create = (e: Event) => {
        e.preventDefault();

        const form = e.target as HTMLFormElement;
        const f    = new FormData(form);

        void act(async () => {
            await api('/admin/speaker-groups', {
                method: 'POST',
                body:   { name: f.get('name'), speakers: f.getAll('speaker').map(Number) },
            });
            form.reset();
        });
    };

    return (
        <section class="panel">
            <h2>{t('speakers.groups')}</h2>
            <p class="muted small">{t('speakers.groupsNote')}</p>
            <ul class="rows">
                {groups.map((g) => (
                    <li key={g.id}>
                        <span>
                            <strong>{g.name}</strong>{' '}
                            <span class="muted small">{g.speakers.map(nameOf).join(', ')}</span>
                        </span>
                        <button onClick={() => act(() => api(`/admin/speaker-groups/${g.id}`, { method: 'DELETE' }))}>
                            {t('common.remove')}
                        </button>
                    </li>
                ))}
            </ul>
            <form onSubmit={create}>
                <fieldset class="speaker-users">
                    <legend>{t('speakers.groupNew')}</legend>
                    {speakers.map((s) => (
                        <label key={s.id}>
                            <input type="checkbox" name="speaker" value={s.id} /> {s.name}{' '}
                            <span class="muted small">{s.model}</span>
                        </label>
                    ))}
                </fieldset>
                <div class="inline-form">
                    <input
                        name="name"
                        maxLength={60}
                        placeholder={t('speakers.groupName')}
                        aria-label={t('speakers.groupName')}
                        required
                    />
                    <button>{t('speakers.save')}</button>
                </div>
            </form>
            {failure && <ErrorBox error={failure} />}
        </section>
    );
}

/** A speaker's row. */
interface SpeakerRowProps {
    speaker:    AdminSpeaker;
    /** The group it's in now, if any. */
    grouped?:   Grouped | undefined;
    /** Asks the speakers afresh how they're grouped. */
    askGrouped: () => void;
    /** The address speakers reach μTube at. */
    url:        string;
    /** The accounts that need permission: everyone but the admins. */
    users:      User[];
    /** Loads the list afresh. */
    reload:     () => void;
}

/**
 * One speaker: its name, model and address, the group it's in, its test, and (opened) its name in μTube and who may
 * use it.
 *
 * @param {SpeakerRowProps} props The speaker and the accounts
 *
 * @return {JSX.Element}
 */
function SpeakerRow({ speaker: s, grouped, askGrouped, url, users, reload }: SpeakerRowProps): JSX.Element {
    const [open, setOpen]       = useState(false);
    const [test, setTest]       = useState<Test | null>(null);
    const [failure, setFailure] = useState<Error | null>(null);
    const [parting, setParting] = useState(false);
    const allowed               = users.filter((u) => s.users.includes(u.id)).map((u) => u.displayName);
    const help                  = test && test in HELP ? HELP[test as keyof typeof HELP] : null;

    const act = async (fn: () => Promise<unknown>): Promise<void> => {
        setFailure(null);

        try {
            await fn();
        } catch (err) {
            setTest(null);
            setFailure(err as Error);
            askGrouped(); // it may be what's in the way
        }
    };
    const change = (patch: { label?: string; users?: number[] }) =>
        act(async () => {
            await api(`/admin/speakers/${s.id}`, { method: 'PATCH', body: patch });
            reload();
        });
    const ungroup = async ({ quiet }: Grouped): Promise<void> => {
        const text = { name: s.name, speakers: quiet.join(', ') };

        if (quiet.length && !confirm(t('speakers.ungroupConfirm', text))) {
            return;
        }

        setParting(true);
        await act(async () => {
            await api(`/admin/speakers/${s.id}/ungroup`, { method: 'POST' });
            askGrouped();
        });
        setParting(false);
    };
    const tryOut = () =>
        act(async () => {
            setTest('testing');
            setTest((await api<{ result: TestResult }>(`/admin/speakers/${s.id}/test`, { method: 'POST' })).result);
        });

    return (
        <li class="user-row">
            <div class="user-main">
                <span>
                    <strong>{s.name}</strong>{' '}
                    <span class="muted small">
                        {[s.label && s.ownName, s.model, s.address].filter(Boolean).join(' · ')}
                    </span>
                    <br />
                    <span class="muted small">
                        {t('speakers.users')}: {allowed.join(', ') || t('speakers.onlyAdmins')}
                    </span>
                    {grouped && (
                        <>
                            <br />
                            <span class="small">{t('speakers.grouped', { speakers: grouped.with.join(', ') })}</span>
                        </>
                    )}
                </span>
                {grouped && (
                    <button disabled={parting || test === 'testing'} onClick={() => ungroup(grouped)}>
                        {t('speakers.ungroupOne')}
                    </button>
                )}
                <button disabled={parting || test === 'testing'} onClick={tryOut}>
                    {t(test === 'testing' ? 'speakers.testing' : 'speakers.test')}
                </button>
                <button aria-expanded={open} onClick={() => setOpen(!open)}>
                    {open ? t('admin.close') : t('speakers.manage')}
                </button>
            </div>
            {test === 'played' && (
                <p class="notice" role="status">
                    {t('speakers.played', { name: s.name })}{' '}
                    <button onClick={() => setTest('heard')}>{t('speakers.heard')}</button>{' '}
                    <button onClick={() => setTest('notHeard')}>{t('speakers.notHeard')}</button>
                </p>
            )}
            {help && (
                <p class="notice" role="status">
                    {t(help, { name: s.name, url })}
                </p>
            )}
            {failure && <ErrorBox error={failure} />}
            {open && (
                <div class="user-detail">
                    <form
                        class="inline-form"
                        onSubmit={(e) => {
                            e.preventDefault();
                            void change({
                                label: String(new FormData(e.target as HTMLFormElement).get('label') ?? ''),
                            });
                        }}
                    >
                        <input
                            name="label"
                            maxLength={60}
                            defaultValue={s.label}
                            placeholder={s.ownName}
                            aria-label={t('speakers.name')}
                        />
                        <button>{t('speakers.save')}</button>
                        <button
                            type="button"
                            class="danger"
                            onClick={() =>
                                confirm(t('speakers.removeConfirm', { name: s.name })) &&
                                act(async () => {
                                    await api(`/admin/speakers/${s.id}`, { method: 'DELETE' });
                                    reload();
                                })
                            }
                        >
                            {t('speakers.remove')}
                        </button>
                    </form>
                    <fieldset class="speaker-users">
                        <legend>{t('speakers.users')}</legend>
                        <p class="muted small">
                            {t('speakers.usersNote')} {!users.length && t('speakers.noUsers')}
                        </p>
                        {users.map((u) => (
                            <label key={u.id}>
                                <input
                                    type="checkbox"
                                    checked={s.users.includes(u.id)}
                                    onChange={(e) =>
                                        change({
                                            users: (e.target as HTMLInputElement).checked
                                                ? [...s.users, u.id]
                                                : s.users.filter((id) => id !== u.id),
                                        })
                                    }
                                />{' '}
                                {u.displayName} <span class="muted">{t(`role.${u.role}`)}</span>
                            </label>
                        ))}
                    </fieldset>
                </div>
            )}
        </li>
    );
}
