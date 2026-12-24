import type { Database }          from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { AccountStore }           from '../src/accounts/store.ts';
import { openDatabase }           from '../src/db/db.ts';
import { createApp }              from '../src/http/app.ts';
import { HistoryStore }           from '../src/history/history.ts';
import { LibraryStore }           from '../src/library/library.ts';
import type { MinterManager }     from '../src/potoken/manager.ts';
import type { DesktopControl }    from '../src/desktop/server-settings.ts';
import type { StreamService }     from '../src/streams/service.ts';
import { StreamError }            from '../src/streams/types.ts';
import type { ContentService }    from '../src/youtube/content.ts';
import type { ImageProxy }        from '../src/youtube/images.ts';

const LAN    = '192.168.1.20';
const PUBLIC = '203.0.113.7';
const CODE   = 'TESTCODE23';

/** A client's answer: the status, the parsed JSON body (null if empty) and the headers. */
interface TestResponse {
    status:  number;
    json:    any;
    headers: Headers;
}

/** A tiny test client that keeps its session cookie between calls. */
interface TestClient {
    call: (
        method: string,
        path: string,
        body?: unknown,
        headers?: Record<string, string>,
    ) => Promise<TestResponse>;
    readonly cookie: string;
}

/** The app under test, its account store and setup code, and clients for a visitor and a signed-in admin. */
interface TestApp {
    app:         ReturnType<typeof createApp>;
    db:          Database;
    store:       AccountStore;
    setup:       { code: string | null };
    client:      (ip?: string) => TestClient;
    adminClient: () => Promise<TestClient>;
}

/**
 * An app with an in-memory database, stubs for YouTube, and clients to call it with.
 *
 * @param {DesktopControl}          [desktop] Windows desktop mode's Server section, to run as in desktop mode
 * @param {Partial<ContentService>} [youtube] Stubs for the content service's calls to YouTube
 *
 * @return {TestApp}
 */
function setupApp(desktop?: DesktopControl, youtube: Partial<ContentService> = {}): TestApp {
    const db    = openDatabase(':memory:');
    const store = new AccountStore(db);
    const setup = { code: CODE as string | null };
    const service = {
        status: () => ({
            plain:       [{ videoId: 'dQw4w9WgXcQ', client: 'VISIONOS', formats: 20 }],
            plainBroken: [],
            sabr:        [],
        }),
    } as unknown as StreamService;
    const minters = {
        status: () => ({ state: 'none', backend: 'jsdom', creationsLast10Min: 0, rejectionsInARow: 0 }),
    } as unknown as MinterManager;
    const content = { status: () => ({}), checkAllowed: async () => {}, ...youtube } as unknown as ContentService;
    const images  = {} as unknown as ImageProxy;
    const app = createApp({
        service,
        minters,
        store,
        setup,
        content,
        images,
        community: {} as never,
        subs:      { status: () => ({ channels: 0, failing: 0, videos: 0 }) } as never,
        history:   new HistoryStore(db),
        library:   new LibraryStore(db),
        speakers:  {} as never,
        sessions:  {} as never,
        links:     {} as never,
        desktop,
    });

    /** A tiny client: JSON in and out, remembers its session cookie. */
    const client = (ip = LAN): TestClient => {
        let cookie = '';
        const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
            const h: Record<string, string> = { ...headers };

            if (cookie) {
                h.cookie = cookie;
            }

            if (body !== undefined) {
                h['content-type'] ??= 'application/json';
            }

            const res = await app.request(
                `http://utube.local${path}`,
                {
                    method,
                    headers: h,
                    body:    body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
                },
                { ip },
            );
            const set = res.headers.get('set-cookie');

            if (set) {
                cookie = /utube_session=([^;]*)/.exec(set)?.[1]
                    ? `utube_session=${/utube_session=([^;]*)/.exec(set)![1]}`
                    : '';
            }

            const text = await res.text();

            return { status: res.status, json: text ? JSON.parse(text) : null, headers: res.headers };
        };

        return {
            call,
            get cookie() {
                return cookie;
            },
        };
    };

    const adminClient = async () => {
        const admin = client();
        const r = await admin.call('POST', '/api/v1/setup', {
            setupCode: CODE,
            username:  'admin',
            password:  'correct horse',
        });

        expect(r.status).toBe(201);

        return admin;
    };

    return { app, db, store, setup, client, adminClient };
}

describe('first-run setup', () => {
    test('needs the setup code, works once, and signs the admin in', async () => {
        const { client, setup } = setupApp();
        const c                 = client();

        expect((await c.call('GET', '/api/v1/instance')).json.setupRequired).toBe(true);
        expect(
            (
                await c.call('POST', '/api/v1/setup', {
                    setupCode: 'WRONGCODE1',
                    username:  'a',
                    password:  'correct horse',
                })
            ).status,
        ).toBe(403);

        const ok = await c.call('POST', '/api/v1/setup', {
            setupCode: CODE.toLowerCase(),
            username:  'admin',
            password:  'correct horse',
        });

        expect(ok.status).toBe(201);
        expect(ok.json.user.role).toBe('admin');
        expect(setup.code).toBeNull();
        expect((await c.call('GET', '/api/v1/me')).json.user.username).toBe('admin');
        expect(
            (
                await client().call('POST', '/api/v1/setup', {
                    setupCode: CODE,
                    username:  'b',
                    password:  'correct horse',
                })
            ).status,
        ).toBe(409);
    });
});

