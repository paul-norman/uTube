import { describe, expect, test } from 'bun:test';

import { cleanTitle, segmentsFor, type RawSegment } from '../src/community/community.ts';

/**
 * A SponsorBlock segment for tests.
 *
 * @param {string}                   category   Its category
 * @param {RawSegment['actionType']} actionType Its action
 * @param {number}                   a          Its start (seconds)
 * @param {number}                   b          Its end (seconds)
 *
 * @return {RawSegment}
 */
const seg = (category: string, actionType: RawSegment['actionType'], a: number, b: number): RawSegment => ({
    category,
    actionType,
    segment: [a, b],
    UUID:    'x',
});

describe('SponsorBlock segments', () => {
    const raw = [
        seg('outro', 'skip', 226, 234),
        seg('sponsor', 'skip', 30, 60),
        seg('sponsor', 'mute', 90, 95),
        seg('selfpromo', 'skip', 100, 110),
        seg('exclusive_access', 'full', 0, 0),
        seg('poi_highlight', 'poi', 120, 120),
    ];

    test('defaults: only sponsors, skipped (or muted when submitted as mute), in time order', () => {
        expect(
            segmentsFor(raw, {
                sponsor:          'skip',
                selfpromo:        'ignore',
                outro:            'ignore',
                exclusive_access: 'ignore',
                poi_highlight:    'ignore',
            }),
        ).toEqual([
            { category: 'sponsor', action: 'skip', start: 30, end: 60 },
            { category: 'sponsor', action: 'mute', start: 90, end: 95 },
        ]);
    });

    test('show, mute, labels and highlights', () => {
        const out = segmentsFor(raw, {
            sponsor:          'show',
            selfpromo:        'mute',
            outro:            'skip',
            exclusive_access: 'show',
            poi_highlight:    'show',
        });

        expect(out.map((s) => `${s.category}:${s.action}`)).toEqual([
            'exclusive_access:label',
            'sponsor:show',
            'sponsor:show',
            'selfpromo:mute',
            'poi_highlight:highlight',
            'outro:skip',
        ]);
    });
});

describe('DeArrow titles', () => {
    test('drops the ">" keep-as-typed markers', () => {
        expect(cleanTitle('>iPhone review: the >USB-C one')).toBe('iPhone review: the USB-C one');
        expect(cleanTitle('5 > 4, honestly')).toBe('5 > 4, honestly');
    });
});
