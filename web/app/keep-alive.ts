// Keeps Android from cutting a minimised app off between two videos. Android (from 17) silences an app in the
// background unless the browser runs its "playing media" service. The browser stops that service half a second after
// the page's last sound ends, and may not start it again from the background, so there must be no moment without one.

/** The tone's samples a second, its length (seconds: browsers don't count 5 or less as media) and its pitch (Hz). */
const RATE  = 8000;
const SECS  = 10;
const PITCH = 20;

/** How loud the tone is (1 is the loudest): about -60 dB, which at 20 Hz can't be heard. Muted, it would be paused. */
const LEVEL = 0.001;

/** How long the next video must have played before the tone stops (seconds). */
const SETTLED = 5;

/** How long to wait for the next video to play (ms): then it isn't coming, and the phone may rest. */
const GIVE_UP = 60_000;

/** How long not to try again once the browser has refused to play the tone (ms). */
const REFUSED_PAUSE = 60_000;

/** The parts of a media element it needs. */
export type Sound = Pick<
    HTMLMediaElement,
    'currentTime' | 'duration' | 'ended' | 'pause' | 'paused' | 'play' | 'playbackRate'
>;

/** What the tone needs to know about the player. */
export interface Playing {
    /** The element that has the sound now, if any. */
    sounding: () => Sound | null;

    /** Whether the app is hidden, so that only sound plays. */
    away: () => boolean;

    /** Whether what's playing is about to end, with another video to follow. */
    moving: () => boolean;

    /** Notes what it does. */
    log: (text: string) => void;
}

/**
 * The tone, as a WAV file. It holds a whole number of waves, so it repeats without a click.
 *
 * @return {Uint8Array<ArrayBuffer>}
 */
export function quietTone(): Uint8Array<ArrayBuffer> {
    const samples = RATE * SECS;
    const wav     = new DataView(new ArrayBuffer(44 + samples * 2));
    const text    = (at: number, s: string) => [...s].forEach((c, i) => wav.setUint8(at + i, c.charCodeAt(0)));

    text(0, 'RIFF');
    wav.setUint32(4, 36 + samples * 2, true);
    text(8, 'WAVEfmt ');
    wav.setUint32(16, 16, true);
    wav.setUint16(20, 1, true); // PCM
    wav.setUint16(22, 1, true); // mono
    wav.setUint32(24, RATE, true);
    wav.setUint32(28, RATE * 2, true);
    wav.setUint16(32, 2, true);
    wav.setUint16(34, 16, true);
    text(36, 'data');
    wav.setUint32(40, samples * 2, true);

    for (let i = 0; i < samples; i++) {
        wav.setInt16(44 + i * 2, Math.round(32_767 * LEVEL * Math.sin((2 * Math.PI * PITCH * i) / RATE)), true);
    }

    return new Uint8Array(wav.buffer);
}

/**
 * A tone too quiet and low to hear, played from shortly before a video ends until the next has played for a few
 * seconds, only while the app is hidden.
 */
export class KeepAlive {
    /** Whether it's holding the app open now. */
    held = false;

    private timer: ReturnType<typeof setInterval> | undefined;
    private lastAt   = 0;
    private settled  = 0;
    private movedAt  = 0;
    private position = '';
    private refusedAt = 0;

    /**
     * Ready, but silent.
     *
     * @param {Sound}   el   Plays the tone, over and over
     * @param {Playing} now  What the player is doing
     */
    constructor(
        private readonly el: Sound,
        private readonly now: Playing,
    ) {}

    /**
     * Starts the tone, if it isn't playing (nor was refused a moment ago).
     *
     * @return {void}
     */
    hold(): void {
        if (this.held || Date.now() - this.refusedAt < REFUSED_PAUSE) {
            return;
        }

        this.held    = true;
        this.settled = 0;
        this.movedAt = Date.now();
        this.lastAt  = this.now.sounding()?.currentTime ?? 0;
        this.timer   = setInterval(() => this.check(), 1000);
        this.now.log('keep-alive on');
        this.showPosition();
        void this.el.play().catch((e) => {
            if (e?.name !== 'AbortError') {
                this.refusedAt = Date.now();
                this.stop(`refused: ${e?.name}`);
            }
        });
    }

    /**
     * Stops the tone. Called before the viewer's own pause takes effect, so that the browser is left with the video
     * paused, not the tone.
     *
     * @param {string} why Why, for the log
     *
     * @return {void}
     */
    stop(why: string): void {
        if (!this.held) {
            return;
        }

        this.held = false;
        clearInterval(this.timer);
        this.el.pause();
        this.now.log(`keep-alive off (${why})`);

        if (this.position) {
            this.position = '';
            navigator.mediaSession.setPositionState();
        }
    }

    /**
     * Once a second: stops the tone when it has done its work, or there's nothing to wait for.
     *
     * @return {void}
     */
    check(): void {
        const sound = this.now.sounding();
        const moved = !!sound && !sound.paused && !sound.ended && sound.currentTime !== this.lastAt;

        this.lastAt = sound?.currentTime ?? 0;

        if (moved) {
            this.movedAt = Date.now();
        }

        this.settled = moved && !this.now.moving() ? this.settled + 1 : 0;

        if (!this.now.away()) {
            this.stop('app on screen');
        } else if (this.settled >= SETTLED) {
            this.stop('playing on');
        } else if (Date.now() - this.movedAt > GIVE_UP) {
            this.stop('nothing plays');
        } else {
            this.showPosition();
        }
    }

    /**
     * Gives the media notification the video's position: with two sounds playing, the browser shows none.
     *
     * @return {void}
     */
    private showPosition(): void {
        const sound = this.now.sounding();

        if (!sound || !(sound.duration > 0 && sound.duration < Infinity) || !navigator.mediaSession?.setPositionState) {
            return;
        }

        // The browser moves it on by itself: only a jump, another video or another speed is news.
        const playbackRate = sound.playbackRate || 1;
        const start        = Math.round((Date.now() / 1000 - sound.currentTime / playbackRate) / 3);
        const position     = `${start} ${sound.duration} ${playbackRate}`;

        if (position !== this.position) {
            this.position = position;
            navigator.mediaSession.setPositionState({
                duration: sound.duration,
                playbackRate,
                position: Math.min(sound.currentTime, sound.duration),
            });
        }
    }
}
