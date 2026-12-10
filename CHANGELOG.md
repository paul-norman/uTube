# Changelog

All notable changes to μTube. Versions follow [semantic versioning](https://semver.org/): a change that breaks the API
(`/api/v1`), the command-line options or existing settings needs a new major version.

## [1.2.0] - 2026-12-10

### Changed

- The `show.comments` setting is now a choice like `show.description`: `expanded` (shown with the video), `collapsed`
  (behind a "Show comments" button, as "on" was) or `hidden` (the default). Saved settings, admin defaults and locks
  are converted when the database is upgraded; API clients that send `true` / `false` must send one of the three
  instead.
- Settings: the description and comments choices read "Shown", "Button" and "Hidden", and comments come straight
  after the description. "Play the next video automatically" reads "Never", "In playlists" and "Always". In every
  language.
- The menu button is only on screens up to 800 px wide, where the side menu lies over the page. On wider screens the
  side menu is always there: in full from 1301 px, otherwise as icons with labels.
- The installed app's icon: the cat is smaller, so phones that cut icons into a circle no longer clip its tail.

### Fixed

- Phones: the logo (the way back to the home page) stays in the top bar, and there is more room between the menu
  button and the search box.
- On screens up to 800 px wide, the open side menu closes when something in it is chosen, or when the page beside it
  is tapped.

## [1.1.0] - 2026-12-10

### Added

- The player takes each video's shape (the `playback.fitPlayer` setting, on by default): portrait and 4:3 videos get a
  taller player without side bars, up to the height that still shows the title below it, and wider ones a shorter
  one. The small player does the same within its corner. The API's video details have the picture's `aspect`.

### Fixed

- Phones: the Settings page and the admin's defaults no longer make the page wider than the screen. A row's control
  moves under its label only when the two don't fit side by side.
- On narrow screens, the watch page's column no longer shrinks to fit its contents.

## [1.0.2] - 2026-12-09

### Changed

- Watch page, on screens up to 800 px wide: the buttons beside the video's title (description, sound only, small
  player, download, save, share) wait behind a "⋮" button, which opens them as a row under the title, so the title
  keeps the width. Their Save, Download and Share menus stay on screen.

## [1.0.1] - 2026-12-09

### Fixed

- Phones: the top bar no longer overlaps. The logo is hidden there to make room for the search box, and signing in is
  a person icon beside the settings cog (everywhere), with "Sign in" as its tooltip.
- Phone keyboards no longer capitalise, autocorrect or predict usernames on the sign-in, setup and new-account forms,
  which could replace what had been typed.

## [1.0.0] - 2026-12-09

The first release.

### Playback

- Videos through μTube only: a DASH manifest and byte ranges served by μTube, from direct links (visionOS, Android VR)
  with SABR as the fallback (or the other way round, with `--source-order sabr-first`).
- SABR PO tokens from a browser service (real Chrome, e.g. stealth-browser-api), or the built-in jsdom minter, judged
  by YouTube's verdicts and replaced within rate limits.
- Live streams relayed as HLS; sound only for videos and live streams; captions (WebVTT), chapters and lock-screen
  controls.
- Downloads: one MP4 (or M4A) joined on the fly from the separate video and sound, without ffmpeg.
- A small player that carries on in a corner on other pages (the `playback.miniPlayer` setting, on by default).
- SponsorBlock (skip, mute or show per category), DeArrow titles and thumbnails, Return YouTube Dislike counts.

### Browsing

- Search with YouTube's filters, videos, channels and their tabs, playlists, comments and related videos, in a web app
  that mirrors YouTube's layout, addresses and keyboard shortcuts.
- Thumbnails and avatars through μTube's image proxy, so the browser never contacts Google.

### Accounts

- First-run setup with a code from the log; admins, members and child accounts (YouTube Kids or Restricted Mode);
  guests on the local network.
- Settings in layers (built-in, the admin's defaults, your own), with admin locks for everyone, guests or one account.
- Subscriptions with a feed from YouTube's channel RSS, imported from Takeout, NewPipe, FreeTube, Invidious or OPML
  and exported as OPML, NewPipe JSON or CSV.
- Opt-in watch history (live streams included) and resume positions; your own playlists, Watch later included, with
  Takeout import.
- Browser sessions and named device tokens for other apps; the API described by `/api/v1/openapi.json`.

### Languages

- The web app in English, Vietnamese, French, Spanish, German, Italian, Portuguese, Russian, Japanese, Korean,
  Simplified and Traditional Chinese, and Arabic (right to left); each person picks one, or gets their browser's.
  YouTube's results, dates and counts follow the same language and region.
- API errors a person may see carry a `code` (and `params`), and `/api/v1/me` gives the viewer's `locale`.

### Running it

- One binary each for Linux (x64, ARM64; glibc or musl), macOS (Intel, Apple silicon) and Windows (x64, ARM64),
  with `SHA256SUMS`, and a Docker image (amd64, ARM64) with a health check on ghcr.io.
- `--doctor` to check the setup, an admin Status page (counts only), and a database backup before every upgrade.
- An optional log file (`--log-file`, rolled over at 10 MB, without what was watched unless `--log-file-full`), and
  the Status page's recent problems kept across restarts.
- An installable web app (PWA) over HTTPS, with an Android share target and an offline page.
