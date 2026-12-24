// HTTP API.
//   GET  /healthz                                   app name + version, for health checks
//   /api/v1/...                                     accounts, settings, admin (see v1.ts, docs/api.md)
//   GET  /api/v0/manifest/:videoId?source=auto      DASH manifest (auto | plain | sabr); &audio=1: sound only
//   GET  /api/v0/stream/:videoId/:source/:key       byte ranges of one format (Range header)
//   GET  /api/v0/live/:videoId/master.m3u8          live HLS (see live.ts); ?audio=1: sound only
//   GET  /api/v0/status                             diagnostics (admins)
//   GET  /speaker/:name                             sound for a speaker, which can't sign in: the name is the key
// Everything under /api needs a signed-in user or an allowed guest, except the sign-in routes.
import { Hono, type Context }              from 'hono';
import { bodyLimit }                       from 'hono/body-limit';
import { AccountError, type AccountStore } from '../accounts/store.ts';

import { csrfMiddleware, requireAdmin, requireViewer, viewerMiddleware, type AppEnv } from './auth.ts';

import { createV1, type SetupState }                       from './v1.ts';
import { createContentRoutes, filterOf, viewerSettings }   from './content-routes.ts';
import type { ContentService }                             from '../youtube/content.ts';
import type { ImageProxy }                                 from '../youtube/images.ts';
import type { CommunityService }                           from '../community/community.ts';
import type { SubscriptionService }                        from '../subscriptions/service.ts';
import { createSubscriptionRoutes }                        from './subscription-routes.ts';
import type { HistoryStore }                               from '../history/history.ts';
import { createHistoryRoutes, enforceRecordingSettings }   from './history-routes.ts';
import type { LibraryStore }                               from '../library/library.ts';
import { createLibraryRoutes }                             from './library-routes.ts';
import { createDesktopRoutes }                             from './desktop-routes.ts';
import { createTvRoutes }                                  from './tv-routes.ts';
import { createSpeakerRoutes }                             from './speaker-routes.ts';
import type { SpeakerLinks }                               from '../speakers/links.ts';
import type { SpeakerService }                             from '../speakers/service.ts';
import type { SpeakerSessions }                            from '../speakers/sessions.ts';
import { testSound }                                       from '../speakers/test-sound.ts';
import { openAac }                                         from '../streams/aac.ts';
import { TvLinks }                                         from '../accounts/tv-links.ts';
import type { DesktopControl }                             from '../desktop/server-settings.ts';
import { logFile, logger, recentProblems }                 from '../log.ts';
import type { MinterManager }                              from '../potoken/manager.ts';
import { stats }                                           from '../stats.ts';
import { buildMpd }                                        from '../streams/manifest.ts';
import { CaptionService }                                  from '../streams/captions.ts';
import { Downloads }                                       from '../streams/download.ts';
import { LiveService }                                     from '../streams/live.ts';
import type { StreamService }                              from '../streams/service.ts';
import { StreamError, type SourceChoice, type SourceName } from '../streams/types.ts';
import { APP_NAME, VERSION }                               from '../version.ts';

const log      = logger('http');
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/**
 * A stream, passed on as it is.
 *
 * @param {ReadableStream<Uint8Array>} body     The stream
 * @param {(error: unknown) => void}   onBroken Told when it fails before its end
 *
 * @return {ReadableStream<Uint8Array>}
 */
function watched(body: ReadableStream<Uint8Array>, onBroken: (error: unknown) => void): ReadableStream<Uint8Array> {
    const reader = body.getReader();

    return new ReadableStream<Uint8Array>(
        {
            async pull(out) {
                try {
                    const { done, value } = await reader.read();

                    return done ? out.close() : out.enqueue(value);
                } catch (error) {
                    onBroken(error);

                    throw error;
                }
            },
            cancel: (reason) => reader.cancel(reason),
        },
        { highWaterMark: 0 },
    );
}

/**
 * Reads a Range header for a file of a known size: the whole file when there is none.
 *
 * @param {string | undefined} header The Range header
 * @param {number}             size   The file's size
 *
 * @return {{ start: number; end: number; partial: boolean } | null} The range, or null when it can't be satisfied
 */
