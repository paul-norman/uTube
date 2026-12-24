// Community data from outside YouTube, all fetched by the server (never the browser):
//   SponsorBlock          segments to skip     hash-prefix API: it never learns which video
//   DeArrow               better titles        hash-prefix API: it never learns which video
//                         better thumbnails    its thumbnail server is sent the video ID
//   Return YouTube Dislike dislike estimates   sent the video ID
// Each is optional (user settings), cached, and never breaks a page: on any failure, nothing.
import { logger }       from '../log.ts';
import { Limiter }      from '../util/limiter.ts';
import { SingleFlight } from '../util/singleflight.ts';
import { TtlCache }     from '../util/ttl-cache.ts';
import { VERSION }      from '../version.ts';

const log = logger('community');

const SPONSORBLOCK = 'https://sponsor.ajay.app';
const RYD          = 'https://returnyoutubedislikeapi.com';

/** DeArrow's thumbnail service, which the image proxy may fetch from. */
export const DEARROW_THUMBS = 'https://dearrow-thumb.ajay.app';

// Plain "uTube" in the user agent: HTTP headers are ASCII only.
const HEADERS    = { 'user-agent': `uTube/${VERSION}`, accept: 'application/json' };
const TIMEOUT_MS = 6000;
const MIN        = 60_000;

/** The SponsorBlock categories μTube knows, in the order settings show them. */
export const SB_CATEGORIES = [
    'sponsor',
    'selfpromo',
    'interaction',
    'intro',
    'outro',
    'preview',
    'hook',
    'filler',
    'music_offtopic',
    'poi_highlight',
    'exclusive_access',
] as const;

/** A SponsorBlock segment as its API gives it. */
export interface RawSegment {
    category:   string;
    actionType: 'skip' | 'mute' | 'full' | 'poi' | 'chapter';
    segment:    [number, number];
    UUID:       string;
}

/** DeArrow's community title and thumbnail time for a video. */
export interface Branding {
    /** A community title, already cleaned up; absent if none is trusted. */
    title?:         string;
    /** Seconds into the video for a community thumbnail; absent to keep YouTube's. */
    thumbnailTime?: number;
}

/**
 * The first four hex digits of a video ID's SHA-256 hash: asking by prefix doesn't tell the services which video is
 * being watched.
 *
 * @param {string} videoId The video's ID
 *
 * @return {string}
 */
function sha256Prefix(videoId: string): string {
    return new Bun.CryptoHasher('sha256').update(videoId).digest('hex').slice(0, 4);
}

/**
 * SponsorBlock segments, DeArrow titles and thumbnails, and Return YouTube Dislike counts, fetched privately where the
 * services allow it and cached.
 */
export class CommunityService {
    private readonly limiter = new Limiter(4);
    private readonly cache = new TtlCache<string, unknown>(30 * MIN, 3000);
    private readonly flight = new SingleFlight<string, unknown>();

    /**
     * All SponsorBlock segments of a video (every category; settings pick later).
     *
     * @param {string} videoId The video's ID
     *
     * @return {Promise<RawSegment[]>}
     */
    async segments(videoId: string): Promise<RawSegment[]> {
        const prefix = sha256Prefix(videoId);
        const all = await this.cached<Array<{ videoID: string; segments: RawSegment[] }>>(
            `sb:${prefix}`,
            10 * MIN,
            async () => {
                const categories = encodeURIComponent(JSON.stringify(SB_CATEGORIES));
                const actions    = encodeURIComponent(JSON.stringify(['skip', 'mute', 'full', 'poi']));
                const q          = `categories=${categories}&actionTypes=${actions}`;
                const res        = await this.get(`${SPONSORBLOCK}/api/skipSegments/${prefix}?${q}`);

                return res === 404 ? [] : (res as Array<{ videoID: string; segments: RawSegment[] }>);
            },
        );

        return all?.find((v) => v.videoID === videoId)?.segments ?? [];
    }

    /**
     * DeArrow's community title and thumbnail for a video.
     *
     * @param {string} videoId The video's ID
     *
     * @return {Promise<Branding>}
     */
    async branding(videoId: string): Promise<Branding> {
        const prefix = sha256Prefix(videoId);
        const all = await this.cached<Record<string, any>>(`da:${prefix}`, 30 * MIN, async () => {
            const res = await this.get(`${SPONSORBLOCK}/api/branding/${prefix}`);

            return res === 404 ? {} : (res as Record<string, any>);
        });
        const v = all?.[videoId];

        if (!v) {
            return {};
        }

        const out: Branding = {};
        // The API lists the best first; DeArrow trusts a title that is locked or not voted down.
        const title         = (v.titles ?? []).find((t: any) => !t.original && (t.locked || t.votes >= 0));

        if (title?.title) {
            out.title = cleanTitle(title.title);
        }

        const thumb = (v.thumbnails ?? []).find((t: any) => t.locked || t.votes >= 0);

        if (thumb && !thumb.original && typeof thumb.timestamp === 'number') {
            out.thumbnailTime = thumb.timestamp;
        }

        return out;
    }

    /**
     * Return YouTube Dislike's estimate (a number), or undefined.
     *
     * @param {string} videoId The video's ID
     *
     * @return {Promise<number | undefined>}
     */
    async dislikes(videoId: string): Promise<number | undefined> {
        const r = await this.cached<{ dislikes?: number }>(`ryd:${videoId}`, 60 * MIN, async () => {
            const res = await this.get(`${RYD}/votes?videoId=${encodeURIComponent(videoId)}`);

            return res === 404 ? {} : (res as { dislikes?: number });
        });

        return typeof r?.dislikes === 'number' ? r.dislikes : undefined;
    }

