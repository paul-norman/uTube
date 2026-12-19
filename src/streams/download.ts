// Downloads to the viewer's device: a video (MP4, picture and sound joined here) or its sound
// alone. Built from the same formats the player uses, fetched through the same sources.
import { logger }             from '../log.ts';
import { joinMp4 }            from './mp4join.ts';
import type { StreamService } from './service.ts';

import { StreamError, type StreamFormat, type StreamSet } from './types.ts';

const log = logger('download');

/** Downloads fetch whole files from YouTube as fast as the viewer takes them: only a few at once. */
const MAX_AT_ONCE = 3;
const QUALITIES   = [144, 240, 360, 480, 720, 1080, 1440, 2160, 4320];

/** One way to download a video: which formats are joined, and what the file will be. */
export interface DownloadOption {
    /** "137+140" (video and audio) or "140" (audio only). */
    id:           string;
    kind:         'video' | 'audio';
    /** In English, for API clients ("1080p60", "Audio only"); the web app words it from the fields below. */
    label:        string;
    detail:       string;
    ext:          'mp4' | 'm4a' | 'webm';
    codec:        'h264' | 'av1' | 'aac' | 'opus';
    /** Video only: its height in pixels, and frames per second when above 30. */
    height?:      number;
    fps?:         number;
    /** Bytes, close to exact. */
    size:         number;
    /** The one to offer first: plays almost anywhere. */
    recommended?: boolean;
}

/**
 * Whether a format is MP4 video (H.264 or AV1), which can be joined without re-encoding.
 *
 * @param {StreamFormat} f The format
 *
 * @return {boolean}
 */
const isMp4Video = (f: StreamFormat): boolean =>
    f.kind === 'video' && f.mimeType === 'video/mp4' && /^(avc1|av01)/.test(f.codecs);

/**
 * Whether a format is AAC sound in MP4.
 *
 * @param {StreamFormat} f The format
 *
 * @return {boolean}
 */
const isAac = (f: StreamFormat): boolean =>
    f.kind === 'audio' && f.mimeType === 'audio/mp4' && f.codecs.startsWith('mp4a');

/**
 * Whether a format is Opus sound in WebM.
 *
 * @param {StreamFormat} f The format
 *
 * @return {boolean}
 */
const isOpus = (f: StreamFormat): boolean => f.kind === 'audio' && f.mimeType === 'audio/webm' && f.codecs === 'opus';

/**
 * 1080 for 1920×1080, for a vertical 1080×1920 and for a wide 1920×818 alike, as YouTube names them. Without a name,
 * it's the short side; odd sizes (YouTube's extra crops) are left out.
 *
 * @param {StreamFormat} f The format
 *
 * @return {number}
 */
const quality = (f: StreamFormat): number =>
    Number(/^(\d+)p/.exec(f.qualityLabel ?? '')?.[1]) || Math.min(f.width ?? 0, f.height ?? 0);

/**
 * The format with the highest bitrate.
 *
 * @param {StreamFormat[]} fs The formats
 *
 * @return {StreamFormat | undefined} It, or undefined if there are none
 */
const best = (fs: StreamFormat[]): StreamFormat | undefined =>
    fs.reduce<StreamFormat | undefined>((a, b) => (!a || b.bitrate > a.bitrate ? b : a), undefined);

/**
 * A byte count as megabytes or gigabytes, for people.
 *
 * @param {number} n The bytes
 *
 * @return {string}
 */
