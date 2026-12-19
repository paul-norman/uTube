import { describe, expect, test }       from 'bun:test';
import { fileName }                     from '../src/http/app.ts';
import { downloadOptions, Downloads }   from '../src/streams/download.ts';
import { joinMp4 }                      from '../src/streams/mp4join.ts';
import type { StreamService }           from '../src/streams/service.ts';
import type { StreamFormat, StreamSet } from '../src/streams/types.ts';

// ---- tiny fragmented MP4s, laid out the way YouTube's are --------------------------------------

/**
 * A 32-bit big-endian number as bytes.
 *
 * @param {number} n The number
 *
 * @return {number[]}
 */
const u32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];

/**
 * Builds an MP4 box.
 *
 * @param {string}      type  Its four-character type
 * @param {...number[]} parts Its payload's parts
 *
 * @return {number[]}
 */
function box(type: string, ...parts: number[][]): number[] {
    const body = parts.flat();

    return [...u32(8 + body.length), ...[...type].map((c) => c.charCodeAt(0)), ...body];
}

/**
 * A full box's version and flags.
 *
 * @param {number} v     The version
 * @param {number} flags The flags
 *
 * @return {number[]}
 */
const full = (v: number, flags: number): number[] => [v, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255];

/**
 * One track: timescale, its fragments' start times and payload bytes.
 *
 * @param {number}                  timescale     The track's timescale
 * @param {number}                  durationTicks The track's duration, in its timescale
 * @param {Array<[number, number]>} frags         Each fragment's start time (ticks) and payload size (bytes)
 *
 * @return {{ fmt: StreamFormat; bytes: Uint8Array<ArrayBuffer> }}
 */
function fmp4(
    timescale: number,
    durationTicks: number,
    frags: Array<[number, number]>,
): { fmt: StreamFormat; bytes: Uint8Array<ArrayBuffer> } {
    const mvhd = box(
        'mvhd',
        full(0, 0),
        u32(0),
        u32(0),
        u32(timescale),
        u32(durationTicks),
        new Array(76).fill(0),
        u32(2),
    );
    const tkhd = box('tkhd', full(0, 3), u32(0), u32(0), u32(1), u32(0), u32(durationTicks), new Array(60).fill(0));
    const mdhd = box('mdhd', full(0, 0), u32(0), u32(0), u32(timescale), u32(durationTicks), [0, 0, 0, 0]);
    const trak = box('trak', tkhd, box('mdia', mdhd));
    const trex = box('trex', full(0, 0), u32(1), u32(1), u32(0), u32(0), u32(0));
    const init = [
        ...box(
            'ftyp',
            [...'dash'].map((c) => c.charCodeAt(0)),
            u32(0),
        ),
        ...box('moov', mvhd, box('mvex', trex), trak),
    ];
    const sidx = box('sidx', full(0, 0), new Array(24).fill(0));
    const body = frags.flatMap(([t, b], i) => [
        ...box(
            'moof',
            box('mfhd', full(0, 0), u32(i + 1)),
            box('traf', box('tfhd', full(0, 0x020000), u32(1)), box('tfdt', full(0, 0), u32(t * timescale))),
        ),
        ...box('mdat', [b, b, b]),
    ]);
    const bytes = new Uint8Array([...init, ...sidx, ...body]);
    const fmt = {
        contentLength: bytes.length,
        initRange:     { start: 0, end: init.length - 1 },
        indexRange:    { start: init.length, end: init.length + sidx.length - 1 },
    } as StreamFormat;

    return { fmt, bytes };
}

/**
 * A stream that gives some bytes in small, uneven chunks.
 *
 * @param {Uint8Array} b The bytes
 *
 * @return {ReadableStream<Uint8Array<ArrayBufferLike>>}
 */
const streamOf = (b: Uint8Array): ReadableStream<Uint8Array<ArrayBufferLike>> =>
    new ReadableStream<Uint8Array>({
        start(c) {
            for (let i = 0; i < b.length; i += 7) {
                c.enqueue(b.slice(i, i + 7));
            }

            c.close();
        },
    });

/**
 * The top-level boxes of an MP4 file.
 *
 * @param {Uint8Array} b The file
 *
 * @return {Array<{ type: string; at: number; size: number }>}
 */
function topBoxes(b: Uint8Array): Array<{ type: string; at: number; size: number }> {
    const dv = new DataView(b.buffer);

    const out: Array<{ type: string; at: number; size: number }> = [];

    for (let o = 0; o < b.length; o += dv.getUint32(o)) {
        out.push({ type: String.fromCharCode(...b.slice(o + 4, o + 8)), at: o, size: dv.getUint32(o) });
    }

    return out;
}