describe('sign-in', () => {
    test('wrong passwords are refused and then rate-limited', async () => {
        const { adminClient, client } = setupApp();

        await adminClient();

        const c = client('10.0.0.9');

        expect((await c.call('POST', '/api/v1/auth/login', { username: 'admin', password: 'nope nope' })).status).toBe(
            401,
        );

        for (let i = 0; i < 9; i++) {
            await c.call('POST', '/api/v1/auth/login', { username: 'admin', password: 'nope nope' });
        }

        const limited = await c.call('POST', '/api/v1/auth/login', { username: 'admin', password: 'correct horse' });

        expect(limited.status).toBe(429);
        expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    });

    test('many wrong passwords at once are limited like one after another', async () => {
        const { adminClient, client } = setupApp();

        await adminClient();

        const answers = await Promise.all(
            Array.from({ length: 30 }, () =>
                client().call('POST', '/api/v1/auth/login', { username: 'admin', password: 'not this one' }),
            ),
        );

        expect(answers.filter((r) => r.status === 401).length).toBe(10);
        expect(answers.filter((r) => r.status === 429).length).toBe(20);
    });

    test('sign in, then sign out ends the session', async () => {
        const { adminClient, client } = setupApp();

        await adminClient();

        const c = client(PUBLIC);

        expect(
            (await c.call('POST', '/api/v1/auth/login', { username: 'ADMIN', password: 'correct horse' })).status,
        ).toBe(200);
        expect((await c.call('GET', '/api/v1/me')).json.kind).toBe('user');
        expect((await c.call('POST', '/api/v1/auth/logout')).status).toBe(204);
        expect((await c.call('GET', '/api/v1/me')).status).toBe(401); // public address, so no guest either
    });

    test('a session in use has its cookie extended along with it', async () => {
        const { adminClient, db } = setupApp();
        const admin               = await adminClient();

        // Used just now: nothing to extend.
        expect((await admin.call('GET', '/api/v1/me')).headers.get('set-cookie')).toBeNull();
        // Last used an hour ago: the session and the cookie both get another 30 days.
        db.run('UPDATE sessions SET last_used_at = ?', [Date.now() - 3_600_000]);

        const set = (await admin.call('GET', '/api/v1/me')).headers.get('set-cookie') ?? '';

        expect(set).toContain(admin.cookie);
        expect(set).toContain(`Max-Age=${30 * 86_400}`);
        expect(set).toContain('HttpOnly');
        expect((await admin.call('GET', '/api/v1/me')).json.kind).toBe('user');
    });
});

describe('guests', () => {
    test('allowed from the local network only, by default', async () => {
        const { client } = setupApp();

        expect((await client(LAN).call('GET', '/api/v1/me')).json.kind).toBe('guest');
        expect((await client('127.0.0.1').call('GET', '/api/v1/me')).json.kind).toBe('guest');
        expect((await client(PUBLIC).call('GET', '/api/v1/me')).status).toBe(401);
        expect((await client(PUBLIC).call('GET', '/api/v0/status')).status).toBe(401);
    });

    test('X-Forwarded-For is believed only from localhost', async () => {
        const { client } = setupApp();
        const viaProxy = await client('127.0.0.1').call('GET', '/api/v1/me', undefined, {
            'x-forwarded-for': `${LAN}, ${PUBLIC}`,
        });

        expect(viaProxy.status).toBe(401); // the proxy says the client is public

        const spoofed = await client(PUBLIC).call('GET', '/api/v1/me', undefined, { 'x-forwarded-for': LAN });

        expect(spoofed.status).toBe(401); // not from localhost: header ignored
    });

    test('the admin can turn guests off, and guests cannot save settings', async () => {
        const { adminClient, client } = setupApp();

        const admin = await adminClient();

        expect((await client().call('PATCH', '/api/v1/me/settings', { 'show.comments': 'expanded' })).status).toBe(403);
        expect((await admin.call('PATCH', '/api/v1/admin/instance', { guestsEnabled: false })).json.guestsEnabled).toBe(
            false,
        );
        expect((await client().call('GET', '/api/v1/me')).status).toBe(401);
    });

    test('guests never get account-only settings, even if the admin defaults them on', async () => {
        const { adminClient, client } = setupApp();

        const admin = await adminClient();

        await admin.call('PATCH', '/api/v1/admin/defaults', { 'privacy.history': true });

        const g = (await client().call('GET', '/api/v1/me/settings')).json;

        expect(g.values['privacy.history']).toBe(false);
        expect(g.locked).toContain('privacy.history');
        expect((await admin.call('GET', '/api/v1/me/settings')).json.values['privacy.history']).toBe(true);
    });
});

