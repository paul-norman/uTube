import { expect, test } from 'bun:test';
import { previewsOf }   from '../src/youtube/content.ts';
import { previewsVtt }  from '../web/app/util.ts';

const board = (width: number, interval: number, count = 30) => ({
    template_url:     `https://i.ytimg.com/sb/aqz-KE-bpKQ/storyboard3_L${width}/M$M.jpg?sqp=a&sigh=rs%24b`,
    thumbnail_width:  width,
    thumbnail_height: width / 2,
    thumbnail_count:  count,
    interval,
    columns: 5,
    rows:    5,
});

test('the largest timed set of preview pictures is used, through the image proxy', () => {
    expect(previewsOf({ storyboards: { boards: [board(48, 0), board(80, 5000), board(160, 5000)] } })).toEqual({
        sheet:    '/api/v1/img/ytimg/sb/aqz-KE-bpKQ/storyboard3_L160/M$M.jpg?sqp=a&sigh=rs%24b',
        width:    160,
        height:   80,
        count:    30,
        columns:  5,
        rows:     5,
        interval: 5,
    });
});

test('no preview pictures: none listed, only the overview, or from another host', () => {
    expect(previewsOf({})).toBeUndefined();
    expect(previewsOf({ storyboards: { boards: [board(48, 0)] } })).toBeUndefined();
    expect(previewsOf({ storyboards: { boards: [{ ...board(160, 5000), template_url: 'https://example.com/sb/x' }] } }))
        .toBeUndefined();
});

test('each picture is a cue with its place in its sheet, and the last lasts to the end', () => {
    const previews = previewsOf({ storyboards: { boards: [board(160, 5000, 27)] } })!;
    const vtt      = decodeURIComponent(previewsVtt(previews, 137, 'https://tube.test').split(',').slice(1).join(','));
    const cues     = vtt.trim().split('\n\n').slice(1);

    expect(cues).toHaveLength(27);
    expect(cues[6]).toStartWith('00:00:30.000 --> 00:00:35.000\nhttps://tube.test/api/v1/img/ytimg/sb/');
    expect(cues[6]).toEndWith('/M0.jpg?sqp=a&sigh=rs%24b#xywh=160,80,160,80');
    expect(cues[26]).toStartWith('00:02:10.000 --> 00:02:17.000\n');
    expect(cues[26]).toEndWith('/M1.jpg?sqp=a&sigh=rs%24b#xywh=160,0,160,80');
});
