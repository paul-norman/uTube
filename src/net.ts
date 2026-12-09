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
