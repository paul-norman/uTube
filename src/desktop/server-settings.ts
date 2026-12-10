// Desktop mode's server settings, set on the admin page (its Server section) rather than on a command line: the port,
// and whether other devices on the network may connect. Kept in <data>/server.json; a change restarts μTube.
import fs   from 'node:fs';
import os   from 'node:os';
import path from 'node:path';

/** The server settings desktop mode starts with. */
export interface ServerSettings {
    port: number;
    /** Listen on every network interface (0.0.0.0), not just this computer (127.0.0.1). */
    lan:  boolean;
}

/** The settings before anything is chosen: μTube's usual port, this computer only. */
export const DEFAULT_SERVER: Readonly<ServerSettings> = { port: 8095, lan: false };

/** The file they're kept in, inside the data folder. */
const FILE = 'server.json';

/** Ports tried after the chosen one, when it's taken by another program at start. */
export const FALLBACK_PORTS = 10;

/** An invalid server setting, for a 400 response. */
export class ServerSettingsError extends Error {}

/**
 * The settings from a value read or sent, checked: only the fields given, each valid.
 *
 * @param {unknown} input The value (an object with port and / or lan)
 *
 * @return {Partial<ServerSettings>}
 *
 * @throws {ServerSettingsError} When it isn't an object, or a field is invalid
 */
export function parseServerSettings(input: unknown): Partial<ServerSettings> {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        throw new ServerSettingsError('expected a JSON object');
    }

    const { port, lan }                = input as Record<string, unknown>;
    const out: Partial<ServerSettings> = {};

    if (port !== undefined) {
        if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) {
            throw new ServerSettingsError('port must be a whole number from 1 to 65535');
        }

        out.port = port as number;
    }

    if (lan !== undefined) {
        if (typeof lan !== 'boolean') {
            throw new ServerSettingsError('lan must be true or false');
        }

        out.lan = lan;
    }

    return out;
}

/**
 * The saved settings, with the defaults for anything missing or unreadable (a damaged file never stops μTube).
 *
 * @param {string} dataDir The data folder
 *
 * @return {ServerSettings}
 */
export function readServerSettings(dataDir: string): ServerSettings {
    try {
        const saved = parseServerSettings(JSON.parse(fs.readFileSync(path.join(dataDir, FILE), 'utf8')));

        return { ...DEFAULT_SERVER, ...saved };
    } catch {
        return { ...DEFAULT_SERVER };
    }
}

/**
 * Saves the settings.
 *
 * @param {string}         dataDir  The data folder
 * @param {ServerSettings} settings The settings
 *
 * @return {void}
 */
export function writeServerSettings(dataDir: string, settings: ServerSettings): void {
    const file = path.join(dataDir, FILE);

    fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(settings, null, 4)}\n`);
    fs.renameSync(`${file}.tmp`, file);
}

/**
 * This computer's addresses on the local network (IPv4, as people type them), for the other devices' address.
 *
 * @param {ReturnType<typeof os.networkInterfaces>} [interfaces=os.networkInterfaces()] The network interfaces
 *
 * @return {string[]}
 */
export function lanAddresses(
    interfaces: ReturnType<typeof os.networkInterfaces> = os.networkInterfaces(),
): string[] {
    const found = Object.values(interfaces)
        .flat()
        .filter((a) => a && a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.'))
        .map((a) => a!.address);

    return [...new Set(found)];
}

/** The admin page's Server section: what's chosen, and how μTube is actually running. */
export interface ServerState extends ServerSettings {
    /** The port in use now: the chosen one, or a fallback when it was taken at start. */
    runningPort: number;
    /** Whether μTube is listening for other devices now. */
    runningLan:  boolean;
    /** This computer's local network addresses. */
    addresses:   string[];
    /** Whether it starts with Windows (null when it can't: Bun running the source). */
    autostart:   boolean | null;
}

/** What saving the Server section did. */
export interface ServerUpdate extends ServerState {
    /** μTube is restarting on the new port or network setting. */
    restarting: boolean;
}

/** What the admin page's Server section can do (desktop mode only). */
export interface DesktopControl {
    /**
     * The Server section's state.
     *
     * @return {ServerState}
     */
    state(): ServerState;

    /**
     * Saves the settings given; a change of port or network restarts μTube shortly after the response.
     *
     * @param {Partial<ServerSettings>} patch       The settings to change
     * @param {boolean}                 [autostart] Turns starting with Windows on or off
     *
     * @return {ServerUpdate}
     */
    update(patch: Partial<ServerSettings>, autostart?: boolean): ServerUpdate;
}
