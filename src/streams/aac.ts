// A video's sound as plain AAC (ADTS), from any moment, for speakers. The sound is YouTube's own, only repacked: each
// AAC frame is taken out of the fragmented MP4 and given the 7-byte header that a bare AAC stream has.
//
// Speakers could fetch the MP4 itself, but older Sonos speakers that play it don't pass it on to the others in their
// group, and any of them hangs when told to jump within it. Plain AAC has neither problem.
import { boxes, bytesOf, child, concat, getVar, Reader, view, type Box } from './mp4join.ts';

import type { StreamService }         from './service.ts';
import { parseSidx, type IndexEntry } from './sidx.ts';

import { StreamError, type SourceName, type StreamFormat } from './types.ts';

/** What the ADTS header says about the sound (from the MP4's AudioSpecificConfig). */
export interface AacConfig {
    /** The AAC object type (2: AAC-LC). */
    objectType: number;
    /** The sampling rate's index in the standard's table. */
    rateIndex:  number;
    channels:   number;
}

/** An MP4's sound track, as far as repacking needs it. */
export interface AacTrack extends AacConfig {
    timescale:   number;
    /** The size of a sample whose fragment doesn't give one (from trex). */
    defaultSize: number;
}

/** The sampling rates of the ADTS header, by index. */
const RATES = [96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000, 12_000, 11_025, 8000, 7350];

const SAMPLES_PER_FRAME = 1024;
/** The size of the header that each frame gets (bytes). */
const ADTS_HEADER       = 7;

/**
 * The error for an MP4 that isn't laid out as YouTube's are.
 *
 * @return {StreamError}
 */
const unexpected = (): StreamError => new StreamError('unexpected MP4 layout from YouTube', 502);

/**
 * The header of one AAC frame in a bare AAC stream (ADTS, no checksum).
 *
 * @param {AacConfig} config What the sound is
 * @param {number}    size   The frame's size in bytes, without the header
 *
 * @return {Uint8Array}
 */
export function adtsHeader({ objectType, rateIndex, channels }: AacConfig, size: number): Uint8Array {
    const n = size + ADTS_HEADER;

    return Uint8Array.of(
        0xff,
        0xf1,
        ((objectType - 1) << 6) | (rateIndex << 2) | (channels >> 2),
        ((channels & 3) << 6) | (n >> 11),
        (n >> 3) & 0xff,
        ((n & 7) << 5) | 0x1f,
        0xfc,
    );
}

/**
 * Reads the AudioSpecificConfig in an esds box: descriptors within descriptors, each a tag, a length and its content.
 *
 * @param {Uint8Array} esds The whole esds box
 *
 * @return {AacConfig}
 *
 * @throws {StreamError} When it isn't plain AAC that an ADTS header can describe
 */
function readConfig(esds: Uint8Array): AacConfig {
    let at = 12; // after size, type, version and flags

    /** The tag at the current place; leaves the place at its content. */
    const open = (): number => {
        const tag = esds[at++];

        // The length: 7 bits a byte, the top bit saying that more follow.
        while ((esds[at++] ?? 0) & 0x80) {}

        return tag ?? -1;
    };

    if (open() !== 3) {
        throw unexpected();
    }

    const flags = esds[at + 2] ?? 0;

    at += 3 + (flags & 0x80 ? 2 : 0);

    if (flags & 0x40) {
        at += 1 + (esds[at] ?? 0);
    }

    at += flags & 0x20 ? 2 : 0;

    if (open() !== 4) {
        throw unexpected();
    }

    at += 13;

    if (open() !== 5 || at + 2 > esds.length) {
        throw unexpected();
    }

    const bits   = (esds[at]! << 8) | esds[at + 1]!;
    const config = { objectType: bits >> 11, rateIndex: (bits >> 7) & 15, channels: (bits >> 3) & 15 };

    if (config.objectType < 1 || config.objectType > 4 || !RATES[config.rateIndex] || config.channels > 7) {
        throw new StreamError("this video's sound can't be sent to a speaker", 502, true);
    }

    return config;
}

