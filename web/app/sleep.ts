// The sleep timer: playback stops once nothing has been touched for a while (playback.sleep), for people who fall
// asleep listening. Any tap, key or media button starts the time again; the next video starting by itself doesn't.
//
// Where playback was at the last touch is kept (in this browser only, and only once it has stopped), as that's about
// where the listener was last awake: the page then offers to go back there.
import { signal }              from '@preact/signals';
import { t }                   from './i18n.ts';
import { logPlay }             from './play-log.ts';
import { isUser, me, setting } from './state.ts';

/** Where it's kept, and for how long (ms). */
const KEY  = 'utube-sleep';
const KEPT = 24 * 60 * 60_000;

/** How long the sound takes to fade out (ms), and how often it gets quieter. */
const FADE      = 10_000;
const FADE_STEP = 100;

/** The quietest it fades to: Android's browser pauses a hidden page's silent sound itself. */
const QUIETEST = 0.02;

/** How long before a video's end the fade is over (seconds): play then carries on to the next, not from the start. */
const BEFORE_END = 0.5;

/** A touch this shortly before another video starts (ms) was most likely what chose it. */
const CHOSEN = 15_000;

/** The parts of a media element used here. */
export type Sound = Pick<HTMLMediaElement, 'currentTime' | 'duration' | 'ended' | 'paused' | 'playbackRate' | 'volume'>;

/** A place in a video. */
export interface Place {
    /** The video's ID, title and address (in its playlist, if it was playing in one). */
    id:    string;
    title: string;
    href:  string;

    /** Where in it (seconds). */
    at: number;
}

/** Where the timer stopped playback. */
export interface Stopped extends Place {
    /** When (ms since 1970), and after how many minutes. */
    when:    number;
    minutes: number;

    /** The account that was listening ('' for a guest). */
    who: string;

    /** Whether it's still stopped: nothing has played since. */
    resting: boolean;

    /** Where it was when something was last touched, if known. */
    touched?: Place;
}

/**
 * Whether this is a stop kept earlier, and recent enough to be of use.
 *
 * @param {unknown} s   What was kept
 * @param {number}  now The time (ms)
 *
 * @return {s is Stopped}
 */
function isRecent(s: unknown, now: number): s is Stopped {
    const x = s as Partial<Stopped> | null;

    return typeof x?.id === 'string' && typeof x.at === 'number' && typeof x.when === 'number' && now - x.when < KEPT;
}

/**
 * The last stop, kept in case the phone closes the app overnight.
 *
 * @return {Stopped | null}
 */
function load(): Stopped | null {
    try {
        const s = JSON.parse(localStorage.getItem(KEY) ?? 'null');

        if (isRecent(s, Date.now())) {
            return s;
        }

        localStorage.removeItem(KEY);
    } catch {
        // No storage, or not ours.
    }

    return null;
}

/** The last stop, until it's gone back from or dismissed. */
const stopped = signal<Stopped | null>(load());

/**
 * Keeps a stop, or forgets it.
 *
 * @param {Stopped | null} s The stop, or null to forget the last
 *
 * @return {void}
 */
export function keepStop(s: Stopped | null): void {
    stopped.value = s;

    try {
        if (s) {
            localStorage.setItem(KEY, JSON.stringify(s));
        } else {
            localStorage.removeItem(KEY);
        }
    } catch {
        // No storage: it's known until the page closes.
    }
}

/**
 * The account listening now ('' for a guest).
 *
 * @return {string}
 */
const listener = (): string => (isUser.value ? String(me.value?.user?.id ?? '') : '');

/**
 * The last stop, if it concerns a video: it stopped there, or something was last touched there.
 *
 * @param {string} id The video's ID
 *
 * @return {Stopped | null}
 */
export function stopFor(id: string): Stopped | null {
    const s = stopped.value;

    return s && isRecent(s, Date.now()) && s.who === listener() && (s.id === id || s.touched?.id === id) ? s : null;
}

/**
 * What the timer did, in words.
 *
 * @param {string} time    Where it stopped, as shown
 * @param {number} minutes After how many minutes: from two hours on, it's said in hours
 *
 * @return {string}
 */