const mb = (n: number): string =>
    n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(0.1, n / 1e6).toFixed(n >= 1e8 ? 0 : 1)} MB`;

/**
 * What a video can be downloaded as: one MP4 per quality (H.264 where there is one), and audio.
 *
 * @param {StreamSet} set The video's formats
 *
 * @return {DownloadOption[]}
 */
export function downloadOptions(set: StreamSet): DownloadOption[] {
    const aac  = best(set.formats.filter(isAac));
    const opus = best(set.formats.filter(isOpus));

    const out: DownloadOption[] = [];

    if (aac) {
        const videos  = set.formats.filter((f) => isMp4Video(f) && QUALITIES.includes(quality(f)));
        const heights = [...new Set(videos.map(quality))].sort((a, b) => b - a);

        for (const h of heights) {
            const at   = videos.filter((f) => quality(f) === h);
            const v    = best(at.filter((f) => f.codecs.startsWith('avc1'))) ?? best(at)!;
            const av1  = v.codecs.startsWith('av01');
            const fps  = (v.fps ?? 0) > 30 ? String(v.fps) : '';
            const size = v.contentLength + aac.contentLength;

            out.push({
                id:     `${v.key}+${aac.key}`,
                kind:   'video',
                label:  `${h}p${fps}`,
                detail: `MP4 · ${av1 ? 'AV1 (newer devices only)' : 'H.264'} · ${mb(size)}`,
                ext:    'mp4',
                codec:  av1 ? 'av1' : 'h264',
                height: h,
                ...(fps ? { fps: Number(fps) } : {}),
                size,
            });
        }

        const compatible = out.find((o) => o.detail.includes('H.264') && Number.parseInt(o.label) <= 1080);

        if (compatible) {
            compatible.recommended = true;
        }

        out.push({
            id:     aac.key,
            kind:   'audio',
            label:  'Audio only',
            detail: `M4A · AAC · ${mb(aac.contentLength)}`,
            ext:    'm4a',
            codec:  'aac',
            size:   aac.contentLength,
        });
    }

    if (opus) {
        out.push({
            id:     opus.key,
            kind:   'audio',
            label:  'Audio only',
            detail: `WebM · Opus (better sound, fewer players) · ${mb(opus.contentLength)}`,
            ext:    'webm',
            codec:  'opus',
            size:   opus.contentLength,
        });
    }

    return out;
}

/** A download in progress: the file's bytes, its length, name and type. */
export interface Download {
    body:     ReadableStream<Uint8Array>;
    length:   number;
    ext:      DownloadOption['ext'];
    mimeType: string;
}

/** Serves downloads: one MP4 (or M4A) joined on the fly from a video's separate video and sound, a few at a time. */
export class Downloads {
    private running = 0;

    /**
     * Creates the service.
     *
     * @param {StreamService} service Where the streams come from
     */
    constructor(private readonly service: StreamService) {}

    /**
     * The ways a video can be downloaded.
     *
     * @param {string} videoId The video's ID
     *
     * @return {Promise<DownloadOption[]>}
     */
    async options(videoId: string): Promise<DownloadOption[]> {
        return downloadOptions(await this.service.streamSet(videoId, 'auto'));
    }

    /**
     * Starts a download: opens the formats and joins them as they're read.
     *
     * @param {string}      videoId  The video's ID
     * @param {string}      id       The option's ID
     * @param {AbortSignal} [signal] Aborts when the client goes away
     *
     * @return {Promise<Download>}
     *
     * @throws {StreamError} When the option is unknown or too many downloads are running
     */
    async open(videoId: string, id: string, signal?: AbortSignal): Promise<Download> {
        const set    = await this.service.streamSet(videoId, 'auto');
        const option = downloadOptions(set).find((o) => o.id === id);

        if (!option) {
            throw new StreamError('that download is not offered for this video', 404, true, 'downloadNotOffered');
        }

        if (this.running >= MAX_AT_ONCE) {
            throw new StreamError(
                `${MAX_AT_ONCE} downloads are already running; try again when one finishes`,
                429,
                true,
                'downloadsBusy',
                { max: MAX_AT_ONCE },
            );
        }

        this.running++;

        let released = false;
        const release = () => {
            if (!released) {
                ((released = true), this.running--);
            }
        };

        // A viewer who leaves before the file starts: no one will read it, or cancel it.
        signal?.addEventListener('abort', release, { once: true });

        try {
            const fmts = id.split('+').map((key) => set.formats.find((f) => f.key === key)!);
            const open = (f: StreamFormat) => this.service.open(videoId, set.source, f, 0, f.contentLength - 1, signal);

            log.info('download', { videoId, option: id, source: set.source, mb: Math.round(option.size / 1e6) });

            if (option.ext === 'webm') {
                return {
                    ...counted(await open(fmts[0]!), release),
                    length:   fmts[0]!.contentLength,
                    ext:      'webm',
                    mimeType: 'audio/webm',
                };
            }

            const bodies: ReadableStream<Uint8Array>[] = [];

            try {
                for (const f of fmts) {
                    bodies.push(await open(f));
                }
            } catch (err) {
                await Promise.all(bodies.map((b) => b.cancel().catch(() => {})));

                throw err;
            }

            const joined = await joinMp4(
                fmts.map((fmt, i) => ({ fmt, body: bodies[i]! })),
                { audioOnly: option.kind === 'audio' },
            );

            return {
                ...counted(joined.body, release),
                length:   joined.length,
                ext:      option.ext,
                mimeType: option.kind === 'audio' ? 'audio/mp4' : 'video/mp4',
            };
        } catch (err) {
            release();

            throw err;
        }
    }

    /**
     * How many downloads are running and the limit, for the status page.
     *
     * @return {{ running: number; max: number }}
     */
    status(): { running: number; max: number } {
        return { running: this.running, max: MAX_AT_ONCE };
    }
}

/**
 * Calls `done` once the body is finished, failed or cancelled.
 *
 * @param {ReadableStream<Uint8Array>} body The stream
 * @param {() => void}                 done Called once, when it ends or is cancelled
 *
 * @return {{ body: ReadableStream<Uint8Array> }}
 */
function counted(body: ReadableStream<Uint8Array>, done: () => void): { body: ReadableStream<Uint8Array> } {
    const reader = body.getReader();

    return {
        body: new ReadableStream<Uint8Array>({
            async pull(controller) {
                try {
                    const { value, done: end } = await reader.read();

                    if (end) {
                        done();
                        controller.close();
                    } else {
                        controller.enqueue(value);
                    }
                } catch (err) {
                    done();
                    controller.error(err);
                }
            },
            async cancel(reason) {
                done();
                await reader.cancel(reason).catch(() => {});
            },
        }),
    };
}
