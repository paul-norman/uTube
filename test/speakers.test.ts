import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';

import { AccountStore, type User } from '../src/accounts/store.ts';
import { openDatabase }            from '../src/db/db.ts';
import { createApp }               from '../src/http/app.ts';
import { HistoryStore }            from '../src/history/history.ts';
import { LibraryStore }            from '../src/library/library.ts';
import { SpeakerLinks }            from '../src/speakers/links.ts';
import { SpeakerService }          from '../src/speakers/service.ts';
import type { RawSegment }         from '../src/community/community.ts';
import { Listening }               from '../src/speakers/listening.ts';

import { SpeakerSessions, type PlayRequest, type SessionView } from '../src/speakers/sessions.ts';

import { cutsFrom, endOf, placeAfter } from '../src/speakers/cuts.ts';

import { Sonos }     from '../src/speakers/sonos.ts';
import { testSound } from '../src/speakers/test-sound.ts';

import { adtsHeader, openAac, readAacTrack, repack } from '../src/streams/aac.ts';

import { StreamError, type StreamFormat } from '../src/streams/types.ts';

// ---- pretend Sonos speakers ---------------------------------------------------------------------

/** One pretend speaker. */
interface Fake {
    uid:       string;
    name:      string;
    model:     string;
    leader:    string;
    state:     string;
    uri:       string;
    meta:      string;
    track:     string;
    time:      string;
    volume:    number;
    muted:     boolean;
    invisible: boolean;
    off:       boolean;
}

const ENTITIES = [['&', '&amp;'], ['<', '&lt;'], ['>', '&gt;'], ['"', '&quot;'], ["'", '&apos;']] as const;
const escape   = (s: string) => ENTITIES.reduce((x, [ch, entity]) => x.replaceAll(ch, entity), s);
const unescape = (s: string) => ENTITIES.reduceRight((x, [ch, entity]) => x.replaceAll(entity, ch), s);

/** A household of pretend speakers that answers as real ones did, by address. */
class Household {
    readonly speakers = new Map<string, Fake>();
    /** Every command that changes something, in order. */
    readonly log: string[] = [];
    /** What a speaker does with a link to play: by default, fetch it. */
    onPlay: (url: string) => Promise<void> = async () => {};
    refuse: string | null = null;
    /** An action that it says it did, and didn't. */
    ignore: string | null = null;
    onVolume: () => void = () => {};

    /**
     * Adds a speaker.
     *
     * @param {string}        address Its address
     * @param {string}        uid     Its ID
     * @param {string}        name    Its name
     * @param {Partial<Fake>} [over]  What's different about it
     *
     * @return {Fake}
     */
    add(address: string, uid: string, name: string, over: Partial<Fake> = {}): Fake {
        const fake: Fake = {
            uid,
            name,
            model:     'Sonos Play:1',
            leader:    uid,
            state:     'STOPPED',
            uri:       `x-rincon-queue:${uid}#0`,
            meta:      '',
            track:     '0',
            time:      '0:00:00',
            volume:    40,
            muted:     false,
            invisible: false,
            off:       false,
            ...over,
        };

        this.speakers.set(address, fake);

        return fake;
    }

    /** Answers a request as the speaker at its address would. */
    request = async (url: string, init?: RequestInit): Promise<Response> => {
        const u  = new URL(url);
        const me = this.speakers.get(u.hostname);

        if (!me || me.off || u.port !== '1400') {
            throw new Error('Unable to connect');
        }

        if (u.pathname === '/xml/device_description.xml') {
            return new Response(`<root><device><modelName>${me.model}</modelName></device></root>`);
        }

        const action = /#(\w+)"/.exec(new Headers(init?.headers).get('soapaction') ?? '')![1]!;
        const args   = Object.fromEntries(
            [...String(init?.body).matchAll(/<(\w+)>([^<]*)<\/\1>/g)].map((m) => [m[1]!, unescape(m[2]!)]),
        );

        return this.act(me, action, args);
    };

    /** The list of groups. */
    private topology(): string {
        const all = [...this.speakers.entries()];
        const groups = all
            .filter(([, s]) => s.leader === s.uid)
            .map(([, lead]) => {
                const members = all
                    .filter(([, s]) => s.leader === lead.uid)
                    .map(
                        ([ip, s]) =>
                            `<ZoneGroupMember UUID="${s.uid}" Location="http://${ip}:1400/xml/device_description.xml" ` +
                            `ZoneName="${escape(s.name)}"${s.invisible ? ' Invisible="1"' : ''} />`,
                    );

                return `<ZoneGroup Coordinator="${lead.uid}" ID="${lead.uid}:1">${members.join('')}</ZoneGroup>`;
            });

        return `<ZoneGroupState><ZoneGroups>${groups.join('')}</ZoneGroups></ZoneGroupState>`;
    }

    /** One action. */
    private async act(me: Fake, action: string, a: Record<string, string>): Promise<Response> {
        const ok = (values: Record<string, string> = {}) =>
            new Response(
                `<s:Envelope><s:Body><u:${action}Response>` +
                Object.entries(values).map(([k, v]) => `<${k}>${escape(v)}</${k}>`).join('') +
                `</u:${action}Response></s:Body></s:Envelope>`,
            );
        const error = (code: number) =>
            new Response(`<s:Envelope><UPnPError><errorCode>${code}</errorCode></UPnPError></s:Envelope>`, {
                status: 500,
            });

        if (!action.startsWith('Get')) {
            const what = a.CurrentURI ?? a.DesiredVolume ?? a.DesiredMute ?? a.Target;

            this.log.push([me.name, action, what].filter(Boolean).join(' '));
        }

        if (action === this.ignore) {
            return ok();
        }

        switch (action) {
            case 'GetZoneGroupState':
                return ok({ ZoneGroupState: this.topology() });
            case 'GetTransportInfo':
                return ok({ CurrentTransportState: me.state });
            case 'GetMediaInfo':
                return ok({ CurrentURI: me.uri, CurrentURIMetaData: me.meta });
            case 'GetPositionInfo':
                return ok({ Track: me.track, RelTime: me.time });
            case 'GetVolume':
                return ok({ CurrentVolume: String(me.volume) });
            case 'GetMute':
                return ok({ CurrentMute: me.muted ? '1' : '0' });
            case 'SetVolume':
                me.volume = Number(a.DesiredVolume);
                this.onVolume();

                return ok();
            case 'SetMute':
                me.muted = a.DesiredMute === '1';

                return ok();
            case 'SetAVTransportURI': {
                const link = a.CurrentURI!.startsWith('http');

                // As the real ones do: the type must be named.
                if (link && !a.CurrentURIMetaData!.includes('protocolInfo="http-get:*:audio/')) {
                    return error(714);
                }

                if (this.refuse && a.CurrentURI!.startsWith(this.refuse)) {
                    return error(701);
                }

                me.uri    = a.CurrentURI!;
                me.meta   = a.CurrentURIMetaData!;
                me.leader = me.uri.startsWith('x-rincon:') ? me.uri.slice('x-rincon:'.length) : me.uid;

                return ok();
            }
            case 'Play':
                me.state = 'PLAYING';
                await this.onPlay(me.uri);

                return ok();
            case 'Stop':
            case 'Pause':
                me.state = action === 'Stop' ? 'STOPPED' : 'PAUSED_PLAYBACK';

                return ok();
            case 'BecomeCoordinatorOfStandaloneGroup': {
                // A leader hands its group, and what's playing, on to another.
                const followers = [...this.speakers.values()].filter((s) => s !== me && s.leader === me.uid);
                const heir      = followers[0];

                followers.forEach((s) => (s.leader = heir!.uid));

                if (heir) {
                    Object.assign(heir, { uri: me.uri, state: me.state });
                }

                if (me.leader !== me.uid) {
                    me.state = 'STOPPED';
                }

                me.leader = me.uid;

                return ok();
            }
            case 'Seek':
                return ok();
            default:
                return error(401);
        }
    }
}

const OFFICE  = '10.0.0.41';
const SITTING = '10.0.0.42';
const URL_    = 'http://10.0.0.10:8095';

