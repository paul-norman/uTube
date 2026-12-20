// Keeps one BotGuard minter and judges it by YouTube's own verdict. Minters come from a backend
// (backends.ts): jsdom in a worker, or a real Chrome tab in a browser service.
//
// A minter is good or bad from birth. YouTube's
// STREAM_PROTECTION_STATUS for a minter's tokens decides: 2 means "pending" and is ignored;
// the first 1 keeps the minter, a first 3 replaces it at once. A good minter that later gets
// 3 rejections in a row is replaced too. Minters are also renewed before their integrity token expires (~12 h).
// Replacements are rate-limited so an outage can't turn into a stream of attestations.
import { MINTER_WORKER } from '../workers.ts';
import { logger }        from '../log.ts';
import { stats }         from '../stats.ts';
import { StreamError }   from '../streams/types.ts';

import {
    MinterGoneError,
    ServiceUnreachableError,
    WorkerBackend,
    type MinterBackend,
    type OpenedMinter,
} from './backends.ts';

import type { WorkerRequest, WorkerResponse } from './worker.ts';

const log = logger('potoken');

const MINT_TIMEOUT_MS          = 10_000;
const RENEW_BEFORE_EXPIRY_MS   = 15 * 60_000;
const MAX_CREATIONS_PER_WINDOW = 6; // hard ceiling, whatever the verdicts
const CREATION_WINDOW_MS       = 10 * 60_000;
const BAD_STREAK_LIMIT         = 3;
/** How long a browser service that wasn't there isn't asked again: requests meanwhile get its error at once. */
const UNREACHABLE_PAUSE_MS     = 30_000;
// After consecutive rejections: one immediate retry, then pause SABR for longer and longer.
// Many rejections in a row usually mean YouTube distrusts attestations from this address for
// a while, and more attempts only make that worse.
const REJECTION_COOLDOWNS_MS   = [0, 2 * 60_000, 10 * 60_000, 30 * 60_000];
/**
 * Integrity tokens of this length have been rejected by YouTube every time (jsdom here, and in
 * bgutil-ytdlp-pot-provider#285; good ones were 84 from real Chrome, 88 there). Such a minter is
 * dropped at birth: the stream would only wait ~50 s for YouTube's "rejected" verdict.
 */
const REJECTED_IT_LENGTH       = 92;

/** Where a minter stands: being opened, not yet judged by YouTube, judged good or bad, or failed to open. */
export type MinterState = 'starting' | 'unverified' | 'good' | 'bad' | 'failed';

/** The current minter (if any) and how the replacement limits stand, for the status page. */
export interface MinterStatus {
    /** `none` before the first minter has been asked for. */
    state:                 MinterState | 'none';
    backend:               MinterBackend['name'];
    creationsLast10Min:    number;
    rejectionsInARow:      number;
    generation?:           number;
    ageSecs?:              number;
    expiresInSecs?:        number;
    /** YouTube's verdicts on this minter's tokens so far, oldest first. */
    verdicts?:             string[];
    integrityTokenLength?: number;
    /** How long SABR is paused after repeated rejections. */
    pausedForSecs?:        number;
}

/** A usable minter: which one it is, and the visitor data its tokens are bound to. */
export interface MinterInfo {
    generation:  number;
    visitorData: string;
}

/** A video-bound PO token, raw and web-safe base64, and the minter that made it. */
export interface MintedToken {
    generation: number;
    bytes:      Uint8Array;
    websafe:    string;
}

/** The current minter and what YouTube has said about its tokens. */
interface Minter {
    generation:   number;
    /** Set once the backend has opened it. */
    handle?:      OpenedMinter;
    state:        MinterState;
    ready:        Promise<MinterInfo>;
    createdAt:    number;
    expiresAt:    number;
    visitorData?: string;
    badStreak:    number;
    verdicts:     string[];
    /** Length of its integrity token (see REJECTED_IT_LENGTH). */
    itLength:     number;
}

/**
 * A promise that rejects if the given one hasn't settled in time.
 *
 * @template T What the promise resolves to
 * @param {Promise<T>} promise The promise
 * @param {number}     ms      How long to wait
 * @param {string}     what    What's being waited for, for the error message
 *
 * @return {Promise<T>}
 *
 * @throws {StreamError} 503 when it times out
 */
