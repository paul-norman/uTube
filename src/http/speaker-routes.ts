// /api/v1/speakers: the speakers an account may use, and the admin's Speakers section. See docs/api.md.
import { Hono }                           from 'hono';
import { AccountError }                   from '../accounts/store.ts';
import type { SpeakerService }            from '../speakers/service.ts';
import type { PlayList, SpeakerSessions } from '../speakers/sessions.ts';
import { playlistPlay }                   from '../history/history.ts';

import { requireAdmin, requireUser, type AppContext, type AppEnv } from './auth.ts';

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/**
 * The request's JSON body, which must be an object.
 *
 * @param {AppContext} c The request context
 *
 * @return {Promise<Record<string, unknown>>}
 *
 * @throws {AccountError} When it isn't a JSON object
 */
async function body(c: AppContext): Promise<Record<string, unknown>> {
    const v: unknown = await c.req.json().catch(() => null);

    if (!v || typeof v !== 'object' || Array.isArray(v)) {
        throw new AccountError('expected a JSON object');
    }

    return v as Record<string, unknown>;
}

/**
 * The `:id` route parameter as a speaker's ID.
 *
 * @param {AppContext} c The request context
 *
 * @return {number}
 */
const idParam = (c: AppContext): number => Number(c.req.param('id'));

/**
 * A list of IDs from a request's body.
 *
 * @param {unknown} v    The value
 * @param {string}  name The field's name, for the error
 *
 * @return {number[]}
 *
 * @throws {AccountError} When it's anything else
 */
function ids(v: unknown, name: string): number[] {
    if (!Array.isArray(v) || !v.every((x) => Number.isSafeInteger(x))) {
        throw new AccountError(`${name} must be a list of IDs`);
    }

    return v as number[];
}

/**
 * A number from a request's body.
 *
 * @param {unknown} v    The value
 * @param {string}  name The field's name, for the error
 *
 * @return {number}
 *
 * @throws {AccountError} When it's anything else
 */
function number(v: unknown, name: string): number {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
        throw new AccountError(`${name} must be a number`);
    }

    return v;
}

/** The most videos that are gone through one after another. */
const MAX_LIST = 3000;

/**
 * A list of videos to play one after another, from a request's body.
 *
 * @param {unknown} v The value: `{items: [{id, title}], playlist?, loop?}`
 *
 * @return {PlayList | undefined}
 *
 * @throws {AccountError} When it's anything else
 */
function playList(v: unknown): PlayList | undefined {
    if (v === undefined) {
        return undefined;
    }

    const { items, playlist, loop } = (v ?? {}) as Record<string, unknown>;

    if (!Array.isArray(items) || !items.every((x) => typeof x?.id === 'string' && VIDEO_ID.test(x.id))) {
        throw new AccountError('list.items must be a list of videos');
    }

    return {
        items: items.slice(0, MAX_LIST).map((x) => ({ id: x.id, title: String(x.title ?? '').slice(0, 300) })),
        play:  playlistPlay(playlist),
        loop:  loop === true || undefined,
    };
}

/** What the routes need. */
export interface SpeakerRouteDeps {
    speakers: SpeakerService;
    sessions: SpeakerSessions;
}

/**
 * The speakers' routes.
 *
 * @param {SpeakerRouteDeps} deps The speakers, what's playing on them, and the videos
 *
 * @return {Hono<AppEnv>}
 */