/** An hour's book, as far as playing it on speakers goes. */
const SET = {
    source:      'plain' as const,
    client:      'TEST',
    durationSec: 3600,
    formats:     [{ key: '140', kind: 'audio', codecs: 'mp4a.40.2', bitrate: 1 } as StreamFormat],
};
const BOOK = 'ytIsgnUPSGo';

let home: Household;
let service: SpeakerService;
let store: AccountStore;
let links: SpeakerLinks;
let sessions: SpeakerSessions;
let app: ReturnType<typeof createApp>;
let discovered: string[];
let history: HistoryStore;
let library: LibraryStore;
/** What SponsorBlock says of every video, and videos that YouTube won't play. */
let segments: RawSegment[];
let broken: Set<string>;
/** Videos that YouTube has been asked anew for. */
let afresh: string[];
/** Whether that's because YouTube can't be reached. */
let offline: boolean;

beforeEach(() => {
    home       = new Household();
    links      = new SpeakerLinks();
    discovered = [];
    segments   = [];
    broken     = new Set();
    afresh     = [];
    offline    = false;
    home.add(OFFICE, 'RINCON_A', "Someone's Office");
    home.add(SITTING, 'RINCON_B', 'Sitting & Dining', { model: 'SYMFONISK Bookshelf' });

    const db    = openDatabase(':memory:');
    const sonos = new Sonos(home.request);
    const stub  = { status: () => ({}) } as never;

    sonos.discover = async () => discovered;
    store          = new AccountStore(db);
    service        = new SpeakerService({
        db,
        links,
        drivers:   { sonos },
        addresses: () => ['http://172.17.0.1:8095', URL_],
        waits:     { fetch: 250, play: 0 },
    });
    history = new HistoryStore(db);
    library = new LibraryStore(db);

    const content = {
        checkAllowed: async (id: string, filter: string) => {
            if (filter !== 'off' && id === 'notforkids_') {
                throw new StreamError('not in YouTube Kids', 403, true, 'videoNotInKids');
            }
        },
    };
    const playerInfo = async (id: string) => ({ info: { basic_info: { title: id === BOOK ? 'A book' : id } } });

    sessions = new SpeakerSessions({
        speakers: service,
        links,
        listening: new Listening({
            store,
            streams: {
                streamSet: async (videoId: string) => {
                    if (broken.has(videoId)) {
                        throw new StreamError('not available', offline ? 502 : 404, !offline);
                    }

                    return { ...SET, videoId };
                },
                playerInfo,
                tryAfresh: (id: string) => void afresh.push(id),
            } as never,
            content,
            community: { segments: async () => segments },
            history,
            library,
        }),
        waits: { poll: 0, group: 500, fade: 0 },
    });
    app = createApp({
        service: { playerInfo } as never,
        minters: stub,
        store,
        setup:     { code: null },
        content:   content as never,
        images:    stub,
        community: stub,
        subs:      stub,
        history,
        library,
        speakers: service,
        sessions,
        links,
    });
    home.onPlay = async (url) => {
        await app.request(url);
    };
});

/** An admin and two children. */
async function family(): Promise<{ admin: User; anna: User; ben: User }> {
    const make = (username: string, role: User['role']) =>
        store.createUser({ username, password: 'correct horse', role });

    return { admin: await make('admin', 'admin'), anna: await make('anna', 'child'), ben: await make('ben', 'child') };
}

describe('finding speakers', () => {
    test('one address lists the whole household, with names and models', async () => {
        expect(await service.find(OFFICE)).toBe(2);
        expect(service.list().map((s) => [s.name, s.model, s.address, s.users])).toEqual([
            ['Sitting & Dining', 'SYMFONISK Bookshelf', SITTING, []],
            ["Someone's Office", 'Sonos Play:1', OFFICE, []],
        ]);
    });

    test('a stereo pair is one room', async () => {
        home.add('10.0.0.43', 'RINCON_C', 'Sitting & Dining', { invisible: true, leader: 'RINCON_B' });
        expect(await service.find(OFFICE)).toBe(2);
    });

    test('searches the network, and asks the speakers it knows', async () => {
        expect(await service.find()).toBe(0);
        discovered = [SITTING];
        expect(await service.find()).toBe(2);
        discovered = [];
        home.speakers.get(OFFICE)!.name = 'Study';
        expect(await service.find()).toBe(2);
        expect(service.list().map((s) => s.name)).toContain('Study');
    });

    test('says so when nothing answers, and only ever asks the local network', async () => {
        await expect(service.find('10.0.0.99')).rejects.toMatchObject({ code: 'speakerUnreachable' });

        for (const bad of ['8.8.8.8', '127.0.0.1', 'speaker.example', '10.0.0.41:80', '']) {
            await expect(service.find(bad)).rejects.toMatchObject({ code: 'speakerAddress' });
        }
    });
});

describe('who may use which speaker', () => {
    test('admins all, others only those given to them', async () => {
        const { admin, anna, ben } = await family();

        await service.find(OFFICE);

        const [sitting, office] = service.list().map((s) => s.id) as [number, number];

        expect(service.forUser(admin)).toHaveLength(2);
        expect(service.forUser(anna)).toEqual([]);
        service.update(office, { users: [anna.id] });
        expect(service.forUser(anna).map((s) => s.id)).toEqual([office]);
        expect(service.forUser(ben)).toEqual([]);
        expect(service.require(anna, [office])).toHaveLength(1);
        expect(() => service.require(ben, [office])).toThrow('no such speaker');
        // A group isn't a way to someone else's speaker.
        expect(() => service.require(anna, [office, sitting])).toThrow('no such speaker');
    });

    test('is kept when a speaker is renamed or moves to another address', async () => {
        const { anna } = await family();

        await service.find(OFFICE);

        const office = service.list().find((s) => s.address === OFFICE)!;

        service.update(office.id, { users: [anna.id], label: ' Anna ' });

        const fake = home.speakers.get(OFFICE)!;

        home.speakers.delete(OFFICE);
        fake.name = 'Renamed';
        home.speakers.set('10.0.0.77', fake);
        await service.find(SITTING);
        expect(service.list().find((s) => s.id === office.id)).toMatchObject({
            name:    'Anna',
            ownName: 'Renamed',
            address: '10.0.0.77',
            users:   [anna.id],
        });
    });

    test('ends with the account or the speaker', async () => {
        const { anna, ben } = await family();

        await service.find(OFFICE);

        const id = service.list()[0]!.id;

        service.update(id, { users: [anna.id, ben.id] });
        store.deleteUser(ben.id);
        expect(service.list()[0]!.users).toEqual([anna.id]);
        service.remove(id);
        await service.find(OFFICE);
        expect(service.forUser(anna)).toEqual([]);
        expect(() => service.update(service.list()[0]!.id, { users: [999] })).toThrow('no such user');
    });
});

