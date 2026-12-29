// Playing on speakers: the "Play on speakers" button on a video's page, and the bar along the bottom of every page that
// controls what's playing on them. The server does the playing: this only shows it and passes commands on.
import type { JSX, RefObject }                          from 'preact';
import { signal }                                       from '@preact/signals';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useLocation }                                  from 'preact-iso';
import type { Speaker, SpeakerGroup }                   from '../../src/speakers/service.ts';
import type { PlayList, SessionNotice, SessionView }    from '../../src/speakers/sessions.ts';
import { api, type Video }                              from './api.ts';
import { t }                                            from './i18n.ts';
import { Svg }                                          from './layout.tsx';
import { stoppedText }                                  from './sleep.ts';
import { isUser, me }                                   from './state.ts';
import { ErrorBox, usePopover }                         from './ui.tsx';
import { fmtTime, watchHref, type PlaylistPlay }        from './util.ts';

/** What the server says about speakers. */
interface SpeakersData {
    /** Those the account may use, and who's using each now. */
    speakers: Array<Speaker & { usedBy?: string }>;
    /** The groups it may use whole. */
    groups:   SpeakerGroup[];
}

/** The speakers and groups the account may use. */
const available = signal<SpeakersData>({ speakers: [], groups: [] });

/** What the account has playing on speakers, and when that was heard from the server (ms). */
const playing = signal<{ sessions: SessionView[]; at: number }>({ sessions: [], at: 0 });

/** How often the server is asked: with something playing on speakers, and without (another device may start it). */
const POLL_MS = 2000;
const IDLE_MS = 30_000;

/** What counts as touching something, and how long a first touch is told at once and the rest wait (ms). */
const TOUCHES  = ['pointerdown', 'keydown', 'wheel'] as const;
const TOUCH_MS = 10_000;

/** Where the last choice of speakers is kept in this browser. */
const CHOICE = 'utube-speakers';

/** What each notice says. */
const NOTICES: Record<Exclude<SessionNotice['reason'], 'asleep'>, Parameters<typeof t>[0]> = {
    taken:     'speakers.taken',
    ungrouped: 'speakers.ungrouped',
    elsewhere: 'speakers.elsewhere',
    lost:      'speakers.lost',
    revoked:   'speakers.revoked',
    halted:    'speakers.halted',
    retrying:  'speakers.retrying',
};

/** The page's own player, when there is one: what it has, and playing it from a moment. */
let here: { videoId: string; jump: (seconds: number) => Promise<void>; ready: () => boolean } | null = null;

/** The video that's to start by itself when its page opens, as it was playing on speakers until then. */
let startingHere = '';

/**
 * Whether a video is to start by itself, having been brought back from speakers. True once.
 *
 * @param {string} videoId The video's ID
 *
 * @return {boolean}
 */
export function startsHere(videoId: string): boolean {
    const yes = startingHere === videoId;

    startingHere = '';

    return yes;
}

/** Goes up with every command, so that an answer to an earlier question doesn't undo what the command showed. */
let commands = 0;

/**
 * Shows what the server says is playing.
 *
 * @param {SessionView[]} sessions The sessions
 *
 * @return {void}
 */
function show(sessions: SessionView[]): void {
    playing.value = { sessions, at: Date.now() };

    for (const s of sessions) {
        if (s.state !== 'ended') {
            heard.add(s.videoId);
        }
    }
}

/**
 * The videos heard on speakers since this page last played them. The server knows better how far those have got, so
 * the page's own player, still paused where it was, doesn't report on them.
 */
const heard = new Set<string>();

/**
 * Whether a video has been heard on speakers since this page last played it.
 *
 * @param {string} videoId The video's ID
 *
 * @return {boolean}
 */
export const heardOnSpeakers = (videoId: string): boolean => heard.has(videoId);

/**
 * The page itself plays a video (again), so its own player knows best where it is.
 *
 * @param {string} videoId The video's ID
 *
 * @return {void}
 */
