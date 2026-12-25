// Every user setting, in one place. The built-in defaults are deliberately minimal: a search box
// and the video with its title and description. Everything else is opt-in.
//
// Adding a setting: add an entry here. The API, validation, defaults and locks pick it up. Its label on the settings
// page comes from the web app's translations (setting.<key>); the label here is for the API.
import { LANGUAGES, YOUTUBE_LANGUAGES, YOUTUBE_REGIONS } from '../i18n/languages.ts';

/** A setting's value. */
export type SettingValue = boolean | string | number;

/** What every setting has. */
interface Base {
    key:          string;
    label:        string;
    /** Stored only for accounts: guests can't have it (history, for instance). */
    accountOnly?: boolean;
    /** Only an admin can change it, by setting the default or a lock (e.g. the content filter). */
    adminOnly?:   boolean;
}

/** An on / off setting. */
export interface BoolSetting extends Base {
    type:    'boolean';
    default: boolean;
}

/** A setting with a fixed list of choices. */
export interface EnumSetting extends Base {
    type:    'enum';
    options: readonly string[];
    default: string;
}

/** A free-text setting that must match a pattern. */
export interface StringSetting extends Base {
    type:    'string';
    pattern: RegExp;
    default: string;
}

/** A number within a range. */
export interface NumberSetting extends Base {
    type:    'number';
    min:     number;
    max:     number;
    default: number;
}

/** Any setting. */
export type SettingDef = BoolSetting | EnumSetting | StringSetting | NumberSetting;

/**
 * Defines an on / off setting.
 *
 * @param {string}        key        Its key
 * @param {string}        label      What the settings page says
 * @param {boolean}       def        Its built-in default
 * @param {Partial<Base>} [extra={}] Other properties (accountOnly, adminOnly)
 *
 * @return {BoolSetting}
 */
const bool = (key: string, label: string, def: boolean, extra: Partial<Base> = {}): BoolSetting => ({
    key,
    label,
    type:    'boolean',
    default: def,
    ...extra,
});

/**
 * Defines a setting with a fixed list of choices.
 *
 * @param {string}            key        Its key
 * @param {string}            label      What the settings page says
 * @param {readonly string[]} options    The choices
 * @param {string}            def        Its built-in default
 * @param {Partial<Base>}     [extra={}] Other properties (accountOnly, adminOnly)
 *
 * @return {EnumSetting}
 */
const choice = (
    key: string,
    label: string,
    options: readonly string[],
    def: string,
    extra: Partial<Base> = {},
): EnumSetting => ({
    key,
    label,
    type: 'enum',
    options,
    default: def,
    ...extra,
});

const SB_ACTIONS    = ['skip', 'mute', 'show', 'ignore'] as const;
const SB_LABEL_ONLY = ['show', 'ignore'] as const;

