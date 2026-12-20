// Accounts, sessions, device tokens, settings and instance configuration, on top of SQLite.
import type { Database }    from 'bun:sqlite';
import type { ErrorParams } from '../streams/types.ts';

import {
    builtInDefaults,
    SETTINGS,
    SETTINGS_BY_KEY,
    validateSetting,
    YOUTUBE_PRESET,
    type Preset,
    type SettingValue,
} from '../settings/schema.ts';

/** What an account may do: admins manage the instance, members use it, children get the safer content settings. */
export type Role = 'admin' | 'member' | 'child';

/** Every role, for validating input. */
export const ROLES: readonly Role[] = ['admin', 'member', 'child'];

/** An account, as the rest of μTube sees it (never with its password hash). */
export interface User {
    id:          number;
    username:    string;
    displayName: string;
    role:        Role;
    disabled:    boolean;
    createdAt:   number;
}

/** A signed-in browser (`web`, expiring) or a named device token (`device`, never expiring). */
export interface SessionInfo {
    id:         number;
    kind:       'web' | 'device';
    name:       string;
    createdAt:  number;
    lastUsedAt: number;
    expiresAt:  number | null;
}

/** Instance-wide switches the admin controls. */
export interface InstanceConfig {
    /** People without an account can search and watch, with the admin's defaults. */
    guestsEnabled: boolean;
    /** ...but only from the local network (private addresses). */
    guestsLanOnly: boolean;
}

const INSTANCE_DEFAULTS: InstanceConfig = { guestsEnabled: true, guestsLanOnly: true };

/** A session or device token that was found, and whose it is. */
export interface ResolvedToken {
    user:      User;
    sessionId: number;
    kind:      'web' | 'device';
    /** The session's last use (and a web session's expiry) was just moved on. */
    renewed:   boolean;
}

/** Locks every new child account starts with (the admin can change them). */
export const CHILD_LOCKS: Readonly<Record<string, SettingValue>> = {
    'filter.content':    'kids',
    'show.comments':     'hidden',
    'show.shorts':       false,
    'show.live':         false,
    'playback.download': false,
};

/** How long a browser stays signed in without being used. */
export const WEB_SESSION_DAYS = 30;

const DAY            = 86_400_000;
/** last_used_at is only written when it is this stale, to spare the disk. */
const TOUCH_INTERVAL = 10 * 60_000;

/**
 * An account problem to show to the user, with the HTTP status that fits it. A `code` names the message for the web
 * app's translations (error.<code>); without one, the English message is shown.
 */
export class AccountError extends Error {
    /**
     * Creates the error.
     *
     * @param {string}                            message      What went wrong, worded for the user (in English)
     * @param {400 | 401 | 403 | 404 | 409 | 429} [status=400] The HTTP status to answer with
     * @param {string}                            [code]       The message's name, for translations
     * @param {ErrorParams}                       [params]     Values the translated message needs
     */
    constructor(
        message: string,
        readonly status: 400 | 401 | 403 | 404 | 409 | 429 = 400,
        readonly code?: string,
        readonly params?: ErrorParams,
    ) {
        super(message);
    }
}

/** Who settings and locks apply to: the guest profile or one account. */
export type Subject = { kind: 'guest' } | { kind: 'user'; userId: number };

/**
 * The key a subject's locks are stored under.
 *
 * @param {Subject} s The guest profile or an account
 *
 * @return {string}
 */
const subjectKey = (s: Subject): string => (s.kind === 'guest' ? 'guest' : `user:${s.userId}`);

/** The settings that apply to a viewer, which of them they can't change, and where each came from. */
export interface EffectiveSettings {
    values:  Record<string, SettingValue>;
    /** Keys the viewer can't change: locked by the admin, admin-only, or (for guests) account-only. */
    locked:  string[];
    /** Where each value came from. */
    sources: Record<string, 'builtin' | 'default' | 'user' | 'locked'>;
}

