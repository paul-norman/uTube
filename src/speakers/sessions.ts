// What's playing on speakers. The server runs it, so it carries on with the phone off: a session is one video on one
// speaker or several in time, started by one account, which can pause it, jump, change the volume and the speakers
// from any of its devices.
//
// The speaker is asked every two seconds what it's doing, as someone may use its buttons or another app. It's never
// told to jump, nor to carry on after a pause or when a speaker joins: each time it gets a new link that starts at the
// right place (see types.ts and streams/aac.ts for why). Paused and started again by its own buttons, it carries on
// with the link it has.
import { randomBytes } from 'node:crypto';

import { AccountError, type User }               from '../accounts/store.ts';
import { logger }                                from '../log.ts';
import { StreamError }                           from '../streams/types.ts';
import { Limiter }                               from '../util/limiter.ts';
import type { PlaylistPlay }                     from '../history/history.ts';
import { cutsFrom, endOf, placeAfter, type Cut } from './cuts.ts';
import type { SpeakerLink, SpeakerLinks }        from './links.ts';
import type { Heard, Listening }                 from './listening.ts';

import { unreachable, type Place, type SpeakerService, type Together } from './service.ts';

import { SpeakerError } from './types.ts';

const log = logger('speakers');

const POLL_MS        = 2000;
/** How often the time to ask is looked at, and how often a speaker is asked just before the end: the next one waits. */
const TICK_MS        = 500;
const NEAR_SEC       = 6;
/** How long before the end the next video is looked up. */
const READY_SEC      = 60;
/** How often where it is gets noted for the account's history. */
const NOTE_MS        = 15_000;
/** How many videos in a row may fail to play before a playlist stops. */
const MAX_FAILED     = 5;
/** The sleep timer's fade: how long it takes, and in how many steps at most. Small ones, or they're heard as steps. */
const FADE_MS        = 20_000;
const MAX_FADE_STEPS = 40;
/**
 * How long to wait before each new try when YouTube doesn't give the sound, before the video is passed over (ms). It
 * may refuse for minutes, and asking more often doesn't help.
 */
const RETRIES_MS     = [5000, 15_000, 30_000, 60_000, 120_000, 240_000] as const;
/** Played for this long, it works again: the tries start over. */
const WORKS_MS       = 60_000;
/** How long a speaker may still say it's stopped after being told to play. */
const SETTLE_MS      = 3000;
/** How long a speaker may take to start before "stopped" is taken at its word. */
const START_MS       = 15_000;
/** Answers missed in a row before the speaker is given up on. */
const MISSES         = 8;
/** Stopping this near the end is reaching it: the last position known may be a few seconds old. */
const END_SEC        = 8;
/** How far from where it was paused a speaker may be, once it plays again, to have carried on from there. */
const RESUME_SEC     = 10;
/** How long an ended session's message waits to be seen, and a paused one to be carried on. */
const ENDED_MS       = 10 * 60_000;
const PAUSED_MS      = 24 * 3600_000;
/** How long speakers get to form a group. */
const GROUP_MS       = 6000;

/** Something that happened to a session other than by its account's doing. */
export interface SessionNotice {
    /**
     * - `taken`: someone else is now using these speakers
     * - `elsewhere`: another app plays something on them
     * - `lost`: they stopped answering
     * - `revoked`: the account may no longer use them
     * - `halted`: they stopped before the end
     * - `retrying`: YouTube doesn't give the sound; it's tried again by itself
     * - `asleep`: nothing had been touched for as long as the account's sleep timer allows
     */
    reason:   'taken' | 'ungrouped' | 'elsewhere' | 'lost' | 'revoked' | 'halted' | 'retrying' | 'asleep';
    /** The speakers' names. */
    speakers: string[];
    /** Who took them. */
    by?:      string;
    /** With `asleep`: after how many minutes, and where it was when something was last touched. */
    minutes?: number;
    back?:    { title: string; position: number };
}

/** The videos to play one after another, in that order. */
export interface PlayList {
    items: Array<{ id: string; title: string }>;
    /** The playlist they're from, and whether it repeats. */
    play?: PlaylistPlay | undefined;
    /** The video that's on plays over and over, until another is gone to. */
    loop?: boolean | undefined;
}

/** A session as its account sees it. */
export interface SessionView {
    id:        string;
    videoId:   string;
    title:     string;
    /** Seconds. */
    duration:  number;
    state:     'starting' | 'playing' | 'paused' | 'ended';
    /** Seconds into the video. */
    position:  number;
    speakers:  Array<{ id: number; name: string; volume: number }>;
    notice?:   SessionNotice;
    /** Its place among the videos it was started with, if there are several: from 1. */
    index?:    number;
    count?:    number;
    /** The title of the next, and whether there's one before. */
    next?:     string;
    previous:  boolean;
    playlist?: PlaylistPlay;
    /** It plays over and over (without a playlist's "repeat one"). */
    loop?:     true;
}

/** What to play. */
export interface PlayRequest {
    videoId:   string;
    /** Seconds into the video; without it, where the account stopped last time. */
    position?: number | undefined;
    /** The speakers' IDs; the first leads the group. */
    speakers:  number[];
    /** What to go through, that video included. */
    list?:     PlayList | undefined;
}

/** What to change about a session; several at once are done together. */
export interface SessionChange {
    playing?:  boolean | undefined;
    /** Seconds into the video. */
    position?: number | undefined;
    /** All the speakers it plays on. */
    speakers?: number[] | undefined;
    /** The volume: of one speaker, or without `speaker` of all, keeping their differences. */
    volume?:   { level: number; speaker?: number | undefined } | undefined;
    /** What to go through from here: another order, say. */
    list?:     PlayList | undefined;
    /** Whether the video plays over and over. */
    loop?:     boolean | undefined;
}

/** A session. */
interface Session {
    id:        string;
    state:     SessionView['state'];
    position:  number;
    notice?:   SessionNotice;
    video:     Heard;
    list:      PlayList;
    /** Which of the list it is. */
    at:        number;
    user:      Pick<User, 'id' | 'role' | 'displayName'>;
    /** The first leads the group. */
    speakers:  number[];
    names:     Map<number, string>;
    volumes:   Map<number, number>;
    leader:    Place | null;
    link:      SpeakerLink | null;
    url:       string;
    /** Where the link starts (seconds), and what's left out of it. */
    base:      number;
    cuts:      Cut[];
    /** When it was last started, and when its state last changed (ms). */
    startedAt: number;
    changedAt: number;
    /** Goes up with each command: an answer to a question asked before one says nothing about after. */
    version:   number;
    misses:    number;
    /** How often its link had been fetched when it was paused: once more, and someone pressed play on the speaker. */
    fetches:   number;
    /** When something was last touched (ms), and where it was then. */
    touchedAt: number;
    touched:   { video: Heard; at: number; position: number };
    /** While it fades out: the volumes from before. */
    fade?:     Map<number, number> | undefined;
    /** Going on to another video. */
    moving:    boolean;
    /** Being asked now, and when to ask next (ms). */
    asking:    boolean;
    /** The link during which the next video was looked up. */
    readied:   SpeakerLink | null;
    askAt:     number;
    /** While YouTube doesn't give the sound: tries so far, when the next is (ms), and videos passed over for it. */
    tries:     number;
    retryAt:   number;
    passed:    number;
    /** When its place was last noted for the history (ms). */
    notedAt:   number;
}

