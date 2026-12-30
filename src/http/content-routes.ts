// /api/v1 content: search, videos, channels, playlists and the image proxy.
// Responses carry only what the viewer has switched on: hidden fields are left out, and Shorts
// and live streams are filtered out unless enabled. (Locks therefore hold on the server too.)
import { Hono }              from 'hono';
import type { AccountStore } from '../accounts/store.ts';
import type { SettingValue } from '../settings/schema.ts';
import { StreamError }       from '../streams/types.ts';

import { actionsOf, contentEnd, finishPoint, segmentsFor, type CommunityService } from '../community/community.ts';

import { viewerLocale } from '../i18n/languages.ts';
import {
    SEARCH_FILTERS,
    type Audience,
    type ChannelTab,
    type Comment,
    type CommentSort,
    type ContentFilter,
    type ContentService,
    type SearchFilters,
    type SearchType,
    type VideoDetails,
} from '../youtube/content.ts';
import type { ImageHost, ImageProxy } from '../youtube/images.ts';
import type { ChannelRef, Item }      from '../youtube/normalize.ts';

import { requireViewer, type AppContext, type AppEnv } from './auth.ts';

/** A viewer's settings, by key. */
export type Settings = Record<string, SettingValue>;

/** A channel as the viewer may see it: the fields their settings hide are left out. */
interface ChannelView {
    id:           string;
    name?:        string;
    avatar?:      string;
    subscribers?: string;
}

/** A video's details as the viewer may see them: the fields their settings hide are left out. */
type VideoView = Omit<VideoDetails, 'channel' | 'thumbnail'> & { channel?: ChannelView; thumbnail?: string };

/**
 * The settings that apply to whoever is making the request.
 *
 * @param {AppContext}   c     The request context
 * @param {AccountStore} store The account store
 *
 * @return {Settings}
 *
 * @throws {AccountError} 401 when nobody is allowed in
 */
export function viewerSettings(c: AppContext, store: AccountStore): Settings {
    const v = requireViewer(c);

    return store.effectiveSettings(v.kind === 'user' ? { kind: 'user', userId: v.user.id } : { kind: 'guest' }).values;
}

/**
 * The viewer's content filter.
 *
 * @param {Settings} s The viewer's settings
 *
 * @return {ContentFilter}
 */
export const filterOf = (s: Settings): ContentFilter => s['filter.content'] as ContentFilter;

/**
 * Who a request is for: the viewer's content filter, and the language and region to ask YouTube in (their settings,
 * or with "auto" their app language and their browser's region).
 *
 * @param {AppContext} c The request context
 * @param {Settings}   s The viewer's settings
 *
 * @return {Audience}
 */
export function audienceOf(c: AppContext, s: Settings): Audience {
    const { hl, gl } = viewerLocale(s, c.req.header('accept-language'));

    return { filter: filterOf(s), locale: { hl, gl } };
}

/**
 * A channel reference with the fields the viewer has hidden left out.
 *
 * @param {(ChannelRef & { subscribers?: string }) | undefined} ch The channel
 * @param {Settings}                                            s  The viewer's settings
 *
 * @return {ChannelView | undefined}
 */
function projectChannel(ch: (ChannelRef & { subscribers?: string }) | undefined, s: Settings): ChannelView | undefined {
    if (!ch) {
        return undefined;
    }

    return {
        id:          ch.id,
        name:        s['show.channelName'] ? ch.name : undefined,
        avatar:      s['show.channelAvatars'] ? ch.avatar : undefined,
        subscribers: s['show.subscriberCount'] ? ch.subscribers : undefined,
    };
}

/**
 * A list with what the viewer has switched off removed: Shorts and live streams, and hidden fields of each item.
 *
 * @param {Item[]}   items The items
 * @param {Settings} s     The viewer's settings
 *
 * @return {Item[]}
 */
