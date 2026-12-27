// YouTube's page structures (youtubei.js nodes) → μTube's own small, stable item types.
// YouTube changes its node types often (Video → LockupView → ...), so this file is the one place
// that knows about them. Unknown nodes are skipped, never fatal.

/** A channel as shown beside a video or comment: its ID, and its name and avatar when known. */
export interface ChannelRef {
    id:      string;
    name?:   string;
    avatar?: string;
}

/** A video in a list (search results, a channel tab, related videos...). */
export interface VideoItem {
    type:         'video';
    id:           string;
    title:        string;
    channel?:     ChannelRef;
    /** Seconds, when known. */
    duration?:    number;
    /** "1.2M views", as YouTube words it. */
    views?:       string;
    /** The exact view count, when known (subscription feeds, where views and published are in English). */
    viewCount?:   number;
    /** "3 days ago", as YouTube words it. */
    published?:   string;
    /** Exact time, when known (subscription feeds). */
    publishedAt?: string;
    thumbnail?:   string;
    live?:        boolean;
    upcoming?:    boolean;
    short?:       boolean;
    /** In the history: watched while it was a live stream. */
    streamed?:    boolean;
}

/** A channel in a list. */
export interface ChannelItem {
    type:         'channel';
    id:           string;
    name:         string;
    handle?:      string;
    avatar?:      string;
    subscribers?: string;
}

/** A playlist in a list. */
export interface PlaylistItem {
    type:        'playlist';
    id:          string;
    title:       string;
    channel?:    ChannelRef;
    videoCount?: string;
    thumbnail?:  string;
}

/** Anything that can appear in a list. */
export type Item = VideoItem | ChannelItem | PlaylistItem;

/** Biome-ignore lint: youtubei.js nodes are loosely typed on purpose here. */
type Node = any;

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/**
 * Youtubei.js Text, plain strings, or nothing.
 *
 * @param {Node} t A string, a youtubei.js Text, or anything else
 *
 * @return {string | undefined}
 */
export function text(t: Node): string | undefined {
    if (t == null) {
        return undefined;
    }

    if (typeof t === 'string') {
        return t || undefined;
    }

    const s = typeof t.text === 'string' ? t.text : typeof t.toString === 'function' ? t.toString() : undefined;

    return s && s !== '[object Object]' && s !== 'N/A' ? s : undefined;
}

/**
 * "1:02:03" → 3723.
 *
 * @param {string | undefined} s A duration such as `4:13` or `1:02:03`
 *
 * @return {number | undefined}
 */
export function parseDuration(s: string | undefined): number | undefined {
    if (!s || !/^\d+(:\d{1,2}){0,2}$/.test(s.trim())) {
        return undefined;
    }

    return s
        .trim()
        .split(':')
        .reduce((acc, part) => acc * 60 + Number(part), 0);
}

// ---- images: every URL is rewritten to go through μTube's image proxy -------------------------

const IMG_PREFIX = '/api/v1/img';

/**
 * A YouTube image URL → the proxied path, or undefined for anything else.
 *
 * @param {string | undefined} url The image's address on YouTube
 *
 * @return {string | undefined}
 */
export function proxyImage(url: string | undefined): string | undefined {
    if (!url) {
        return undefined;
    }

    let u: URL;

    try {
        u = new URL(url.startsWith('//') ? `https:${url}` : url);
    } catch {
        return undefined;
    }

    if (/^i\d?\.ytimg\.com$/.test(u.hostname)) {
        return `${IMG_PREFIX}/ytimg${u.pathname}${u.search}`;
    }

    if (u.hostname === 'yt3.ggpht.com' || u.hostname === 'yt3.googleusercontent.com') {
        return `${IMG_PREFIX}/yt3${u.pathname}${u.search}`;
    }

    return undefined;
}

/**
 * The standard 320×180 thumbnail: exists for every video, small, and caches well.
 *
 * @param {string} id The video's ID
 *
 * @return {string}
 */
export const videoThumb = (id: string): string => `${IMG_PREFIX}/ytimg/vi/${id}/mqdefault.jpg`;

/**
 * The thumbnail from a list of sizes that is closest to `width` without being smaller (if possible).
 *
 * @param {Node}   list        YouTube's thumbnails
 * @param {number} [width=320] The width wanted (pixels)
 *
 * @return {string | undefined}
 */
