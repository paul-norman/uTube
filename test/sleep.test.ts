import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';

import { SleepTimer, stoppedText, type Sound, type Stopped } from '../web/app/sleep.ts';

const MINUTE = 60_000;

describe('sleep timer', () => {
    let now: number;
    let el: { -readonly [K in keyof Sound]: Sound[K] };
    let id: string;
    let minutes: number;
    let loading: boolean;
    let stops: Stopped[];
    let timer: SleepTimer;

    // Time goes by, a quarter of a second at a time, with the sound playing on.
    const play = (ms: number) => {
        for (let t = 0; t < ms; t += 250) {
            setSystemTime((now += 250));

            if (!el.paused) {
                el.currentTime += 0.25;
                timer.check();
            }
        }
    };

    beforeEach(() => {
        setSystemTime((now = 1_800_000_000_000));
        el = { currentTime: 100, duration: 36_000, ended: false, paused: false, playbackRate: 1, volume: 0.8 };
        id      = 'one';
        minutes = 20;
        loading = false;
        stops   = [];
        timer   = new SleepTimer({
            minutes:  () => minutes,
            sounding: () => el,
            place:    () => (loading ? undefined : { id, title: id, href: `/watch?v=${id}`, at: el.currentTime }),
            stop:     () => (el.paused = true),
            onStop:   (s) => stops.push(s),
        });
    });
    afterEach(() => {
        timer.destroy();
        setSystemTime();
    });

    test('does nothing when switched off', () => {
        minutes = 0;
        play(180 * MINUTE);
        expect(el.paused).toBe(false);
    });

    test('fades out and stops, saying where and where the last touch was', () => {
        play(5 * MINUTE);
        timer.touched();
        play(20 * MINUTE - 250);
        expect(el.volume).toBe(0.8);
        play(5000);
        expect(el.volume).toBeLessThan(0.4);
        expect(el.volume).toBeGreaterThan(0); // Android pauses a hidden page's silent sound
        expect(el.paused).toBe(false);
        play(6000);
        expect(el.paused).toBe(true);
        expect(stops).toHaveLength(1);
        expect(stops[0]!.touched!.at).toBeCloseTo(400, 0);
        expect(stops[0]!.at).toBeCloseTo(400 + 1200 + 10, 0);

        timer.touched();
        expect(el.volume).toBe(0.8);
    });

    test('a touch during the fade undoes it and gives the whole time again', () => {
        play(20 * MINUTE + 5000);
        timer.touched();
        expect(el.volume).toBe(0.8);
        play(20 * MINUTE - 500);
        expect(el.paused).toBe(false);
        play(11_000);
        expect(el.paused).toBe(true);
    });

    test('the next video starting by itself is no touch', () => {
        play(15 * MINUTE);
        timer.moved();
        id             = 'two';
        el.currentTime = 0;
        play(6 * MINUTE);
        expect(el.paused).toBe(true);
        expect(stops[0]!.id).toBe('two');
        expect(stops[0]!.touched!.id).toBe('one');
    });

    test('a video chosen by a touch is the place to go back to, from where it starts', () => {
        play(MINUTE);
        timer.touched();
        play(1000); // the last one plays on while the next one's details load
        timer.moved();
        loading = true;
        play(1000);
        id             = 'two';
        el.currentTime = 500;
        loading        = false;
        play(21 * MINUTE);
        expect(stops[0]!.touched).toMatchObject({ id: 'two' });
        expect(stops[0]!.touched!.at).toBeCloseTo(500, 0);
    });

    test('stops just short of the end, so that play carries on to the next', () => {
        el.duration = 100 + 20 * 60 + 4;
        play(20 * MINUTE + 4000);
        expect(el.paused).toBe(true);
        expect(el.currentTime).toBeLessThan(el.duration);
        expect(el.currentTime).toBeGreaterThan(el.duration - 1);
    });

    test('at the very end, goes back a second rather than moving on', () => {
        expect(timer.ended(el)).toBe(false);
        setSystemTime((now += 20 * MINUTE));
        el.currentTime = el.duration;
        expect(timer.ended(el)).toBe(true);
        expect(el.currentTime).toBe(el.duration - 1);
        expect(stops).toHaveLength(1);
    });

    test('playing again after a long pause starts the time again; moving on to the next video does not', () => {
        el.paused = true;
        timer.paused(el);
        setSystemTime((now += 60 * MINUTE));
        el.paused = false;
        timer.played();
        expect(timer.isStopping()).toBe(false);

        setSystemTime((now += 20 * MINUTE));
        el.ended = true;
        timer.paused(el);
        timer.played();
        expect(timer.isStopping()).toBe(true);
    });

    test('stops after hours too, and says so in hours', () => {
        minutes = 120;
        timer.touched();
        setSystemTime((now += 119 * MINUTE));
        expect(timer.isStopping()).toBe(false);
        setSystemTime((now += MINUTE));
        expect(timer.isStopping()).toBe(true);
        expect(stoppedText('1:23', 90)).toContain('90 min');
        expect(stoppedText('1:23', 360)).toContain('6 hours');
    });
});
