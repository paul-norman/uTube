// The speakers μTube knows: which there are, which accounts may use them, and trying one out. Speakers are known by
// their own ID, so neither a new name nor a new address changes who may use one.
import type { Database } from 'bun:sqlite';

import { AccountError, type User }    from '../accounts/store.ts';
import { isLocalNetwork, isLoopback } from '../http/auth.ts';
import { logger }                     from '../log.ts';
import { StreamError }                from '../streams/types.ts';
import { SingleFlight }               from '../util/singleflight.ts';
import type { SpeakerLinks }          from './links.ts';
import { TEST_SOUND_MS }              from './test-sound.ts';

import { SpeakerError, type Room, type SpeakerDriver } from './types.ts';

const log = logger('speakers');

/** How long a speaker gets to fetch the test sound before it's taken not to reach μTube (ms). */
const FETCH_MS = 6000;

/** How long the speakers get to say how they're grouped: one that's switched off takes much longer not to answer. */
const ASK_MS = 3000;

/** The test sound is played no louder and no softer than this, whatever the speaker is set to. */
const TEST_VOLUME = { min: 10, max: 25 };

/** A speaker as an account that may use it sees it. */
export interface Speaker {
    id:    number;
    make:  string;
    /** The admin's name for it, or its own. */
    name:  string;
    model: string;
}

/** A speaker as the admin sees it. */
export interface AdminSpeaker extends Speaker {
    /** Its own name. */
    ownName: string;
    /** The admin's name for it ('' for none). */
    label:   string;
    address: string;
    /** The accounts that may use it. Admins may use every speaker and aren't listed. */
    users:   number[];
}

/**
 * How trying a speaker out went:
 * - `played`: it fetched the sound and says it played it. Whether it did, only someone there can say.
 * - `unreachable`: μTube can't reach the speaker.
 * - `notFetched`: μTube reaches it, but it couldn't fetch the sound from μTube.
 * - `refused`: it fetched the sound, or didn't need to, and wouldn't play it.
 */
export type TestResult = 'played' | 'unreachable' | 'notFetched' | 'refused';

/** A row of the speakers table. */
interface Row {
    id:      number;
    make:    string;
    uid:     string;
    name:    string;
    label:   string;
    model:   string;
    address: string;
}

/** Where a speaker is now, and how to command it. */
export interface Place {
    id:     number;
    /** Its name in μTube. */
    name:   string;
    driver: SpeakerDriver;
    room:   Room;
    /** Every room of its household. */
    rooms:  Room[];
}

/** Speakers often used together, by a name. */
export interface SpeakerGroup {
    id:       number;
    name:     string;
    /** The speakers' IDs. */
    speakers: number[];
}

/** Speakers that play as one now, whoever grouped them: μTube, or someone in the Sonos app. */
export interface Together {
    /** With their IDs in μTube, if it knows them. */
    members: Array<{ id?: number | undefined; name: string; room: Room }>;
    driver:  SpeakerDriver;
    playing: boolean;
}

/** What the service needs. */
export interface SpeakerDeps {
    db:         Database;
    /** The drivers, by make. */
    drivers:    Record<string, SpeakerDriver>;
    links:      SpeakerLinks;
    /** This μTube's own addresses, for suggesting one to the admin. */
    addresses?: () => string[];
    /** Shorter waits, for tests (ms). */
    waits?:     { fetch: number; play: number };
}

/**
 * The error for a speaker that doesn't exist, or that an account may not use: it isn't told which.
 *
 * @return {AccountError}
 */
const noSpeaker = (): AccountError => new AccountError('no such speaker', 404, 'noSpeaker');

/**
 * The error for a speaker that doesn't answer.
 *
 * @return {StreamError}
 */
export const unreachable = (): StreamError =>
    new StreamError("the speaker can't be reached", 504, true, 'speakerUnreachable');

