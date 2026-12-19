import type { CaptionTrack } from './captions.ts';

/** Where streams come from: direct links or SABR. */
export type SourceName = 'plain' | 'sabr';

/** A source, or `auto` to follow the configured order. */
export type SourceChoice = SourceName | 'auto';

/** Inclusive byte range. */
export interface ByteRange {
    start: number;
    end:   number;
}

/** One adaptive format, as the player sees it in the DASH manifest. */
export interface StreamFormat {
    /** Stable id within a video: the itag (DRC and non-default audio tracks are left out). */
    key:              string;
    itag:             number;
    kind:             'video' | 'audio';
    mimeType:         string;
    codecs:           string;
    bitrate:          number;
    contentLength:    number;
    /** Last-modified stamp: two sources serve byte-identical files only when this matches. */
    lmt:              string;
    width?:           number;
    height?:          number;
    fps?:             number;
    qualityLabel?:    string;
    audioSampleRate?: number;
    audioChannels?:   number;
    language?:        string;
    initRange:        ByteRange;
    indexRange:       ByteRange;
}

/** A video's formats from one source. */
export interface StreamSet {
    videoId:     string;
    source:      SourceName;
    /** Which YouTube client produced it (VISIONOS, ANDROID_VR, WEB / SABR, ...). */
    client:      string;
    durationSec: number;
    formats:     StreamFormat[];
    /** Caption tracks the video offers (fetched only when a viewer turns one on). */
    captions?:   CaptionTrack[];
}

/** Values to fill into an error's translated message, by name. */
export type ErrorParams = Record<string, string | number>;

/**
 * An error with the HTTP status the API should answer with. `fatal` means no other source can help either. A `code`
 * names the message for the web app's translations (error.<code>); without one, the English message is shown.
 */
export class StreamError extends Error {
    readonly status: number;
    readonly fatal: boolean;
    readonly code?: string;
    readonly params?: ErrorParams;

    /**
     * Creates the error.
     *
     * @param {string}      message       What went wrong, worded for the user (in English)
     * @param {number}      [status=502]  The HTTP status to answer with
     * @param {boolean}     [fatal=false] Whether another source won't help either (e.g. the video is private)
     * @param {string}      [code]        The message's name, for translations
     * @param {ErrorParams} [params]      Values the translated message needs
     */
    constructor(message: string, status = 502, fatal = false, code?: string, params?: ErrorParams) {
        super(message);
        this.status = status;
        this.fatal  = fatal;
        this.code   = code;
        this.params = params;
    }
}

/** How long YouTube isn't asked again after its "not a bot" wall, longer each time in a row. */
export const WALL_PAUSES_MS = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000] as const;

/**
 * Whether a player response is YouTube's "Sign in to confirm you're not a bot" wall.
 *
 * @param {string} status The response's playability status
 * @param {string} reason Its reason
 *
 * @return {boolean}
 */
export const isWall = (status: string, reason: string): boolean => status === 'LOGIN_REQUIRED' && /bot/i.test(reason);

/** YouTube's "not a bot" wall stands in front of every video: it's blocking this server's address. */
export class BlockedError extends StreamError {
    /**
     * Creates the error.
     *
     * @param {string} detail What was refused, for the log
     */
    constructor(detail: string) {
        super(`YouTube is blocking this server's address for now (${detail})`, 502, false, 'youtubeBlocked');
    }
}
