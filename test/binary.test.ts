// The compiled binary is not the same as running from source: its workers once couldn't start
// (wrong paths inside the binary), which broke SABR and YouTube's signature code only there.
import { afterAll, beforeAll, expect, test } from 'bun:test';

import fs          from 'node:fs';
import os          from 'node:os';
import path        from 'node:path';
import { compile } from '../scripts/compile.ts';

const windows = process.platform === 'win32';
let dir       = '';
let out       = '';

beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'utube-bin-'));
    out = path.join(dir, windows ? 'utube.exe' : 'utube');
    await compile(`${windows ? 'windows' : process.platform}-${process.arch}`, out, false);
}, 120_000);

afterAll(async () => {
    // Windows can hold on to the exe for a while after it exits (a virus scanner, say): a temporary folder left
    // behind does no harm, so this tries for a few seconds and then lets it be.
    for (let i = 0; i < 10; i++) {
        try {
            fs.rmSync(dir, { recursive: true, force: true });

            return;
        } catch {
            await Bun.sleep(500);
        }
    }
}, 30_000);

test('the compiled binary starts both workers, and needs nothing from the build machine', async () => {
    // A path into this checkout baked into the binary works here but nowhere else (as jsdom's sync XHR helper once
    // did), so this machine's node_modules can't hide it from the run below. youtubei.js's default cache folder is
    // baked in too, but never used: μTube always gives it <data>/youtube-cache.
    const modules = path.join(process.cwd(), 'node_modules');
    const binary  = Buffer.from(await Bun.file(out).arrayBuffer()).toString('latin1');
    const baked   = new Set(binary.split(modules).slice(1).map((rest) => rest.match(/^[^"'`\s)]*/)![0]));

    baked.delete(`${path.sep}youtubei.js${path.sep}dist${path.sep}src${path.sep}platform`);
    expect([...baked]).toEqual([]);

    // On Windows the exe has no console window (for desktop mode), but output to a pipe still arrives.
    // Not "data": beside the exe, that's desktop mode's portable folder, which the test below must not find.
    const run = Bun.spawnSync([out, '--doctor', '--data-dir', path.join(dir, 'doctor-data')], {
        cwd:    dir,
        env:    { ...process.env, UTUBE_DOCTOR_OFFLINE: '1' },
        stdout: 'pipe',
        stderr: 'pipe',
    });
    const text = run.stdout.toString();

    expect(text).toContain('ok    the player-script worker runs');
    expect(text).toContain('ok    the PO token worker loads');
    expect(run.exitCode).toBe(0);
}, 120_000);

test.skipIf(!windows)(
    'Windows desktop mode: started with no options it serves from Local AppData, and a second start hands over',
    async () => {
        const appData = path.join(dir, 'AppData', 'Local');
        const port    = 20000 + Math.floor(Math.random() * 20000);
        // As a double-click starts it: no options. The port comes from the environment, which can still override.
        const env     = { ...process.env, LOCALAPPDATA: appData, UTUBE_PORT: String(port) };
        const first   = Bun.spawn([out], { cwd: dir, env, stdout: 'ignore', stderr: 'ignore' });

        try {
            let answered = false;

            for (let i = 0; i < 60 && !answered; i++) {
                await Bun.sleep(500);
                answered = await fetch(`http://127.0.0.1:${port}/healthz`)
                    .then((r) => r.ok)
                    .catch(() => false);
            }

            expect(answered).toBe(true);

            const log = path.join(appData, 'uTube', 'logs', 'utube.log');

            // The file leaves out URLs, as it does whatever could say what was watched: /healthz proved the port.
            expect(fs.readFileSync(log, 'utf8')).toContain(' listening ');

            // A second start finds the first by its tray window, asks it to open the browser, and leaves at once.
            const second = Bun.spawn([out], { cwd: dir, env, stdout: 'ignore', stderr: 'ignore' });
            const code   = await Promise.race([second.exited, Bun.sleep(20_000).then(() => 'still running')]);

            expect(code).toBe(0);
            expect(fs.readFileSync(log, 'utf8').match(/ listening /g)?.length).toBe(1);
        } finally {
            first.kill();
            await first.exited;
        }
    },
    120_000,
);
