# μTube HTTP API

JSON in and out. Errors are `{"error": "<message>"}` with a matching status code. The message is English; an error a
person may see also has a `code` (and `params` for its placeholders), so an app can show it in the viewer's language:
`{"error": "a playlist holds at most 5000 videos", "code": "playlistFull", "params": {"max": 5000}}`. The web app's
messages for each code are in `web/app/i18n/<language>.json`, under `error.<code>`.
`GET /api/v1/openapi.json` gives an OpenAPI 3.1 description of `/api/v1`.

## Authentication

- **Browsers:** `POST /api/v1/auth/login` sets an HttpOnly `utube_session` cookie (30 days, renewed while used).
- **Apps (TV, phone, desktop):** create a device token with `POST /api/v1/me/devices` and send
  `Authorization: Bearer <token>`. Tokens last until revoked.
- **Guests:** when the admin allows them (by default: from the local network only), requests without
  credentials act as a guest, with the admin's default settings. Guests can't save settings: a client
  keeps a guest's changes itself and must respect `locked`.
- Requests that change something and use the cookie must send JSON and come from the same site.
- Behind a reverse proxy, `X-Forwarded-For`, `-Proto` and `-Host` are believed only from localhost.

`401` means sign in; `403` means not allowed (not an admin, or a locked setting); `429` carries `Retry-After`.

## Public

| Method | Path | |
|---|---|---|
| GET | `/healthz` | `{app, version, status}` |
| GET | `/tv/check` | the TV check page: plain ES5 that finds out what a TV's browser can do, and sends it back with the next line (admins read it at `/api/v1/admin/tv-checks`) |
| POST | `/tv/check` | `{id, results, keys}` from that page (at most 64 KB): kept in memory, the last 10 page loads; a load sending again replaces its earlier results. `204` |
| GET | `/api/v1/instance` | `{app, version, setupRequired, guests: {enabled, allowedHere}}` |
| GET | `/api/v1/settings/schema` | every setting: `key, label, type, default, options / min / max / pattern, accountOnly, adminOnly` |
| POST | `/api/v1/setup` | `{setupCode, username, password, displayName?}`: creates the first admin and signs in. Only while there are no accounts; the setup code is printed in the server log at start-up. |
| POST | `/api/v1/auth/login` | `{username, password}` → `{user}` and the session cookie |
| POST | `/api/v1/auth/logout` | ends the cookie session |

## Signing a TV in

The TV view (`/tv`) signs a TV in without typing: it lists the accounts and asks to be one, and that account or an
admin allows it in the web app, which shows the request at the top of every page with the code the TV shows. Requests
are kept in memory and wait 10 minutes; at most 5 wait at once, and a TV asking again replaces its earlier request.