describe('settings', () => {
    test('built-in defaults are minimal', async () => {
        const { client } = setupApp();
        const s          = (await client().call('GET', '/api/v1/me/settings')).json.values;

        expect(s['show.description']).toBe('expanded');
        expect(s['show.comments']).toBe('hidden');
        expect(s['show.thumbnails']).toBe(true);
        expect(s['privacy.history']).toBe(false);
        expect(s['sponsorblock.enabled']).toBe(true);
        expect(s['sponsorblock.sponsor']).toBe('skip');
        expect(s['playback.audioLanguage']).toBe('original');
    });

    test('layers: built-in, admin default, own change, lock', async () => {
        const { adminClient } = setupApp();
        const admin           = await adminClient();
        const member = (
            await admin.call('POST', '/api/v1/admin/users', {
                username: 'sam',
                password: 'sam password',
                role:     'member',
            })
        ).json;

        await admin.call('PATCH', '/api/v1/admin/defaults', { 'show.duration': true });

        let s = (await admin.call('GET', `/api/v1/admin/users/${member.id}/settings`)).json;

        expect([s.values['show.duration'], s.sources['show.duration']]).toEqual([true, 'default']);

        await admin.call('PATCH', `/api/v1/admin/users/${member.id}/locks`, { 'show.duration': false });
        s = (await admin.call('GET', `/api/v1/admin/users/${member.id}/settings`)).json;
        expect([s.values['show.duration'], s.sources['show.duration']]).toEqual([false, 'locked']);
    });

    test('choosing the value a setting would have anyway is the same as not changing it', async () => {
        const { adminClient } = setupApp();
        const admin           = await adminClient();
        const own = async (patch: Record<string, unknown>) =>
            (await admin.call('PATCH', '/api/v1/me/settings', patch)).json.sources as Record<string, string>;

        // The built-in value: not kept as the account's own.
        expect((await own({ 'show.duration': false }))['show.duration']).toBe('builtin');
        // A different value is kept...
        expect((await own({ 'show.duration': true }))['show.duration']).toBe('user');
        // ...until the admin makes it the default for everyone, when it's no longer the account's own.
        await admin.call('PATCH', '/api/v1/admin/defaults', { 'show.duration': true });
        expect((await own({}))['show.duration']).toBe('default');
        // An admin default equal to the built-in one isn't kept either.
        await admin.call('PATCH', '/api/v1/admin/defaults', { 'show.thumbnails': true });
        expect((await admin.call('GET', '/api/v1/admin/defaults')).json['show.thumbnails']).toBe(true);
        expect((await own({}))['show.thumbnails']).toBe('builtin');
    });

    test('users can change their own, but not locked or admin-only settings; bad values are refused', async () => {
        const { adminClient, client } = setupApp();

        const admin = await adminClient();
        const member = (await admin.call('POST', '/api/v1/admin/users', { username: 'sam', password: 'sam password' }))
            .json;

        await admin.call('PATCH', `/api/v1/admin/users/${member.id}/locks`, { 'show.shorts': false });

        const sam = client(PUBLIC);

        await sam.call('POST', '/api/v1/auth/login', { username: 'sam', password: 'sam password' });

        const ok = await sam.call('PATCH', '/api/v1/me/settings', {
            'show.comments':    'expanded',
            'appearance.theme': 'dark',
        });

        expect(ok.status).toBe(200);
        expect(ok.json.values['show.comments']).toBe('expanded');
        expect((await sam.call('PATCH', '/api/v1/me/settings', { 'show.shorts': true })).status).toBe(403);
        expect((await sam.call('PATCH', '/api/v1/me/settings', { 'filter.content': 'off' })).status).toBe(403);
        expect((await sam.call('PATCH', '/api/v1/me/settings', { 'appearance.theme': 'pink' })).status).toBe(400);
        expect((await sam.call('PATCH', '/api/v1/me/settings', { 'no.such': true })).status).toBe(400);
        expect((await sam.call('PATCH', '/api/v1/me/settings', { 'playback.speed': 9 })).status).toBe(400);
        // Null goes back to the default.
        expect(
            (await sam.call('PATCH', '/api/v1/me/settings', { 'show.comments': null })).json.values['show.comments'],
        ).toBe('hidden');
    });

    test('child accounts start with the YouTube Kids filter and locks', async () => {
        const { adminClient } = setupApp();
        const admin           = await adminClient();
        const kid = (
            await admin.call('POST', '/api/v1/admin/users', {
                username: 'kid',
                password: 'kid password',
                role:     'child',
            })
        ).json;
        const s = (await admin.call('GET', `/api/v1/admin/users/${kid.id}/settings`)).json;

        expect(s.values['filter.content']).toBe('kids');
        expect(s.values['show.comments']).toBe('hidden');
        expect(s.locked).toEqual(expect.arrayContaining(['filter.content', 'show.comments', 'show.shorts']));
        // The admin can switch a child to Restricted Mode instead.
        await admin.call('PATCH', `/api/v1/admin/users/${kid.id}/locks`, { 'filter.content': 'restricted' });
        expect((await admin.call('GET', `/api/v1/admin/users/${kid.id}/settings`)).json.values['filter.content']).toBe(
            'restricted',
        );
    });

    test('downloads: on by default, off and locked for children, refused when off', async () => {
        const { adminClient, client } = setupApp();

        const admin = await adminClient();

        expect((await admin.call('GET', '/api/v1/me')).json.settings.values['playback.download']).toBe(true);
        await admin.call('POST', '/api/v1/admin/users', { username: 'kid', password: 'kid password', role: 'child' });

        const kid = client();

        await kid.call('POST', '/api/v1/auth/login', { username: 'kid', password: 'kid password' });
        expect((await kid.call('GET', '/api/v1/me')).json.settings.locked).toContain('playback.download');
        expect((await kid.call('GET', '/api/v0/download/ebeNeQFUMa0')).status).toBe(403);
        expect((await kid.call('GET', '/api/v0/download/ebeNeQFUMa0/137+140')).status).toBe(403);
        await admin.call('PATCH', '/api/v1/me/settings', { 'playback.download': false });
        expect((await admin.call('GET', '/api/v0/download/ebeNeQFUMa0')).status).toBe(403);
    });

    test('live streams need show.live (off by default; locked off for children)', async () => {
        const { adminClient } = setupApp();
        const admin           = await adminClient();

        expect((await admin.call('GET', '/api/v0/live/rFZHOHl-L8A/master.m3u8')).status).toBe(403);
        expect((await admin.call('GET', '/api/v0/live/rFZHOHl-L8A/3/100.ts')).status).toBe(403);
    });
});

describe('administration', () => {
    test('non-admins are refused; the last admin cannot be demoted or deleted', async () => {
        const { adminClient, client } = setupApp();

        const admin = await adminClient();

        await admin.call('POST', '/api/v1/admin/users', { username: 'sam', password: 'sam password' });

        const sam = client();

        await sam.call('POST', '/api/v1/auth/login', { username: 'sam', password: 'sam password' });
        expect((await sam.call('GET', '/api/v1/admin/users')).status).toBe(403);
        expect((await admin.call('PATCH', '/api/v1/admin/users/1', { role: 'member' })).status).toBe(409);
        expect((await admin.call('DELETE', '/api/v1/admin/users/1')).status).toBe(409);
        expect(
            (await admin.call('POST', '/api/v1/admin/users', { username: 'SAM', password: 'other password' })).status,
        ).toBe(409);
    });

    test('disabling an account signs it out', async () => {
        const { adminClient, client } = setupApp();

        const admin = await adminClient();
        const sam   = client(PUBLIC);
        const body  = { username: 'sam', password: 'sam password' };
        const u     = (await admin.call('POST', '/api/v1/admin/users', body)).json;

        await sam.call('POST', '/api/v1/auth/login', { username: 'sam', password: 'sam password' });
        expect((await sam.call('GET', '/api/v1/me')).status).toBe(200);
        await admin.call('PATCH', `/api/v1/admin/users/${u.id}`, { disabled: true });
        expect((await sam.call('GET', '/api/v1/me')).status).toBe(401);
        expect(
            (await sam.call('POST', '/api/v1/auth/login', { username: 'sam', password: 'sam password' })).status,
        ).toBe(401);
    });
});

describe('device tokens', () => {
    test('work as Bearer tokens until revoked', async () => {
        const { adminClient, app } = setupApp();
        const admin                = await adminClient();
        const d                    = await admin.call('POST', '/api/v1/me/devices', { name: 'Living room TV' });

        expect(d.status).toBe(201);

        const bearer = (ip = PUBLIC) =>
            app.request(
                'http://utube.local/api/v1/me',
                { headers: { authorization: `Bearer ${d.json.token}` } },
                { ip },
            );

        expect((await (await bearer()).json()).user.username).toBe('admin');

        // Cross-site checks don't apply to bearer requests (no ambient credentials).
        const patched = await app.request(
            'http://utube.local/api/v1/me/settings',
            {
                method: 'PATCH',
                headers: {
                    authorization:    `Bearer ${d.json.token}`,
                    'content-type':   'application/json',
                    'sec-fetch-site': 'cross-site',
                },
                body: '{"show.related":true}',
            },
            { ip: PUBLIC },
        );

        expect(patched.status).toBe(200);
        expect((await admin.call('DELETE', `/api/v1/me/sessions/${d.json.session.id}`)).status).toBe(204);
        expect((await bearer()).status).toBe(401);
    });
});