describe('trying a speaker out', () => {
    let office: number;

    beforeEach(async () => {
        await service.find(OFFICE);
        office = service.list().find((s) => s.address === OFFICE)!.id;
        service.setUrl(`${URL_}/`);
        home.log.length = 0;
    });

    test('plays the sound at a modest volume, then puts back what was there', async () => {
        const fake = home.speakers.get(OFFICE)!;

        Object.assign(fake, { state: 'PAUSED_PLAYBACK', muted: true, volume: 80, track: '3', time: '1:02:03' });
        expect(await service.test(office)).toBe('played');
        expect(home.log).toContain("Someone's Office SetVolume 25");
        expect(home.log.some((l) => l.includes(`SetAVTransportURI ${URL_}/speaker/`))).toBe(true);
        expect(fake).toMatchObject({ volume: 80, muted: true, uri: 'x-rincon-queue:RINCON_A#0' });
        expect(home.log.slice(-2)).toEqual(["Someone's Office Seek 3", "Someone's Office Seek 01:02:03"]);
    });

    test('says which way it failed', async () => {
        home.onPlay = async () => {};
        expect(await service.test(office)).toBe('notFetched');
        home.refuse = 'http';
        expect(await service.test(office)).toBe('notFetched');
        home.speakers.get(OFFICE)!.off = true;
        expect(await service.test(office)).toBe('unreachable');
        home.speakers.get(SITTING)!.off = true;
        expect(await service.test(office)).toBe('unreachable');
        expect(home.speakers.get(OFFICE)!.volume).toBe(40);
    });

    test('leaves a speaker in use alone', async () => {
        home.speakers.get(OFFICE)!.state = 'PLAYING';
        await expect(service.test(office)).rejects.toMatchObject({ code: 'speakerBusy' });
        home.speakers.get(OFFICE)!.state = 'STOPPED';
        home.speakers.get(SITTING)!.leader = 'RINCON_A';
        await expect(service.test(office)).rejects.toMatchObject({ code: 'speakerLeads' });
        expect(home.log).toEqual([]);
    });

    test('takes a speaker out of its group, and puts it back', async () => {
        Object.assign(home.speakers.get(OFFICE)!, { uri: 'x-rincon:RINCON_B', leader: 'RINCON_B' });
        expect(await service.test(office)).toBe('played');
        expect(home.speakers.get(OFFICE)!.leader).toBe('RINCON_B');
    });

    test('leaves a speaker on its own queue when its source can\'t be given back', async () => {
        home.speakers.get(OFFICE)!.uri = 'x-other-app:session';
        home.refuse = 'x-other-app:';
        expect(await service.test(office)).toBe('played');
        expect(home.speakers.get(OFFICE)!).toMatchObject({ uri: 'x-rincon-queue:RINCON_A#0', volume: 40 });
    });

    test('follows a speaker that has moved, and never plays on the one now at its old address', async () => {
        const a = home.speakers.get(OFFICE)!;
        const b = home.speakers.get(SITTING)!;

        home.speakers.set(OFFICE, b);
        home.speakers.set(SITTING, a);
        expect(await service.test(office)).toBe('played');
        expect(home.log.every((l) => l.startsWith("Someone's Office"))).toBe(true);
    });
});

describe('the address speakers reach μTube at', () => {
    test('must be one that another device can use', async () => {
        expect(service.setUrl('https://tube.example.com/')).toBe('https://tube.example.com');

        for (const bad of ['http://localhost:8095', 'http://127.0.0.1:8095', 'http://[::1]:8095', 'tube', 'ftp://a', 'http://a/b']) {
            expect(() => service.setUrl(bad)).toThrow('give an address');
        }

        expect(service.url).toBe('https://tube.example.com');
        expect(service.setUrl('')).toBe('');
        await service.find(OFFICE);
        await expect(service.test(service.list()[0]!.id)).rejects.toMatchObject({ code: 'speakerNoUrl' });
    });
});

describe('the routes', () => {
    test('the section is for admins, and an account sees only its own speakers', async () => {
        const { admin, anna } = await family();
        const as = (user: User) => ({
            authorization: `Bearer ${store.createSession(user.id, 'device', 'test').token}`,
        });
        const call = async (user: User, method: string, path: string, body?: unknown) => {
            const res = await app.request(`/api/v1${path}`, {
                method,
                headers: { ...as(user), ...(body ? { 'content-type': 'application/json' } : {}) },
                body:    body ? JSON.stringify(body) : undefined,
            });
            const text = await res.text();

            return { status: res.status, json: text ? JSON.parse(text) : null };
        };

        expect((await call(anna, 'POST', '/admin/speakers/find', {})).status).toBe(403);
        expect((await call(anna, 'GET', '/admin/speakers')).status).toBe(403);

        const found = await call(admin, 'POST', '/admin/speakers/find', { address: OFFICE });

        expect(found.json).toMatchObject({ found: 2, url: '', suggestions: [URL_] });

        const id = found.json.speakers[0].id;

        expect((await call(admin, 'PATCH', `/admin/speakers/${id}`, { users: ['1'] })).status).toBe(400);
        expect((await call(admin, 'PATCH', `/admin/speakers/${id}`, { users: [anna.id] })).status).toBe(200);
        expect((await call(anna, 'GET', '/speakers')).json).toEqual({
            speakers: [{ id, make: 'sonos', name: 'Sitting & Dining', model: 'SYMFONISK Bookshelf' }],
            groups:   [],
            sessions: [],
        });
        expect((await app.request('/api/v1/speakers')).status).toBe(401);
        expect((await call(admin, 'PATCH', '/admin/speakers', { url: URL_ })).json.url).toBe(URL_);
        expect((await call(admin, 'POST', `/admin/speakers/${id}/test`)).json).toEqual({ result: 'played' });
        expect((await call(anna, 'GET', '/admin/speakers/grouped')).status).toBe(403);
        expect((await call(anna, 'POST', `/admin/speakers/${id}/ungroup`)).status).toBe(403);
        home.speakers.get(SITTING)!.leader = 'RINCON_A';
        expect((await call(admin, 'GET', '/admin/speakers/grouped')).json).toContainEqual({
            id,
            with:  ["Someone's Office"],
            quiet: [],
        });
        expect((await call(admin, 'POST', `/admin/speakers/${id}/ungroup`)).status).toBe(204);
        expect((await call(admin, 'GET', '/admin/speakers/grouped')).json).toEqual([]);
        expect((await call(admin, 'DELETE', `/admin/speakers/${id}`)).status).toBe(204);
        expect((await call(admin, 'DELETE', '/admin/speakers/nonsense')).status).toBe(404);
    });

    test('a link works without signing in, by its name only, until it runs out', async () => {
        const link = links.make({ kind: 'test' });
        const res  = await app.request(link.path);

        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('audio/wav');
        expect((await res.arrayBuffer()).byteLength).toBe(testSound().length);

        const part = await app.request(link.path, { headers: { range: 'bytes=0-3' } });

        expect([part.status, await part.text()]).toEqual([206, 'RIFF']);
        expect((await app.request('/speaker/guess.wav')).status).toBe(404);

        try {
            setSystemTime(Date.now() + 47 * 3600_000);
            expect((await app.request(link.path)).status).toBe(200); // and its time starts again
            setSystemTime(Date.now() + 47 * 3600_000);
            expect((await app.request(link.path)).status).toBe(200);
            setSystemTime(Date.now() + 49 * 3600_000);
            expect((await app.request(link.path)).status).toBe(404);
        } finally {
            setSystemTime();
        }
    });
});