function pickThumb(list: Node, width = 320): string | undefined {
    const arr = (Array.isArray(list) ? list : []).filter((t: Node) => t?.url);

    if (!arr.length) {
        return undefined;
    }

    const sorted = [...arr].sort((a, b) => (a.width ?? 0) - (b.width ?? 0));

    return (sorted.find((t) => (t.width ?? 0) >= width) ?? sorted.at(-1)).url;
}

/**
 * A channel avatar about 88 pixels wide, through the image proxy.
 *
 * @param {Node} thumbs YouTube's avatar thumbnails
 *
 * @return {string | undefined}
 */
export const avatarOf = (thumbs: Node): string | undefined => proxyImage(pickThumb(thumbs, 88));

// ---- nodes ------------------------------------------------------------------------------------

/**
 * The channel a name links to. Of several who made a video together, the first: their name opens a list of them.
 *
 * @param {Node} endpoint The link's youtubei.js endpoint
 *
 * @return {string | undefined} The channel's ID
 */
function linkedChannel(endpoint: Node): string | undefined {
    const payload = endpoint?.payload;
    const id      = payload?.browseId;

    if (typeof id === 'string') {
        return id.startsWith('UC') ? id : undefined;
    }

    return payload?.panelLoadingStrategy
        ? /"browseId":"(UC[\w-]{22})"/.exec(JSON.stringify(payload.panelLoadingStrategy))?.[1]
        : undefined;
}

/**
 * A channel reference from a youtubei.js author.
 *
 * @param {Node} a The author
 *
 * @return {ChannelRef | undefined}
 */
function channelFromAuthor(a: Node): ChannelRef | undefined {
    if (!a) {
        return undefined;
    }

    const id   = a.id && a.id !== 'N/A' ? String(a.id) : linkedChannel(a.endpoint);
    const name = text(a.name);

    if (!id && !name) {
        return undefined;
    }

    return { id: id ?? '', name, avatar: avatarOf(a.thumbnails) };
}

/**
 * Whether a node links to a Short.
 *
 * @param {Node} n The youtubei.js node
 *
 * @return {boolean}
 */
function isShortUrl(n: Node): boolean {
    const url = n?.endpoint?.metadata?.url ?? n?.endpoint?.payload?.url ?? '';

    return typeof url === 'string' && url.startsWith('/shorts/');
}

/**
 * The labels of a node's badges ("New", "4K", "CC"...).
 *
 * @param {Node} n The youtubei.js node
 *
 * @return {string[]}
 */
function badgeLabels(n: Node): string[] {
    const out: string[] = [];

    // The styles ("BADGE_STYLE_TYPE_LIVE_NOW", "LIVE") don't change with the language, unlike the labels.
    for (const b of n?.badges ?? []) {
        out.push(String(b?.label ?? b?.text ?? ''), String(b?.style ?? ''));
    }

    for (const o of n?.thumbnail_overlays ?? []) {
        out.push(String(o?.text ?? ''), String(o?.style ?? ''));
    }

    return out.map((s) => s.toUpperCase());
}

/**
 * A video from one of youtubei.js's video nodes.
 *
 * @param {Node} n The node
 *
 * @return {VideoItem | null} The video, or null if it has no valid ID
 */
function fromVideo(n: Node): VideoItem | null {
    const id = n.video_id ?? n.id;

    if (!VIDEO_ID.test(id ?? '')) {
        return null;
    }

    const durationText = text(n.length_text) ?? text(n.duration?.text) ?? undefined;
    const labels       = badgeLabels(n);
    const live         = !!n.is_live || labels.some((l) => l.includes('LIVE'));

    return {
        type: 'video',
        id,
        title:   text(n.title) ?? '',
        channel: channelFromAuthor(n.author),
        duration:
            typeof n.duration?.seconds === 'number' && n.duration.seconds > 0
                ? n.duration.seconds
                : parseDuration(durationText),
        views:     text(n.short_view_count) ?? text(n.view_count),
        published: text(n.published),
        thumbnail: videoThumb(id),
        live:      live || undefined,
        upcoming:  n.is_upcoming || labels.some((l) => l.includes('UPCOMING')) || undefined,
        short:     isShortUrl(n) || undefined,
    };
}

