// SQLite database (bun:sqlite) in the data directory, with numbered migrations.
// PRAGMA user_version records how many migrations have been applied.
import { Database } from 'bun:sqlite';
import fs           from 'node:fs';
import path         from 'node:path';

import { logger, type Problem, type ProblemStore } from '../log.ts';

const log = logger('db');

/** Append only: never edit a migration once released, add a new one. */
const MIGRATIONS: string[] = [
    // 1: accounts, sessions, settings
    `
  CREATE TABLE users (
    id            INTEGER PRIMARY KEY,
    username      TEXT    NOT NULL UNIQUE COLLATE NOCASE,
    display_name  TEXT    NOT NULL,
    password_hash TEXT    NOT NULL,
    role          TEXT    NOT NULL CHECK (role IN ('admin', 'member', 'child')),
    disabled      INTEGER NOT NULL DEFAULT 0,
    created_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL
  );

  -- Web sessions (cookie) and device tokens (Authorization: Bearer). Only a hash of the token
  -- is stored. No IP addresses or user agents are recorded.
  CREATE TABLE sessions (
    id           INTEGER PRIMARY KEY,
    token_hash   BLOB    NOT NULL UNIQUE,
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind         TEXT    NOT NULL CHECK (kind IN ('web', 'device')),
    name         TEXT    NOT NULL DEFAULT '',
    created_at   INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    expires_at   INTEGER            -- NULL: until revoked (device tokens)
  );
  CREATE INDEX sessions_user ON sessions(user_id);

  -- Instance configuration (guest access and so on), JSON values.
  CREATE TABLE instance (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  -- The admin's defaults: apply to guests and to every account that hasn't changed the setting.
  CREATE TABLE default_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  -- A user's own changes.
  CREATE TABLE user_settings (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    key     TEXT    NOT NULL,
    value   TEXT    NOT NULL,
    PRIMARY KEY (user_id, key)
  );

  -- Values the admin has locked for one account (subject 'user:<id>') or for guests ('guest').
  CREATE TABLE setting_locks (
    subject TEXT NOT NULL,
    key     TEXT NOT NULL,
    value   TEXT NOT NULL,
    PRIMARY KEY (subject, key)
  );
  CREATE TRIGGER users_delete_locks AFTER DELETE ON users BEGIN
    DELETE FROM setting_locks WHERE subject = 'user:' || OLD.id;
  END;
  `,

    // 2: subscriptions. Channels and their recent videos are shared by everyone who follows them,
    // so each channel's feed is fetched once however many family members subscribe.
    `
  CREATE TABLE channels (
    id            TEXT    PRIMARY KEY,           -- UC…
    name          TEXT    NOT NULL DEFAULT '',
    next_fetch_at INTEGER NOT NULL DEFAULT 0,
    last_ok_at    INTEGER,
    failures      INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE subscriptions (
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    channel_id TEXT    NOT NULL REFERENCES channels(id),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, channel_id)
  );
  CREATE INDEX subscriptions_channel ON subscriptions(channel_id);

  CREATE TABLE feed_videos (
    id           TEXT    PRIMARY KEY,            -- video id
    channel_id   TEXT    NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    title        TEXT    NOT NULL,
    published_at INTEGER NOT NULL,
    views        INTEGER,
    short        INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX feed_videos_channel_time ON feed_videos(channel_id, published_at DESC);
  CREATE INDEX feed_videos_time ON feed_videos(published_at DESC);
  `,

    // 3: opt-in watch history and resume positions (one row per user and video).
    `
  CREATE TABLE watch_history (
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    video_id     TEXT    NOT NULL,
    title        TEXT    NOT NULL DEFAULT '',
    channel_id   TEXT    NOT NULL DEFAULT '',
    channel_name TEXT    NOT NULL DEFAULT '',
    duration     REAL,
    position     REAL,                 -- seconds; NULL unless "resume" is on
    in_history   INTEGER NOT NULL DEFAULT 0,  -- shown in the history list ("history" is on)
    watched_at   INTEGER NOT NULL,
    PRIMARY KEY (user_id, video_id)
  );
  CREATE INDEX watch_history_recent ON watch_history(user_id, watched_at DESC);
  `,

    // 4: "show.description" went from on / off to expanded / collapsed / hidden.
    `
  UPDATE user_settings    SET value = CASE value WHEN 'false' THEN '"hidden"' ELSE '"expanded"' END
      WHERE key = 'show.description';
  UPDATE default_settings SET value = CASE value WHEN 'false' THEN '"hidden"' ELSE '"expanded"' END
      WHERE key = 'show.description';
  UPDATE setting_locks    SET value = CASE value WHEN 'false' THEN '"hidden"' ELSE '"expanded"' END
      WHERE key = 'show.description';
  `,

    // 5: saved videos: each account's own playlists, "Watch later" among them.
    `
  CREATE TABLE playlists (
    id          INTEGER PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name        TEXT    NOT NULL,
    watch_later INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  );
  CREATE INDEX playlists_user ON playlists(user_id, updated_at DESC);
  CREATE UNIQUE INDEX playlists_one_watch_later ON playlists(user_id) WHERE watch_later = 1;
  CREATE TABLE playlist_items (
    playlist_id  INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
    video_id     TEXT    NOT NULL,
    position     REAL    NOT NULL,     -- order within the playlist (fractions allow moves)
    title        TEXT    NOT NULL DEFAULT '',  -- '' until known (imports fill in later)
    channel_id   TEXT    NOT NULL DEFAULT '',
    channel_name TEXT    NOT NULL DEFAULT '',
    duration     REAL,
    unavailable  INTEGER NOT NULL DEFAULT 0,
    added_at     INTEGER NOT NULL,
    PRIMARY KEY (playlist_id, video_id)
  );
  CREATE INDEX playlist_items_order ON playlist_items(playlist_id, position);
  CREATE INDEX playlist_items_untitled ON playlist_items(title) WHERE title = '' AND unavailable = 0;
  `,
    // 6: live streams in the history. live = 1: watched while live (no position, never "watched").
    `
  ALTER TABLE watch_history ADD COLUMN live INTEGER NOT NULL DEFAULT 0;
  `,
    // 7: the status page's recent problems (warnings and errors, private details already taken out), kept across
    // restarts; only the last 50 are kept.
    `
  CREATE TABLE problems (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    at      TEXT NOT NULL,
    level   TEXT NOT NULL,
    scope   TEXT NOT NULL,
    message TEXT NOT NULL,
    details TEXT NOT NULL
  );
  `,

    // 8: "show.comments" went from on / off to expanded / collapsed / hidden, like the description. "On" was the
    // "Show comments" button, so it becomes "collapsed".
    `
  UPDATE user_settings    SET value = CASE value WHEN 'true' THEN '"collapsed"' ELSE '"hidden"' END
      WHERE key = 'show.comments';
  UPDATE default_settings SET value = CASE value WHEN 'true' THEN '"collapsed"' ELSE '"hidden"' END
      WHERE key = 'show.comments';
  UPDATE setting_locks    SET value = CASE value WHEN 'true' THEN '"collapsed"' ELSE '"hidden"' END
      WHERE key = 'show.comments';
  `,

    // 9: the playlist a video in the history was watched in, with its repeat and order (JSON), so it opens there again.
    `
  ALTER TABLE watch_history ADD COLUMN playlist TEXT;
  `,

    // 10: the YouTube playlist (its ID) a playlist was copied from, so copying it again adds to the same one.
    `
  ALTER TABLE playlists ADD COLUMN source TEXT;
  `,

    // 11: whether a video was watched to the end, or near enough (see finishPoint in community.ts). Kept when it's
    // watched again. What was watched before this counts by its position, without SponsorBlock.
    `
  ALTER TABLE watch_history ADD COLUMN finished INTEGER NOT NULL DEFAULT 0;
  UPDATE watch_history SET finished = 1
      WHERE live = 0 AND duration > 0 AND position >= max(duration * 0.9, duration - 120);
  `,

    // 12: from where the video counts as finished (seconds), so that an earlier position in a finished one is known to
    // be from watching it again. NULL: not reported; then it's worked out from the length.
    `
  ALTER TABLE watch_history ADD COLUMN finish_at REAL;
  `,

    // 13: whether an account has yet to choose how μTube starts out for it (see PRESETS), asked when it first signs in.
    // Accounts made before this aren't asked.
    `
  ALTER TABLE users ADD COLUMN welcome INTEGER NOT NULL DEFAULT 0;
  `,

    // 14: the lengths of the subscription feed's videos (seconds), which channel RSS feeds don't give: from the
    // channel's Videos tab, read when a new video turns up (lengths_at: when it was last read; NULL: never; 0: the
    // last read failed).
    `
  ALTER TABLE feed_videos ADD COLUMN duration INTEGER;
  ALTER TABLE channels ADD COLUMN lengths_at INTEGER;
  `,

    // 15: speakers, known by their own ID (uid), and the accounts that may use each (admins may use them all). label:
    // the admin's own name for one, '' for none.
    `
  CREATE TABLE speakers (
    id       INTEGER PRIMARY KEY,
    make     TEXT    NOT NULL,
    uid      TEXT    NOT NULL,
    name     TEXT    NOT NULL,
    label    TEXT    NOT NULL DEFAULT '',
    model    TEXT    NOT NULL DEFAULT '',
    address  TEXT    NOT NULL,
    added_at INTEGER NOT NULL,
    UNIQUE (make, uid)
  );
  CREATE TABLE speaker_users (
    speaker_id INTEGER NOT NULL REFERENCES speakers(id) ON DELETE CASCADE,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (speaker_id, user_id)
  );
  CREATE INDEX speaker_users_user ON speaker_users(user_id);

  -- Speakers often used together, by a name.
  CREATE TABLE speaker_groups (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
  CREATE TABLE speaker_group_members (
    group_id   INTEGER NOT NULL REFERENCES speaker_groups(id) ON DELETE CASCADE,
    speaker_id INTEGER NOT NULL REFERENCES speakers(id) ON DELETE CASCADE,
    PRIMARY KEY (group_id, speaker_id)
  );
  `,
];