describe('playing on speakers', () => {
    let admin: User;
    let anna: User;
    let sitting: number;
    let office: number;
    const at = (address: string) => home.speakers.get(address)!;
    /** Where the link that a speaker plays starts (seconds). */
    const linkStart = (address: string) => {
        const sound = links.use(at(address).uri.split('/speaker/')[1] ?? '')?.sound;

        return sound?.kind === 'video' ? sound.startMs / 1000 : null;
    };
    const play = (user: User, speakers: number[], position = 0) =>
        sessions.play(user, { videoId: BOOK, position, speakers });
    const only = (user: User) => sessions.forUser(user.id)[0]!;

    beforeEach(async () => {
        ({ admin, anna } = await family());
        await service.find(OFFICE);
        [sitting, office] = service.list().map((s) => s.id) as [number, number];
        service.setUrl(URL_);
        home.onPlay = async () => {};
        at(OFFICE).volume  = 20;
        at(SITTING).volume = 30;
    });

    test('starts from a moment, follows the speaker, pauses, and carries on from a new link', async () => {
        const s = await play(admin, [office], 600);

        expect(s).toMatchObject({ state: 'starting', position: 600, duration: 3600, speakers: [{ volume: 20 }] });
        expect(at(OFFICE).uri).toStartWith(`${URL_}/speaker/`);
        expect(linkStart(OFFICE)).toBe(600);
        at(OFFICE).time = '0:01:30';
        await sessions.poll();
        expect(only(admin)).toMatchObject({ state: 'playing', position: 690 });

        const first = at(OFFICE).uri;

        await sessions.change(admin, s.id, { playing: false });
        expect(only(admin)).toMatchObject({ state: 'paused', position: 690 });
        expect(at(OFFICE).state).toBe('PAUSED_PLAYBACK');
        await sessions.change(admin, s.id, { playing: true });
        expect(at(OFFICE).uri).not.toBe(first);
        expect(linkStart(OFFICE)).toBe(690);
        expect((await app.request(first)).status).toBe(404); // the old link has ended
        expect(home.log.some((l) => l.includes('Seek'))).toBe(false);
    });

    test('jumps by a new link; a paused one waits until it plays again', async () => {
        const s = await play(admin, [office]);

        await sessions.change(admin, s.id, { position: 1800 });
        expect(linkStart(OFFICE)).toBe(1800);
        at(OFFICE).time = '0:00:00';
        await sessions.change(admin, s.id, { playing: false });
        await sessions.change(admin, s.id, { position: 99_999 });
        expect(linkStart(OFFICE)).toBe(1800);
        expect(only(admin).position).toBe(3599);
        await sessions.change(admin, s.id, { playing: true, position: 5 });
        expect(linkStart(OFFICE)).toBe(5);
    });

    test('several speakers play as one group, formed before anything plays', async () => {
        home.add('10.0.0.50', 'RINCON_D', 'Attic', { leader: 'RINCON_B' }); // someone else's grouping
        await play(admin, [office, sitting]);
        expect(at(SITTING).leader).toBe('RINCON_A');
        expect(at('10.0.0.50').leader).toBe('RINCON_D');
        expect(home.log.findIndex((l) => l.includes('x-rincon:RINCON_A'))).toBeLessThan(
            home.log.findIndex((l) => l.includes('/speaker/')),
        );
        expect(only(admin).speakers.map((x) => x.name)).toEqual(["Someone's Office", 'Sitting & Dining']);

        // Again on the same ones: the group is left as it is.
        home.log.length = 0;
        await sessions.change(admin, only(admin).id, { position: 60 });
        expect(home.log.some((l) => /x-rincon:|Standalone/.test(l))).toBe(false);
    });

    test('a speaker joining leaves those already grouped alone', async () => {
        home.add('10.0.0.50', 'RINCON_D', 'Attic');
        await service.find(OFFICE);

        const attic = service.list().find((x) => x.name === 'Attic')!.id;
        const s     = await play(admin, [office, sitting]);

        home.log.length = 0;
        await sessions.change(admin, s.id, { speakers: [office, sitting, attic] });
        expect(home.log.filter((l) => /x-rincon:|Standalone/.test(l))).toEqual([
            'Attic SetAVTransportURI x-rincon:RINCON_A',
        ]);
    });

    test('speakers can join and leave while it plays, the leader too', async () => {
        const s = await play(admin, [office], 100);

        at(OFFICE).time = '0:00:20';
        await sessions.poll();
        await sessions.change(admin, s.id, { speakers: [office, sitting] });
        expect([at(SITTING).leader, linkStart(OFFICE)]).toEqual(['RINCON_A', 120]);
        at(OFFICE).time = '0:00:10';
        await sessions.poll();
        await sessions.change(admin, s.id, { speakers: [sitting] });
        expect([at(SITTING).leader, linkStart(SITTING)]).toEqual(['RINCON_B', 130]);
        expect(at(OFFICE)).toMatchObject({ leader: 'RINCON_A', state: 'STOPPED', uri: 'x-rincon-queue:RINCON_A#0' });
    });

    test('changes the volume of one, or of all by the same amount', async () => {
        const s = await play(admin, [office, sitting]);

        await sessions.change(admin, s.id, { volume: { level: 35 } }); // from an average of 25
        expect([at(OFFICE).volume, at(SITTING).volume]).toEqual([30, 40]);
        await sessions.change(admin, s.id, { volume: { level: 5, speaker: sitting } });
        expect([at(OFFICE).volume, at(SITTING).volume]).toEqual([30, 5]);
        at(SITTING).volume = 12; // by its own buttons
        await sessions.poll();
        expect(only(admin).speakers.map((x) => x.volume)).toEqual([30, 12]);
    });

    test('the newest to press play takes over, and the other is told who did', async () => {
        service.update(office, { users: [anna.id] });

        const hers = await play(anna, [office]);

        await play(admin, [office]);
        expect(only(anna)).toMatchObject({
            state:  'ended',
            notice: { reason: 'taken', by: 'admin', speakers: ["Someone's Office"] },
        });
        await expect(sessions.change(anna, hers.id, { playing: true })).rejects.toMatchObject({
            code: 'noSpeakerSession',
        });
        expect(sessions.usedBy()).toEqual(new Map([[office, 'admin']]));
        await sessions.stop(anna, hers.id, false); // seen
        expect(sessions.forUser(anna.id)).toEqual([]);
        expect(at(OFFICE).state).toBe('PLAYING');
    });

    test('losing one speaker of two, it carries on with the other', async () => {
        service.update(office, { users: [anna.id] });
        await play(admin, [office, sitting], 200);
        await play(anna, [office]);
        expect(only(admin)).toMatchObject({ state: 'starting', notice: { reason: 'taken', by: 'anna' } });
        expect(linkStart(SITTING)).toBe(200);
        expect([at(OFFICE).leader, at(SITTING).leader]).toEqual(['RINCON_A', 'RINCON_B']);
        expect(linkStart(OFFICE)).toBe(0);
    });

    test('an admin sees groups made elsewhere, and takes a speaker out of one', async () => {
        home.add('10.0.0.43', 'RINCON_C', 'Kitchen', { leader: 'RINCON_A' }); // which μTube doesn't know
        at(SITTING).leader = 'RINCON_A';
        expect((await sessions.grouped()).find((g) => g.id === office)).toEqual({
            id:    office,
            with:  ['Sitting & Dining', 'Kitchen'],
            quiet: [],
        });
        at(OFFICE).state = 'PLAYING';
        expect((await sessions.grouped()).map((g) => g.quiet)).toEqual([["Someone's Office"], ['Sitting & Dining']]);

        await sessions.ungroup(admin, office); // the one that leads
        expect([at(OFFICE).leader, at(SITTING).leader]).toEqual(['RINCON_A', 'RINCON_B']);
        expect(home.speakers.get('10.0.0.43')!.leader).toBe('RINCON_B');
        expect(at(SITTING).state).toBe('PLAYING');

        await sessions.ungroup(admin, sitting);
        expect(await sessions.grouped()).toEqual([]);

        home.log.length = 0;
        await sessions.ungroup(admin, sitting); // already alone
        expect(home.log).toEqual([]);
        await expect(sessions.ungroup(admin, 999)).rejects.toMatchObject({ code: 'noSpeaker' });
    });

    test('ungrouped by an admin, a session carries on with the rest, and says who did it', async () => {
        [office, sitting].forEach((id) => service.update(id, { users: [anna.id] }));
        await play(anna, [office, sitting], 200);
        expect((await sessions.grouped()).find((g) => g.id === office)!.quiet).toEqual(["Someone's Office"]);
        await sessions.ungroup(admin, office);
        expect(only(anna)).toMatchObject({
            state:    'starting',
            speakers: [{ id: sitting }],
            notice:   { reason: 'ungrouped', by: 'admin', speakers: ["Someone's Office"] },
        });
        expect(linkStart(SITTING)).toBe(200);
        expect([at(OFFICE).leader, at(OFFICE).state]).toEqual(['RINCON_A', 'STOPPED']);
        expect(await sessions.grouped()).toEqual([]);
    });

    test('a session on one speaker keeps it when others that joined it elsewhere are ungrouped', async () => {
        await play(admin, [office]);

        const link = at(OFFICE).uri;

        Object.assign(at(SITTING), { leader: 'RINCON_A', state: 'PLAYING' });
        expect((await sessions.grouped()).map((g) => g.quiet)).toEqual([['Sitting & Dining'], ['Sitting & Dining']]);
        await sessions.ungroup(admin, office);
        expect(at(OFFICE)).toMatchObject({ uri: link, state: 'PLAYING', leader: 'RINCON_A' });
        expect(at(SITTING)).toMatchObject({ leader: 'RINCON_B', state: 'STOPPED' });
        expect(only(admin).state).toBe('starting');
    });

    test('says so when a speaker stays in its group', async () => {
        at(SITTING).leader = 'RINCON_A';

        home.ignore = 'BecomeCoordinatorOfStandaloneGroup';
        await expect(sessions.ungroup(admin, sitting)).rejects.toMatchObject({ code: 'speakerRefused' });
        at(SITTING).off = at(OFFICE).off = true;
        await expect(sessions.ungroup(admin, sitting)).rejects.toMatchObject({ code: 'speakerUnreachable' });
        expect(await sessions.grouped()).toEqual([]);
    });

    test('nobody loses a speaker to a session that cannot start', async () => {
        await play(admin, [office]);
        service.update(office, { users: [anna.id] });
        service.update(sitting, { users: [anna.id] });
        at(SITTING).off = true;
        await expect(play(anna, [office, sitting])).rejects.toMatchObject({ code: 'speakerUnreachable' });
        expect(only(admin).state).toBe('starting');
        expect(sessions.forUser(anna.id)).toEqual([]);
    });

    test('an account needs every speaker, still has to have it later, and sees only its own sessions', async () => {
        service.update(office, { users: [anna.id] });
        await expect(play(anna, [office, sitting])).rejects.toMatchObject({ code: 'noSpeaker' });
        await expect(play(anna, [])).rejects.toMatchObject({ code: 'speakerChoose' });

        const s = await play(anna, [office]);

        await expect(sessions.change(anna, s.id, { speakers: [sitting] })).rejects.toMatchObject({ code: 'noSpeaker' });
        await expect(sessions.change(admin, s.id, { playing: false })).rejects.toMatchObject({
            code: 'noSpeakerSession',
        });
        service.update(office, { users: [] });
        await expect(sessions.change(anna, s.id, { playing: false })).rejects.toMatchObject({ code: 'noSpeaker' });
        await sessions.poll();
        expect(only(anna)).toMatchObject({ state: 'ended', notice: { reason: 'revoked' } });
        expect(at(OFFICE).state).toBe('STOPPED');
    });

    test('follows the speaker\'s own buttons', async () => {
        await play(admin, [office], 100);
        at(OFFICE).time = '0:00:50';
        await sessions.poll();
        at(OFFICE).state = 'PAUSED_PLAYBACK';
        await sessions.poll();
        expect(only(admin)).toMatchObject({ state: 'paused', position: 150 });

        // It carries on by itself...
        const link = at(OFFICE).uri;

        Object.assign(at(OFFICE), { state: 'PLAYING', time: '0:00:52' });
        await sessions.poll();
        expect(only(admin)).toMatchObject({ state: 'playing', position: 152 });
        expect(at(OFFICE).uri).toBe(link);
        at(OFFICE).state = 'PAUSED_PLAYBACK';
        at(OFFICE).time  = '0:00:50';
        await sessions.poll();
        // ...unless it begins the link again: then it's given one that starts where it was.
        Object.assign(at(OFFICE), { state: 'PLAYING', time: '0:00:01' });
        await sessions.poll();
        expect(linkStart(OFFICE)).toBe(150);
    });

    test('starts a speaker again that fails to carry on after a pause', async () => {
        await play(admin, [office], 100);
        at(OFFICE).time = '0:00:50';
        await sessions.poll();
        at(OFFICE).state = 'PAUSED_PLAYBACK';
        await sessions.poll();
        // Stopped with nothing asked for: left alone.
        Object.assign(at(OFFICE), { state: 'STOPPED', time: '0:00:00' });
        await sessions.poll();
        expect(only(admin)).toMatchObject({ state: 'paused', position: 150 });
        linkStart(OFFICE); // someone presses play: it asks for the link, and gives up
        await sessions.poll();
        expect(only(admin).state).toBe('starting');
        expect([at(OFFICE).state, linkStart(OFFICE)]).toEqual(['PLAYING', 150]);
    });

    test('gives way to another app, and says when a speaker stops or is lost', async () => {
        const s = await play(admin, [office], 100);

        at(OFFICE).time = '0:00:05';
        await sessions.poll();
        at(OFFICE).state = 'STOPPED';
        at(OFFICE).time = '0:00:00';
        await sessions.poll();
        expect(only(admin)).toMatchObject({ state: 'paused', position: 105, notice: { reason: 'halted' } });
        await sessions.change(admin, s.id, { playing: true });
        expect([linkStart(OFFICE), only(admin).notice]).toEqual([105, undefined]);
        at(OFFICE).uri = 'x-other-app:session';
        await sessions.poll();
        expect(only(admin)).toMatchObject({ state: 'ended', notice: { reason: 'elsewhere' } });
        expect(at(OFFICE).uri).toBe('x-other-app:session');

        await play(admin, [office]);
        at(OFFICE).off = true;

        for (let i = 0; i < 8; i++) {
            await sessions.poll();
        }

        expect(sessions.forUser(admin.id).at(-1)).toMatchObject({ state: 'ended', notice: { reason: 'lost' } });
    });

    test('at the end, the speaker goes back to its own queue and the session is over', async () => {
        await play(admin, [office], 3500);
        at(OFFICE).time = '0:01:37';
        await sessions.poll();
        Object.assign(at(OFFICE), { state: 'STOPPED', time: '0:00:00' });
        await sessions.poll();
        expect(sessions.forUser(admin.id)).toEqual([]);
        expect(at(OFFICE).uri).toBe('x-rincon-queue:RINCON_A#0');
    });

    test('stops, saying where, and ungroups only when asked', async () => {
        let s = await play(admin, [office, sitting], 40);

        at(OFFICE).time = '0:00:02';
        expect(await sessions.stop(admin, s.id, false)).toBe(42);
        expect(at(OFFICE)).toMatchObject({ state: 'STOPPED', uri: 'x-rincon-queue:RINCON_A#0' });
        expect(at(SITTING).leader).toBe('RINCON_A');
        s = await play(admin, [office, sitting]);
        await sessions.stop(admin, s.id, true);
        expect(at(SITTING).leader).toBe('RINCON_B');
    });

    test('through the API: children keep to their filter, and to groups they may use whole', async () => {
        const token = (user: User) => store.createSession(user.id, 'device', 'test').token;
        const call = async (user: User, method: string, path: string, body?: unknown) => {
            const res = await app.request(`/api/v1${path}`, {
                method,
                headers: {
                    authorization: `Bearer ${token(user)}`,
                    ...(body ? { 'content-type': 'application/json' } : {}),
                },
                body: body ? JSON.stringify(body) : undefined,
            });
            const text = await res.text();

            return { status: res.status, json: text ? JSON.parse(text) : null };
        };

        service.update(office, { users: [anna.id] });
        expect((await call(admin, 'POST', '/admin/speaker-groups', { name: '', speakers: [office] })).status).toBe(400);
        expect((await call(anna, 'POST', '/admin/speaker-groups', { name: 'x', speakers: [office] })).status).toBe(403);
        await call(admin, 'POST', '/admin/speaker-groups', { name: 'Down', speakers: [office, sitting] });
        expect((await call(admin, 'GET', '/speakers')).json.groups).toMatchObject([{ name: 'Down' }]);
        expect((await call(anna, 'GET', '/speakers')).json.groups).toEqual([]);

        const start = (videoId: string) =>
            call(anna, 'POST', '/speakers/sessions', { videoId, speakers: [office], position: 7 });

        expect((await start('notforkids_')).json.code).toBe('videoNotInKids');
        expect(home.log).toEqual([]);

        const s = await start(BOOK);

        expect(s).toMatchObject({ status: 201, json: { title: 'A book', position: 7 } });

        const path = `/speakers/sessions/${s.json.id}`;

        expect((await call(anna, 'PATCH', path, { volume: 'loud' })).status).toBe(400);
        expect((await call(anna, 'PATCH', path, { volume: 15 })).json.speakers[0].volume).toBe(15);
        expect((await call(admin, 'PATCH', path, { volume: 90 })).status).toBe(404);
        expect((await call(admin, 'GET', '/speakers')).json.speakers.map((x: any) => x.usedBy)).toEqual([
            undefined,
            'anna',
        ]);
        at(OFFICE).time = '0:00:03';
        expect((await call(anna, 'DELETE', path)).json).toEqual({ position: 10 });
    });
});

