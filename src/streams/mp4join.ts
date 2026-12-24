// Joins YouTube's separate video and audio MP4 streams into one MP4 file, as it streams, with no
// ffmpeg. YouTube's adaptive MP4s are fragmented: ftyp, moov (one track), sidx, then moof+mdat
// pairs whose data offsets count from their own moof (tfhd "default-base-is-moof"). So each
// fragment can be copied byte for byte: only the track ID and the fragment number change. The
// new moov holds every input's track; the sidx (an index for one track) is dropped.
//
// The output's size is known before the first byte, so downloads show progress.
import { StreamError, type StreamFormat } from './types.ts';

/** One track to join: its format and the whole file as a stream. */
export interface JoinInput {
    fmt:  StreamFormat;
    /** The whole file, from byte 0. */
    body: ReadableStream<Uint8Array>;
}

/** The joined file and its exact length. */
export interface Joined {
    body:   ReadableStream<Uint8Array>;
    length: number;
}

const MOVIE_TIMESCALE = 1000;

// ---- bytes -----------------------------------------------------------------------------------

/** Reads exact byte counts from a stream. */
export class Reader {
    private readonly it: AsyncIterator<Uint8Array>;
    private buf: Uint8Array = new Uint8Array(0);
    pos = 0;

    /**
     * Creates a reader over a stream.
     *
     * @param {ReadableStream<Uint8Array>} body The stream
     */
    constructor(body: ReadableStream<Uint8Array>) {
        this.it = (body as unknown as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
    }

    /**
     * N bytes, or null at a clean end of stream.
     *
     * @param {number} n How many bytes
     *
     * @return {Promise<Uint8Array | null>}
     */
    async read(n: number): Promise<Uint8Array | null> {
        const parts: Uint8Array[] = [];

        let got = 0;

        while (got < n) {
            if (!this.buf.length) {
                const { value, done } = await this.it.next();

                if (done) {
                    if (got === 0) {
                        return null;
                    }

                    throw new StreamError('the stream from YouTube ended early', 502);
                }

                this.buf = value;
            }

            const take = Math.min(n - got, this.buf.length);

            parts.push(this.buf.subarray(0, take));
            this.buf = this.buf.subarray(take);
            got += take;
        }

        this.pos += n;

        return parts.length === 1 ? parts[0]! : concat(parts);
    }

    /**
     * Reads and drops bytes.
     *
     * @param {number} n How many bytes
     *
     * @return {Promise<void>}
     *
     * @throws {StreamError} When the stream ends first
     */
    async skip(n: number): Promise<void> {
        if (n > 0 && !(await this.read(n))) {
            throw new StreamError('the stream from YouTube ended early', 502);
        }
    }

    /**
     * Stops reading (cancels the stream).
     *
     * @return {Promise<void>}
     */
    async close(): Promise<void> {
        await this.it.return?.().catch(() => {});
    }
}

/**
 * Joins byte arrays into one.
 *
 * @param {Uint8Array[]} parts The arrays, in order
 *
 * @return {Uint8Array}
 */
export function concat(parts: Uint8Array[]): Uint8Array {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o     = 0;

    for (const p of parts) {
        out.set(p, o);
        o += p.length;
    }

    return out;
}

/**
 * A DataView over exactly a byte array's bytes.
 *
 * @param {Uint8Array} b The bytes
 *
 * @return {DataView<ArrayBufferLike>}
 */
export const view = (b: Uint8Array): DataView<ArrayBufferLike> => new DataView(b.buffer, b.byteOffset, b.byteLength);

/**
 * The four-character type of the box at an offset.
 *
 * @param {Uint8Array} b The bytes
 * @param {number}     o Where the box starts
 *
 * @return {string}
 */
const type = (b: Uint8Array, o: number): string => String.fromCharCode(b[o + 4]!, b[o + 5]!, b[o + 6]!, b[o + 7]!);

/** Where an MP4 box is within some bytes, its type, and its header and total sizes. */
export interface Box {
    type:   string;
    /** Offset of the box within its parent's bytes. */
    start:  number;
    /** Header size (8 or 16). */
    header: number;
    size:   number;
}

/**
 * The boxes in b[from, to).
 *
 * @param {Uint8Array} b             The bytes
 * @param {number}     [from=0]      Where to start
 * @param {number}     [to=b.length] Where to stop (exclusive)
 *
 * @return {Box[]}
 */
export function boxes(b: Uint8Array, from = 0, to = b.length): Box[] {
    const out: Box[] = [];
    const dv         = view(b);

    for (let o = from; o + 8 <= to;) {
        let size   = dv.getUint32(o);
        let header = 8;

        if (size === 1) {
            size = Number(dv.getBigUint64(o + 8));
            header = 16;
        } else if (size === 0) {
            size = to - o;
        }

        if (size < header || o + size > to) {
            throw new StreamError('unexpected MP4 layout from YouTube', 502);
        }

        out.push({ type: type(b, o), start: o, header, size });
        o += size;
    }

    return out;
}

/**
 * A box's first child of a type.
 *
 * @param {Uint8Array} b      The bytes the parent is in
 * @param {Box}        parent The parent box
 * @param {string}     t      The child's type
 *
 * @return {Box | undefined}
 */
export const child = (b: Uint8Array, parent: Box, t: string): Box | undefined =>
    boxes(b, parent.start + parent.header, parent.start + parent.size).find((x) => x.type === t);

/**
 * A box's bytes, header included.
 *
 * @param {Uint8Array} b The bytes it's in
 * @param {Box}        x The box
 *
 * @return {Uint8Array<ArrayBufferLike>}
 */
export const bytesOf = (b: Uint8Array, x: Box): Uint8Array<ArrayBufferLike> => b.subarray(x.start, x.start + x.size);

/**
 * Builds a box from its type and payload.
 *
 * @param {string}        t       The four-character type
 * @param {...Uint8Array} payload The payload's parts, in order
 *
 * @return {Uint8Array}
 */
function box(t: string, ...payload: Uint8Array[]): Uint8Array {
    const body = concat(payload);
    const out  = new Uint8Array(8 + body.length);

    view(out).setUint32(0, out.length);

    for (let i = 0; i < 4; i++) {
        out[4 + i] = t.charCodeAt(i);
    }

    out.set(body, 8);

    return out;
}

/**
 * Read or write a version-dependent (32/64-bit) field of a full box.
 *
 * @param {DataView} dv   The view
 * @param {number}   o    The offset
 * @param {boolean}  wide Whether the field is 64-bit (version 1 boxes)
 *
 * @return {number}
 */
export function getVar(dv: DataView, o: number, wide: boolean): number {
    return wide ? Number(dv.getBigUint64(o)) : dv.getUint32(o);
}

/**
 * Writes a 32- or 64-bit field (version 0 or 1 boxes), rounding, and capping a 32-bit one.
 *
 * @param {DataView} dv   The view
 * @param {number}   o    The offset
 * @param {boolean}  wide Whether the field is 64-bit
 * @param {number}   v    The value
 *
 * @return {void}
 */
function setVar(dv: DataView, o: number, wide: boolean, v: number): void {
    if (wide) {
        dv.setBigUint64(o, BigInt(Math.round(v)));
    } else {
        dv.setUint32(o, Math.min(0xffffffff, Math.round(v)));
    }
}

// ---- one input's header ----------------------------------------------------------------------

/** One input's track, ready to go into the joined file's header. */
interface Track {
    /** The trak box, already given its new track ID and durations in the new movie timescale. */
    trak:       Uint8Array;
    trex:       Uint8Array;
    mvhd:       Uint8Array;
    /** The track's own timescale (mdhd), for the fragments' decode times. */
    timescale:  number;
    durationMs: number;
}

/**
 * Reads an input's header (ftyp and moov) and prepares its track for the joined file.
 *
 * @param {Uint8Array} init    The input's header bytes
 * @param {number}     trackId The track's ID in the joined file
 *
 * @return {Track}
 *
 * @throws {StreamError} When the header isn't a fragmented MP4 with one track
 */
function readTrack(init: Uint8Array, trackId: number): Track {
    const top  = boxes(init);
    const moov = top.find((x) => x.type === 'moov');

    if (!moov) {
        throw new StreamError('no moov box in the stream from YouTube', 502);
    }

    const mvhdBox = child(init, moov, 'mvhd');
    const trakBox = child(init, moov, 'trak');
    const mvex    = child(init, moov, 'mvex');
    const trexBox = mvex && child(init, mvex, 'trex');

    if (!mvhdBox || !trakBox || !trexBox) {
        throw new StreamError('unexpected MP4 layout from YouTube', 502);
    }

    const mvhd       = bytesOf(init, mvhdBox).slice();
    const mdv        = view(mvhd);
    const mWide      = mvhd[8] === 1;
    const movieScale = mdv.getUint32(8 + 4 + (mWide ? 16 : 8));
    const rescale    = (v: number) => (v * MOVIE_TIMESCALE) / movieScale;

    const trak = bytesOf(init, trakBox).slice();
    const t    = boxes(trak, 8);
    const tkhd = t.find((x) => x.type === 'tkhd');

    if (!tkhd) {
        throw new StreamError('unexpected MP4 layout from YouTube', 502);
    }

    const tdv   = view(trak);
    const tWide = trak[tkhd.start + 8] === 1;
    const idAt  = tkhd.start + 12 + (tWide ? 16 : 8);

    tdv.setUint32(idAt, trackId);

    const durAt         = idAt + 8;
    const trackDuration = rescale(getVar(tdv, durAt, tWide));

    setVar(tdv, durAt, tWide, trackDuration);

    // Edit lists count in the movie timescale too.
    const edts = t.find((x) => x.type === 'edts');
    const elst = edts && child(trak, edts, 'elst');

    if (elst) {
        const wide = trak[elst.start + 8] === 1;
        const n    = tdv.getUint32(elst.start + 12);

        for (let i = 0, o = elst.start + 16; i < n; i++, o += wide ? 20 : 12) {
            setVar(tdv, o, wide, rescale(getVar(tdv, o, wide)));
        }
    }

    const mdia = t.find((x) => x.type === 'mdia');
    const mdhd = mdia && child(trak, mdia, 'mdhd');

    if (!mdhd) {
        throw new StreamError('unexpected MP4 layout from YouTube', 502);
    }

    const timescale = tdv.getUint32(mdhd.start + 12 + (trak[mdhd.start + 8] === 1 ? 16 : 8));

    const trex = bytesOf(init, trexBox).slice();

    view(trex).setUint32(12, trackId);

    const mvhdDuration = rescale(getVar(mdv, 8 + 4 + (mWide ? 16 : 8) + 4, mWide));

    return { trak, trex, mvhd, timescale, durationMs: Math.max(trackDuration, mvhdDuration) };
}

/**
 * The joined file's header: ftyp, then a moov with every track and an mvex (fragments follow).
 *
 * @param {Track[]} tracks    The tracks
 * @param {boolean} audioOnly Whether the file is sound only (an M4A brand)
 *
 * @return {Uint8Array}
 */
function header(tracks: Track[], audioOnly: boolean): Uint8Array {
    const brands = audioOnly ? ['M4A ', 'isom', 'iso6', 'mp41'] : ['isom', 'iso6', 'avc1', 'mp41'];
    const ftyp   = new Uint8Array(8 + brands.length * 4);
    const fdv    = view(ftyp);

    for (let i = 0; i < 4; i++) {
        ftyp[i] = brands[0]!.charCodeAt(i);
    }

    fdv.setUint32(4, 512);
    brands.forEach((b, j) => {
        for (let i = 0; i < 4; i++) {
            ftyp[8 + j * 4 + i] = b.charCodeAt(i);
        }
    });

    const duration = Math.max(...tracks.map((t) => t.durationMs));
    const mvhd     = tracks[0]!.mvhd.slice();
    const dv       = view(mvhd);
    const wide     = mvhd[8] === 1;
    const scaleAt  = 12 + (wide ? 16 : 8);

    dv.setUint32(scaleAt, MOVIE_TIMESCALE);
    setVar(dv, scaleAt + 4, wide, duration);
    dv.setUint32(mvhd.length - 4, tracks.length + 1); // next_track_ID

    // mehd: the whole length, for players that don't add up the fragments.
    const mehd = new Uint8Array(12);

    mehd[0] = 1;
    view(mehd).setBigUint64(4, BigInt(Math.round(duration)));

    const mvex = box('mvex', box('mehd', mehd), ...tracks.map((t) => t.trex));

    return concat([box('ftyp', ftyp), box('moov', mvhd, mvex, ...tracks.map((t) => t.trak))]);
}

// ---- fragments ---------------------------------------------------------------------------------

/** One fragment of an input (moof and mdat, and any boxes between) and when it starts. */
interface Fragment {
    /** Start, in seconds. */
    time:   number;
    bytes:  Uint8Array;
    /** Where its moof starts in bytes (-1: none). */
    moofAt: number;
}

/**
 * The input's fragments (and any other boxes between them), in order.
 *
 * @param {Reader} r         The input
 * @param {number} trackId   The track's ID in the joined file
 * @param {number} timescale The track's timescale, to turn decode times into seconds
 *
 * @return {AsyncGenerator<Fragment>}
 */
async function* fragments(r: Reader, trackId: number, timescale: number): AsyncGenerator<Fragment> {
    let pending: Uint8Array[] = [];
    let time                  = 0;
    let moofAt                = -1;
    const pendingLength       = () => pending.reduce((n, p) => n + p.length, 0);

    for (;;) {
        const head = await r.read(8);

        if (!head) {
            break;
        }

        let size = view(head).getUint32(0);
        let hdr  = head;

        if (size === 1) {
            const ext = (await r.read(8))!;

            size = Number(view(ext).getBigUint64(0));
            hdr = concat([head, ext]);
        }

        if (size < hdr.length) {
            throw new StreamError('unexpected MP4 layout from YouTube', 502);
        }

        const rest = size > hdr.length ? await r.read(size - hdr.length) : new Uint8Array(0);

        if (!rest) {
            throw new StreamError('the stream from YouTube ended early', 502);
        }

        const t = type(head, 0);

        if (t === 'moof') {
            const moof = concat([hdr, rest]);

            time = patchMoof(moof, trackId) / timescale;
            moofAt = pendingLength();
            pending.push(moof);
        } else {
            pending.push(hdr, rest);

            if (t === 'mdat') {
                yield { time, bytes: concat(pending), moofAt };
                pending = [];
                moofAt = -1;
            }
        }
    }

    if (pending.length) {
        yield { time: Infinity, bytes: concat(pending), moofAt };
    }
}

/**
 * Give a fragment its new track ID; returns its decode time (tfdt), in the track's timescale.
 *
 * @param {Uint8Array} moof    The moof box
 * @param {number}     trackId The track's new ID
 *
 * @return {number}
 */
function patchMoof(moof: Uint8Array, trackId: number): number {
    const dv       = view(moof);
    let decodeTime = 0;

    for (const traf of boxes(moof, 8).filter((x) => x.type === 'traf')) {
        for (const x of boxes(moof, traf.start + traf.header, traf.start + traf.size)) {
            if (x.type === 'tfhd') {
                const flags = dv.getUint32(x.start + 8) & 0xffffff;

                // Absolute file offsets would point at the wrong bytes once the files are joined.
                if (flags & 0x1) {
                    throw new StreamError('this video uses an MP4 layout μTube cannot join yet', 502, true);
                }

                dv.setUint32(x.start + 12, trackId);
            } else if (x.type === 'tfdt') {
                decodeTime = getVar(dv, x.start + 12, moof[x.start + 8] === 1);
            }
        }
    }

    return decodeTime;
}

/**
 * Fragment numbers (mfhd) count up through the joined file.
 *
 * @param {Uint8Array} b      The fragment's bytes
 * @param {number}     moofAt Where its moof starts
 * @param {number}     n      Its new number
 *
 * @return {void}
 */
function renumber(b: Uint8Array, moofAt: number, n: number): void {
    const moofSize = view(b).getUint32(moofAt);
    const mfhd     = boxes(b, moofAt + 8, moofAt + moofSize).find((x) => x.type === 'mfhd');

    if (mfhd) {
        view(b).setUint32(mfhd.start + 12, n);
    }
}

// ---- joining ------------------------------------------------------------------------------------

/**
 * One MP4 file from fragmented MP4 inputs (one track each), fragments interleaved by time. Reads the inputs' headers
 * before returning, so a failure becomes an HTTP error.
 *
 * @param {JoinInput[]}                         inputs       The tracks to join
 * @param {{ audioOnly?: boolean | undefined }} [options={}] `audioOnly`: make an M4A
 *
 * @return {Promise<Joined>}
 *
 * @throws {StreamError} When an input isn't a fragmented MP4 or ends early
 */
export async function joinMp4(inputs: JoinInput[], { audioOnly = false } = {}): Promise<Joined> {
    const readers  = inputs.map((i) => new Reader(i.body));
    const closeAll = () => Promise.all(readers.map((r) => r.close()));

    try {
        const tracks: Track[] = [];

        for (const [n, { fmt }] of inputs.entries()) {
            const r    = readers[n]!;
            const init = (await r.read(fmt.initRange.end + 1))!;

            tracks.push(readTrack(init, n + 1));
            await r.skip(fmt.indexRange.end + 1 - r.pos); // the sidx: an index for this file alone
        }

        const head = header(tracks, audioOnly);
        const length =
            head.length + inputs.reduce((sum, { fmt }) => sum + fmt.contentLength - (fmt.indexRange.end + 1), 0);

        const iters = readers.map((r, n) => fragments(r, n + 1, tracks[n]!.timescale));

        async function* all(): AsyncGenerator<Uint8Array> {
            yield head;

            let sequence = 0;
            const next   = await Promise.all(iters.map((it) => it.next()));

            for (;;) {
                // The earliest pending fragment next, so players can stream the file as it arrives.
                let pick = -1;

                for (let i = 0; i < next.length; i++) {
                    const n = next[i]!;

                    if (!n.done && (pick < 0 || n.value.time < (next[pick]!.value as Fragment).time)) {
                        pick = i;
                    }
                }

                if (pick < 0) {
                    return;
                }

                const f = next[pick]!.value as Fragment;

                if (f.moofAt >= 0) {
                    renumber(f.bytes, f.moofAt, ++sequence);
                }

                yield f.bytes;
                next[pick] = await iters[pick]!.next();
            }
        }

        const it = all();
        const body = new ReadableStream<Uint8Array>({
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
                    await closeAll();
                }
            },
            async cancel() {
                await it.return(undefined);
                await closeAll();
            },
        });

        return { body, length };
    } catch (err) {
        await closeAll();

        throw err;
    }
}
