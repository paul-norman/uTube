import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';

import { KeepAlive, quietTone, type Sound } from '../web/app/keep-alive.ts';

/**
 * A stand-in for a media element.
 *
 * @param {Partial<Sound>} over What's different about it
 *
 * @return {Sound}
 */
function sound(over: Partial<Sound> = {}): Sound {
    const el = {
        currentTime:  0,
        duration:     200,
        ended:        false,
        paused:       true,
        playbackRate: 1,
        pause: () => {
            el.paused = true;
        },
        play: async () => {
            el.paused = false;
        },
        ...over,
    };

    return el as Sound;
}

describe('keep-alive between videos in the background', () => {
    let now: number;
    let tone: Sound;
    let playing: Sound | null;
    let away: boolean;
    let moving: boolean;
    let keep: KeepAlive;

    // A second goes by; what's playing moves on with it.
    const second = (moves = true) => {
        setSystemTime((now += 1000));

        if (moves && playing) {
            (playing as { currentTime: number }).currentTime++;
        }

        keep.check();
    };

    beforeEach(() => {
        setSystemTime((now = 1_800_000_000_000));
        tone    = sound();
        playing = sound({ currentTime: 190, paused: false });
        away    = true;
        moving  = true;
        keep    = new KeepAlive(tone, {
            sounding: () => playing,
            away:     () => away,
            moving:   () => moving,
            log:      () => {},
        });
        keep.hold();
    });

    afterEach(() => {
        keep.stop('test over');
        setSystemTime();
    });

    test('plays through the end of one video until the next has played for a few seconds', () => {
        for (let i = 0; i < 9; i++) {
            second();
        }

        expect(tone.paused).toBe(false);

        // The next takes its time to start.
        playing = sound({ paused: false });
        moving  = false;

        for (let i = 0; i < 20; i++) {
            second(false);
        }

        expect(tone.paused).toBe(false);

        for (let i = 0; i < 4; i++) {
            second();
        }

        expect(tone.paused).toBe(false);
        second();
        expect(tone.paused).toBe(true);
    });

    test('gives up after a minute if nothing plays', () => {
        playing = null;

        for (let i = 0; i < 60; i++) {
            second();
        }

        expect(tone.paused).toBe(false);
        second();
        expect(tone.paused).toBe(true);
    });

    test('stops when the app is back on screen, or on pause', () => {
        away = false;
        second();
        expect(tone.paused).toBe(true);

        away = true;
        keep.hold();
        expect(tone.paused).toBe(false);
        keep.stop('paused');
        expect(tone.paused).toBe(true);
    });

    test('lets go if the browser refuses to play it, and only tries again later', async () => {
        keep.stop('again');

        let tries = 0;

        (tone as { play: () => Promise<void> }).play = () => {
            tries++;

            return Promise.reject(new DOMException('no', 'NotAllowedError'));
        };
        keep.hold();
        await Bun.sleep(0);
        expect(keep.held).toBe(false);
        keep.hold();
        expect(tries).toBe(1);
        setSystemTime(now + 61_000);
        keep.hold();
        expect(tries).toBe(2);
    });
});

test('the keep-alive tone is a WAV over 5 seconds long, quiet but not silent, that repeats seamlessly', () => {
    const wav     = new DataView(quietTone().buffer);
    const rate    = wav.getUint32(24, true);
    const samples = wav.getUint32(40, true) / 2;
    const peak    = Math.max(...Array.from({ length: samples }, (_, i) => Math.abs(wav.getInt16(44 + i * 2, true))));

    expect(wav.byteLength).toBe(44 + samples * 2);
    expect(samples / rate).toBeGreaterThan(5);
    expect(peak).toBeGreaterThan(8); // -72 dB, where browsers stop counting it as sound
    expect(peak).toBeLessThan(100);
    expect(((samples / rate) * 20) % 1).toBe(0);
    expect(wav.getInt16(44, true)).toBe(0);
});
