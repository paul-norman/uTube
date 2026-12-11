// The TV view (web/tv/), for TV browsers too old for the web app (webOS 3.5 is Chromium 38), and what it needs. Its
// pages are plain HTML, CSS and ES5, served as they are: never through Bun's bundler, which would write newer
// JavaScript than old TV browsers read.
//   GET  /tv, /tv/*.js, /tv/tv.css     the TV view
//   GET  /tv/check                     a page that finds out what a TV's browser can do (no sign-in)
//   POST /tv/check                     that page's results; the last few are kept in memory, never written anywhere
//   GET  /api/v1/admin/tv-checks       those results, newest first (admins)
//
// Signing a TV in (no typing on the TV): it lists the accounts, only on the local network, and asks to be one; that
// account or an admin allows or denies it in the web app, and the TV then gets a device session as a cookie.
//   GET    /api/v1/tv/accounts         the accounts to choose from, whether guests may watch, and the TV's language
//                                      (local network only)
//   POST   /api/v1/tv/link             {userId, name} → {secret, code, expiresAt}: ask to be an account
//   GET    /api/v1/tv/link/:secret     {status}: pending, denied or expired; allowed signs the TV in (once)
//   DELETE /api/v1/tv/link/:secret     withdraw the request
//   GET    /api/v1/tv/requests         the requests the viewer may answer: their own, or all for admins
//   POST   /api/v1/tv/requests/:id     {allow, name?}: answer one
import { Hono }                                   from 'hono';
import { bodyLimit }                              from 'hono/body-limit';
import { AccountError, type AccountStore }        from '../accounts/store.ts';
import { LINK_TTL_MS, type TvLink, type TvLinks } from '../accounts/tv-links.ts';
import { viewerLocale }                           from '../i18n/languages.ts';
import { logger }                                 from '../log.ts';

import {
    DEVICE_COOKIE_DAYS,
    isLocalNetwork,
    requireAdmin,
    requireUser,
    setSessionCookie,
    type AppContext,
    type AppEnv,
} from './auth.ts';

// Embedded as files (Bun gives their paths), not bundled. TypeScript takes .html for a page bundle: hence the casts.
import checkHtml from '../../web/tv/check.html' with { type: 'file' };
import tvHtml    from '../../web/tv/index.html' with { type: 'file' };
// @ts-expect-error: a plain style sheet
import checkCss  from '../../web/tv/check.css' with { type: 'file' };
// @ts-expect-error: a plain ES5 script
import checkJs   from '../../web/tv/check.js' with { type: 'file' };
// @ts-expect-error: a plain style sheet
import tvCss     from '../../web/tv/tv.css' with { type: 'file' };
// @ts-expect-error: a plain ES5 script
import playerJs  from '../../web/tv/player.js' with { type: 'file' };
// @ts-expect-error: a plain ES5 script
import tvJs      from '../../web/tv/tv.js' with { type: 'file' };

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
 * Refuses a request from outside the local network: the account list and sign-in requests are for TVs at home.
 *
 * @param {AppContext} c The request context
 *
 * @return {void}
 *
 * @throws {AccountError} 403 from elsewhere
 */
function requireLocal(c: AppContext): void {
    if (!isLocalNetwork(c.get('clientIp'))) {
        throw new AccountError('a TV can only be set up on the local network', 403, 'tvNotLocal');
    }
}

/**
 * A request as the web app shows it, beside Allow and Deny.
 *
 * @param {TvLink}       link  The request
 * @param {AccountStore} store The account store, for the account's name
 *
 * @return {object}
 */
function shownRequest(link: TvLink, store: AccountStore): object {
    const user = store.getUser(link.userId);

    return {
        id:        link.id,
        code:      link.code,
        name:      link.name,
        user:      { id: link.userId, displayName: user?.displayName || user?.username || '' },
        createdAt: link.createdAt,
        expiresAt: link.createdAt + LINK_TTL_MS,
    };
}

