import type { JSX }                                  from 'preact';
import { useState }                                  from 'preact/hooks';
import { api, q, type Page, type VideoItem }         from '../api.ts';
import { fmtDate, t }                                from '../i18n.ts';
import { me, rememberSetting, setting }              from '../state.ts';
import { ErrorBox, ItemList, keepsWatched, Spinner } from '../ui.tsx';
import { useAsync }                                  from '../util.ts';
import { DayFeed, PlayToday }                        from './days.tsx';
import { SubscriptionFeed }                          from './home.tsx';

/**
 * The subscriptions feed: the newest videos from the channels the viewer follows, in one list or by day.
 *
 * @return {JSX.Element}
 */
export function SubscriptionsPage(): JSX.Element {
    const shown    = setting('show.watched');
    const canHide  = keepsWatched() && !me.value?.settings.locked.includes('show.watched');
    const onToggle = () => void rememberSetting('show.watched', !shown).catch(() => {});
    const byDay    = setting('show.byDay');
    const onDays   = () => void rememberSetting('show.byDay', !byDay).catch(() => {});

    // Goes up when a video is marked as watched or not: where playing today starts may have changed.
    const [version, setVersion] = useState(0);
    const onWatched             = () => setVersion((n) => n + 1);

    return (
        <div class="page">
            <div class="page-head feed-head">
                <h1 class="page-title">{t('nav.subscriptions')}</h1>
                <PlayToday version={version} />
                {!me.value?.settings.locked.includes('show.byDay') && (
                    <button class="pill" onClick={onDays}>
                        {t(byDay ? 'feed.newestFirst' : 'feed.byDay')}
                    </button>
                )}
                {canHide && (
                    <button class="pill" onClick={onToggle}>
                        {t(shown ? 'feed.hideWatched' : 'feed.showWatched')}
                    </button>
                )}
                <a class="pill" href="/feed/channels">
                    {t('subs.manage')}
                </a>
            </div>
            {byDay ? (
                <DayFeed onWatched={onWatched} />
            ) : (
                <SubscriptionFeed title={null} onWatched={onWatched} />
            )}
        </div>
    );
}

/** A channel the viewer follows. */
interface Sub {
    id:         string;
    name:       string;
    updatedAt?: number;
}

/**
 * The channels the viewer follows: unsubscribe, import and export.
 *
 * @return {JSX.Element}
 */
export function ChannelsPage(): JSX.Element {
    const { data, error, reload } = useAsync(() => api<Sub[]>('/subscriptions'), []);
    const [status, setStatus]     = useState('');

    if (error) {
        return <ErrorBox error={error} retry={reload} />;
    }

    if (!data) {
        return <Spinner />;
    }

    const onFile = async (e: Event) => {
        const f = (e.target as HTMLInputElement).files?.[0];

        if (!f) {
            return;
        }

        setStatus(t('subs.importing'));

        try {
            const r = await api<{ format: string; found: number; added: number; alreadySubscribed: number }>(
                '/subscriptions/import',
                { method: 'POST', body: { data: await f.text() } },
            );

            setStatus(
                t('subs.imported', { found: r.found, format: r.format, added: r.added, already: r.alreadySubscribed }),
            );
            reload();
        } catch (x) {
            setStatus((x as Error).message);
        }
    };
    const unsubscribe = async (id: string) => {
        await api(`/subscriptions/${id}`, { method: 'DELETE' });
        reload();
    };

    return (
        <div class="page">
            <h1 class="page-title">{t('subs.channels', { n: data.length })}</h1>
            <div class="panel">
                <label class="file">
                    {t('subs.importLabel')}
                    <input type="file" accept=".csv,.json,.db,.opml,.xml,.txt" onChange={onFile} />
                </label>
                {status && <p class="muted">{status}</p>}
                <p>
                    {t('subs.export')} <a href="/api/v1/subscriptions/export?format=opml">OPML</a> ·{' '}
                    <a href="/api/v1/subscriptions/export?format=newpipe">NewPipe</a> ·{' '}
                    <a href="/api/v1/subscriptions/export?format=csv">CSV (Takeout)</a>
                </p>
            </div>
            <ul class="rows">
                {data.map((c) => (
                    <li key={c.id}>
                        <a href={`/channel/${c.id}`}>{c.name}</a>
                        {!c.updatedAt && <span class="muted small"> {t('subs.waiting')}</span>}
                        <button class="link" onClick={() => unsubscribe(c.id)}>
                            {t('subs.unsubscribe')}
                        </button>
                    </li>
                ))}
            </ul>
        </div>
    );
}

/** A video in the History, with when it was watched and how much of it. */
type HistoryItem = VideoItem & { watchedAt: number; progress?: number };

/**
 * The viewer's History: remove videos one by one, or clear it.
 *
 * @return {JSX.Element}
 */
export function HistoryPage(): JSX.Element {
    const { data, error, reload } = useAsync(() => api<Page<HistoryItem>>('/history'), []);
    const [removed, setRemoved]   = useState<Set<string>>(new Set());
    const [cleared, setCleared]   = useState(0);

    if (error) {
        return <ErrorBox error={error} retry={reload} />;
    }

    if (!data) {
        return <Spinner />;
    }

    const clear = async () => {
        if (!confirm(t('history.clearConfirm'))) {
            return;
        }

        await api('/history?what=history', { method: 'DELETE' });
        setCleared(cleared + 1);
    };
    const hide = (id: string) => setRemoved((ids) => new Set([...ids, id]));
    const remove = async (id: string) => {
        await api(`/history/${id}`, { method: 'DELETE' });
        hide(id);
    };
    const first: Page = cleared ? { items: [] } : data;

    return (
        <div class="page">
            <div class="page-head">
                <h1 class="page-title">{t('nav.history')}</h1>
                {first.items.length > 0 && (
                    <button class="pill" onClick={clear}>
                        {t('history.clearAll')}
                    </button>
                )}
            </div>
            <ItemList
                key={cleared}
                first={first}
                layout="compact"
                more={(n) => `/history?next=${q(n)}`}
                empty={t('history.empty')}
                extra={(it) => (
                    <div class="muted small">
                        {t('history.watched', { when: fmtDate((it as HistoryItem).watchedAt) })}
                    </div>
                )}
                remove={(it) => remove(it.id)}
                removed={removed}
                // Marked as not watched: it has left the History.
                onWatched={(it, watched) => !watched && hide(it.id)}
            />
        </div>
    );
}
