// The watch page: player, title, channel row, description, chapters, comments, and related videos
// alongside. Anything switched off in settings is simply absent, and its space is given back.
import type { JSX, RefObject } from 'preact';

import shaka from 'shaka-player/dist/shaka-player.ui';

import { useEffect, useMemo, useRef, useState } from 'preact/hooks';

import { useLocation } from 'preact-iso';

import {
    api,
    ApiError,
    errorMessage,
    q,
    type Comment,
    type Item,
    type Page,
    type Segment,
    type Video,
    type VideoItem,
} from '../api.ts';

import { fmtDate, fmtDay, fmtNumber, hasMessage, t } from '../i18n.ts';

import { dayOfList, dayPath }        from '../days.ts';
import { SubscribeButton }           from '../subscribe.tsx';
import { installSkipButtons, skips } from '../skip-buttons.ts';
import { dequeue, Detour, queue }    from '../queue.ts';

import {
    changeList,
    loopOn,
    heardOnSpeakers,
    onSpeakers,
    PlayOnButton,
    playsHere,
    speakerKey,
    SpeakerPanel,
    startsHere,
    useFollow,
    type SpeakerPlaylist,
} from '../speakers.tsx';

import { isUser, playerOpen, rememberSetting, setting } from '../state.ts';

import { KeepAlive, quietTone }              from '../keep-alive.ts';
import { logPlay, logRefused, watchPlayers } from '../play-log.ts';
import { installStreamFetch, onStale }       from '../stream-fetch.ts';

import {
    isStopping,
    keepStop,
    startSleepTimer,
    stopFor,
    stoppedText,
    touched,
    type SleepTimer,
    type Stopped,
} from '../sleep.ts';

import { Avatar, Card, ErrorBox, RichText, SB_COLOURS, Spinner, usePopover, useWatched } from '../ui.tsx';

import {
    copyText,
    fmtCount,
    fmtTime,
    MOBILE,
    newShuffleSeed,
    parseStartTime,
    playlistFromQuery,
    playOrder,
    previewsVtt,
    shareLink,
    useAsync,
    watchHref,
    type PlaylistPlay,
} from '../util.ts';

import { SaveButton, myPlaylistId } from './library.tsx';

import { Svg } from '../layout.tsx';

shaka.polyfill.installAll();
installStreamFetch();
installSkipButtons();

/** Jumps the player to a time (seconds) and plays. */
type Seek = (seconds: number) => void;

/** The player's elements, its error (if playback failed) and a way to jump to a time. */
interface Player {
    box:    RefObject<HTMLDivElement | null>;
    el:     RefObject<HTMLVideoElement | null>;
    error?: string;
    seek:   Seek;

    /** The same, once the video has loaded: it loads again as the app comes back on screen. */
    jump: (seconds: number) => Promise<void>;

    /** Plays the same video again from its start, in whichever player has the sound. */
    replay: () => void;
}

// ---- player -----------------------------------------------------------------------------------

/**
 * Set just before moving on to the next video, so it starts even with "start playing" off.
 */
let startNextAutomatically = false;

/**
 * Sound only "once", from the sound-only button's menu on a phone or tablet: kept from one video to the next until the
 * app has been left and is back on screen, when the picture returns. `left` is set once the app has been left.
 */
const soundOnce = { on: false, left: false };

/** How long after the app is back on screen a picture asked for once goes (ms). */
const PICTURE_ENDS = 500;

/**
 * Whether the app is hidden on a phone or tablet, with no picture-in-picture showing: only sound can play.
 *
 * @param {HTMLVideoElement} videoEl The video element
 *
 * @return {boolean}
 */
function soundAlone(videoEl: HTMLVideoElement): boolean {
    return (
        MOBILE &&
        document.visibilityState === 'hidden' &&
        !document.pictureInPictureElement &&
        (videoEl as { webkitPresentationMode?: string }).webkitPresentationMode !== 'picture-in-picture'
    );
}

/**
 * Whether the app is playing on in the background on a phone or tablet. There, the browser pauses a video with a
 * picture when the app is left, and play in the media notification lets it carry on, but only that video: the next in
 * a playlist is paused again. Sound alone plays on. So once play is pressed (or playback goes on) with the app hidden,
 * the videos that follow load as sound only (the one playing is left alone: reloading it in the background fails), and
 * the picture comes back when the app does. Picture-in-picture shows the picture, so it doesn't count. On desktops
 * this is always false.
 *
 * Read when a video loads; `pictureBack` is called when the app returns, for the player to reload with the picture
 * if the video loaded is sound only because of it.
 *
 * @param {RefObject<HTMLVideoElement | null>} el          The video element
 * @param {() => void}                         pictureBack Called when the app is back on screen
 *
 * @return {RefObject<boolean>}
 */
function useBackgroundSound(el: RefObject<HTMLVideoElement | null>, pictureBack: () => void): RefObject<boolean> {
    const on   = useRef(false);
    const back = useRef(pictureBack);

    back.current = pictureBack;

    useEffect(() => {
        const videoEl = el.current;

        if (!MOBILE || !videoEl) {
            return;
        }

        const onPlay = () => {
            if (soundAlone(videoEl)) {
                on.current = true;
            }
        };
        const onVisibility = () => {
            if (document.visibilityState === 'visible' && on.current) {
                on.current = false;
                back.current();
            }
        };

        videoEl.addEventListener('play', onPlay);
        document.addEventListener('visibilitychange', onVisibility);

        return () => {
            videoEl.removeEventListener('play', onPlay);
            document.removeEventListener('visibilitychange', onVisibility);
        };
    }, []);

    return on;
}

/** How early the bridge starts before the video playing ends (seconds), to allow for its own start. */
const BRIDGE_EARLY = 0.02;

/** How far ahead of the bridge the player loads the video it carries in (seconds): time enough to load it. */
const HAND_BACK_LEAD = 0.75;

/** How much sound a bridge loads ahead (seconds): enough to start with, or most songs whole in the background. */
const BRIDGE_AHEAD      = 10;
const BRIDGE_AHEAD_AWAY = 180;

/**
 * A second, unseen player that carries the sound across from one video to the next, so that a playlist runs straight
 * on with no gap (an album's songs run into one another). Near the end of a video, the next one's sound is loaded into
 * it; it starts the instant the video playing ends, while the page moves on and the main player loads the next video.
 * Once that plays, it's put in step with the bridge and takes the sound back, and the bridge stops.
 *
 * It also means something is always playing: a phone stops a hidden app's network (and its page) once it plays
 * nothing, just when it would load the next video. For the same reason the sound isn't handed back while the app is
 * hidden (Android's browser pauses anything muted there, as the main player is meanwhile): the bridge plays the whole
 * video, and a second bridge carries in the one after. The main player takes over once the app is back on screen.
 */
class Bridge {
    /** The element it plays in: sound only, never shown, and not in the page. */
    readonly el = document.createElement('audio');

    /** The video loaded in it ('' if none), and whether it's carrying the sound now. */
    id      = '';
    playing = false;

    /** The player that loads it. */
    readonly player = new shaka.Player();

    /** Called if the browser refuses to let it play. */
    onRefused: () => void = () => {};

    private readonly attached: Promise<void>;
    private loaded     = false;
    private unlocked   = false;
    private failedAt   = 0;
    private generation = 0;

    /**
     * A bridge with nothing loaded.
     */
    constructor() {
        this.player.configure({
            streaming: {
                bufferingGoal:   BRIDGE_AHEAD,
                rebufferingGoal: 1,
                bufferBehind:    30,
                retryParameters: { maxAttempts: 3, baseDelay: 500, backoffFactor: 2, timeout: 30_000 },
            },
        });
        // No MediaSource until something loads: unlock() may still have to call load() on the element.
        this.attached = this.player.attach(this.el, false).catch(() => {});
    }

    /**
     * Called in a tap or key press: iOS lets an element start playing on its own later only once it has been played
     * or loaded in one.
     *
     * @return {void}
     */
    unlock(): void {
        if (!this.unlocked && !this.id) {
            this.unlocked = true;
            this.el.load();
        }
    }

    /**
     * Sets how much it loads ahead: more in the background, so that it plays on through a patchy connection.
     *
     * @param {boolean} away Whether the app is in the background
     *
     * @return {void}
     */
    loadAhead(away: boolean): void {
        this.player.configure('streaming.bufferingGoal', away ? BRIDGE_AHEAD_AWAY : BRIDGE_AHEAD);
    }

    /**
     * Loads a video's sound, paused at a position, ready to start. Anything loaded before is dropped. After a failure
     * it can be called again, which does nothing for the first few seconds.
     *
     * @param {string} id The video's ID
     * @param {number} at Where to start (seconds)
     *
     * @return {Promise<void>}
     */
    async ready(id: string, at: number): Promise<void> {
        if (this.id === id || Date.now() - this.failedAt < 3000) {
            return;
        }

        const dropped = this.drop();
        const mine    = ++this.generation;

        this.id       = id;
        this.unlocked = true; // never load() the element once shaka uses it
        this.loadAhead(document.hidden);

        try {
            await dropped;
            await this.attached;

            if (mine !== this.generation) {
                return;
            }

            await this.player.load(manifestSrc(id, true), at || null);

            if (mine === this.generation) {
                this.el.pause();
                this.loaded = true;
            }
        } catch {
            if (mine === this.generation) {
                this.id       = '';
                this.failedAt = Date.now();
            }
        }
    }

    /**
     * Whether a video is loaded and ready to start.
     *
     * @param {string} id The video's ID
     *
     * @return {boolean}
     */
    isReady(id: string): boolean {
        return this.id === id && this.loaded && !this.playing;
    }

    /**
     * Starts carrying the sound, as loud and as fast as the video that's ending.
     *
     * @param {HTMLMediaElement} from The video that's ending
     *
     * @return {void}
     */
    start(from: HTMLMediaElement): void {
        if (!this.loaded || this.playing) {
            return;
        }

        const mine = this.generation;

        this.playing         = true;
        this.el.volume       = from.volume;
        this.el.muted        = from.muted;
        this.el.playbackRate = from.playbackRate || 1;
        void this.el.play().catch((e) => {
            // Paused before it got going (by the viewer, or a phone call) is an AbortError: it can still carry on.
            if (mine === this.generation && e?.name !== 'AbortError') {
                void this.drop();
                this.onRefused();
            }
        });
    }

    /**
     * Hands the sound back to the main player once it plays the same video: puts it in step with the bridge (a seek,
     * twice at most), unmutes it, and stops the bridge.
     *
     * @param {HTMLVideoElement} to        The main player's element, playing muted
     * @param {boolean}          muted     Whether it should stay muted afterwards (the viewer had it muted)
     * @param {() => boolean}    cancelled Whether the page has moved on meanwhile
     *
     * @return {Promise<boolean>} False if the app was left meanwhile, so the bridge plays on and must be kept
     */
    async handBack(to: HTMLVideoElement, muted: boolean, cancelled: () => boolean): Promise<boolean> {
        const mine = this.generation;
        const live = () => !cancelled() && mine === this.generation && this.playing && !soundAlone(to);

        if (await until(() => !live() || (!to.paused && to.readyState >= 3), 8000)) {
            for (let i = 0; i < 2 && live(); i++) {
                const gap = this.el.currentTime - to.currentTime;

                if (Math.abs(gap) < 0.04) {
                    break;
                }

                to.currentTime = this.el.currentTime + 0.03 * (to.playbackRate || 1);

                await until(() => !live() || (!to.seeking && to.readyState >= 3), 3000);
            }
        }

        if (cancelled()) {
            return true; // what follows has taken both players over
        }

        if (mine === this.generation && this.playing && soundAlone(to)) {
            return false;
        }

        to.muted = muted;

        if (mine === this.generation) {
            await this.drop();
        }

        return true;
    }

    /**
     * Stops it and unloads what it had.
     *
     * @return {Promise<void>}
     */
    async drop(): Promise<void> {
        const had = this.id !== '' || this.loaded;

        this.generation++;
        this.id      = '';
        this.loaded  = false;
        this.playing = false;
        this.el.pause();

        if (had) {
            await this.player.unload(false).catch(() => {});
        }
    }

    /**
     * Frees it for good.
     *
     * @return {void}
     */
    destroy(): void {
        this.generation++;
        this.el.pause();
        void this.player.destroy();
    }
}

/**
 * Waits until a condition holds (checked every 25 ms), or a while has passed.
 *
 * @param {() => boolean} test    The condition
 * @param {number}        timeout How long to wait at most (ms)
 *
 * @return {Promise<boolean>} Whether it held
 */
function until(test: () => boolean, timeout: number): Promise<boolean> {
    const end = Date.now() + timeout;

    return new Promise((resolve) => {
        const check = () => {
            if (test()) {
                resolve(true);
            } else if (Date.now() >= end) {
                resolve(false);
            } else {
                setTimeout(check, 25);
            }
        };

        check();
    });
}

/**
 * The next video, readied near the end of the one before it when that moves straight on (in the background, or in
 * the small player): its details, where this account left it, and the start of its stream. A phone stops a hidden
 * page's network once it plays nothing, so the next video must start without waiting on μTube's server.
 */
interface Ahead {
    /** The video's ID. */
    id: string;

    /** When it was readied (ms): details kept too long go stale. */
    made: number;

    /** Its details. */
    video: Promise<Video>;

    /** Where this account left it, if anywhere. */
    position: Promise<number | undefined>;

    /** Where its sound starts (seconds), once known. */
    soundAt?: number;

    /** The manifest preloaded, and shaka's preload of it (null if it failed). */
    src?:       string;
    preloaded?: Promise<shaka.media.PreloadManager | null>;
}

/** How long before a video ends the keep-alive starts in the background (seconds). */
const KEEP_ALIVE_LEAD = 15;

/** How long before the end the next video is readied (seconds), and how long that lasts (ms). */
const AHEAD_SECS  = 45;
const AHEAD_FRESH = 10 * 60_000;

let ahead: Ahead | null = null;

/**
 * How long a sound has left to play at its speed (seconds).
 *
 * @param {HTMLMediaElement} el The element playing it
 *
 * @return {number}
 */
function secondsLeft(el: HTMLMediaElement): number {
    return ((el.duration || Infinity) - el.currentTime) / (el.playbackRate || 1);
}

/**
 * Why a video couldn't be loaded, for the viewer: μTube's own message when the manifest request failed (shaka gives the
 * response's text with its status), otherwise what shaka says.
 *
 * @param {any} e What player.load threw
 *
 * @return {string}
 */
function loadError(e: any): string {
    if (e?.code === shaka.util.Error.Code.BAD_HTTP_STATUS && typeof e.data?.[2] === 'string') {
        try {
            const body = JSON.parse(e.data[2]);

            if (typeof body?.error === 'string') {
                return errorMessage(body, Number(e.data[1]));
            }
        } catch {
            // Not μTube's JSON: the status will do.
        }
    }

    return String(e?.data?.[1] ?? e?.message ?? e?.code ?? e);
}

/**
 * The address of a video's manifest.
 *
 * @param {string}  id        The video's ID
 * @param {boolean} soundOnly Sound only (no picture)
 *
 * @return {string}
 */
function manifestSrc(id: string, soundOnly: boolean): string {
    return `/api/v0/manifest/${id}${soundOnly ? '?audio=1' : ''}`;
}

/**
 * Readies the next video (once): fetches its details and where this account left it, then has shaka preload the
 * start of its stream, and loads its sound into the bridge, ready to start where the one before ends. Anything readied
 * for another video is dropped; what failed is tried again when this is next called.
 *
 * @param {string}              id        The next video's ID
 * @param {shaka.Player | null} player    The player it will play in, or null if the bridge will play all of it
 * @param {boolean}             soundOnly Whether it will load as sound only
 * @param {Bridge}              bridge    The player that carries its sound in at the end of the one before
 *
 * @return {void}
 */
function readyNext(id: string, player: shaka.Player | null, soundOnly: boolean, bridge: Bridge): void {
    if (ahead?.id === id) {
        if (ahead.soundAt !== undefined) {
            void bridge.ready(id, ahead.soundAt);
        }

        return;
    }

    dropAhead();

    const resume = isUser.value && !!setting('privacy.resume');
    const mine: Ahead = {
        id,
        made:  Date.now(),
        video: fetchVideo(id),
        position: resume
            ? api<{ position?: number }>(`/history/${id}`).then((r) => r.position, () => undefined)
            : Promise.resolve(undefined),
    };

    // A failure is fetched again: here a little later, or when it's used.
    mine.video.catch(() => setTimeout(() => ahead === mine && dropAhead(), 3000));
    ahead = mine;

    void (async () => {
        const v = await mine.video.catch(() => undefined);

        if (!v?.playable || v.live) {
            return;
        }

        const at = await mine.position;

        if (ahead === mine) {
            if (player) {
                mine.src       = manifestSrc(id, soundOnly);
                mine.preloaded = player.preload(mine.src, at || null, 'application/dash+xml').catch(() => null);
            }

            // The sound starts where the picture would: where it was left, or after a SponsorBlock skip at the start.
            const intro = (v.segments ?? []).find(
                (x) => x.action === 'skip' && x.start !== undefined && x.end !== undefined && x.start < 1,
            );

            mine.soundAt = Math.max(at ?? 0, intro?.end ?? 0);
            void bridge.ready(id, mine.soundAt);
        }
    })();
}

