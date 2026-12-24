// Who is asking: a signed-in user (session cookie or device token), a guest, or nobody allowed.
import type { Context, MiddlewareHandler }    from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';

import { AccountError, AccountStore, WEB_SESSION_DAYS, type User } from '../accounts/store.ts';

/** The name of the cookie holding a browser's session token. */
export const SESSION_COOKIE = 'utube_session';

/**
 * Who is making a request: a signed-in account (by cookie or device token), a guest, or nobody allowed in (with why).
 */
export type Viewer =
    | { kind: 'user'; user: User; sessionId: number; via: 'cookie' | 'token' }
    | { kind: 'guest' }
    | { kind: 'none'; reason: string; code: string };

/** The Hono environment: the client's address from Bun, and the viewer worked out for each request. */
export interface AppEnv {
    /** Set by main.ts: the address from Bun's server.requestIP(), and how to lift its limit on quiet connections. */
    Bindings:  { ip?: string; keepOpen?: () => void };
    Variables: { viewer: Viewer; clientIp: string };
}

/** A Hono request context with μTube's environment. */
export type AppContext = Context<AppEnv>;

// ---- addresses -----------------------------------------------------------------------------

/**
 * The four numbers of a dotted IPv4 address.
 *
 * @param {string} ip The address
 *
 * @return {number[] | null} The numbers, or null if it isn't a valid IPv4 address
 */
function parseV4(ip: string): number[] | null {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);

    if (!m) {
        return null;
    }

    const parts = m.slice(1).map(Number);

    return parts.every((p) => p <= 255) ? parts : null;
}

/**
 * The four numbers of an IPv4 address, also written as an IPv4-mapped IPv6 one (`::ffff:a.b.c.d`).
 *
 * @param {string} ip The address
 *
 * @return {number[] | null} The numbers, or null if it isn't IPv4
 */
function v4of(ip: string): number[] | null {
    return parseV4(ip.replace(/^::ffff:/i, ''));
}

/**
 * Whether an address is this machine's own (127.0.0.0/8 or ::1).
 *
 * @param {string} ip The address
 *
 * @return {boolean}
 */
export function isLoopback(ip: string): boolean {
    const v4 = v4of(ip);

    return v4 ? v4[0] === 127 : ip === '::1';
}

/**
 * Loopback, private (RFC 1918 / ULA) or link-local.
 *
 * @param {string} ip The address
 *
 * @return {boolean}
 */
export function isLocalNetwork(ip: string): boolean {
    const v4 = v4of(ip);

    if (v4) {
        const [a, b] = v4 as [number, number];

        return (
            a === 127 ||
            a === 10 ||
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && b === 168) ||
            (a === 169 && b === 254)
        );
    }

    const v6 = ip.toLowerCase();

    return v6 === '::1' || /^f[cd][0-9a-f]{2}:/.test(v6) || /^fe[89ab][0-9a-f]:/.test(v6);
}

// ---- trusted reverse proxies ------------------------------------------------------------------

/** Addresses or IPv4 ranges ("172.17.0.0/16") whose X-Forwarded-* headers are believed. */
let trustedProxies: string[] = [];

/**
 * Sets the reverse proxies whose X-Forwarded-For and X-Forwarded-Proto headers are believed.
 *
 * @param {string[]} list Addresses and CIDR ranges
 *
 * @return {void}
 */
export function setTrustedProxies(list: string[]): void {
    trustedProxies = list;
}

/**
 * Whether an address is a given address or inside a CIDR range.
 *
 * @param {string} ip    The address
 * @param {string} range An address, or a range such as 192.168.1.0/24
 *
 * @return {boolean}
 */
function inRange(ip: string, range: string): boolean {
    const [base, bitsText] = range.split('/');

    if (bitsText === undefined) {
        return ip.replace(/^::ffff:/i, '').toLowerCase() === base!.toLowerCase();
    }

    const a    = v4of(ip);
    const b    = parseV4(base!);
    const bits = Number(bitsText);

    if (!a || !b || !(bits >= 0 && bits <= 32)) {
        return false;
    }

    const toInt = (p: number[]) => ((p[0]! << 24) | (p[1]! << 16) | (p[2]! << 8) | p[3]!) >>> 0;
    const mask  = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;

    return (toInt(a) & mask) === (toInt(b) & mask);
}

/**
 * Localhost always; plus whatever --trusted-proxies lists (e.g. Docker's bridge network).
 *
 * @param {string} ip The address
 *
 * @return {boolean}
 */
export function isTrustedProxy(ip: string): boolean {
    return !!ip && (isLoopback(ip) || trustedProxies.some((r) => inRange(ip, r)));
}

/**
 * The client's address. X-Forwarded-For is believed only from a trusted proxy (localhost unless configured); its last
 * entry is the one that proxy added.
 *
 * @param {Context<AppEnv>} c The request context
 *
 * @return {string}
 */
