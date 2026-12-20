// YouTube content: search, video details, channels, playlists. Fetched only on request (never
// prefetched), cached briefly and shared between users, with at most a few calls to YouTube at once.
//
// The content filter decides where each request goes:
//   off         the plain visitor session
//   restricted  a session with YouTube Restricted Mode on
//   kids        the YouTube Kids client: its catalogue only
import { Parser, type Innertube }    from 'youtubei.js';
import { logger }                    from '../log.ts';
import type { StreamService }        from '../streams/service.ts';
import { BlockedError, StreamError } from '../streams/types.ts';
import { Limiter }                   from '../util/limiter.ts';
import { SingleFlight }              from '../util/singleflight.ts';
import { TtlCache }                  from '../util/ttl-cache.ts';

import {
    avatarOf,
    collectItems,
    proxyImage,
    text,
    type ChannelRef,
    type Item,
    type VideoItem,
} from './normalize.ts';

import type { YouTubeLocale, YouTubeSessions } from './sessions.ts';

const log = logger('content');

/** The content filter a viewer has: none, YouTube's Restricted Mode, or YouTube Kids. */
export type ContentFilter = 'off' | 'restricted' | 'kids';

/** Who a request is for: their content filter, and the language and region to ask YouTube in. */
export interface Audience {
    filter: ContentFilter;
    locale: YouTubeLocale;
}

/**
 * An audience as part of a cache key: results differ by filter, language and region.
 *
 * @param {Audience} aud The audience
 *
 * @return {string}
 */
const audienceKey = (aud: Audience): string => `${aud.filter}:${aud.locale.hl}:${aud.locale.gl}`;

/** What a search looks for. */
export type SearchType = 'all' | 'video' | 'channel' | 'playlist';

/** YouTube's own search filters (the Filters panel on youtube.com). */
export const SEARCH_FILTERS = {
    date:     ['today', 'week', 'month', 'year'],
    duration: ['under_three_mins', 'three_to_twenty_mins', 'over_twenty_mins'],
    sort:     ['popularity'],
    features: ['live', '4k', 'hd', 'subtitles', 'creative_commons', '360', 'vr180', 'hdr'],
} as const;

/** The YouTube search filters chosen for one search. */
export interface SearchFilters {
    date?:     (typeof SEARCH_FILTERS.date)[number];
    duration?: (typeof SEARCH_FILTERS.duration)[number];
    sort?:     (typeof SEARCH_FILTERS.sort)[number];
    features?: Array<(typeof SEARCH_FILTERS.features)[number]>;
}

/** The channel tabs μTube can show. */
export type ChannelTab = 'videos' | 'shorts' | 'live' | 'playlists';

/** One page of a list, with a token for the next page. */
export interface Page<T = Item> {
    items: T[];
    /** Pass back as ?next= for more; absent at the end. Valid for 30 minutes. */
    next?: string;
}

/** A comment, or a reply to one. */
export interface Comment {
    id:          string;
    text:        string;
    author:      ChannelRef;
    published?:  string;
    /** As YouTube words it ("1.2K"). */
    likes?:      string;
    replyCount?: number;
    /** Pass to /comments/replies?next= to load the replies. */
    replies?:    string;
    pinned?:     boolean;
    /** Written by the video's own channel. */
    byOwner?:    boolean;
}

/** How comments are ordered: YouTube's top comments, or newest first. */
export type CommentSort = 'top' | 'new';

/** A chapter of a video: its title and start time (seconds). */
export interface Chapter {
    title: string;
    start: number;
}

/** Everything the watch page shows about a video, apart from its streams. */
export interface VideoDetails {
    id:           string;
    title:        string;
    description?: string;
    channel:      ChannelRef & { subscribers?: string };
    /** Seconds. */
    duration?:    number;
    views?:       number;
    likes?:       number;
    /** As YouTube words it, e.g. "Oct 5, 2025". */
    published?:   string;
    live:         boolean;
    upcoming:     boolean;
    /** When an upcoming live stream is due to start (ms epoch). */
    startsAt?:    number;
    thumbnail:    string;
    /** The picture's width divided by its height (16:9 is 1.78), from YouTube's formats; missing when unknown. */
    aspect?:      number;
    chapters?:    Chapter[];
    previews?:    Previews;
    related?:     Item[];
    /** Whether μTube can play it; `reason` says why not. */
    playable:     boolean;
    reason?:      string;
    /** The reason's error code, when it's μTube's own (for the web app's translations). */
    reasonCode?:  string;
}

/**
 * The seek bar's preview pictures: small frames of the video at equal intervals, in sheets of `columns` by `rows`, left
 * to right and top to bottom.
 */
export interface Previews {
    /** A sheet's address, with `$M` for its number (from 0). */
    sheet:    string;
    /** One picture's size (pixels). */
    width:    number;
    height:   number;
    /** How many pictures there are in all. */
    count:    number;
    columns:  number;
    rows:     number;
    /** Seconds from one picture to the next. */
    interval: number;
}

/** A channel's header: name, handle, description, pictures and which tabs it has. */
export interface ChannelDetails {
    id:           string;
    name:         string;
    handle?:      string;
    description?: string;
    avatar?:      string;
    subscribers?: string;
    tabs:         ChannelTab[];
    /** Its videos can be searched. */
    search?:      boolean;
}