/**
 * Takes what was readied for a video, if it was this one and is still fresh. Anything else readied is kept (the
 * video playing may just be reloading).
 *
 * @param {string} id The video's ID
 *
 * @return {Ahead | null}
 */
function takeAhead(id: string): Ahead | null {
    const mine = ahead;

    if (mine?.id !== id) {
        return null;
    }

    ahead = null;

    if (Date.now() - mine.made > AHEAD_FRESH) {
        void mine.preloaded?.then((m) => m?.destroy());

        return null;
    }

    return mine;
}

/**
 * Drops what was readied, freeing its preload.
 *
 * @return {void}
 */
function dropAhead(): void {
    void ahead?.preloaded?.then((m) => m?.destroy());
    ahead = null;
}

/**
 * A video's details: those readied in advance if there are any (and they arrived), else fetched now.
 *
 * @param {string} id The video's ID
 *
 * @return {Promise<Video>}
 */
function videoDetails(id: string): Promise<Video> {
    const early = ahead?.id === id && Date.now() - ahead.made <= AHEAD_FRESH ? ahead.video : undefined;

    return early ? early.catch(() => fetchVideo(id)) : fetchVideo(id);
}

/**
 * Fetches a video's details. One that's no longer on YouTube is a video that can't be played, rather than an error: a
 * playlist then goes on to the next.
 *
 * @param {string} id The video's ID
 *
 * @return {Promise<Video>}
 */
async function fetchVideo(id: string): Promise<Video> {
    try {
        return await api<Video>(`/videos/${id}`);
    } catch (err) {
        if (err instanceof ApiError && err.code === 'videoGone') {
            return { id, title: '', playable: false, reason: err.message, reasonCode: err.code } as Video;
        }

        throw err;
    }
}

/**
 * One shaka player for as long as the watch page is open; each video is loaded into it. Moving to another video (a
 * related one, the next in a playlist) keeps full screen, volume and speed.
 *
 * @param {Video}               video     The video to play
 * @param {number | undefined}  start     Where to start (seconds), if not at the beginning or the saved position
 * @param {(s: string) => void} onNote    Shows a short message over the player
 * @param {() => void}          onEnded   Called when the video ends
 * @param {boolean}             audioOnly Play the sound only (no video is fetched)
 * @param {RefObject<PlaylistPlay | undefined>} playingIn The playlist it plays in, if any (kept in the History)
 * @param {RefObject<() => string | undefined>} upcoming  The video that follows straight on at the end, if one does
 * @param {RefObject<boolean>}  nextSound Whether the video after this one will play the sound only
 *
 * @return {Player}
 */
function usePlayer(
    video: Video,
    start: number | undefined,
    onNote: (s: string) => void,
    onEnded: () => void,
    audioOnly: boolean,
    playingIn: RefObject<PlaylistPlay | undefined>,
    upcoming: RefObject<() => string | undefined>,
    nextSound: RefObject<boolean>,
): Player {
    const box      = useRef<HTMLDivElement>(null);
    const el       = useRef<HTMLVideoElement>(null);
    const shakaRef = useRef<{ player: shaka.Player; ready: Promise<void> } | null>(null);
    const bridges  = useRef<Bridge[]>([]);
    // The element whose end moves the page on: the main one, or a bridge's in the background.
    const sounding = useRef<HTMLMediaElement | null>(null);
    const keeping  = useRef<KeepAlive | null>(null);
    const sleep    = useRef<SleepTimer | null>(null);
    const endedRef = useRef(onEnded);
    const videoRef = useRef(video);

    videoRef.current = video;
    endedRef.current = onEnded;

    const [error, setError]     = useState<string>();
    const [reloads, setReloads] = useState(0);
    const loadedId              = useRef('');
    const currentId             = useRef('');

    currentId.current = video.id;

    // Whether the video loaded is sound only, and the last position a video played at (for reloads): kept only while
    // it's loaded (`ready`), as the old video plays on while the next one loads.
    const loadedSound  = useRef(false);
    // The captions (if any) the last video had on when it was left or loaded again.
    const captionsLeft = useRef<{ id: string; track?: shaka.extern.TextTrack }>(null);
    const lastAt       = useRef({ id: '', at: 0, ready: false });
    const background            = useBackgroundSound(el, () => {
        if (loadedSound.current && !audioOnly) {
            setReloads((n) => n + 1);
        }
    });

    // The player itself: created once.
    useEffect(() => {
        const videoEl = el.current!;
        const player  = new shaka.Player();
        const ui      = new shaka.ui.Overlay(player, box.current!, videoEl);

        ui.configure({
            overflowMenuButtons:   ['quality', 'playback_rate', 'captions', 'language'],
            // Chapter boundaries show as dark gaps in the bar, as on YouTube.
            seekBarColors:         { played: '#f00', chapters: 'rgba(0, 0, 0, 0.85)' },
            playbackRates:         [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4],
            playbackRateSliderMax: 4,

            // A tap on the time would switch it to the time left ("-3:21"), easily done by accident on a phone.
            allowTogglePresentationTime: false,
        });
        player.configure({
            streaming: {
                ignoreTextStreamFailures: true,
                bufferingGoal:            30,
                rebufferingGoal:          2,
                bufferBehind:             30,
                retryParameters:          { maxAttempts: 4, baseDelay: 500, backoffFactor: 2, timeout: 60_000 },
            },
        });
        shakaRef.current = { player, ready: player.attach(videoEl) };

        // Two bridges: in the background one plays while the other readies the video after.
        const pair   = [new Bridge(), new Bridge()];
        const unlock = () => pair.forEach((b) => b.unlock());

        bridges.current = pair;
        document.addEventListener('pointerdown', unlock, { capture: true, once: true });
        document.addEventListener('keydown', unlock, { capture: true, once: true });
        (window as { shakaPlayer?: shaka.Player }).shakaPlayer = player; // for the keyboard shortcuts

        // Only Android cuts an app off between two sounds.
        const tone = document.createElement('audio');
        const keep = new KeepAlive(tone, {
            sounding: () => sounding.current,
            away:     () => soundAlone(videoEl),
            moving: () => {
                const s = sounding.current;

                return !!s && secondsLeft(s) < KEEP_ALIVE_LEAD && !!upcoming.current!();
            },
            log: logPlay,
        });
        // After a phone call the browser plays on everything that was playing, the tone included.
        const onTone = () => keep.hold();

        if (/Android/i.test(navigator.userAgent)) {
            tone.loop       = true;
            tone.src        = URL.createObjectURL(new Blob([quietTone()], { type: 'audio/wav' }));
            keeping.current = keep;
            tone.addEventListener('play', onTone);
        }

        const unwatch = watchPlayers({ main: videoEl, 'sound 1': pair[0]!.el, 'sound 2': pair[1]!.el, tone });

        const sleeping = startSleepTimer(
            {
                sounding: () => {
                    const from = sounding.current;

                    return [videoEl, ...pair.map((b) => b.el)].some((e) => e !== from && !e.paused) ? null : from;
                },
                place: () => {
                    const from = sounding.current;
                    const v    = videoRef.current;

                    // The main player still has the last video's position until the next has loaded.
                    if (!from || lastAt.current.id !== v.id || (from === videoEl && !lastAt.current.ready)) {
                        return undefined;
                    }

                    return { id: v.id, title: v.title, href: watchHref(v.id, playingIn.current), at: from.currentTime };
                },
                stop: () => {
                    keeping.current?.stop('sleep timer');
                    pair.filter((b) => b.playing).forEach((b) => b.el.pause());
                    videoEl.pause();
                },
            },
            [videoEl, ...pair.map((b) => b.el)],
            () => sounding.current,
        );

        sleep.current = sleeping.timer;

        const named = [['main', player], ['sound 1', pair[0]!.player], ['sound 2', pair[1]!.player]] as const;

        for (const [name, p] of named) {
            p.addEventListener('error', (e) => {
                const err = (e as CustomEvent<shaka.util.Error>).detail;

                if (document.hidden) {
                    logPlay(`${name}: player error ${err?.code}, severity ${err?.severity}`);
                }
            });
        }

        // A speed picked in the player's menu becomes the account's saved speed.
        let saveTimer: ReturnType<typeof setTimeout> | undefined;
        const onRate = () => {
            const rate = Math.round(player.getPlaybackRate() * 100) / 100;

            if (!(rate >= 0.25 && rate <= 4)) {
                return; // 0 while buffering or seeking
            }

            clearTimeout(saveTimer);
            saveTimer = setTimeout(() => void rememberSetting('playback.speed', rate).catch(() => {}), 800);
        };

        player.addEventListener('ratechange', onRate);

        // At the end, the bridge carries the next video's sound in (if it isn't already), then the page moves on.
        const ended = (e: Event) => {
            const from = e.currentTarget as HTMLMediaElement;

            if (sounding.current !== from) {
                return;
            }

            // Unless a bridge has carried the next one in already: then it stops in that.
            if (!pair.some((b) => b.playing && b.el !== from) && sleeping.timer.ended(from)) {
                return;
            }

            const next = upcoming.current!();

            if (document.hidden) {
                const ready = pair.some((b) => b.isReady(next ?? ''));

                logPlay(next ? `on to the next video, ${ready ? '' : 'not '}loaded ahead` : 'nothing follows');
            }

            if (next) {
                if (soundAlone(videoEl)) {
                    keeping.current?.hold();
                }

                pair.find((b) => b.isReady(next))?.start(from);
            }

            endedRef.current();
        };
        const played = () => {
            if (videoEl.currentTime > 0 && lastAt.current.ready) {
                lastAt.current.at = videoEl.currentTime;
            }
        };

        videoEl.addEventListener('ended', ended);
        videoEl.addEventListener('timeupdate', played);

        for (const b of pair) {
            b.el.addEventListener('ended', ended);
            b.onRefused = () => {
                logPlay('the browser refused to start the next sound');

                if (sounding.current === b.el) {
                    startNextAutomatically = true; // the main player tries instead
                    setReloads((n) => n + 1);
                }
            };
        }

        return () => {
            clearTimeout(saveTimer);
            sleeping.stop();
            sleep.current = null;
            videoEl.removeEventListener('ended', ended);
            videoEl.removeEventListener('timeupdate', played);
            shakaRef.current = null;
            bridges.current  = [];
            sounding.current = null;
            document.removeEventListener('pointerdown', unlock, { capture: true });
            document.removeEventListener('keydown', unlock, { capture: true });
            pair.forEach((b) => b.destroy());
            keep.stop('player closed');
            keeping.current = null;
            tone.removeEventListener('play', onTone);
            URL.revokeObjectURL(tone.src);
            tone.removeAttribute('src');
            tone.load();
            unwatch();
            dropAhead();
            void ui.destroy();
        };
    }, []);

    // Each video: load it, then apply speed, quality, captions, resume, SponsorBlock, progress.
    useEffect(() => {
        const s = shakaRef.current;

        if (!s) {
            return;
        }

        const { player } = s;
        const videoEl    = el.current!;
        const early      = takeAhead(video.id);
        // The bridge with this video's sound, if one is carrying it. In the background it plays on as it is. On screen,
        // the main player loads the video muted, just ahead, then takes the sound; if the bridge was paused meanwhile
        // (or reached the end), it just carries on from there.
        const holder     = video.live ? undefined : bridges.current.find((b) => b.playing && b.id === video.id);
        const away       = soundAlone(videoEl);
        const resting    = !!holder && !away && (holder.el.paused || holder.el.ended);
        const bridging   = !!holder && !away && !resting;
        // Switching sound only on or off (or the picture coming back with the app) reloads the same video: carry on
        // where it was. A load that failed leaves the position at 0: then where it last played.
        const switching  = loadedId.current === video.id;
        const lastPlayed = lastAt.current.id === video.id ? lastAt.current.at : 0;
        const carryOn    = resting
            ? { at: holder.el.currentTime, playing: false }
            : switching
                ? { at: videoEl.currentTime || lastPlayed, playing: !videoEl.paused }
                : undefined;
        const soundOnly = audioOnly || background.current;
        const wasMuted  = videoEl.muted;

        if (!switching) {
            sleep.current?.moved();
        }

        loadedId.current    = video.id;
        loadedSound.current = soundOnly;
        lastAt.current      = { id: video.id, at: lastPlayed, ready: false };

        const autoStart = startsHere(video.id) || startNextAutomatically || bridging || !!carryOn?.playing;

        const startedByNext = startNextAutomatically;

        // Stopped by the sleep timer: loading again (as the app comes back, or is started again) doesn't set it off.
        const asleep = stopFor(video.id);
        const stayQuiet =
            !!asleep?.resting &&
            asleep.id === video.id &&
            (!!carryOn || (navigator as { userActivation?: UserActivation }).userActivation?.hasBeenActive === false);

        startNextAutomatically = false;
        setError(undefined);

        const cleanups: Array<() => void> = [];

        // As this effect is cleaned up: whether the viewer is off to another video, or the player is closing (its own
        // effect, above, has been cleaned up by then), rather than this one loading again.
        const leaving = () => currentId.current !== video.id || !shakaRef.current;

        // The playlist this video is played from: once the page has moved on, `playingIn` is the next one's.
        let playlist   = playingIn.current;
        const playedIn = () => (leaving() ? playlist : (playlist = playingIn.current));

        let cancelled = false;

        // Near the end, ready the video that follows straight on (if one does), and in the last second, time the bridge
        // to start just as this one ends (timeupdate comes only every quarter of a second or so).
        const watchEnd = (from: HTMLMediaElement): (() => void) => {
            let bridgeTimer: ReturnType<typeof setTimeout> | undefined;

            const nearEnd = () => {
                const left = (from.duration || 0) - from.currentTime;
                const next = left > 0 && left < AHEAD_SECS ? upcoming.current!() : undefined;
                const free =
                    bridges.current.find((b) => !b.playing && b.id === next) ?? bridges.current.find((b) => !b.playing);

                clearTimeout(bridgeTimer);

                if (next && !from.paused && soundAlone(videoEl) && secondsLeft(from) < KEEP_ALIVE_LEAD) {
                    keeping.current?.hold();
                }

                if (!next || !free) {
                    return;
                }

                readyNext(next, soundAlone(videoEl) ? null : player, nextSound.current || background.current, free);

                if (left < 1 && !from.paused && free.isReady(next)) {
                    const wait = Math.max(0, (left - BRIDGE_EARLY) / (from.playbackRate || 1));

                    bridgeTimer = setTimeout(() => {
                        if (!from.paused && !from.seeking && upcoming.current!() === next && free.isReady(next)) {
                            free.start(from);
                        }
                    }, wait * 1000);
                }
            };
            const stopTimer = () => clearTimeout(bridgeTimer);
            const onPause   = () => {
                stopTimer();

                // Paused by the viewer or the phone, not at its end: nothing to keep going.
                if (!from.ended && from.paused && sounding.current === from) {
                    keeping.current?.stop('paused');
                }
            };

            from.addEventListener('timeupdate', nearEnd);
            from.addEventListener('pause', onPause);
            from.addEventListener('seeking', stopTimer);

            return () => {
                stopTimer();
                from.removeEventListener('timeupdate', nearEnd);
                from.removeEventListener('pause', onPause);
                from.removeEventListener('seeking', stopTimer);
            };
        };
        const pausing = () => keeping.current?.stop('paused');
        const silent  = () => {
            if (soundAlone(videoEl)) {
                keeping.current?.hold();
            }
        };
        const reload  = () => {
            if (!cancelled) {
                setReloads((n) => n + 1);
            }
        };
        const fail = (msg?: string) =>
            setError(msg === undefined ? undefined : t('watch.playbackFailed', { error: msg }));
        // Frees the bridges of anything but this video and the one that now comes next.
        const dropOthers = () => {
            for (const b of bridges.current) {
                if (b.id !== '' && b !== holder && (b.playing || b.id !== upcoming.current!())) {
                    void b.drop();
                }
            }
        };

        if (holder && away) {
            // In the background: the bridge plays the whole video, with what the main player would have.
            const sound = holder.el;
            const rate  = sound.playbackRate;

            dropOthers();
            videoEl.pause();
            void early?.preloaded?.then((m) => m?.destroy());
            sounding.current    = sound;
            loadedSound.current = false; // the picture comes back by the listener below, not useBackgroundSound's
            background.current  = true;
            holder.loadAhead(true);

            if (rate > 0 && rate !== 1) {
                holder.player.trickPlay(rate, false);
            }

            const onTime    = () => (lastAt.current.at = sound.currentTime || lastAt.current.at);
            const onVisible = () => document.visibilityState === 'visible' && reload();

            sound.addEventListener('timeupdate', onTime);
            document.addEventListener('visibilitychange', onVisible);
            cleanups.push(() => {
                sound.removeEventListener('timeupdate', onTime);
                document.removeEventListener('visibilitychange', onVisible);
            });
            cleanups.push(selfHeal(holder.player, sound, manifestSrc(video.id, true), false, fail, silent, () => {}));
            cleanups.push(mediaSession(sound, video, true, pausing));
            cleanups.push(sponsorBlock(sound, video.segments ?? [], onNote));

            if (reports()) {
                cleanups.push(reportProgress(sound, video, playedIn, leaving));
            }

            cleanups.push(watchEnd(sound));

            return () => {
                cancelled = true;
                cleanups.forEach((f) => f());
            };
        }

        // In the background with no bridge carrying it (next was pressed in the notification): a bridge loads its sound
        // while what was playing plays on, so that the phone doesn't see the app fall silent, then takes over.
        const viaBridge = away && startedByNext && !video.live && video.playable;

        if (!viaBridge) {
            dropOthers();
        }

        sounding.current = viaBridge ? null : videoEl;

        if (resting) {
            void holder.drop();
        }

        // Muted only until the bridge hands the sound back.
        let muted = bridging;

        if (bridging) {
            videoEl.muted = true;
        }

        const unmute = () => {
            if (muted) {
                muted         = false;
                videoEl.muted = wasMuted;
            }
        };
        // The load failed: the bridge stops too.
        const unbridge = () => {
            unmute();

            if (bridging && holder.id === video.id) {
                void holder.drop();
            }
        };

        // If the page moves on, or this video loads again, what follows decides about the bridge.
        cleanups.push(unmute);

        (async () => {
            await s.ready;

            if (!video.playable) {
                unbridge();
                await player.unload().catch(() => {});

                return;
            }

            // Where to start: just ahead of the bridge carrying its sound in, else the link's ?t=, else where this
            // account stopped last time. It's given to load() itself: shaka sets its own start position, overriding a
            // seek made just after. Live: HLS through μTube, starting at the live edge (rewind is up to an hour).
            const live    = !!video.live;
            const lead    = HAND_BACK_LEAD * (holder?.el.playbackRate || 1);
            const bridged = bridging ? holder.el.currentTime + lead : undefined;
            let at        = live ? undefined : (bridged ?? (carryOn ? carryOn.at : start));

            if (!live && at === undefined && isUser.value && setting('privacy.resume')) {
                const position = early
                    ? await early.position
                    : await api<{ position?: number }>(`/history/${video.id}`).then((r) => r.position, () => undefined);

                if (cancelled) {
                    return;
                }

                if (position) {
                    at = position;
                    onNote(t('watch.resumed', { time: fmtTime(position) }));
                }
            }

            if (viaBridge) {
                keeping.current?.hold();

                const free = bridges.current.find((b) => !b.playing);

                await free?.ready(video.id, at ?? 0);

                if (cancelled) {
                    return;
                }

                if (free?.isReady(video.id)) {
                    void early?.preloaded?.then((m) => m?.destroy());
                    free.start(bridges.current.find((b) => b.playing)?.el ?? videoEl);
                    reload();

                    return;
                }

                dropOthers();
                sounding.current = videoEl;
            }

            const src = live
                ? `/api/v0/live/${video.id}/master.m3u8${soundOnly ? '?audio=1' : ''}`
                : manifestSrc(video.id, soundOnly);
            // Its start preloaded near the end of the video before (if it was readied the way it now loads).
            const preloaded = early?.src === src ? await early.preloaded : null;

            if (!preloaded) {
                void early?.preloaded?.then((m) => m?.destroy());
            }

            if (cancelled) {
                void preloaded?.destroy();

                return;
            }

            try {
                await player.load(preloaded ?? src, at || undefined).catch((e) => {
                    if (!preloaded) {
                        throw e;
                    }

                    return player.load(src, at || undefined); // the preload failed: load it afresh
                });
            } catch (e: any) {
                if (cancelled) {
                    return;
                }

                logPlay(`loading failed: ${e?.code ?? e?.name ?? '?'}`); // no more than that: it may name the video

                if (bridging && soundAlone(videoEl)) {
                    return reload(); // left meanwhile: the bridge plays on
                }

                unbridge();

                // Out of sight there's no one to tell, and the phone may have cut the app off: it's tried again when
                // the app is back on screen or the connection returns.
                if (!document.hidden) {
                    fail(loadError(e));
                }

                const again = () => {
                    if (document.visibilityState === 'visible') {
                        startNextAutomatically = autoStart;

                        if (!lastPlayed) {
                            loadedId.current = ''; // never played: start it as new
                        }

                        reload();
                    }
                };

                document.addEventListener('visibilitychange', again);
                window.addEventListener('online', again);
                cleanups.push(() => {
                    document.removeEventListener('visibilitychange', again);
                    window.removeEventListener('online', again);
                });

                return;
            }

            if (cancelled) {
                return;
            }

            lastAt.current.ready = true;

            // Chapters: shaka marks them on the bar and names them when hovering. Built here from what
            // the page already has, so no request. The preview pictures likewise, each fetched when hovered over.
            const addTracks = () => {
                const length = videoEl.duration || video.duration || 0;

                if (!live && !soundOnly && video.previews && Number.isFinite(length)) {
                    void player
                        .addThumbnailsTrack(previewsVtt(video.previews, length, location.origin), 'text/vtt')
                        .catch(() => {});
                }

                if (!live && video.chapters?.length) {
                    void player
                        .addChaptersTrack(
                            chaptersVtt(video.chapters, videoEl.duration || video.duration || 0),
                            'und',
                            'text/vtt',
                        )
                        .catch(() => {});
                }
            };

            cleanups.push(selfHeal(player, videoEl, src, live, fail, silent, addTracks));
            cleanups.push(mediaSession(videoEl, video, soundOnly, pausing));

            if (live) {
                unbridge();
                applyQuality(player);

                if (isUser.value && setting('privacy.history')) {
                    cleanups.push(reportLive(videoEl, video));
                }

                if (autoStart || (setting('playback.autoplay') && !stayQuiet)) {
                    await videoEl.play().catch(() => {});
                }

                return;
            }

            cleanups.push(
                sponsorBlock(videoEl, video.segments ?? [], onNote, () => (muted ? wasMuted : videoEl.muted)),
            );
            cleanups.push(markSegments(box.current!, video.segments ?? [], videoEl.duration || video.duration || 0));

            addTracks();

            const speed = setting<number>('playback.speed') ?? 1;

            if (speed !== 1) {
                player.trickPlay(speed, false);
            }

            applyQuality(player);

            if (captionsLeft.current?.id === video.id) {
                // Loaded again (sound only switched off, say): as the viewer had them.
                showCaptionsLike(player, captionsLeft.current.track);
            } else if (setting('playback.captions')) {
                // Your language, written by the creator if possible; else auto-generated; else any
                // written track. (Auto-generated tracks in other languages are rarely worth showing.)
                const lang   = captionLanguage();
                const tracks = player.getTextTracks();
                const isAuto = (tr: (typeof tracks)[number]) => tr.roles?.includes('caption');
                const mine   = tracks.filter((tr) => tr.language.toLowerCase().startsWith(lang));
                const track  = mine.find((tr) => !isAuto(tr)) ?? mine[0] ?? tracks.find((tr) => !isAuto(tr));

                if (track) {
                    player.selectTextTrack(track);
                }
            } else if (captionsLeft.current && !captionsLeft.current.track) {
                // Off in the last video: shaka only remembers the last language chosen, and would show it again.
                player.selectTextTrack(null);
            }

            if (!soundOnly) {
                cleanups.push(() => {
                    if (shakaRef.current) {
                        captionsLeft.current = { id: video.id, track: shownCaptions(player) };
                    }
                });
            }

            if (reports()) {
                cleanups.push(reportProgress(videoEl, video, playedIn, leaving));
            }

            cleanups.push(watchEnd(videoEl));

            if (autoStart || (setting('playback.autoplay') && !stayQuiet)) {
                await videoEl.play().catch(logRefused('the video'));
            }

            if (bridging && !cancelled) {
                if (await holder.handBack(videoEl, wasMuted, () => cancelled)) {
                    muted = false;
                } else {
                    reload(); // the app was left meanwhile: the bridge plays on
                }
            }
        })();

        return () => {
            cancelled = true;
            cleanups.forEach((f) => f());

            // Left while it was loading again, after it had finished: nothing above was there to say so.
            if (finishedId === video.id && leaving()) {
                finishedId = '';
                postProgress(video, playedIn(), lastAt.current.at, video.duration, true, true);
            }
        };
    }, [video.id, audioOnly, reloads]);

    const seek: Seek = (secs) => {
        if (!el.current) {
            return;
        }

        el.current.currentTime = secs;
        void el.current.play().catch(() => {});
        window.scrollTo({ top: 0, behavior: 'smooth' });
    };

    const jump = async (secs: number) => {
        const id    = currentId.current;
        const ready = await until(() => lastAt.current.ready && sounding.current === el.current, 15_000);

        if (ready && currentId.current === id) {
            seek(secs);
        }
    };

    const replay = () => {
        const sound = sounding.current ?? el.current;

        if (sound) {
            sound.currentTime = 0;
            void sound.play().catch(() => {});
        }
    };

    return { box, el, error, seek, jump, replay };
}