/** A speaker that's in a group now. */
export interface Grouped {
    id:    number;
    /** The names of the others in it. */
    with:  string[];
    /** The names of those that go quiet when it's taken out: none if nothing is playing. */
    quiet: string[];
}

/** What the sessions need. */
export interface SessionDeps {
    speakers:  SpeakerService;
    links:     SpeakerLinks;
    listening: Pick<Listening, 'video' | 'note' | 'sleepAfter' | 'goesOn' | 'tryAfresh'>;
    /** Shorter waits, for tests (ms); a `poll` of 0 leaves the polling to them. */
    waits?:    { poll: number; group: number; fade: number };
}

/** The sessions. */
export class SpeakerSessions {
    private readonly sessions = new Map<string, Session>();
    /** Commands go one at a time: two people starting on the same speakers at once would mix them up. */
    private readonly turn = new Limiter(1);
    private timer: Timer | undefined;

    /**
     * Creates the sessions.
     *
     * @param {SessionDeps} deps The speakers, the links and what accounts' settings say
     */
    constructor(private readonly deps: SessionDeps) {}

    /**
     * An account's sessions, those that ended by themselves included until they're dismissed.
     *
     * @param {number} userId The account
     *
     * @return {SessionView[]}
     */
    forUser(userId: number): SessionView[] {
        return [...this.sessions.values()].filter((s) => s.user.id === userId).map((s) => this.view(s));
    }

    /**
     * Who is using each speaker that's in use.
     *
     * @return {Map<number, string>} Display names, by speaker ID
     */
    usedBy(): Map<number, string> {
        const live = [...this.sessions.values()].filter((s) => s.state !== 'ended');

        return new Map(live.flatMap((s) => s.speakers.map((id) => [id, s.user.displayName] as const)));
    }

    /**
     * Plays a video on speakers, taking them over from whoever was using them.
     *
     * @param {User}        user The account
     * @param {PlayRequest} what What to play, from where and on which speakers
     *
     * @return {Promise<SessionView>}
     *
     * @throws {AccountError} When the account may not use one of the speakers
     * @throws {StreamError}  When the video can't be played on speakers, or a speaker can't be reached
     */
    async play(user: User, what: PlayRequest): Promise<SessionView> {
        const chosen = this.choose(user, what.speakers);

        if (!this.deps.speakers.url) {
            throw new AccountError('set the address speakers reach μTube at first', 409, 'speakerNoUrl');
        }

        const video    = await this.deps.listening.video(user.id, what.videoId);
        const list     = withVideo(what.list, video);
        const now      = Date.now();
        const position = what.position ?? video.resumeAt ?? 0;
        const at       = list.items.findIndex((x) => x.id === video.videoId);
        const s: Session = {
            id: randomBytes(9).toString('base64url'),
            user,
            video,
            list,
            at,
            state: 'starting',
            position,
            speakers:  [],
            names:     new Map(),
            volumes:   new Map(),
            leader:    null,
            link:      null,
            url:       '',
            base:      0,
            cuts:      [],
            startedAt: 0,
            changedAt: now,
            version:   0,
            misses:    0,
            fetches:   0,
            touchedAt: now,
            touched:   { video, at, position },
            moving:    false,
            asking:    false,
            readied:   null,
            tries:     0,
            retryAt:   0,
            passed:    0,
            askAt:     0,
            notedAt:   now,
        };

        return this.turn.run(async () => {
            await this.start(s, chosen, position);
            this.sessions.set(s.id, s);
            this.watch();

            return this.view(s);
        });
    }

    /**
     * Pauses or carries on, jumps, changes the speakers or the volume.
     *
     * @param {User}          user   The account
     * @param {string}        id     The session's ID
     * @param {SessionChange} change What to change
     *
     * @return {Promise<SessionView>}
     *
     * @throws {AccountError} When the session has ended, or the account may not use a speaker
     * @throws {StreamError}  When a speaker can't be reached
     */
    change(user: User, id: string, change: SessionChange): Promise<SessionView> {
        return this.turn.run(async () => {
            const s = this.own(user, id);

            if (s.state === 'ended') {
                throw gone();
            }

            // The permission may have been taken away since.
            this.deps.speakers.require(user, s.speakers);

            const speakers = change.speakers ? this.choose(user, change.speakers) : s.speakers;
            const others   = speakers.join() !== s.speakers.join();
            const playing  = change.playing ?? s.state !== 'paused';
            const position = change.position ?? s.position;

            await this.endFade(s);
            delete s.notice;

            if (change.list) {
                s.list = withVideo(change.list, s.video);
                s.at   = s.list.items.findIndex((x) => x.id === s.video.videoId);
            }

            if (change.loop !== undefined) {
                s.list = { ...s.list, loop: change.loop };
            }

            if (playing && (others || change.position !== undefined || s.state === 'paused')) {
                await this.start(s, speakers, position);
            } else if (!playing) {
                if (s.state !== 'paused') {
                    await this.pause(s);
                }

                if (others) {
                    await this.regroup(s, speakers);
                }

                s.position = change.position === undefined ? s.position : this.within(s, position);
            }

            if (change.volume) {
                await this.setVolume(s, change.volume.level, change.volume.speaker);
            }

            this.touch(s);

            return this.view(s);
        });
    }

    /**
     * Goes on to the next video of the list, or back to the one before. Ones that can't be played are passed over.
     *
     * @param {User}   user The account
     * @param {string} id   The session's ID
     * @param {1 | -1} step Which way
     *
     * @return {Promise<SessionView>}
     *
     * @throws {AccountError} When the session has ended, or the account may not use its speakers
     * @throws {StreamError}  When a speaker can't be reached
     */
    async step(user: User, id: string, step: 1 | -1): Promise<SessionView> {
        const s = this.own(user, id);

        if (s.state === 'ended') {
            throw gone();
        }

        this.deps.speakers.require(user, s.speakers);
        await this.endFade(s);
        await this.move(s, step, false);
        this.touch(s);

        return this.view(s);
    }

