// Windows desktop mode: when it starts, and where it keeps its data. The tray itself only runs on Windows.
import { describe, expect, test }                     from 'bun:test';
import { desktopDataDir, isDesktopLaunch, trayMenu } from '../src/desktop/desktop.ts';

const EXE = 'C:\\Users\\someone\\Downloads\\utube-windows-x64.exe';

describe('desktop mode', () => {
    test('starts when the Windows exe is double-clicked, with no options', () => {
        expect(isDesktopLaunch([], {}, 'win32', EXE)).toBe(true);
    });

    test('starts when Windows starts it at sign-in, with --autostart alone', () => {
        expect(isDesktopLaunch(['--autostart'], {}, 'win32', EXE)).toBe(true);
        expect(isDesktopLaunch(['--autostart', '--port', '9000'], {}, 'win32', EXE)).toBe(false);
    });

    test('stays off with options, on other systems, and for Bun running the source', () => {
        expect(isDesktopLaunch(['--port', '9000'], {}, 'win32', EXE)).toBe(false);
        expect(isDesktopLaunch([], {}, 'linux', '/usr/local/bin/utube')).toBe(false);
        expect(isDesktopLaunch([], {}, 'darwin', '/usr/local/bin/utube')).toBe(false);
        expect(isDesktopLaunch([], {}, 'win32', 'C:\\Users\\someone\\.bun\\bin\\bun.exe')).toBe(false);
    });

    test('UTUBE_DESKTOP turns it on from source, or off for the exe', () => {
        expect(isDesktopLaunch([], { UTUBE_DESKTOP: '1' }, 'win32', 'C:\\bun\\bun.exe')).toBe(true);
        expect(isDesktopLaunch([], { UTUBE_DESKTOP: '0' }, 'win32', EXE)).toBe(false);
        expect(isDesktopLaunch([], { UTUBE_DESKTOP: '1' }, 'linux', '/usr/bin/bun')).toBe(false);
    });

    test('keeps its data under Local AppData, or beside the exe when a data folder is there', () => {
        const env = { LOCALAPPDATA: 'C:\\Users\\someone\\AppData\\Local' };
        expect(desktopDataDir(EXE, env, () => false)).toBe('C:\\Users\\someone\\AppData\\Local\\uTube');
        expect(desktopDataDir(EXE, env, (d) => d === 'C:\\Users\\someone\\Downloads\\data')).toBe(
            'C:\\Users\\someone\\Downloads\\data',
        );
    });

    test("passes over a data folder beside the exe on a network share, where its database can't be locked", () => {
        const env = { LOCALAPPDATA: 'C:\\Users\\someone\\AppData\\Local' };
        const exe = '\\\\nas\\share\\utube.exe';
        expect(desktopDataDir(exe, env, () => true)).toBe('C:\\Users\\someone\\AppData\\Local\\uTube');
    });

    test("labels the tray's menu in the app's languages, and in English for any other", () => {
        expect(trayMenu('vi-VN').quit).toBe('Thoát');
        expect(trayMenu('zh-TW').open).toBe('開啟 μTube');
        expect(trayMenu('de').startWithWindows).toBe('Mit Windows starten');
        expect(trayMenu('xx-YY')).toEqual({
            open:             'Open μTube',
            settings:         'Settings…',
            startWithWindows: 'Start with Windows',
            openLogs:         'Open log folder',
            quit:             'Quit',
        });
    });
});
