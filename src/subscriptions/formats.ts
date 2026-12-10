// Importing and exporting subscription lists. Import works out the format itself:
//   Google Takeout   subscriptions.csv (Channel Id,Channel Url,Channel Title)
//   NewPipe          JSON {subscriptions: [{service_id, url, name}]}
//   FreeTube         profiles .db (one JSON object per line, {subscriptions: [{id, name}]})
//   Invidious        JSON {subscriptions: ["UC…", …]}
//   OPML             <outline xmlUrl="…/feeds/videos.xml?channel_id=UC…" text="…"/>
// and, failing those, any channel IDs found in the text.
import { decodeXml } from './rss.ts';

/** A channel from an imported subscriptions file. */
export interface ImportedChannel {
    id:    string;
    name?: string;
}

/** The channels in an imported file, and which format it was. */
export interface ImportResult {
    format:   'takeout' | 'newpipe' | 'freetube' | 'invidious' | 'opml' | 'ids';
    channels: ImportedChannel[];
}

const CHANNEL_ID = /UC[\w-]{22}/;

/**
 * The first channel ID in a string.
 *
 * @param {unknown} s The value
 *
 * @return {string | undefined}
 */
const channelIdIn = (s: unknown): string | undefined => (typeof s === 'string' ? CHANNEL_ID.exec(s)?.[0] : undefined);

/**
 * The channels without repeats, keeping the first name found for each.
 *
 * @param {ImportedChannel[]} list The channels
 *
 * @return {ImportedChannel[]}
 */
function unique(list: ImportedChannel[]): ImportedChannel[] {
    const seen = new Map<string, ImportedChannel>();

    for (const c of list) {
        if (!seen.has(c.id)) {
            seen.set(c.id, { id: c.id, name: c.name?.trim().slice(0, 200) || undefined });
        }
    }

    return [...seen.values()];
}

/**
 * One CSV line → fields (handles quotes).
 *
 * @param {string} line The line
 *
 * @return {string[]}
 */
function csvFields(line: string): string[] {
    const out: string[] = [];
    let cur             = '';
    let quoted          = false;

    for (let i = 0; i < line.length; i++) {
        const ch = line[i]!;

        if (quoted) {
            if (ch === '"' && line[i + 1] === '"') {
                ((cur += '"'), i++);
            } else if (ch === '"') {
                quoted = false;
            } else {
                cur += ch;
            }
        } else if (ch === '"') {
            quoted = true;
        } else if (ch === ',') {
            (out.push(cur), (cur = ''));
        } else {
            cur += ch;
        }
    }

    out.push(cur);

    return out;
}

/**
 * Reads a subscriptions file from Google Takeout (CSV), NewPipe, FreeTube or Invidious (JSON), an OPML file, or a list
 * of channel IDs or URLs.
 *
 * @param {string} input The file's text
 *
 * @return {ImportResult}
 *
 * @throws {StreamError} When no channels can be found in it
 */