function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
    let timer: Timer | undefined;

    return Promise.race([
        promise,
        new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
        }),
    ]).finally(() => clearTimeout(timer));
}

/**
 * Keeps one PO token minter, judges it by YouTube's verdicts, and replaces it when it's rejected or about to expire,
 * within rate limits.
 */
export class MinterManager {
    private current?: Minter;
    private generation = 0;
    private creations: number[] = [];
    private consecutiveRejections = 0;
    private cooldownUntil = 0;
    /** While the browser service isn't asked again after it couldn't be reached, and why it couldn't. */
    private unreachableUntil = 0;
    private unreachableWhy = '';
    private stopped = false;

    /**
     * Creates the manager; the first minter opens when first needed.
     *
     * @param {MinterBackend} [backend=new WorkerBackend()] Where minters come from: jsdom in a worker, or a browser
     *                                                      service
     */
    constructor(private readonly backend: MinterBackend = new WorkerBackend()) {}

    /**
     * A minter that isn't known to be bad, starting one if needed.
     *
     * @return {Promise<MinterInfo>}
     */
    async acquire(): Promise<MinterInfo> {
        const m = this.current;
        const usable =
            m &&
            (m.state === 'starting' || m.state === 'unverified' || m.state === 'good') &&
            Date.now() < m.expiresAt - RENEW_BEFORE_EXPIRY_MS;

        return usable
            ? m.ready
            : this.replace(
                m
                    ? `minter ${m.generation} ` +
                        `${m.state === 'good' || m.state === 'unverified' ? 'near expiry' : m.state}`
                    : 'first use',
            );
    }

    /**
     * Whether tokens from `generation` are still worth using (current, not rejected, not near expiry).
     *
     * @param {number} generation The minter
     *
     * @return {boolean}
     */
    isUsable(generation: number): boolean {
        const m = this.current;

        return (
            !!m &&
            m.generation === generation &&
            (m.state === 'unverified' || m.state === 'good') &&
            Date.now() < m.expiresAt - RENEW_BEFORE_EXPIRY_MS
        );
    }

    /**
     * Mint with a specific minter. Tokens only work with the session that minter's visitor data made.
     *
     * @param {number} generation The minter to use (the one the session belongs to)
     * @param {string} videoId    The video's ID
     *
     * @return {Promise<MintedToken>}
     *
     * @throws {StreamError} When that minter has been replaced or minting fails
     */
    async mintFor(generation: number, videoId: string): Promise<MintedToken> {
        const m = this.current;

        if (!m || !this.isUsable(generation)) {
            throw new StreamError(`minter ${generation} is no longer usable`, 503);
        }

        await m.ready;

        try {
            const token = await within(m.handle!.mint(videoId), MINT_TIMEOUT_MS, 'PO token mint');

            stats.potoken.tokensMinted++;

            return { generation, ...token };
        } catch (err) {
            if (err instanceof MinterGoneError && this.current === m && m.state !== 'bad') {
                // Not YouTube's verdict, so not a rejection: the next acquire() opens a new one.
                m.state = 'failed';
                log.warn('minter gone; it will be replaced', { generation, error: err.message });
            }

            throw new StreamError(`could not mint a PO token: ${(err as Error).message}`, 503);
        }
    }

    /**
     * YouTube's STREAM_PROTECTION_STATUS for a stream whose tokens came from `generation`.
     *
     * @param {number} generation The minter whose token was used
     * @param {string} status     YouTube's STREAM_PROTECTION_STATUS (1 good, 2 pending, 3 rejected)
     *
     * @return {void}
     */
    reportVerdict(generation: number, status: string): void {
        const m = this.current;

        if (!m || m.generation !== generation) {
            return;
        }

        if (m.verdicts.length < 20) {
            m.verdicts.push(status);
        }

        if (status === '2') {
            return; // attestation pending: YouTube hasn't decided yet
        }

        if (m.state === 'unverified') {
            if (status === '1') {
                m.state = 'good';
                this.consecutiveRejections = 0;
                stats.potoken.mintersGood++;
                log.info('minter verified by YouTube', { generation, status, integrityTokenLength: m.itLength });
            } else {
                this.markBad(m, `first verdict was ${status}`);
            }

            return;
        }

        if (m.state === 'good') {
            m.badStreak = status === '1' ? 0 : m.badStreak + 1;

            if (m.badStreak >= BAD_STREAK_LIMIT) {
                this.markBad(m, `${m.badStreak} bad verdicts in a row`);
            }
        }
    }

