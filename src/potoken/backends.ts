// Where PO token minters come from. The manager (manager.ts) judges minters by YouTube's verdicts
// and rate-limits them; a backend only opens one, mints with it, and closes it.
//
//   WorkerBackend   BotGuard in jsdom, in a worker of this process. Needs nothing else, but YouTube
//                   has rejected its attestations since about December 2026.
//   ServiceBackend  BotGuard in a real Chrome tab, run by a browser service (the Patchright
//                   "Dockerised Chrome API", /youtube/minters routes). Its attestations pass.
import { getYouTubeProxy } from '../net.ts';
import { MINTER_WORKER }   from '../workers.ts';

import type { WorkerRequest, WorkerResponse } from './worker.ts';

/** A minter that is ready: the visitor data its tokens are bound to, how long it lasts, and how to mint and close. */
export interface OpenedMinter {
    visitorData: string;
    ttlSecs:     number;
    /** Length of its integrity token: a rough guide to YouTube's opinion of the attestation. */
    itLength:    number;
    mint(videoId: string): Promise<{ bytes: Uint8Array; websafe: string }>;
    close(): void;
}

/** Somewhere minters come from. */
export interface MinterBackend {
    /** For logs and /api/v0/status. */
    readonly name:          'jsdom' | 'browser service';
    /** How long opening may take, including the attestation. */
    readonly openTimeoutMs: number;
    /** `fresh`: the last minter was rejected; start from a new visitor identity if the backend can. */
    open(options: { fresh: boolean }): Promise<OpenedMinter>;
}

/** The minter is gone (closed or expired at the service, or its browser restarted): replace it. */
export class MinterGoneError extends Error {}

/**
 * Nothing answered at the browser service's address, or the address doesn't resolve: no minter was opened, and nothing
 * reached YouTube, so it isn't one of the minters the rate limit counts.
 */
export class ServiceUnreachableError extends Error {}

// ---------------------------------------------------------------------------------------------

/**
 * Minters attested with BgUtils and jsdom in a worker. YouTube has been rejecting these tokens; kept as the default for
 * setups without a browser service.
 */
export class WorkerBackend implements MinterBackend {
    readonly name = 'jsdom';
    readonly openTimeoutMs = 30_000;

    /**
     * Starts a worker and attests in it.
     *
     * @return {Promise<OpenedMinter>}
     *
     * @throws {StreamError} When attestation fails
     */
    open(): Promise<OpenedMinter> {
        const worker = new Worker(MINTER_WORKER);
        const pending = new Map<
            number,
            { resolve: (t: { bytes: Uint8Array; websafe: string }) => void; reject: (e: Error) => void }
        >();
        let nextId = 0;
        let closed = false;
        const close = () => {
            if (closed) {
                return;
            }

            closed = true;
            worker.terminate();

            for (const job of pending.values()) {
                job.reject(new MinterGoneError('the minter was closed'));
            }

            pending.clear();
        };

        return new Promise<OpenedMinter>((resolve, reject) => {
            worker.onerror = (event) => {
                close();
                reject(new Error(event.message || 'the minter worker failed'));
            };
            worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
                const msg = event.data;

                if (msg.type === 'ready') {
                    resolve({
                        visitorData: msg.visitorData,
                        ttlSecs:     msg.ttlSecs,
                        itLength:    msg.itLength,
                        close,
                        mint: (videoId) =>
                            new Promise((resolveMint, rejectMint) => {
                                if (closed) {
                                    return rejectMint(new MinterGoneError('the minter was closed'));
                                }

                                const id = ++nextId;

                                pending.set(id, { resolve: resolveMint, reject: rejectMint });
                                worker.postMessage({ type: 'mint', id, videoId } satisfies WorkerRequest);
                            }),
                    });
                } else if (msg.type === 'init-error') {
                    close();
                    reject(new Error(msg.message));
                } else if (msg.type === 'minted' || msg.type === 'mint-error') {
                    const job = pending.get(msg.id);

                    if (!job) {
                        return;
                    }

                    pending.delete(msg.id);

                    if (msg.type === 'minted') {
                        job.resolve({ bytes: msg.token, websafe: msg.websafe });
                    } else {
                        job.reject(new Error(msg.message));
                    }
                }
            };
            worker.postMessage({ type: 'init', proxy: getYouTubeProxy() } satisfies WorkerRequest);
        }).catch((err) => {
            close(); // e.g. the manager's timeout: don't leave the worker running

            throw err;
        });
    }
}

// ---------------------------------------------------------------------------------------------