export function parseImport(input: string): ImportResult {
    const text = input.replace(/^﻿/, '').trim();

    if (text.startsWith('<')) {
        const channels: ImportedChannel[] = [];

        for (const m of text.matchAll(/<outline\b[^>]*>/g)) {
            const attrs = Object.fromEntries(
                [...m[0].matchAll(/(\w+)="([^"]*)"/g)].map((a) => [a[1]!.toLowerCase(), decodeXml(a[2]!)]),
            );
            const id = channelIdIn(attrs.xmlurl) ?? channelIdIn(attrs.htmlurl);

            if (id) {
                channels.push({ id, name: attrs.title ?? attrs.text });
            }
        }

        return { format: 'opml', channels: unique(channels) };
    }

    if (text.startsWith('{')) {
        try {
            const j = JSON.parse(text);

            if (Array.isArray(j.subscriptions)) {
                if (j.subscriptions.every((x: unknown) => typeof x === 'string')) {
                    return {
                        format: 'invidious',
                        channels: unique(
                            j.subscriptions
                                .map(channelIdIn)
                                .filter(Boolean)
                                .map((id: string) => ({ id })),
                        ),
                    };
                }

                const channels = j.subscriptions
                    .filter((s: any) => s.service_id === undefined || s.service_id === 0) // NewPipe: 0 is YouTube
                    .map((s: any) => ({ id: channelIdIn(s.url) ?? channelIdIn(s.id), name: s.name }))
                    .filter((c: ImportedChannel) => c.id);

                return {
                    format:   j.app_version !== undefined || j.subscriptions[0]?.url ? 'newpipe' : 'freetube',
                    channels: unique(channels),
                };
            }
        } catch {
            // FreeTube profiles: one JSON object per line; handled below.
        }

        const channels: ImportedChannel[] = [];

        let any = false;

        for (const line of text.split('\n')) {
            try {
                const j = JSON.parse(line);

                if (!Array.isArray(j.subscriptions)) {
                    continue;
                }

                any = true;

                for (const s of j.subscriptions) {
                    const id = channelIdIn(s.id);

                    if (id) {
                        channels.push({ id, name: s.name });
                    }
                }
            } catch {}
        }

        if (any) {
            return { format: 'freetube', channels: unique(channels) };
        }
    }

    const lines = text.split(/\r?\n/);

    if (/channel id/i.test(lines[0] ?? '')) {
        const header  = csvFields(lines[0]!).map((h) => h.trim().toLowerCase());
        const idCol   = header.findIndex((h) => h === 'channel id');
        const nameCol = header.findIndex((h) => h === 'channel title');
        const channels = lines
            .slice(1)
            .map(csvFields)
            .map((f) => ({ id: channelIdIn(f[idCol]) ?? '', name: nameCol >= 0 ? f[nameCol] : undefined }))
            .filter((c) => c.id);

        return { format: 'takeout', channels: unique(channels) };
    }

    return {
        format:   'ids',
        channels: unique([...text.matchAll(new RegExp(CHANNEL_ID, 'g'))].map((m) => ({ id: m[0] }))),
    };
}

/**
 * Escapes text for XML.
 *
 * @param {string} s The text
 *
 * @return {string}
 */
const escapeXml = (s: string): string =>
    s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!);

/**
 * Quotes a CSV field if it needs it.
 *
 * @param {string} s The field
 *
 * @return {string}
 */
const csvField = (s: string): string => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

/** The formats subscriptions can be exported in. */
export type ExportFormat = 'opml' | 'newpipe' | 'csv';

/**
 * Writes subscriptions as OPML, NewPipe JSON or Takeout-style CSV.
 *
 * @param {Array<{ id: string; name: string }>} channels The channels
 * @param {ExportFormat}                        format   The format
 *
 * @return {{ body: string; type: string; filename: string }} The file's text, type and name
 */
export function exportSubscriptions(
    channels: Array<{ id: string; name: string }>,
    format: ExportFormat,
): { body: string; type: string; filename: string } {
    if (format === 'newpipe') {
        const body = JSON.stringify(
            {
                app_version:     '0.27.0',
                app_version_int: 1000,
                subscriptions: channels.map((c) => ({
                    service_id: 0,
                    url:        `https://www.youtube.com/channel/${c.id}`,
                    name:       c.name,
                })),
            },
            null,
            2,
        );

        return { body, type: 'application/json', filename: 'utube-subscriptions-newpipe.json' };
    }

    if (format === 'csv') {
        const body =
            [
                'Channel Id,Channel Url,Channel Title',
                ...channels.map((c) => `${c.id},http://www.youtube.com/channel/${c.id},${csvField(c.name)}`),
            ].join('\n') + '\n';

        return { body, type: 'text/csv', filename: 'subscriptions.csv' };
    }

    const outlines = channels.map(
        (c) =>
            `      <outline text="${escapeXml(c.name)}" title="${escapeXml(c.name)}" type="rss" ` +
            `xmlUrl="https://www.youtube.com/feeds/videos.xml?channel_id=${c.id}"/>`,
    );
    const body = `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="1.1">\n  <head><title>μTube ` +
        `subscriptions</title></head>\n  <body>\n    <outline text="YouTube Subscriptions" title="YouTube ` +
        `Subscriptions">\n${outlines.join('\n')}\n    </outline>\n  </body>\n</opml>\n`;

    return { body, type: 'text/x-opml', filename: 'utube-subscriptions.opml' };
}
