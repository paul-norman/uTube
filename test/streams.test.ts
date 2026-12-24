import { describe, expect, test }  from 'bun:test';
import { RangeSet }                from '../src/util/ranges.ts';
import { entryForByte, parseSidx } from '../src/streams/sidx.ts';
import { buildMpd }                from '../src/streams/manifest.ts';
import type { StreamFormat }       from '../src/streams/types.ts';

describe('RangeSet', () => {
    test('merges overlapping and adjacent ranges', () => {
        const r = new RangeSet();

        r.add(10, 19);
        r.add(30, 39);
        r.add(20, 29); // adjacent on both sides
        expect(r.toJSON()).toEqual([[10, 39]]);
        r.add(0, 4);
        expect(r.toJSON()).toEqual([
            [0, 4],
            [10, 39],
        ]);
        expect(r.size).toBe(35);
    });
    test('coveredUntil and has', () => {
        const r = new RangeSet();

        r.add(100, 199);
        expect(r.coveredUntil(150)).toBe(199);
        expect(r.coveredUntil(99)).toBe(98);
        expect(r.has(100, 199)).toBe(true);
        expect(r.has(100, 200)).toBe(false);
    });
});

/**
 * A version-0 sidx box with the given (size, duration) references.
 *
 * @param {number}                  timescale   The timescale
 * @param {number}                  earliest    The earliest presentation time
 * @param {number}                  firstOffset The gap before the first segment (bytes)
 * @param {Array<[number, number]>} refs        Each segment's size (bytes) and duration (ticks)
 *
 * @return {Uint8Array}
 */
function sidxBox(timescale: number, earliest: number, firstOffset: number, refs: Array<[number, number]>): Uint8Array {
    const len = 32 + refs.length * 12;
    const b   = new Uint8Array(len);
    const v   = new DataView(b.buffer);

    v.setUint32(0, len);
    b.set([0x73, 0x69, 0x64, 0x78], 4); // 'sidx'
    v.setUint32(8, 0); // version 0, flags
    v.setUint32(12, 1); // reference_ID
    v.setUint32(16, timescale);
    v.setUint32(20, earliest);
    v.setUint32(24, firstOffset);
    v.setUint16(30, refs.length);
    refs.forEach(([size, dur], i) => {
        v.setUint32(32 + i * 12, size);
        v.setUint32(36 + i * 12, dur);
        v.setUint32(40 + i * 12, 0x90000000);
    });

    return b;
}

describe('parseSidx', () => {
    const indexEnd = 999;
    const entries = parseSidx(
        sidxBox(1000, 0, 0, [
            [500, 5000],
            [700, 5000],
            [300, 2500],
        ]),
        indexEnd,
    )!;

    test('maps segments to absolute byte ranges and times', () => {
        expect(entries).toHaveLength(3);
        expect(entries[0]).toEqual({ start: 1000, end: 1499, timeStartMs: 0, timeEndMs: 5000 });
        expect(entries[1]).toEqual({ start: 1500, end: 2199, timeStartMs: 5000, timeEndMs: 10000 });
        expect(entries[2]!.end).toBe(2499);
    });
    test('entryForByte finds the segment holding a byte', () => {
        expect(entryForByte(entries, 1700)?.timeStartMs).toBe(5000);
        expect(entryForByte(entries, 500)).toBeNull(); // Inside init / index.
        expect(entryForByte(entries, 5000)).toBeNull(); // past the end
    });
    test('rejects other boxes', () => {
        const notSidx = sidxBox(1000, 0, 0, [[1, 1]]);

        notSidx.set([0x6d, 0x6f, 0x6f, 0x76], 4); // 'moov'
        expect(parseSidx(notSidx, 10)).toBeNull();
    });
});