/** A playlist's header: title, description, owner and size. */
export interface PlaylistDetails {
    id:           string;
    title:        string;
    description?: string;
    channel?:     ChannelRef;
    videoCount?:  string;
}

/** Which optional parts of a video's details to fetch (each costs a watch-page request). */
export interface VideoExtras {
    published?:      boolean;
    likes?:          boolean;
    related?:        boolean;
    chapters?:       boolean;
    channelDetails?: boolean;
}

/** Biome-ignore lint: youtubei.js objects are loosely typed here. */
type Any = any;

const MIN = 60_000;
const TTL = {
    search:      10 * MIN,
    next:        15 * MIN,
    channel:     30 * MIN,
    playlist:    30 * MIN,
    gate:        6 * 60 * MIN,
    handle:      24 * 60 * MIN,
    suggestions: 60 * MIN,
};

/** Where YouTube's preview pictures are. */
const YTIMG = 'https://i.ytimg.com';

/** The wait between a playlist's pages when all of it is fetched (ms). */
const PAGE_WAIT = 300;

/** How to fetch the next page of a list, and the audience it was fetched for (as audienceKey gives it). */
interface Continuation {
    audience: string;
    more:     () => Promise<Page<unknown>>;
}

/** What YouTube says of a video that's gone for good, rather than of trouble reaching it. */
const GONE = /video is (unavailable|private|not available)|\bremoved\b|\bterminated\b/i;

/**
 * Search, videos, channels, playlists and comments from YouTube, through the content filter the viewer has. Results are
 * cached briefly, calls to YouTube are limited to four at once, and identical requests in flight are shared.
 */
export class ContentService {
    private readonly limiter = new Limiter(4);
    private readonly cache = new TtlCache<string, unknown>(10 * MIN, 2000);
    private readonly flight = new SingleFlight<string, unknown>();
    private readonly continuations = new TtlCache<string, Continuation>(30 * MIN, 5000);

    /**
     * Creates the service.
     *
     * @param {YouTubeSessions} sessions The YouTube sessions (plain and restricted)
     * @param {StreamService}   streams  The stream service, whose player responses also give video details
     */
    constructor(
        private readonly sessions: YouTubeSessions,
        private readonly streams: StreamService,
    ) {}

    // ---- search ------------------------------------------------------------------------------

    /**
     * Searches YouTube (or YouTube Kids, with the Kids filter).
     *
     * @param {string}        query  What to search for
     * @param {SearchType}    type   Whether to look for videos, channels, playlists or everything
     * @param {Audience}      aud    The viewer's content filter, language and region
     * @param {SearchFilters} [f={}] YouTube's search filters
     *
     * @return {Promise<Page>} The first page of results
     */
    search(query: string, type: SearchType, aud: Audience, f: SearchFilters = {}): Promise<Page> {
        const q = query.trim().slice(0, 200);

        if (!q) {
            throw new StreamError('empty search', 400, false, 'emptySearch');
        }

        const features = [...new Set(f.features ?? [])].sort();
        const key      = [f.date ?? '', f.duration ?? '', f.sort ?? '', features.join('+')].join(':');

        return this.cached(`search:${audienceKey(aud)}:${type}:${key}:${q.toLowerCase()}`, TTL.search, async () => {
            if (aud.filter === 'kids') {
                const yt     = await this.sessions.plain(aud.locale);
                const r: Any = await this.yt(() => yt.kids.search(q));

                return { items: collectItems(r.contents ?? r) };
            }

            const yt = await this.session(aud);
            const r: Any = await this.yt(() =>
                yt.search(q, {
                    ...(type === 'all' ? {} : { type }),
                    ...(f.date ? { upload_date: f.date } : {}),
                    ...(f.duration ? { duration: f.duration } : {}),
                    ...(f.sort ? { prioritize: f.sort } : {}),
                    ...(features.length ? { features } : {}),
                }),
            );

            return this.page(aud, r, (x) => collectItems(x.results ?? x.contents));
        });
    }

    /**
     * YouTube's search suggestions for what's been typed so far (at most 10).
     *
     * @param {string}   query What's been typed
     * @param {Audience} aud   The viewer's content filter, language and region
     *
     * @return {Promise<string[]>}
     */
    suggestions(query: string, aud: Audience): Promise<string[]> {
        const q = query.trim().slice(0, 100);

        if (!q || aud.filter === 'kids') {
            return Promise.resolve([]);
        }

        return this.cached(`suggest:${audienceKey(aud)}:${q.toLowerCase()}`, TTL.suggestions, async () => {
            const yt = await this.session(aud);

            return (await this.yt(() => yt.getSearchSuggestions(q))).slice(0, 10);
        });
    }

    /**
     * More results for a `next` token from an earlier page.
     *
     * @template T The type of the list's items
     * @param {string}   token The `next` token from the previous page
     * @param {Audience} aud   The viewer's content filter, language and region (must be what the list was fetched for)
     *
     * @return {Promise<Page<T>>}
     *
     * @throws {StreamError} When the token has expired or belongs to another filter or language
     */
    async more<T = Item>(token: string, aud: Audience): Promise<Page<T>> {
        const c = this.continuations.get(token);

        if (!c || c.audience !== audienceKey(aud)) {
            throw new StreamError('that page has expired; start again', 410, false, 'pageExpired');
        }

        return this.cached(`more:${token}`, TTL.search, c.more) as Promise<Page<T>>;
    }