/**
 * Reads the sound track's details from an MP4's header.
 *
 * @param {Uint8Array} init The header: ftyp and moov
 *
 * @return {AacTrack}
 *
 * @throws {StreamError} When it isn't an MP4 with an AAC track
 */
export function readAacTrack(init: Uint8Array): AacTrack {
    const moov = boxes(init).find((x) => x.type === 'moov');
    const down = (from: Box | undefined, ...path: string[]) =>
        path.reduce<Box | undefined>((at, t) => at && child(init, at, t), from);
    const mdia = down(moov, 'trak', 'mdia');
    const mdhd = down(mdia, 'mdhd');
    const stsd = down(mdia, 'minf', 'stbl', 'stsd');
    const trex = down(moov, 'mvex', 'trex');

    if (!mdhd || !stsd || !trex) {
        throw unexpected();
    }

    const dv   = view(init);
    const mp4a = boxes(init, stsd.start + 16, stsd.start + stsd.size).find((x) => x.type === 'mp4a');
    const esds =
        mp4a && boxes(init, mp4a.start + 36, mp4a.start + mp4a.size).find((x) => x.type === 'esds');

    if (!esds) {
        throw unexpected();
    }

    return {
        ...readConfig(bytesOf(init, esds)),
        timescale:   dv.getUint32(mdhd.start + 12 + (init[mdhd.start + 8] === 1 ? 16 : 8)),
        defaultSize: dv.getUint32(trex.start + 24),
    };
}

/** Where a fragment's AAC frames are, and when the first starts, in the track's timescale. */
interface Layout {
    time:     number;
    /** Each frame's place in the mdat box, and its size. */
    frames:   Array<{ at: number; size: number }>;
    /** How many bytes of the moof box each frame takes. */
    perFrame: number;
}

/**
 * Reads where a fragment's AAC frames are.
 *
 * @param {Uint8Array} moof        The fragment's moof box
 * @param {number}     defaultSize The size of a sample whose fragment doesn't give one
 *
 * @return {Layout}
 *
 * @throws {StreamError} When it isn't laid out as YouTube's are
 */
function layoutOf(moof: Uint8Array, defaultSize: number): Layout {
    const dv             = view(moof);
    const layout: Layout = { time: 0, frames: [], perFrame: 0 };
    const traf           = boxes(moof, 8).find((x) => x.type === 'traf');
    let fallback         = defaultSize;
    let at               = 8; // within the mdat box

    if (!traf) {
        throw unexpected();
    }

    for (const x of boxes(moof, traf.start + traf.header, traf.start + traf.size)) {
        const flags = dv.getUint32(x.start + 8) & 0xffffff;

        if (x.type === 'tfhd') {
            // An offset in the whole file, instead of one from the moof: YouTube's don't have it.
            if (flags & 0x1) {
                throw unexpected();
            }

            if (flags & 0x10) {
                fallback = dv.getUint32(x.start + 16 + (flags & 0x2 ? 4 : 0) + (flags & 0x8 ? 4 : 0));
            }
        } else if (x.type === 'tfdt') {
            layout.time = getVar(dv, x.start + 12, moof[x.start + 8] === 1);
        } else if (x.type === 'trun') {
            const count = dv.getUint32(x.start + 12);
            let p       = x.start + 16;

            layout.perFrame = [0x100, 0x200, 0x400, 0x800].filter((f) => flags & f).length * 4;

            if (flags & 0x1) {
                at = dv.getInt32(p) - moof.length; // counted from the moof's start
                p += 4;
            }

            p += flags & 0x4 ? 4 : 0;

            for (let i = 0; i < count; i++) {
                const size = flags & 0x200 ? dv.getUint32(p + (flags & 0x100 ? 4 : 0)) : fallback;

                if (at < 0 || !size) {
                    throw unexpected();
                }

                layout.frames.push({ at, size });
                p += layout.perFrame;
                at += size;
            }
        }
    }

    return layout;
}