    /**
     * Fetches JSON from one of the services (four requests at a time).
     *
     * @param {string} url The address
     *
     * @return {Promise<unknown>} The JSON, or undefined for a 404 (nothing known)
     *
     * @throws {Error} When the service fails or times out
     */
    private async get(url: string): Promise<unknown> {
        return this.limiter.run(async () => {
            const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) });

            if (res.status === 404) {
                return 404; // "nothing for this prefix / video"
            }

            if (!res.ok) {
                throw new Error(`${new URL(url).hostname} answered ${res.status}`);
            }

            return res.json();
        });
    }

    /**
     * Cached; on failure logs once and returns undefined (and caches the failure briefly).
     *
     * @template T What `fn` returns
     * @param {string}           key The cache key
     * @param {number}           ttl How long to keep a result (ms)
     * @param {() => Promise<T>} fn  Fetches it
     *
     * @return {Promise<T | undefined>}
     */
    private async cached<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T | undefined> {
        const hit = this.cache.get(key);

        if (hit !== undefined) {
            return hit === null ? undefined : (hit as T);
        }

        try {
            const value = (await this.flight.run(key, fn)) as T;

            this.cache.set(key, value, ttl);

            return value;
        } catch (err) {
            log.warn('lookup failed', { key: key.split(':')[0], error: err });
            this.cache.set(key, null, 2 * MIN);

            return undefined;
        }
    }
}

/**
 * DeArrow marks words to keep as typed with a leading ">"; drop the markers.
 *
 * @param {string} t The title
 *
 * @return {string}
 */
export function cleanTitle(t: string): string {
    return t.replace(/(^|\s)>(?=\S)/g, '$1').trim();
}

/** What the player should do with each segment, given the user's per-category actions. */
export interface Segment {
    category: string;
    /** skip / mute a range; show it as a marker; label the whole video; jump-to highlight. */
    action:   'skip' | 'mute' | 'show' | 'label' | 'highlight';
    start?:   number;
    end?:     number;
}

/**
 * What a viewer has done with each category.
 *
 * @param {Record<string, unknown>} settings The viewer's settings
 *
 * @return {Record<string, string>} The action (skip, mute, show or ignore), by category
 */
export const actionsOf = (settings: Record<string, unknown>): Record<string, string> =>
    Object.fromEntries(
        Object.entries(settings)
            .filter(([k]) => k.startsWith('sponsorblock.'))
            .map(([k, v]) => [k.slice('sponsorblock.'.length), String(v)]),
    );

/**
 * The segments to act on, with what the viewer wants done to each category.
 *
 * @param {RawSegment[]}           raw     The video's segments
 * @param {Record<string, string>} actions The viewer's action for each category (skip, mute, show or ignore)
 *
 * @return {Segment[]}
 */
export function segmentsFor(raw: RawSegment[], actions: Record<string, string>): Segment[] {
    const out: Segment[] = [];

    for (const r of raw) {
        const want = actions[r.category] ?? 'ignore';

        if (want === 'ignore') {
            continue;
        }

        if (r.actionType === 'full') {
            out.push({ category: r.category, action: 'label' });
        } else if (r.actionType === 'poi') {
            out.push({ category: r.category, action: 'highlight', start: r.segment[0] });
        } else if (r.actionType === 'skip' || r.actionType === 'mute') {
            // A segment submitted as "mute" (music in a sponsor read, say) is muted rather than skipped.
            const action = want === 'show' ? 'show' : r.actionType === 'mute' || want === 'mute' ? 'mute' : 'skip';

            out.push({ category: r.category, action, start: r.segment[0], end: r.segment[1] });
        }
    }

    return out.sort((a, b) => (a.start ?? -1) - (b.start ?? -1));
}

/** A gap (seconds) between segments, or before the end, too short to count as content. */
const END_GAP = 5;

/**
 * Where a video's real content ends: before the SponsorBlock segments that run up to its end, back to back. Only those
 * the viewer skips count, and end cards whatever they do with them (ignored by default, but hardly anyone watches
 * them).
 *
 * @param {RawSegment[]}           raw      The video's segments (none when SponsorBlock is off)
 * @param {Record<string, string>} actions  What to do with each category, from the viewer's settings
 * @param {number}                 duration The video's length (seconds)
 *
 * @return {number}
 */
export function contentEnd(raw: RawSegment[], actions: Record<string, string>, duration: number): number {
    const junk = raw
        .filter((r) => r.actionType === 'skip' && (actions[r.category] === 'skip' || r.category === 'outro'))
        .sort((a, b) => b.segment[1] - a.segment[1]);
    let end = duration;

    for (const { segment } of junk) {
        if (segment[1] >= end - END_GAP) {
            end = Math.min(end, segment[0]);
        }
    }

    return end > 0 ? end : duration; // junk from start to end: then it's the video
}

/**
 * From where a video counts as watched to the end: 90 % of its content, but at most two minutes before that ends.
 *
 * @param {number} end Where its content ends (seconds)
 *
 * @return {number}
 */
export const finishPoint = (end: number): number => Math.max(end * 0.9, end - 120);
