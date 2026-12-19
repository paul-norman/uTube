// Every request μTube makes to YouTube / Google goes through ytFetch, so an optional proxy
// (e.g. a local Cloudflare WARP proxy) applies to all of it and to nothing else.

let proxyUrl: string | undefined;

/**
 * Sets the proxy for requests to YouTube.
 *
 * @param {string | undefined} url The proxy's address, or undefined for none
 *
 * @return {void}
 */
export function setYouTubeProxy(url: string | undefined): void {
    proxyUrl = url;
}

/**
 * The proxy for requests to YouTube, if there is one.
 *
 * @return {string | undefined}
 */
export function getYouTubeProxy(): string | undefined {
    return proxyUrl;
}

/** Fetch() for requests to YouTube: through the proxy when one is set. */
export const ytFetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    fetch(input, proxyUrl ? { ...init, proxy: proxyUrl } : init)) as typeof fetch;

/** How long a page, playlist or API answer from YouTube may take, its body included (ms). */
const ANSWER_TIMEOUT_MS = 30_000;

/**
 * Like ytFetch, for short answers (not video): given up on after a while, so that a connection that hangs doesn't keep
 * everyone who waits for the same answer waiting for good.
 */
export const ytFetchAnswer = ((input: RequestInfo | URL, init?: RequestInit) => {
    const timeout = AbortSignal.timeout(ANSWER_TIMEOUT_MS);
    const own     = init?.signal ?? (input instanceof Request ? input.signal : undefined);

    return ytFetch(input, { ...init, signal: own ? AbortSignal.any([own, timeout]) : timeout });
}) as typeof fetch;
