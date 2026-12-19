// The fast path: YouTube clients whose player responses carry plain googlevideo URLs that need
// no PO token. One request, ~0.2 s. VISIONOS's URLs play; ANDROID_VR is still asked (its
// response gives a video's details, and a live stream's HLS URL, which needs no token), but its
// on-demand URLs aren't used: since August 2026 YouTube refuses them after the first few hundred
// KB without a PO token. Refusals are read, not guessed: a "not a bot" wall gets one fresh
// visitor ID, and if that's walled too, a pause (for every video: it's the address that is
// refused); an age check stops everything.
import { captionTracks }        from './captions.ts';
import type { Innertube }       from 'youtubei.js';
import { logger }               from '../log.ts';
import { Cooldown }             from '../util/cooldown.ts';
import { TtlCache }             from '../util/ttl-cache.ts';
import { ytFetch }              from '../net.ts';
import { stats }                from '../stats.ts';
import type { YouTubeSessions } from '../youtube/sessions.ts';

import { durationFromFormats, toStreamFormat, toStreamFormats } from './formats.ts';

import { BlockedError, isWall, StreamError, type StreamSet, WALL_PAUSES_MS } from './types.ts';

const log     = logger('plain');
const CLIENTS = ['VISIONOS', 'ANDROID_VR'] as const;

/** The clients whose on-demand direct links play without a PO token. */
const MEDIA_CLIENTS: ReadonlySet<string> = new Set(['VISIONOS']);

/** A video's formats over direct links, with each format's URL and when they expire. */
export interface PlainSet extends StreamSet {
    source:    'plain';
    urls:      Map<string, string>;
    /** When the googlevideo URLs stop working (ms epoch). */
    expiresAt: number;
    /** The player response the URLs came from: the video's details, kept as long as the URLs. */
    player:    PlayerInfo;
}

/** A youtubei.js player response. */
type Info = Awaited<ReturnType<Innertube['getBasicInfo']>>;

/** A player response and the client that got it. */
export interface PlayerInfo {
    info:   Info;
    client: string;
}

/** Direct links to a video's formats, from the first player client that gives working ones. */
export class PlainSource {
    /**
     * The last good player response per video, briefly. Opening a video asks for its details and
     * then its manifest within seconds: both come from one request to YouTube.
     */
    private readonly recent = new TtlCache<string, PlayerInfo>(2 * 60_000, 200);
    /** While YouTube walls every client, whatever the video. */
    private readonly wall = new Cooldown(WALL_PAUSES_MS);

    /**
     * Creates the source.
     *
     * @param {YouTubeSessions} sessions The YouTube sessions
     */
    constructor(private readonly sessions: YouTubeSessions) {}

    /**
     * The recent player response for a video, if there is one.
     *
     * @param {string} videoId The video's ID
     *
     * @return {PlayerInfo | undefined}
     */
    recentInfo(videoId: string): PlayerInfo | undefined {
        return this.recent.get(videoId);
    }

    /**
     * `fresh`: ignore the recent response (the URLs in it were refused).
     *
     * @param {string}                          videoId      The video's ID
     * @param {{ fresh?: boolean | undefined }} [options={}] `fresh`: ask YouTube again rather than use a recent
     *                                                       response
     *
     * @return {Promise<PlainSet>}
     *
     * @throws {BlockedError} When YouTube is blocking this server's address
     * @throws {StreamError} When the video can't be played or no client gives direct links
     */
    async resolve(videoId: string, { fresh = false } = {}): Promise<PlainSet> {
        const hit = fresh ? undefined : this.recent.get(videoId);

        if (hit) {
            const set =
                hit.info.basic_info.is_live || hit.info.basic_info.is_upcoming
                    ? null
                    : this.toSet(videoId, hit.client, hit.info);

            if (set && set.expiresAt - Date.now() > 30 * 60_000) {
                return set;
            }
        }

        if (this.wall.paused) {
            throw new BlockedError('direct links are paused');
        }

        const refusals: string[] = [];
        let blocked              = false;

        for (let pass = 1; pass <= 2; pass++) {
            const yt   = await this.sessions.plain();
            let walled = false;
            let heard  = false; // an answer about the video itself

            for (const client of CLIENTS) {
                let info: Info;

                // The reason the client that plays gave for not playing: the Status page shows it.
                const refuse = (why: string) => {
                    refusals.push(`${client}: ${why}`);

                    if (MEDIA_CLIENTS.has(client)) {
                        log.warn('VISIONOS refused this video', { videoId, why });
                    }
                };

                try {
                    info = await yt.getBasicInfo(videoId, { client });
                } catch (err) {
                    refuse(err instanceof Error ? err.message : String(err));

                    continue;
                }

                const status = info.playability_status?.status ?? 'UNKNOWN';
                const reason = info.playability_status?.reason ?? '';

                if (!isWall(status, reason)) {
                    heard = true;
                    this.wall.worked();
                }

                if (status === 'OK') {
                    this.recent.set(videoId, { info, client });

                    if (info.basic_info.is_live || info.basic_info.is_upcoming) {
                        throw new StreamError('live and upcoming streams are not supported yet', 501, true);
                    }

                    const set = this.toSet(videoId, client, info);

                    if (set) {
                        stats.plain.resolved++;
                        log.info('resolved', {
                            videoId,
                            client,
                            formats:      set.formats.length,
                            expiresInMin: Math.round((set.expiresAt - Date.now()) / 60_000),
                        });

                        return set;
                    }

                    refuse(MEDIA_CLIENTS.has(client) ? 'no usable formats' : 'its direct links need a PO token');

                    continue;
                }

                if (isWall(status, reason)) {
                    walled = true;
                    stats.plain.walls++;
                    refuse('"not a bot" wall');

                    continue;
                }

                if (
                    /\bage\b/i.test(reason) ||
                    status === 'AGE_CHECK_REQUIRED' ||
                    status === 'AGE_VERIFICATION_REQUIRED'
                ) {
                    throw new StreamError(
                        `age-restricted (${reason || status}); μTube never signs in, so it can't play this`,
                        403,
                        true,
                    );
                }

                refuse(`${status}${reason ? ` (${reason})` : ''}`);
            }

            blocked = walled && !heard;

            if (walled && pass === 1) {
                log.warn('visitor ID walled; trying once with a fresh one', { videoId });
                await this.sessions.rerollPlain();

                continue;
            }

            break;
        }

        stats.plain.failed++;

        if (blocked) {
            const ms = this.wall.refused();

            if (ms) {
                log.warn("YouTube is blocking this server's address; not asking for direct links for a while", {
                    minutes: ms / 60_000,
                });
            }

            throw new BlockedError(refusals.join('; '));
        }

        throw new StreamError(`plain clients refused this video: ${refusals.join('; ')}`, 502);
    }

