import fs                                             from 'node:fs';
import path                                           from 'node:path';
import { CATALOGS }                                   from './i18n/catalogs.ts';
import testPage                                       from '../web/test/index.html';
import appPage                                        from '../web/app/index.html';
import faviconPng                                     from '../web/icons/favicon-32.png' with { type: 'file' };
import icon192                                        from '../web/icons/icon-192.png' with { type: 'file' };
import icon512                                        from '../web/icons/icon-512.png' with { type: 'file' };
import iconMaskable                                   from '../web/icons/icon-maskable-512.png' with { type: 'file' };
// @ts-expect-error: a plain script for the browser, imported as a file (Bun gives its path)
import serviceWorkerFile                              from '../web/sw.js' with { type: 'file' };
import { loadConfig }                                 from './config.ts';
import { LogLevel as GvLogLevel, Logger as GvLogger } from 'googlevideo/utils';
import { AccountStore }                               from './accounts/store.ts';
import { openDatabase, problemStore }                 from './db/db.ts';
import { createApp }                                  from './http/app.ts';
import { setTrustedProxies }                          from './http/auth.ts';
import { installEvaluator, stopEvaluator }            from './js/evaluator.ts';
import { keepProblemsIn, logger, setLogFile, setLogLevel } from './log.ts';
import { setYouTubeProxy }                                 from './net.ts';
import { ServiceBackend, WorkerBackend }                   from './potoken/backends.ts';
import { MinterManager }                                   from './potoken/manager.ts';
import { StreamService }                                   from './streams/service.ts';
import { APP_NAME, VERSION }                               from './version.ts';
import { CommunityService }                                from './community/community.ts';
import { SubscriptionService }                             from './subscriptions/service.ts';
import { HistoryStore }                                    from './history/history.ts';
import { LibraryStore, TitleFiller }                       from './library/library.ts';
import { ContentService }                                  from './youtube/content.ts';
import { ImageProxy }                                      from './youtube/images.ts';
import { YouTubeSessions }                                 from './youtube/sessions.ts';

const log = logger('main');

let config;

try {
    config = loadConfig();
} catch (err) {
    console.error(`${APP_NAME}: ${err instanceof Error ? err.message : err}\nTry --help.`);
    process.exit(2);
}

if (config.command) {
    const { doctor, healthcheck } = await import('./doctor.ts');
    setYouTubeProxy(config.proxy);
    process.exit(config.command === 'doctor' ? await doctor(config) : await healthcheck(config));
}
setLogLevel(config.logLevel);

if (config.logFile) {
    try {
        setLogFile(config.logFile, config.logFileFull);
    } catch (err) {
        console.error(`${APP_NAME}: can't write the log file: ${err instanceof Error ? err.message : err}`);
        process.exit(2);
    }
}
// googlevideo (SABR) logs to the console itself: everything at debug, otherwise warnings and errors.
GvLogger.getInstance().setLogLevels(
    ...(config.logLevel === 'debug' ? [GvLogLevel.ALL] : [GvLogLevel.WARN, GvLogLevel.ERROR]),
);
setYouTubeProxy(config.proxy);
setTrustedProxies(config.trustedProxies);

fs.mkdirSync(config.dataDir, { recursive: true });
const cacheDir = path.join(config.dataDir, 'cache', 'sabr');
fs.rmSync(cacheDir, { recursive: true, force: true }); // stream cache doesn't survive a restart
fs.mkdirSync(cacheDir, { recursive: true });

installEvaluator();
const sessions = new YouTubeSessions(config.dataDir);
const minters = new MinterManager(
    config.potokenService ? new ServiceBackend(config.potokenService, config.potokenServiceToken) : new WorkerBackend(),
);
const service = new StreamService({ sessions, minters, cacheDir, sourceOrder: config.sourceOrder });
let db: ReturnType<typeof openDatabase>;

try {
    db = openDatabase(path.join(config.dataDir, 'utube.db'));
} catch (err) {
    log.error('could not open the database', { error: err });
    process.exit(1);
}
keepProblemsIn(problemStore(db));
const store = new AccountStore(db);
const setup = { code: null as string | null };

if (store.userCount() === 0) {
    // Whoever has the log can create the first admin; someone who merely reaches the port can't.
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    setup.code = Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => alphabet[b % alphabet.length]).join('');
}
const pruneTimer = setInterval(() => store.pruneExpiredSessions(), 3600_000);
pruneTimer.unref();
const content         = new ContentService(sessions, service);
const images          = new ImageProxy(path.join(config.dataDir, 'cache', 'img'));
const imagePruneTimer = setInterval(() => images.prune(), 3600_000);
imagePruneTimer.unref();
const community = new CommunityService();
const subs      = new SubscriptionService(db);
subs.dropOrphans();
subs.start();
const history = new HistoryStore(db);
const library = new LibraryStore(db);
// Imported playlists arrive as bare video IDs: titles are looked up slowly in the background.
const titleFiller = new TitleFiller(library, async (id) => {
    const v = await content.video(id, { filter: 'off', locale: { hl: 'en', gl: 'US' } }, {});

    return { title: v.title, channelId: v.channel?.id, channelName: v.channel?.name, duration: v.duration };
});
titleFiller.start();
const APP_PATHS = [
    '/',
    '/results',
    '/watch',
    '/shorts/*',
    '/channel/*',
    '/playlist',
    '/feed/*',
    '/settings',
    '/login',
    '/setup',
    '/account',
    '/admin',
    '/share',
];