    /**
     * After the sleep timer stopped it: back to where it was when something was last touched, maybe some videos ago.
     *
     * @param {User}   user The account
     * @param {string} id   The session's ID
     *
     * @return {Promise<SessionView>}
     *
     * @throws {AccountError} When the session has ended, or the account may not use its speakers
     * @throws {StreamError}  When a speaker can't be reached
     */
    goBack(user: User, id: string): Promise<SessionView> {
        return this.turn.run(async () => {
            const s = this.own(user, id);

            const { video, at, position } = s.touched;

            if (s.state === 'ended') {
                throw gone();
            }

            this.deps.speakers.require(user, s.speakers);

            // The one it stopped in is to be heard from its start when its turn comes again, not from there.
            if (video.videoId !== s.video.videoId) {
                s.position = 0;
                this.note(s, true);
            }

            Object.assign(s, { video, at });
            delete s.notice;
            await this.start(s, s.speakers, position);
            this.touch(s);

            return this.view(s);
        });
    }

    /**
     * Something was touched on one of an account's devices: its sleep timer starts again.
     *
     * @param {number} userId The account
     *
     * @return {void}
     */
    touchAll(userId: number): void {
        for (const s of this.sessions.values()) {
            if (s.user.id === userId && s.state !== 'ended' && s.notice?.reason !== 'asleep') {
                this.touch(s);
            }
        }
    }

    /**
     * Stops a session, or dismisses one that has ended. The speakers stay grouped, as in Sonos's own app, unless asked.
     *
     * @param {User}    user    The account
     * @param {string}  id      The session's ID
     * @param {boolean} ungroup Whether to take the speakers out of their group too
     *
     * @return {Promise<number>} Where it stopped (seconds into the video)
     *
     * @throws {AccountError} When there's no such session
     */
    stop(user: User, id: string, ungroup: boolean): Promise<number> {
        return this.turn.run(async () => {
            const s = this.own(user, id);

            if (s.state !== 'ended') {
                await this.endFade(s);

                if (s.state !== 'paused') {
                    await this.pause(s).catch((error) => log.warn("a speaker didn't pause", { error }));
                }

                this.note(s, true);
                await this.release(s, ungroup ? s.speakers : []);
            }

            this.sessions.delete(s.id);

            return s.position;
        });
    }

    /**
     * The speakers that are in a group now, whoever grouped them.
     *
     * @return {Promise<Grouped[]>}
     */
    async grouped(): Promise<Grouped[]> {
        return (await this.deps.speakers.together()).flatMap((group) =>
            group.members.flatMap(({ id, name }) => {
                if (id === undefined) {
                    return [];
                }

                const { session, guests } = this.sessionOf(group, id);
                const quiet               = guests.map((m) => m.name);

                if (!session || session.speakers.length > 1) {
                    quiet.unshift(name);
                }

                return {
                    id,
                    with:  group.members.filter((m) => m.id !== id).map((m) => m.name),
                    quiet: group.playing ? quiet : [],
                };
            }),
        );
    }

    /**
     * Takes a speaker out of its group, whoever grouped it. What the group plays carries on without it. If that's a
     * session of which it's the only speaker, it keeps the session, and the others leave.
     *
     * @param {User}   user The admin who wants it
     * @param {number} id   The speaker's ID
     *
     * @return {Promise<void>}
     *
     * @throws {AccountError} When there's no such speaker
     * @throws {StreamError}  When the speaker can't be reached, or stays in its group
     */
    ungroup(user: User, id: number): Promise<void> {
        return this.turn.run(async () => {
            const { driver, room } = await this.deps.speakers.place(id);
            const groups           = await this.deps.speakers.together();
            const group            = groups.find((g) => g.members.some((m) => m.id === id));

            if (!group) {
                return;
            }

            const { session: s, guests } = this.sessionOf(group, id);

            try {
                if (!s) {
                    await driver.leave(room.address);
                } else {
                    for (const guest of guests) {
                        await driver.leave(guest.room.address);
                    }

                    if (s.speakers.length > 1) {
                        const name = s.names.get(id) ?? '';

                        await this.without(s, [id]);

                        if (s.user.id !== user.id) {
                            s.notice = { reason: 'ungrouped', speakers: [name], by: user.displayName };
                        }
                    }
                }

                const alone = async () =>
                    (await driver.rooms(room.address)).every((r) => (r.uid === room.uid) === (r.leader === room.uid));

                await this.until(alone, 'the speaker stayed in its group');
            } catch (err) {
                throw asStreamError(err);
            }
        });
    }

    /**
     * What a speaker's group plays for μTube, if anything.
     *
     * @param {Together} group The group
     * @param {number}   id    The speaker's ID
     *
     * @return {{ session?: Session | undefined; guests: Together['members'] }} The session that the speaker is part of,
     *                                                                         and those in the group that aren't
     */
    private sessionOf(group: Together, id: number): { session?: Session | undefined; guests: Together['members'] } {
        const session = [...this.sessions.values()].find(
            (s) =>
                s.state !== 'ended' &&
                s.speakers.includes(id) &&
                group.members.some((m) => m.room.uid === s.leader?.room.uid),
        );

        return {
            session,
            guests: session ? group.members.filter((m) => m.id === undefined || !session.speakers.includes(m.id)) : [],
        };
    }

    /**
     * Stops asking the speakers.
     *
     * @return {void}
     */
    close(): void {
        clearInterval(this.timer);
        this.timer = undefined;
    }

    // ---- commands ---------------------------------------------------------------------------------

    /**
     * Checks a choice of speakers.
     *
     * @param {User}     user The account
     * @param {number[]} ids  The speakers' IDs
     *
     * @return {number[]} The IDs, each once
     *
     * @throws {AccountError} When there are none, or the account may not use one
     */
    private choose(user: User, ids: number[]): number[] {
        const chosen = [...new Set(ids)];

        if (!chosen.length) {
            throw new AccountError('choose at least one speaker', 400, 'speakerChoose');
        }

        const makes = new Set(this.deps.speakers.require(user, chosen).map((s) => s.make));

        if (makes.size > 1) {
            throw new AccountError('speakers of different makes cannot play in time with each other');
        }

        return chosen;
    }

    /**
     * An account's session.
     *
     * @param {User}   user The account
     * @param {string} id   The session's ID
     *
     * @return {Session}
     *
     * @throws {AccountError} When it has no such session
     */
    private own(user: User, id: string): Session {
        const s = this.sessions.get(id);

        if (s?.user.id !== user.id) {
            throw gone();
        }

        return s;
    }

