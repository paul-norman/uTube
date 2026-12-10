// The TV check (see web/tv/check.js): a page that finds out what a TV's browser can do, so the TV view can be built for
// it. No sign-in, as a TV that hasn't been set up opens it.
//   GET  /tv/check                     the page (plain HTML, CSS and ES5, served as they are: never through Bun's
//                                      bundler, which would write newer JavaScript than old TV browsers read)
//   POST /tv/check                     the page's results; the last few are kept in memory, never written anywhere
//   GET  /api/v1/admin/tv-checks       those results, newest first (admins)
import { Hono }                      from 'hono';
import { bodyLimit }                 from 'hono/body-limit';
import { logger }                    from '../log.ts';
import { requireAdmin, type AppEnv } from './auth.ts';
// Embedded as files (Bun gives their paths), not bundled. TypeScript takes .html for a page bundle: hence the cast.
import checkHtml                     from '../../web/tv/check.html' with { type: 'file' };
// @ts-expect-error: a plain style sheet
import checkCss                      from '../../web/tv/check.css' with { type: 'file' };
// @ts-expect-error: a plain ES5 script
import checkJs                       from '../../web/tv/check.js' with { type: 'file' };

const log = logger('tv');

/** The most results kept: one per page load, the newest replacing the oldest. */
const KEEP = 10;

/** One TV's results, as the page sent them. */
export interface TvCheck {
    /** The page load's own random ID: a load sends again after keys are pressed, replacing its earlier results. */
    id:         string;
    /** When they were last sent (ISO 8601). */
    receivedAt: string;
    results:    unknown;
    keys:       unknown[];
}

/**
 * A route handler serving one of the check page's embedded files, never cached (it changes with μTube).
 *
 * @param {string} file The embedded file's path
 * @param {string} type Its content type
 *
 * @return {() => Response}
 */
const embedded =
    (file: string, type: string): (() => Response) =>
        () =>
            new Response(Bun.file(file), {
                headers: { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-cache' },
            });

/**
 * The TV check's routes.
 *
 * @return {Hono<AppEnv>}
 */
export function createTvRoutes(): Hono<AppEnv> {
    const app               = new Hono<AppEnv>();
    const checks: TvCheck[] = [];

    app.get('/tv/check', embedded(checkHtml as unknown as string, 'text/html'));
    app.get('/tv/check.css', embedded(checkCss as string, 'text/css'));
    app.get('/tv/check.js', embedded(checkJs as string, 'text/javascript'));

    app.post(
        '/tv/check',
        bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: 'request body too large' }, 413) }),
        async (c) => {
            let body: Record<string, unknown>;

            try {
                body = (await c.req.json()) as Record<string, unknown>;
            } catch {
                return c.json({ error: 'expected a JSON object' }, 400);
            }

            const id = typeof body?.id === 'string' ? body.id.slice(0, 64) : '';

            if (!id || typeof body.results !== 'object' || body.results === null) {
                return c.json({ error: 'expected an id and results' }, 400);
            }

            const check: TvCheck = {
                id,
                receivedAt: new Date().toISOString(),
                results:    body.results,
                keys:       Array.isArray(body.keys) ? body.keys.slice(0, 200) : [],
            };
            const before = checks.findIndex((x) => x.id === id);

            if (before >= 0) {
                checks.splice(before, 1);
            } else {
                log.info('TV check received (admins: /api/v1/admin/tv-checks)');
            }

            checks.unshift(check);
            checks.length = Math.min(checks.length, KEEP);

            return c.body(null, 204);
        },
    );

    app.get('/api/v1/admin/tv-checks', (c) => {
        requireAdmin(c);

        return c.json({ checks });
    });

    return app;
}
