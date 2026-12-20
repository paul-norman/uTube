// Subscriptions are μTube's own (never a Google account): stored per user, with a feed built from
// each channel's public RSS feed. Channels are shared: one fetch serves every family member who
// follows that channel. A background refresher keeps feeds fresh, gently:
//   - each channel about every 30 minutes (with jitter), at most 2 fetches per 15 seconds;
//   - failing feeds back off (5 min, 10, 20 … up to 6 hours);
//   - when YouTube refuses several in a row (it's blocking this address), all of them wait, longer each time;
//   - big imports are spread out (one new channel every 15 seconds or so), not fetched at once;
//   - channels nobody follows any more are dropped.
// YouTube does learn which channels this server follows (the union of everyone's subscriptions),
// but not who follows them.
import type { Database }        from 'bun:sqlite';
import { logger }               from '../log.ts';
import { ytFetch }              from '../net.ts';
import { StreamError }          from '../streams/types.ts';
import { Cooldown }             from '../util/cooldown.ts';
import { dayRange, localDay }   from '../util/days.ts';
import type { VideoItem }       from '../youtube/normalize.ts';
import { videoThumb }           from '../youtube/normalize.ts';
import type { ImportedChannel } from './formats.ts';
import { parseFeed, type Feed } from './rss.ts';

const log = logger('subscriptions');

const MIN               = 60_000;
const REFRESH_MS        = 30 * MIN;
const TICK_MS           = 15_000;
const PER_TICK          = 2;
/** Channels whose lengths have never been read (as after the upgrade that added them) are read this many a tick. */
const LENGTHS_PER_TICK  = 2;
const IMPORT_SPACING_MS = 15_000;
const MAX_BACKOFF_MS    = 6 * 60 * MIN;
/** Refusals in a row, whatever the channel, before every feed waits; and for how long. */
const REFUSALS_IN_A_ROW = 3;
const REFUSED_PAUSES_MS = [15 * MIN, 30 * MIN, 60 * MIN, 120 * MIN] as const;
const KEEP_PER_CHANNEL  = 50;
const MAX_SUBSCRIPTIONS = 5000;
const FEED_PAGE         = 30;
/** A day's videos: how many a page has, and how many the list of days shows of each. */
const DAY_PAGE          = 100;
const DAY_PREVIEW       = 24;
/** The list of days: a page ends after this many days, or once it has this many videos. */
const DAYS_PER_PAGE     = 7;
const DAYS_PAGE_VIDEOS  = 60;

/** YouTube refused a feed in a way that's about who asks, not about the channel (403, 429 or 503). */
export class FeedRefused extends Error {}

/** A channel someone follows, with what μTube last heard from its feed. */
export interface SubscribedChannel {
    id:           string;
    name:         string;
    subscribedAt: number;
    /** When its feed last came in (ms), or null if not yet. */
    updatedAt:    number | null;
}

/** Which of the feed's videos a viewer is shown. */
export interface FeedFilter {
    /** Whether to include Shorts. */
    shorts:     boolean;
    /** Leave out what was watched to the end. */
    unwatched?: boolean;
    /** Videos kept even so: those just played, so that a list being played doesn't lose its place. */
    keep?:      string[];
}

/** One day of the feed, in the viewer's time zone: its videos, oldest first. */
export interface FeedDay {
    /** YYYY-MM-DD. */
    date:      string;
    /** How many videos it has in all. */
    count:     number;
    /** Where playing it starts: its first video not watched to the end, or its first when all were. */
    playFrom?: string;
    items:     VideoItem[];
}

/** A row of the feed. */
interface FeedRow {
    id:           string;
    title:        string;
    published_at: number;
    views:        number | null;
    short:        number;
    /** Seconds; NULL until the channel's Videos tab has given it. */
    duration:     number | null;
    channel_id:   string;
    channel_name: string;
}

/** Whether the account watched the video to the end. */
const FINISHED = `EXISTS (SELECT 1 FROM watch_history h
             WHERE h.user_id = s.user_id AND h.video_id = v.id AND h.finished = 1)`;

