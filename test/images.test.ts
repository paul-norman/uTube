import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import fs             from 'node:fs';
import os             from 'node:os';
import path           from 'node:path';
import { ImageProxy } from '../src/youtube/images.ts';

test("clearing old images passes over what isn't its own, such as a NAS's own folders", () => {
    const dir    = fs.mkdtempSync(path.join(os.tmpdir(), 'utube-images-'));
    const images = new ImageProxy(dir);
    const old    = new Date(Date.now() - 30 * 86_400_000);

    for (const folder of ['ab/@eaDir', '@eaDir/ab']) {
        fs.mkdirSync(path.join(dir, folder), { recursive: true });
        fs.utimesSync(path.join(dir, folder), old, old);
    }

    for (const file of ['stray.txt', 'ab/old-image', 'ab/new-image']) {
        fs.writeFileSync(path.join(dir, file), 'x');
    }

    fs.utimesSync(path.join(dir, 'ab/old-image'), old, old);

    try {
        images.prune();
        expect(fs.readdirSync(path.join(dir, 'ab')).sort()).toEqual(['@eaDir', 'new-image']);
        expect(fs.existsSync(path.join(dir, 'stray.txt'))).toBe(true);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

describe('fetching', () => {
    const PATH      = '/vi/dQw4w9WgXcQ/mqdefault.jpg';
    const JPEG      = new Uint8Array([0xff, 0xd8, 1, 2]);
    const realFetch = globalThis.fetch;
    let dir: string;
    let images: ImageProxy;
    let asked: number;

    /**
     * Has YouTube answer with these in turn, then with the last one again.
     *
     * @param {Array<number | Error>} answers Statuses, or an error for a failed connection
     *
     * @return {void}
     */
    const answers = (...answers: Array<number | Error>): void => {
        asked            = 0;
        globalThis.fetch = (async () => {
            const a = answers[Math.min(asked++, answers.length - 1)]!;

            if (a instanceof Error) {
                throw a;
            }

            return new Response(a === 200 ? JPEG : null, { status: a });
        }) as unknown as typeof fetch;
    };

    beforeEach(() => {
        dir    = fs.mkdtempSync(path.join(os.tmpdir(), 'utube-images-'));
        images = new ImageProxy(dir);
    });

    afterEach(() => {
        globalThis.fetch = realFetch;
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test('a failed connection or a fault at YouTube is tried once more', async () => {
        for (const first of [new Error('reset'), 503]) {
            answers(first, 200);
            expect((await images.get('ytimg', `${PATH}?${asked}${String(first).length}`))?.bytes).toEqual(JPEG);
            expect(asked).toBe(2);
        }
    });

    test("one YouTube doesn't have, or refuses, is asked for once", async () => {
        answers(404);
        expect(await images.get('ytimg', PATH)).toBeNull();
        expect(asked).toBe(1);

        answers(403);
        expect(images.get('ytimg', PATH)).rejects.toThrow('403');
        expect(asked).toBe(1);
    });

    test("an older copy is shown when YouTube can't be reached", async () => {
        answers(200);
        await images.get('ytimg', PATH);

        const sub  = path.join(dir, fs.readdirSync(dir)[0]!);
        const file = path.join(sub, fs.readdirSync(sub)[0]!);
        const old  = new Date(Date.now() - 8 * 86_400_000);

        fs.utimesSync(file, old, old);
        images.prune();
        answers(new Error('offline'));
        expect((await images.get('ytimg', PATH))?.bytes).toEqual(JPEG);
        expect(asked).toBe(2);
    });

    test("one that can't be saved is still shown", async () => {
        fs.rmSync(dir, { recursive: true });
        fs.writeFileSync(dir, 'in the way');
        answers(200);
        expect((await images.get('ytimg', PATH))?.bytes).toEqual(JPEG);
    });
});
