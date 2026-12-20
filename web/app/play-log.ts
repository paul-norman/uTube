// What the players did on a phone, above all while the app was in the background: there's no other way to see why
// playback stopped. It's kept on the phone only (in the browser's storage), without titles or video IDs, and is shown
// to nobody unless it's copied from Settings.
import { instance } from './state.ts';
import { MOBILE }   from './util.ts';

/** Where it's kept, and how many lines. */
const KEY   = 'utube-play-log';
const LINES = 400;

/** The media events worth a line, and those that are even with the app on screen (they show what led up to a stop). */
const EVENTS = ['play', 'playing', 'pause', 'ended', 'waiting', 'emptied', 'error'];
const ALWAYS = ['play', 'pause', 'ended', 'error'];

/** How often to check that the page still runs (ms), and how late that may be. */
const PULSE      = 5000;
const PULSE_LATE = 10_000;

/**
 * The lines kept, oldest first.
 *
 * @return {string[]}
 */
export function playLog(): string[] {
    try {
        const lines = JSON.parse(localStorage.getItem(KEY) ?? '[]');

        return Array.isArray(lines) ? lines.map(String) : [];
    } catch {
        return []; // no storage, or not ours
    }
}

/**
 * Forgets it all.
 *
 * @return {void}
 */
export function clearPlayLog(): void {
    try {
        localStorage.removeItem(KEY);
    } catch {
        // No storage: there was nothing.
    }
}

/**
 * Adds a line. Written at once, as the phone may stop the app at any moment.
 *
 * @param {string} text What happened
 *
 * @return {void}
 */
export function logPlay(text: string): void {
    if (!MOBILE) {
        return;
    }

    const now  = new Date();
    const here = new Date(now.getTime() - now.getTimezoneOffset() * 60_000);
    const time = here.toISOString().slice(0, -1).replace('T', ' ');

    try {
        localStorage.setItem(KEY, JSON.stringify([...playLog(), `${time}  ${text}`].slice(-LINES)));
    } catch {
        // No storage, or it's full.
    }
}

/**
 * The log as text to send to someone, with the browser and system it's from.
 *
 * @return {Promise<string>}
 */
export async function playLogText(): Promise<string> {
    const agent = (navigator as { userAgentData?: { getHighEntropyValues: (k: string[]) => Promise<object> } })
        .userAgentData;
    const details = await agent?.getHighEntropyValues(['platformVersion', 'fullVersionList']).catch(() => undefined);
    const app     = matchMedia('(display-mode: browser)').matches ? 'in a browser tab' : 'as an app';

    return [navigator.userAgent, details ? JSON.stringify(details) : '', app, '', ...playLog()].join('\n');
}

/** Whether this page has written its first line: another one in the log means the app was started again. */
let begun = false;

/**
 * Tells who paused a media element: μTube itself (a tap, a key, the controls outside the app, a change of video) always
 * does it through the element's pause(), the browser and the phone never do.
 *
 * @param {Pick<HTMLMediaElement, 'ended' | 'pause' | 'paused'>} el The element, whose pause() this watches
 *
 * @return {{ who: () => string; stop: () => void }} Who it was, to ask at each pause event; and an end to it
 */
export function watchPauses(
    el: Pick<HTMLMediaElement, 'ended' | 'pause' | 'paused'>,
): { who: () => string; stop: () => void } {
    const pause = el.pause;
    let asked   = false;

    el.pause = () => {
        asked ||= !el.paused;
        pause.call(el);
    };

    return {
        who: () => {
            const ours = asked;

            asked = false;

            return el.ended ? 'at its end' : ours ? 'by μTube or its controls' : 'BY THE PHONE OR BROWSER';
        },
        stop: () => {
            el.pause = pause;
        },
    };
}

/**
 * Notes why play() failed.
 *
 * @param {string} what What was to play
 *
 * @return {(e: unknown) => void} For the promise's catch()
 */
export function logRefused(what: string): (e: unknown) => void {
    return (e) => logPlay(`${what} didn't start: ${(e as Error | undefined)?.name ?? e}`);
}

/**
 * Notes what the players do: everything while the app is hidden, and only starts and stops while it's on screen.
 *
 * @param {Record<string, HTMLMediaElement>} players The elements, by the name they get in the log
 *
 * @return {() => void} Stops it
 */
export function watchPlayers(players: Record<string, HTMLMediaElement>): () => void {
    if (!MOBILE) {
        return () => {};
    }

    const stop  = new AbortController();
    const on    = { signal: stop.signal };
    const all   = Object.entries(players);
    let battery = '';
    const how = ([name, el]: [string, HTMLMediaElement]) =>
        `${name} ${el.paused ? 'paused' : 'playing'} at ${el.currentTime.toFixed(1)}/${(el.duration || 0).toFixed(1)}` +
        ` ready ${el.readyState}${el.muted ? ' muted' : ''}${el.playbackRate === 1 ? '' : ` speed ${el.playbackRate}`}`;
    const state = () => all.filter(([, el]) => el.readyState || !el.paused).map(how).join('; ') || 'nothing loaded';

    if (!begun) {
        begun = true;
        logPlay(`μTube ${instance.value?.version ?? '?'} started`);
    }

    // Phones rest apps sooner with little power left. Only Chrome and its relatives tell.
    type Battery = { level: number; charging: boolean };

    const readBattery = () =>
        void (navigator as { getBattery?: () => Promise<Battery> }).getBattery?.().then(
            (b) => (battery = `; battery ${Math.round(b.level * 100)} %${b.charging ? ' charging' : ''}`),
            () => {},
        );

    readBattery();

    for (const entry of all) {
        const pauses = watchPauses(entry[1]);

        stop.signal.addEventListener('abort', pauses.stop);

        for (const type of EVENTS) {
            entry[1].addEventListener(
                type,
                () => {
                    const who = type === 'pause' ? ` ${pauses.who()}` : '';

                    // A repeating sound "waits" and "plays" at each turn.
                    if ((document.hidden || ALWAYS.includes(type)) && !(entry[1].loop && /ing$/.test(type))) {
                        logPlay(`${type}${who}: ${how(entry)}${entry[1].error ? ` (${entry[1].error.message})` : ''}`);
                    }
                },
                on,
            );
        }
    }

    document.addEventListener(
        'visibilitychange',
        () => {
            logPlay(`app ${document.visibilityState}: ${state()}${battery}`);
            readBattery();
        },
        on,
    );
    // Headphones plugged in or out, or a Bluetooth speaker gone.
    navigator.mediaDevices?.addEventListener('devicechange', () => logPlay('a sound device came or went'), on);
    document.addEventListener('freeze', () => logPlay(`page frozen: ${state()}`), on);
    document.addEventListener('resume', () => logPlay('page unfrozen'), on);
    window.addEventListener('offline', () => document.hidden && logPlay('connection lost'), on);
    window.addEventListener('online', () => document.hidden && logPlay('connection back'), on);

    // A page the phone has stopped can't say so: its clock shows it afterwards.
    let last = Date.now();
    const pulse = setInterval(() => {
        const late = Date.now() - last - PULSE;

        last = Date.now();

        if (document.hidden && late > PULSE_LATE && all.some(([, el]) => !el.paused)) {
            logPlay(`page stood still for ${Math.round(late / 1000)} s: ${state()}`);
        }
    }, PULSE);

    if ((document as { wasDiscarded?: boolean }).wasDiscarded) {
        logPlay('the browser had closed the page to free memory');
    }

    return () => {
        clearInterval(pulse);
        stop.abort();
    };
}
