// The OpenAPI 3.1 description of /api/v1, served at /api/v1/openapi.json. Kept beside the routes:
// when a route changes, change its line here (test/openapi.test.ts checks every route is listed).
import { VERSION } from '../version.ts';

/** The HTTP methods the API uses. */
type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

/** One API operation, as the route table describes it. */
interface Op {
    summary:   string;
    tag:       string;
    /** Who may call it. */
    auth?:     'public' | 'viewer' | 'user' | 'admin';
    query?:    Record<string, string>;
    body?:     string;
    response?: string;
    status?:   number;
}

/** A JSON Schema object, as OpenAPI 3.1 uses them. */
type Schema = Record<string, unknown>;

/**
 * A reference to one of the document's schemas.
 *
 * @param {string} name The schema's name
 *
 * @return {Schema}
 */
const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });

/**
 * The schema of a page of a list.
 *
 * @param {string} item The schema name of the list's items
 *
 * @return {Schema}
 */
const page = (item: string): Schema => ({
    type: 'object',
    properties: {
        items: { type: 'array', items: ref(item) },
        next:  { type: 'string', description: 'Pass back as ?next= for more' },
    },
    required: ['items'],
});

const ROUTES: Record<string, Partial<Record<Method, Op>>> = {
    '/instance': {
        get: {
            summary:  'App, version, whether setup is needed, guest access',
            tag:      'instance',
            auth:     'public',
            response: 'Instance',
        },
    },
    '/settings/schema': {
        get: { summary: 'Every setting: key, label, type, default, options', tag: 'settings', auth: 'public' },
    },
    '/setup': {
        post: {
            summary:  'Create the first admin (needs the setup code from the server log)',
            tag:      'accounts',
            auth:     'public',
            body:     'Setup',
            response: 'UserResponse',
            status:   201,
        },
    },
    '/auth/login': {
        post: {
            summary:  'Sign in; sets the session cookie',
            tag:      'accounts',
            auth:     'public',
            body:     'Login',
            response: 'UserResponse',
        },
    },
    '/auth/logout': { post: { summary: 'End the cookie session', tag: 'accounts', auth: 'public', status: 204 } },
    '/me': {
        get: {
            summary: 'Who is asking (user or guest), their settings, and their language and region',
            tag:     'accounts',
            auth:    'viewer',
        },
    },
    '/me/settings': {
        get: { summary: 'Effective settings', tag: 'settings', auth: 'viewer', response: 'EffectiveSettings' },
        patch: {
            summary:  'Change your settings; null resets one to its default',
            tag:      'settings',
            auth:     'user',
            body:     'SettingsPatch',
            response: 'EffectiveSettings',
        },
    },
    '/me/preset': {
        post: {
            summary:  'Start from a preset: "minimal" (the defaults) or "youtube"; settings it has no say in stay',
            tag:      'settings',
            auth:     'user',
            body:     'PresetChoice',
            response: 'EffectiveSettings',
        },
    },
    '/me/password': {
        post: {
            summary: 'Change your password (signs out other sessions)',
            tag:     'accounts',
            auth:    'user',
            body:    'PasswordChange',
            status:  204,
        },
    },
    '/me/sessions': { get: { summary: 'Your web sessions and device tokens', tag: 'accounts', auth: 'user' } },
    '/me/sessions/{id}': {
        delete: { summary: 'Revoke a session or device token', tag: 'accounts', auth: 'user', status: 204 },
    },
    '/me/devices': {
        post: {
            summary: 'Create a device token for an app (shown once)',
            tag:     'accounts',
            auth:    'user',
            body:    'DeviceName',
            status:  201,
        },
    },
    '/admin/users': {
        get: { summary: 'List accounts', tag: 'admin', auth: 'admin' },
        post: {
            summary: 'Create an account (admin, member or child)',
            tag:     'admin',
            auth:    'admin',
            body:    'NewUser',
            status:  201,
        },
    },
    '/admin/users/{id}': {
        patch:  { summary: 'Change display name, role or disabled', tag: 'admin', auth: 'admin' },
        delete: { summary: 'Delete an account', tag: 'admin', auth: 'admin', status: 204 },
    },
    '/admin/users/{id}/password': {
        post: { summary: "Set an account's password", tag: 'admin', auth: 'admin', status: 204 },
    },
    '/admin/users/{id}/settings': {
        get: { summary: "An account's effective settings", tag: 'admin', auth: 'admin', response: 'EffectiveSettings' },
    },
    '/admin/users/{id}/locks': {
        get: { summary: "An account's locked settings", tag: 'admin', auth: 'admin' },
        patch: {
            summary: 'Lock settings to values (null unlocks)',
            tag:     'admin',
            auth:    'admin',
            body:    'SettingsPatch',
        },
    },
    '/admin/guest-locks': {
        get: { summary: 'Settings locked for guests', tag: 'admin', auth: 'admin' },
        patch: {
            summary: 'Lock settings for guests (null unlocks)',
            tag:     'admin',
            auth:    'admin',
            body:    'SettingsPatch',
        },
    },
    '/admin/defaults': {
        get: { summary: 'Default settings (for guests and new accounts)', tag: 'admin', auth: 'admin' },
        patch: {
            summary: 'Change defaults (null restores the built-in one)',
            tag:     'admin',
            auth:    'admin',
            body:    'SettingsPatch',
        },
    },
    '/admin/instance': {
        get:   { summary: 'Instance configuration (guest access)', tag: 'admin', auth: 'admin' },
        patch: { summary: 'Change instance configuration', tag: 'admin', auth: 'admin' },
    },
    '/admin/server': {
        get: {
            summary: 'Windows desktop mode only: port, other devices, start with Windows',
            tag:     'admin',
            auth:    'admin',
        },
        patch: {
            summary: 'Change them; a new port or network setting restarts μTube (restarting: true)',
            tag:     'admin',
            auth:    'admin',
        },
    },
    '/speakers': {
        get: {
            summary: 'The speakers and groups you may use (every one, for an admin), and what you have playing on them',
            tag:     'speakers',
            auth:    'user',
        },
    },
    '/speakers/sessions': {
        get: { summary: 'What you have playing on speakers', tag: 'speakers', auth: 'user' },
        post: {
            summary: 'Play a video on speakers, taking them over from whoever uses them',
            tag:     'speakers',
            auth:    'user',
            body:    'SpeakerPlay',
            status:  201,
        },
    },
    '/speakers/sessions/{id}': {
        patch: {
            summary: 'Pause or carry on, jump, go to the next or previous video, change the speakers or the volume',
            tag:     'speakers',
            auth:    'user',
            body:    'SpeakerChange',
        },
        delete: {
            summary: 'Stop, and learn where it stopped',
            tag:     'speakers',
            auth:    'user',
            query:   { ungroup: '1 to take the speakers out of their group too' },
        },
    },
    '/admin/speaker-groups': {
        post: {
            summary: 'Save speakers often used together under a name',
            tag:     'speakers',
            auth:    'admin',
            body:    'SpeakerGroup',
            status:  201,
        },
    },
    '/admin/speaker-groups/{id}': {
        delete: { summary: 'Forget a group', tag: 'speakers', auth: 'admin', status: 204 },
    },
    '/admin/speakers': {
        get: {
            summary: 'Every speaker with who may use it, and the address speakers reach μTube at',
            tag:     'speakers',
            auth:    'admin',
        },
        patch: {
            summary: 'Set the address speakers reach μTube at ("" for none)',
            tag:     'speakers',
            auth:    'admin',
            body:    'SpeakerUrl',
        },
    },
    '/admin/speakers/find': {
        post: {
            summary: 'Search the network for speakers, or ask one at an address, which lists the others',
            tag:     'speakers',
            auth:    'admin',
            body:    'SpeakerFind',
        },
    },
    '/admin/speakers/{id}': {
        patch: {
            summary: "Change a speaker's name in μTube, or the accounts that may use it",
            tag:     'speakers',
            auth:    'admin',
            body:    'SpeakerPatch',
        },
        delete: { summary: 'Forget a speaker', tag: 'speakers', auth: 'admin', status: 204 },
    },
    '/admin/speakers/grouped': {
        get: {
            summary: 'The speakers that are in a group now, whoever grouped them, and with which others',
            tag:     'speakers',
            auth:    'admin',
        },
    },
    '/admin/speakers/{id}/ungroup': {
        post: {
            summary: 'Take a speaker out of its group; what the group plays carries on without it',
            tag:     'speakers',
            auth:    'admin',
            status:  204,
        },
    },
    '/admin/speakers/{id}/test': {
        post: {
            summary: 'Play a short sound on a speaker: played, unreachable, notFetched or refused',
            tag:     'speakers',
            auth:    'admin',
        },
    },
    '/admin/status': {
        get: {
            summary:
                'Server status in counts: playback, PO tokens, what is running, recent problems (never which videos)',
            tag:  'admin',
            auth: 'admin',
        },
    },
    '/admin/tv-checks': {
        get: {
            summary: 'What TVs that opened /tv/check can do (the last 10, kept in memory), newest first',
            tag:     'admin',
            auth:    'admin',
        },
    },
    '/tv/accounts': {
        get: {
            summary: "The accounts a TV can ask to be, whether guests may watch, and the TV's language (local network)",
            tag:     'accounts',
            auth:    'public',
        },
    },
    '/tv/link': {
        post: {
            summary: 'Ask, from a TV, to be signed in as an account; answers a secret to ask about it with, and a code',
            tag:     'accounts',
            auth:    'public',
            body:    'TvLink',
            status:  201,
        },
    },
    '/tv/link/{secret}': {
        get: {
            summary: "A TV's request: pending, denied or expired; once allowed, signs the TV in with a cookie (once)",
            tag:     'accounts',
            auth:    'public',
        },
        delete: { summary: "Withdraw a TV's request", tag: 'accounts', auth: 'public', status: 204 },
    },
    '/tv/requests': {
        get: {
            summary: 'TVs waiting to be signed in as your account (any account, for admins)',
            tag:     'accounts',
            auth:    'user',
        },
    },
    '/tv/requests/{id}': {
        post: {
            summary: "Allow or deny a TV's request, optionally naming it",
            tag:     'accounts',
            auth:    'user',
            body:    'TvAnswer',
            status:  204,
        },
    },
    '/search': {
        get: {
            summary: 'Search YouTube',
            tag:     'content',
            auth:    'viewer',
            query: {
                q:        'search terms',
                type:     'all | video | channel | playlist',
                date:     'today | week | month | year',
                duration: 'under_three_mins | three_to_twenty_mins | over_twenty_mins',
                sort:     'popularity (default: relevance)',
                features: 'comma-separated: live, 4k, hd, subtitles, creative_commons, 360, vr180, hdr',
                next:     'continuation token',
            },
            response: 'ItemPage',
        },
    },
    '/search/suggestions': {
        get: {
            summary: 'Search suggestions (needs show.searchSuggestions)',
            tag:     'content',
            auth:    'viewer',
            query:   { q: 'partial query' },
        },
    },
    '/videos/{id}': {
        get: {
            summary:  'A video: details, plus whatever the viewer has switched on',
            tag:      'content',
            auth:     'viewer',
            response: 'Video',
        },
    },
    '/videos/{id}/comments': {
        get: {
            summary:  'Comments (needs show.comments other than hidden)',
            tag:      'content',
            auth:     'viewer',
            query:    { sort: 'top | new', next: 'continuation token' },
            response: 'CommentPage',
        },
    },
    '/comments/replies': {
        get: {
            summary:  "A comment's replies (its `replies` token)",
            tag:      'content',
            auth:     'viewer',
            query:    { next: 'replies token' },
            response: 'CommentPage',
        },
    },
    '/channels/{id}': {
        get: { summary: 'A channel (UC… id or @handle)', tag: 'content', auth: 'viewer', response: 'Channel' },
    },
    '/channels/{id}/search': {
        get: {
            summary:  "Search a channel's videos (not with the Kids filter)",
            tag:      'content',
            auth:     'viewer',
            query:    { q: 'what to look for', next: 'continuation token' },
            response: 'ItemPage',
        },
    },
    '/channels/{id}/{tab}': {
        get: {
            summary:  'A channel tab: videos, shorts, live or playlists',
            tag:      'content',
            auth:     'viewer',
            query:    { next: 'continuation token' },
            response: 'ItemPage',
        },
    },
    '/playlists/{id}': {
        get: {
            summary: 'A playlist and its first videos',
            tag:     'content',
            auth:    'viewer',
            query:   { next: 'continuation token' },
        },
    },
    '/img/{host}/{path}': {
        get: {
            summary: 'Image proxy (ytimg, yt3) for thumbnails and avatars; 404: no such image, 502: not now',
            tag:     'content',
            auth:    'viewer',
        },
    },
    '/img/dearrow/{id}/{time}': {
        get: { summary: 'DeArrow thumbnail (falls back to YouTube’s)', tag: 'content', auth: 'viewer' },
    },
    '/feed': {
        get: {
            summary:  'Subscription feed, newest first',
            tag:      'subscriptions',
            auth:     'user',
            query:    { next: 'cursor' },
            response: 'ItemPage',
        },
    },
    '/feed/days': {
        get: {
            summary: 'Subscription feed by day, the newest day first, each with its first videos: {days, next}',
            tag:     'subscriptions',
            auth:    'user',
            query:   { tz: 'the time zone days are in: Europe/London, +01:00 (default UTC)', next: 'cursor' },
        },
    },
    '/feed/days/{date}': {
        get: {
            summary: 'One day (YYYY-MM-DD) of the subscription feed, oldest first',
            tag:     'subscriptions',
            auth:    'user',
            query: {
                tz:   'the time zone the day is in: Europe/London, +01:00 (default UTC)',
                next: 'cursor',
                keep: 'video IDs (comma-separated) to keep although they are watched and show.watched is off',
            },
        },
    },
    '/subscriptions': { get: { summary: 'Your subscriptions', tag: 'subscriptions', auth: 'user' } },
    '/subscriptions/export': {
        get: {
            summary: 'Download your subscriptions',
            tag:     'subscriptions',
            auth:    'user',
            query:   { format: 'opml | newpipe | csv' },
        },
    },
    '/subscriptions/import': {
        post: {
            summary: 'Import Takeout / NewPipe / FreeTube / Invidious / OPML',
            tag:     'subscriptions',
            auth:    'user',
            body:    'Import',
        },
    },
    '/subscriptions/{channel}': {
        get:    { summary: 'Whether you follow a channel', tag: 'subscriptions', auth: 'user' },
        put:    { summary: 'Subscribe (UC… id or @handle)', tag: 'subscriptions', auth: 'user' },
        delete: { summary: 'Unsubscribe', tag: 'subscriptions', auth: 'user', status: 204 },
    },
    '/me/playlists': {
        get: { summary: 'Your playlists, Watch later first (needs show.library)', tag: 'library', auth: 'user' },
        post: {
            summary: 'New playlist ({name}, optionally with a first video)',
            tag:     'library',
            auth:    'user',
            status:  201,
        },
    },
    '/me/playlists/import': {
        post: {
            summary: 'Copy a YouTube playlist ({url}), or import a Google Takeout playlist CSV ({name, data})',
            tag:     'library',
            auth:    'user',
        },
    },
    '/me/saved/{videoId}': { get: { summary: 'Which of your playlists hold a video', tag: 'library', auth: 'user' } },
    '/me/playlists/{id}': {
        get: {
            summary: 'A playlist and its videos (id or "watch-later")',
            tag:     'library',
            auth:    'user',
            query:   { next: 'cursor' },
        },
        patch:  { summary: 'Rename', tag: 'library', auth: 'user' },
        delete: { summary: 'Delete a playlist', tag: 'library', auth: 'user', status: 204 },
    },
    '/me/playlists/{id}/items': {
        delete: {
            summary: 'Remove all of its videos, or only those watched to the end',
            tag:     'library',
            auth:    'user',
            query:   { what: 'all | finished' },
        },
    },
    '/me/playlists/{id}/items/{videoId}': {
        put: {
            summary: 'Save a video (body: what the page knows: title, channelId, channelName, duration)',
            tag:     'library',
            auth:    'user',
            status:  204,
        },
        patch: {
            summary: 'Move a video ({before: videoId}, or {} for the end)',
            tag:     'library',
            auth:    'user',
            status:  204,
        },
        delete: { summary: 'Remove a video', tag: 'library', auth: 'user', status: 204 },
    },
    '/history': {
        get: {
            summary:  'Watch history (needs privacy.history)',
            tag:      'history',
            auth:     'user',
            query:    { next: 'cursor' },
            response: 'ItemPage',
        },
        delete: {
            summary: 'Clear history, resume positions, or both',
            tag:     'history',
            auth:    'user',
            query:   { what: 'all | history | resume' },
            status:  204,
        },
    },
    '/history/progress': {
        get: {
            summary: 'Watched markers for lists: {videoId: {progress?, watched, finished, again?}}',
            tag:     'history',
            auth:    'viewer',
            query:   { ids: 'comma-separated video IDs (up to 100)' },
        },
    },
    '/history/continue': {
        get: {
            summary:  'Videos stopped part way through, the last watched first (needs privacy.resume)',
            tag:      'history',
            auth:     'user',
            response: 'ItemPage',
        },
    },
    '/history/{videoId}': {
        get: { summary: 'Where to resume a video (needs privacy.resume)', tag: 'history', auth: 'viewer' },
        post: {
            summary: 'Report playback progress (stored only as settings allow)',
            tag:     'history',
            auth:    'viewer',
            body:    'Progress',
            status:  204,
        },
        delete: {
            summary: 'Remove one video from history, or only where it was left',
            tag:     'history',
            auth:    'user',
            query:   { what: 'all | resume' },
            status:  204,
        },
    },
};