function parseRange(header: string | undefined, size: number): { start: number; end: number; partial: boolean } | null {
    if (!header) {
        return { start: 0, end: size - 1, partial: false };
    }

    const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());

    if (!m || (!m[1] && !m[2])) {
        return null;
    }

    let start: number;
    let end: number;

    if (!m[1]) {
        start = Math.max(0, size - Number(m[2])); // suffix: the last N bytes
        end = size - 1;
    } else {
        start = Number(m[1]);
        end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    }

    if (start > end || start >= size) {
        return null;
    }

    return { start, end, partial: true };
}

/**
 * The `:videoId` route parameter, checked.
 *
 * @param {Context<AppEnv>} c The request context
 *
 * @return {string}
 *
 * @throws {StreamError} When it isn't a valid video ID
 */
function videoIdParam(c: Context<AppEnv>): string {
    const id = c.req.param('videoId') ?? '';

    if (!VIDEO_ID.test(id)) {
        throw new StreamError('invalid video id', 400);
    }

    return id;
}

/** Everything the HTTP app needs. */
export interface AppDeps {
    service:   StreamService;
    minters:   MinterManager;
    store:     AccountStore;
    setup:     SetupState;
    content:   ContentService;
    images:    ImageProxy;
    community: CommunityService;
    subs:      SubscriptionService;
    history:   HistoryStore;
    library:   LibraryStore;
    speakers:  SpeakerService;
    sessions:  SpeakerSessions;
    links:     SpeakerLinks;
    /** Windows desktop mode's Server section, when running in it. */
    desktop?:  DesktopControl;
}

/**
 * The whole HTTP app: streams, manifests, live, captions, downloads, the API and the status endpoints.
 *
 * @param {AppDeps} deps Everything the app needs
 *
 * @return {Hono<AppEnv>}
 */
