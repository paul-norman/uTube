// One line per event on stdout: `<ISO time> <LEVEL> [scope] message key=value ...`
// Plain text so a NAS management page (or `tail`) can show it as-is. Optionally the same lines also go to a file
// (--log-file), which rolls over at 10 MB; it leaves out what anyone watched unless --log-file-full says otherwise.
import fs   from 'node:fs';
import path from 'node:path';

/** How serious a log line is. */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** Extra details for a log line. */
type Fields = Record<string, unknown>;

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

let threshold = RANK.info;

/**
 * Sets the least serious level that is printed (warnings and errors are kept for the status page whatever it is).
 *
 * @param {LogLevel} level The level
 *
 * @return {void}
 */
export function setLogLevel(level: LogLevel): void {
    threshold = RANK[level];
}

/**
 * A field's value as it's printed: errors as their message, strings quoted, the rest as JSON.
 *
 * @param {unknown} value The value
 *
 * @return {string}
 */
function formatValue(value: unknown): string {
    if (value instanceof Error) {
        return JSON.stringify(value.message);
    }

    if (typeof value === 'string') {
        return /^[^\s"=]+$/.test(value) ? value : JSON.stringify(value);
    }

    return JSON.stringify(value);
}

/** The log file, when there is one. */
interface LogFile {
    path: string;
    fd:   number;
    /** Bytes written so far (it rolls over at FILE_MAX_BYTES). */
    size: number;
    /** Keep what was watched (video IDs, URLs, searches) in it too. */
    full: boolean;
    /** Its size before it's rolled over. */
    max:  number;
}

/** Whether the log also goes to standard output (not when there is no console, as in Windows desktop mode). */
let toConsole = true;

/**
 * Turns writing the log to standard output on or off: the log file, when there is one, is kept either way.
 *
 * @param {boolean} on Writes to standard output
 *
 * @return {void}
 */
export function setConsoleOutput(on: boolean): void {
    toConsole = on;
}

/** The log file's size before it's renamed to <file>.1 (replacing the previous one) and started again. */
const FILE_MAX_BYTES = 10 * 1024 * 1024;
let file: LogFile | undefined;

/**
 * Also writes the log to a file (created with its folder if need be), appending to what's there.
 *
 * @param {string}  target                   Where
 * @param {boolean} full                     Keep what was watched in it too
 * @param {number}  [maxBytes=FILE_MAX_BYTES] Its size before it's rolled over
 *
 * @return {void}
 *
 * @throws {Error} When the file can't be opened
 */
export function setLogFile(target: string, full: boolean, maxBytes = FILE_MAX_BYTES): void {
    fs.mkdirSync(path.dirname(target), { recursive: true });

    const fd = fs.openSync(target, 'a', 0o600);

    if (file) {
        fs.closeSync(file.fd);
    }

    file = { path: target, fd, size: fs.fstatSync(fd).size, full, max: maxBytes };
}

/**
 * Stops writing the log to its file and closes it (Windows can't delete or move a file that is open).
 *
 * @return {void}
 */
export function closeLogFile(): void {
    if (file) {
        fs.closeSync(file.fd);
    }

    file = undefined;
}

/**
 * The log file and whether it keeps what was watched (admin status page), or null when there's none.
 *
 * @return {{ path: string; full: boolean } | null}
 */
export function logFile(): { path: string; full: boolean } | null {
    return file ? { path: file.path, full: file.full } : null;
}

/**
 * Appends a line to the log file, rolling it over first if it would pass FILE_MAX_BYTES. A failure (a full disk) stops
 * the file rather than the server.
 *
 * @param {string} line The line, without its newline
 *
 * @return {void}
 */
function writeToFile(line: string): void {
    if (!file) {
        return;
    }

    const bytes = Buffer.from(`${line}\n`);

    try {
        if (file.size > 0 && file.size + bytes.length > file.max) {
            fs.closeSync(file.fd);
            fs.renameSync(file.path, `${file.path}.1`);
            file.fd   = fs.openSync(file.path, 'a', 0o600);
            file.size = 0;
        }

        fs.writeSync(file.fd, bytes);
        file.size += bytes.length;
    } catch (err) {
        if (toConsole) {
            process.stdout.write(`log file stopped: ${err instanceof Error ? err.message : err}\n`);
        }

        file = undefined;
    }
}

/** A warning or error kept for the status page, with private details taken out. */
export interface Problem {
    at:      string;
    level:   'warn' | 'error';
    scope:   string;
    message: string;
    details: string;
}

/** Where the status page's problems are kept between restarts (the database), once it's open. */
export interface ProblemStore {
    /** The last ones kept, oldest first. */
    load(limit: number): Problem[];
    /** Keeps one more (and forgets all but the last `limit`). */
    add(problem: Problem, limit: number): void;
}

const PROBLEMS_KEPT       = 50;
const problems: Problem[] = [];
let store: ProblemStore | undefined;
/** Fields that would say what someone watched; left out of the admin page's list and the log file. */
const PRIVATE_FIELDS = new Set(['videoId', 'url', 'channelId', 'q', 'query']);

/**
 * Without URLs (they carry video IDs and signatures), video IDs in paths, and bare video IDs.
 *
 * @param {string} text The text
 *
 * @return {string}
 */
function scrub(text: string): string {
    return text
        .replace(/https?:\/\/([^/\s"]+)[^\s"]*/g, 'https://$1/…')
        // A video ID as part of a path (/api/v1/videos/…), whatever its letters.
        .replace(/(?<=\/)[\w-]{11}(?=[/?\s"]|$)/g, '…')
        .replace(/(?<![\w-])[\w-]{11}(?![\w-])(?=[^\w-]|$)/g, (m) =>
            /[A-Z]/.test(m) && /[a-z]/.test(m) && /\d|[-_]/.test(m) ? '…' : m,
        );
}

/**
 * A line's details without the fields that would say what someone watched, and with URLs and video IDs taken out.
 *
 * @param {Fields} [fields] The details
 *
 * @return {string}
 */
function privateDetails(fields?: Fields): string {
    return scrub(
        Object.entries(fields ?? {})
            .filter(([key, value]) => value !== undefined && !PRIVATE_FIELDS.has(key))
            .map(([key, value]) => `${key}=${formatValue(value)}`)
            .join(' '),
    );
}

/**
 * Keeps the status page's problems in a store from now on, so they outlive a restart: those from earlier runs come
 * first, then any logged before the store was ready.
 *
 * @param {ProblemStore} s The store
 *
 * @return {void}
 */
export function keepProblemsIn(s: ProblemStore): void {
    const early = problems.splice(0);

    try {
        problems.push(...s.load(PROBLEMS_KEPT));

        for (const p of early) {
            s.add(p, PROBLEMS_KEPT);
        }
    } catch {
        // The database refused: they stay in memory only.
    }

    problems.push(...early);
    problems.splice(0, Math.max(0, problems.length - PROBLEMS_KEPT));
    store = s;
}

/**
 * The last warnings and errors, newest first, without what anyone watched (admin status page).
 *
 * @return {Problem[]}
 */
export function recentProblems(): Problem[] {
    return [...problems].reverse();
}

/**
 * Prints a log line (if its level is high enough) and keeps warnings and errors for the status page.
 *
 * @param {LogLevel} level    How serious it is
 * @param {string}   scope    The part of μTube it's from
 * @param {string}   message  What happened
 * @param {Fields}   [fields] Extra details
 *
 * @return {void}
 */
function write(level: LogLevel, scope: string, message: string, fields?: Fields): void {
    const at = new Date().toISOString();

    if (level === 'warn' || level === 'error') {
        const problem: Problem = { at, level, scope, message: scrub(message), details: privateDetails(fields) };

        problems.push(problem);

        if (problems.length > PROBLEMS_KEPT) {
            problems.shift();
        }

        try {
            store?.add(problem, PROBLEMS_KEPT);
        } catch {
            // Kept in memory all the same.
        }
    }

    if (RANK[level] < threshold) {
        return;
    }

    const head = `${at} ${level.toUpperCase().padEnd(5)} [${scope}]`;
    let line   = `${head} ${message}`;

    if (fields) {
        for (const [key, value] of Object.entries(fields)) {
            if (value !== undefined) {
                line += ` ${key}=${formatValue(value)}`;
            }
        }
    }

    if (toConsole) {
        process.stdout.write(`${line}\n`);
    }

    if (file) {
        const details = privateDetails(fields);

        writeToFile(file.full ? line : `${head} ${scrub(message)}${details ? ` ${details}` : ''}`);
    }
}

/** Logs lines for one part of μTube. */
export interface Logger {
    debug(message: string, fields?: Fields): void;
    info(message: string, fields?: Fields): void;
    warn(message: string, fields?: Fields): void;
    error(message: string, fields?: Fields): void;
}

/**
 * A logger for one part of μTube.
 *
 * @param {string} scope Its name, shown on every line
 *
 * @return {Logger}
 */
export function logger(scope: string): Logger {
    return {
        debug: (m, f) => write('debug', scope, m, f),
        info:  (m, f) => write('info', scope, m, f),
        warn:  (m, f) => write('warn', scope, m, f),
        error: (m, f) => write('error', scope, m, f),
    };
}
