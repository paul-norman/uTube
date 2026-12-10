/** A sorted, merged set of inclusive integer ranges (byte ranges held in a sparse file). */
export class RangeSet {
    private ranges: Array<[number, number]> = [];

    /**
     * Adds a range, merging it with any it touches or overlaps.
     *
     * @param {number} start The first value
     * @param {number} end   The last value (inclusive)
     *
     * @return {void}
     */
    add(start: number, end: number): void {
        if (end < start) {
            return;
        }

        const merged: Array<[number, number]> = [];

        let s      = start;
        let e      = end;
        let placed = false;

        for (const [a, b] of this.ranges) {
            if (b < s - 1) {
                merged.push([a, b]);
            } else if (a > e + 1) {
                if (!placed) {
                    merged.push([s, e]);
                    placed = true;
                }

                merged.push([a, b]);
            } else {
                s = Math.min(s, a);
                e = Math.max(e, b);
            }
        }

        if (!placed) {
            merged.push([s, e]);
        }

        this.ranges = merged;
    }

    /**
     * The last byte held contiguously from `start`, or `start - 1` if `start` itself is missing.
     *
     * @param {number} start Where to start
     *
     * @return {number}
     */
    coveredUntil(start: number): number {
        for (const [a, b] of this.ranges) {
            if (a > start) {
                break;
            }

            if (start <= b) {
                return b;
            }
        }

        return start - 1;
    }

    /**
     * Whether a whole range is in the set.
     *
     * @param {number} start The first value
     * @param {number} end   The last value (inclusive)
     *
     * @return {boolean}
     */
    has(start: number, end: number): boolean {
        return this.coveredUntil(start) >= end;
    }

    /**
     * How many values the set holds.
     *
     * @return {number}
     */
    get size(): number {
        return this.ranges.reduce((sum, [a, b]) => sum + (b - a + 1), 0);
    }

    /**
     * The ranges as pairs, for JSON.
     *
     * @return {Array<[number, number]>}
     */
    toJSON(): Array<[number, number]> {
        return this.ranges.map(([a, b]) => [a, b]);
    }
}