export function projectItems(items: Item[], s: Settings): Item[] {
    const out: Item[] = [];

    for (const it of items) {
        if (it.type === 'video') {
            if (it.short && !s['show.shorts']) {
                continue;
            }

            if ((it.live || it.upcoming) && !s['show.live']) {
                continue;
            }

            out.push({
                type:        'video',
                id:          it.id,
                title:       it.title,
                channel:     projectChannel(it.channel, s),
                duration:    s['show.duration'] ? it.duration : undefined,
                views:       s['show.viewCount'] ? it.views : undefined,
                viewCount:   s['show.viewCount'] ? it.viewCount : undefined,
                published:   s['show.uploadDate'] ? it.published : undefined,
                publishedAt: s['show.uploadDate'] ? it.publishedAt : undefined,
                thumbnail:   s['show.thumbnails'] ? it.thumbnail : undefined,
                live:        it.live,
                upcoming:    it.upcoming,
                short:       it.short,
            });
        } else if (it.type === 'channel') {
            out.push({
                type:        'channel',
                id:          it.id,
                name:        it.name,
                handle:      it.handle,
                // Among channels it's what tells them apart, as a thumbnail does for videos.
                avatar:      s['show.channelAvatars'] || s['show.thumbnails'] ? it.avatar : undefined,
                subscribers: s['show.subscriberCount'] ? it.subscribers : undefined,
            });
        } else {
            out.push({
                type:       'playlist',
                id:         it.id,
                title:      it.title,
                channel:    projectChannel(it.channel, s),
                videoCount: it.videoCount,
                thumbnail:  s['show.thumbnails'] ? it.thumbnail : undefined,
            });
        }
    }

    return out;
}

/**
 * A video's details with the fields the viewer has hidden left out; live streams are marked unplayable when they're
 * switched off.
 *
 * @param {VideoDetails} d The video's details
 * @param {Settings}     s The viewer's settings
 *
 * @return {VideoView}
 */
function projectVideo(d: VideoDetails, s: Settings): VideoView {
    return {
        id:          d.id,
        title:       d.title,
        description: s['show.description'] !== 'hidden' ? d.description : undefined,
        channel:     projectChannel(d.channel, s),
        duration:    d.duration,
        views:       s['show.viewCount'] ? d.views : undefined,
        likes:       s['show.likeCount'] ? d.likes : undefined,
        published:   s['show.uploadDate'] ? d.published : undefined,
        live:        d.live,
        upcoming:    d.upcoming,
        startsAt:    d.startsAt,
        thumbnail:   s['show.thumbnails'] ? d.thumbnail : undefined,
        aspect:      d.aspect,
        chapters:    s['show.chapters'] ? d.chapters : undefined,
        previews:    s['show.previews'] ? d.previews : undefined,
        related:     s['show.related'] && d.related ? projectItems(d.related, s) : undefined,
        ...((d.live || d.upcoming) && !s['show.live']
            ? {
                playable:   false,
                reason:     'Live streams are switched off in your settings (Settings → What to show → Live streams).',
                reasonCode: 'liveOff',
            }
            : { playable: d.playable, reason: d.reason, reasonCode: d.reasonCode }),
    };
}

/**
 * DeArrow titles (and thumbnails) for the videos in a list, when the viewer wants them.
 *
 * @param {Item[]}           items     The items
 * @param {Settings}         s         The viewer's settings
 * @param {CommunityService} community Where DeArrow's titles and thumbnails come from
 *
 * @return {Promise<Item[]>}
 */
export async function withBranding(items: Item[], s: Settings, community: CommunityService): Promise<Item[]> {
    if (!s['dearrow.titles'] && !s['dearrow.thumbnails']) {
        return items;
    }

    return Promise.all(
        items.map(async (it) => {
            if (it.type !== 'video') {
                return it;
            }

            const b = await community.branding(it.id);

            return {
                ...it,
                title: s['dearrow.titles'] && b.title ? b.title : it.title,
                thumbnail:
                    s['dearrow.thumbnails'] && b.thumbnailTime !== undefined
                        ? `/api/v1/img/dearrow/${it.id}/${b.thumbnailTime}`
                        : it.thumbnail,
            };
        }),
    );
}