const USERNAME     = /^[a-z0-9][a-z0-9_.-]{0,31}$/i;
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 1024;

/** A row of the `users` table. */
interface UserRow {
    id:           number;
    username:     string;
    display_name: string;
    role:         Role;
    disabled:     number;
    created_at:   number;
}

/**
 * Turns a `users` row into a User.
 *
 * @param {UserRow} r The row
 *
 * @return {User}
 */
const toUser = (r: UserRow): User => ({
    id:          r.id,
    username:    r.username,
    displayName: r.display_name,
    role:        r.role,
    disabled:    !!r.disabled,
    createdAt:   r.created_at,
});

/**
 * The SHA-256 hash of a string (how session tokens are stored).
 *
 * @param {string} text The text to hash
 *
 * @return {Uint8Array}
 */
function sha256(text: string): Uint8Array {
    return new Bun.CryptoHasher('sha256').update(text).digest() as Uint8Array;
}

/**
 * A new random session token: 32 bytes, base64url-encoded.
 *
 * @return {string}
 */
function newToken(): string {
    return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
}

/** Accounts, sessions, device tokens, instance settings, admin defaults and setting locks, all kept in SQLite. */
export class AccountStore {
    /** Hash of a random password, so unknown usernames take as long as wrong passwords. */
    private dummyHash?: Promise<string>;

    /**
     * Creates the store.
     *
     * @param {Database} db The open, migrated database
     */
    constructor(private readonly db: Database) {
        this.dropRedundantSettings();
    }

    // ---- users ---------------------------------------------------------------------------

    /**
     * How many accounts exist (none means first-run setup is still open).
     *
     * @return {number}
     */
    userCount(): number {
        return (this.db.query('SELECT count(*) AS n FROM users').get() as { n: number }).n;
    }

    /**
     * Every account, oldest first.
     *
     * @return {User[]}
     */
    listUsers(): User[] {
        return (this.db.query('SELECT * FROM users ORDER BY id').all() as UserRow[]).map(toUser);
    }

    /**
     * Finds an account by its ID.
     *
     * @param {number} id The account's ID
     *
     * @return {User | null} The account, or null if there is none
     */
    getUser(id: number): User | null {
        const r = this.db.query('SELECT * FROM users WHERE id = ?').get(id) as UserRow | null;

        return r ? toUser(r) : null;
    }

