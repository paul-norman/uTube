// The SABR source: YouTube's own web streaming protocol, with a video-bound PO token.
//
// SABR hands out segments in time order, when it decides; players want byte ranges. So each
// format gets a sparse file the size of YouTube's original file, and every segment is written
// at its original offset (MediaHeader.segmentByteRangeStart). The player's range requests are
// answered from the file, waiting for bytes that are on their way. One paced fetcher per track
// type (video, audio) runs a SABR stream; it reads no further than the last byte asked for plus
// READ_AHEAD, and backpressure stops SABR asking YouTube for more. A request for a byte the
// running fetcher won't reach soon (a seek, a quality change) restarts it at that byte's time,
// taken from the format's sidx index.
import { captionTracks }                            from './captions.ts';
import fs                                           from 'node:fs';
import path                                         from 'node:path';
import { SabrStream }                               from 'googlevideo/sabr-stream';
import type { MediaHeader }                         from 'googlevideo/protos';
import type { SabrFormat }                          from 'googlevideo/shared-types';
import { buildSabrFormat, EnabledTrackTypes }       from 'googlevideo/utils';
import { Constants, YTNodes, type Innertube }       from 'youtubei.js';
import { logger }                                   from '../log.ts';
import { ytFetch }                                  from '../net.ts';
import type { MintedToken, MinterManager }          from '../potoken/manager.ts';
import { stats }                                    from '../stats.ts';
import { RangeSet }                                 from '../util/ranges.ts';
import type { YouTubeSessions }                     from '../youtube/sessions.ts';
import { durationFromFormats, toStreamFormats }     from './formats.ts';
import { entryForByte, parseSidx, type IndexEntry } from './sidx.ts';

import { BlockedError, isWall, StreamError, type StreamFormat, type StreamSet } from './types.ts';

const log = logger('sabr');

const MiB                  = 1024 * 1024;
const READ_AHEAD           = 24 * MiB; // TubeHaus' figure; plenty for smooth playback, little waste on early exits
const NEAR_FRONTIER        = 4 * MiB; // a byte this close ahead of a running fetcher will arrive soon
const FETCHER_IDLE_MS      = 90_000; // stop a fetcher nobody has asked anything of for this long
const WAIT_TIMEOUT_MS      = 45_000;
const MAX_FETCHER_RESTARTS = 4;
const RESTARTS_FORGIVEN_MS = 60_000; // a fetcher that ran this long had recovered
const RESPONSE_SLICE       = 4 * MiB;

/** What SABR playback needs: YouTube sessions, the PO token minters, and a folder for the cached bytes. */
export interface SabrDeps {
    sessions: YouTubeSessions;
    minters:  MinterManager;
    cacheDir: string;
}

/** Where and how to ask YouTube for this video's SABR stream. */
interface Streaming {
    url:        string;
    ustreamer:  string;
    clientInfo: { clientName: number; clientVersion: string };
}

// ---------------------------------------------------------------------------------------------

/**
 * A file on disk filled in piece by piece as SABR delivers bytes, which knows which ranges it has and wakes anyone
 * waiting for more.
 */
class SparseFile {
    readonly ranges = new RangeSet();
    private readonly fd: number;
    private closed = false;
    private readonly listeners = new Set<() => void>();

    /**
     * Creates the file (sparse, at its full size).
     *
     * @param {string} filePath Where to create it
     * @param {number} size     The format's length in bytes
     */
    constructor(
        readonly filePath: string,
        readonly size: number,
    ) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        this.fd = fs.openSync(filePath, 'w+');
        fs.ftruncateSync(this.fd, size); // sparse: disk is only used for what gets written
    }

    /**
     * Writes bytes at an offset (cut at the end of the file), records the range and wakes waiters.
     *
     * @param {number}     offset Where the bytes start
     * @param {Uint8Array} data   The bytes
     *
     * @return {void}
     */
    write(offset: number, data: Uint8Array): void {
        // Once closed, the system may have given the file's number to another file: never write there.
        if (this.closed || offset >= this.size) {
            return;
        }

        const bytes = offset + data.byteLength > this.size ? data.subarray(0, this.size - offset) : data;

        fs.writeSync(this.fd, bytes, 0, bytes.byteLength, offset);
        this.ranges.add(offset, offset + bytes.byteLength - 1);

        for (const listener of [...this.listeners]) {
            listener();
        }
    }

    /**
     * Whether every byte of a range has arrived.
     *
     * @param {number} start The first byte
     * @param {number} end   The last byte (inclusive)
     *
     * @return {boolean}
     */
    has(start: number, end: number): boolean {
        return this.ranges.has(start, end);
    }

    /**
     * Reads a range (which must have arrived).
     *
     * @param {number} start The first byte
     * @param {number} end   The last byte (inclusive)
     *
     * @return {Uint8Array}
     *
     * @throws {StreamError} When the file has been closed
     */
    read(start: number, end: number): Uint8Array {
        if (this.closed) {
            throw new StreamError('stream closed', 410);
        }

        const buf = Buffer.allocUnsafe(end - start + 1);

        fs.readSync(this.fd, buf, 0, buf.length, start);

        return buf;
    }

    /**
     * Resolves on the next write, after `ms`, or when `signal` aborts.
     *
     * @param {number}      ms       The longest to wait
     * @param {AbortSignal} [signal] Stops the wait early
     *
     * @return {Promise<void>}
     */
    changed(ms: number, signal?: AbortSignal): Promise<void> {
        return new Promise((resolve) => {
            const done = () => {
                clearTimeout(timer);
                this.listeners.delete(done);
                signal?.removeEventListener('abort', done);
                resolve();
            };
            const timer = setTimeout(done, ms);

            this.listeners.add(done);
            signal?.addEventListener('abort', done);
        });
    }

    /**
     * Closes the file (the folder is removed with the video).
     *
     * @return {void}
     */
    close(): void {
        if (this.closed) {
            return;
        }

        this.closed = true;

        try {
            fs.closeSync(this.fd);
        } catch {}

        fs.rmSync(this.filePath, { force: true });
    }
}

