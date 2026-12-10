// Windows desktop mode's tray icon, on its own thread: a hidden window receives the icon's clicks, and its message
// loop blocks this thread. The main thread starts it with a TrayInit message; afterwards it can't message this worker
// (the loop never returns to the event loop), so it posts window messages to the hidden window instead, as a second
// copy of μTube does to ask for the browser (see desktop.ts).
//
// To the main thread: TrayEvent (windows.ts).
import { CFunction, JSCallback, dlopen, ptr }      from 'bun:ffi';
import { modernControls }                         from './modern.ts';
import { RUN_KEY, RUN_VALUE, TRAY_CLASS }         from './windows.ts';
import { WM_APP_OPEN, WM_APP_REMOVE }             from './windows.ts';
import type { TrayInit }                          from './windows.ts';

declare const self: Worker;

const user32 = dlopen('user32.dll', {
    RegisterClassExW: { args: ['ptr'], returns: 'u16' },
    CreateWindowExW: {
        args:    ['u32', 'ptr', 'ptr', 'u32', 'i32', 'i32', 'i32', 'i32', 'ptr', 'ptr', 'ptr', 'ptr'],
        returns: 'ptr',
    },
    DefWindowProcW:               { args: ['ptr', 'u32', 'u64', 'i64'], returns: 'i64' },
    GetMessageW:                  { args: ['ptr', 'ptr', 'u32', 'u32'], returns: 'i32' },
    TranslateMessage:             { args: ['ptr'], returns: 'i32' },
    DispatchMessageW:             { args: ['ptr'], returns: 'i64' },
    PostQuitMessage:              { args: ['i32'], returns: 'void' },
    DestroyWindow:                { args: ['ptr'], returns: 'i32' },
    CreatePopupMenu:              { args: [], returns: 'ptr' },
    AppendMenuW:                  { args: ['ptr', 'u32', 'u64', 'ptr'], returns: 'i32' },
    TrackPopupMenu:               { args: ['ptr', 'u32', 'i32', 'i32', 'i32', 'ptr', 'ptr'], returns: 'i32' },
    DestroyMenu:                  { args: ['ptr'], returns: 'i32' },
    SetForegroundWindow:          { args: ['ptr'], returns: 'i32' },
    PostMessageW:                 { args: ['ptr', 'u32', 'u64', 'i64'], returns: 'i32' },
    GetCursorPos:                 { args: ['ptr'], returns: 'i32' },
    LoadIconW:                    { args: ['ptr', 'ptr'], returns: 'ptr' },
    LoadImageW:                   { args: ['ptr', 'ptr', 'u32', 'i32', 'i32', 'u32'], returns: 'ptr' },
    GetSystemMetricsForDpi:       { args: ['i32', 'u32'], returns: 'i32' },
    GetDpiForSystem:              { args: [], returns: 'u32' },
    RegisterWindowMessageW:       { args: ['ptr'], returns: 'u32' },
});
const shell32 = dlopen('shell32.dll', {
    Shell_NotifyIconW: { args: ['u32', 'ptr'], returns: 'i32' },
    ShellExecuteW:     { args: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'i32'], returns: 'ptr' },
});
const kernel32 = dlopen('kernel32.dll', {
    GetModuleHandleW: { args: ['ptr'], returns: 'ptr' },
    GetLastError:     { args: [], returns: 'u32' },
    LoadLibraryW:     { args: ['ptr'], returns: 'ptr' },
    GetProcAddress:   { args: ['ptr', 'u64'], returns: 'ptr' },
});
const ole32    = dlopen('ole32.dll', { CoInitializeEx: { args: ['ptr', 'u32'], returns: 'i32' } });
const advapi32 = dlopen('advapi32.dll', {
    RegGetValueW:       { args: ['u64', 'ptr', 'ptr', 'u32', 'ptr', 'ptr', 'ptr'], returns: 'i32' },
    RegSetKeyValueW:    { args: ['u64', 'ptr', 'ptr', 'u32', 'ptr', 'u32'], returns: 'i32' },
    RegDeleteKeyValueW: { args: ['u64', 'ptr', 'ptr'], returns: 'i32' },
}).symbols;
const U     = user32.symbols;