    /**
     * Plays a session from a moment, on speakers that it takes over from other sessions.
     *
     * @param {Session}  s        The session
     * @param {number[]} speakers The speakers' IDs
     * @param {number}   position Where to start (seconds)
     *
     * @return {Promise<void>}
     */
    private async start(s: Session, speakers: number[], position: number): Promise<void> {
        s.version++;

        const { duration, skipped, videoId } = s.video;
        const { start: from, cuts }          = cutsFrom(skipped, this.within(s, position), duration);

        try {
            const leader = await this.gather(s, speakers);
            const link   = this.deps.links.make({
                kind: 'video',
                videoId,
                startMs: Math.round(from * 1000),
                cuts,
            });
            const old = s.link;
            const url = this.deps.speakers.url + link.path;

            s.link = link;
            s.url  = url;
            await leader.driver.play(leader.room.address, { url, mime: link.mime });

            if (old) {
                this.deps.links.drop(old);
            }
        } catch (err) {
            // Left where it was, to be tried again.
            Object.assign(s, { state: 'paused', position: from, changedAt: Date.now(), retryAt: 0 });

            throw asStreamError(err);
        } finally {
            s.version++;
        }

        Object.assign(s, {
            state: 'starting',
            base:  from,
            cuts,
            position:  from,
            startedAt: Date.now(),
            changedAt: Date.now(),
            misses:    0,
            retryAt:   0,
        });
    }

    /**
     * Gets speakers together for a session: takes them from other sessions, lets go of those it no longer uses, puts
     * them in one group and unmutes them.
     *
     * @param {Session}  s        The session
     * @param {number[]} speakers The speakers' IDs
     *
     * @return {Promise<Place>} The leader
     */
    private async gather(s: Session, speakers: number[]): Promise<Place> {
        const { deps } = this;
        // The one that leads now goes on leading, if it still plays: the others needn't join afresh.
        const ids      = [...speakers].sort((a, b) => Number(b === s.leader?.id) - Number(a === s.leader?.id));
        // Each is asked first, so that nobody loses a speaker to a session that then can't start.
        const places   = await Promise.all(ids.map((id) => deps.speakers.place(id)));
        const states   = await Promise.all(places.map((p) => p.driver.state(p.room.address)));

        await this.takeFromOthers(s, ids);
        await this.leave(s.speakers.filter((id) => !ids.includes(id)));

        const [leader, ...rest] = places as [Place, ...Place[]];

        await this.group(leader, rest);

        for (const { driver, room } of places.filter((_, i) => states[i]!.muted)) {
            await driver.setMuted(room.address, false);
        }

        s.speakers = ids;
        s.leader   = leader;
        s.names    = new Map(places.map((p) => [p.id, p.name]));
        s.volumes  = new Map(places.map((p, i) => [p.id, states[i]!.volume]));

        return leader;
    }

    /**
     * Puts speakers in one group with nobody else in it. Does nothing when they are already, so that what's playing
     * isn't cut off.
     *
     * @param {Place}   leader The one to lead
     * @param {Place[]} others The rest
     *
     * @return {Promise<void>}
     *
     * @throws {SpeakerError} When the group doesn't form
     */
    private async group(leader: Place, others: Place[]): Promise<void> {
        const { driver, room } = leader;
        const wanted           = [leader, ...others].map((p) => p.room.uid).sort().join();
        const formed = async () => {
            const rooms = await driver.rooms(room.address);

            return rooms.filter((r) => r.leader === room.uid).map((r) => r.uid).sort().join() === wanted;
        };

        if (await formed()) {
            return;
        }

        const rooms     = await driver.rooms(room.address);
        const uids      = new Set([leader, ...others].map((p) => p.room.uid));
        const follows   = (uid: string) => rooms.find((r) => r.uid === uid)?.leader;
        const following = (uid: string) => rooms.filter((r) => r.uid !== uid && r.leader === uid).map((r) => r.uid);
        // Leading only speakers that are wanted, it stays as it is, and the others join it. Or else they all come out
        // of whatever groups they were in; what those were playing carries on in the rest of each.
        const stays     = follows(room.uid) === room.uid && following(room.uid).every((uid) => uids.has(uid));

        for (const { room: { uid, address } } of [leader, ...others]) {
            if (following(uid).length ? !(stays && uid === room.uid) : follows(uid) !== uid && !stays) {
                await driver.leave(address);
            }
        }

        await Promise.all(
            others
                .filter((p) => !stays || follows(p.room.uid) !== room.uid)
                .map((p) => driver.join(p.room.address, room)),
        );

        await this.until(formed, 'the speakers did not form a group');
    }

    /**
     * Waits for the speakers to be grouped as they were told to.
     *
     * @param {() => Promise<boolean>} done Whether they are
     * @param {string}                 what What to say if they never are, for the log
     *
     * @return {Promise<void>}
     *
     * @throws {SpeakerError} When they never are
     */
    private async until(done: () => Promise<boolean>, what: string): Promise<void> {
        const wait = this.deps.waits?.group ?? GROUP_MS;

        for (let waited = 0; !(await done()); waited += 250) {
            if (waited >= wait) {
                throw new SpeakerError('refused', what);
            }

            await Bun.sleep(250);
        }
    }

    /**
     * Takes speakers from the other sessions using them. One left with some of its speakers carries on with those.
     *
     * @param {Session}  s   The session that gets them
     * @param {number[]} ids The speakers' IDs
     *
     * @return {Promise<void>}
     */
    private async takeFromOthers(s: Session, ids: number[]): Promise<void> {
        for (const other of [...this.sessions.values()]) {
            const taken = other.speakers.filter((id) => ids.includes(id));

            if (other === s || other.state === 'ended' || !taken.length) {
                continue;
            }

            const rest = other.speakers.filter((id) => !taken.includes(id));
            const own  = other.user.id === s.user.id;
            const notice = {
                reason:   'taken' as const,
                speakers: taken.map((id) => other.names.get(id) ?? ''),
                by:       s.user.displayName,
            };

            if (!rest.length) {
                this.end(other, own ? undefined : notice);

                continue;
            }

            await this.without(other, taken);

            if (!own) {
                other.notice = notice;
            }
        }
    }

    /**
     * Takes some of its speakers from a session, which carries on with the rest.
     *
     * @param {Session}  s     The session
     * @param {number[]} taken The speakers' IDs: not all it has
     *
     * @return {Promise<void>}
     */
    private async without(s: Session, taken: number[]): Promise<void> {
        const rest    = s.speakers.filter((id) => !taken.includes(id));
        const playing = s.state !== 'paused';

        await this.leave(taken);

        try {
            if (playing) {
                s.speakers = rest;
                await this.start(s, rest, s.position);
            } else {
                await this.regroup(s, rest);
            }
        } catch (error) {
            log.warn('a session could not carry on with the speakers it has left', { error });
        }
    }

