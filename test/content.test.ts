import { describe, expect, test }    from 'bun:test';
import { projectItems }              from '../src/http/content-routes.ts';
import { builtInDefaults }           from '../src/settings/schema.ts';
import type { StreamService }        from '../src/streams/service.ts';
import { BlockedError, StreamError } from '../src/streams/types.ts';
import { ContentService }            from '../src/youtube/content.ts';
import type { YouTubeSessions }      from '../src/youtube/sessions.ts';

import { collectItems, parseDuration, proxyImage } from '../src/youtube/normalize.ts';

// Shapes as youtubei.js 18 parsed them in December 2026.
const searchVideo = {
    type:     'Video',
    video_id: 'ebeNeQFUMa0',
    title:    { text: 'Extraordinary Octopus Takes To Land' },
    author: {
        id:         'UCwmZiChSryoWQCZMIQezgTg',
        name:       'BBC Earth',
        thumbnails: [{ url: 'https://yt3.ggpht.com/abc=s68-c-k', width: 68, height: 68 }],
    },
    length_text:        { text: '3:55' },
    short_view_count:   { text: '28M' },
    published:          { text: '9y ago' },
    badges:             [],
    thumbnail_overlays: [{ type: 'ThumbnailOverlayTimeStatus', text: '3:55', style: 'DEFAULT' }],
};
const lockup = {
    type:         'LockupView',
    content_id:   'k_1DDTpDe0I',
    content_type: 'VIDEO',
    content_image: {
        overlays: [{ type: 'ThumbnailBottomOverlayView', badges: [{ type: 'ThumbnailBadgeView', text: '10:40' }] }],
    },
    metadata: {
        title: { text: '3 Inexpensive Tools' },
        metadata: {
            metadata_rows: [
                { metadata_parts: [{ text: { text: 'Proper DIY' } }] },
                { metadata_parts: [{ text: { text: '2M' } }, { text: { text: '1y ago' } }] },
            ],
        },
        image: {
            type:             'DecoratedAvatarView',
            avatar:           { image: [{ url: 'https://yt3.ggpht.com/xyz=s68', width: 68 }] },
            renderer_context: { command_context: { on_tap: { payload: { browseId: 'UC95hHLC1hZCeFCjQHQzmRdQ' } } } },
        },
    },
};
const shortsShelf = {
    type: 'GridShelfView',
    contents: [
        {
            type:             'ShortsLockupView',
            on_tap_endpoint:  { payload: { videoId: 'aaaaaaaaaaa' } },
            overlay_metadata: { primary_text: { text: 'A short' }, secondary_text: { text: '1M views' } },
        },
    ],
};
const liveVideo = {
    ...searchVideo,
    video_id:    'bbbbbbbbbbb',
    badges:      [{ label: 'LIVE', style: 'BADGE_STYLE_TYPE_LIVE_NOW' }],
    length_text: undefined,
};