/** The speakers and who may use them. */
export class SpeakerService {
    private readonly testing = new SingleFlight<number, TestResult>();

    /**
     * Creates the service.
     *
     * @param {SpeakerDeps} deps The database, the drivers and the links
     */
    constructor(private readonly deps: SpeakerDeps) {}

    // ---- who may use what -----------------------------------------------------------------------

    /**
     * The speakers an account may use: every one for an admin.
     *
     * @param {Pick<User, 'id' | 'role'>} user The account
     *
     * @return {Speaker[]}
     */
    forUser(user: Pick<User, 'id' | 'role'>): Speaker[] {
        const allowed = new Set(
            (
                this.deps.db.query('SELECT speaker_id FROM speaker_users WHERE user_id = ?').all(user.id) as Array<{
                    speaker_id: number;
                }>
            ).map((r) => r.speaker_id),
        );

        return this.rows()
            .filter((r) => user.role === 'admin' || allowed.has(r.id))
            .map((r) => ({ id: r.id, make: r.make, name: r.label || r.name, model: r.model }));
    }

    /**
     * Checks that an account may use speakers: every one of them, so a group can't be a way to a speaker that isn't
     * its own.
     *
     * @param {Pick<User, 'id' | 'role'>} user The account
     * @param {number[]}                  ids  The speakers' IDs
     *
     * @return {Speaker[]} The speakers, in the order given
     *
     * @throws {AccountError} When it may not use one of them, or there's no such speaker
     */
    require(user: Pick<User, 'id' | 'role'>, ids: number[]): Speaker[] {
        const allowed = new Map(this.forUser(user).map((s) => [s.id, s]));

        return ids.map((id) => {
            const speaker = allowed.get(id);

            if (!speaker) {
                throw noSpeaker();
            }

            return speaker;
        });
    }

    /**
     * Whether an account may use speakers still: checked while something plays on them.
     *
     * @param {number}   userId The account
     * @param {number[]} ids    The speakers' IDs
     *
     * @return {boolean}
     */
    mayUse(userId: number, ids: number[]): boolean {
        const user = this.deps.db.query('SELECT id, role FROM users WHERE id = ? AND disabled = 0').get(userId) as Pick<
            User,
            'id' | 'role'
        > | null;
        const allowed = new Set(user ? this.forUser(user).map((s) => s.id) : []);

        return ids.every((id) => allowed.has(id));
    }

    // ---- groups ---------------------------------------------------------------------------------

    /**
     * The saved groups; for an account, those whose every speaker it may use.
     *
     * @param {Pick<User, 'id' | 'role'>} [user] The account
     *
     * @return {SpeakerGroup[]}
     */
    groups(user?: Pick<User, 'id' | 'role'>): SpeakerGroup[] {
        const { db }  = this.deps;
        const allowed = user && new Set(this.forUser(user).map((s) => s.id));
        const groups = db.query('SELECT id, name FROM speaker_groups ORDER BY name COLLATE NOCASE, id').all() as Array<{
            id:   number;
            name: string;
        }>;
        const members = db.query('SELECT speaker_id FROM speaker_group_members WHERE group_id = ? ORDER BY speaker_id');

        return groups
            .map((g) => ({
                ...g,
                speakers: (members.all(g.id) as Array<{ speaker_id: number }>).map((m) => m.speaker_id),
            }))
            .filter((g) => g.speakers.length > 1 && (!allowed || g.speakers.every((id) => allowed.has(id))));
    }

