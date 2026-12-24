// What an account's settings say of a video heard on speakers: whether it may be played, what's skipped, where to carry
// on, and what's remembered of it. In the browser the player sees to this; here the server plays.
import type { AccountStore }                               from '../accounts/store.ts';
import { actionsOf, contentEnd, finishPoint, segmentsFor } from '../community/community.ts';
import type { CommunityService }                           from '../community/community.ts';
import type { HistoryStore, PlaylistPlay }                 from '../history/history.ts';
import type { LibraryStore }                               from '../library/library.ts';
import { speakerFormat }                                   from '../streams/aac.ts';
import type { StreamService }                              from '../streams/service.ts';
import { StreamError }                                     from '../streams/types.ts';
import type { ContentFilter, ContentService }              from '../youtube/content.ts';
import type { Cut }                                        from './cuts.ts';

/** A video, as far as playing it on speakers goes. */
export interface Heard {
    videoId:      string;
    title:        string;
    channelId?:   string | undefined;
    channelName?: string | undefined;
    /** Seconds. */
    duration:     number;
    /** The parts that the account has skipped. */
    skipped:      Cut[];
    /** From where it counts as heard to the end (seconds). */
    finishAt:     number;
    /** Where the account stopped last time, if that's kept (seconds). */
    resumeAt?:    number | undefined;
}

/** Where a session is in a video, for the account's history. */
export interface HeardTo {
    /** Seconds. */
    position:  number;
    /** The video is being left, not just paused or played on. */
    left:      boolean;
    playlist?: PlaylistPlay | undefined;
}

/** What it needs. */
export interface ListeningDeps {
    store:     Pick<AccountStore, 'effectiveSettings'>;
    streams:   Pick<StreamService, 'streamSet' | 'playerInfo' | 'tryAfresh'>;
    content:   Pick<ContentService, 'checkAllowed'>;
    community: Pick<CommunityService, 'segments'>;
    history:   Pick<HistoryStore, 'record' | 'resumeAt'>;
    library:   Pick<LibraryStore, 'doneWatching'>;
}

/** What accounts' settings say of videos heard on speakers. */
export class Listening {
    /**
     * Creates it.
     *
     * @param {ListeningDeps} deps The accounts' settings and histories, and where videos' details come from
     */
    constructor(private readonly deps: ListeningDeps) {}

    /**
     * Looks a video up for an account.
     *
     * @param {number} userId  The account
     * @param {string} videoId The video
     *
     * @return {Promise<Heard>}
     *
     * @throws {StreamError} When it can't be played on speakers, or the account's content filter doesn't allow it
     */
    async video(userId: number, videoId: string): Promise<Heard> {
        const { streams, content, community, history } = this.deps;

        const s = this.settings(userId);

        await content.checkAllowed(videoId, s['filter.content'] as ContentFilter);

        const [set, info, segments] = await Promise.all([
            streams.streamSet(videoId, 'auto'),
            streams.playerInfo(videoId).then((p) => p.info.basic_info, () => undefined),
            s['sponsorblock.enabled'] ? community.segments(videoId).catch(() => []) : [],
        ]);

        speakerFormat(set.formats); // or it can't be sent to a speaker

        if (!(set.durationSec > 0)) {
            throw new StreamError("a live stream can't be sent to a speaker", 409, true, 'speakerLive');
        }

        const actions = actionsOf(s);

        return {
            videoId,
            title:       info?.title ?? '',
            channelId:   info?.channel_id ?? info?.channel?.id,
            channelName: info?.author ?? info?.channel?.name,
            duration:    set.durationSec,
            skipped: segmentsFor(segments, actions).flatMap((x) =>
                x.action === 'skip' && x.start !== undefined && x.end !== undefined
                    ? [{ from: x.start, to: x.end }]
                    : [],
            ),
            finishAt: finishPoint(contentEnd(segments, actions, set.durationSec)),
            resumeAt: s['privacy.resume'] ? history.resumeAt(userId, videoId) : undefined,
        };
    }

    /**
     * Has YouTube asked anew for a video whose sound it wouldn't give.
     *
     * @param {string} videoId The video
     *
     * @return {void}
     */
    tryAfresh(videoId: string): void {
        this.deps.streams.tryAfresh(videoId);
    }

    /**
     * Notes where an account is in a video, as far as its settings allow.
     *
     * @param {number}  userId The account
     * @param {Heard}   video  The video
     * @param {HeardTo} to     Where it is
     *
     * @return {void}
     */
    note(userId: number, video: Heard, to: HeardTo): void {
        const { history, library } = this.deps;
        const s                    = this.settings(userId);
        const finished             = to.position >= video.finishAt;

        history.record(
            userId,
            video.videoId,
            { ...video, position: to.position, finished, ...(to.playlist ? { playlist: to.playlist } : {}) },
            { history: !!s['privacy.history'], resume: !!s['privacy.resume'] },
        );

        if (finished && to.left && s['playback.removeWatched'] && s['show.library']) {
            library.doneWatching(userId, video.videoId);
        }
    }

    /**
     * After how many minutes with nothing touched to stop for an account.
     *
     * @param {number} userId The account
     *
     * @return {number} 0 when that's switched off
     */
    sleepAfter(userId: number): number {
        return Number(this.settings(userId)['playback.sleep']) || 0;
    }

    /**
     * Whether an account wants the next video to play by itself.
     *
     * @param {number} userId The account
     *
     * @return {boolean}
     */
    goesOn(userId: number): boolean {
        return this.settings(userId)['playback.next'] !== 'never';
    }

    /**
     * An account's settings now.
     *
     * @param {number} userId The account
     *
     * @return {Record<string, unknown>}
     */
    private settings(userId: number): Record<string, unknown> {
        return this.deps.store.effectiveSettings({ kind: 'user', userId }).values;
    }
}