/**
 * How many of a fragment's frames come before a moment.
 *
 * @param {AacTrack} track   The track's details
 * @param {number}   time    When the fragment starts, in the track's timescale
 * @param {number}   startMs The moment
 *
 * @return {number}
 */
function framesBefore(track: AacTrack, time: number, startMs: number): number {
    const seconds = startMs / 1000 - time / track.timescale;

    return Math.max(0, Math.round((seconds * RATES[track.rateIndex]!) / SAMPLES_PER_FRAME));
}

/**
 * Repacks an MP4's fragments as plain AAC, leaving out the frames before the start.
 *
 * @param {ReadableStream<Uint8Array>} body    The fragments, from the start of one
 * @param {AacTrack}                   track   The track's details
 * @param {number}                     startMs Where to start (ms)
 * @param {number}                     [endMs] Where to end (ms)
 *
 * @return {AsyncGenerator<Uint8Array>} The AAC stream, a fragment at a time
 *
 * @throws {StreamError} When the stream ends within a fragment
 */
export async function* repack(
    body: ReadableStream<Uint8Array>,
    track: AacTrack,
    startMs: number,
    endMs: number = Infinity,
): AsyncGenerator<Uint8Array> {
    const r = new Reader(body);

    let moof: Uint8Array | null = null;

    try {
        for (;;) {
            const head = await r.read(8);

            if (!head) {
                return;
            }

            const size = view(head).getUint32(0);

            if (size < 8) {
                throw unexpected();
            }

            const rest = size > 8 ? await r.read(size - 8) : new Uint8Array(0);

            if (!rest) {
                throw new StreamError('the stream from YouTube ended early', 502);
            }

            const box  = concat([head, rest]);
            const type = String.fromCharCode(...head.subarray(4));

            if (type === 'moof') {
                moof = box;
            } else if (type === 'mdat' && moof) {
                const { time, frames } = layoutOf(moof, track.defaultSize);
                const wanted           = frames.slice(
                    framesBefore(track, time, startMs),
                    framesBefore(track, time, endMs),
                );

                if (wanted.some((f) => f.at + f.size > box.length)) {
                    throw unexpected();
                }

                const out = wanted.flatMap((f) => [adtsHeader(track, f.size), box.subarray(f.at, f.at + f.size)]);

                moof = null;

                if (out.length) {
                    yield concat(out);
                }
            }
        }
    } finally {
        await r.close();
    }
}

/**
 * The format to send to speakers: the best AAC-LC one, which every speaker plays.
 *
 * @param {StreamFormat[]} formats The video's formats
 *
 * @return {StreamFormat}
 *
 * @throws {StreamError} When there's none
 */
export function speakerFormat(formats: StreamFormat[]): StreamFormat {
    const aac = formats
        .filter((f) => f.kind === 'audio' && f.codecs === 'mp4a.40.2')
        .sort((a, b) => b.bitrate - a.bitrate)[0];

    if (!aac) {
        throw new StreamError("this video's sound can't be sent to a speaker", 502, true);
    }

    return aac;
}

/**
 * All of a stream's bytes.
 *
 * @param {ReadableStream<Uint8Array>} body The stream
 *
 * @return {Promise<Uint8Array>}
 */
const all = async (body: ReadableStream<Uint8Array>): Promise<Uint8Array> =>
    new Uint8Array(await new Response(body as ReadableStream<Uint8Array<ArrayBuffer>>).arrayBuffer());

/** Enough for the first box of any fragment: 100 bytes, and four for each of the 430 frames in ten seconds. */
const MOOF_BYTES = 16_384;

/** Which part of a video's sound. */
export interface SoundWanted {
    videoId: string;
    /** Where it starts (ms). */
    startMs: number;
    /** What's left out of it after that, in order and apart from each other (seconds). */
    cuts?:   Array<{ from: number; to: number }>;
}

/** A video's sound from a moment on, as plain AAC. */
export interface AacSound {
    body:   ReadableStream<Uint8Array>;
    /** How many bytes it has from that moment to the end, whichever of them `body` starts from. */
    length: number;
}

