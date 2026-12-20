// Image proxy with a disk cache: thumbnails and avatars come from μTube, never straight from
// YouTube, so browsers don't contact Google. Only YouTube's two image hosts are allowed.
import fs                 from 'node:fs';
import path               from 'node:path';
import { logger }         from '../log.ts';
import { ytFetchAnswer }  from '../net.ts';
import { DEARROW_THUMBS } from '../community/community.ts';
import { SingleFlight }   from '../util/singleflight.ts';

const log = logger('images');

const HOSTS = { ytimg: 'https://i.ytimg.com', yt3: 'https://yt3.ggpht.com' } as const;

/** The image hosts the proxy fetches from. */
export type ImageHost = keyof typeof HOSTS;

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_AGE_MS      = 7 * 86_400_000;
const MAX_CACHE_BYTES = 500 * 1024 * 1024;
/** The seek bar's preview pictures have the longest: some 350 characters. */
const MAX_QUERY       = 600;
const SAFE_PATH       = /^\/[\w\-./=~,]+$/;

/**
 * An image's type, from its first bytes.
 *
 * @param {Uint8Array} bytes The image
 *
 * @return {string}
 */
function contentType(bytes: Uint8Array): string {
    if (bytes[0] === 0xff && bytes[1] === 0xd8) {
        return 'image/jpeg';
    }

    if (bytes[0] === 0x89 && bytes[1] === 0x50) {
        return 'image/png';
    }

    if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57) {
        return 'image/webp';
    }

    if (bytes[0] === 0x47 && bytes[1] === 0x49) {
        return 'image/gif';
    }

    return 'application/octet-stream';
}

/** Fetches thumbnails and avatars for the browser, so it never contacts Google, and keeps them on disk. */
export class ImageProxy {
    private readonly flight = new SingleFlight<string, Uint8Array | null>();

    /**
     * Creates the proxy and its cache folder.
     *
     * @param {string} dir The cache folder
     */
    constructor(private readonly dir: string) {
        fs.mkdirSync(dir, { recursive: true });
    }

    /**
     * The image bytes, or null if YouTube doesn't have it. Throws on a bad path.
     *
     * @param {ImageHost} host         Which host it's from
     * @param {string}    pathAndQuery The image's path (and query) there
     *
     * @return {Promise<{ bytes: Uint8Array; type: string } | null>}
     */
    async get(host: ImageHost, pathAndQuery: string): Promise<{ bytes: Uint8Array; type: string } | null> {
        const [p, q = ''] = pathAndQuery.split('?', 2) as [string, string?];

        if (!(host in HOSTS) || !SAFE_PATH.test(p) || p.includes('..') || q.length > MAX_QUERY) {
            return null;
        }

        const url  = `${HOSTS[host]}${p}${q ? `?${q}` : ''}`;
        const key  = new Bun.CryptoHasher('sha256').update(url).digest('hex');
        const file = path.join(this.dir, key.slice(0, 2), key);

        const f = Bun.file(file);

        if (await f.exists()) {
            const stat = await f.stat();

            if (Date.now() - stat.mtimeMs < MAX_AGE_MS) {
                const bytes = new Uint8Array(await f.arrayBuffer());

                return { bytes, type: contentType(bytes) };
            }
        }

        const bytes = await this.flight.run(key, async () => {
            const res = await ytFetchAnswer(url, { redirect: 'follow' });

            if (res.status === 404) {
                return null;
            }

            if (!res.ok) {
                throw new Error(`image fetch failed: ${res.status}`);
            }

            const buf = new Uint8Array(await res.arrayBuffer());

            if (buf.byteLength > MAX_IMAGE_BYTES) {
                throw new Error('image too large');
            }

            await this.keep(file, buf);

            return buf;
        });

        return bytes ? { bytes, type: contentType(bytes) } : null;
    }

    /**
     * A DeArrow community thumbnail (a frame at `time` seconds), from DeArrow's thumbnail server. Not every frame has
     * been made yet: then YouTube's own thumbnail instead.
     *
     * @param {string} videoId The video's ID
     * @param {number} time    The moment of the video DeArrow's thumbnail shows (seconds)
     *
     * @return {Promise<{ bytes: Uint8Array; type: string } | null>}
     */
    async dearrow(videoId: string, time: number): Promise<{ bytes: Uint8Array; type: string } | null> {
        const url  = `${DEARROW_THUMBS}/api/v1/getThumbnail?videoID=${videoId}&time=${time}`;
        const key  = new Bun.CryptoHasher('sha256').update(url).digest('hex');
        const file = path.join(this.dir, key.slice(0, 2), key);
        const f    = Bun.file(file);

        if ((await f.exists()) && Date.now() - (await f.stat()).mtimeMs < MAX_AGE_MS) {
            const bytes = new Uint8Array(await f.arrayBuffer());

            return { bytes, type: contentType(bytes) };
        }

        const bytes = await this.flight
            .run(key, async () => {
                // Plain "uTube": HTTP headers are ASCII only.
                const res = await fetch(url, { headers: { 'user-agent': 'uTube' }, signal: AbortSignal.timeout(8000) });

                if (res.status !== 200) {
                    return null; // 204: not generated yet
                }

                const buf = new Uint8Array(await res.arrayBuffer());

                if (!buf.byteLength || buf.byteLength > MAX_IMAGE_BYTES) {
                    return null;
                }

                await this.keep(file, buf);

                return buf;
            })
            .catch(() => null);

        if (bytes) {
            return { bytes, type: contentType(bytes) };
        }

        return this.get('ytimg', `/vi/${videoId}/mqdefault.jpg`);
    }

    /**
     * Writes an image to the cache under another name first, so that one cut short (a full disk, a restart) is never
     * taken for the whole image.
     *
     * @param {string}     file  Its file
     * @param {Uint8Array} bytes The image
     *
     * @return {Promise<void>}
     */
    private async keep(file: string, bytes: Uint8Array): Promise<void> {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        await Bun.write(`${file}.part`, bytes);
        fs.renameSync(`${file}.part`, file);
    }

    /**
     * Drop images older than a week, then the oldest until the cache fits its size limit.
     *
     * @return {void}
     */
    prune(): void {
        const entries: Array<{ file: string; size: number; mtime: number }> = [];

        for (const sub of fs.readdirSync(this.dir, { withFileTypes: true })) {
            // Only its own folders: a NAS may add some (@eaDir).
            if (!sub.isDirectory() || !/^[0-9a-f]{2}$/.test(sub.name)) {
                continue;
            }

            const d = path.join(this.dir, sub.name);

            for (const name of fs.readdirSync(d)) {
                const file = path.join(d, name);
                const st   = fs.statSync(file, { throwIfNoEntry: false });

                if (!st?.isFile()) {
                    continue;
                }

                entries.push({ file, size: st.size, mtime: st.mtimeMs });
            }
        }

        let total   = entries.reduce((a, e) => a + e.size, 0);
        let removed = 0;

        for (const e of entries.sort((a, b) => a.mtime - b.mtime)) {
            if (Date.now() - e.mtime < MAX_AGE_MS && total <= MAX_CACHE_BYTES) {
                break;
            }

            fs.rmSync(e.file, { force: true });
            total -= e.size;
            removed++;
        }

        if (removed) {
            log.info('pruned image cache', { removed, mb: Math.round(total / 1048576) });
        }
    }
}
