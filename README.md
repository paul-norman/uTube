<h1><img src="docs/images/logo.svg" alt="μTube" width="360"></h1>

A self-hosted, privacy-first, multi-user YouTube front end, built to run on a home network as a single binary.

## Why?

YouTube ads are extremely invasive, sponsorship is annoying and the YouTube interface is extremely cluttered (constantly 
trying to get you to watch the next (un)-related video). This project lets you control the interface hiding all the 
parts that aren't required.

The system admin can set the defaults that every family member (and guest sessions) will see, including a restricted 
mode for kids.

Why the chonky cat? Well, it's "mu-Tube" and who doesn't like a chunky kitty?

## What it does

- **Watch** YouTube through your own server: the browser only ever talks to μTube, never to Google. Videos, live
  streams (with sound-only for both), captions, chapters, SponsorBlock, DeArrow titles and thumbnails, Return YouTube
  Dislike counts, comments, and downloads (one MP4 joined on the fly, no ffmpeg).
- **Find** things as on YouTube: search with YouTube's filters, channels, playlists, related videos. The web app
  mirrors YouTube's layout and addresses (`/watch?v=…`, `/results?search_query=…`, `/channel/…`, `/playlist?list=…`),
  so a YouTube link works by swapping the host name, and it has YouTube's keyboard shortcuts.
- **Accounts** for the household: subscriptions (import from Takeout, NewPipe, FreeTube, Invidious or OPML; export
  too), opt-in watch history and resume positions, your own playlists (Watch later included; import from a
  YouTube link or Takeout), and settings. Guests on the local network can watch with the admin's defaults. Child
  accounts get YouTube Kids or Restricted Mode, and admins can lock any setting for anyone.
- **Your choice of what to see:** anything switched off in settings (Shorts, live streams, comments, view counts,
  thumbnails...) disappears, and its space is given back.
- **Sound only** (the headphones button, or the `playback.audioOnly` setting) fetches no video at all, and shows the
  title and picture on the lock screen.
- **Sleep timer:** with `playback.sleep` set, playback stops once nothing has been touched for that long, and the page
  then offers to go back to where something last was.