/**
 * The status page's recent problems, kept in the database so they outlive a restart.
 *
 * @param {Database} db The open database
 *
 * @return {ProblemStore}
 */
export function problemStore(db: Database): ProblemStore {
    const insert = db.query('INSERT INTO problems (at, level, scope, message, details) VALUES (?, ?, ?, ?, ?)');
    const prune  = db.query('DELETE FROM problems WHERE id <= (SELECT MAX(id) FROM problems) - ?');
    const recent = db.query('SELECT at, level, scope, message, details FROM problems ORDER BY id DESC LIMIT ?');

    return {
        load: (limit) => (recent.all(limit) as Problem[]).reverse(),
        add: (p, limit) => {
            insert.run(p.at, p.level, p.scope, p.message, p.details);
            prune.run(limit);
        },
    };
}

/**
 * A consistent copy of the database (VACUUM INTO: safe while it's open, WAL included) in
 * <dir>/backups/utube-schema<N>-<time>.db. Refuses to go on if the copy can't be made.
 *
 * @param {Database} db     The open database
 * @param {string}   file   Its file
 * @param {number}   schema Its current schema version
 *
 * @return {string}
 */
export function backupBeforeUpgrade(db: Database, file: string, schema: number): string {
    const dir    = path.join(path.dirname(file), 'backups');
    const stamp  = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const target = path.join(dir, `${path.basename(file, '.db')}-schema${schema}-${stamp}.db`);

    try {
        fs.mkdirSync(dir, { recursive: true });
        fs.rmSync(target, { force: true });
        db.run(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
    } catch (err) {
        throw new Error(
            `could not copy the database before upgrading it, so it was left as it is ` +
            `(${err instanceof Error ? err.message : String(err)}). Free some space in ${dir} and start again.`,
        );
    }

    log.info('copied the database before upgrading it', { to: target, schema, upgradingTo: MIGRATIONS.length });

    const prefix = `${path.basename(file, '.db')}-schema`;
    const old = fs
        .readdirSync(dir)
        .filter((f) => f.startsWith(prefix) && f.endsWith('.db'))
        .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t)
        .slice(BACKUPS_KEPT);

    for (const { f } of old) {
        fs.rmSync(path.join(dir, f), { force: true });
    }

    return target;
}

