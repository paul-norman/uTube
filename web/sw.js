// μTube's service worker: makes the app installable and quick to open, and shows a proper page when the server can't
// be reached. It never stores what anyone watches: nothing under /api/ (data, thumbnails, video) is ever cached, only
// the app's own files (scripts, styles, icons). The server fills in its version below; a new version replaces this
// worker and its cache.
const CACHE = 'utube-app-%VERSION%';

const OFFLINE = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <title>μTube: offline</title>
    <style>
        body {
            font:        16px/1.5 system-ui, sans-serif;
            display:     grid;
            place-items: center;
            min-height:  90vh;
            margin:      0;
            text-align:  center;
        }

        button {
            font:          inherit;
            padding:       8px 20px;
            border-radius: 18px;
            border:        1px solid #888;
            background:    none;
            color:         inherit;
            cursor:        pointer;
        }
    </style>
</head>
<body>
    <div>
        <h1>Can't reach μTube</h1>
        <p>Check your connection, or that the μTube server is running.</p>
        <button onclick="location.reload()">Try again</button>
    </div>
</body>
</html>`;

/**
 * Takes over from an older worker straight away.
 *
 * @return {void}
 */
function onInstall() {
    self.skipWaiting();
}

/**
 * Deletes the caches of older versions and takes control of the open pages.
 *
 * @param {ExtendableEvent} event The activate event
 *
 * @return {void}
 */
function onActivate(event) {
    event.waitUntil(
        caches
            .keys()
            .then((keys) => {
                const old = keys.filter((k) => k.startsWith('utube-app-') && k !== CACHE);

                return Promise.all(old.map((k) => caches.delete(k)));
            })
            .then(() => self.clients.claim()),
    );
}

/**
 * Pages always come from the server (it decides what each account sees), with a friendly page if it's down. The app's
 * files come from the cache at once and are refreshed in the background. Anything else (the API, other sites, anything
 * but GET, and /healthz, which tells the player whether the server can be reached) is left to the browser.
 *
 * @param {FetchEvent} event The fetch event
 *
 * @return {void}
 */
function onFetch(event) {
    const req = event.request;
    const url = new URL(req.url);

    if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/') ||
        url.pathname === '/healthz') {
        return;
    }

    if (req.mode === 'navigate') {
        event.respondWith(fetch(req).catch(offlinePage));

        return;
    }

    event.respondWith(fromCache(event, req));
}

/**
 * The page shown when the server can't be reached.
 *
 * @return {Response}
 */
function offlinePage() {
    return new Response(OFFLINE, { status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } });
}

/**
 * One of the app's files: the cached copy if there is one (refreshing it in the background), otherwise from the
 * server, keeping a copy.
 *
 * @param {FetchEvent} event The fetch event (kept alive while the copy is refreshed)
 * @param {Request}    req   The request
 *
 * @return {Promise<Response>}
 */
async function fromCache(event, req) {
    const cache  = await caches.open(CACHE);
    const cached = await cache.match(req);
    const fresh = fetch(req).then((res) => {
        if (res.ok && res.type === 'basic') {
            void cache.put(req, res.clone());
        }

        return res;
    });

    if (cached) {
        event.waitUntil(fresh.catch(() => {}));

        return cached;
    }

    return fresh;
}

self.addEventListener('install', onInstall);
self.addEventListener('activate', onActivate);
self.addEventListener('fetch', onFetch);
