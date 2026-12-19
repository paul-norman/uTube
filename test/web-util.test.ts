import { expect, test }              from 'bun:test';
import { fromYouTubeUrl, linkParts } from '../web/app/util.ts';

test('a video ID typed in the search box opens the video; a word of the same length is searched for', () => {
    for (const id of ['dQw4w9WgXcQ', 'eRsGyueVLvQ', 'aqz-KE-bpKQ', 'GQu6jygFjB8', 'J6DHc9VoWig']) {
        expect(fromYouTubeUrl(id)).toBe(`/watch?v=${id}`);
    }

    for (const word of ['PlayStation', 'Switzerland', 'Battlefield', 'terminator2', 'photography', 'spider-man2']) {
        expect(fromYouTubeUrl(word)).toBeNull();
    }
});

test('links to videos open in μTube, whatever their ID looks like', () => {
    expect(fromYouTubeUrl('https://youtu.be/PlayStation?t=10')).toBe('/watch?v=PlayStation&t=10');
    expect(linkParts('see https://www.youtube.com/watch?v=dQw4w9WgXcQ now')[1]).toMatchObject({
        href: '/watch?v=dQw4w9WgXcQ',
    });
});