export function playsHere(videoId: string): void {
    if (!onSpeakers(videoId)) {
        heard.delete(videoId);
    }
}

/** Whether something on this page has been touched since the server was last told, for the sleep timer. */
let touched = false;

/**
 * Asks the server which speakers there are and what's playing on them.
 *
 * @return {Promise<void>}
 */
async function loadSpeakers(): Promise<void> {
    const before = commands;
    const path   = `/speakers${touched ? '?touched=1' : ''}`;

    touched = false;

    const data = await api<SpeakersData & { sessions: SessionView[] }>(path);

    available.value = data;

    if (before === commands) {
        show(data.sessions);
    }
}

/**
 * Sends a session a command and shows the result.
 *
 * @param {string}                  id     The session's ID
 * @param {Record<string, unknown>} change What to change
 *
 * @return {Promise<void>}
 */
async function command(id: string, change: Record<string, unknown>): Promise<void> {
    commands++;

    const after = await api<SessionView>(`/speakers/sessions/${id}`, { method: 'PATCH', body: change });

    commands++;
    show(playing.value.sessions.map((s) => (s.id === id ? after : s)));
}

/**
 * Stops a session, or dismisses one that has ended.
 *
 * @param {string}  id              The session's ID
 * @param {boolean} [ungroup=false] Whether to take the speakers out of their group too
 *
 * @return {Promise<number>} Where it stopped (seconds)
 */
async function stop(id: string, ungroup: boolean = false): Promise<number> {
    commands++;

    const path         = `/speakers/sessions/${id}${ungroup ? '?ungroup=1' : ''}`;
    const { position } = await api<{ position: number }>(path, { method: 'DELETE' });

    commands++;
    show(playing.value.sessions.filter((s) => s.id !== id));

    return position;
}

/** Where each session is being taken to (seconds): a slider still held, or a jump that's on its way. */
const aims = signal<Record<string, number>>({});

/** The last command that failed, and the session it was for. */
const failed = signal<{ id: string; error: Error } | null>(null);

/** Jumps by the keyboard, waiting for the last of them. */
const waiting = new Map<string, ReturnType<typeof setTimeout>>();

/** How long after the last key a jump is sent (ms): each one starts the sound afresh. */
const JUMP_MS = 500;

/**
 * Runs a command for a session. If it fails, its bar says so.
 *
 * @param {string}                 id The session's ID
 * @param {() => Promise<unknown>} fn The command
 *
 * @return {Promise<void>}
 */
async function run(id: string, fn: () => Promise<unknown>): Promise<void> {
    failed.value = null;

    try {
        await fn();
    } catch (err) {
        failed.value = { id, error: err as Error };
        void loadSpeakers().catch(() => {});
    }
}

/**
 * Shows a session at a place, before it's there. Null: back to where it is.
 *
 * @param {string}        id The session's ID
 * @param {number | null} to The place (seconds)
 *
 * @return {void}
 */
function aim(id: string, to: number | null): void {
    const { [id]: _, ...rest } = aims.value;

    aims.value = to === null ? rest : { ...rest, [id]: to };
}

/**
 * Where a session is now: between the server's answers, the time goes on by the clock.
 *
 * @param {SessionView} s The session
 *
 * @return {number} Seconds
 */
function placeOf(s: SessionView): number {
    const since = s.state === 'playing' ? (Date.now() - playing.value.at) / 1000 : 0;

    return aims.value[s.id] ?? Math.min(s.duration, s.position + since);
}

/**
 * Jumps to a place.
 *
 * @param {SessionView} s        The session
 * @param {number}      to       The place (seconds)
 * @param {number}      [wait=0] How long to wait for another jump that replaces this one (ms)
 *
 * @return {void}
 */
function jumpTo(s: SessionView, to: number, wait: number = 0): void {
    const place = Math.max(0, Math.min(to, s.duration - 1));

    aim(s.id, place);
    clearTimeout(waiting.get(s.id));
    waiting.set(
        s.id,
        setTimeout(() => {
            void run(s.id, () => command(s.id, { position: place })).then(() => {
                // Another may have been asked for in the meantime.
                if (aims.value[s.id] === place) {
                    aim(s.id, null);
                }
            });
        }, wait),
    );
}

