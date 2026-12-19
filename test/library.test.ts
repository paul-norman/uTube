import { describe, expect, setSystemTime, test } from 'bun:test';

import type { Database } from 'bun:sqlite';
import { AccountStore }  from '../src/accounts/store.ts';
import { openDatabase }  from '../src/db/db.ts';
import { HistoryStore }  from '../src/history/history.ts';

import { StreamError } from '../src/streams/types.ts';

import { LibraryStore, MAX_ITEMS, parseTakeoutPlaylist, TitleFiller } from '../src/library/library.ts';

/**
 * An in-memory database with two accounts and their playlists' store.
 *
 * @return {Promise<{ db: Database; lib: LibraryStore; a: number; b: number }>}
 */
async function setup(): Promise<{ db: Database; lib: LibraryStore; a: number; b: number }> {
    const db    = openDatabase(':memory:');
    const store = new AccountStore(db);
    const a     = await store.createFirstAdmin({ username: 'admin', password: 'admin password' });
    const b     = await store.createUser({ username: 'sam', password: 'sam password', role: 'member' });

    return { db, lib: new LibraryStore(db), a: a.id, b: b.id };
}

/**
 * The video IDs in a playlist, in order.
 *
 * @param {LibraryStore} lib  The store
 * @param {number}       user The account's ID
 * @param {number}       id   The playlist's ID
 *
 * @return {string[]}
 */
const order = (lib: LibraryStore, user: number, id: number): string[] =>
    lib.items(user, id).items.map((i) => i.videoId);