describe('buildMpd', () => {
    const base = {
        lmt:           '1',
        initRange:     { start: 0, end: 700 },
        indexRange:    { start: 701, end: 1500 },
        contentLength: 1e6,
    };
    const formats: StreamFormat[] = [
        {
            ...base,
            key:      '137',
            itag:     137,
            kind:     'video',
            mimeType: 'video/mp4',
            codecs:   'avc1.640028',
            bitrate:  4e6,
            width:    1920,
            height:   1080,
            fps:      30,
        },
        {
            ...base,
            key:      '136',
            itag:     136,
            kind:     'video',
            mimeType: 'video/mp4',
            codecs:   'avc1.4d401f',
            bitrate:  2e6,
            width:    1280,
            height:   720,
            fps:      30,
        },
        {
            ...base,
            key:             '140',
            itag:            140,
            kind:            'audio',
            mimeType:        'audio/mp4',
            codecs:          'mp4a.40.2',
            bitrate:         128e3,
            audioSampleRate: 44100,
            audioChannels:   2,
        },
    ];
    const mpd = buildMpd(
        { videoId: 'abcdefghijk', source: 'plain', client: 'X', durationSec: 12.5, formats },
        (f) => `../stream/x/${f.key}`,
    );

    test('groups formats into adaptation sets with byte-range segment bases', () => {
        expect(mpd.match(/<AdaptationSet /g)).toHaveLength(2);
        expect(mpd).toContain('mediaPresentationDuration="PT12.500S"');
        expect(mpd).toContain('<SegmentBase indexRange="701-1500"><Initialization range="0-700"/></SegmentBase>');
        expect(mpd).toContain('<BaseURL>../stream/x/137</BaseURL>');
        expect(mpd.indexOf('id="137"')).toBeLessThan(mpd.indexOf('id="136"')); // highest bitrate first
    });
});

describe('pickUrls (plain source)', () => {
    // A dubbed video: the same itag once per audio language, dubs listed before the original.
    const audio = (lang: string, isDefault: boolean) => ({
        itag:             140,
        has_audio:        true,
        has_video:        false,
        mime_type:        'audio/mp4; codecs="mp4a.40.2"',
        bitrate:          130_000,
        content_length:   5_000_000,
        last_modified_ms: '1',
        init_range:       { start: 0, end: 631 },
        index_range:      { start: 632, end: 1000 },
        language:         lang,
        audio_track:      { audio_is_default: isDefault, display_name: lang, id: `${lang}.x` },
        url:              `https://rr1---sn-x.googlevideo.com/videoplayback?itag=140&lang=${lang}&expire=9999999999`,
    });

    test('takes the URL of the default (original) audio track, not the first listed', async () => {
        const { pickUrls } = await import('../src/streams/plain.ts');
        const urls         = pickUrls([audio('de-DE', false), audio('es-US', false), audio('en-US', true)] as never);

        expect(urls.get('140')).toContain('lang=en-US');
    });
});

