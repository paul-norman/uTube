import fs   from 'node:fs';
import path from 'node:path';

import { LogLevel as GvLogLevel, Logger as GvLogger } from 'googlevideo/utils';

import testPage          from '../web/test/index.html';
import appPage           from '../web/app/index.html';
import faviconPng        from '../web/icons/favicon-32.png' with { type: 'file' };
import icon192           from '../web/icons/icon-192.png' with { type: 'file' };
import icon512           from '../web/icons/icon-512.png' with { type: 'file' };
import iconMaskable      from '../web/icons/icon-maskable-512.png' with { type: 'file' };
// @ts-expect-error: a plain script for the browser, imported as a file (Bun gives its path)
import serviceWorkerFile from '../web/sw.js' with { type: 'file' };

import { AccountStore }                    from './accounts/store.ts';
import { CommunityService }                from './community/community.ts';
import { loadConfig, type Config }         from './config.ts';
import { openDatabase, problemStore }      from './db/db.ts';
import { HistoryStore }                    from './history/history.ts';
import { createApp }                       from './http/app.ts';
import { setTrustedProxies }               from './http/auth.ts';
import { CATALOGS }                        from './i18n/catalogs.ts';
import { installEvaluator, stopEvaluator } from './js/evaluator.ts';
import { LibraryStore, TitleFiller }       from './library/library.ts';
import { SpeakerLinks }                    from './speakers/links.ts';
import { SpeakerService }                  from './speakers/service.ts';
import { Listening }                       from './speakers/listening.ts';
import { SpeakerSessions }                 from './speakers/sessions.ts';
import { Sonos }                           from './speakers/sonos.ts';
import { setYouTubeProxy }                 from './net.ts';
import { ServiceBackend, WorkerBackend }   from './potoken/backends.ts';
import { MinterManager }                   from './potoken/manager.ts';
import { StreamService }                   from './streams/service.ts';
import { SubscriptionService }             from './subscriptions/service.ts';
import { APP_NAME, VERSION }               from './version.ts';
import { ContentService }                  from './youtube/content.ts';
import { ImageProxy }                      from './youtube/images.ts';
import { YouTubeSessions }                 from './youtube/sessions.ts';

import {
    AUTOSTART_FLAG,
    Tray,
    desktopControl,
    desktopDataDir,
    isDesktopLaunch,
    relaunch,
    showError,
    signalRunningCopy,
    trayMenu,
    windowsLanguage,
} from './desktop/desktop.ts';
import { DEFAULT_SERVER, FALLBACK_PORTS, lanAddresses, readServerSettings } from './desktop/server-settings.ts';
import {
    keepProblemsIn,
    logger,
    setConsoleOutput,
    setLogFile,
    setLogLevel,
} from './log.ts';

const log = logger('main');

/** How long after starting the browser service (if any) is checked: long enough for Compose to have started it too. */
const BROWSER_CHECK_DELAY_MS = 10_000;

/** Windows desktop mode (μTube.exe double-clicked): a tray icon and no console. See desktop/desktop.ts. */
const DESKTOP = isDesktopLaunch(process.argv.slice(2), process.env, process.platform, process.execPath);

if (DESKTOP) {
    setConsoleOutput(false);

    // Double-clicked again: the copy already running opens the browser, and this one leaves.
    if (signalRunningCopy()) {
        process.exit(0);
    }
}

/**
 * Stops μTube before it has started, saying why: on the console, or in desktop mode (which has none) in a message box.
 *
 * @param {string}  message        What went wrong
 * @param {number}  code           The exit code
 * @param {boolean} [logged=false] Already in the log (and so on the console)
 *
 * @return {never}
 */
function fail(message: string, code: number, logged: boolean = false): never {
    if (!logged && !DESKTOP) {
        console.error(`${APP_NAME}: ${message}`);
    }

    if (DESKTOP) {
        showError(message);
    }

    process.exit(code);
}

/**
 * Whether a folder exists.
 *
 * @param {string} dir The folder
 *
 * @return {boolean}
 */
const isDir = (dir: string): boolean => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() ?? false;

/** Desktop mode's data folder, and the port and network setting chosen on the admin page (its Server section). */
const desktopDir = DESKTOP ? desktopDataDir(process.execPath, process.env, isDir) : '';
const chosen     = DESKTOP ? readServerSettings(desktopDir) : DEFAULT_SERVER;

let config: Config;