/**
 * Pauses a session, or plays it again.
 *
 * @param {SessionView} s The session
 *
 * @return {Promise<void>}
 */
const toggle = (s: SessionView): Promise<void> =>
    run(s.id, () => command(s.id, { playing: s.state === 'paused' }));

/**
 * Goes on to the next video of a session's list, or back to the one before.
 *
 * @param {SessionView} s    The session
 * @param {1 | -1}      step Which way
 *
 * @return {Promise<void>}
 */
const skip = (s: SessionView, step: 1 | -1): Promise<void> => run(s.id, () => command(s.id, { step }));

/**
 * Has a session go through other videos after this one, or in another order.
 *
 * @param {SessionView}    s    The session
 * @param {SpeakerPlaylist} list The videos
 *
 * @return {Promise<void>}
 */
export const changeList = (s: SessionView, list: SpeakerPlaylist): Promise<void> =>
    run(s.id, () => command(s.id, { list }));

/**
 * Has a session play its video over and over, or no longer.
 *
 * @param {SessionView} s    The session
 * @param {boolean}     loop Whether it does
 *
 * @return {Promise<void>}
 */
export const loopOn = (s: SessionView, loop: boolean): Promise<void> => run(s.id, () => command(s.id, { loop }));

/** The videos to play one after another, and the playlist they're from. */
export interface SpeakerPlaylist {
    items:     PlayList['items'];
    playlist?: PlaylistPlay | undefined;
    /** The video that's on plays over and over (without a playlist's own "repeat one"). */
    loop?:     boolean;
}

/**
 * The session a video is playing in on speakers.
 *
 * @param {string} videoId The video's ID
 *
 * @return {SessionView | undefined}
 */
export const onSpeakers = (videoId: string): SessionView | undefined =>
    playing.value.sessions.find((s) => s.videoId === videoId && s.state !== 'ended');

/**
 * Follows a session: when it goes on to another video while this page shows the one it was at, so does the page.
 *
 * @param {string}                 videoId The video this page shows; '' while it changes
 * @param {(href: string) => void} go      Opens another video
 *
 * @return {void}
 */
export function useFollow(videoId: string, go: (href: string) => void): void {
    const last         = useRef<{ session: string; videoId: string } | null>(null);
    const { sessions } = playing.value;

    useEffect(() => {
        const here = videoId && onSpeakers(videoId);

        if (here) {
            last.current = { session: here.id, videoId };
        } else if (videoId && last.current) {
            const { session, videoId: before } = last.current;

            const now = sessions.find((s) => s.id === session && s.state !== 'ended');

            last.current = null;

            // Unless it's this page that has gone elsewhere.
            if (now && before === videoId) {
                go(watchHref(now.videoId, now.playlist));
            }
        }
    }, [videoId, sessions]);
}

/**
 * Does what one of the player's keys does, on speakers: play and pause, jumps, volume.
 *
 * @param {SessionView} s   The session
 * @param {string}      key The key
 *
 * @return {boolean} Whether the key is one of those
 */
export function speakerKey(s: SessionView, key: string): boolean {
    const jumps: Record<string, number> = { j: -10, l: 10, ArrowLeft: -5, ArrowRight: 5 };

    const name  = key.length === 1 ? key.toLowerCase() : key;
    const by    = jumps[name];
    const level = s.speakers.reduce((n, x) => n + x.volume, 0) / Math.max(1, s.speakers.length);

    if (name === ' ' || name === 'k') {
        void toggle(s);
    } else if (key === 'N' || key === 'P') {
        if (key === 'N' ? s.next !== undefined : s.previous) {
            void skip(s, key === 'N' ? 1 : -1);
        }
    } else if (by !== undefined) {
        jumpTo(s, placeOf(s) + by, JUMP_MS);
    } else if (/^\d$/.test(name)) {
        jumpTo(s, (s.duration * Number(name)) / 10, JUMP_MS);
    } else if (name === 'ArrowUp' || name === 'ArrowDown') {
        const volume = Math.max(0, Math.min(100, Math.round(level) + (name === 'ArrowUp' ? 5 : -5)));

        void run(s.id, () => command(s.id, { volume }));
    } else {
        // The rest are for the picture: those that change the page itself still do.
        return !['f', 't', 'n', 'p'].includes(name);
    }

    return true;
}

