/** Runs at most `concurrency` tasks at once; the rest wait their turn (first come, first served). */
export class Limiter {
    private active = 0;
    private readonly queue: Array<() => void> = [];

    /**
     * Creates the limiter.
     *
     * @param {number} concurrency How many calls may run at once
     */
    constructor(private readonly concurrency: number) {}

    /**
     * Runs a call once there's room, queueing it until then.
     *
     * @template T What the call returns
     * @param {() => Promise<T>} fn The call
     *
     * @return {Promise<T>}
     */
    async run<T>(fn: () => Promise<T>): Promise<T> {
        if (this.active >= this.concurrency) {
            await new Promise<void>((resolve) => this.queue.push(resolve)); // given the place of one that's done
        } else {
            this.active++;
        }

        try {
            return await fn();
        } finally {
            const next = this.queue.shift();

            if (next) {
                next();
            } else {
                this.active--;
            }
        }
    }

    /**
     * How many calls are queued.
     *
     * @return {number}
     */
    get waiting(): number {
        return this.queue.length;
    }
}