/** How long to wait before asking again for what the network failed to fetch (ms), and how often while on screen. */
const RECONNECT_WAIT  = 2000;
const RECONNECT_TRIES = 5;

/** How long to wait for something to arrive after asking again (ms). */
const RECONNECT_CHECK = 3000;

/**
 * The captions being shown, if any.
 *
 * @param {shaka.Player} player The player
 *
 * @return {shaka.extern.TextTrack | undefined}
 */
const shownCaptions = (player: shaka.Player): shaka.extern.TextTrack | undefined =>
    player.getTextTracks().find((track) => track.active);

/**
 * Shows the captions that match ones shown before the video was loaded again, or none if there were none.
 *
 * @param {shaka.Player}                       player The player
 * @param {shaka.extern.TextTrack | undefined} like   The ones before, or undefined if there were none
 *
 * @return {void}
 */
function showCaptionsLike(player: shaka.Player, like: shaka.extern.TextTrack | undefined): void {
    const track = like && player.getTextTracks().find(
        (tr) => tr.language === like.language && tr.label === like.label && tr.roles.join() === like.roles.join(),
    );

    if (track || !like) {
        player.selectTextTrack(track ?? null);
    }
}

/**
 * Picks playback up again when it breaks part way through. A lost connection is only waited out: what's loaded plays
 * on, and the player asks again. Otherwise (a stream request refused, or the phone's browser can't restart the picture
 * when the app comes back from the background: Android stops decoding it while only the sound plays) the video loads
 * again where it was, playing if it was. At most 3 times a minute; after that the error is shown.
 *
 * Nothing is shown, or given up on, while the app is hidden: a phone call pauses the app and may cut it off from the
 * network, and all is well again afterwards. It's tried again when the app is back, the connection returns or play is
 * pressed.
 *
 * @param {shaka.Player}           player  The player
 * @param {HTMLMediaElement}       videoEl The video (or sound) element
 * @param {string}                 src     What to load again
 * @param {boolean}                live    A live stream, which starts again at the live edge
 * @param {(msg?: string) => void} fail    Shows the error once it can't be helped, or (with none) takes it away
 * @param {() => void}             silent  Called just before it loads again while playing, as the sound stops meanwhile
 * @param {() => void}            loaded  Called once it has loaded again (to add the chapters and preview pictures)
 *
 * @return {() => void} A cleanup that stops watching
 */
function selfHeal(
    player: shaka.Player,
    videoEl: HTMLMediaElement,
    src: string,
    live: boolean,
    fail: (msg?: string) => void,
    silent: () => void,
    loaded: () => void,
): () => void {
    const recent: number[] = [];
    let healing            = false;
    let stopped            = false;
    // Whether the viewer wants it playing: a failure doesn't always pause the element.
    let wanted             = !videoEl.paused;
    // Where it last was: a load that failed leaves the element at 0.
    let lastAt             = videoEl.currentTime;
    // Waiting to be loaded again; and while the connection is lost, the tries since, and how far it had loaded by then.
    let held               = false;
    let cutOff             = 0;
    let loadedBefore       = 0;
    let captions: shaka.extern.TextTrack | undefined;
    let round = 0; // a newer try (or a reload) overrides one under way
    let stuckTimer: ReturnType<typeof setTimeout> | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

    const giveUp = (why: string) => {
        held = true;

        if (!document.hidden) {
            fail(why);
        }
    };

    const heal = async (why: string): Promise<void> => {
        if (healing || stopped) {
            return;
        }

        const now = Date.now();

        while (recent.length && now - recent[0]! > 60_000) {
            recent.shift();
        }

        // Paused out of sight (a phone call, say): loading again now would lose the browser's own resuming after it.
        if (recent.length >= 3 || (document.hidden && videoEl.paused)) {
            giveUp(why);

            return;
        }

        // Loading again drops the captions being shown.
        if (!held) {
            captions = shownCaptions(player);
        }

        logPlay(`loading again at ${(videoEl.currentTime || lastAt).toFixed(1)}`);
        recent.push(now);
        healing = true;
        held    = false;
        cutOff  = 0;
        round++;
        clearTimeout(reconnectTimer);

        const at    = videoEl.currentTime || lastAt;
        const rate  = player.getPlaybackRate();
        const again = wanted;

        if (again) {
            silent();
        }

        try {
            await player.load(src, live ? undefined : at || undefined);

            if (stopped) {
                return;
            }

            fail();

            if (rate !== 1 && rate > 0) {
                player.trickPlay(rate, false);
            }

            applyQuality(player);
            loaded();
            showCaptionsLike(player, captions);

            if (again) {
                await videoEl.play().catch(logRefused('the reloaded video'));
            }
        } catch (e: any) {
            if (!stopped) {
                wanted = again;
                giveUp(loadError(e));
            }
        } finally {
            healing = false;
        }
    };
    // How far it's loaded from where it plays (seconds).
    const loadedTo = () => {
        const { buffered, currentTime } = videoEl;

        for (let i = 0; i < buffered.length; i++) {
            if (buffered.start(i) <= currentTime + 0.5 && buffered.end(i) >= currentTime) {
                return buffered.end(i);
            }
        }

        return currentTime;
    };
    // Asks again for what couldn't be fetched, ever less often. Asking isn't always enough: shaka gives up on one
    // quality after another and can get stuck. So if nothing arrives though the server answers, and what's loaded has
    // run out, the video loads again.
    const reconnect = (why: string, wait: number) => {
        const mine = ++round;

        clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(async () => {
            const tries = ++cutOff;

            logPlay(`asking the server again, try ${tries}`);

            const given    = () => stopped || mine !== round;
            const arriving = () => loadedTo() > loadedBefore + 0.1;

            player.retryStreaming();
            await until(() => given() || arriving(), RECONNECT_CHECK);

            if (given()) {
                return;
            }

            if (arriving()) {
                cutOff = 0;

                return;
            }

            const answers = await fetch('/healthz', { cache: 'no-store', signal: AbortSignal.timeout(5000) })
                .then((res) => res.ok, () => false);

            if (given()) {
                return;
            }

            const ranOut = loadedTo() - videoEl.currentTime < 2;

            if (ranOut && (answers || (!document.hidden && tries >= RECONNECT_TRIES))) {
                cutOff = 0;
                void heal(why);
            } else {
                reconnect(why, RECONNECT_WAIT * Math.min(tries, 5));
            }
        }, wait);
    };
    // Something changed for the better: try again what was put off.
    const retry = () => {
        if (held) {
            recent.length = 0;
            void heal('playback stopped');
        } else if (cutOff) {
            cutOff = 1;
            reconnect('playback stopped', 0);
        }
    };

    const onPlayerError = (e: Event) => {
        const err = (e as CustomEvent<shaka.util.Error>).detail;

        if (err?.severity !== shaka.util.Error.Severity.CRITICAL || healing || stopped) {
            return;
        }

        const { HTTP_ERROR, TIMEOUT } = shaka.util.Error.Code;
        const noConnection            = err.code === HTTP_ERROR || err.code === TIMEOUT;

        if (!noConnection || videoEl.error) {
            void heal(String(err.data?.[1] ?? err.code));
        } else if (!cutOff) {
            cutOff       = 1;
            loadedBefore = loadedTo();
            reconnect(String(err.data?.[1] ?? err.code), RECONNECT_WAIT);
        }
    };
    // Its links are dead, whatever is still loaded: every moment until the other source is asked is lost.
    const offStale     = onStale((id) => src.startsWith(`/api/v0/manifest/${id}`) && void heal('stream refused'));
    const onMediaError = () => void heal(videoEl.error?.message || `media error ${videoEl.error?.code ?? '?'}`);
    const onPlay       = () => {
        wanted = true;

        if (!healing) {
            retry();
        }
    };
    const onPause = () => (wanted = false);
    const onTime  = () => (lastAt = videoEl.currentTime || lastAt);
    // Back from the background: a broken element is healed at once; one that should be playing but hasn't moved in
    // 4 seconds (and isn't waiting for the network) is too.
    const onVisible = () => {
        clearTimeout(stuckTimer);

        if (document.visibilityState !== 'visible') {
            return;
        }

        if (videoEl.error) {
            held = true;
        }

        const broken = held;

        retry();

        if (broken) {
            return;
        }

        const from = videoEl.currentTime;

        stuckTimer = setTimeout(() => {
            if (wanted && !videoEl.paused && videoEl.currentTime === from && navigator.onLine) {
                void heal('playback stopped after returning to the app');
            }
        }, 4000);
    };

    player.addEventListener('error', onPlayerError);
    videoEl.addEventListener('error', onMediaError);
    videoEl.addEventListener('play', onPlay);
    videoEl.addEventListener('pause', onPause);
    videoEl.addEventListener('timeupdate', onTime);
    window.addEventListener('online', retry);
    document.addEventListener('visibilitychange', onVisible);

    return () => {
        stopped = true;
        clearTimeout(stuckTimer);
        clearTimeout(reconnectTimer);
        offStale();
        player.removeEventListener('error', onPlayerError);
        videoEl.removeEventListener('error', onMediaError);
        videoEl.removeEventListener('play', onPlay);
        videoEl.removeEventListener('pause', onPause);
        videoEl.removeEventListener('timeupdate', onTime);
        window.removeEventListener('online', retry);
        document.removeEventListener('visibilitychange', onVisible);
    };
}