describe('normalize', () => {
    test('search videos, lockups and shorts shelves become items; duplicates are dropped', () => {
        const items = collectItems([
            searchVideo,
            shortsShelf,
            lockup,
            searchVideo,
            { type: 'SomethingNew', contents: [lockup] },
        ]);

        expect(items.map((i) => i.id)).toEqual(['ebeNeQFUMa0', 'aaaaaaaaaaa', 'k_1DDTpDe0I']);

        const [v, s, l] = items as any[];

        expect(v).toMatchObject({
            title:     'Extraordinary Octopus Takes To Land',
            duration:  235,
            views:     '28M',
            published: '9y ago',
            channel:   { id: 'UCwmZiChSryoWQCZMIQezgTg', name: 'BBC Earth' },
        });
        expect(v.thumbnail).toBe('/api/v1/img/ytimg/vi/ebeNeQFUMa0/mqdefault.jpg');
        expect(v.channel.avatar).toBe('/api/v1/img/yt3/abc=s68-c-k');
        expect(s).toMatchObject({ short: true, title: 'A short' });
        expect(l).toMatchObject({
            title:     '3 Inexpensive Tools',
            duration:  640,
            views:     '2M',
            published: '1y ago',
            channel:   { id: 'UC95hHLC1hZCeFCjQHQzmRdQ', name: 'Proper DIY' },
        });
    });

    test("an artist's card: one row of artist, views and (sometimes) date", () => {
        const song = (id: string, parts: string[]) => ({
            type:         'LockupView',
            content_id:   id,
            content_type: 'VIDEO',
            metadata: {
                title:    { text: 'A song' },
                metadata: { metadata_rows: [{ metadata_parts: parts.map((p) => ({ text: { text: p } })) }] },
            },
        });
        const [a, b] = collectItems([
            { type: 'OfficialCardView', contents: [song('SwYN7mTi6HM', ['Van Halen', '335M', '17y ago'])] },
            song('qtwBFz6lfrY', ['Van Halen', '63M']),
        ]) as any[];

        expect(a).toMatchObject({ views: '335M', published: '17y ago', channel: { name: 'Van Halen' } });
        expect(b).toMatchObject({ views: '63M', channel: { name: 'Van Halen' } });
        expect(b.published).toBeUndefined();
    });

    test("an artist's card: the channel is the one the name links to, or the first of several", () => {
        const id   = 'UCweOkPb1wVVH0Q0Tlj4a5Pw';
        const list = [id, 'UCaO6TYtlC8U5ttz62hTrZgg'].map((browseId) => ({ browseEndpoint: { browseId } }));
        const song = (videoId: string, name: string, payload: object) => ({
            type:         'LockupView',
            content_id:   videoId,
            content_type: 'VIDEO',
            metadata: {
                title: { text: 'A song' },
                metadata: {
                    metadata_rows: [
                        {
                            metadata_parts: [
                                { text: { text: name, endpoint: { payload } } },
                                { text: { text: '63M' } },
                            ],
                        },
                    ],
                },
            },
        });
        const both = { panelLoadingStrategy: { inlineContent: { list } } };
        const out = collectItems([
            song('SwYN7mTi6HM', '1theK', { browseId: id }),
            song('qtwBFz6lfrY', 'One and Two', both),
            {
                type:     'Video',
                video_id: 'ebeNeQFUMa0',
                author:   { id: 'N/A', name: 'One and Two', endpoint: { payload: both } },
            },
        ]) as any[];

        expect(out.map((v) => v.channel.id)).toEqual([id, id, id]);
        expect(out[0]).toMatchObject({ views: '63M', channel: { name: '1theK' } });
    });

    test('only YouTube image hosts are proxied', () => {
        expect(proxyImage('https://i.ytimg.com/vi/x/hq720.jpg?sqp=abc&rs=def')).toBe(
            '/api/v1/img/ytimg/vi/x/hq720.jpg?sqp=abc&rs=def',
        );
        expect(proxyImage('https://yt3.googleusercontent.com/p=s900')).toBe('/api/v1/img/yt3/p=s900');
        expect(proxyImage('https://evil.example/x.jpg')).toBeUndefined();
        expect(parseDuration('1:02:03')).toBe(3723);
        expect(parseDuration('LIVE')).toBeUndefined();
    });
});

describe('projection by settings', () => {
    const items = collectItems([searchVideo, shortsShelf, liveVideo]);

    test('built-in defaults: titles and thumbnails only; no Shorts, no live', () => {
        const out = projectItems(items, builtInDefaults()) as any[];

        expect(out.map((i) => i.id)).toEqual(['ebeNeQFUMa0']);
        expect(out[0].thumbnail).toBeDefined();
        expect(out[0].channel).toEqual({
            id:          'UCwmZiChSryoWQCZMIQezgTg',
            name:        undefined,
            avatar:      undefined,
            subscribers: undefined,
        });
        expect([out[0].views, out[0].published, out[0].duration]).toEqual([undefined, undefined, undefined]);
    });

    test('switching things on brings them back', () => {
        const s = {
            ...builtInDefaults(),
            'show.shorts':      true,
            'show.live':        true,
            'show.viewCount':   true,
            'show.channelName': true,
            'show.duration':    true,
        };
        const out = projectItems(items, s) as any[];

        expect(out.map((i) => i.id)).toEqual(['ebeNeQFUMa0', 'aaaaaaaaaaa', 'bbbbbbbbbbb']);
        expect(out[0]).toMatchObject({ views: '28M', duration: 235, channel: { name: 'BBC Earth' } });
    });
});

describe('details while YouTube blocks the direct clients', () => {
    const aud = { filter: 'off', locale: { hl: 'en', gl: 'GB' } } as const;
    const content = (sabrInfo: () => Promise<unknown>) =>
        new ContentService({} as YouTubeSessions, {
            playerInfo: () => Promise.reject(new BlockedError('walled')),
            sabrInfo,
        } as unknown as StreamService);

    test('come from SABR, so the video can play', async () => {
        const info = { basic_info: { title: 'Octopus', author: 'BBC Earth', channel_id: 'UCx', duration: 235 } };
        const d    = await content(async () => info).video('ebeNeQFUMa0', aud, {} as never);

        expect(d).toMatchObject({ title: 'Octopus', playable: true, duration: 235, channel: { name: 'BBC Earth' } });
    });

    test("say YouTube is blocking the server when SABR can't help, unless the video itself is refused", async () => {
        const fails = (err: Error) => content(() => Promise.reject(err)).video('ebeNeQFUMa0', aud, {} as never);

        await expect(fails(new StreamError('no minter', 503))).rejects.toBeInstanceOf(BlockedError);
        await expect(fails(new StreamError('live', 501, true))).rejects.toBeInstanceOf(BlockedError);
        await expect(fails(new StreamError('age-restricted', 403, true))).rejects.toThrow('age-restricted');
    });
});

