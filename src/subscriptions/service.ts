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
import type { VideoItem }       from '../youtube/normalize.ts';
import { videoThumb }           from '../youtube/normalize.ts';
import type { ImportedChannel } from './formats.ts';
import { parseFeed, type Feed } from './rss.ts';

const log = logger('subscriptions');

const MIN               = 60_000;
const REFRESH_MS        = 30 * MIN;
const TICK_MS           = 15_000;
const PER_TICK          = 2;
const IMPORT_SPACING_MS = 15_000;
const MAX_BACKOFF_MS    = 6 * 60 * MIN;
/** Refusals in a row, whatever the channel, before every feed waits; and for how long. */
const REFUSALS_IN_A_ROW = 3;
const REFUSED_PAUSES_MS = [15 * MIN, 30 * MIN, 60 * MIN, 120 * MIN] as const;
const KEEP_PER_CHANNEL  = 50;
const MAX_SUBSCRIPTIONS = 5000;
const FEED_PAGE         = 30;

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
     */
    constructor(
        private readonly db: Database,
        private readonly fetchFeed: (channelId: string) => Promise<Feed | null> = fetchChannelFeed,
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

            if (feed) {
                this.store(channelId, feed);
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
     * @param {number}                               userId The account's ID
     * @param {{ cursor?: string; shorts: boolean }} opts   `cursor`: the `next` value from the previous page; `shorts`:
     *                                                      whether to include Shorts
     *
     * @return {{ items: VideoItem[]; next?: string }}
     */
    feed(
        userId: number,
        opts: { cursor?: string; shorts: boolean; unwatched?: boolean },
    ): { items: VideoItem[]; next?: string } {
        let before   = Number.MAX_SAFE_INTEGER;
        let beforeId = '￿';

        if (opts.cursor) {
            const [t, id] = Buffer.from(opts.cursor, 'base64url').toString().split(':');

            if (!t || !id || !Number.isFinite(Number(t))) {
                throw new StreamError('invalid cursor', 400);
            }

            before = Number(t);
            beforeId = id;
        }

        const rows = this.db
            .query(
                `SELECT v.id, v.title, v.published_at, v.views, v.short, v.channel_id, c.name AS channel_name
         FROM feed_videos v
         JOIN subscriptions s ON s.channel_id = v.channel_id AND s.user_id = ?
         JOIN channels c ON c.id = v.channel_id
         WHERE (v.published_at < ? OR (v.published_at = ? AND v.id < ?)) AND (? OR v.short = 0)
           AND (? OR NOT EXISTS (SELECT 1 FROM watch_history h
             WHERE h.user_id = s.user_id AND h.video_id = v.id AND h.finished = 1))
         ORDER BY v.published_at DESC, v.id DESC LIMIT ?`,
            )
            .all(
                userId,
                before,
                before,
                beforeId,
                opts.shorts ? 1 : 0,
                opts.unwatched ? 0 : 1,
                FEED_PAGE + 1,
            ) as Array<{
            id:           string;
            title:        string;
            published_at: number;
            views:        number | null;
            short:        number;
            channel_id:   string;
            channel_name: string;
        }>;
        const page = rows.slice(0, FEED_PAGE);
        const items: VideoItem[] = page.map((r) => ({
            type:        'video',
            id:          r.id,
            title:       r.title,
            channel:     { id: r.channel_id, name: r.channel_name || undefined },
            views:       r.views != null ? `${compact.format(r.views)} views` : undefined,
            viewCount:   r.views ?? undefined,
            published:   relativeTime(r.published_at),
            publishedAt: new Date(r.published_at).toISOString(),
            thumbnail:   videoThumb(r.id),
            short:       r.short ? true : undefined,
        }));
        const last = page.at(-1);
        const next =
            rows.length > FEED_PAGE && last
                ? Buffer.from(`${last.published_at}:${last.id}`).toString('base64url')
                : undefined;

        return { items, next };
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
            this.store(channelId, feed);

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
     * @return {void}
     */
    private store(channelId: string, feed: Feed): void {
        const now = Date.now();

        this.db.transaction(() => {
            const { changes } = this.db.run(
                `UPDATE channels
                    SET name = CASE WHEN ? != '' THEN ? ELSE name END, last_ok_at = ?, failures = 0, next_fetch_at = ?
                    WHERE id = ?`,
                [feed.channelName, feed.channelName, now, now + jitter(REFRESH_MS), channelId],
            );

            // The last follower left while the feed was being fetched, and the channel went too.
            if (!changes) {
                return;
            }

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
