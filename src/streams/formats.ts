import type { Misc }         from 'youtubei.js';
import type { StreamFormat } from './types.ts';

/** A youtubei.js adaptive format. */
type Format = Misc.Format;

/**
 * Convert a youtubei.js adaptive format to a StreamFormat, or null if the player shouldn't see it: muxed formats,
 * formats without index ranges, dynamic-range-compressed audio, non-default audio tracks (dubs, descriptions) and HDR
 * video (washed out on SDR screens) are left out for now.
 *
 * @param {Format} f YouTube's format
 *
 * @return {StreamFormat | null}
 */
export function toStreamFormat(f: Format): StreamFormat | null {
    if (f.has_video === f.has_audio) {
        return null;
    }

    if (!f.init_range || !f.index_range || !f.content_length) {
        return null;
    }

    if (f.is_drc) {
        return null;
    }

    if (f.audio_track && !f.audio_track.audio_is_default) {
        return null;
    }

    if (f.has_video && /HDR/i.test(f.quality_label ?? '')) {
        return null;
    }

    const mime = /^([^;]+);\s*codecs="([^"]+)"/.exec(f.mime_type);

    if (!mime) {
        return null;
    }

    return {
        key:             String(f.itag),
        itag:            f.itag,
        kind:            f.has_video ? 'video' : 'audio',
        mimeType:        mime[1]!,
        codecs:          mime[2]!,
        bitrate:         f.bitrate,
        contentLength:   Number(f.content_length),
        lmt:             String(f.last_modified_ms ?? ''),
        width:           f.width,
        height:          f.height,
        fps:             f.fps,
        qualityLabel:    f.quality_label,
        audioSampleRate: f.audio_sample_rate ? Number(f.audio_sample_rate) : undefined,
        audioChannels:   f.audio_channels,
        language:        f.language ?? undefined,
        initRange:       { start: Number(f.init_range.start), end: Number(f.init_range.end) },
        indexRange:      { start: Number(f.index_range.start), end: Number(f.index_range.end) },
    };
}

/**
 * Convert a list, keeping the first format for each key.
 *
 * @param {Format[]}                     formats             YouTube's adaptive formats
 * @param {(f: StreamFormat) => boolean} [accept=() => true] Keeps only the formats it accepts
 *
 * @return {StreamFormat[]}
 */
export function toStreamFormats(formats: Format[], accept: (f: StreamFormat) => boolean = () => true): StreamFormat[] {
    const byKey = new Map<string, StreamFormat>();

    for (const f of formats) {
        const sf = toStreamFormat(f);

        if (sf && accept(sf) && !byKey.has(sf.key)) {
            byKey.set(sf.key, sf);
        }
    }

    return [...byKey.values()];
}

/**
 * Duration in seconds from the formats' approximate durations.
 *
 * @param {Format[]} formats         YouTube's adaptive formats
 * @param {number}   [fallbackSec=0] The duration to use if none has one (seconds)
 *
 * @return {number}
 */
export function durationFromFormats(formats: Format[], fallbackSec = 0): number {
    const ms = Math.max(0, ...formats.map((f) => Number(f.approx_duration_ms) || 0));

    return ms > 0 ? ms / 1000 : fallbackSec;
}
