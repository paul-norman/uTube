import { afterAll, describe, expect, setSystemTime, test } from 'bun:test';

import os             from 'node:os';
import { loadConfig } from '../src/config.ts';

import {
    MinterGoneError,
    ServiceBackend,
    ServiceUnreachableError,
    unreachable,
    type MinterBackend,
    type OpenedMinter,
} from '../src/potoken/backends.ts';

import { MinterManager }               from '../src/potoken/manager.ts';
import { StreamService }               from '../src/streams/service.ts';
import { StreamError, type StreamSet } from '../src/streams/types.ts';

/** A backend whose minters are plain objects; records what it was asked. */
/** What the fake backend recorded about one minter it opened. */
interface OpenedRecord {
    fresh:  boolean;
    closed: boolean;
    gone:   boolean;
}

/**
 * A backend whose minters are plain objects; it records what it was asked.
 *
 * @param {number[]} [itLengths=[]] The integrity token length each new minter reports, in order
 *
 * @return {{ backend: MinterBackend; opened: OpenedRecord[] }}
 */
function fakeBackend(itLengths: number[] = []): { backend: MinterBackend; opened: OpenedRecord[] } {
    const opened: OpenedRecord[] = [];
    const backend: MinterBackend = {
        name:          'browser service',
        openTimeoutMs: 1000,
        async open({ fresh }) {
            const rec = { fresh, closed: false, gone: false };

            opened.push(rec);

            const n = opened.length;
            const minter: OpenedMinter = {
                visitorData: `visitor-${n}`,
                ttlSecs:     43_200,
                itLength:    itLengths[n - 1] ?? 84,
                mint: async (videoId) => {
                    if (rec.gone) {
                        throw new MinterGoneError('gone');
                    }

                    return { bytes: new Uint8Array([n]), websafe: `${n}:${videoId}` };
                },
                close: () => {
                    rec.closed = true;
                },
            };

            return minter;
        },
    };

    return { backend, opened };
}

describe('MinterManager with a backend', () => {
    test('an absent browser service is asked again after 30 s, without using up the minter limit', async () => {
        const { backend, opened } = fakeBackend();
        const realOpen            = backend.open.bind(backend);
        let tries                 = 0;
        let start                 = Date.now();

        backend.open = async (options) => {
            tries++;

            if (tries <= 8) {
                throw new ServiceUnreachableError('nothing answered at http://browser:3010 (connection refused)');
            }

            return realOpen(options);
        };

        const m = new MinterManager(backend);

        try {
            for (let i = 1; i <= 8; i++) {
                setSystemTime(start);
                await expect(m.acquire()).rejects.toThrow(
                    'could not create a PO token minter: nothing answered at http://browser:3010',
                );
                // Within the pause: the same error at once, and the service isn't asked.
                setSystemTime(start + 29_000);
                await expect(m.acquire()).rejects.toThrow(/nothing answered at http:\/\/browser:3010/);
                expect(tries).toBe(i);
                start += 31_000;
            }

            // Eight tries in four minutes, more than the six minters allowed in ten: none of them counted.
            setSystemTime(start);
            expect((await m.acquire()).generation).toBe(9);
            expect(opened).toHaveLength(1);
        } finally {
            setSystemTime();
            m.stop();
        }
    });

    test('opens one minter, mints with it, and keeps it once YouTube says 1', async () => {
        const { backend, opened } = fakeBackend();
        const m                   = new MinterManager(backend);
        const info                = await m.acquire();

        expect(info).toEqual({ generation: 1, visitorData: 'visitor-1' });
        expect(opened[0]!.fresh).toBe(false);
        expect((await m.mintFor(1, 'abc')).websafe).toBe('1:abc');
        m.reportVerdict(1, '2');
        m.reportVerdict(1, '1');
        expect(m.status()).toMatchObject({ state: 'good', backend: 'browser service', integrityTokenLength: 84 });
        expect((await m.acquire()).generation).toBe(1);
        expect(opened).toHaveLength(1);
        m.stop();
        expect(opened[0]!.closed).toBe(true);
    });

    test('a first verdict of 3 replaces the minter with a fresh identity', async () => {
        const { backend, opened } = fakeBackend();

        const m = new MinterManager(backend);

        await m.acquire();
        m.reportVerdict(1, '3');

        const next = await m.acquire();

        expect(next.generation).toBe(2);
        expect(opened[1]!.fresh).toBe(true);
        expect(m.isUsable(1)).toBe(false);
        m.stop();
    });

    test('a minter the service lost is replaced without counting as a rejection', async () => {
        const { backend, opened } = fakeBackend();

        const m = new MinterManager(backend);

        await m.acquire();
        opened[0]!.gone = true;
        await expect(m.mintFor(1, 'abc')).rejects.toBeInstanceOf(StreamError);
        expect(m.status()).toMatchObject({ state: 'failed', rejectionsInARow: 0 });

        const next = await m.acquire();

        expect(next.generation).toBe(2);
        expect(opened[1]!.fresh).toBe(false);
        m.stop();
    });

    test('an integrity token of length 92 is dropped at birth', async () => {
        const { backend, opened } = fakeBackend([92]);

        const m = new MinterManager(backend);

        await expect(m.acquire()).rejects.toThrow(/rejecting the PO tokens/);
        expect(opened[0]!.closed).toBe(true);
        expect(m.status()).toMatchObject({ state: 'bad', rejectionsInARow: 1 });
        m.stop();
    });
});

