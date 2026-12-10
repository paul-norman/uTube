// One BotGuard attestation per worker: runs YouTube's BotGuard program in jsdom (via BgUtils),
// exchanges the result for an integrity token, then mints video-bound PO tokens locally.
// It lives in a Worker because it has to install window / document / navigator as globals.
// Network per worker: youtube.com home page, the BotGuard interpreter script, one GenerateIT call.
import { BotGuardClient }         from 'bgutils-js/botguard';
import type { WebPoSignalOutput } from 'bgutils-js/shared-types';

import { buildURL, getHeaders, parseLooseJSON, USER_AGENT } from 'bgutils-js/utils';

import { WebPoMinter }           from 'bgutils-js/webpo';
import { JSDOM, VirtualConsole } from 'jsdom';

const worker = self as unknown as Worker;

/** What the minter worker can be asked to do. */
export type WorkerRequest =
    { type: 'init'; proxy?: string } | { type: 'selftest' } | { type: 'mint'; id: number; videoId: string };

/** What the minter worker answers. */
export type WorkerResponse =
    | { type: 'ready'; visitorData: string; ttlSecs: number; itLength: number }
    | { type: 'init-error'; message: string }
    | { type: 'minted'; id: number; token: Uint8Array; websafe: string }
    | { type: 'mint-error'; id: number; message: string }
    | { type: 'selftest-result'; ok: boolean; detail: string };

let minter: WebPoMinter | undefined;
let proxy: string | undefined;

/**
 * Sends a message to the main thread.
 *
 * @param {WorkerResponse} message The message
 *
 * @return {void}
 */
const send = (message: WorkerResponse): void => worker.postMessage(message);

/**
 * Fetch(), through the proxy when one is set.
 *
 * @param {string}      url    The address
 * @param {RequestInit} [init] Fetch()'s options
 *
 * @return {Promise<Response>}
 */
const gfetch = (url: string, init?: RequestInit): Promise<Response> => fetch(url, proxy ? { ...init, proxy } : init);

/**
 * Attests with BotGuard: loads youtube.com for its challenge and visitor data, runs the challenge in jsdom, and gets
 * the integrity token. Answers `ready` or `init-error`.
 *
 * @return {Promise<void>}
 */
