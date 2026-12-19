// Windows desktop mode: μTube.exe double-clicked, with no options, runs without a console, as an icon in the
// notification area (the tray) that opens μTube in the browser. Everything else (the NAS, Docker, Linux, macOS, and
// Windows with options) runs as before.
import { dlopen, ptr }                            from 'bun:ffi';
import type { ConvertFns }                        from 'bun:ffi';
import fs                                         from 'node:fs';
import os                                         from 'node:os';
import path                                       from 'node:path';
import trayIcon                                   from '../../web/icons/utube.ico' with { type: 'file' };
import { logger }                                 from '../log.ts';
import { TRAY_WORKER }                            from '../workers.ts';
import { registerAutostart, registeredAutostart } from './autostart.ts';
import { modernControls }                         from './modern.ts';
import { TRAY_CLASS, WM_APP_OPEN, WM_APP_REMOVE } from './windows.ts';
import type { TrayEvent, TrayInit, TrayMenu }     from './windows.ts';
import { MESSAGES }                               from '../i18n/catalogs.ts';
import { languageOfTag }                          from '../i18n/languages.ts';

import { lanAddresses, readServerSettings, writeServerSettings } from './server-settings.ts';
import type { DesktopControl, ServerState, ServerUpdate }        from './server-settings.ts';

const log = logger('desktop');

/** The folder for μTube's data in desktop mode, under %LOCALAPPDATA%, unless a portable `data` folder is beside it. */
const APP_FOLDER = 'uTube';

/** What "Start with Windows" adds to the command: desktop mode, staying in the tray without opening the browser. */
export const AUTOSTART_FLAG = '--autostart';

/**
 * Whether this start is desktop mode: on Windows, from a compiled μTube.exe (not Bun running the source), with no
 * command-line options (or only --autostart, as Windows starts it at sign-in). UTUBE_DESKTOP=1 forces it (to try from
 * source), UTUBE_DESKTOP=0 turns it off.
 *
 * @param {string[]}          argv     The command-line arguments
 * @param {NodeJS.ProcessEnv} env      The environment
 * @param {string}            platform The operating system, as process.platform gives it
 * @param {string}            execPath The running program
 *
 * @return {boolean}
 */
export function isDesktopLaunch(
    argv: string[],
    env: NodeJS.ProcessEnv,
    platform: string,
    execPath: string,
): boolean {
    const plain = argv.length === 0 || (argv.length === 1 && argv[0] === AUTOSTART_FLAG);

    if (env.UTUBE_DESKTOP === '0' || platform !== 'win32' || !plain) {
        return false;
    }

    return env.UTUBE_DESKTOP === '1' || !/^bun(\.exe)?$/i.test(path.win32.basename(execPath));
}

/**
 * Where desktop mode keeps its data: a `data` folder beside the exe when there is one (a portable copy, on a USB stick
 * say), otherwise %LOCALAPPDATA%\uTube, which stays put wherever the exe is moved to. A `data` folder on a network
 * path (\\server\share\...) is passed over: its database can't be locked there.
 *
 * @param {string}                    execPath The running program
 * @param {NodeJS.ProcessEnv}         env      The environment
 * @param {(dir: string) => boolean}  isDir    Whether a folder exists
 *
 * @return {string}
 */
export function desktopDataDir(execPath: string, env: NodeJS.ProcessEnv, isDir: (dir: string) => boolean): string {
    const portable = path.win32.join(path.win32.dirname(execPath), 'data');

    if (!portable.startsWith('\\\\') && isDir(portable)) {
        return portable;
    }

    const base = env.LOCALAPPDATA ?? path.win32.join(env.USERPROFILE ?? 'C:\\', 'AppData', 'Local');

    return path.win32.join(base, APP_FOLDER);
}

/**
 * The tray menu's labels in one of the app's languages, English where it has none.
 *
 * @param {string} language A language code from languages.ts ("vi", "zh-Hant"), or a BCP 47 tag ("vi-VN")
 *
 * @return {TrayMenu}
 */
export function trayMenu(language: string): TrayMenu {
    const code     = languageOfTag(language)?.code ?? 'en';
    const messages = { ...MESSAGES.en, ...MESSAGES[code] } as Record<string, string>;

    return {
        open:             messages['tray.open']!,
        settings:         messages['tray.settings']!,
        startWithWindows: messages['tray.startWithWindows']!,
        openLogs:         messages['tray.openLogs']!,
        quit:             messages['tray.quit']!,
    };
}

