// Phase 0 test page: play a video through μTube's own manifest + stream endpoints and show
// how smoothly it goes (stalls, buffer, quality) next to the server's diagnostics.
import shaka from 'shaka-player/dist/shaka-player.ui';

/**
 * An element of the page by ID.
 *
 * @template T The element's type
 * @param {string} id Its ID
 *
 * @return {T}
 */
const $            = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const form         = $<HTMLFormElement>('load-form');
const videoInput   = $<HTMLInputElement>('video');
const sourceSelect = $<HTMLSelectElement>('source');
const videoEl      = $<HTMLVideoElement>('video-el');
const playerEl     = $<HTMLDivElement>('player');
const message      = $<HTMLParagraphElement>('message');
const playbackDl   = $<HTMLDListElement>('playback');
const eventsOl     = $<HTMLOListElement>('events');
const serverPre    = $<HTMLPreElement>('server');
const toggleServer = $<HTMLButtonElement>('toggle-server');

/** The video being tested and what's happened so far. */
interface Session {
    videoId:       string;
    source:        string;
    servedBy?:     string;
    loadStarted:   number;
    firstFrameMs?: number;
    stalls:        number;
    stallMs:       number;
    stallStarted?: number;
    reloads:       number;
}

let session: Session | undefined;

/**
 * The video ID in a URL, or the input itself if it is one.
 *
 * @param {string} input What was typed
 *
 * @return {string | null} The ID, or null if there isn't one
 */
function parseVideoId(input: string): string | null {
    const s = input.trim();

    if (/^[A-Za-z0-9_-]{11}$/.test(s)) {
        return s;
    }

    try {
        const url = new URL(s.includes('://') ? s : `https://${s}`);
        const v   = url.searchParams.get('v');

        if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) {
            return v;
        }

        const m =
            /\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/.exec(url.pathname) ??
            (url.hostname.endsWith('youtu.be') ? /^\/([A-Za-z0-9_-]{11})/.exec(url.pathname) : null);

        return m?.[1] ?? null;
    } catch {
        return null;
    }
}

/**
 * Adds a timed line to the event list.
 *
 * @param {string}              text      What happened
 * @param {'good' | 'bad' | ''} [kind=''] Shown in green (good) or red (bad)
 *
 * @return {void}
 */
function event(text: string, kind: 'good' | 'bad' | '' = ''): void {
    const li   = document.createElement('li');
    const time = document.createElement('time');

    time.textContent = videoEl.currentTime ? `${videoEl.currentTime.toFixed(1)}s` : new Date().toLocaleTimeString();
    li.append(time, text);

    if (kind) {
        li.className = kind;
    }

    eventsOl.prepend(li);
}

/**
 * Shows a message under the player, or hides it.
 *
 * @param {string | null} text The message, or null to hide it
 *
 * @return {void}
 */
function showMessage(text: string | null): void {
    message.hidden = !text;
    message.textContent = text ?? '';
}

// --- player -------------------------------------------------------------------------------

shaka.polyfill.installAll();

if (!shaka.Player.isBrowserSupported()) {
    showMessage('This browser lacks the Media Source Extensions shaka-player needs.');
}

const player = new shaka.Player();

await player.attach(videoEl);

const ui = new shaka.ui.Overlay(player, playerEl, videoEl);

ui.configure({
    overflowMenuButtons: ['quality', 'playback_rate', 'statistics'],
    addBigPlayButton:    true,
});
player.configure({
    streaming: {
        bufferingGoal:   30,
        rebufferingGoal: 2,
        bufferBehind:    30,
        retryParameters: { maxAttempts: 4, baseDelay: 500, backoffFactor: 2, timeout: 60_000, stallTimeout: 20_000 },
    },
    manifest: { retryParameters: { maxAttempts: 2, timeout: 60_000 } },
});

player.addEventListener('buffering', (e: any) => {
    if (!session) {
        return;
    }

    if (e.buffering) {
        if (session.firstFrameMs !== undefined) {
            session.stallStarted = performance.now();
            session.stalls++;
            event('stall (buffering)', 'bad');
        }
    } else if (session.stallStarted !== undefined) {
        const ms = performance.now() - session.stallStarted;

        session.stallMs += ms;
        session.stallStarted = undefined;
        event(`resumed after ${(ms / 1000).toFixed(1)}s`);
    }
});
player.addEventListener('variantchanged', () => {
    const v = player.getVariantTracks().find((t: any) => t.active);

    if (v) {
        event(`quality → ${v.height}p ${v.videoCodec ?? ''}`);
    }
});
player.addEventListener('adaptation', () => {
    const v = player.getVariantTracks().find((t: any) => t.active);

    if (v) {
        event(`adaptive → ${v.height}p`);
    }
});
videoEl.addEventListener('playing', () => {
    if (session && session.firstFrameMs === undefined) {
        session.firstFrameMs = performance.now() - session.loadStarted;
        event(`playing after ${(session.firstFrameMs / 1000).toFixed(2)}s`, 'good');
    }
});
videoEl.addEventListener('seeking', () => event(`seek to ${videoEl.currentTime.toFixed(1)}s`));
videoEl.addEventListener('ended', () => event('ended', 'good'));

player.addEventListener('error', (e: any) => handleError(e.detail));

/**
 * Logs a shaka error and reloads the manifest at the current position, up to three times.
 *
 * @param {any} error The shaka error
 *
 * @return {Promise<void>}
 */
