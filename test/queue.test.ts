import { beforeEach, expect, test }        from 'bun:test';
import { dequeue, Detour, enqueue, queue } from '../web/app/queue.ts';
import type { VideoItem }                  from '../web/app/api.ts';

const video = (id: string): VideoItem => ({ type: 'video', id, title: id });
const ids   = () => queue.value.map((v) => v.id);

beforeEach(() => (queue.value = []));

test('videos are added in front or behind, each only once, and taken out', () => {
    enqueue(video('a'), 'last');
    enqueue(video('b'), 'last');
    enqueue(video('c'), 'next');
    expect(ids()).toEqual(['c', 'a', 'b']);
    enqueue(video('b'), 'next');
    expect(ids()).toEqual(['b', 'c', 'a']);
    dequeue('c');
    dequeue('unknown');
    expect(ids()).toEqual(['b', 'a']);
});

test('after the queue comes what it interrupted, however many videos it had', () => {
    const detour = new Detour<string>();

    expect(detour.back('p1')).toBeUndefined();
    detour.enter('p1', 'q1', 'p2'); // in a playlist, p2 would have been next
    expect(detour.back('q1')).toBe('p2');
    detour.enter('q1', 'q2');
    expect(detour.back('q2')).toBe('p2');
    expect(detour.back('other')).toBeUndefined(); // opened something else meanwhile
    detour.enter('other', 'q3');
    expect(detour.back('q3')).toBeUndefined();
});
