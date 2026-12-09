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
        // Pretend it was made by the release before the last migration (which added the problems table).
        db.run(
            `INSERT INTO users (username, password_hash, display_name, role, created_at, updated_at)
                VALUES ('kept', 'x', 'kept', 'member', 1, 1)`,
        );
        db.run('DROP TABLE problems');
        db.run(`PRAGMA user_version = ${latest - 1}`);
        db.close();

        db = openDatabase(file);
        expect(version(db)).toBe(latest);
        db.close();
        const copies = fs.readdirSync(path.join(dir, 'backups'));
        expect(copies).toHaveLength(1);
        expect(copies[0]).toMatch(new RegExp(`^utube-schema${latest - 1}-\\d{8}-\\d{6}\\.db$`));
        const copy = new Database(path.join(dir, 'backups', copies[0]!), { readonly: true });
        expect(version(copy)).toBe(latest - 1);
        expect(copy.query("SELECT username FROM users WHERE username = 'kept'").get()).toEqual({ username: 'kept' });
        copy.close();

        // Opening an up-to-date database again copies nothing.
        openDatabase(file).close();
        expect(fs.readdirSync(path.join(dir, 'backups'))).toHaveLength(1);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
