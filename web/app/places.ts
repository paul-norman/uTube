// Where the viewer was in a list, for coming back to it: the pages loaded and how far down it was scrolled. Kept in
// memory only, so it's gone when the app is closed or loaded again.
import type { Page } from './api.ts';

declare module 'preact-iso' {
    interface LocationHook {
        /** Whether the page was gone to (a link, a search) rather than back or forward to; missing from its types. */
        wasPush: boolean;
    }
}

/** A place in a list. */
export interface Place {
    /** The pages loaded so far; none until the first is there. */
    pages: Page[];

    /** How far down the page was scrolled (pixels). */
    y: number;
}

/** How many are kept: the last ones looked at. */
const KEEP = 10;

const places = new Map<string, Place & { audience: string }>();

/**
 * The place at an address: the one kept when coming back to it, otherwise a new one (a link or a search asks afresh).
 *
 * @param {string}  url      The page's address
 * @param {boolean} back     Whether the viewer came with the browser's back or forward button
 * @param {string}  audience Who it's for: a list kept for someone else, or with other settings, isn't used
 *
 * @return {Place}
 */
export function placeAt(url: string, back: boolean, audience: string): Place {
    const kept  = places.get(url);
    const place = back && kept?.audience === audience ? kept : { pages: [], y: 0, audience };

    // The last one looked at goes to the end, so the first is the oldest.
    places.delete(url);
    places.set(url, place);

    if (places.size > KEEP) {
        places.delete(places.keys().next().value!);
    }

    return place;
}
