import { expect, test } from 'bun:test';
import { watchPauses }  from '../web/app/play-log.ts';

test('a pause is told apart: by μTube, by the phone or browser, or at the end', () => {
    const el = {
        paused: false,
        ended:  false,
        pause() {
            this.paused = true;
        },
    };
    const own    = el.pause;
    const pauses = watchPauses(el);

    el.pause();
    expect(el.paused).toBe(true);
    expect(pauses.who()).toBe('by μTube or its controls');

    el.paused = false; // plays again, until the phone stops it
    el.paused = true;
    expect(pauses.who()).toBe('BY THE PHONE OR BROWSER');

    el.pause(); // already paused: no pause event follows, so the next one isn't put down to it
    expect(pauses.who()).toBe('BY THE PHONE OR BROWSER');

    el.ended = true;
    expect(pauses.who()).toBe('at its end');

    pauses.stop();
    expect(el.pause).toBe(own);
});
