// Saved videos: each account's own playlists, kept here and never sent to YouTube. "Watch later"
// is one of them, made the first time it's used.
import type { Database } from 'bun:sqlite';
import { logger }        from '../log.ts';
import { Cooldown }      from '../util/cooldown.ts';

import { BlockedError, StreamError } from '../streams/types.ts';

const log = logger('library');

/** The most playlists one account may have. */
export const MAX_PLAYLISTS = 500;

/** The most videos one playlist may hold. */
export const MAX_ITEMS = 5000;

const PAGE = 100;

/** The name of every account's built-in playlist. */
export const WATCH_LATER = 'Watch later';

/** A video to save, with whatever is known about it (an imported one may only have its ID). */
export interface SavedVideo {
    videoId:      string;
    title?:       string;
    channelId?:   string;
    channelName?: string;
    duration?:    number;
}

/** One of an account's playlists, without its videos. */
export interface PlaylistSummary {
    id:            number;
    name:          string;
    watchLater:    boolean;
    count:         number;
    /** The first video, for a thumbnail. */
    firstVideoId?: string;
    updatedAt:     number;
}

/** A video in a playlist, as stored. */
export interface PlaylistItem {
    videoId:     string;
    title:       string;
    channelId:   string;
    channelName: string;
    duration?:   number;
    unavailable: boolean;
    addedAt:     number;
}

const VIDEO_ID = /^[\w-]{11}$/;

/**
 * A trimmed string cut to a length, or an empty string for anything that isn't a string.
 *
 * @param {unknown} s       The value
 * @param {number}  [n=300] The most characters to keep
 *
 * @return {string}
 */
const clip = (s: unknown, n = 300): string => (typeof s === 'string' ? s.trim().slice(0, n) : '');

/** Each account's own playlists (Watch later included), kept in SQLite. */
export class LibraryStore {
    /**
     * Creates the store.
     *
     * @param {Database} db The open, migrated database
     */
    constructor(private readonly db: Database) {}

    // ---- playlists ------------------------------------------------------------------------------

    /**
     * An account's playlists, Watch later first, then the most recently changed.
     *
     * @param {number} userId The account's ID
     *
     * @return {PlaylistSummary[]}
     */
    list(userId: number): PlaylistSummary[] {
        const rows = this.db
            .query(
                `SELECT p.id, p.name, p.watch_later, p.updated_at,
                (SELECT count(*) FROM playlist_items i WHERE i.playlist_id = p.id) AS count,
                (SELECT video_id FROM playlist_items i WHERE i.playlist_id = p.id ORDER BY position LIMIT 1) AS first
           FROM playlists p WHERE p.user_id = ? ORDER BY p.watch_later DESC, p.updated_at DESC`,
            )
            .all(userId) as Array<{
            id:          number;
            name:        string;
            watch_later: number;
            updated_at:  number;
            count:       number;
            first:       string | null;
        }>;

        return rows.map((r) => ({
            id:           r.id,
            name:         r.name,
            watchLater:   !!r.watch_later,
            count:        r.count,
            firstVideoId: r.first ?? undefined,
            updatedAt:    r.updated_at,
        }));
    }

    /**
     * One of an account's playlists.
     *
     * @param {number} userId The account's ID
     * @param {number} id     The playlist's ID
     *
     * @return {PlaylistSummary}
     *
     * @throws {StreamError} When the account has no such playlist
     */
    get(userId: number, id: number): PlaylistSummary {
        const p = this.list(userId).find((x) => x.id === id);

        if (!p) {
            throw new StreamError('no such playlist', 404, true, 'noPlaylist');
        }

        return p;
    }

    /**
     * Creates a playlist.
     *
     * @param {number} userId The account's ID
     * @param {string} name   Its name
     *
     * @return {PlaylistSummary}
     *
     * @throws {StreamError} When the name is empty or the account has too many playlists
     */
    create(userId: number, name: string): PlaylistSummary {
        const n = clip(name, 150);

        if (!n) {
            throw new StreamError('give the playlist a name', 400, true, 'playlistName');
        }

        const count = (
            this.db.query('SELECT count(*) AS n FROM playlists WHERE user_id = ?').get(userId) as { n: number }
        ).n;

        if (count >= MAX_PLAYLISTS) {
            throw new StreamError(`at most ${MAX_PLAYLISTS} playlists`, 400, true, 'tooManyPlaylists', {
                max: MAX_PLAYLISTS,
            });
        }

        const now = Date.now();
        const r = this.db.run('INSERT INTO playlists (user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?)', [
            userId,
            n,
            now,
            now,
        ]);

        return this.get(userId, Number(r.lastInsertRowid));
    }