/**
 * Comments with avatars left out when the viewer has switched them off.
 *
 * @param {Comment[]} items The comments
 * @param {Settings}  s     The viewer's settings
 *
 * @return {Comment[]}
 */
function projectComments(items: Comment[], s: Settings): Comment[] {
    return items.map((c) => ({
        ...c,
        author: {
            id:     c.author.id,
            name:   c.author.name,
            avatar: s['show.channelAvatars'] ? c.author.avatar : undefined,
        },
        likes: s['show.likeCount'] ? c.likes : undefined,
    }));
}

/**
 * Answers with a picture. One YouTube doesn't have is a 404, remembered for a while; one that couldn't be fetched is
 * a 502, so that the page asks again.
 *
 * @param {AppContext}                                                 c     The request
 * @param {() => Promise<{ bytes: Uint8Array; type: string } | null>} fetch Fetches it
 *
 * @return {Promise<Response>}
 */
async function picture(
    c: AppContext,
    fetch: () => Promise<{ bytes: Uint8Array; type: string } | null>,
): Promise<Response> {
    const img = await fetch().catch(() => 'failed' as const);

    if (img === 'failed') {
        return c.body(null, 502, { 'cache-control': 'no-store' });
    }

    if (!img) {
        return c.body(null, 404, { 'cache-control': 'private, max-age=600' });
    }

    return c.body(img.bytes as Uint8Array<ArrayBuffer>, 200, {
        'content-type':  img.type,
        'cache-control': 'private, max-age=86400',
    });
}

const VIDEO_ID                   = /^[A-Za-z0-9_-]{11}$/;
const SEARCH_TYPES: SearchType[] = ['all', 'video', 'channel', 'playlist'];
const TABS: ChannelTab[]         = ['videos', 'shorts', 'live', 'playlists'];

/** Pages that leave nothing to show to pass over, looking for one that does, before answering with an empty one. */
const EMPTY_PAGES = 3;

/**
 * The /api/v1 routes for search, videos, channels, playlists, comments and images.
 *
 * @param {AccountStore}     store     The account store (for viewers' settings)
 * @param {ContentService}   content   Where the content comes from
 * @param {ImageProxy}       images    The image proxy
 * @param {CommunityService} community SponsorBlock, DeArrow and Return YouTube Dislike
 *
 * @return {Hono<AppEnv>}
 */