/** A segment, or the wanted part of one: which stretch between cuts it's in, and its size as AAC. */
interface Piece {
    segment: IndexEntry;
    stretch: number;
    length:  number;
}

/**
 * Opens a video's sound, from whichever source is best now.
 *
 * How long it is as AAC follows from YouTube's index: a segment's size, less its MP4 boxes, plus a header for each
 * frame. Only the segments that are cut into have to be looked at. Speakers need the length: after a pause they ask
 * for the rest, from the byte they had got to, and only of a file whose length they were told.
 *
 * @param {Pick<StreamService, 'streamSet' | 'open'>} service  The streams
 * @param {SoundWanted}                               wanted   The video, and which part of it
 * @param {number}                                    from     The sound's first byte wanted
 * @param {AbortSignal}                               [signal] Stops it
 *
 * @return {Promise<{ chunks: AsyncGenerator<Uint8Array>; length: number }>} The AAC from that byte, and its length in
 *                                                                           all
 *
 * @throws {StreamError} When the source refuses, or has no sound that speakers can play
 */
async function start(
    service: Pick<StreamService, 'streamSet' | 'open'>,
    wanted: SoundWanted,
    from: number,
    signal?: AbortSignal,
): Promise<{ chunks: AsyncGenerator<Uint8Array>; length: number }> {
    const { videoId, startMs } = wanted;
    const set                  = await service.streamSet(videoId, 'auto');
    const source: SourceName   = set.source;
    const fmt                  = speakerFormat(set.formats);
    const read                 = (a: number, b: number) => service.open(videoId, source, fmt, a, b, signal);
    const head                 = await all(await read(0, fmt.indexRange.end));
    const track                = readAacTrack(head.subarray(0, fmt.initRange.end + 1));
    const index                = parseSidx(head.subarray(fmt.indexRange.start), fmt.indexRange.end);

    if (!index?.length) {
        throw unexpected();
    }

    if (index.at(-1)!.timeEndMs <= startMs) {
        throw new StreamError('the video is shorter than that', 416, true);
    }

    const layouts = new Map<IndexEntry, Promise<Layout & { moof: number }>>();
    /** Where a segment's frames are: asked for once. */
    const look = (segment: IndexEntry) => {
        const known = layouts.get(segment) ?? readLayout(read, segment, track);

        layouts.set(segment, known);

        return known;
    };

    // The stretches between the cuts.
    const cuts = wanted.cuts ?? [];
    const stretches = [startMs, ...cuts.map((c) => c.to * 1000)]
        .map((a, i) => ({ a, b: cuts[i] ? cuts[i].from * 1000 : Infinity }))
        .filter(({ a, b }) => b > a);
    const parts = stretches.flatMap(({ a, b }, stretch) =>
        index.filter((s) => s.timeEndMs > a && s.timeStartMs < b).map((segment) => ({ segment, stretch, a, b })),
    );
    const sample   = await look(parts[0]!.segment);
    const boxBytes = sample.moof - sample.perFrame * sample.frames.length + 8;
    const pieces = await Promise.all(
        parts.map(async ({ segment, stretch, a, b }): Promise<Piece> => {
            const { start, end, timeStartMs, timeEndMs } = segment;

            if (a > timeStartMs || b < timeEndMs) {
                const { time, frames } = await look(segment);
                const some             = frames.slice(framesBefore(track, time, a), framesBefore(track, time, b));

                return { segment, stretch, length: some.reduce((n, f) => n + f.size + ADTS_HEADER, 0) };
            }

            const n = Math.round(((timeEndMs - timeStartMs) / 1000) * (RATES[track.rateIndex]! / SAMPLES_PER_FRAME));

            return { segment, stretch, length: end - start + 1 - boxBytes + (ADTS_HEADER - sample.perFrame) * n };
        }),
    );
    const length = pieces.reduce((n, p) => n + p.length, 0);

    if (from >= length) {
        throw new StreamError('the sound is shorter than that', 416, true);
    }

    let at    = 0;
    let first = 0;

    while (at + pieces[first]!.length <= from) {
        at += pieces[first++]!.length;
    }

    /** One stretch's sound, from one of its pieces on. */
    const open = async (piece: number) => {
        const { stretch, segment } = pieces[piece]!;
        const last                 = pieces.findLast((p) => p.stretch === stretch)!.segment;
        const { a, b }             = stretches[stretch]!;

        return repack(await read(segment.start, last.end), track, a, b);
    };
    const opened = await open(first);

    /** That stretch, and those after it. */
    const rest = async function* (): AsyncGenerator<Uint8Array> {
        yield* opened;

        for (let i = first + 1; i < pieces.length; i++) {
            if (pieces[i]!.stretch !== pieces[i - 1]!.stretch) {
                yield* await open(i);
            }
        }
    };

    return { chunks: within(rest(), from - at, length - from), length };
}