describe('cross-site protection', () => {
    test('refuses cross-site, mismatched-origin and non-JSON requests', async () => {
        const { adminClient } = setupApp();
        const admin           = await adminClient();

        expect(
            (
                await admin.call(
                    'PATCH',
                    '/api/v1/me/settings',
                    { 'show.related': true },
                    { 'sec-fetch-site': 'cross-site' },
                )
            ).status,
        ).toBe(403);
        expect(
            (
                await admin.call(
                    'PATCH',
                    '/api/v1/me/settings',
                    { 'show.related': true },
                    { origin: 'https://evil.example' },
                )
            ).status,
        ).toBe(403);
        expect(
            (
                await admin.call('PATCH', '/api/v1/me/settings', 'show.related=true', {
                    'content-type': 'application/x-www-form-urlencoded',
                })
            ).status,
        ).toBe(415);
        expect(
            (
                await admin.call(
                    'PATCH',
                    '/api/v1/me/settings',
                    { 'show.related': true },
                    { origin: 'http://utube.local', 'sec-fetch-site': 'same-origin' },
                )
            ).status,
        ).toBe(200);
    });
});

describe('passwords', () => {
    test('changing your password signs out your other sessions', async () => {
        const { adminClient, client } = setupApp();

        const admin = await adminClient();
        const other = client(PUBLIC);

        await other.call('POST', '/api/v1/auth/login', { username: 'admin', password: 'correct horse' });
        expect(
            (
                await admin.call('POST', '/api/v1/me/password', {
                    currentPassword: 'wrong one',
                    newPassword:     'battery staple',
                })
            ).status,
        ).toBe(403);
        expect(
            (
                await admin.call('POST', '/api/v1/me/password', {
                    currentPassword: 'correct horse',
                    newPassword:     'short',
                })
            ).status,
        ).toBe(400);
        expect(
            (
                await admin.call('POST', '/api/v1/me/password', {
                    currentPassword: 'correct horse',
                    newPassword:     'battery staple',
                })
            ).status,
        ).toBe(204);
        expect((await admin.call('GET', '/api/v1/me')).status).toBe(200);
        expect((await other.call('GET', '/api/v1/me')).status).toBe(401);
    });
});

describe('watch history and resume', () => {
    const progress = (c: any, id: string, position: number) =>
        c.call('POST', `/api/v1/history/${id}`, {
            position,
            duration:    600,
            title:       `Video ${id}`,
            channelId:   'UCwmZiChSryoWQCZMIQezgTg',
            channelName: 'BBC Earth',
        });

    test('off by default: nothing is stored; guests are never recorded', async () => {
        const { adminClient, client } = setupApp();

        const admin = await adminClient();

        expect((await progress(admin, 'ebeNeQFUMa0', 120)).status).toBe(204);
        expect((await admin.call('GET', '/api/v1/history')).status).toBe(403);
        expect((await admin.call('GET', '/api/v1/history/ebeNeQFUMa0')).json).toEqual({});
        expect((await progress(client(), 'ebeNeQFUMa0', 120)).status).toBe(204);
    });

    test('history and resume when switched on; switching off deletes', async () => {
        const { adminClient } = setupApp();
        const admin           = await adminClient();

        await admin.call('PATCH', '/api/v1/me/settings', { 'privacy.history': true, 'privacy.resume': true });
        await progress(admin, 'ebeNeQFUMa0', 120);
        await Bun.sleep(5); // distinct watched_at times, so the order is defined
        await progress(admin, 'J6DHc9VoWig', 5);

        const list = (await admin.call('GET', '/api/v1/history')).json.items;

        expect(list.map((i: any) => i.id)).toEqual(['J6DHc9VoWig', 'ebeNeQFUMa0']);
        expect(list[1]).toMatchObject({ title: 'Video ebeNeQFUMa0', progress: 0.2 });
        expect((await admin.call('GET', '/api/v1/history/ebeNeQFUMa0')).json.position).toBe(120);
        expect((await admin.call('GET', '/api/v1/history/J6DHc9VoWig')).json.position).toBeUndefined(); // under 10 s
        expect(
            (await admin.call('GET', '/api/v1/history/progress?ids=ebeNeQFUMa0,J6DHc9VoWig,aaaaaaaaaaa,bad')).json,
        ).toEqual({
            ebeNeQFUMa0: { progress: 0.2, watched: true, finished: false },
            J6DHc9VoWig: { progress: 5 / 600, watched: true, finished: false },
        });

        await admin.call('PATCH', '/api/v1/me/settings', { 'privacy.history': false });
        expect((await admin.call('GET', '/api/v1/history/ebeNeQFUMa0')).json.position).toBe(120); // resume kept
        await admin.call('PATCH', '/api/v1/me/settings', { 'privacy.history': true });
        expect((await admin.call('GET', '/api/v1/history')).json.items).toEqual([]); // the list was deleted

        await admin.call('PATCH', '/api/v1/me/settings', { 'privacy.resume': false });
        await admin.call('PATCH', '/api/v1/me/settings', { 'privacy.resume': true });
        expect((await admin.call('GET', '/api/v1/history/ebeNeQFUMa0')).json.position).toBeUndefined();
    });

    test('live streams: in the history, without a position, never "watched"', async () => {
        const { adminClient } = setupApp();
        const admin           = await adminClient();
        const live = (body: Record<string, unknown>) =>
            admin.call('POST', '/api/v1/history/jfKfPfyJRdk', {
                live:        true,
                title:       'lofi radio',
                channelId:   'UCSJ4gkVC6NrvII8umztf0Ow',
                channelName: 'Lofi Girl',
                ...body,
            });

        await admin.call('PATCH', '/api/v1/me/settings', { 'privacy.history': false, 'privacy.resume': true });
        await live({ position: 5000 });
        // Not kept with history off.
        expect((await admin.call('GET', '/api/v1/history/jfKfPfyJRdk')).json.position).toBeUndefined();

        await admin.call('PATCH', '/api/v1/me/settings', { 'privacy.history': true });
        await live({ position: 5000, duration: 6000 });

        const [item] = (await admin.call('GET', '/api/v1/history')).json.items;

        expect(item).toMatchObject({ id: 'jfKfPfyJRdk', title: 'lofi radio', streamed: true });
        expect(item.progress).toBeUndefined();
        expect((await admin.call('GET', '/api/v1/history/jfKfPfyJRdk')).json.position).toBeUndefined();
        expect((await admin.call('GET', '/api/v1/history/progress?ids=jfKfPfyJRdk')).json).toEqual({});

        // Watching the recording later makes it an ordinary entry.
        await progress(admin, 'jfKfPfyJRdk', 120);

        const [later] = (await admin.call('GET', '/api/v1/history')).json.items;

        expect(later.streamed).toBeUndefined();
        expect((await admin.call('GET', '/api/v1/history/jfKfPfyJRdk')).json.position).toBe(120);
    });

    test('keeps the playlist a video was watched in, with its repeat and order', async () => {
        const { adminClient } = setupApp();
        const admin           = await adminClient();
        const watch = (body: Record<string, unknown>) =>
            admin.call('POST', '/api/v1/history/ebeNeQFUMa0', { position: 60, duration: 600, ...body });
        const first = async () => (await admin.call('GET', '/api/v1/history')).json.items[0];

        await admin.call('PATCH', '/api/v1/me/settings', { 'privacy.history': true });

        const shuffled = {
            id:     'PL-6-sgjkDlTnrlNIdjPfv3GyiEupkNci0',
            repeat: 'all',
            order:  'shuffle',
            seed:   'k3j9.ebeNeQFUMa0',
        };

        await watch({ playlist: shuffled });
        expect((await first()).playlist).toEqual(shuffled);

        // Anything unexpected is left out: a shuffle without a seed, an unknown repeat.
        await watch({ playlist: { id: 'my-watch-later', repeat: 'twice', order: 'shuffle', extra: 1 } });
        expect((await first()).playlist).toEqual({ id: 'my-watch-later' });

        await watch({ playlist: { id: 'my-12', order: 'up', repeat: 'one' } });
        expect((await first()).playlist).toEqual({ id: 'my-12', order: 'up', repeat: 'one' });

        // Watched again outside a playlist, or with a bad one: no playlist.
        await watch({ playlist: { id: '<script>' } });
        expect((await first()).playlist).toBeUndefined();
        await watch({ playlist: { id: 'my-12' } });
        await watch({});
        expect((await first()).playlist).toBeUndefined();
    });

    test('an admin lock that switches history off deletes it too', async () => {
        const { adminClient, client } = setupApp();

        const admin = await adminClient();
        const sam   = client();
        const body  = { username: 'sam', password: 'sam password' };
        const u     = (await admin.call('POST', '/api/v1/admin/users', body)).json;

        await sam.call('POST', '/api/v1/auth/login', { username: 'sam', password: 'sam password' });
        await sam.call('PATCH', '/api/v1/me/settings', { 'privacy.history': true });
        await progress(sam, 'ebeNeQFUMa0', 60);
        expect((await sam.call('GET', '/api/v1/history')).json.items.length).toBe(1);
        await admin.call('PATCH', `/api/v1/admin/users/${u.id}/locks`, { 'privacy.history': false });
        await admin.call('PATCH', `/api/v1/admin/users/${u.id}/locks`, { 'privacy.history': null });
        expect((await sam.call('GET', '/api/v1/history')).json.items).toEqual([]);
    });
});