| Method | Path | |
|---|---|---|
| GET | `/tv`, `/tv/tv.js`, `/tv/player.js`, `/tv/tv.css` | the TV view: plain ES5, for TV browsers too old for the web app. Its player plays the DASH manifest's H.264 and AAC through Media Source Extensions |
| GET | `/api/v1/tv/accounts` | `{accounts: [{id, displayName}], guests, locale}`; the local network only (`403 tvNotLocal` elsewhere) |
| POST | `/api/v1/tv/link` | `{userId, name?}` → `{secret, code, expiresAt}`; the local network only. `429 tvTooMany` when 5 are waiting |
| GET | `/api/v1/tv/link/:secret` | `{status}`: `pending`, `denied` or `expired`; once allowed, `{status: "allowed", user}` and a device session in the cookie (kept 400 days, renewed as it's used). Answered once. |
| DELETE | `/api/v1/tv/link/:secret` | withdraw the request. `204` |
| GET | `/api/v1/tv/requests` | `{requests: [{id, code, name, user, createdAt, expiresAt}]}`: the TVs waiting to be your account (any account, for admins) |
| POST | `/api/v1/tv/requests/:id` | `{allow, name?}`: allow or deny one, renaming the TV. `204` |

## The viewer (user or guest)

| Method | Path | |
|---|---|---|
| GET | `/api/v1/me` | `{kind: "user" \| "guest", user, settings, locale}`; `locale` is `{lang, dir, hl, gl}`: the language, `ltr` or `rtl`, and YouTube's language and region codes for this viewer. `welcome: true` when the account hasn't chosen how to start out yet (`POST /api/v1/me/preset`) |
| GET | `/api/v1/me/settings` | `{values, locked, sources}`; `sources[key]` is `builtin`, `default`, `user` or `locked` |
| PATCH | `/api/v1/me/settings` | `{key: value, …}`; `null` resets a key to its default. Users only. |
| POST | `/api/v1/me/preset` | `{preset: "minimal" \| "youtube", record?}`: sets the account's settings to a starting point, and returns them all. `"youtube"` shows much of what YouTube does; `"minimal"` puts the same settings back to the server's defaults. `record: true` also switches on the history and resume positions. Locked settings stay |
| POST | `/api/v1/me/password` | `{currentPassword, newPassword}`; signs out your other sessions |
| GET | `/api/v1/me/sessions` | web sessions, device tokens and signed-in TVs (`current` marks this one) |
| DELETE | `/api/v1/me/sessions/:id` | revoke one |
| POST | `/api/v1/me/devices` | `{name}` → `{token, session}`; the token is shown only once |

Settings resolve in layers: built-in defaults → the admin's defaults → the user's own changes →
admin locks. Account-only settings (history, resume, subscriptions) are always off for guests.
Admin-only settings (`filter.content`) change only through defaults and locks.

## Administration (admins only)

| Method | Path | |
|---|---|---|
| GET / POST | `/api/v1/admin/users` | list; create `{username, password, displayName?, role: admin \| member \| child}` |
| PATCH / DELETE | `/api/v1/admin/users/:id` | `{displayName?, role?, disabled?}`; disabling signs the account out. The last active admin can't be demoted, disabled or deleted. |
| POST | `/api/v1/admin/users/:id/password` | `{password}`; signs the account out everywhere |
| GET | `/api/v1/admin/users/:id/settings` | that account's effective settings |
| GET / PATCH | `/api/v1/admin/users/:id/locks` | `{key: value}` locks a setting; `null` unlocks |
| GET / PATCH | `/api/v1/admin/guest-locks` | the same, for guests |
| GET / PATCH | `/api/v1/admin/defaults` | defaults for everyone (and guests); `null` restores the built-in default |
| GET / PATCH | `/api/v1/admin/instance` | `{guestsEnabled, guestsLanOnly}` |
| GET / PATCH | `/api/v1/admin/server` | Windows desktop mode only (404 elsewhere, where the command line sets these): `{port, lan, autostart}` to change; reads add `{runningPort, runningLan, addresses}`. A new port or `lan` restarts μTube half a second after the answer, which says `restarting: true`. |

New **child** accounts start with these locks, which the admin can change: `filter.content: "kids"`
(the YouTube Kids catalogue; `"restricted"` uses YouTube Restricted Mode instead), and comments,
Shorts and live streams off.

## Speakers

Sonos speakers on the local network. An admin may use every speaker; other accounts those an admin gave them, and
guests none. A speaker is known by its own ID, so a new name or address changes nothing about who may use it.

| Method | Path | |
|---|---|---|
| GET | `/api/v1/speakers` | accounts: `{speakers: [{id, make, name, model, usedBy?}], groups: [{id, name, speakers}], sessions}`: the speakers you may use (`usedBy` is the name of whoever plays on it), the saved groups whose every speaker you may use, and what you have playing. `?touched=1` says someone is there, which starts the sleep timer's time again |
| GET | `/api/v1/speakers/sessions` | what you have playing: `[{id, videoId, title, duration, state, position, speakers: [{id, name, volume}], notice?, index?, count?, next?, previous, playlist?, loop?}]`, in seconds. `state` is `starting`, `playing`, `paused` or `ended`. With more than one video to go through: which it's at (from 1), how many there are, the next one's title, and whether there's one before. `loop: true`: the video plays over and over |
| POST | `/api/v1/speakers/sessions` | `{videoId, speakers, position?, list?}`: plays a video's sound on speakers, grouped if there are several, and answers with the session (201). Whoever was using them gives way. Without `position` it starts where you stopped last time. `list` is what to go through, in order: `{items: [{id, title}], playlist?, loop?}`, at most 3000, with `playlist` as in the history, and `loop: true` to play the video over and over |
| PATCH | `/api/v1/speakers/sessions/:id` | `{step: 1}` or `{step: -1}` goes to the next video or the one before; `{back: true}` to where something was last touched, after the sleep timer. Or any of `{playing?, position?, speakers?, volume?, speaker?, list?, loop?}`: `loop` plays the video over and over until another is gone to; `speakers` is the whole new list; `volume` (0 to 100) is for one `speaker`, or without it for all, keeping their differences |
| DELETE | `/api/v1/speakers/sessions/:id` | stops, or dismisses one that ended: `{position}`. `?ungroup=1` also takes the speakers out of their group |
| GET | `/api/v1/admin/speakers` | admins: `{url, suggestions, speakers: [{id, make, name, ownName, label, model, address, users}], groups}`; `users` are the IDs of the accounts that may use it, admins left out |
| PATCH | `/api/v1/admin/speakers` | `{url}`: the address speakers fetch sound from, such as `http://192.168.1.10:8095`; `""` for none |
| POST | `/api/v1/admin/speakers/find` | `{}` searches the network (about 3 seconds; finds nothing from Docker's own networks); `{address}` asks one speaker, which lists the rest. Answers as GET does, with `found` |
| PATCH / DELETE | `/api/v1/admin/speakers/:id` | `{label?, users?}`: a name of your own (`""` for the speaker's), and all the accounts that may use it; DELETE forgets it |
| POST | `/api/v1/admin/speakers/:id/test` | plays a short sound, then puts back what the speaker had: `{result}` is `played`, `unreachable` (μTube can't reach it), `notFetched` (it can't reach μTube) or `refused`. `played` is only the speaker's word: ask someone who's there. 409 when it's playing or leads a group |
| GET | `/api/v1/admin/speakers/grouped` | asks the speakers how they're grouped now, by μTube or in the Sonos app: `[{id, with, quiet}]`, only those in a group. `with` has the others' names, and `quiet` the names of those that go quiet if this one is ungrouped (none if nothing is playing) |
| POST | `/api/v1/admin/speakers/:id/ungroup` | takes a speaker out of its group, whoever made it (204). What the group plays carries on without it; if that's a μTube session on this speaker alone, it stays here and the others leave |
| POST | `/api/v1/admin/speaker-groups` | `{name, speakers}`: saves speakers often used together (two or more). Answers as GET does |
| DELETE | `/api/v1/admin/speaker-groups/:id` | forgets a group |

A session's `notice` says what happened to it other than by your doing: `{reason, speakers, by?}`, where `reason` is
`taken` (`by` is now using these speakers; it goes on with any it has left), `ungrouped` (`by`, an admin, took
these speakers out; it goes on with the rest), `elsewhere` (another app plays on them),
`lost` (they stopped answering), `revoked` (you may no longer use them) or `halted` (they stopped before the end; play
to carry on). `retrying` means that YouTube doesn't give the sound: it's tried again
six times over eight minutes, and then the list goes on without that video. After the sleep timer it's `asleep`, with `minutes` and `back: {title, position}`: where something was
last touched. An ended session with a notice is kept for ten minutes, or until you DELETE it. Sessions don't survive a
restart of μTube.

Your settings apply as in the browser: the content filter, SponsorBlock (parts to skip are left out of the sound; muted
ones aren't), the history and resume positions, whether the next video plays by itself (`playback.next`), and the sleep
timer (`playback.sleep`), for which the speakers' own buttons and volume count as touching something. Videos that can't
be played are passed over.

Speakers can't sign in, so they fetch sound from `/speaker/<random name>`: made by μTube for one video from one
moment, and dead 48 hours after its last use or when μTube restarts.

## Content (users and allowed guests)

Responses carry only what the viewer has switched on: hidden fields are left out, and Shorts and
live streams are filtered out unless enabled. The content filter (`filter.content`) decides the
source: `off` normal YouTube, `restricted` YouTube Restricted Mode, `kids` the YouTube Kids catalogue.
Lists come as `{items, next?}`; pass `next` back as `?next=` for more (tokens last 30 minutes).

| Method | Path | |
|---|---|---|
| GET | `/api/v1/search?q=&type=all\|video\|channel\|playlist` | items: `video`, `channel` or `playlist` |
| GET | `/api/v1/search/suggestions?q=` | string list; `403` unless `show.searchSuggestions` is on |
| GET | `/api/v1/videos/:id` | `{id, title, description, channel, duration, views, likes, published, live, upcoming, thumbnail, aspect, chapters, previews?, related, playable, reason}`; `previews` (with `show.previews` on): `{sheet, width, height, count, columns, rows, interval}`, the seek bar's pictures in sheets, `$M` in `sheet` being the sheet's number from 0 |
| GET | `/api/v1/channels/:id` | `:id` is a `UC…` id or an `@handle`; `{id, name, handle, description, avatar, subscribers, tabs, search?}`; `search: true` when it can be searched |
| GET | `/api/v1/channels/:id/search?q=&next=` | search the channel's videos and playlists, `{items, next}`; `403` with the Kids filter |
| GET | `/api/v1/channels/:id/:tab` | `videos`, `shorts`, `live` or `playlists` |
| GET | `/api/v1/playlists/:id` | `{id, title, description, channel, videoCount, items, next}` (not with the Kids filter) |
| GET | `/api/v1/videos/:id/comments?sort=top\|new` | `{count, items, next}`; needs `show.comments` other than `hidden`; not with a content filter |
| GET | `/api/v1/comments/replies?next=` | a comment's `replies` token → its replies |
| GET | `/api/v1/img/ytimg/…`, `/api/v1/img/yt3/…`, `/api/v1/img/dearrow/:id/:time` | the image proxy that every `thumbnail` and `avatar` points at; 404 when there is no such image, 502 when it couldn't be fetched (worth trying again) |

A video also carries, when switched on:
- `finishAt` (seconds; not for live streams): from where the video counts as watched to the end, so before any
  SponsorBlock junk that ends it (what the viewer skips, and end cards). Report `finished` from there on.
- `segments`: SponsorBlock, already resolved against the viewer's per-category choices:
  `{category, action: skip | mute | show | label | highlight, start?, end?}`. The player does the skipping.
- `dislikes`: Return YouTube Dislike's estimate.
- `aspect`: the picture's width divided by its height (16:9 is 1.778), when YouTube gives its formats' sizes.
- DeArrow: `title` is the community title (with `originalTitle`), and `thumbnail` a community frame.
  Lists get DeArrow titles and thumbnails too.

Comment: `{id, text, author: {id, name, avatar?}, published, likes?, replyCount?, replies?, pinned?, byOwner?}`.

Item shapes:
- `video`: `{type, id, title, channel?: {id, name?, avatar?}, duration?, views?, published?, thumbnail?, live?, upcoming?, short?}`
- `channel`: `{type, id, name, handle?, avatar?, subscribers?}`
- `playlist`: `{type, id, title, channel?, videoCount?, thumbnail?}`

`views` and `published` in lists are YouTube's own wording ("1.2M", "3 days ago"); on a video page,
`views` and `likes` are numbers. Opening a video with the default settings costs YouTube one request,
shared with its manifest; date, likes, related videos, chapters and channel details cost one more,
and only when switched on.

## Subscriptions (accounts with `show.subscriptions` on)

Subscriptions are μTube's own, per account. The feed comes from each channel's RSS feed, refreshed
in the background about every 30 minutes and shared between accounts that follow the same channel.

| Method | Path | |
|---|---|---|
| GET | `/api/v1/feed` | newest first (without the videos watched to the end when `show.watched` is off), `{items, next}` (30 per page); video items add `publishedAt` (ISO time) and `viewCount`, so an app can word them in the viewer's language (`views` and `published` are English here) |
| GET | `/api/v1/feed/days?tz=` | the feed by day, the newest day first: `{days: [{date, count, playFrom, items}], next}`. Days are dates in `tz` (`Europe/London`, or an offset as `%2B01:00`; default UTC). `items` are the day's first 24, oldest first; `playFrom` is its first video not watched to the end (or its first). Days with nothing to show are left out |
| GET | `/api/v1/feed/days/:date?tz=` | one day (`YYYY-MM-DD`), 100 videos per page: as above, with `next`, and `older` / `newer`: the nearest days that have something. `keep=<id>,<id>` keeps those videos although they've been watched and `show.watched` is off (what a player has just played) |
| GET | `/api/v1/subscriptions` | `[{id, name, subscribedAt, updatedAt}]` (`updatedAt` null until its feed first arrives) |
| GET | `/api/v1/subscriptions/:channel` | `{subscribed}` |
| PUT / DELETE | `/api/v1/subscriptions/:channel` | subscribe (a `UC…` id or `@handle`) / unsubscribe |
| POST | `/api/v1/subscriptions/import` | `{data: "<file contents>"}` (up to 8 MB): Google Takeout CSV, NewPipe, FreeTube, Invidious, OPML, or any text with channel IDs → `{format, found, added, alreadySubscribed}`. New channels are fetched gradually, about one every 15 seconds. |
| GET | `/api/v1/subscriptions/export?format=opml\|newpipe\|csv` | a download |

With a content filter, only channels the filter allows can be subscribed to, and imports are refused.

## Watched markers

`GET /api/v1/history/progress?ids=a,b,c` (up to 100 IDs): `{videoId: {progress?, watched, finished, again?}}` for
the videos the account has started, so lists can mark them. Empty for guests, and unless history or resume is on.

## Saved videos (accounts, opt-in: `show.library`)

Each account's own playlists, "Watch later" among them; kept by μTube, never sent to YouTube.
`:id` is a playlist's number, or `watch-later`. Videos are listed as the same video items search
returns (titles of imported videos fill in over a few minutes).

| Method | Path | |
|---|---|---|
| GET | `/api/v1/me/playlists` | your playlists, Watch later first: `{id, name, watchLater, count, thumbnail, updatedAt}` |
| POST | `/api/v1/me/playlists` | `{name, videoId?, title?, channelId?, channelName?, duration?}`: new playlist, optionally with a first video |
| POST | `/api/v1/me/playlists/import` | `{name, data}`: a Google Takeout playlist CSV ("Watch later…" goes into Watch later; an existing name is added to) |
| POST | `/api/v1/me/playlists/import` | `{url}`: copies a public or unlisted YouTube playlist (its link, or its ID); again, it adds what's new to the same copy. Both → `{playlist, found, added}` |
| GET | `/api/v1/me/saved/:videoId` | `{playlists: [id…]}` holding the video |
| GET | `/api/v1/me/playlists/:id?next=` | the playlist and its videos (100 a page); `finished`: how many of them were watched to the end (with history or resume on) |
| PATCH | `/api/v1/me/playlists/:id` | `{name}` rename (not Watch later) |
| DELETE | `/api/v1/me/playlists/:id` | delete (not the videos, just the list) |
| PUT | `/api/v1/me/playlists/:id/items/:videoId` | save a video (body: what the page knows about it; a missing length or channel is looked up afterwards) |
| PATCH | `/api/v1/me/playlists/:id/items/:videoId` | `{before: videoId}` move before another, `{}` to the end |
| DELETE | `/api/v1/me/playlists/:id/items/:videoId` | remove |
| DELETE | `/api/v1/me/playlists/:id/items?what=all\|finished` | remove all of its videos, or those watched to the end → `{removed}` |

## Watch history and resume (accounts, opt-in)

Nothing is stored unless the user has switched on `privacy.history` (the list) or `privacy.resume`
(positions). Guests are never recorded. Switching a setting off, or an admin locking it off,
deletes what it kept.

| Method | Path | |
|---|---|---|
| POST | `/api/v1/history/:videoId` | progress report `{position, duration?, title?, channelId?, channelName?, playlist?, finished?, finishAt?, left?}`; a no-op (`204`) unless enabled. `finished: true`: it was watched a few seconds past `finishAt`, or reached its end (it stays finished when watched again). `finishAt`: the video's, as given with its details. `left: true` with it: the viewer is leaving the video, so it goes from Watch later if `playback.removeWatched` is on. `playlist`: the playlist it's watched in, `{id, repeat?: "all"\|"one", order?: "up"\|"shuffle", seed?}` (`seed`, with `"shuffle"`: `<random>.<first video's ID>`); anything unexpected in it is left out. `{live: true, …}`: watched while live (the player sends it after 30 s): history only, no position, never marked watched; watching the recording later makes it an ordinary entry |
| GET | `/api/v1/history/:videoId` | `{position?}` where to resume (after 10 s, before the last 30 s) |
| GET | `/api/v1/history/continue` | `{items}`: up to 12 videos stopped part way through, the last watched first, as in the history. Empty unless `privacy.resume` is on |
| GET | `/api/v1/history` | newest first; video items add `watchedAt`, `progress` (0–1), `finished: true` once watched to the end, `again: true` when `progress` is from watching it again since, `streamed: true` for live streams and `playlist` (as reported) when last watched in one |
| DELETE | `/api/v1/history/:videoId?what=all\|resume` | remove one; `resume`: only where it was left, so it's no longer one to continue |
| DELETE | `/api/v1/history?what=all\|history\|resume` | clear |

## OpenAPI

`GET /api/v1/openapi.json` describes all of `/api/v1` (a test keeps it in step with the routes).

## Playback (Phase 0, will move to v1)

With a content filter, the manifest and stream routes refuse (`403`) videos the filter doesn't allow.

| Method | Path | |
|---|---|---|
| GET | `/api/v0/manifest/:videoId?source=auto\|plain\|sabr` | DASH manifest; `X-Utube-Source` / `X-Utube-Client` say what was used. `&audio=1`: sound only (no video sets, so no video is fetched from YouTube) |
| GET, HEAD | `/api/v0/stream/:videoId/:source/:key` | byte ranges of one format. 409: this source is over for the video (YouTube refused its links, say); ask for the manifest again, which gives the other. `x-utube-waited`: how long YouTube held back a new SABR stream (ms), to leave out when measuring the connection |
| GET | `/api/v0/captions/:videoId/:track.vtt` | a caption track as WebVTT (listed in the manifest as `text/vtt` sets, `Role` `caption` for auto-generated, `subtitle` for written); fetched from YouTube only when asked for, then kept an hour |
| GET | `/api/v0/download/:videoId` | download choices: `[{id, kind, label, detail, ext, size, recommended?}]` (setting `playback.download`, on by default; off and locked for children) |
| GET | `/api/v0/download/:videoId/:id` | the file, as an attachment named after the title: `137+140` joins H.264/AV1 video and AAC audio into one MP4 (in μTube, no ffmpeg); `140` is AAC audio as M4A; `251` Opus audio as WebM, as YouTube serves it. At most 3 at once per server (`429` beyond) |
| GET | `/api/v0/live/:videoId/master.m3u8` | a live stream as HLS (setting `show.live`, off by default; locked off for children); `?audio=1`: sound only, one variant pointing at the audio playlist. Every link in it points back to μTube: |
| GET | `/api/v0/live/:videoId/:n.m3u8` | media playlist n (about the last hour; one fetch from YouTube every 2 s at most, shared by all viewers) |
| GET | `/api/v0/live/:videoId/:n/:seq.ts` / `.aac` | segment `seq` of playlist n (MPEG-TS video; raw AAC for the audio playlists) |
| GET | `/api/v0/status` | diagnostics, for admins; never includes video IDs |
| GET | `/api/v1/admin/status` | the admin Status page's summary in counts: playback by source and fallbacks, PO token minter and YouTube's verdicts, what is running, the last 50 warnings and errors (with video IDs, queries and URLs left out) |
| GET | `/api/v1/admin/tv-checks` | `{checks: [{id, receivedAt, results, keys}]}`: what TVs that opened `/tv/check` (no sign-in) found they can do (syntax, browser APIs, CSS, video formats, the remote's key codes), the last 10, newest first. Kept in memory only. |
