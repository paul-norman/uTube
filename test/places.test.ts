import { expect, test } from 'bun:test';
import { placeAt }      from '../web/app/places.ts';

test('going back finds the place again; a link or a new search starts afresh', () => {
    const place = placeAt('/results?search_query=a', false, 'me');

    place.pages = [{ items: [] }, { items: [] }];
    place.y     = 1200;

    expect(placeAt('/results?search_query=a', true, 'me')).toBe(place);
    expect(placeAt('/results?search_query=b', true, 'me')).toMatchObject({ pages: [], y: 0 });
    expect(placeAt('/results?search_query=a', false, 'me')).toMatchObject({ pages: [], y: 0 });
});

test("a list isn't kept for another account or other settings", () => {
    placeAt('/results?search_query=c', false, 'me').y = 500;

    expect(placeAt('/results?search_query=c', true, 'someone else').y).toBe(0);
});

test('only the last ten are kept', () => {
    for (let i = 0; i <= 10; i++) {
        placeAt(`/results?search_query=${i}`, false, 'me').y = 100;
    }

    expect(placeAt('/results?search_query=1', true, 'me').y).toBe(100);
    expect(placeAt('/results?search_query=0', true, 'me').y).toBe(0);
});