/**
 * LockupView: YouTube's newer card for videos, playlists and more.
 *
 * @param {Node} n The LockupView node
 *
 * @return {Item | null}
 */
function fromLockup(n: Node): Item | null {
    const kind         = String(n.content_type ?? '').toUpperCase();
    const id           = String(n.content_id ?? '');
    const title        = text(n.metadata?.title) ?? '';
    const rows: Node[] = n.metadata?.metadata?.metadata_rows ?? [];
    const partsOf = (row: Node) =>
        (row?.metadata_parts ?? []).map((p: Node) => text(p?.text)).filter(Boolean) as string[];
    const overlayBadges: string[] = [];
    let liveBadge                 = false;

    for (const o of n.content_image?.overlays ?? []) {
        for (const b of o?.badges ?? []) {
            if (text(b?.text)) {
                overlayBadges.push(text(b.text)!);
            }

            // "THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE" whatever the language; the text is "LIVE" only in English.
            if (/_LIVE$/.test(String(b?.badge_style ?? ''))) {
                liveBadge = true;
            }
        }
    }

    // In an artist's card (music searches) each song has one row: the artist, the views, and sometimes the date.
    // The artist is known by the link to their channel, or else by a name without a digit in it.
    const last   = partsOf(rows.at(-1));
    const linked = linkedChannel(rows[0]?.metadata_parts?.[0]?.text?.endpoint);
    const artistRow =
        rows.length === 1 && last.length >= 2 && (!!linked || (!/\d/.test(last[0]!) && /\d/.test(last[1]!)));

    // Channel: the avatar's link or the name's, and the first row when there is more than one (or the artist).
    const avatar      = n.metadata?.image;
    const channelId   = avatar?.renderer_context?.command_context?.on_tap?.payload?.browseId ?? linked;
    const channelName = rows.length >= 2 ? partsOf(rows[0])[0] : artistRow ? last[0] : undefined;
    const channel: ChannelRef | undefined =
        channelId || channelName
            ? { id: channelId ?? '', name: channelName, avatar: avatarOf(avatar?.avatar?.image ?? avatar?.image) }
            : undefined;

    if (kind === 'VIDEO' || (kind === '' && VIDEO_ID.test(id))) {
        if (!VIDEO_ID.test(id)) {
            return null;
        }

        const badge = overlayBadges.find((b) => /^\d+(:\d+)+$/.test(b)) ?? overlayBadges[0];
        const live  = liveBadge || overlayBadges.some((b) => /LIVE/i.test(b));

        return {
            type: 'video',
            id,
            title,
            channel,
            duration:  parseDuration(badge),
            views:     artistRow ? last[1] : last[0],
            published: artistRow ? last[2] : last[1],
            thumbnail: videoThumb(id),
            live:      live || undefined,
        };
    }

    if (kind === 'PLAYLIST' || kind === 'PODCAST') {
        if (!id) {
            return null;
        }

        const count = overlayBadges.find((b) => /\d/.test(b));
        const image = n.content_image?.primary_thumbnail?.image ?? n.content_image?.image;

        return { type: 'playlist', id, title, channel, videoCount: count, thumbnail: proxyImage(pickThumb(image)) };
    }

    return null;
}

/**
 * A Short from a ShortsLockupView node.
 *
 * @param {Node} n The node
 *
 * @return {VideoItem | null} The Short, or null if it has no valid ID
 */
function fromShortsLockup(n: Node): VideoItem | null {
    const id = n.on_tap_endpoint?.payload?.videoId ?? String(n.entity_id ?? '').replace(/^shorts-shelf-item-/, '');

    if (!VIDEO_ID.test(id ?? '')) {
        return null;
    }

    return {
        type: 'video',
        id,
        title:     text(n.overlay_metadata?.primary_text) ?? text(n.accessibility_text) ?? '',
        views:     text(n.overlay_metadata?.secondary_text),
        thumbnail: videoThumb(id),
        short:     true,
    };
}

/**
 * A Short from a ReelItem node.
 *
 * @param {Node} n The node
 *
 * @return {VideoItem | null} The Short, or null if it has no valid ID
 */