// Installable app (PWA): the manifest, its icons, and the service worker (web/sw.js).
const WEB_MANIFEST = JSON.stringify({
    name:             APP_NAME === 'utube' ? 'μTube' : APP_NAME,
    short_name:       'μTube',
    description:      'Your self-hosted YouTube front end',
    id:               '/',
    start_url:        '/',
    scope:            '/',
    display:          'standalone',
    background_color: '#0f0f0f',
    theme_color:      '#0f0f0f',
    icons: [
        { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
        { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
        { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
    // Android: "Share" a YouTube link from another app to μTube.
    share_target: { action: '/share', method: 'GET', params: { title: 'title', text: 'text', url: 'url' } },
});
const SERVICE_WORKER = (await Bun.file(serviceWorkerFile as string).text()).replaceAll('%VERSION%', VERSION);

/**
 * A route handler serving one of the embedded PNG icons, cached for a week.
 *
 * @param {string} file The embedded file's path
 *
 * @return {(() => Response)}
 */
const png =
    (file: string): (() => Response) =>
    () =>
        new Response(Bun.file(file), {
            headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=604800' },
        });
const app = createApp({ service, minters, store, setup, content, images, community, subs, history, library });

let server: ReturnType<typeof Bun.serve>;

/** Development mode (UTUBE_DEV=1): Bun's dev server for the web app, and the streaming test page at /test. */
const DEV = process.env.UTUBE_DEV === '1';

try {
    server = Bun.serve({
        hostname:    config.host,
        port:        config.port,
        idleTimeout: 120, // seconds; range requests can wait up to 45 s for SABR data
        reusePort:   false, // a second copy on the same port must fail, not silently share it
        development: DEV,
        // The web app's own paths (mirroring YouTube's); everything else goes to the API router.
        routes: {
            ...Object.fromEntries(APP_PATHS.map((p) => [p, appPage] as const)),
            // The developers' streaming test page: only with UTUBE_DEV=1.
            ...Object.fromEntries(DEV ? [['/test', testPage] as const] : []),
            // For clients that ask for /favicon.ico without reading the page's <link rel="icon">.
            '/favicon.ico':                 png(faviconPng),
            '/icons/icon-192.png':          png(icon192),
            '/icons/icon-512.png':          png(icon512),
            '/icons/icon-maskable-512.png': png(iconMaskable),
            '/manifest.webmanifest': () =>
                new Response(WEB_MANIFEST, {
                    headers: { 'content-type': 'application/manifest+json', 'cache-control': 'public, max-age=3600' },
                }),
            // The web app's translations; the browser checks for a newer copy each time.
            '/i18n/:file': (req: Request & { params: { file: string } }) => {
                const text = CATALOGS.get(req.params.file.replace(/\.json$/, ''));

                return text
                    ? new Response(text, {
                        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' },
                    })
                    : new Response('{"error":"not found"}', { status: 404 });
            },
            // Never cached by the browser itself, so a new μTube version's worker is picked up at once.
            '/sw.js': () =>
                new Response(SERVICE_WORKER, {
                    headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' },
                }),
        },
        fetch: (req, srv) => app.fetch(req, { ip: srv.requestIP(req)?.address }),
    });
} catch (err) {
    const inUse = (err as { code?: string }).code === 'EADDRINUSE';
    log.error(
        inUse
            ? `port ${config.port} on ${config.host} is already in use (is another copy running?)`
            : 'could not start the HTTP server',
        { error: err },
    );
    process.exit(1);
}

log.info(`${APP_NAME} ${VERSION} listening`, {
    url:      `http://${server.hostname}:${server.port}/`,
    dataDir:  config.dataDir,
    proxy:    config.proxy ? 'on' : 'off',
    sources:  config.sourceOrder,
    poTokens: config.potokenService ? `browser service at ${config.potokenService}` : 'jsdom (built in)',
});

if (setup.code) log.info(`no accounts yet: create the first admin with setup code ${setup.code}`);

/**
 * Stops everything cleanly and exits.
 *
 * @param {string} signal The signal received, for the log
 *
 * @return {void}
 */
function shutdown(signal: string): void {
    log.info('shutting down', { signal });
    service.close();
    minters.stop();
    stopEvaluator();
    subs.stop();
    titleFiller.stop();
    void server.stop(true);
    db.close();
    process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
