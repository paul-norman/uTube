// Opt-in watch history and resume positions. Nothing is stored unless the user has switched the
// matching setting on, guests are never recorded, and switching a setting off deletes what it kept.
import type { Database }              from 'bun:sqlite';
import { finishPoint }                from '../community/community.ts';
import { videoThumb, type VideoItem } from '../youtube/normalize.ts';

const MAX_ENTRIES       = 10_000;
const PAGE              = 30;
/** The most videos to continue watching. */
const CONTINUE_MAX      = 12;
/** Resume only if they stopped after the first 10 s and before the last 30 s. */
const RESUME_MIN        = 10;
const RESUME_END_MARGIN = 30;

/** How a playlist plays: again from the start after the last video, or one video over and over. */
export type Repeat = 'all' | 'one';

/** The order a playlist plays in, when not top to bottom: bottom to top, or shuffled. */
export type Order = 'up' | 'shuffle';

/** The playlist a video was watched in, and how it was playing. */
export interface PlaylistPlay {
    /** The playlist's ID: YouTube's, or `my-…` for one of the viewer's own, or `day-…` for a day of the feed. */
    id:      string;
    repeat?: Repeat;
    order?:  Order;
    /** With `order: 'shuffle'`: what the shuffled order is made from (`<random>.<first video's ID>`). */
    seed?:   string;
}

const LIST_ID = /^[\w-]{2,80}$/;
const SEED    = /^[a-z0-9]{1,12}\.[\w-]{11}$/;

/**
 * A playlist a video was watched in, as sent by the player or stored, checked; anything unexpected is left out.
 *
 * @param {unknown} v The value
 *
 * @return {PlaylistPlay | undefined}
 */
export function playlistPlay(v: unknown): PlaylistPlay | undefined {
    if (!v || typeof v !== 'object') {
        return undefined;
    }

    const { id, repeat, order, seed } = v as Record<string, unknown>;

    if (typeof id !== 'string' || !LIST_ID.test(id)) {
        return undefined;
    }

    const out: PlaylistPlay = { id };

    if (repeat === 'all' || repeat === 'one') {
        out.repeat = repeat;
    }

    if (order === 'up') {
        out.order = order;
    } else if (order === 'shuffle' && typeof seed === 'string' && SEED.test(seed)) {
        out.order = order;
        out.seed  = seed;
    }

    return out;
}

/** What the player reports about a video being watched. */
export interface Progress {
    position:     number;
    duration?:    number;
    title?:       string;
    channelId?:   string;
    channelName?: string;
    /** Watched while live: kept in the history only (a live position means nothing later). */
    live?:        boolean;
    /** Watched to the end, or past the video's `finishAt`. */
    finished?:    boolean;
    /** From where it counts as finished (seconds), if the player knows. */
    finishAt?:    number;
    /** The playlist it's being watched in, if any. */
    playlist?:    PlaylistPlay;
}

/** What the viewer's privacy settings let μTube keep: the history, the resume positions, or both. */
export interface Recording {
    history: boolean;
    resume:  boolean;
}

/**
 * Whether a finished video's position is from watching it again: short of where it counts as finished.
 *
 * @param {{ position: number | null; duration: number | null; finished: number; finish_at: number | null }} r Its row
 *
 * @return {true | undefined}
 */
function isAgain(r: {
    position:  number | null;
    duration:  number | null;
    finished:  number;
    finish_at: number | null;
}): true | undefined {
    const from = r.finish_at ?? (r.duration ? finishPoint(r.duration) : 0);

    return r.finished && r.position && r.position < from ? true : undefined;
}

/** What an account has watched of a video, for its marker in lists. */
export interface Watched {
    /** 0..1 of the video watched, when the position is kept. */
    progress?: number;
    /** In the history. */
    watched:   boolean;
    /** Watched to the end once, or near enough. */
    finished:  boolean;
    /** Finished before, and part way through again: `progress` is how far this time. */
    again?:    boolean;
}

/** A video in the History, with when it was watched and how much of it. */
export interface HistoryItem extends VideoItem {
    watchedAt: string;
    /** 0..1 of the video watched, when known. */
    progress?: number;
    /** Watched to the end once, or near enough. */
    finished?: boolean;
    /** Finished before, and part way through again: `progress` is how far this time. */
    again?:    boolean;
    /** The playlist it was last watched in, if any. */
    playlist?: PlaylistPlay;
}

/** A row of `watch_history`, as the lists read it. */
interface HistoryRow {
    video_id:     string;
    title:        string;
    channel_id:   string;
    channel_name: string;
    duration:     number | null;
    position:     number | null;
    live:         number;
    playlist:     string | null;
    finished:     number;
    finish_at:    number | null;
    watched_at:   number;
}

/**
 * A row as an item for a list.
 *
 * @param {HistoryRow} r The row
 *
 * @return {HistoryItem}
 */