    /**
     * A live stream's HLS master playlist (VISIONOS and ANDROID_VR give one that needs no PO token). Shares the player
     * response with the video's details.
     *
     * @param {string}                          videoId      The live stream's ID
     * @param {{ fresh?: boolean | undefined }} [options={}] `fresh`: ask YouTube again rather than use a recent
     *                                                       response
     *
     * @return {Promise<{ url: string; expiresAt: number }>}
     *
     * @throws {StreamError} When the stream isn't live or no client gives an HLS URL
     */
    async resolveLive(videoId: string, { fresh = false } = {}): Promise<{ url: string; expiresAt: number }> {
        const hlsOf = (p?: PlayerInfo) => p?.info.streaming_data?.hls_manifest_url ?? undefined;
        let hit     = fresh ? undefined : this.recent.get(videoId);

        if (!hlsOf(hit)) {
            try {
                await this.resolve(videoId, { fresh: true });
            } catch (err) {
                // A live video "fails" as on-demand (501) after its player response is kept.
                if (!(err instanceof StreamError && err.status === 501)) {
                    throw err;
                }
            }

            hit = this.recent.get(videoId);
        }

        const url = hlsOf(hit);

        if (!url) {
            if (hit?.info.basic_info.is_upcoming) {
                throw new StreamError("this live stream hasn't started yet", 409, true);
            }

            throw new StreamError('this video is not live (any more): reload the page', 409, true);
        }

        const expire = Number(/\/expire\/(\d+)/.exec(url)?.[1]);

        return { url, expiresAt: expire ? expire * 1000 : Date.now() + 3600_000 };
    }

    /**
     * Turns a player response into a format set, or null if it has no usable direct links (or comes from a client
     * whose direct links need a PO token).
     *
     * @param {string} videoId The video's ID
     * @param {string} client  The client that got it
     * @param {Info}   info    The player response
     *
     * @return {PlainSet | null}
     */
    private toSet(videoId: string, client: string, info: Info): PlainSet | null {
        if (!MEDIA_CLIENTS.has(client)) {
            return null;
        }

        const raw     = (info.streaming_data?.adaptive_formats ?? []).filter((f) => f.url);
        const formats = toStreamFormats(raw);

        if (!formats.some((f) => f.kind === 'video') || !formats.some((f) => f.kind === 'audio')) {
            return null;
        }

        const urls    = pickUrls(raw);
        let expiresAt = Date.now() + 5 * 3600_000;

        for (const url of urls.values()) {
            const expire = Number(new URL(url).searchParams.get('expire'));

            if (expire) {
                expiresAt = Math.min(expiresAt, expire * 1000);
            }
        }

        return {
            videoId,
            source:   'plain',
            player:   { info, client },
            captions: captionTracks(info),
            client,
            durationSec: durationFromFormats(raw, info.basic_info.duration ?? 0),
            formats:     formats.filter((f) => urls.has(f.key)),
            urls,
            expiresAt,
        };
    }
}

/**
 * The URL for each format key, taken from the same format toStreamFormat accepts. A dubbed video lists one format per
 * audio language under the same itag (dubs first): picking the first URL per itag served a German dub under the
 * original track's description.
 *
 * @param {Array<Parameters<typeof toStreamFormat>[0]>} raw YouTube's adaptive formats
 *
 * @return {Map<string, string>}
 */
export function pickUrls(raw: Array<Parameters<typeof toStreamFormat>[0]>): Map<string, string> {
    const urls = new Map<string, string>();

    for (const f of raw) {
        if (!f.url) {
            continue;
        }

        const sf = toStreamFormat(f);

        if (sf && !urls.has(sf.key)) {
            urls.set(sf.key, f.url);
        }
    }

    return urls;
}

/**
 * Fetch an inclusive byte range of a googlevideo URL (YouTube's own `range` query parameter).
 *
 * @param {string}      url      The format's direct link
 * @param {number}      start    The first byte
 * @param {number}      end      The last byte (inclusive)
 * @param {AbortSignal} [signal] Aborts when the client goes away
 *
 * @return {Promise<Response>}
 */
export function fetchUpstreamRange(url: string, start: number, end: number, signal?: AbortSignal): Promise<Response> {
    return ytFetch(`${url}&range=${start}-${end}`, { signal });
}