/** The videos a viewer is shown: the parameters are those of {@link shown}. */
const SHOWN = `FROM feed_videos v
         JOIN subscriptions s ON s.channel_id = v.channel_id AND s.user_id = ?
         JOIN channels c ON c.id = v.channel_id
         WHERE (? OR v.short = 0)
           AND (? OR NOT ${FINISHED} OR v.id IN (SELECT value FROM json_each(?)))`;

const COLUMNS = 'v.id, v.title, v.published_at, v.views, v.short, v.duration, v.channel_id, c.name AS channel_name';

/**
 * The parameters of {@link SHOWN}.
 *
 * @param {number}     userId The account's ID
 * @param {FeedFilter} f      What it's shown
 *
 * @return {[number, number, number, string]}
 */
const shown = (userId: number, f: FeedFilter): [number, number, number, string] => [
    userId,
    f.shorts ? 1 : 0,
    f.unwatched ? 0 : 1,
    JSON.stringify(f.keep ?? []),
];

/**
 * A row of the feed as a list item.
 *
 * @param {FeedRow} r The row
 *
 * @return {VideoItem}
 */
const toItem = (r: FeedRow): VideoItem => ({
    type:        'video',
    id:          r.id,
    title:       r.title,
    channel:     { id: r.channel_id, name: r.channel_name || undefined },
    duration:    r.duration ?? undefined,
    views:       r.views != null ? `${compact.format(r.views)} views` : undefined,
    viewCount:   r.views ?? undefined,
    published:   relativeTime(r.published_at),
    publishedAt: new Date(r.published_at).toISOString(),
    thumbnail:   videoThumb(r.id),
    short:       r.short ? true : undefined,
});

/**
 * The cursor that carries on after a row.
 *
 * @param {FeedRow} r The row
 *
 * @return {string}
 */
const cursorAt = (r: FeedRow): string => Buffer.from(`${r.published_at}:${r.id}`).toString('base64url');

/**
 * Reads a cursor.
 *
 * @param {string} cursor The cursor
 *
 * @return {[number, string]}
 *
 * @throws {StreamError} When it isn't one
 */
function readCursor(cursor: string): [number, string] {
    const [time, id] = Buffer.from(cursor, 'base64url').toString().split(':');

    if (!time || !id || !Number.isFinite(Number(time))) {
        throw new StreamError('invalid cursor', 400);
    }

    return [Number(time), id];
}

/**
 * A delay varied by up to 20% either way, so channels don't all come due together.
 *
 * @param {number} ms The delay (ms)
 *
 * @return {number}
 */
const jitter = (ms: number): number => Math.round(ms * (0.8 + Math.random() * 0.4));

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

/**
 * "3 hours ago", like YouTube words it.
 *
 * @param {number} ms               The time (ms since the epoch)
 * @param {number} [now=Date.now()] The time to measure from
 *
 * @return {string}
 */
export function relativeTime(ms: number, now = Date.now()): string {
    const s = Math.max(0, Math.round((now - ms) / 1000));
    const units: Array<[number, string]> = [
        [365 * 86400, 'year'],
        [30 * 86400, 'month'],
        [7 * 86400, 'week'],
        [86400, 'day'],
        [3600, 'hour'],
        [60, 'minute'],
    ];

    for (const [secs, name] of units) {
        const n = Math.floor(s / secs);

        if (n >= 1) {
            return `${n} ${name}${n > 1 ? 's' : ''} ago`;
        }
    }

    return 'just now';
}

/** Fetches the lengths of a channel's latest videos: seconds, by video ID. */
export type LengthsFetcher = (channelId: string) => Promise<Map<string, number>>;

/**
 * Each account's subscriptions, and a shared feed of their videos built from YouTube's public channel RSS feeds. Each
 * followed channel is fetched once for everyone, about every hour, and less often while it keeps failing.
 */
export class SubscriptionService {
    private timer?: ReturnType<typeof setInterval>;
    private ticking = false;
    private refusals = 0;
    private readonly pause = new Cooldown(REFUSED_PAUSES_MS);