export function createApp({
    service,
    minters,
    store,
    setup,
    content,
    images,
    community,
    subs,
    history,
    library,
    speakers,
    sessions,
    links,
    desktop,
}: AppDeps): Hono<AppEnv> {
    const app     = new Hono<AppEnv>();
    const tvLinks = new TvLinks();

    app.get('/healthz', (c) => c.json({ app: APP_NAME, version: VERSION, status: 'ok' }));

    app.use('/api/*', viewerMiddleware(store), csrfMiddleware());

    // A HEAD request runs the GET handler, but nothing reads what it opened (a download, say): that's let go of here.
    app.use('/api/*', async (c, next) => {
        await next();

        if (c.req.raw.method === 'HEAD') {
            await c.res.body?.cancel().catch(() => {});
        }
    });

    const smallBodies = bodyLimit({
        maxSize: 256 * 1024,
        onError: (c) => c.json({ error: 'request body too large' }, 413),
    });

    const lists = bodyLimit({
        maxSize: 2 * 1024 * 1024,
        onError: (c) => c.json({ error: 'request body too large' }, 413),
    });

    // Imports have their own, larger limit; what's played on speakers may come with a long playlist.
    app.use('/api/v1/*', (c, next) => {
        if (c.req.path === '/api/v1/subscriptions/import') {
            return next();
        }

        return c.req.path.startsWith('/api/v1/speakers/sessions') ? lists(c, next) : smallBodies(c, next);
    });
    app.route(
        '/api/v1',
        createV1(store, setup, { settingsChanged: (userId) => enforceRecordingSettings(store, history, userId) }),
    );
    app.route('/api/v1', createHistoryRoutes(store, history, library));

    if (desktop) {
        app.route('/api/v1', createDesktopRoutes(desktop));
    }

    app.route('/api/v1', createLibraryRoutes(store, library, content));
    app.route('/', createTvRoutes(store, tvLinks));
    app.route('/api/v1', createContentRoutes(store, content, images, community));
    app.route('/api/v1', createSubscriptionRoutes(store, subs, content, community));

    /** Filtered accounts (children) may only play what their filter allows, however they got the ID. */
    const captions  = new CaptionService();
    const downloads = new Downloads(service);
    const live      = new LiveService((id, fresh) => service.liveUrl(id, fresh));
    const checkPlayable = (c: Context<AppEnv>, videoId: string) =>
        content.checkAllowed(videoId, filterOf(viewerSettings(c, store)));

    /** A video's title, from the answer the player already has ('' when there's none). */
    const titleOf = (videoId: string): Promise<string> =>
        service
            .playerInfo(videoId)
            .then((p) => p.info.basic_info.title ?? '')
            .catch(() => '');

    app.route('/api/v1', createSpeakerRoutes({ speakers, sessions }));

    /** A caption track as WebVTT; fetched from YouTube only when a viewer turns captions on. */
    app.get('/api/v0/captions/:videoId/:track{[0-9]+\\.vtt}', async (c) => {
        requireViewer(c);

        const videoId = videoIdParam(c);

        await checkPlayable(c, videoId);

        const set   = await service.streamSet(videoId, 'auto'); // the cached set: no request to YouTube
        const id    = Number(c.req.param('track')!.replace('.vtt', ''));
        const track = set.captions?.find((t) => t.id === id);

        if (!track) {
            throw new StreamError('no such caption track', 404, true);
        }

        return c.body(await captions.vtt(videoId, track), 200, {
            'content-type':  'text/vtt; charset=utf-8',
            'cache-control': 'private, max-age=3600',
        });
    });

    /** Downloads to the viewer's device (setting playback.download; children are locked out). */
    const checkDownload = async (c: Context<AppEnv>) => {
        requireViewer(c);

        if (!viewerSettings(c, store)['playback.download']) {
            throw new StreamError('downloads are switched off for this account', 403, true, 'downloadsOff');
        }

        const videoId = videoIdParam(c);

        await checkPlayable(c, videoId);

        return videoId;
    };

    app.get('/api/v0/download/:videoId', async (c) => {
        const videoId = await checkDownload(c);

        return c.json(await downloads.options(videoId)); // from the set the player already has
    });

    app.get('/api/v0/download/:videoId/:option{[0-9]+(\\+[0-9]+)?}', async (c) => {
        const videoId = await checkDownload(c);
        const d       = await downloads.open(videoId, c.req.param('option')!, c.req.raw.signal);
        const title   = await titleOf(videoId);
        const name    = `${fileName(title) || videoId}.${d.ext}`;

        return c.body(d.body, 200, {
            'content-type':   d.mimeType,
            'content-length': String(d.length),
            'content-disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'")}"; ` +
                `filename*=UTF-8''${encodeURIComponent(name)}`,
            'cache-control': 'no-store',
        });
    });

    /** Live streams (setting show.live): HLS, every link pointing back here (see live.ts). */
    const checkLive = async (c: Context<AppEnv>) => {
        requireViewer(c);

        if (!viewerSettings(c, store)['show.live']) {
            throw new StreamError('live streams are switched off in your settings', 403, true, 'liveOff');
        }

        const videoId = videoIdParam(c);

        await checkPlayable(c, videoId);

        return videoId;
    };
    const HLS = { 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'no-store' };

    app.get('/api/v0/live/:videoId/master.m3u8', async (c) =>
        c.body(await live.master(await checkLive(c), c.req.query('audio') === '1'), 200, HLS),
    );

    app.get('/api/v0/live/:videoId/:n{[0-9]+\\.m3u8}', async (c) => {
        const videoId = await checkLive(c);

        return c.body(await live.playlist(videoId, Number.parseInt(c.req.param('n')!)), 200, HLS);
    });

    app.get('/api/v0/live/:videoId/:n{[0-9]+}/:seq{[0-9]+\\.(ts|aac)}', async (c) => {
        const videoId = await checkLive(c);
        const seq     = c.req.param('seq')!;
        const res     = await live.segment(videoId, Number(c.req.param('n')), Number.parseInt(seq), c.req.raw.signal);

        return c.body(res.body as ReadableStream<Uint8Array>, 200, {
            'content-type':  seq.endsWith('.aac') ? 'audio/aac' : 'video/mp2t',
            'cache-control': 'private, max-age=3600',
        });
    });

    app.get('/api/v0/manifest/:videoId', async (c) => {
        requireViewer(c);

        const videoId = videoIdParam(c);

        await checkPlayable(c, videoId);

        const choice = (c.req.query('source') ?? 'auto') as SourceChoice;

        if (!['auto', 'plain', 'sabr'].includes(choice)) {
            throw new StreamError('source must be auto, plain or sabr', 400);
        }

        const started = Date.now();
        const full    = await service.streamSet(videoId, choice);

        log.info('manifest', {
            videoId,
            asked:  choice,
            source: full.source,
            client: full.client,
            ms:     Date.now() - started,
        });

        // ?audio=1: sound only, so no video is fetched from YouTube at all.
        const set =
            c.req.query('audio') === '1' ? { ...full, formats: full.formats.filter((f) => f.kind === 'audio') } : full;
        // Relative URLs, so it keeps working behind a reverse proxy under any path prefix.
        const mpd = buildMpd(
            set,
            (f) => `../stream/${videoId}/${set.source}/${encodeURIComponent(f.key)}`,
            (id) => `../captions/${videoId}/${id}.vtt`,
        );

        return c.body(mpd, 200, {
            'content-type':   'application/dash+xml',
            'cache-control':  'no-store',
            'x-utube-source': set.source,
            'x-utube-client': set.client,
        });
    });

    app.on(['GET', 'HEAD'], '/api/v0/stream/:videoId/:source/:key', async (c) => {
        requireViewer(c);

        const videoId = videoIdParam(c);

        await checkPlayable(c, videoId);

        const source = c.req.param('source') as SourceName;

        if (source !== 'plain' && source !== 'sabr') {
            throw new StreamError('unknown source', 404);
        }

        const fmt   = await service.format(videoId, source, c.req.param('key'));
        const range = parseRange(c.req.header('range'), fmt.contentLength);

        if (!range) {
            return c.body(null, 416, { 'content-range': `bytes */${fmt.contentLength}` });
        }

        const headers: Record<string, string> = {
            'content-type':   fmt.mimeType,
            'accept-ranges':  'bytes',
            'content-length': String(range.end - range.start + 1),
            'cache-control':  'private, max-age=3600',
        };

        if (range.partial) {
            headers['content-range'] = `bytes ${range.start}-${range.end}/${fmt.contentLength}`;
        }

        const status = range.partial ? 206 : 200;

        if (c.req.method === 'HEAD') {
            return c.body(null, status, headers);
        }

        // So that the player doesn't take YouTube's wait before a new stream for a slow connection.
        const waited = (ms: number) => {
            headers['x-utube-waited'] = String(ms);
        };
        const body = await service.open(videoId, source, fmt, range.start, range.end, c.req.raw.signal, waited);

        return c.body(body, status, headers);
    });

    /**
     * Sound for a speaker, outside /api as it can't sign in: the link's name is the only key (see links.ts). Whether
     * the account may play the video is checked before a link is made.
     */
    app.on(['GET', 'HEAD'], '/speaker/:name', async (c) => {
        const link = links.use(c.req.param('name'));

        if (!link) {
            return c.json({ error: 'not found' }, 404);
        }

        const headers: Record<string, string> = { 'content-type': link.mime, 'cache-control': 'no-store' };

        if (link.sound.kind === 'test') {
            const wav   = testSound();
            const range = parseRange(c.req.header('range'), wav.length);

            if (!range) {
                return c.body(null, 416, { 'content-range': `bytes */${wav.length}` });
            }

            headers['accept-ranges']  = 'bytes';
            headers['content-length'] = String(range.end - range.start + 1);

            if (range.partial) {
                headers['content-range'] = `bytes ${range.start}-${range.end}/${wav.length}`;
            }

            const status = range.partial ? 206 : 200;

            return c.req.method === 'HEAD'
                ? c.body(null, status, headers)
                : c.body(wav.slice(range.start, range.end + 1), status, headers);
        }

        headers['accept-ranges'] = 'bytes';

        if (c.req.method === 'HEAD') {
            return c.body(null, 200, headers);
        }

        // A speaker reads as it plays, and may hold minutes of sound before it reads again.
        c.env?.keepOpen?.();

        // After a pause it asks for the rest, from the byte it had got to.
        const rest       = /^bytes=(\d+)-$/.exec(c.req.header('range') ?? '');
        const from       = Number(rest?.[1] ?? 0);
        const { signal } = c.req.raw;
        const broken = (error: unknown) => {
            if (!signal.aborted) {
                log.warn('the sound for a speaker broke off', { error });
                link.failed = true; // its session starts it again
            }
        };
        const { body, length } = await openAac(service, link.sound, from, signal).catch((error) => {
            broken(error);

            throw error;
        });

        Object.assign(link, { failed: false, opened: true });
        log.info('a speaker fetches its sound', { from, length });

        headers['content-length'] = String(length - from);

        if (rest) {
            headers['content-range'] = `bytes ${from}-${length - 1}/${length}`;
        }

        return c.body(watched(body, broken), rest ? 206 : 200, headers);
    });

    /** Raw diagnostics: admins only, and without video IDs (counts, not what anyone watches). */
    app.get('/api/v0/status', (c) => {
        requireAdmin(c);

        return c.json(
            withoutVideoIds({
                app:           APP_NAME,
                version:       VERSION,
                uptimeSecs:    Math.round((Date.now() - stats.startedAt) / 1000),
                minter:        minters.status(),
                streams:       service.status(),
                content:       content.status(),
                subscriptions: subs.status(),
                downloads:     downloads.status(),
                live:          live.status(),
                counters:      stats,
            }),
        );
    });

    /** The admin status page: a summary in counts. */
    app.get('/api/v1/admin/status', (c) => {
        requireAdmin(c);

        const streams  = service.status();
        const sabr     = streams.sabr;
        const fetchers = sabr.reduce((n, v) => n + v.fetchers.filter((f) => f && !f.stopped && !f.done).length, 0);

        return c.json({
            version:    VERSION,
            uptimeSecs: Math.round((Date.now() - stats.startedAt) / 1000),
            playback: {
                ...stats.manifests,
                bytesServed: { direct: stats.plain.bytesServed, sabr: stats.sabr.bytesServed },
            },
            direct: {
                resolved:    stats.plain.resolved,
                failed:      stats.plain.failed,
                upstream403: stats.plain.upstream403,
                refreshes:   stats.plain.refreshes,
            },
            sabr: {
                resolved:        stats.sabr.resolved,
                failed:          stats.sabr.failed,
                fetcherRestarts: stats.sabr.fetcherRestarts,
            },
            poTokens: { ...minters.status(), ...stats.potoken },
            active: {
                directVideos:       streams.plain.length,
                directBrokenVideos: streams.plainBroken.length,
                sabrVideos:         sabr.length,
                sabrFetchers:       fetchers,
                sabrCacheMB:        +sabr.reduce((n, v) => n + v.files.reduce((m, f) => m + f.heldMB, 0), 0).toFixed(1),
                liveStreams:        live.status().streams.length,
                downloads:          downloads.status().running,
                maxDownloads:       downloads.status().max,
            },
            content:       content.status(),
            subscriptions: subs.status(),
            problems:      recentProblems(),
            logFile:       logFile(),
        });
    });

    app.notFound((c) => c.json({ error: 'not found' }, 404));

    // An error's code and values, when it has them, let the web app show the message in the viewer's language.
    const body = (err: AccountError | StreamError) => ({
        error: err.message,
        ...(err.code ? { code: err.code } : {}),
        ...(err.params ? { params: err.params } : {}),
    });

    app.onError((err, c) => {
        if (err instanceof AccountError) {
            return c.json(body(err), err.status);
        }

        if (err instanceof StreamError) {
            if (err.status === 499) {
                return c.body(null, 400);
            }

            if (err.status >= 500) {
                log.warn('request failed', { path: logPath(c.req.path), status: err.status, error: err.message });
            }

            return c.json(body(err), err.status as 400);
        }

        log.error('unexpected error', {
            path:  logPath(c.req.path),
            error: err,
            stack: err.stack?.split('\n')[1]?.trim(),
        });

        return c.json({ error: 'internal error' }, 500);
    });

    return app;
}

/**
 * A request's path as the log may keep it: a speaker's link without its name, which is its key.
 *
 * @param {string} path The path
 *
 * @return {string}
 */
const logPath = (path: string): string => (path.startsWith('/speaker/') ? '/speaker/...' : path);

/**
 * A copy without `videoId` fields, so diagnostics never say what anyone watched.
 *
 * @template T The value's type
 * @param {T} value The value
 *
 * @return {T}
 */
export function withoutVideoIds<T>(value: T): T {
    if (Array.isArray(value)) {
        return value.map(withoutVideoIds) as T;
    }

    if (value && typeof value === 'object' && value.constructor === Object) {
        return Object.fromEntries(
            Object.entries(value)
                .filter(([k]) => k !== 'videoId')
                .map(([k, v]) => [k, withoutVideoIds(v)]),
        ) as T;
    }

    return value;
}

/**
 * A title as a file name that every system accepts.
 *
 * @param {string} title The video's title
 *
 * @return {string}
 */
export function fileName(title: string): string {
    return title
        .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^\.+|\.+$/g, '')
        .slice(0, 150)
        .trim();
}
