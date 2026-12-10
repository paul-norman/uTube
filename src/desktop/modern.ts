// The look of current Windows for what a thread draws (menus, message boxes), shared by the tray worker and the main
// thread. Only ever called on Windows.
import { dlopen, ptr } from 'bun:ffi';
import fs              from 'node:fs';
import os              from 'node:os';
import path            from 'node:path';

/** A manifest asking for Common Controls 6, which draws controls in the current style rather than Windows 95's. */
const MANIFEST = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0"><dependency><dependentAssembly>',
    '<assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls" version="6.0.0.0"',
    ' processorArchitecture="*" publicKeyToken="6595b64144ccf1df" language="*"/>',
    '</dependentAssembly></dependency></assembly>',
].join('');

/**
 * Makes the calling thread draw in the style of current Windows: Common Controls 6, which a program normally asks for
 * in its manifest (Bun's exe doesn't), through an activation context from a manifest file; and sharp text on scaled
 * displays (per-monitor DPI awareness, v2). Anything that fails leaves the classic look.
 *
 * @return {void}
 */
export function modernControls(): void {
    const kernel32 = dlopen('kernel32.dll', {
        CreateActCtxW:  { args: ['ptr'], returns: 'i64' },
        ActivateActCtx: { args: ['i64', 'ptr'], returns: 'i32' },
    }).symbols;
    const user32 = dlopen('user32.dll', {
        SetThreadDpiAwarenessContext: { args: ['i64'], returns: 'i64' },
    }).symbols;

    try {
        const file = path.join(os.tmpdir(), 'utube.manifest');

        fs.writeFileSync(file, MANIFEST);

        const fileW = Buffer.from(`${file}\0`, 'utf16le');
        const actx  = Buffer.alloc(56); // ACTCTXW

        actx.writeUInt32LE(56, 0);
        actx.writeBigUInt64LE(BigInt(ptr(fileW)), 8);

        const ctx = kernel32.CreateActCtxW(ptr(actx));

        if (ctx !== -1n) {
            kernel32.ActivateActCtx(ctx, ptr(new BigUint64Array(1)));
        }
    } catch {
        // The classic look, then.
    }

    user32.SetThreadDpiAwarenessContext(-4n); // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
}