describe('trusted proxies', () => {
    test('a configured proxy range is believed; others are not', async () => {
        const { setTrustedProxies } = await import('../src/http/auth.ts');
        const { client }            = setupApp();

        setTrustedProxies(['172.17.0.0/16']);

        try {
            // Docker: every connection comes from the bridge gateway; the proxy says who the client is.
            expect(
                (await client('172.17.0.1').call('GET', '/api/v1/me', undefined, { 'x-forwarded-for': PUBLIC })).status,
            ).toBe(401);
            expect(
                (await client('172.17.0.1').call('GET', '/api/v1/me', undefined, { 'x-forwarded-for': LAN })).json.kind,
            ).toBe('guest');
            expect(
                (await client('172.18.0.1').call('GET', '/api/v1/me', undefined, { 'x-forwarded-for': PUBLIC })).json
                    .kind,
            ).toBe('guest'); // not trusted: header ignored, peer is private
        } finally {
            setTrustedProxies([]);
        }
    });
});

describe('status', () => {
    test('admins only, in counts, without video IDs', async () => {
        const { client, adminClient } = setupApp();

        const admin = await adminClient();
        const raw   = await admin.call('GET', '/api/v0/status');

        expect(raw.status).toBe(200);
        expect(JSON.stringify(raw.json)).not.toContain('dQw4w9WgXcQ');
        expect(raw.json.streams.plain[0].client).toBe('VISIONOS');

        const page = await admin.call('GET', '/api/v1/admin/status');

        expect(page.status).toBe(200);
        expect(page.json.active.directVideos).toBe(1);
        expect(page.json.poTokens.backend).toBe('jsdom');
        expect(JSON.stringify(page.json)).not.toContain('dQw4w9WgXcQ');

        expect(
            (
                await admin.call('POST', '/api/v1/admin/users', {
                    username: 'member',
                    password: 'correct horse',
                    role:     'member',
                })
            ).status,
        ).toBe(201);

        const member = client();

        expect(
            (await member.call('POST', '/api/v1/auth/login', { username: 'member', password: 'correct horse' })).status,
        ).toBe(200);
        expect((await member.call('GET', '/api/v0/status')).status).toBe(403);
        expect((await member.call('GET', '/api/v1/admin/status')).status).toBe(403);
        expect((await client().call('GET', '/api/v0/status')).status).toBeGreaterThanOrEqual(401); // a guest
    });

    test("desktop mode's Server section is for admins, and only in desktop mode", async () => {
        const saved: unknown[] = [];
        const desktop: DesktopControl = {
            state: () => ({
                port:        8095,
                lan:         false,
                runningPort: 8095,
                runningLan:  false,
                addresses:   [],
                autostart:   false,
            }),
            update: (patch, autostart) => {
                saved.push({ ...patch, autostart });

                return { ...desktop.state(), ...patch, restarting: patch.port !== undefined };
            },
        };
        const { adminClient, client } = setupApp(desktop);

        const admin = await adminClient();

        await admin.call('POST', '/api/v1/admin/users', { username: 'sam', password: 'sam password' });

        const sam = client();

        await sam.call('POST', '/api/v1/auth/login', { username: 'sam', password: 'sam password' });

        expect((await admin.call('GET', '/api/v1/admin/server')).json.port).toBe(8095);
        expect((await sam.call('GET', '/api/v1/admin/server')).status).toBe(403);
        expect((await sam.call('PATCH', '/api/v1/admin/server', { port: 9000 })).status).toBe(403);
        expect((await admin.call('PATCH', '/api/v1/admin/server', { port: 0 })).status).toBe(400);
        expect((await admin.call('PATCH', '/api/v1/admin/server', { lan: 'yes' })).status).toBe(400);
        expect((await admin.call('PATCH', '/api/v1/admin/server', { autostart: 1 })).status).toBe(400);
        expect(saved).toEqual([]);

        const r = await admin.call('PATCH', '/api/v1/admin/server', { port: 9000, lan: true, autostart: true });

        expect(r.json.restarting).toBe(true);
        expect(saved).toEqual([{ port: 9000, lan: true, autostart: true }]);

        const elsewhere = await setupApp().adminClient();

        expect((await elsewhere.call('GET', '/api/v1/admin/server')).status).toBe(404);
    });
});