describe('one video after another on speakers', () => {
    const [ONE, TWO, THREE] = ['video000001', 'video000002', 'video000003'] as const;
    const items             = [ONE, TWO, THREE].map((id) => ({ id, title: `Title ${id.at(-1)}` }));
    let user: User;
    let speaker: number;
    const fake = () => home.speakers.get(OFFICE)!;
    const now  = () => sessions.forUser(user.id)[0]!;
    const set  = (settings: Record<string, unknown>) => store.updateOwnSettings(user.id, settings);
    /** What's in the link that the speaker plays. */
    const sound = () => {
        const s = links.use(fake().uri.split('/speaker/')[1] ?? '')?.sound;

        return s?.kind === 'video' ? s : null;
    };
    const play = (over: Partial<PlayRequest> = {}) =>
        sessions.play(user, { videoId: ONE, speakers: [speaker], list: { items }, ...over });
    /** The speaker plays its link to a moment. */
    const reach = async (time: string) => {
        Object.assign(fake(), { time, state: 'PLAYING' });
        await sessions.poll();
    };
    /** The speaker plays its link to the end. */
    const playOut = async (time = '0:59:59') => {
        await reach(time);
        Object.assign(fake(), { state: 'STOPPED', time: '0:00:00' });
        await sessions.poll();
    };

    beforeEach(async () => {
        ({ admin: user } = await family());
        await service.find(OFFICE);
        speaker = service.list().find((x) => x.address === OFFICE)!.id;
        service.setUrl(URL_);
        home.onPlay   = async () => {};
        fake().volume = 20;
    });
    afterEach(() => {
        setSystemTime();
    });

    test('goes through the list, passing over what can\'t be played, and stops at its end', async () => {
        broken.add(TWO);
        expect(await play()).toMatchObject({ index: 1, count: 3, next: 'Title 2', previous: false });
        await playOut();
        expect(now()).toMatchObject({ videoId: THREE, index: 3, state: 'starting', position: 0, previous: true });
        expect(now().next).toBeUndefined();
        expect(sound()!.videoId).toBe(THREE);
        await playOut();
        expect(sessions.forUser(user.id)).toEqual([]);
        expect(fake().uri).toStartWith('x-rincon-queue:');
    });

    test('repeats one, or the lot', async () => {
        const list = { items, play: { id: 'PLbook', repeat: 'one' as const } };
        const s    = await play({ list });

        await playOut();
        expect(now().videoId).toBe(ONE);
        await sessions.step(user, s.id, 1); // asked for, it does go on
        expect(now().videoId).toBe(TWO);
        await sessions.change(user, s.id, { list: { items, play: { id: 'PLbook', repeat: 'all' } } });
        await sessions.step(user, s.id, 1);
        await playOut();
        expect(now()).toMatchObject({ videoId: ONE, playlist: { id: 'PLbook', repeat: 'all' } });
        await sessions.step(user, s.id, -1);
        expect(now().videoId).toBe(THREE);
    });

    test('loops a video, whatever follows it, until told not to or another is gone to', async () => {
        set({ 'playback.next': 'never' });

        const s = await play({ list: { items: [], loop: true } });

        expect(s).toMatchObject({ videoId: ONE, loop: true });
        await playOut();
        expect(now()).toMatchObject({ videoId: ONE, loop: true, position: 0 });

        // The queue changes: it still loops, and stops doing so on another video.
        await sessions.change(user, s.id, { list: { items, loop: true } });
        await playOut();
        expect(now()).toMatchObject({ videoId: ONE, loop: true });
        await sessions.step(user, s.id, 1);
        expect(now().videoId).toBe(TWO);
        expect(now().loop).toBeUndefined();

        await sessions.change(user, s.id, { loop: true });
        await playOut();
        expect(now()).toMatchObject({ videoId: TWO, loop: true, index: 2 });
        await sessions.change(user, s.id, { loop: false });
        await playOut();
        expect(sessions.forUser(user.id)).toEqual([]);
    });

    test('goes on by itself only if the account wants that', async () => {
        set({ 'playback.next': 'never' });
        await play({ list: { items, play: { id: 'PLbook' } } });
        await playOut();
        expect(sessions.forUser(user.id)).toEqual([]);
    });

    test('gives up on a list that keeps failing, and says so', async () => {
        await play();
        broken.add(TWO).add(THREE);
        await playOut();
        expect(now()).toMatchObject({ state: 'paused', notice: { reason: 'halted' } });
    });

    /** The sound breaks off, and the speaker stops. */
    const breakOff = async (opened: boolean) => {
        Object.assign(links.use(fake().uri.split('/speaker/')[1]!)!, { failed: true, opened });
        fake().state = 'STOPPED';
        await sessions.poll();
    };
    /** Some time later. */
    const later = async (secs: number) => {
        setSystemTime(Date.now() + secs * 1000);
        await sessions.poll();
    };

    test('sound that breaks off is tried again from there, less and less often', async () => {
        await play();
        await reach('0:20:00');
        await breakOff(true);

        const first = fake().uri;

        expect(now()).toMatchObject({ state: 'starting', position: 1200, notice: { reason: 'retrying' } });
        await later(3);
        expect(fake().uri).toBe(first); // not yet
        await later(3);
        expect([sound()!.startMs, afresh]).toEqual([1_200_000, [ONE]]);

        // Refused again, before anything was heard. The next try is later.
        setSystemTime(Date.now() + 4000);
        await breakOff(false);
        await later(10);
        expect(afresh.length).toBe(1);
        await later(6);
        expect(afresh.length).toBe(2);

        // It works: nothing more is said.
        links.use(fake().uri.split('/speaker/')[1]!)!.opened = true;
        await reach('0:00:10');
        expect(now()).toMatchObject({ state: 'playing', position: 1210 });
        expect(now().notice).toBeUndefined();
    });

    test('goes on without a video whose sound never comes, keeping its place', async () => {
        set({ 'privacy.resume': true });
        await play();
        await reach('0:20:00');

        for (let n = 0; n < 7; n++) {
            expect(now().videoId).toBe(ONE);
            await breakOff(false);
            await later(241);
            setSystemTime(Date.now() + 4000);
        }

        expect(now()).toMatchObject({ videoId: TWO });
        expect(now().notice).toBeUndefined();
        expect(history.resumeAt(user.id, ONE)).toBe(1200);
    });

    test('waits for the network before going on, rather than running through the list', async () => {
        await play();
        broken.add(TWO).add(THREE);
        offline = true;
        await playOut();
        expect(now()).toMatchObject({ videoId: ONE, state: 'starting', notice: { reason: 'retrying' } });
        await later(6);
        expect(now().videoId).toBe(ONE);
        broken.clear();
        await later(16);
        expect(now()).toMatchObject({ videoId: TWO, state: 'starting' });
        expect(now().notice).toBeUndefined();
    });

    test('while it waits to try again, it can be paused, and the sleep timer still counts', async () => {
        const s = await play();

        await reach('0:20:00');
        await breakOff(true);
        await sessions.change(user, s.id, { playing: false });
        await later(300);
        expect([now().state, afresh]).toEqual(['paused', []]);

        set({ 'playback.sleep': '10' });
        await sessions.change(user, s.id, { playing: true });
        await reach('0:00:01');
        setSystemTime(Date.now() + 11 * 60_000);
        await breakOff(true);
        await later(6);
        expect(now()).toMatchObject({ state: 'paused', notice: { reason: 'asleep' } });
    });

    test('keeps the place, and carries on there, only as the account\'s settings say', async () => {
        const first = await play();

        await reach('0:20:00');
        await sessions.stop(user, first.id, false);
        expect(history.resumeAt(user.id, ONE)).toBeUndefined();

        set({ 'privacy.resume': true, 'privacy.history': true });

        const second = await play({ list: { items, play: { id: 'PLbook' } } });

        await reach('0:20:00');
        await sessions.change(user, second.id, { playing: false });
        expect(history.resumeAt(user.id, ONE)).toBe(1200);
        await sessions.step(user, second.id, 1);
        setSystemTime(Date.now() + 1000);
        await reach('0:05:00');
        await sessions.stop(user, second.id, false);
        expect(history.resumeAt(user.id, TWO)).toBe(300);
        expect(history.list(user.id).items.map((x) => [x.id, x.playlist?.id])).toEqual([
            [TWO, 'PLbook'],
            [ONE, 'PLbook'],
        ]);

        expect((await play()).position).toBe(1200);
        await playOut('0:39:59');
        expect(now()).toMatchObject({ videoId: TWO, position: 300 });
        expect(history.resumeAt(user.id, ONE)).toBeUndefined(); // heard to the end
    });

    test('leaves out what SponsorBlock marks, if the account skips it', async () => {
        const part = (category: string, from: number, to: number) =>
            ({ category, actionType: 'skip', segment: [from, to] }) as RawSegment;

        segments = [part('sponsor', 0, 30), part('sponsor', 600, 660), part('sponsor', 3500, 3600)];
        set({ 'sponsorblock.enabled': false });
        await play();
        expect(sound()).toMatchObject({ startMs: 0, cuts: [] });

        set({ 'sponsorblock.enabled': true, 'sponsorblock.sponsor': 'skip' });

        const s = await play();

        expect(sound()).toMatchObject({ startMs: 30_000, cuts: [{ from: 600, to: 660 }, { from: 3500, to: 3600 }] });
        await reach('0:10:00');
        expect(now().position).toBe(690); // 30 s + 10 min, and the minute left out
        await sessions.change(user, s.id, { position: 620 });
        expect(sound()!.startMs).toBe(660_000);
        await playOut('0:47:18');
        expect(now().videoId).toBe(TWO); // it ended where the last part began
    });

    test('stops when nothing has been touched for a while, fading, and knows the way back', async () => {
        set({ 'playback.sleep': '10', 'privacy.resume': true });

        const start = Date.now();
        const s     = await play();

        await reach('0:05:00');
        await sessions.change(user, s.id, { volume: { level: 25 } }); // touched at 5:00
        await playOut();
        expect(now().videoId).toBe(TWO);
        setSystemTime(start + 9 * 60_000);
        await reach('0:03:00');
        expect(now().state).toBe('playing');
        home.log.length = 0;
        setSystemTime(start + 11 * 60_000);
        await reach('0:04:00');
        expect(now()).toMatchObject({
            state:  'paused',
            notice: { reason: 'asleep', minutes: 10, back: { title: ONE, position: 300 } },
        });

        const volumes = home.log.filter((l) => l.includes('SetVolume')).map((l) => Number(l.split(' ').at(-1)));

        expect(volumes.slice(0, -1)).toEqual([...volumes.slice(0, -1)].sort((a, b) => b - a));
        expect(volumes.at(-2)).toBe(0);
        expect(fake().volume).toBe(25); // as it was, for the next time

        await sessions.goBack(user, s.id);
        expect(now()).toMatchObject({ videoId: ONE, position: 300, state: 'starting', index: 1 });
        expect(now().notice).toBeUndefined();
    });

    test('a touch on a page, a button or the volume of the speaker keeps it awake', async () => {
        set({ 'playback.sleep': '10' });

        let time = Date.now();
        /** Nine minutes later. */
        const later = async () => {
            setSystemTime((time += 9 * 60_000));
            await reach('0:10:00');
            expect(now().state).toBe('playing');
        };

        await play();
        await later();
        sessions.touchAll(user.id);
        await later();
        fake().volume = 21;
        await sessions.poll();
        await later();
        fake().state = 'PAUSED_PLAYBACK';
        await sessions.poll();
        await later();
        setSystemTime(time + 11 * 60_000);
        await reach('0:10:30');
        expect(now()).toMatchObject({ state: 'paused', notice: { reason: 'asleep' } });

        // Played again from the speaker, the time starts again and nothing is said any more.
        await reach('0:10:31');
        expect(now().state).toBe('playing');
        expect(now().notice).toBeUndefined();
    });

    test('a touch while it fades brings the sound back', async () => {
        set({ 'playback.sleep': '10' });
        await play();
        await reach('0:01:00');

        let sets = 0;

        home.onVolume = () => {
            if (++sets === 4) {
                sessions.touchAll(user.id);
            }
        };
        setSystemTime(Date.now() + 11 * 60_000);
        await reach('0:02:00');
        expect(now().state).toBe('playing');
        expect(fake().volume).toBe(20);
    });

    test('through the API: the list, next and previous, and only a proper list', async () => {
        const { token } = store.createSession(user.id, 'device', 'test');
        const ask = (method: string, path: string, data: unknown) =>
            app.request(`/api/v1/speakers/sessions${path}`, {
                method,
                headers: { 'authorization': `Bearer ${token}`, 'content-type': 'application/json' },
                body:    JSON.stringify(data),
            });
        const list = { items, playlist: { id: 'PLbook', repeat: 'all' } };
        const res  = await ask('POST', '', { videoId: ONE, speakers: [speaker], list });

        expect(res.status).toBe(201);

        const { id, playlist } = await res.json() as SessionView;

        expect(playlist).toEqual({ id: 'PLbook', repeat: 'all' });
        expect(await (await ask('PATCH', `/${id}`, { step: 1 })).json()).toMatchObject({ videoId: TWO, index: 2 });
        expect(await (await ask('PATCH', `/${id}`, { step: -1 })).json()).toMatchObject({ videoId: ONE });
        expect((await ask('PATCH', `/${id}`, { step: 5 })).status).toBe(400);
        expect((await ask('PATCH', `/${id}`, { loop: 1 })).status).toBe(400);
        expect(await (await ask('PATCH', `/${id}`, { loop: true })).json()).toMatchObject({ loop: true });
        expect((await ask('PATCH', `/${id}`, { list: { items: [{ id: 'x' }] } })).status).toBe(400);
        expect((await ask('PATCH', `/${id}`, { list: null })).status).toBe(400);
    });
});