/**
 * Title, channel and picture on the lock screen and in media notifications, with their buttons. On a phone or tablet,
 * a video with a picture also asks to go into picture-in-picture by itself when the app is left (where the browser
 * offers that; others ignore it), so it plays on there.
 *
 * @param {HTMLVideoElement} videoEl   The video element
 * @param {Video}            v         The video playing
 * @param {boolean}          soundOnly Whether it's loaded as sound only (with no picture to show)
 * @param {() => void}       pausing   Called just before the notification's pause button pauses it
 *
 * @return {() => void} A cleanup that removes the handlers
 */
function mediaSession(
    videoEl: HTMLMediaElement,
    v: Video,
    soundOnly: boolean,
    pausing: () => void,
): () => void {
    if (!('mediaSession' in navigator)) {
        return () => {};
    }

    const ms = navigator.mediaSession;

    ms.metadata = new MediaMetadata({
        title:  v.title,
        artist: v.channel?.name ?? '',
        artwork: v.thumbnail
            ? [{ src: new URL(v.thumbnail, location.href).href, sizes: '480x360', type: 'image/jpeg' }]
            : [],
    });

    const handlers: Array<[MediaSessionAction, MediaSessionActionHandler]> = [
        ['play', () => void videoEl.play().catch(logRefused('play from the controls'))],
        [
            'pause',
            () => {
                pausing();
                videoEl.pause();
            },
        ],
        [
            'seekbackward',
            (d) => {
                videoEl.currentTime = Math.max(0, videoEl.currentTime - (d.seekOffset ?? 10));
            },
        ],
        [
            'seekforward',
            (d) => {
                videoEl.currentTime += d.seekOffset ?? 10;
            },
        ],
        [
            'seekto',
            (d) => {
                if (d.seekTime !== undefined) {
                    videoEl.currentTime = d.seekTime;
                }
            },
        ],
    ];

    if (MOBILE && !soundOnly && document.pictureInPictureEnabled) {
        handlers.push([
            'enterpictureinpicture' as MediaSessionAction,
            () => void (videoEl as HTMLVideoElement).requestPictureInPicture().catch(() => {}),
        ]);
    }

    for (const [action, handler] of handlers) {
        try {
            ms.setActionHandler(action, (d) => {
                logPlay(`${action} from the notification, lock screen or headphones`);
                touched();
                handler(d);
            });
        } catch {
            // Not supported by this browser.
        }
    }

    return () => {
        for (const [action] of handlers) {
            try {
                ms.setActionHandler(action, null);
            } catch {
                // Not supported.
            }
        }
    };
}

/**
 * The next and previous track buttons in the media notification (and on the lock screen, headphones and keyboard
 * media keys), shown only while there is somewhere to go.
 *
 * @param {{ next: () => void; prev: () => void }} nav     Moves to the next or previous video
 * @param {boolean}                                hasNext Whether there is a next video
 * @param {boolean}                                hasPrev Whether there is a previous video
 *
 * @return {void}
 */
function useTrackButtons(nav: { next: () => void; prev: () => void }, hasNext: boolean, hasPrev: boolean): void {
    const navRef = useRef(nav);

    navRef.current = nav;

    useEffect(() => {
        if (!('mediaSession' in navigator)) {
            return;
        }

        const set = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
            try {
                navigator.mediaSession.setActionHandler(action, handler);
            } catch {
                // Not supported by this browser.
            }
        };

        const pressed = (what: 'next' | 'prev') => () => {
            logPlay(`${what} from the notification, lock screen or headphones`);
            touched();
            navRef.current[what]();
        };

        set('nexttrack', hasNext ? pressed('next') : null);
        set('previoustrack', hasPrev ? pressed('prev') : null);

        return () => {
            set('nexttrack', null);
            set('previoustrack', null);
        };
    }, [hasNext, hasPrev]);
}

/**
 * Skips or mutes SponsorBlock segments as they come up.
 *
 * @param {HTMLVideoElement}    videoEl The video element
 * @param {Segment[]}           segs    The video's segments
 * @param {(s: string) => void} note    Shows a short message over the player
 * @param {() => boolean}       [viewerMuted] Whether the viewer has it muted (by default: whether it's muted now)
 *
 * @return {() => void} A cleanup
 */
function sponsorBlock(
    videoEl: HTMLMediaElement,
    segs: Segment[],
    note: (s: string) => void,
    viewerMuted: () => boolean = () => videoEl.muted,
): () => void {
    const ranges = segs.filter(
        (x) =>
            (x.action === 'skip' || x.action === 'mute') &&
            x.start !== undefined &&
            x.end !== undefined &&
            x.end > x.start,
    );

    if (!ranges.length) {
        return () => {};
    }

    let mutedByUs = false;
    let before    = false; // whether the viewer had it muted
    const onTime = () => {
        const now    = videoEl.currentTime;
        const inMute = ranges.some((r) => r.action === 'mute' && now >= r.start! && now < r.end!);

        if (inMute !== mutedByUs) {
            before        = inMute ? viewerMuted() : before;
            videoEl.muted = inMute || before;
            mutedByUs     = inMute;
        }

        const skip = ranges.find((r) => r.action === 'skip' && now >= r.start! && now < r.end! - 0.5);

        if (skip) {
            videoEl.currentTime = skip.end!;
            note(
                t('watch.skipped', {
                    category: label(skip.category),
                    from:     fmtTime(skip.start!),
                    to:       fmtTime(skip.end!),
                }),
            );
        }
    };

    videoEl.addEventListener('timeupdate', onTime);

    return () => {
        videoEl.removeEventListener('timeupdate', onTime);

        // Left within a muted part: the next video isn't muted too.
        if (mutedByUs) {
            videoEl.muted = before;
        }
    };
}

/**
 * A SponsorBlock category as words, in the viewer's language.
 *
 * @param {string} category The category, e.g. `music_offtopic`
 *
 * @return {string}
 */
const label = (category: string): string => {
    const key = `sb.${category}`;

    return hasMessage(key) ? t(key) : category.replace(/_/g, ' ');
};

/**
 * The language to prefer captions in: the app's ("zh-Hant" → "zh").
 *
 * @return {string}
 */
const captionLanguage = (): string => document.documentElement.lang.split('-')[0]!.toLowerCase();

const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];

/** What the keyboard shortcuts do beyond the player itself. */
interface ShortcutActions {
    /** Moves to the next video. */
    next:     () => void;
    /** Moves to the previous video. */
    prev:     () => void;
    /** Switches theatre mode on or off. */
    theatre:  () => void;
    /** While the video plays on speakers: takes the keys that go there. Returns whether it did. */
    speakers: ((key: string) => boolean) | undefined;
}

/**
 * YouTube's keyboard shortcuts: k or space play/pause; j/l 10 s back/on; ←/→ 5 s; ↑/↓ volume; m mute; f full screen; c
 * captions; 0-9 jump to 0-90 %; Home/End; , and . a frame while paused; < and > speed; Shift+N next video; Shift+P
 * previous in a playlist. Not while typing, and not while the player is small (the page is another one). Returns what
 * to flash over the player (speed, volume...).
 *
 * @param {{ current: HTMLVideoElement | null }}   el     The video element
 * @param {{ current: HTMLDivElement | null }}     box    The player's outer element (for full screen)
 * @param {ShortcutActions}                        nav    What the keys do beyond the player
 * @param {boolean}                                active Whether the watch page is showing
 *
 * @return {{ text: string; n: number } | null} What to flash over the player, and a counter that changes with each key
 */
function useShortcuts(
    el: { current: HTMLVideoElement | null },
    box: { current: HTMLDivElement | null },
    nav: ShortcutActions,
    active: boolean,
): { text: string; n: number } | null {
    const [flash, setFlash] = useState<{ text: string; n: number } | null>(null);
    const navRef            = useRef(nav);
    const activeRef         = useRef(active);

    navRef.current    = nav;
    activeRef.current = active;
    useEffect(() => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let n = 0;
        const show = (text: string) => {
            setFlash({ text, n: ++n });
            clearTimeout(timer);
            timer = setTimeout(() => setFlash(null), 700);
        };
        const playPause = (v: HTMLVideoElement) => {
            if (v.paused) {
                void v.play().catch(() => {});
            } else {
                v.pause();
            }
        };

        // Space always plays or pauses, whatever was clicked last: it's taken before the focused button, link or slider
        // gets it (Enter still presses those). Only where it types or ticks something does it keep its meaning.
        let spaceTaken = false;
        const onSpace = (e: KeyboardEvent) => {
            const v = el.current;

            if (e.key !== ' ' || !v || !activeRef.current || e.ctrlKey || e.metaKey || e.altKey) {
                return;
            }

            const target = e.target instanceof Element ? e.target : null;

            if (target?.closest('input:not([type="range"]), textarea, select, [contenteditable]')) {
                return;
            }

            e.preventDefault();
            e.stopPropagation();
            spaceTaken = true;

            if (!e.repeat && !navRef.current.speakers?.(' ')) {
                playPause(v);
            }
        };
        // Some browsers press the focused button when the key is let go.
        const onSpaceUp = (e: KeyboardEvent) => {
            if (e.key === ' ' && spaceTaken) {
                spaceTaken = false;
                e.preventDefault();
                e.stopPropagation();
            }
        };
        const onKey = (e: KeyboardEvent) => {
            const v = el.current;

            if (!v || !activeRef.current || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) {
                return;
            }

            const target = e.target instanceof Element ? e.target : null;

            if (target?.closest('input, textarea, select, [contenteditable]')) {
                return;
            }

            if (navRef.current.speakers?.(e.key)) {
                e.preventDefault();

                return;
            }

            const seekBy = (secs: number) => {
                v.currentTime = Math.max(0, Math.min(v.duration || Infinity, v.currentTime + secs));
                show(`${secs > 0 ? '+' : '−'}${t('watch.seconds', { n: Math.abs(secs) })}`);
            };
            const shaka = (window as { shakaPlayer?: shaka.Player }).shakaPlayer;

            switch (e.key) {
                case 'k':
                case 'K':
                    playPause(v);

                    break;
                case 'j':
                case 'J':
                    seekBy(-10);

                    break;
                case 'l':
                case 'L':
                    seekBy(10);

                    break;
                case 'ArrowLeft':
                    seekBy(-5);

                    break;
                case 'ArrowRight':
                    seekBy(5);

                    break;
                case 'ArrowUp':
                case 'ArrowDown':
                    v.muted = false;
                    v.volume = Math.max(
                        0,
                        Math.min(1, Math.round((v.volume + (e.key === 'ArrowUp' ? 0.05 : -0.05)) * 100) / 100),
                    );
                    show(t('watch.volume', { n: Math.round(v.volume * 100) }));

                    break;
                case 'm':
                case 'M':
                    v.muted = !v.muted;
                    show(v.muted ? t('watch.muted') : t('watch.volume', { n: Math.round(v.volume * 100) }));

                    break;
                case 'f':
                case 'F':
                    if (document.fullscreenElement) {
                        void document.exitFullscreen();
                    } else {
                        void box.current?.requestFullscreen().catch(() => {});
                    }

                    break;
                case 't':
                case 'T':
                    navRef.current.theatre();

                    break;
                case 'c':
                case 'C': {
                    if (!shaka) {
                        return;
                    }

                    // Shaka 5: a selected text track is shown; selecting none hides captions.
                    const tracks = shaka.getTextTracks();
                    const on     = tracks.some((x) => x.active);

                    if (on) {
                        shaka.selectTextTrack(null);
                    } else if (tracks.length) {
                        const lang = captionLanguage();

                        shaka.selectTextTrack(
                            tracks.find((x) => x.language.toLowerCase().startsWith(lang)) ?? tracks[0]!,
                        );
                    }

                    show(on ? t('watch.captionsOff') : tracks.length ? t('watch.captionsOn') : t('watch.noCaptions'));

                    break;
                }
                case 'Home':
                    v.currentTime = 0;

                    break;
                case 'End':
                    if (Number.isFinite(v.duration)) {
                        v.currentTime = v.duration;
                    }

                    break;
                case ',':
                case '.':
                    if (!v.paused) {
                        return;
                    }

                    v.currentTime = Math.max(0, v.currentTime + (e.key === '.' ? 1 : -1) / 30);

                    break;
                case '<':
                case '>': {
                    const now = v.playbackRate;
                    const rate =
                        e.key === '>'
                            ? (SPEEDS.find((r) => r > now + 0.01) ?? 4)
                            : ([...SPEEDS].reverse().find((r) => r < now - 0.01) ?? 0.25);

                    if (shaka) {
                        shaka.trickPlay(rate, false);
                    } else {
                        v.playbackRate = rate;
                    }

                    show(`${fmtNumber(rate)}×`);

                    break;
                }
                case 'N':
                    if (!e.shiftKey) {
                        return;
                    }

                    navRef.current.next();

                    break;
                case 'P':
                    if (!e.shiftKey) {
                        return;
                    }

                    navRef.current.prev();

                    break;
                default:
                    if (/^[0-9]$/.test(e.key) && Number.isFinite(v.duration)) {
                        v.currentTime = (v.duration * Number(e.key)) / 10;

                        break;
                    }

                    return;
            }

            e.preventDefault();
            e.stopPropagation();
        };

        // Taken before Shaka's own shortcuts: in full screen those act on every key as well, so one press would play
        // and pause at once.
        document.addEventListener('keydown', onKey, { capture: true });
        document.addEventListener('keydown', onSpace, { capture: true });
        document.addEventListener('keyup', onSpaceUp, { capture: true });

        return () => {
            document.removeEventListener('keydown', onKey, { capture: true });
            document.removeEventListener('keydown', onSpace, { capture: true });
            document.removeEventListener('keyup', onSpaceUp, { capture: true });
            clearTimeout(timer);
        };
    }, []);

    return flash;
}

/**
 * The preferred quality: a fixed one (the best at or below it), or shaka's choice.
 *
 * @param {shaka.Player} player The shaka player
 *
 * @return {void}
 */
function applyQuality(player: shaka.Player): void {
    const quality = setting<string>('playback.quality');

    player.configure({ abr: { enabled: !quality || quality === 'auto' } });

    if (!quality || quality === 'auto') {
        return;
    }

    const want = Number(quality);
    const best = player
        .getVariantTracks()
        .filter((t) => (t.height ?? 0) <= want)
        .sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || b.bandwidth - a.bandwidth)[0];

    if (best) {
        player.selectVariantTrack(best, true);
    }
}

/**
 * Draws SponsorBlock segments on the seek bar (behind the played part).
 *
 * @param {HTMLElement} box      The player's outer element
 * @param {Segment[]}   segs     The video's segments
 * @param {number}      duration The video's length (seconds)
 *
 * @return {() => void} A cleanup that removes them
 */
function markSegments(box: HTMLElement, segs: Segment[], duration: number): () => void {
    const bar = box.querySelector('.shaka-seek-bar')?.parentElement;

    bar?.querySelector('.utube-sb-markers')?.remove();

    const shown = segs.filter(
        (x) =>
            x.start !== undefined &&
            (x.action === 'highlight' || (['skip', 'mute', 'show'].includes(x.action) && x.end !== undefined)),
    );

    if (!bar || !duration || !shown.length) {
        return () => {};
    }

    const layer = document.createElement('div');

    layer.className = 'utube-sb-markers';

    for (const x of shown) {
        const el    = document.createElement('span');
        const left  = (x.start! / duration) * 100;
        const width = x.action === 'highlight' ? 0.6 : ((x.end! - x.start!) / duration) * 100;

        el.style.left = `${Math.max(0, left)}%`;
        el.style.width = `${Math.max(0.3, Math.min(width, 100 - left))}%`;
        el.style.background = SB_COLOURS[x.category] ?? '#aaa';
        el.title = label(x.category);
        layer.append(el);
    }

    bar.insertBefore(layer, bar.firstChild);

    return () => layer.remove();
}

