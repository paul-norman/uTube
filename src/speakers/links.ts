// Links that speakers fetch their sound from. A speaker can't sign in, so each link has a long random name that is its
// only key, gives one video's sound (or the test sound) and nothing else, and stops working some time after its last
// use. They're kept in memory: a restart ends them all.
import { randomBytes }      from 'node:crypto';
import type { SoundWanted } from '../streams/aac.ts';

/** What a link gives: a video's sound from a moment on, or the test sound. */
export type LinkSound = ({ kind: 'video' } & SoundWanted) | { kind: 'test' };

/** A link and how often it has been fetched. */
export interface SpeakerLink {
    readonly path:  string;
    readonly mime:  string;
    readonly sound: LinkSound;
    fetched:        number;
    /** Its sound broke off or never came, by no doing of the speaker's. */
    failed:         boolean;
    /** It has given sound, if maybe not all of it. */
    opened:         boolean;
}

/** Longer than anyone leaves a book paused and comes back to it on the speaker itself, overnight included. */
const LIFETIME_MS = 48 * 3600_000;
const MAX_LINKS   = 500;

/** The links that work now. */
export class SpeakerLinks {
    private readonly links = new Map<string, { link: SpeakerLink; until: number }>();

    /**
     * Makes a link.
     *
     * @param {LinkSound} sound What it gives
     *
     * @return {SpeakerLink}
     */
    make(sound: LinkSound): SpeakerLink {
        const video = sound.kind === 'video';
        const name  = `${randomBytes(24).toString('base64url')}.${video ? 'aac' : 'wav'}`;
        const mime  = video ? 'audio/aac' : 'audio/wav';
        const link  = { path: `/speaker/${name}`, mime, sound, fetched: 0, failed: false, opened: false };

        this.sweep();

        while (this.links.size >= MAX_LINKS) {
            this.links.delete(this.links.keys().next().value!);
        }

        this.links.set(name, { link, until: Date.now() + LIFETIME_MS });

        return link;
    }

    /**
     * The link with a name, whose time starts again.
     *
     * @param {string} name The last part of its path
     *
     * @return {SpeakerLink | undefined} Undefined when there's none, or no longer
     */
    use(name: string): SpeakerLink | undefined {
        this.sweep();

        const found = this.links.get(name);

        if (found) {
            found.until = Date.now() + LIFETIME_MS;
            found.link.fetched++;
        }

        return found?.link;
    }

    /**
     * Ends a link.
     *
     * @param {SpeakerLink} link The link
     *
     * @return {void}
     */
    drop(link: SpeakerLink): void {
        this.links.delete(link.path.slice('/speaker/'.length));
    }

    /**
     * Forgets the links whose time is up.
     *
     * @return {void}
     */
    private sweep(): void {
        const now = Date.now();

        for (const [name, { until }] of this.links) {
            if (until <= now) {
                this.links.delete(name);
            }
        }
    }
}
