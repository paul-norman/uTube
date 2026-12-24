// Picks a source for a video and serves byte ranges from it. 'auto' tries the plain-URL clients first and falls back
// to SABR (or the other way round, with --source-order sabr-first). A googlevideo 403 on a plain URL gets one
// transparent refresh of the URLs; if that fails too, the video is marked plain-broken so the next manifest request
// (the player reloading) goes to SABR.
import fs                       from 'node:fs';
import type { SourceOrder }     from '../config.ts';
import { logger }               from '../log.ts';
import type { MinterManager }   from '../potoken/manager.ts';
import { stats }                from '../stats.ts';
import { Cooldown }             from '../util/cooldown.ts';
import { SingleFlight }         from '../util/singleflight.ts';
import type { YouTubeSessions } from '../youtube/sessions.ts';

import { fetchUpstreamRange, PlainSource, type PlainSet, type PlayerInfo } from './plain.ts';

import { SabrVideo, type SabrInfo, type SabrStatus } from './sabr.ts';

import {
    BlockedError,
    StreamError,
    WALL_PAUSES_MS,
    type SourceChoice,
    type SourceName,
    type StreamFormat,
    type StreamSet,
} from './types.ts';

const log = logger('streams');

const PLAIN_CHUNK            = 4 * 1024 * 1024;
const PLAIN_MIN_REMAINING_MS = 30 * 60_000; // re-resolve plain URLs that expire sooner than this
const PLAIN_BROKEN_MS        = 15 * 60_000;
const SABR_IDLE_MS           = 20 * 60_000;
const MAX_PLAIN_SETS         = 100;

/** What the stream service needs: YouTube sessions, the PO token minters, a cache folder and the source order. */
export interface ServiceDeps {
    sessions:     YouTubeSessions;
    minters:      MinterManager;
    cacheDir:     string;
    /** Which source 'auto' tries first (default direct-first). */
    sourceOrder?: SourceOrder;
}

/** The cached direct-link sets, the videos whose direct links failed, and the SABR videos, for the status page. */
export interface StreamsStatus {
    plain:       Array<{ videoId: string; client: string; formats: number; expiresInMin: number }>;
    plainBroken: Array<{ videoId: string; forMin: number }>;
    sabr:        SabrStatus[];
}

/**
 * Picks where a video's streams come from (direct links or SABR), keeps them while they're in use, and serves byte
 * ranges of them.
 */
export class StreamService {
    private readonly plain: PlainSource;
    private readonly plainSets = new Map<string, PlainSet>();
    private readonly sabrVideos = new Map<string, SabrVideo>();
    /** Videos whose direct links failed: until when SABR is used for them, and what failed. */
    private readonly plainBroken = new Map<string, { until: number; why: string; switched?: boolean }>();
    private readonly plainFlight = new SingleFlight<string, PlainSet>();
    private readonly sabrFlight = new SingleFlight<string, SabrVideo>();
    /** While YouTube walls SABR's player requests too. */
    private readonly sabrWall = new Cooldown(WALL_PAUSES_MS);
    private readonly sweeper: Timer;

    /**
     * Creates the service and its cache folder.
     *
     * @param {ServiceDeps} deps Sessions, minters, the cache folder and the source order
     */
    constructor(private readonly deps: ServiceDeps) {
        this.plain = new PlainSource(deps.sessions);
        fs.mkdirSync(deps.cacheDir, { recursive: true });
        this.sweeper = setInterval(() => this.sweep(), 60_000);
    }

    /**
     * A video's formats from the chosen source, counted for the status page.
     *
     * @param {string}       videoId The video's ID
     * @param {SourceChoice} choice  A source, or `auto` to follow the source order
     *
     * @return {Promise<StreamSet>}
     *
     * @throws {StreamError} When no source can play the video
     */
    async streamSet(videoId: string, choice: SourceChoice): Promise<StreamSet> {
        try {
            const set = await this.pickSet(videoId, choice);

            stats.manifests[set.source]++;

            return set;
        } catch (err) {
            stats.manifests.failed++;

            throw err;
        }
    }

