// InnerTube sessions. Three kinds:
//  - plain: a visitor session issued by YouTube (never generated locally: locally made visitor
//    data is what gets "Sign in to confirm you're not a bot"), used for the plain-URL clients.
//    Re-rolled (a new visitor ID) when YouTube walls it.
//  - restricted: the same, with YouTube Restricted Mode on (for filtered accounts).
//  Both also come per language and region, for content in the viewer's language (titles, dates, search results).
//  - sabr: a WEB session bound to the current BotGuard minter's visitor data, with the player
//    script loaded (needed to unscramble the SABR URL's `n` parameter).
import path from 'node:path';

import { Innertube, Log, UniversalCache } from 'youtubei.js';

import { logger }        from '../log.ts';
import { ytFetchAnswer } from '../net.ts';
import { stats }         from '../stats.ts';

Log.setLevel(Log.Level.NONE);

const log = logger('innertube');

/** A language and region to ask YouTube for: its `hl` and `gl` codes. */
export interface YouTubeLocale {
    hl: string;
    gl: string;
}

/** Sessions for other languages and regions kept at once; the oldest goes first. */
const MAX_LOCALE_SESSIONS = 16;

/**
 * The youtubei.js sessions μTube uses, each created once: a plain one, a Restricted Mode one, one of each per language
 * and region viewers ask for, and one per PO token minter for SABR.
 */
export class YouTubeSessions {
    private plainSession?: Promise<Innertube>;
    private restrictedSession?: Promise<Innertube>;
    private sabrSession?: { generation: number; session: Promise<Innertube> };
    private readonly localeSessions = new Map<string, Promise<Innertube>>();
    private readonly cache: UniversalCache;

    /**
     * Creates the holder; sessions are made when first needed.
     *
     * @param {string} dataDir The data folder (for youtubei.js's player cache)
     */
    constructor(dataDir: string) {
        this.cache = new UniversalCache(true, path.join(dataDir, 'youtube-cache'));
    }

    /**
     * The plain session: no account, no filter. With a locale, one that asks YouTube in that language and region
     * (titles, dates and counts as YouTube words them there, and search results for there); without, YouTube's choice
     * for the server's address (streams use this one).
     *
     * @param {YouTubeLocale} [locale] The viewer's language and region
     *
     * @return {Promise<Innertube>}
     */
    plain(locale?: YouTubeLocale): Promise<Innertube> {
        if (locale) {
            return this.forLocale('plain', locale);
        }

        if (!this.plainSession) {
            this.plainSession = this.create('plain', {});
            this.plainSession.then(
                (yt) =>
                    log.info('plain session ready', { visitor: yt.session.context.client.visitorData?.slice(0, 8) }),
                () => (this.plainSession = undefined),
            );
        }

        return this.plainSession;
    }

    /**
     * A session with YouTube Restricted Mode on: search, related videos and channel pages are filtered by YouTube, and
     * restricted videos are refused by the player.
     *
     * @param {YouTubeLocale} [locale] The viewer's language and region
     *
     * @return {Promise<Innertube>}
     */
    restricted(locale?: YouTubeLocale): Promise<Innertube> {
        if (locale) {
            return this.forLocale('restricted', locale);
        }

        if (!this.restrictedSession) {
            this.restrictedSession = this.create('restricted-mode', { enable_safety_mode: true });
            this.restrictedSession.then(
                () => log.info('restricted-mode session ready'),
                () => (this.restrictedSession = undefined),
            );
        }

        return this.restrictedSession;
    }

    /**
     * A plain or Restricted Mode session for one language and region, made when first asked for. At most
     * MAX_LOCALE_SESSIONS are kept; a failed one is forgotten, so the next request tries again.
     *
     * @param {'plain' | 'restricted'} kind   Which kind
     * @param {YouTubeLocale}          locale The language and region
     *
     * @return {Promise<Innertube>}
     */
    private forLocale(kind: 'plain' | 'restricted', locale: YouTubeLocale): Promise<Innertube> {
        const key   = `${kind}:${locale.hl}:${locale.gl}`;
        const found = this.localeSessions.get(key);

        if (found) {
            return found;
        }

        if (this.localeSessions.size >= MAX_LOCALE_SESSIONS) {
            this.localeSessions.delete(this.localeSessions.keys().next().value!);
        }

        const session = this.create(key, {
            lang:     locale.hl,
            location: locale.gl,
            ...(kind === 'restricted' ? { enable_safety_mode: true } : {}),
        });

        this.localeSessions.set(key, session);
        session.then(
            () => log.info('session ready', { session: key }),
            () => this.localeSessions.get(key) === session && this.localeSessions.delete(key),
        );

        return session;
    }

    /**
     * Creates a visitor session issued by YouTube, logging when it fails.
     *
     * @param {string}                                                                    name    For the log
     * @param {{ lang?: string; location?: string; enable_safety_mode?: boolean }}        options What differs
     *
     * @return {Promise<Innertube>}
     */
    private create(
        name: string,
        options: { lang?: string; location?: string; enable_safety_mode?: boolean },
    ): Promise<Innertube> {
        const session = Innertube.create({
            retrieve_player:          false,
            generate_session_locally: false,
            fetch:                    ytFetchAnswer,
            cache:                    this.cache,
            enable_session_cache:     false,
            ...options,
        });

        session.catch((err) => log.error('session failed', { session: name, error: err }));

        return session;
    }

    /**
     * A fresh visitor identity, after a "not a bot" wall.
     *
     * @return {Promise<Innertube>}
     */
    rerollPlain(): Promise<Innertube> {
        stats.plain.rerolls++;
        this.plainSession = undefined;

        return this.plain();
    }

    /**
     * The session for a minter: it must use the visitor data the minter's tokens are bound to.
     *
     * @param {number} generation  The minter
     * @param {string} visitorData Its visitor data
     *
     * @return {Promise<Innertube>}
     */
    sabr(generation: number, visitorData: string): Promise<Innertube> {
        if (this.sabrSession?.generation !== generation) {
            const session = Innertube.create({
                retrieve_player:          true,
                generate_session_locally: false,
                visitor_data:             visitorData,
                fetch:                    ytFetchAnswer,
                cache:                    this.cache,
                enable_session_cache:     false,
            });

            session.then(
                (yt) =>
                    log.info('SABR session ready', {
                        generation,
                        client: yt.session.context.client.clientVersion,
                        player: yt.session.player?.player_id,
                    }),
                (err) => {
                    log.error('SABR session failed', { generation, error: err });

                    if (this.sabrSession?.generation === generation) {
                        this.sabrSession = undefined;
                    }
                },
            );
            this.sabrSession = { generation, session };
        }

        return this.sabrSession.session;
    }
}