/**
 * Windows' display language, as a BCP 47 tag ("vi-VN"), or "en" when it can't be read.
 *
 * @return {string}
 */
export function windowsLanguage(): string {
    try {
        const kernel32 = dlopen('kernel32.dll', {
            GetUserDefaultUILanguage: { args: [], returns: 'u16' },
            LCIDToLocaleName:         { args: ['u32', 'ptr', 'i32', 'u32'], returns: 'i32' },
        }).symbols;
        const name   = new Uint16Array(85); // LOCALE_NAME_MAX_LENGTH
        const length = kernel32.LCIDToLocaleName(kernel32.GetUserDefaultUILanguage(), ptr(name), name.length, 0);

        return length > 1 ? String.fromCharCode(...name.subarray(0, length - 1)) : 'en';
    } catch {
        return 'en';
    }
}

/**
 * A NUL-terminated UTF-16 copy of a string, as Windows' W functions take them.
 *
 * @param {string} s The string
 *
 * @return {Buffer}
 */
function wide(s: string): Buffer {
    return Buffer.from(`${s}\0`, 'utf16le');
}

/** The user32 functions the main thread needs. */
const USER32 = {
    FindWindowW:              { args: ['ptr', 'ptr'], returns: 'ptr' },
    PostMessageW:             { args: ['ptr', 'u32', 'u64', 'i64'], returns: 'i32' },
    GetWindowThreadProcessId: { args: ['ptr', 'ptr'], returns: 'u32' },
    AllowSetForegroundWindow: { args: ['u32'], returns: 'i32' },
    MessageBoxW:              { args: ['ptr', 'ptr', 'ptr', 'u32'], returns: 'i32' },
} as const;
let user32: ConvertFns<typeof USER32> | undefined;

/**
 * The user32 functions, loaded on first use (only ever on Windows).
 *
 * @return {ConvertFns<typeof USER32>}
 */
function u32(): ConvertFns<typeof USER32> {
    user32 ??= dlopen('user32.dll', USER32).symbols;

    return user32;
}

/**
 * When μTube is already running in desktop mode, asks it to open the browser (letting it come to the front) and
 * returns true; this copy should then simply exit.
 *
 * @return {boolean}
 */
export function signalRunningCopy(): boolean {
    const U         = u32();
    const className = wide(TRAY_CLASS);
    const hwnd      = U.FindWindowW(ptr(className), null);

    if (!hwnd) {
        return false;
    }

    const pid = new Uint32Array(1);

    U.GetWindowThreadProcessId(hwnd, ptr(pid));
    // This copy was started by the user, so it may hand the foreground on; the running one may not take it itself.
    U.AllowSetForegroundWindow(pid[0]!);

    return U.PostMessageW(hwnd, WM_APP_OPEN, 0, 0) !== 0;
}

/**
 * Shows an error in a message box: in desktop mode there's no console to print it to.
 *
 * @param {string} text What went wrong
 *
 * @return {void}
 */
export function showError(text: string): void {
    modernControls();

    const body  = wide(text);
    const title = wide('μTube');

    u32().MessageBoxW(null, ptr(body), ptr(title), 0x10); // MB_OK | MB_ICONERROR
}

/** The tray icon, running on its own thread. */
export class Tray {
    private hwnd = 0;
    private readonly removed: Promise<void>;

    /**
     * Starts the tray worker; the icon appears once it reports ready.
     *
     * @param {Omit<TrayInit, 'iconFile'>} init   What it shows, and where the browser goes
     * @param {() => void}                 onQuit Called when Quit is chosen from the menu
     */
    constructor(init: Omit<TrayInit, 'iconFile'>, onQuit: () => void) {
        // The cat, from the copy built into μTube: Windows loads icons only from files (or an exe's resources, which
        // Bun only writes when it builds on Windows).
        const iconFile = path.join(os.tmpdir(), 'utube-tray.ico');

        try {
            fs.writeFileSync(iconFile, fs.readFileSync(trayIcon));
        } catch (err) {
            log.warn('could not write the tray icon; using the generic one', { error: err });
        }

        const worker = new Worker(TRAY_WORKER);
        let resolve!: () => void;

        this.removed = new Promise<void>((r) => (resolve = r));
        worker.onerror = (e): void => {
            log.error('the tray icon failed', { error: e.message });
            resolve();
        };
        worker.onmessage = (e: MessageEvent<TrayEvent>): void => {
            const m = e.data;

            switch (m.type) {
                case 'ready':
                    this.hwnd = m.hwnd;
                    log.info('tray icon ready');

                    break;
                case 'opened':
                    if (!m.ok) {
                        log.warn('could not open the browser', { code: m.code });
                    }

                    break;
                case 'autostart':
                    if (m.ok) {
                        log.info(`start with Windows: ${m.on ? 'on' : 'off'}`);
                    } else {
                        log.warn('could not change starting with Windows', { on: m.on });
                    }

                    break;
                case 'quit':
                    onQuit();

                    break;
                case 'error':
                    log.error('the tray icon could not be set up', { step: m.step, code: m.code });

                    break;
                case 'removed':
                    worker.terminate();
                    resolve();

                    break;
            }
        };
        worker.postMessage({ ...init, iconFile } satisfies TrayInit);
    }

