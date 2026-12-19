// Windows desktop mode: when it starts, and where it keeps its data. The tray itself only runs on Windows.
import { describe, expect, test }                                    from 'bun:test';
import fs                                                            from 'node:fs';
import os                                                            from 'node:os';
import path                                                          from 'node:path';
import { desktopControl, desktopDataDir, isDesktopLaunch, trayMenu } from '../src/desktop/desktop.ts';
import { lanAddresses, parseServerSettings, readServerSettings }     from '../src/desktop/server-settings.ts';
import { ServerSettingsError, writeServerSettings }                  from '../src/desktop/server-settings.ts';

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

describe('server settings', () => {
    /** A data folder of its own for each test. */
    const tempDir = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'utube-server-'));

    test('start from the defaults, keep what is saved, and survive a damaged file', () => {
        const dir = tempDir();

        try {
            expect(readServerSettings(dir)).toEqual({ port: 8095, lan: false });
            writeServerSettings(dir, { port: 9000, lan: true });
            expect(readServerSettings(dir)).toEqual({ port: 9000, lan: true });
            fs.writeFileSync(path.join(dir, 'server.json'), '{ not json');
            expect(readServerSettings(dir)).toEqual({ port: 8095, lan: false });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('refuse ports out of range and values of the wrong kind', () => {
        expect(parseServerSettings({ port: 9000 })).toEqual({ port: 9000 });
        expect(parseServerSettings({ lan: true })).toEqual({ lan: true });

        for (const bad of [{ port: 0 }, { port: 65536 }, { port: 80.5 }, { port: '9000' }, { lan: 1 }, [], null]) {
            expect(() => parseServerSettings(bad)).toThrow(ServerSettingsError);
        }
    });

    test("list this computer's network addresses, without loopback or link-local ones", () => {
        const nic = (address: string, internal = false) => ({
            address,
            internal,
            family:  'IPv4' as const,
            netmask: '255.255.255.0',
            mac:     '00:00:00:00:00:00',
            cidr:    null,
        });

        expect(
            lanAddresses({
                lo:   [nic('127.0.0.1', true)],
                eth0: [nic('192.168.1.20'), nic('169.254.3.4')],
                wifi: [nic('192.168.1.20'), nic('10.0.0.5')],
            }),
        ).toEqual(['192.168.1.20', '10.0.0.5']);
    });

    test('saving restarts μTube once, and only for a new port or network setting', async () => {
        const dir                = tempDir();
        const restarts: number[] = [];
        let entry: string | null = null;

        try {
            const control = desktopControl({
                dataDir:   dir,
                port:      () => 8095,
                lan:       false,
                autostart: '"C:\\uTube\\utube.exe" --autostart',
                restart:   () => restarts.push(Date.now()),
                registry:  { get: () => entry, set: (c) => ((entry = c), true) },
            });

            expect(control.update({}, true).restarting).toBe(false);
            expect(entry as string | null).toBe('"C:\\uTube\\utube.exe" --autostart');
            expect(control.state().autostart).toBe(true);
            expect(control.update({ port: 8095 }).restarting).toBe(false);

            const fallback = desktopControl({
                dataDir:   dir,
                port:      () => 8096, // 8095 was taken
                lan:       false,
                autostart: 'utube.exe',
                restart:   () => restarts.push(Date.now()),
                registry:  { get: () => entry, set: () => true },
            });

            expect(fallback.update({}, true).restarting).toBe(false);
            expect(fallback.update({ port: 8095 }).restarting).toBe(true);
            expect(control.update({ port: 9000 }).restarting).toBe(true);
            expect(control.update({ lan: true }).restarting).toBe(true);
            expect(readServerSettings(dir)).toEqual({ port: 9000, lan: true });
            await Bun.sleep(700);
            expect(restarts.length).toBe(2); // one each
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