describe('search', () => {
    test('pages that leave nothing to show are passed over for the next', async () => {
        const short = (id: string) => ({ type: 'video', id, title: id, short: true });
        const video = (id: string) => ({ type: 'video', id, title: id, duration: 90 });
        const pages: Record<string, { items: unknown[]; next?: string }> = {
            p2: { items: [short('s3')], next: 'p3' },
            p3: { items: [video('v1'), short('s4')], next: 'p4' },
        };
        const { adminClient } = setupApp(undefined, {
            search: async () => ({ items: [short('s1'), short('s2')], next: 'p2' }),
            more:   async (next: string) => pages[next],
        } as unknown as Partial<ContentService>);
        const admin = await adminClient();
        const res   = await admin.call('GET', '/api/v1/search?q=cats&date=week&duration=under_three_mins');

        expect(res.status).toBe(200);
        expect(res.json.items.map((it: { id: string }) => it.id)).toEqual(['v1']);
        expect(res.json.next).toBe('p4');
    });
});

describe('TV check', () => {
    test('the page needs no sign-in; results are kept, replaced on a resend, shown only to admins', async () => {
        const { app, adminClient, client } = setupApp();

        const page   = await app.request('http://utube.local/tv/check', {}, { ip: LAN });
        const script = await app.request('http://utube.local/tv/check.js', {}, { ip: LAN });

        expect(page.status).toBe(200);
        expect(page.headers.get('content-type')).toContain('text/html');
        expect(await page.text()).toContain('<script src="/tv/check.js"></script>');
        expect(script.headers.get('content-type')).toContain('text/javascript');
        // Served as written (ES5), not rewritten by a bundler.
        expect(await script.text()).toContain("'use strict';");

        const tv      = client();
        const results = { device: { screen: '1920x1080' } };

        expect((await tv.call('POST', '/tv/check', { id: 'tv-a', results, keys: [] })).status).toBe(204);
        expect((await tv.call('POST', '/tv/check', { id: 'tv-a', results, keys: [{ keyCode: 461 }] })).status).toBe(
            204,
        );
        expect((await tv.call('POST', '/tv/check', { id: 'tv-b' })).status).toBe(400);
        expect((await tv.call('POST', '/tv/check', 'not json')).status).toBe(400);
        expect((await tv.call('GET', '/api/v1/admin/tv-checks')).status).toBe(401);

        const admin  = await adminClient();
        const checks = (await admin.call('GET', '/api/v1/admin/tv-checks')).json.checks;

        expect(checks).toHaveLength(1);
        expect(checks[0]).toMatchObject({ id: 'tv-a', results, keys: [{ keyCode: 461 }] });

        await admin.call('POST', '/api/v1/admin/users', { username: 'sam', password: 'sam password', role: 'member' });

        const sam = client();

        await sam.call('POST', '/api/v1/auth/login', { username: 'sam', password: 'sam password' });
        expect((await sam.call('GET', '/api/v1/admin/tv-checks')).status).toBe(403);
    });
    test('the TV view is served as written', async () => {
        const { app } = setupApp();

        const page   = await app.request('http://utube.local/tv', {}, { ip: LAN });
        const script = await app.request('http://utube.local/tv/tv.js', {}, { ip: LAN });
        const player = await app.request('http://utube.local/tv/player.js', {}, { ip: LAN });
        const styles = await app.request('http://utube.local/tv/tv.css', {}, { ip: LAN });
        const html   = await page.text();

        expect(page.headers.get('content-type')).toContain('text/html');
        expect(html).toContain('<script src="/tv/player.js"></script>');
        expect(html).toContain('<script src="/tv/tv.js"></script>');
        expect(await script.text()).toContain("'use strict';");
        expect(await player.text()).toContain('window.UtubePlayer');
        expect(styles.headers.get('content-type')).toContain('text/css');
    });
});