    /**
     * Removes the icon and stops the tray's thread; waits at most a second, so quitting never hangs on it.
     *
     * @return {Promise<void>}
     */
    async close(): Promise<void> {
        if (!this.hwnd) {
            return;
        }

        u32().PostMessageW(this.hwnd as never, WM_APP_REMOVE, 0, 0);
        await Promise.race([this.removed, Bun.sleep(1000)]);
    }
}

/**
 * Starts a new copy of μTube.exe, quietly (as at sign-in: no browser), as Explorer would: independent of this one,
 * which is about to exit.
 *
 * @return {boolean} Whether Windows started it
 */
export function relaunch(): boolean {
    const shell32 = dlopen('shell32.dll', {
        ShellExecuteW: { args: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'i32'], returns: 'ptr' },
    }).symbols;
    const verb = wide('open');
    const file = wide(process.execPath);
    const args = wide(AUTOSTART_FLAG);
    const dir  = wide(process.env.SystemRoot ?? 'C:\\Windows');

    return Number(shell32.ShellExecuteW(null, ptr(verb), ptr(file), ptr(args), ptr(dir), 1)) > 32;
}

/** What the Server section's control needs from the running μTube. */
export interface DesktopControlOptions {
    /** The data folder, holding server.json. */
    dataDir:    string;
    /** The port μTube is listening on now. */
    port:       () => number;
    /** Whether it's listening for other devices now. */
    lan:        boolean;
    /** The command that starts it with Windows; absent when it can't be (Bun running the source). */
    autostart?: string;
    /** Restarts μTube on the saved settings; absent when it can't (Bun running the source). */
    restart?:   () => void;
    /** Reads and changes the Start with Windows entry (the registry, unless testing). */
    registry?:  { get: () => string | null; set: (command: string | null) => boolean };
}

/**
 * The admin page's Server section: reads and saves server.json and Start with Windows, and restarts μTube (once,
 * half a second after answering, so the page gets its answer) when the port or network setting changes.
 *
 * @param {DesktopControlOptions} options What it needs from the running μTube
 *
 * @return {DesktopControl}
 */
export function desktopControl(options: DesktopControlOptions): DesktopControl {
    const registry = options.registry ?? { get: registeredAutostart, set: registerAutostart };
    let restarting = false;

    const state = (): ServerState => ({
        ...readServerSettings(options.dataDir),
        runningPort: options.port(),
        runningLan:  options.lan,
        addresses:   lanAddresses(),
        autostart:   options.autostart ? registry.get() !== null : null,
    });

    return {
        state,
        update(patch, autostart): ServerUpdate {
            const next = { ...readServerSettings(options.dataDir), ...patch };

            writeServerSettings(options.dataDir, next);

            if (autostart !== undefined && options.autostart) {
                if (!registry.set(autostart ? options.autostart : null)) {
                    throw new Error('could not change starting with Windows');
                }

                log.info(`start with Windows: ${autostart ? 'on' : 'off'}`);
            }

            // Only for a change to these: on another port because the usual one was taken, starting with Windows alone
            // needs no restart.
            const asked   = patch.port !== undefined || patch.lan !== undefined;
            const changed = asked && (next.port !== options.port() || next.lan !== options.lan);

            if (changed && options.restart && !restarting) {
                restarting = true;
                log.info('restarting for new server settings', { port: next.port, lan: next.lan });
                setTimeout(options.restart, 500);
            }

            return { ...state(), restarting: changed && !!options.restart };
        },
    };
}