    /**
     * The account's Watch later list, made on first use.
     *
     * @param {number} userId The account's ID
     *
     * @return {number}
     */
    watchLater(userId: number): number {
        const row = this.db.query('SELECT id FROM playlists WHERE user_id = ? AND watch_later = 1').get(userId) as {
            id: number;
        } | null;

        if (row) {
            return row.id;
        }

        const now = Date.now();

        return Number(
            this.db.run(
                'INSERT INTO playlists (user_id, name, watch_later, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
                [userId, WATCH_LATER, now, now],
            ).lastInsertRowid,
        );
    }

    /**
     * The account's copy of a YouTube playlist, made if there isn't one yet. A copy keeps its source when renamed.
     *
     * @param {number} userId The account's ID
     * @param {string} source The YouTube playlist's ID
     * @param {string} name   What to call a new copy
     *
     * @return {number}
     *
     * @throws {StreamError} When the account has too many playlists
     */
    copyOf(userId: number, source: string, name: string): number {
        const row = this.db.query('SELECT id FROM playlists WHERE user_id = ? AND source = ?').get(userId, source) as {
            id: number;
        } | null;

        if (row) {
            return row.id;
        }

        const { id } = this.create(userId, name);

        this.db.run('UPDATE playlists SET source = ? WHERE id = ?', [source, id]);

        return id;
    }

    /**
     * Renames a playlist (not Watch later).
     *
     * @param {number} userId The account's ID
     * @param {number} id     The playlist's ID
     * @param {string} name   Its new name
     *
     * @return {PlaylistSummary}
     *
     * @throws {StreamError} When there is no such playlist, it's Watch later, or the name is empty
     */
    rename(userId: number, id: number, name: string): PlaylistSummary {
        const p = this.get(userId, id);

        if (p.watchLater) {
            throw new StreamError('Watch later can’t be renamed', 400, true, 'watchLaterRename');
        }

        const n = clip(name, 150);

        if (!n) {
            throw new StreamError('give the playlist a name', 400, true, 'playlistName');
        }

        this.db.run('UPDATE playlists SET name = ?, updated_at = ? WHERE id = ?', [n, Date.now(), id]);

        return this.get(userId, id);
    }

    /**
     * Deletes a playlist and its videos.
     *
     * @param {number} userId The account's ID
     * @param {number} id     The playlist's ID
     *
     * @return {void}
     *
     * @throws {StreamError} When the account has no such playlist
     */
    remove(userId: number, id: number): void {
        this.get(userId, id);
        this.db.run('DELETE FROM playlists WHERE id = ?', [id]);
    }

    // ---- items ----------------------------------------------------------------------------------

    /**
     * One page of a playlist's videos, in order.
     *
     * @param {number} userId   The account's ID
     * @param {number} id       The playlist's ID
     * @param {string} [cursor] The `next` value from the previous page
     *
     * @return {{ items: PlaylistItem[]; next?: string }}
     *
     * @throws {StreamError} When the account has no such playlist
     */
    items(userId: number, id: number, cursor?: string): { items: PlaylistItem[]; next?: string } {
        this.get(userId, id);

        const offset = Math.max(0, Number(cursor) || 0);
        const rows = this.db
            .query(
                `SELECT video_id, title, channel_id, channel_name, duration, unavailable, added_at FROM playlist_items
                    WHERE playlist_id = ? ORDER BY position LIMIT ? OFFSET ?`,
            )
            .all(id, PAGE + 1, offset) as Array<{
            video_id:     string;
            title:        string;
            channel_id:   string;
            channel_name: string;
            duration:     number | null;
            unavailable:  number;
            added_at:     number;
        }>;
        const items = rows.slice(0, PAGE).map((r) => ({
            videoId:     r.video_id,
            title:       r.title,
            channelId:   r.channel_id,
            channelName: r.channel_name,
            duration:    r.duration ?? undefined,
            unavailable: !!r.unavailable,
            addedAt:     r.added_at,
        }));

        return { items, next: rows.length > PAGE ? String(offset + PAGE) : undefined };
    }

