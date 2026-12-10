// Plugs a Worker-backed evaluator into youtubei.js (Platform.shim.eval), which it needs to
// unscramble stream URLs. A run that takes too long gets its worker replaced.
import { EVAL_WORKER }          from '../workers.ts';
import { Platform, type Types } from 'youtubei.js';
import { logger }               from '../log.ts';
import { stats }                from '../stats.ts';

const log        = logger('js');
const TIMEOUT_MS = 5_000;

let worker: Worker | undefined;
let nextId    = 0;
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: Timer }>();

/**
 * The evaluator worker, started on first use.
 *
 * @return {Worker}
 */
function getWorker(): Worker {
    if (worker) {
        return worker;
    }

    const w = new Worker(EVAL_WORKER);

    w.onmessage = (event: MessageEvent<{ id: number; result?: unknown; error?: string }>) => {
        const job = pending.get(event.data.id);

        if (!job) {
            return;
        }

        pending.delete(event.data.id);
        clearTimeout(job.timer);

        if (event.data.error !== undefined) {
            job.reject(new Error(event.data.error));
        } else {
            job.resolve(event.data.result);
        }
    };
    w.onerror = (event) => log.error('evaluator worker error', { error: event.message });
    worker = w;

    return w;
}

/**
 * Stops the worker; pending evaluations fail and the next one starts a new worker.
 *
 * @return {void}
 */
function resetWorker(): void {
    worker?.terminate();
    worker = undefined;

    for (const [id, job] of pending) {
        clearTimeout(job.timer);
        job.reject(new Error('evaluator was reset'));
        pending.delete(id);
    }
}

/**
 * Runs YouTube's player JavaScript (to decipher stream URLs) in a worker, away from the server's own code.
 *
 * @param {string} code The script
 *
 * @return {Promise<unknown>} Whatever the script returns
 *
 * @throws {Error} When the script fails or takes too long
 */
export function evaluate(code: string): Promise<unknown> {
    stats.jsEval.runs++;

    const id = ++nextId;

    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            stats.jsEval.timeouts++;
            log.warn('player script timed out; replacing evaluator worker', { timeoutMs: TIMEOUT_MS });
            pending.delete(id);
            reject(new Error('player script timed out'));
            resetWorker();
        }, TIMEOUT_MS);

        pending.set(id, {
            resolve,
            reject: (e) => {
                stats.jsEval.failures++;
                reject(e);
            },
            timer,
        });
        getWorker().postMessage({ id, code });
    });
}

/**
 * Makes youtubei.js evaluate player JavaScript with evaluate().
 *
 * @return {void}
 */
export function installEvaluator(): void {
    Platform.shim.eval = (data: Types.BuildScriptResult) =>
        evaluate(data.output) as ReturnType<typeof Platform.shim.eval>;
}

/**
 * Stops the worker (at shutdown).
 *
 * @return {void}
 */
export function stopEvaluator(): void {
    resetWorker();
}