const WM_DESTROY        = 0x0002;
const WM_NULL           = 0x0000;
const WM_LBUTTONUP      = 0x0202;
const WM_RBUTTONUP      = 0x0205;
const WM_APP_TRAY       = 0x8001;
const NIM_ADD           = 0;
const NIM_DELETE        = 2;
const NIF_MESSAGE       = 0x1;
const NIF_ICON          = 0x2;
const NIF_TIP           = 0x4;
const TPM_RETURNCMD     = 0x100;
const TPM_NONOTIFY      = 0x80;
const TPM_RIGHTBUTTON   = 0x2;
const MF_STRING         = 0x0;
const MF_SEPARATOR      = 0x800;
const MF_CHECKED        = 0x8;
const ID_OPEN           = 1;
const ID_QUIT           = 2;
const ID_SETTINGS       = 3;
const ID_AUTOSTART      = 4;
const ID_LOGS           = 5;
const HKEY_CURRENT_USER = 0x80000001n;
const REG_SZ            = 1;
const RRF_RT_REG_SZ     = 0x2;
const NOTIFYICONDATA_SIZE = 976; // NOTIFYICONDATAW on 64-bit Windows

/** Windows' own resource ID for its generic program icon, used when the exe's icon can't be read. */
const IDI_APPLICATION = 32512;

/**
 * A string as a NUL-terminated UTF-16 buffer, as Windows' W functions take them. The caller keeps the buffer alive
 * while Windows may read it.
 *
 * @param {string} s The string
 *
 * @return {Buffer}
 */
function wide(s: string): Buffer {
    return Buffer.from(`${s}\0`, 'utf16le');
}

/**
 * Draws the tray menu dark when Windows is in dark mode. These are uxtheme's undocumented exports, by ordinal, which
 * Windows' own apps and many others use (stable since Windows 10 1903): SetPreferredAppMode (135; 1 follows Windows'
 * setting) for the program, AllowDarkModeForWindow (133) for the window that owns the menu, then
 * RefreshImmersiveColorPolicyState (104) and FlushMenuThemes (136). Skipped quietly where they're missing.
 *
 * @param {unknown} hwnd The hidden window that owns the menu
 *
 * @return {void}
 */
function darkMenus(hwnd: unknown): void {
    const uxtheme = kernel32.symbols.LoadLibraryW(ptr(wide('uxtheme.dll')));

    if (!uxtheme) return;
    const at      = (n: bigint): unknown => kernel32.symbols.GetProcAddress(uxtheme, n);
    const setMode = at(135n);
    const allow   = at(133n);
    const refresh = at(104n);
    const flush   = at(136n);

    if (!setMode || !allow || !refresh || !flush) return;
    CFunction({ ptr: setMode as never, args: ['i32'], returns: 'i32' })(1);
    CFunction({ ptr: allow as never, args: ['ptr', 'bool'], returns: 'bool' })(hwnd as never, true);
    CFunction({ ptr: refresh as never, args: [], returns: 'void' })();
    CFunction({ ptr: flush as never, args: [], returns: 'void' })();
}

/**
 * The cat at the tray's size for the display's scaling (the .ico holds 16 to 256 pixels), or Windows' generic program
 * icon if the file can't be loaded.
 *
 * @param {string} file The .ico file
 *
 * @return {unknown}
 */
function trayIcon(file: string): unknown {
    const size = U.GetSystemMetricsForDpi(49, U.GetDpiForSystem()); // SM_CXSMICON
    const icon = U.LoadImageW(null, ptr(wide(file)), 1, size, size, 0x10); // IMAGE_ICON, LR_LOADFROMFILE

    return icon ?? U.LoadIconW(null, IDI_APPLICATION as never);
}

/**
 * The command registered to start μTube with Windows, if there is one.
 *
 * @return {string | null}
 */
function registeredAutostart(): string | null {
    const value = new Uint16Array(1024);
    const size  = new Uint32Array([value.byteLength]);
    const found = advapi32.RegGetValueW(
        HKEY_CURRENT_USER,
        ptr(wide(RUN_KEY)),
        ptr(wide(RUN_VALUE)),
        RRF_RT_REG_SZ,
        null,
        ptr(value),
        ptr(size),
    );

    return found === 0 ? String.fromCharCode(...value.subarray(0, size[0]! / 2 - 1)) : null;
}

/**
 * Registers a command to start μTube with Windows (for the current user), or removes it.
 *
 * @param {string | null} command The command, or null to remove it
 *
 * @return {boolean} Whether it worked
 */