/**
 * The video's chapters as a WebVTT chapters track (a data: URL).
 *
 * @param {NonNullable<Video['chapters']>} chapters The chapters
 * @param {number}                         duration The video's length (seconds), where the last chapter ends
 *
 * @return {string}
 */
function chaptersVtt(chapters: NonNullable<Video['chapters']>, duration: number): string {
    const stamp  = (s: number) => new Date(Math.max(0, s) * 1000).toISOString().slice(11, 23);
    const sorted = [...chapters].sort((a, b) => a.start - b.start);
    const cues = sorted.map((c, i) => {
        const end = sorted[i + 1]?.start ?? (duration || c.start + 1);

        return `${stamp(c.start)} --> ` +
            `${stamp(Math.max(end, c.start + 0.001))}\n${c.title.replace(/-->/g, '→').replace(/\n/g, ' ')}`;
    });

    return `data:text/vtt;charset=utf-8,${encodeURIComponent(`WEBVTT\n\n${cues.join('\n\n')}\n`)}`;
}

/**
 * A live stream goes into the history once 30 s of it have played (no position: it's live).
 *
 * @param {HTMLVideoElement} videoEl The video element
 * @param {Video}            v       The live stream
 *
 * @return {() => void} A cleanup that stops counting
 */
function reportLive(videoEl: HTMLVideoElement, v: Video): () => void {
    let played = 0;
    let last   = videoEl.currentTime;
    const tick = () => {
        const step = videoEl.currentTime - last;

        last = videoEl.currentTime;

        if (step > 0 && step < 5) {
            played += step; // seeking doesn't count
        }

        if (played < 30) {
            return;
        }

        videoEl.removeEventListener('timeupdate', tick);
        void fetch(`/api/v1/history/${v.id}`, {
            method:  'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                live:        true,
                title:       v.originalTitle ?? v.title,
                channelId:   v.channel?.id,
                channelName: v.channel?.name,
            }),
        }).catch(() => {});
    };

    videoEl.addEventListener('timeupdate', tick);

    return () => videoEl.removeEventListener('timeupdate', tick);
}

/** Seconds to play past a video's `finishAt` before it counts as finished, so passing it on the seek bar doesn't. */
const FINISH_AFTER = 3;

/**
 * Calls back once the video has been watched to the end: played a little past its `finishAt`, or reached its end in any
 * way (skipped to included).
 *
 * @param {HTMLMediaElement} videoEl    The element playing it
 * @param {Video}            v          The video playing
 * @param {() => void}       onFinished Called once
 *
 * @return {() => void} A cleanup
 */
function watchFinished(videoEl: HTMLMediaElement, v: Video, onFinished: () => void): () => void {
    let played = 0;
    let last   = videoEl.currentTime;
    const stop = () => {
        videoEl.removeEventListener('timeupdate', tick);
        videoEl.removeEventListener('seeked', tick);
        videoEl.removeEventListener('ended', done);
    };
    const done = () => {
        stop();
        onFinished();
    };
    const tick = () => {
        const now  = videoEl.currentTime;
        const step = now - last;

        last = now;

        if (videoEl.ended) {
            return done(); // skipped to the end while paused: no "ended" event
        }

        if (v.finishAt !== undefined && now >= v.finishAt && step > 0 && step < 5 && !videoEl.paused) {
            played += step;

            if (played >= FINISH_AFTER) {
                done();
            }
        }
    };

    videoEl.addEventListener('timeupdate', tick);
    videoEl.addEventListener('seeked', tick);
    videoEl.addEventListener('ended', done);

    return stop;
}

/**
 * The video that counts as finished since it was opened ('' if it doesn't yet), kept while it loads again (sound only
 * switched on, say) until the viewer leaves it.
 */
let finishedId = '';

/**
 * Whether the server has any use for progress reports: a history, resume positions, or a Watch later to tidy.
 *
 * @return {boolean}
 */
const reports = (): boolean =>
    isUser.value &&
    !!(setting('privacy.history') || setting('privacy.resume') || setting('playback.removeWatched'));

/**
 * Sends one progress report.
 *
 * @param {Video}                    v        The video
 * @param {PlaylistPlay | undefined} playlist The playlist it plays in, if any
 * @param {number}                   position Where it is (seconds)
 * @param {number | undefined}       duration Its length (seconds)
 * @param {boolean}                  finished Whether it counts as finished
 * @param {boolean}                  left     Whether the viewer is leaving it
 *
 * @return {void}
 */
function postProgress(
    v: Video,
    playlist: PlaylistPlay | undefined,
    position: number,
    duration: number | undefined,
    finished: boolean,
    left: boolean,
): void {
    void fetch(`/api/v1/history/${v.id}`, {
        method:    'POST',
        keepalive: true,
        headers:   { 'content-type': 'application/json' },
        body: JSON.stringify({
            position,
            duration,
            title:       v.originalTitle ?? v.title,
            channelId:   v.channel?.id,
            channelName: v.channel?.name,
            playlist,
            finished,
            finishAt: v.finishAt,
            left,
        }),
    }).catch(() => {});
}

/**
 * Has the server forget how far into a video we were, so that it starts from the beginning when it's next played.
 *
 * @param {{ id: string; title: string; href: string }} v The video, and its address
 *
 * @return {void}
 */
function forgetPosition(v: { id: string; title: string; href: string }): void {
    if (reports()) {
        // With its playlist, or the history would lose that.
        const playlist = playlistFromQuery(Object.fromEntries(new URL(v.href, location.origin).searchParams));

        void api(`/history/${v.id}`, { method: 'POST', body: { position: 0, title: v.title, playlist } })
            .catch(() => {});
    }
}

/**
 * Tells the server how far we got: every 15 s while playing, on pause, when it counts as finished, and when leaving.
 * The playlist it plays in goes with it, so the History can open it there again.
 *
 * @param {HTMLVideoElement}                    videoEl   The video element
 * @param {Video}                               v         The video playing
 * @param {() => PlaylistPlay | undefined}      playedIn  The playlist it plays in, if any
 * @param {() => boolean}                       leaving   Whether the viewer is leaving the video, at the cleanup
 *
 * @return {() => void} A cleanup that sends the position one last time and stops
 */
function reportProgress(
    videoEl: HTMLMediaElement,
    v: Video,
    playedIn: () => PlaylistPlay | undefined,
    leaving: () => boolean,
): () => void {
    let finished = finishedId === v.id;
    const send = (left = false) => {
        if (!videoEl.currentTime || heardOnSpeakers(v.id)) {
            return;
        }

        postProgress(v, playedIn(), videoEl.currentTime, videoEl.duration || v.duration, finished, left);
    };
    const timer = setInterval(() => !videoEl.paused && send(), 15_000);
    const unwatch = watchFinished(videoEl, v, () => {
        finished   = true;
        finishedId = v.id;
        send();
    });

    const onPlaying = () => playsHere(v.id);
    const onPause   = () => send();
    const onHide    = () => send(true);

    videoEl.addEventListener('playing', onPlaying);
    videoEl.addEventListener('pause', onPause);
    window.addEventListener('pagehide', onHide);

    return () => {
        const left = leaving();

        send(left);

        if (left) {
            finishedId = '';
        }

        unwatch();
        clearInterval(timer);
        videoEl.removeEventListener('playing', onPlaying);
        videoEl.removeEventListener('pause', onPause);
        window.removeEventListener('pagehide', onHide);
    };
}

// ---- page -------------------------------------------------------------------------------------

/** The video in the player, and how it was reached. */
interface Current {
    id:        string;
    /** Where to start (seconds), from `?t=`. */
    start?:    number;
    /** The playlist it's being played from (`?list=`), with its repeat and order. */
    playlist?: PlaylistPlay;
}

/** The video element of the player that's showing, so the host can tell whether it's playing. */
let shownVideo: HTMLVideoElement | null = null;

/**
 * The /watch route itself shows nothing: the watch page lives in {@link WatchHost}, outside the router, so that its
 * player can carry on (small, in a corner) on the other pages.
 *
 * @return {null}
 */
export const WatchRoute = (): null => null;

/**
 * The watch page, kept alive across pages. On /watch it's the whole page; elsewhere, while a video plays on (or after
 * the small-player button), only its player shows, pinned to a bottom corner. Opening another video replaces it.
 *
 * @return {JSX.Element | null}
 */
export function WatchHost(): JSX.Element | null {
    const { path, url, query, route } = useLocation();
    const [current, setCurrent]       = useState<Current | null>(null);
    const onWatch                     = path === '/watch';
    const wasOnWatch                  = useRef(onWatch);
    const lastPage                    = useRef('/');
    const popOut                      = useRef(false);

    // On the watch page, its address says what plays.
    useEffect(() => {
        if (onWatch) {
            setCurrent({ id: query.v ?? '', start: parseStartTime(query.t), playlist: playlistFromQuery(query) });
        }
    }, [onWatch, query.v, query.t, query.list, query.repeat, query.order, query.seed]);
    // Leaving it: a video that's playing carries on in the small player (or after its button); otherwise it closes.
    useEffect(() => {
        const left = wasOnWatch.current && !onWatch;

        wasOnWatch.current = onWatch;

        if (!onWatch) {
            lastPage.current = url;
        }

        if (!left) {
            return;
        }

        const playing = !!shownVideo && !shownVideo.paused && !shownVideo.ended;
        const keep    = popOut.current || (playing && !!setting('playback.miniPlayer'));

        popOut.current = false;

        if (!keep) {
            setCurrent(null);
        }
    }, [onWatch, url]);

    useEffect(() => {
        playerOpen.value = !!current;
    }, [!!current]);

    if (!current) {
        return null;
    }

    const expand = () => route(watchHref(current.id, current.playlist));
    const shrink = () => {
        popOut.current = true;
        route(lastPage.current);
    };

    return (
        <Watch
            current={current}
            mini={!onWatch}
            onSwitch={setCurrent}
            onExpand={expand}
            onShrink={shrink}
            onClose={() => setCurrent(null)}
        />
    );
}

/** The video to show, whether the player is small, and how to move it about. */
interface WatchProps {
    /** The video, and how it was reached. */
    current: Current;

    /** The player is small, over another page. */
    mini: boolean;

    /** Plays another video in the small player (the next in a playlist). */
    onSwitch: (c: Current) => void;

    /** Back to the video's own page. */
    onExpand: () => void;

    /** Into the small player, back on the last other page. */
    onShrink: () => void;

    /** Stops the video and removes the small player. */
    onClose: () => void;
}

/**
 * Loads the video's details and shows its page (or only its player, when small).
 *
 * @param {WatchProps} props The video, whether the player is small, and how to move it about
 *
 * @return {JSX.Element}
 */
function Watch({ current: c, mini, onSwitch, onExpand, onShrink, onClose }: WatchProps): JSX.Element {
    const { route } = useLocation();
    const id        = c.id;

    const { data: video, error, reload } = useAsync(() => videoDetails(id), [id]);

    // μTube's server couldn't be reached: as when a phone cuts a hidden app off just as it moves on to the next video.
    // Tried again as soon as the app is back on screen or the connection returns; until then, the page stays put.
    const unreachable = error instanceof ApiError && error.status === 0;

    useEffect(() => {
        if (error) {
            logPlay(`the video's details didn't load: ${error instanceof ApiError ? error.status : error.name}`);
        }
    }, [error]);

    useEffect(() => {
        if (!mini && !/^[\w-]{11}$/.test(id)) {
            route('/', true);
        }
    }, [id]);
    useEffect(() => {
        if (!unreachable) {
            return;
        }

        const onVisible = () => document.visibilityState === 'visible' && reload();

        document.addEventListener('visibilitychange', onVisible);
        window.addEventListener('online', reload);

        return () => {
            document.removeEventListener('visibilitychange', onVisible);
            window.removeEventListener('online', reload);
        };
    }, [unreachable]);

    if (error && !(unreachable && document.hidden)) {
        return mini ? <></> : <ErrorBox error={error} retry={reload} />;
    }

    if (!video) {
        return mini ? <></> : <Spinner />;
    }

    // While the next video's details load, the current page (and its player) stays in place.
    const isCurrent = video.id === id;

    return (
        <WatchView
            video={video}
            loadingNext={!isCurrent}
            start={isCurrent ? c.start : undefined}
            playlist={c.playlist}
            mini={mini}
            onSwitch={onSwitch}
            onExpand={onExpand}
            onShrink={onShrink}
            onClose={onClose}
        />
    );
}

/** How near the window's top edge the mouse brings the header back in theatre mode (pixels; the header has 56). */
const HEADER_REACH = 100;

/**
 * Theatre mode has the header out of sight above the page (see the styles, which also keep it while it's in use). It
 * returns when the mouse comes near the window's top edge, and once the player is mostly scrolled away.
 *
 * @param {boolean} on Whether the page is in theatre mode
 *
 * @return {void}
 */
function useTheatreHeader(on: boolean): void {
    useEffect(() => {
        if (!on) {
            return;
        }

        const page     = document.documentElement.classList;
        const onScroll = () => page.toggle('theatre-scrolled', window.scrollY > window.innerHeight / 2);

        const onMove = (e: PointerEvent) =>
            page.toggle('theatre-near', e.pointerType === 'mouse' && e.clientY < HEADER_REACH);
        const onLeave = () => page.remove('theatre-near');

        page.add('theatre-on');
        onScroll();
        window.addEventListener('scroll', onScroll, { passive: true });
        window.addEventListener('pointermove', onMove, { passive: true, capture: true });
        document.documentElement.addEventListener('pointerleave', onLeave);

        return () => {
            window.removeEventListener('scroll', onScroll);
            window.removeEventListener('pointermove', onMove, { capture: true });
            document.documentElement.removeEventListener('pointerleave', onLeave);
            page.remove('theatre-on', 'theatre-scrolled', 'theatre-near');
        };
    }, [on]);
}

/** What plays after this video: the next in the playlist or the first related video. */
interface UpNext {
    id:         string;
    href:       string;
    title:      string;
    thumbnail?: string;
    channel?:   string;

    /** Seconds, when known. */
    duration?: number;

    /** The next in the playlist being played, or queued (which follow straight on, with no countdown). */
    inList?: boolean;

    /** From the queue, which comes before everything else. */
    queued?: boolean;
}

/** What the queue interrupted: gone back to once it's empty. */
const detour = new Detour<UpNext>();

const COUNTDOWN = 5;

/** The unplayable videos passed over since one last played. */
const passedOver = new Set<string>();

/** The video to show and how it was reached. */
interface WatchViewProps {
    /** The video. */
    video: Video;

    /** Where to start (seconds), from `?t=`. */
    start?: number;

    /** The playlist it's being played from (`?list=`), with its repeat and order. */
    playlist?: PlaylistPlay;

    /** Whether the next video is loading (the page dims). */
    loadingNext: boolean;

    /** The player is small, over another page. */
    mini: boolean;

    /** Plays another video in the small player. */
    onSwitch: (c: Current) => void;

    /** Back to the video's own page. */
    onExpand: () => void;

    /** Into the small player. */
    onShrink: () => void;

    /** Stops the video and removes the small player. */
    onClose: () => void;
}

/**
 * The player, title, channel row, description, comments and the related videos or playlist alongside.
 *
 * @param {WatchViewProps} props The video to show and how it was reached
 *
 * @return {JSX.Element}
 */