/** One SABR stream fetching one track (video or audio) from a byte position onwards, and where it's got to. */
interface Fetcher {
    id:                 number;
    kind:               'video' | 'audio';
    key:                string;
    /** Media bytes from here on are what this fetcher is filling. */
    startByte:          number;
    requestedStartByte: number;
    requestedStartMs:   number;
    /** Last byte written contiguously from startByte (startByte - 1 before the first one). */
    frontier:           number;
    /** Don't read past this byte until someone asks for more. */
    allowUntil:         number;
    lastDemand:         number;
    generation:         number;
    startedAt:          number;
    /** When its first sound or picture came: until then, YouTube is holding it back. */
    mediaAt?:           number;
    restarts:           number;
    stopped:            boolean;
    done:               boolean;
    /** YouTube rejected this stream's minter: abort and restart on a new one. */
    rejected:           boolean;
    sabr?:              SabrStream;
    wake?:              () => void;
}

let nextFetcherId = 0;

/**
 * How much of a wait for bytes was YouTube holding back a new stream (about five seconds each time), rather than the
 * bytes taking their time.
 *
 * @param {number}                                  from    When they were asked for (ms)
 * @param {number}                                  to      When they had come (ms)
 * @param {Pick<Fetcher, 'startedAt' | 'mediaAt'>} fetcher When the stream was started, and when it first gave something
 *
 * @return {number} Milliseconds
 */
export const heldBack = (from: number, to: number, fetcher: Pick<Fetcher, 'startedAt' | 'mediaAt'>): number =>
    Math.max(0, Math.min(to, fetcher.mediaAt ?? to) - Math.max(from, fetcher.startedAt));

/**
 * Pair each segment the stream emits with its MediaHeader. SabrStream enqueues every complete segment as one chunk but
 * doesn't hand out the header with it, so wrap its segment buffer's finalizeSegment (googlevideo 5.2.0 internals, hence
 * the pinned version) and record the header of every segment it is about to enqueue, in order. Chunks are matched to
 * headers by length.
 *
 * @param {SabrStream}                                    sabr     The stream
 * @param {(header: MediaHeader, length: number) => void} onHeader Called with each segment's header and length before
 *                                                                 the segment is enqueued
 *
 * @return {void}
 */
function hookSegmentHeaders(sabr: SabrStream, onHeader: (header: MediaHeader, length: number) => void): void {
    const buffer   = (sabr as unknown as { segmentBuffer?: any }).segmentBuffer;
    const original = buffer?.finalizeSegment;

    if (!buffer || typeof original !== 'function' || !(buffer.pendingSegments instanceof Map)) {
        throw new Error('googlevideo internals changed: cannot map SABR segments to byte offsets');
    }

    buffer.finalizeSegment = (headerId: number) => {
        const pending = buffer.pendingSegments.get(headerId);

        if (pending) {
            const expected = Number(pending.mediaHeader.segmentLengthBytes || 0);

            if (!(expected > 0 && pending.loadedLengthBytes !== expected)) {
                onHeader(pending.mediaHeader, pending.loadedLengthBytes);
            }
        }

        return original.call(buffer, headerId);
    };
}

/** A SABR player response, its streaming URL and ustreamer config, and the minter generation whose token it used. */
interface SabrPlayerResponse {
    pr:         any;
    url?:       string;
    ustreamer?: string;
    generation: number;
}

/**
 * A WEB player request carrying a video-bound PO token from the given minter, which gives the SABR streaming URL.
 *
 * @param {Innertube}     yt                      The session belonging to the minter (same visitor data)
 * @param {MinterManager} minters                 The minters
 * @param {number}        generation              The minter to mint the token with
 * @param {string}        videoId                 The video's ID
 * @param {unknown}       [reloadPlaybackContext] YouTube's reload context, when it asked for a reload
 *
 * @return {Promise<SabrPlayerResponse>}
 */
