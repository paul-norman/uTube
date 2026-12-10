// What the tray worker and the main thread share in Windows desktop mode. Nothing here touches Windows when imported.

/** The tray's hidden window class, by which a second copy of μTube finds the first. */
export const TRAY_CLASS = 'uTubeTray';

/** Window message asking the tray to open μTube in the browser (WM_APP + 2). */
export const WM_APP_OPEN = 0x8002;

/** Window message asking the tray to remove its icon and end its message loop (WM_APP + 3). */
export const WM_APP_REMOVE = 0x8003;

/** The tray menu's labels. */
export interface TrayMenu {
    open:             string;
    settings:         string;
    startWithWindows: string;
    openLogs:         string;
    quit:             string;
}

/** Where "Start with Windows" is kept: the current user's Run key (no admin rights needed), under this name. */
export const RUN_KEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\Run';

/** The value's name in the Run key. */
export const RUN_VALUE = 'uTube';

/** What the main thread tells the tray worker when it starts it. */
export interface TrayInit {
    /** Shown when hovering over the icon. */
    tooltip:      string;
    /** μTube's address, opened by a click on the icon. */
    url:          string;
    /** The admin page, for Settings…. */
    settingsUrl:  string;
    /** The log's folder, for Open log folder. */
    logDir?:      string;
    /** The command "Start with Windows" registers (absent when running from source, where it's left out). */
    autostart?:   string;
    /** A page to open as soon as the icon is there (the first-run setup page, say), if any. */
    openAtStart?: string;
    /** The icon (a .ico file, as Windows can only load it from disk). */
    iconFile:     string;
    menu:         TrayMenu;
}

/** What the tray worker tells the main thread. */
export type TrayEvent =
    | { type: 'ready'; hwnd: number }
    | { type: 'opened'; ok: boolean; code: number }
    | { type: 'autostart'; on: boolean; ok: boolean }
    | { type: 'quit' }
    | { type: 'removed' }
    | { type: 'error'; step: string; code: number };
