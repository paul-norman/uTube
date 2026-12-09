// The compiled binary is not the same as running from source: its workers once couldn't start
// (wrong paths inside the binary), which broke SABR and YouTube's signature code only there.
import { expect, test } from 'bun:test';
import fs               from 'node:fs';
import os               from 'node:os';
import path             from 'node:path';
import { compile }      from '../scripts/compile.ts';

test('the compiled binary starts both workers, and needs nothing from the build machine', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'utube-bin-'));

    try {
        const windows = process.platform === 'win32';
        const out     = path.join(dir, windows ? 'utube.exe' : 'utube');
        await compile(`${windows ? 'windows' : process.platform}-${process.arch}`, out, false);

        // A path into this checkout baked into the binary works here but nowhere else (as jsdom's sync XHR helper
        // once did), so this machine's node_modules can't hide it from the run below. youtubei.js's default cache
        // folder is baked in too, but never used: μTube always gives it <data>/youtube-cache.
        const modules = path.join(process.cwd(), 'node_modules');
        const binary  = Buffer.from(await Bun.file(out).arrayBuffer()).toString('latin1');
        const baked   = new Set(binary.split(modules).slice(1).map((rest) => rest.match(/^[^"'`\s)]*/)![0]));
        baked.delete(`${path.sep}youtubei.js${path.sep}dist${path.sep}src${path.sep}platform`);
        expect([...baked]).toEqual([]);

        const run = Bun.spawnSync([out, '--doctor', '--data-dir', path.join(dir, 'data')], {
            cwd:    dir,
            env:    { ...process.env, UTUBE_DOCTOR_OFFLINE: '1' },
            stdout: 'pipe',
            stderr: 'pipe',
        });
        const text = run.stdout.toString();
        expect(text).toContain('ok    the player-script worker runs');
        expect(text).toContain('ok    the PO token worker loads');
        expect(run.exitCode).toBe(0);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}, 120_000);
