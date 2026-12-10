import type { JSX }                             from 'preact';
import { useState }                             from 'preact/hooks';
import { useLocation }                          from 'preact-iso';
import { api, q, type Page }                    from '../api.ts';
import { fmtNumber, t, type MessageKey }        from '../i18n.ts';
import { Svg }                                  from '../layout.tsx';
import { isUser, setting }                      from '../state.ts';
import { CatMark, ErrorBox, ItemList, Spinner } from '../ui.tsx';
import { useAsync }                             from '../util.ts';

/**
 * Home: the subscription feed when there is one; otherwise just an invitation to search.
 *
 * @return {JSX.Element}
 */
export function Home(): JSX.Element {
    const feed = isUser.value && setting('show.subscriptions');

    if (feed) {
        return <SubscriptionFeed title={null} />;
    }

    return (
        <div class="empty-home">
            <h1>
                <CatMark />μTube
            </h1>
            <p class="muted">{t('home.hint')}</p>
        </div>
    );
}

/**
 * The newest videos from the viewer's subscriptions.
 *
 * @param {{ title?: string | null }} props The heading, or null for none
 *
 * @return {JSX.Element}
 */
export function SubscriptionFeed({ title = t('nav.subscriptions') }: { title?: string | null }): JSX.Element {
    const { data, error, loading, reload } = useAsync(() => api<Page>('/feed'), []);

    if (error) {
        return <ErrorBox error={error} retry={reload} />;
    }

    if (loading && !data) {
        return <Spinner />;
    }

    return (
        <>
            {title && <h1 class="page-title">{title}</h1>}
            <ItemList
                first={data!}
                more={(n) => `/feed?next=${q(n)}`}
                empty={t('feed.empty')}
            />
        </>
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
 * The search results page, with YouTube's filters.
 *
 * @return {JSX.Element}
 */
export function Results(): JSX.Element {
    const { query } = useLocation();
    const text      = query.search_query ?? '';
    const type      = query.type ?? 'all';
    const filters: Record<FilterKey, string> = {
        date:     query.date ?? '',
        duration: query.duration ?? '',
        sort:     query.sort ?? '',
        features: query.features ?? '',
    };
    const active            = Object.values(filters).filter(Boolean).length;
    const [panel, setPanel] = useState(active > 0);
    const filterQs = Object.entries(filters)
        .filter(([, v]) => v)
        .map(([k, v]) => `&${k}=${q(v)}`)
        .join('');
    const { data, error, loading, reload } = useAsync(
        () => (text ? api<Page>(`/search?q=${q(text)}&type=${type}${filterQs}`) : Promise.resolve({ items: [] })),
        [text, type, filterQs],
    );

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
        <div class="results">
            <div class="chips">
                {TYPES.map((ty) => (
                    <a key={ty} class={`chip ${ty === type ? 'on' : ''}`} href={href(ty)}>
                        {t(`search.type.${ty}`)}
                    </a>
                ))}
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
            {error ? (
                <ErrorBox error={error} retry={reload} />
            ) : loading ? (
                <Spinner />
            ) : (
                <ItemList
                    key={`${text}|${type}|${filterQs}`}
                    first={data!}
                    layout="row"
                    more={(n) => `/search?next=${q(n)}`}
                    empty={t('search.noResults')}
                />
            )}
        </div>
    );
}