export function clientIp(c: Context<AppEnv>): string {
    const peer = c.env?.ip ?? '';

    if (isTrustedProxy(peer)) {
        const xff  = c.req.header('x-forwarded-for');
        const last = xff?.split(',').pop()?.trim();

        if (last) {
            return last;
        }
    }

    return peer;
}

/**
 * The first value of an X-Forwarded-* header, believed only when the request came through a trusted proxy.
 *
 * @param {AppContext} c    The request context
 * @param {string}     name The header's name
 *
 * @return {string | undefined}
 */
function forwarded(c: AppContext, name: string): string | undefined {
    const peer = c.env?.ip ?? '';

    return isTrustedProxy(peer) ? c.req.header(name)?.split(',')[0]?.trim() : undefined;
}

/**
 * Whether the browser reached μTube over HTTPS (directly or through a trusted proxy), which decides the cookie's Secure
 * flag.
 *
 * @param {AppContext} c The request context
 *
 * @return {boolean}
 */
export function isHttps(c: AppContext): boolean {
    return (forwarded(c, 'x-forwarded-proto') ?? new URL(c.req.url).protocol.replace(':', '')) === 'https';
}

// ---- middleware ------------------------------------------------------------------------------

/**
 * Middleware that works out who is making each request (session cookie, device token, guest or nobody) and records it,
 * with the client's address.
 *
 * @param {AccountStore} store The account store
 *
 * @return {MiddlewareHandler<AppEnv>}
 */
