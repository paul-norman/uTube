import path                  from 'node:path';
import { parseArgs }         from 'node:util';
import { APP_NAME, VERSION } from './version.ts';
import type { LogLevel }     from './log.ts';

/** Which source is tried first: direct links (SABR as the fallback) or SABR (direct links as the fallback). */
export type SourceOrder = 'direct-first' | 'sabr-first';

/** UTube's settings from the command line and environment. */
export interface Config {
    /** Address to listen on. Defaults to 127.0.0.1 (behind a reverse proxy); use 0.0.0.0 in Docker. */
    host:                 string;
    port:                 number;
    /** Everything μTube writes lives here (stream cache, YouTube session cache, later the database). */
    dataDir:              string;
    /** Optional HTTP(S) proxy for all traffic to YouTube / Google, e.g. a local WARP proxy. */
    proxy?:               string;
    /** Which source 'auto' playback tries first: the direct-URL clients, or SABR. */
    sourceOrder:          SourceOrder;
    /** A browser service that mints PO tokens in real Chrome (its /youtube/minters routes), for SABR. */
    potokenService?:      string;
    /** Its API token (environment only, so it never shows in the process list). */
    potokenServiceToken?: string;
    logLevel:             LogLevel;
    /** Also write the log to this file (off when unset); a relative path is inside the data directory. */
    logFile?:             string;
    /** Keep what was watched (video IDs, URLs, searches) in the log file too. */
    logFileFull:          boolean;
    /** Reverse proxies (addresses or IPv4 CIDR ranges) whose X-Forwarded-* headers to believe, besides localhost. */
    trustedProxies:       string[];
    /** Run a command instead of the server: check the setup, or probe a running server's /healthz. */
    command?:             'doctor' | 'healthcheck';
}

const HELP = `${APP_NAME} ${VERSION}: self-hosted, privacy-first YouTube front end

Usage: ${APP_NAME} [options]

Options (each also settable through the environment variable shown):
  --host <addr>        listen address            UTUBE_HOST       (default 127.0.0.1)
  --port <n>           listen port               UTUBE_PORT       (default 8095)
  --data-dir <path>    data directory            UTUBE_DATA_DIR   (default ./data)
  --proxy <url>        proxy for YouTube traffic UTUBE_PROXY      (default: none, direct)
  --source-order <order>  direct-first|sabr-first: which source plays first, the other
                       being the fallback        UTUBE_SOURCE_ORDER (default direct-first)
  --potoken-service <url>  browser service that mints SABR's PO tokens in real Chrome,
                       e.g. http://127.0.0.1:3000  UTUBE_POTOKEN_SERVICE (default: none,
                       built-in jsdom minter); its API token: UTUBE_POTOKEN_SERVICE_TOKEN
  --log-level <level>  debug|info|warn|error     UTUBE_LOG_LEVEL  (default info)
  --log-file <path>    also write the log to this file, rolled over at 10 MB (a relative
                       path is inside the data directory, e.g. logs/utube.log)
                                                 UTUBE_LOG_FILE   (default: none)
  --log-file-full      keep what was watched (video IDs, URLs, searches) in that file too
                                                 UTUBE_LOG_FILE_FULL=1 (default: left out)
  --trusted-proxies <list>  comma-separated addresses or ranges of reverse proxies whose
                       X-Forwarded-* headers to believe, besides localhost
                                                 UTUBE_TRUSTED_PROXIES (e.g. 172.17.0.1 in Docker)
  --doctor             check the data directory, database and access to YouTube, then exit
  --healthcheck        exit 0 if a server is answering on --host/--port (for Docker), else 1
  --version            print the version and exit
  -h, --help           print this help and exit
`;

const LEVELS: LogLevel[] = ['debug', 'info', 'warn', 'error'];

/**
 * Reads the settings from the command line, falling back to UTUBE_* environment variables and then defaults.
 *
 * @param {string[]}          [argv=process.argv.slice(2)] The command-line arguments
 * @param {NodeJS.ProcessEnv} [env=process.env]            The environment
 *
 * @return {Config}
 *
 * @throws {Error} When an option is unknown or its value is invalid
 */
