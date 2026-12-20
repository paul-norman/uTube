import { useEffect, useState } from 'preact/hooks';
import { fmtNumber }           from './i18n.ts';

import type { Order, PlaylistPlay, Repeat } from '../../src/history/history.ts';

import type { Video } from './api.ts';

export type { Order, PlaylistPlay, Repeat };

/**
 * Android and iOS / iPadOS (which says it's a Mac, but has a touch screen), whose browsers pause a hidden page's video
 * but not its sound alone: see useBackgroundSound and the sound-only button.
 */
export const MOBILE =
    /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

/**
 * Load data for a component; re-runs when `deps` change. Stale responses are ignored. `reload` clears an error at once
 * (not a render later), so a page that shows its last data while it retries never flashes its error in between.
 *
 * @template T What `fn` resolves to
 * @param {(signal: AbortSignal) => Promise<T>} fn   Loads the data; gets a signal that aborts when the inputs change
 * @param {unknown[]}                           deps Reload when these change
 *
 * @return {{ data?: T; error?: Error; loading: boolean; reload: () => void }}
 */
export function useAsync<T>(
    fn: (signal: AbortSignal) => Promise<T>,
    deps: unknown[],
): { data?: T; error?: Error; loading: boolean; reload: () => void } {
    const [state, setState] = useState<{ data?: T; error?: Error; loading: boolean }>({ loading: true });
    const [tick, setTick]   = useState(0);

    useEffect(() => {
        const ctl = new AbortController();

        setState((s) => ({ data: s.data, loading: true }));
        fn(ctl.signal).then(
            (data) => !ctl.signal.aborted && setState({ data, loading: false }),
            (error) => !ctl.signal.aborted && setState((s) => ({ data: s.data, error, loading: false })),
        );

        return () => ctl.abort();
    }, [...deps, tick]);

    const reload = () => {
        setState((s) => ({ data: s.data, loading: true }));
        setTick((t) => t + 1);
    };

    return { ...state, reload };
}

/**
 * A number of seconds as a clock time (1:02:03 or 2:03).
 *
 * @param {number} seconds The seconds
 *
 * @return {string}
 */
