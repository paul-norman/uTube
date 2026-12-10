/** Concurrent calls for the same key share one in-flight promise: one request to YouTube, however many ask. */
export class SingleFlight<K, V> {
    private readonly inflight = new Map<K, Promise<V>>();

    /**
     * Runs a call, or joins the one already running for the same key.
     *
     * @param {K}                key The key
     * @param {() => Promise<V>} fn  The call
     *
     * @return {Promise<V>}
     */
    run(key: K, fn: () => Promise<V>): Promise<V> {
        const existing = this.inflight.get(key);

        if (existing) {
            return existing;
        }

        const promise = fn().finally(() => this.inflight.delete(key));

        this.inflight.set(key, promise);

        return promise;
    }
}