export const stoppedText = (time: string, minutes: number): string =>
    minutes < 120 ? t('sleep.stopped', { time, n: minutes }) : t('sleep.stoppedHours', { time, n: minutes / 60 });

/** What the timer needs from the player. */
export interface Playing {
    /** After how many minutes to stop; 0 when it's switched off. */
    minutes: () => number;

    /** What's playing the sound, or null while it's being handed from one player to another. */
    sounding: () => Sound | null;

    /** Where that is, or undefined while a video is loading. */
    place: () => Place | undefined;

    /** Pauses it. */
    stop: () => void;

    /** Called with where it stopped. */
    onStop: (s: Stopped) => void;
}

/**
 * Counts the time since the last touch by the clock, looked at as playback moves on: a phone holds up the timers of
 * a hidden page, but not the events of what's playing in it.
 */
export class SleepTimer {
    private touchedAt = Date.now();
    private touchedIn: Place | undefined;
    // The place is noted once it plays on: a touch may be about to move it.
    private unplaced  = true;
    private rested    = false;
    private fade: { el: Sound; volume: number; from: number; length: number } | undefined;
    private fadeTimer: ReturnType<typeof setInterval> | undefined;
    private louder: (() => void) | undefined;

    /**
     * Starts counting.
     *
     * @param {Playing} now What the player is doing
     */
    constructor(private readonly now: Playing) {}

    /**
     * Something was touched: the time starts again, and a fade under way is undone.
     *
     * @return {void}
     */
    touched(): void {
        this.touchedAt = Date.now();
        this.unplaced  = true;
        this.rested    = false;
        this.endFade();
    }

    /**
     * Another video is loading. If something was touched just before, that's what chose it, so it's the place to go
     * back to, not the end of the one before.
     *
     * @return {void}
     */
    moved(): void {
        this.unplaced ||= Date.now() - this.touchedAt < CHOSEN;
    }

    /**
     * Whether it's stopping, or about to: nothing should follow what's playing.
     *
     * @return {boolean}
     */
    isStopping(): boolean {
        const minutes = this.now.minutes();

        return minutes > 0 && (!!this.fade || Date.now() - this.touchedAt >= minutes * 60_000);
    }

    /**
     * Looks at the clock. Called as playback moves on, a few times a second.
     *
     * @return {void}
     */
    check(): void {
        if (!this.now.minutes()) {
            return this.endFade();
        }

        const el = this.now.sounding();

        if (!el || el.paused) {
            return;
        }

        if (this.unplaced) {
            const place = this.now.place();

            if (place) {
                this.touchedIn = place;
                this.unplaced  = false;
            }
        }

        if (!this.isStopping()) {
            return;
        }

        if (!this.fade) {
            const left = ((el.duration || Infinity) - el.currentTime) / (el.playbackRate || 1) - BEFORE_END;

            this.louder?.();
            this.fade = {
                el,
                volume: el.volume,
                from:   Date.now(),
                length: Math.min(FADE, Math.max(0, left * 1000)),
            };

            this.fadeTimer = setInterval(() => this.check(), FADE_STEP);
        }

        const { volume, from, length } = this.fade;

        const done = length ? (Date.now() - from) / length : 1;

        if (done >= 1) {
            this.finish();
        } else {
            el.volume = Math.min(volume, Math.max(QUIETEST, volume * (1 - done) ** 2));
        }
    }

    /**
     * What was playing has ended. If it's time to stop, it stops there, just short of the end, rather than moving on.
     *
     * @param {Sound} el What ended
     *
     * @return {boolean} Whether it stopped
     */
    ended(el: Sound): boolean {
        if (!this.isStopping()) {
            return false;
        }

        if (Number.isFinite(el.duration)) {
            el.currentTime = Math.max(0, el.duration - 1);
        }

        this.finish();

        return true;
    }

    /**
     * What has the sound was paused, by anyone.
     *
     * @param {Sound} el What was paused
     *
     * @return {void}
     */
    paused(el: Sound): void {
        this.rested ||= !el.ended;
    }

    /**
     * It plays. After a pause, that's as good as a touch when the time has run out meanwhile: not every button outside
     * the page tells it so.
     *
     * @return {void}
     */
    played(): void {
        if (this.rested && this.isStopping()) {
            this.touched();
        }

        this.rested = false;
    }

