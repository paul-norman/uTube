// The queue: videos lined up to play after the one that's on, before anything else would. Kept in memory only, for as
// long as the page stays open.
import { signal }         from '@preact/signals';
import type { VideoItem } from './api.ts';

/** The videos waiting, the next first. */
export const queue = signal<VideoItem[]>([]);

/**
 * Adds a video to the queue, or moves it there if it's in it already.
 *
 * @param {VideoItem}       video The video
 * @param {'next' | 'last'} where Straight after the one that's on, or after all the others waiting
 *
 * @return {void}
 */
export function enqueue(video: VideoItem, where: 'next' | 'last'): void {
    const others = queue.value.filter((v) => v.id !== video.id);

    queue.value = where === 'next' ? [video, ...others] : [...others, video];
}

/**
 * Takes a video out of the queue, if it's there.
 *
 * @param {string} id The video's ID
 *
 * @return {void}
 */
export function dequeue(id: string): void {
    if (queue.value.some((v) => v.id === id)) {
        queue.value = queue.value.filter((v) => v.id !== id);
    }
}

/**
 * Remembers what a queued video interrupts, so that it's gone back to once the queue is empty.
 *
 * @template T What's gone back to
 */
export class Detour<T> {
    /** The queued video that's on (or about to be), and what follows the queue. */
    private now?: { id: string; back?: T };

    /**
     * Goes on to a queued video.
     *
     * @param {string} from   The video that's on
     * @param {string} to     The queued video
     * @param {T}      [then] What would have played after the one that's on
     *
     * @return {void}
     */
    enter(from: string, to: string, then?: T): void {
        this.now = { id: to, back: this.on(from) ? this.now?.back : then };
    }

    /**
     * Whether a video is playing from the queue.
     *
     * @param {string} id The video's ID
     *
     * @return {boolean}
     */
    on(id: string): boolean {
        return this.now?.id === id;
    }

    /**
     * What to go back to after a video, if it's playing from the queue.
     *
     * @param {string} id The video's ID
     *
     * @return {T | undefined}
     */
    back(id: string): T | undefined {
        return this.on(id) ? this.now?.back : undefined;
    }
}
