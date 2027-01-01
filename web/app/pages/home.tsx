import type { JSX, RefObject }                                   from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useLocation }                                           from 'preact-iso';
import { api, q, type Item, type Page }                          from '../api.ts';
import { fmtNumber, t, type MessageKey }                         from '../i18n.ts';
import { Svg }                                                   from '../layout.tsx';
import { placeAt, type Place }                                   from '../places.ts';
import { isUser, me, narrowScreen, setting }                     from '../state.ts';
import { Card, CatMark, ErrorBox, ItemList, Spinner }            from '../ui.tsx';
import { useAsync }                                              from '../util.ts';

/**
 * Home: the subscription feed when there is one; otherwise just an invitation to search.
 *
 * @return {JSX.Element}
 */
export function Home(): JSX.Element {
    const feed    = isUser.value && setting('show.subscriptions');
    const carryOn = isUser.value && setting('show.continue') && setting('privacy.resume');
    const { data } = useAsync(
        async (): Promise<Page> =>
            // Not worth an error page: the subscriptions are still there.
            carryOn ? api<Page>('/history/continue').catch(() => ({ items: [] })) : { items: [] },
        [carryOn],
    );

    if (!data) {
        return <Spinner />;
    }

    const started = data.items.length > 0;

    return (
        <>
            {started && <ContinueWatching items={data.items} />}
            {feed && <SubscriptionFeed title={started ? undefined : null} />}
            {!feed && !started && (
                <div class="empty-home">
                    <h1>
                        <CatMark />μTube
                    </h1>
                    <p class="muted">{t('home.hint')}</p>
                </div>
            )}
        </>
    );
}

/** How many videos to continue show at first, on a wide screen and a narrow one. */
const CONTINUE_WIDE   = 4;
const CONTINUE_NARROW = 2;

/**
 * The videos the viewer stopped part way through: the last few, and the rest on request.
 *
 * @param {{ items: Item[] }} props The videos
 *
 * @return {JSX.Element | null}
 */
function ContinueWatching({ items }: { items: Item[] }): JSX.Element | null {
    const [all, setAll]         = useState(false);
    const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
    const left                  = items.filter((it) => !removed.has(it.id));
    const few                   = narrowScreen.value ? CONTINUE_NARROW : CONTINUE_WIDE;

    if (!left.length) {
        return null;
    }

    const gone = (id: string) => setRemoved((ids) => new Set([...ids, id]));
    // Gone at once, and back if that failed.
    const remove = (id: string) => {
        gone(id);
        api(`/history/${id}?what=resume`, { method: 'DELETE' }).catch(() =>
            setRemoved((ids) => new Set([...ids].filter((x) => x !== id))),
        );
    };

    return (
        <section class="page continue">
            <div class="page-head">
                <h1 class="page-title">{t('home.continue')}</h1>
                {left.length > few && (
                    <button class="pill" onClick={() => setAll(!all)}>
                        {t(all ? 'home.continueLess' : 'common.showMore')}
                    </button>
                )}
            </div>
            <div class="items grid">
                {left.slice(0, all ? undefined : few).map((it) => (
                    <Card
                        key={it.id}
                        it={it}
                        // Marked as watched or not: either way there's nothing to continue.
                        onWatched={() => gone(it.id)}
                        remove={() => remove(it.id)}
                    />
                ))}
            </div>
        </section>
    );
}

/** The heading of the subscriptions feed, and what to do when one of its videos is marked as watched or not. */
interface SubscriptionFeedProps {
    /** The heading, or null for none. */
    title?: string | null;

    /** Called once a video has been marked as watched, or as not watched. */
    onWatched?: () => void;
}

/**
 * The newest videos from the viewer's subscriptions.
 *
 * @param {SubscriptionFeedProps} props The heading
 *
 * @return {JSX.Element}
 */
