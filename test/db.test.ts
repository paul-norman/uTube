import { Database }     from 'bun:sqlite';
import { expect, test } from 'bun:test';
import fs               from 'node:fs';
import os               from 'node:os';
import path             from 'node:path';
import { openDatabase } from '../src/db/db.ts';

/**
 * A database's schema version.
 *
 * @param {Database} db The database
 *
 * @return {number}
 */
const version = (db: Database): number =>
    (db.query('PRAGMA user_version').get() as { user_version: number }).user_version;

test('an upgrade copies the database first; a new database is not copied', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'utube-db-'));

    try {
        const file   = path.join(dir, 'utube.db');
        let db       = openDatabase(file);
        const latest = version(db);

        expect(fs.existsSync(path.join(dir, 'backups'))).toBe(false);
        // Pretend it was made before the last seven migrations (which turned "show.comments" from on / off into
        // expanded / collapsed / hidden, gave the history its playlists, gave playlists their source, marked
        // finished videos and where they finish, asked new accounts how to start out, and gave the subscription
        // feed its lengths).
        db.run(
            `INSERT INTO users (username, password_hash, display_name, role, created_at, updated_at)
                VALUES ('kept', 'x', 'kept', 'member', 1, 1)`,
        );
        db.run(`INSERT INTO user_settings (user_id, key, value) VALUES (1, 'show.comments', 'true')`);
        db.run(`INSERT INTO default_settings (key, value) VALUES ('show.comments', 'false')`);
        db.run('ALTER TABLE watch_history DROP COLUMN playlist');
        db.run('ALTER TABLE playlists DROP COLUMN source');
        db.run('ALTER TABLE watch_history DROP COLUMN finished');
        db.run('ALTER TABLE watch_history DROP COLUMN finish_at');
        db.run('ALTER TABLE users DROP COLUMN welcome');
        db.run('ALTER TABLE feed_videos DROP COLUMN duration');
        db.run('ALTER TABLE channels DROP COLUMN lengths_at');
        db.run('DROP TABLE speaker_group_members');
        db.run('DROP TABLE speaker_groups');
        db.run('DROP TABLE speaker_users');
        db.run('DROP TABLE speakers');

        // Ten minutes: finished from 9:00. Two hours: from 1:58:00. Without a position, unknown.
        for (const [id, duration, position] of [
            ['short-done', 600, 545],
            ['short-part', 600, 500],
            ['long-done', 7200, 7100],
            ['long-part', 7200, 6600],
            ['unknown', 600, null],
        ] as const) {
            db.run(
                `INSERT INTO watch_history (user_id, video_id, duration, position, watched_at)
                    VALUES (1, ?, ?, ?, 1)`,
                [id, duration, position],
            );
        }

        db.run(`PRAGMA user_version = ${latest - 8}`);
        db.close();

        db = openDatabase(file);
        expect(version(db)).toBe(latest);
        // "On" was the "Show comments" button; "off" hides them.
        expect(db.query("SELECT value FROM user_settings WHERE key = 'show.comments'").get()).toEqual({
            value: '"collapsed"',
        });
        expect(db.query("SELECT value FROM default_settings WHERE key = 'show.comments'").get()).toEqual({
            value: '"hidden"',
        });
        expect(db.query("SELECT 1 FROM pragma_table_info('watch_history') WHERE name = 'playlist'").get()).toBeTruthy();
        expect(db.query("SELECT 1 FROM pragma_table_info('feed_videos') WHERE name = 'duration'").get()).toBeTruthy();
        expect(db.query('SELECT video_id AS id FROM watch_history WHERE finished = 1 ORDER BY id').all()).toEqual([
            { id: 'long-done' },
            { id: 'short-done' },
        ]);
        db.close();

        const copies = fs.readdirSync(path.join(dir, 'backups'));

        expect(copies).toHaveLength(1);
        expect(copies[0]).toMatch(new RegExp(`^utube-schema${latest - 8}-\\d{8}-\\d{6}\\.db$`));

        const copy = new Database(path.join(dir, 'backups', copies[0]!), { readonly: true });

        expect(version(copy)).toBe(latest - 8);
        expect(copy.query("SELECT username FROM users WHERE username = 'kept'").get()).toEqual({ username: 'kept' });
        copy.close();

        // Opening an up-to-date database again copies nothing.
        openDatabase(file).close();
        expect(fs.readdirSync(path.join(dir, 'backups'))).toHaveLength(1);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