/**
 * Stops a session and carries on in this browser, in its playlist if it's in one.
 *
 * @return {(s: SessionView) => Promise<void>}
 */
function usePlayHere(): (s: SessionView) => Promise<void> {
    const { route, path } = useLocation();

    return (s) =>
        run(s.id, async () => {
            const at = await stop(s.id);

            // Its page is open already (or its small player is): that carries on.
            if (here?.videoId === s.videoId && here.ready()) {
                void here.jump(at);

                if (path !== '/watch') {
                    route(watchHref(s.videoId, s.playlist));
                }

                return;
            }

            startingHere = s.videoId;
            route(`${watchHref(s.videoId, s.playlist)}&t=${Math.max(1, Math.floor(at))}`);
        });
}

/**
 * Draws a session again twice a second while it plays, for its time.
 *
 * @param {SessionView} s The session
 *
 * @return {void}
 */
function useClock(s: SessionView): void {
    const [, tick] = useState(0);
    const moving   = s.state === 'playing';

    useEffect(() => {
        const timer = moving ? setInterval(() => tick((n) => n + 1), 500) : undefined;

        return () => clearInterval(timer);
    }, [moving]);
}

/**
 * The speakers chosen last time in this browser, those that may still be used.
 *
 * @return {number[]}
 */
function lastChoice(): number[] {
    const ids = available.value.speakers.map((s) => s.id);

    try {
        const kept = JSON.parse(localStorage.getItem(CHOICE) ?? '[]') as unknown;
        const last = Array.isArray(kept) ? kept.filter((id) => ids.includes(id)) : [];

        if (last.length) {
            return last;
        }
    } catch {}

    return ids.length === 1 ? ids : [];
}

/**
 * Keeps a choice of speakers for next time.
 *
 * @param {number[]} ids The speakers' IDs
 *
 * @return {void}
 */
function keepChoice(ids: number[]): void {
    try {
        localStorage.setItem(CHOICE, JSON.stringify(ids));
    } catch {}
}

/** A choice of speakers, and how to change it. */
interface SpeakerChoiceProps {
    chosen:   number[];
    onChange: (ids: number[]) => void;
    disabled: boolean;
}

/**
 * The speakers to choose from: saved groups first, then each with a tick box.
 *
 * @param {SpeakerChoiceProps} props The choice
 *
 * @return {JSX.Element}
 */
function SpeakerChoice({ chosen, onChange, disabled }: SpeakerChoiceProps): JSX.Element {
    const { speakers, groups } = available.value;
    const mine                 = me.value?.user?.displayName;
    const names                = speakers.map((s) => s.name);

    return (
        <>
            {groups.length > 0 && (
                <div class="speaker-groups">
                    {groups.map((g) => {
                        const on = g.speakers.length === chosen.length && g.speakers.every((id) => chosen.includes(id));

                        return (
                            <button
                                key={g.id}
                                type="button"
                                class={`pill ${on ? 'on' : ''}`}
                                aria-pressed={on}
                                disabled={disabled}
                                onClick={() => onChange(g.speakers)}
                            >
                                {g.name}
                            </button>
                        );
                    })}
                </div>
            )}
            {speakers.map((s) => (
                <label key={s.id} class="speaker-choice">
                    <input
                        type="checkbox"
                        checked={chosen.includes(s.id)}
                        disabled={disabled}
                        onChange={(e) =>
                            onChange(
                                (e.target as HTMLInputElement).checked
                                    ? [...chosen, s.id]
                                    : chosen.filter((id) => id !== s.id),
                            )
                        }
                    />
                    <span>
                        {s.name}
                        {/* The model only when the name alone doesn't say which. */}
                        {names.filter((n) => n === s.name).length > 1 && <span class="muted"> {s.model}</span>}
                        {s.usedBy && s.usedBy !== mine && (
                            <span class="muted small"> {t('speakers.usedBy', { name: s.usedBy })}</span>
                        )}
                    </span>
                </label>
            ))}
        </>
    );
}