    /**
     * Creates the service; call start() to begin fetching feeds.
     *
     * @param {Database}                                    db                           The open, migrated database
     * @param {(channelId: string) => Promise<Feed | null>} [fetchFeed=fetchChannelFeed] Fetches a channel's feed
     *                                                                                   (replaced in tests)
     * @param {LengthsFetcher}                              [fetchLengths]               Fetches the lengths of
     *                                                                                   a channel's latest videos;
     *                                                                                   without it, there are none
     */
    constructor(
        private readonly db: Database,
        private readonly fetchFeed: (channelId: string) => Promise<Feed | null> = fetchChannelFeed,
        private readonly fetchLengths?: LengthsFetcher,
    ) {}

    // ---- the user's list ---------------------------------------------------------------------------

    /**
     * An account's subscriptions, by name.
     *
     * @param {number} userId The account's ID
     *
     * @return {SubscribedChannel[]}
     */
    list(userId: number): SubscribedChannel[] {
        return (
            this.db
                .query(
                    `SELECT c.id, c.name, s.created_at, c.last_ok_at FROM subscriptions s
                        JOIN channels c ON c.id = s.channel_id
           WHERE s.user_id = ? ORDER BY c.name COLLATE NOCASE, c.id`,
                )
                .all(userId) as Array<{ id: string; name: string; created_at: number; last_ok_at: number | null }>
        ).map((r) => ({ id: r.id, name: r.name || r.id, subscribedAt: r.created_at, updatedAt: r.last_ok_at }));
    }

    /**
     * Whether an account follows a channel.
     *
     * @param {number} userId    The account's ID
     * @param {string} channelId The channel's ID
     *
     * @return {boolean}
     */
    isSubscribed(userId: number, channelId: string): boolean {
        return !!this.db
            .query('SELECT 1 FROM subscriptions WHERE user_id = ? AND channel_id = ?')
            .get(userId, channelId);
    }

    /**
     * Subscribe to one channel. A channel nobody here follows yet is fetched now (which also checks it exists); if
     * YouTube doesn't answer, it's followed all the same and fetched later.
     *
     * @param {number} userId    The account's ID
     * @param {string} channelId The channel's ID
     * @param {string} [name]    The channel's name, if the page already knows it
     *
     * @return {Promise<SubscribedChannel>}
     *
     * @throws {StreamError} When the ID is invalid, the account follows too many channels, or YouTube has no such
     *         channel
     */
    async subscribe(userId: number, channelId: string, name?: string): Promise<SubscribedChannel> {
        if (!/^UC[\w-]{22}$/.test(channelId)) {
            throw new StreamError('invalid channel id', 400);
        }

        this.checkLimit(userId, 1);

        const known = this.db.query('SELECT last_ok_at FROM channels WHERE id = ?').get(channelId) as {
            last_ok_at: number | null;
        } | null;

        if (!known?.last_ok_at) {
            const feed = await this.fetchFeed(channelId).catch((error) => {
                log.warn('a new channel could not be fetched; it is tried again later', { channelId, error });

                return undefined;
            });

            if (feed === null) {
                throw new StreamError('YouTube has no such channel', 404, false, 'noChannel');
            }

            this.db.run('INSERT OR IGNORE INTO channels (id, name) VALUES (?, ?)', [
                channelId,
                feed?.channelName || name || '',
            ]);

            if (feed && this.store(channelId, feed)) {
                await this.fillLengths(channelId);
            }
        }

        this.db.run('INSERT OR IGNORE INTO subscriptions (user_id, channel_id, created_at) VALUES (?, ?, ?)', [
            userId,
            channelId,
            Date.now(),
        ]);

        return this.list(userId).find((c) => c.id === channelId)!;
    }

    /**
     * Stops an account following a channel (the channel's videos go when nobody follows it).
     *
     * @param {number} userId    The account's ID
     * @param {string} channelId The channel's ID
     *
     * @return {boolean} Whether the account followed it
     */
    unsubscribe(userId: number, channelId: string): boolean {
        const removed =
            this.db.run('DELETE FROM subscriptions WHERE user_id = ? AND channel_id = ?', [userId, channelId]).changes >
            0;

        this.dropOrphans();

        return removed;
    }

