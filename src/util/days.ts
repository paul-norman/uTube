// Days as a viewer has them: dates (YYYY-MM-DD) in their own time zone, which needn't be the server's.

const formatters = new Map<string, Intl.DateTimeFormat>();

/** The most time zones whose formatter is kept (there are about 600 names, and any offset). */
const MAX_FORMATTERS = 50;

/**
 * Formats moments as dates in a time zone.
 *
 * @param {string} tz The time zone
 *
 * @return {Intl.DateTimeFormat}
 *
 * @throws {RangeError} When there's no such time zone
 */
function formatter(tz: string): Intl.DateTimeFormat {
    let f = formatters.get(tz);

    if (!f) {
        f = new Intl.DateTimeFormat('en', {
            timeZone: tz,
            calendar: 'gregory',
            year:     'numeric',
            month:    '2-digit',
            day:      '2-digit',
        });

        if (formatters.size >= MAX_FORMATTERS) {
            formatters.clear();
        }

        formatters.set(tz, f);
    }

    return f;
}

/**
 * Whether a time zone is known: a name (Europe/London) or an offset (+01:00).
 *
 * @param {string} tz The time zone
 *
 * @return {boolean}
 */
export function isTimeZone(tz: string): boolean {
    try {
        formatter(tz);

        return true;
    } catch {
        return false;
    }
}

/**
 * Whether a text is a date that exists, as YYYY-MM-DD.
 *
 * @param {string} date The text
 *
 * @return {boolean}
 */
export function isDay(date: string): boolean {
    const ms = /^[12]\d{3}-\d{2}-\d{2}$/.test(date) ? Date.parse(`${date}T00:00:00Z`) : NaN;

    return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(date);
}

/**
 * The date of a moment in a time zone.
 *
 * @param {number} ms The moment
 * @param {string} tz The time zone
 *
 * @return {string}
 */
export function localDay(ms: number, tz: string): string {
    const parts = formatter(tz).formatToParts(ms);
    const part  = (type: string) => parts.find((p) => p.type === type)!.value;

    return `${part('year')}-${part('month')}-${part('day')}`;
}

const HOUR = 3_600_000;

/**
 * When a date starts in a time zone: usually midnight, but the clocks may change then.
 *
 * @param {number} utc The date's midnight in UTC
 * @param {string} tz  The time zone
 *
 * @return {number}
 */
function dayStart(utc: number, tz: string): number {
    const date = new Date(utc).toISOString().slice(0, 10);
    // No time zone is further than this from UTC.
    let before = utc - 24 * HOUR;
    let from   = utc + 24 * HOUR;

    while (from - before > 1) {
        const mid = Math.floor((before + from) / 2);

        if (localDay(mid, tz) >= date) {
            from = mid;
        } else {
            before = mid;
        }
    }

    return from;
}

/**
 * When a date starts and ends in a time zone (23 or 25 hours apart when the clocks change).
 *
 * @param {string} date The date (YYYY-MM-DD)
 * @param {string} tz   The time zone
 *
 * @return {[number, number]} Its first moment, and the next date's
 */
export function dayRange(date: string, tz: string): [number, number] {
    const utc = Date.parse(`${date}T00:00:00Z`);

    return [dayStart(utc, tz), dayStart(utc + 24 * HOUR, tz)];
}
