// "Start with Windows": a command in the current user's Run key (no admin rights needed). Used by the tray's menu and
// the admin page's Server section alike, so both always show what Windows will really do. Only ever called on Windows.
import { dlopen, ptr }        from 'bun:ffi';
import type { ConvertFns }    from 'bun:ffi';
import { RUN_KEY, RUN_VALUE } from './windows.ts';

const HKEY_CURRENT_USER = 0x80000001n;
const REG_SZ            = 1;
const RRF_RT_REG_SZ     = 0x2;

/** The registry functions needed. */
const ADVAPI32 = {
    RegGetValueW:       { args: ['u64', 'ptr', 'ptr', 'u32', 'ptr', 'ptr', 'ptr'], returns: 'i32' },
    RegSetKeyValueW:    { args: ['u64', 'ptr', 'ptr', 'u32', 'ptr', 'u32'], returns: 'i32' },
    RegDeleteKeyValueW: { args: ['u64', 'ptr', 'ptr'], returns: 'i32' },
} as const;
let advapi32: ConvertFns<typeof ADVAPI32> | undefined;

/**
 * The registry functions, loaded on first use.
 *
 * @return {ConvertFns<typeof ADVAPI32>}
 */
function reg(): ConvertFns<typeof ADVAPI32> {
    advapi32 ??= dlopen('advapi32.dll', ADVAPI32).symbols;

    return advapi32;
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

/**
 * The command registered to start μTube with Windows, if there is one.
 *
 * @return {string | null}
 */
export function registeredAutostart(): string | null {
    const value = new Uint16Array(1024);
    const size  = new Uint32Array([value.byteLength]);
    const key   = wide(RUN_KEY);
    const name  = wide(RUN_VALUE);
    const found = reg().RegGetValueW(
        HKEY_CURRENT_USER,
        ptr(key),
        ptr(name),
        RRF_RT_REG_SZ,
        null,
        ptr(value),
        ptr(size),
    );

    return found === 0 ? String.fromCharCode(...value.subarray(0, size[0]! / 2 - 1)) : null;
}

/**
 * Registers a command to start μTube with Windows, or removes it.
 *
 * @param {string | null} command The command, or null to remove it
 *
 * @return {boolean} Whether it worked (removing what isn't there counts)
 */
export function registerAutostart(command: string | null): boolean {
    const key  = wide(RUN_KEY);
    const name = wide(RUN_VALUE);

    if (command === null) {
        const result = reg().RegDeleteKeyValueW(HKEY_CURRENT_USER, ptr(key), ptr(name));

        return result === 0 || result === 2; // ERROR_FILE_NOT_FOUND
    }

    const data = wide(command);

    return reg().RegSetKeyValueW(HKEY_CURRENT_USER, ptr(key), ptr(name), REG_SZ, ptr(data), data.byteLength) === 0;
}