export function SubscriptionFeed({ title = t('nav.subscriptions'), onWatched }: SubscriptionFeedProps): JSX.Element {
    const watched                          = setting('show.watched');
    const { data, error, loading, reload } = useAsync(() => api<Page>('/feed'), [watched]);
    const [removed, setRemoved]            = useState<ReadonlySet<string>>(new Set());

    useEffect(() => setRemoved(new Set()), [data]);

    const marked = (id: string, done: boolean) => {
        if (done && !watched) {
            setRemoved((ids) => new Set([...ids, id]));
        }

        onWatched?.();
    };

    // Drawn afresh, from its first page, once the list with or without the watched videos is there.
    const list = useRef({ data, n: 0 });

    if (data && list.current.data !== data) {
        list.current = { data, n: list.current.n + 1 };
    }

    if (error) {
        return <ErrorBox error={error} retry={reload} />;
    }

    if (loading && !data) {
        return <Spinner />;
    }

    return (
        <div class="page">
            {title && <h1 class="page-title">{title}</h1>}
            <ItemList
                key={list.current.n}
                first={data!}
                more={(n) => `/feed?next=${q(n)}`}
                removed={removed}
                onWatched={(it, done) => marked(it.id, done)}
                empty={t('feed.empty')}
            />
        </div>
    );
}

/** What a search can look for; their labels are search.type.<type>. */
const TYPES = ['all', 'video', 'channel', 'playlist'] as const;

/** YouTube's search filters, by group, as on youtube.com; their labels are search.filter.<group>.<value>. */
const FILTERS = [
    { key: 'date', options: ['today', 'week', 'month', 'year'] },
    { key: 'duration', options: ['under_three_mins', 'three_to_twenty_mins', 'over_twenty_mins'] },
    { key: 'features', options: ['live', '4k', 'hd', 'subtitles', 'creative_commons', '360', 'vr180', 'hdr'] },
    { key: 'sort', options: ['popularity'] },
] as const;

type FilterKey = (typeof FILTERS)[number]['key'];

/**
 * Whether a row that scrolls sideways has more beyond its far end (the right, or the left in a right-to-left language),
 * for the fade there: checked as it scrolls and as its size changes.
 *
 * @param {RefObject<HTMLDivElement | null>} ref The row
 *
 * @return {boolean}
 */
function useMoreAtEnd(ref: RefObject<HTMLDivElement | null>): boolean {
    const [more, setMore] = useState(false);

    useEffect(() => {
        const el = ref.current;

        if (!el) {
            return;
        }

        // scrollLeft runs negative in a right-to-left row.
        const check    = () => setMore(Math.abs(el.scrollLeft) + el.clientWidth < el.scrollWidth - 1);
        const observer = new ResizeObserver(check);

        observer.observe(el);
        el.addEventListener('scroll', check, { passive: true });

        return () => {
            observer.disconnect();
            el.removeEventListener('scroll', check);
        };
    }, []);

    return more;
}

/**
 * The place in the list at the current address. Going back (or forward) to it shows what was loaded then, scrolled to
 * where the viewer was.
 *
 * @return {Place}
 */
function usePlace(): Place {
    const { url, wasPush } = useLocation();
    // The address as the browser has it: the router's may be written differently the first time.
    const here             = () => location.pathname + location.search;
    const place = useMemo(() => {
        // How videos play changes nothing in a list, and is often changed while watching.
        const settings = Object.entries(me.value?.settings.values ?? {}).filter(([k]) => !k.startsWith('playback.'));

        return placeAt(here(), !wasPush, JSON.stringify([me.value?.user?.id, settings]));
    }, [url]);

    useLayoutEffect(() => {
        const at = here();

        if (!wasPush) {
            window.scrollTo(0, place.y);
        }

        // Leaving the page moves it too, but by then the address is the next one's.
        const note = () => {
            if (here() === at) {
                place.y = window.scrollY;
            }
        };

        window.addEventListener('scroll', note, { passive: true });

        return () => window.removeEventListener('scroll', note);
    }, [place]);

    return place;
}

/**
 * The search results page, with YouTube's filters.
 *
 * @return {JSX.Element}
 */