    /**
     * Pauses a session where it is.
     *
     * @param {Session} s The session
     *
     * @return {Promise<void>}
     *
     * @throws {StreamError} When the speaker can't be reached
     */
    private async pause(s: Session): Promise<void> {
        const { driver, room } = s.leader!;

        s.version++;

        try {
            const at = await driver.state(room.address);

            // Between two states it can't pause, only stop: that does as well, as it goes on from a new link anyway.
            await driver.pause(room.address).catch(() => driver.stop(room.address));

            // Not yet begun, it has no place of its own to tell.
            if (at.source === s.url && at.position > 0) {
                s.position = this.placeOf(s, at.position);
            }
        } catch (err) {
            throw asStreamError(err);
        } finally {
            s.version++;
        }

        Object.assign(s, { state: 'paused', changedAt: Date.now(), fetches: s.link?.fetched ?? 0, retryAt: 0 });
        this.note(s, false);
    }

    /**
     * Changes a paused session's speakers.
     *
     * @param {Session}  s        The session
     * @param {number[]} speakers The speakers' IDs
     *
     * @return {Promise<void>}
     */
    private async regroup(s: Session, speakers: number[]): Promise<void> {
        s.version++;

        try {
            const before = s.leader;
            const leader = await this.gather(s, speakers);

            // The new leader knows nothing of the link: the next play gives it one.
            if (leader.id !== before?.id) {
                await leader.driver.release(leader.room);
                s.url = '';
            }
        } catch (err) {
            throw asStreamError(err);
        } finally {
            s.version++;
        }
    }

    /**
     * Sets the volume of one speaker, or moves them all by as much as their average has to move.
     *
     * @param {Session} s         The session
     * @param {number}  level     The volume (0 to 100)
     * @param {number}  [speaker] One speaker's ID
     *
     * @return {Promise<void>}
     */
    private async setVolume(s: Session, level: number, speaker?: number): Promise<void> {
        const ids = speaker === undefined ? s.speakers : s.speakers.filter((id) => id === speaker);

        if (!ids.length) {
            throw new AccountError('no such speaker', 404, 'noSpeaker');
        }

        const now = ids.map((id) => s.volumes.get(id) ?? 0);
        const by  = level - now.reduce((a, b) => a + b, 0) / now.length;

        s.version++;

        try {
            await Promise.all(
                ids.map(async (id, i) => {
                    const { driver, room } = await this.deps.speakers.place(id);
                    const volume           = Math.round(Math.min(100, Math.max(0, now[i]! + by)));

                    await driver.setVolume(room.address, volume);
                    s.volumes.set(id, volume);
                }),
            );
        } catch (err) {
            throw asStreamError(err);
        } finally {
            s.version++;
        }
    }

    /**
     * Takes speakers out of their groups, which also silences them.
     *
     * @param {number[]} ids The speakers' IDs
     *
     * @return {Promise<void>}
     */
    private async leave(ids: number[]): Promise<void> {
        for (const id of ids) {
            try {
                const { driver, room } = await this.deps.speakers.place(id);

                await driver.leave(room.address);
                await driver.release(room);
            } catch (error) {
                log.warn('a speaker did not leave its group', { error });
            }
        }
    }

    /**
     * Lets go of a session's speakers: its link ends, and the leader goes back to its own queue.
     *
     * @param {Session}  s         The session
     * @param {number[]} separated The speakers to take out of the group
     *
     * @return {Promise<void>}
     */
    private async release(s: Session, separated: number[]): Promise<void> {
        s.version++;

        const { driver, room } = s.leader!;

        await driver.release(room).catch((error) => log.warn('a speaker did not go back to its queue', { error }));

        // The leader last: leaving first, it would hand the group on to another.
        if (separated.length > 1) {
            await this.leave(separated.filter((id) => id !== s.leader!.id));
        }

        if (s.link) {
            this.deps.links.drop(s.link);
            s.link = null;
        }
    }

    // ---- what the speakers do ---------------------------------------------------------------------

    /**
     * Asks every session's speakers what they're doing, and acts on it.
     *
     * @return {Promise<void>}
     */
    async poll(): Promise<void> {
        await Promise.all([...this.sessions.values()].map((s) => this.check(s)));

        if (!this.sessions.size) {
            this.close();
        }
    }

    /**
     * Asks one session's speakers.
     *
     * @param {Session} s The session
     *
     * @return {Promise<void>}
     */
    private async check(s: Session): Promise<void> {
        const age = Date.now() - s.changedAt;

        if (s.state === 'ended') {
            if (age > ENDED_MS) {
                this.sessions.delete(s.id);
            }

            return;
        }

        const { version, leader } = s;

        if (!leader) {
            return;
        }

        if (!this.deps.speakers.mayUse(s.user.id, s.speakers)) {
            await this.finish(s, version, 'revoked');

            return;
        }

        if (s.state === 'paused' && age > PAUSED_MS) {
            await this.finish(s, version);

            return;
        }

        try {
            const now = await leader.driver.state(leader.room.address);

            if (s.version !== version) {
                return; // a command came between: the answer may be about before it
            }

            s.misses = 0;
            this.heardVolume(s, leader.id, now.volume);

            // A paused session whose speaker has been changed has no link until it plays again.
            if (!s.url) {
                return;
            }

            if (now.source !== s.url) {
                this.end(s, { reason: 'elsewhere', speakers: [...s.names.values()] });

                return;
            }

            await this.follow(s, version, now.state, this.placeOf(s, now.position));
            await this.readVolumes(s, version);

            if (s.version !== version || s.state !== 'playing') {
                return;
            }

            if (Date.now() - s.notedAt >= NOTE_MS) {
                this.note(s, false);
            }

            const minutes = this.sleepDue(s);

            if (minutes) {
                await this.fallAsleep(s, minutes).finally(() => this.endFade(s));
            }
        } catch (error) {
            if (s.version === version && ++s.misses >= MISSES) {
                log.warn('a speaker stopped answering', { error });
                this.end(s, { reason: 'lost', speakers: [...s.names.values()] });
            }
        }
    }