/** The fetch error codes for a service that isn't there: refused, or a name that doesn't resolve. */
const UNREACHABLE_CODES = new Set<unknown>(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

const SERVICE_OPEN_TIMEOUT_MS = 120_000; // first use launches Chrome, then loads youtube.com
const SERVICE_CALL_TIMEOUT_MS = 15_000;

/** Minters attested in a real Chrome tab by a browser service (such as Patchright), over its HTTP API. */
export class ServiceBackend implements MinterBackend {
    readonly name = 'browser service';
    readonly openTimeoutMs = SERVICE_OPEN_TIMEOUT_MS;
    private readonly base: string;

    /**
     * Creates the backend.
     *
     * @param {string} url     The service's address
     * @param {string} [token] The service's API token, if it needs one
     */
    constructor(
        url: string,
        private readonly token?: string,
    ) {
        this.base = url.replace(/\/+$/, '');
    }

    /**
     * Which minters the service has open; for `--doctor`. Throws with a readable message.
     *
     * @return {Promise<Array<{ id: string; integrityTokenLength: number; expiresInSecs: number }>>}
     */
    async list(): Promise<Array<{ id: string; integrityTokenLength: number; expiresInSecs: number }>> {
        const body = (await this.call('GET', '/youtube/minters', undefined, SERVICE_CALL_TIMEOUT_MS)) as {
            minters?: [];
        };

        if (!Array.isArray(body.minters)) {
            throw new Error('the service answered, but has no YouTube minters (an older version?)');
        }

        return body.minters;
    }

    /**
     * Asks the service to open a minter.
     *
     * @param {{ fresh: boolean }} options `fresh`: use a new browser profile (after a rejection)
     *
     * @return {Promise<OpenedMinter>}
     *
     * @throws {StreamError} When the service fails or refuses the token
     */
    async open({ fresh }: { fresh: boolean }): Promise<OpenedMinter> {
        const r = (await this.call('POST', '/youtube/minters', { fresh }, SERVICE_OPEN_TIMEOUT_MS)) as {
            id?:                   string;
            visitorData?:          string;
            ttlSecs?:              number;
            integrityTokenLength?: number;
        };

        if (!r.id || !r.visitorData) {
            throw new Error('the browser service sent an unexpected answer');
        }

        const id   = encodeURIComponent(r.id);
        let closed = false;

        return {
            visitorData: r.visitorData,
            ttlSecs:     Number(r.ttlSecs) || 43_200,
            itLength:    Number(r.integrityTokenLength) || 0,
            mint: async (videoId) => {
                if (closed) {
                    throw new MinterGoneError('the minter was closed');
                }

                const m = (await this.call(
                    'POST',
                    `/youtube/minters/${id}/mint`,
                    { contentBinding: videoId },
                    SERVICE_CALL_TIMEOUT_MS,
                )) as { poToken?: string };

                if (!m.poToken) {
                    throw new Error('the browser service sent no token');
                }

                return { bytes: fromWebsafe(m.poToken), websafe: m.poToken };
            },
            close: () => {
                if (closed) {
                    return;
                }

                closed = true;
                this.call('DELETE', `/youtube/minters/${id}`, undefined, SERVICE_CALL_TIMEOUT_MS).catch(() => {});
            },
        };
    }

    /**
     * Calls the service's API.
     *
     * @param {string}  method    The HTTP method
     * @param {string}  path      The path under the service's address
     * @param {unknown} body      Sent as JSON, if not undefined
     * @param {number}  timeoutMs How long to wait
     *
     * @return {Promise<unknown>} The parsed response, or null when empty
     *
     * @throws {MinterGoneError} When the service no longer has the minter (404)
     * @throws {StreamError} For any other failure
     */
    private async call(method: string, path: string, body: unknown, timeoutMs: number): Promise<unknown> {
        const headers: Record<string, string> = {};

        if (this.token) {
            headers.authorization = `Bearer ${this.token}`;
        }

        if (body !== undefined) {
            headers['content-type'] = 'application/json';
        }

        let res: Response;

        try {
            // Not through the YouTube proxy: the service is ours, usually on the same machine.
            res = await fetch(this.base + path, {
                method,
                headers,
                body:   body === undefined ? undefined : JSON.stringify(body),
                signal: AbortSignal.timeout(timeoutMs),
            });
        } catch (err) {
            const e    = err as Error & { code?: unknown };
            const Kind = UNREACHABLE_CODES.has(e.code) ? ServiceUnreachableError : Error;

            throw new Kind(unreachable(this.base, e));
        }

        if (res.status === 404 && path !== '/youtube/minters') {
            throw new MinterGoneError('the browser service no longer has this minter');
        }

        const text = await res.text();

        if (res.status === 401) {
            throw new Error('the browser service refused the token (check UTUBE_POTOKEN_SERVICE_TOKEN)');
        }

        if (!res.ok) {
            throw new Error(`the browser service answered HTTP ${res.status}: ${text.trim().slice(0, 200)}`);
        }

        return text ? JSON.parse(text) : {};
    }
}

/**
 * Why the browser service couldn't be reached, worded so the address can be checked. Compose's own address (the host
 * `browser`) also gets how μTube's compose file starts it, as that's the usual reason it isn't there.
 *
 * @param {string}                     base The service's address
 * @param {Error & { code?: unknown }} err  What fetch threw
 *
 * @return {string}
 */
export function unreachable(base: string, err: Error & { code?: unknown }): string {
    let why: string;

    if (err.code === 'ECONNREFUSED') {
        why = `nothing answered at ${base} (connection refused)`;
    } else if (UNREACHABLE_CODES.has(err.code)) {
        why = `the browser service's address ${base} doesn't resolve (no such host)`;
    } else {
        return `the browser service at ${base} did not answer: ${err.message}`;
    }

    why += ': is the browser service running, and is this its address?';

    if (URL.parse(base)?.hostname === 'browser') {
        why +=
            " With μTube's compose file, the browser container only starts when .env has" +
            ' COMPOSE_PROFILES=browser, and its address is http://browser:3000.';
    }

    return why;
}

/**
 * Decodes web-safe base64.
 *
 * @param {string} s The text
 *
 * @return {Uint8Array}
 */
function fromWebsafe(s: string): Uint8Array {
    const b64 = s.replace(/-/g, '+').replace(/_/g, '/');

    return Uint8Array.from(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '=')), (c) => c.charCodeAt(0));
}