export function fmtTime(seconds: number): string {
    const t = Math.max(0, Math.floor(seconds));
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const s = String(t % 60).padStart(2, '0');

    return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/**
 * A count in short form, the viewer's way (1.2K, 3,4 M, 1.2万).
 *
 * @param {number} n The count
 *
 * @return {string}
 */
export const fmtCount = (n: number): string => fmtNumber(n, { notation: 'compact', maximumFractionDigits: 1 });

/**
 * Whether text is a bare video ID rather than a word of the same length ("PlayStation", "Switzerland", "terminator2"):
 * an ID is random, so it keeps changing between small letters, capitals and the rest. The odd one that doesn't is
 * searched for, which finds the video too.
 *
 * @param {string} s The text
 *
 * @return {boolean}
 */
function looksLikeVideoId(s: string): boolean {
    if (!/^[\w-]{11}$/.test(s)) {
        return false;
    }

    const kinds = [...s].map((ch) => (/[a-z]/.test(ch) ? 'a' : /[A-Z]/.test(ch) ? 'A' : '0'));

    return kinds.filter((k, i) => i > 0 && k !== kinds[i - 1]).length >= 4;
}

/**
 * A YouTube link (or bare video ID) → the matching μTube path, or null.
 *
 * @param {string} input A YouTube link or a video ID
 *
 * @return {string | null}
 */
export function fromYouTubeUrl(input: string): string | null {
    const s = input.trim();

    if (looksLikeVideoId(s)) {
        return `/watch?v=${s}`;
    }

    let url: URL;

    try {
        url = new URL(s);
    } catch {
        return null;
    }

    if (!/(^|\.)youtube\.com$|(^|\.)youtu\.be$|(^|\.)youtube-nocookie\.com$/.test(url.hostname)) {
        return null;
    }

    const t = url.searchParams.get('t');
    const v =
        url.searchParams.get('v') ??
        (url.hostname.endsWith('youtu.be')
            ? url.pathname.slice(1, 12)
            : /\/(?:shorts|live|embed)\/([\w-]{11})/.exec(url.pathname)?.[1]);

    if (v) {
        return `/watch?v=${v}${t ? `&t=${encodeURIComponent(t)}` : ''}`;
    }

    const list = url.searchParams.get('list');

    if (list) {
        return `/playlist?list=${list}`;
    }

    const ch = /^\/(channel\/UC[\w-]{22}|@[^/]+)/.exec(url.pathname);

    return ch ? `/channel/${ch[1]!.replace(/^channel\//, '')}` : null;
}

/**
 * The link to share for a video: YouTube's short one, which anyone can open.
 *
 * @param {string} id The video's ID
 *
 * @return {string}
 */
export const shareLink = (id: string): string => `https://youtu.be/${id}`;

/**
 * Copies text to the clipboard.
 *
 * @param {string} text The text
 *
 * @return {Promise<void>}
 */
export async function copyText(text: string): Promise<void> {
    try {
        await navigator.clipboard.writeText(text); // needs https or localhost
    } catch {
        // Plain http on the LAN: the older way still works.
        const area = document.createElement('textarea');

        area.value = text;
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.append(area);
        area.select();
        document.execCommand('copy');
        area.remove();
    }
}

/**
 * "1h2m3s", "90" or "1:30" → seconds.
 *
 * @param {string | undefined} t The `t` parameter (e.g. 90, 90s or 1m30s)
 *
 * @return {number | undefined}
 */
export function parseStartTime(t: string | undefined): number | undefined {
    if (!t) {
        return undefined;
    }

    if (/^\d+$/.test(t)) {
        return Number(t);
    }

    const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(t);

    if (m && (m[1] || m[2] || m[3])) {
        return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
    }

    return undefined;
}

/**
 * Text with its URLs and timestamps made clickable; nothing from YouTube becomes HTML.
 *
 * @param {string} text The text
 *
 * @return {Array<{ text: string; href?: string; seek?: number }>}
 */
export function linkParts(text: string): Array<{ text: string; href?: string; seek?: number }> {
    const out: Array<{ text: string; href?: string; seek?: number }> = [];

    let last = 0;

    for (const m of text.matchAll(/https?:\/\/[^\s<>"]+|\b(?:\d{1,2}:)?\d{1,2}:\d{2}\b/g)) {
        if (m.index! > last) {
            out.push({ text: text.slice(last, m.index) });
        }

        const tok = m[0];

        if (tok.startsWith('http')) {
            const internal = fromYouTubeUrl(tok);

            out.push({ text: tok, href: internal ?? tok });
        } else {
            const secs = tok.split(':').reduce((a, p) => a * 60 + Number(p), 0);

            out.push({ text: tok, seek: secs });
        }

        last = m.index! + tok.length;
    }

    if (last < text.length) {
        out.push({ text: text.slice(last) });
    }

    return out;
}

/**
 * The seek bar's preview pictures as a WebVTT thumbnails track (a data: URL).
 *
 * @param {NonNullable<Video['previews']>} p        The pictures
 * @param {number}                         duration The video's length (seconds), where the last picture ends
 * @param {string}                         origin   μTube's own address: the track can't hold relative ones
 *
 * @return {string}
 */
export function previewsVtt(p: NonNullable<Video['previews']>, duration: number, origin: string): string {
    const stamp          = (s: number) => new Date(s * 1000).toISOString().slice(11, 23);
    const each           = p.columns * p.rows;
    const cues: string[] = [];

    for (let i = 0; i < p.count && i * p.interval < duration; i++) {
        const at  = i % each;
        const end = i === p.count - 1 ? duration : Math.min((i + 1) * p.interval, duration);
        const x   = (at % p.columns) * p.width;
        const y   = Math.floor(at / p.columns) * p.height;
        const src = origin + p.sheet.replace('$M', String(Math.floor(i / each)));

        cues.push(`${stamp(i * p.interval)} --> ${stamp(end)}\n${src}#xywh=${x},${y},${p.width},${p.height}`);
    }

    return `data:text/vtt;charset=utf-8,${encodeURIComponent(`WEBVTT\n\n${cues.join('\n\n')}\n`)}`;
}

/**
 * A video's watch page address, in a playlist with its repeat and order when given.
 *
 * @param {string}       id   The video's ID
 * @param {PlaylistPlay} [pl] The playlist it plays in
 *
 * @return {string}
 */
export function watchHref(id: string, pl?: PlaylistPlay): string {
    if (!pl) {
        return `/watch?v=${id}`;
    }

    const parts = [`v=${id}`, `list=${encodeURIComponent(pl.id)}`];

    if (pl.repeat) {
        parts.push(`repeat=${pl.repeat}`);
    }

    if (pl.order === 'up') {
        parts.push('order=up');
    } else if (pl.order === 'shuffle' && pl.seed) {
        parts.push('order=shuffle', `seed=${pl.seed}`);
    }

    return `/watch?${parts.join('&')}`;
}

/**
 * The playlist a watch page address plays in (`list`, `repeat`, `order` and `seed`), if any.
 *
 * @param {Record<string, string | undefined>} query The address's parameters
 *
 * @return {PlaylistPlay | undefined}
 */
export function playlistFromQuery(query: Record<string, string | undefined>): PlaylistPlay | undefined {
    if (!query.list) {
        return undefined;
    }

    const repeat = query.repeat === 'all' || query.repeat === 'one' ? (query.repeat as Repeat) : undefined;
    const order: Order | undefined =
        query.order === 'up' ? 'up' : query.order === 'shuffle' && query.seed ? 'shuffle' : undefined;

    return { id: query.list, repeat, order, seed: order === 'shuffle' ? query.seed : undefined };
}

/**
 * A new shuffle's seed: a random part and the video it starts from, which plays first.
 *
 * @param {string} firstId The video playing when shuffle was switched on
 *
 * @return {string}
 */
export const newShuffleSeed = (firstId: string): string =>
    `${Math.floor(Math.random() * 36 ** 8).toString(36)}.${firstId}`;

/**
 * The order to play a playlist's videos in: their positions in the list, top to bottom, bottom to top, or shuffled. A
 * shuffle is the same every time for the same seed, and starts with the seed's video. Each video's place depends only
 * on the seed and the video itself, so one removed while the playlist plays leaves the rest in order.
 *
 * @param {string[]}     ids The playlist's videos, as listed
 * @param {PlaylistPlay} pl  How it plays
 *
 * @return {number[]}
 */
export function playOrder(ids: string[], pl: PlaylistPlay): number[] {
    const order = ids.map((_, i) => i);

    if (pl.order === 'up') {
        return order.reverse();
    }

    if (pl.order !== 'shuffle' || !pl.seed) {
        return order;
    }

    const [random = '', first = ''] = pl.seed.split('.');

    // A number per video: the seed and its ID hashed (FNV-1a, then mixed so that similar IDs end up far apart).
    const ranks = ids.map((id) => {
        let x = [...`${random}.${id}`].reduce((h, ch) => Math.imul(h ^ ch.charCodeAt(0), 16777619), 2166136261);

        x = Math.imul(x ^ (x >>> 15), x | 1);
        x ^= x + Math.imul(x ^ (x >>> 7), x | 61);

        return (x ^ (x >>> 14)) >>> 0;
    });

    order.sort((a, b) => ranks[a]! - ranks[b]! || a - b);

    const start = order.findIndex((i) => ids[i] === first);

    if (start > 0) {
        order.unshift(...order.splice(start, 1));
    }

    return order;
}
