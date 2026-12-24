// How shaka-player fetches a stream's bytes, with two things that only μTube's server knows:
//
// - A stream may be over before the video is: YouTube refused its links, or the video changed. The server says so
//   (409), and only a new manifest helps, so it's asked for at once. Shaka itself would try four times, and then the
//   same in every other quality.
// - A new SABR stream is kept waiting by YouTube for about five seconds before anything comes. Shaka times a download
//   from when it asks, takes the wait for a slow connection and picks a low quality for a while. The server says how
//   long the wait was, and it's left out.
import shaka from 'shaka-player/dist/shaka-player.ui';

/** Where streams are, with the video's ID. */
const STREAM = /\/api\/v0\/stream\/([\w-]{11})\//;

/** The answer that only a new manifest helps against. */
const STALE = 409;

const listeners = new Set<(videoId: string) => void>();

/**
 * Has a function called when a video's stream is over before the video is.
 *
 * @param {(videoId: string) => void} fn Gets the video's ID, maybe more than once
 *
 * @return {() => void} Stops it
 */
export function onStale(fn: (videoId: string) => void): () => void {
    listeners.add(fn);

    return () => listeners.delete(fn);
}

/**
 * Reports a download's progress without the time that YouTube kept a new stream waiting, which says nothing about the
 * connection. Shaka's first report counts from the request, so that's the one it's taken from.
 *
 * @param {shaka.extern.ProgressUpdated} report Shaka's own
 *
 * @return {{ progress: shaka.extern.ProgressUpdated; waited: (header?: string) => void }} What to report to instead,
 *                                                                       and what to give the server's wait to
 */
export function withoutWait(
    report: (ms: number, bytes: number, left: number) => void,
): { progress: (ms: number, bytes: number, left: number) => void; waited: (header?: string) => void } {
    let wait = 0;

    return {
        progress: (ms, bytes, left) => {
            const own = Math.max(1, ms - wait);

            wait = 0;
            report(own, bytes, left);
        },
        waited: (header) => {
            wait = Number(header) || 0;
        },
    };
}

/**
 * Fetches as shaka does, minding the above.
 *
 * @param {string}                                    uri      What to fetch
 * @param {shaka.extern.Request}                      request  The request
 * @param {shaka.net.NetworkingEngine.RequestType}    type     What it's for
 * @param {shaka.extern.ProgressUpdated}              progress Told how it goes
 * @param {shaka.extern.HeadersReceived}              headers  Told the answer's headers
 * @param {shaka.extern.SchemePluginConfig}           config   How often to tell
 *
 * @return {shaka.extern.IAbortableOperation<shaka.extern.Response>}
 */
const fetchStream: shaka.extern.SchemePlugin = (uri, request, type, progress, headers, config) => {
    const timing = withoutWait(progress);
    const answer = shaka.net.HttpFetchPlugin.parse(
        uri,
        request,
        type,
        timing.progress,
        (h) => {
            timing.waited(h['x-utube-waited']);
            headers(h);
        },
        config,
    );
    const videoId = STREAM.exec(uri)?.[1];

    if (videoId) {
        answer.promise.catch((err: shaka.util.Error) => {
            if (err?.code === shaka.util.Error.Code.BAD_HTTP_STATUS && err.data?.[1] === STALE) {
                err.severity = shaka.util.Error.Severity.CRITICAL; // so that it isn't tried again
                listeners.forEach((fn) => fn(videoId));
            }
        });
    }

    return answer;
};

/**
 * Has every shaka player fetch this way.
 *
 * @return {void}
 */
export function installStreamFetch(): void {
    if (!shaka.net.HttpFetchPlugin.isSupported()) {
        return;
    }

    for (const scheme of ['http', 'https']) {
        shaka.net.NetworkingEngine.registerScheme(
            scheme,
            fetchStream,
            shaka.net.NetworkingEngine.PluginPriority.APPLICATION,
            true,
        );
    }
}