describe('signing a TV in', () => {
    /**
     * An app with an admin, two members (sam and kim) and guests allowed.
     *
     * @return {Promise<object>}
     */
    async function withAccounts() {
        const t     = setupApp();
        const admin = await t.adminClient();

        for (const username of ['sam', 'kim']) {
            await admin.call('POST', '/api/v1/admin/users', { username, password: `${username} password` });
        }

        await admin.call('PATCH', '/api/v1/admin/instance', { guestsEnabled: true });

        const signIn = async (username: string) => {
            const c = t.client();

            await c.call('POST', '/api/v1/auth/login', { username, password: `${username} password` });

            return c;
        };

        return { ...t, admin, sam: await signIn('sam'), kim: await signIn('kim') };
    }

    test('lists the accounts only on the local network', async () => {
        const { client } = await withAccounts();

        const away = await client(PUBLIC).call('GET', '/api/v1/tv/accounts');
        const home = await client().call('GET', '/api/v1/tv/accounts', undefined, { 'accept-language': 'de-DE' });

        expect(away.status).toBe(403);
        expect(away.json.code).toBe('tvNotLocal');
        expect((await client(PUBLIC).call('POST', '/api/v1/tv/link', { userId: 2 })).status).toBe(403);
        expect(home.json.accounts.map((a: { displayName: string }) => a.displayName)).toEqual(['admin', 'sam', 'kim']);
        expect(home.json.guests).toBe(true);
        expect(home.json.locale.lang).toBe('de');
    });

    test('the account or an admin allows it; the TV gets a lasting session as a cookie, once', async () => {
        const { client, admin, sam, kim } = await withAccounts();

        const tv     = client('192.168.1.30');
        const samId  = (await sam.call('GET', '/api/v1/me')).json.user.id;
        const asked  = await tv.call('POST', '/api/v1/tv/link', { userId: samId, name: 'LG TV (webOS)' });
        const secret = asked.json.secret;

        expect(asked.status).toBe(201);
        expect(asked.json.code).toMatch(/^[A-Z0-9]{3}$/);
        expect((await tv.call('GET', `/api/v1/tv/link/${secret}`)).json.status).toBe('pending');

        // Sam and the admin see it; Kim doesn't, and can't answer it.
        const shown = (await sam.call('GET', '/api/v1/tv/requests')).json.requests;

        expect(shown).toHaveLength(1);
        expect(shown[0]).toMatchObject({ code: asked.json.code, name: 'LG TV (webOS)', user: { displayName: 'sam' } });
        expect((await admin.call('GET', '/api/v1/tv/requests')).json.requests).toHaveLength(1);
        expect((await kim.call('GET', '/api/v1/tv/requests')).json.requests).toEqual([]);
        expect((await kim.call('POST', `/api/v1/tv/requests/${shown[0].id}`, { allow: true })).status).toBe(403);
        expect((await sam.call('POST', `/api/v1/tv/requests/${shown[0].id}`, { allow: 'yes' })).status).toBe(400);

        expect(
            (await sam.call('POST', `/api/v1/tv/requests/${shown[0].id}`, { allow: true, name: 'Lounge TV' })).status,
        ).toBe(204);
        expect((await sam.call('GET', '/api/v1/tv/requests')).json.requests).toEqual([]);

        const allowed = await tv.call('GET', `/api/v1/tv/link/${secret}`);

        expect(allowed.json.status).toBe('allowed');
        expect(allowed.headers.get('set-cookie')).toContain(`Max-Age=${400 * 86_400}`);
        expect((await tv.call('GET', '/api/v1/me')).json.user.username).toBe('sam');
        // Handed over once: asking again finds nothing.
        expect((await client().call('GET', `/api/v1/tv/link/${secret}`)).json.status).toBe('expired');

        const sessions = (await sam.call('GET', '/api/v1/me/sessions')).json;

        expect(sessions.some((x: { kind: string; name: string }) => x.kind === 'device' && x.name === 'Lounge TV'))
            .toBe(true);

        // Switching account ends the TV's session.
        await tv.call('POST', '/api/v1/auth/logout');
        expect((await sam.call('GET', '/api/v1/me/sessions')).json.some((x: { kind: string }) => x.kind === 'device'))
            .toBe(false);
    });

    test('a denied TV is told so; a TV asking again replaces its request; few may wait at once', async () => {
        const { client, admin, sam } = await withAccounts();

        const samId = (await sam.call('GET', '/api/v1/me')).json.user.id;
        const tv    = client('192.168.1.30');

        await tv.call('POST', '/api/v1/tv/link', { userId: samId });

        const secret = (await tv.call('POST', '/api/v1/tv/link', { userId: samId })).json.secret;
        const shown  = (await admin.call('GET', '/api/v1/tv/requests')).json.requests;

        expect(shown).toHaveLength(1);
        expect((await admin.call('POST', `/api/v1/tv/requests/${shown[0].id}`, { allow: false })).status).toBe(204);
        expect((await tv.call('GET', `/api/v1/tv/link/${secret}`)).json.status).toBe('denied');
        expect((await tv.call('GET', '/api/v1/me')).json.kind).toBe('guest');
        expect((await admin.call('POST', `/api/v1/tv/requests/${shown[0].id}`, { allow: true })).json.code).toBe(
            'tvRequestGone',
        );
        expect((await tv.call('POST', '/api/v1/tv/link', { userId: 999 })).json.code).toBe('noAccount');

        for (let i = 0; i < 5; i++) {
            expect((await client(`192.168.1.${40 + i}`).call('POST', '/api/v1/tv/link', { userId: samId })).status)
                .toBe(201);
        }

        const sixth = await client('192.168.1.50').call('POST', '/api/v1/tv/link', { userId: samId });

        expect(sixth.status).toBe(429);
        expect(sixth.json.code).toBe('tvTooMany');
    });
});