    /**
     * A video's formats from the chosen source, or (for `auto`) the first source in the configured order that works,
     * falling back to the other.
     *
     * @param {string}       videoId The video's ID
     * @param {SourceChoice} choice  A source, or `auto`
     *
     * @return {Promise<StreamSet>}
     *
     * @throws {StreamError} When no source can play the video
     */
    private async pickSet(videoId: string, choice: SourceChoice): Promise<StreamSet> {
        if (choice === 'plain') {
            return this.getPlain(videoId);
        }

        if (choice === 'sabr') {
            return (await this.renewedSabr(videoId)).set;
        }

        if (this.deps.sourceOrder === 'sabr-first') {
            try {
                return (await this.renewedSabr(videoId)).set;
            } catch (err) {
                if (err instanceof StreamError && err.fatal) {
                    throw err;
                }

                log.info('SABR failed; falling back to the plain clients', { videoId, error: err });
                stats.manifests.fallbacks++;
            }

            return this.getPlain(videoId);
        }

        let blocked: BlockedError | undefined;
        let plainWhy = this.isPlainBroken(videoId)
            ? `they failed for this video in the last few minutes: ${this.plainBroken.get(videoId)!.why}`
            : '';

        if (!plainWhy) {
            try {
                return await this.getPlain(videoId);
            } catch (err) {
                if (err instanceof StreamError && err.fatal) {
                    throw err;
                }

                log.info('plain clients failed; falling back to SABR', { videoId, error: err });
                stats.manifests.fallbacks++;
                blocked  = err instanceof BlockedError ? err : undefined;
                plainWhy = (err as Error).message;
            }
        }

        try {
            const { set } = await this.renewedSabr(videoId);
            const broken  = this.plainBroken.get(videoId);

            // Once for each time the links break, however often the page is loaded meanwhile.
            if (broken && !broken.switched) {
                broken.switched = true;
                stats.manifests.fallbacks++;
            }

            return set;
        } catch (err) {
            if (err instanceof StreamError && err.fatal) {
                throw err;
            }

            // That YouTube is blocking the address says more than why SABR couldn't help.
            if (blocked) {
                throw blocked;
            }

            // Both reasons: SABR is only the fallback, so its failure alone hides what went wrong first.
            const sabrWhy = (err as Error).message;
            const status  = err instanceof StreamError ? err.status : 502;

            throw new StreamError(
                `Direct links failed (${plainWhy}), and SABR couldn't help either: ${sabrWhy}`,
                status,
            );
        }
    }

    /**
     * A live stream's HLS master URL (see live.ts).
     *
     * @param {string}  videoId The live stream's ID
     * @param {boolean} fresh   Ask YouTube again rather than use a cached answer
     *
     * @return {Promise<{ url: string; expiresAt: number }>}
     */
    liveUrl(videoId: string, fresh: boolean): Promise<{ url: string; expiresAt: number }> {
        return this.plain.resolveLive(videoId, { fresh });
    }

    /**
     * One format of a video from a source.
     *
     * @param {string}     videoId The video's ID
     * @param {SourceName} source  The source
     * @param {string}     key     The format's key
     *
     * @return {Promise<StreamFormat>}
     *
     * @throws {StreamError} When the format is unknown
     */
    async format(videoId: string, source: SourceName, key: string): Promise<StreamFormat> {
        const set = source === 'plain' ? await this.getPlain(videoId) : (await this.getSabr(videoId)).set;
        const fmt = set.formats.find((f) => f.key === key);

        if (!fmt) {
            throw new StreamError(`unknown format ${key} for ${videoId}`, 404);
        }

        return fmt;
    }

    /**
     * A byte range of one format, from its source.
     *
     * @param {string}       videoId  The video's ID
     * @param {SourceName}   source   The source
     * @param {StreamFormat} fmt      The format
     * @param {number}       start    The first byte
     * @param {number}       end      The last byte (inclusive)
     * @param {AbortSignal}  [signal] Aborts when the client goes away
     * @param {(ms: number) => void} [waited] Told how much of the wait was YouTube holding back a new SABR stream
     *
     * @return {Promise<ReadableStream<Uint8Array>>}
     */
    async open(
        videoId: string,
        source: SourceName,
        fmt: StreamFormat,
        start: number,
        end: number,
        signal?: AbortSignal,
        waited?: (ms: number) => void,
    ): Promise<ReadableStream<Uint8Array>> {
        if (source === 'sabr') {
            return (await this.getSabr(videoId)).serve(fmt.key, start, end, signal, waited);
        }

        return this.openPlain(videoId, fmt, start, end, signal);
    }