    /**
     * Add many channels at once (an import). Nothing is fetched now: new channels are queued for the refresher, spaced
     * out, so a 500-channel import doesn't hit YouTube 500 times at once.
     *
     * @param {number}            userId   The account's ID
     * @param {ImportedChannel[]} channels The channels from the imported file
     *
     * @return {{ added: number; alreadySubscribed: number }}
     *
     * @throws {StreamError} When the import would take the account over the limit
     */
    importChannels(userId: number, channels: ImportedChannel[]): { added: number; alreadySubscribed: number } {
        const fresh = channels.filter((c) => !this.isSubscribed(userId, c.id));

        this.checkLimit(userId, fresh.length);

        const now = Date.now();
        const queued = (
            this.db.query('SELECT count(*) AS n FROM channels WHERE last_ok_at IS NULL').get() as { n: number }
        ).n;
        let slot = queued;

        this.db.transaction(() => {
            for (const c of fresh) {
                const inserted = this.db.run(
                    'INSERT OR IGNORE INTO channels (id, name, next_fetch_at) VALUES (?, ?, ?)',
                    [c.id, c.name ?? '', now + slot * IMPORT_SPACING_MS],
                ).changes;

                if (inserted) {
                    slot++;
                }

                this.db.run('INSERT OR IGNORE INTO subscriptions (user_id, channel_id, created_at) VALUES (?, ?, ?)', [
                    userId,
                    c.id,
                    now,
                ]);
            }
        })();
        log.info('imported subscriptions', { userId, added: fresh.length, newChannels: slot - queued });

        return { added: fresh.length, alreadySubscribed: channels.length - fresh.length };
    }

    /**
     * Checks an account may follow more channels.
     *
     * @param {number} userId The account's ID
     * @param {number} adding How many it's about to add
     *
     * @return {void}
     *
     * @throws {StreamError} When that would take it over the limit
     */
    private checkLimit(userId: number, adding: number): void {
        const n = (
            this.db.query('SELECT count(*) AS n FROM subscriptions WHERE user_id = ?').get(userId) as { n: number }
        ).n;

        if (n + adding > MAX_SUBSCRIPTIONS) {
            throw new StreamError(
                `at most ${MAX_SUBSCRIPTIONS} subscriptions per account`,
                400,
                false,
                'tooManySubscriptions',
                { max: MAX_SUBSCRIPTIONS },
            );
        }
    }

    // ---- the feed ------------------------------------------------------------------------------------

    /**
     * Newest first. `cursor` comes from the previous page's `next`.
     *
     * @param {number}                           userId The account's ID
     * @param {FeedFilter & { cursor?: string }} opts   What it's shown, and the `next` value from the previous page
     *
     * @return {{ items: VideoItem[]; next?: string }}
     */
    feed(userId: number, opts: FeedFilter & { cursor?: string }): { items: VideoItem[]; next?: string } {
        const [before, beforeId] = opts.cursor ? readCursor(opts.cursor) : [Number.MAX_SAFE_INTEGER, '￿'];
        const rows               = this.db
            .query(
                `SELECT ${COLUMNS} ${SHOWN} AND (v.published_at < ? OR (v.published_at = ? AND v.id < ?))
         ORDER BY v.published_at DESC, v.id DESC LIMIT ?`,
            )
            .all(...shown(userId, opts), before, before, beforeId, FEED_PAGE + 1) as FeedRow[];
        const page = rows.slice(0, FEED_PAGE);

        return { items: page.map(toItem), next: rows.length > FEED_PAGE ? cursorAt(page.at(-1)!) : undefined };
    }

    /**
     * The feed by day, the newest day first: only days with something to show, each with its first videos.
     *
     * @param {number}                           userId The account's ID
     * @param {string}                           tz     The viewer's time zone
     * @param {FeedFilter & { before?: string }} opts   What it's shown, and the `next` value from the previous page
     *                                                  (its last day)
     *
     * @return {{ days: FeedDay[]; next?: string }}
     */
    days(userId: number, tz: string, opts: FeedFilter & { before?: string }): { days: FeedDay[]; next?: string } {
        const days: FeedDay[] = [];
        let until             = opts.before ? dayRange(opts.before, tz)[0] : Number.MAX_SAFE_INTEGER;
        let date              = this.dayBefore(userId, tz, until, opts);
        let videos            = 0;

        while (date && days.length < DAYS_PER_PAGE && videos < DAYS_PAGE_VIDEOS) {
            const range = dayRange(date, tz);
            const day   = this.dayVideos(userId, range, opts, DAY_PREVIEW);

            days.push({ date, count: day.count, playFrom: day.playFrom, items: day.rows.map(toItem) });
            videos += day.rows.length;
            until   = range[0];
            date    = this.dayBefore(userId, tz, until, opts);
        }

        return { days, next: date && days.at(-1)?.date };
    }