/**
 * An object schema.
 *
 * @param {Record<string, unknown>} properties    Its properties' schemas
 * @param {string[]}                [required=[]] The properties it must have
 *
 * @return {Schema}
 */
const S = (properties: Record<string, unknown>, required: string[] = []): Schema => ({
    type: 'object',
    properties,
    ...(required.length ? { required } : {}),
});
const str  = { type: 'string' };
const num  = { type: 'number' };
const bool = { type: 'boolean' };

const SCHEMAS = {
    // The code, when there is one, names the error for translation ("error.<code>" in the web app's messages); the
    // params fill its placeholders. The error text itself is English.
    Error: S(
        {
            error:  str,
            code:   str,
            params: { type: 'object', additionalProperties: { type: ['string', 'number'] } },
        },
        ['error'],
    ),
    Instance: S({ app: str, version: str, setupRequired: bool, guests: S({ enabled: bool, allowedHere: bool }) }),
    User: S({
        id:          num,
        username:    str,
        displayName: str,
        role:        { enum: ['admin', 'member', 'child'] },
        disabled:    bool,
        createdAt:   num,
    }),
    UserResponse: S({ user: ref('User') }),
    Setup: S(
        { setupCode: str, username: str, password: str, displayName: str },
        ['setupCode', 'username', 'password'],
    ),
    Login:          S({ username: str, password: str }, ['username', 'password']),
    PasswordChange: S({ currentPassword: str, newPassword: str }, ['currentPassword', 'newPassword']),
    DeviceName:     S({ name: str }, ['name']),
    TvLink:         S({ userId: { type: 'integer' }, name: str }, ['userId']),
    TvAnswer:       S({ allow: bool, name: str }, ['allow']),
    NewUser: S({ username: str, password: str, displayName: str, role: { enum: ['admin', 'member', 'child'] } }, [
        'username',
        'password',
    ]),
    SettingsPatch: { type: 'object', additionalProperties: { type: ['boolean', 'string', 'number', 'null'] } },
    EffectiveSettings: S({
        values:  { type: 'object' },
        locked:  { type: 'array', items: str },
        sources: { type: 'object' },
    }),
    ChannelRef: S({ id: str, name: str, avatar: str, subscribers: str }),
    VideoItem: S({
        type:        { const: 'video' },
        id:          str,
        title:       str,
        channel:     ref('ChannelRef'),
        duration:    num,
        views:       str,
        viewCount:   num,
        published:   str,
        publishedAt: str,
        thumbnail:   str,
        live:        bool,
        upcoming:    bool,
        short:       bool,
    }),
    ChannelItem: S({ type: { const: 'channel' }, id: str, name: str, handle: str, avatar: str, subscribers: str }),
    PlaylistItem: S({
        type:       { const: 'playlist' },
        id:         str,
        title:      str,
        channel:    ref('ChannelRef'),
        videoCount: str,
        thumbnail:  str,
    }),
    Item: {
        oneOf:         [ref('VideoItem'), ref('ChannelItem'), ref('PlaylistItem')],
        discriminator: { propertyName: 'type' },
    },
    ItemPage: page('Item'),
    Segment: S({
        category: str,
        action:   { enum: ['skip', 'mute', 'show', 'label', 'highlight'] },
        start:    num,
        end:      num,
    }),
    Video: S({
        id:            str,
        title:         str,
        originalTitle: str,
        description:   str,
        channel:       ref('ChannelRef'),
        duration:      num,
        views:         num,
        likes:         num,
        dislikes:      num,
        published:     str,
        live:          bool,
        upcoming:      bool,
        thumbnail:     str,
        aspect:        num,
        chapters:      { type: 'array', items: S({ title: str, start: num }) },
        previews:      S({ sheet: str, width: num, height: num, count: num, columns: num, rows: num, interval: num }),
        related:       { type: 'array', items: ref('Item') },
        segments:      { type: 'array', items: ref('Segment') },
        finishAt:      num,
        playable:      bool,
        reason:        str,
    }),
    Comment: S({
        id:         str,
        text:       str,
        author:     ref('ChannelRef'),
        published:  str,
        likes:      str,
        replyCount: num,
        replies:    str,
        pinned:     bool,
        byOwner:    bool,
    }),
    CommentPage: { ...page('Comment'), properties: { ...(page('Comment').properties as Schema), count: str } },
    Channel: S({
        id:          str,
        name:        str,
        handle:      str,
        description: str,
        avatar:      str,
        subscribers: str,
        tabs:        { type: 'array', items: { enum: ['videos', 'shorts', 'live', 'playlists'] } },
    }),
    Import:       S({ data: str }, ['data']),
    PresetChoice: S({ preset: { enum: ['minimal', 'youtube'] }, record: bool }, ['preset']),
    SpeakerList: S(
        {
            items:    { type: 'array', items: S({ id: str, title: str }, ['id']) },
            playlist: { type: 'object' },
            loop:     bool,
        },
        ['items'],
    ),
    SpeakerPlay: S(
        { videoId: str, speakers: { type: 'array', items: num }, position: num, list: ref('SpeakerList') },
        ['videoId', 'speakers'],
    ),
    SpeakerChange: S({
        playing:  bool,
        position: num,
        speakers: { type: 'array', items: num },
        volume:   num,
        speaker:  num,
        step:     { type: 'integer', enum: [1, -1] },
        back:     bool,
        list:     ref('SpeakerList'),
        loop:     bool,
    }),
    SpeakerGroup: S({ name: str, speakers: { type: 'array', items: num } }, ['name', 'speakers']),
    SpeakerUrl:   S({ url: str }, ['url']),
    SpeakerFind:  S({ address: str }),
    SpeakerPatch: S({ label: str, users: { type: 'array', items: num } }),
    Progress: S(
        {
            position:    num,
            duration:    num,
            title:       str,
            channelId:   str,
            channelName: str,
            finished:    bool,
            finishAt:    num,
            left:        bool,
        },
        ['position'],
    ),
};