    // ---- comments ----------------------------------------------------------------------------

    /**
     * Comments on a video. Not with a content filter: YouTube hides comments in Restricted Mode and Kids.
     *
     * @param {string}      videoId The video's ID
     * @param {CommentSort} sort    Top comments or newest first
     * @param {Audience}    aud     The viewer's content filter, language and region
     *
     * @return {Promise<Page<Comment> & { count?: string }>}
     *
     * @throws {StreamError} When the viewer has a content filter (comments aren't filtered, so they're not shown)
     */
    comments(videoId: string, sort: CommentSort, aud: Audience): Promise<Page<Comment> & { count?: string }> {
        if (aud.filter !== 'off') {
            throw new StreamError('Comments are not available with a content filter.', 403, true, 'commentsFiltered');
        }

        return this.cached(`comments:${audienceKey(aud)}:${videoId}:${sort}`, TTL.search, async () => {
            const yt = await this.sessions.plain(aud.locale);
            let r: Any;

            try {
                r = await this.yt(() => yt.getComments(videoId, sort === 'new' ? 'NEWEST_FIRST' : 'TOP_COMMENTS'));
            } catch (err) {
                if (/disabled|turned off|not found|404/i.test(String((err as Error)?.message))) {
                    return { items: [] };
                }

                throw err;
            }

            return {
                ...this.page(aud, r, (x) => this.toComments(x.contents, aud)),
                count: text(r.header?.count) ?? text(r.header?.comments_count),
            };
        });
    }

    /**
     * Turns YouTube's comment threads into comments, each with a token for its replies.
     *
     * @param {Any}      threads Youtubei.js comment threads
     * @param {Audience} aud     The viewer's content filter, language and region (for the replies' tokens)
     *
     * @return {Comment[]}
     */
    private toComments(threads: Any, aud: Audience): Comment[] {
        const out: Comment[] = [];

        for (const t of Array.from((threads ?? []) as Any[])) {
            const c: Any = t?.comment ?? t;

            if (!c?.comment_id) {
                continue;
            }

            const replyCount = Number(String(c.reply_count ?? '0').replace(/\D/g, '')) || 0;
            const item: Comment = {
                id:   c.comment_id,
                text: text(c.content) ?? '',
                author: {
                    id:     c.author?.id ?? '',
                    name:   text(c.author?.name),
                    avatar: proxyImage(c.author?.avatar_thumbnail_url) ?? avatarOf(c.author?.thumbnails),
                },
                published:  text(c.published_time),
                likes:      c.like_count && c.like_count !== '0' ? String(c.like_count) : undefined,
                replyCount: replyCount || undefined,
                pinned:     c.is_pinned || undefined,
                byOwner:    c.author_is_channel_owner || undefined,
            };

            if (replyCount && t?.has_replies && typeof t.getReplies === 'function') {
                item.replies = this.repliesToken(t, aud);
            }

            out.push(item);
        }

        return out;
    }

    /**
     * Makes a `next` token that fetches a comment thread's replies.
     *
     * @param {Any}      thread The youtubei.js comment thread
     * @param {Audience} aud    The viewer's content filter, language and region
     *
     * @return {string}
     */
    private repliesToken(thread: Any, aud: Audience): string {
        const token = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url');

        this.continuations.set(token, {
            audience: audienceKey(aud),
            more: async () => {
                const r: Any = await this.yt(() => thread.getReplies());
                const items  = this.toComments(r.replies, aud);

                if (!r.has_continuation) {
                    return { items };
                }

                // Further replies continue from the same thread object.
                const nextToken = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url');

                this.continuations.set(nextToken, {
                    audience: audienceKey(aud),
                    more: async () => {
                        const more: Any = await this.yt(() => r.getContinuation());

                        return { items: this.toComments(more.replies, aud) };
                    },
                });

                return { items, next: nextToken };
            },
        });

        return token;
    }

    // ---- videos ------------------------------------------------------------------------------

    /**
     * Refuses (403) a video the filter doesn't allow. Cheap after the first check.
     *
     * @param {string}        videoId The video's ID
     * @param {ContentFilter} filter  The viewer's content filter
     *
     * @return {Promise<void>}
     *
     * @throws {StreamError} When the filter doesn't allow the video
     */
    async checkAllowed(videoId: string, filter: ContentFilter): Promise<void> {
        if (filter === 'off') {
            return;
        }

        await this.gateInfo(videoId, filter);
    }

    /**
     * A video's details through the viewer's content filter, with the extras (related videos, chapters) they want.
     *
     * @param {string}      videoId The video's ID
     * @param {Audience}    aud     The viewer's content filter, language and region
     * @param {VideoExtras} extras  Which extras to fetch
     *
     * @return {Promise<VideoDetails>}
     *
     * @throws {StreamError} When the video doesn't exist or the filter doesn't allow it
     */
    async video(videoId: string, aud: Audience, extras: VideoExtras): Promise<VideoDetails> {
        let details: VideoDetails;

        if (aud.filter === 'off') {
            details = await this.videoBasic(videoId);
        } else {
            details = this.fromBasicInfo(videoId, await this.gateInfo(videoId, aud.filter), true);
        }

        const wantNext = extras.published || extras.likes || extras.related || extras.chapters || extras.channelDetails;

        if (wantNext && aud.filter !== 'kids') {
            try {
                const extra = await this.watchNext(videoId, aud);

                details = { ...details, ...extra, channel: { ...details.channel, ...extra.channel } };
            } catch (err) {
                log.warn('watch page details failed', { videoId, error: err });
            }
        }

        return details;
    }