    /**
     * Saves a group.
     *
     * @param {string}   name     Its name
     * @param {number[]} speakers Its speakers' IDs
     *
     * @return {void}
     *
     * @throws {AccountError} When it has no name or fewer than two speakers, or there's no such speaker
     */
    addGroup(name: string, speakers: number[]): void {
        const { db } = this.deps;
        const ids    = [...new Set(speakers)];
        const text   = name.trim().slice(0, 60);

        if (!text || ids.length < 2) {
            throw new AccountError('give the group a name and at least two speakers', 400, 'speakerGroup');
        }

        ids.forEach((id) => this.row(id));
        db.transaction(() => {
            const { id } = db.query('INSERT INTO speaker_groups (name) VALUES (?) RETURNING id').get(text) as {
                id: number;
            };

            for (const speaker of ids) {
                db.run('INSERT INTO speaker_group_members (group_id, speaker_id) VALUES (?, ?)', [id, speaker]);
            }
        })();
    }

    /**
     * Forgets a group. The speakers stay.
     *
     * @param {number} id The group's ID
     *
     * @return {void}
     */
    removeGroup(id: number): void {
        this.deps.db.run('DELETE FROM speaker_groups WHERE id = ?', [id]);
    }

    // ---- the admin's list -----------------------------------------------------------------------

    /**
     * Every speaker, with who may use it.
     *
     * @return {AdminSpeaker[]}
     */
    list(): AdminSpeaker[] {
        const users = new Map<number, number[]>();
        const rows = this.deps.db
            .query(
                `SELECT su.speaker_id, su.user_id FROM speaker_users su JOIN users u ON u.id = su.user_id
                 WHERE u.role != 'admin' ORDER BY su.user_id`,
            )
            .all() as Array<{ speaker_id: number; user_id: number }>;

        for (const { speaker_id: id, user_id: user } of rows) {
            users.set(id, [...(users.get(id) ?? []), user]);
        }

        return this.rows().map((r) => ({
            id:      r.id,
            make:    r.make,
            name:    r.label || r.name,
            ownName: r.name,
            label:   r.label,
            model:   r.model,
            address: r.address,
            users:   users.get(r.id) ?? [],
        }));
    }

    /**
     * Changes a speaker's name in μTube, or who may use it.
     *
     * @param {number}                                                         id    The speaker's ID
     * @param {{ label?: string | undefined; users?: number[] | undefined }} patch `label`: '' for the speaker's own
     *                                                                               name; `users`: all who may use it
     *
     * @return {AdminSpeaker}
     *
     * @throws {AccountError} When there's no such speaker or account
     */
    update(id: number, { label, users }: { label?: string | undefined; users?: number[] | undefined }): AdminSpeaker {
        const { db } = this.deps;

        this.row(id);
        db.transaction(() => {
            if (label !== undefined) {
                db.run('UPDATE speakers SET label = ? WHERE id = ?', [label.trim().slice(0, 60), id]);
            }

            if (users !== undefined) {
                db.run('DELETE FROM speaker_users WHERE speaker_id = ?', [id]);

                for (const user of new Set(users)) {
                    if (!db.query('SELECT 1 FROM users WHERE id = ?').get(user)) {
                        throw new AccountError('no such user', 404, 'noAccount');
                    }

                    db.run('INSERT INTO speaker_users (speaker_id, user_id) VALUES (?, ?)', [id, user]);
                }
            }
        })();

        return this.list().find((s) => s.id === id)!;
    }

    /**
     * Forgets a speaker, and who could use it. It's found again, for admins only, if it's still there to be found.
     *
     * @param {number} id The speaker's ID
     *
     * @return {void}
     *
     * @throws {AccountError} When there's no such speaker
     */
    remove(id: number): void {
        this.row(id);
        this.deps.db.run('DELETE FROM speakers WHERE id = ?', [id]);
    }

