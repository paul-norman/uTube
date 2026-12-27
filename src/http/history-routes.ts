// /api/v1/history: opt-in watch history and resume positions (accounts only).
import { Hono }              from 'hono';
import type { AccountStore } from '../accounts/store.ts';
import { StreamError }       from '../streams/types.ts';

import { playlistPlay, type HistoryItem, type HistoryStore } from '../history/history.ts';

import type { LibraryStore } from '../library/library.ts';

import { requireUser, requireViewer, type AppContext, type AppEnv } from './auth.ts';

import { projectItems, viewerSettings, type Settings } from './content-routes.ts';

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/**
 * Delete whatever a now-switched-off setting collected. Safe to call any time.
 *
 * @param {AccountStore} store   The account store
 * @param {HistoryStore} history The history store
 * @param {number}       userId  The account's ID
 *
 * @return {void}
 */
export function enforceRecordingSettings(store: AccountStore, history: HistoryStore, userId: number): void {
    const s = store.effectiveSettings({ kind: 'user', userId }).values;

    if (!s['privacy.history'] && !s['privacy.resume']) {
        history.clear(userId, 'all');
    } else if (!s['privacy.history']) {
        history.clear(userId, 'history');
    } else if (!s['privacy.resume']) {
        history.clear(userId, 'resume');
    }
}

/**
 * Watched videos as a list shows them: with what the viewer's settings hide left out, and what was watched of each.
 *
 * @param {HistoryItem[]} items The videos
 * @param {Settings}      s     The viewer's settings
 *
 * @return {unknown[]}
 */
function asWatched(items: HistoryItem[], s: Settings): unknown[] {
    return projectItems(items, { ...s, 'show.shorts': true, 'show.live': true }).map((it, i) => ({
        ...it,
        watchedAt: items[i]!.watchedAt,
        progress:  items[i]!.progress,
        finished:  items[i]!.finished,
        again:     items[i]!.again,
        streamed:  items[i]!.streamed,
        playlist:  items[i]!.playlist,
    }));
}

/**
 * The /api/v1 routes for the History and resume positions.
 *
 * @param {AccountStore} store   The account store (for the viewer's privacy settings)
 * @param {HistoryStore} history The history store
 * @param {LibraryStore} library The accounts' playlists (finished videos can leave Watch later)
 *
 * @return {Hono<AppEnv>}
 */
export function createHistoryRoutes(
    store: AccountStore,
    history: HistoryStore,
    library: LibraryStore,
): Hono<AppEnv> {
    const api = new Hono<AppEnv>();
    const videoId = (c: AppContext) => {
        const id = c.req.param('videoId') ?? '';

        if (!VIDEO_ID.test(id)) {
            throw new StreamError('invalid video id', 400);
        }

        return id;
    };

    /** Watched markers for lists: ?ids=a,b,c (up to 100). Empty unless history or resume is on. */
    api.get('/history/progress', (c) => {
        const v = requireViewer(c);

        if (v.kind !== 'user') {
            return c.json({});
        }

        const s = viewerSettings(c, store);

        if (!s['privacy.history'] && !s['privacy.resume']) {
            return c.json({});
        }

        const ids = (c.req.query('ids') ?? '')
            .split(',')
            .filter((x) => VIDEO_ID.test(x))
            .slice(0, 100);

        return c.json(history.watched(v.user.id, ids));
    });

    /** Videos stopped part way through, to continue. Empty unless the positions are kept. */
    api.get('/history/continue', (c) => {
        const v = requireUser(c);
        const s = viewerSettings(c, store);

        return c.json({ items: s['privacy.resume'] ? asWatched(history.unfinished(v.user.id), s) : [] });
    });

    /** The player reports progress here (every ~15 s, on pause, on leaving). A no-op unless enabled. */
    api.post('/history/:videoId', async (c) => {
        const v  = requireViewer(c);
        const id = videoId(c);

        if (v.kind !== 'user') {
            return c.body(null, 204); // guests are never recorded
        }

        const s = viewerSettings(c, store);
        const b = await c.req.json().catch(() => ({}));

        history.record(
            v.user.id,
            id,
            {
                position:    Number(b.position),
                duration:    Number(b.duration),
                title:       b.title,
                channelId:   b.channelId,
                channelName: b.channelName,
                live:        b.live === true,
                finished:    b.finished === true,
                finishAt:    Number(b.finishAt),
                playlist:    playlistPlay(b.playlist),
            },
            {
                history: !!s['privacy.history'],
                resume:  !!s['privacy.resume'],
            },
        );

        // Only once they leave the video: until then it may still be playing from the list.
        if (b.finished === true && b.left === true && s['playback.removeWatched'] && s['show.library']) {
            library.doneWatching(v.user.id, id);
        }

        return c.body(null, 204);
    });

    api.get('/history/:videoId', (c) => {
        const v  = requireViewer(c);
        const id = videoId(c);

        if (v.kind !== 'user' || !viewerSettings(c, store)['privacy.resume']) {
            return c.json({});
        }

        return c.json({ position: history.resumeAt(v.user.id, id) });
    });

    api.get('/history', (c) => {
        const v = requireUser(c);
        const s = viewerSettings(c, store);

        if (!s['privacy.history']) {
            throw new StreamError('watch history is switched off in your settings', 403, false, 'historyOff');
        }

        const page = history.list(v.user.id, c.req.query('next'));

        return c.json({ items: asWatched(page.items, s), next: page.next });
    });

    api.delete('/history/:videoId', (c) => {
        const v    = requireUser(c);
        const id   = videoId(c);
        const what = c.req.query('what') ?? 'all';

        if (what !== 'all' && what !== 'resume') {
            throw new StreamError('what must be all or resume', 400);
        }

        if (what === 'resume') {
            history.forgetPosition(v.user.id, id);
        } else {
            history.remove(v.user.id, id);
        }

        return c.body(null, 204);
    });

    api.delete('/history', (c) => {
        const v    = requireUser(c);
        const what = c.req.query('what') ?? 'all';

        if (what !== 'all' && what !== 'history' && what !== 'resume') {
            throw new StreamError('what must be all, history or resume', 400);
        }

        history.clear(v.user.id, what);

        return c.body(null, 204);
    });

    return api;
}