    /**
     * One day of the feed, and the nearest days before and after it that have something to show.
     *
     * @param {number}                           userId The account's ID
     * @param {string}                           date   The day (YYYY-MM-DD)
     * @param {string}                           tz     The viewer's time zone
     * @param {FeedFilter & { cursor?: string }} opts   What it's shown, and the `next` value from the previous page
     *
     * @return {FeedDay & { next?: string; older?: string; newer?: string }}
     */
    day(
        userId: number,
        date: string,
        tz: string,
        opts: FeedFilter & { cursor?: string },
    ): FeedDay & { next?: string; older?: string; newer?: string } {
        const range = dayRange(date, tz);
        const day   = this.dayVideos(userId, range, opts, DAY_PAGE + 1, opts.cursor);
        const page  = day.rows.slice(0, DAY_PAGE);
        const after = this.db
            .query(`SELECT min(v.published_at) AS at ${SHOWN} AND v.published_at >= ?`)
            .get(...shown(userId, opts), range[1]) as { at: number | null };

        return {
            date,
            count:    day.count,
            playFrom: day.playFrom,
            items:    page.map(toItem),
            next:     day.rows.length > DAY_PAGE ? cursorAt(page.at(-1)!) : undefined,
            older:    this.dayBefore(userId, tz, range[0], opts),
            newer:    after.at === null ? undefined : localDay(after.at, tz),
        };
    }

    /**
     * The videos published in a time range, oldest first.
     *
     * @param {number}           userId   The account's ID
     * @param {[number, number]} range    From when, and until when (ms)
     * @param {FeedFilter}       filter   What it's shown
     * @param {number}           limit    The most videos to give
     * @param {string}           [cursor] Where to carry on from
     *
     * @return {{ count: number; playFrom?: string; rows: FeedRow[] }}
     */
    private dayVideos(
        userId: number,
        range: [number, number],
        filter: FeedFilter,
        limit: number,
        cursor?: string,
    ): { count: number; playFrom?: string; rows: FeedRow[] } {
        const [after, afterId] = cursor ? readCursor(cursor) : [0, ''];
        const inDay            = `${SHOWN} AND v.published_at >= ? AND v.published_at < ?`;
        const params           = [...shown(userId, filter), ...range] as const;
        const { n }            = this.db.query(`SELECT count(*) AS n ${inDay}`).get(...params) as { n: number };
        const first = this.db
            .query(`SELECT v.id ${inDay} ORDER BY ${FINISHED}, v.published_at, v.id LIMIT 1`)
            .get(...params) as { id: string } | null;
        const rows = this.db
            .query(
                `SELECT ${COLUMNS} ${inDay} AND (v.published_at > ? OR (v.published_at = ? AND v.id > ?))
         ORDER BY v.published_at, v.id LIMIT ?`,
            )
            .all(...params, after, after, afterId, limit) as FeedRow[];

        return { count: n, playFrom: first?.id, rows };
    }

    /**
     * The last day with something to show before a moment.
     *
     * @param {number}     userId The account's ID
     * @param {string}     tz     The viewer's time zone
     * @param {number}     until  The moment (ms)
     * @param {FeedFilter} filter What it's shown
     *
     * @return {string | undefined}
     */
    private dayBefore(userId: number, tz: string, until: number, filter: FeedFilter): string | undefined {
        const { at } = this.db
            .query(`SELECT max(v.published_at) AS at ${SHOWN} AND v.published_at < ?`)
            .get(...shown(userId, filter), until) as { at: number | null };

        return at === null ? undefined : localDay(at, tz);
    }

    // ---- refreshing ------------------------------------------------------------------------------------

