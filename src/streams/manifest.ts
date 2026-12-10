// A DASH manifest (MPD) for a StreamSet. Every format is one Representation with SegmentBase
// (init + index ranges), so the player fetches by byte range from our own stream endpoint and
// never talks to YouTube, whichever source is behind it.
import type { StreamFormat, StreamSet } from './types.ts';

/**
 * Escapes text for an XML attribute.
 *
 * @param {string} s The text
 *
 * @return {string}
 */
const esc = (s: string): string =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * Which adaptation set a format belongs in: same kind, container, codec family and language.
 *
 * @param {StreamFormat} f The format
 *
 * @return {string}
 */
function adaptationKey(f: StreamFormat): string {
    return `${f.kind}|${f.mimeType}|${f.codecs.split('.')[0]}|${f.language ?? ''}`;
}

/**
 * A format as a DASH Representation, with its SegmentBase index range.
 *
 * @param {StreamFormat} f       The format
 * @param {string}       baseUrl Where its bytes are served
 *
 * @return {string}
 */
function representation(f: StreamFormat, baseUrl: string): string {
    const attrs = [`id="${esc(f.key)}"`, `bandwidth="${f.bitrate}"`, `codecs="${esc(f.codecs)}"`];

    if (f.kind === 'video') {
        if (f.width) {
            attrs.push(`width="${f.width}"`);
        }

        if (f.height) {
            attrs.push(`height="${f.height}"`);
        }

        if (f.fps) {
            attrs.push(`frameRate="${f.fps}"`);
        }
    } else if (f.audioSampleRate) {
        attrs.push(`audioSamplingRate="${f.audioSampleRate}"`);
    }

    const channels =
        f.kind === 'audio' && f.audioChannels
            ? `<AudioChannelConfiguration schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011" ` +
                `value="${f.audioChannels}"/>`
            : '';

    return (
        `<Representation ${attrs.join(' ')}>${channels}<BaseURL>${esc(baseUrl)}</BaseURL>` +
        `<SegmentBase indexRange="${f.indexRange.start}-${f.indexRange.end}">` +
        `<Initialization range="${f.initRange.start}-${f.initRange.end}"/></SegmentBase>` +
        `</Representation>`
    );
}

/**
 * `captionUrl`: where a caption track is served (as WebVTT); omit to leave captions out.
 *
 * @param {StreamSet}                   set          The video's formats
 * @param {(f: StreamFormat) => string} urlFor       Where a format's bytes are served
 * @param {(id: number) => string}      [captionUrl] Where a captions track is served; without it there are no captions
 *
 * @return {string}
 */
export function buildMpd(
    set: StreamSet,
    urlFor: (f: StreamFormat) => string,
    captionUrl?: (id: number) => string,
): string {
    const groups = new Map<string, StreamFormat[]>();

    for (const f of set.formats) {
        const key = adaptationKey(f);

        if (!groups.has(key)) {
            groups.set(key, []);
        }

        groups.get(key)!.push(f);
    }

    let id = 0;
    const sets = [...groups.values()].map((formats) => {
        const first = formats[0]!;
        const lang  = first.language ? ` lang="${esc(first.language)}"` : '';
        const reps = formats
            .sort((a, b) => b.bitrate - a.bitrate)
            .map((f) => representation(f, urlFor(f)))
            .join('');

        return `<AdaptationSet id="${id++}" contentType="${first.kind}" mimeType="${esc(first.mimeType)}" ` +
            `subsegmentAlignment="true"${lang}>${reps}</AdaptationSet>`;
    });

    if (captionUrl) {
        for (const t of set.captions ?? []) {
            sets.push(
                `<AdaptationSet id="${id++}" contentType="text" mimeType="text/vtt" lang="${esc(t.lang)}">` +
                    `<Label>${esc(t.label)}</Label>` +
                    `<Role schemeIdUri="urn:mpeg:dash:role:2011" value="${t.auto ? 'caption' : 'subtitle'}"/>` +
                    `<Representation id="caption-${t.id}" bandwidth="256">` +
                    `<BaseURL>${esc(captionUrl(t.id))}</BaseURL></Representation></AdaptationSet>`,
            );
        }
    }

    const duration = `PT${set.durationSec.toFixed(3)}S`;

    return (
        `<?xml version="1.0" encoding="UTF-8"?>\n` +
        '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011" ' +
        `type="static" minBufferTime="PT2S" mediaPresentationDuration="${duration}">` +
        `<Period duration="${duration}">${sets.join('')}</Period></MPD>\n`
    );
}
