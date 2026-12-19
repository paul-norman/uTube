// Live streams, through μTube. YouTube offers them as HLS: a master playlist listing one media
// playlist per quality (and audio), each listing the last hour of 5-second segments. μTube
// rewrites every link so the player only ever talks to μTube:
//
//   master.m3u8            the master; media playlist n becomes  n.m3u8
//   n.m3u8                 media playlist n; segment number q becomes  n/q.ts (n/q.aac for
//                          the audio playlists, whose segments are raw AAC, not MPEG-TS)
//   n/q.ts                 the segment, looked up in μTube's copy of playlist n
//
// The links carry no YouTube URLs, so nothing a viewer sends can make μTube fetch anything but
// this video's own playlists and segments. Viewers watching the same stream share each
// playlist fetch, so YouTube sees one player however many are watching.
import { logger } from '../log.ts';

import { ytFetch, ytFetchAnswer } from '../net.ts';

import { stats }        from '../stats.ts';
import { SingleFlight } from '../util/singleflight.ts';
import { StreamError }  from './types.ts';

const log = logger('live');

/** A media playlist is fetched again after this long (segments are 5 s; YouTube's own players poll as often). */
const PLAYLIST_FRESH_MS       = 2_000;
const MASTER_MIN_REMAINING_MS = 30 * 60_000;
const IDLE_MS                 = 10 * 60_000;

/** Finds a live stream's HLS master URL and when it expires. */
export type ResolveLive = (videoId: string, fresh: boolean) => Promise<{ url: string; expiresAt: number }>;

/** A live stream being relayed: its rewritten master and its media playlists' YouTube URLs. */
interface Stream {
    expiresAt: number;
    /** The master, rewritten. */
    master:    string;
    /** Media playlists' YouTube URLs, by number. */
    playlists: string[];
    /** Which of them are audio (EXT-X-MEDIA TYPE=AUDIO). */
    audio:     Set<number>;
    lastUsed:  number;
}

/** A media playlist, rewritten, with its segments' YouTube URLs. */
interface Playlist {
    fetchedAt: number;
    /** Media sequence number of segments[0]. */
    firstSeq:  number;
    segments:  string[];
    /** Rewritten. */
    text:      string;
}

/**
 * Rewrite a master playlist: every URI (lines and URI="..." attributes) becomes `n.m3u8`.
 *
 * @param {string} text YouTube's master playlist
 *
 * @return {{ text: string; playlists: string[]; audio: Set<number> }}
 */
export function rewriteMaster(text: string): { text: string; playlists: string[]; audio: Set<number> } {
    const playlists: string[] = [];
    const audio               = new Set<number>();
    const local = (url: string) => {
        playlists.push(url);

        return `${playlists.length - 1}.m3u8`;
    };
    const out = text.split('\n').map((raw) => {
        const line = raw.trimEnd();

        if (!line) {
            return line;
        }

        if (!line.startsWith('#')) {
            return local(line);
        }

        return line.replace(/URI="([^"]+)"/g, (_, u: string) => {
            if (/^#EXT-X-MEDIA:.*TYPE=AUDIO/.test(line)) {
                audio.add(playlists.length);
            }

            return `URI="${local(u)}"`;
        });
    });

    return { text: out.join('\n'), playlists, audio };
}

/**
 * Audio-only version of a (rewritten) master: one variant, the audio rendition that the best video variant uses, so a
 * player fetches no video at all. Null if there is no separate audio.
 *
 * @param {string} master The rewritten master playlist
 *
 * @return {string | null}
 */
export function audioOnlyMaster(master: string): string | null {
    const lines  = master.split('\n');
    const groups = new Map<string, string>(); // GROUP-ID → URI

    for (const line of lines) {
        if (!/^#EXT-X-MEDIA:.*TYPE=AUDIO/.test(line)) {
            continue;
        }

        const group = /GROUP-ID="([^"]+)"/.exec(line)?.[1];
        const uri   = /URI="([^"]+)"/.exec(line)?.[1];

        if (group && uri && !groups.has(group)) {
            groups.set(group, uri);
        }
    }

    let best: { bandwidth: number; group: string; codecs?: string } | undefined;

    for (const line of lines) {
        if (!line.startsWith('#EXT-X-STREAM-INF:')) {
            continue;
        }

        const group     = /AUDIO="([^"]+)"/.exec(line)?.[1];
        const bandwidth = Number(/BANDWIDTH=(\d+)/.exec(line)?.[1] ?? 0);

        if (group && groups.has(group) && (!best || bandwidth > best.bandwidth)) {
            best = { bandwidth, group, codecs: /CODECS="([^"]+)"/.exec(line)?.[1] };
        }
    }

    const group = best?.group ?? groups.keys().next().value;

    if (!group) {
        return null;
    }

    const codec =
        best?.codecs
            ?.split(',')
            .map((c) => c.trim())
            .find((c) => c.startsWith('mp4a')) ?? 'mp4a.40.2';

    return `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=192000,CODECS="${codec}"\n${groups.get(group)}\n`;
}