describe('parts left out', () => {
    test('are put in order, joined up, and only those ahead', () => {
        const parts = [{ from: 50, to: 60 }, { from: 10, to: 20 }, { from: 15, to: 25 }, { from: 30, to: 30.4 }];

        expect(cutsFrom(parts, 0, 100)).toEqual({ start: 0, cuts: [{ from: 10, to: 25 }, { from: 50, to: 60 }] });
        expect(cutsFrom(parts, 12, 100)).toEqual({ start: 25, cuts: [{ from: 50, to: 60 }] });
        expect(cutsFrom(parts, 60, 100)).toEqual({ start: 60, cuts: [] });
        // Chosen within the last part of the video, it's played after all.
        expect(cutsFrom([{ from: 80, to: 100 }], 85, 100)).toEqual({ start: 85, cuts: [] });
    });

    test('are counted when saying where a speaker is', () => {
        const cuts = [{ from: 10, to: 25 }, { from: 50, to: 60 }];

        expect([0, 5, 10, 11, 35, 36].map((n) => placeAfter(0, cuts, n))).toEqual([0, 5, 10, 26, 50, 61]);
        expect([endOf(cuts, 100), endOf(cuts, 60)]).toEqual([100, 50]);
    });
});

// ---- plain AAC ----------------------------------------------------------------------------------