export function viewerMiddleware(store: AccountStore): MiddlewareHandler<AppEnv> {
    return async (c, next) => {
        const ip = clientIp(c);

        c.set('clientIp', ip);

        const bearer = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1];

        if (bearer) {
            const r = store.resolveToken(bearer);

            if (!r) {
                return c.json({ error: 'invalid or revoked token' }, 401);
            }

            c.set('viewer', { kind: 'user', user: r.user, sessionId: r.sessionId, via: 'token' });

            return next();
        }

        const cookie = getCookie(c, SESSION_COOKIE);

        if (cookie) {
            const r = store.resolveToken(cookie);

            // A device's session in a cookie is a TV's (see tv-routes.ts): its thumbnails are plain images, which can't
            // send a token.
            if (r) {
                c.set('viewer', { kind: 'user', user: r.user, sessionId: r.sessionId, via: 'cookie' });

                // The session was extended, so the cookie is too: otherwise the browser drops it 30 days after
                // signing in, however often μTube is used.
                if (r.renewed) {
                    setSessionCookie(c, cookie, r.kind === 'device' ? DEVICE_COOKIE_DAYS : WEB_SESSION_DAYS);
                }

                return next();
            }

            deleteCookie(c, SESSION_COOKIE, { path: '/' });
        }

        const inst = store.instance();

        if (!inst.guestsEnabled) {
            c.set('viewer', { kind: 'none', reason: 'sign in to use μTube', code: 'signIn' });
        } else if (inst.guestsLanOnly && !isLocalNetwork(ip)) {
            c.set('viewer', {
                kind:   'none',
                reason: 'guest access is only allowed from the local network; sign in',
                code:   'guestsLanOnly',
            });
        } else {
            c.set('viewer', { kind: 'guest' });
        }

        return next();
    };
}

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Cross-site request protection for cookie-authenticated (or not yet authenticated) requests. Bodies must be JSON (a
 * plain HTML form can't send that), and when the browser says where the request came from, it must be this site.
 * Device-token requests carry no ambient credentials.
 *
 * @return {MiddlewareHandler<AppEnv>}
 */
export function csrfMiddleware(): MiddlewareHandler<AppEnv> {
    return async (c, next) => {
        if (!UNSAFE.has(c.req.method) || /^Bearer\s/i.test(c.req.header('authorization') ?? '')) {
            return next();
        }

        const site = c.req.header('sec-fetch-site');

        if (site && site !== 'same-origin' && site !== 'none') {
            return c.json({ error: 'cross-site request refused' }, 403);
        }

        const origin = c.req.header('origin');

        if (origin && origin !== 'null') {
            // Bun builds the request's URL from its Host header.
            const host     = forwarded(c, 'x-forwarded-host') ?? new URL(c.req.url).host;
            let originHost = '';

            try {
                originHost = new URL(origin).host;
            } catch {}

            if (!host || originHost !== host) {
                return c.json({ error: 'cross-site request refused' }, 403);
            }
        }

        const type    = c.req.header('content-type') ?? '';
        const hasBody = c.req.raw.body !== null && c.req.header('content-length') !== '0';

        if (hasBody && !/^application\/json\b/i.test(type)) {
            return c.json({ error: 'request bodies must be application/json' }, 415);
        }

        return next();
    };
}

// ---- guards ----------------------------------------------------------------------------------

/**
 * Signed-in users and allowed guests.
 *
 * @param {AppContext} c The request context
 *
 * @return {Viewer & { kind: 'user' | 'guest' }}
 *
 * @throws {AccountError} 401 when nobody is allowed in
 */
export function requireViewer(c: AppContext): Viewer & { kind: 'user' | 'guest' } {
    const v = c.get('viewer');

    if (v.kind === 'none') {
        throw new AccountError(v.reason, 401, v.code);
    }

    return v;
}

/**
 * The signed-in account making the request.
 *
 * @param {AppContext} c The request context
 *
 * @return {Viewer & { kind: 'user' }}
 *
 * @throws {AccountError} 401 for guests and anyone not signed in
 */
export function requireUser(c: AppContext): Viewer & { kind: 'user' } {
    const v = c.get('viewer');

    if (v.kind !== 'user') {
        throw v.kind === 'guest'
            ? new AccountError('sign in to do this', 401, 'signIn')
            : new AccountError(v.reason, 401, v.code);
    }

    return v;
}

/**
 * The signed-in admin making the request.
 *
 * @param {AppContext} c The request context
 *
 * @return {Viewer & { kind: 'user' }}
 *
 * @throws {AccountError} 401 when not signed in, 403 for other accounts
 */
export function requireAdmin(c: AppContext): Viewer & { kind: 'user' } {
    const v = requireUser(c);

    if (v.user.role !== 'admin') {
        throw new AccountError('admins only', 403, 'adminsOnly');
    }

    return v;
}

/** How long a TV's cookie lasts (the most browsers allow), renewed as it's used: its session itself never expires. */
export const DEVICE_COOKIE_DAYS = 400;

/**
 * Sets the session cookie: HTTP-only, SameSite=Lax, Secure over HTTPS.
 *
 * @param {AppContext} c                       The request context
 * @param {string}     token                   The session token
 * @param {number}     [days=WEB_SESSION_DAYS] How long the browser keeps it
 *
 * @return {void}
 */
export function setSessionCookie(c: AppContext, token: string, days = WEB_SESSION_DAYS): void {
    setCookie(c, SESSION_COOKIE, token, {
        path:     '/',
        httpOnly: true,
        sameSite: 'Lax',
        secure:   isHttps(c),
        maxAge:   days * 86_400,
    });
}

// ---- login rate limiting -----------------------------------------------------------------------

/** Failed attempts per key (an address, or a username) in a sliding window. */
export class FailureLimiter {
    private failures = new Map<string, number[]>();

    /**
     * Creates the limiter.
     *
     * @param {number} [max=10]               How many failures are allowed in the window
     * @param {number} [windowMs=15 * 60_000] The window (ms)
     */
    constructor(
        private readonly max = 10,
        private readonly windowMs = 15 * 60_000,
    ) {}

    /**
     * Seconds until another attempt is allowed, or 0.
     *
     * @param {...string} keys The keys to check (e.g. the address and the username)
     *
     * @return {number}
     */
    retryAfter(...keys: string[]): number {
        const now = Date.now();
        let wait  = 0;

        for (const k of keys) {
            const list = this.recent(k, now);

            if (list.length >= this.max) {
                wait = Math.max(wait, Math.ceil((list[0]! + this.windowMs - now) / 1000));
            }
        }

        return wait;
    }

    /**
     * Records a failure against each key.
     *
     * @param {...string} keys The keys (e.g. the address and the username)
     *
     * @return {void}
     */
    fail(...keys: string[]): void {
        const now = Date.now();

        for (const k of keys) {
            this.failures.set(k, [...this.recent(k, now), now]);
        }
    }

    /**
     * Takes back each key's latest failure: an attempt counted before it was checked turned out right.
     *
     * @param {...string} keys The keys it was counted against
     *
     * @return {void}
     */
    takeBack(...keys: string[]): void {
        for (const k of keys) {
            const list = (this.failures.get(k) ?? []).slice(0, -1);

            if (list.length) {
                this.failures.set(k, list);
            } else {
                this.failures.delete(k);
            }
        }
    }

    /**
     * Forgets a key's failures (after a success).
     *
     * @param {string} key The key
     *
     * @return {void}
     */
    clear(key: string): void {
        this.failures.delete(key);
    }

    /**
     * A key's failures within the window, dropping older ones.
     *
     * @param {string} key The key
     * @param {number} now The current time (ms)
     *
     * @return {number[]}
     */
    private recent(key: string, now: number): number[] {
        const list = (this.failures.get(key) ?? []).filter((t) => now - t < this.windowMs);

        if (list.length) {
            this.failures.set(key, list);
        } else {
            this.failures.delete(key);
        }

        return list;
    }
}