/** Every setting, in the order the settings page shows them. */
export const SETTINGS: readonly SettingDef[] = [
    // Appearance
    choice('appearance.theme', 'Theme', ['system', 'dark', 'light'], 'system'),
    // The side menu as on a phone, on any screen: hidden behind ☰, opening over the page.
    bool('appearance.menuButton', 'Keep the side menu behind the ☰ button on every screen', false),
    choice('appearance.language', 'Language', ['auto', ...LANGUAGES.map((l) => l.code)], 'auto'),
    // How lists mark what has been watched (with a history or resuming on). "obvious" greys out what was finished.
    choice('appearance.watched', 'Watched videos in lists', ['subtle', 'obvious'], 'subtle', { accountOnly: true }),
    // What YouTube is asked in and for: searches, and YouTube's own titles and dates. "auto": the app's language,
    // and the browser's region.
    choice('appearance.youtubeLanguage', 'YouTube language', ['auto', ...YOUTUBE_LANGUAGES], 'auto'),
    choice('appearance.youtubeRegion', 'YouTube region', ['auto', ...YOUTUBE_REGIONS], 'auto'),

    // What is shown (all off unless noted)
    choice('show.description', 'Video description', ['expanded', 'collapsed', 'hidden'], 'expanded'),
    choice('show.comments', 'Comments', ['expanded', 'collapsed', 'hidden'], 'hidden'),
    bool('show.thumbnails', 'Thumbnails', true),
    bool('show.channelName', 'Channel names', false),
    bool('show.channelAvatars', 'Channel avatars', false),
    bool('show.duration', 'Video lengths', false),
    bool('show.uploadDate', 'Upload dates', false),
    bool('show.viewCount', 'View counts', false),
    bool('show.likeCount', 'Like counts', false),
    bool('show.subscriberCount', 'Subscriber counts', false),
    bool('show.dislikeCount', 'Dislike counts', false),
    bool('show.related', 'Related videos', false),
    bool('show.shorts', 'Shorts', false),
    bool('show.live', 'Live streams', false),
    bool('show.chapters', 'Chapters', false),
    // Fetched only as the pointer (or a finger) moves along the bar.
    bool('show.previews', 'Preview pictures on the seek bar', false),
    bool('show.searchSuggestions', 'Search suggestions (each keystroke goes to Google via the server)', false),
    bool('show.subscriptions', 'Subscriptions', false, { accountOnly: true }),
    bool('show.library', 'Saved videos', false, { accountOnly: true }),
    // Off: videos watched to the end leave the feed (known only with a history or the resume positions on).
    bool('show.watched', 'Watched videos in your subscriptions', true, { accountOnly: true }),
    // The Subscriptions page: its videos under the day they came out, rather than in one list.
    bool('show.byDay', 'Group the Subscriptions page by day', false, { accountOnly: true }),
    // With saved videos on: whether Watch later is shown beside the viewer's own playlists (it's kept either way).
    bool('show.watchLater', 'Watch later', true, { accountOnly: true }),
    // On the home page. Needs the resume positions: without privacy.resume there's nothing to continue.
    bool('show.continue', 'Continue watching on the home page', false, { accountOnly: true }),
    // Sections of the side menu; each also folds away, per browser.
    bool('show.menuChannels', 'Subscribed channels in the side menu', true, { accountOnly: true }),
    bool('show.menuPlaylists', 'Your playlists in the side menu', false, { accountOnly: true }),

    // Playback
    bool('playback.autoplay', 'Start playing when a video opens', false),
    choice('playback.next', 'Play the next video automatically', ['never', 'playlists', 'always'], 'playlists'),
    // Minutes without a tap, key or media button, for falling asleep to something long. Not on the TV app.
    choice(
        'playback.sleep',
        'Stop playing when nothing has been touched for',
        ['off', '10', '20', '30', '45', '60', '90', '120', '180', '240', '360'],
        'off',
    ),
    bool('playback.miniPlayer', 'Keep playing in a small player when you leave the video', true),
    bool('playback.fitPlayer', "Shape the player to the video (portrait and 4:3 videos without side bars)", true),
    // As the button below the video (or "t") last left it. Only on screens wide enough for two columns.
    bool('playback.theatre', 'Theatre mode: the player across the whole window', false),
    choice(
        'playback.quality',
        'Preferred quality',
        ['auto', '2160', '1440', '1080', '720', '480', '360', '240', '144'],
        'auto',
    ),
    { key: 'playback.speed', label: 'Playback speed', type: 'number', min: 0.25, max: 4, default: 1 },
    {
        key:     'playback.audioLanguage',
        label:   'Audio language ("original", or a language code to prefer a dub)',
        type:    'string',
        pattern: /^(original|[a-z]{2,3}(-[A-Za-z0-9]{2,8})?)$/,
        default: 'original',
    },
    bool('playback.captions', 'Show captions when available', false),
    bool('playback.audioOnly', 'Sound only: start videos without the picture', false),
    bool('playback.download', 'Download button', true),
    // When leaving a video that was finished (see finishPoint). Works without a history: the player says so.
    bool('playback.removeWatched', 'Remove videos from Watch later once watched', false, { accountOnly: true }),

    // Privacy (accounts only: guests never have anything recorded)
    bool('privacy.history', 'Keep a watch history', false, { accountOnly: true }),
    bool('privacy.resume', 'Remember where I stopped watching', false, { accountOnly: true }),

    // SponsorBlock (lookups use its hash-prefix API, so it never learns which video is playing)
    bool('sponsorblock.enabled', 'SponsorBlock', true),
    choice('sponsorblock.sponsor', 'Sponsors', SB_ACTIONS, 'skip'),
    choice('sponsorblock.selfpromo', 'Self-promotion', SB_ACTIONS, 'ignore'),
    choice('sponsorblock.interaction', 'Reminders to like and subscribe', SB_ACTIONS, 'ignore'),
    choice('sponsorblock.intro', 'Intros', SB_ACTIONS, 'ignore'),
    choice('sponsorblock.outro', 'End cards and credits', SB_ACTIONS, 'ignore'),
    choice('sponsorblock.preview', 'Previews and recaps', SB_ACTIONS, 'ignore'),
    choice('sponsorblock.hook', 'Hooks and teasers', SB_ACTIONS, 'ignore'),
    choice('sponsorblock.filler', 'Filler and tangents', SB_ACTIONS, 'ignore'),
    choice('sponsorblock.music_offtopic', 'Non-music parts of music videos', SB_ACTIONS, 'ignore'),
    choice('sponsorblock.poi_highlight', 'Highlight', SB_LABEL_ONLY, 'ignore'),
    choice('sponsorblock.exclusive_access', 'Whole-video labels (exclusive access, etc.)', SB_LABEL_ONLY, 'ignore'),

    // DeArrow (crowdsourced titles and thumbnails, hash-prefix API)
    bool('dearrow.titles', 'DeArrow: replace clickbait titles', false),
    bool(
        'dearrow.thumbnails',
        "DeArrow: replace clickbait thumbnails (DeArrow's thumbnail server is sent the video ID)",
        false,
    ),

    // Content filter: YouTube's own filters. Changed by the admin only (defaults and locks).
    //   off: none. restricted: YouTube Restricted Mode. kids: the YouTube Kids catalogue only.
    choice('filter.content', 'Content filter', ['off', 'restricted', 'kids'], 'off', { adminOnly: true }),
];