describe('ServiceBackend', () => {
    const seen: string[] = [];
    const minters        = new Set<string>();
    const server = Bun.serve({
        port:     0,
        hostname: '127.0.0.1',
        async fetch(req) {
            const url  = new URL(req.url);
            const auth = req.headers.get('authorization') ?? '-';
            const body = req.method === 'POST' ? await req.text() : '';

            seen.push(`${req.method} ${url.pathname} ${auth} ${body}`.trim());

            if (req.headers.get('authorization') !== 'Bearer s3cret') {
                return new Response('Unauthorised\n', { status: 401 });
            }

            if (url.pathname === '/youtube/minters' && req.method === 'GET') {
                return Response.json({
                    minters: [...minters].map((id) => ({ id, integrityTokenLength: 84, expiresInSecs: 100 })),
                });
            }

            if (url.pathname === '/youtube/minters' && req.method === 'POST') {
                minters.add('m1');

                return Response.json(
                    { id: 'm1', visitorData: 'Cgt2aXNpdG9y', ttlSecs: 43_200, integrityTokenLength: 84 },
                    { status: 201 },
                );
            }

            const id = url.pathname.split('/')[3]!;

            if (!minters.has(id)) {
                return new Response('No such minter\n', { status: 404 });
            }

            if (req.method === 'DELETE') {
                minters.delete(id);

                return new Response(null, { status: 204 });
            }

            return Response.json({ poToken: 'AQID_-8' }); // bytes 1 2 3 255 239 (websafe, unpadded)
        },
    });

    afterAll(() => server.stop(true));

    const base = `http://127.0.0.1:${server.port}/`;

    test('opens, mints, lists and closes, sending the token', async () => {
        const backend = new ServiceBackend(base, 's3cret');
        const m       = await backend.open({ fresh: true });

        expect(m).toMatchObject({ visitorData: 'Cgt2aXNpdG9y', ttlSecs: 43_200, itLength: 84 });

        const t = await m.mint('dQw4w9WgXcQ');

        expect([...t.bytes]).toEqual([1, 2, 3, 255, 239]);
        expect(t.websafe).toBe('AQID_-8');
        expect(await backend.list()).toHaveLength(1);
        m.close();
        await Bun.sleep(50);
        expect(await backend.list()).toHaveLength(0);
        await expect(m.mint('x')).rejects.toBeInstanceOf(MinterGoneError);
        expect(seen).toContain('POST /youtube/minters Bearer s3cret {"fresh":true}');
        expect(seen).toContain('POST /youtube/minters/m1/mint Bearer s3cret {"contentBinding":"dQw4w9WgXcQ"}');
    });

    test('a minter the service no longer has is reported as gone', async () => {
        const backend = new ServiceBackend(base, 's3cret');
        const m       = await backend.open({ fresh: false });

        minters.clear(); // e.g. the browser restarted
        await expect(m.mint('abc')).rejects.toBeInstanceOf(MinterGoneError);
    });

    test('a wrong token or no service gives a readable error', async () => {
        await expect(new ServiceBackend(base, 'wrong').list()).rejects.toThrow(/refused the token/);
        await expect(new ServiceBackend('http://127.0.0.1:1').list()).rejects.toThrow(
            /nothing answered at http:\/\/127\.0\.0\.1:1 \(connection refused\): is the browser service running/,
        );
        await expect(new ServiceBackend('http://127.0.0.1:1').list()).rejects.toBeInstanceOf(ServiceUnreachableError);
    });

    test('an unreachable service is worded for its address, with the compose hint only for compose', () => {
        const refused = Object.assign(new Error('Unable to connect'), { code: 'ECONNREFUSED' });
        const unknown = Object.assign(new Error('getaddrinfo ENOTFOUND browser'), { code: 'ENOTFOUND' });

        expect(unreachable('http://10.0.0.5:3000', refused)).toBe(
            'nothing answered at http://10.0.0.5:3000 (connection refused): is the browser service running, and is ' +
                'this its address?',
        );
        expect(unreachable('https://browser:3010', refused)).toContain('COMPOSE_PROFILES=browser');
        expect(unreachable('http://browser:3000', unknown)).toMatch(/^the browser service's address .* doesn't resolve \(no such host\)/);
        expect(unreachable('http://browser:3000', unknown)).toContain('its address is http://browser:3000.');
        expect(unreachable('http://10.0.0.5:3000', new DOMException('The operation timed out.', 'TimeoutError'))).toBe(
            'the browser service at http://10.0.0.5:3000 did not answer: The operation timed out.',
        );
    });
});