function registerAutostart(command: string | null): boolean {
    const key  = wide(RUN_KEY);
    const name = wide(RUN_VALUE);

    if (command === null) return advapi32.RegDeleteKeyValueW(HKEY_CURRENT_USER, ptr(key), ptr(name)) === 0;
    const data = wide(command);

    return advapi32.RegSetKeyValueW(HKEY_CURRENT_USER, ptr(key), ptr(name), REG_SZ, ptr(data), data.byteLength) === 0;
}

/**
 * Starts the tray: the hidden window, the icon and the message loop, which runs until the main thread posts
 * WM_APP_REMOVE.
 *
 * @param {TrayInit} init What to show, and where the browser goes
 *
 * @return {void}
 */
function run(init: TrayInit): void {
    modernControls();
    // Browsers take links over COM, which needs a single-threaded apartment on the thread that asks: this one.
    ole32.symbols.CoInitializeEx(null, 0x2 | 0x4); // COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE

    const hInstance       = kernel32.symbols.GetModuleHandleW(null);
    const icon            = trayIcon(init.iconFile);
    const taskbarCreated  = U.RegisterWindowMessageW(ptr(wide('TaskbarCreated')));
    const labels          = {
        open:             wide(init.menu.open),
        settings:         wide(init.menu.settings),
        startWithWindows: wide(init.menu.startWithWindows),
        openLogs:         wide(init.menu.openLogs),
        quit:             wide(init.menu.quit),
    };
    // The browser starts with this folder as its own: some (LibreWolf, for one) never start from a network path
    // such as \\wsl.localhost\..., which this process may have been started from.
    const workingDir      = wide(process.env.SystemRoot ?? 'C:\\Windows');
    let hwnd: unknown     = null;

    /** NOTIFYICONDATAW for the icon, with the given fields set. */
    const iconData = (flags: number): Buffer => {
        const d = Buffer.alloc(NOTIFYICONDATA_SIZE);
        d.writeUInt32LE(NOTIFYICONDATA_SIZE, 0);
        d.writeBigUInt64LE(BigInt(hwnd as number), 8);
        d.writeUInt32LE(1, 16); // uID
        d.writeUInt32LE(flags, 20);
        d.writeUInt32LE(WM_APP_TRAY, 24);
        d.writeBigUInt64LE(BigInt(icon as number), 32);
        d.write(init.tooltip.slice(0, 127), 40, 'utf16le'); // szTip: 128 characters

        return d;
    };

    /** Opens a page of μTube in the default browser, bringing it to the front where Windows allows. */
    const openBrowser = (url: string): void => {
        const code = shellOpen(url);
        self.postMessage({ type: 'opened', ok: code > 32, code });
    };

    /** Opens a link, file or folder as Explorer would; returns ShellExecuteW's result (above 32: done). */
    const shellOpen = (target: string): number => {
        const targetW = wide(target);
        const verb    = wide('open');

        return Number(shell32.symbols.ShellExecuteW(hwnd as never, ptr(verb), ptr(targetW), null, ptr(workingDir), 1));
    };

    /** Turns "Start with Windows" on or off, and tells the main thread how it went. */
    const toggleAutostart = (): void => {
        const on = registeredAutostart() === null;
        const ok = registerAutostart(on ? init.autostart! : null);
        self.postMessage({ type: 'autostart', on, ok });
    };

    /** Shows the menu at the pointer, and returns the item chosen (0 for none). */
    const menu = (): number => {
        const m  = U.CreatePopupMenu();
        const pt = new Int32Array(2);
        U.AppendMenuW(m, MF_STRING, ID_OPEN, ptr(labels.open));
        U.AppendMenuW(m, MF_STRING, ID_SETTINGS, ptr(labels.settings));
        U.AppendMenuW(m, MF_SEPARATOR, 0, null);

        if (init.autostart) {
            const checked = registeredAutostart() !== null ? MF_CHECKED : 0;
            U.AppendMenuW(m, MF_STRING | checked, ID_AUTOSTART, ptr(labels.startWithWindows));
        }

        if (init.logDir) U.AppendMenuW(m, MF_STRING, ID_LOGS, ptr(labels.openLogs));
        U.AppendMenuW(m, MF_SEPARATOR, 0, null);
        U.AppendMenuW(m, MF_STRING, ID_QUIT, ptr(labels.quit));
        U.GetCursorPos(ptr(pt));
        // Without the foreground, the menu wouldn't close when clicking elsewhere; WM_NULL after it is the documented
        // companion to that.
        U.SetForegroundWindow(hwnd as never);
        const chosen = U.TrackPopupMenu(
            m,
            TPM_RETURNCMD | TPM_NONOTIFY | TPM_RIGHTBUTTON,
            pt[0]!,
            pt[1]!,
            0,
            hwnd as never,
            null,
        );
        U.PostMessageW(hwnd as never, WM_NULL, 0, 0);
        U.DestroyMenu(m);

        return chosen;
    };

    const wndProc = new JSCallback(
        (h: number, msg: number, wParam: bigint, lParam: bigint): bigint => {
            if (msg === WM_APP_TRAY) {
                const event = Number(lParam & 0xffffn);

                if (event === WM_LBUTTONUP) {
                    // A click on the icon lets this thread take the foreground, so the browser may come forward.
                    U.SetForegroundWindow(hwnd as never);
                    openBrowser(init.url);
                } else if (event === WM_RBUTTONUP) {
                    const chosen = menu();

                    if (chosen === ID_OPEN) openBrowser(init.url);
                    else if (chosen === ID_SETTINGS) openBrowser(init.settingsUrl);
                    else if (chosen === ID_AUTOSTART) toggleAutostart();
                    else if (chosen === ID_LOGS) shellOpen(init.logDir!);
                    else if (chosen === ID_QUIT) self.postMessage({ type: 'quit' });
                }

                return 0n;
            }

            if (msg === WM_APP_OPEN) {
                openBrowser(init.url);

                return 0n;
            }

            if (msg === WM_APP_REMOVE) {
                shell32.symbols.Shell_NotifyIconW(NIM_DELETE, ptr(iconData(0)));
                U.DestroyWindow(h as never);

                return 0n;
            }

            if (msg === WM_DESTROY) {
                U.PostQuitMessage(0);

                return 0n;
            }

            if (msg === taskbarCreated) {
                // Explorer restarted, and the taskbar with it: the icon has to be added again.
                shell32.symbols.Shell_NotifyIconW(NIM_ADD, ptr(iconData(NIF_MESSAGE | NIF_ICON | NIF_TIP)));

                return 0n;
            }

            return U.DefWindowProcW(h as never, msg, wParam, lParam) as bigint;
        },
        { args: ['ptr', 'u32', 'u64', 'i64'], returns: 'i64' },
    );

    const className = wide(TRAY_CLASS);
    const title     = wide(init.tooltip);
    const wc        = Buffer.alloc(80); // WNDCLASSEXW
    wc.writeUInt32LE(80, 0);
    wc.writeBigUInt64LE(BigInt(wndProc.ptr as number), 8);
    wc.writeBigUInt64LE(BigInt(hInstance as number), 24);
    wc.writeBigUInt64LE(BigInt(ptr(className)), 64);

    if (!U.RegisterClassExW(ptr(wc))) {
        self.postMessage({ type: 'error', step: 'RegisterClassExW', code: kernel32.symbols.GetLastError() });

        return;
    }
    hwnd = U.CreateWindowExW(0, ptr(className), ptr(title), 0, 0, 0, 0, 0, null, null, hInstance, null);

    if (!hwnd) {
        self.postMessage({ type: 'error', step: 'CreateWindowExW', code: kernel32.symbols.GetLastError() });

        return;
    }
    darkMenus(hwnd);

    // μTube has moved since "Start with Windows" was ticked: start this copy instead.
    const registered = init.autostart ? registeredAutostart() : null;

    if (registered !== null && registered !== init.autostart) registerAutostart(init.autostart!);

    if (!shell32.symbols.Shell_NotifyIconW(NIM_ADD, ptr(iconData(NIF_MESSAGE | NIF_ICON | NIF_TIP)))) {
        self.postMessage({ type: 'error', step: 'Shell_NotifyIconW', code: kernel32.symbols.GetLastError() });
    }
    self.postMessage({ type: 'ready', hwnd: Number(hwnd) });

    if (init.openAtStart) openBrowser(init.openAtStart);
    const msg = Buffer.alloc(48); // MSG

    while (U.GetMessageW(ptr(msg), null, 0, 0) > 0) {
        U.TranslateMessage(ptr(msg));
        U.DispatchMessageW(ptr(msg));
    }
    wndProc.close();
    self.postMessage({ type: 'removed' });
}

self.onmessage = (e: MessageEvent<TrayInit>): void => {
    self.onmessage = null;
    run(e.data);
};