    /**
     * Ends it for good.
     *
     * @return {void}
     */
    destroy(): void {
        this.endFade();
    }

    /**
     * Stops playback, and says where.
     *
     * @return {void}
     */
    private finish(): void {
        const place = this.now.place();
        const fade  = this.fade;

        clearInterval(this.fadeTimer);
        this.fade = undefined;
        this.now.stop();
        this.rested = true;

        if (fade) {
            // Only once it's surely silent, or the last of it would be heard at full volume.
            const timer = setTimeout(() => this.louder?.(), 500);

            this.louder = () => {
                clearTimeout(timer);
                fade.el.volume = fade.volume;
                this.louder    = undefined;
            };
        }

        if (place) {
            this.now.onStop({
                ...place,
                when:    Date.now(),
                minutes: this.now.minutes(),
                who:     listener(),
                resting: true,
                touched: this.touchedIn,
            });
        }
    }

    /**
     * Gives up a fade, or tidies up after one: the volume is as it was.
     *
     * @return {void}
     */
    private endFade(): void {
        clearInterval(this.fadeTimer);
        this.louder?.();

        if (this.fade) {
            this.fade.el.volume = this.fade.volume;
            this.fade           = undefined;
        }
    }
}

/** The open player's timer, if there is one. */
let timer: SleepTimer | null = null;

/**
 * Something was touched outside the page: a button in the media notification, on the lock screen or on headphones.
 *
 * @return {void}
 */
export const touched = (): void => timer?.touched();

/**
 * Whether playback is stopping, so that nothing should follow on.
 *
 * @return {boolean}
 */
export const isStopping = (): boolean => !!timer?.isStopping();

/**
 * Runs a timer for a player, for as long as it's open.
 *
 * @param {Omit<Playing, 'minutes' | 'onStop'>} now     What the player is doing
 * @param {readonly HTMLMediaElement[]}         players Everything it plays in
 * @param {() => HTMLMediaElement | null}       main    The one whose sound counts now
 *
 * @return {{ timer: SleepTimer; stop: () => void }} The timer, and an end to it
 */
export function startSleepTimer(
    now: Omit<Playing, 'minutes' | 'onStop'>,
    players: readonly HTMLMediaElement[],
    main: () => HTMLMediaElement | null,
): { timer: SleepTimer; stop: () => void } {
    const mine = new SleepTimer({
        ...now,
        minutes: () => Number(setting<string>('playback.sleep')) || 0,
        onStop: (s) => {
            logPlay(`stopped: nothing touched for ${s.minutes} minutes`);
            keepStop(s);
        },
    });
    const onTouch   = () => mine.touched();
    const onVisible = () => document.visibilityState === 'visible' && mine.touched();
    const onTime    = () => mine.check();
    const onPause   = (e: Event) => e.currentTarget === main() && mine.paused(e.currentTarget as HTMLMediaElement);
    const onPlay    = (e: Event) => {
        if (e.currentTarget !== main()) {
            return;
        }

        mine.played();

        if (stopped.peek()?.resting) {
            keepStop({ ...stopped.peek()!, resting: false });
        }
    };

    // Not "scroll": the page scrolls by itself when the video changes.
    for (const type of ['pointerdown', 'keydown', 'wheel']) {
        window.addEventListener(type, onTouch, { capture: true, passive: true });
    }

    document.addEventListener('visibilitychange', onVisible);

    for (const el of players) {
        el.addEventListener('timeupdate', onTime);
        el.addEventListener('pause', onPause);
        el.addEventListener('play', onPlay);
    }

    timer = mine;

    return {
        timer: mine,
        stop: () => {
            for (const type of ['pointerdown', 'keydown', 'wheel']) {
                window.removeEventListener(type, onTouch, { capture: true });
            }

            document.removeEventListener('visibilitychange', onVisible);

            for (const el of players) {
                el.removeEventListener('timeupdate', onTime);
                el.removeEventListener('pause', onPause);
                el.removeEventListener('play', onPlay);
            }

            mine.destroy();

            if (timer === mine) {
                timer = null;
            }
        },
    };
}