    /**
     * The current minter and the replacement limits, for the status page.
     *
     * @return {MinterStatus}
     */
    status(): MinterStatus {
        const m = this.current;

        return m
            ? {
                generation:           m.generation,
                state:                m.state,
                ageSecs:              Math.round((Date.now() - m.createdAt) / 1000),
                expiresInSecs:        Math.round((m.expiresAt - Date.now()) / 1000),
                verdicts:             m.verdicts,
                integrityTokenLength: m.itLength,
                backend:              this.backend.name,
                creationsLast10Min:   this.recentCreations(),
                rejectionsInARow:     this.consecutiveRejections,
                pausedForSecs:        Math.max(0, Math.round((this.cooldownUntil - Date.now()) / 1000)),
            }
            : {
                state:              'none',
                backend:            this.backend.name,
                creationsLast10Min: this.recentCreations(),
                rejectionsInARow:   this.consecutiveRejections,
            };
    }

    /**
     * Closes the current minter and opens no more (at shutdown).
     *
     * @return {void}
     */
    stop(): void {
        this.stopped = true;
        this.current?.handle?.close();
        this.current = undefined;
    }

    /**
     * How many minters were opened in the rate-limit window.
     *
     * @return {number}
     */
    private recentCreations(): number {
        const cutoff = Date.now() - CREATION_WINDOW_MS;

        this.creations = this.creations.filter((t) => t > cutoff);

        return this.creations.length;
    }

    /**
     * Marks a minter rejected and replaces it, unless SABR is now paused.
     *
     * @param {Minter} m      The minter
     * @param {string} reason Why, for the log
     *
     * @return {void}
     */
    private markBad(m: Minter, reason: string): void {
        if (this.noteRejection(m, reason)) {
            return;
        }

        log.warn('minter rejected by YouTube; replacing it', {
            generation: m.generation,
            reason,
            integrityTokenLength: m.itLength,
        });
        this.replace(reason).catch(() => {}); // errors surface to the next acquire()
    }

    /**
     * Count a rejected minter; returns true if SABR is now paused (escalating cool-downs).
     *
     * @param {Minter} m      The rejected minter
     * @param {string} reason Why, for the log
     *
     * @return {boolean}
     */
    private noteRejection(m: Minter, reason: string): boolean {
        m.state = 'bad';
        stats.potoken.mintersBad++;
        this.consecutiveRejections++;

        const cooldown =
            REJECTION_COOLDOWNS_MS[Math.min(this.consecutiveRejections - 1, REJECTION_COOLDOWNS_MS.length - 1)]!;

        if (cooldown <= 0) {
            return false;
        }

        this.cooldownUntil = Date.now() + cooldown;
        log.warn('repeated minter rejections; pausing SABR', {
            rejectionsInARow: this.consecutiveRejections,
            minutes:          cooldown / 60_000,
            reason,
            integrityTokenLength: m.itLength,
        });

        return true;
    }