    /**
     * A video's details from the stream service's player response (fetched for playback anyway).
     *
     * @param {string} videoId The video's ID
     *
     * @return {Promise<VideoDetails>}
     */
    private async videoBasic(videoId: string): Promise<VideoDetails> {
        try {
            const { info } = await this.streams.playerInfo(videoId);

            return this.fromBasicInfo(videoId, info, true);
        } catch (err) {
            // Blocked, whatever the video: SABR's PO token may still get through. No other client would.
            if (err instanceof BlockedError) {
                try {
                    const d = this.fromBasicInfo(videoId, await this.streams.sabrInfo(videoId), true);

                    log.info('plain clients blocked; playing over SABR', { videoId });

                    return d;
                } catch (sabr) {
                    // A final answer is about the video (age-restricted, say). 501 (live) isn't: SABR can't play those.
                    throw sabr instanceof StreamError && sabr.fatal && sabr.status !== 501 ? sabr : err;
                }
            }

            // Not playable here (age-restricted, removed, refused...). Still show what it is, if YouTube says.
            const reason    = err instanceof Error ? err.message : String(err);
            const yt        = await this.sessions.plain();
            const info: Any = await this.yt(() => yt.getBasicInfo(videoId)).catch(() => null);

            if (!info?.basic_info?.title) {
                throw GONE.test(reason)
                    ? new StreamError(
                        'This video is no longer on YouTube: it was removed, or made private.',
                        404,
                        true,
                        'videoGone',
                    )
                    : err;
            }

            // The plain clients refuse some videos that YouTube's website plays: then SABR, its player, gets its turn
            // when the video is played. Age restrictions and the like are final. Without a PO token the website's
            // answer is often just "The page needs to be reloaded", which says nothing about the video itself.
            const fatal   = err instanceof StreamError && err.fatal;
            const web     = info.playability_status;
            const webPlay = !fatal && (web?.status === 'OK' || /reload/i.test(String(web?.reason ?? '')));

            log.info(webPlay ? 'plain clients refused; SABR may play it' : 'not playable', { videoId, error: err });

            const d = this.fromBasicInfo(videoId, info, webPlay);

            return webPlay ? d : { ...d, reason: d.upcoming ? d.reason : reason };
        }
    }

    /**
     * Turns a youtubei.js player response into video details.
     *
     * @param {string}  videoId  The video's ID
     * @param {Any}     info     The player response
     * @param {boolean} playable Whether μTube can play it
     *
     * @return {VideoDetails}
     */
    private fromBasicInfo(videoId: string, info: Any, playable: boolean): VideoDetails {
        const b        = info.basic_info ?? {};
        const upcoming = !!b.is_upcoming && !b.is_live;
        const startsAt = upcoming && b.start_timestamp instanceof Date ? b.start_timestamp.getTime() : undefined;

        return {
            id:          videoId,
            title:       b.title ?? '',
            description: b.short_description ?? undefined,
            channel:     { id: b.channel_id ?? b.channel?.id ?? '', name: b.author ?? b.channel?.name },
            duration:    b.duration || undefined,
            views:       typeof b.view_count === 'number' ? b.view_count : undefined,
            live:        !!b.is_live,
            upcoming:    !!b.is_upcoming,
            thumbnail:   `/api/v1/img/ytimg/vi/${videoId}/hqdefault.jpg`,
            aspect:      aspectOf(info),
            previews:    b.is_live || upcoming ? undefined : previewsOf(info),
            startsAt,
            playable: playable && !upcoming,
            reason:   upcoming ? "This live stream hasn't started yet." : undefined,
            ...(upcoming ? { reasonCode: 'notStarted' } : {}),
        };
    }