try {
    config = DESKTOP
        ? loadConfig([], {
            // Its own defaults, which the environment can still override.
            UTUBE_DATA_DIR: desktopDir,
            UTUBE_LOG_FILE: path.join('logs', 'utube.log'),
            UTUBE_PORT:     String(chosen.port),
            UTUBE_HOST:     chosen.lan ? '0.0.0.0' : '127.0.0.1',
            ...process.env,
        })
        : loadConfig();
} catch (err) {
    fail(`${err instanceof Error ? err.message : err}${DESKTOP ? '' : '\nTry --help.'}`, 2);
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
        fail(`can't write the log file: ${err instanceof Error ? err.message : err}`, 2);
    }
}

// googlevideo (SABR) logs to the console itself: everything at debug, otherwise warnings and errors.
GvLogger.getInstance().setLogLevels(
    ...(config.logLevel === 'debug' ? [GvLogLevel.ALL] : [GvLogLevel.WARN, GvLogLevel.ERROR]),
);
setYouTubeProxy(config.proxy);
setTrustedProxies(config.trustedProxies);

fs.mkdirSync(config.dataDir, { recursive: true });

// Desktop mode may start from a network path (a download folder on a NAS, say), which some programs it starts
// can't use as their working folder.
if (DESKTOP) {
    process.chdir(config.dataDir);
}

const cacheDir = path.join(config.dataDir, 'cache', 'sabr');

fs.rmSync(cacheDir, { recursive: true, force: true }); // stream cache doesn't survive a restart
fs.mkdirSync(cacheDir, { recursive: true });

installEvaluator();

const sessions = new YouTubeSessions(config.dataDir);
const browser  = config.potokenService
    ? new ServiceBackend(config.potokenService, config.potokenServiceToken)
    : undefined;
const minters = new MinterManager(browser ?? new WorkerBackend());
const service = new StreamService({ sessions, minters, cacheDir, sourceOrder: config.sourceOrder });
let db: ReturnType<typeof openDatabase>;

