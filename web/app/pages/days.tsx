// The subscriptions by day: each day's videos, oldest first, under its name, and a page for each day.
import type { JSX }            from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { api, type Page }      from '../api.ts';

import { dateKey, dayList, dayPath, daysPath, type Day } from '../days.ts';

import { fmtDay, t }                   from '../i18n.ts';
import { setting }                     from '../state.ts';
import { ErrorBox, ItemList, Spinner } from '../ui.tsx';
import { useAsync, watchHref }         from '../util.ts';

/** What plays a day, and what to call it. */
interface PlayDayProps {
    /** The day. */
    day: Pick<Day, 'date' | 'playFrom'>;

    /** The button's text. */
    label: string;
}

/**
 * The button that plays a day, from its first video not watched yet. Nothing when the day is empty.
 *
 * @param {PlayDayProps} props The day and the button's text
 *
 * @return {JSX.Element | null}
 */
function PlayDay({ day, label }: PlayDayProps): JSX.Element | null {
    return day.playFrom ? (
        <a class="pill" href={watchHref(day.playFrom, { id: dayList(day.date) })}>
            {label}
        </a>
    ) : null;
}

/**
 * The button that plays today's videos, if there are any.
 *
 * @param {{ version: number }} props A number that changes when videos have been marked as watched or not
 *
 * @return {JSX.Element | null}
 */
export function PlayToday({ version }: { version: number }): JSX.Element | null {
    const { data } = useAsync(() => api<Day>(dayPath(dateKey())), [version, setting('show.watched')]);

    return data ? <PlayDay day={data} label={t('feed.playToday')} /> : null;
}

/** A day in the list of days, and what to do when one of its videos is marked as watched or not. */
interface DaySectionProps {
    /** The day, with its first videos. */
    day: Day;

    /** Called once a video has been marked as watched, or as not watched. */
    onWatched: () => void;
}

/**
 * One day in the list of days: its name, how many videos it has, and the first of them.
 *
 * @param {DaySectionProps} props The day
 *
 * @return {JSX.Element | null}
 */
function DaySection({ day: first, onWatched }: DaySectionProps): JSX.Element | null {
    const [day, setDay]         = useState(first);
    const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
    const href                  = `/playlist?list=${dayList(day.date)}`;
    const marked = (id: string, watched: boolean) => {
        if (watched && !setting('show.watched')) {
            setRemoved((ids) => new Set([...ids, id]));
        }

        onWatched();
        // The count, and where playing it starts.
        api<Day>(dayPath(day.date)).then(setDay, () => {});
    };

    if (!day.count) {
        return null;
    }

    return (
        <section class="feed-day">
            <div class="page-head">
                <h2>
                    <a href={href}>{fmtDay(day.date)}</a>
                </h2>
                <span class="muted small">{t('library.videoCount', { n: day.count })}</span>
                <PlayDay day={day} label={t('playlist.playAll')} />
            </div>
            <ItemList first={first} removed={removed} onWatched={(it, watched) => marked(it.id, watched)} />
            {first.count > first.items.length && (
                <div class="more">
                    <a class="pill" href={href}>
                        {t('common.showMore')}
                    </a>
                </div>
            )}
        </section>
    );
}

/** A page of the list of days. */
interface DaysPage {
    days:  Day[];
    next?: string;
}

/**
 * The subscriptions, grouped by the day each video came out: the newest day first.
 *
 * @param {{ onWatched: () => void }} props Called once a video has been marked as watched, or as not watched
 *
 * @return {JSX.Element}
 */
export function DayFeed({ onWatched }: { onWatched: () => void }): JSX.Element {
    const watched                          = setting('show.watched');
    const { data, error, loading, reload } = useAsync(() => api<DaysPage>(daysPath()), [watched]);
    const [more, setMore]                  = useState<DaysPage[]>([]);
    const [fetching, setFetching]          = useState(false);
    const [moreError, setMoreError]        = useState<Error>();

    useEffect(() => {
        setMore([]);
        setMoreError(undefined);
    }, [data]);

    if (error) {
        return <ErrorBox error={error} retry={reload} />;
    }

    if (loading || !data) {
        return <Spinner />;
    }

    const pages = [data, ...more];
    const next  = pages.at(-1)!.next;
    const loadMore = async () => {
        setFetching(true);
        setMoreError(undefined);

        try {
            const page = await api<DaysPage>(daysPath(next));

            setMore((ps) => [...ps, page]);
        } catch (e) {
            setMoreError(e as Error);
        } finally {
            setFetching(false);
        }
    };

    return (
        <div class="page">
            {!data.days.length && <p class="muted">{t('feed.empty')}</p>}
            {pages.flatMap((p) => p.days).map((d) => (
                <DaySection key={d.date} day={d} onWatched={onWatched} />
            ))}
            {moreError && <ErrorBox error={moreError} retry={loadMore} />}
            {next && !moreError && (
                <div class="more">
                    {fetching ? <Spinner /> : <button onClick={loadMore}>{t('common.showMore')}</button>}
                </div>
            )}
        </div>
    );
}

/**
 * One day's videos, played as a playlist, with the days before and after it.
 *
 * @param {{ date: string }} props The date (YYYY-MM-DD)
 *
 * @return {JSX.Element}
 */
export function DayPage({ date }: { date: string }): JSX.Element {
    const { data, error, reload } = useAsync(() => api<Day>(dayPath(date)), [date]);
    const [first, setFirst]       = useState<Page>();
    const [removed, setRemoved]   = useState<ReadonlySet<string>>(new Set());

    // The list stays as first loaded: later loads are for the count, and where playing it starts.
    useEffect(() => setFirst((f) => f ?? data), [data]);

    if (error) {
        return <ErrorBox error={error} retry={reload} />;
    }

    if (!data || !first) {
        return <Spinner />;
    }

    document.title = `${fmtDay(date)} - μTube`;

    const onWatched = (id: string, watched: boolean) => {
        if (watched && !setting('show.watched')) {
            setRemoved((ids) => new Set([...ids, id]));
        }

        reload();
    };

    return (
        <div class="page playlist-page">
            <div class="playlist-head">
                <h1>{fmtDay(date)}</h1>
                <div class="muted">
                    <a href="/feed/subscriptions">{t('nav.subscriptions')}</a>
                    {' • '}
                    {t('library.videoCount', { n: data.count })}
                </div>
                <div class="playlist-actions">
                    <PlayDay day={data} label={t('playlist.playAll')} />
                    {data.older && (
                        <a class="pill" href={`/playlist?list=${dayList(data.older)}`}>
                            ‹ {fmtDay(data.older)}
                        </a>
                    )}
                    {data.newer && (
                        <a class="pill" href={`/playlist?list=${dayList(data.newer)}`}>
                            {fmtDay(data.newer)} ›
                        </a>
                    )}
                </div>
            </div>
            <ItemList
                first={first}
                more={(n) => dayPath(date, n)}
                removed={removed}
                layout="compact"
                list={dayList(date)}
                onWatched={(it, watched) => onWatched(it.id, watched)}
                empty={t('feed.emptyDay')}
            />
        </div>
    );
}