const u16   = (...n: number[]) => n.flatMap((v) => [(v >> 8) & 255, v & 255]);
const u32   = (...n: number[]) => n.flatMap((v) => [(v >>> 24) & 255, (v >> 16) & 255, (v >> 8) & 255, v & 255]);
const zeros = (n: number) => Array<number>(n).fill(0);
const mp4box = (type: string, ...body: number[][]) => {
    const all = body.flat();

    return [...u32(all.length + 8), ...[...type].map((c) => c.charCodeAt(0)), ...all];
};

const RATE = 44_100;
/** AAC-LC, 44.1 kHz, stereo. */
const LC   = { objectType: 2, rateIndex: 4, channels: 2 };

/** An MP4 header with one AAC-LC, 44.1 kHz, stereo track, as YouTube writes them. */
const INIT = Uint8Array.from([
    ...mp4box('ftyp', zeros(8)),
    ...mp4box(
        'moov',
        mp4box('mvhd', zeros(100)),
        mp4box('mvex', mp4box('trex', u32(0, 1, 1, 1024, 5, 0))),
        mp4box(
            'trak',
            mp4box(
                'mdia',
                mp4box('mdhd', u32(0, 0, 0, RATE, 0, 0)),
                mp4box(
                    'minf',
                    mp4box(
                        'stbl',
                        mp4box(
                            'stsd',
                            u32(0, 1),
                            mp4box(
                                'mp4a',
                                zeros(28),
                                mp4box('esds', u32(0), [
                                    ...[3, 0x80, 0x80, 0x80, 34, 0, 0, 0],
                                    ...[4, 0x80, 0x80, 0x80, 20, 0x40, 0x15, ...zeros(11)],
                                    ...[5, 0x80, 0x80, 0x80, 2, 0x12, 0x10],
                                ]),
                            ),
                        ),
                    ),
                ),
            ),
        ),
    ),
]);