const toItem = (r: HistoryRow): HistoryItem => ({
    type:      'video',
    id:        r.video_id,
    title:     r.title || r.video_id,
    channel:   r.channel_id ? { id: r.channel_id, name: r.channel_name || undefined } : undefined,
    duration:  r.duration ?? undefined,
    thumbnail: videoThumb(r.video_id),
    streamed:  r.live ? true : undefined,
    watchedAt: new Date(r.watched_at).toISOString(),
    progress:  r.duration && r.position != null ? Math.min(1, r.position / r.duration) : undefined,
    finished:  r.finished ? true : undefined,
    again:     isAgain(r),
    playlist:  r.playlist ? playlistPlay(JSON.parse(r.playlist)) : undefined,
});

/**
 * A string cut to a length, or an empty string for anything that isn't a string.
 *
 * @param {unknown} s The value
 * @param {number}  n The most characters to keep
 *
 * @return {string}
 */
const clip = (s: unknown, n: number): string => (typeof s === 'string' ? s.slice(0, n) : '');

/** Each account's watch history and resume positions, kept in SQLite. */
export class HistoryStore {
    /**
     * Creates the store.
     *
     * @param {Database} db The open, migrated database
     */
    constructor(private readonly db: Database) {}

    /**
     * What the account has watched among some videos, for markers in lists: how far (when the position is kept),
     * whether it's in the history, and whether it was finished.
     *
     * @param {number}   userId   The account's ID
     * @param {string[]} videoIds The videos in the list
     *
     * @return {Record<string, Watched>}
     */
    watched(userId: number, videoIds: string[]): Record<string, Watched> {
        const out: Record<string, Watched> = {};

        if (!videoIds.length) {
            return out;
        }

        const rows = this.db
            // Streams watched while live aren't "watched": the recording may be hours of something else.
            .query(
                `SELECT video_id, position, duration, in_history, finished, finish_at FROM watch_history
                    WHERE user_id = ? AND live = 0 AND video_id IN (${videoIds.map(() => '?').join(',')})`,
            )
            .all(userId, ...videoIds) as Array<{
            video_id:   string;
            position:   number | null;
            duration:   number | null;
            in_history: number;
            finished:   number;
            finish_at:  number | null;
        }>;

        for (const r of rows) {
            const progress = r.duration && r.position != null ? Math.min(1, r.position / r.duration) : undefined;

            if (progress === undefined && !r.in_history && !r.finished) {
                continue;
            }

            out[r.video_id] = { progress, watched: !!r.in_history, finished: !!r.finished, again: isAgain(r) };
        }

        return out;
    }

    /**
     * Record progress on a video, as far as the user's settings allow.
     *
     * @param {number}    userId  The account's ID
     * @param {string}    videoId The video's ID
     * @param {Progress}  p       Where the player is, and the video's details
     * @param {Recording} rec     What the viewer's settings let μTube keep
     *
     * @return {void}
     */
    record(userId: number, videoId: string, p: Progress, rec: Recording): void {
        if (p.live ? !rec.history : !rec.history && !rec.resume) {
            return;
        }

        const position = !p.live && rec.resume && Number.isFinite(p.position) && p.position >= 0 ? p.position : null;
        const duration = !p.live && Number.isFinite(p.duration) && p.duration! > 0 ? p.duration! : null;

        // Watching the recording afterwards turns the entry into an ordinary one (live = 0).
        this.db.run(
            `INSERT INTO watch_history
       (user_id, video_id, title, channel_id, channel_name, duration, position, in_history, live, playlist,
        finished, finish_at, watched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, video_id) DO UPDATE SET
         title = CASE WHEN excluded.title != '' THEN excluded.title ELSE title END,
         channel_id = CASE WHEN excluded.channel_id != '' THEN excluded.channel_id ELSE channel_id END,
         channel_name = CASE WHEN excluded.channel_name != '' THEN excluded.channel_name ELSE channel_name END,
         duration = coalesce(excluded.duration, duration),
         position = excluded.position,
         in_history = max(in_history, excluded.in_history),
         live = excluded.live,
         playlist = excluded.playlist,
         finished = max(finished, excluded.finished),
         finish_at = coalesce(excluded.finish_at, finish_at),
         watched_at = excluded.watched_at`,
            [
                userId,
                videoId,
                clip(p.title, 300),
                clip(p.channelId, 30),
                clip(p.channelName, 200),
                duration,
                position,
                rec.history ? 1 : 0,
                p.live ? 1 : 0,
                p.playlist && !p.live ? JSON.stringify(playlistPlay(p.playlist) ?? null) : null,
                p.finished && !p.live ? 1 : 0,
                !p.live && Number.isFinite(p.finishAt) && p.finishAt! > 0 ? p.finishAt! : null,
                Date.now(),
            ],
        );
        this.trim(userId);
    }