    /**
     * Looks for speakers, and adds the new ones: nobody but admins may use them yet. One speaker lists all the others
     * of its household, so one address is enough where the network can't be searched.
     *
     * @param {string} [address] A speaker's address; without one, the network is searched and known speakers are asked
     *
     * @return {Promise<number>} How many speakers answered or were listed
     *
     * @throws {AccountError} When the address isn't one on the local network
     * @throws {StreamError}  When nothing answers as a speaker at the address given
     */
    async find(address?: string): Promise<number> {
        if (address !== undefined && !isSpeakerAddress(address)) {
            throw new AccountError('give the IP address of a speaker on your network', 400, 'speakerAddress');
        }

        const counts = await Promise.all(
            Object.entries(this.deps.drivers).map(([make, driver]) => this.findMake(make, driver, address)),
        );
        const found = counts.reduce((a, b) => a + b, 0);

        if (address !== undefined && !found) {
            throw unreachable();
        }

        return found;
    }

    /**
     * Looks for one make's speakers.
     *
     * @param {string}        make      The make
     * @param {SpeakerDriver} driver    Its driver
     * @param {string}        [address] The only address to ask
     *
     * @return {Promise<number>}
     */
    private async findMake(make: string, driver: SpeakerDriver, address?: string): Promise<number> {
        const known = this.rows()
            .filter((r) => r.make === make)
            .map((r) => r.address);
        const ask   = address ? [address] : [...new Set([...(await driver.discover()), ...known])];
        const rooms = new Map<string, Room>();

        // All at once: a speaker that has gone takes seconds not to answer.
        const answers = await Promise.allSettled(ask.map((a) => driver.rooms(a)));

        for (const answer of answers) {
            if (answer.status === 'fulfilled') {
                answer.value.filter((r) => isSpeakerAddress(r.address)).forEach((r) => rooms.set(r.uid, r));
            } else {
                log.info('no answer from a speaker', { error: answer.reason });
            }
        }

        const models = await Promise.all([...rooms.values()].map((r) => driver.model(r.address).catch(() => '')));

        [...rooms.values()].forEach((room, i) => {
            this.deps.db.run(
                `INSERT INTO speakers (make, uid, name, model, address, added_at) VALUES (?, ?, ?, ?, ?, ?)
                 ON CONFLICT (make, uid) DO UPDATE SET name = excluded.name, address = excluded.address,
                     model = CASE excluded.model WHEN '' THEN model ELSE excluded.model END`,
                [make, room.uid, room.name, models[i]!, room.address, Date.now()],
            );
        });

        return rooms.size;
    }

    // ---- μTube's own address --------------------------------------------------------------------

    /**
     * The address speakers fetch sound from ('' when none is set).
     *
     * @return {string}
     */
    get url(): string {
        const row = this.deps.db.query("SELECT value FROM instance WHERE key = 'speakerUrl'").get() as {
            value: string;
        } | null;

        return row ? String(JSON.parse(row.value)) : '';
    }

    /**
     * Sets the address speakers fetch sound from.
     *
     * @param {string} address Such as http://192.168.1.10:8095 ('' for none)
     *
     * @return {string} The address as kept
     *
     * @throws {AccountError} When it isn't an address that another device could use
     */
    setUrl(address: string): string {
        const text = address.trim();
        const url  = URL.canParse(text) ? new URL(text) : null;

        if (
            text &&
            (!url ||
                !/^https?:$/.test(url.protocol) ||
                url.username ||
                url.pathname !== '/' ||
                url.search ||
                url.hash ||
                url.hostname === 'localhost' ||
                isLoopback(url.hostname.replace(/^\[|\]$/g, '')) ||
                url.hostname === '0.0.0.0')
        ) {
            throw new AccountError(
                'give an address other devices can reach μTube at, such as http://192.168.1.10:8095',
                400,
                'speakerUrl',
            );
        }

        const kept = url ? url.origin : '';

        this.deps.db.run("INSERT OR REPLACE INTO instance (key, value) VALUES ('speakerUrl', ?)", [
            JSON.stringify(kept),
        ]);

        return kept;
    }