async function sabrPlayerRequest(
    yt: Innertube,
    minters: MinterManager,
    generation: number,
    videoId: string,
    reloadPlaybackContext?: unknown,
): Promise<SabrPlayerResponse> {
    const token = await minters.mintFor(generation, videoId);
    const extra: Record<string, any> = {
        playbackContext: {
            contentPlaybackContext: {
                vis:                0,
                splay:              false,
                lactMilliseconds:   '-1',
                signatureTimestamp: yt.session.player?.signature_timestamp,
            },
        },
        serviceIntegrityDimensions: { poToken: token.websafe },
        contentCheckOk:             true,
        racyCheckOk:                true,
        client:                     'WEB',
        parse:                      true,
    };

    if (reloadPlaybackContext) {
        extra.playbackContext.reloadPlaybackContext = reloadPlaybackContext;
    }

    const pr: any = await new YTNodes.NavigationEndpoint({ watchEndpoint: { videoId } }).call(yt.actions, extra);

    const rawUrl: string | undefined = pr.streaming_data?.server_abr_streaming_url;

    const url = rawUrl ? await yt.session.player!.decipher(rawUrl) : undefined;
    const ustreamer: string | undefined =
        pr.player_config?.media_common_config?.media_ustreamer_request_config?.video_playback_ustreamer_config;

    return { pr, url, ustreamer, generation: token.generation };
}

// ---------------------------------------------------------------------------------------------

/** One SABR video's files, fetchers and failure (if any), for the status page. */
export interface SabrStatus {
    videoId:  string;
    source:   'sabr';
    idleSecs: number;
    failure?: string;
    /** The format keys whose segment index is known. */
    indexed:  string[];
    files:    Array<{ key: string; heldMB: number; sizeMB: number }>;
    fetchers: FetcherStatus[];
}

/** A video's details from the SABR player response, named as in youtubei.js's own `getBasicInfo`. */
export interface SabrInfo {
    basic_info:     Record<string, any>;
    streaming_data: any;
    storyboards?:   any;
}

/** Where one SABR fetcher has got to. */
export interface FetcherStatus {
    kind:       'video' | 'audio';
    key:        string;
    startByte:  number;
    frontier:   number;
    allowUntil: number;
    restarts:   number;
    done:       boolean;
    stopped:    boolean;
    generation: number;
}

/**
 * One video played over SABR: fetches its tracks into sparse files as the player asks for them, and serves byte ranges
 * from those files. Fetchers start where the player reads and run only a little ahead of it.
 */
export class SabrVideo {
    lastUsed = Date.now();
    private readonly files = new Map<string, SparseFile>();
    private readonly index = new Map<string, IndexEntry[]>();
    private readonly fetchers: Partial<Record<'video' | 'audio', Fetcher>> = {};
    private failure?: StreamError;
    private closed = false;
    private bindFlight?: Promise<void>;
    /** One video-bound token per minter, reused by every stream of this video. */
    private token?: Promise<MintedToken>;
    private tokenGeneration = -1;

    /**
     * Use create().
     *
     * @param {SabrDeps}                deps            Sessions, minters and the cache folder
     * @param {StreamSet}               set             The video's formats
     * @param {SabrInfo}                info            The video's details
     * @param {Innertube}               yt              The session bound to the current minter
     * @param {Streaming}               streaming       Where to ask for the stream
     * @param {SabrFormat[]}            sabrFormats     YouTube's format descriptions, for the SABR requests
     * @param {Map<string, SabrFormat>} sabrFormatByKey The same, by format key
     * @param {string}                  dir             This video's cache folder
     * @param {number}                  generation      The minter the session belongs to
     */
    private constructor(
        private readonly deps: SabrDeps,
        readonly set: StreamSet,
        readonly info: SabrInfo,
        private yt: Innertube,
        private readonly streaming: Streaming,
        private readonly sabrFormats: SabrFormat[],
        private readonly sabrFormatByKey: Map<string, SabrFormat>,
        private readonly dir: string,
        private generation: number,
    ) {}