    /**
     * Starts fetching feeds in the background.
     *
     * @return {void}
     */
    start(): void {
        this.timer ??= setInterval(() => {
            this.tick().catch((error) => log.error('refreshing the channel feeds failed', { error }));
        }, TICK_MS);
        this.timer.unref?.();
    }

    /**
     * Stops fetching feeds.
     *
     * @return {void}
     */
    stop(): void {
        clearInterval(this.timer);
        this.timer = undefined;
    }

    /**
     * Fetch the channels that are due (only those someone follows). Exposed for tests.
     *
     * @return {Promise<void>}
     */
    async tick(): Promise<void> {
        if (this.ticking || this.pause.paused) {
            return;
        }

        this.ticking = true;

        try {
            const due = this.db
                .query(
                    `SELECT c.id, c.failures FROM channels c
           WHERE c.next_fetch_at <= ? AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.channel_id = c.id)
           ORDER BY c.next_fetch_at LIMIT ?`,
                )
                .all(Date.now(), PER_TICK) as Array<{ id: string; failures: number }>;

            for (const c of due) {
                await this.refresh(c.id, c.failures);

                if (this.pause.paused) {
                    break;
                }
            }

            await this.backfillLengths();
        } finally {
            this.ticking = false;
        }
    }

    /**
     * Fetches one channel's feed and stores its videos, or records the failure and backs off.
     *
     * @param {string} channelId The channel's ID
     * @param {number} failures  How many fetches in a row have failed so far
     *
     * @return {Promise<void>}
     */
    private async refresh(channelId: string, failures: number): Promise<void> {
        let feed: Feed | null = null;
        let error: unknown;

        try {
            feed = await this.fetchFeed(channelId);
        } catch (err) {
            error = err;
        }

        const refused = error instanceof FeedRefused;

        if (refused) {
            this.refusals++;

            // After a pause, the first refusal starts the next one.
            if (this.refusals >= REFUSALS_IN_A_ROW) {
                const ms = this.pause.refused();

                log.warn('YouTube keeps refusing channel feeds; all of them wait', { minutes: ms / MIN, error });
            }
        } else if (feed) {
            this.refusals = 0;
            this.pause.worked();
        }

        if (feed) {
            if (this.store(channelId, feed)) {
                await this.fillLengths(channelId);
            }

            return;
        }

        // A refusal says nothing against the channel: it's due again as usual once YouTube answers.
        const backoff = Math.min(5 * MIN * 2 ** failures, refused ? REFRESH_MS : MAX_BACKOFF_MS);

        this.db.run('UPDATE channels SET failures = failures + 1, next_fetch_at = ? WHERE id = ?', [
            Date.now() + jitter(backoff),
            channelId,
        ]);

        if (failures === 0 || failures % 5 === 4) {
            log.warn('channel feed failed', { channelId, failures: failures + 1, error: error ?? 'not found' });
        }
    }

    /**
     * Stores a feed's channel name and videos, and schedules the next fetch.
     *
     * @param {string} channelId The channel's ID
     * @param {Feed}   feed      The parsed feed
     *
     * @return {boolean} Whether the lengths are wanted: a new video (not a Short) turned up, or they've never been read
     */
    private store(channelId: string, feed: Feed): boolean {
        const now = Date.now();

        return this.db.transaction(() => {
            const { changes } = this.db.run(
                `UPDATE channels
                    SET name = CASE WHEN ? != '' THEN ? ELSE name END, last_ok_at = ?, failures = 0, next_fetch_at = ?
                    WHERE id = ?`,
                [feed.channelName, feed.channelName, now, now + jitter(REFRESH_MS), channelId],
            );

            // The last follower left while the feed was being fetched, and the channel went too.
            if (!changes) {
                return false;
            }

            const rows  = this.db.query('SELECT id FROM feed_videos WHERE channel_id = ?').all(channelId);
            const known = new Set((rows as Array<{ id: string }>).map((r) => r.id));
            const { lengths_at: lengthsAt } = this.db
                .query('SELECT lengths_at FROM channels WHERE id = ?')
                .get(channelId) as { lengths_at: number | null };

            for (const v of feed.videos) {
                this.db.run(
                    `INSERT INTO feed_videos (id, channel_id, title, published_at, views, short)
                        VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE
           SET title = excluded.title, views = coalesce(excluded.views, views), short = excluded.short`,
                    [v.id, channelId, v.title, v.publishedAt, v.views ?? null, v.short ? 1 : 0],
                );
            }

            this.db.run(
                `DELETE FROM feed_videos WHERE channel_id = ? AND id NOT IN
           (SELECT id FROM feed_videos WHERE channel_id = ? ORDER BY published_at DESC LIMIT ?)`,
                [channelId, channelId, KEEP_PER_CHANNEL],
            );

            return !lengthsAt || feed.videos.some((v) => !v.short && !known.has(v.id));
        })();
    }