    /**
     * The cached direct-link sets, broken videos and SABR videos, for the status page.
     *
     * @return {StreamsStatus}
     */
    status(): StreamsStatus {
        return {
            plain: [...this.plainSets.values()].map((s) => ({
                videoId:      s.videoId,
                client:       s.client,
                formats:      s.formats.length,
                expiresInMin: Math.round((s.expiresAt - Date.now()) / 60_000),
            })),
            plainBroken: [...this.plainBroken.entries()].map(([videoId, { until }]) => ({
                videoId,
                forMin: Math.round((until - Date.now()) / 60_000),
            })),
            sabr: [...this.sabrVideos.values()].map((v) => v.status()),
        };
    }

    /**
     * Stops the sweeper and closes every SABR video (deleting its cache).
     *
     * @return {void}
     */
    close(): void {
        clearInterval(this.sweeper);

        for (const v of this.sabrVideos.values()) {
            v.close();
        }

        this.sabrVideos.clear();
    }

    // -------------------------------------------------------------------------------------------

    /**
     * Whether a video's direct links failed recently (so SABR is tried first for a while).
     *
     * @param {string} videoId The video's ID
     *
     * @return {boolean}
     */
    private isPlainBroken(videoId: string): boolean {
        const until = this.plainBroken.get(videoId)?.until;

        return until !== undefined && until > Date.now();
    }

    /**
     * A video's player response (title, description, channel, length...), shared with playback: details then manifest
     * costs YouTube one request. Live videos have details but no plain set.
     *
     * @param {string} videoId The video's ID
     *
     * @return {Promise<PlayerInfo>}
     */
    async playerInfo(videoId: string): Promise<PlayerInfo> {
        const hit = this.plain.recentInfo(videoId) ?? this.cachedPlain(videoId)?.player;

        if (hit) {
            return hit;
        }

        try {
            await this.getPlain(videoId);
        } catch (err) {
            const late = this.plain.recentInfo(videoId);

            if (late) {
                return late;
            }

            throw err;
        }

        const info = this.plain.recentInfo(videoId) ?? this.cachedPlain(videoId)?.player;

        if (!info) {
            throw new StreamError('YouTube returned no details for this video', 502);
        }

        return info;
    }

    /**
     * A video's details from SABR's player response, for when the direct clients are blocked: its PO token may get
     * through where they don't. The video is then ready to play over SABR.
     *
     * @param {string} videoId The video's ID
     *
     * @return {Promise<SabrInfo>}
     *
     * @throws {StreamError} When SABR can't play it either
     */
    async sabrInfo(videoId: string): Promise<SabrInfo> {
        return (await this.renewedSabr(videoId)).info;
    }

    /**
     * A video's cached direct-link set, if it hasn't expired.
     *
     * @param {string} videoId The video's ID
     *
     * @return {PlainSet | undefined}
     */
    private cachedPlain(videoId: string): PlainSet | undefined {
        const s = this.plainSets.get(videoId);

        return s && s.expiresAt > Date.now() ? s : undefined;
    }

    /**
     * Forgets that a video's direct links failed, and the links themselves: the next request asks YouTube for new
     * ones. For playing on speakers, where nobody may be there to choose another source.
     *
     * @param {string} videoId The video's ID
     *
     * @return {void}
     */
    tryAfresh(videoId: string): void {
        if (this.plainBroken.delete(videoId)) {
            this.plainSets.delete(videoId);
        }
    }

    /**
     * A video's direct-link set, cached until shortly before its links expire.
     *
     * @param {string}  videoId       The video's ID
     * @param {boolean} [force=false] Fetch a new set even if one is cached
     *
     * @return {Promise<PlainSet>}
     */
    private getPlain(videoId: string, force = false): Promise<PlainSet> {
        const cached = this.plainSets.get(videoId);

        if (!force && cached && cached.expiresAt - Date.now() > PLAIN_MIN_REMAINING_MS) {
            this.keepPlain(videoId, cached);

            return Promise.resolve(cached);
        }

        return this.plainFlight.run(videoId, async () => {
            try {
                const set = await this.plain.resolve(videoId, { fresh: force });

                this.keepPlain(videoId, set);

                return set;
            } catch (err) {
                // The links being replaced early still work for a while.
                if (!force && cached && cached.expiresAt - Date.now() > 60_000) {
                    return cached;
                }

                throw err;
            }
        });
    }

