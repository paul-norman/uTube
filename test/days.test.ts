import { expect, test } from 'bun:test';

import { dayRange, isDay, isTimeZone, localDay } from '../src/util/days.ts';

import { dateKey, dayOfList } from '../web/app/days.ts';
import { fmtDay }             from '../web/app/i18n.ts';

const HOUR = 3_600_000;

test('a day starts at midnight in its own time zone, and is an hour shorter or longer when the clocks change', () => {
    const hours = (date: string, tz: string) => {
        const [from, to] = dayRange(date, tz);

        return [new Date(from).toISOString(), (to - from) / HOUR];
    };

    expect(hours('2026-12-20', 'UTC')).toEqual(['2026-12-20T00:00:00.000Z', 24]);
    expect(hours('2026-07-01', 'Europe/London')).toEqual(['2026-06-30T23:00:00.000Z', 24]);
    expect(hours('2026-03-29', 'Europe/London')).toEqual(['2026-03-29T00:00:00.000Z', 23]);
    expect(hours('2026-10-25', 'Europe/London')).toEqual(['2026-10-24T23:00:00.000Z', 25]);
    expect(hours('2026-12-20', 'Pacific/Kiritimati')).toEqual(['2026-12-19T10:00:00.000Z', 24]);
    expect(hours('2026-12-20', '-05:00')).toEqual(['2026-12-20T05:00:00.000Z', 24]);
    expect(localDay(Date.parse('2026-12-20T23:30:00Z'), 'Asia/Ho_Chi_Minh')).toBe('2026-12-21');
});

test('only real dates and time zones are taken', () => {
    expect(['2026-12-20', '2028-02-29'].every(isDay)).toBe(true);
    expect(['2026-02-30', '2026-13-01', '20261220', 'today', ''].some(isDay)).toBe(false);
    expect(['Europe/London', 'UTC', '+05:30'].every(isTimeZone)).toBe(true);
    expect(['Mars/Base', '', '+99:00'].some(isTimeZone)).toBe(false);
});

test('a day is a playlist of its own, named after how long ago it was', () => {
    const now = new Date(2026, 11, 20, 0, 5);

    expect(dateKey(now)).toBe('2026-12-20');
    expect(dayOfList('day-2026-12-20')).toBe('2026-12-20');
    expect(dayOfList('my-12')).toBeNull();
    expect(dayOfList(undefined)).toBeNull();
    expect(fmtDay('2026-12-20', now)).toBe('Today');
    expect(fmtDay('2026-12-19', now)).toBe('Yesterday');
    expect(fmtDay('2026-12-18', now)).toBe('Friday, December 18');
    expect(fmtDay('2025-12-18', now)).toBe('Thursday, December 18, 2025');
});
