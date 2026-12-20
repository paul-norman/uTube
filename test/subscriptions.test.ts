import { describe, expect, test }                         from 'bun:test';
import { AccountStore }                                   from '../src/accounts/store.ts';
import { openDatabase }                                   from '../src/db/db.ts';
import { HistoryStore }                                   from '../src/history/history.ts';
import { exportSubscriptions, parseImport }               from '../src/subscriptions/formats.ts';
import { parseFeed, type Feed }                           from '../src/subscriptions/rss.ts';
import { FeedRefused, relativeTime, SubscriptionService } from '../src/subscriptions/service.ts';

const A = 'UC95hHLC1hZCeFCjQHQzmRdQ';
const B = 'UCwmZiChSryoWQCZMIQezgTg';

const FEED_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/"
      xmlns="http://www.w3.org/2005/Atom">
 <id>yt:channel:95hHLC1hZCeFCjQHQzmRdQ</id>
 <yt:channelId>95hHLC1hZCeFCjQHQzmRdQ</yt:channelId>
 <title>Proper DIY - Tools &amp; Effect</title>
 <entry>
  <yt:videoId>GQu6jygFjB8</yt:videoId>
  <title>AI Advertising &#8211; Spot This!</title>
  <link rel="alternate" href="https://www.youtube.com/watch?v=GQu6jygFjB8"/>
  <published>2026-12-06T08:00:39+00:00</published>
  <media:group><media:community><media:statistics views="655123"/></media:community></media:group>
 </entry>
 <entry>
  <yt:videoId>vrjulDWaIS8</yt:videoId>
  <title>A short</title>
  <link rel="alternate" href="https://www.youtube.com/shorts/vrjulDWaIS8"/>
  <published>2025-02-02T12:46:26+00:00</published>
 </entry>
</feed>`;

describe('RSS', () => {
    test('channel, videos, views and Shorts', () => {
        const f = parseFeed(FEED_XML);

        expect(f.channelId).toBe(A);
        expect(f.channelName).toBe('Proper DIY - Tools & Effect');
        expect(f.videos).toEqual([
            {
                id:          'GQu6jygFjB8',
                title:       'AI Advertising – Spot This!',
                publishedAt: Date.parse('2026-12-06T08:00:39Z'),
                views:       655123,
                short:       false,
            },
            {
                id:          'vrjulDWaIS8',
                title:       'A short',
                publishedAt: Date.parse('2025-02-02T12:46:26Z'),
                views:       undefined,
                short:       true,
            },
        ]);
    });
});

describe('import formats', () => {
    test('Google Takeout CSV', () => {
        const r = parseImport(
            `Channel Id,Channel Url,Channel Title\n${A},http://www.youtube.com/channel/${A},"Proper DIY, ` +
            `Tools"\n${B},http://www.youtube.com/channel/${B},BBC Earth\n`,
        );

        expect(r).toEqual({
            format: 'takeout',
            channels: [
                { id: A, name: 'Proper DIY, Tools' },
                { id: B, name: 'BBC Earth' },
            ],
        });
    });
    test('NewPipe JSON (non-YouTube services skipped)', () => {
        const r = parseImport(
            JSON.stringify({
                app_version: '0.27.6',
                subscriptions: [
                    { service_id: 0, url: `https://www.youtube.com/channel/${A}`, name: 'P' },
                    { service_id: 1, url: 'https://soundcloud.com/x', name: 'S' },
                ],
            }),
        );

        expect(r).toEqual({ format: 'newpipe', channels: [{ id: A, name: 'P' }] });
    });
    test('FreeTube profiles (JSON lines)', () => {
        const line = (subs: object[]) =>
            JSON.stringify({ _id: 'allChannels', name: 'All Channels', subscriptions: subs });
        const r = parseImport(
            `${line([{ id: A, name: 'P', thumbnail: 'x' }])}\n${line([
                { id: B, name: 'BBC' },
                { id: A, name: 'P' },
            ])}\n`,
        );

        expect(r).toEqual({
            format: 'freetube',
            channels: [
                { id: A, name: 'P' },
                { id: B, name: 'BBC' },
            ],
        });
    });
    test('Invidious JSON', () => {
        expect(parseImport(JSON.stringify({ subscriptions: [A, B], watch_history: [] }))).toEqual({
            format:   'invidious',
            channels: [{ id: A }, { id: B }],
        });
    });
    test('OPML, and export round trips in every format', () => {
        const chans = [
            { id: A, name: 'Tools & "Effect"' },
            { id: B, name: 'BBC, Earth' },
        ];

        for (const fmt of ['opml', 'newpipe', 'csv'] as const) {
            expect(parseImport(exportSubscriptions(chans, fmt).body).channels).toEqual(chans);
        }
    });
    test('anything else: channel IDs found in the text', () => {
        expect(parseImport(`see https://youtube.com/channel/${A} and ${B}`)).toEqual({
            format:   'ids',
            channels: [{ id: A }, { id: B }],
        });
    });
});