    /**
     * Add to the end (Watch later: also the end, as on YouTube). Already there: left where it is.
     *
     * @param {number}     userId The account's ID
     * @param {number}     id     The playlist's ID
     * @param {SavedVideo} v      The video
     *
     * @return {void}
     *
     * @throws {StreamError} When the account has no such playlist, or it's full
     */
    add(userId: number, id: number, v: SavedVideo): void {
        this.get(userId, id);
        this.addMany(id, [v]);
    }

    /**
     * Which of the account's playlists hold a video (for the Save menu).
     *
     * @param {number} userId  The account's ID
     * @param {string} videoId The video's ID
     *
     * @return {number[]}
     */
    containing(userId: number, videoId: string): number[] {
        return (
            this.db
                .query(
                    `SELECT i.playlist_id AS id FROM playlist_items i JOIN playlists p ON p.id = i.playlist_id
                        WHERE p.user_id = ? AND i.video_id = ?`,
                )
                .all(userId, videoId) as Array<{ id: number }>
        ).map((r) => r.id);
    }

    /**
     * Takes a video out of a playlist.
     *
     * @param {number} userId  The account's ID
     * @param {number} id      The playlist's ID
     * @param {string} videoId The video's ID
     *
     * @return {void}
     *
     * @throws {StreamError} When the account has no such playlist
     */
    removeItem(userId: number, id: number, videoId: string): void {
        this.get(userId, id);
        this.db.run('DELETE FROM playlist_items WHERE playlist_id = ? AND video_id = ?', [id, videoId]);
        this.touch(id);
    }

    /**
     * How many of a playlist's videos the account has finished, as far as its history or resume positions tell.
     *
     * @param {number} userId The account's ID
     * @param {number} id     The playlist's ID
     *
     * @return {number}
     */
    finished(userId: number, id: number): number {
        return (
            this.db
                .query(
                    `SELECT count(*) AS n FROM playlist_items i
                        JOIN watch_history h ON h.video_id = i.video_id AND h.user_id = ? AND h.finished = 1
                        WHERE i.playlist_id = ?`,
                )
                .get(userId, id) as { n: number }
        ).n;
    }

    /**
     * Removes all of a playlist's videos, or only those the account has finished. The playlist stays.
     *
     * @param {number}             userId The account's ID
     * @param {number}             id     The playlist's ID
     * @param {'all' | 'finished'} what   Which videos
     *
     * @return {number} How many were removed
     *
     * @throws {StreamError} When the account has no such playlist
     */
    removeItems(userId: number, id: number, what: 'all' | 'finished'): number {
        this.get(userId, id);

        const removed =
            what === 'all'
                ? this.db.run('DELETE FROM playlist_items WHERE playlist_id = ?', [id]).changes
                : this.db.run(
                    `DELETE FROM playlist_items WHERE playlist_id = ? AND video_id IN
                        (SELECT video_id FROM watch_history WHERE user_id = ? AND finished = 1)`,
                    [id, userId],
                ).changes;

        if (removed) {
            this.touch(id);
        }

        return removed;
    }

    /**
     * Takes a video out of Watch later, if it's there.
     *
     * @param {number} userId  The account's ID
     * @param {string} videoId The video's ID
     *
     * @return {void}
     */
    doneWatching(userId: number, videoId: string): void {
        const id = this.watchLater(userId);

        if (this.containing(userId, videoId).includes(id)) {
            this.removeItem(userId, id, videoId);
        }
    }

