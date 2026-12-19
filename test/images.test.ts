import { expect, test } from 'bun:test';
import fs               from 'node:fs';
import os               from 'node:os';
import path             from 'node:path';
import { ImageProxy }   from '../src/youtube/images.ts';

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
