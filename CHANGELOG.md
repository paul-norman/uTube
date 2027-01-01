# Changelog

All notable changes to μTube. Versions follow [semantic versioning](https://semver.org/): a change that breaks the API
(`/api/v1`), the command-line options or existing settings needs a new major version.

## [1.14.7] - 2027-01-01

### Changed

- Going back to a search, from a video or anywhere else, shows it where you left off: the same results, those loaded
  with "Show more" too, scrolled to the same place.

## [1.14.6] - 2026-12-30

### Fixed

- Pictures that didn't arrive, such as when the connection to μTube was cut while a page loaded, are asked for again
  a few times rather than staying missing until the page is reloaded, on the TV page too.
- A picture YouTube fails to send is asked for once more, and an older copy is shown if there is one. One that can't be
  saved (a full disk) is still shown.

### Changed

- The log says why pictures couldn't be fetched or saved (not which), and the image proxy answers 502 rather than 404
  when a picture couldn't be fetched.

## [1.14.5] - 2026-12-29

### Added

- A loop button under a video plays it over and over, on speakers too, until it's switched off or another video is gone
  to. In a playlist it's the same as "Repeat: this video".

### Changed

- "Repeat: this video" goes before the queue: a queued video no longer interrupts it, and waits until it's switched off
  or the next video is asked for.

### Fixed

- "Repeat: this video" works on speakers with playing the next video automatically off, as it does in the player.

## [1.14.4] - 2026-12-27

### Added

- Previous and next buttons in the player while a playlist or the queue is on, in full screen too: beside play on a
  computer, and either side of it on a phone (#12).
- A video can be taken out of Continue watching, with a cross. It starts from the beginning next time, and stays in the
  History (#13).

### Changed

- Channels in search results show their picture whenever thumbnails are on, not only with channel avatars on.

### Fixed

- Searching for an artist, the channel names under many of the videos led to an empty page, or were missing if they had
  a digit in them. The name on a video by several channels now leads to the first of them.
- In a playlist, with playing the next video automatically off, the next track key went to a related video rather than
  the next in the playlist.

## [1.14.3] - 2026-12-25

### Added

- The sleep timer can be set to 2, 3, 4 or 6 hours too.

### Changed

- On a phone or tablet, switching sound only off asks whether to do so permanently or once, as switching it on does.
  Once shows the picture for that video, or until the app has been left and is back on screen. Before, one tap switched
  it off for good, and videos were then paused whenever the app was minimised.

## [1.14.2] - 2026-12-24

### Fixed

- When YouTube refuses a video's direct links part way through, the player changes to SABR at once, instead of first
  trying the dead links in every quality for several seconds. Those tries no longer fill the Status page either.
- The quality no longer drops for a while after a change to SABR, or when a video starts on it: the dead links were
  taken for a fault of each quality in turn, and YouTube's wait of about five seconds before a new SABR stream for a
  slow connection.
- The Status page's fallbacks count videos that changed to the other source while playing, not only at the start.

## [1.14.1] - 2026-12-24

### Added

- Administration → Speakers shows which speakers are grouped now, by μTube or in the Sonos app, and can take one out.
  If the group is playing, it first says which speakers will go quiet.
- Video lengths, if your settings show them, are also on the playlist and the queue beside the player.

### Changed

- Administration → Speakers says more clearly who may use each speaker, and where to change it: "Access and name".

## [1.14.0] - 2026-12-24

### Added

- Playing a video's sound on Sonos speakers (S2), on one or on several in time with each other. The server does the
  playing, so it carries on with the phone off. A button on the video's page starts it; a bar on every page then has
  play and pause, the place in the video, the volume of each speaker or of all, and the speakers it plays on. The
  speakers' own buttons and the Sonos app work too.
- Administration → Speakers: finding the speakers, choosing which accounts may use each one (administrators only, to
  begin with), testing them, and saving groups. The newest person to press play gets a speaker, and the other is told
  who has it.
- Playlists on speakers: the rest of the playlist (or the queue, or a day of the feed) follows by itself, in its order
  and with its repeat, whether or not a browser is open. The bar and the video's page have next and previous buttons.
- Speakers remember the place as the browser does: the history and resume positions are kept if your settings say so,
  and the next video starts where you left it.
- SponsorBlock on speakers: the parts you skip are left out of the sound.
- When YouTube refuses the sound or it breaks off, speakers try again from the same place for about eight minutes, and
  then go on to the next video.
- The sleep timer on speakers: they fade out and stop once nothing has been touched for as long as you chose, on any
  page of μTube or on the speaker itself. The bar then has a button back to where something was last touched.

## [1.13.0] - 2026-12-23

### Added

- A sleep timer (Settings → Playback, off by default): playback fades out and stops once nothing has been touched for
  10 to 90 minutes. Any tap, key, or button in the media notification, on the lock screen or on headphones starts the
  time again; the next video in a playlist starting by itself doesn't. Afterwards, the video's page says where it
  stopped and has a button back to where something was last touched, even if that was some videos earlier. Not on the
  TV app.

## [1.12.1] - 2026-12-20

### Fixed

- Videos in the Subscriptions feed have their lengths (#11), with "Video lengths" on. Channel RSS feeds don't give
  them, so they come from the channel's Videos tab, read only when a new video turns up: a channel with nothing new
  costs nothing more. After upgrading, channels get theirs two at a time every 15 seconds (70 in about 9 minutes).
  Shorts and past live streams, which YouTube lists on other tabs, still have none.
- When a video can't be played, the player says why, rather than only "503". When the direct links fail and SABR can't
  help either, it gives both reasons, as the direct links' one is usually what went wrong.
- A browser service for PO tokens that can't be reached says so plainly: that nothing answered at its address, or that
  the address doesn't resolve. With μTube's compose file it also says the container only starts with
  `COMPOSE_PROFILES=browser` in `.env`, and that its address is `http://browser:3000` (#10).
- With a browser service set, μTube checks it once, 10 seconds after starting, and logs a warning if it doesn't answer,
  so the mistake shows before a video needs it.
- A browser service that isn't there no longer uses up the PO token minters allowed: six failed tries in four seconds
  used to block SABR for up to ten minutes, with a message wrongly blaming YouTube's rejections. Now it's asked again
  after 30 seconds, and requests meanwhile get its error at once. The limit's own message no longer mentions rejections.

## [1.12.0] - 2026-12-20

### Added

- Your subscriptions by day (#9): "By day" on the Subscriptions page groups them under Today, Yesterday and so on, by
  your own time zone (remembered, and a setting under What to show). Each day has "Play all" and a page of its own, and
  plays like a playlist, oldest first, so that what comes out during the day is added at its end. It starts at the first
  video you haven't watched; with "Hide watched", the ones you've watched are left out of it.
- "Play today" on the Subscriptions page, and on the TV: plays the videos that came out today.

### Changed

- Channels in search results (and other lists) have the Subscribe button, so there's no need to open a channel first.
- Settings: "Starting point" is at the end of the page, with small buttons in place of the big panels. What each does is
  said when you press it, before anything changes.

### Fixed

- TV view: lists said "1.2M views views", and the down arrow could pass over a button at the start of a line.

## [1.11.1] - 2026-12-20

### Changed

- The "Background playback log" on phones and tablets says who paused a video: μTube and its controls, or the phone or
  browser (for another app's sound, say). It also has the buttons pressed outside the app, sound devices coming and
  going, what failed to load or start, the speed, the battery level and μTube's version. Still without titles or links.

## [1.11.0] - 2026-12-20

### Added

- A new account is asked, when it first signs in, how μTube should start out: "Minimal" (the server's defaults, as
  before) or "Like YouTube" (subscriptions, playlists, related videos, comments, Shorts, counts and so on), and whether
  to keep a history and resume positions. Settings has the same two under "Starting point". Children aren't asked.
- The side menu can list your own playlists, under a chevron beside Playlists (Settings → What to show, off at first; on
  with "Like YouTube"). The subscribed channels fold away under a chevron too, and can be switched off. Both lists follow
  as you subscribe or make playlists.
- "Continue watching" on the home page: the videos you stopped part way through, above your subscriptions (Settings →
  What to show, off at first; on with "Like YouTube"). It needs "Remember where I stopped watching".
- Videos you've watched to the end can be left out of your subscriptions: "Hide watched" on the Subscriptions page, or
  Settings → What to show (with the History or resuming on).
- Theatre mode: a button below the video, or `t`, makes the player fill the window, with the title and everything else
  below it. The header is out of sight too: move the mouse near the window's top edge, press `/` or scroll down for it.
  It's remembered, and is a setting too. Not on narrow screens, where the player has the whole width anyway.
- A channel's videos can be searched, with the box at the end of its tabs (not with the YouTube Kids filter, which can't).
- A queue: while a video is open, the three-dot menu on any other has "Play next" and "Add to queue". Queued videos show
  beside the player and play straight after one another, before anything else; then the playlist they interrupted goes on.
- Preview pictures on the seek bar: point at a moment, or drag to it, to see it (Settings → What to show, off at first;
  on with "Like YouTube"). They come through this server, like all pictures, and only as you move along the bar.

## [1.10.0] - 2026-12-20

### Added

- The three-dot menu on a video in a list can mark it as watched, or as not watched, without playing it (with the
  History or resuming on) (#7). Marked as watched, it counts as if it had been played to its end: it's in the History,
  "Remove watched" takes it out of a playlist, and it leaves Watch later if that's switched on. Marked as not watched,
  it's forgotten: its place and its entry in the History go.
- Your own playlists and Watch later have the three-dot menu too, with the cross to remove a video below it, as in the
  History.

### Changed

- On the watch page the space bar always plays or pauses, also after clicking a button, a link or the seek bar, which it
  used to press instead (#6). Enter still presses them. Text boxes, menus to choose from and tick boxes keep it.

### Fixed

- In full screen, the keyboard shortcuts acted twice unless one of the player's buttons had the focus: space played and
  paused at once, so nothing happened, `m` and `f` likewise, and the arrow keys jumped twice as far (#6).

## [1.9.2] - 2026-12-19

The result of going through all of the code for bugs.

### Fixed

Server:

- Unfollowing a channel just as its feed was being fetched could stop the whole server. An unexpected error in a
  background task is now logged, and everyone else's video plays on.
- The limit on wrong passwords didn't hold when many were sent at the same moment.
- A short loss of connection could mark videos in an imported playlist as unavailable for good. Now only those YouTube
  says are gone are marked, and after an outage the rest get their titles.
- Following a channel failed while YouTube didn't answer. Now it's followed, and its videos come later.
- Films wider than 16:9 only offered "Audio only" as downloads.
- A cancelled download, or a tool only asking about its size, could keep counting as a running one, until no more were
  allowed.
- Over SABR: a video that had failed couldn't be loaded again for 20 minutes, and a few lost connections spread over a
  long video added up until it stopped.
- A connection to YouTube that hung could keep a page loading for good. It's now given up on after 30 seconds.
- After importing big playlists, μTube kept using a lot of memory for hours.
- Old thumbnails weren't cleared from the cache if a NAS had put folders of its own there, and one cut short by a full
  disk was kept.
- Copying a YouTube playlist again failed when the copy was full, though nothing new had to be added.

Web app:

- With guests switched off, the sign-in page only showed a spinner.
- In a playlist, a removed or private video stopped playback with an unclear error. Now it's passed over, and the
  message is clear. A repeating playlist in which nothing can play stops after one round.
- Captions switched off came back on the next video, or when a video loaded again. Those switched on stay on.
- Moving on during a part SponsorBlock mutes left the next video muted.
- Removing a video from a list longer than one page left it showing, or closed the pages already loaded. "Clear all" in
  the History left the videos on screen.
- Searching for a word of 11 letters, such as "PlayStation", could open a video that doesn't exist. Search suggestions no
  longer open over the results.
- A YouTube playlist with the same video twice went round between the two.
- The playlist beside the player stayed away after it had failed to load once, and the History could name the wrong
  playlist.
- When the server can't be reached as the app opens, it says so and offers to try again, instead of a blank page.

TV:

- The countdown to the next video carried on after going back in the one that ended.
- A few seconds without a connection ended playback, and a full buffer could stop it.
- Subscriptions, Watch later and History showed an old copy when opened from the top bar.
- The reason a video can't play wasn't translated.

Windows:

- Switching "Start with Windows" on or off restarted μTube when it was running on another port than usual.

## [1.9.1] - 2026-12-19

### Added

- Watched videos can stand out in lists: "Watched videos in lists" in Settings, under Appearance. Subtle is the thin
  red bar, as before; Obvious greys out what you've finished and labels it "Watched", with a thicker bar. In
  both, a finished video's bar stays full when you watch it again, with how far you are this time over it in pink. It
  needs the watch history or resuming to be on. (#3)
- "Remove watched" and "Remove all videos" on Watch later and your own playlists. "Remove watched" needs the watch
  history or resuming to be on. (#4)
- "Remove videos from Watch later once watched" in Settings, under Playback (off unless you turn it on). A video goes
  when you leave it, so nothing disappears while it's playing. (#4)
- μTube now knows which videos you've finished: those watched to 90 %, or to two minutes before the end if that's
  later, not counting what SponsorBlock would skip at the end, or end cards. Reaching the end always counts, skipping
  there included. Videos watched before this version count by where you stopped, if resuming was on.
- "Background playback log" at the bottom of Settings, on phones and tablets: what the player did while the app was
  minimised, to copy when playback stops and it isn't clear why. It stays on the device, without titles or links.

### Changed

- Every page except the watch page now has the same width on large screens. Before, there were five different ones, so
  the page jumped about as you moved between, say, Playlists, History and Watch later.
- The History and YouTube's playlists have the same smaller rows as Watch later and your own playlists. In the
  History, a cross below the three-dot menu removes a video.

### Fixed

- When YouTube blocks the server's address ("not a bot"), common on VPNs, opening a video failed before SABR was
  tried, even with the browser service set up. Now SABR gets its turn, though YouTube may refuse that too. (#5)
- While it's blocked, μTube no longer asks YouTube again and again: direct links, SABR and channel feeds each pause,
  for longer every time, until YouTube answers. (#5)
- The error now says that YouTube is blocking the server, in place of a list of refused clients. (#5)
- The ☰ button and the side menu were missing from the watch page. The button is there now on every screen, and opens
  the menu over the page.
- A YouTube playlist without a channel name showed a stray "•" before its number of videos.
- A shuffled playlist keeps its order when a video is removed from it while it plays.
- With the app minimised on Android, a playlist could still stop around the change to the next video. Android 17
  silences an app in the background once the browser sees nothing playing for a moment, as when the next video was
  slow to load. Now a tone too quiet and low to hear plays across the change (and while a broken stream loads again),
  so there's no such moment. It stops a few seconds into the next video, on pause, or after a minute if nothing
  follows.

This version changes the database (a copy is made first, as always).

## [1.9.0] - 2026-12-18

### Added

- A three-dot menu on every video in a list (search results, home, subscriptions, channels, history, YouTube
  playlists and related videos), as on YouTube: Save to Watch later, Save to playlist, Save to device and Share,
  without opening the video first. It only shows what you can use: guests don't see the playlists, for example.
  (#1)
- YouTube playlists can be saved to your own: with Save on a playlist's page, or by pasting its link on the Playlists
  page ("Import from a YouTube link"). You get a copy to reorder and edit as you like, which doesn't change when the
  original does; saving or importing it again adds whatever it's missing to the same copy, even if you've renamed it.
  Public and unlisted playlists only: YouTube shows private ones (and its own Watch later) to nobody but their owner,
  so those still need Google Takeout. (#2)

### Changed

- The Save button below a video is a bookmark, as on YouTube. The floppy disk looked like a download; it's now kept
  for "Save to device".

This version changes the database (a copy is made first, as always).

## [1.8.4] - 2026-12-18

### Fixed

- With the app minimised on a phone, the next video in a playlist played for a few seconds, then stopped. Android's
  browser pauses anything muted in a hidden app, and the main player was muted while it took the sound back from the
  second, unseen one. Now the sound isn't handed back while the app is hidden: the unseen player plays the whole
  video, another carries in the one after, and the main player takes over once the app is back on screen.
- A phone call during playback could end in an error. A lost connection is now waited out: what's loaded plays on,
  and playback picks up by itself once the server answers again, without an error while the app is hidden.

### Changed

- The home page's logo and hint are centred vertically too.
- The app's icon has rounded corners on the loading screen. An app already installed may take a few days to pick it
  up; installing it again shows it at once.

## [1.8.3] - 2026-12-17

### Changed

- Playlists run straight on from one video to the next with no gap, so an album's songs run into one another. A
  second, unseen player starts the next video's sound the instant the one before ends, while the page moves on; the
  main player then takes the sound back in step. As on YouTube, a playlist no longer counts down before its next
  video; the countdown is kept for related videos ("Play the next video automatically: Always"). Something is now
  always playing between videos, which should also help a playlist carry on with the app minimised on a phone.
- "Up next" at the end of a video now looks like YouTube's. A large player shows the next video's thumbnail (with its
  length), title and channel, with Cancel and Play now. A small one, as on a phone, shows the title over a round play
  button whose ring fills as the countdown runs, with Cancel below. Before, a phone's player was too short for the
  whole card, so Cancel was cut off and the countdown couldn't be stopped. Leaving the app during the countdown now
  moves on at once.

## [1.8.2] - 2026-12-16

1.8.1 was never published: Docker Hub refused GitHub's servers while it was being built. Its fix is here.

### Fixed

- A playlist playing in the background on a phone (with the app minimised) stopped at the end of a video, and the
  app then said μTube's server couldn't be reached. Phones cut a hidden app off from the network once it plays
  nothing, just when it fetched the next video. Now the next video is readied in the last 45 seconds of the one
  before (its details, where you left it and the start of its stream), so it starts without waiting on the server.
  If the server still can't be reached, the page stays as it was and tries again as soon as the app is back on
  screen or the connection returns, then plays on.

### Changed

- Releases (and `docker build`) fetch Docker Hub's images through Google's copy of it, mirror.gcr.io, which needs
  no Docker Hub login, so Docker Hub refusing GitHub's servers can no longer stop a release.

## [1.8.0] - 2026-12-16

### Added

- Repeat and order buttons beside a playlist's name, by the player. Repeat goes from off (a stop square in its
  loop) to the whole playlist (a play triangle) to the one video (a 1); order from top to bottom to bottom to top to
  shuffled. A shuffle starts with the video playing and keeps the same order on Previous and Next. Both stay in the
  address, so a reload or a shared link plays the same way.
- An Appearance setting, "Keep the side menu behind the ☰ button on every screen" (off by default): the side menu
  works as on a phone on any screen, hidden until ☰ opens it over the page, so the page has the whole width.
- A "Watch later" setting (What to show, on by default) beside Saved videos: switched off, Watch later is hidden from
  the side menu, the Playlists page, the Save menu and the TV view, leaving only your own playlists. Its videos are
  kept, and a Google Takeout "Watch later" import still goes into it.
- The History remembers the playlist a video was watched in, with its repeat and order, and opens it there again.

### Changed

- The Save button below a video is now the floppy disk, and the download button has gone: its menu has your
  playlists and, last, "Save to device", which shows the download choices. With saved videos off it opens the
  downloads straight away.
- Your own playlists show their videos smaller (as beside the player), so more fit on the screen. Moving a video up or
  down are proper buttons, removing it is a cross at the far end of its title (red when pointed at), and a video can
  be dragged to a new place by the handle (six dots) on its thumbnail's top corner, with a mouse or a finger. The page
  scrolls when it's held near the top or bottom of the window.
- Menus (Save, Sound only, the account menu) open above or below their button, wherever there's more room, and
  never run off the screen: a long one (the download choices on a phone) scrolls instead.
- The search filters button is three sliders, as on YouTube, and stays at the end of the row on a phone: the
  result types are a little narrower there, and scroll sideways (fading out at the edge) when they still don't fit.

### Fixed

- The top bar squeezed its two ends on some screen widths: the ☰ button's highlight and the account circle became
  ovals, and the logo ran under the search box or right up to it. Only the search box gives way now.
- The side menu's links had no space between them, so their highlights touched.

## [1.7.3] - 2026-12-15

### Changed

- On a phone or tablet, the Sound only button asks whether to switch permanently or once. Once lasts until the app
  has been left and is back on screen, when the picture returns at the same place; sound only keeps playing in the
  background, with the notification's buttons, where a video with a picture is paused. Pressing the button while
  sound only is on brings the picture back. On narrow screens the button is now always in sight, beside "⋮".

### Fixed

- 1.7.0's background playing didn't work on Android: as the app was minimised, the video reloaded as sound only,
  which removed the notification and failed in the background, so playback stopped and, back in the app, restarted
  from the beginning. Minimising no longer reloads anything: the browser pauses the video as before, with the
  notification kept. Once play is pressed there, the videos that follow in a playlist play as sound only, and the
  picture comes back with the app.
- A reload of the video playing (sound only on or off, the picture coming back) no longer starts it from the
  beginning when the load before it failed: it carries on from where it last played.
- On a phone or tablet, a video with a picture asks to go into picture-in-picture by itself when the app is left,
  where the browser offers that (others ignore it).
- A video request the browser abandoned part-way was logged as an unexpected error ("The connection was closed.");
  it is no longer logged.

## [1.7.2] - 2026-12-15

### Fixed

- Videos that YouTube's VISIONOS client refuses no longer play through ANDROID_VR's direct links, which YouTube has
  cut off after the first few hundred KB since August (they now need a PO token): a few seconds played, then the
  video failed and fell back to SABR. Such videos now go to SABR straight away. ANDROID_VR still gives a video's
  details and a live stream's HLS address, which need no token.
- Why VISIONOS refused a video is now logged as a warning (it shows under Recent problems on the Status page);
  before, it was only kept when every client failed.

## [1.7.1] - 2026-12-14

### Fixed

- When YouTube refused a video's direct links, every retry from the player (several formats, several tries each)
  asked YouTube for new links twice more: about 100 requests in 12 minutes while YouTube was already refusing, which
  keeps it refusing for longer. Once a video's direct links have failed, its requests now fail at once until the page
  reloads it through SABR.

## [1.7.0] - 2026-12-14

### Added

- Next and previous track buttons in the phone's media notification and on the lock screen (and media keys and
  headphones elsewhere), shown while there is a next or previous video: the same as Shift+N and Shift+P.

### Fixed

- On Android, playlists carry on with the app minimised: the browser pauses a video with a picture in the
  background, and let it go on (once play was pressed in the notification) only for that video. While the app is
  hidden, the video plays as sound only from where it was, the playlist moves on without its countdown, and the
  picture comes back with the app. The same is tried on iPhone and iPad, untested there.
- The account menu closes on a click or tap anywhere outside it. Menus that already closed that way (Save to playlist,
  Download) now do on a phone's tap too, not only a mouse click.

## [1.6.0] - 2026-12-11

### Added

- The TV view, at `/tv`: μTube on a TV's own browser, however old (an LG TV from 2017 runs it), driven by the remote.
  Subscriptions, search, channels, playlists, Watch later and history, as cards four to a row; videos full screen in
  H.264 and AAC up to 1080p (the playback quality setting can lower it), with resuming, history, SponsorBlock, captions
  and the next video in a playlist. Live streams play as HLS. The arrows move, OK chooses, Back goes back; in a video,
  OK plays and pauses and left and right jump 10 seconds. A pointer such as LG's Magic Remote works too.
- Signing a TV in without typing: `/tv` lists the accounts (only on the local network) and Guest, and asks to be the
  account chosen, showing a short code. That account or an admin allows or denies it from a banner at the top of the
  web app, naming the TV, and the TV signs itself in: its session shows in the account's sessions, where it can be
  ended, and lasts until it is. Guests need no one's say.

## [1.5.0] - 2026-12-10

### Added

- The TV check, the first step towards a TV view: `/tv/check` (no sign-in) finds out what a TV's browser can do (its
  JavaScript, CSS, the video formats its player takes, whether it plays HLS itself, its screen and the remote's key
  codes), shows it, and sends it to μTube, where admins read the last 10 at `/api/v1/admin/tv-checks`. Plain ES5, as
  2014-era TV browsers (webOS 3.5 is Chromium 38) need; ESLint parses `web/tv/` as ES5 to keep it that way.

### Fixed

- With Thumbnails switched off in Settings, opening a video blanked the whole app (an error before the video started,
  where the page wanted its thumbnail), and every page after it stayed blank until a reload.
- The browser tab's title no longer keeps the last search's or video's name on pages without one of their own (Home,
  History, Settings and the others): they show "μTube".

## [1.4.1] - 2026-12-10

### Added

- `compose.yaml`: μTube with the browser service for SABR's PO tokens
  ([stealth-browser-api](https://github.com/paul-norman/stealth-browser-api)), already connected. Chrome only runs on
  amd64, so the browser is off unless `.env` turns it on (`COMPOSE_PROFILES=browser` and a shared `POTOKEN_TOKEN`);
  on ARM, μTube runs alone with nothing to set. The browser isn't published on any port. The README's Docker
  instructions start from it.
- The README's "A domain of its own (reverse proxy)": Caddy and nginx examples for reaching μTube at a name such as
  `https://tube.example.com`, and what to trust where (binary, Docker on the same machine, another machine).

### Fixed

- A Mix (a playlist whose ID starts `RD`, such as YouTube's "Mix - …" beside a video) opens as a list of its first 25
  or so videos, from the same data youtube.com shows beside the player, and appears beside the player in μTube too.
  Before, YouTube's "This playlist type is unviewable" showed as "YouTube didn't answer properly", every time.
- A dropped connection to YouTube's video servers is tried once more before the player is told, and logged as a
  warning ("googlevideo connection failed") rather than an unexpected error. These were the "The connection was
  closed." lines in the admin page's recent problems.

## [1.4.0] - 2026-12-10

### Added

- Windows desktop mode: double-clicking `utube-windows-x64.exe` (with no command-line options) starts μTube without
  a console window, as a cat icon in the notification area (the tray). The browser opens μTube when it starts (the
  first time, at the setup page with its code filled in); clicking the icon opens it again, as does starting the exe
  a second time. The icon's menu has Open μTube, Settings… (the admin page), Start with Windows (a tick: the current
  user's startup list, no admin rights needed; started that way, μTube stays in the tray without opening the browser),
  Open log folder and Quit, in the admin's language for μTube, or else Windows' own. Its data and log
  (`logs\utube.log`) are kept in `%LOCALAPPDATA%\uTube`, or in a `data` folder beside the exe when there is one (a
  portable copy). Started with any options, the exe works as before, though without a console window to print to.
  See "On Windows" in the README.
- Desktop mode's Server section on the admin page (Settings… in the tray's menu): the port, "Allow other devices on
  my network" (with the addresses to open on them) and Start with Windows, kept in `server.json` in the data folder.
  Saving a new port or network setting restarts μTube, and the page follows it to its new address. When the port is
  taken by another program at start, μTube uses the next free one and the section says so. API:
  `/api/v1/admin/server`, in desktop mode only.
- The Windows exe has the cat as its icon, and its version details under Properties: the Windows binaries are now
  built on Windows.
- The setup page takes its code from the address (`/setup?code=...`).

### Changed

- Settings: the Clear button sits before the control it clears, so the controls line up down the page.
- Search: the Filters button is a funnel icon (with the number of filters on beside it), and the All, Videos,
  Channels and Playlists tabs line up with it.

### Fixed

- In a bordered box (the admin page's Guests and Server sections), the last row no longer has a line under it.
- Search results, channel tabs and playlists: a page whose every item is hidden by the viewer's settings (all Shorts,
  with Shorts off, as can happen with an "Under 3 minutes" search) no longer ends the list with "No results": the next
  pages are fetched in its place, and a "Show more" button stays when there are more.

## [1.3.0] - 2026-12-10

### Added

- Two settings under Appearance for what YouTube is asked in and for, independent of the app's own language:
  "YouTube language" (`appearance.youtubeLanguage`: how searches are understood, and the language of YouTube's titles
  and dates where it has them) and "YouTube region" (`appearance.youtubeRegion`: search results and what is shown).
  Both offer YouTube's own lists (83 languages, 111 regions), named in the viewer's language by the browser, and both
  default to "automatic", which keeps the previous behaviour: the app's language, and the browser's region. Streams
  are unaffected.

### Changed

- The search box's focus colour now runs round the search button too.
- Setting labels are shorter: the explanations in brackets after dislike counts, saved
  videos, the download button and sound only are gone.
- Search suggestions join the search box as one box, the full width of the box and button, with the focus colour
  round all of it. Up and down pick a suggestion; Enter or Tab searches for it, and Escape closes the list.
- Search results, history and playlists are more compact: on phones they stay as rows with a small thumbnail beside
  the title, so about six fit on the screen instead of two; on larger screens the thumbnail and title are a size
  smaller.

### Fixed

- Settings: choosing the value a setting would have anyway no longer counts as changing it, so the "changed" mark and
  the Clear button only show for real changes (and such a setting follows the admin's default if that changes later).
  Values saved like that before are tidied away at start-up. The admin's Defaults page no longer marks every setting
  as changed.
- A channel in the search results no longer has an empty space where its picture would be when channel avatars are
  off.
- Staying signed in: the browser's cookie is now extended along with the session, so someone who uses μTube daily is
  no longer signed out 30 days after signing in.
- The player's time no longer turns into the time left ("-3:21") when tapped by accident.
- Playback that breaks part way through (a failed stream request, or Android unable to restart the picture when the
  app comes back from the background) now picks up again where it was, up to 3 times a minute, instead of stopping
  until the page is reloaded.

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