    /**
     * Caches a direct-link set as the most recently used, dropping the least recently used ones past the limit: each
     * holds YouTube's whole answer, and looking up an imported playlist's titles makes thousands.
     *
     * @param {string}   videoId The video's ID
     * @param {PlainSet} set     The set
     *
     * @return {void}
     */
    private keepPlain(videoId: string, set: PlainSet): void {
        this.plainSets.delete(videoId);
        this.plainSets.set(videoId, set);

        while (this.plainSets.size > MAX_PLAIN_SETS) {
            this.plainSets.delete(this.plainSets.keys().next().value!);
        }
    }

    /**
     * A video's SABR player for a page or player starting afresh: one that has failed is replaced, so that loading the
     * video again can work. (Byte ranges still under way on the failed one just fail.)
     *
     * @param {string} videoId The video's ID
     *
     * @return {Promise<SabrVideo>}
     */
    private renewedSabr(videoId: string): Promise<SabrVideo> {
        const existing = this.sabrVideos.get(videoId);

        if (existing?.failed) {
            log.info('opening a failed SABR video again', { videoId });
            this.sabrVideos.delete(videoId);
            existing.close();
        }

        return this.getSabr(videoId);
    }

    /**
     * A video's SABR player, created on first use and shared.
     *
     * @param {string} videoId The video's ID
     *
     * @return {Promise<SabrVideo>}
     */
    private getSabr(videoId: string): Promise<SabrVideo> {
        const existing = this.sabrVideos.get(videoId);

        if (existing) {
            return Promise.resolve(existing);
        }

        return this.sabrFlight.run(videoId, async () => {
            if (this.sabrWall.paused) {
                throw new BlockedError('SABR is paused');
            }

            try {
                const video = await SabrVideo.create(this.deps, videoId);

                this.sabrWall.worked();
                this.sabrVideos.set(videoId, video);

                return video;
            } catch (err) {
                if (err instanceof BlockedError) {
                    const ms = this.sabrWall.refused();

                    if (ms) {
                        log.warn('YouTube walled SABR too; not trying it for a while', { minutes: ms / 60_000 });
                    }
                }

                throw err;
            }
        });
    }

    /**
     * A byte range of one format over its direct link, fetched in chunks that stay under YouTube's throttling.
     *
     * @param {string}       videoId  The video's ID
     * @param {StreamFormat} fmt      The format
     * @param {number}       start    The first byte
     * @param {number}       end      The last byte (inclusive)
     * @param {AbortSignal}  [signal] Aborts when the client goes away
     *
     * @return {Promise<ReadableStream<Uint8Array>>}
     */
    private async openPlain(
        videoId: string,
        fmt: StreamFormat,
        start: number,
        end: number,
        signal?: AbortSignal,
    ): Promise<ReadableStream<Uint8Array>> {
        // Fetch the first chunk before answering, so a failure becomes an HTTP error the player
        // retries, not a truncated body.
        const firstEnd = Math.min(end, start + PLAIN_CHUNK - 1);
        const first    = await this.fetchPlainChunk(videoId, fmt, start, firstEnd, signal);
        const self     = this;

        async function* parts(): AsyncGenerator<Uint8Array> {
            for (let s = start; s <= end; s += PLAIN_CHUNK) {
                const res =
                    s === start
                        ? first
                        : await self.fetchPlainChunk(videoId, fmt, s, Math.min(end, s + PLAIN_CHUNK - 1), signal);

                for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
                    stats.plain.bytesServed += part.byteLength;
                    yield part;
                }
            }
        }

        const it = parts();