    /**
     * Gets a minter, makes the SABR player request and prepares the video's cache folder.
     *
     * @param {SabrDeps} deps    Sessions, minters and the cache folder
     * @param {string}   videoId The video's ID
     *
     * @return {Promise<SabrVideo>}
     *
     * @throws {StreamError} When the video can't be played or YouTube gives no SABR stream
     */
    static async create(deps: SabrDeps, videoId: string): Promise<SabrVideo> {
        const minter = await deps.minters.acquire();
        const yt     = await deps.sessions.sabr(minter.generation, minter.visitorData);
        const { pr, url, ustreamer, generation } = await sabrPlayerRequest(
            yt,
            deps.minters,
            minter.generation,
            videoId,
        );

        const status: string = pr.playability_status?.status ?? 'UNKNOWN';
        const reason: string = pr.playability_status?.reason ?? '';

        if (status !== 'OK') {
            stats.sabr.failed++;

            if (isWall(status, reason)) {
                throw new BlockedError('SABR: "not a bot" wall');
            }

            const age = /\bage\b/i.test(reason) || status.startsWith('AGE_');

            throw new StreamError(
                age
                    ? `age-restricted (${reason || status}); μTube never signs in, so it can't play this`
                    : `YouTube refused playback: ${status}${reason ? ` (${reason})` : ''}`,
                age ? 403 : 502,
                age || status === 'ERROR' || status === 'UNPLAYABLE',
            );
        }

        if (pr.video_details?.is_live || pr.video_details?.is_upcoming) {
            throw new StreamError('live and upcoming streams are not supported yet', 501, true);
        }

        if (!url || !ustreamer) {
            stats.sabr.failed++;

            throw new StreamError('YouTube returned no SABR streaming data', 502);
        }

        const raw     = pr.streaming_data?.adaptive_formats ?? [];
        // MP4 only: segment times come from the sidx index, which WebM formats don't have.
        const formats = toStreamFormats(raw, (f) => f.mimeType === 'video/mp4' || f.mimeType === 'audio/mp4');

        if (!formats.some((f) => f.kind === 'video') || !formats.some((f) => f.kind === 'audio')) {
            stats.sabr.failed++;

            throw new StreamError('no usable MP4 formats in the SABR response', 502);
        }

        const sabrFormats: SabrFormat[] = raw.map(buildSabrFormat);

        const byKey = new Map<string, SabrFormat>();

        for (const f of raw) {
            const key = String(f.itag);

            if (
                !byKey.has(key) &&
                formats.some((sf) => sf.key === key) &&
                !f.is_drc &&
                (!f.audio_track || f.audio_track.audio_is_default)
            ) {
                byKey.set(key, buildSabrFormat(f));
            }
        }

        const set: StreamSet = {
            videoId,
            source:      'sabr',
            client:      'WEB (SABR)',
            durationSec: durationFromFormats(raw, Number(pr.video_details?.duration) || 0),
            formats,
            captions: captionTracks(pr),
        };
        const info = {
            basic_info:     pr.video_details ?? {},
            streaming_data: pr.streaming_data,
            storyboards:    pr.storyboards,
        };
        const streaming: Streaming = {
            url,
            ustreamer,
            clientInfo: {
                clientName:    Number(Constants.CLIENT_NAME_IDS.WEB),
                clientVersion: yt.session.context.client.clientVersion,
            },
        };

        stats.sabr.resolved++;
        log.info('resolved', { videoId, formats: formats.length, generation });

        const dir = path.join(deps.cacheDir, `${videoId}-${Date.now().toString(36)}`);

        return new SabrVideo(deps, set, info, yt, streaming, sabrFormats, byKey, dir, generation);
    }

    /**
     * Whether it has failed for good: only a new one can play the video.
     *
     * @return {boolean}
     */
    get failed(): boolean {
        return !!this.failure;
    }

    /**
     * Bytes [start, end] of a format, as a stream. Resolves once the first bytes are held.
     *
     * @param {string}      key      The format's key
     * @param {number}      start    The first byte
     * @param {number}      end      The last byte (inclusive)
     * @param {AbortSignal} [signal] Aborts the wait when the client goes away
     * @param {(ms: number) => void} [waited] Told how much of the wait was YouTube holding back a new stream
     *
     * @return {Promise<ReadableStream<Uint8Array>>}
     *
     * @throws {StreamError} When the format is unknown or the bytes don't arrive in time
     */
    async serve(
        key: string,
        start: number,
        end: number,
        signal?: AbortSignal,
        waited?: (ms: number) => void,
    ): Promise<ReadableStream<Uint8Array>> {
        const fmt = this.set.formats.find((f) => f.key === key);

        if (!fmt) {
            throw new StreamError(`unknown format ${key}`, 404);
        }

        const file     = this.file(fmt);
        const firstEnd = Math.min(end, start + RESPONSE_SLICE - 1);

        const askedAt = Date.now();

        await this.waitFor(fmt, file, start, firstEnd, signal);

        const f = this.fetchers[fmt.kind];

        if (waited && f?.key === key) {
            waited(heldBack(askedAt, Date.now(), f));
        }

        let pos = start;

        return new ReadableStream<Uint8Array>({
            pull: async (controller) => {
                try {
                    if (pos > end) {
                        return controller.close();
                    }

                    await this.waitFor(fmt, file, pos, Math.min(end, pos + RESPONSE_SLICE - 1), signal);

                    const until = Math.min(end, file.ranges.coveredUntil(pos), pos + RESPONSE_SLICE - 1);
                    const chunk = file.read(pos, until);

                    stats.sabr.bytesServed += chunk.byteLength;
                    pos = until + 1;
                    controller.enqueue(chunk);
                } catch (err) {
                    controller.error(err);
                }
            },
        });
    }