    /**
     * Move a video to just before `before` (or to the end when omitted).
     *
     * @param {number} userId   The account's ID
     * @param {number} id       The playlist's ID
     * @param {string} videoId  The video to move
     * @param {string} [before] The video to put it before; the end if absent
     *
     * @return {void}
     *
     * @throws {StreamError} When there is no such playlist, or either video isn't in it
     */
    move(userId: number, id: number, videoId: string, before?: string): void {
        this.get(userId, id);

        const pos = (v: string) =>
            (
                this.db
                    .query('SELECT position FROM playlist_items WHERE playlist_id = ? AND video_id = ?')
                    .get(id, v) as { position: number } | null
            )?.position;

        if (pos(videoId) === undefined) {
            throw new StreamError('that video isn’t in this playlist', 404, true, 'notInPlaylist');
        }

        let target: number;

        if (before === undefined) {
            target =
                ((
                    this.db.query('SELECT max(position) AS m FROM playlist_items WHERE playlist_id = ?').get(id) as {
                        m: number | null;
                    }
                ).m ?? 0) + 1;
        } else {
            const b = pos(before);

            if (b === undefined) {
                throw new StreamError('the other video isn’t in this playlist', 404, true, 'notInPlaylist');
            }

            const prev = (
                this.db
                    .query(
                        `SELECT max(position) AS m FROM playlist_items WHERE playlist_id = ? AND position < ?
                            AND video_id != ?`,
                    )
                    .get(id, b, videoId) as { m: number | null }
            ).m;

            target = prev === null ? b - 1 : (prev + b) / 2;
        }

        this.db.run('UPDATE playlist_items SET position = ? WHERE playlist_id = ? AND video_id = ?', [
            target,
            id,
            videoId,
        ]);
        this.renumberIfCrowded(id);
        this.touch(id);
    }