    /**
     * Brings a session up to date with what its speaker does.
     *
     * @param {Session}                                       s        The session
     * @param {number}                                        version  Its version when the speaker was asked
     * @param {'playing' | 'paused' | 'stopped' | 'starting'} state    What the speaker does
     * @param {number}                                        position Where it is in the video (seconds)
     *
     * @return {Promise<void>}
     */
    private async follow(
        s: Session,
        version: number,
        state: 'playing' | 'paused' | 'stopped' | 'starting',
        position: number,
    ): Promise<void> {
        const set = (next: Session['state']) => {
            if (s.state !== next) {
                Object.assign(s, { state: next, changedAt: Date.now(), fetches: s.link?.fetched ?? 0 });
            }
        };

        // Someone pressed play on the speaker. It carries on from where it was, unless it begins the link again, the
        // place was changed in the meantime, or it fails to: some speakers can't go on with a stream after a pause.
        const elsewhere = state === 'playing' && Math.abs(position - s.position) > RESUME_SEC;
        const failed    = state === 'stopped' && (s.link?.fetched ?? 0) > s.fetches;

        const { link } = s;
        const since    = Date.now() - s.startedAt;

        if (s.retryAt) {
            if (Date.now() >= s.retryAt) {
                await this.tryAgain(s, version);
            }
        } else if (s.state !== 'paused' && link?.failed && !link.opened && since > START_MS) {
            await this.brokeOff(s, version); // whatever the speaker says it's doing, it has nothing to play
        } else if (s.state === 'paused' && (elsewhere || failed)) {
            await this.turn.run(async () => {
                if (s.version === version && s.state === 'paused') {
                    log.info('played from the speaker itself: starting afresh', { failed });
                    delete s.notice;
                    await this.start(s, s.speakers, s.position);
                    this.touch(s);
                }
            });
        } else if (state === 'playing') {
            const again = s.state === 'paused';

            s.position = position;
            set('playing');

            if (!link?.failed && since > WORKS_MS) {
                Object.assign(s, { tries: 0, passed: 0 });
            }

            if (again || (s.notice?.reason === 'retrying' && link?.opened)) {
                delete s.notice;
            }

            if (again) {
                this.touch(s);
            }
        } else if (state === 'paused' && s.state !== 'paused') {
            s.position = position;
            set('paused');
            this.touch(s);
            this.note(s, false);
        } else if (state === 'stopped' && s.state !== 'paused' && !s.moving) {
            const end   = endOf(s.cuts, s.video.duration);
            const begun = s.state === 'playing' || since > SETTLE_MS;

            if (begun && s.position >= end - END_SEC) {
                await this.ended(s, version);
            } else if (begun && link?.failed) {
                await this.brokeOff(s, version);
            } else if (s.state === 'playing' || since > START_MS) {
                this.halt(s);
            }
        }
    }

    /**
     * Reads the volumes of the speakers that follow the leader.
     *
     * @param {Session} s       The session
     * @param {number}  version Its version when the round of questions began
     *
     * @return {Promise<void>}
     */
    private async readVolumes(s: Session, version: number): Promise<void> {
        await Promise.all(
            s.speakers
                .filter((id) => id !== s.leader?.id)
                .map(async (id) => {
                    const { driver, room } = await this.deps.speakers.place(id);
                    const { volume }       = await driver.state(room.address);

                    if (s.version === version) {
                        this.heardVolume(s, id, volume);
                    }
                }),
        ).catch((error) => log.info("a speaker's volume could not be read", { error }));
    }

    /**
     * Ends a session and lets go of its speakers: it reached its end, or may not go on.
     *
     * @param {Session}   s        The session
     * @param {number}    version  Its version when that was found out
     * @param {'revoked'} [reason] Why, when it isn't that it reached its end
     *
     * @return {Promise<void>}
     */
    private async finish(s: Session, version: number, reason?: 'revoked'): Promise<void> {
        await this.turn.run(async () => {
            if (s.version !== version) {
                return;
            }

            await this.release(s, []);
            this.end(s, reason && { reason, speakers: [...s.names.values()] });
        });
    }

    /**
     * Marks a session as over: kept for a while when there's something to say about it, or else forgotten.
     *
     * @param {Session}       s        The session
     * @param {SessionNotice} [notice] What to say
     *
     * @return {void}
     */
    private end(s: Session, notice?: SessionNotice): void {
        s.version++;
        this.note(s, true);

        if (s.link) {
            this.deps.links.drop(s.link);
            s.link = null;
        }

        if (notice) {
            Object.assign(s, { state: 'ended', notice, changedAt: Date.now() });
        } else {
            this.sessions.delete(s.id);
        }
    }

    // ---- one video after another ------------------------------------------------------------------

    /**
     * A video has been played to its end: on to the next, unless the sleep timer's time is up.
     *
     * @param {Session} s       The session
     * @param {number}  version Its version when that was found out
     *
     * @return {Promise<void>}
     */
    private async ended(s: Session, version: number): Promise<void> {
        const minutes = this.sleepDue(s);

        if (minutes) {
            s.position = Math.max(0, endOf(s.cuts, s.video.duration) - 1);
            Object.assign(s, { state: 'paused', changedAt: Date.now(), fetches: s.link?.fetched ?? 0 });
            this.note(s, false);
            this.sayAsleep(s, minutes);

            return;
        }

        s.position = s.video.duration;

        if (this.following(s, s.at, 1, true) === undefined) {
            await this.finish(s, version);

            return;
        }

        try {
            if (await this.move(s, 1, true)) {
                return;
            }
        } catch (error) {
            log.warn('a playlist could not go on', { error });

            // The next video couldn't be looked up: maybe in a while. (Paused, it's the speaker that failed.)
            if (s.state !== 'paused' && s.version === version) {
                await this.brokeOff(s, version);

                return;
            }
        }

        this.halt(s);
    }

    /**
     * Leaves a session paused, with a word that it stopped before the end.
     *
     * @param {Session} s The session
     *
     * @return {void}
     */
    private halt(s: Session): void {
        if (s.state !== 'ended') {
            s.notice = { reason: 'halted', speakers: [...s.names.values()] };
            Object.assign(s, {
                state:     'paused',
                changedAt: Date.now(),
                fetches:   s.link?.fetched ?? 0,
                retryAt:   0,
                tries:     0,
            });
        }
    }

    /**
     * YouTube didn't give the sound, or not all of it: it's tried again in a while, and after several tries the video
     * is passed over.
     *
     * @param {Session} s       The session
     * @param {number}  version Its version when that was found out
     *
     * @return {Promise<void>}
     */
    private async brokeOff(s: Session, version: number): Promise<void> {
        const wait = RETRIES_MS[s.tries];

        if (wait !== undefined) {
            log.info('no sound from YouTube: trying again', { inSecs: wait / 1000, tries: s.tries });
            s.tries++;
            s.retryAt = Date.now() + wait;
            s.notice  = { reason: 'retrying', speakers: [...s.names.values()] };
            Object.assign(s, { state: 'starting', changedAt: Date.now() });

            return;
        }

        const next = this.following(s, s.at, 1, true);
        const more = next !== undefined && next !== s.at && ++s.passed < MAX_FAILED;
        const went = more && (await this.move(s, 1, true).catch((error) => {
            log.warn('a playlist could not go on', { error });

            return false;
        }));

        if (!went && (s.version === version || s.state === 'paused')) {
            this.halt(s);
        }
    }