test("a video that's gone says so; trouble reaching YouTube isn't taken for that", async () => {
    const aud = { filter: 'off', locale: { hl: 'en', gl: 'GB' } } as const;
    const details = (why: string) =>
        new ContentService(
            {
                plain: async () => ({ getBasicInfo: () => Promise.reject(new Error(why)) }),
            } as unknown as YouTubeSessions,
            { playerInfo: () => Promise.reject(new StreamError(`VISIONOS: ${why}`)) } as unknown as StreamService,
        ).video('ebeNeQFUMa0', aud, {} as never);

    await expect(details('This video is unavailable')).rejects.toMatchObject({ code: 'videoGone', status: 404 });
    await expect(details('The operation timed out.')).rejects.toMatchObject({ code: undefined, status: 502 });
});

describe('Mixes', () => {
    /** One video beside the player, as YouTube's watch-next data gives it (December 2026). */
    const panelVideo = (videoId: string, title: string, channel: string, channelId: string) => ({
        playlistPanelVideoRenderer: {
            videoId,
            title:           { simpleText: title },
            lengthText:      { simpleText: '4:13' },
            shortBylineText: { runs: [{ text: channel }] },
            longBylineText: {
                runs: [{ text: channel, navigationEndpoint: { browseEndpoint: { browseId: channelId } } }],
            },
            thumbnail:          { thumbnails: [{ url: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`, width: 480 }] },
            navigationEndpoint: { watchEndpoint: { videoId } },
        },
    });

    test("a Mix, which YouTube won't show as a playlist, comes from the watch-next data", async () => {
        const outfield         = panelVideo('4N1iwQxiHrs', 'Your Love', 'TheOutfieldVEVO', 'UCoutfield');
        const cutting          = panelVideo('6dOwHzCHfgA', 'Died In Your Arms', 'Cutting Crew', 'UCcuttingcrew');
        const asked: unknown[] = [];
        const yt = {
            actions: {
                execute: async (path: string, args: unknown) => {
                    asked.push([path, args]);

                    return {
                        data: {
                            contents: {
                                twoColumnWatchNextResults: {
                                    playlist: {
                                        playlist: {
                                            title:    'Mix - The Outfield - Your Love',
                                            contents: [outfield, cutting],
                                        },
                                    },
                                },
                            },
                        },
                    };
                },
            },
        };
        const sessions = { plain: async () => yt } as unknown as YouTubeSessions;
        const content  = new ContentService(sessions, {} as StreamService);
        const mix      = await content.playlist('RD4N1iwQxiHrs', { filter: 'off', locale: { hl: 'en', gl: 'GB' } });

        expect(asked).toEqual([['/next', { playlistId: 'RD4N1iwQxiHrs' }]]);
        expect(mix.title).toBe('Mix - The Outfield - Your Love');
        expect(mix.next).toBeUndefined();
        expect(mix.items.map((it) => it.type === 'video' && [it.id, it.title, it.duration, it.channel?.id])).toEqual([
            ['4N1iwQxiHrs', 'Your Love', 253, 'UCoutfield'],
            ['6dOwHzCHfgA', 'Died In Your Arms', 253, 'UCcuttingcrew'],
        ]);
    });

    test('the whole of a playlist: every page, each video once, up to a limit', async () => {
        const page = (ids: string[], next?: unknown) => ({
            info:             { title: 'Series' },
            items:            ids.map((id) => ({ type: 'PlaylistVideo', id, title: id })),
            has_continuation: !!next,
            getContinuation:  async () => next,
        });
        let asked = 0;
        const yt = {
            getPlaylist: async () => {
                asked++;

                return page(['aaaaaaaaaaa', 'bbbbbbbbbbb'], page(['bbbbbbbbbbb', 'ccccccccccc']));
            },
        };
        const sessions = { plain: async () => yt } as unknown as YouTubeSessions;
        const content  = new ContentService(sessions, {} as StreamService);
        const aud      = { filter: 'off', locale: { hl: 'en', gl: 'GB' } } as const;
        const all      = await content.wholePlaylist('PLseries00000', aud, 100);

        expect(all.title).toBe('Series');
        expect(all.videos.map((v) => v.id)).toEqual(['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc']);
        expect((await content.wholePlaylist('PLseries00000', aud, 1)).videos).toHaveLength(1);
        expect(asked).toBe(2); // afresh each time
    });
});