function WatchView(props: WatchViewProps): JSX.Element {
    const { video, start, playlist: pl, loadingNext, mini, onSwitch, onExpand, onShrink, onClose } = props;

    const { route }                     = useLocation();
    const [note, setNote]               = useState('');
    const [started, setStarted]         = useState(false);
    const [descOpen, setDescOpen]       = useState(false);
    const [actionsOpen, setActionsOpen] = useState(false);
    const [upNext, setUpNext]           = useState<UpNext | null>(null);
    const playlist                      = usePlaylist(pl, video.id);
    const list                          = pl?.id;
    const playingIn                     = useRef(pl);

    // Until the next video takes over, the one still playing is in the playlist it was.
    if (!loadingNext) {
        playingIn.current = pl;
    }

    // What plays after this one, if anything.
    const mode = setting<string>('playback.next') ?? 'playlists';
    const relatedNext = (video.related ?? []).find(
        (it): it is VideoItem => it.type === 'video' && !it.live && !it.upcoming,
    );
    let next: UpNext | null = null;
    // What the playlist has next, queue or not.
    let inPlaylist: UpNext | undefined;

    if (list && mode !== 'never') {
        if (playlist.next) {
            next = inPlaylist = {
                id:        playlist.next.id,
                href:      watchHref(playlist.next.id, pl),
                title:     playlist.next.title,
                thumbnail: playlist.next.thumbnail,
                channel:   playlist.next.channel?.name,
                duration:  playlist.next.duration,
                inList:    true,
            };
        }
    } else if (mode === 'always' && relatedNext) {
        next = {
            id:        relatedNext.id,
            href:      watchHref(relatedNext.id),
            title:     relatedNext.title,
            thumbnail: relatedNext.thumbnail,
            channel:   relatedNext.channel?.name,
            duration:  relatedNext.duration,
        };
    }

    // The queue goes first, and then back to what it interrupted.
    const queued = queue.value.find((v) => v.id !== video.id);

    if (queued) {
        next = {
            id:        queued.id,
            href:      watchHref(queued.id),
            title:     queued.title,
            thumbnail: queued.thumbnail,
            channel:   queued.channel?.name,
            duration:  queued.duration,
            inList:    true,
            queued:    true,
        };
    } else if (!list) {
        next = detour.back(video.id) ?? next;
    }

    // Once it's on, it's no longer waiting.
    useEffect(() => dequeue(video.id), [video.id, queue.value]);

    const nextRef = useRef(next);

    nextRef.current = next;

    // Sound only, except for one video whose picture was asked for "once" (its ID, or '').
    const [wantsSound, setWantsSound] = useState(() => soundOnce.on || !!setting('playback.audioOnly'));
    const [pictureFor, setPictureFor] = useState('');
    const audioOnly                   = wantsSound && pictureFor !== video.id;
    const nextSound                   = useRef(wantsSound);

    nextSound.current = wantsSound;

    // The same video over and over. In a playlist that's its "repeat one"; otherwise it's until another video is on.
    const [loopFor, setLoopFor] = useState('');
    const inList                = playingIn.current;
    const looping               = useRef(false);
    // What the playlist's repeat goes back to.
    const repeatBefore          = useRef(pl?.repeat);

    looping.current = inList ? inList.repeat === 'one' : loopFor === video.id;

    if (pl?.repeat !== 'one') {
        repeatBefore.current = pl?.repeat;
    }

    // At the end: the same video again (looping, or a playlist of one on repeat), or on to the next. A playlist
    // runs straight on, as on YouTube (the bridge carries the sound across). A related video comes after a countdown,
    // except in the small player, whose corner has no room for it, and on a hidden page: no one sees it, and the
    // browser slows its timer down.
    const ended = () => {
        const n = nextRef.current;

        if (looping.current || n?.id === video.id) {
            if (document.hidden) {
                logPlay('the same video again');
            }

            replay();
        } else if (n) {
            if (n.inList || mini || document.hidden) {
                go(n.href);
            } else {
                setUpNext(n);
            }
        }
    };
    // The video that follows straight on at the end (as `ended` decides), readied near it.
    const followsOn = () => {
        const n = nextRef.current;

        if (isStopping()) {
            return undefined; // the sleep timer is ending it here
        }

        return n && (n.inList || mini || document.hidden) && !looping.current && n.id !== video.id ? n.id : undefined;
    };
    const upcoming = useRef(followsOn);

    upcoming.current = followsOn;

    const player = usePlayer(video, start, setNote, ended, audioOnly, playingIn, upcoming, nextSound);

    const { box, el, error, seek, jump, replay } = player;
    // Sound only: off (the picture back), always (the account's setting) or once (until the app is left and back); or
    // the picture back once, for this video.
    const setSound = (mode: SoundMode) => {
        if (mode === 'picture') {
            setPictureFor(video.id);
            setNote(t('watch.pictureOnceOn'));

            return;
        }

        setPictureFor('');

        const notes = { off: 'watch.pictureBack', once: 'watch.soundOnlyOnceOn', always: 'watch.soundOnlyOn' } as const;

        soundOnce.on   = mode === 'once';
        soundOnce.left = false;
        setWantsSound(mode !== 'off');
        setNote(t(notes[mode]));

        if (mode !== 'once' && !!setting('playback.audioOnly') !== (mode === 'always')) {
            void rememberSetting('playback.audioOnly', mode === 'always').catch(() => {});
        }
    };

    // Sound only once ends when the app is back on screen after being left.
    useEffect(() => {
        const onVisibility = () => {
            if (!soundOnce.on) {
                return;
            }

            if (document.visibilityState === 'hidden') {
                soundOnce.left = true;
            } else if (soundOnce.left) {
                setSound(setting('playback.audioOnly') ? 'always' : 'off');
            }
        };

        document.addEventListener('visibilitychange', onVisibility);

        return () => document.removeEventListener('visibilitychange', onVisibility);
    }, []);

    // The picture back once: until another video plays, or the app is back on screen after being left.
    useEffect(() => {
        if (!pictureFor) {
            return;
        }

        if (pictureFor !== video.id) {
            return setPictureFor('');
        }

        let left = false;
        let timer: ReturnType<typeof setTimeout> | undefined;

        const onVisibility = () => {
            clearTimeout(timer);

            if (document.hidden) {
                left = true;
            } else if (left) {
                // Not at once: the browser first plays on what it paused as the app was left, and so will the sound.
                timer = setTimeout(() => {
                    setPictureFor('');
                    setNote(t('watch.soundOnlyOn'));
                }, PICTURE_ENDS);
            }
        };

        document.addEventListener('visibilitychange', onVisibility);

        return () => {
            clearTimeout(timer);
            document.removeEventListener('visibilitychange', onVisibility);
        };
    }, [pictureFor, video.id]);

    if (!mini) {
        document.title = video.title ? `${video.title} - μTube` : 'μTube';
    }

    // The next video: its own page, or in the small player without leaving the page you're on.
    const go = (href: string) => {
        startNextAutomatically = true;
        setUpNext(null);

        if (nextRef.current?.queued && nextRef.current.href === href) {
            detour.enter(video.id, nextRef.current.id, inPlaylist);
        }

        if (!mini) {
            return route(href);
        }

        const u = new URL(href, location.origin);

        onSwitch({
            id:       u.searchParams.get('v') ?? '',
            playlist: playlistFromQuery(Object.fromEntries(u.searchParams)),
        });
    };
    const asleep = mini || loadingNext ? null : stopFor(video.id);
    // Back to where something was last touched before the sleep timer stopped it, maybe some videos ago.
    const wakeUp = (s: Stopped) => {
        const back = s.touched;

        keepStop(null);

        if (!back) {
            return;
        }

        if (back.id !== s.id) {
            // The one it stopped in is to be heard from its start when its turn comes again, not from there.
            if (video.id === s.id && el.current) {
                el.current.pause();
                el.current.currentTime = 0;
            }

            forgetPosition(s);
        }

        if (back.id === video.id) {
            void jump(back.at);
        } else {
            go(`${back.href}&t=${Math.max(1, Math.floor(back.at))}`);
        }
    };
    // The next and previous videos, for the keyboard (Shift+N, Shift+P) and the media notification's buttons.
    const nav = {
        next: () => {
            // Asked for, so whether videos follow on by themselves (playback.next) doesn't matter.
            const other = playlist.next ? watchHref(playlist.next.id, pl) : relatedNext && watchHref(relatedNext.id);
            const n     = nextRef.current ?? (other && { href: other });

            if (n && n.href !== watchHref(video.id, pl)) {
                go(n.href);
            }
        },
        prev: () => {
            if (pl && playlist.prev && playlist.prev.id !== video.id) {
                go(watchHref(playlist.prev.id, pl));
            }
        },
    };
    // Theatre mode: kept in the account's settings; for a guest, until the page is loaded again.
    const [theatre, setTheatre] = useState(() => !!setting('playback.theatre'));
    const toggleTheatre = () => {
        setTheatre(!theatre);
        window.scrollTo(0, 0);
        void rememberSetting('playback.theatre', !theatre).catch(() => {});
    };
    // Playing on speakers, this page's player is a remote control for them.
    const remote   = loadingNext ? undefined : onSpeakers(video.id);
    const speakers = remote && ((key: string) => speakerKey(remote, key));
    // What follows on speakers: the queue, then the rest of the playlist (what's before is there to go back to).
    const inOrder  = useRef('');

    // Where the playlist had got to, for when a queued video is on that isn't in it.
    if (!loadingNext && (playlist.index >= 0 || !pl)) {
        inOrder.current = video.id;
    }

    const forSpeakers = async (): Promise<SpeakerPlaylist | undefined> => {
        const waiting = queue.value.filter((v) => v.id !== video.id);

        const loop = !pl && looping.current;

        if (!pl && !waiting.length && !loop) {
            return undefined;
        }

        const queuedIds = new Set(waiting.map((v) => v.id));
        const all       = pl ? await playlist.all() : [];
        const at        = all.findIndex((v) => v.id === inOrder.current);
        const before    = all.slice(0, all[at]?.id === video.id ? at : at + 1);
        const can = (v: VideoItem) =>
            !v.live && !v.upcoming && !queuedIds.has(v.id) && v.id !== video.id;

        return {
            items: [...before.filter(can), video, ...waiting, ...all.slice(at + 1).filter(can)]
                .map(({ id, title }) => ({ id, title })),
            playlist: pl,
            loop,
        };
    };

    useFollow(loadingNext ? '' : video.id, go);

    // Repeat, order or the queue changed while it plays there: that goes for the speakers too. Not when a queued video
    // has come on and so left the queue: they know that already.
    const how   = JSON.stringify(pl);
    const after = queue.value.map((v) => v.id).filter((id) => id !== video.id).join();
    const known = useRef({ id: '', how, after });

    useEffect(() => {
        const before = known.current;

        if (loadingNext) {
            return;
        }

        known.current = { id: video.id, how, after };

        if (remote && before.id === video.id && (before.how !== how || before.after !== after)) {
            void forSpeakers().then((list) => changeList(remote, list ?? { items: [] })).catch(() => {});
        }
    }, [video.id, how, after, loadingNext]);

    const flash     = useShortcuts(el, box, { ...nav, theatre: toggleTheatre, speakers }, !mini);
    // Only with something to see, and not in the small player, which leaves the other pages as they are.
    const inTheatre = theatre && !mini && video.playable;

    useTheatreHeader(inTheatre);

    useTrackButtons(nav, !!(next || relatedNext), !!(list && playlist.prev));

    // The player's own buttons: only for a playlist or the queue, not for whatever is related.
    const navNow = useRef(nav);
    const ahead  = !!(next?.inList || playlist.next);
    const behind = !!(list && playlist.prev);

    navNow.current = nav;

    useEffect(() => {
        skips.value = {
            next:     ahead ? () => navNow.current.next() : undefined,
            previous: behind ? () => navNow.current.prev() : undefined,
        };

        return () => (skips.value = {});
    }, [ahead, behind]);

    const toggleLoop = () => {
        const on = !looping.current;

        if (pl) {
            route(watchHref(video.id, { ...pl, repeat: on ? 'one' : repeatBefore.current }), true);
        } else {
            setLoopFor(on ? video.id : '');

            if (remote) {
                void loopOn(remote, on);
            }
        }

        // It has ended, and another is about to follow.
        if (on && upNext) {
            setUpNext(null);
            replay();
        }
    };

    // A new video: fresh page state, back to the top.
    useEffect(() => {
        setLoopFor('');
        setStarted(false);
        setDescOpen(false);
        setActionsOpen(false);
        setNote('');
        setUpNext(null);

        if (!mini) {
            window.scrollTo(0, 0);
        }
    }, [video.id]);

    // On speakers, they know whether it loops: the page may have been opened since.
    useEffect(() => {
        if (remote && !pl) {
            setLoopFor(remote.loop ? video.id : '');
        }
    }, [video.id, remote?.id, remote?.loop]);

    // The picture's shape (width / height): YouTube's, then the video's own once it loads (live streams only have
    // that).
    const [shape, setShape] = useState(video.aspect);

    useEffect(() => setShape(video.aspect), [video.id]);
    useEffect(() => {
        const v = el.current;

        if (!v) {
            return;
        }

        const measure = () => v.videoWidth > 0 && v.videoHeight > 0 && setShape(v.videoWidth / v.videoHeight);

        v.addEventListener('loadedmetadata', measure);
        v.addEventListener('resize', measure);

        return () => {
            v.removeEventListener('loadedmetadata', measure);
            v.removeEventListener('resize', measure);
        };
    }, []);
    // In a playlist, skip past videos that can't be played (once each: with repeat on, they may be all there are).
    useEffect(() => {
        if (loadingNext) {
            return;
        }

        if (video.playable) {
            passedOver.clear();
        } else if ((list || detour.on(video.id)) && next && !passedOver.has(next.id)) {
            passedOver.add(video.id);
            go(next.href);
        }
    }, [video.id, !!next, loadingNext]);
    useEffect(() => {
        const v = el.current;

        if (!v) {
            return;
        }

        const on = () => setStarted(true);

        v.addEventListener('playing', on);
        v.addEventListener('seeked', on);
        shownVideo = v;

        return () => {
            v.removeEventListener('playing', on);
            v.removeEventListener('seeked', on);

            if (shownVideo === v) {
                shownVideo = null;
            }
        };
    }, []);

    const canSaveToList = isUser.value && !!setting('show.library');
    const canDownload   = !!setting('playback.download') && !video.live && !video.upcoming;

    const related   = video.related ?? [];
    const marks     = useWatched(related);
    const waiting   = queue.value.filter((v) => v.id !== video.id);
    const sideBar   = related.length > 0 || !!list || waiting.length > 0;
    const reasonKey = `error.${video.reasonCode}`;
    const reason =
        video.reasonCode && hasMessage(reasonKey) ? t(reasonKey) : (video.reason ?? t('watch.cannotPlay'));

    const layout = mini ? 'mini' : inTheatre ? 'theatre' : '';
    const classes =
        `watch ${sideBar ? 'with-side' : 'solo'} ${loadingNext ? 'loading-next' : ''} ${layout}`;
    // The player takes the picture's shape (not with sound only: its thumbnail is always 16:9). "tall" is anything
    // narrower than 16:9, which the styles stop at the window's height.
    const soundOnly = audioOnly && video.playable;
    const fitted    = !!shape && !soundOnly && setting('playback.fitPlayer') !== false;
    const playerClass =
        `player ${soundOnly ? 'audio-only' : ''} ${fitted ? 'fitted' : ''} ${fitted && shape! < 1.77 ? 'tall' : ''}`;
    const playerStyle = {
        ...(fitted ? { '--video-aspect': String(shape) } : {}),
        ...(soundOnly && video.thumbnail ? { backgroundImage: `url("${video.thumbnail}")` } : {}),
    };

    return (
        <div class={classes}>
            <div class="primary">
                <div class={playerClass} ref={box} style={playerStyle}>
                    {flash && (
                        <div class="kbd-flash" key={flash.n}>
                            {flash.text}
                        </div>
                    )}
                    <video ref={el} playsInline />
                    {video.playable && !started && video.thumbnail && <Cover key={video.id} src={video.thumbnail} />}
                    {!video.playable && (
                        <div class="unplayable">
                            {reason}
                            {video.startsAt && (
                                <div class="muted">
                                    {t('watch.dueToStart', {
                                        when: fmtDate(video.startsAt, {
                                            weekday: 'short',
                                            day:     'numeric',
                                            month:   'short',
                                            hour:    '2-digit',
                                            minute:  '2-digit',
                                        }),
                                    })}
                                </div>
                            )}
                        </div>
                    )}
                    {upNext && (
                        <Countdown next={upNext} onGo={() => go(upNext.href)} onCancel={() => setUpNext(null)} />
                    )}
                    {remote && <SpeakerPanel session={remote} video={video} el={el} />}
                    {mini && !remote && <MiniControls el={el} onExpand={onExpand} onClose={onClose} />}
                </div>
                {error && <p class="error">{error}</p>}
                <div class="title-row">
                    <h1
                        class="video-title"
                        title={video.originalTitle && t('watch.originalTitle', { title: video.originalTitle })}
                    >
                        {video.title}
                    </h1>
                    {video.playable && <SoundButton on={audioOnly} onSet={setSound} />}
                    <PlayOnButton video={video} el={el} start={start} jump={jump} list={forSpeakers} />
                    {/* Narrow screens: the buttons wait behind "⋮", so the title keeps the width. */}
                    <button
                        class={`pill icon-pill more-actions ${actionsOpen ? 'on' : ''}`}
                        aria-expanded={actionsOpen}
                        onClick={() => setActionsOpen(!actionsOpen)}
                        title={t('watch.moreActions')}
                        aria-label={t('watch.moreActions')}
                    >
                        <Svg d="more" />
                    </button>
                    <div class={`title-actions ${actionsOpen ? 'open' : ''}`}>
                        {setting<string>('show.description') === 'collapsed' && video.description && (
                            <button
                                class={`pill icon-pill ${descOpen ? 'on' : ''}`}
                                aria-expanded={descOpen}
                                onClick={() => setDescOpen(!descOpen)}
                                title={t('watch.description')}
                                aria-label={t('watch.description')}
                            >
                                <Svg d="description" />
                            </button>
                        )}
                        {video.playable && !video.live && (
                            <button
                                class={`pill icon-pill ${looping.current ? 'on' : ''}`}
                                aria-pressed={looping.current}
                                onClick={toggleLoop}
                                title={t('watch.loop')}
                                aria-label={t('watch.loop')}
                            >
                                <Svg d="repeatOne" />
                            </button>
                        )}
                        {video.playable && (
                            <button
                                class={`pill icon-pill theatre-button ${theatre ? 'on' : ''}`}
                                aria-pressed={theatre}
                                onClick={toggleTheatre}
                                title={t('watch.theatre')}
                                aria-label={t('watch.theatre')}
                            >
                                <Svg d="theatre" />
                            </button>
                        )}
                        {video.playable && (
                            <button
                                class="pill icon-pill"
                                onClick={onShrink}
                                title={t('watch.miniPlayer')}
                                aria-label={t('watch.miniPlayer')}
                            >
                                <Svg d="miniPlayer" />
                            </button>
                        )}
                        {(canSaveToList || canDownload) && (
                            <SaveButton video={video} playlists={canSaveToList} download={canDownload} />
                        )}
                        <ShareButton id={video.id} />
                    </div>
                </div>
                <ChannelRow video={video} />
                {asleep && (
                    <SleepNote
                        stop={asleep}
                        videoId={video.id}
                        onBack={() => wakeUp(asleep)}
                        onClose={() => keepStop(null)}
                    />
                )}
                <Labels segments={video.segments ?? []} seek={seek} note={note} />
                <Description video={video} seek={seek} open={descOpen} />
                {video.chapters && video.chapters.length > 0 && <Chapters chapters={video.chapters} seek={seek} />}
                {setting<string>('show.comments') !== 'hidden' && (
                    <Comments
                        key={video.id}
                        videoId={video.id}
                        seek={seek}
                        open={setting<string>('show.comments') === 'expanded'}
                    />
                )}
            </div>
            {sideBar && (
                <aside class="secondary">
                    {waiting.length > 0 && (
                        <QueuePanel videos={waiting} onPick={(id) => detour.enter(video.id, id, inPlaylist)} />
                    )}
                    {pl && <PlaylistPanel pl={pl} videoId={video.id} state={playlist} />}
                    {related.map((it) => (
                        <Card key={`${it.type}:${it.id}`} it={it} layout="compact" mark={marks[it.id]} />
                    ))}
                </aside>
            )}
        </div>
    );
}