describe('subscription service', () => {
    const setup = async () => {
        const db                = openDatabase(':memory:');
        const store             = new AccountStore(db);
        const u1                = await store.createUser({ username: 'one', password: 'password1', role: 'member' });
        const u2                = await store.createUser({ username: 'two', password: 'password2', role: 'member' });
        const fetched: string[] = [];
        const feeds: Record<string, Feed | null> = {
            [A]: parseFeed(FEED_XML),
            [B]: {
                channelId:   B,
                channelName: 'BBC Earth',
                videos: [
                    {
                        id:          'ebeNeQFUMa0',
                        title:       'Octopus',
                        publishedAt: Date.parse('2026-12-07T10:00:00Z'),
                        short:       false,
                    },
                ],
            },
        };
        let failNext: boolean | Error = false;
        const subs = new SubscriptionService(db, async (id) => {
            fetched.push(id);

            if (failNext) {
                throw failNext === true ? new Error('boom') : failNext;
            }

            return feeds[id] ?? null;
        });

        return { db, subs, u1, u2, fetched, fail: (v: boolean | Error) => (failNext = v) };
    };

    test('subscribe fetches a new channel once; the feed is newest first, Shorts optional, paged', async () => {
        const { subs, u1, u2, fetched } = await setup();

        await subs.subscribe(u1.id, A);
        await subs.subscribe(u1.id, B);
        await subs.subscribe(u2.id, A); // already known: no second fetch
        expect(fetched).toEqual([A, B]);
        expect(subs.list(u1.id).map((c) => c.name)).toEqual(['BBC Earth', 'Proper DIY - Tools & Effect']);

        const all = subs.feed(u1.id, { shorts: true });

        expect(all.items.map((i) => i.id)).toEqual(['ebeNeQFUMa0', 'GQu6jygFjB8', 'vrjulDWaIS8']);
        expect(all.items[1]).toMatchObject({
            channel: { id: A, name: 'Proper DIY - Tools & Effect' },
            views:   '655.1K views',
        });
        expect(subs.feed(u1.id, { shorts: false }).items.map((i) => i.id)).toEqual(['ebeNeQFUMa0', 'GQu6jygFjB8']);
        expect(subs.feed(u2.id, { shorts: true }).items.map((i) => i.id)).toEqual(['GQu6jygFjB8', 'vrjulDWaIS8']);
        await expect(subs.subscribe(u1.id, 'UC0000000000000000000000')).rejects.toThrow('no such channel');
    });

    test("lengths come from the channel's Videos tab, read only when a new video (not a Short) turns up", async () => {
        const db              = openDatabase(':memory:');
        const accounts        = new AccountStore(db);
        const user            = await accounts.createUser({ username: 'one', password: 'password1', role: 'member' });
        const feed            = parseFeed(FEED_XML);
        const asked: string[] = [];
        let fail              = false;
        const subs  = new SubscriptionService(
            db,
            async () => feed,
            async (id) => {
                asked.push(id);

                if (fail) {
                    throw new Error('YouTube said no');
                }

                return new Map([
                    ['GQu6jygFjB8', 754],
                    ['newVideo123', 61],
                    ['notInFeed00', 30],
                ]);
            },
        );
        const lengths = () =>
            Object.fromEntries(subs.feed(user.id, { shorts: true }).items.map((i) => [i.id, (i as any).duration]));
        const refresh = async () => {
            db.run('UPDATE channels SET next_fetch_at = 0');
            await subs.tick();
        };
        const add = (id: string, short: boolean) =>
            feed.videos.unshift({ id, title: id, publishedAt: Date.now(), views: undefined, short });

        // A new channel: never read, so read now.
        await subs.subscribe(user.id, A);
        expect(asked).toEqual([A]);
        expect(lengths()).toEqual({ GQu6jygFjB8: 754, vrjulDWaIS8: undefined });

        // Nothing new, or only a Short: not read again.
        await refresh();
        add('newShort123', true);
        await refresh();
        expect(asked).toHaveLength(1);

        // A failed read leaves the feed up to date, without the new video's length.
        fail = true;
        add('newVideo123', false);
        await refresh();
        expect(asked).toHaveLength(2);
        expect(lengths()).toMatchObject({ newVideo123: undefined, newShort123: undefined, GQu6jygFjB8: 754 });

        // The next feed check reads them again, the new video's included.
        fail = false;
        await refresh();
        expect(asked).toHaveLength(3);
        expect(lengths()).toMatchObject({ newVideo123: 61 });

        // Never read (as after the upgrade): read by the next tick, without waiting for the channel's feed check.
        db.run('UPDATE channels SET lengths_at = NULL, next_fetch_at = ?', [Date.now() + 3600_000]);
        db.run('UPDATE feed_videos SET duration = NULL');
        await subs.tick();
        expect(asked).toHaveLength(4);
        expect(lengths()).toMatchObject({ GQu6jygFjB8: 754 });
        await subs.tick();
        expect(asked).toHaveLength(4);

        // A backfill that fails isn't tried every tick: the feed check tries again.
        db.run('UPDATE channels SET lengths_at = NULL');
        fail = true;
        await subs.tick();
        await subs.tick();
        expect(asked).toHaveLength(5);
        fail = false;
        await refresh();
        expect(asked).toHaveLength(6);
    });

    test('the feed can leave out what was watched to the end, for that account only', async () => {
        const { db, subs, u1, u2 } = await setup();
        const history              = new HistoryStore(db);
        const both                 = { history: true, resume: true };
        const ids = (id: number, unwatched: boolean) =>
            subs.feed(id, { shorts: true, unwatched }).items.map((i) => i.id);

        await subs.subscribe(u1.id, A);
        await subs.subscribe(u2.id, A);
        history.record(u1.id, 'GQu6jygFjB8', { position: 600, duration: 600, finished: true }, both);
        history.record(u1.id, 'vrjulDWaIS8', { position: 20, duration: 60 }, both);
        expect(ids(u1.id, true)).toEqual(['vrjulDWaIS8']);
        expect(ids(u1.id, false)).toEqual(['GQu6jygFjB8', 'vrjulDWaIS8']);
        expect(ids(u2.id, true)).toEqual(['GQu6jygFjB8', 'vrjulDWaIS8']);
    });

    test('paging with a cursor', async () => {
        const { db, subs, u1 } = await setup();

        await subs.subscribe(u1.id, B);

        for (let i = 0; i < 45; i++) {
            db.run('INSERT INTO feed_videos (id, channel_id, title, published_at) VALUES (?, ?, ?, ?)', [
                `vid${String(i).padStart(8, '0')}`,
                B,
                `v${i}`,
                1_000_000 + i,
            ]);
        }

        const p1 = subs.feed(u1.id, { shorts: true });
        const p2 = subs.feed(u1.id, { shorts: true, cursor: p1.next });

        expect(p1.items.length).toBe(30);
        expect(p2.items.length).toBe(16);
        expect(p2.next).toBeUndefined();
        expect(new Set([...p1.items, ...p2.items].map((i) => i.id)).size).toBe(46);
    });

    test('by day: the newest day first, each oldest first, in the viewer\'s time zone', async () => {
        const { db, subs, u1 } = await setup();
        const history          = new HistoryStore(db);
        const add = (id: string, at: string) =>
            db.run('INSERT INTO feed_videos (id, channel_id, title, published_at) VALUES (?, ?, ?, ?)', [
                id,
                A,
                id,
                Date.parse(at),
            ]);
        const ids = (day: { items: Array<{ id: string }> }) => day.items.map((i) => i.id);

        await subs.subscribe(u1.id, A);
        db.run('DELETE FROM feed_videos');
        add('late_______', '2026-07-01T23:30:00Z'); // 2 July in London, 1 July in New York
        add('morning____', '2026-07-02T08:00:00Z');
        add('evening____', '2026-07-02T20:00:00Z');
        add('older______', '2026-06-20T12:00:00Z');

        const all    = { shorts: true };
        const london = subs.days(u1.id, 'Europe/London', all);

        expect(london.next).toBeUndefined();
        expect(london.days.map((d) => [d.date, d.count, ids(d)])).toEqual([
            ['2026-07-02', 3, ['late_______', 'morning____', 'evening____']],
            ['2026-06-20', 1, ['older______']],
        ]);
        expect(subs.days(u1.id, 'America/New_York', all).days.map((d) => d.date)).toEqual([
            '2026-07-02',
            '2026-07-01',
            '2026-06-20',
        ]);
        expect(subs.days(u1.id, 'Europe/London', { ...all, before: '2026-07-02' }).days.map((d) => d.date)).toEqual([
            '2026-06-20',
        ]);
        expect(subs.day(u1.id, '2026-06-25', 'Europe/London', all)).toMatchObject({
            count: 0,
            items: [],
            older: '2026-06-20',
            newer: '2026-07-02',
        });

        // Playing starts at the first not watched; hidden ones go, except those kept.
        const watched = { position: 600, duration: 600, finished: true };
        const hidden  = { shorts: true, unwatched: true };

        history.record(u1.id, 'late_______', watched, { history: true, resume: true });
        expect(subs.day(u1.id, '2026-07-02', 'Europe/London', all)).toMatchObject({
            count:    3,
            playFrom: 'morning____',
        });
        expect(ids(subs.day(u1.id, '2026-07-02', 'Europe/London', hidden))).toEqual(['morning____', 'evening____']);
        expect(ids(subs.day(u1.id, '2026-07-02', 'Europe/London', { ...hidden, keep: ['late_______'] }))).toEqual([
            'late_______',
            'morning____',
            'evening____',
        ]);
        history.record(u1.id, 'older______', watched, { history: true, resume: true });
        expect(subs.days(u1.id, 'Europe/London', hidden).days.map((d) => d.date)).toEqual(['2026-07-02']);
        expect(subs.day(u1.id, '2026-06-20', 'Europe/London', all).playFrom).toBe('older______');
    });

    test('a long day comes in pages, and the list of days shows its first videos', async () => {
        const { db, subs, u1 } = await setup();

        await subs.subscribe(u1.id, A);
        db.run('DELETE FROM feed_videos');

        for (let i = 0; i < 130; i++) {
            db.run('INSERT INTO feed_videos (id, channel_id, title, published_at) VALUES (?, ?, ?, ?)', [
                `vid${String(i).padStart(8, '0')}`,
                A,
                `v${i}`,
                Date.parse('2026-07-02T08:00:00Z') + Math.floor(i / 3), // some at the same moment
            ]);
        }

        const p1 = subs.day(u1.id, '2026-07-02', 'UTC', { shorts: true });
        const p2 = subs.day(u1.id, '2026-07-02', 'UTC', { shorts: true, cursor: p1.next });

        expect([p1.items.length, p2.items.length, p2.next]).toEqual([100, 30, undefined]);
        expect(new Set([...p1.items, ...p2.items].map((i) => i.id)).size).toBe(130);
        expect(subs.days(u1.id, 'UTC', { shorts: true }).days[0]).toMatchObject({ count: 130 });
        expect(subs.days(u1.id, 'UTC', { shorts: true }).days[0]!.items.length).toBe(24);
    });

    test('imports queue new channels spaced out; the refresher fetches at most 2 per tick', async () => {
        const { db, subs, u1, fetched } = await setup();

        const r = subs.importChannels(u1.id, [{ id: A }, { id: B, name: 'BBC' }]);

        expect(r).toEqual({ added: 2, alreadySubscribed: 0 });
        expect(fetched).toEqual([]);

        const times = db.query('SELECT next_fetch_at AS t FROM channels ORDER BY t').all() as Array<{ t: number }>;

        expect(times[1]!.t - times[0]!.t).toBe(15_000);
        db.run('UPDATE channels SET next_fetch_at = 0');
        await subs.tick();
        expect(fetched.sort()).toEqual([A, B].sort());
        expect(subs.status().waitingForFirstFetch).toBe(0);
    });

    test('failures back off; unsubscribing drops orphaned channels and their videos', async () => {
        const { db, subs, u1, fail } = await setup();

        await subs.subscribe(u1.id, A);
        db.run('UPDATE channels SET next_fetch_at = 0');
        fail(true);
        await subs.tick();

        const c = db.query('SELECT failures, next_fetch_at FROM channels WHERE id = ?').get(A) as {
            failures:      number;
            next_fetch_at: number;
        };

        expect(c.failures).toBe(1);
        expect(c.next_fetch_at - Date.now()).toBeGreaterThan(3 * 60_000);
        subs.unsubscribe(u1.id, A);
        expect(subs.status()).toMatchObject({ channels: 0, videos: 0 });
    });

    test('a channel unfollowed while its feed is being fetched is forgotten, without an error', async () => {
        const { db, u1 } = await setup();
        let answer!: (feed: Feed) => void;
        const subs = new SubscriptionService(db, () => new Promise((resolve) => (answer = resolve)));

        subs.importChannels(u1.id, [{ id: A, name: 'A' }]);

        const tick = subs.tick();

        await Bun.sleep(1);
        subs.unsubscribe(u1.id, A);
        answer(parseFeed(FEED_XML));
        await tick;
        expect(subs.status()).toMatchObject({ channels: 0, videos: 0 });
    });

    test("following a channel works while YouTube doesn't answer: its videos come later", async () => {
        const { db, u1 } = await setup();
        let down         = true;
        const subs = new SubscriptionService(db, async () => {
            if (down) {
                throw new FeedRefused('feed answered 429');
            }

            return parseFeed(FEED_XML);
        });

        expect(await subs.subscribe(u1.id, A, 'Known name')).toMatchObject({ id: A, name: 'Known name' });
        expect(subs.feed(u1.id, { shorts: true }).items).toEqual([]);
        down = false;
        await subs.tick();
        expect(subs.feed(u1.id, { shorts: true }).items.length).toBe(2);
    });

    test('refused several times in a row: every feed waits, and one success ends it', async () => {
        const { db, subs, u1, fetched, fail } = await setup();

        const due = () => db.run('UPDATE channels SET next_fetch_at = 0');

        subs.importChannels(u1.id, [{ id: A }, { id: B }]);
        fail(new FeedRefused('feed answered 503'));
        due();
        await subs.tick();
        due();
        await subs.tick(); // the third refusal pauses them all
        expect(fetched.length).toBe(3);
        due();
        await subs.tick();
        expect(fetched.length).toBe(3);

        // Once the pause is over, one more refusal starts the next; an answer ends it.
        (subs as any).pause.until = 0;
        await subs.tick();
        expect(fetched.length).toBe(4);
        (subs as any).pause.until = 0;
        fail(false);
        due();
        await subs.tick();
        expect(fetched.length).toBe(6);
        expect(subs.status().failing).toBe(0);
    });

    test('relative times', () => {
        const now = Date.parse('2026-12-07T12:00:00Z');

        expect(relativeTime(now - 3 * 3600_000, now)).toBe('3 hours ago');
        expect(relativeTime(now - 86400_000, now)).toBe('1 day ago');
        expect(relativeTime(now - 10_000, now)).toBe('just now');
    });
});