/**
 * Reads where a segment's frames are, from its first box.
 *
 * @param {(a: number, b: number) => Promise<ReadableStream<Uint8Array>>} read    Reads part of the file
 * @param {IndexEntry}                                                    segment The segment
 * @param {AacTrack}                                                      track   The track's details
 *
 * @return {Promise<Layout & { moof: number }>} With the size of that box
 *
 * @throws {StreamError} When it isn't laid out as YouTube's are
 */
async function readLayout(
    read: (a: number, b: number) => Promise<ReadableStream<Uint8Array>>,
    segment: IndexEntry,
    track: AacTrack,
): Promise<Layout & { moof: number }> {
    const top  = await all(await read(segment.start, Math.min(segment.end, segment.start + MOOF_BYTES - 1)));
    const moof = top.length > 8 ? view(top).getUint32(0) : 0;

    if (moof < 8 || moof > top.length) {
        throw unexpected();
    }

    return { ...layoutOf(top.subarray(0, moof), track.defaultSize), moof };
}

/**
 * Part of a stream: exactly as long as was promised, even if the index misled us.
 *
 * @param {AsyncGenerator<Uint8Array>} chunks The stream
 * @param {number}                     skip   How many bytes to leave out first
 * @param {number}                     length How many to give at most
 *
 * @return {AsyncGenerator<Uint8Array>}
 */
async function* within(chunks: AsyncGenerator<Uint8Array>, skip: number, length: number): AsyncGenerator<Uint8Array> {
    for await (const chunk of chunks) {
        const part = chunk.subarray(Math.min(skip, chunk.length)).subarray(0, length);

        skip = Math.max(0, skip - chunk.length);
        length -= part.length;

        if (part.length) {
            yield part;
        }

        if (length <= 0) {
            return;
        }
    }
}

/**
 * A video's sound from a moment to its end, as plain AAC, or the rest of it from one of its bytes.
 *
 * @param {Pick<StreamService, 'streamSet' | 'open'>} service  The stream service
 * @param {SoundWanted}                               wanted   The video, and which part of its sound
 * @param {number}                                    [from]   The first byte wanted
 * @param {AbortSignal}                               [signal] Aborts when the speaker goes away
 *
 * @return {Promise<AacSound>}
 *
 * @throws {StreamError} When the video can't be played, has no AAC sound, or is shorter than the start
 */
export async function openAac(
    service: Pick<StreamService, 'streamSet' | 'open'>,
    wanted: SoundWanted,
    from: number = 0,
    signal?: AbortSignal,
): Promise<AacSound> {
    const { chunks, length } = await start(service, wanted, from, signal).catch((err) => {
        if (signal?.aborted || (err instanceof StreamError && err.status === 416)) {
            throw err;
        }

        // A source that refused has been marked as broken for this video: a second try takes the other one.
        return start(service, wanted, from, signal);
    });
    const body = new ReadableStream<Uint8Array>(
        {
            async pull(controller) {
                try {
                    const { value, done } = await chunks.next();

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
                await chunks.return(undefined);
            },
        },
        { highWaterMark: 1 },
    );

    return { body, length };
}