/** Where the sleep timer stopped, the video shown, and what the buttons do. */
interface SleepNoteProps {
    /** Where it stopped, and where something was last touched. */
    stop: Stopped;

    /** The video on this page. */
    videoId: string;

    /** Goes back to where something was last touched. */
    onBack: () => void;

    /** Takes the note away. */
    onClose: () => void;
}

/**
 * What the sleep timer did: where it stopped, and a button back to where something was last touched, which is about
 * where the listener was last awake.
 *
 * @param {SleepNoteProps} props Where it stopped, and what the buttons do
 *
 * @return {JSX.Element}
 */
function SleepNote({ stop, videoId, onBack, onClose }: SleepNoteProps): JSX.Element {
    const back = stop.touched;

    return (
        <div class="sleep-note" role="status">
            <div>
                <p>{stoppedText(fmtTime(stop.at), stop.minutes)}</p>
                {stop.id !== videoId && (
                    <p class="muted small" dir="auto">
                        {stop.title}
                    </p>
                )}
                {back && (
                    <>
                        <button class="primary" onClick={onBack}>
                            {t('sleep.back', { time: fmtTime(back.at) })}
                        </button>
                        {back.id !== videoId && (
                            <p class="muted small" dir="auto">
                                {back.title}
                            </p>
                        )}
                    </>
                )}
            </div>
            <button class="icon-btn" onClick={onClose} title={t('sleep.dismiss')} aria-label={t('sleep.dismiss')}>
                <Svg d="close" />
            </button>
        </div>
    );
}

/**
 * How sound only is set: off, always (the account's setting), once (until the app is left and back), or still on but
 * with the picture for this video.
 */
type SoundMode = 'off' | 'always' | 'once' | 'picture';

/** Whether sound only is on, and how to change it. */
interface SoundButtonProps {
    on:    boolean;
    onSet: (mode: SoundMode) => void;
}

/**
 * The sound-only button, beside "⋮" (always in sight, on narrow screens too). On a desktop it switches sound only on
 * and off for good. On a phone or tablet, switching it on asks whether for good or once, which lasts until the app is
 * left and back: sound only keeps playing in the background, where a video with a picture is paused. Switching it off
 * asks the same if it's on for good: once is for this video, or until the app is left and back.
 *
 * @param {SoundButtonProps} props Whether it's on, and how to change it
 *
 * @return {JSX.Element}
 */
function SoundButton({ on, onSet }: SoundButtonProps): JSX.Element {
    const { open, setOpen, ref } = usePopover();

    // On only once, it's off again soon anyway: nothing to ask.
    const asks = MOBILE && (!on || !!setting('playback.audioOnly'));
    const press = () => {
        if (asks) {
            setOpen(!open);
        } else if (on) {
            onSet('off');
        } else {
            onSet('always');
        }
    };
    const pick = (mode: SoundMode) => {
        setOpen(false);
        onSet(mode);
    };

    return (
        <div class="sound-only" ref={ref}>
            <button
                class={`pill icon-pill ${on ? 'on' : ''}`}
                aria-pressed={on}
                aria-expanded={asks ? open : undefined}
                onClick={press}
                title={on ? t('watch.soundOnlyTitleOn') : t('watch.soundOnlyTitleOff')}
                aria-label={t('watch.soundOnly')}
            >
                <Svg d="headphones" />
            </button>
            {open && asks && (
                <div class="menu" role="menu">
                    <div class="menu-head">{t(on ? 'watch.pictureAsk' : 'watch.soundOnlyAsk')}</div>
                    <button role="menuitem" onClick={() => pick(on ? 'off' : 'always')}>
                        {t('watch.soundOnlyAlways')}
                    </button>
                    <button role="menuitem" onClick={() => pick(on ? 'picture' : 'once')}>
                        {t('watch.soundOnlyOnce')}
                    </button>
                </div>
            )}
        </div>
    );
}

/** The small player's video, and how to go back to its page or close it. */
interface MiniControlsProps {
    /** The video element. */
    el: RefObject<HTMLVideoElement | null>;

    /** Back to the video's own page. */
    onExpand: () => void;

    /** Stops the video and removes the small player. */
    onClose: () => void;
}

/**
 * The small player's buttons, over the picture: back to the video's page, close, and play / pause.
 *
 * @param {MiniControlsProps} props The video, and how to go back to its page or close it
 *
 * @return {JSX.Element}
 */
function MiniControls({ el, onExpand, onClose }: MiniControlsProps): JSX.Element {
    const [paused, setPaused] = useState(() => el.current?.paused ?? true);

    useEffect(() => {
        const v = el.current;

        if (!v) {
            return;
        }

        const on = () => setPaused(v.paused);

        v.addEventListener('play', on);
        v.addEventListener('pause', on);
        on();

        return () => (v.removeEventListener('play', on), v.removeEventListener('pause', on));
    }, []);

    const toggle = () => {
        const v = el.current;

        if (v?.paused) {
            void v.play().catch(() => {});
        } else {
            v?.pause();
        }
    };

    return (
        <div class={`mini-controls ${paused ? 'paused' : ''}`}>
            <button class="mini-expand" onClick={onExpand} title={t('mini.expand')} aria-label={t('mini.expand')}>
                <Svg d="expand" size={20} />
            </button>
            <button class="mini-close" onClick={onClose} title={t('mini.close')} aria-label={t('mini.close')}>
                <Svg d="close" size={20} />
            </button>
            <button
                class="mini-play"
                onClick={toggle}
                title={paused ? t('mini.play') : t('mini.pause')}
                aria-label={paused ? t('mini.play') : t('mini.pause')}
            >
                <Svg d={paused ? 'play' : 'pause'} size={36} />
            </button>
        </div>
    );
}

/** What's next, and what to do when the count ends or is cancelled. */
interface CountdownProps {
    /** The video that plays next. */
    next: UpNext;

    /** Moves on to it. */
    onGo: () => void;

    /** Stays on this video. */
    onCancel: () => void;
}

/**
 * "Up next" over the end of the video, as YouTube shows it: counts down, then moves on. A large player shows the next
 * video's thumbnail and details with Cancel and Play now; a small one (a phone's) shows its title over a round play
 * button whose ring fills as the count runs, with Cancel below.
 *
 * @param {CountdownProps} props What's next, and what to do when the count ends or is cancelled
 *
 * @return {JSX.Element}
 */
function Countdown({ next, onGo, onCancel }: CountdownProps): JSX.Element {
    const [left, setLeft] = useState(COUNTDOWN);

    useEffect(() => {
        if (left <= 0) {
            onGo();

            return;
        }

        const timer = setTimeout(() => setLeft(left - 1), 1000);

        return () => clearTimeout(timer);
    }, [left]);
    // Leaving the app moves on at once: a phone stops a hidden app that plays nothing, so it would never get there.
    useEffect(() => {
        const onHide = () => document.hidden && onGo();

        document.addEventListener('visibilitychange', onHide);

        return () => document.removeEventListener('visibilitychange', onHide);
    }, []);

    return (
        <div class="up-next" role="dialog" aria-label={t('watch.upNext')}>
            <div class="up-next-card" style={{ '--countdown': `${COUNTDOWN}s` }}>
                <div class="up-next-head">{t('watch.upNextIn', { n: left })}</div>
                <div class="up-next-video">
                    {next.thumbnail && (
                        <div class="up-next-thumb">
                            <img src={next.thumbnail} alt="" />
                            {!!next.duration && <span class="badge">{fmtTime(next.duration)}</span>}
                        </div>
                    )}
                    <div class="up-next-text">
                        <strong>{next.title}</strong>
                        {next.channel && <span>{next.channel}</span>}
                    </div>
                </div>
                <button class="up-next-ring" onClick={onGo} aria-label={t('watch.playNow')}>
                    <svg viewBox="0 0 64 64" aria-hidden="true">
                        <circle class="up-next-track" cx="32" cy="32" r="29" />
                        <circle class="up-next-fill" cx="32" cy="32" r="29" />
                        <path d="M26 21v22l17-11z" />
                    </svg>
                </button>
                <div class="up-next-buttons">
                    <button onClick={onCancel}>{t('watch.cancel')}</button>
                    <button class="up-next-play" onClick={onGo}>
                        {t('watch.playNow')}
                    </button>
                </div>
            </div>
        </div>
    );
}

// ---- playlists --------------------------------------------------------------------------------

/** A playlist being played: its title, videos and whose it is. */
interface PlaylistData {
    /** One of your own (kept by μTube), or a day of the feed: may change while you watch, so it isn't kept long. */
    mine?:       boolean;
    title:       string;
    channel?:    { id: string; name?: string };
    videoCount?: string;
    items:       VideoItem[];
    next?:       string;
}

/** Playlists already loaded on this page, so moving through one doesn't reload it. */
const playlists = new Map<string, PlaylistData>();

/** Where the current video is in the playlist, and what comes before and after it. */
interface PlaylistState {
    data?:  PlaylistData;
    index:  number;
    next?:  VideoItem;
    prev?:  VideoItem;
    error?: Error;
    /** Every video in the order it plays in, loading those that aren't yet. */
    all:    () => Promise<VideoItem[]>;
}

/** The most pages of a playlist loaded to play it bottom to top or shuffled (YouTube's pages hold 100 videos). */
const MAX_PAGES = 30;

/**
 * A playlist's videos, each only where it first comes: the address says which video plays, not which copy of it, so a
 * second one would lead back to what follows the first, round and round.
 *
 * @param {Item[]} items The playlist's items
 *
 * @return {VideoItem[]}
 */
function onceEach(items: Item[]): VideoItem[] {
    const seen = new Set<string>();

    return items.filter((i): i is VideoItem => i.type === 'video' && !seen.has(i.id) && !!seen.add(i.id));
}

/**
 * Loads a playlist: YouTube's, one of the viewer's own, or a day of the feed. YouTube's are kept once loaded.
 *
 * @param {string}                          list   The playlist's ID
 * @param {Set<string>}                     played What's been played of it: a day of the feed keeps these
 * @param {number}                          pages  The most pages to load after the first
 * @param {(got: PlaylistData) => boolean}  enough Whether what's loaded will do
 *
 * @return {Promise<PlaylistData>}
 */
async function loadPlaylist(
    list: string,
    played: Set<string>,
    pages: number,
    enough: (got: PlaylistData) => boolean,
): Promise<PlaylistData> {
    const day  = dayOfList(list);
    const mine = !!day || !!myPlaylistId(list);
    let got    = mine ? undefined : playlists.get(list);
    const path = mine ? `/me/playlists/${myPlaylistId(list)}` : `/playlists/${q(list)}`;
    const pageUrl = (next?: string) =>
        day ? dayPath(day, next, played) : path + (next ? `?next=${q(next)}` : '');

    if (!got) {
        const r = await api<PlaylistData & Page & { name?: string; count?: number; watchLater?: boolean }>(pageUrl());

        got = {
            title:      day ? fmtDay(day) : r.watchLater ? t('nav.watchLater') : (r.name ?? r.title),
            channel:    r.channel,
            videoCount: r.count !== undefined ? String(r.count) : r.videoCount,
            items:      onceEach(r.items),
            next:       r.next,
            mine,
        };

        if (!mine) {
            playlists.set(list, got);
        }
    }

    for (let n = 0; n < pages && got.next && !enough(got); n++) {
        const more: Page = await api<Page>(pageUrl(got.next));

        got = { ...got, items: onceEach([...got.items, ...more.items]), next: more.next };

        if (!mine) {
            playlists.set(list, got);
        }
    }

    return got;
}

/**
 * The playlist being played, and what comes before and after `videoId` in the order it plays in. Top to bottom, further
 * pages are loaded when the current video is near the end of what's loaded (or not found in it yet); bottom to top or
 * shuffled, all of them are (up to {@link MAX_PAGES}). Repeating all, the last video is followed by the first.
 *
 * @param {PlaylistPlay | undefined} pl      The playlist, and how it plays, if playing one
 * @param {string}                   videoId The video playing
 *
 * @return {PlaylistState}
 */
function usePlaylist(pl: PlaylistPlay | undefined, videoId: string): PlaylistState {
    const list              = pl?.id;
    const loadAll           = !!pl?.order;
    const [data, setData]   = useState<PlaylistData | undefined>(list ? playlists.get(list) : undefined);
    const [error, setError] = useState<Error>();

    const shownList = useRef(list);
    // What's been played of it: a day of the feed keeps these, though they've been watched (the rest of what's been
    // watched is left out, if the viewer hides it).
    const played    = useRef(new Set<string>());

    useEffect(() => {
        // Another playlist: nothing of the last one's applies.
        if (shownList.current !== list) {
            shownList.current = list;
            played.current.clear();
            setError(undefined);
            setData(list ? playlists.get(list) : undefined);
        }

        if (!list) {
            return;
        }

        let stop = false;

        played.current.add(videoId);

        (async () => {
            try {
                // Load more while the video isn't found, or is among the last few loaded (at most 10 pages), or
                // all of them for another order.
                const got = await loadPlaylist(list, played.current, loadAll ? MAX_PAGES : 10, ({ items }) => {
                    const i = items.findIndex((it) => it.id === videoId);

                    return !loadAll && i >= 0 && i < items.length - 3;
                });

                if (!stop) {
                    setError(undefined);
                    setData(got);
                }
            } catch (e) {
                if (!stop) {
                    setError(e as Error);
                }
            }
        })();

        return () => {
            stop = true;
        };
    }, [list, videoId, loadAll]);

    const order = useMemo(
        () => (data && pl ? playOrder(data.items.map((it) => it.id), pl) : []),
        [data, pl?.order, pl?.seed],
    );
    const index = data ? data.items.findIndex((it) => it.id === videoId) : -1;
    const at    = index >= 0 ? order.indexOf(index) : -1;
    // Round again only once the whole playlist is loaded: otherwise the "last" video isn't the last.
    const round = pl?.repeat === 'all' && !!data && !data.next;
    const pick  = (i: number | undefined) => (data && i !== undefined ? data.items[i] : undefined);

    return {
        data,
        index,
        next: at >= 0 ? pick(order[at + 1] ?? (round ? order[0] : undefined)) : undefined,
        prev: at >= 0 ? pick(order[at - 1] ?? (round ? order.at(-1) : undefined)) : undefined,
        error,
        all: async () => {
            if (!pl) {
                return [];
            }

            const { items } = await loadPlaylist(pl.id, played.current, MAX_PAGES, () => false);

            return playOrder(items.map((it) => it.id), pl).map((i) => items[i]!);
        },
    };
}

/** The videos waiting, and what to do when one is picked. */
interface QueuePanelProps {
    /** The videos, the next first. */
    videos: VideoItem[];

    /** Called with the ID of a video about to be opened from the queue. */
    onPick: (id: string) => void;
}

/**
 * The picture of a video in the queue or the playlist beside the player, with its length if the settings show lengths.
 *
 * @param {{ video: Pick<VideoItem, 'thumbnail' | 'duration' | 'live'> }} props The video
 *
 * @return {JSX.Element | null}
 */