export function createContentRoutes(
    store: AccountStore,
    content: ContentService,
    images: ImageProxy,
    community: CommunityService,
): Hono<AppEnv> {
    const api = new Hono<AppEnv>();
    /**
     * A page of items: branding applied, then trimmed to the viewer's settings. A page that leaves nothing to show
     * (all Shorts, with Shorts switched off, say) is passed over for the next, up to EMPTY_PAGES of them, so the viewer
     * isn't told there's nothing when there's more.
     */
    const list = async (page: { items: Item[]; next?: string }, s: Settings, aud: Audience) => {
        const shown = async (p: { items: Item[] }) => projectItems(await withBranding(p.items, s, community), s);
        let items   = await shown(page);
        let next    = page.next;

        for (let skipped = 0; !items.length && next && skipped < EMPTY_PAGES; skipped++) {
            const more = await content.more(next, aud);

            items = await shown(more);
            next  = more.next;
        }

        return { items, next };
    };

    api.get('/search', async (c) => {
        const s    = viewerSettings(c, store);
        const next = c.req.query('next');

        if (next) {
            return c.json(await list(await content.more(next, audienceOf(c, s)), s, audienceOf(c, s)));
        }

        const type = (c.req.query('type') ?? 'all') as SearchType;

        if (!SEARCH_TYPES.includes(type)) {
            throw new StreamError(`type must be one of: ${SEARCH_TYPES.join(', ')}`, 400);
        }

        // Filters: ?date= &duration= &sort= &features=a,b (YouTube's own; the Kids catalogue has none).
        const one = <K extends 'date' | 'duration' | 'sort'>(k: K) => {
            const v = c.req.query(k);

            if (!v) {
                return undefined;
            }

            if (!(SEARCH_FILTERS[k] as readonly string[]).includes(v)) {
                throw new StreamError(`${k} must be one of: ${SEARCH_FILTERS[k].join(', ')}`, 400);
            }

            return v as SearchFilters[K];
        };
        const features = (c.req.query('features') ?? '').split(',').filter(Boolean);
        const bad      = features.find((x) => !(SEARCH_FILTERS.features as readonly string[]).includes(x));

        if (bad) {
            throw new StreamError(`unknown feature: ${bad}`, 400);
        }

        if (features.includes('live') && !s['show.live']) {
            throw new StreamError('live streams are switched off in your settings', 403, false, 'liveOff');
        }

        const filters: SearchFilters = {
            date:     one('date'),
            duration: one('duration'),
            sort:     one('sort'),
            features: features as SearchFilters['features'],
        };

        const aud = audienceOf(c, s);

        return c.json(await list(await content.search(c.req.query('q') ?? '', type, aud, filters), s, aud));
    });

    api.get('/search/suggestions', async (c) => {
        const s = viewerSettings(c, store);

        if (!s['show.searchSuggestions']) {
            throw new StreamError('search suggestions are switched off in your settings', 403, false, 'suggestionsOff');
        }

        return c.json(await content.suggestions(c.req.query('q') ?? '', audienceOf(c, s)));
    });

    api.get('/videos/:id', async (c) => {
        const s  = viewerSettings(c, store);
        const id = c.req.param('id');

        if (!VIDEO_ID.test(id)) {
            throw new StreamError('invalid video id', 400);
        }

        const d = await content.video(id, audienceOf(c, s), {
            published:      !!s['show.uploadDate'],
            likes:          !!s['show.likeCount'],
            related:        !!s['show.related'],
            chapters:       !!s['show.chapters'],
            channelDetails: !!(s['show.channelAvatars'] || s['show.subscriberCount']),
        });
        const [segments, dislikes, branding, related] = await Promise.all([
            s['sponsorblock.enabled'] ? community.segments(id) : undefined,
            s['show.dislikeCount'] ? community.dislikes(id) : undefined,
            s['dearrow.titles'] || s['dearrow.thumbnails'] ? community.branding(id) : undefined,
            s['show.related'] && d.related ? withBranding(d.related, s, community) : undefined,
        ]);
        const out: Record<string, unknown> = projectVideo({ ...d, related }, s);

        const actions = actionsOf(s);

        if (segments) {
            out.segments = segmentsFor(segments, actions);
        }

        if (d.duration && !d.live && !d.upcoming) {
            out.finishAt = finishPoint(contentEnd(segments ?? [], actions, d.duration));
        }

        if (dislikes !== undefined) {
            out.dislikes = dislikes;
        }

        if (branding?.title && s['dearrow.titles']) {
            Object.assign(out, { title: branding.title, originalTitle: d.title });
        }

        if (branding?.thumbnailTime !== undefined && s['dearrow.thumbnails'] && s['show.thumbnails']) {
            out.thumbnail = `/api/v1/img/dearrow/${id}/${branding.thumbnailTime}`;
        }

        return c.json(out);
    });

    api.get('/videos/:id/comments', async (c) => {
        const s = viewerSettings(c, store);

        if (s['show.comments'] === 'hidden') {
            throw new StreamError('comments are switched off in your settings', 403, false, 'commentsOff');
        }

        const next = c.req.query('next');

        if (next) {
            const page = await content.more<Comment>(next, audienceOf(c, s));

            return c.json({ items: projectComments(page.items, s), next: page.next });
        }

        const id = c.req.param('id');

        if (!VIDEO_ID.test(id)) {
            throw new StreamError('invalid video id', 400);
        }

        const sort = (c.req.query('sort') ?? 'top') as CommentSort;

        if (sort !== 'top' && sort !== 'new') {
            throw new StreamError('sort must be top or new', 400);
        }

        const page = await content.comments(id, sort, audienceOf(c, s));

        return c.json({ count: page.count, items: projectComments(page.items, s), next: page.next });
    });

    api.get('/comments/replies', async (c) => {
        const s = viewerSettings(c, store);

        if (s['show.comments'] === 'hidden') {
            throw new StreamError('comments are switched off in your settings', 403, false, 'commentsOff');
        }

        const page = await content.more<Comment>(c.req.query('next') ?? '', audienceOf(c, s));

        return c.json({ items: projectComments(page.items, s), next: page.next });
    });

    api.get('/channels/:id', async (c) => {
        const s    = viewerSettings(c, store);
        const ch   = await content.channel(c.req.param('id'), audienceOf(c, s));
        const tabs = ch.tabs.filter((t) => (t !== 'shorts' || s['show.shorts']) && (t !== 'live' || s['show.live']));

        return c.json({
            ...ch,
            avatar:      s['show.channelAvatars'] ? ch.avatar : undefined,
            subscribers: s['show.subscriberCount'] ? ch.subscribers : undefined,
            tabs,
        });
    });

    api.get('/channels/:id/search', async (c) => {
        const s     = viewerSettings(c, store);
        const aud   = audienceOf(c, s);
        const next  = c.req.query('next');
        const query = (c.req.query('q') ?? '').trim().slice(0, 200);

        if (!next && !query) {
            throw new StreamError('q is required', 400);
        }

        const page = next
            ? await content.more(next, aud)
            : await content.channelSearch(c.req.param('id'), query, aud);

        return c.json(await list(page, s, aud));
    });

    api.get('/channels/:id/:tab', async (c) => {
        const s   = viewerSettings(c, store);
        const tab = c.req.param('tab') as ChannelTab;

        if (!TABS.includes(tab)) {
            throw new StreamError(`tab must be one of: ${TABS.join(', ')}`, 404);
        }

        if ((tab === 'shorts' && !s['show.shorts']) || (tab === 'live' && !s['show.live'])) {
            throw new StreamError(`${tab} are switched off in your settings`, 403, false, `${tab}Off`);
        }

        const next = c.req.query('next');
        const page = next
            ? await content.more(next, audienceOf(c, s))
            : await content.channelTab(c.req.param('id'), tab, audienceOf(c, s));

        return c.json(await list(page, s, audienceOf(c, s)));
    });

    api.get('/playlists/:id', async (c) => {
        const s    = viewerSettings(c, store);
        const next = c.req.query('next');

        if (next) {
            return c.json(await list(await content.more(next, audienceOf(c, s)), s, audienceOf(c, s)));
        }

        const pl = await content.playlist(c.req.param('id'), audienceOf(c, s));

        return c.json({ ...pl, channel: projectChannel(pl.channel, s), ...(await list(pl, s, audienceOf(c, s))) });
    });

    api.get('/img/dearrow/:id/:time', async (c) => {
        requireViewer(c);

        const id   = c.req.param('id');
        const time = Number(c.req.param('time'));

        if (!VIDEO_ID.test(id) || !Number.isFinite(time) || time < 0) {
            return c.body(null, 404);
        }

        return picture(c, () => images.dearrow(id, time));
    });

    api.get('/img/:host{ytimg|yt3}/*', async (c) => {
        requireViewer(c);

        const host = c.req.param('host') as ImageHost;
        const url  = new URL(c.req.url);
        const rest = url.pathname.slice(url.pathname.indexOf(`/img/${host}`) + `/img/${host}`.length) + url.search;

        return picture(c, () => images.get(host, rest));
    });

    return api;
}