/**
 * Opens (or creates) the database and brings its schema up to date, backing it up first if it's an upgrade.
 *
 * @param {string} file Its file, or `:memory:`
 *
 * @return {Database}
 */
export function openDatabase(file: string): Database {
    if (file !== ':memory:') {
        fs.mkdirSync(path.dirname(file), { recursive: true });
    }

    const db = new Database(file, { strict: true, create: true });

    db.run('PRAGMA journal_mode = WAL');
    db.run('PRAGMA foreign_keys = ON');
    db.run('PRAGMA busy_timeout = 5000');
    migrate(db, file);

    return db;
}

/** Copies kept in <data dir>/backups, newest first; older ones are deleted. */
const BACKUPS_KEPT = 5;

/**
 * Applies the migrations the database hasn't had, each in a transaction.
 *
 * @param {Database} db   The open database
 * @param {string}   file Its file (for the backup)
 *
 * @return {void}
 *
 * @throws {Error} When the database is newer than this version of μTube
 */
function migrate(db: Database, file: string): void {
    const current = (db.query('PRAGMA user_version').get() as { user_version: number }).user_version;

    if (current > MIGRATIONS.length) {
        throw new Error(
            `the database is from a newer version of μTube (schema ${current}, ` +
                `this build knows ${MIGRATIONS.length}). ` +
                'Use the newer μTube, or restore a copy from the "backups" folder next to the database ' +
                '(each upgrade makes one first).',
        );
    }

    // An upgrade changes the database for good: copy it first, so going back to the old binary
    // is only a matter of restoring the copy.
    if (current > 0 && current < MIGRATIONS.length && file !== ':memory:') {
        backupBeforeUpgrade(db, file, current);
    }

    for (let i = current; i < MIGRATIONS.length; i++) {
        db.transaction(() => {
            db.run(MIGRATIONS[i]!);
            db.run(`PRAGMA user_version = ${i + 1}`);
        })();
        log.info('applied database migration', { version: i + 1 });
    }
}
