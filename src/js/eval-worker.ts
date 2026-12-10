// Runs the small script youtubei.js builds from YouTube's player (signature and `n` parameter
// transforms), off the main thread. Common capabilities are shadowed so the script can't
// reach them by name. This is not a hard sandbox: a Bun Worker still shares the process.
const worker = self as unknown as Worker;

const SHADOWED = ['Bun', 'process', 'require', 'fetch', 'XMLHttpRequest', 'WebSocket', 'Worker', 'importScripts'];

worker.onmessage = (event: MessageEvent<{ id: number; code: string }>) => {
    const { id, code } = event.data;

    try {
        const fn     = new Function(...SHADOWED, code);
        const result = fn(...SHADOWED.map(() => undefined));

        worker.postMessage({ id, result });
    } catch (err) {
        worker.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
    }
};
