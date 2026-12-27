import { describe, expect, test } from 'bun:test';
import { AccountStore }           from '../src/accounts/store.ts';
import { openDatabase }           from '../src/db/db.ts';
import { HistoryStore }           from '../src/history/history.ts';

const VIDEO = 'ebeNeQFUMa0';
const BOTH  = { history: true, resume: true };

/**
 * A history store with one account.
 *
 * @return {Promise<{ history: HistoryStore; user: number }>}
 */
async function setup(): Promise<{ history: HistoryStore; user: number }> {
    const db = openDatabase(':memory:');
    const u  = await new AccountStore(db).createUser({ username: 'one', password: 'password1', role: 'member' });

    return { history: new HistoryStore(db), user: u.id };
}

describe('finished videos', () => {
    test('stay finished when watched again, and lists say so', async () => {
        const { history, user } = await setup();

        history.record(user, VIDEO, { position: 100, duration: 600 }, BOTH);
        expect(history.watched(user, [VIDEO])[VIDEO]).toMatchObject({ watched: true, finished: false });
        history.record(user, VIDEO, { position: 550, duration: 600, finished: true }, BOTH);
        history.record(user, VIDEO, { position: 30, duration: 600 }, BOTH);
        expect(history.watched(user, [VIDEO])[VIDEO]).toEqual({
            progress: 0.05,
            watched:  true,
            finished: true,
            again:    true,
        });
        expect(history.list(user).items[0]).toMatchObject({ finished: true, again: true });
    });

    test('are being watched again only short of where they finish, which SponsorBlock may move', async () => {
        const { history, user } = await setup();
        const again             = () => history.watched(user, [VIDEO])[VIDEO]!.again;
        const at = (position: number, finished: boolean, finishAt?: number) =>
            history.record(user, VIDEO, { position, duration: 600, finished, finishAt }, BOTH);

        at(440, true, 432); // the last two minutes are end cards: finished, and left there
        expect(again()).toBeUndefined();
        at(300, false, 432);
        expect(again()).toBe(true);
        at(600, true, 432);
        expect(again()).toBeUndefined();
    });

    test('are known with only the history on, or only the positions', async () => {
        const { history, user } = await setup();
        const report            = { position: 550, duration: 600, finished: true };

        history.record(user, VIDEO, report, { history: true, resume: false });
        expect(history.watched(user, [VIDEO])[VIDEO]).toMatchObject({ progress: undefined, finished: true });
        history.record(user, 'J6DHc9VoWig', report, { history: false, resume: true });
        expect(history.watched(user, ['J6DHc9VoWig'])['J6DHc9VoWig']).toMatchObject({ watched: false, finished: true });
        history.clear(user, 'all');
        expect(history.watched(user, [VIDEO, 'J6DHc9VoWig'])).toEqual({});
    });

    test('a live stream never is, and nothing is kept with both settings off', async () => {
        const { history, user } = await setup();

        history.record(user, VIDEO, { position: 0, live: true, finished: true }, BOTH);
        expect(history.list(user).items[0]?.finished).toBeUndefined();
        history.record(user, 'J6DHc9VoWig', { position: 9, finished: true }, { history: false, resume: false });
        expect(history.watched(user, ['J6DHc9VoWig'])).toEqual({});
    });
});

test('videos to continue are those stopped part way, and finished ones only while watched again', async () => {
    const { history, user } = await setup();
    const at = (id: string, position: number, more = {}) =>
        history.record(user, id, { position, duration: 600, ...more }, { history: false, resume: true });

    at('partway----', 200);
    at('juststarted', 5);
    at('nearlyover-', 580);
    at('finished---', 560, { finished: true });
    at('watchagain-', 600, { finished: true });
    at('watchagain-', 100);
    history.record(user, 'livestream-', { position: 100, live: true }, BOTH);

    expect(history.unfinished(user).map((i) => i.id).sort()).toEqual(['partway----', 'watchagain-']);
    expect(history.unfinished(user).find((i) => i.id === 'watchagain-')).toMatchObject({ again: true });

    // Taken out of them: started afresh next time, but still in the History, or finished if it was.
    history.record(user, 'inhistory--', { position: 300, duration: 600 }, BOTH);
    ['partway----', 'watchagain-', 'inhistory--'].forEach((id) => history.forgetPosition(user, id));
    expect(history.unfinished(user)).toEqual([]);
    expect(history.resumeAt(user, 'inhistory--')).toBeUndefined();
    expect(history.list(user).items.map((i) => i.id)).toContain('inhistory--');
    expect(Object.keys(history.watched(user, ['partway----', 'watchagain-'])) ).toEqual(['watchagain-']);
});
