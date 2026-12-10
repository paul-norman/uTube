import { afterAll, describe, expect, test } from 'bun:test';
import fs                                   from 'node:fs';
import os                                   from 'node:os';
import path                                 from 'node:path';
import { loadConfig }                       from '../src/config.ts';
import { openDatabase, problemStore }       from '../src/db/db.ts';
import {
    closeLogFile,
    keepProblemsIn,
    logFile,
    logger,
    recentProblems,
    setLogFile,
    setLogLevel,
} from '../src/log.ts';

test('recent problems keep warnings and errors without what was watched', () => {
    setLogLevel('error'); // keep the test output quiet; problems are kept whatever the level

    const log = logger('test');

    log.info('not a problem', { videoId: 'dQw4w9WgXcQ' });
    log.warn('plain source marked broken for this video', {
        videoId: 'dQw4w9WgXcQ',
        why:     'HTTP 403 at https://rr3---sn-x.googlevideo.com/videoplayback?id=abc&n=xyz',
    });
    log.error('could not load dQw4w9WgXcQ details', { minutes: 15 });

    const [newest, older] = recentProblems();

    setLogLevel('info');
    expect(newest).toMatchObject({
        level:   'error',
        scope:   'test',
        message: 'could not load … details',
        details: 'minutes=15',
    });
    expect(older!.message).toBe('plain source marked broken for this video');
    expect(older!.details).toBe('why="HTTP 403 at https://rr3---sn-x.googlevideo.com/…"');
    expect(JSON.stringify(recentProblems())).not.toContain('dQw4w9WgXcQ');
    expect(recentProblems().some((p) => p.message === 'not a problem')).toBe(false);
});

describe('the log file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'utube-log-'));

    afterAll(() => {
        closeLogFile(); // Windows can't delete a folder with an open file in it
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test('--log-file is inside the data directory unless absolute; --log-file-full is off by default', () => {
        // path.resolve gives the same paths on Windows, where they gain a drive letter.
        expect(loadConfig(['--data-dir', '/srv/utube', '--log-file', 'logs/utube.log'], {})).toMatchObject({
            logFile:     path.resolve('/srv/utube/logs/utube.log'),
            logFileFull: false,
        });
        expect(loadConfig([], { UTUBE_LOG_FILE: '/var/log/u.log', UTUBE_LOG_FILE_FULL: '1' })).toMatchObject({
            logFile:     path.resolve('/var/log/u.log'),
            logFileFull: true,
        });
        expect(loadConfig([], {}).logFile).toBeUndefined();
    });

    test('it leaves out what was watched unless full, and rolls over when it grows too big', () => {
        const file = path.join(dir, 'logs', 'utube.log');
        const log  = logger('test');

        setLogLevel('error');
        setLogFile(file, false, 400);
        log.error('could not load dQw4w9WgXcQ details', { videoId: 'dQw4w9WgXcQ', status: 502 });

        let text = fs.readFileSync(file, 'utf8');

        expect(text).toContain('ERROR [test] could not load … details status=502');
        expect(text).not.toContain('dQw4w9WgXcQ');
        log.error('request failed', { path: '/api/v0/manifest/zzzzzzzzzz1', status: 503 });
        expect(fs.readFileSync(file, 'utf8')).toContain('request failed path=/api/v0/manifest/… status=503');

        setLogFile(file, true, 400);
        log.error('could not load dQw4w9WgXcQ details', { videoId: 'dQw4w9WgXcQ' });
        text = fs.readFileSync(file, 'utf8');
        expect(text).toContain('videoId=dQw4w9WgXcQ');
        expect(logFile()).toEqual({ path: file, full: true });

        for (let i = 0; i < 5; i++) {
            log.error(`filler line ${i} ${'x'.repeat(60)}`);
        }

        setLogLevel('info');
        expect(fs.existsSync(`${file}.1`)).toBe(true);
        expect(fs.statSync(file).size).toBeLessThanOrEqual(400);
    });

    test('recent problems are kept in the database across restarts, the last 50 only', () => {
        const dbFile = path.join(dir, 'utube.db');
        const first  = openDatabase(dbFile);

        keepProblemsIn(problemStore(first));
        setLogLevel('error');

        const log = logger('test');

        for (let i = 0; i < 60; i++) {
            log.warn(`warning ${i}`);
        }

        setLogLevel('info');
        first.close();

        const second = openDatabase(dbFile);
        const kept   = problemStore(second).load(100);

        second.close();
        expect(kept.length).toBe(50);
        expect(kept.at(-1)!.message).toBe('warning 59');
    });
});
