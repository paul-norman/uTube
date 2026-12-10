// Compiles μTube into one self-contained binary. The release build (build.ts) and the binary test use this, so both
// get the same patches.
import type { BunPlugin } from 'bun';
import fs                 from 'node:fs';
import { VERSION }        from '../src/version.ts';

/** The entry points: the workers are separate so the compiled binary can start them (see src/workers.ts). */
export const ENTRYPOINTS = [
    'src/main.ts',
    'src/potoken/worker.ts',
    'src/js/eval-worker.ts',
    'src/desktop/tray-worker.ts',
];

/**
 * The Windows exe's details: no console window (desktop mode runs as a tray icon; see src/desktop/desktop.ts), the
 * cat for its icon (which the tray uses too), and what Explorer shows under Properties.
 */
const WINDOWS = {
    hideConsole: true,
    icon:        'web/icons/utube.ico',
    title:       'μTube',
    publisher:   'μTube',
    version:     VERSION,
    description: 'μTube: your self-hosted YouTube front end',
    copyright:   'Copyright (c) 2026 μTube contributors. MIT License.',
};

/** jsdom's XMLHttpRequest, which looks up a helper file for synchronous requests when it loads. */
const JSDOM_XHR = /jsdom[\\/]lib[\\/]jsdom[\\/]living[\\/]xhr[\\/]XMLHttpRequest-impl\.js$/;
const XHR_LINE  = 'const syncWorkerFile = require.resolve("./xhr-sync-worker.js");';

/**
 * Bun bakes jsdom's `require.resolve("./xhr-sync-worker.js")` into the binary as a path on the build machine, so the
 * PO token worker failed to load anywhere else. Nothing μTube runs in jsdom makes synchronous requests, so the
 * helper's path is dropped; such a request would fail instead of the whole worker.
 */
const jsdomXhr: BunPlugin = {
    name: 'jsdom-xhr-sync-worker',
    setup(build): void {
        build.onLoad({ filter: JSDOM_XHR }, (args) => {
            const text = fs.readFileSync(args.path, 'utf8');

            if (!text.includes(XHR_LINE)) {
                throw new Error(`jsdom changed: "${XHR_LINE}" is no longer in ${args.path}; review scripts/compile.ts`);
            }

            return { contents: text.replace(XHR_LINE, 'const syncWorkerFile = null;'), loader: 'js' };
        });
    },
};

/**
 * Compiles the binary for one platform.
 *
 * @param {string}  target        A Bun target without its `bun-` prefix, e.g. linux-arm64-musl or windows-x64
 * @param {string}  outfile       Where to write it (Windows targets need the `.exe`)
 * @param {boolean} [minify=true] Minifies the code
 *
 * @return {Promise<void>}
 *
 * @throws {Error} When the build fails
 */
export async function compile(target: string, outfile: string, minify: boolean = true): Promise<void> {
    const result = await Bun.build({
        entrypoints: ENTRYPOINTS,
        compile: {
            target: `bun-${target}` as Bun.Build.CompileTarget,
            outfile,
            ...(target.startsWith('windows-') ? { windows: WINDOWS } : {}),
        },
        minify,
        plugins: [jsdomXhr],
    });

    if (!result.success) {
        throw new AggregateError(result.logs, `the ${target} build failed`);
    }
}