export function createSpeakerRoutes(deps: SpeakerRouteDeps): Hono<AppEnv> {
    const api = new Hono<AppEnv>();

    const { speakers, sessions } = deps;
    /** What the admin's section shows. */
    const state = () => ({
        url:         speakers.url,
        suggestions: speakers.suggestions(),
        speakers:    speakers.list(),
        groups:      speakers.groups(),
    });

    // ---- playing --------------------------------------------------------------------------------

    api.get('/speakers', (c) => {
        const { user } = requireUser(c);
        const usedBy   = sessions.usedBy();

        // The page asks every other second, and says when something has been touched since: the sleep timer waits.
        if (c.req.query('touched') === '1') {
            sessions.touchAll(user.id);
        }

        return c.json({
            speakers: speakers.forUser(user).map((s) => ({ ...s, usedBy: usedBy.get(s.id) })),
            groups:   speakers.groups(user),
            sessions: sessions.forUser(user.id),
        });
    });

    api.get('/speakers/sessions', (c) => c.json(sessions.forUser(requireUser(c).user.id)));

    api.post('/speakers/sessions', async (c) => {
        const { user } = requireUser(c);
        const b        = await body(c);

        if (typeof b.videoId !== 'string' || !VIDEO_ID.test(b.videoId)) {
            throw new AccountError('invalid video id');
        }

        return c.json(
            await sessions.play(user, {
                videoId:  b.videoId,
                position: b.position === undefined ? undefined : number(b.position, 'position'),
                speakers: ids(b.speakers, 'speakers'),
                list:     playList(b.list),
            }),
            201,
        );
    });

    api.patch('/speakers/sessions/:id', async (c) => {
        const { user } = requireUser(c);
        const b        = await body(c);
        const optional = (name: string) => (b[name] === undefined ? undefined : number(b[name], name));
        const level    = optional('volume');

        if (b.playing !== undefined && typeof b.playing !== 'boolean') {
            throw new AccountError('playing must be true or false');
        }

        if (b.loop !== undefined && typeof b.loop !== 'boolean') {
            throw new AccountError('loop must be true or false');
        }

        const id = c.req.param('id');

        if (b.step !== undefined && b.step !== 1 && b.step !== -1) {
            throw new AccountError('step must be 1 or -1');
        }

        if (b.step) {
            return c.json(await sessions.step(user, id, b.step));
        }

        if (b.back === true) {
            return c.json(await sessions.goBack(user, id));
        }

        return c.json(
            await sessions.change(user, id, {
                playing:  b.playing,
                position: optional('position'),
                speakers: b.speakers === undefined ? undefined : ids(b.speakers, 'speakers'),
                volume:   level === undefined ? undefined : { level, speaker: optional('speaker') },
                list:     playList(b.list),
                loop:     b.loop,
            }),
        );
    });

    api.delete('/speakers/sessions/:id', async (c) => {
        const { user } = requireUser(c);

        return c.json({
            position: await sessions.stop(user, c.req.param('id'), c.req.query('ungroup') === '1'),
        });
    });

    // ---- administration ---------------------------------------------------------------------------

    api.get('/admin/speakers', (c) => {
        requireAdmin(c);

        return c.json(state());
    });

    api.patch('/admin/speakers', async (c) => {
        requireAdmin(c);

        const { url } = await body(c);

        if (typeof url !== 'string') {
            throw new AccountError('url is required');
        }

        speakers.setUrl(url);

        return c.json(state());
    });

    api.post('/admin/speakers/find', async (c) => {
        requireAdmin(c);

        const { address } = await body(c);

        if (address !== undefined && typeof address !== 'string') {
            throw new AccountError('address must be text');
        }

        const found = await speakers.find(address?.trim());

        return c.json({ ...state(), found });
    });

    api.patch('/admin/speakers/:id', async (c) => {
        requireAdmin(c);

        const { label, users } = await body(c);

        if (label !== undefined && typeof label !== 'string') {
            throw new AccountError('label must be text');
        }

        return c.json(
            speakers.update(idParam(c), { label, users: users === undefined ? undefined : ids(users, 'users') }),
        );
    });

    api.delete('/admin/speakers/:id', (c) => {
        requireAdmin(c);
        speakers.remove(idParam(c));

        return c.body(null, 204);
    });

    api.post('/admin/speaker-groups', async (c) => {
        requireAdmin(c);

        const b = await body(c);

        speakers.addGroup(typeof b.name === 'string' ? b.name : '', ids(b.speakers, 'speakers'));

        return c.json(state(), 201);
    });

    api.delete('/admin/speaker-groups/:id', (c) => {
        requireAdmin(c);
        speakers.removeGroup(idParam(c));

        return c.body(null, 204);
    });

    // Apart from the list, as the speakers have to be asked.
    api.get('/admin/speakers/grouped', async (c) => {
        requireAdmin(c);

        return c.json(await sessions.grouped());
    });

    api.post('/admin/speakers/:id/ungroup', async (c) => {
        await sessions.ungroup(requireAdmin(c).user, idParam(c));

        return c.body(null, 204);
    });

    api.post('/admin/speakers/:id/test', async (c) => {
        requireAdmin(c);

        return c.json({ result: await speakers.test(idParam(c)) });
    });

    return api;
}