/**
 * The TV view's routes: its pages, the TV check, and signing a TV in.
 *
 * @param {AccountStore} store The accounts
 * @param {TvLinks}      links The TVs waiting to be allowed
 *
 * @return {Hono<AppEnv>}
 */
export function createTvRoutes(store: AccountStore, links: TvLinks): Hono<AppEnv> {
    const app               = new Hono<AppEnv>();
    const checks: TvCheck[] = [];

    app.get('/tv', embedded(tvHtml as unknown as string, 'text/html'));
    app.get('/tv/tv.css', embedded(tvCss as string, 'text/css'));
    app.get('/tv/tv.js', embedded(tvJs as string, 'text/javascript'));
    app.get('/tv/player.js', embedded(playerJs as string, 'text/javascript'));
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

    // ---- signing a TV in ---------------------------------------------------------------------

    app.get('/api/v1/tv/accounts', (c) => {
        requireLocal(c);

        const accounts = store
            .listUsers()
            .filter((u) => !u.disabled)
            .map((u) => ({ id: u.id, displayName: u.displayName || u.username }));

        // The language for the TV's screens before anyone is signed in: its browser's.
        const locale = viewerLocale({}, c.req.header('accept-language'));

        return c.json({ accounts, guests: store.instance().guestsEnabled, locale });
    });

    app.post('/api/v1/tv/link', async (c) => {
        requireLocal(c);

        const body   = (await c.req.json().catch(() => ({}))) as { userId?: unknown; name?: unknown };
        const userId = Number(body.userId);
        const user   = Number.isInteger(userId) ? store.getUser(userId) : null;

        if (!user || user.disabled) {
            throw new AccountError('no such account', 404, 'noAccount');
        }

        const made = links.request(user.id, typeof body.name === 'string' ? body.name : '', c.get('clientIp'));

        if (!made) {
            throw new AccountError('too many TVs are waiting already; try again in a few minutes', 429, 'tvTooMany');
        }

        log.info('a TV asks to be signed in', { userId: user.id, code: made.link.code });

        return c.json(
            { secret: made.secret, code: made.link.code, expiresAt: made.link.createdAt + LINK_TTL_MS },
            201,
        );
    });

    app.get('/api/v1/tv/link/:secret', (c) => {
        const link = links.collect(c.req.param('secret'));

        if (!link) {
            return c.json({ status: 'expired' });
        }

        const user = store.getUser(link.userId);

        if (link.status !== 'allowed' || !user || user.disabled) {
            return c.json({ status: link.status === 'allowed' ? 'denied' : link.status, code: link.code });
        }

        const { token } = store.createSession(user.id, 'device', link.name);

        setSessionCookie(c, token, DEVICE_COOKIE_DAYS);
        log.info('a TV was signed in', { userId: user.id, code: link.code });

        return c.json({ status: 'allowed', user: { id: user.id, displayName: user.displayName || user.username } });
    });

    app.delete('/api/v1/tv/link/:secret', (c) => {
        links.cancel(c.req.param('secret'));

        return c.body(null, 204);
    });

    app.get('/api/v1/tv/requests', (c) => {
        const v = requireUser(c);

        return c.json({
            requests: links
                .pending()
                .filter((l) => v.user.role === 'admin' || l.userId === v.user.id)
                .map((l) => shownRequest(l, store)),
        });
    });

    app.post('/api/v1/tv/requests/:id', async (c) => {
        const v    = requireUser(c);
        const link = links.find(c.req.param('id'));

        if (!link) {
            throw new AccountError('that TV stopped waiting', 404, 'tvRequestGone');
        }

        if (v.user.role !== 'admin' && link.userId !== v.user.id) {
            throw new AccountError('only that account or an admin can answer', 403, 'adminsOnly');
        }

        const body = (await c.req.json().catch(() => ({}))) as { allow?: unknown; name?: unknown };

        if (typeof body.allow !== 'boolean') {
            throw new AccountError('allow must be true or false');
        }

        links.answer(link.id, body.allow, typeof body.name === 'string' ? body.name : undefined);

        return c.body(null, 204);
    });

    return app;
}