    /**
     * The filtered client's own player response: it refuses what the filter doesn't allow.
     *
     * @param {string}                videoId The video's ID
     * @param {'restricted' | 'kids'} filter  The content filter to check against
     *
     * @return {Promise<Any>}
     *
     * @throws {StreamError} When the filter doesn't allow the video
     */
    private gateInfo(videoId: string, filter: 'restricted' | 'kids'): Promise<Any> {
        return this.cached(`gate:${filter}:${videoId}`, TTL.gate, async () => {
            try {
                if (filter === 'kids') {
                    const yt = await this.sessions.plain();

                    return await this.yt(() => yt.kids.getInfo(videoId));
                }

                const yt        = await this.sessions.restricted();
                const info: Any = await this.yt(() => yt.getBasicInfo(videoId, { client: 'VISIONOS' }));

                if (info.playability_status?.status !== 'OK' && info.playability_status?.status !== 'UNPLAYABLE') {
                    throw new Error(info.playability_status?.reason ?? 'unavailable');
                }

                return info;
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);

                if (/unavailable|not available|does not exist|private/i.test(message)) {
                    throw filter === 'kids'
                        ? new StreamError('This video is not in YouTube Kids.', 403, true, 'videoNotInKids')
                        : new StreamError('This video is not available in Restricted Mode.', 403, true, 'restricted');
                }

                throw err;
            }
        });
    }

    /**
     * The watch page's extras from YouTube's `next` endpoint: likes, publish date, chapters and related videos.
     *
     * @param {string}   videoId The video's ID
     * @param {Audience} aud     The viewer's content filter (not Kids: it has no `next`), language and region
     *
     * @return {Promise<Partial<VideoDetails>>}
     */
    private watchNext(videoId: string, aud: Audience): Promise<Partial<VideoDetails>> {
        return this.cached(`next:${audienceKey(aud)}:${videoId}`, TTL.next, async () => {
            const yt = await this.session(aud);
            const next: Any = await this.yt(() =>
                yt.actions.execute('/next', { videoId, racyCheckOk: false, contentCheckOk: false, parse: true }),
            );
            const twoCol: Any                = next.contents?.item?.() ?? next.contents;
            const results: Any[]             = Array.from(twoCol?.results ?? []);
            const primary                    = results.find((n) => n?.type === 'VideoPrimaryInfo');
            const secondary                  = results.find((n) => n?.type === 'VideoSecondaryInfo');
            const out: Partial<VideoDetails> = {};

            out.published = text(primary?.published);

            const views = primary?.view_count?.original_view_count;

            if (typeof views === 'number' && views > 0) {
                out.views = views;
            }

            for (const b of primary?.menu?.top_level_buttons ?? []) {
                if (typeof b?.like_count === 'number') {
                    out.likes = b.like_count;
                }
            }

            const owner = secondary?.owner;

            if (owner?.author) {
                out.channel = {
                    id:          owner.author.id,
                    name:        text(owner.author.name),
                    avatar:      avatarOf(owner.author.thumbnails),
                    subscribers: text(owner.subscriber_count),
                };
            }

            const sec: Any = twoCol?.secondary_results;

            if (sec) {
                out.related = collectItems(Array.from(sec)).filter((i) => i.id !== videoId);
            }

            const overlay: Any        = next.player_overlays?.item?.() ?? next.player_overlays;
            const markers: Any[]      = Array.from(overlay?.decorated_player_bar?.player_bar?.markers_map ?? []);
            const chapters: Chapter[] = [];

            for (const m of markers) {
                for (const ch of m?.value?.chapters ?? []) {
                    const start = Number(ch.time_range_start_millis) / 1000;

                    if (Number.isFinite(start)) {
                        chapters.push({ title: text(ch.title) ?? '', start });
                    }
                }

                if (chapters.length) {
                    break;
                }
            }

            if (chapters.length) {
                out.chapters = chapters;
            }

            return out;
        });
    }

    // ---- channels ------------------------------------------------------------------------------

    /**
     * A channel's header, found by ID or handle.
     *
     * @param {string}   idOrHandle The channel's ID (UC…) or handle (@…)
     * @param {Audience} aud        The viewer's content filter, language and region
     *
     * @return {Promise<ChannelDetails>}
     *
     * @throws {StreamError} When the channel doesn't exist or the filter doesn't allow it
     */
    async channel(idOrHandle: string, aud: Audience): Promise<ChannelDetails> {
        const id = await this.channelId(idOrHandle, aud);

        return this.cached(`channel:${audienceKey(aud)}:${id}`, TTL.channel, async () => {
            if (aud.filter === 'kids') {
                const ch: Any = await this.kidsChannel(id, aud.locale);
                const h: Any  = ch.header;

                return {
                    id,
                    name:   text(h?.author?.name) ?? text(h?.title) ?? text(ch.metadata?.title) ?? '',
                    avatar: avatarOf(h?.author?.thumbnails ?? h?.avatar),
                    tabs:   ['videos'],
                };
            }

            const ch: Any               = await this.channelObject(id, aud);
            const m: Any                = ch.metadata ?? {};
            const headerTexts: string[] = [];
            const rows: Any[]           = ch.header?.content?.metadata?.metadata_rows ?? [];

            for (const r of rows) {
                for (const p of r?.metadata_parts ?? []) {
                    if (text(p?.text)) {
                        headerTexts.push(text(p.text)!);
                    }
                }
            }

            const tabs: ChannelTab[] = [];

            if (ch.has_videos) {
                tabs.push('videos');
            }

            if (ch.has_shorts) {
                tabs.push('shorts');
            }

            if (ch.has_live_streams) {
                tabs.push('live');
            }

            if (ch.has_playlists) {
                tabs.push('playlists');
            }

            return {
                id,
                name: m.title ?? '',
                handle:
                    headerTexts.find((t) => t.startsWith('@')) ?? /\/(@[^/?#]+)/.exec(m.vanity_channel_url ?? '')?.[1],
                description: m.description || undefined,
                avatar:      proxyImage(m.avatar?.[0]?.url),
                // After the handle comes the subscriber count, then the video count, in any language.
                subscribers: headerTexts.find((t) => !t.startsWith('@') && /\d/.test(t)),
                tabs:        tabs.length ? tabs : ['videos'],
                search:      ch.has_search ? true : undefined,
            };
        });
    }

    /**
     * The first page of one of a channel's tabs.
     *
     * @param {string}     idOrHandle The channel's ID (UC…) or handle (@…)
     * @param {ChannelTab} tab        The tab
     * @param {Audience}   aud        The viewer's content filter, language and region
     *
     * @return {Promise<Page>}
     */
    async channelTab(idOrHandle: string, tab: ChannelTab, aud: Audience): Promise<Page> {
        const id = await this.channelId(idOrHandle, aud);

        return this.cached(`channel-tab:${audienceKey(aud)}:${id}:${tab}`, TTL.channel, async () => {
            if (aud.filter === 'kids') {
                if (tab !== 'videos') {
                    return { items: [] };
                }

                const ch: Any = await this.kidsChannel(id, aud.locale);

                return this.page(aud, ch, (x) => collectItems(x.contents ?? x.items));
            }

            const ch: Any = await this.channelObject(id, aud);
            const getters: Record<ChannelTab, string> = {
                videos:    'getVideos',
                shorts:    'getShorts',
                live:      'getLiveStreams',
                playlists: 'getPlaylists',
            };
            let r: Any;

            try {
                r = await this.yt(() => ch[getters[tab]]());
            } catch (err) {
                if (/not found|doesn't have|does not have/i.test(String(err))) {
                    return { items: [] };
                }

                throw err;
            }

            return this.page(aud, r, (x) =>
                collectItems(x.current_tab?.content ?? x.contents ?? x.videos ?? x.playlists),
            );
        });
    }

    /**
     * The lengths of a channel's latest videos (about 30), from its Videos tab, for the subscriptions feed (whose RSS
     * feeds don't have them). Not cached: it's asked when a new video has appeared, which a cached page could miss.
     *
     * @param {string} id The channel's ID
     *
     * @return {Promise<Map<string, number>>} Seconds, by video ID
     */
    async channelLengths(id: string): Promise<Map<string, number>> {
        const ch: Any = await this.channelObject(id, { filter: 'off', locale: { hl: 'en', gl: 'US' } });
        const r: Any  = await this.yt(() => ch.getVideos());
        const lengths = new Map<string, number>();

        for (const it of collectItems(r.current_tab?.content ?? r.contents ?? r.videos)) {
            if (it.type === 'video' && it.duration) {
                lengths.set(it.id, it.duration);
            }
        }

        return lengths;
    }

    /**
     * Searches a channel's videos (and playlists), as the magnifying glass on its page does on YouTube.
     *
     * @param {string}   idOrHandle The channel's ID (UC…) or handle (@…)
     * @param {string}   query      What to look for
     * @param {Audience} aud        The viewer's content filter, language and region
     *
     * @return {Promise<Page>}
     *
     * @throws {StreamError} With the Kids filter: YouTube Kids can't search a channel
     */
    async channelSearch(idOrHandle: string, query: string, aud: Audience): Promise<Page> {
        if (aud.filter === 'kids') {
            throw new StreamError('a channel cannot be searched with the YouTube Kids filter', 403);
        }

        const id = await this.channelId(idOrHandle, aud);

        return this.cached(`channel-search:${audienceKey(aud)}:${id}:${query}`, TTL.search, async () => {
            const ch: Any = await this.channelObject(id, aud);

            if (!ch.has_search) {
                return { items: [] };
            }

            const r: Any = await this.yt(() => ch.search(query));

            return this.page(aud, r, (x) => collectItems(x.current_tab?.content ?? x.contents));
        });
    }

    /**
     * The youtubei.js channel object, cached so its tabs don't fetch it again.
     *
     * @param {string}   id  The channel's ID
     * @param {Audience} aud The viewer's content filter (not Kids), language and region
     *
     * @return {Promise<Any>}
     */
    private channelObject(id: string, aud: Audience): Promise<Any> {
        return this.cached(`channel-obj:${audienceKey(aud)}:${id}`, TTL.channel, async () => {
            const yt = await this.session(aud);

            return this.yt(() => yt.getChannel(id));
        });
    }

    /**
     * A channel as YouTube Kids shows it (cached).
     *
     * @param {string}        id     The channel's ID
     * @param {YouTubeLocale} locale The viewer's language and region
     *
     * @return {Promise<Any>}
     *
     * @throws {StreamError} When YouTube Kids doesn't have the channel
     */
    private kidsChannel(id: string, locale: YouTubeLocale): Promise<Any> {
        return this.cached(`kids-channel:${locale.hl}:${locale.gl}:${id}`, TTL.channel, async () => {
            const yt = await this.sessions.plain(locale);
            let ch: Any;

            try {
                ch = await this.yt(() => yt.kids.getChannel(id));
            } catch {
                ch = null;
            }

            // A channel outside the Kids catalogue doesn't fail: YouTube Kids answers with a placeholder
            // (author "N/A", no channel id, no videos). Treat that as "not in YouTube Kids".
            if (!ch?.header?.author?.id) {
                throw new StreamError('This channel is not in YouTube Kids.', 403, true, 'channelNotInKids');
            }

            return ch;
        });
    }

    /**
     * UC… ids pass through; @handles are looked up (and remembered for a day).
     *
     * @param {string}   idOrHandle The channel's ID (UC…) or handle (@…)
     * @param {Audience} aud        The viewer's content filter, language and region
     *
     * @return {Promise<string>}
     *
     * @throws {StreamError} When it's neither a valid ID nor a valid handle, or the handle doesn't exist
     */
    private async channelId(idOrHandle: string, aud: Audience): Promise<string> {
        if (/^UC[\w-]{22}$/.test(idOrHandle)) {
            return idOrHandle;
        }

        if (!/^@[\p{L}\p{N}_.\-·]{1,100}$/u.test(idOrHandle)) {
            throw new StreamError('invalid channel id or handle', 400);
        }

        return this.cached(`handle:${idOrHandle.toLowerCase()}`, TTL.handle, async () => {
            const yt = await this.session(aud.filter === 'kids' ? { ...aud, filter: 'off' } : aud);
            const r: Any = await this.yt(
                () => yt.resolveURL(`https://www.youtube.com/${idOrHandle}`) /* "@" must stay unencoded */,
            );
            const id = r?.payload?.browseId;

            if (!id || !/^UC[\w-]{22}$/.test(id)) {
                throw new StreamError('no such channel', 404, true, 'noChannel');
            }

            return id as string;
        });
    }

    // ---- playlists -----------------------------------------------------------------------------

    /**
     * A playlist's header and first page of videos.
     *
     * @param {string}   id  The playlist's ID
     * @param {Audience} aud The viewer's content filter, language and region
     *
     * @return {Promise<PlaylistDetails & Page>}
     */
    async playlist(id: string, aud: Audience): Promise<PlaylistDetails & Page> {
        if (aud.filter === 'kids') {
            throw new StreamError(
                'Playlists are not available with the YouTube Kids filter.',
                403,
                true,
                'kidsPlaylists',
            );
        }

        if (!/^[\w-]{10,64}$/.test(id)) {
            throw new StreamError('invalid playlist id', 400);
        }

        if (id.startsWith('RD')) {
            return this.mix(id, aud);
        }

        return this.cached(`playlist:${audienceKey(aud)}:${id}`, TTL.playlist, async () => {
            const yt        = await this.session(aud);
            const pl: Any   = await this.yt(() => yt.getPlaylist(id));
            const info: Any = pl.info ?? {};
            const page      = this.page(aud, pl, (x) => collectItems(x.items ?? x.videos ?? x.contents));

            return {
                id,
                title:       text(info.title) ?? '',
                description: text(info.description),
                channel: info.author
                    ? {
                        id:     info.author.id ?? '',
                        name:   text(info.author.name),
                        avatar: avatarOf(info.author.thumbnails),
                    }
                    : undefined,
                videoCount: text(info.total_items),
                ...page,
            };
        });
    }

    /**
     * A playlist's title and all its videos, each once, for copying it. Asks YouTube afresh, one page after another
     * with a short wait between, so a long playlist doesn't flood it.
     *
     * @param {string}   id  The playlist's ID
     * @param {Audience} aud The viewer's content filter, language and region
     * @param {number}   max The most videos to fetch
     *
     * @return {Promise<{ title: string; videos: VideoItem[] }>}
     */
    async wholePlaylist(
        id: string,
        aud: Audience,
        max: number,
    ): Promise<{ title: string; videos: VideoItem[] }> {
        this.cache.delete(`playlist:${audienceKey(aud)}:${id}`);

        const first    = await this.playlist(id, aud);
        const videos   = new Map<string, VideoItem>();
        let page: Page = first;

        for (;;) {
            const before = videos.size;

            for (const it of page.items) {
                if (it.type === 'video' && !videos.has(it.id)) {
                    videos.set(it.id, it);
                }
            }

            // A page with nothing new would mean going round in circles.
            if (!page.next || videos.size >= max || videos.size === before) {
                return { title: first.title, videos: [...videos.values()].slice(0, max) };
            }

            await Bun.sleep(PAGE_WAIT);
            page = await this.more(page.next, aud);
        }
    }

    /**
     * A Mix (an ID starting "RD"): YouTube won't show one as a playlist ("This playlist type is unviewable"), only
     * beside the player, so it comes from the watch page's data. A Mix goes on for ever; this is its first 25 or so
     * videos. (The personal "My Mix", RDMM, needs a signed-in YouTube account, so it isn't found.)
     *
     * @param {string}   id  The Mix's ID
     * @param {Audience} aud The viewer's content filter, language and region
     *
     * @return {Promise<PlaylistDetails & Page>}
     *
     * @throws {StreamError} 404 when YouTube has no such Mix
     */
    private mix(id: string, aud: Audience): Promise<PlaylistDetails & Page> {
        return this.cached(`mix:${audienceKey(aud)}:${id}`, TTL.playlist, async () => {
            const yt       = await this.session(aud);
            const res: Any = await this.yt(() => yt.actions.execute('/next', { playlistId: id }));
            const panel    = res.data?.contents?.twoColumnWatchNextResults?.playlist?.playlist;

            if (!panel?.contents?.length) {
                throw new StreamError('not found on YouTube', 404, true, 'notOnYouTube');
            }

            // youtubei.js keeps only the channel's name for these videos; the raw data has its ID too.
            const channels = new Map<string, ChannelRef>();

            for (const c of panel.contents) {
                const v   = c.playlistPanelVideoRenderer;
                const run = v?.longBylineText?.runs?.[0];
                const ch  = run?.navigationEndpoint?.browseEndpoint?.browseId;

                if (v?.videoId && ch) {
                    channels.set(v.videoId, { id: ch, name: run.text });
                }
            }

            const items = collectItems([...Parser.parseArray(panel.contents)]).map((it) =>
                it.type === 'video' && channels.has(it.id) ? { ...it, channel: channels.get(it.id) } : it,
            );

            return { id, title: text(panel.title) ?? '', items };
        });
    }

    // ---- plumbing ------------------------------------------------------------------------------

    /**
     * The YouTube session for an audience: the restricted one for Restricted Mode, otherwise the plain one, in the
     * viewer's language and region.
     *
     * @param {Audience} aud The viewer's content filter, language and region
     *
     * @return {Promise<Innertube>}
     */
    private session(aud: Audience): Promise<Innertube> {
        return aud.filter === 'restricted' ? this.sessions.restricted(aud.locale) : this.sessions.plain(aud.locale);
    }

    /**
     * One page of a youtubei.js result; its continuation, if any, becomes a `next` token.
     *
     * @template T The type of the list's items
     * @param {Audience}          aud     The viewer's content filter, language and region (stored with the token)
     * @param {Any}               obj     The youtubei.js result
     * @param {(obj: Any) => T[]} extract Picks the items out of a result
     *
     * @return {Page<T>}
     */
    private page<T = Item>(aud: Audience, obj: Any, extract: (obj: Any) => T[]): Page<T> {
        const items = extract(obj);

        if (!obj?.has_continuation || typeof obj.getContinuation !== 'function') {
            return { items };
        }

        const token = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url');

        this.continuations.set(token, {
            audience: audienceKey(aud),
            more: async () => {
                const nextObj: Any = await this.yt(() => obj.getContinuation());

                return this.page(aud, nextObj, (x) => {
                    const found = extract(x);

                    return found.length ? found : (collectItems(x.contents ?? x.items ?? x.videos ?? x.results) as T[]);
                });
            },
        });

        return { items, next: token };
    }

    /**
     * A call to YouTube: waits its turn, and turns YouTube's "doesn't exist" into a 404.
     *
     * @template T What the call returns
     * @param {() => Promise<T>} fn The call
     *
     * @return {Promise<T>}
     *
     * @throws {StreamError} 404 when YouTube says it doesn't exist, 502 for any other failure
     */
    private async yt<T>(fn: () => Promise<T>): Promise<T> {
        try {
            return await this.limiter.run(fn);
        } catch (err) {
            if (err instanceof StreamError) {
                throw err;
            }

            const message = err instanceof Error ? err.message : String(err);

            if (/does not exist|not found|404/i.test(message)) {
                throw new StreamError('not found on YouTube', 404, true, 'notOnYouTube');
            }

            throw new StreamError(`YouTube request failed: ${message.slice(0, 200)}`, 502, false, 'youtubeFailed');
        }
    }

    /**
     * A cached result, or the result of `fn` (cached for `ttl`); identical requests in flight share one call.
     *
     * @template T What `fn` returns
     * @param {string}           key The cache key
     * @param {number}           ttl How long to keep the result (ms)
     * @param {() => Promise<T>} fn  Fetches the result
     *
     * @return {Promise<T>}
     */
    private cached<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T> {
        const hit = this.cache.get(key);

        if (hit !== undefined) {
            return Promise.resolve(hit as T);
        }

        return this.flight.run(key, async () => {
            const value = await fn();

            this.cache.set(key, value, ttl);

            return value;
        }) as Promise<T>;
    }

    /**
     * Cache and queue sizes, for the status page.
     *
     * @return {Record<string, number>}
     */
    status(): Record<string, number> {
        return { cached: this.cache.size, continuations: this.continuations.size, waiting: this.limiter.waiting };
    }
}

/**
 * The seek bar's preview pictures, from a player response: the largest set it lists.
 *
 * @param {Any} info The player response
 *
 * @return {Previews | undefined} Undefined when it has none (live streams, and some very short or new videos)
 */
export function previewsOf(info: Any): Previews | undefined {
    const boards = ((info.storyboards?.boards ?? []) as Any[]).filter((b) =>
        // Interval 0 is the overview, with no set times.
        String(b.template_url).startsWith(`${YTIMG}/sb/`) &&
        [b.interval, b.thumbnail_width, b.thumbnail_height, b.thumbnail_count, b.columns, b.rows].every((n) => n > 0),
    );

    if (!boards.length) {
        return undefined;
    }

    const b = boards.reduce((a, x) => (x.thumbnail_width > a.thumbnail_width ? x : a));

    return {
        sheet:    `/api/v1/img/ytimg${b.template_url.slice(YTIMG.length)}`,
        width:    b.thumbnail_width,
        height:   b.thumbnail_height,
        count:    b.thumbnail_count,
        columns:  b.columns,
        rows:     b.rows,
        interval: b.interval / 1000,
    };
}

/**
 * The shape of a video's picture, from the largest video format in its player response.
 *
 * @param {Any} info The player response
 *
 * @return {number | undefined} Width divided by height, to three decimals; undefined without sized video formats
 */
function aspectOf(info: Any): number | undefined {
    const sized = ((info.streaming_data?.adaptive_formats ?? []) as Array<{ width?: number; height?: number }>)
        .filter((f) => (f.width ?? 0) > 0 && (f.height ?? 0) > 0);

    if (!sized.length) {
        return undefined;
    }

    const top = sized.reduce((a, b) => (b.width! * b.height! > a.width! * a.height! ? b : a));

    return Math.round((top.width! / top.height!) * 1000) / 1000;
}