    /**
     * Tries for the sound again, from where it broke off.
     *
     * @param {Session} s       The session
     * @param {number}  version Its version when the time for it came
     *
     * @return {Promise<void>}
     */
    private async tryAgain(s: Session, version: number): Promise<void> {
        const minutes = this.sleepDue(s);

        s.retryAt = 0;

        if (minutes) {
            Object.assign(s, { state: 'paused', changedAt: Date.now(), fetches: s.link?.fetched ?? 0 });
            this.note(s, false);
            this.sayAsleep(s, minutes);
        } else if (s.position >= s.video.duration) {
            await this.ended(s, version); // it was the next video that couldn't be had
        } else {
            this.deps.listening.tryAfresh(s.video.videoId);
            await this.turn.run(async () => {
                if (s.version === version) {
                    await this.start(s, s.speakers, s.position).catch((error) => {
                        log.warn('a speaker failed to start again', { error });
                        this.halt(s);
                    });
                }
            });
        }
    }

    /**
     * Which of the list follows one of them.
     *
     * @param {Session} s      The session
     * @param {number}  at     The one it follows
     * @param {1 | -1}  step   Which way
     * @param {boolean} itself Whether it goes on by itself, so that one on repeat follows itself
     *
     * @return {number | undefined} None when that's the end of it
     */
    private following(s: Session, at: number, step: 1 | -1, itself: boolean): number | undefined {
        const { items, play, loop } = s.list;

        const next = at + step;

        // Asked for, so whether videos follow on by themselves doesn't matter.
        if (itself && (loop || play?.repeat === 'one')) {
            return at;
        }

        if (itself && !this.deps.listening.goesOn(s.user.id)) {
            return undefined;
        }

        if (next >= 0 && next < items.length) {
            return next;
        }

        const around = play?.repeat === 'all' && (itself || items.length > 1);

        return around ? (next + items.length) % items.length : undefined;
    }

    /**
     * Goes on to another video of the list, passing over those that can't be played.
     *
     * @param {Session} s      The session
     * @param {1 | -1}  step   Which way
     * @param {boolean} itself Whether it goes on by itself
     *
     * @return {Promise<boolean>} Whether there was one
     */
    private async move(s: Session, step: 1 | -1, itself: boolean): Promise<boolean> {
        const { version } = s;
        let at            = s.at;

        s.moving = true;

        try {
            for (let failed = 0; failed < MAX_FAILED; failed++) {
                const next = this.following(s, at, step, itself && !failed);

                if (next === undefined) {
                    return false;
                }

                at = next;

                const { id } = s.list.items[at]!;

                if (s.tries) {
                    this.deps.listening.tryAfresh(id);
                }

                const video = await this.deps.listening.video(s.user.id, id).catch((error) => {
                    // By itself it first waits for what may pass, such as the network being down.
                    if (itself && s.tries < RETRIES_MS.length && !(error instanceof StreamError && error.fatal)) {
                        throw error;
                    }

                    log.info('a video of the playlist is passed over', { error });
                });

                if (!video) {
                    continue;
                }

                await this.turn.run(async () => {
                    if (s.version !== version || s.state === 'ended') {
                        return; // something else was done meanwhile
                    }

                    const again = video.videoId === s.video.videoId;

                    this.note(s, true);
                    Object.assign(s, { video, at });

                    if (!again) {
                        s.list = { ...s.list, loop: undefined }; // it was for the one before
                    }

                    delete s.notice;
                    await this.start(s, s.speakers, again ? 0 : (video.resumeAt ?? 0));
                    s.tries = 0;
                });

                return true;
            }

            return false;
        } finally {
            s.moving = false;
        }
    }

    /**
     * Notes where a session is for its account's history.
     *
     * @param {Session} s    The session
     * @param {boolean} left Whether the video is being left
     *
     * @return {void}
     */
    private note(s: Session, left: boolean): void {
        s.notedAt = Date.now();

        try {
            this.deps.listening.note(s.user.id, s.video, { position: s.position, left, playlist: s.list.play });
        } catch (error) {
            log.warn("where it is couldn't be noted", { error });
        }
    }

    // ---- the sleep timer --------------------------------------------------------------------------

    /**
     * Something was touched: the time starts again.
     *
     * @param {Session} s The session
     *
     * @return {void}
     */
    private touch(s: Session): void {
        s.tries     = 0;
        s.touchedAt = Date.now();
        s.touched   = { video: s.video, at: s.at, position: s.position };
    }

    /**
     * Takes note of a speaker's volume. Changed other than by μTube, someone is awake.
     *
     * @param {Session} s      The session
     * @param {number}  id     The speaker's ID
     * @param {number}  volume Its volume
     *
     * @return {void}
     */
    private heardVolume(s: Session, id: number, volume: number): void {
        if (s.volumes.get(id) !== volume) {
            s.volumes.set(id, volume);
            this.touch(s);
        }
    }

    /**
     * Whether it's time to stop, as nothing has been touched for long enough.
     *
     * @param {Session} s The session
     *
     * @return {number} For how many minutes, or 0 when it isn't time
     */
    private sleepDue(s: Session): number {
        const minutes = this.deps.listening.sleepAfter(s.user.id);

        return minutes && Date.now() - s.touchedAt >= minutes * 60_000 ? minutes : 0;
    }

    /**
     * Fades a session out and pauses it. Any touch meanwhile brings the sound back.
     *
     * @param {Session} s       The session
     * @param {number}  minutes For how long nothing has been touched
     *
     * @return {Promise<void>}
     */
    private async fallAsleep(s: Session, minutes: number): Promise<void> {
        const { version, leader, touchedAt } = s;
        const before                         = new Map(s.volumes);
        const { driver, room }               = leader!;
        const loudest                        = Math.max(1, ...before.values());
        const steps                          = Math.min(MAX_FADE_STEPS, loudest);
        let expected                         = before.get(leader!.id) ?? 0;

        s.fade = before;

        for (let step = 1; step <= steps; step++) {
            const now = await driver.state(room.address);

            // Someone gave a command: that has put the volume back already.
            if (s.version !== version || s.fade !== before) {
                return;
            }

            // Or touched the speaker itself, or only the page.
            if (now.volume !== expected) {
                before.set(leader!.id, now.volume);
                this.touch(s);
            }

            if (s.touchedAt !== touchedAt || now.state !== 'playing' || now.source !== s.url) {
                await this.endFade(s);

                return;
            }

            s.position = this.placeOf(s, now.position);
            await this.setVolumes(before, 1 - step / steps);
            expected = Math.round((before.get(leader!.id) ?? 0) * (1 - step / steps));
            await Bun.sleep(this.deps.waits?.fade ?? FADE_MS / steps);
        }

        await this.turn.run(async () => {
            if (s.version !== version || s.fade !== before) {
                return;
            }

            await this.pause(s);
            await this.endFade(s);
            this.sayAsleep(s, minutes);
        });
    }