    /**
     * Addresses to suggest while none is set: this μTube's own that are on the same network as a speaker, as others
     * (Docker's networks, a virtual machine's) mean nothing to it.
     *
     * @return {string[]}
     */
    suggestions(): string[] {
        const network  = (address: string) => address.split('.').slice(0, 3).join('.');
        const networks = new Set(this.rows().map((r) => network(r.address)));

        return (this.deps.addresses?.() ?? []).filter((a) => networks.has(network(new URL(a).hostname)));
    }

    // ---- trying one out -------------------------------------------------------------------------

    /**
     * Plays a short sound on one speaker, then puts back what it had. Leaves alone a speaker that's playing.
     *
     * @param {number} id The speaker's ID
     *
     * @return {Promise<TestResult>}
     *
     * @throws {AccountError} When there's no such speaker, μTube's address isn't set, or the speaker is in use
     */
    test(id: number): Promise<TestResult> {
        return this.testing.run(id, async () => {
            const row    = this.row(id);
            const driver = this.driver(row);
            const base   = this.url;

            if (!base) {
                throw new AccountError('set the address speakers reach μTube at first', 409, 'speakerNoUrl');
            }

            try {
                const { room, rooms } = await this.place(id);
                const { address }     = room;

                if (rooms.some((r) => r.uid !== room.uid && r.leader === room.uid)) {
                    throw new AccountError('the speaker leads a group; ungroup it first', 409, 'speakerLeads');
                }

                const { state, volume } = await driver.state(address);

                if (state === 'playing' || state === 'starting') {
                    throw new AccountError('the speaker is playing something', 409, 'speakerBusy');
                }

                return await this.playTest(driver, address, base, volume);
            } catch (err) {
                if (err instanceof SpeakerError) {
                    log.warn('a speaker failed its test', { reason: err.reason, error: err });

                    return err.reason;
                }

                if (err instanceof StreamError && err.code === 'speakerUnreachable') {
                    return 'unreachable';
                }

                throw err;
            }
        });
    }

    /**
     * Plays the test sound on a speaker that isn't in use, and puts back what it had.
     *
     * @param {SpeakerDriver} driver  Its driver
     * @param {string}        address Its address
     * @param {string}        base    The address it reaches μTube at
     * @param {number}        volume  Its volume now
     *
     * @return {Promise<TestResult>}
     */
    private async playTest(driver: SpeakerDriver, address: string, base: string, volume: number): Promise<TestResult> {
        const { fetch, play } = this.deps.waits ?? { fetch: FETCH_MS, play: TEST_SOUND_MS + 1000 };
        const { links }       = this.deps;
        const link            = links.make({ kind: 'test' });
        const restore         = await driver.remember(address);

        try {
            await driver.leave(address); // the others in its group would play the sound too
            await driver.setVolume(address, Math.min(TEST_VOLUME.max, Math.max(TEST_VOLUME.min, volume)));
            await driver.setMuted(address, false);

            try {
                await driver.play(address, { url: base + link.path, mime: link.mime });
            } catch (err) {
                // A speaker that can't fetch a link refuses to play it.
                if (err instanceof SpeakerError && err.reason === 'refused' && !link.fetched) {
                    log.warn("a speaker refused a link that it hasn't fetched", { error: err });

                    return 'notFetched';
                }

                throw err;
            }

            for (let waited = 0; !link.fetched && waited < fetch; waited += 100) {
                await Bun.sleep(100);
            }

            if (!link.fetched) {
                return 'notFetched';
            }

            await Bun.sleep(play);

            return 'played';
        } finally {
            links.drop(link);
            await driver.stop(address).catch(() => {}); // it may have stopped by itself
            await restore().catch((error) => log.warn("could not put back a speaker's source", { error }));
        }
    }

    // -------------------------------------------------------------------------------------------