describe('PlainSource clients', () => {
    const format = (itag: number, video: boolean) => ({
        itag,
        has_audio:        !video,
        has_video:        video,
        mime_type:        video ? 'video/mp4; codecs="avc1.640028"' : 'audio/mp4; codecs="mp4a.40.2"',
        bitrate:          video ? 4_000_000 : 130_000,
        width:            video ? 1920 : undefined,
        height:           video ? 1080 : undefined,
        fps:              video ? 30 : undefined,
        content_length:   5_000_000,
        last_modified_ms: '1',
        init_range:       { start: 0, end: 631 },
        index_range:      { start: 632, end: 1000 },
        url:              `https://rr1---sn-x.googlevideo.com/videoplayback?itag=${itag}&expire=9999999999`,
    });
    const playable = {
        playability_status: { status: 'OK' },
        basic_info:         { duration: 10 },
        streaming_data:     { adaptive_formats: [format(137, true), format(140, false)] },
    };
    const source = async (answers: Record<string, unknown>) => {
        const { PlainSource } = await import('../src/streams/plain.ts');
        const asked: string[] = [];
        const yt = {
            getBasicInfo: async (_id: string, { client }: { client: string }) => {
                asked.push(client);

                return answers[client];
            },
        };

        return { plain: new PlainSource({ plain: async () => yt, rerollPlain: async () => {} } as never), asked };
    };

    test('plays VISIONOS links', async () => {
        const { plain, asked } = await source({ VISIONOS: playable });
        const set              = await plain.resolve('J6DHc9VoWig');

        expect(set.client).toBe('VISIONOS');
        expect(set.formats.length).toBe(2);
        expect(asked).toEqual(['VISIONOS']);
    });

    test("doesn't play ANDROID_VR links (they need a PO token), but keeps its details", async () => {
        const unplayable = { playability_status: { status: 'UNPLAYABLE', reason: 'This video is not available' } };
        const { plain }  = await source({ VISIONOS: unplayable, ANDROID_VR: playable });

        await expect(plain.resolve('J6DHc9VoWig')).rejects.toThrow(
            /VISIONOS: UNPLAYABLE \(This video is not available\); ANDROID_VR: its direct links need a PO token/,
        );
        expect(plain.recentInfo('J6DHc9VoWig')?.client).toBe('ANDROID_VR');
    });

    const walled = {
        playability_status: { status: 'LOGIN_REQUIRED', reason: "Sign in to confirm you're not a bot" },
    };

    test('walled everywhere: one fresh visitor ID, then no more requests for a while, whatever the video', async () => {
        const { BlockedError } = await import('../src/streams/types.ts');
        const { plain, asked } = await source({ VISIONOS: walled, ANDROID_VR: walled });

        await expect(plain.resolve('J6DHc9VoWig')).rejects.toBeInstanceOf(BlockedError);
        expect(asked.length).toBe(4);
        await expect(plain.resolve('ebeNeQFUMa0')).rejects.toBeInstanceOf(BlockedError);
        expect(asked.length).toBe(4);
    });

    test("an answer about the video from either client means the address isn't blocked", async () => {
        const { BlockedError } = await import('../src/streams/types.ts');
        const unplayable       = { playability_status: { status: 'UNPLAYABLE', reason: 'Private' } };
        const { plain, asked } = await source({ VISIONOS: walled, ANDROID_VR: unplayable });

        await expect(plain.resolve('J6DHc9VoWig')).rejects.not.toBeInstanceOf(BlockedError);
        await plain.resolve('J6DHc9VoWig').catch(() => {});
        expect(asked.length).toBe(8);
    });
});

describe('StreamService.playerInfo', () => {
    test('still has the details after the short-lived response cache expires, while the URLs are cached', async () => {
        const { StreamService } = await import('../src/streams/service.ts');
        const os                = await import('node:os');
        const svc = new StreamService({
            sessions: {} as never,
            minters:  {} as never,
            cacheDir: `${os.tmpdir()}/utube-test-${process.pid}`,
        } as never);

        try {
            const player = { info: { basic_info: { title: 'x' } }, client: 'VISIONOS' };
            const set = {
                videoId: 'J6DHc9VoWig',
                source:  'plain',
                player,
                client:      'VISIONOS',
                durationSec: 1,
                formats:     [],
                urls:        new Map(),
                expiresAt:   Date.now() + 3600_000,
            };

            (svc as any).plainSets.set('J6DHc9VoWig', set);
            // The 2-minute cache is empty (as after a page reload a few minutes later); YouTube isn't asked.
            (svc as any).plain.resolve = () => Promise.reject(new Error('should not ask YouTube again'));
            expect(await svc.playerInfo('J6DHc9VoWig')).toBe(player as never);
        } finally {
            svc.close();
        }
    });

    test("a dropped connection to YouTube's video server is tried once more, then becomes a 502", async () => {
        const { StreamService } = await import('../src/streams/service.ts');
        const os                = await import('node:os');
        const realFetch         = globalThis.fetch;
        const svc = new StreamService({
            sessions: {} as never,
            minters:  {} as never,
            cacheDir: `${os.tmpdir()}/utube-test-${process.pid}`,
        } as never);
        let calls = 0;
        let fails = 1;

        globalThis.fetch = (async () => {
            calls++;

            if (calls <= fails) {
                throw new Error('The connection was closed.');
            }

            return new Response('bytes', { status: 206 });
        }) as unknown as typeof fetch;

        try {
            const res = await (svc as any).fetchRange('J6DHc9VoWig', 'https://example.invalid/videoplayback?x=1', 0, 4);

            expect(calls).toBe(2);
            expect(await res.text()).toBe('bytes');

            calls = 0;
            fails = 2;
            await expect((svc as any).fetchRange('J6DHc9VoWig', 'https://example.invalid/v?x=1', 0, 4)).rejects.toMatchObject({
                status: 502,
            });
            expect(calls).toBe(2);
        } finally {
            globalThis.fetch = realFetch;
            svc.close();
        }
    });
});

