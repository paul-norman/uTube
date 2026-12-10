import { afterEach, describe, expect, test } from 'bun:test';

import { audioOnlyMaster, LiveService, rewriteMaster, rewriteMedia } from '../src/streams/live.ts';

const MASTER = `#EXTM3U
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-MEDIA:URI="https://manifest.googlevideo.com/a/itag/233",TYPE=AUDIO,GROUP-ID="233",NAME="Default",DEFAULT=YES
#EXT-X-STREAM-INF:BANDWIDTH=507418,CODECS="avc1.4D4015,mp4a.40.5",RESOLUTION=426x240,AUDIO="233"
https://manifest.googlevideo.com/v/itag/229
#EXT-X-STREAM-INF:BANDWIDTH=4507418,CODECS="avc1.640028,mp4a.40.5",RESOLUTION=1920x1080,AUDIO="233"
https://manifest.googlevideo.com/v/itag/137
`;

/**
 * A media playlist with numbered segments.
 *
 * @param {number} first The first segment's sequence number
 * @param {number} n     How many segments
 *
 * @return {string}
 */
const media = (first: number, n: number): string =>
    `#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXT-X-MEDIA-SEQUENCE:${first}\n` +
    Array.from(
        { length: n },
        (_, i) => `#EXTINF:5.0,\nhttps://rr1---sn-x.googlevideo.com/videoplayback/sq/${first + i}/x`,
    ).join('\n') +
    '\n';

describe('live playlists', () => {
    test('audio only: one variant, the sound of the best video variant', () => {
        const { text } = rewriteMaster(
            MASTER +
                '#EXT-X-MEDIA:URI="https://manifest.googlevideo.com/a/itag/234",' +
                'TYPE=AUDIO,GROUP-ID="234",NAME="Default"\n',
        );

        expect(audioOnlyMaster(text)).toBe('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=192000,CODECS="mp4a.40.5"\n0.m3u8\n');
        // Sound inside the video.
        expect(audioOnlyMaster('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n0.m3u8\n')).toBeNull();
    });

    test('the master links only to μTube; audio playlists are marked', () => {
        const r = rewriteMaster(MASTER);

        expect(r.text).not.toContain('googlevideo');
        expect(r.text).toContain('#EXT-X-MEDIA:URI="0.m3u8",TYPE=AUDIO');
        expect(r.text.split('\n').filter((l) => l && !l.startsWith('#'))).toEqual(['1.m3u8', '2.m3u8']);
        expect(r.playlists).toEqual([
            'https://manifest.googlevideo.com/a/itag/233',
            'https://manifest.googlevideo.com/v/itag/229',
            'https://manifest.googlevideo.com/v/itag/137',
        ]);
        expect([...r.audio]).toEqual([0]);
    });

    test('segments are named by sequence number', () => {
        const r = rewriteMedia(media(100, 3), 2);

        expect(r.firstSeq).toBe(100);
        expect(r.text.split('\n').filter((l) => l && !l.startsWith('#'))).toEqual(['2/100.ts', '2/101.ts', '2/102.ts']);
        expect(rewriteMedia(media(7, 1), 0, 'aac').text).toContain('0/7.aac');
        expect(() => rewriteMedia('#EXTM3U\n#EXT-X-MAP:URI="https://x/init"\n', 0)).toThrow();
    });
});

describe('the live service', () => {
    const realFetch = globalThis.fetch;

    afterEach(() => {
        globalThis.fetch = realFetch;
    });

    test('viewers share playlist fetches; segments are found by number; old ones are gone', async () => {
        let first             = 100;
        const asked: string[] = [];

        globalThis.fetch = (async (input: RequestInfo | URL) => {
            const url = String(input);

            asked.push(url);

            if (url.includes('/v/itag/229')) {
                return new Response(media(first, 3));
            }

            if (url.includes('manifest.googlevideo.com/master')) {
                return new Response(MASTER);
            }

            if (url.includes('/videoplayback/')) {
                return new Response(`segment ${/sq\/(\d+)/.exec(url)![1]}`);
            }

            return new Response('', { status: 404 });
        }) as typeof fetch;

        let resolves = 0;
        const live = new LiveService(
            async () => (
                resolves++,
                { url: 'https://manifest.googlevideo.com/master', expiresAt: Date.now() + 6 * 3600_000 }
            ),
        );

        try {
            expect(await live.master('abcdefghijk')).toContain('1.m3u8');

            const [a, b] = await Promise.all([live.playlist('abcdefghijk', 1), live.playlist('abcdefghijk', 1)]);

            expect(a).toBe(b);
            expect(asked.filter((u) => u.includes('itag/229'))).toHaveLength(1);
            expect(await (await live.segment('abcdefghijk', 1, 101)).text()).toBe('segment 101');
            // The stream moves on: a newer segment makes μTube look at the playlist again.
            first = 102;
            await Bun.sleep(600);
            expect(await (await live.segment('abcdefghijk', 1, 104)).text()).toBe('segment 104');
            await expect(live.segment('abcdefghijk', 1, 100)).rejects.toThrow('no longer available');
            await expect(live.playlist('abcdefghijk', 9)).rejects.toThrow('no such live playlist');
            expect(resolves).toBe(1);
        } finally {
            live.close();
        }
    });
});