    /**
     * Stops the fetchers, closes the files and deletes the cache folder.
     *
     * @return {void}
     */
    close(): void {
        this.closed = true;

        for (const f of Object.values(this.fetchers)) {
            if (f) {
                this.stopFetcher(f, 'closed');
            }
        }

        for (const file of this.files.values()) {
            file.close();
        }

        fs.rmSync(this.dir, { recursive: true, force: true });
    }

    /**
     * The video's files and fetchers, for the status page.
     *
     * @return {SabrStatus}
     */
    status(): SabrStatus {
        return {
            videoId:  this.set.videoId,
            source:   'sabr' as const,
            idleSecs: Math.round((Date.now() - this.lastUsed) / 1000),
            failure:  this.failure?.message,
            indexed:  [...this.index.keys()],
            files: [...this.files.entries()].map(([key, f]) => ({
                key,
                heldMB: +(f.ranges.size / MiB).toFixed(1),
                sizeMB: +(f.size / MiB).toFixed(1),
            })),
            fetchers: Object.values(this.fetchers).map(
                (f) =>
                    f && {
                        kind:       f.kind,
                        key:        f.key,
                        startByte:  f.startByte,
                        frontier:   f.frontier,
                        allowUntil: f.allowUntil,
                        restarts:   f.restarts,
                        done:       f.done,
                        stopped:    f.stopped,
                        generation: f.generation,
                    },
            ),
        };
    }

    // -------------------------------------------------------------------------------------------

    /**
     * The sparse file for a format, created on first use.
     *
     * @param {StreamFormat} fmt The format
     *
     * @return {SparseFile}
     */
    private file(fmt: StreamFormat): SparseFile {
        let file = this.files.get(fmt.key);

        if (!file) {
            file = new SparseFile(
                path.join(this.dir, `${fmt.key}.${fmt.mimeType.startsWith('video') ? 'mp4' : 'm4a'}`),
                fmt.contentLength,
            );
            this.files.set(fmt.key, file);
        }

        return file;
    }

    /**
     * Waits until a range has arrived, asking for it as needed.
     *
     * @param {StreamFormat} fmt      The format
     * @param {SparseFile}   file     Its sparse file
     * @param {number}       start    The first byte
     * @param {number}       end      The last byte (inclusive)
     * @param {AbortSignal}  [signal] Stops the wait when the client goes away
     *
     * @return {Promise<void>}
     *
     * @throws {StreamError} When the video has failed or the bytes don't arrive in time
     */
    private async waitFor(
        fmt: StreamFormat,
        file: SparseFile,
        start: number,
        end: number,
        signal?: AbortSignal,
    ): Promise<void> {
        const deadline = Date.now() + WAIT_TIMEOUT_MS;

        for (;;) {
            this.lastUsed = Date.now();

            if (this.closed) {
                throw new StreamError('stream closed', 410);
            }

            if (file.has(start, end)) {
                return;
            }

            if (signal?.aborted) {
                throw new StreamError('client went away', 499);
            }

            if (this.failure) {
                throw this.failure;
            }

            this.demand(fmt, start, end);

            if (Date.now() > deadline) {
                throw new StreamError(`timed out waiting for ${fmt.key} bytes ${start}-${end}`, 504);
            }

            await file.changed(2_000, signal);
        }
    }

    /**
     * Make sure a fetcher is heading for [start, end] of `fmt`.
     *
     * @param {StreamFormat} fmt   The format
     * @param {number}       start The first byte wanted
     * @param {number}       end   The last byte wanted (inclusive)
     *
     * @return {void}
     */
    private demand(fmt: StreamFormat, start: number, end: number): void {
        const now        = Date.now();
        const f          = this.fetchers[fmt.kind];
        const sameFormat = f && !f.stopped && f.key === fmt.key;

        if (sameFormat && !f.done && start >= f.startByte && start <= f.frontier + NEAR_FRONTIER + 1) {
            f.lastDemand = now;

            if (end + READ_AHEAD > f.allowUntil) {
                f.allowUntil = end + READ_AHEAD;
                f.wake?.();
            }

            return;
        }

        let startMs   = 0;
        let startByte = 0;

        if (start > fmt.indexRange.end) {
            const entries = this.index.get(fmt.key);

            if (!entries) {
                // The index comes with the init segment, which every SABR stream sends first. Wait for
                // the fetcher that's already getting it rather than restarting it.
                if (sameFormat && f.requestedStartByte === 0) {
                    f.lastDemand = now;

                    return;
                }
            } else {
                const entry = entryForByte(entries, start);

                if (entry) {
                    startMs = entry.timeStartMs;
                    startByte = entry.start;
                }
            }
        }

        // Restarting for the same byte again means SABR began later than asked: go back a little.
        if (f && f.key === fmt.key && f.requestedStartByte === startByte && startByte > 0) {
            startMs = Math.max(0, f.requestedStartMs - 2_000);
        }

        this.startFetcher(fmt, startMs, startByte, end + READ_AHEAD, f?.key === fmt.key ? f.restarts : 0);
    }

