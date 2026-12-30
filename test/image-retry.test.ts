import { expect, test } from 'bun:test';
import { retryPicture } from '../web/app/image-retry.ts';
import type { Picture } from '../web/app/image-retry.ts';

/**
 * A stand-in for an image element that counts how often it's asked for.
 *
 * @param {string} src Its address
 *
 * @return {Picture & { asked: number }}
 */
function picture(src: string): Picture & { asked: number } {
    return {
        asked:       0,
        isConnected: true,
        get src() {
            return src;
        },
        set src(to: string) {
            src = to;
            this.asked++;
        },
    };
}

const URL = 'http://utube/api/v1/img/ytimg/vi/a/mqdefault.jpg';

test('a picture that keeps failing is asked for three more times, waiting longer each time', () => {
    const img             = picture(URL);
    const waits: number[] = [];

    for (let i = 0; i < 6; i++) {
        retryPicture(img, (again, ms) => {
            waits.push(ms);
            again();
        });
    }

    expect(img.asked).toBe(3);
    expect(waits).toEqual(waits.toSorted((a, b) => a - b));
});

test("one that's gone, shows another picture by then or isn't from the image proxy is left alone", () => {
    const gone    = picture(URL);
    const changed = picture(URL);
    const other   = picture('http://utube/icons/icon-192.png');

    retryPicture(gone, (again) => {
        Object.assign(gone, { isConnected: false });
        again();
    });
    retryPicture(changed, (again) => {
        changed.src   = `${URL}?other`;
        changed.asked = 0;
        again();
    });
    retryPicture(other, (again) => again());

    expect([gone.asked, changed.asked, other.asked]).toEqual([0, 0, 0]);
});