function PanelThumb({ video: v }: { video: Pick<VideoItem, 'thumbnail' | 'duration' | 'live'> }): JSX.Element | null {
    return v.thumbnail ? (
        <span class="pl-thumb">
            <img src={v.thumbnail} alt="" loading="lazy" />
            {!v.live && !!v.duration && <span class="badge">{fmtTime(v.duration)}</span>}
        </span>
    ) : null;
}

/**
 * The queue beside the player: open one of its videos at once, take it out, or clear it.
 *
 * @param {QueuePanelProps} props The videos waiting, and what to do when one is picked
 *
 * @return {JSX.Element}
 */
function QueuePanel({ videos, onPick }: QueuePanelProps): JSX.Element {
    return (
        <section class="playlist-panel">
            <header>
                <div class="pl-head-text">
                    <span class="pl-title">{t('queue.title')}</span>
                    <div class="muted small">{t('library.videoCount', { n: videos.length })}</div>
                </div>
                <button class="link small" onClick={() => (queue.value = [])}>
                    {t('settings.clear')}
                </button>
            </header>
            <div class="pl-items">
                {videos.map((v, i) => (
                    <div key={v.id} class="queue-item">
                        <a href={watchHref(v.id)} class="pl-item" onClick={() => onPick(v.id)}>
                            <span class="pl-n">{i + 1}</span>
                            <PanelThumb video={v} />
                            <span class="pl-text">
                                <span class="pl-item-title">{v.title}</span>
                                {v.channel?.name && <span class="muted small">{v.channel.name}</span>}
                            </span>
                        </a>
                        <button
                            class="icon-btn"
                            onClick={() => dequeue(v.id)}
                            title={t('common.remove')}
                            aria-label={t('common.remove')}
                        >
                            <Svg d="close" size={20} />
                        </button>
                    </div>
                ))}
            </div>
        </section>
    );
}

/** The playlist, how it plays, and where the current video is in it. */
interface PlaylistPanelProps {
    /** The playlist and its repeat and order. */
    pl: PlaylistPlay;

    /** The video playing. */
    videoId: string;

    /** The playlist's videos and where the current one is. */
    state: PlaylistState;
}

/** Repeat's states, in the order its button goes through them. */
const REPEATS = [undefined, 'all', 'one'] as const;

/** Order's states (top to bottom first), in the order its button goes through them. */
const ORDERS = [undefined, 'up', 'shuffle'] as const;

/**
 * The playlist beside the player, with the current video highlighted and kept in view, and the repeat and order
 * buttons. Both are kept in the address (so in the History too): changing one replaces it.
 *
 * @param {PlaylistPanelProps} props The playlist, how it plays, and where the current video is in it
 *
 * @return {JSX.Element | null}
 */
function PlaylistPanel({ pl: play, videoId, state }: PlaylistPanelProps): JSX.Element | null {
    const box       = useRef<HTMLDivElement>(null);
    const { route } = useLocation();
    const list      = play.id;

    useEffect(() => {
        // Keep the current video in view inside the panel (without scrolling the page).
        const b   = box.current;
        const cur = b?.querySelector<HTMLElement>('.pl-item.on');

        if (b && cur) {
            b.scrollTop = cur.offsetTop - b.offsetTop - 8;
        }
    }, [state.index, !!state.data]);

    // A playlist that can't be listed (a private one, say): just play the video.
    if (state.error && !state.data) {
        return null;
    }

    const pl          = state.data;
    const repeat      = REPEATS[(REPEATS.indexOf(play.repeat) + 1) % REPEATS.length];
    const order       = ORDERS[(ORDERS.indexOf(play.order) + 1) % ORDERS.length];
    const change      = (p: PlaylistPlay) => route(watchHref(videoId, p), true);
    // A new shuffle starts from the video playing.
    const seed        = order === 'shuffle' ? newShuffleSeed(videoId) : undefined;
    const changeOrder = () => change({ ...play, order, seed });
    const repeatName  = t(`watch.repeat.${play.repeat ?? 'off'}`);
    const orderName   = t(`watch.order.${play.order ?? 'down'}`);

    return (
        <section class="playlist-panel">
            <header>
                <div class="pl-head-text">
                    <a href={`/playlist?list=${q(list)}`} class="pl-title">
                        {pl?.title ?? t('card.playlist')}
                    </a>
                    <div class="muted small">
                        {pl?.channel?.name && `${pl.channel.name} • `}
                        {pl && state.index >= 0
                            ? `${state.index + 1} / ${pl.videoCount?.replace(/\D/g, '') || pl.items.length}`
                            : ''}
                    </div>
                </div>
                <button
                    class={`pl-mode ${play.repeat ? 'on' : ''}`}
                    onClick={() => change({ ...play, repeat })}
                    title={repeatName}
                    aria-label={repeatName}
                >
                    <Svg d={play.repeat === 'all' ? 'repeatAll' : play.repeat === 'one' ? 'repeatOne' : 'repeatOff'} />
                </button>
                <button
                    class={`pl-mode ${play.order ? 'on' : ''}`}
                    onClick={changeOrder}
                    title={orderName}
                    aria-label={orderName}
                >
                    <Svg d={play.order === 'up' ? 'orderUp' : play.order === 'shuffle' ? 'shuffle' : 'orderDown'} />
                </button>
            </header>
            <div class="pl-items" ref={box}>
                {!pl ? (
                    <Spinner />
                ) : (
                    pl.items.map((it, i) => (
                        <a
                            key={it.id}
                            href={watchHref(it.id, play)}
                            class={`pl-item ${i === state.index ? 'on' : ''}`}
                        >
                            <span class="pl-n">{i === state.index ? '▶' : i + 1}</span>
                            <PanelThumb video={it} />
                            <span class="pl-text">
                                <span class="pl-item-title">{it.title}</span>
                                {it.channel?.name && <span class="muted small">{it.channel.name}</span>}
                            </span>
                        </a>
                    ))
                )}
            </div>
        </section>
    );
}

/**
 * The channel's avatar, name and subscribers, the subscribe button, likes and dislikes, and the save, share and
 * download buttons.
 *
 * @param {{ video: Video }} props The video
 *
 * @return {JSX.Element}
 */
function ChannelRow({ video }: { video: Video }): JSX.Element {
    const ch    = video.channel;
    const votes = video.likes != null || video.dislikes != null;

    return (
        <div class="channel-row">
            {ch?.id && (ch.name || ch.avatar) && (
                <a class="owner" href={`/channel/${ch.id}`}>
                    <Avatar src={ch.avatar} size={40} />
                    <span>
                        <strong>{ch.name ?? t('watch.channel')}</strong>
                        {ch.subscribers && <span class="muted small">{ch.subscribers}</span>}
                    </span>
                </a>
            )}
            {ch?.id && isUser.value && setting('show.subscriptions') && <SubscribeButton channelId={ch.id} />}
            <div class="spacer" />
            {votes && (
                <div class="pill votes">
                    {video.likes != null && <span title={t('watch.likes')}>👍 {fmtCount(video.likes)}</span>}
                    {video.dislikes != null && (
                        <span title={t('watch.dislikesNote')}>👎 ~{fmtCount(video.dislikes)}</span>
                    )}
                </div>
            )}
        </div>
    );
}

/**
 * The thumbnail over the player until playback starts, filling it. Uses YouTube's 1280×720 thumbnail when there is one
 * (the lists use the small one), falling back to the small one.
 *
 * @param {{ src: string }} props The thumbnail's address
 *
 * @return {JSX.Element}
 */
function Cover({ src }: { src: string }): JSX.Element {
    const large         = src.replace(/\/(mq|hq)default\.jpg$/, '/hq720.jpg');
    const [url, setUrl] = useState(large);

    return <img class="cover" src={url} alt="" onError={() => url !== src && setUrl(src)} />;
}

/**
 * Copies a youtu.be link (what others can open) to the clipboard.
 *
 * @param {{ id: string }} props The video's ID
 *
 * @return {JSX.Element}
 */
function ShareButton({ id }: { id: string }): JSX.Element {
    const [done, setDone] = useState(false);
    const copy = async () => {
        await copyText(shareLink(id));
        setDone(true);
        setTimeout(() => setDone(false), 2000);
    };

    return (
        <button
            class={`pill share ${done ? '' : 'icon-pill'}`}
            onClick={copy}
            title={t('watch.share')}
            aria-label={t('watch.share')}
        >
            {done ? t('watch.linkCopied') : <Svg d="share" />}
        </button>
    );
}

/** The SponsorBlock segments, a way to seek, and the last skip message. */
interface LabelsProps {
    /** The video's SponsorBlock segments. */
    segments: Segment[];

    /** Jumps to the highlight. */
    seek: Seek;

    /** What was skipped or muted last. */
    note: string;
}

/**
 * SponsorBlock: content labels, the highlight, and what was skipped.
 *
 * @param {LabelsProps} props The segments, a way to seek, and the last skip message
 *
 * @return {JSX.Element | null}
 */
function Labels({ segments, seek, note }: LabelsProps): JSX.Element | null {
    const labels    = segments.filter((s) => s.action === 'label');
    const highlight = segments.find((s) => s.action === 'highlight');

    if (!labels.length && !highlight && !note) {
        return null;
    }

    return (
        <div class="labels">
            {labels.map((l) => (
                <span key={l.category} class="tag">
                    {label(l.category)}
                </span>
            ))}
            {highlight && (
                <button class="pill" onClick={() => seek(highlight.start!)}>
                    {t('watch.jumpToHighlight', { time: fmtTime(highlight.start!) })}
                </button>
            )}
            {note && <span class="muted small">{note}</span>}
        </div>
    );
}

/** The video, a way to seek (for timestamps), and whether the box is open. */
interface DescriptionProps {
    /** The video. */
    video: Video;

    /** Jumps to a timestamp in the description. */
    seek: Seek;

    /** Whether the description is shown in full. */
    open: boolean;
}

/**
 * YouTube's grey box: views and date on top, then the description. "collapsed" keeps the box out of the way behind the
 * Description button by the title (views and date stay visible).
 *
 * @param {DescriptionProps} props The video, a way to seek, and whether the box is open
 *
 * @return {JSX.Element | null}
 */
function Description({ video, seek, open }: DescriptionProps): JSX.Element | null {
    const mode = setting<string>('show.description') ?? 'expanded';
    const top = [video.views != null ? t('watch.views', { n: video.views }) : null, video.published]
        .filter(Boolean)
        .join(' • ');
    const text = mode === 'expanded' || (mode === 'collapsed' && open) ? video.description : undefined;

    if (!top && !text) {
        return null;
    }

    if (!text) {
        return <div class="video-meta muted">{top}</div>;
    }

    return (
        <div class="description">
            {top && <div class="description-top">{top}</div>}
            <div class="description-text">
                <RichText text={text} onSeek={seek} />
            </div>
        </div>
    );
}

/**
 * The chapter list: each one jumps to its start.
 *
 * @param {{ chapters: NonNullable<Video['chapters']>; seek: Seek }} props The chapters and a way to seek
 *
 * @return {JSX.Element}
 */
function Chapters({ chapters, seek }: { chapters: NonNullable<Video['chapters']>; seek: Seek }): JSX.Element {
    return (
        <section class="chapters">
            <h2>{t('watch.chapters')}</h2>
            <div class="chapter-list">
                {chapters.map((c) => (
                    <button key={c.start} onClick={() => seek(c.start)}>
                        <time>{fmtTime(c.start)}</time>
                        <span>{c.title}</span>
                    </button>
                ))}
            </div>
        </section>
    );
}

// ---- comments ---------------------------------------------------------------------------------

/** The video, a way to seek, and whether the comments load straight away. */
interface CommentsProps {
    /** The video's ID. */
    videoId: string;

    /** Jumps to a timestamp in a comment. */
    seek: Seek;

    /** Load them with the video ("Shown"); otherwise only when the "Show comments" button is pressed. */
    open: boolean;
}

/**
 * The comments: loaded with the video when they are set to "Shown", otherwise only when asked for, since each load is
 * a request to YouTube.
 *
 * @param {CommentsProps} props The video's ID, a way to seek (for timestamps) and whether to load them straight away
 *
 * @return {JSX.Element}
 */
function Comments({ videoId, seek, open }: CommentsProps): JSX.Element {
    const [sort, setSort] = useState<'top' | 'new' | null>(open ? 'top' : null);

    if (!sort) {
        return (
            <section class="comments">
                <button class="pill" onClick={() => setSort('top')}>
                    {t('watch.showComments')}
                </button>
            </section>
        );
    }

    return <CommentsLoaded key={sort} videoId={videoId} sort={sort} setSort={setSort} seek={seek} />;
}

/** The video, the chosen order, and a way to seek. */
interface CommentsLoadedProps {
    /** The video's ID. */
    videoId: string;

    /** Top comments or newest first. */
    sort: 'top' | 'new';

    /** Changes the order. */
    setSort: (s: 'top' | 'new') => void;

    /** Jumps to a timestamp in a comment. */
    seek: Seek;
}

/**
 * The comments in the chosen order, with their count and the order switch.
 *
 * @param {CommentsLoadedProps} props The video, the order, and a way to seek
 *
 * @return {JSX.Element}
 */
function CommentsLoaded({ videoId, sort, setSort, seek }: CommentsLoadedProps): JSX.Element {
    const { data, error, loading, reload } = useAsync(
        () => api<Page<Comment> & { count?: string }>(`/videos/${videoId}/comments?sort=${sort}`),
        [videoId, sort],
    );

    return (
        <section class="comments">
            <div class="comments-head">
                <h2>{data?.count ?? t('watch.comments')}</h2>
                <select
                    value={sort}
                    onChange={(e) => setSort((e.target as HTMLSelectElement).value as 'top' | 'new')}
                    aria-label={t('watch.sortComments')}
                >
                    <option value="top">{t('watch.topComments')}</option>
                    <option value="new">{t('watch.newestFirst')}</option>
                </select>
            </div>
            {error ? (
                <ErrorBox error={error} retry={reload} />
            ) : loading || !data ? (
                <Spinner />
            ) : (
                <CommentList first={data} more={(n) => `/videos/${videoId}/comments?next=${q(n)}`} seek={seek} />
            )}
        </section>
    );
}

/** The first page of comments, how to fetch more, and a way to seek. */
interface CommentListProps {
    /** The first page. */
    first: Page<Comment>;

    /** The API path for the page after a `next` token. */
    more: (n: string) => string;

    /** Jumps to a timestamp in a comment. */
    seek: Seek;
}

/**
 * A list of comments (or replies) with a button for more.
 *
 * @param {CommentListProps} props The first page, how to fetch more, and a way to seek
 *
 * @return {JSX.Element}
 */
function CommentList({ first, more, seek }: CommentListProps): JSX.Element {
    const [pages, setPages] = useState([first]);
    const [busy, setBusy]   = useState(false);
    const next              = pages.at(-1)?.next;
    const load = async () => {
        setBusy(true);

        try {
            const p = await api<Page<Comment>>(more(next!));

            setPages((ps) => [...ps, p]);
        } finally {
            setBusy(false);
        }
    };

    return (
        <div class="comment-list">
            {pages
                .flatMap((p) => p.items)
                .map((c) => (
                    <CommentView key={c.id} c={c} seek={seek} />
                ))}
            {next &&
                (busy ? (
                    <Spinner />
                ) : (
                    <button class="link" onClick={load}>
                        {t('watch.moreComments')}
                    </button>
                ))}
        </div>
    );
}

/**
 * One comment, with its replies when opened.
 *
 * @param {{ c: Comment; seek: Seek }} props The comment and a way to seek
 *
 * @return {JSX.Element}
 */
function CommentView({ c, seek }: { c: Comment; seek: Seek }): JSX.Element {
    const [replies, setReplies] = useState<Page<Comment> | null>(null);
    const [open, setOpen]       = useState(false);
    const toggle = async () => {
        if (!replies) {
            setReplies(await api<Page<Comment>>(`/comments/replies?next=${q(c.replies!)}`));
        }

        setOpen(!open);
    };

    return (
        <div class="comment">
            <Avatar src={c.author.avatar} size={40} />
            <div class="comment-body">
                <div class="comment-meta">
                    <strong class={c.byOwner ? 'owner-name' : ''}>{c.author.name}</strong>
                    {c.pinned && <span class="tag">{t('watch.pinned')}</span>}
                    <span class="muted small">{c.published}</span>
                </div>
                <div class="comment-text">
                    <RichText text={c.text} onSeek={seek} />
                </div>
                {c.likes && <div class="muted small">👍 {c.likes}</div>}
                {c.replies && (
                    <button class="link replies-toggle" onClick={toggle}>
                        {open ? '▲' : '▼'} {t('watch.replies', { n: c.replyCount ?? 0 })}
                    </button>
                )}
                {open && replies && (
                    <CommentList first={replies} more={(n) => `/comments/replies?next=${q(n)}`} seek={seek} />
                )}
            </div>
        </div>
    );
}