    /**
     * Opens a new minter in place of the current one (one replacement at a time), within the rate limit.
     *
     * @param {string} reason Why, for the log
     *
     * @return {Promise<MinterInfo>}
     *
     * @throws {StreamError} When too many minters were opened recently, SABR is paused, or opening fails
     */
    private replace(reason: string): Promise<MinterInfo> {
        const old = this.current;

        if (old && old.state === 'starting') {
            return old.ready;
        }

        if (Date.now() < this.unreachableUntil) {
            return Promise.reject(new StreamError(`could not create a PO token minter: ${this.unreachableWhy}`, 503));
        }

        if (Date.now() < this.cooldownUntil) {
            const minutes = Math.ceil((this.cooldownUntil - Date.now()) / 60_000);

            return Promise.reject(
                new StreamError(
                    `SABR is paused for ~${minutes} min after YouTube rejected ${this.consecutiveRejections} PO ` +
                    `token minters in a row`,
                    503,
                ),
            );
        }

        if (this.recentCreations() >= MAX_CREATIONS_PER_WINDOW) {
            return Promise.reject(
                new StreamError(
                    'too many PO token minters were started in the last few minutes; try again in a few minutes',
                    503,
                ),
            );
        }

        const startedAt = Date.now();

        this.creations.push(startedAt);

        const generation = ++this.generation;
        const fresh      = old?.state === 'bad'; // rejected: a new visitor identity, if the backend can

        log.info('starting BotGuard minter', { generation, reason, backend: this.backend.name });
        stats.potoken.mintersCreated++;

        const m: Minter = {
            generation,
            state:     'starting',
            ready:     Promise.resolve({ generation, visitorData: '' }),
            createdAt: Date.now(),
            expiresAt: Number.POSITIVE_INFINITY,
            badStreak: 0,
            verdicts:  [],
            itLength:  0,
        };
        const opening = this.backend.open({ fresh });

        m.ready = within(opening, this.backend.openTimeoutMs, 'BotGuard attestation').then(
            (opened) => {
                if (this.stopped || m.state !== 'starting') {
                    opened.close();

                    throw new StreamError('the PO token minter was stopped', 503);
                }

                m.handle = opened;
                m.itLength = opened.itLength;

                if (opened.itLength === REJECTED_IT_LENGTH) {
                    // Rejected at birth (see REJECTED_IT_LENGTH). Not replaced here: the next request that
                    // needs SABR makes a new one, if the cool-downs allow.
                    this.noteRejection(m, `integrity token of length ${opened.itLength}`);
                    log.warn('minter dropped at birth: YouTube has rejected every token like it', {
                        generation,
                        integrityTokenLength: opened.itLength,
                        rejectionsInARow:     this.consecutiveRejections,
                    });
                    opened.close();

                    throw new StreamError(
                        'SABR is unavailable right now: YouTube is rejecting the PO tokens μTube can make',
                        503,
                    );
                }

                m.state = 'unverified';
                m.visitorData = opened.visitorData;
                m.expiresAt = Date.now() + opened.ttlSecs * 1000;
                log.info('BotGuard minter ready', {
                    generation,
                    ttlSecs:              opened.ttlSecs,
                    setupMs:              Date.now() - m.createdAt,
                    integrityTokenLength: opened.itLength,
                });

                return { generation, visitorData: opened.visitorData };
            },
            (err: Error) => {
                // A late open (after a timeout) must not leak a worker or a browser tab.
                opening.then(
                    (opened) => opened.close(),
                    () => {},
                );

                // Not there at all: nothing reached YouTube, so it doesn't count towards the limit, but it isn't asked
                // again for a while, or a burst of requests would each try it.
                if (err instanceof ServiceUnreachableError) {
                    this.creations = this.creations.filter((t) => t !== startedAt);
                    this.unreachableUntil = Date.now() + UNREACHABLE_PAUSE_MS;
                    this.unreachableWhy   = err.message;
                }

                if (m.state === 'starting') {
                    m.state = 'failed';
                    stats.potoken.mintersFailed++;
                    log.error('BotGuard minter failed to start', {
                        generation,
                        backend: this.backend.name,
                        error:   err,
                    });
                }

                throw new StreamError(`could not create a PO token minter: ${err.message}`, 503);
            },
        );
        m.ready.catch(() => {});

        this.current = m;

        if (old) {
            setTimeout(() => old.handle?.close(), 30_000); // let in-flight mints finish
        }

        return m.ready;
    }
}

/**
 * For `--doctor`: start a minter worker and run its offline self-test (no network).
 *
 * @param {number} [timeoutMs=30_000] How long to wait for the worker
 *
 * @return {Promise<string>}
 */
export function selfTestMinterWorker(timeoutMs = 30_000): Promise<string> {
    return new Promise((resolve, reject) => {
        const worker = new Worker(MINTER_WORKER);
        const done = (err: Error | null, detail = '') => {
            clearTimeout(timer);
            worker.terminate();

            if (err) {
                reject(err);
            } else {
                resolve(detail);
            }
        };
        const timer = setTimeout(() => done(new Error('the worker did not answer')), timeoutMs);

        worker.onerror = (event) => done(new Error(event.message || 'the worker failed to start'));
        worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
            const msg = event.data;

            if (msg.type === 'selftest-result') {
                done(msg.ok ? null : new Error(msg.detail), msg.detail);
            }
        };
        worker.postMessage({ type: 'selftest' } satisfies WorkerRequest);
    });
}
