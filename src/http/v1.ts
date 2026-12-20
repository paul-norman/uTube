// /api/v1: instance, setup, sign-in, the viewer's own account and settings, and administration.
// See docs/api.md.
import { Hono }            from 'hono';
import { timingSafeEqual } from 'node:crypto';

import { AccountError, AccountStore, type Role, type Subject, type User } from '../accounts/store.ts';

import { viewerLocale }        from '../i18n/languages.ts';
import { logger }              from '../log.ts';
import { PRESETS, schemaJson } from '../settings/schema.ts';
import { openApiDocument }     from './openapi.ts';
import { APP_NAME, VERSION }   from '../version.ts';
import {
    FailureLimiter,
    isLocalNetwork,
    requireAdmin,
    requireUser,
    requireViewer,
    SESSION_COOKIE,
    setSessionCookie,
    type AppContext,
    type AppEnv,
} from './auth.ts';
import { deleteCookie } from 'hono/cookie';

const log = logger('accounts');

/** First-run setup: the code needed to create the first admin. */
export interface SetupState {
    /** Printed to the log at start-up while there are no accounts; needed to create the first admin. */
    code: string | null;
}

/**
 * The request's JSON body, which must be an object.
 *
 * @param {AppContext} c The request context
 *
 * @return {Promise<Record<string, unknown>>}
 *
 * @throws {AccountError} When it isn't a JSON object
 */
async function body(c: AppContext): Promise<Record<string, unknown>> {
    try {
        const v = await c.req.json();

        if (v && typeof v === 'object' && !Array.isArray(v)) {
            return v as Record<string, unknown>;
        }
    } catch {}

    throw new AccountError('expected a JSON object');
}

/**
 * A required string field.
 *
 * @param {unknown} v    The field's value
 * @param {string}  name The field's name, for the error
 *
 * @return {string}
 *
 * @throws {AccountError} When it's missing or not a string
 */
const str = (v: unknown, name: string): string => {
    if (typeof v !== 'string') {
        throw new AccountError(`${name} is required`);
    }

    return v;
};

/**
 * The `:id` route parameter as an ID.
 *
 * @param {AppContext} c The request context
 *
 * @return {number}
 *
 * @throws {AccountError} When it isn't a positive whole number
 */
const idParam = (c: AppContext): number => {
    const id = Number(c.req.param('id'));

    if (!Number.isSafeInteger(id) || id <= 0) {
        throw new AccountError('invalid id', 400);
    }

    return id;
};

/** What the API shows about an account: never its password hash. */
type PublicUser = Pick<User, 'id' | 'username' | 'displayName' | 'role' | 'disabled' | 'createdAt'>;

/**
 * An account as the API shows it.
 *
 * @param {User} u The account
 *
 * @return {PublicUser}
 */
const publicUser = (u: User): PublicUser => ({
    id:          u.id,
    username:    u.username,
    displayName: u.displayName,
    role:        u.role,
    disabled:    u.disabled,
    createdAt:   u.createdAt,
});

/**
 * Compares a setup code in constant time (case and spaces don't matter).
 *
 * @param {string} given    The code typed
 * @param {string} expected The real code
 *
 * @return {boolean}
 */
function sameCode(given: string, expected: string): boolean {
    const a = Buffer.from(given.trim().toUpperCase());
    const b = Buffer.from(expected);

    return a.length === b.length && timingSafeEqual(a, b);
}

/** Callbacks for things other parts of μTube need to know about. */
export interface V1Hooks {
    /** A user's effective settings may have changed (their own, a lock, a default, a role). */
    settingsChanged?: (userId: number) => void;
}

/**
 * The /api/v1 routes for setup, signing in and out, accounts, sessions, settings, locks, defaults and the instance.
 *
 * @param {AccountStore} store      The account store
 * @param {SetupState}   setup      First-run setup's state
 * @param {V1Hooks}      [hooks={}] Callbacks for settings changes
 *
 * @return {Hono<AppEnv>}
 */
