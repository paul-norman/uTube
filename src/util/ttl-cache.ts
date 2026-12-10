/** A small in-memory map whose entries expire, holding at most `max` entries (oldest dropped first). */
export class TtlCache<K, V> {
    private readonly map = new Map<K, { value: V; expires: number }>();

    /**
     * Creates the cache.
     *
     * @param {number} ttlMs     How long entries last by default (ms)
     * @param {number} [max=500] The most entries to hold
     */
    constructor(
        private readonly ttlMs: number,
        private readonly max = 500,
    ) {}

    /**
     * An entry's value, if it's there and hasn't expired.
     *
     * @param {K} key The key
     *
     * @return {V | undefined}
     */
    get(key: K): V | undefined {
        const e = this.map.get(key);

        if (!e) {
            return undefined;
        }

        if (e.expires < Date.now()) {
            this.map.delete(key);

            return undefined;
        }

        return e.value;
    }

    /**
     * Adds or replaces an entry, dropping the oldest when full.
     *
     * @param {K}      key                The key
     * @param {V}      value              The value
     * @param {number} [ttlMs=this.ttlMs] How long it lasts (ms)
     *
     * @return {void}
     */
    set(key: K, value: V, ttlMs = this.ttlMs): void {
        this.map.delete(key);
        this.map.set(key, { value, expires: Date.now() + ttlMs });

        while (this.map.size > this.max) {
            this.map.delete(this.map.keys().next().value as K);
        }
    }

    /**
     * Removes an entry.
     *
     * @param {K} key The key
     *
     * @return {void}
     */
    delete(key: K): void {
        this.map.delete(key);
    }

    /**
     * How many entries it holds (expired ones included until they're next looked at).
     *
     * @return {number}
     */
    get size(): number {
        return this.map.size;
    }
}