    /**
     * Bulk add (imports): unknown titles are filled in later by `untitled`/`fill`.
     *
     * @param {number}       id     The playlist's ID
     * @param {SavedVideo[]} videos The videos to add
     *
     * @return {number}
     */
    addMany(id: number, videos: SavedVideo[]): number {
        const valid = videos.filter((v) => VIDEO_ID.test(v.videoId));
        let added   = 0;

        this.db.transaction(() => {
            const count = (
                this.db.query('SELECT count(*) AS n FROM playlist_items WHERE playlist_id = ?').get(id) as { n: number }
            ).n;
            let pos =
                ((
                    this.db.query('SELECT max(position) AS m FROM playlist_items WHERE playlist_id = ?').get(id) as {
                        m: number | null;
                    }
                ).m ?? 0) + 1;
            const insert = this.db.query(
                `INSERT OR IGNORE INTO playlist_items
                    (playlist_id, video_id, position, title, channel_id, channel_name, duration, added_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            );

            const has = this.db.query('SELECT 1 FROM playlist_items WHERE playlist_id = ? AND video_id = ?');

            for (const v of valid) {
                if (count + added >= MAX_ITEMS) {
                    if (has.get(id, v.videoId)) {
                        continue; // already there, so it needs no room
                    }

                    throw new StreamError(`a playlist holds at most ${MAX_ITEMS} videos`, 400, true, 'playlistFull', {
                        max: MAX_ITEMS,
                    });
                }

                const r = insert.run(
                    id,
                    v.videoId,
                    pos,
                    clip(v.title),
                    clip(v.channelId, 40),
                    clip(v.channelName, 150),
                    Number.isFinite(v.duration) ? v.duration! : null,
                    Date.now(),
                );

                if (r.changes) {
                    added++;
                    pos++;
                }
            }
        })();

        if (added) {
            this.touch(id);
        }

        return added;
    }

    // ---- filling in imported videos -----------------------------------------------------------

    /**
     * Some videos still without a title (from imports).
     *
     * @param {number} limit The most IDs to return
     *
     * @return {string[]}
     */
    untitled(limit: number): string[] {
        return (
            this.db
                .query("SELECT DISTINCT video_id FROM playlist_items WHERE title = '' AND unavailable = 0 LIMIT ?")
                .all(limit) as Array<{ video_id: string }>
        ).map((r) => r.video_id);
    }

    /**
     * Fills in a saved video's details everywhere it was saved without them, or marks it unavailable.
     *
     * @param {string}                             videoId The video's ID
     * @param {Omit<SavedVideo, 'videoId'> | null} v       Its details, or null when it can't be found (removed or
     *                                                     private)
     *
     * @return {void}
     */
    fill(videoId: string, v: Omit<SavedVideo, 'videoId'> | null): void {
        if (!v) {
            this.db.run("UPDATE playlist_items SET unavailable = 1 WHERE video_id = ? AND title = ''", [videoId]);
        } else {
            this.db.run(
                `UPDATE playlist_items SET title = ?, channel_id = ?, channel_name = ?, duration = ?
                    WHERE video_id = ? AND title = ''`,
                [
                    clip(v.title) || videoId,
                    clip(v.channelId, 40),
                    clip(v.channelName, 150),
                    v.duration ?? null,
                    videoId,
                ],
            );
        }
    }

    /**
     * Adds what was missing (length, channel) to a saved video, everywhere it's saved; what's there already stays.
     *
     * @param {string}                      videoId The video's ID
     * @param {Omit<SavedVideo, 'videoId'>} v       Its details
     *
     * @return {void}
     */
    complete(videoId: string, v: Omit<SavedVideo, 'videoId'>): void {
        this.db.run(
            `UPDATE playlist_items SET duration = coalesce(duration, ?),
                    channel_id   = CASE channel_id   WHEN '' THEN ? ELSE channel_id   END,
                    channel_name = CASE channel_name WHEN '' THEN ? ELSE channel_name END
                WHERE video_id = ?`,
            [v.duration ?? null, clip(v.channelId, 40), clip(v.channelName, 150), videoId],
        );
    }

    /**
     * Marks a playlist as changed now (lists are ordered by it).
     *
     * @param {number} id The playlist's ID
     *
     * @return {void}
     */
    private touch(id: number): void {
        this.db.run('UPDATE playlists SET updated_at = ? WHERE id = ?', [Date.now(), id]);
    }

    /**
     * After many moves positions get very close together: number them 1, 2, 3... again.
     *
     * @param {number} id The playlist's ID
     *
     * @return {void}
     */
    private renumberIfCrowded(id: number): void {
        const rows = this.db
            .query('SELECT video_id, position FROM playlist_items WHERE playlist_id = ? ORDER BY position')
            .all(id) as Array<{ video_id: string; position: number }>;
        let crowded = false;

        for (let i = 1; i < rows.length; i++) {
            if (rows[i]!.position - rows[i - 1]!.position < 1e-6) {
                crowded = true;
            }
        }

        if (!crowded) {
            return;
        }

        log.debug('renumbering playlist', { id });
        this.db.transaction(() =>
            rows.forEach((r, i) =>
                this.db.run('UPDATE playlist_items SET position = ? WHERE playlist_id = ? AND video_id = ?', [
                    i + 1,
                    id,
                    r.video_id,
                ]),
            ),
        )();
    }
}

/**
 * Google Takeout playlist CSVs: "<name>-videos.csv" with a "Video ID" column (current Takeout), or the older layout
 * with a metadata block, a blank line, then "Video Id,Time Added".
 *
 * @param {string} text The CSV file's text
 *
 * @return {string[]}
 */
export function parseTakeoutPlaylist(text: string): string[] {
    const lines         = text.replace(/^﻿/, '').split(/\r?\n/);
    const header        = lines.findIndex((l) => /^\s*"?video id"?\s*(,|$)/i.test(l));
    const body          = header >= 0 ? lines.slice(header + 1) : lines;
    const ids: string[] = [];

    for (const l of body) {
        const id = l.split(',')[0]!.replace(/"/g, '').trim();

        if (VIDEO_ID.test(id) && !ids.includes(id)) {
            ids.push(id);
        }
    }

    return ids;
}

/**
 * The playlist a link is to: any address with `list=` in it (a playlist's page, or a video playing in one), or the ID
 * itself.
 *
 * @param {string} link The link
 *
 * @return {string | null}
 */
export function playlistIdOf(link: string): string | null {
    const s  = link.trim();
    const id = /[?&]list=([^&#\s]*)/.exec(s)?.[1] ?? s;

    return /^([\w-]{10,64}|WL|LL|LM)$/.test(id) ? id : null;
}

/** How often a video's title is looked up before it's marked unavailable, and the waits between the tries (ms). */
const LOOKUP_TRIES    = 4;
const LOOKUP_WAITS_MS = [10 * 60_000, 2 * 3600_000, 12 * 3600_000];

/** What YouTube says of a video that's gone for good, rather than of trouble reaching it. */
const GONE = /video is (unavailable|private|not available)|\bremoved\b|\bterminated\b/i;

/** How many different videos failing in a row look like an outage, and how long everything then waits (ms). */
const OUTAGE_AFTER     = 5;
const OUTAGE_PAUSES_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000];

/** Finds a video's title, channel and duration. */
type LookUp = (videoId: string) => Promise<Omit<SavedVideo, 'videoId'>>;

/**
 * Imported videos arrive as bare IDs: look their titles up slowly in the background (one every few seconds, only while
 * some are missing), so a big import doesn't flood YouTube.
 */
export class TitleFiller {
    private timer?: ReturnType<typeof setInterval>;
    private busy = false;
    /** The videos whose lookup failed: how often, and when to try again. */
    private readonly failures = new Map<string, { n: number; after: number }>();
    /** The videos that failed, without YouTube saying why, since one last worked: several look like an outage. */
    private readonly inARow = new Set<string>();
    private readonly pause = new Cooldown(OUTAGE_PAUSES_MS);

    /**
     * Creates the filler; call start() to begin.
     *
     * @param {LibraryStore} library        The playlists to fill in
     * @param {LookUp}       lookUp         Finds a video's details
     * @param {number}       [everyMs=4000] How often to look one up (ms)
     */
    constructor(
        private readonly library: LibraryStore,
        private readonly lookUp: LookUp,
        private readonly everyMs = 4000,
    ) {}

    /**
     * Starts looking titles up in the background.
     *
     * @return {void}
     */
    start(): void {
        this.timer ??= setInterval(() => void this.tick(), this.everyMs);
        this.timer.unref?.();
    }

    /**
     * Stops looking titles up.
     *
     * @return {void}
     */
    stop(): void {
        clearInterval(this.timer);
        this.timer = undefined;
    }

    /**
     * How many saved videos are still waiting for their details.
     *
     * @return {number}
     */
    pending(): number {
        return this.library.untitled(100_000).length;
    }

    /**
     * One video. Exposed for tests.
     *
     * @return {Promise<void>}
     */
    async tick(): Promise<void> {
        if (this.busy || this.pause.paused) {
            return;
        }

        const id = this.next();

        if (!id) {
            return;
        }

        this.busy = true;

        try {
            this.library.fill(id, await this.lookUp(id));
            this.failures.delete(id);
            this.inARow.clear();
            this.pause.worked();
        } catch (err) {
            this.failed(id, err);
        } finally {
            this.busy = false;
        }
    }

    /**
     * The next video to look up: one not tried yet, or else one whose wait after a failure is over.
     *
     * @return {string | undefined}
     */
    private next(): string | undefined {
        const fresh = this.library.untitled(this.failures.size + 1).find((v) => !this.failures.has(v));

        if (fresh) {
            return fresh;
        }

        for (const [id, f] of this.failures) {
            if (f.after <= Date.now()) {
                return id;
            }
        }

        return undefined;
    }

    /**
     * Notes a failed lookup. A removed or private video fails every time, so it's marked unavailable after a few tries,
     * spread out; when YouTube can't be reached or is blocking the server, everything waits instead.
     *
     * @param {string}  id  The video's ID
     * @param {unknown} err What went wrong
     *
     * @return {void}
     */
    private failed(id: string, err: unknown): void {
        const blocked = err instanceof BlockedError;
        const n       = (this.failures.get(id)?.n ?? 0) + (blocked ? 0 : 1);

        const message = err instanceof Error ? err.message : String(err);
        // YouTube's word on the video itself: one more try is enough to be sure.
        const final   = !blocked && GONE.test(message);

        this.failures.delete(id); // to the back of the queue

        if (!final) {
            this.inARow.add(id);
        }

        if (n >= (final ? 2 : LOOKUP_TRIES)) {
            this.library.fill(id, null);
        } else {
            this.failures.set(id, { n, after: Date.now() + LOOKUP_WAITS_MS[Math.max(0, n - 1)]! });
        }

        if (blocked || this.inARow.size >= OUTAGE_AFTER) {
            this.pause.refused();
        }

        log.debug('title lookup failed', {
            videoId: id,
            attempt: n,
            error:   message,
        });
    }
}
