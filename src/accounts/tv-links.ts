// Linking a TV to an account: the TV (on the local network) asks to be one of the accounts, and that account or an
// admin allows or denies it from the web app. Requests are kept in memory only: they last minutes, not across restarts.
//
// The TV holds a secret for its request, and asks with it whether it was allowed; the web app sees the request by its
// own ID and a short code that the TV shows, so the person allowing it can tell which TV it is.
import crypto from 'node:crypto';

/** How long a request waits for an answer. */
export const LINK_TTL_MS = 10 * 60_000;

/** The most requests waiting at once, so nothing on the network can fill the list. */
export const MAX_PENDING = 5;

/** Letters and digits that can't be mistaken for one another on a TV across the room. */
const CODE_CHARS = 'ACDEFGHJKLMNPQRTUVWXY3479';

/** Where a request stands. */
export type LinkStatus = 'pending' | 'allowed' | 'denied' | 'expired';

/** A TV's request to be signed in as an account. */
export interface TvLink {
    /** The request's ID, as the web app sees it. */
    id:        string;
    /** Shown on the TV and beside Allow / Deny, to tell TVs apart. */
    code:      string;
    /** The account it asks for. */
    userId:    number;
    /** What the TV calls itself (the person allowing it can change it). */
    name:      string;
    /** Where it was asked from: a newer request from the same address replaces it. */
    ip:        string;
    createdAt: number;
    status:    LinkStatus;
}

/**
 * A random string of the given characters.
 *
 * @param {string} chars  The characters to use
 * @param {number} length How many
 *
 * @return {string}
 */
function randomString(chars: string, length: number): string {
    const bytes = crypto.getRandomValues(new Uint8Array(length));

    return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}

/** The TV link requests, by the TV's secret. */
export class TvLinks {
    private readonly links = new Map<string, TvLink>();

    /**
     * Records a TV's request, replacing any earlier one from the same address.
     *
     * @param {number} userId The account it asks for
     * @param {string} name   What the TV calls itself
     * @param {string} ip     Where it asks from
     *
     * @return {{ secret: string; link: TvLink } | null} Its secret (for the TV) and the request, or null when too many
     *                                                     are waiting already
     */
    request(userId: number, name: string, ip: string): { secret: string; link: TvLink } | null {
        this.sweep();

        for (const [secret, l] of this.links) {
            if (l.ip === ip && l.status === 'pending') {
                this.links.delete(secret);
            }
        }

        if (this.pending().length >= MAX_PENDING) {
            return null;
        }

        const secret = crypto.randomBytes(24).toString('base64url');
        const link: TvLink = {
            id:   crypto.randomBytes(9).toString('base64url'),
            code: randomString(CODE_CHARS, 3),
            userId,
            name: name.trim().slice(0, 64) || 'TV',
            ip,
            createdAt: Date.now(),
            status:    'pending',
        };

        this.links.set(secret, link);

        return { secret, link };
    }

    /**
     * A request, as its TV sees it. Once answered, it's handed over once (the TV then makes its session, if allowed)
     * and forgotten.
     *
     * @param {string} secret The TV's secret
     *
     * @return {TvLink | null} The request, or null when there is none (never made, or already collected)
     */
    collect(secret: string): TvLink | null {
        this.sweep();

        const link = this.links.get(secret);

        if (!link) {
            return null;
        }

        if (link.status !== 'pending') {
            this.links.delete(secret);
        }

        return link;
    }

    /**
     * Withdraws a TV's request.
     *
     * @param {string} secret The TV's secret
     *
     * @return {void}
     */
    cancel(secret: string): void {
        this.links.delete(secret);
    }

    /**
     * The requests still waiting for an answer, oldest first.
     *
     * @return {TvLink[]}
     */
    pending(): TvLink[] {
        this.sweep();

        return [...this.links.values()].filter((l) => l.status === 'pending');
    }

    /**
     * A waiting request by its ID.
     *
     * @param {string} id The request's ID
     *
     * @return {TvLink | null}
     */
    find(id: string): TvLink | null {
        return this.pending().find((l) => l.id === id) ?? null;
    }

    /**
     * Answers a waiting request.
     *
     * @param {string}  id     The request's ID
     * @param {boolean} allow  Allow it, or deny it
     * @param {string}  [name] A new name for the TV
     *
     * @return {TvLink | null} The request, or null when it isn't waiting any more
     */
    answer(id: string, allow: boolean, name?: string): TvLink | null {
        const link = this.find(id);

        if (link) {
            link.status = allow ? 'allowed' : 'denied';

            if (name?.trim()) {
                link.name = name.trim().slice(0, 64);
            }
        }

        return link;
    }

    /**
     * Marks requests that waited too long as expired, and forgets answered ones the TV never collected.
     *
     * @return {void}
     */
    private sweep(): void {
        const now = Date.now();

        for (const [secret, l] of this.links) {
            if (now - l.createdAt > 2 * LINK_TTL_MS) {
                this.links.delete(secret);
            } else if (l.status === 'pending' && now - l.createdAt > LINK_TTL_MS) {
                l.status = 'expired';
            }
        }
    }
}
