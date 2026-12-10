// `utube --doctor`: check that this machine can run μTube, without starting the server.
// `utube --healthcheck`: ask a running server's /healthz (Docker HEALTHCHECK; no curl needed).
import fs                 from 'node:fs';
import path               from 'node:path';
import { Innertube, Log } from 'youtubei.js';
import type { Config }    from './config.ts';
import { openDatabase }   from './db/db.ts';

import { evaluate, installEvaluator, stopEvaluator } from './js/evaluator.ts';

import { ServiceBackend }       from './potoken/backends.ts';
import { selfTestMinterWorker } from './potoken/manager.ts';
import { ytFetch }              from './net.ts';
import { APP_NAME, VERSION }    from './version.ts';

/** One doctor check: resolves with what it found, rejects with what's wrong. */
type Check = () => Promise<string>;

/**
 * Runs the doctor's checks (data folder, database, workers, YouTube, the PO token service) and prints the results.
 *
 * @param {Config} config UTube's settings
 *
 * @return {Promise<number>} The exit code: 0 when every check passed
 */
export async function doctor(config: Config): Promise<number> {
    console.log(`${APP_NAME} ${VERSION} doctor (${process.platform}-${process.arch}, Bun ${Bun.version})\n`);

    const checks: Array<[string, Check]> = [
        [
            'data directory is writable',
            async () => {
                fs.mkdirSync(config.dataDir, { recursive: true });

                const probe = path.join(config.dataDir, `.doctor-${process.pid}`);

                fs.writeFileSync(probe, 'ok');
                fs.rmSync(probe);

                return config.dataDir;
            },
        ],
        [
            'database opens and is up to date',
            async () => {
                const db    = openDatabase(path.join(config.dataDir, 'utube.db'));
                const v     = (db.query('PRAGMA user_version').get() as { user_version: number }).user_version;
                const users = (db.query('SELECT count(*) AS n FROM users').get() as { n: number }).n;

                db.close();

                return `schema ${v}, ${users} account(s)`;
            },
        ],
        [
            "the player-script worker runs (YouTube's signature code)",
            async () => {
                installEvaluator();

                try {
                    const r = await evaluate('return [1, 2, 3].map((x) => x * 2).join("")');

                    if (r !== '246') {
                        throw new Error(`answered ${String(r)}`);
                    }

                    return 'yes';
                } finally {
                    stopEvaluator();
                }
            },
        ],
        ['the PO token worker loads (for SABR; offline check, nothing is sent)', () => selfTestMinterWorker()],
        [
            `YouTube is reachable${config.proxy ? ' (through the proxy)' : ''}`,
            async () => {
                const res = await ytFetch('https://www.youtube.com/generate_204', {
                    signal: AbortSignal.timeout(10_000),
                });

                if (res.status !== 204) {
                    throw new Error(`answered ${res.status}`);
                }

                return 'yes';
            },
        ],
        [
            'YouTube issues a visitor session',
            async () => {
                Log.setLevel(Log.Level.NONE);

                const yt = await Innertube.create({
                    retrieve_player:          false,
                    generate_session_locally: false,
                    fetch:                    ytFetch,
                });

                if (!yt.session.context.client.visitorData) {
                    throw new Error('no visitor data');
                }

                return 'yes';
            },
        ],
    ];

    if (config.potokenService) {
        checks.push([
            `the PO token browser service answers (${config.potokenService}; this opens no minter)`,
            async () => {
                const open = await new ServiceBackend(config.potokenService!, config.potokenServiceToken).list();

                const lengths = open.map((m) => m.integrityTokenLength).join(', ');
                const detail  = open.length ? ` (integrity token lengths ${lengths})` : '';

                return `yes, ${open.length} minter(s) open${detail}`;
            },
        ]);
    }

    // UTUBE_DOCTOR_OFFLINE=1: only the checks that need no network (the tests use it).
    const offline = process.env.UTUBE_DOCTOR_OFFLINE === '1';
    let failed    = 0;

    for (const [name, check] of checks) {
        if (offline && /YouTube/.test(name) && !/worker/.test(name)) {
            continue;
        }

        try {
            console.log(`  ok    ${name}: ${await check()}`);
        } catch (err) {
            failed++;
            console.log(`  FAIL  ${name}: ${err instanceof Error ? err.message : err}`);
        }
    }

    console.log(failed ? `\n${failed} check(s) failed.` : '\nAll good.');

    return failed ? 1 : 0;
}

/**
 * Asks the running server whether it's healthy (for Docker's HEALTHCHECK).
 *
 * @param {Config} config UTube's settings
 *
 * @return {Promise<number>} The exit code: 0 when healthy
 */
export async function healthcheck(config: Config): Promise<number> {
    const host = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;

    try {
        const res = await fetch(`http://${host.includes(':') ? `[${host}]` : host}:${config.port}/healthz`, {
            signal: AbortSignal.timeout(5000),
        });
        const body = (await res.json()) as { app?: string };

        return res.ok && body.app === APP_NAME ? 0 : 1;
    } catch {
        return 1;
    }
}