    /**
     * Says that a session was stopped by the sleep timer, and where to go back to.
     *
     * @param {Session} s       The session
     * @param {number}  minutes For how long nothing had been touched
     *
     * @return {void}
     */
    private sayAsleep(s: Session, minutes: number): void {
        const { video, position } = s.touched;

        log.info('stopped: nothing touched for a while', { minutes });
        s.notice = {
            reason:   'asleep',
            speakers: [...s.names.values()],
            minutes,
            back: { title: video.title, position },
        };
    }

    /**
     * Ends a fade, if there is one: the volumes are as they were.
     *
     * @param {Session} s The session
     *
     * @return {Promise<void>}
     */
    private async endFade(s: Session): Promise<void> {
        const before = s.fade;

        s.fade = undefined;

        if (before) {
            await this.setVolumes(before, 1);
            s.volumes = before;
        }
    }

    /**
     * Sets several speakers to a part of their volumes.
     *
     * @param {Map<number, number>} volumes The volumes, by speaker ID
     * @param {number}              part    How much of them (0 to 1)
     *
     * @return {Promise<void>}
     */
    private async setVolumes(volumes: Map<number, number>, part: number): Promise<void> {
        await Promise.all(
            [...volumes].map(async ([id, volume]) => {
                const { driver, room } = await this.deps.speakers.place(id);

                await driver.setVolume(room.address, Math.round(volume * part));
            }),
        ).catch((error) => log.warn("a speaker's volume could not be set", { error }));
    }

    // ---- keeping time -----------------------------------------------------------------------------

    /**
     * Starts asking the speakers, if that isn't being done already: every two seconds, and more often near the end of
     * a video, so that the next one isn't long in coming.
     *
     * @return {void}
     */
    private watch(): void {
        const every = this.deps.waits?.poll ?? TICK_MS;

        if (this.timer || !every) {
            return;
        }

        this.timer = setInterval(() => {
            for (const s of this.sessions.values()) {
                if (!s.asking && Date.now() >= s.askAt) {
                    void this.askInTurn(s);
                }
            }

            if (!this.sessions.size) {
                this.close();
            }
        }, every);
        this.timer.unref();
    }

    /**
     * Asks a session's speakers, and says when to ask next.
     *
     * @param {Session} s The session
     *
     * @return {Promise<void>}
     */
    private async askInTurn(s: Session): Promise<void> {
        s.asking = true;
        await this.check(s).catch((error) => log.warn('asking the speakers failed', { error }));

        const near = s.state === 'playing' && endOf(s.cuts, s.video.duration) - s.position < NEAR_SEC;

        this.readyNext(s);
        s.askAt  = Date.now() + (near ? TICK_MS / 2 : POLL_MS - TICK_MS / 2);
        s.asking = false;
    }

    /**
     * Looks the next video up shortly before this one ends, so that it can start without delay.
     *
     * @param {Session} s The session
     *
     * @return {void}
     */
    private readyNext(s: Session): void {
        const next = this.following(s, s.at, 1, true);

        if (
            next !== undefined &&
            s.readied !== s.link &&
            s.state === 'playing' &&
            endOf(s.cuts, s.video.duration) - s.position < READY_SEC
        ) {
            s.readied = s.link;
            // It's kept where it came from. If it can't be had, that shows when its turn comes.
            void this.deps.listening.video(s.user.id, s.list.items[next]!.id).catch(() => {});
        }
    }

    /**
     * Where a session is in its video.
     *
     * @param {Session} s      The session
     * @param {number}  played How much of its link has been played (seconds)
     *
     * @return {number} Seconds
     */
    private placeOf(s: Session, played: number): number {
        return this.within(s, placeAfter(s.base, s.cuts, played));
    }

    /**
     * A moment, kept within the video.
     *
     * @param {Session} s        The session
     * @param {number}  position The moment (seconds)
     *
     * @return {number}
     */
    private within(s: Session, position: number): number {
        return Math.max(0, Math.min(position, Math.max(0, s.video.duration - 1)));
    }

    /**
     * A session as its account sees it.
     *
     * @param {Session} s The session
     *
     * @return {SessionView}
     */
    private view(s: Session): SessionView {
        const { items, play, loop } = s.list;

        const next = this.following(s, s.at, 1, false);

        return {
            id:       s.id,
            videoId:  s.video.videoId,
            title:    s.video.title || (items[s.at]?.title ?? ''),
            duration: s.video.duration,
            state:    s.state,
            position: Math.round(s.position * 10) / 10,
            speakers: s.speakers.map((id) => ({ id, name: s.names.get(id) ?? '', volume: s.volumes.get(id) ?? 0 })),
            ...(s.notice ? { notice: s.notice } : {}),
            ...(items.length > 1 ? { index: s.at + 1, count: items.length } : {}),
            ...(next === undefined ? {} : { next: items[next]!.title }),
            previous: this.following(s, s.at, -1, false) !== undefined,
            ...(play ? { playlist: play } : {}),
            ...(loop ? { loop } : {}),
        };
    }
}

/**
 * A list with a video in it: put first if it isn't there.
 *
 * @param {PlayList | undefined} list  The list, if there is one
 * @param {Heard}                video The video
 *
 * @return {PlayList}
 */
function withVideo(list: PlayList | undefined, video: Heard): PlayList {
    const items = list?.items ?? [];

    return {
        ...list,
        items: items.some((x) => x.id === video.videoId)
            ? items
            : [{ id: video.videoId, title: video.title }, ...items],
    };
}

/**
 * The error for a session that has ended, or isn't the account's.
 *
 * @return {AccountError}
 */
const gone = (): AccountError => new AccountError('that is no longer playing', 404, 'noSpeakerSession');

/**
 * A speaker's error, worded for the person who gave the command.
 *
 * @param {unknown} err The error
 *
 * @return {unknown}
 */
function asStreamError(err: unknown): unknown {
    if (!(err instanceof SpeakerError)) {
        return err;
    }

    log.warn('a speaker failed a command', { reason: err.reason, error: err });

    return err.reason === 'unreachable'
        ? unreachable()
        : new StreamError("the speaker wouldn't do that", 502, true, 'speakerRefused');
}
