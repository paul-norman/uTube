// The days of the subscriptions feed, each played as a playlist of its own: /playlist?list=day-2026-12-20. Nothing is
// stored: a day's videos are those the feed has from that date, in the viewer's time zone.
import type { FeedDay } from '../../src/subscriptions/service.ts';
import { q }            from './api.ts';

/** One day of the feed, and the nearest days before and after it that have something to show. */
export type Day = FeedDay & { next?: string; older?: string; newer?: string };

/**
 * A moment's date here, as YYYY-MM-DD.
 *
 * @param {Date} [when=new Date()] The moment
 *
 * @return {string}
 */
export const dateKey = (when = new Date()): string =>
    [when.getFullYear(), when.getMonth() + 1, when.getDate()].map((n) => String(n).padStart(2, '0')).join('-');

/**
 * `day-2026-12-20` → the date, or null for any other playlist.
 *
 * @param {string | undefined} list The `list` parameter
 *
 * @return {string | null}
 */
export const dayOfList = (list: string | undefined): string | null =>
    /^day-(\d{4}-\d{2}-\d{2})$/.exec(list ?? '')?.[1] ?? null;

/**
 * The playlist of a day.
 *
 * @param {string} date The date (YYYY-MM-DD)
 *
 * @return {string}
 */
export const dayList = (date: string): string => `day-${date}`;

/** This browser's time zone, for the API. */
const zone = (): string => `tz=${q(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')}`;

/**
 * The API path of the feed by day.
 *
 * @param {string} [next] The previous page's `next`
 *
 * @return {string}
 */
export const daysPath = (next?: string): string => `/feed/days?${zone()}${next ? `&next=${q(next)}` : ''}`;

/**
 * The API path of one day.
 *
 * @param {string}           date      The date (YYYY-MM-DD)
 * @param {string}           [next]    The previous page's `next`
 * @param {Iterable<string>} [keep=[]] Videos to keep in it although they've been watched
 *
 * @return {string}
 */
export function dayPath(date: string, next?: string, keep: Iterable<string> = []): string {
    const kept = [...keep].join(',');

    return `/feed/days/${date}?${zone()}${next ? `&next=${q(next)}` : ''}${kept ? `&keep=${kept}` : ''}`;
}