    /**
     * Reads the lengths for a few channels that have never had them (after the upgrade that added them, every channel),
     * rather than wait up to half an hour for their next feed check.
     *
     * @return {Promise<void>}
     */
    private async backfillLengths(): Promise<void> {
        if (!this.fetchLengths) {
            return;
        }

        const waiting = this.db
            .query(
                `SELECT c.id FROM channels c
           WHERE c.lengths_at IS NULL AND c.last_ok_at IS NOT NULL
             AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.channel_id = c.id)
           ORDER BY c.id LIMIT ?`,
            )
            .all(LENGTHS_PER_TICK) as Array<{ id: string }>;

        for (const c of waiting) {
            await this.fillLengths(c.id);
        }
    }

    /**
     * Fills in the lengths of a channel's videos from its Videos tab. If that fails the feed is still up to date, only
     * without them, and the channel's next feed check tries again.
     *
     * @param {string} channelId The channel's ID
     *
     * @return {Promise<void>}
     */
    private async fillLengths(channelId: string): Promise<void> {
        if (!this.fetchLengths) {
            return;
        }

        let lengths: Map<string, number>;

        try {
            lengths = await this.fetchLengths(channelId);
        } catch (error) {
            log.info("could not read the lengths of a channel's videos", { channelId, error });
            // Tried: the backfill leaves it, and its next feed check tries again.
            this.db.run('UPDATE channels SET lengths_at = 0 WHERE id = ?', [channelId]);

            return;
        }

        this.db.transaction(() => {
            for (const [id, seconds] of lengths) {
                this.db.run('UPDATE feed_videos SET duration = ? WHERE id = ? AND channel_id = ?', [
                    seconds,
                    id,
                    channelId,
                ]);
            }

            this.db.run('UPDATE channels SET lengths_at = ? WHERE id = ?', [Date.now(), channelId]);
        })();
    }

    /**
     * Channels nobody follows: forget them and their videos.
     *
     * @return {void}
     */
    dropOrphans(): void {
        this.db.run(
            'DELETE FROM channels WHERE NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.channel_id = channels.id)',
        );
    }

    /**
     * How many channels are followed and failing, and how many videos are stored, for the status page.
     *
     * @return {Record<string, number>}
     */
    status(): Record<string, number> {
        const q = (sql: string) => (this.db.query(sql).get() as { n: number }).n;

        return {
            channels:             q('SELECT count(*) AS n FROM channels'),
            waitingForFirstFetch: q('SELECT count(*) AS n FROM channels WHERE last_ok_at IS NULL'),
            failing:              q('SELECT count(*) AS n FROM channels WHERE failures > 0'),
            videos:               q('SELECT count(*) AS n FROM feed_videos'),
        };
    }
}

/**
 * A channel's RSS feed, or null if YouTube says there is no such channel.
 *
 * @param {string} channelId The channel's ID
 *
 * @return {Promise<Feed | null>}
 *
 * @throws {FeedRefused} When YouTube refuses to answer this server
 * @throws {Error} When YouTube answers with anything else but the feed or a 404
 */
export async function fetchChannelFeed(channelId: string): Promise<Feed | null> {
    const res = await ytFetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`, {
        signal: AbortSignal.timeout(15_000),
    });

    if (res.status === 404) {
        return null;
    }

    if ([403, 429, 503].includes(res.status)) {
        throw new FeedRefused(`feed answered ${res.status}`);
    }

    if (!res.ok) {
        throw new Error(`feed answered ${res.status}`);
    }

    return parseFeed(await res.text());
}