const AUTH_NOTE: Record<NonNullable<Op['auth']>, string> = {
    public: 'No sign-in needed.',
    viewer: 'Signed-in users, and guests when the admin allows them.',
    user:   'Signed-in users only.',
    admin:  'Admins only.',
};

/**
 * The OpenAPI 3.1 document for /api/v1, built from the route table.
 *
 * @return {unknown}
 */
export function openApiDocument(): unknown {
    const paths: Record<string, unknown> = {};

    for (const [path, methods] of Object.entries(ROUTES)) {
        const params = [...path.matchAll(/\{(\w+)\}/g)].map((m) => ({
            name:     m[1],
            in:       'path',
            required: true,
            schema:   str,
        }));
        const ops: Record<string, unknown> = {};

        for (const [method, op] of Object.entries(methods) as Array<[Method, Op]>) {
            const status = String(op.status ?? 200);

            ops[method] = {
                summary:     op.summary,
                description: AUTH_NOTE[op.auth ?? 'viewer'],
                tags:        [op.tag],
                ...(op.auth === 'public' ? { security: [] } : {}),
                parameters: [
                    ...params,
                    ...Object.entries(op.query ?? {}).map(([name, description]) => ({
                        name,
                        in:       'query',
                        required: name === 'q',
                        description,
                        schema: str,
                    })),
                ],
                ...(op.body
                    ? { requestBody: { required: true, content: { 'application/json': { schema: ref(op.body) } } } }
                    : {}),
                responses: {
                    [status]:
                        status === '204'
                            ? { description: 'Done' }
                            : {
                                description: 'OK',
                                content:     { 'application/json': { schema: op.response ? ref(op.response) : {} } },
                            },
                    default: { description: 'Error', content: { 'application/json': { schema: ref('Error') } } },
                },
            };
        }

        paths[path] = ops;
    }

    return {
        openapi: '3.1.0',
        info: {
            title:   'μTube API',
            version: VERSION,
            description:
                'Self-hosted, privacy-first YouTube front end. Browsers use the session cookie; apps use device ' +
                'tokens (Authorization: Bearer). See docs/api.md.',
            license: { name: 'MIT', identifier: 'MIT' },
        },
        servers: [{ url: '/api/v1' }],
        components: {
            schemas: SCHEMAS,
            securitySchemes: {
                cookie:      { type: 'apiKey', in: 'cookie', name: 'utube_session' },
                deviceToken: { type: 'http', scheme: 'bearer' },
            },
        },
        security: [{ cookie: [] }, { deviceToken: [] }],
        paths,
    };
}

/**
 * Every documented "METHOD /path" (for the test that compares them with the real routes).
 *
 * @return {string[]}
 */
export function documentedRoutes(): string[] {
    return Object.entries(ROUTES).flatMap(([p, methods]) => Object.keys(methods).map((m) => `${m.toUpperCase()} ${p}`));
}