    /**
     * Creates an account, checking the username, password, display name and role.
     *
     * @param {{ username: string; password: string; displayName?: string; role: Role }} input The new account's details
     *
     * @return {Promise<User>}
     *
     * @throws {AccountError} When a detail is invalid or the username is taken
     */
    async createUser(input: { username: string; password: string; displayName?: string; role: Role }): Promise<User> {
        const username = input.username.trim();

        if (!USERNAME.test(username)) {
            throw new AccountError(
                'usernames are 1-32 letters, digits, dots, dashes or underscores, starting with a letter or digit',
                400,
                'badUsername',
            );
        }

        checkPassword(input.password);

        if (!ROLES.includes(input.role)) {
            throw new AccountError('role must be admin, member or child');
        }

        const displayName = (input.displayName ?? username).trim().slice(0, 64) || username;
        const hash        = await Bun.password.hash(input.password, { algorithm: 'argon2id' });
        const now         = Date.now();

        try {
            const r = this.db
                .query(
                    `INSERT INTO users (username, display_name, password_hash, role, created_at, updated_at, welcome)
                        VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
                )
                // Children aren't asked how μTube should start out: the admin sets theirs up.
                .get(username, displayName, hash, input.role, now, now, input.role === 'child' ? 0 : 1) as UserRow;

            if (input.role === 'child') {
                for (const [k, v] of Object.entries(CHILD_LOCKS)) {
                    this.setLock({ kind: 'user', userId: r.id }, k, v);
                }
            }

            return toUser(r);
        } catch (e) {
            if (String(e).includes('UNIQUE')) {
                throw new AccountError('that username is taken', 409, 'usernameTaken');
            }

            throw e;
        }
    }

    /**
     * The very first account: only while there are no users at all.
     *
     * @param {{ username: string; password: string; displayName?: string }} input The admin's username, password and
     *                                                                             (optional) display name
     *
     * @return {Promise<User>}
     *
     * @throws {AccountError} When setup has already been done
     */
    async createFirstAdmin(input: { username: string; password: string; displayName?: string }): Promise<User> {
        if (this.userCount() > 0) {
            throw new AccountError('setup is already done', 409, 'setupDone');
        }

        const user  = await this.createUser({ ...input, role: 'admin' });
        // Two simultaneous setup requests: both may have passed the check above. Keep the first.
        const first = this.db.query('SELECT min(id) AS id FROM users').get() as { id: number };

        if (first.id !== user.id) {
            this.db.run('DELETE FROM users WHERE id = ?', [user.id]);

            throw new AccountError('setup is already done', 409, 'setupDone');
        }

        return user;
    }

    /**
     * Changes an account's display name, role or disabled state, never leaving the instance without an active admin.
     *
     * @param {number}                                                    id    The account's ID
     * @param {{ displayName?: string; role?: Role; disabled?: boolean }} patch The fields to change
     *
     * @return {User} The updated account
     *
     * @throws {AccountError} When there is no such account, or the change would remove the last active admin
     */
    updateUser(id: number, patch: { displayName?: string; role?: Role; disabled?: boolean }): User {
        const user = this.getUser(id);

        if (!user) {
            throw new AccountError('no such user', 404);
        }

        const losesAdmin = user.role === 'admin' && ((patch.role && patch.role !== 'admin') || patch.disabled === true);

        if (losesAdmin && this.activeAdminCount() <= 1) {
            throw new AccountError('there must always be at least one active admin', 409, 'lastAdmin');
        }

        if (patch.role && !ROLES.includes(patch.role)) {
            throw new AccountError('role must be admin, member or child');
        }

        const displayName = patch.displayName?.trim().slice(0, 64);

        this.db.run(
            `UPDATE users
                SET display_name = coalesce(?, display_name), role = coalesce(?, role),
                    disabled = coalesce(?, disabled), updated_at = ?
                WHERE id = ?`,
            [
                displayName || null,
                patch.role ?? null,
                patch.disabled === undefined ? null : Number(patch.disabled),
                Date.now(),
                id,
            ],
        );

        if (patch.role === 'child' && user.role !== 'child') {
            for (const [k, v] of Object.entries(CHILD_LOCKS)) {
                this.setLock({ kind: 'user', userId: id }, k, v);
            }
        }

        if (patch.disabled) {
            this.revokeAllSessions(id);
        }

        return this.getUser(id)!;
    }

    /**
     * Deletes an account and everything that belongs to it, unless it's the last active admin.
     *
     * @param {number} id The account's ID
     *
     * @return {void}
     *
     * @throws {AccountError} When there is no such account, or it's the last active admin
     */
    deleteUser(id: number): void {
        const user = this.getUser(id);

        if (!user) {
            throw new AccountError('no such user', 404);
        }

        if (user.role === 'admin' && !user.disabled && this.activeAdminCount() <= 1) {
            throw new AccountError('there must always be at least one active admin', 409, 'lastAdmin');
        }

        this.db.run('DELETE FROM users WHERE id = ?', [id]);
    }

    /**
     * How many admin accounts aren't disabled.
     *
     * @return {number}
     */
    private activeAdminCount(): number {
        return (
            this.db.query("SELECT count(*) AS n FROM users WHERE role = 'admin' AND disabled = 0").get() as {
                n: number;
            }
        ).n;
    }

    /**
     * Sets an account's password (hashed with Argon2id).
     *
     * @param {number} id       The account's ID
     * @param {string} password The new password
     *
     * @return {Promise<void>}
     *
     * @throws {AccountError} When the password is too short or too long
     */
    async setPassword(id: number, password: string): Promise<void> {
        checkPassword(password);

        const hash = await Bun.password.hash(password, { algorithm: 'argon2id' });

        this.db.run('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', [hash, Date.now(), id]);
    }

    /**
     * The user, if the password is right and the account is enabled; null otherwise.
     *
     * @param {string} username The username as typed
     * @param {string} password The password as typed
     *
     * @return {Promise<User | null>}
     */
    async verifyLogin(username: string, password: string): Promise<User | null> {
        const r = this.db.query('SELECT * FROM users WHERE username = ?').get(username.trim()) as
            (UserRow & { password_hash: string }) | null;

        if (!r) {
            this.dummyHash ??= Bun.password.hash(newToken(), { algorithm: 'argon2id' });
            await Bun.password.verify(password, await this.dummyHash).catch(() => false);

            return null;
        }

        const ok = await Bun.password.verify(password.slice(0, MAX_PASSWORD), r.password_hash).catch(() => false);

        return ok && !r.disabled ? toUser(r) : null;
    }

    /**
     * Whether a password is an account's current one (for changes that need it re-entered).
     *
     * @param {number} id       The account's ID
     * @param {string} password The password to check
     *
     * @return {Promise<boolean>}
     */
    async checkPassword(id: number, password: string): Promise<boolean> {
        const r = this.db.query('SELECT password_hash FROM users WHERE id = ?').get(id) as {
            password_hash: string;
        } | null;

        return !!r && (await Bun.password.verify(password.slice(0, MAX_PASSWORD), r.password_hash).catch(() => false));
    }

    // ---- sessions and device tokens --------------------------------------------------------

    /**
     * Returns the secret token; only its hash is stored.
     *
     * @param {number}           userId    The account signing in
     * @param {'web' | 'device'} kind      A browser session (expires) or a device token (doesn't)
     * @param {string}           [name=''] A device token's name, so it can be recognised later
     *
     * @return {{ token: string; session: SessionInfo }}
     */
    createSession(userId: number, kind: 'web' | 'device', name = ''): { token: string; session: SessionInfo } {
        const token   = newToken();
        const now     = Date.now();
        const expires = kind === 'web' ? now + WEB_SESSION_DAYS * DAY : null;
        const r = this.db
            .query(
                `INSERT INTO sessions (token_hash, user_id, kind, name, created_at, last_used_at, expires_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
            )
            .get(sha256(token), userId, kind, name.trim().slice(0, 64), now, now, expires) as { id: number };

        return { token, session: { id: r.id, kind, name, createdAt: now, lastUsedAt: now, expiresAt: expires } };
    }

    /**
     * Look a token up. Web sessions slide: each use (at most every 10 min) extends them, and `renewed` says so, so the
     * browser's cookie can be extended to match.
     *
     * @param {string} token The token from the cookie or Authorization header
     *
     * @return {ResolvedToken | null}
     */
    resolveToken(token: string): ResolvedToken | null {
        if (!token || token.length > 100) {
            return null;
        }

        const r = this.db
            .query(
                `SELECT s.id AS sid, s.kind, s.last_used_at, s.expires_at, u.*
         FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
            )
            .get(sha256(token)) as
            (UserRow & { sid: number; kind: 'web' | 'device'; last_used_at: number; expires_at: number | null }) | null;

        if (!r || r.disabled) {
            return null;
        }

        const now = Date.now();

        if (r.expires_at !== null && r.expires_at < now) {
            this.db.run('DELETE FROM sessions WHERE id = ?', [r.sid]);

            return null;
        }

        const renewed = now - r.last_used_at > TOUCH_INTERVAL;

        if (renewed) {
            const expires = r.kind === 'web' ? now + WEB_SESSION_DAYS * DAY : null;

            this.db.run('UPDATE sessions SET last_used_at = ?, expires_at = ? WHERE id = ?', [now, expires, r.sid]);
        }

        return { user: toUser(r), sessionId: r.sid, kind: r.kind, renewed };
    }

    /**
     * An account's browser sessions and device tokens, most recently used first.
     *
     * @param {number} userId The account's ID
     *
     * @return {SessionInfo[]}
     */
    listSessions(userId: number): SessionInfo[] {
        return (
            this.db
                .query(
                    `SELECT id, kind, name, created_at, last_used_at, expires_at FROM sessions WHERE user_id = ?
                        ORDER BY last_used_at DESC`,
                )
                .all(userId) as Array<{
                id:           number;
                kind:         'web' | 'device';
                name:         string;
                created_at:   number;
                last_used_at: number;
                expires_at:   number | null;
            }>
        ).map((r) => ({
            id:         r.id,
            kind:       r.kind,
            name:       r.name,
            createdAt:  r.created_at,
            lastUsedAt: r.last_used_at,
            expiresAt:  r.expires_at,
        }));
    }

    /**
     * Ends one of an account's sessions or device tokens.
     *
     * @param {number} userId    The account's ID
     * @param {number} sessionId The session's ID
     *
     * @return {boolean} Whether there was such a session
     */
    revokeSession(userId: number, sessionId: number): boolean {
        return this.db.run('DELETE FROM sessions WHERE id = ? AND user_id = ?', [sessionId, userId]).changes > 0;
    }

    /**
     * Ends all of an account's sessions and device tokens, except (optionally) the one in use.
     *
     * @param {number} userId            The account's ID
     * @param {number} [exceptSessionId] A session to keep
     *
     * @return {void}
     */
    revokeAllSessions(userId: number, exceptSessionId?: number): void {
        this.db.run('DELETE FROM sessions WHERE user_id = ? AND id != ?', [userId, exceptSessionId ?? -1]);
    }

    /**
     * Deletes expired browser sessions.
     *
     * @return {number} How many were deleted
     */
    pruneExpiredSessions(): number {
        return this.db.run('DELETE FROM sessions WHERE expires_at IS NOT NULL AND expires_at < ?', [Date.now()])
            .changes;
    }

    // ---- instance configuration -----------------------------------------------------------

    /**
     * The instance settings, with defaults for any not stored.
     *
     * @return {InstanceConfig}
     */
    instance(): InstanceConfig {
        const rows   = this.db.query('SELECT key, value FROM instance').all() as Array<{ key: string; value: string }>;
        const stored = Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)]));

        return { ...INSTANCE_DEFAULTS, ...pick(stored, Object.keys(INSTANCE_DEFAULTS)) } as InstanceConfig;
    }

    /**
     * Changes instance settings.
     *
     * @param {Partial<InstanceConfig>} patch The settings to change
     *
     * @return {InstanceConfig} All instance settings, after the change
     *
     * @throws {AccountError} When a setting is unknown or has the wrong type
     */
    updateInstance(patch: Partial<InstanceConfig>): InstanceConfig {
        for (const [k, v] of Object.entries(patch)) {
            if (!(k in INSTANCE_DEFAULTS)) {
                throw new AccountError(`unknown instance setting: ${k}`);
            }

            if (typeof v !== typeof INSTANCE_DEFAULTS[k as keyof InstanceConfig]) {
                throw new AccountError(`${k} has the wrong type`);
            }
        }

        this.db.transaction(() => {
            for (const [k, v] of Object.entries(patch)) {
                this.db.run('INSERT OR REPLACE INTO instance (key, value) VALUES (?, ?)', [k, JSON.stringify(v)]);
            }
        })();

        return this.instance();
    }

    // ---- settings --------------------------------------------------------------------------

    /**
     * The admin's defaults for every setting, over the built-in ones.
     *
     * @return {Record<string, SettingValue>}
     */
    defaults(): Record<string, SettingValue> {
        return { ...builtInDefaults(), ...this.readMap('SELECT key, value FROM default_settings') };
    }

    /**
     * Admin: change defaults. A null value goes back to the built-in default.
     *
     * @param {Record<string, unknown>} patch The settings to change, each a value or null
     *
     * @return {void}
     *
     * @throws {AccountError} When a setting is unknown or its value is invalid
     */
    updateDefaults(patch: Record<string, unknown>): void {
        validatePatch(patch, () => null);
        this.db.transaction(() => {
            for (const [k, v] of Object.entries(patch)) {
                if (v === null) {
                    this.db.run('DELETE FROM default_settings WHERE key = ?', [k]);
                } else {
                    this.db.run('INSERT OR REPLACE INTO default_settings (key, value) VALUES (?, ?)', [
                        k,
                        JSON.stringify(v),
                    ]);
                }
            }
        })();
        this.dropRedundantSettings();
    }

    /**
     * Forgets saved settings that only repeat what they'd inherit anyway: an admin default equal to the built-in one,
     * and an account's own value equal to the default it would get. Choosing the default value is then the same as
     * never having changed it: the settings page shows no "changed" mark or clear button, and the setting follows the
     * default if the admin changes it later. Runs after every change, and once at start-up for values saved before.
     *
     * @return {void}
     */
    dropRedundantSettings(): void {
        const builtIn = builtInDefaults();
        const same    = (stored: string, inherited: SettingValue | undefined) =>
            inherited !== undefined && JSON.stringify(JSON.parse(stored)) === JSON.stringify(inherited);

        this.db.transaction(() => {
            const defaultRows = this.db.query('SELECT key, value FROM default_settings').all() as Array<{
                key:   string;
                value: string;
            }>;

            for (const r of defaultRows) {
                if (same(r.value, builtIn[r.key])) {
                    this.db.run('DELETE FROM default_settings WHERE key = ?', [r.key]);
                }
            }

            const defaults = { ...builtIn, ...this.readMap('SELECT key, value FROM default_settings') };
            const ownRows  = this.db.query('SELECT user_id, key, value FROM user_settings').all() as Array<{
                user_id: number;
                key:     string;
                value:   string;
            }>;

            for (const r of ownRows) {
                if (same(r.value, defaults[r.key])) {
                    this.db.run('DELETE FROM user_settings WHERE user_id = ? AND key = ?', [r.user_id, r.key]);
                }
            }
        })();
    }

    /**
     * The settings that apply to a viewer: their own values over the admin's defaults over the built-in ones, with
     * locked settings forced to the locked value.
     *
     * @param {Subject} subject The guest profile or an account
     *
     * @return {EffectiveSettings}
     */
    effectiveSettings(subject: Subject): EffectiveSettings {
        const builtIn  = builtInDefaults();
        const defaults = this.readMap('SELECT key, value FROM default_settings');
        const own =
            subject.kind === 'user'
                ? this.readMap('SELECT key, value FROM user_settings WHERE user_id = ?', subject.userId)
                : {};
        const locks                                 = this.locks(subject);
        const values: Record<string, SettingValue>  = {};
        const sources: EffectiveSettings['sources'] = {};
        const locked: string[]                      = [];

        for (const def of SETTINGS) {
            const k             = def.key;
            let v: SettingValue = builtIn[k]!;

            let src: EffectiveSettings['sources'][string] = 'builtin';

            const guestBlocked = subject.kind === 'guest' && def.accountOnly;

            if (!guestBlocked && k in defaults) {
                [v, src] = [defaults[k]!, 'default'];
            }

            if (!def.adminOnly && k in own) {
                [v, src] = [own[k]!, 'user'];
            }

            if (!guestBlocked && k in locks) {
                [v, src] = [locks[k]!, 'locked'];
            }

            values[k] = v;
            sources[k] = src;

            if (src === 'locked' || def.adminOnly || guestBlocked) {
                locked.push(k);
            }
        }

        return { values, locked, sources };
    }

    /**
     * A user changes their own settings. A null value goes back to the default.
     *
     * @param {number}                  userId The account's ID
     * @param {Record<string, unknown>} patch  The settings to change, each a value or null
     *
     * @return {EffectiveSettings}
     *
     * @throws {AccountError} When a setting is unknown, invalid, locked or admin-only
     */
    updateOwnSettings(userId: number, patch: Record<string, unknown>): EffectiveSettings {
        const locks = this.locks({ kind: 'user', userId });

        validatePatch(patch, (key) => {
            if (SETTINGS_BY_KEY.get(key)?.adminOnly) {
                return `${key} can only be changed by an admin`;
            }

            if (key in locks) {
                return `${key} is locked by an admin`;
            }

            return null;
        });
        this.db.transaction(() => {
            for (const [k, v] of Object.entries(patch)) {
                if (v === null) {
                    this.db.run('DELETE FROM user_settings WHERE user_id = ? AND key = ?', [userId, k]);
                } else {
                    this.db.run('INSERT OR REPLACE INTO user_settings (user_id, key, value) VALUES (?, ?, ?)', [
                        userId,
                        k,
                        JSON.stringify(v),
                    ]);
                }
            }
        })();
        this.dropRedundantSettings();

        return this.effectiveSettings({ kind: 'user', userId });
    }

    /**
     * Whether an account has yet to choose how μTube starts out for it (asked when it first signs in).
     *
     * @param {number} userId The account's ID
     *
     * @return {boolean}
     */
    needsWelcome(userId: number): boolean {
        const r = this.db.query('SELECT welcome FROM users WHERE id = ?').get(userId) as { welcome: number } | null;

        return !!r?.welcome;
    }

    /**
     * Sets an account up from a preset: "youtube" shows much of what YouTube does, "minimal" puts the same settings
     * back to this server's defaults. Locked settings, and those the preset has no say in, stay as they are.
     *
     * @param {number}  userId The account's ID
     * @param {Preset}  preset The preset
     * @param {boolean} record Also keep a history and resume positions from now on
     *
     * @return {EffectiveSettings}
     */
    applyPreset(userId: number, preset: Preset, record: boolean): EffectiveSettings {
        const locks = this.locks({ kind: 'user', userId });

        const patch: Record<string, unknown> = {};

        for (const [key, value] of Object.entries(YOUTUBE_PRESET)) {
            patch[key] = preset === 'youtube' ? value : null;
        }

        if (record) {
            patch['privacy.history'] = true;
            patch['privacy.resume']  = true;
        }

        const open = Object.fromEntries(Object.entries(patch).filter(([key]) => !(key in locks)));

        this.db.run('UPDATE users SET welcome = 0 WHERE id = ?', [userId]);

        return this.updateOwnSettings(userId, open);
    }

    /**
     * The settings locked for a subject: those locked for everyone, overridden by its own.
     *
     * @param {Subject} subject The guest profile or an account
     *
     * @return {Record<string, SettingValue>} The locked settings and their forced values
     */
    locks(subject: Subject): Record<string, SettingValue> {
        return this.readMap('SELECT key, value FROM setting_locks WHERE subject = ?', subjectKey(subject));
    }

    /**
     * Admin: lock settings to values (null unlocks).
     *
     * @param {Subject}                 subject The guest profile or an account
     * @param {Record<string, unknown>} patch   The settings to lock (with their value) or unlock (null)
     *
     * @return {Record<string, SettingValue>}
     *
     * @throws {AccountError} When there is no such account, or a setting is unknown or invalid
     */
    updateLocks(subject: Subject, patch: Record<string, unknown>): Record<string, SettingValue> {
        if (subject.kind === 'user' && !this.getUser(subject.userId)) {
            throw new AccountError('no such user', 404);
        }

        validatePatch(patch, () => null);
        this.db.transaction(() => {
            for (const [k, v] of Object.entries(patch)) {
                if (v === null) {
                    this.db.run('DELETE FROM setting_locks WHERE subject = ? AND key = ?', [subjectKey(subject), k]);
                } else {
                    this.setLock(subject, k, v as SettingValue);
                }
            }
        })();

        return this.locks(subject);
    }

    /**
     * Locks one setting for a subject.
     *
     * @param {Subject}      subject The guest profile or an account
     * @param {string}       key     The setting's key
     * @param {SettingValue} value   The value it's locked to
     *
     * @return {void}
     */
    private setLock(subject: Subject, key: string, value: SettingValue): void {
        this.db.run('INSERT OR REPLACE INTO setting_locks (subject, key, value) VALUES (?, ?, ?)', [
            subjectKey(subject),
            key,
            JSON.stringify(value),
        ]);
    }

    /**
     * Reads key / value rows into an object, skipping any setting that no longer exists.
     *
     * @param {string}             sql    A query returning `key` and JSON `value` columns
     * @param {...string | number} params The query's parameters
     *
     * @return {Record<string, SettingValue>}
     */
    private readMap(sql: string, ...params: Array<string | number>): Record<string, SettingValue> {
        const rows = this.db.query(sql).all(...params) as Array<{ key: string; value: string }>;

        const out: Record<string, SettingValue> = {};

        for (const r of rows) {
            // A setting removed from the schema, or a stored value that no longer validates: ignore it.
            const v = JSON.parse(r.value);

            if (validateSetting(r.key, v) === null) {
                out[r.key] = v;
            }
        }

        return out;
    }
}

/**
 * Checks a new password's length.
 *
 * @param {string} password The password
 *
 * @return {void}
 *
 * @throws {AccountError} When it's too short or too long
 */
function checkPassword(password: string): void {
    if (typeof password !== 'string' || password.length < MIN_PASSWORD) {
        throw new AccountError(`passwords need at least ${MIN_PASSWORD} characters`, 400, 'passwordShort', {
            min: MIN_PASSWORD,
        });
    }

    if (password.length > MAX_PASSWORD) {
        throw new AccountError('that password is too long', 400, 'passwordLong');
    }
}

/**
 * Checks a settings patch: every key must exist and every value be valid, plus any extra check the caller adds.
 *
 * @param {Record<string, unknown>}        patch The settings to change, each a value or null
 * @param {(key: string) => string | null} extra Returns an error message for a key the caller refuses, or null
 *
 * @return {void}
 *
 * @throws {AccountError} Listing every problem: 403 when a setting is locked or admin-only, otherwise 400
 */
function validatePatch(patch: Record<string, unknown>, extra: (key: string) => string | null): void {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new AccountError('expected an object of settings');
    }

    const errors: string[] = [];

    for (const [k, v] of Object.entries(patch)) {
        const err =
            (v === null ? (SETTINGS_BY_KEY.has(k) ? null : `unknown setting: ${k}`) : validateSetting(k, v)) ??
            extra(k);

        if (err) {
            errors.push(err);
        }
    }

    if (errors.length) {
        throw new AccountError(
            errors.join('; '),
            errors.some((e) => e.includes('locked') || e.includes('admin')) ? 403 : 400,
        );
    }
}

/**
 * A copy of an object with only the given keys (those it has).
 *
 * @param {Record<string, unknown>} obj  The object
 * @param {string[]}                keys The keys to keep
 *
 * @return {Record<string, unknown>}
 */
function pick(obj: Record<string, unknown>, keys: string[]): Record<string, unknown> {
    return Object.fromEntries(keys.filter((k) => k in obj).map((k) => [k, obj[k]]));
}