    /**
     * Where a speaker is now. Asked each time: an address may since have been given to another speaker, which someone
     * else may not be allowed to use.
     *
     * @param {number} id The speaker's ID
     *
     * @return {Promise<Place>}
     *
     * @throws {AccountError} When there's no such speaker
     * @throws {StreamError}  When no speaker says where it is
     */
    async place(id: number): Promise<Place> {
        const row    = this.row(id);
        const driver = this.driver(row);
        const look = async (address: string) => {
            const rooms = await driver.rooms(address);
            const room  = rooms.find((r) => r.uid === row.uid);

            if (!room || !isSpeakerAddress(room.address)) {
                throw new SpeakerError('unreachable', `${address} doesn't know the speaker`);
            }

            return { room, rooms };
        };
        const others = this.rows().filter((r) => r.make === row.make && r.address !== row.address);
        const found = await look(row.address)
            .catch(() => Promise.any(others.map((r) => look(r.address))))
            .catch(() => {
                throw unreachable();
            });

        if (found.room.address !== row.address) {
            this.deps.db.run('UPDATE speakers SET address = ? WHERE id = ?', [found.room.address, id]);
        }

        return { id, name: row.label || row.name, driver, ...found };
    }

    /**
     * The groups that the speakers are in now. Those that don't answer are left out.
     *
     * @return {Promise<Together[]>}
     */
    async together(): Promise<Together[]> {
        const rows = this.rows();
        const found = await Promise.all(
            Object.entries(this.deps.drivers).map(async ([make, driver]) => {
                const known = new Map(rows.filter((r) => r.make === make).map((r) => [r.uid, r]));
                const rooms = new Map<string, Room>();
                const asked = [...known.values()].map(async ({ address }) => {
                    for (const room of await driver.rooms(address)) {
                        rooms.set(room.uid, room);
                    }
                });

                await Promise.race([Promise.allSettled(asked), Bun.sleep(ASK_MS)]);

                const heard  = [...rooms.values()].filter((r) => isSpeakerAddress(r.address));
                const groups = Map.groupBy(heard, (r) => r.leader);

                return Promise.all(
                    [...groups].filter(([, members]) => members.length > 1).map(async ([leader, members]) => {
                        const { address } = members.find((r) => r.uid === leader) ?? members[0]!;
                        const state       = await driver.state(address).then((s) => s.state, () => 'stopped');

                        return {
                            driver,
                            playing: state === 'playing' || state === 'starting',
                            members: members.map((room) => {
                                const row = known.get(room.uid);

                                return { id: row?.id, name: row?.label || room.name, room };
                            }),
                        };
                    }),
                );
            }),
        );

        return found.flat();
    }

    /**
     * Every speaker's row, by name.
     *
     * @return {Row[]}
     */
    private rows(): Row[] {
        return this.deps.db
            .query(
                `SELECT id, make, uid, name, label, model, address FROM speakers
                 ORDER BY CASE label WHEN '' THEN name ELSE label END COLLATE NOCASE, id`,
            )
            .all() as Row[];
    }

    /**
     * One speaker's row.
     *
     * @param {number} id The speaker's ID
     *
     * @return {Row}
     *
     * @throws {AccountError} When there's no such speaker
     */
    private row(id: number): Row {
        const row = this.rows().find((r) => r.id === id);

        if (!row) {
            throw noSpeaker();
        }

        return row;
    }

    /**
     * A speaker's driver.
     *
     * @param {Row} row The speaker
     *
     * @return {SpeakerDriver}
     *
     * @throws {AccountError} When this μTube has none for its make
     */
    private driver(row: Row): SpeakerDriver {
        const driver = this.deps.drivers[row.make];

        if (!driver) {
            throw noSpeaker();
        }

        return driver;
    }
}

/**
 * Whether an address can be a speaker's: IPv4, on the local network, and not this machine. μTube only ever sends
 * commands to such addresses, whatever a speaker or an admin says.
 *
 * @param {string} address The address
 *
 * @return {boolean}
 */
export const isSpeakerAddress = (address: string): boolean =>
    /^\d{1,3}(\.\d{1,3}){3}$/.test(address) && isLocalNetwork(address) && !isLoopback(address);