    /**
     * Where to resume, if anywhere.
     *
     * @param {number} userId  The account's ID
     * @param {string} videoId The video's ID
     *
     * @return {number | undefined}
     */
    resumeAt(userId: number, videoId: string): number | undefined {
        const r = this.db
            .query('SELECT position, duration FROM watch_history WHERE user_id = ? AND video_id = ?')
            .get(userId, videoId) as { position: number | null; duration: number | null } | null;

        if (!r?.position || r.position < RESUME_MIN) {
            return undefined;
        }

        if (r.duration && r.position > r.duration - RESUME_END_MARGIN) {
            return undefined;
        }

        return r.position;
    }

    /**
     * One page of an account's History, most recent first.
     *
     * @param {number} userId   The account's ID
     * @param {string} [cursor] The `next` value from the previous page
     *
     * @return {{ items: HistoryItem[]; next?: string }}
     */
    list(userId: number, cursor?: string): { items: HistoryItem[]; next?: string } {
        const before = cursor ? Number(Buffer.from(cursor, 'base64url').toString()) : Number.MAX_SAFE_INTEGER;
        const rows = this.db
            .query(
                `SELECT video_id, title, channel_id, channel_name, duration, position, live, playlist, finished,
                    finish_at, watched_at
                    FROM watch_history
         WHERE user_id = ? AND in_history = 1 AND watched_at < ? ORDER BY watched_at DESC LIMIT ?`,
            )
            .all(userId, Number.isFinite(before) ? before : Number.MAX_SAFE_INTEGER, PAGE + 1) as HistoryRow[];
        const page  = rows.slice(0, PAGE);
        const items = page.map(toItem);
        const last  = page.at(-1);

        return {
            items,
            next: rows.length > PAGE && last ? Buffer.from(String(last.watched_at)).toString('base64url') : undefined,
        };
    }

    /**
     * The videos an account stopped part way through, the last watched first: those that would resume. One finished
     * before counts only while it's being watched again.
     *
     * @param {number} userId The account's ID
     *
     * @return {HistoryItem[]}
     */
    unfinished(userId: number): HistoryItem[] {
        const rows = this.db
            .query(
                `SELECT video_id, title, channel_id, channel_name, duration, position, live, playlist, finished,
                    finish_at, watched_at
                    FROM watch_history
         WHERE user_id = ? AND live = 0 AND duration > 0 AND position >= ? AND position <= duration - ?
         ORDER BY watched_at DESC LIMIT ?`,
            )
            .all(userId, RESUME_MIN, RESUME_END_MARGIN, 3 * CONTINUE_MAX) as HistoryRow[];

        return rows
            .filter((r) => !r.finished || isAgain(r))
            .slice(0, CONTINUE_MAX)
            .map(toItem);
    }

    /**
     * Removes one video from an account's History.
     *
     * @param {number} userId  The account's ID
     * @param {string} videoId The video's ID
     *
     * @return {boolean} Whether it was there
     */
    remove(userId: number, videoId: string): boolean {
        return (
            this.db.run('DELETE FROM watch_history WHERE user_id = ? AND video_id = ?', [userId, videoId]).changes > 0
        );
    }

    /**
     * Forgets where an account stopped in a video, so that it's no longer among those to continue. It stays in the
     * History, and watched if it was finished before.
     *
     * @param {number} userId  The account's ID
     * @param {string} videoId The video's ID
     *
     * @return {void}
     */
    forgetPosition(userId: number, videoId: string): void {
        this.db.run(
            'DELETE FROM watch_history WHERE user_id = ? AND video_id = ? AND in_history = 0 AND finished = 0',
            [userId, videoId],
        );
        this.db.run('UPDATE watch_history SET position = NULL WHERE user_id = ? AND video_id = ?', [userId, videoId]);
    }

    /**
     * Forget what a setting collected: 'history' (the list) or 'resume' (positions), or everything.
     *
     * @param {number}                       userId The account's ID
     * @param {'history' | 'resume' | 'all'} what   The history, the resume positions, or both
     *
     * @return {void}
     */
    clear(userId: number, what: 'history' | 'resume' | 'all'): void {
        if (what === 'all') {
            this.db.run('DELETE FROM watch_history WHERE user_id = ?', [userId]);
        } else if (what === 'history') {
            this.db.run('DELETE FROM watch_history WHERE user_id = ? AND position IS NULL', [userId]);
            this.db.run('UPDATE watch_history SET in_history = 0 WHERE user_id = ?', [userId]);
        } else {
            this.db.run('DELETE FROM watch_history WHERE user_id = ? AND in_history = 0', [userId]);
            this.db.run('UPDATE watch_history SET position = NULL WHERE user_id = ?', [userId]);
        }
    }

    /**
     * Keeps only an account's most recent entries.
     *
     * @param {number} userId The account's ID
     *
     * @return {void}
     */
    private trim(userId: number): void {
        this.db.run(
            `DELETE FROM watch_history WHERE user_id = ? AND video_id NOT IN
         (SELECT video_id FROM watch_history WHERE user_id = ? ORDER BY watched_at DESC LIMIT ?)`,
            [userId, userId, MAX_ENTRIES],
        );
    }
}