describe('StreamService caches', () => {
    const make = async () => {
        const { StreamService } = await import('../src/streams/service.ts');
        const os                = await import('node:os');

        return new StreamService({
            sessions: {} as never,
            minters:  {} as never,
            cacheDir: `${os.tmpdir()}/utube-test-${process.pid}`,
        } as never);
    };

    test('a SABR video that failed is opened again when the player loads it again', async () => {
        const svc  = await make();
        let closed = false;
        const bad = {
            failed:   true,
            lastUsed: Date.now(),
            close:    () => (closed = true),
        };

        try {
            (svc as any).sabrVideos.set('J6DHc9VoWig', bad);
            // There's no minter here: that it's asked for one shows it isn't using the failed video.
            await expect(svc.streamSet('J6DHc9VoWig', 'sabr')).rejects.toThrow();
            expect(closed).toBe(true);
            expect((svc as any).sabrVideos.size).toBe(0);
        } finally {
            svc.close();
        }
    });

    test('only the latest direct-link sets are kept; links about to expire still play if new ones fail', async () => {
        const svc = await make();
        const set = (videoId: string, expiresAt = Date.now() + 5 * 3600_000) => ({ videoId, expiresAt, formats: [] });

        try {
            (svc as any).plain.resolve = async (id: string) => set(id);

            for (let i = 0; i < 150; i++) {
                await svc.streamSet(`video${i}`, 'plain');
            }

            expect((svc as any).plainSets.size).toBe(100);
            expect((svc as any).plainSets.has('video149')).toBe(true);

            const old = set('ending', Date.now() + 10 * 60_000);

            (svc as any).plainSets.set('ending', old);
            (svc as any).plain.resolve = () => Promise.reject(new Error('YouTube is blocking us'));
            expect(await svc.streamSet('ending', 'plain')).toBe(old as never);
        } finally {
            svc.close();
        }
    });
});

describe('StreamService direct links refused', () => {
    test('a client that goes away mid-request is a 499 (not logged as an error), and nothing is retried', async () => {
        const { StreamService } = await import('../src/streams/service.ts');
        const os                = await import('node:os');
        const realFetch         = globalThis.fetch;
        const svc = new StreamService({
            sessions: {} as never,
            minters:  {} as never,
            cacheDir: `${os.tmpdir()}/utube-test-${process.pid}`,
        } as never);
        const fmt  = { key: '140', lmt: '1' };
        const gone = new AbortController();
        let ranges = 0;

        (svc as any).plain.resolve = async () => ({
            videoId:   'J6DHc9VoWig',
            source:    'plain',
            formats:   [fmt],
            urls:      new Map([['140', 'https://example.invalid/videoplayback?x=1']]),
            expiresAt: Date.now() + 3600_000,
        });
        globalThis.fetch = (async () => {
            ranges++;
            gone.abort();

            throw new Error('The connection was closed.');
        }) as unknown as typeof fetch;

        try {
            await expect((svc as any).fetchPlainChunk('J6DHc9VoWig', fmt, 0, 99, gone.signal)).rejects.toMatchObject({
                status: 499,
            });
            expect(ranges).toBe(1);
        } finally {
            globalThis.fetch = realFetch;
            svc.close();
        }
    });

    test("a video whose links YouTube refused fails at once, without asking YouTube for new links again", async () => {
        const { StreamService } = await import('../src/streams/service.ts');
        const os                = await import('node:os');
        const realFetch         = globalThis.fetch;
        const svc = new StreamService({
            sessions: {} as never,
            minters:  {} as never,
            cacheDir: `${os.tmpdir()}/utube-test-${process.pid}`,
        } as never);
        const fmt    = { key: '249', lmt: '1' };
        let resolves = 0;
        let ranges   = 0;

        (svc as any).plain.resolve = async () => {
            resolves++;

            return {
                videoId:   'J6DHc9VoWig',
                source:    'plain',
                formats:   [fmt],
                urls:      new Map([['249', 'https://example.invalid/videoplayback?x=1']]),
                expiresAt: Date.now() + 3600_000,
            };
        };
        globalThis.fetch = (async () => {
            ranges++;

            return new Response('no', { status: 403 });
        }) as unknown as typeof fetch;

        try {
            const chunk = () => (svc as any).fetchPlainChunk('J6DHc9VoWig', fmt, 0, 99);

            await expect(chunk()).rejects.toMatchObject({ status: 409 });
            // The first request: the cached set, then one refresh, both refused.
            expect(resolves).toBe(2);
            expect(ranges).toBe(2);

            // The player's retries: refused here, YouTube isn't asked.
            await expect(chunk()).rejects.toMatchObject({ status: 409 });
            await expect(chunk()).rejects.toMatchObject({ status: 409 });
            expect(resolves).toBe(2);
            expect(ranges).toBe(2);
        } finally {
            globalThis.fetch = realFetch;
            svc.close();
        }
    });
});