/** The video, and the page's player. */
interface PlayOnButtonProps {
    video: Video;
    el:    RefObject<HTMLVideoElement | null>;
    /** Where the page's address says to start (seconds), for when its player hasn't loaded. */
    start: number | undefined;
    /** Plays from a moment (seconds). */
    jump:  (seconds: number) => Promise<void>;
    /** What plays after it: the queue, and the playlist it's in. */
    list:  () => Promise<SpeakerPlaylist | undefined>;
}

/**
 * The button that plays a video's sound on speakers, from where the page's player is. Not there without speakers to
 * use, nor for live streams.
 *
 * @param {PlayOnButtonProps} props The video, and the page's player
 *
 * @return {JSX.Element | null}
 */
export function PlayOnButton({ video, el, start: from, jump, list }: PlayOnButtonProps): JSX.Element | null {
    const { open, setOpen, ref } = usePopover();
    const [chosen, setChosen]    = useState<number[]>([]);
    const [busy, setBusy]        = useState(false);
    const [error, setError]      = useState<Error | null>(null);

    useEffect(() => {
        here = { videoId: video.id, jump, ready: () => !!el.current?.readyState };

        return () => void (here = null);
    });

    if (!available.value.speakers.length || video.live || !video.playable) {
        return null;
    }

    const on = !!onSpeakers(video.id);
    const press = () => {
        if (!open) {
            setError(null);
            setChosen(lastChoice());
            void loadSpeakers().catch(() => {}); // who's using which may have changed
        }

        setOpen(!open);
    };
    const start = async () => {
        const player = el.current;

        setBusy(true);
        setError(null);
        player?.pause();
        commands++;

        try {
            const session = await api<SessionView>('/speakers/sessions', {
                method: 'POST',
                body: {
                    videoId:  video.id,
                    speakers: chosen,
                    // Played to its end, it starts again.
                    position: player?.ended ? 0 : player?.readyState ? player.currentTime : from,
                    list:     await list(),
                },
            });

            commands++;
            keepChoice(chosen);
            show([...playing.value.sessions, session]);
            setOpen(false);
            // This account's own sessions on the same speakers have given way.
            await loadSpeakers().catch(() => {});
        } catch (err) {
            setError(err as Error);
        } finally {
            setBusy(false);
        }
    };

    return (
        <div class="play-on" ref={ref}>
            <button
                class={`pill icon-pill ${on ? 'on' : ''}`}
                aria-expanded={open}
                onClick={press}
                title={t('speakers.playOn')}
                aria-label={t('speakers.playOn')}
            >
                <Svg d="speaker" />
            </button>
            {open && (
                <div class="menu speaker-menu">
                    <div class="menu-head">{t('speakers.playOn')}</div>
                    <SpeakerChoice chosen={chosen} onChange={setChosen} disabled={busy} />
                    {error && <ErrorBox error={error} />}
                    <div class="speaker-go">
                        <button class="go" disabled={busy || !chosen.length} onClick={start}>
                            {t(busy ? 'speakers.starting' : 'speakers.play')}
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
}

/**
 * What's playing on speakers, along the bottom of every page. Asks the server for it while there is something, and
 * now and then otherwise, as it may have been started on another device.
 *
 * @return {JSX.Element | null}
 */
export function SpeakerBars(): JSX.Element | null {
    const box          = useRef<HTMLDivElement>(null);
    const { sessions } = playing.value;
    const some         = sessions.length > 0;
    const signedIn     = isUser.value;

    useEffect(() => {
        if (!signedIn) {
            available.value = { speakers: [], groups: [] };
            show([]);

            return;
        }

        const ask = () => document.visibilityState === 'visible' && void loadSpeakers().catch(() => {});

        // An account without speakers isn't asked about again until the page is next loaded.
        const timer = setInterval(() => available.value.speakers.length && ask(), some ? POLL_MS : IDLE_MS);

        // For the sleep timer: a page picked up again or used at all says someone is awake.
        let told = 0;
        const onTouch = () => {
            touched = true;

            if (some && Date.now() - told > TOUCH_MS) {
                told = Date.now();
                ask();
            }
        };
        const onVisible = () => {
            touched ||= document.visibilityState === 'visible';
            ask();
        };

        ask();
        document.addEventListener('visibilitychange', onVisible);
        TOUCHES.forEach((e) => window.addEventListener(e, onTouch, { passive: true, capture: true }));

        return () => {
            clearInterval(timer);
            document.removeEventListener('visibilitychange', onVisible);
            TOUCHES.forEach((e) => window.removeEventListener(e, onTouch, { capture: true }));
        };
    }, [signedIn, some]);

    // The page keeps clear of the bar, and so does the small player.
    useLayoutEffect(() => {
        const root = document.documentElement;
        const el   = box.current;

        if (!el) {
            return;
        }

        const watch = new ResizeObserver(() => root.style.setProperty('--speaker-bars', `${el.offsetHeight}px`));

        watch.observe(el);

        return () => {
            watch.disconnect();
            root.style.removeProperty('--speaker-bars');
        };
    }, [some]);

    return some ? (
        <div class="speaker-bars" ref={box}>
            {sessions.map((s) => (
                <SpeakerBar key={s.id} session={s} />
            ))}
        </div>
    ) : null;
}

/**
 * One session: its video and speakers, play and pause, the place in it, the volume, and stopping it.
 *
 * @param {{ session: SessionView }} props The session
 *
 * @return {JSX.Element}
 */
function SpeakerBar({ session: s }: { session: SessionView }): JSX.Element {
    const playHere = usePlayHere();
    const names    = s.speakers.map((x) => x.name).join(', ');

    const notice = s.notice && <SpeakerNotice session={s} notice={s.notice} />;

    if (s.state === 'ended') {
        return (
            <section class="speaker-bar ended" aria-label={s.title}>
                {notice}
                <button onClick={() => playHere(s)}>{t('speakers.here')}</button>
                <button onClick={() => run(s.id, () => stop(s.id))}>{t('speakers.dismiss')}</button>
            </section>
        );
    }

    return (
        <section class="speaker-bar" aria-label={t('speakers.on', { speakers: names })}>
            <SkipButton session={s} step={-1} />
            <button
                class="icon-btn"
                onClick={() => toggle(s)}
                title={t(s.state === 'paused' ? 'speakers.play' : 'speakers.pause')}
                aria-label={t(s.state === 'paused' ? 'speakers.play' : 'speakers.pause')}
            >
                <Svg d={s.state === 'paused' ? 'play' : 'pause'} />
            </button>
            <SkipButton session={s} step={1} />
            <div class="speaker-what">
                <a href={watchHref(s.videoId, s.playlist)}>{s.title || s.videoId}</a>
                <span class="muted small">
                    {s.count && `${s.index}/${s.count} · `}
                    {t(s.state === 'starting' ? 'speakers.startingOn' : 'speakers.on', { speakers: names })}
                </span>
            </div>
            <SpeakerTime session={s} />
            <VolumeButton session={s} />
            <button class="speaker-here" onClick={() => playHere(s)}>
                {t('speakers.here')}
            </button>
            <button
                class="icon-btn"
                onClick={() => run(s.id, () => stop(s.id))}
                title={t('speakers.stop')}
                aria-label={t('speakers.stop')}
            >
                <Svg d="close" />
            </button>
            {notice}
            {failed.value?.id === s.id && <ErrorBox error={failed.value.error} />}
        </section>
    );
}

/**
 * What happened to a session. After the sleep timer: also the way back to where something was last touched.
 *
 * @param {{ session: SessionView, notice: SessionNotice }} props The session, and what happened
 *
 * @return {JSX.Element}
 */
function SpeakerNotice({ session: s, notice }: { session: SessionView; notice: SessionNotice }): JSX.Element {
    const { reason, speakers, by, minutes, back } = notice;

    if (reason !== 'asleep') {
        return (
            <p class="speaker-notice" role="status">
                {t(NOTICES[reason], { speakers: speakers.join(', '), name: by ?? '' })}
            </p>
        );
    }

    return (
        <div class="speaker-notice" role="status">
            {stoppedText(fmtTime(s.position), minutes ?? 0)}
            {back && (
                <button onClick={() => run(s.id, () => command(s.id, { back: true }))}>
                    {t('sleep.back', { time: fmtTime(back.position) })}
                </button>
            )}
            {back && back.title !== s.title && <span class="muted small">{back.title}</span>}
        </div>
    );
}

/**
 * On to the next video of a session's list, or back to the one before. Not there when it has only one.
 *
 * @param {{ session: SessionView, step: 1 | -1 }} props The session, and which way
 *
 * @return {JSX.Element | null}
 */
function SkipButton({ session: s, step }: { session: SessionView; step: 1 | -1 }): JSX.Element | null {
    const [busy, setBusy] = useState(false);
    const label           = t(step > 0 ? 'speakers.next' : 'speakers.previous');

    if (!s.count) {
        return null;
    }

    return (
        <button
            class={`icon-btn speaker-skip ${step > 0 ? 'next' : 'previous'}`}
            disabled={busy || (step > 0 ? s.next === undefined : !s.previous)}
            onClick={() => {
                setBusy(true);
                void skip(s, step).then(() => setBusy(false));
            }}
            title={step > 0 && s.next ? `${label}: ${s.next}` : label}
            aria-label={label}
        >
            <Svg d={step > 0 ? 'next' : 'previous'} />
        </button>
    );
}

/**
 * Where a session is, and jumping to another place.
 *
 * @param {{ session: SessionView }} props The session
 *
 * @return {JSX.Element}
 */
function SpeakerTime({ session: s }: { session: SessionView }): JSX.Element {
    useClock(s);

    const place = placeOf(s);

    return (
        <div class="speaker-time">
            <span class="small">{fmtTime(place)}</span>
            <input
                type="range"
                min={0}
                max={Math.floor(s.duration)}
                value={Math.floor(place)}
                aria-label={t('speakers.position')}
                aria-valuetext={fmtTime(place)}
                onInput={(e) => aim(s.id, Number((e.target as HTMLInputElement).value))}
                onChange={(e) => jumpTo(s, Number((e.target as HTMLInputElement).value))}
            />
            <span class="small">{fmtTime(s.duration)}</span>
        </div>
    );
}

/** The session, the video and the page's player. */
interface SpeakerPanelProps {
    session: SessionView;
    video:   Video;
    el:      RefObject<HTMLVideoElement | null>;
}

/**
 * What the video's own page shows in place of its picture while it plays on speakers: where, and the main controls.
 * The page's player keeps quiet meanwhile, whatever starts it (a headset's button, say).
 *
 * @param {SpeakerPanelProps} props The session, the video and the page's player
 *
 * @return {JSX.Element}
 */
export function SpeakerPanel({ session: s, video, el }: SpeakerPanelProps): JSX.Element {
    const playHere = usePlayHere();
    const label    = t(s.state === 'paused' ? 'speakers.play' : 'speakers.pause');
    const names    = s.speakers.map((x) => x.name).join(', ');

    useEffect(() => {
        const player = el.current;
        const hush   = () => player?.pause();

        hush();
        player?.addEventListener('play', hush);

        return () => player?.removeEventListener('play', hush);
    }, [s.id]);

    return (
        <div
            class="speaker-panel"
            style={video.thumbnail ? { '--picture': `url("${video.thumbnail}")` } : undefined}
        >
            <p>{t(s.state === 'starting' ? 'speakers.startingOn' : 'speakers.on', { speakers: names })}</p>
            <div class="speaker-keys">
                <SkipButton session={s} step={-1} />
                <button class="icon-btn" onClick={() => toggle(s)} title={label} aria-label={label}>
                    <Svg d={s.state === 'paused' ? 'play' : 'pause'} />
                </button>
                <SkipButton session={s} step={1} />
            </div>
            <SpeakerTime session={s} />
            <button class="speaker-here" onClick={() => playHere(s)}>
                {t('speakers.here')}
            </button>
        </div>
    );
}

/**
 * The session's volume (all speakers together, and each), and which speakers it plays on.
 *
 * @param {{ session: SessionView }} props The session
 *
 * @return {JSX.Element}
 */
function VolumeButton({ session: s }: { session: SessionView }): JSX.Element {
    const { open, setOpen, ref } = usePopover();
    const [busy, setBusy]        = useState(false);
    const average                = s.speakers.reduce((n, x) => n + x.volume, 0) / Math.max(1, s.speakers.length);
    const several                = s.speakers.length > 1;
    const setSpeakers = async (speakers: number[]) => {
        if (!speakers.length) {
            return; // the last one: that's what Stop is for
        }

        setBusy(true);
        await run(s.id, () => command(s.id, { speakers }));
        keepChoice(speakers);
        setBusy(false);
    };

    return (
        <div class="speaker-volume" ref={ref}>
            <button
                class="icon-btn"
                aria-expanded={open}
                onClick={() => setOpen(!open)}
                title={t('speakers.volumeAndSpeakers')}
                aria-label={t('speakers.volumeAndSpeakers')}
            >
                <Svg d="speaker" />
            </button>
            {open && (
                <div class="menu speaker-menu">
                    <div class="menu-head">{t('speakers.volume')}</div>
                    {several && (
                        <Volume
                            label={t('speakers.allVolume')}
                            level={average}
                            onSet={(volume) => run(s.id, () => command(s.id, { volume }))}
                        />
                    )}
                    {s.speakers.map((x) => (
                        <Volume
                            key={x.id}
                            label={x.name}
                            level={x.volume}
                            onSet={(volume) => run(s.id, () => command(s.id, { volume, speaker: x.id }))}
                        />
                    ))}
                    {available.value.speakers.length > 1 && (
                        <>
                            <div class="menu-head">{t('speakers.choose')}</div>
                            <SpeakerChoice
                                chosen={s.speakers.map((x) => x.id)}
                                onChange={(ids) => void setSpeakers(ids)}
                                disabled={busy}
                            />
                        </>
                    )}
                    {several && (
                        <div class="speaker-go">
                            <button onClick={() => run(s.id, () => stop(s.id, true))}>{t('speakers.ungroup')}</button>
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}

/** A volume, and how to set it. */
interface VolumeProps {
    label: string;
    /** 0 to 100. */
    level: number;
    onSet: (level: number) => Promise<void>;
}

/**
 * One volume slider. It's sent when let go of, not all the way there.
 *
 * @param {VolumeProps} props The volume, and how to set it
 *
 * @return {JSX.Element}
 */
function Volume({ label, level, onSet }: VolumeProps): JSX.Element {
    const [drag, setDrag] = useState<number | null>(null);
    const shown           = Math.round(drag ?? level);

    return (
        <label class="speaker-level">
            <span>{label}</span>
            <input
                type="range"
                min={0}
                max={100}
                value={shown}
                onInput={(e) => setDrag(Number((e.target as HTMLInputElement).value))}
                onChange={(e) =>
                    void onSet(Number((e.target as HTMLInputElement).value)).then(() => setDrag(null))
                }
            />
            <span class="small">{shown}</span>
        </label>
    );
}
