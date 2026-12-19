// /api/v1/me/playlists: each account's saved videos (Watch later and its own playlists).
import { Hono }                from 'hono';
import type { AccountStore }   from '../accounts/store.ts';
import type { ContentService } from '../youtube/content.ts';
import { logger }              from '../log.ts';

import {
    LibraryStore,
    MAX_ITEMS,
    parseTakeoutPlaylist,
    playlistIdOf,
    WATCH_LATER,
    type PlaylistItem,
} from '../library/library.ts';

import { videoThumb, type VideoItem }                from '../youtube/normalize.ts';
import { StreamError }                               from '../streams/types.ts';
import { requireUser, type AppContext, type AppEnv } from './auth.ts';
import { audienceOf, projectItems, viewerSettings }  from './content-routes.ts';

const VIDEO_ID = /^[\w-]{11}$/;
const log      = logger('library');

/**
 * The /api/v1 routes for the viewer's own playlists.
 *
 * @param {AccountStore}   store   The account store
 * @param {LibraryStore}   library The playlists
 * @param {ContentService} content What YouTube has
 *
 * @return {Hono<AppEnv>}
 */
export function createLibraryRoutes(
    store: AccountStore,
    library: LibraryStore,
    content: ContentService,
): Hono<AppEnv> {
    const api = new Hono<AppEnv>();

    const ctx = (c: AppContext) => {
        const v = requireUser(c);
        const s = viewerSettings(c, store);

        if (!s['show.library']) {
            throw new StreamError('saved videos are switched off in your settings', 403, false, 'libraryOff');
        }

        return { userId: v.user.id, s };
    };
    const idParam = (c: AppContext) => {
        const raw = c.req.param('id');

        if (raw === 'watch-later') {
            return library.watchLater(ctx(c).userId);
        }

        const id = Number(raw);

        if (!Number.isInteger(id) || id <= 0) {
            throw new StreamError('invalid playlist id', 400, true);
        }

        return id;
    };
    const videoParam = (c: AppContext) => {
        const id = c.req.param('videoId') ?? '';

        if (!VIDEO_ID.test(id)) {
            throw new StreamError('invalid video id', 400, true);
        }

        return id;
    };
    const body = async (c: AppContext) => (await c.req.json().catch(() => ({}))) as Record<string, any>;

    /**
     * Saves a video with what the page knows about it. A list leaves out what the viewer has hidden (the length, the
     * channel's name): that's looked up afterwards, without holding up the answer.
     */
    const save = (userId: number, id: number, videoId: string, b: Record<string, any>) => {
        library.add(userId, id, {
            videoId,
            title:       b.title,
            channelId:   b.channelId,
            channelName: b.channelName,
            duration:    Number(b.duration),
        });

        if (b.duration && b.channelName) {
            return;
        }

        void content
            .video(videoId, { filter: 'off', locale: { hl: 'en', gl: 'US' } }, {})
            .then((v) =>
                library.complete(videoId, {
                    channelId:   v.channel?.id,
                    channelName: v.channel?.name,
                    duration:    v.duration,
                }),
            )
            .catch((error) => log.debug('saved without its length or channel', { videoId, error }));
    };

    /** Saved items as the same video items search returns, filtered by the viewer's settings. */
    const asVideos = (items: PlaylistItem[], s: Record<string, unknown>) =>
        projectItems(
            items.map((i): VideoItem => ({
                type:      'video',
                id:        i.videoId,
                title:     i.title || (i.unavailable ? 'Unavailable video' : 'Loading title…'),
                channel:   i.channelId ? { id: i.channelId, name: i.channelName || undefined } : undefined,
                duration:  i.duration,
                thumbnail: videoThumb(i.videoId),
            })),
            { ...s, 'show.shorts': true, 'show.live': true },
        );

    api.get('/me/playlists', (c) => {
        const { userId } = ctx(c);

        library.watchLater(userId); // always listed, even when empty

        return c.json(
            library
                .list(userId)
                .map((p) => ({ ...p, thumbnail: p.firstVideoId ? videoThumb(p.firstVideoId) : undefined })),
        );
    });

    api.post('/me/playlists', async (c) => {
        const { userId } = ctx(c);
        const b          = await body(c);
        const p          = library.create(userId, String(b.name ?? ''));

        if (typeof b.videoId === 'string') {
            save(userId, p.id, b.videoId, b);
        }

        return c.json(library.get(userId, p.id), 201);
    });

    /** Copies a public or unlisted YouTube playlist, or adds what's new in it to the copy there is. */
    const copyPlaylist = async (c: AppContext, link: string) => {
        const { userId, s } = ctx(c);
        const source        = playlistIdOf(link);

        // YouTube's own Watch later and Liked videos are private to their owner. A list here ("my-…") isn't YouTube's.
        if (!source || source.startsWith('my-')) {
            throw new StreamError('not a link to a YouTube playlist', 400, true, 'playlistLink');
        }

        const missing = () => new StreamError('no such playlist, or it is private', 404, true, 'playlistPrivate');

        if (/^(WL|LL|LM)$/.test(source)) {
            throw missing();
        }

        const pl = await content.wholePlaylist(source, audienceOf(c, s), MAX_ITEMS).catch((err) => {
            throw err instanceof StreamError && err.status === 404 ? missing() : err;
        });

        if (!pl.videos.length) {
            throw new StreamError('no videos in that playlist', 400, true, 'playlistEmpty');
        }

        const id = library.copyOf(userId, source, pl.title || 'Imported playlist');
        const added = library.addMany(
            id,
            pl.videos.map((v) => ({
                videoId:     v.id,
                title:       v.title,
                channelId:   v.channel?.id,
                channelName: v.channel?.name,
                duration:    v.duration,
            })),
        );

        return c.json({ playlist: library.get(userId, id), found: pl.videos.length, added });
    };

    /** A YouTube playlist's link ({url}), or a Google Takeout playlist CSV; "Watch later" goes into Watch later. */
    api.post('/me/playlists/import', async (c) => {
        const { userId } = ctx(c);
        const b          = await body(c);

        if (typeof b.url === 'string') {
            return copyPlaylist(c, b.url);
        }

        const ids = parseTakeoutPlaylist(String(b.data ?? ''));

        if (!ids.length) {
            throw new StreamError(
                'no video IDs found: expected a Google Takeout playlist CSV',
                400,
                true,
                'noVideoIds',
            );
        }

        const name =
            String(b.name ?? '')
                .replace(/(-videos)?\.csv$/i, '')
                .trim() || 'Imported playlist';
        const id = /^watch[ -]?later$/i.test(name)
            ? library.watchLater(userId)
            : (library.list(userId).find((p) => !p.watchLater && p.name === name)?.id ??
            library.create(userId, name).id);
        const added = library.addMany(
            id,
            ids.map((videoId) => ({ videoId })),
        );

        return c.json({ playlist: library.get(userId, id), found: ids.length, added });
    });

    /** Which playlists hold a video (for the Save menu). */
    api.get('/me/saved/:videoId', (c) => {
        const { userId } = ctx(c);

        return c.json({ playlists: library.containing(userId, videoParam(c)) });
    });

    api.get('/me/playlists/:id', (c) => {
        const { userId, s } = ctx(c);
        const id            = idParam(c);
        const p             = library.get(userId, id);
        const page          = library.items(userId, id, c.req.query('next'));

        return c.json({
            ...p,
            name:     p.watchLater ? WATCH_LATER : p.name,
            items:    asVideos(page.items, s),
            next:     page.next,
            // Only known with a history or resuming on.
            finished: s['privacy.history'] || s['privacy.resume'] ? library.finished(userId, id) : undefined,
        });
    });

    api.patch('/me/playlists/:id', async (c) => {
        const { userId } = ctx(c);

        return c.json(library.rename(userId, idParam(c), String((await body(c)).name ?? '')));
    });

    api.delete('/me/playlists/:id', (c) => {
        const { userId } = ctx(c);

        library.remove(userId, idParam(c));

        return c.body(null, 204);
    });

    /** Empty a playlist: all of it, or (?what=finished) only what the viewer has watched to the end. */
    api.delete('/me/playlists/:id/items', (c) => {
        const { userId } = ctx(c);
        const id         = idParam(c);
        const what       = c.req.query('what');

        if (what !== 'all' && what !== 'finished') {
            throw new StreamError('what must be all or finished', 400);
        }

        return c.json({ removed: library.removeItems(userId, id, what) });
    });

    /** Save a video: the page sends what it knows about it, so little or nothing is fetched from YouTube. */
    api.put('/me/playlists/:id/items/:videoId', async (c) => {
        const { userId } = ctx(c);

        save(userId, idParam(c), videoParam(c), await body(c));

        return c.body(null, 204);
    });

    /** Move a video: before another one ({before: videoId}), or to the end ({}). */
    api.patch('/me/playlists/:id/items/:videoId', async (c) => {
        const { userId } = ctx(c);
        const b          = await body(c);

        library.move(userId, idParam(c), videoParam(c), typeof b.before === 'string' ? b.before : undefined);

        return c.body(null, 204);
    });

    api.delete('/me/playlists/:id/items/:videoId', (c) => {
        const { userId } = ctx(c);

        library.removeItem(userId, idParam(c), videoParam(c));

        return c.body(null, 204);
    });

    return api;
}
