// Parts of a video that are left out on speakers (SponsorBlock's, as the account has them skipped). They're cut out of
// the sound itself, so that a speaker plays straight across them; its own count of the seconds then leaves them out.

/** A part left out (seconds). */
export interface Cut {
    from: number;
    to:   number;
}

/** Shorter ones aren't worth cutting out (seconds). */
const MIN_CUT  = 1;
/** More than this many are left in: each takes a request or two to YouTube. */
const MAX_CUTS = 30;

/**
 * What to leave out when playing from a moment: the parts still ahead, in order and apart from each other. Starting
 * within one starts at its end.
 *
 * @param {Cut[]}  parts    The parts to skip, in any order
 * @param {number} start    Where to start (seconds)
 * @param {number} duration The video's length (seconds)
 *
 * @return {{ start: number; cuts: Cut[] }}
 */
export function cutsFrom(parts: Cut[], start: number, duration: number): { start: number; cuts: Cut[] } {
    const merged: Cut[] = [];

    for (const p of [...parts].sort((a, b) => a.from - b.from)) {
        const part = { from: Math.max(0, p.from), to: Math.min(duration, p.to) };
        const last = merged.at(-1);

        if (last && part.from <= last.to + MIN_CUT) {
            last.to = Math.max(last.to, part.to);
        } else if (part.to - part.from >= MIN_CUT) {
            merged.push(part);
        }
    }

    const ahead  = merged.filter((c) => c.to > start + 0.5);
    const first  = ahead[0];
    // Chosen within the part that runs to the end, it's played after all: there's nothing else left.
    const inside = first && first.from <= start ? ahead.shift() : undefined;
    const from   = inside && inside.to < duration - MIN_CUT ? inside.to : start;

    return { start: from, cuts: ahead.slice(0, MAX_CUTS) };
}

/**
 * Where in the video a speaker is.
 *
 * @param {number} start  Where its sound starts (seconds)
 * @param {Cut[]}  cuts   What's left out of it
 * @param {number} played How much of the sound it has played (seconds)
 *
 * @return {number} Seconds into the video
 */
export function placeAfter(start: number, cuts: Cut[], played: number): number {
    let at   = start;
    let left = played;

    for (const { from, to } of cuts) {
        if (left <= from - at) {
            break;
        }

        left -= from - at;
        at = to;
    }

    return at + left;
}

/**
 * Where the sound ends: before a part left out that runs to the end.
 *
 * @param {Cut[]}  cuts     What's left out
 * @param {number} duration The video's length (seconds)
 *
 * @return {number} Seconds into the video
 */
export function endOf(cuts: Cut[], duration: number): number {
    const last = cuts.at(-1);

    return last && last.to >= duration - MIN_CUT ? last.from : duration;
}
