/**
 * A pause that grows each time something is refused again, and ends once it works. Asking YouTube on and on while it
 * refuses this server's address is what keeps it refusing.
 */
export class Cooldown {
    private strikes = 0;
    private until = 0;

    /**
     * Creates it, not paused.
     *
     * @param {readonly number[]} steps How long to pause (ms) after the first refusal in a row, the second, and so on
     *                                  (the last one from then on)
     */
    constructor(private readonly steps: readonly number[]) {}

    /**
     * Whether it's paused now.
     *
     * @return {boolean}
     */
    get paused(): boolean {
        return this.until > Date.now();
    }

    /**
     * Refused: pauses, for longer than the last time. A refusal while already paused (a request that was under way)
     * changes nothing.
     *
     * @return {number} The pause (ms); 0 when it was paused already
     */
    refused(): number {
        if (this.paused) {
            return 0;
        }

        const ms = this.steps[Math.min(this.strikes, this.steps.length - 1)]!;

        this.strikes++;
        this.until = Date.now() + ms;

        return ms;
    }

    /**
     * It worked: no pause, and the next refusal starts from the shortest one.
     *
     * @return {void}
     */
    worked(): void {
        this.strikes = 0;
        this.until   = 0;
    }
}