    /**
     * Starts a fetcher for a format (replacing the track's current one) from a time and byte position.
     *
     * @param {StreamFormat} fmt        The format
     * @param {number}       startMs    The time to start from (ms)
     * @param {number}       startByte  The byte that time starts at
     * @param {number}       allowUntil How far it may fetch before waiting for the player
     * @param {number}       restarts   How many times this format's fetcher has been restarted
     *
     * @return {void}
     */
    private startFetcher(
        fmt: StreamFormat,
        startMs: number,
        startByte: number,
        allowUntil: number,
        restarts: number,
    ): void {
        const old = this.fetchers[fmt.kind];

        if (old) {
            this.stopFetcher(old, 'replaced');
        }

        const f: Fetcher = {
            id:   ++nextFetcherId,
            kind: fmt.kind,
            key:  fmt.key,
            startByte,
            requestedStartByte: startByte,
            requestedStartMs:   startMs,
            frontier:           startByte - 1,
            allowUntil,
            lastDemand: Date.now(),
            generation: this.generation,
            startedAt:  Date.now(),
            restarts,
            stopped:  false,
            done:     false,
            rejected: false,
        };

        this.fetchers[fmt.kind] = f;
        stats.sabr.fetchersStarted++;
        log.debug('fetcher start', {
            videoId: this.set.videoId,
            kind:    f.kind,
            key:     f.key,
            startMs: Math.round(startMs),
            startByte,
            restarts,
        });
        this.runFetcher(f, fmt, startMs).catch((err) => this.onFetcherError(f, fmt, err));
    }

    /**
     * Stops a fetcher.
     *
     * @param {Fetcher} f   The fetcher
     * @param {string}  why Why, for the log
     *
     * @return {void}
     */
    private stopFetcher(f: Fetcher, why: string): void {
        if (f.stopped) {
            return;
        }

        f.stopped = true;
        f.wake?.();
        log.debug('fetcher stop', { videoId: this.set.videoId, kind: f.kind, key: f.key, why });
        void f.sabr?.abort().catch(() => {});
    }

    /**
     * Player response, session and tokens must all come from one minter. If ours was replaced, re-bind: a new player
     * request through the new minter's session. Our cached bytes stay valid only if every format is still the same
     * encode (same lmt).
     *
     * @return {Promise<void>}
     */
    private ensureBound(): Promise<void> {
        if (this.deps.minters.isUsable(this.generation)) {
            return Promise.resolve();
        }

        this.bindFlight ??= this.rebind().finally(() => {
            this.bindFlight = undefined;
        });

        return this.bindFlight;
    }

    /**
     * A new player request through a new minter's session, keeping the cached bytes only if every format is still the
     * same encode.
     *
     * @return {Promise<void>}
     *
     * @throws {StreamError} When the formats changed (the video must be reopened)
     */
    private async rebind(): Promise<void> {
        const minter = await this.deps.minters.acquire();
        const yt     = await this.deps.sessions.sabr(minter.generation, minter.visitorData);
        const r      = await sabrPlayerRequest(yt, this.deps.minters, minter.generation, this.set.videoId);

        if (!r.url || !r.ustreamer) {
            throw new StreamError('YouTube returned no SABR data when re-binding', 502);
        }

        // Compare with the same selection the manifest was built from: one itag can be listed
        // several times (dubs, volume-levelled "DRC" audio), each with its own lmt.
        const now = toStreamFormats(r.pr.streaming_data?.adaptive_formats ?? []);

        for (const f of this.set.formats) {
            const same = now.find((x) => x.key === f.key);

            if (!same || same.lmt !== f.lmt) {
                throw new StreamError('the formats changed upstream; reload the manifest', 409, true);
            }
        }

        this.yt = yt;
        this.streaming.url = r.url;
        this.streaming.ustreamer = r.ustreamer;
        this.streaming.clientInfo.clientVersion = yt.session.context.client.clientVersion;
        log.info('re-bound to a new minter', {
            videoId: this.set.videoId,
            from:    this.generation,
            to:      minter.generation,
        });
        this.generation = minter.generation;
    }

    /**
     * The video-bound PO token for a minter, minted once and shared by every stream of this video.
     *
     * @param {number} generation The minter
     *
     * @return {Promise<MintedToken>}
     */
    private videoToken(generation: number): Promise<MintedToken> {
        if (!this.token || this.tokenGeneration !== generation) {
            this.tokenGeneration = generation;
            this.token = this.deps.minters.mintFor(generation, this.set.videoId);
            this.token.catch(() => {
                if (this.tokenGeneration === generation) {
                    this.token = undefined;
                }
            });
        }

        return this.token;
    }

