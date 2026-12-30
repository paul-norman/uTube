// Pictures that didn't arrive are asked for again. A page asks for dozens at once over one connection, so when that is
// cut (by a proxy, the network or a restart), all those still under way are lost together, and a browser never tries a
// picture again by itself.

/** How long to wait before each new try (ms). */
const WAITS = [500, 2000, 6000];

/** The part of an image element that's used. */
export type Picture = Pick<HTMLImageElement, 'src' | 'isConnected'>;

const tries = new WeakMap<Picture, { src: string; count: number }>();

/**
 * Asks for a picture again in a while, a few times at most. Not when it's gone by then or shows another picture.
 *
 * @param {Picture}                                 img   The image that failed
 * @param {(again: () => void, ms: number) => void} later Runs something after a while
 *
 * @return {void}
 */
export function retryPicture(img: Picture, later: (again: () => void, ms: number) => void = setTimeout): void {
    const { src } = img;

    if (!src.includes('/api/v1/img/')) {
        return;
    }

    const last  = tries.get(img);
    const count = last?.src === src ? last.count : 0;
    const wait  = WAITS[count];

    if (wait === undefined) {
        return;
    }

    tries.set(img, { src, count: count + 1 });

    // Spread out a little, so that a page's pictures don't all come at the same moment again.
    later(
        () => {
            if (img.isConnected && img.src === src) {
                img.src = src;
            }
        },
        wait * (1 + Math.random() / 2),
    );
}

/**
 * Watches every picture on the page, those added later too.
 *
 * @return {void}
 */
export function installImageRetry(): void {
    // An image's error event doesn't bubble, but it can be caught on the way down.
    document.addEventListener(
        'error',
        (e) => {
            if (e.target instanceof HTMLImageElement) {
                retryPicture(e.target);
            }
        },
        true,
    );
}