export function Results(): JSX.Element {
    const { query } = useLocation();
    const place     = usePlace();
    const text      = query.search_query ?? '';
    const type      = query.type ?? 'all';
    const filters: Record<FilterKey, string> = {
        date:     query.date ?? '',
        duration: query.duration ?? '',
        sort:     query.sort ?? '',
        features: query.features ?? '',
    };
    const chips             = useRef<HTMLDivElement>(null);
    const moreAtEnd         = useMoreAtEnd(chips);
    const active            = Object.values(filters).filter(Boolean).length;
    const [panel, setPanel] = useState(active > 0);
    const filterQs = Object.entries(filters)
        .filter(([, v]) => v)
        .map(([k, v]) => `&${k}=${q(v)}`)
        .join('');
    const { error, reload } = useAsync(async () => {
        if (!place.pages.length) {
            place.pages = [text ? await api<Page>(`/search?q=${q(text)}&type=${type}${filterQs}`) : { items: [] }];
        }
    }, [place]);
    const first = place.pages[0];

    document.title = text ? `${text} - μTube` : 'μTube';

    /** The results page with one filter changed (features toggle one by one; the rest pick one or none). */
    const href = (ty: string, change?: [FilterKey, string]) => {
        const f = { ...filters };

        if (change) {
            const [k, v] = change;

            if (k === 'features') {
                const set = new Set(f.features.split(',').filter(Boolean));

                set.has(v) ? set.delete(v) : set.add(v);
                f.features = [...set].join(',');
            } else {
                f[k] = f[k] === v ? '' : v;
            }
        }

        const rest = Object.entries(f)
            .filter(([, v]) => v)
            .map(([k, v]) => `&${k}=${q(v)}`)
            .join('');

        return `/results?search_query=${q(text)}${ty === 'all' ? '' : `&type=${ty}`}${rest}`;
    };
    const isOn = (k: FilterKey, v: string) =>
        k === 'features' ? filters.features.split(',').includes(v) : filters[k] === v;

    return (
        <div class="page">
            {/* The types scroll sideways on a narrow screen; the filters button stays at the end of the row. */}
            <div class="chips-row">
                <div class={`chips ${moreAtEnd ? 'more' : ''}`} ref={chips}>
                    {TYPES.map((ty) => (
                        <a key={ty} class={`chip ${ty === type ? 'on' : ''}`} href={href(ty)}>
                            {t(`search.type.${ty}`)}
                        </a>
                    ))}
                </div>
                <button
                    class={`chip filters-toggle ${panel ? 'on' : ''}`}
                    onClick={() => setPanel(!panel)}
                    aria-expanded={panel}
                    aria-label={active ? t('search.filtersActive', { n: active }) : t('search.filters')}
                    title={t('search.filters')}
                >
                    <Svg d="filter" size={20} />
                    {active > 0 && fmtNumber(active)}
                </button>
            </div>
            {panel && (
                <div class="search-filters">
                    {FILTERS.map((g) => (
                        <div key={g.key} class="filter-group">
                            <h3>{t(`search.filter.${g.key}`)}</h3>
                            {(g.options as readonly string[])
                                .filter((v) => v !== 'live' || setting('show.live'))
                                .map((v) => (
                                    <a key={v} href={href(type, [g.key, v])} class={isOn(g.key, v) ? 'on' : ''}>
                                        {t(`search.filter.${g.key}.${v}` as MessageKey)}
                                        {isOn(g.key, v) && ' ✕'}
                                    </a>
                                ))}
                        </div>
                    ))}
                    {active > 0 && (
                        <a
                            class="clear-filters"
                            href={`/results?search_query=${q(text)}${type === 'all' ? '' : `&type=${type}`}`}
                        >
                            {t('search.clearAll')}
                        </a>
                    )}
                </div>
            )}
            {first ? (
                <ItemList
                    key={`${text}|${type}|${filterQs}`}
                    first={first}
                    place={place}
                    layout="row"
                    more={(n) => `/search?next=${q(n)}`}
                    empty={t('search.noResults')}
                />
            ) : error ? (
                <ErrorBox error={error} retry={reload} />
            ) : (
                <Spinner />
            )}
        </div>
    );
}