export function createV1(store: AccountStore, setup: SetupState, hooks: V1Hooks = {}): Hono<AppEnv> {
    const api        = new Hono<AppEnv>();
    const changed    = (userId: number) => hooks.settingsChanged?.(userId);
    const changedAll = () => store.listUsers().forEach((u) => changed(u.id));
    const limiter    = new FailureLimiter();

    // ---- public ----------------------------------------------------------------------------------

    api.get('/instance', (c) => {
        const inst   = store.instance();
        const viewer = c.get('viewer');

        return c.json({
            app:           APP_NAME,
            version:       VERSION,
            setupRequired: store.userCount() === 0,
            guests: {
                enabled: inst.guestsEnabled,
                allowedHere:
                    viewer.kind === 'guest' ||
                    (inst.guestsEnabled && (!inst.guestsLanOnly || isLocalNetwork(c.get('clientIp')))),
            },
        });
    });

    api.get('/settings/schema', (c) => c.json(schemaJson()));
    api.get('/openapi.json', (c) => c.json(openApiDocument()));

    api.post('/setup', async (c) => {
        if (store.userCount() > 0 || !setup.code) {
            throw new AccountError('setup is already done', 409, 'setupDone');
        }

        const ip   = c.get('clientIp');
        const wait = limiter.retryAfter(`setup:${ip}`);

        if (wait) {
            return c.json({ error: 'too many attempts; try again later' }, 429, { 'retry-after': String(wait) });
        }

        const b = await body(c);

        if (!sameCode(str(b.setupCode, 'setupCode'), setup.code)) {
            limiter.fail(`setup:${ip}`);

            throw new AccountError('wrong setup code (it is in the server log)', 403, 'wrongSetupCode');
        }

        const user = await store.createFirstAdmin({
            username:    str(b.username, 'username'),
            password:    str(b.password, 'password'),
            displayName: b.displayName as string | undefined,
        });

        setup.code = null;
        log.info('first admin account created', { userId: user.id });

        const { token } = store.createSession(user.id, 'web');

        setSessionCookie(c, token);

        return c.json({ user: publicUser(user) }, 201);
    });

    api.post('/auth/login', async (c) => {
        const b        = await body(c);
        const username = str(b.username, 'username').trim().toLowerCase();
        const password = str(b.password, 'password');
        const ip       = c.get('clientIp');
        const keys     = [`ip:${ip}`, `user:${username.slice(0, 64)}`];
        const wait     = limiter.retryAfter(...keys);

        if (wait) {
            return c.json({ error: 'too many failed sign-ins; try again later' }, 429, { 'retry-after': String(wait) });
        }

        // Counted before the password is checked, which takes a while: many attempts at once would all pass otherwise.
        limiter.fail(...keys);

        const user = await store.verifyLogin(username, password);

        if (!user) {
            log.info('failed sign-in', { username: username.slice(0, 32) });

            throw new AccountError('wrong username or password', 401, 'wrongPassword');
        }

        limiter.takeBack(...keys);
        limiter.clear(keys[1]!);

        const { token } = store.createSession(user.id, 'web');

        setSessionCookie(c, token);

        return c.json({ user: publicUser(user) });
    });

    api.post('/auth/logout', (c) => {
        const v = c.get('viewer');

        if (v.kind === 'user' && v.via === 'cookie') {
            store.revokeSession(v.user.id, v.sessionId);
        }

        deleteCookie(c, SESSION_COOKIE, { path: '/' });

        return c.body(null, 204);
    });

    // ---- the viewer ------------------------------------------------------------------------------

    api.get('/me', (c) => {
        const v                = requireViewer(c);
        const subject: Subject = v.kind === 'user' ? { kind: 'user', userId: v.user.id } : { kind: 'guest' };

        const settings = store.effectiveSettings(subject);

        return c.json({
            kind: v.kind,
            user: v.kind === 'user' ? publicUser(v.user) : null,
            settings,
            welcome: v.kind === 'user' && store.needsWelcome(v.user.id) ? true : undefined,
            locale:  viewerLocale(settings.values, c.req.header('accept-language')),
        });
    });

    api.get('/me/settings', (c) => {
        const v = requireViewer(c);

        return c.json(
            store.effectiveSettings(v.kind === 'user' ? { kind: 'user', userId: v.user.id } : { kind: 'guest' }),
        );
    });

    api.patch('/me/settings', async (c) => {
        const v = c.get('viewer');

        if (v.kind === 'guest') {
            throw new AccountError(
                "guests' settings are kept in their browser; sign in to save settings",
                403,
                'signIn',
            );
        }

        const u      = requireUser(c);
        const result = store.updateOwnSettings(u.user.id, await body(c));

        changed(u.user.id);

        return c.json(result);
    });

    /** Start from a preset, when first signing in (which is then done) or later. */
    api.post('/me/preset', async (c) => {
        const v      = requireUser(c);
        const b      = await body(c);
        const preset = PRESETS.find((p) => p === b.preset);

        if (!preset) {
            throw new AccountError(`preset must be one of: ${PRESETS.join(', ')}`);
        }

        const result = store.applyPreset(v.user.id, preset, b.record === true);

        changed(v.user.id);

        return c.json(result);
    });

    api.post('/me/password', async (c) => {
        const v    = requireUser(c);
        const b    = await body(c);
        const wait = limiter.retryAfter(`pw:${v.user.id}`);

        if (wait) {
            return c.json({ error: 'too many attempts; try again later' }, 429, { 'retry-after': String(wait) });
        }

        const current = str(b.currentPassword, 'currentPassword');

        limiter.fail(`pw:${v.user.id}`); // before the check, as when signing in

        if (!(await store.checkPassword(v.user.id, current))) {
            throw new AccountError('the current password is wrong', 403, 'wrongCurrentPassword');
        }

        limiter.takeBack(`pw:${v.user.id}`);

        await store.setPassword(v.user.id, str(b.newPassword, 'newPassword'));
        store.revokeAllSessions(v.user.id, v.sessionId); // sign out everywhere else

        return c.body(null, 204);
    });

    api.get('/me/sessions', (c) => {
        const v = requireUser(c);

        return c.json(store.listSessions(v.user.id).map((s) => ({ ...s, current: s.id === v.sessionId })));
    });

    api.delete('/me/sessions/:id', (c) => {
        const v = requireUser(c);

        if (!store.revokeSession(v.user.id, idParam(c))) {
            throw new AccountError('no such session', 404);
        }

        return c.body(null, 204);
    });

    /** A token for a TV, phone or desktop app. Shown once; use it as "Authorization: Bearer <token>". */
    api.post('/me/devices', async (c) => {
        const v    = requireUser(c);
        const b    = await body(c);
        const name = str(b.name, 'name').trim();

        if (!name) {
            throw new AccountError('give the device a name', 400, 'deviceName');
        }

        const { token, session } = store.createSession(v.user.id, 'device', name);

        return c.json({ token, session }, 201);
    });

    // ---- administration ----------------------------------------------------------------------------

    api.get('/admin/users', (c) => {
        requireAdmin(c);

        return c.json(store.listUsers().map(publicUser));
    });

    api.post('/admin/users', async (c) => {
        requireAdmin(c);

        const b = await body(c);
        const user = await store.createUser({
            username:    str(b.username, 'username'),
            password:    str(b.password, 'password'),
            displayName: typeof b.displayName === 'string' ? b.displayName : undefined,
            role:        (b.role ?? 'member') as Role,
        });

        log.info('account created', { userId: user.id, role: user.role });

        return c.json(publicUser(user), 201);
    });

    api.patch('/admin/users/:id', async (c) => {
        requireAdmin(c);

        const b = await body(c);
        const user = store.updateUser(idParam(c), {
            displayName: typeof b.displayName === 'string' ? b.displayName : undefined,
            role:        b.role as Role | undefined,
            disabled:    typeof b.disabled === 'boolean' ? b.disabled : undefined,
        });

        changed(user.id);

        return c.json(publicUser(user));
    });

    api.delete('/admin/users/:id', (c) => {
        requireAdmin(c);
        store.deleteUser(idParam(c));

        return c.body(null, 204);
    });

    api.post('/admin/users/:id/password', async (c) => {
        requireAdmin(c);

        const id = idParam(c);

        if (!store.getUser(id)) {
            throw new AccountError('no such user', 404);
        }

        await store.setPassword(id, str((await body(c)).password, 'password'));
        store.revokeAllSessions(id);

        return c.body(null, 204);
    });

    api.get('/admin/users/:id/settings', (c) => {
        requireAdmin(c);

        const id = idParam(c);

        if (!store.getUser(id)) {
            throw new AccountError('no such user', 404);
        }

        return c.json(store.effectiveSettings({ kind: 'user', userId: id }));
    });

    api.get('/admin/users/:id/locks', (c) => {
        requireAdmin(c);

        return c.json(store.locks({ kind: 'user', userId: idParam(c) }));
    });

    api.patch('/admin/users/:id/locks', async (c) => {
        requireAdmin(c);

        const id    = idParam(c);
        const locks = store.updateLocks({ kind: 'user', userId: id }, await body(c));

        changed(id);

        return c.json(locks);
    });

    api.get('/admin/guest-locks', (c) => {
        requireAdmin(c);

        return c.json(store.locks({ kind: 'guest' }));
    });

    api.patch('/admin/guest-locks', async (c) => {
        requireAdmin(c);

        return c.json(store.updateLocks({ kind: 'guest' }, await body(c)));
    });

    api.get('/admin/defaults', (c) => {
        requireAdmin(c);

        return c.json(store.defaults());
    });

    api.patch('/admin/defaults', async (c) => {
        requireAdmin(c);
        store.updateDefaults(await body(c));
        changedAll();

        return c.json(store.defaults());
    });

    api.get('/admin/instance', (c) => {
        requireAdmin(c);

        return c.json(store.instance());
    });

    api.patch('/admin/instance', async (c) => {
        requireAdmin(c);

        return c.json(store.updateInstance(await body(c)));
    });

    return api;
}