describe('saved videos', () => {
    test('a finished video leaves Watch later when the viewer leaves it, if they want that', async () => {
        const { adminClient } = setupApp();
        const c               = await adminClient();
        const later           = '/api/v1/me/playlists/watch-later';
        const count           = async () => (await c.call('GET', later)).json.items.length;
        const report          = (b: object) =>
            c.call('POST', '/api/v1/history/ebeNeQFUMa0', { position: 580, duration: 600, ...b });

        await c.call('PATCH', '/api/v1/me/settings', { 'show.library': true });
        await c.call('PUT', `${later}/items/ebeNeQFUMa0`, {
            title:       'Octopus',
            channelId:   'UCwmZiChSryoWQCZMIQezgTg',
            channelName: 'BBC',
            duration:    600,
        });
        await report({ finished: true, left: true });
        expect(await count()).toBe(1); // off unless asked for

        // With neither history nor resume on: nothing else is kept.
        await c.call('PATCH', '/api/v1/me/settings', { 'playback.removeWatched': true });
        await report({ finished: true });
        await report({ left: true });
        expect(await count()).toBe(1);
        expect((await report({ finished: true, left: true })).status).toBe(204);
        expect(await count()).toBe(0);
        expect((await c.call('GET', later)).json.finished).toBeUndefined();
        expect((await c.call('DELETE', `${later}/items`)).status).toBe(400);
        expect((await c.call('DELETE', `${later}/items?what=finished`)).json).toEqual({ removed: 0 });
    });

    test("a saved video missing its length or channel gets them looked up; a full one does not", async () => {
        const asked: string[] = [];
        const { adminClient } = setupApp(undefined, {
            video: async (id: string) => {
                asked.push(id);

                return { id, title: 'x', duration: 235, channel: { id: 'UCwmZiChSryoWQCZMIQezgTg', name: 'BBC' } };
            },
        } as unknown as Partial<ContentService>);
        const c     = await adminClient();
        const items = '/api/v1/me/playlists/watch-later/items';

        await c.call('PATCH', '/api/v1/me/settings', {
            'show.library':     true,
            'show.duration':    true,
            'show.channelName': true,
        });
        expect((await c.call('PUT', `${items}/ebeNeQFUMa0`, { title: 'Octopus' })).status).toBe(204);
        expect(
            (
                await c.call('PUT', `${items}/J6DHc9VoWig`, {
                    title:       'Whole',
                    channelId:   'UCaaaaaaaaaaaaaaaaaaaaaa',
                    channelName: 'Someone',
                    duration:    10,
                })
            ).status,
        ).toBe(204);
        await Bun.sleep(5);
        expect(asked).toEqual(['ebeNeQFUMa0']);
        expect((await c.call('GET', '/api/v1/me/playlists/watch-later')).json.items).toMatchObject([
            { title: 'Octopus', duration: 235, channel: { name: 'BBC' } },
            { title: 'Whole', duration: 10, channel: { name: 'Someone' } },
        ]);
    });

    test('copies a YouTube playlist; again, adds what is new to the same copy', async () => {
        const video = (id: string) => ({
            type: 'video',
            id,
            title:    `Video ${id}`,
            duration: 60,
            channel:  { id: 'UCwmZiChSryoWQCZMIQezgTg', name: 'BBC' },
        });
        let videos = [video('aaaaaaaaaaa'), video('bbbbbbbbbbb')];
        const { adminClient } = setupApp(undefined, {
            wholePlaylist: async (id: string) => {
                if (id === 'PLprivate0000') {
                    throw new StreamError('not found on YouTube', 404, true, 'notOnYouTube');
                }

                return { title: 'Series', videos: id === 'PLempty000000' ? [] : videos };
            },
        } as unknown as Partial<ContentService>);
        const c    = await adminClient();
        const copy = (url: string) => c.call('POST', '/api/v1/me/playlists/import', { url });

        await c.call('PATCH', '/api/v1/me/settings', { 'show.library': true });

        const first = await copy('https://www.youtube.com/playlist?list=PLseries00000&si=x');

        expect(first.json).toMatchObject({ playlist: { name: 'Series', count: 2 }, found: 2, added: 2 });

        // Renamed here, and longer on YouTube: the same copy, with the new one at its end.
        const { id } = first.json.playlist;

        await c.call('PATCH', `/api/v1/me/playlists/${id}`, { name: 'Mine' });
        videos = [video('ccccccccccc'), ...videos];
        expect((await copy('https://youtu.be/aaaaaaaaaaa?list=PLseries00000')).json).toMatchObject({
            playlist: { id, name: 'Mine', count: 3 },
            found:    3,
            added:    1,
        });
        expect((await c.call('GET', `/api/v1/me/playlists/${id}`)).json.items.map((v: { id: string }) => v.id)).toEqual(
            ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc'],
        );

        // Another playlist of the same name is a copy of its own.
        expect((await copy('PLanother0000')).json.playlist.id).not.toBe(id);

        const before = (await c.call('GET', '/api/v1/me/playlists')).json.length;

        for (const [url, code] of [
            ['https://www.youtube.com/watch?v=aaaaaaaaaaa', 'playlistLink'],
            ['http://nas:8095/playlist?list=my-watch-later', 'playlistLink'],
            ['https://www.youtube.com/playlist?list=WL', 'playlistPrivate'],
            ['PLprivate0000', 'playlistPrivate'],
            ['PLempty000000', 'playlistEmpty'],
        ] as const) {
            expect((await copy(url)).json.code).toBe(code);
        }

        expect((await c.call('GET', '/api/v1/me/playlists')).json).toHaveLength(before);
    });
});

describe('presets', () => {
    const PRESET = '/api/v1/me/preset';

    test('a new account is asked once how to start out, a child never', async () => {
        const { adminClient, client } = setupApp();

        const admin = await adminClient();

        expect((await admin.call('GET', '/api/v1/me')).json.welcome).toBe(true);
        expect((await admin.call('POST', PRESET, { preset: 'minimal' })).status).toBe(200);
        expect((await admin.call('GET', '/api/v1/me')).json.welcome).toBeUndefined();

        await admin.call('POST', '/api/v1/admin/users', { username: 'kid', password: 'password1', role: 'child' });

        const kid = client();

        await kid.call('POST', '/api/v1/auth/login', { username: 'kid', password: 'password1' });
        expect((await kid.call('GET', '/api/v1/me')).json.welcome).toBeUndefined();
    });

    test('"youtube" shows more, records only if asked, and "minimal" takes it back', async () => {
        const { adminClient } = setupApp();
        const admin           = await adminClient();
        const more            = (await admin.call('POST', PRESET, { preset: 'youtube' })).json;

        expect(more.values).toMatchObject({
            'show.related': true, 'show.comments': 'collapsed', 'privacy.history': false, 'privacy.resume': false,
        });
        await admin.call('PATCH', '/api/v1/me/settings', { 'appearance.theme': 'dark' });

        const less = (await admin.call('POST', PRESET, { preset: 'minimal', record: true })).json;

        expect(less.values).toMatchObject({
            'show.related': false, 'show.comments': 'hidden', 'privacy.history': true, 'appearance.theme': 'dark',
        });
    });

    test('leaves locked settings alone, and guests and unknown presets are refused', async () => {
        const { adminClient, client } = setupApp();

        const admin = await adminClient();

        await admin.call('PATCH', '/api/v1/admin/users/1/locks', { 'show.shorts': false, 'privacy.history': false });

        const r = (await admin.call('POST', PRESET, { preset: 'youtube', record: true })).json;

        expect(r.values).toMatchObject({ 'show.shorts': false, 'privacy.history': false, 'privacy.resume': true });
        expect((await admin.call('POST', PRESET, { preset: 'other' })).status).toBe(400);
        expect((await client().call('POST', PRESET, { preset: 'youtube' })).status).toBe(401);
    });
});
