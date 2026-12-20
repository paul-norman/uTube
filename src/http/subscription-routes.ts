// /api/v1 subscriptions and the subscription feed. Accounts only, and only with
// "show.subscriptions" switched on.
import { Hono }                                                   from 'hono';
import { bodyLimit }                                              from 'hono/body-limit';
import type { AccountStore }                                      from '../accounts/store.ts';
import type { CommunityService }                                  from '../community/community.ts';
import { StreamError }                                            from '../streams/types.ts';
import { exportSubscriptions, parseImport, type ExportFormat }    from '../subscriptions/formats.ts';
import type { SubscriptionService }                               from '../subscriptions/service.ts';
import type { Audience, ContentService }                          from '../youtube/content.ts';
import { requireUser, type AppContext, type AppEnv }              from './auth.ts';
import { audienceOf, projectItems, viewerSettings, withBranding } from './content-routes.ts';

/** The largest subscriptions file that can be imported. */
export const IMPORT_MAX_BYTES = 8 * 1024 * 1024;

/**
 * The /api/v1 routes for subscriptions, the subscriptions feed, and importing and exporting.
 *
 * @param {AccountStore}        store     The account store
 * @param {SubscriptionService} subs      The subscriptions
 * @param {ContentService}      content   Where channel names come from when subscribing
 * @param {CommunityService}    community DeArrow, for the feed's titles and thumbnails
 *
 * @return {Hono<AppEnv>}
 */
export function createSubscriptionRoutes(
    store: AccountStore,
    subs: SubscriptionService,
    content: ContentService,
    community: CommunityService,
): Hono<AppEnv> {
    const api = new Hono<AppEnv>();

    const ctx = (c: AppContext) => {
        const v = requireUser(c);
        const s = viewerSettings(c, store);

        if (!s['show.subscriptions']) {
            throw new StreamError('subscriptions are switched off in your settings', 403, false, 'subscriptionsOff');
        }

        return { userId: v.user.id, s, aud: audienceOf(c, s) };
    };

    /** A UC… id or @handle → the channel id, checked against the viewer's content filter. */
    const resolveChannel = async (idOrHandle: string, aud: Audience) => {
        if (/^UC[\w-]{22}$/.test(idOrHandle) && aud.filter === 'off') {
            return { id: idOrHandle, name: undefined };
        }

        const ch = await content.channel(idOrHandle, aud); // refuses channels the filter doesn't allow

        return { id: ch.id, name: ch.name };
    };

    api.get('/feed', async (c) => {
        const { userId, s } = ctx(c);
        const page = subs.feed(userId, {
            cursor:    c.req.query('next'),
            shorts:    !!s['show.shorts'],
            unwatched: !s['show.watched'],
        });

        return c.json({ items: projectItems(await withBranding(page.items, s, community), s), next: page.next });
    });

    api.get('/subscriptions', (c) => {
        const { userId } = ctx(c);

        return c.json(subs.list(userId));
    });

    api.get('/subscriptions/export', (c) => {
        const { userId } = ctx(c);
        const format     = (c.req.query('format') ?? 'opml') as ExportFormat;

        if (!['opml', 'newpipe', 'csv'].includes(format)) {
            throw new StreamError('format must be opml, newpipe or csv', 400);
        }

        const out = exportSubscriptions(subs.list(userId), format);

        return c.body(out.body, 200, {
            'content-type':        `${out.type}; charset=utf-8`,
            'content-disposition': `attachment; filename="${out.filename}"`,
        });
    });

    api.post(
        '/subscriptions/import',
        bodyLimit({ maxSize: IMPORT_MAX_BYTES, onError: (c) => c.json({ error: 'that file is too large' }, 413) }),
        async (c) => {
            const { userId, aud } = ctx(c);

            if (aud.filter !== 'off') {
                throw new StreamError(
                    'imports are not available with a content filter; subscribe to channels one by one',
                    403,
                    false,
                    'importFiltered',
                );
            }

            const body = await c.req.json().catch(() => null);

            if (typeof body?.data !== 'string') {
                throw new StreamError('expected {"data": "<file contents>"}', 400);
            }

            const parsed = parseImport(body.data);

            if (!parsed.channels.length) {
                throw new StreamError('no YouTube channels found in that file', 400, false, 'noChannelsInFile');
            }

            return c.json({
                format: parsed.format,
                found:  parsed.channels.length,
                ...subs.importChannels(userId, parsed.channels),
            });
        },
    );

    api.get('/subscriptions/:channel', async (c) => {
        const { userId } = ctx(c);
        const id         = c.req.param('channel');

        return c.json({ subscribed: subs.isSubscribed(userId, id) });
    });

    api.put('/subscriptions/:channel', async (c) => {
        const { userId, aud } = ctx(c);
        const ch              = await resolveChannel(c.req.param('channel'), aud);

        return c.json(await subs.subscribe(userId, ch.id, ch.name));
    });

    api.delete('/subscriptions/:channel', (c) => {
        const { userId } = ctx(c);

        if (!subs.unsubscribe(userId, c.req.param('channel'))) {
            throw new StreamError('not subscribed to that channel', 404, false, 'notSubscribed');
        }

        return c.body(null, 204);
    });

    return api;
}