async function handleError(error: any): Promise<void> {
    const text = `shaka error ${error?.code ?? '?'}${error?.data?.[1] ? ` (HTTP ${error.data[1]})` : ''}`;

    event(text, 'bad');

    if (!session || session.reloads >= 3) {
        showMessage(`${text}. Giving up after ${session?.reloads ?? 0} reloads.`);

        return;
    }

    // Self-heal: reload the manifest at the current position. With source=auto the server has
    // marked a failing plain source broken, so this comes back over SABR.
    session.reloads++;

    const at = videoEl.currentTime;

    event(`reloading manifest at ${at.toFixed(1)}s (reload ${session.reloads})`);
    await load(session.videoId, session.source, at, true);
}

/**
 * Loads a video's manifest from the chosen source into the player.
 *
 * @param {string}  videoId          The video's ID
 * @param {string}  source           Auto, plain or sabr
 * @param {number}  [startTime=0]    Where to start (seconds)
 * @param {boolean} [isReload=false] Whether this is a reload after an error (keeps the session)
 *
 * @return {Promise<void>}
 */
async function load(videoId: string, source: string, startTime = 0, isReload = false): Promise<void> {
    showMessage(null);

    if (!isReload) {
        eventsOl.replaceChildren();
        session = { videoId, source, loadStarted: performance.now(), stalls: 0, stallMs: 0, reloads: 0 };
    }

    const manifestUrl = `api/v0/manifest/${videoId}?source=${source}`;
    // Ask once ourselves to learn which source the server picked (and to show its errors clearly).
    const probe       = await fetch(manifestUrl, { method: 'GET' });

    if (!probe.ok) {
        const body = await probe.json().catch(() => ({}));

        showMessage(`Server: ${body.error ?? `HTTP ${probe.status}`}`);
        event(`manifest failed: ${body.error ?? probe.status}`, 'bad');

        return;
    }

    session!.servedBy = `${probe.headers.get('x-utube-source')} (${probe.headers.get('x-utube-client')})`;
    event(`manifest from ${session!.servedBy}`);

    try {
        await player.load(manifestUrl, startTime || undefined, 'application/dash+xml');

        if (!isReload) {
            await videoEl.play().catch(() => event('press play (autoplay blocked)'));
        }
    } catch (err) {
        await handleError(err);
    }
}

form.addEventListener('submit', (e) => {
    e.preventDefault();

    const id = parseVideoId(videoInput.value);

    if (!id) {
        return showMessage('That doesn’t look like a YouTube URL or video ID.');
    }

    history.replaceState(null, '', `?v=${id}&source=${sourceSelect.value}`);
    void load(id, sourceSelect.value);
});

// --- panels -------------------------------------------------------------------------------

/**
 * A row of the playback stats list, as HTML.
 *
 * @param {string} dt       The label
 * @param {string} dd       The value
 * @param {string} [cls=''] A class for the value
 *
 * @return {string}
 */
function row(dt: string, dd: string, cls = ''): string {
    return `<dt>${dt}</dt><dd class="${cls}">${dd}</dd>`;
}

setInterval(() => {
    if (!session) {
        return;
    }

    const stats = player.getStats();
    const v     = player.getVariantTracks().find((t: any) => t.active);
    let ahead   = 0;

    for (let i = 0; i < videoEl.buffered.length; i++) {
        if (videoEl.buffered.start(i) <= videoEl.currentTime && videoEl.currentTime <= videoEl.buffered.end(i)) {
            ahead = videoEl.buffered.end(i) - videoEl.currentTime;
        }
    }

    const stallText = `${session.stalls} (${(session.stallMs / 1000).toFixed(1)}s total)`;

    playbackDl.innerHTML =
        row('video', session.videoId) +
        row('served by', session.servedBy ?? '…') +
        row('first frame', session.firstFrameMs !== undefined ? `${(session.firstFrameMs / 1000).toFixed(2)}s` : '…') +
        row('position', `${videoEl.currentTime.toFixed(1)} / ${(videoEl.duration || 0).toFixed(1)}s`) +
        row('buffer ahead', `${ahead.toFixed(1)}s`, ahead < 2 && !videoEl.paused ? 'bad' : '') +
        row(
            'quality',
            v
                ? `${v.width}×${v.height} ${v.frameRate ? `${Math.round(v.frameRate)}fps ` : ''}` +
                  `${v.videoCodec ?? ''} + ${v.audioCodec ?? ''}`
                : '…',
        ) +
        row('stalls', stallText, session.stalls ? 'bad' : 'good') +
        row('reloads', String(session.reloads), session.reloads ? 'bad' : '') +
        row('est. bandwidth', `${(stats.estimatedBandwidth / 1e6).toFixed(1)} Mbit/s`) +
        row('dropped frames', `${stats.droppedFrames} / ${stats.decodedFrames}`);
}, 1000);

let serverVisible = false;

toggleServer.addEventListener('click', () => {
    serverVisible = !serverVisible;
    serverPre.hidden = !serverVisible;
    toggleServer.textContent = serverVisible ? 'hide' : 'show';
});
setInterval(async () => {
    if (!serverVisible) {
        return;
    }

    try {
        serverPre.textContent = JSON.stringify(await (await fetch('api/v0/status')).json(), null, 2);
    } catch {
        serverPre.textContent = 'server unreachable';
    }
}, 2000);

// --- start from the URL (?v=…&source=…) -----------------------------------------------------

const params = new URLSearchParams(location.search);

if (params.get('source')) {
    sourceSelect.value = params.get('source')!;
}

if (params.get('v')) {
    videoInput.value = params.get('v')!;

    const id = parseVideoId(videoInput.value);

    if (id) {
        void load(id, sourceSelect.value);
    }
}