/**
 * A fragment of one-value frames, each a different size.
 *
 * @param {number}   first  The first frame's number, which sets the fragment's time
 * @param {number[]} values The frames' values
 *
 * @return {number[]}
 */
function fragment(first: number, values: number[]): number[] {
    const sizes = values.map((v) => 3 + (v % 4));
    const make = (offset: number) =>
        mp4box(
            'moof',
            mp4box('mfhd', u32(0, 1)),
            mp4box(
                'traf',
                mp4box('tfhd', u32(0x020000, 1)),
                mp4box('tfdt', u32(0x01000000, 0, first * 1024)),
                mp4box('trun', u32(0x000201, values.length, offset), u32(...sizes)),
            ),
        );
    const moof = make(make(0).length + 8);

    return [...moof, ...mp4box('mdat', values.flatMap((v, i) => Array<number>(sizes[i]!).fill(v)))];
}

/** Splits a plain AAC stream into its frames' values, checking each header against its frame. */
function valuesOf(aac: Uint8Array): number[] {
    const values: number[] = [];

    for (let at = 0; at < aac.length;) {
        const size = ((aac[at + 3]! & 3) << 11) | (aac[at + 4]! << 3) | (aac[at + 5]! >> 5);

        expect([...aac.slice(at, at + 7)]).toEqual([...adtsHeader(LC, size - 7)]);
        expect(new Set(aac.slice(at + 7, at + size)).size).toBe(1);
        values.push(aac[at + 7]!);
        at += size;
    }

    return values;
}

describe('plain AAC from YouTube\'s MP4', () => {
    const PER   = 10; // frames in a fragment
    const parts = [0, 1, 2].map((n) => fragment(n * PER, Array.from({ length: PER }, (_, i) => n * PER + i + 1)));
    const sidx  = mp4box(
        'sidx',
        u32(0, 1, RATE, 0, 0),
        u16(0, parts.length),
        ...parts.map((p) => u32(p.length, PER * 1024, 0)),
    );
    const file = Uint8Array.from([...INIT, ...sidx, ...parts.flat()]);
    const fmt  = {
        key:           '140',
        kind:          'audio',
        codecs:        'mp4a.40.2',
        bitrate:       130_000,
        contentLength: file.length,
        initRange:     { start: 0, end: INIT.length - 1 },
        indexRange:    { start: INIT.length, end: INIT.length + sidx.length - 1 },
    } as StreamFormat;
    const asked: number[] = [];
    const youtube = {
        streamSet: async () => ({
            videoId:     'x',
            source:      'plain' as const,
            client:      'TEST',
            durationSec: 1,
            formats:     [{ ...fmt, codecs: 'opus', bitrate: 200_000 }, { ...fmt, key: '139', bitrate: 48_000 }, fmt],
        }),
        open: async (_v: string, _s: string, f: StreamFormat, start: number, end: number) => {
            expect(f.key).toBe('140');
            asked.push(start);

            return new Response(file.slice(start, end + 1)).body!;
        },
    };
    const bytes = async ({ body }: { body: unknown }) =>
        new Uint8Array(await new Response(body as never).arrayBuffer());
    const from = async (ms: number) =>
        valuesOf(await bytes(await openAac(youtube, { videoId: 'x', startMs: ms })));

    test('reads the track', () => {
        expect(readAacTrack(INIT)).toEqual({ ...LC, timescale: RATE, defaultSize: 5 });
        expect([...adtsHeader(LC, 193)]).toEqual([
            0xff, 0xf1, 0x50, 0x80, 0x19, 0x1f, 0xfc,
        ]);
    });

    test('has every frame, in order', async () => {
        expect(await from(0)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    });

    test('starts at the exact frame, fetching only from its segment on', async () => {
        const frameMs = (1024 / RATE) * 1000;

        asked.length = 0;
        expect(await from(14 * frameMs)).toEqual(Array.from({ length: 16 }, (_, i) => i + 15));

        const segment = INIT.length + sidx.length + parts[0]!.length;

        expect(asked).toEqual([0, segment, segment]); // the index, the segment's own list of frames, the sound
        await expect(from(31 * frameMs)).rejects.toThrow('shorter');
    });

    test('says how long it is, and gives the rest of it from any byte', async () => {
        for (const ms of [0, 14 * 23.22, 29 * 23.22]) {
            const { length } = await openAac(youtube, { videoId: 'x', startMs: ms });
            const whole      = await bytes(await openAac(youtube, { videoId: 'x', startMs: ms }));

            expect(whole.length).toBe(length);

            for (let at = 1; at < length; at += 13) {
                const rest = await openAac(youtube, { videoId: 'x', startMs: ms }, at);

                expect(rest.length).toBe(length);
                expect(await bytes(rest)).toEqual(whole.slice(at));
            }

            const beyond = openAac(youtube, { videoId: 'x', startMs: ms }, length);

            await expect(beyond).rejects.toMatchObject({ status: 416 });
        }
    });

    test('leaves parts out, exactly, wherever they fall', async () => {
        const F   = 1024 / RATE; // a frame, in seconds
        const cut = (a: number, b: number) => ({ from: a * F, to: b * F });
        const all = Array.from({ length: 30 }, (_, i) => i + 1);

        for (const [start, ...cuts] of [
            [0, cut(3, 6)],
            [0, cut(5, 25)],
            [2, cut(10, 20)],
            [2, cut(4, 6), cut(8, 13), cut(21, 22)],
            [0, cut(0, 4), cut(24, 30)],
        ] as Array<[number, ...Array<{ from: number; to: number }>]>) {
            const wanted = { videoId: 'x', startMs: start * F * 1000, cuts };
            const kept   = all.filter((n) => n > start && !cuts.some((c) => n - 1 >= c.from / F && n - 1 < c.to / F));
            const sound  = await openAac(youtube, wanted);
            const whole  = await bytes(sound);

            expect(valuesOf(whole)).toEqual(kept);
            expect(whole.length).toBe(sound.length);

            for (let at = 1; at < whole.length; at += 17) {
                expect(await bytes(await openAac(youtube, wanted, at))).toEqual(whole.slice(at));
            }
        }
    });

    test('has a second try when a source refuses', async () => {
        let refusals = 1;
        const flaky = {
            ...youtube,
            open: async (...args: Parameters<typeof youtube.open>) => {
                if (refusals-- > 0) {
                    throw new StreamError('googlevideo answered HTTP 403', 502, true);
                }

                return youtube.open(...args);
            },
        };

        const sound = async () => bytes(await openAac(flaky, { videoId: 'x', startMs: 0 }));

        expect(valuesOf(await sound())).toHaveLength(30);
        refusals = 2;
        await expect(sound()).rejects.toThrow('403');
    });

    test('fails rather than passing on half a fragment', async () => {
        const cut = new Response(Uint8Array.from(parts[0]!.slice(0, -4))).body!;
        const all = async () => {
            for await (const _ of repack(cut, readAacTrack(INIT), 0)) {
            }
        };

        await expect(all()).rejects.toThrow('ended early');
    });
});