describe('saved videos', () => {
    test('Watch later is made once; playlists are per account', async () => {
        const { lib, a, b } = await setup();
        const wl            = lib.watchLater(a);

        expect(lib.watchLater(a)).toBe(wl);
        lib.add(a, wl, {
            videoId:     'ebeNeQFUMa0',
            title:       'Octopus',
            channelId:   'UCwmZiChSryoWQCZMIQezgTg',
            channelName: 'BBC Earth',
            duration:    235,
        });
        lib.add(a, wl, { videoId: 'ebeNeQFUMa0', title: 'again' }); // already there: unchanged
        expect(lib.items(a, wl).items).toMatchObject([
            { videoId: 'ebeNeQFUMa0', title: 'Octopus', channelName: 'BBC Earth', duration: 235 },
        ]);
        expect(() => lib.items(b, wl)).toThrow('no such playlist'); // someone else's
        expect(lib.list(b)).toEqual([]);
        expect(() => lib.rename(a, wl, 'x')).toThrow();
    });

    test('order: add to the end, move before another or to the end, remove', async () => {
        const { lib, a } = await setup();
        const p          = lib.create(a, ' Laser levels ').id;

        for (const v of ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc', 'ddddddddddd']) {
            lib.add(a, p, { videoId: v, title: v });
        }

        lib.move(a, p, 'ddddddddddd', 'aaaaaaaaaaa');
        expect(order(lib, a, p)).toEqual(['ddddddddddd', 'aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc']);
        lib.move(a, p, 'aaaaaaaaaaa');
        expect(order(lib, a, p)).toEqual(['ddddddddddd', 'bbbbbbbbbbb', 'ccccccccccc', 'aaaaaaaaaaa']);
        lib.move(a, p, 'ccccccccccc', 'bbbbbbbbbbb');
        expect(order(lib, a, p)).toEqual(['ddddddddddd', 'ccccccccccc', 'bbbbbbbbbbb', 'aaaaaaaaaaa']);

        // Many moves into the same gap stay in order (positions get renumbered when crowded).
        for (let i = 0; i < 80; i++) {
            lib.move(a, p, i % 2 ? 'aaaaaaaaaaa' : 'bbbbbbbbbbb', 'ccccccccccc');
        }

        expect(order(lib, a, p)).toHaveLength(4);
        expect(order(lib, a, p).at(-1)).toBe('ccccccccccc');
        lib.removeItem(a, p, 'ccccccccccc');
        expect(lib.containing(a, 'ccccccccccc')).toEqual([]);
        expect(lib.get(a, p)).toMatchObject({ name: 'Laser levels', count: 3 });
    });

    test('removing all of the videos, or only the finished ones', async () => {
        const { db, lib, a, b } = await setup();
        const history           = new HistoryStore(db);
        const p                 = lib.create(a, 'Films').id;
        const both              = { history: true, resume: true };

        for (const v of ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc']) {
            lib.add(a, p, { videoId: v, title: v });
        }

        history.record(a, 'aaaaaaaaaaa', { position: 9, duration: 10, finished: true }, both);
        history.record(a, 'bbbbbbbbbbb', { position: 2, duration: 10 }, both);
        history.record(b, 'ccccccccccc', { position: 9, duration: 10, finished: true }, both); // someone else
        expect(lib.finished(a, p)).toBe(1);
        expect(() => lib.removeItems(b, p, 'all')).toThrow('no such playlist');
        expect(lib.removeItems(a, p, 'finished')).toBe(1);
        expect(order(lib, a, p)).toEqual(['bbbbbbbbbbb', 'ccccccccccc']);
        expect(lib.removeItems(a, p, 'all')).toBe(2);
        expect(lib.get(a, p).count).toBe(0);
    });

    test('Google Takeout playlist CSVs, current and older layouts', () => {
        expect(
            parseTakeoutPlaylist(
                '\ufeffVideo ID,Playlist Video Creation Timestamp\n' +
                    'ebeNeQFUMa0,2024-01-02T03:04:05+00:00\n' +
                    'J6DHc9VoWig,2024-01-03T03:04:05+00:00\n' +
                    'ebeNeQFUMa0,x\n',
            ),
        ).toEqual(['ebeNeQFUMa0', 'J6DHc9VoWig']);
        expect(
            parseTakeoutPlaylist(
                'Playlist Id,Channel Id,Time Created\nWL,UCx,2020\n\nVideo Id,Time Added\nJ6DHc9VoWig ,2021\n',
            ),
        ).toEqual(['J6DHc9VoWig']);
    });

    test('imported videos get their titles filled in, or are marked unavailable', async () => {
        const { lib, a } = await setup();
        const p          = lib.create(a, 'Imported').id;

        expect(lib.addMany(p, [{ videoId: 'ebeNeQFUMa0' }, { videoId: 'deletedvid1' }, { videoId: 'not an id' }])).toBe(
            2,
        );

        const filler = new TitleFiller(lib, async (id) => {
            if (id === 'deletedvid1') {
                throw new StreamError('no longer on YouTube', 404, true, 'videoGone');
            }

            return { title: 'Octopus', channelId: 'UCwmZiChSryoWQCZMIQezgTg', channelName: 'BBC Earth', duration: 235 };
        });

        for (let i = 0; i < 6; i++) {
            await filler.tick();
            setSystemTime(Date.now() + 11 * 60_000); // past the wait before the second try
        }

        setSystemTime();

        expect(lib.items(a, p).items).toMatchObject([
            { videoId: 'ebeNeQFUMa0', title: 'Octopus', unavailable: false },
            { videoId: 'deletedvid1', title: '', unavailable: true },
        ]);
        expect(filler.pending()).toBe(0);
    });

    test('an outage leaves no video marked unavailable: they all get their titles once it ends', async () => {
        const { lib, a } = await setup();
        const p          = lib.create(a, 'Imported').id;
        let down         = true;
        let calls        = 0;

        lib.addMany(p, Array.from({ length: 10 }, (_, i) => ({ videoId: `video-no-${String(i).padStart(2, '0')}` })));

        const filler = new TitleFiller(lib, async (id) => {
            calls++;

            if (down) {
                throw new Error('fetch failed');
            }

            return { title: `Title of ${id}` };
        });
        // Ticks every 4 seconds, as the timer does.
        const run = async (minutes: number) => {
            for (let i = 0; i < minutes * 15; i++) {
                await filler.tick();
                setSystemTime(Date.now() + 4000);
            }
        };

        try {
            await run(30);
            expect(calls).toBeLessThan(12); // paused, rather than asked on and on
            down = false;
            await run(120);
        } finally {
            setSystemTime();
        }

        expect(lib.items(a, p).items.every((i) => i.title && !i.unavailable)).toBe(true);
    });

    test('a full playlist takes a video it already has, but no new one', async () => {
        const { lib, a } = await setup();
        const p          = lib.create(a, 'Full').id;
        const videos = Array.from({ length: MAX_ITEMS }, (_, i) => ({
            videoId: `v${String(i).padStart(10, '0')}`,
        }));

        expect(lib.addMany(p, videos)).toBe(MAX_ITEMS);
        expect(lib.addMany(p, videos)).toBe(0);
        expect(() => lib.addMany(p, [{ videoId: 'one-too-man' }])).toThrow('at most');
    });
});