        return new ReadableStream<Uint8Array>({
            async pull(controller) {
                try {
                    const { value, done } = await it.next();

                    if (done) {
                        controller.close();
                    } else {
                        controller.enqueue(value);
                    }
                } catch (err) {
                    controller.error(err);
                }
            },
            async cancel() {
                await it.return(undefined);
            },
        });
    }

    /**
     * One chunk of a direct link, refreshing the link once if it has expired and marking the video broken if it still
     * fails. Once broken, the video's chunks fail at once without asking YouTube: the player's retries (several
     * formats, several attempts each) would otherwise each fetch new links twice, and hammering YouTube while it
     * refuses this address is what keeps it refusing.
     *
     * @param {string}       videoId  The video's ID
     * @param {StreamFormat} fmt      The format
     * @param {number}       start    The first byte
     * @param {number}       end      The last byte (inclusive)
     * @param {AbortSignal}  [signal] Aborts when the client goes away
     *
     * @return {Promise<Response>}
     *
     * @throws {StreamError} When YouTube refuses the chunk
     */
    private async fetchPlainChunk(
        videoId: string,
        fmt: StreamFormat,
        start: number,
        end: number,
        signal?: AbortSignal,
    ): Promise<Response> {
        if (this.isPlainBroken(videoId)) {
            throw new StreamError('the direct links failed for this video; reload to switch to SABR', 409);
        }

        for (let attempt = 1; attempt <= 2; attempt++) {
            const set     = await this.getPlain(videoId, attempt === 2);
            const url     = set.urls.get(fmt.key);
            const current = set.formats.find((f) => f.key === fmt.key);

            if (!url || !current || current.lmt !== fmt.lmt) {
                this.markPlainBroken(videoId, 'the video changed on YouTube while playing');

                throw new StreamError('the format changed upstream; reload the manifest', 409);
            }

            const res = await this.fetchRange(videoId, url, start, end, signal);

            if (res.ok) {
                return res;
            }

            await res.body?.cancel().catch(() => {});

            if ((res.status === 403 || res.status === 410) && attempt === 1) {
                stats.plain.upstream403++;
                stats.plain.refreshes++;
                log.warn('googlevideo refused a range; refreshing the URLs once', {
                    videoId,
                    key:    fmt.key,
                    status: res.status,
                    start,
                });

                continue;
            }

            this.markPlainBroken(videoId, `YouTube's video server answered HTTP ${res.status}`);

            throw new StreamError(`googlevideo answered HTTP ${res.status}; reload to switch to SABR`, 409);
        }

        throw new StreamError('unreachable', 500);
    }

    /**
     * A range from YouTube's video servers, tried a second time when the connection fails (a kept-alive connection the
     * server had already closed, say), which nearly always works.
     *
     * @param {string}      videoId  The video's ID, for the log
     * @param {string}      url      The format's direct link
     * @param {number}      start    The first byte
     * @param {number}      end      The last byte (inclusive)
     * @param {AbortSignal} [signal] Aborts when the client goes away
     *
     * @return {Promise<Response>}
     *
     * @throws {StreamError} 502 when the second try fails too, 499 when the client went away (not an error to log)
     */
    private async fetchRange(
        videoId: string,
        url: string,
        start: number,
        end: number,
        signal?: AbortSignal,
    ): Promise<Response> {
        try {
            return await fetchUpstreamRange(url, start, end, signal);
        } catch (err) {
            if (signal?.aborted) {
                throw new StreamError('client went away', 499);
            }

            log.warn('googlevideo connection failed; trying again', { videoId, error: String(err) });
        }

        try {
            return await fetchUpstreamRange(url, start, end, signal);
        } catch (err) {
            if (signal?.aborted) {
                throw new StreamError('client went away', 499);
            }

            log.warn('googlevideo connection failed again', { videoId, error: String(err) });

            throw new StreamError(`could not reach YouTube's video server: ${err}`, 502);
        }
    }

    /**
     * Remembers that a video's direct links failed, so SABR is used for it for a while.
     *
     * @param {string} videoId The video's ID
     * @param {string} why     What failed, for the log
     *
     * @return {void}
     */
    private markPlainBroken(videoId: string, why: string): void {
        log.warn('plain source marked broken for this video', { videoId, why, minutes: PLAIN_BROKEN_MS / 60_000 });
        this.plainBroken.set(videoId, { until: Date.now() + PLAIN_BROKEN_MS, why });
        this.plainSets.delete(videoId);
    }

    /**
     * Drops expired direct-link sets and broken marks, and closes SABR videos that haven't been used for a while.
     *
     * @return {void}
     */
    private sweep(): void {
        const now = Date.now();

        for (const [id, v] of this.sabrVideos) {
            if (now - v.lastUsed > SABR_IDLE_MS) {
                log.debug('closing idle SABR video', { videoId: id });
                v.close();
                this.sabrVideos.delete(id);
            }
        }

        for (const [id, s] of this.plainSets) {
            if (s.expiresAt < now) {
                this.plainSets.delete(id);
            }
        }

        for (const [id, { until }] of this.plainBroken) {
            if (until < now) {
                this.plainBroken.delete(id);
            }
        }
    }
}
