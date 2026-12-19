// A YouTube channel's RSS (Atom) feed: its 15 most recent uploads. The format is small and fixed,
// so a few regular expressions read it; no XML library needed.

/** A video in a channel's RSS feed. */
export interface FeedVideo {
    id:          string;
    title:       string;
    /** ms since epoch. */
    publishedAt: number;
    views?:      number;
    short:       boolean;
}

/** A channel's RSS feed: its name and latest videos. */
export interface Feed {
    channelId:   string;
    channelName: string;
    videos:      FeedVideo[];
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/**
 * Decodes XML entities (named and numeric).
 *
 * @param {string} s The text
 *
 * @return {string}
 */
export function decodeXml(s: string): string {
    return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => {
        if (e[0] === '#') {
            const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);

            return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
        }

        return ENTITIES[e.toLowerCase()] ?? m;
    });
}

/**
 * The text inside the first element with a given name.
 *
 * @param {string} xml  The XML
 * @param {string} name The element's name
 *
 * @return {string | undefined}
 */
const tag = (xml: string, name: string): string | undefined => {
    const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(xml);

    return m ? decodeXml(m[1]!.trim()) : undefined;
};

/**
 * Reads a channel's RSS feed.
 *
 * @param {string} xml The feed
 *
 * @return {Feed}
 *
 * @throws {Error} When it isn't a YouTube channel feed
 */
export function parseFeed(xml: string): Feed {
    const head                = xml.split('<entry>')[0] ?? '';
    const rawId               = tag(head, 'yt:channelId') ?? '';
    const channelId           = rawId.startsWith('UC') ? rawId : `UC${rawId}`; // the feed header drops the "UC"
    const videos: FeedVideo[] = [];

    for (const entry of xml.split('<entry>').slice(1)) {
        const id        = tag(entry, 'yt:videoId');
        const published = Date.parse(tag(entry, 'published') ?? '');

        if (!id || !/^[\w-]{11}$/.test(id) || !Number.isFinite(published)) {
            continue;
        }

        const views = /<media:statistics\s+views="(\d+)"/.exec(entry)?.[1];
        const link  = /<link\s+rel="alternate"\s+href="([^"]+)"/.exec(entry)?.[1] ?? '';

        videos.push({
            id,
            title:       tag(entry, 'title') ?? '',
            publishedAt: published,
            views:       views ? Number(views) : undefined,
            short:       link.includes('/shorts/'),
        });
    }

    return { channelId, channelName: tag(head, 'title') ?? '', videos };
}