/** Starting points an account can choose, when it first signs in or later in its settings. */
export const PRESETS = ['minimal', 'youtube'] as const;

/** A starting point: this server's defaults (minimal, unless the admin changed them), or much as YouTube looks. */
export type Preset = (typeof PRESETS)[number];

/**
 * What the "youtube" preset changes. Not the history or resume positions (what's recorded is asked about separately),
 * nor anything that sends more to others than YouTube itself: dislike counts and DeArrow stay as they are.
 */
export const YOUTUBE_PRESET: Readonly<Record<string, SettingValue>> = {
    'show.description':       'collapsed',
    'show.comments':          'collapsed',
    'show.channelName':       true,
    'show.channelAvatars':    true,
    'show.duration':          true,
    'show.uploadDate':        true,
    'show.viewCount':         true,
    'show.likeCount':         true,
    'show.subscriberCount':   true,
    'show.related':           true,
    'show.shorts':            true,
    'show.live':              true,
    'show.chapters':          true,
    'show.previews':          true,
    'show.searchSuggestions': true,
    'show.subscriptions':     true,
    'show.library':           true,
    'show.continue':          true,
    'show.menuPlaylists':     true,
    'playback.autoplay':      true,
};

/** Every setting, by key. */
export const SETTINGS_BY_KEY: ReadonlyMap<string, SettingDef> = new Map(SETTINGS.map((s) => [s.key, s]));

/**
 * Every setting's built-in default, by key.
 *
 * @return {Record<string, SettingValue>}
 */
export function builtInDefaults(): Record<string, SettingValue> {
    return Object.fromEntries(SETTINGS.map((s) => [s.key, s.default]));
}

/**
 * Check one value against its setting; returns an error message or null.
 *
 * @param {string}  key   The setting's key
 * @param {unknown} value The value
 *
 * @return {string | null}
 */
export function validateSetting(key: string, value: unknown): string | null {
    const def = SETTINGS_BY_KEY.get(key);

    if (!def) {
        return `unknown setting: ${key}`;
    }

    switch (def.type) {
        case 'boolean':
            return typeof value === 'boolean' ? null : `${key} must be true or false`;
        case 'enum':
            return typeof value === 'string' && def.options.includes(value)
                ? null
                : `${key} must be one of: ${def.options.join(', ')}`;
        case 'string':
            return typeof value === 'string' && def.pattern.test(value) ? null : `${key} has an invalid value`;
        case 'number':
            return typeof value === 'number' && Number.isFinite(value) && value >= def.min && value <= def.max
                ? null
                : `${key} must be a number from ${def.min} to ${def.max}`;
    }
}

/**
 * The schema as JSON, for clients that build settings screens from it.
 *
 * @return {unknown[]}
 */
export function schemaJson(): unknown[] {
    return SETTINGS.map((s) => {
        const { pattern, ...rest } = s as SettingDef & { pattern?: RegExp };

        return pattern ? { ...rest, pattern: pattern.source } : rest;
    });
}