describe('joining video and audio', () => {
    test('one MP4: both tracks, fragments in time order, renumbered, exact length', async () => {
        const video = fmp4(12800, 12800 * 6, [
            [0, 1],
            [2, 2],
            [4, 3],
        ]);
        const audio = fmp4(44100, 44100 * 6, [
            [0, 9],
            [3, 8],
        ]);
        const joined = await joinMp4([
            { fmt: video.fmt, body: streamOf(video.bytes) },
            { fmt: audio.fmt, body: streamOf(audio.bytes) },
        ]);
        const out = new Uint8Array(await new Response(joined.body).arrayBuffer());

        expect(out.length).toBe(joined.length);

        const dv    = new DataView(out.buffer);
        const boxes = topBoxes(out);

        expect(boxes.map((b) => b.type)).toEqual(['ftyp', 'moov', ...Array(5).fill(['moof', 'mdat']).flat()]);
        // The mdat payloads in time order: v0 a0 v2 a3 v4 (video first on a tie)
        expect(boxes.filter((b) => b.type === 'mdat').map((b) => out[b.at + 8])).toEqual([1, 9, 2, 8, 3]);

        // Each moof: fragment number counts up; track ID is 1 for video, 2 for audio
        const moofs = boxes.filter((b) => b.type === 'moof');

        expect(moofs.map((m) => dv.getUint32(m.at + 20))).toEqual([1, 2, 3, 4, 5]);
        expect(moofs.map((m) => dv.getUint32(m.at + 24 + 8 + 12))).toEqual([1, 2, 1, 2, 1]);

        // The movie: 6 s in milliseconds, next track ID 3, two traks
        const moov = boxes[1]!;

        expect(dv.getUint32(moov.at + 8 + 20)).toBe(1000);
        expect(dv.getUint32(moov.at + 8 + 24)).toBe(6000);

        const text = new TextDecoder('latin1').decode(out.subarray(moov.at, moov.at + moov.size));

        expect(text.split('trak').length - 1).toBe(2);
        expect(text.split('trex').length - 1).toBe(2);
        expect(text).toContain('mehd');
    });

    test('a cut-off stream is an error, not a short file passed off as whole', async () => {
        const audio = fmp4(44100, 44100 * 6, [
            [0, 9],
            [3, 8],
        ]);
        const joined = await joinMp4(
            [{ fmt: audio.fmt, body: streamOf(audio.bytes.slice(0, audio.bytes.length - 2)) }],
            { audioOnly: true },
        );

        await expect(new Response(joined.body).arrayBuffer()).rejects.toThrow('ended early');
    });
});

describe('download options', () => {
    const f = (
        key: string,
        kind: 'video' | 'audio',
        mimeType: string,
        codecs: string,
        bitrate: number,
        height?: number,
        width?: number,
    ) =>
        ({
            key,
            itag: Number(key),
            kind,
            mimeType,
            codecs,
            bitrate,
            contentLength: bitrate * 100,
            height,
            width: width ?? (height ? Math.round((height * 16) / 9) : undefined),
        }) as StreamFormat;
    const set = (formats: StreamFormat[]) => ({ formats }) as StreamSet;

    test('one MP4 per quality, H.264 preferred, AV1 above it; audio as M4A and Opus', () => {
        const opts = downloadOptions(
            set([
                f('401', 'video', 'video/mp4', 'av01.0.12M.08', 9000, 2160),
                f('137', 'video', 'video/mp4', 'avc1.640028', 4000, 1080),
                f('399', 'video', 'video/mp4', 'av01.0.08M.08', 2000, 1080),
                f('248', 'video', 'video/webm', 'vp9', 3000, 1080),
                f('788', 'video', 'video/mp4', 'av01.0.04M.08', 600, 608, 1080), // an odd crop: left out
                f('136', 'video', 'video/mp4', 'avc1.4d401f', 2000, 720),
                f('140', 'audio', 'audio/mp4', 'mp4a.40.2', 128),
                f('251', 'audio', 'audio/webm', 'opus', 140),
            ]),
        );

        expect(opts.map((o) => [o.id, o.label, o.ext, !!o.recommended])).toEqual([
            ['401+140', '2160p', 'mp4', false],
            ['137+140', '1080p', 'mp4', true],
            ['136+140', '720p', 'mp4', false],
            ['140', 'Audio only', 'm4a', false],
            ['251', 'Audio only', 'webm', false],
        ]);
        expect(opts[0]!.detail).toContain('AV1');
    });

    test('vertical videos are named by their short side', () => {
        const opts = downloadOptions(
            set([
                f('137', 'video', 'video/mp4', 'avc1.640028', 4000, 1920, 1080),
                f('140', 'audio', 'audio/mp4', 'mp4a.40.2', 128),
            ]),
        );

        expect(opts[0]!.label).toBe('1080p');
    });
});

describe('wide films', () => {
    test("are offered under YouTube's names for their qualities", () => {
        const f = (
            key: string,
            kind: 'video' | 'audio',
            codecs: string,
            width?: number,
            height?: number,
            name?: string,
        ) =>
            ({
                key,
                itag: Number(key),
                kind,
                mimeType: `${kind}/mp4`,
                codecs,
                bitrate:       1000,
                contentLength: 1_000_000,
                width,
                height,
                qualityLabel: name,
            }) as StreamFormat;
        const opts = downloadOptions({
            formats: [
                f('137', 'video', 'avc1.640028', 1920, 818, '1080p'),
                f('136', 'video', 'avc1.4d401f', 1280, 546, '720p'),
                f('140', 'audio', 'mp4a.40.2'),
            ],
        } as StreamSet);

        expect(opts.map((o) => o.label)).toEqual(['1080p', '720p', 'Audio only']);
    });
});

describe('the limit on downloads at once', () => {
    const opus = {
        key:           '251',
        kind:          'audio',
        mimeType:      'audio/webm',
        codecs:        'opus',
        bitrate:       1000,
        contentLength: 1000,
    } as StreamFormat;
    const service = {
        streamSet: async () => ({ source: 'plain', formats: [opus] }),
        open:      async () => new ReadableStream<Uint8Array>(),
    } as unknown as StreamService;

    test('a viewer who leaves before the file starts frees the place', async () => {
        const downloads = new Downloads(service);
        const gone      = new AbortController();

        await downloads.open('dQw4w9WgXcQ', '251', gone.signal);
        expect(downloads.status().running).toBe(1);
        gone.abort();
        expect(downloads.status().running).toBe(0);
    });
});

test('file names from titles', () => {
    expect(fileName('Octopus | The Hunt: BBC Earth?')).toBe('Octopus The Hunt BBC Earth');
    expect(fileName('..hidden..')).toBe('hidden');
    expect(fileName('Ünïcødé 日本 🐙')).toBe('Ünïcødé 日本 🐙');
});