describe('StreamService both sources failing', () => {
    test('the error gives why the direct links failed as well as why SABR could not help', async () => {
        const { StreamService }             = await import('../src/streams/service.ts');
        const { BlockedError, StreamError } = await import('../src/streams/types.ts');
        const os                            = await import('node:os');
        const svc = new StreamService({
            sessions: {} as never,
            minters:  {} as never,
            cacheDir: `${os.tmpdir()}/utube-test-${process.pid}`,
        } as never);
        let plainError: Error = new StreamError('plain clients refused this video: VISIONOS: HTTP 403', 502);

        (svc as any).plain.resolve = async () => {
            throw plainError;
        };
        (svc as any).renewedSabr = async () => {
            throw new StreamError('could not create a PO token minter: nothing answered at http://browser:3010', 503);
        };

        try {
            await expect(svc.streamSet('J6DHc9VoWig', 'auto')).rejects.toMatchObject({
                status: 503,
                message:
                    'Direct links failed (plain clients refused this video: VISIONOS: HTTP 403), and SABR ' +
                    "couldn't help either: could not create a PO token minter: nothing answered at http://browser:3010",
            });

            // Links that broke while playing: SABR goes first, and the reason is the one remembered.
            (svc as any).markPlainBroken('J6DHc9VoWig', "YouTube's video server answered HTTP 403");
            await expect(svc.streamSet('J6DHc9VoWig', 'auto')).rejects.toThrow(
                "Direct links failed (they failed for this video in the last few minutes: YouTube's video server " +
                    'answered HTTP 403), and SABR',
            );

            // Switched to SABR, it counts once for the status page, however often it's loaded.
            const { stats } = await import('../src/stats.ts');
            const refuses   = (svc as any).renewedSabr;
            const before    = stats.manifests.fallbacks;

            (svc as any).renewedSabr = async () => ({ set: { source: 'sabr' } });
            await svc.streamSet('J6DHc9VoWig', 'auto');
            await svc.streamSet('J6DHc9VoWig', 'auto');
            expect(stats.manifests.fallbacks).toBe(before + 1);
            (svc as any).renewedSabr = refuses;

            // A blocked address still says only that.
            plainError = new BlockedError('VISIONOS: not a bot');
            await expect(svc.streamSet('dQw4w9WgXcQ', 'auto')).rejects.toBeInstanceOf(BlockedError);
        } finally {
            svc.close();
        }
    });
});