describe('options', () => {
    test('source order and PO token service', () => {
        const c = loadConfig(['--source-order', 'sabr-first', '--potoken-service', 'http://127.0.0.1:3000'], {
            UTUBE_POTOKEN_SERVICE_TOKEN: 'tok',
        });

        expect(c).toMatchObject({
            sourceOrder:         'sabr-first',
            potokenService:      'http://127.0.0.1:3000',
            potokenServiceToken: 'tok',
        });

        const d = loadConfig([], {});

        expect(d.sourceOrder).toBe('direct-first');
        expect(d.potokenService).toBeUndefined();
        expect(
            loadConfig([], { UTUBE_SOURCE_ORDER: 'sabr-first', UTUBE_POTOKEN_SERVICE: 'https://chrome.lan' }),
        ).toMatchObject({ sourceOrder: 'sabr-first', potokenService: 'https://chrome.lan' });
        expect(() => loadConfig(['--source-order', 'random'], {})).toThrow(/source order/);
        expect(() => loadConfig(['--potoken-service', 'chrome:3000'], {})).toThrow(/PO token service/);
    });
});

describe('source order', () => {
    const set = (source: 'plain' | 'sabr') => ({ videoId: 'abcdefghijk', source }) as unknown as StreamSet;
    const service = (sourceOrder: 'direct-first' | 'sabr-first', sabrFails: boolean) => {
        const svc = new StreamService({
            sessions: {} as never,
            minters:  {} as never,
            cacheDir: `${os.tmpdir()}/utube-order-${process.pid}`,
            sourceOrder,
        });
        const calls: string[] = [];

        Object.assign(svc, {
            getPlain: async () => {
                calls.push('plain');

                return set('plain');
            },
            getSabr: async () => {
                calls.push('sabr');

                if (sabrFails) {
                    throw new StreamError('SABR is unavailable right now', 503);
                }

                return { set: set('sabr') };
            },
        });

        return { svc, calls };
    };

    test('direct-first plays plain URLs without touching SABR', async () => {
        const { svc, calls } = service('direct-first', false);

        expect((await svc.streamSet('abcdefghijk', 'auto')).source).toBe('plain');
        expect(calls).toEqual(['plain']);
        svc.close();
    });

    test('sabr-first uses SABR, and falls back to plain URLs when it fails', async () => {
        const ok = service('sabr-first', false);

        expect((await ok.svc.streamSet('abcdefghijk', 'auto')).source).toBe('sabr');
        expect(ok.calls).toEqual(['sabr']);
        ok.svc.close();

        const failing = service('sabr-first', true);

        expect((await failing.svc.streamSet('abcdefghijk', 'auto')).source).toBe('plain');
        expect(failing.calls).toEqual(['sabr', 'plain']);
        failing.svc.close();
    });
});