async function init(): Promise<void> {
    const page = await gfetch('https://www.youtube.com/', {
        headers: { 'user-agent': USER_AGENT, 'accept-language': 'en-GB,en;q=0.8' },
    });

    if (!page.ok) {
        throw new Error(`youtube.com returned HTTP ${page.status}`);
    }

    const html = await page.text();

    if (/google\.com\/sorry/.test(page.url)) {
        throw new Error('youtube.com answered with Google\'s "unusual traffic" page');
    }

    const ytcfgText     = html.match(/ytcfg\.set\(({.+?})\);/s)?.[1];
    const challengeText = html.match(/window\.ytAtN\(\s*({[\s\S]*?})\s*\)/)?.[1];

    if (!ytcfgText || !challengeText) {
        throw new Error(`youtube.com page format changed (ytcfg ${!!ytcfgText}, challenge ${!!challengeText})`);
    }

    const ytcfg     = JSON.parse(ytcfgText);
    const challenge = (parseLooseJSON(challengeText) as { R?: { bgChallenge?: any } }).R?.bgChallenge;

    if (!challenge) {
        throw new Error('no BotGuard challenge on the youtube.com page');
    }

    // jsdom has no canvas; it logs "Not implemented" for every getContext() call. Keep those quiet.
    const virtualConsole = new VirtualConsole();
    // jsdom 31 takes `userAgent` directly; @types/jsdom (30) doesn't know it yet.
    const domOptions = {
        url:       'https://www.youtube.com/',
        referrer:  'https://www.youtube.com/',
        userAgent: USER_AGENT,
        virtualConsole,
    };
    const dom = new JSDOM(
        '<!DOCTYPE html><html lang="en"><head><title></title></head><body></body></html>',
        domOptions,
    );
    const win = dom.window as unknown as Record<string, unknown>;

    win.yt = { config_: ytcfg }; // BotGuard reads values such as EVENT_ID from ytcfg
    Object.assign(globalThis, {
        window:   win,
        document: dom.window.document,
        location: dom.window.location,
        origin:   dom.window.origin,
        yt:       win.yt,
    });

    if (!('navigator' in globalThis)) {
        Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator });
    }

    const interpreterUrl: string = challenge.interpreterUrl.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue;
    const interpreter            = await (await gfetch(`https:${interpreterUrl}`)).text();

    new Function(interpreter)();

    const botguard = await BotGuardClient.create({
        program:      challenge.program,
        globalName:   challenge.globalName,
        globalObject: globalThis,
    });
    const signals: WebPoSignalOutput = [];

    const snapshot = await botguard.snapshot({ webPoSignalOutput: signals });

    const itResponse = await gfetch(buildURL('GenerateIT', true), {
        method:  'POST',
        headers: getHeaders(),
        body:    JSON.stringify(['O43z0dpjhgX20SCx4KAo', snapshot]),
    });

    if (!itResponse.ok) {
        throw new Error(`GenerateIT returned HTTP ${itResponse.status}`);
    }

    const [integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken] =
        (await itResponse.json()) as [string, number, number, string];

    if (!integrityToken) {
        throw new Error('GenerateIT returned no integrity token');
    }

    minter = await WebPoMinter.create(
        { integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken },
        signals,
    );

    const visitorData: string = ytcfg.VISITOR_DATA ?? ytcfg.INNERTUBE_CONTEXT?.client?.visitorData ?? '';

    if (!visitorData) {
        throw new Error('no visitor data on the youtube.com page');
    }

    // The integrity token's length (never the token): reports say 88 characters means a good
    // minter and 92 a bad one (bgutil-ytdlp-pot-provider#285). Logged to check before relying on it.
    send({ type: 'ready', visitorData, ttlSecs: estimatedTtlSecs, itLength: integrityToken.length });
}

/**
 * For `--doctor`: everything attestation needs that can be checked offline (this worker and BgUtils load, jsdom builds
 * a window, a script runs against it), with no request to anyone.
 *
 * @return {string}
 */
function selfTest(): string {
    if (typeof BotGuardClient.create !== 'function' || typeof WebPoMinter.create !== 'function') {
        throw new Error('BgUtils did not load');
    }

    const dom = new JSDOM('<!DOCTYPE html><html><body><p id="x">ok</p></body></html>', {
        url:            'https://www.youtube.com/',
        virtualConsole: new VirtualConsole(),
    });
    const read = new Function(
        'document',
        'return document.getElementById("x").textContent + ":" + typeof document.createElement("canvas")',
    );
    const out = read(dom.window.document);

    dom.window.close();

    if (out !== 'ok:object') {
        throw new Error(`jsdom answered ${out}`);
    }

    return 'BgUtils and jsdom load; a jsdom window runs scripts';
}

worker.onmessage = async (event: MessageEvent<WorkerRequest>) => {
    const message = event.data;

    if (message.type === 'selftest') {
        try {
            send({ type: 'selftest-result', ok: true, detail: selfTest() });
        } catch (err) {
            send({ type: 'selftest-result', ok: false, detail: err instanceof Error ? err.message : String(err) });
        }

        return;
    }

    if (message.type === 'init') {
        proxy = message.proxy;

        try {
            await init();
        } catch (err) {
            send({ type: 'init-error', message: err instanceof Error ? err.message : String(err) });
        }

        return;
    }

    if (message.type === 'mint') {
        try {
            if (!minter) {
                throw new Error('minter not initialised');
            }

            const token   = await minter.mint(message.videoId);
            const websafe = await minter.mintAsWebsafeString(message.videoId);

            send({ type: 'minted', id: message.id, token, websafe });
        } catch (err) {
            send({ type: 'mint-error', id: message.id, message: err instanceof Error ? err.message : String(err) });
        }
    }
};
