// The browser's client for μTube's API. Types come straight from the server code (type-only
// imports, erased at build), so the two can't drift apart.
import { signal }                     from '@preact/signals';
import type { Locale }                from '../../src/i18n/languages.ts';
import type { Comment, VideoDetails } from '../../src/youtube/content.ts';

import type { ChannelItem, Item, PlaylistItem, VideoItem } from '../../src/youtube/normalize.ts';

import { hasMessage, t } from './i18n.ts';

export type { ChannelItem, Comment, Item, PlaylistItem, VideoItem };

/** One page of a list, with a token for the next page. */
export interface Page<T = Item> {
    items: T[];
    next?: string;
}

/** A SponsorBlock segment and what to do with it. */
export interface Segment {
    category: string;
    action:   'skip' | 'mute' | 'show' | 'label' | 'highlight';
    start?:   number;
    end?:     number;
}

/** A video as the watch page gets it (only what the viewer's settings allow). */
export type Video = Omit<VideoDetails, 'channel' | 'related' | 'views' | 'likes' | 'thumbnail'> & {
    /** From where it counts as watched to the end (seconds); absent for live streams. */
    finishAt?:      number;
    channel?:       { id: string; name?: string; avatar?: string; subscribers?: string };
    /** Left out when the viewer has thumbnails switched off (show.thumbnails). */
    thumbnail?:     string;
    related?:       Item[];
    views?:         number;
    likes?:         number;
    dislikes?:      number;
    originalTitle?: string;
    segments?:      Segment[];
};

/** A channel's header. */
export interface Channel {
    id:           string;
    name:         string;
    handle?:      string;
    description?: string;
    avatar?:      string;
    subscribers?: string;
    tabs:         Array<'videos' | 'shorts' | 'live' | 'playlists'>;
    /** Its videos can be searched. */
    search?:      boolean;
}

/** An account, as the API shows it. */
export interface User {
    id:          number;
    username:    string;
    displayName: string;
    role:        'admin' | 'member' | 'child';
    disabled:    boolean;
    createdAt:   number;
}

/** A setting's value. */
export type SettingValue = boolean | string | number;

/** The settings that apply to the viewer, which of them they can't change, and where each came from. */
export interface EffectiveSettings {
    values:  Record<string, SettingValue>;
    locked:  string[];
    sources: Record<string, 'builtin' | 'default' | 'user' | 'locked'>;
}

/** Who the viewer is: their account (or guest), settings, and the language and region they get. */
export interface Me {
    kind:     'user' | 'guest';
    user:     User | null;
    settings: EffectiveSettings;
    locale:   Locale;
    /** A new account that hasn't chosen how μTube starts out for it yet. */
    welcome?: boolean;
}

/** A setting as the API describes it, for the settings page. */
export interface SettingDef {
    key:          string;
    label:        string;
    type:         'boolean' | 'enum' | 'string' | 'number';
    default:      SettingValue;
    options?:     string[];
    min?:         number;
    max?:         number;
    pattern?:     string;
    accountOnly?: boolean;
    adminOnly?:   boolean;
}

/** An API call that failed, with the server's message (in the viewer's language when it has a code) and status. */
export class ApiError extends Error {
    /**
     * Creates the error.
     *
     * @param {string} message The message to show
     * @param {number} status  The HTTP status (0 when the server couldn't be reached)
     * @param {string} [code]  The server's name for the error, if it has one
     */
    constructor(
        message: string,
        readonly status: number,
        readonly code?: string,
    ) {
        super(message);
    }
}

/**
 * The message for a failed call: the translation of its code when there is one, otherwise the server's own words.
 *
 * @param {any}    data   The response body
 * @param {number} status The HTTP status
 *
 * @return {string}
 */
export function errorMessage(data: any, status: number): string {
    const key = `error.${data?.code}`;

    if (data?.code && hasMessage(key)) {
        return t(key, data.params);
    }

    return typeof data?.error === 'string' ? data.error : t('error.http', { status: String(status) });
}

/** Goes up whenever the viewer's playlists or subscriptions change, so the side menu lists them afresh. */
export const listsChanged = signal(0);

/**
 * Calls the μTube API: JSON in and out.
 *
 * @template T What the response contains
 * @param {string}                                                    path      The path, under /api/v1 unless it starts
 *                                                                              with /api/
 * @param {{ method?: string; body?: unknown; signal?: AbortSignal }} [init={}] The method, the body (sent as JSON) and
 *                                                                              an abort signal
 *
 * @return {Promise<T>} The parsed response
 *
 * @throws {ApiError} When the server answers with an error
 */
export async function api<T = unknown>(
    path: string,
    init: { method?: string; body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
    let res: Response;

    try {
        res = await fetch(path.startsWith('/api/') ? path : `/api/v1${path}`, {
            method:  init.method ?? 'GET',
            headers: init.body !== undefined ? { 'content-type': 'application/json' } : {},
            body:    init.body !== undefined ? JSON.stringify(init.body) : undefined,
            signal:  init.signal,
        });
    } catch (err) {
        if (init.signal?.aborted) {
            throw err;
        }

        throw new ApiError(t('error.network'), 0);
    }

    const text    = await res.text();
    let data: any = null;

    try {
        data = text ? JSON.parse(text) : null;
    } catch {
        data = null;
    }

    if (!res.ok) {
        throw new ApiError(errorMessage(data, res.status), res.status, data?.code);
    }

    if ((init.method ?? 'GET') !== 'GET' && /^\/(me\/playlists|subscriptions)\b/.test(path)) {
        listsChanged.value++;
    }

    return data as T;
}

/**
 * Encodes a value for a URL.
 *
 * @param {string} v The value
 *
 * @return {string}
 */
export const q = (v: string): string => encodeURIComponent(v);