- **Loop:** the button under a video plays it over and over, until you switch it off or go to another.
- **Sonos speakers:** play a video's sound on one speaker or several in time. The server does the playing, so it carries
  on with the phone off, through a whole playlist, and administrators choose who may use which speaker (see
  [Sonos speakers](#sonos-speakers)).
- **Small player:** leave a video that's playing, and it carries on in a corner while you search or change settings
  (the button under the video does the same). Its buttons go back to the video's page or close it.
- **Installable app** (PWA) when served over HTTPS: "Install app" in Chrome or Edge, "Add to Home Screen" on iOS. On
  Android it then appears in the share sheet, so sharing a YouTube link from another app opens it in μTube. The
  service worker only keeps μTube's own files (scripts, styles, icons) for a fast start, and shows an offline page when
  the server can't be reached; it never stores data, thumbnails or video.
- **For admins:** a Status page (Administration → Status) with playback by source, PO tokens and YouTube's verdicts,
  what is running, and recent problems (the last 50, kept across restarts), in counts only, never which videos anyone
  watched.
- **In your language:** English, Tiếng Việt, Français, Español, Deutsch, Italiano, Português, Русский, 日本語, 한국어,
  简体中文, 繁體中文 and العربية (right to left). Each person picks theirs in Settings → Appearance, or gets their
  browser's. What YouTube returns follows the same language and region: search results and related videos, view
  counts, dates and channel details.
- **An API** for other apps, with device tokens: see [docs/api.md](docs/api.md).

On first start, the log prints a **setup code**: open μTube and use it to create the first admin account. Until then,
and afterwards by default, guests on the local network can watch.

## Run

Download the binary for your system from the [releases](../../releases), with `SHA256SUMS` to check it
(`sha256sum -c SHA256SUMS --ignore-missing`):

| System | Binary |
|---|---|
| Linux (x64 or ARM64) | `utube-linux-x64`, `utube-linux-arm64` (glibc 2.17 or newer, kernel 3.10 or newer) |
| Alpine and other musl Linux | `utube-linux-x64-musl`, `utube-linux-arm64-musl` (needs `apk add libstdc++ libgcc`) |
| macOS (Intel or Apple silicon) | `utube-darwin-x64`, `utube-darwin-arm64` |
| Windows (x64 or ARM64) | `utube-windows-x64.exe`, `utube-windows-arm64.exe` |

On Linux and macOS, make it executable first (`chmod +x utube-*`). The binaries aren't signed by Apple or Microsoft:

- **macOS** refuses to open a downloaded one ("cannot be verified"). Clear the download mark:
  `xattr -d com.apple.quarantine utube-darwin-arm64`.
- **Windows** SmartScreen may warn about an unknown publisher: More info → Run anyway. Then see
  [On Windows](#on-windows).

To build them yourself you need [Bun](https://bun.com) 1.4+ (the version in `package.json`); the binaries need nothing
else.

```sh
bun install
bun run dev                       # http://127.0.0.1:8095/ (reloads on change, debug logging, test page at /test)
bun run release                   # every binary in dist/, and dist/SHA256SUMS
bun run release linux-arm64       # just some of them (the names above, without utube- and .exe)
./dist/utube-linux-x64 --doctor   # checks the data directory, database and access to YouTube
./dist/utube-linux-x64 --help
```

Docker (amd64 and arm64; tags `latest`, `<major>.<minor>` and `<version>`). With Docker Compose,
[`compose.yaml`](compose.yaml) runs μTube, and on amd64 (Intel and AMD) the browser service that SABR needs for its PO
tokens too (see [PO tokens for SABR](#po-tokens-for-sabr)). Chrome only runs on amd64, so the browser is off unless
`.env` turns it on, with a token the two share. Save `compose.yaml` in a folder of its own, and there:

```sh
printf 'COMPOSE_PROFILES=browser\nPOTOKEN_TOKEN=%s\n' "$(openssl rand -hex 32)" > .env   # amd64 only
docker compose up -d
docker compose logs utube         # the first-run setup code is here
```

On ARM, leave out the first line: μTube runs alone, which works, as SABR is only the fallback. Without Compose:

```sh
docker run -d --name utube -p 8095:8095 -v utube-data:/data ghcr.io/paul-norman/utube:latest
docker logs utube                 # the first-run setup code is here
docker build -t utube .           # or build the image yourself
```

Options (each also has an environment variable):

| Option | Env | Default |
|---|---|---|
| `--host` | `UTUBE_HOST` | `127.0.0.1` |
| `--port` | `UTUBE_PORT` | `8095` |
| `--data-dir` | `UTUBE_DATA_DIR` | `./data` |
| `--proxy` (HTTP(S) proxy for YouTube traffic only) | `UTUBE_PROXY` | none |
| `--source-order` (`direct-first` or `sabr-first`; see [How playback works](#how-playback-works)) | `UTUBE_SOURCE_ORDER` | `direct-first` |
| `--potoken-service` (browser service that mints SABR's PO tokens in real Chrome) | `UTUBE_POTOKEN_SERVICE` | none (jsdom) |
| (its API token; environment only) | `UTUBE_POTOKEN_SERVICE_TOKEN` | none |
| `--log-level` (`debug`, `info`, `warn`, `error`) | `UTUBE_LOG_LEVEL` | `info` |
| `--log-file` (also write the log to a file, e.g. `logs/utube.log`, inside the data folder unless absolute; rolled over to `.1` at 10 MB) | `UTUBE_LOG_FILE` | none |
| `--log-file-full` (keep what was watched, such as video IDs and searches, in that file too) | `UTUBE_LOG_FILE_FULL=1` | left out |
| `--trusted-proxies` (addresses / IPv4 ranges whose `X-Forwarded-*` to believe) | `UTUBE_TRUSTED_PROXIES` | localhost only |

Commands: `--doctor` (check the setup), `--healthcheck` (exit 0 if a server answers; used by the Docker image),
`--version`, `--help`. `GET /healthz` answers `{"app":"utube","version":…}`.

### On Windows

Double-click `utube-windows-x64.exe` (or the ARM64 one). There's no console window: μTube runs as a cat icon in the
notification area (the tray), and opens in your browser, the first time at the page that creates your admin account.

- **The icon**: click it to open μTube. Right-click it for Settings…, Start with Windows (a tick), Open log folder and
  Quit. Starting the exe again while it runs just opens the browser.
- **Settings…** opens Admin → Server: the port (8095 unless you change it), "Allow other devices on my network" (so
  phones and tablets at home can use it, at the addresses shown there; Windows Firewall asks once, so allow it on
  private networks), and Start with Windows. Saving a new port or network setting restarts μTube. If the port is
  taken by another program when μTube starts, it uses the next free one and says so there.
- **Data and log**: `%LOCALAPPDATA%\uTube` (the log is in `logs\utube.log`). For a portable copy (on a USB stick,
  say), make a folder called `data` beside the exe and μTube keeps everything there instead. Not on a network share,
  though: its database can't be locked there.
- **Removing it**: untick Start with Windows, Quit, delete the exe, and delete `%LOCALAPPDATA%\uTube` if you don't
  want your data any more.

Started with any options (`utube-windows-x64.exe --port 9000`, say), the exe runs as on other systems, configured by
its options, without the icon or a console window: use `--log-file` to see what it does. To run it as a Windows
service, use a service wrapper such as [WinSW](https://github.com/winsw/winsw) or [NSSM](https://nssm.cc/), with
`--data-dir` set to an absolute path.

## Running on a NAS

μTube is one binary (or one small image) with one data folder, so a NAS app only needs:

- **The binary for the NAS's processor:** `utube-linux-x64` for Intel and AMD (a WD My Cloud PR4100 on My Cloud OS 5
  included) or `utube-linux-arm64`; the `-musl` builds if the NAS's Linux is musl-based rather than glibc-based. The
  Docker image is built for either processor.
- **A data folder** that survives updates (`--data-dir`, `/data` in the image). It holds the database, its backups and
  caches; nothing else is written anywhere.
- **The port** (8095 by default) and `--host 0.0.0.0` so other devices can reach it.
- **HTTPS through the NAS's reverse proxy** if possible. The installable app needs it, and sign-in cookies are then
  marked Secure. Plain HTTP on the local network works too.
- **`--trusted-proxies` set to the reverse proxy's address** when there is one, so μTube sees each device's real
  address (from `X-Forwarded-For`). Guest access is limited to the local network by that address: in Docker without a
  proxy, every visitor seems to come from the bridge network, so either don't publish the port beyond your network or
  turn guest access off.
- **A health check:** `utube --healthcheck` (the image already has one), or `GET /healthz`.
- **The setup code** from the first start's log, shown to whoever installs it.
- **Optionally, a PO token browser service** (real Chrome) for SABR, on the same internet connection: see
  [PO tokens for SABR](#po-tokens-for-sabr). Give μTube its address with `UTUBE_POTOKEN_SERVICE` and its API token with
  `UTUBE_POTOKEN_SERVICE_TOKEN`. μTube works without it; SABR is only the fallback.

μTube itself is light (under 100 MB of memory after start-up and a search); Chrome, if used for PO tokens, needs a
good deal more.

With Docker, [`compose.yaml`](compose.yaml) (see [Run](#run)) already sets up the data volume, the port, the
health check and (on amd64) the browser service; for a reverse proxy, see
[A domain of its own](#a-domain-of-its-own-reverse-proxy).

### Sonos speakers

Administration → Speakers finds the Sonos speakers on your network and says which accounts may use them. Two addresses
matter, more so in Docker:

- **Speakers fetch the sound from μTube**, so it needs an address that they can reach: the NAS's own and the published
  port, such as `http://192.168.1.10:8095`. A container doesn't know that address, so an administrator enters it. A
  port published to 127.0.0.1 alone won't do.
- **Finding speakers by itself** doesn't work from Docker's own networks. Enter one speaker's IP address (the Sonos app
  shows it under the system's details), and μTube learns the rest from it.

Each speaker's **Access and name** button there says which accounts may use it: administrators only, until you choose
others. The list also shows which speakers are grouped, by μTube or in the Sonos app, and can take one out.

On speakers as in the browser, an account's settings say whether the next video plays by itself, what SponsorBlock skips
(muted parts are played), whether the place is remembered, and when the sleep timer stops it all.

UPnP has to stay on in the Sonos app's security settings. Music Assistant uses port 8095 as well: give one of the two
another port if they share a machine.

### Data and upgrades

Everything μTube keeps (accounts, settings, subscriptions, history, playlists) is in one SQLite file, `utube.db` in
the data directory, so replacing the binary or the image leaves it alone. When a new version needs to change the
database, it first copies it to `backups/utube-schema<N>-<date>-<time>.db` in the data directory (the last 5 are kept)
and refuses to start if the copy can't be made. To go back to the older version, stop μTube, put that copy in place of
`utube.db`, and start the older binary.

## A domain of its own (reverse proxy)

To reach μTube at a name such as `https://tube.example.com`, put a reverse proxy in front of it. It needs a domain or
subdomain to itself: it can't live under a path such as `example.com/utube`. Over HTTPS, the app can be installed and
sign-in cookies are marked Secure. The proxy has to pass on the `Host` header (sign-in and changes are refused as
cross-site without it) and add `X-Forwarded-For` and `X-Forwarded-Proto`, which μTube believes only from the
addresses in `UTUBE_TRUSTED_PROXIES` (`--trusted-proxies`):

- **μTube's binary on the same machine as the proxy:** nothing to set. μTube listens on `127.0.0.1` and trusts
  localhost by default.
- **μTube in Docker, the proxy on the host:** requests arrive from the Docker network's gateway, whose address varies,
  so trust Docker's range and publish the port to the host alone. A device that could reach the port directly would
  seem to come from the gateway too, and could pass itself off as any address. In `compose.yaml`:

  ```yaml
      ports:
        - "127.0.0.1:8095:8095"
      environment:
        UTUBE_TRUSTED_PROXIES: 172.16.0.0/12
  ```

- **The proxy on another machine:** its address, and `--host 0.0.0.0` for the binary.

[Caddy](https://caddyserver.com) gets and renews the certificate itself, and sets the headers by default:

```caddyfile
tube.example.com {
    reverse_proxy 127.0.0.1:8095
}
```

[nginx](https://nginx.org), with a certificate from elsewhere (such as Let's Encrypt's certbot):

```nginx
server {
    listen 80;
    server_name tube.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name tube.example.com;

    ssl_certificate     /etc/letsencrypt/live/tube.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/tube.example.com/privkey.pem;

    client_max_body_size 8m;                 # subscription imports (nginx allows 1 MB by default)

    location / {
        proxy_pass         http://127.0.0.1:8095;
        proxy_http_version 1.1;
        proxy_set_header   Host              $http_host;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
        proxy_buffering    off;              # pass video on as it arrives, rather than to disk first
        proxy_read_timeout 300s;             # a video's first bytes can take a while through SABR
    }
}
```

## On a TV

The web app needs a recent browser; most TVs' built-in browsers are years older. Open **`/tv`** on the TV instead
(for example `http://nas.local:8095/tv`, or your own domain followed by `/tv`): a view made for a remote, in plain old
JavaScript that browsers as old as an LG TV's from 2017 run.

- **Signing in needs no typing.** The TV lists the accounts (only on your home network) and Guest. Choose one, and the
  TV shows a short code; that account, or an admin, allows it from the banner at the top of μTube on a phone or
  computer. The TV then stays signed in, and shows in that account's sessions, where it can be signed out.
- **Subscriptions, search, channels, playlists, Watch later and history**, with the account's own settings.
- **The remote:** the arrows move between things and OK chooses; Back goes back. In a video, OK plays and pauses and
  left and right jump 10 seconds; up or down bring up the buttons (captions, the channel, the next video). A pointer,
  such as LG's Magic Remote, works too.
- Videos play in H.264 up to 1080p, which TVs decode in hardware; live streams play as HLS.

`/tv/check` shows what a TV's browser can do, and sends it to μTube for admins (`/api/v1/admin/tv-checks`): useful
if a TV doesn't get on with `/tv`.

## Keyboard shortcuts (as on YouTube)

| Key | | Key | |
|---|---|---|---|
| `k` or space | play / pause | `f` | full screen |
| `j` / `l` | back / forward 10 s | `m` | mute |
| `←` / `→` | back / forward 5 s | `↑` / `↓` | volume |
| `0`–`9` | jump to 0–90 % | `c` | captions on / off |
| `Home` / `End` | start / end | `<` / `>` | slower / faster (saved, like the menu) |
| `,` / `.` (paused) | a frame back / on | `Shift+N` / `Shift+P` | next video / previous in a playlist |
| `t` | theatre mode | `/` | search box |

Space plays or pauses whatever was clicked last (except in a text box or on a tick box); Enter presses the button or
link that has the focus.

## How playback works

The browser only ever talks to μTube. It gets a DASH manifest and fetches byte ranges from `/api/v0/stream/…`; μTube
fetches from YouTube. Nothing is prefetched: YouTube is only asked for a video when someone presses play. Two sources
sit behind that:

1. **Direct links** (`plain`): YouTube clients whose stream URLs need no proof-of-origin token (visionOS, then Android
   VR), using a visitor ID issued by YouTube. Fast, and the default.
2. **SABR**: YouTube's own web streaming protocol, with a PO token minted per video by BotGuard (see below). Segments
   are written at their original byte offsets into a sparse file per format, so the player sees ordinary byte ranges
   and the files are byte-identical to the direct source's. SABR reads at most 24 MB ahead of what the player has asked
   for.

By default, μTube uses direct links and falls back to SABR; `--source-order sabr-first` reverses that. Keep the default
unless the direct links stop working: they need nothing else running, start at once, and cost YouTube no attestations.
Live streams are relayed as HLS and need neither.

### PO tokens for SABR

BotGuard has to run somewhere that YouTube believes is a browser. The built-in minter runs it in jsdom (in a worker);
since about December 2026 YouTube rejects those attestations, so SABR only works with a **browser service**: real,
headed Chrome that runs BotGuard in a youtube.com tab and mints tokens on request. μTube talks to it over HTTP
(`POST /youtube/minters`, `POST /youtube/minters/<id>/mint`, `DELETE /youtube/minters/<id>`); the reference
implementation is [stealth-browser-api](https://github.com/paul-norman/stealth-browser-api), stealthed headed Chrome
in Docker (Patchright), whose `src/youtube.ts` runs the minters.

```sh
UTUBE_POTOKEN_SERVICE_TOKEN=… utube --potoken-service http://127.0.0.1:3000
```

With Docker Compose, [`compose.yaml`](compose.yaml) runs it beside μTube on amd64, already connected (see [Run](#run)).

- Run it on the **same internet connection** as μTube: YouTube expects tokens from the address that streams.
- A minter is one Chrome tab, attested once and good for about 12 hours. μTube keeps one, opens it only when a video
  needs SABR, and closes it when it is replaced. YouTube's verdicts on its tokens are checked, and rejected minters are
  replaced within rate limits, pausing SABR for longer and longer if YouTube keeps refusing them.
- When YouTube blocks the server's address ("not a bot"), SABR is tried in place of the direct links, but it may be
  refused too. μTube then asks less and less often until the block lifts. It's common on VPNs and hosting providers.
- `--doctor` checks the service answers (without opening a minter); the admin Status page shows the minter, its
  backend and YouTube's verdicts.

## Development

```
src/main.ts            startup, CLI, the web app's routes
src/http/              HTTP API: app.ts (routes, playback), v1.ts (accounts, settings, admin), auth.ts, the rest by area
src/accounts/store.ts  accounts, sessions, device tokens, layered settings and locks
src/settings/schema.ts every user setting and its default
src/i18n/              the languages, how a viewer's language and region are chosen, and the translations' catalog
src/db/db.ts           SQLite, migrations and pre-upgrade backups
src/streams/           sources (direct, SABR), manifest, sidx index, live relay, captions, downloads, plain AAC for speakers
src/speakers/          speakers: who may use which, a driver per make (sonos.ts), and the links they fetch sound from
src/potoken/           PO token minters (jsdom worker or browser service) and their manager
src/subscriptions/     subscriptions, RSS feeds and their refresher, import / export formats
src/history/           opt-in watch history and resume positions
src/library/           each account's own playlists
src/community/         SponsorBlock, DeArrow, Return YouTube Dislike
src/youtube/           InnerTube sessions, content (search, videos, channels...), normalising, image proxy
src/js/                worker that runs YouTube's player script (signature / n parameter)
web/app/               the web app (Preact + preact-iso; pages/ has one file per area)
web/app/i18n/          the web app's text, one JSON file per language (en.json is the source)
web/sw.js              the service worker
web/test/              the developers' streaming test page (shaka-player), at /test with UTUBE_DEV=1
scripts/               release build (compile.ts compiles one binary) and a careful SABR check against a running μTube
test/                  bun test (bun run test); bun run typecheck checks everything, tests included
docs/api.md            the API
docs/images/           the logo (the cat from web/icons, the name in Roboto Bold as outlines, grey for any theme)
```

Code style: 4 spaces (see `.editorconfig`), lines up to 120 characters, semicolons and trailing commas, aligned `=`,
`from` and object values, and a doc block (with types) on every named function, method, class and exported type.
`bun run lint` checks the layout (CI runs it too) and `bun run lint:fix` fixes it: braces on every `if` and loop,
indentation, line length, blank lines (before leaving a block, around `if`, `switch`, `try` and loops, after a block
of declarations), and alignment within each group of imports, declarations and object keys, where a blank line starts
a new group and a far longer entry is set apart (μTube's own rules, in `scripts/eslint-rules.js`). Don't run a
formatter such as Prettier over the code: it would undo the alignment.

### Releases

CI (`.github/workflows/ci.yml`) type-checks and runs the tests on Linux, Windows and macOS for every push and pull
request. To release, bump `version` in `package.json`, add a `## [<version>]` section to `CHANGELOG.md` (it becomes
the release notes), and push to `main`. Once CI passes, `release.yml` builds every binary and the Docker image for
amd64 and arm64, and runs each one's `--doctor` on its own platform. Only when all of them pass does it tag the image
on ghcr.io (`<version>`, `<major>.<minor>`, `latest`), tag the commit `v<version>`, and publish the GitHub release
with `SHA256SUMS`. Binaries and image carry build provenance (`gh attestation verify utube-linux-x64 --repo
<owner>/<repo>`, or `oci://ghcr.io/<owner>/<repo>:<version>`). A push without a new version releases nothing, and a
version with a suffix (`1.2.0-beta.1`) becomes a pre-release, whose image gets only the `<version>` tag.

On ghcr.io, a new package is private: after the first release, make it public once in the package's settings
(Package settings → Change visibility).

### Languages

The web app's text is in `web/app/i18n/<language>.json`: one message per key, `{name}` for a value filled in, and
for a number that changes the words, an object with the language's plural forms (`{"one": "{n} video", "other": "{n}
videos"}`; the forms are [CLDR's](https://cldr.unicode.org/index/cldr-spec/plural-rules), and `test/i18n.test.ts`
checks them). Errors a person may see carry a `code`, translated as `error.<code>`.

- **Fixing a translation:** edit its file.
- **Adding a message:** add it to `en.json` (the type checker then knows the key) and to every other file; the test
  fails until each language has it.
- **Adding a language:** copy `en.json` to `<code>.json` and translate it, add the language to `src/i18n/languages.ts`
  (its own name, `ltr` or `rtl`, and YouTube's `hl` and `gl` codes for it) and its file to `src/i18n/catalogs.ts`.