try {
    db = openDatabase(path.join(config.dataDir, 'utube.db'));
} catch (err) {
    log.error('could not open the database', { error: err });

    // SQLite can't lock its files on a network share (\\server\share), so it reports them as locked.
    const shared = /locked|busy/i.test(String(err)) && /^(\\\\|\/\/)/.test(config.dataDir);
    const hint   = shared ? `\n\nThe data folder is on a network share (${config.dataDir}): use a local folder.` : '';

    fail(`could not open the database: ${err instanceof Error ? err.message : err}${hint}`, 1, true);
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
const subs      = new SubscriptionService(db, undefined, (id) => content.channelLengths(id));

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

const links = new SpeakerLinks();
const speakers = new SpeakerService({
    db,
    links,
    drivers: { sonos: new Sonos() },
    // Inside a container, its own addresses mean nothing to a speaker.
    addresses: () =>
        config.host === '127.0.0.1' || fs.existsSync('/.dockerenv')
            ? []
            : lanAddresses().map((a) => `http://${a}:${server.port}`),
});

const speakerSessions = new SpeakerSessions({
    speakers,
    links,
    listening: new Listening({ store, streams: service, content, community, history, library }),
});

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
        // ?v: Android's browser looks for a changed icon in an installed app only under a new address.
        { src: '/icons/icon-maskable-512.png?v=2', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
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
/** Only an exe can be restarted, or started with Windows: Bun running the source would need its arguments too. */
const IS_EXE = !/^bun(\.exe)?$/i.test(path.win32.basename(process.execPath));
let server: ReturnType<typeof Bun.serve>;
const desktop = DESKTOP
    ? desktopControl({
        dataDir:   config.dataDir,
        port:      () => server.port ?? config.port,
        lan:       config.host !== '127.0.0.1',
        autostart: IS_EXE ? `"${process.execPath}" ${AUTOSTART_FLAG}` : undefined,
        restart:   IS_EXE ? () => void shutdown('restart', true) : undefined,
    })
    : undefined;
const app = createApp({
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
    sessions: speakerSessions,
    links,
    desktop,
});

/** Development mode (UTUBE_DEV=1): Bun's dev server for the web app, and the streaming test page at /test. */
const DEV = process.env.UTUBE_DEV === '1';

/**
 * Starts the HTTP server on a port.
 *
 * @param {number} port The port
 *
 * @return {ReturnType<typeof Bun.serve>}
 *
 * @throws {Error} When it can't listen there (code EADDRINUSE when another program has the port)
 */
function serve(port: number): ReturnType<typeof Bun.serve> {
    return Bun.serve({
        hostname: config.host,
        port,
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
        fetch: (req, srv) => app.fetch(req, { ip: srv.requestIP(req)?.address, keepOpen: () => srv.timeout(req, 0) }),
    });
}

for (let port = config.port; ; port++) {
    try {
        server = serve(port);

        break;
    } catch (err) {
        const inUse = (err as { code?: string }).code === 'EADDRINUSE';

        // Two quick double-clicks: the other copy won the port, and has its icon up by now.
        if (inUse && DESKTOP && port === config.port && signalRunningCopy()) {
            process.exit(0);
        }

        // Desktop mode has no command line to choose another port with: it takes the next free one (and says so on
        // the admin page).
        if (inUse && DESKTOP && port < Math.min(config.port + FALLBACK_PORTS, 65535)) {
            log.warn(`port ${port} is in use by another program; trying ${port + 1}`);

            continue;
        }

        const message = inUse
            ? `port ${port} on ${config.host} is already in use (is another copy running?)`
            : 'could not start the HTTP server';

        log.error(message, { error: err });
        fail(inUse ? message : `${message}: ${err instanceof Error ? err.message : err}`, 1, true);
    }
}

// A mistake in one task shouldn't take the server, and everyone watching, down with it.
process.on('unhandledRejection', (error) => log.error('something failed unexpectedly', { error }));
process.on('uncaughtException', (error) => log.error('something failed unexpectedly', { error }));

log.info(`${APP_NAME} ${VERSION} listening`, {
    url:      `http://${server.hostname}:${server.port}/`,
    dataDir:  config.dataDir,
    proxy:    config.proxy ? 'on' : 'off',
    sources:  config.sourceOrder,
    poTokens: config.potokenService ? `browser service at ${config.potokenService}` : 'jsdom (built in)',
});

if (setup.code) {
    log.info(`no accounts yet: create the first admin with setup code ${setup.code}`);
}

// A browser service that can't be reached shows up now, not when a video first needs SABR. Once, a little later, as
// Docker Compose starts it alongside μTube; if it comes up after that, nothing is lost: it's asked again when needed.
if (browser) {
    setTimeout(() => {
        browser.list().catch((error) => log.warn('the PO token browser service is not answering', { error }));
    }, BROWSER_CHECK_DELAY_MS).unref();
}

/**
 * The language for the tray's menu: the first admin's choice of language for μTube, or else Windows' own.
 *
 * @return {string}
 */
function trayLanguage(): string {
    const admin  = store.listUsers().find((u) => u.role === 'admin' && !u.disabled);
    const chosen = admin && store.effectiveSettings({ kind: 'user', userId: admin.id }).values['appearance.language'];

    return typeof chosen === 'string' && chosen !== 'auto' ? chosen : windowsLanguage();
}

let tray: Tray | undefined;

if (DESKTOP) {
    const home  = `http://localhost:${server.port}/`;
    // Started by Windows at sign-in: just the icon, without opening the browser (unless there's setup to do).
    const quiet = process.argv.includes(AUTOSTART_FLAG) && !setup.code;

    tray = new Tray(
        {
            tooltip:     `μTube ${VERSION}`,
            url:         home,
            settingsUrl: `${home}admin?section=server`,
            logDir:      config.logFile && path.dirname(config.logFile),
            autostart:   IS_EXE ? `"${process.execPath}" ${AUTOSTART_FLAG}` : undefined,
            // The first time, straight to creating the admin account, with the code filled in.
            openAtStart: quiet ? undefined : setup.code ? `${home}setup?code=${setup.code}` : home,
            menu:        trayMenu(trayLanguage()),
        },
        () => void shutdown('tray'),
    );
}

/**
 * Stops everything cleanly and exits, or in desktop mode restarts.
 *
 * @param {string}  signal        The signal received ('tray' for Quit in the tray's menu, 'restart'), for the log
 * @param {boolean} [again=false] Start a new copy once this one has let go of its port, icon and database
 *
 * @return {Promise<void>}
 */
async function shutdown(signal: string, again: boolean = false): Promise<void> {
    log.info('shutting down', { signal });
    await tray?.close();
    service.close();
    minters.stop();
    stopEvaluator();
    subs.stop();
    speakerSessions.close();
    titleFiller.stop();
    await server.stop(true);
    db.close();

    if (again && !relaunch()) {
        log.error('could not start μTube again');
    }

    process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