    /**
     * Runs one SABR stream, writing each segment into the file until the track ends or the fetcher is stopped.
     *
     * @param {Fetcher}      f       The fetcher
     * @param {StreamFormat} fmt     The format
     * @param {number}       startMs The time to start from (ms)
     *
     * @return {Promise<void>}
     *
     * @throws {Error} When YouTube rejects the minter or the stream fails
     */
    private async runFetcher(f: Fetcher, fmt: StreamFormat, startMs: number): Promise<void> {
        const videoId = this.set.videoId;

        await this.ensureBound();

        if (f.stopped) {
            return;
        }

        // Mint before starting, so the very first SABR request carries a token. Without one YouTube
        // answers "attestation pending, back off 4 s" before sending anything.
        const generation = this.generation;
        const firstToken = await this.videoToken(generation);

        f.generation = generation;

        if (f.stopped) {
            return;
        }

        const sabrFormat = this.sabrFormatByKey.get(fmt.key);

        if (!sabrFormat) {
            throw new StreamError(`format ${fmt.key} not offered over SABR`, 404, true);
        }

        const lowestAudio = [...this.sabrFormatByKey.values()]
            .filter((s) => s.mimeType?.startsWith('audio'))
            .sort((a, b) => (a.bitrate ?? 0) - (b.bitrate ?? 0))[0];

        const headers: Array<{ header: MediaHeader; length: number }> = [];
        const sabr = new SabrStream({
            videoId,
            formats:                      this.sabrFormats,
            serverAbrStreamingUrl:        this.streaming.url,
            videoPlaybackUstreamerConfig: this.streaming.ustreamer,
            clientInfo:                   this.streaming.clientInfo,
            poToken:                      Buffer.from(firstToken.bytes).toString('base64'),
            fetchFunction:                ytFetch,
            callbacks: {
                onMintPoToken: async () => (await this.videoToken(generation)).bytes,
                onReloadPlayerResponse: async (context) => {
                    log.info('YouTube asked for a fresh player response', { videoId });

                    const r = await sabrPlayerRequest(this.yt, this.deps.minters, generation, videoId, context);

                    if (!r.url || !r.ustreamer) {
                        throw new Error('reloaded player response has no SABR data');
                    }

                    this.streaming.url = r.url;
                    this.streaming.ustreamer = r.ustreamer;

                    return { serverAbrStreamingUrl: r.url, videoPlaybackUstreamerConfig: r.ustreamer };
                },
            },
        });

        f.sabr = sabr;

        if (f.stopped) {
            return void sabr.abort().catch(() => {});
        }

        hookSegmentHeaders(sabr, (header, length) => {
            if (header.itag === fmt.itag) {
                headers.push({ header, length });
            }
        });
        sabr.on('streamProtectionStatusUpdate', (s) => {
            this.deps.minters.reportVerdict(f.generation, String(s.status));

            // Once the minter is rejected, retrying with its tokens only wastes time (the library
            // would try 10 times): abort now and let onFetcherError restart on a new minter.
            if (!f.rejected && !f.stopped && !this.deps.minters.isUsable(f.generation)) {
                f.rejected = true;
                void sabr.abort().catch(() => {});
            }
        });

        const { videoStream, audioStream } = sabr.start({
            videoFormat:       fmt.kind === 'video' ? sabrFormat : undefined,
            audioFormat:       fmt.kind === 'audio' ? sabrFormat : lowestAudio,
            enabledTrackTypes: fmt.kind === 'video' ? EnabledTrackTypes.VIDEO_ONLY : EnabledTrackTypes.AUDIO_ONLY,
            startTimeMs:       Math.floor(startMs),
            isPostLiveDvr:     false,
            maxRetries:        4,
        });
        const reader = (fmt.kind === 'video' ? videoStream : audioStream).getReader();
        const file   = this.file(fmt);

        try {
            while (!f.stopped) {
                // Pace: wait while we're READ_AHEAD past the last byte asked for.
                while (!f.stopped && f.frontier > f.allowUntil) {
                    if (Date.now() - f.lastDemand > FETCHER_IDLE_MS) {
                        this.stopFetcher(f, 'idle');

                        break;
                    }

                    await new Promise<void>((resolve) => {
                        const timer = setTimeout(resolve, 5_000);

                        f.wake = () => {
                            clearTimeout(timer);
                            resolve();
                        };
                    });
                    f.wake = undefined;
                }

                if (f.stopped) {
                    break;
                }

                const { value, done } = await reader.read();

                if (done) {
                    if (f.rejected) {
                        break; // aborted after a rejection, not the end of the video
                    }

                    f.done = true;
                    log.debug('fetcher reached the end', { videoId, key: f.key });

                    break;
                }

                this.place(f, fmt, file, value as Uint8Array, headers);
            }
        } catch (err) {
            if (!f.rejected) {
                throw err;
            }
        } finally {
            reader.releaseLock();

            if (f.stopped || f.done) {
                void sabr.abort().catch(() => {});
            }
        }

        if (f.rejected && !f.stopped) {
            throw new Error(`YouTube rejected minter ${f.generation}`);
        }
    }