/**
 * Rewrite a media playlist: segment q becomes `n/q.ts` (or .aac).
 *
 * @param {string}       text       YouTube's media playlist
 * @param {number}       n          The playlist's number in the master
 * @param {'ts' | 'aac'} [ext='ts'] The segments' file extension
 *
 * @return {Omit<Playlist, 'fetchedAt'>}
 */
export function rewriteMedia(text: string, n: number, ext: 'ts' | 'aac' = 'ts'): Omit<Playlist, 'fetchedAt'> {
    const firstSeq           = Number(/^#EXT-X-MEDIA-SEQUENCE:(\d+)/m.exec(text)?.[1] ?? 0);
    const segments: string[] = [];
    const out: string[]      = [];

    for (const raw of text.split('\n')) {
        const line = raw.trimEnd();

        if (line && !line.startsWith('#')) {
            out.push(`${n}/${firstSeq + segments.length}.${ext}`);
            segments.push(line);
        } else if (/URI="/.test(line)) {
            // Init sections or keys would need links of their own; YouTube's live HLS has none today.
            throw new StreamError('this live stream uses a playlist feature μTube does not handle yet', 502, true);
        } else {
            out.push(line);
        }
    }

    return { firstSeq, segments, text: out.join('\n') };
}

/** The live streams being relayed, for the status page. */
export interface LiveStatus {
    streams: Array<{ videoId: string; playlists: number; idleSecs: number }>;
}

/**
 * Relays live streams' HLS playlists and segments, so the browser only ever talks to μTube. Playlists are cached for a
 * few seconds and dropped when nobody asks for them.
 */
export class LiveService {
    private readonly streams = new Map<string, Stream>();
    private readonly playlists = new Map<string, Playlist>();
    private readonly streamFlight = new SingleFlight<string, Stream>();
    private readonly playlistFlight = new SingleFlight<string, Playlist>();
    private readonly sweeper: Timer;

    /**
     * Creates the service and its sweeper.
     *
     * @param {ResolveLive} resolve Finds a live stream's master URL
     */
    constructor(private readonly resolve: ResolveLive) {
        this.sweeper = setInterval(() => this.sweep(), 60_000);
        this.sweeper.unref?.();
    }

    /**
     * A live stream's master playlist, pointing at μTube.
     *
     * @param {string}  videoId           The live stream's ID
     * @param {boolean} [audioOnly=false] Offer only the sound
     *
     * @return {Promise<string>}
     *
     * @throws {StreamError} 422 when sound only is asked for but the stream has no separate sound
     */
    async master(videoId: string, audioOnly = false): Promise<string> {
        const master = (await this.stream(videoId)).master;

        if (!audioOnly) {
            return master;
        }

        const audio = audioOnlyMaster(master);

        if (!audio) {
            throw new StreamError('this live stream has no separate sound to play on its own', 422, true);
        }

        return audio;
    }

    /**
     * One of a live stream's media playlists, pointing at μTube.
     *
     * @param {string} videoId The live stream's ID
     * @param {number} n       The playlist's number in the master
     *
     * @return {Promise<string>}
     */
    async playlist(videoId: string, n: number): Promise<string> {
        return (await this.mediaPlaylist(videoId, n)).text;
    }

    /**
     * One segment, fetched from YouTube (refreshing the playlist once if it has moved on).
     *
     * @param {string}      videoId  The live stream's ID
     * @param {number}      n        The playlist's number
     * @param {number}      seq      The segment's media sequence number
     * @param {AbortSignal} [signal] Aborts when the client goes away
     *
     * @return {Promise<Response>}
     *
     * @throws {StreamError} When the segment is no longer in the playlist or YouTube refuses it
     */
    async segment(videoId: string, n: number, seq: number, signal?: AbortSignal): Promise<Response> {
        for (let attempt = 1; attempt <= 2; attempt++) {
            let p = await this.mediaPlaylist(videoId, n, attempt === 2);

            // Newer than our copy: the player has seen a fresher playlist than this one.
            if (seq >= p.firstSeq + p.segments.length && Date.now() - p.fetchedAt > 500) {
                p = await this.mediaPlaylist(videoId, n, true);
            }

            const url = p.segments[seq - p.firstSeq];

            if (!url) {
                throw new StreamError('that part of the live stream is no longer available', 404, true);
            }

            const res = await ytFetch(url, { signal });

            if (res.ok) {
                stats.live.segments++;

                return res;
            }

            await res.body?.cancel().catch(() => {});

            if (attempt === 1 && (res.status === 403 || res.status === 404 || res.status === 410)) {
                log.warn('segment refused; refreshing the stream once', { videoId, n, seq, status: res.status });
                this.streams.delete(videoId);

                continue;
            }

            throw new StreamError(`googlevideo answered HTTP ${res.status} for a live segment`, 502);
        }

        throw new StreamError('unreachable', 500);
    }

    /**
     * The streams being relayed, for the status page.
     *
     * @return {LiveStatus}
     */
    status(): LiveStatus {
        return {
            streams: [...this.streams.entries()].map(([videoId, s]) => ({
                videoId,
                playlists: s.playlists.length,
                idleSecs:  Math.round((Date.now() - s.lastUsed) / 1000),
            })),
        };
    }

    /**
     * Stops the sweeper.
     *
     * @return {void}
     */
    close(): void {
        clearInterval(this.sweeper);
    }

    // -------------------------------------------------------------------------------------------

    /**
     * A live stream's master, fetched and rewritten, cached until its URLs expire.
     *
     * @param {string}  videoId       The live stream's ID
     * @param {boolean} [fresh=false] Fetch it again even if cached
     *
     * @return {Promise<Stream>}
     */
    private async stream(videoId: string, fresh = false): Promise<Stream> {
        const s = this.streams.get(videoId);

        if (!fresh && s && s.expiresAt - Date.now() > MASTER_MIN_REMAINING_MS) {
            s.lastUsed = Date.now();

            return s;
        }

        return this.streamFlight.run(videoId, async () => {
            const { url, expiresAt } = await this.resolve(videoId, fresh || !!s);
            const res                = await ytFetchAnswer(url);

            if (!res.ok) {
                await res.body?.cancel().catch(() => {});

                throw new StreamError(`YouTube answered HTTP ${res.status} for the live playlist`, 502);
            }

            const { text, playlists, audio } = rewriteMaster(await res.text());

            if (!playlists.length) {
                throw new StreamError('the live playlist from YouTube was empty', 502);
            }

            const stream: Stream = { expiresAt, master: text, playlists, audio, lastUsed: Date.now() };

            this.streams.set(videoId, stream);
            log.info('live stream opened', { videoId, playlists: playlists.length });

            return stream;
        });
    }

    /**
     * A media playlist, fetched and rewritten, cached for a few seconds.
     *
     * @param {string}  videoId         The live stream's ID
     * @param {number}  n               The playlist's number
     * @param {boolean} [refresh=false] Fetch it again even if cached
     *
     * @return {Promise<Playlist>}
     */
    private async mediaPlaylist(videoId: string, n: number, refresh = false): Promise<Playlist> {
        const key    = `${videoId}/${n}`;
        const cached = this.playlists.get(key);

        if (cached && !refresh && Date.now() - cached.fetchedAt < PLAYLIST_FRESH_MS) {
            return cached;
        }

        return this.playlistFlight.run(key, async () => {
            for (let attempt = 1; attempt <= 2; attempt++) {
                const stream = await this.stream(videoId, attempt === 2);
                const url    = stream.playlists[n];

                if (url === undefined) {
                    throw new StreamError('no such live playlist', 404, true);
                }

                const res = await ytFetchAnswer(url);

                if (res.ok) {
                    stats.live.playlists++;

                    const p: Playlist = {
                        ...rewriteMedia(await res.text(), n, stream.audio.has(n) ? 'aac' : 'ts'),
                        fetchedAt: Date.now(),
                    };

                    this.playlists.set(key, p);

                    return p;
                }

                await res.body?.cancel().catch(() => {});

                if (attempt === 1 && res.status >= 400 && res.status < 500) {
                    log.warn('live playlist refused; refreshing the stream once', { videoId, n, status: res.status });

                    continue;
                }

                // The stream has probably ended: the page offers a reload.
                throw new StreamError(
                    `YouTube answered HTTP ${res.status} for the live playlist; the stream may have ended`,
                    502,
                );
            }

            throw new StreamError('unreachable', 500);
        });
    }

    /**
     * Drops streams and playlists nobody has asked for lately.
     *
     * @return {void}
     */
    private sweep(): void {
        const now = Date.now();

        for (const [id, s] of this.streams) {
            if (now - s.lastUsed > IDLE_MS) {
                this.streams.delete(id);
            }
        }

        for (const [key, p] of this.playlists) {
            if (now - p.fetchedAt > 60_000) {
                this.playlists.delete(key);
            }
        }
    }
}
