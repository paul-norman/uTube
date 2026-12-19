import { describe, expect, test } from 'bun:test';
import { playOrder }              from '../web/app/util.ts';

describe('shuffled playlists', () => {
    const ids     = Array.from({ length: 40 }, (_, i) => `video${String(i).padStart(6, '0')}`);
    const pl      = { id: 'my-watch-later', order: 'shuffle', seed: `k3x9q.${ids[7]}` } as const;
    const ordered = (list: string[]) => playOrder(list, pl).map((i) => list[i]!);

    test('every video once, starting with the one that was playing, differently for each seed', () => {
        const order = ordered(ids);

        expect(order[0]).toBe(ids[7]!);
        expect([...order].sort()).toEqual(ids);
        expect(order).not.toEqual(ids);
        expect(playOrder(ids, { ...pl, seed: `other.${ids[7]}` })).not.toEqual(playOrder(ids, pl));
    });

    test('removing videos (once watched, say) leaves the rest in the same order', () => {
        const gone = new Set([ids[7]!, ids[20]!, ids[31]!]);

        expect(ordered(ids.filter((id) => !gone.has(id)))).toEqual(ordered(ids).filter((id) => !gone.has(id)));
    });
});