describe("YouTube's wait before a new SABR stream", () => {
    test('is told apart from bytes taking their time', async () => {
        const { heldBack } = await import('../src/streams/sabr.ts');

        expect(heldBack(1000, 6100, { startedAt: 1100, mediaAt: 6000 })).toBe(4900);
        expect(heldBack(3000, 7000, { startedAt: 1000, mediaAt: 6000 })).toBe(3000); // it had begun before
        expect(heldBack(8000, 9000, { startedAt: 1000, mediaAt: 6000 })).toBe(0); // a slow connection, later on
        expect(heldBack(1000, 1200, { startedAt: 1100 })).toBe(100); // only the index so far
    });
});

describe('captions', () => {
    test('auto-generated json3 becomes a rolling two-line WebVTT without overlaps', async () => {
        const { json3ToVtt } = await import('../src/streams/captions.ts');
        const vtt = json3ToVtt(
            {
                events: [
                    { tStartMs: 0, dDurationMs: 775160 }, // window definition, no text
                    { tStartMs: 400, dDurationMs: 4320, segs: [{ utf8: 'This is my' }, { utf8: ' old level' }] },
                    { tStartMs: 3190, dDurationMs: 1530, aAppend: 1, segs: [{ utf8: '\n' }] },
                    { tStartMs: 3200, dDurationMs: 3200, segs: [{ utf8: 'which is <getting> on' }] },
                ],
            },
            true,
        );

        expect(vtt).toBe(
            'WEBVTT\n\n00:00:00.400 --> 00:00:03.200\nThis is my old level\n\n00:00:03.200 --> 00:00:06.400\nThis is ' +
            'my old level\nwhich is &lt;getting&gt; on\n',
        );
    });

    test('written captions pass through as they are', async () => {
        const { json3ToVtt } = await import('../src/streams/captions.ts');
        const vtt = json3ToVtt(
            { events: [{ tStartMs: 3_723_004, dDurationMs: 2000, segs: [{ utf8: 'Hello\nthere' }] }] },
            false,
        );

        expect(vtt).toBe('WEBVTT\n\n01:02:03.004 --> 01:02:05.004\nHello\nthere\n');
    });

    test('track lists from parsed and raw player responses', async () => {
        const { captionTracks } = await import('../src/streams/captions.ts');
        const parsed = captionTracks({
            captions: {
                caption_tracks: [
                    {
                        base_url:      'https://www.youtube.com/api/timedtext?v=x',
                        language_code: 'en',
                        kind:          'asr',
                        name:          { text: 'English (auto-generated)' },
                    },
                ],
            },
        });

        expect(parsed).toEqual([
            {
                id:    0,
                lang:  'en',
                label: 'English (auto-generated)',
                auto:  true,
                url:   'https://www.youtube.com/api/timedtext?v=x',
            },
        ]);

        const raw = captionTracks({
            captions: {
                playerCaptionsTracklistRenderer: {
                    captionTracks: [
                        {
                            baseUrl:      'https://www.youtube.com/api/timedtext?v=y',
                            languageCode: 'de',
                            name:         { runs: [{ text: 'Deutsch' }] },
                        },
                    ],
                },
            },
        });

        expect(raw).toEqual([
            { id: 0, lang: 'de', label: 'Deutsch', auto: false, url: 'https://www.youtube.com/api/timedtext?v=y' },
        ]);
        expect(captionTracks({})).toEqual([]);
    });

    test('the manifest lists caption tracks as WebVTT text sets', async () => {
        const { buildMpd } = await import('../src/streams/manifest.ts');
        const mpd = buildMpd(
            {
                videoId:     'J6DHc9VoWig',
                source:      'plain',
                client:      'VISIONOS',
                durationSec: 10,
                formats:     [],
                captions:    [{ id: 0, lang: 'en', label: 'English & more', auto: true, url: 'u' }],
            },
            () => '',
            (id) => `../captions/J6DHc9VoWig/${id}.vtt`,
        );

        expect(mpd).toContain(
            '<AdaptationSet id="0" contentType="text" mimeType="text/vtt" lang="en"><Label>English &amp; ' +
            'more</Label><Role schemeIdUri="urn:mpeg:dash:role:2011" value="caption"/>',
        );
        expect(mpd).toContain('<BaseURL>../captions/J6DHc9VoWig/0.vtt</BaseURL>');
    });
});