export function loadConfig(argv: string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Config {
    const { values } = parseArgs({
        args:   argv,
        strict: true,
        options: {
            host:              { type: 'string' },
            port:              { type: 'string' },
            'data-dir':        { type: 'string' },
            proxy:             { type: 'string' },
            'source-order':    { type: 'string' },
            'potoken-service': { type: 'string' },
            'log-level':       { type: 'string' },
            'log-file':        { type: 'string' },
            'log-file-full':   { type: 'boolean' },
            'trusted-proxies': { type: 'string' },
            version:           { type: 'boolean' },
            doctor:            { type: 'boolean' },
            healthcheck:       { type: 'boolean' },
            help:              { type: 'boolean', short: 'h' },
        },
    });

    if (values.version) {
        console.log(VERSION);

        process.exit(0);
    }

    if (values.help) {
        console.log(HELP);

        process.exit(0);
    }

    const portText = values.port ?? env.UTUBE_PORT ?? '8095';
    const port     = Number(portText);

    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`invalid port: ${portText}`);
    }

    const logLevel = (values['log-level'] ?? env.UTUBE_LOG_LEVEL ?? 'info') as LogLevel;

    if (!LEVELS.includes(logLevel)) {
        throw new Error(`invalid log level: ${logLevel} (expected ${LEVELS.join('|')})`);
    }

    const proxy = values.proxy ?? env.UTUBE_PROXY ?? '';

    if (proxy && !/^https?:\/\//.test(proxy)) {
        throw new Error(`invalid proxy URL (http:// or https:// expected): ${proxy}`);
    }

    const sourceOrder = (values['source-order'] ?? env.UTUBE_SOURCE_ORDER ?? 'direct-first') as SourceOrder;

    if (!['direct-first', 'sabr-first'].includes(sourceOrder)) {
        throw new Error(`invalid source order: ${sourceOrder} (expected direct-first|sabr-first)`);
    }

    const potokenService = values['potoken-service'] ?? env.UTUBE_POTOKEN_SERVICE ?? '';

    if (potokenService && !/^https?:\/\/[^/]/.test(potokenService)) {
        throw new Error(`invalid PO token service URL (http:// or https:// expected): ${potokenService}`);
    }

    const dataDir = path.resolve(values['data-dir'] ?? env.UTUBE_DATA_DIR ?? './data');
    const logFile = values['log-file'] ?? env.UTUBE_LOG_FILE ?? '';

    return {
        host: values.host ?? env.UTUBE_HOST ?? '127.0.0.1',
        port,
        dataDir,
        proxy: proxy || undefined,
        sourceOrder,
        potokenService:      potokenService || undefined,
        potokenServiceToken: env.UTUBE_POTOKEN_SERVICE_TOKEN || undefined,
        logLevel,
        logFile:        logFile ? path.resolve(dataDir, logFile) : undefined,
        logFileFull:    !!values['log-file-full'] || /^(1|true|yes)$/i.test(env.UTUBE_LOG_FILE_FULL ?? ''),
        trustedProxies: parseProxies(values['trusted-proxies'] ?? env.UTUBE_TRUSTED_PROXIES ?? ''),
        command:        values.doctor ? 'doctor' : values.healthcheck ? 'healthcheck' : undefined,
    };
}

/**
 * Reads a comma-separated list of proxy addresses.
 *
 * @param {string} text The list
 *
 * @return {string[]}
 *
 * @throws {Error} When an address isn't an http, https or socks5 URL
 */
function parseProxies(text: string): string[] {
    const list = text
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

    for (const p of list) {
        const ok = /^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$/.test(p) || /^[0-9a-f:]+$/i.test(p);

        if (!ok) {
            throw new Error(`invalid trusted proxy (an address, or an IPv4 range like 172.17.0.0/16): ${p}`);
        }
    }

    return list;
}