function fromReelItem(n: Node): VideoItem | null {
    const id = n.id ?? n.video_id;

    if (!VIDEO_ID.test(id ?? '')) {
        return null;
    }

    return {
        type: 'video',
        id,
        title:     text(n.title) ?? '',
        views:     text(n.views),
        thumbnail: videoThumb(id),
        short:     true,
    };
}

/**
 * A channel from a youtubei.js channel node.
 *
 * @param {Node} n The node
 *
 * @return {ChannelItem | null} The channel, or null if it has no ID
 */
function fromChannel(n: Node): ChannelItem | null {
    const id = n.id ?? n.author?.id;

    if (!id || id === 'N/A') {
        return null;
    }

    // YouTube's channel cards put the handle where the subscriber count used to be, and the
    // subscriber count where the video count used to be. Sort the texts by what they look like: the handle starts with
    // an @, and the subscriber count is the first other text with a digit in it, whatever the language.
    const texts = [text(n.subscriber_count), text(n.video_count), text(n.subscribers)].filter(Boolean) as string[];

    return {
        type: 'channel',
        id,
        name:        text(n.author?.name) ?? text(n.title) ?? '',
        handle:      texts.find((t) => t.startsWith('@')),
        subscribers: texts.find((t) => !t.startsWith('@') && /\d/.test(t)),
        avatar:      avatarOf(n.author?.thumbnails ?? n.thumbnails),
    };
}

/**
 * A playlist from a youtubei.js playlist node.
 *
 * @param {Node} n The node
 *
 * @return {PlaylistItem | null} The playlist, or null if it has no ID
 */
function fromPlaylist(n: Node): PlaylistItem | null {
    const id = n.id ?? n.playlist_id;

    if (!id) {
        return null;
    }

    return {
        type: 'playlist',
        id,
        title:      text(n.title) ?? '',
        channel:    channelFromAuthor(n.author),
        videoCount: text(n.video_count) ?? text(n.video_count_short),
        thumbnail:  proxyImage(pickThumb(n.thumbnails ?? n.first_videos?.[0]?.thumbnails)),
    };
}

const VIDEO_TYPES = new Set([
    'Video',
    'CompactVideo',
    'GridVideo',
    'PlaylistVideo',
    'PlaylistPanelVideo',
    'VideoCard',
    'WatchCardCompactVideo',
]);
const CONTAINER_KEYS = ['contents', 'items', 'content', 'videos', 'shelf'] as const;

/**
 * One node → one item, or null.
 *
 * @param {Node} n The youtubei.js node
 *
 * @return {Item | null}
 */
export function toItem(n: Node): Item | null {
    const t = n?.type;

    if (VIDEO_TYPES.has(t)) {
        return fromVideo(n);
    }

    if (t === 'LockupView') {
        return fromLockup(n);
    }

    if (t === 'ShortsLockupView') {
        return fromShortsLockup(n);
    }

    if (t === 'ReelItem') {
        return fromReelItem(n);
    }

    if (t === 'Channel' || t === 'GridChannel') {
        return fromChannel(n);
    }

    if (t === 'Playlist' || t === 'GridPlaylist') {
        return fromPlaylist(n);
    }

    return null;
}

/**
 * Every item in a list of nodes, looking inside shelves, sections and grids. Duplicates (the same video in two shelves)
 * are dropped.
 *
 * @param {Node}   nodes          A youtubei.js result, or part of one
 * @param {number} [limitDepth=6] How deep to look inside shelves and sections
 *
 * @return {Item[]}
 */
export function collectItems(nodes: Node, limitDepth = 6): Item[] {
    const out: Item[] = [];
    const seen        = new Set<string>();
    const visit = (n: Node, depth: number) => {
        if (!n || depth > limitDepth) {
            return;
        }

        if (Array.isArray(n)) {
            for (const x of n) {
                visit(x, depth);
            }

            return;
        }

        if (typeof n !== 'object') {
            return;
        }

        const item = toItem(n);

        if (item) {
            const key = `${item.type}:${item.id}`;

            if (!seen.has(key)) {
                seen.add(key);
                out.push(item);
            }

            return;
        }

        for (const k of CONTAINER_KEYS) {
            if (n[k]) {
                visit(n[k], depth + 1);
            }
        }
    };

    visit(nodes, 0);

    return out;
}
