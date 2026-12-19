// What the players did while the app was in the background on a phone, where there's no other way to see why playback
// stopped. It's kept on the phone only (in the browser's storage), without titles or video IDs, and is shown to
// nobody unless it's copied from Settings.
import { MOBILE } from './util.ts';

/** Where it's kept, and how many lines. */
const KEY   = 'utube-play-log';
const LINES = 400;

/** The media events worth a line. */
const EVENTS = ['play', 'playing', 'pause', 'ended', 'waiting', 'emptied', 'error'];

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

/**
 * Notes what the players do while the app is hidden.
 *
 * @param {Record<string, HTMLMediaElement>} players The elements, by the name they get in the log
 *
 * @return {() => void} Stops it
 */
export function watchPlayers(players: Record<string, HTMLMediaElement>): () => void {
    if (!MOBILE) {
        return () => {};
    }

    const stop = new AbortController();
    const on   = { signal: stop.signal };
    const all  = Object.entries(players);
    const how  = ([name, el]: [string, HTMLMediaElement]) =>
        `${name} ${el.paused ? 'paused' : 'playing'} at ${el.currentTime.toFixed(1)}/${(el.duration || 0).toFixed(1)}` +
        ` ready ${el.readyState}${el.muted ? ' muted' : ''}`;
    const state = () => all.filter(([, el]) => el.readyState || !el.paused).map(how).join('; ') || 'nothing loaded';

    for (const entry of all) {
        for (const type of EVENTS) {
            entry[1].addEventListener(
                type,
                () => {
                    // A repeating sound "waits" and "plays" at each turn.
                    if (document.hidden && !(entry[1].loop && /ing$/.test(type))) {
                        logPlay(`${type}: ${how(entry)}${entry[1].error ? ` (${entry[1].error.message})` : ''}`);
                    }
                },
                on,
            );
        }
    }

    document.addEventListener('visibilitychange', () => logPlay(`app ${document.visibilityState}: ${state()}`), on);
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