    /**
     * Writes a segment where it belongs in the file, using its header's byte range, and moves the fetcher's frontier
     * on.
     *
     * @param {Fetcher}                                        f       The fetcher
     * @param {StreamFormat}                                   fmt     The format
     * @param {SparseFile}                                     file    Its sparse file
     * @param {Uint8Array}                                     chunk   The segment's bytes
     * @param {Array<{ header: MediaHeader; length: number }>} headers The headers of segments not yet placed, oldest
     *                                                                 first
     *
     * @return {void}
     */
    private place(
        f: Fetcher,
        fmt: StreamFormat,
        file: SparseFile,
        chunk: Uint8Array,
        headers: Array<{ header: MediaHeader; length: number }>,
    ): void {
        let match: { header: MediaHeader; length: number } | undefined;

        while (headers.length) {
            const candidate = headers.shift()!;

            if (candidate.length === chunk.byteLength) {
                match = candidate;

                break;
            }

            stats.sabr.unplacedSegments++;
        }

        const offset = match
            ? Number(match.header.segmentByteRangeStart ?? (match.header.isInitializationSegment ? 0 : NaN))
            : NaN;

        if (!match || !Number.isFinite(offset)) {
            stats.sabr.unplacedSegments++;
            log.warn('segment without a usable header; dropped', {
                videoId: this.set.videoId,
                key:     fmt.key,
                bytes:   chunk.byteLength,
            });

            return;
        }

        file.write(offset, chunk);

        if (offset > fmt.indexRange.end) {
            f.mediaAt ??= Date.now();
        }

        stats.sabr.segments++;

        // The init segment counts too: from byte 0 it is what the first media segment follows, and
        // skipping it made that segment look like "SABR began later than asked", restarting forever.
        if (offset >= f.startByte) {
            if (f.frontier < f.startByte && offset > f.startByte) {
                f.startByte = offset; // SABR began later than asked
            }

            if (offset <= f.frontier + 1) {
                f.frontier = Math.max(f.frontier, offset + chunk.byteLength - 1);
            }
        }

        if (!this.index.has(fmt.key) && file.has(fmt.indexRange.start, fmt.indexRange.end)) {
            const entries = parseSidx(file.read(fmt.indexRange.start, fmt.indexRange.end), fmt.indexRange.end);

            if (entries?.length) {
                this.index.set(fmt.key, entries);
                log.debug('segment index parsed', {
                    videoId:  this.set.videoId,
                    key:      fmt.key,
                    segments: entries.length,
                });
            } else {
                log.warn('could not parse the segment index', { videoId: this.set.videoId, key: fmt.key });
            }
        }
    }

    /**
     * Handles a fetcher's failure: restarts it (on a new minter when YouTube rejected the old one) or, after too many
     * restarts, fails the video.
     *
     * @param {Fetcher}      f   The fetcher
     * @param {StreamFormat} fmt The format
     * @param {unknown}      err What went wrong
     *
     * @return {Promise<void>}
     */
    private async onFetcherError(f: Fetcher, fmt: StreamFormat, err: unknown): Promise<void> {
        if (f.stopped || this.closed) {
            return;
        }

        f.stopped = true;

        // One that ran well for a while starts counting afresh: a few dropped connections over a long video are fine.
        const restarts = Date.now() - f.startedAt > RESTARTS_FORGIVEN_MS ? 0 : f.restarts;
        const message  = err instanceof Error ? err.message : String(err);

        if (err instanceof StreamError && err.fatal) {
            this.failure = err;

            return;
        }

        if (restarts >= MAX_FETCHER_RESTARTS) {
            log.error('SABR fetcher failed too often; giving up on this video', {
                videoId: this.set.videoId,
                key:     f.key,
                error:   message,
            });
            this.failure = new StreamError(`SABR streaming failed: ${message}`, 502);

            return;
        }

        stats.sabr.fetcherRestarts++;
        log.warn('SABR fetcher failed; restarting where it stopped', {
            videoId:  this.set.videoId,
            key:      f.key,
            error:    message,
            restarts: restarts + 1,
        });

        try {
            await this.ensureBound(); // re-bind if our minter was rejected and replaced
        } catch (e) {
            this.failure = e instanceof StreamError ? e : new StreamError(String(e), 503);

            return;
        }

        if (this.closed || this.fetchers[f.kind] !== f) {
            return;
        }

        const entry = entryForByte(this.index.get(fmt.key) ?? [], f.frontier + 1);

        this.startFetcher(fmt, entry?.timeStartMs ?? 0, entry?.start ?? 0, f.allowUntil, restarts + 1);
    }
}
