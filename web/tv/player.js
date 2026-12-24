/*
 * μTube's TV player: plays a video's DASH manifest through Media Source Extensions, in plain ES5 for old TV browsers
 * (webOS 3.5 is Chromium 38, with MSE but no fetch). Picks H.264 and AAC, which those TVs decode, reads each format's
 * index (its sidx box) to know where every few seconds start, and fetches them by byte range as playback needs them.
 *
 * TVs have little memory, so only a short stretch is kept: about 30 seconds ahead and 20 behind.
 *
 * Usage: var p = new UtubePlayer(videoElement, { videoId, maxHeight, audioOnly, onError }); p.destroy() when done.
 */
(function () {
    'use strict';

    /** How far ahead to fetch (seconds). */
    var AHEAD = 30;

    /** How much already played to keep, so a short step back needs no fetch (seconds). */
    var BEHIND = 20;

    /** How often the buffers are looked at (ms). */
    var TICK_MS = 250;

    /** Attempts at a fetch before playback fails, and the wait before the second (ms), doubled for each after that. */
    var TRIES      = 6;
    var RETRY_WAIT = 500;

    /** How long one fetch may take (ms). */
    var FETCH_TIMEOUT = 60000;

    /** How long playback must have gone on after a restart before another is allowed (ms). */
    var RESTART_AFTER = 60000;

    /**
     * An error from an answer: its status, and the server's message and code when it sent them (as JSON).
     *
     * @param {number}      status The HTTP status (0: no answer)
     * @param {string|null} body   The answer's text
     *
     * @return {Error} With status and code
     */
    function failure(status, body) {
        var data = null;

        try {
            data = body ? JSON.parse(body) : null;
        } catch (e) {
            data = null;
        }

        var err = new Error(data && data.error ? data.error : status ? 'HTTP ' + status : 'network');

        err.status = status;
        err.code   = data && data.code ? data.code : status ? '' : 'network';

        return err;
    }

    /**
     * Fetches bytes of a file.
     *
     * @param {string}   url      Where
     * @param {number}   start    The first byte
     * @param {number}   end      The last byte (inclusive)
     * @param {Function} callback Called with (error, ArrayBuffer)
     *
     * @return {XMLHttpRequest} To abort it
     */
    function fetchRange(url, start, end, callback) {
        var xhr = new XMLHttpRequest();

        xhr.open('GET', url);
        xhr.timeout      = FETCH_TIMEOUT;
        xhr.responseType = 'arraybuffer';
        xhr.setRequestHeader('Range', 'bytes=' + start + '-' + end);
        xhr.onload = function () {
            if (xhr.status === 206 || xhr.status === 200) {
                callback(null, xhr.response);
            } else {
                callback(failure(xhr.status, null), null);
            }
        };
        xhr.onerror = xhr.ontimeout = function () {
            callback(failure(0, null), null);
        };
        xhr.send();

        return xhr;
    }

    /**
     * Fetches text.
     *
     * @param {string}   url      Where
     * @param {Function} callback Called with (error, text, status)
     *
     * @return {void}
     */
    function fetchText(url, callback) {
        var xhr = new XMLHttpRequest();

        xhr.open('GET', url);
        xhr.onload = function () {
            if (xhr.status === 200) {
                callback(null, xhr.responseText, xhr.status);
            } else {
                callback(failure(xhr.status, xhr.responseText), null, xhr.status);
            }
        };
        xhr.onerror = function () {
            callback(failure(0, null), null, 0);
        };
        xhr.send();
    }

    /**
     * A manifest's relative link made absolute ("../stream/x" next to "/api/v0/manifest/id").
     *
     * @param {string} base     The manifest's path
     * @param {string} relative The link
     *
     * @return {string}
     */
    function resolve(base, relative) {
        if (relative.charAt(0) === '/' || /^https?:/.test(relative)) {
            return relative;
        }

        var parts = base.split('?')[0].split('/');
        var rel   = relative.split('/');

        parts.pop();

        for (var i = 0; i < rel.length; i++) {
            if (rel[i] === '..') {
                parts.pop();
            } else if (rel[i] !== '.') {
                parts.push(rel[i]);
            }
        }

        return parts.join('/');
    }

    /**
     * Reads a sidx box: where each stretch of a format starts and ends, in bytes and seconds.
     *
     * @param {ArrayBuffer} buffer   The box (and perhaps more)
     * @param {number}      boxStart Where the box starts in the file (its first byte's offset)
     *
     * @return {Array<{start: number, end: number, from: number, to: number}>} Byte ranges (inclusive) and times
     */
    function readSidx(buffer, boxStart) {
        var view = new DataView(buffer);
        var at   = 0;

        // Skips to the sidx box, should anything come before it.
        while (at + 8 <= view.byteLength) {
            var size = view.getUint32(at);
            var type = '';

            for (var c = 4; c < 8; c++) {
                type += String.fromCharCode(view.getUint8(at + c));
            }

            if (type === 'sidx') {
                break;
            }

            if (size < 8) {
                return [];
            }

            at += size;
        }

        var boxEnd    = at + view.getUint32(at);
        var version   = view.getUint8(at + 8);
        var timescale = view.getUint32(at + 16);
        var time;
        var offset;

        if (version === 0) {
            time   = view.getUint32(at + 20);
            offset = view.getUint32(at + 24);
            at += 28;
        } else {
            time   = view.getUint32(at + 20) * 4294967296 + view.getUint32(at + 24);
            offset = view.getUint32(at + 28) * 4294967296 + view.getUint32(at + 32);
            at += 36;
        }

        var count    = view.getUint16(at + 2);
        var byte     = boxStart + boxEnd + offset;
        var segments = [];

        at += 4;

        for (var i = 0; i < count; i++) {
            var size2    = view.getUint32(at) & 0x7fffffff;
            var duration = view.getUint32(at + 4);

            segments.push({
                start: byte,
                end:   byte + size2 - 1,
                from:  time / timescale,
                to:    (time + duration) / timescale,
            });
            byte += size2;
            time += duration;
            at += 12;
        }

        return segments;
    }

    /**
     * Picks a format from the manifest: the best this browser plays within the limits.
     *
     * @param {Document} doc       The manifest
     * @param {string}   mime      'video/mp4' or 'audio/mp4'
     * @param {RegExp}   codecs    Which codecs will do
     * @param {number}   maxHeight The tallest picture wanted (video)
     *
     * @return {Element|null} Its Representation
     */
    function pick(doc, mime, codecs, maxHeight) {
        var sets     = doc.getElementsByTagName('AdaptationSet');
        var best     = null;
        var smallest = null;

        for (var i = 0; i < sets.length; i++) {
            if (sets[i].getAttribute('mimeType') !== mime) {
                continue;
            }

            var reps = sets[i].getElementsByTagName('Representation');

            for (var j = 0; j < reps.length; j++) {
                var rep   = reps[j];
                var codec = rep.getAttribute('codecs') || '';
                var rate  = Number(rep.getAttribute('bandwidth')) || 0;
                var tall  = Number(rep.getAttribute('height')) || 0;

                if (!codecs.test(codec) || !MediaSource.isTypeSupported(mime + '; codecs="' + codec + '"')) {
                    continue;
                }

                if (!smallest || rate < Number(smallest.getAttribute('bandwidth'))) {
                    smallest = rep;
                }

                if (tall <= maxHeight && (!best || rate > Number(best.getAttribute('bandwidth')))) {
                    best = rep;
                }
            }
        }

        return best || smallest;
    }

    /**
     * The caption tracks the manifest lists.
     *
     * @param {Document} doc  The manifest
     * @param {string}   base The manifest's path, for their links
     *
     * @return {Array<{lang: string, label: string, auto: boolean, url: string}>}
     */
    function captionTracks(doc, base) {
        var sets   = doc.getElementsByTagName('AdaptationSet');
        var tracks = [];

        for (var i = 0; i < sets.length; i++) {
            if (sets[i].getAttribute('mimeType') !== 'text/vtt') {
                continue;
            }

            var label = sets[i].getElementsByTagName('Label')[0];
            var role  = sets[i].getElementsByTagName('Role')[0];
            var link  = sets[i].getElementsByTagName('BaseURL')[0];

            if (link) {
                tracks.push({
                    lang:  sets[i].getAttribute('lang') || '',
                    label: label ? label.textContent : '',
                    auto:  !!role && role.getAttribute('value') === 'caption',
                    url:   resolve(base, link.textContent),
                });
            }
        }

        return tracks;
    }

    /**
     * One format being played: its SourceBuffer, its stretches, and the next to fetch.
     *
     * @param {UtubePlayer} player The player
     * @param {Element}     rep    Its Representation in the manifest
     * @param {string}      mime   Its MIME type
     */
    function Track(player, rep, mime) {
        var range = rep.getElementsByTagName('SegmentBase')[0];
        var init  = rep.getElementsByTagName('Initialization')[0];

        this.player   = player;
        this.url      = resolve(player.manifestUrl, rep.getElementsByTagName('BaseURL')[0].textContent);
        this.type     = mime + '; codecs="' + rep.getAttribute('codecs') + '"';
        this.initEnd  = Number(init.getAttribute('range').split('-')[1]);
        this.indexEnd = Number(range.getAttribute('indexRange').split('-')[1]);
        this.indexAt  = Number(range.getAttribute('indexRange').split('-')[0]);
        this.segments = null;
        this.next     = 0;
        this.request  = null;
        this.buffer   = null;
        this.queue    = [];
        this.failures = 0;
        this.retryAt  = 0;
    }

    /**
     * Fetches the format's start (its initialization and index), then hands its initialization to the buffer.
     *
     * @param {Function} done Called once ready
     *
     * @return {void}
     */
    Track.prototype.start = function (done) {
        var self = this;

        this.request = fetchRange(this.url, 0, this.indexEnd, function (err, data) {
            self.request = null;

            if (err) {
                if (self.refused(err)) {
                    setTimeout(function () {
                        if (!self.stopped) {
                            self.start(done);
                        }
                    }, self.retryAt - new Date().getTime());
                }

                return;
            }

            self.failures = 0;
            self.segments = readSidx(data.slice(self.indexAt), self.indexAt);

            if (!self.segments.length) {
                self.player.fail(new Error('no index'));

                return;
            }

            self.append(data.slice(0, self.initEnd + 1));
            done();
        });
    };

    /**
     * Notes a fetch that failed: it's tried again after a while, unless it has failed too often.
     *
     * @param {Error} err What went wrong, with its HTTP status
     *
     * @return {boolean} Whether to try again, once `retryAt` has passed
     */
    Track.prototype.refused = function (err) {
        this.failures++;

        // YouTube refused the source (409: for good): a new manifest lets the server switch to another.
        if (err.status === 409 || err.status === 502) {
            this.player.restart(err);

            return false;
        }

        if (this.failures >= TRIES) {
            this.player.fail(err);

            return false;
        }

        this.retryAt = new Date().getTime() + RETRY_WAIT * Math.pow(2, this.failures - 1);

        return true;
    };

    /**
     * Appends bytes to the buffer, or queues them while it's busy.
     *
     * @param {ArrayBuffer} data The bytes
     *
     * @return {void}
     */
    Track.prototype.append = function (data) {
        this.queue.push(data);
        this.flush();
    };

    /**
     * Hands the buffer the next bytes queued, when it's free. A full buffer drops what's behind and tries again.
     *
     * @return {void}
     */
    Track.prototype.flush = function () {
        if (!this.buffer || this.buffer.updating || !this.queue.length) {
            return;
        }

        try {
            this.buffer.appendBuffer(this.queue[0]);
            this.queue.shift();
        } catch (e) {
            if (e.name === 'QuotaExceededError') {
                this.trim(5);
            } else {
                this.player.fail(e);
            }
        }
    };

    /**
     * Drops what's buffered more than a little behind where playback is, and what's far ahead of it (left from
     * before a step back).
     *
     * @param {number} keep Seconds behind to keep
     *
     * @return {void}
     */
    Track.prototype.trim = function (keep) {
        var b = this.buffer;

        if (!b || b.updating || !b.buffered.length) {
            return;
        }

        var now  = this.player.video.currentTime;
        var last = b.buffered.end(b.buffered.length - 1);
        var from = now + AHEAD + 10;

        try {
            if (b.buffered.start(0) < now - keep - 1) {
                b.remove(0, now - keep);
            } else if (last > from + 1) {
                b.remove(from, last);
            }
        } catch (e) {
            // Tried again at the next look.
        }
    };

    /**
     * How far past a moment this format is buffered without a gap.
     *
     * @param {number} time The moment
     *
     * @return {number} The end of what's buffered from there, or the moment itself when nothing is
     */
    Track.prototype.bufferedTo = function (time) {
        var b = this.buffer && this.buffer.buffered;

        if (!b) {
            return time;
        }

        for (var i = 0; i < b.length; i++) {
            if (b.start(i) <= time + 0.3 && b.end(i) > time) {
                return b.end(i);
            }
        }

        return time;
    };

    /**
     * The stretch that holds a moment.
     *
     * @param {number} time The moment
     *
     * @return {number} Its index
     */
    Track.prototype.indexAtTime = function (time) {
        for (var i = 0; i < this.segments.length; i++) {
            if (this.segments[i].to > time) {
                return i;
            }
        }

        return this.segments.length;
    };

    /**
     * Fetches the next stretch when playback is close enough to need it.
     *
     * @return {void}
     */
    Track.prototype.tick = function () {
        // Left over when the buffer was full: there may be room by now.
        if (this.queue.length) {
            this.flush();
        }

        if (!this.segments || this.request || this.queue.length || new Date().getTime() < this.retryAt) {
            return;
        }

        var now = this.player.video.currentTime;
        var to  = this.bufferedTo(now);

        this.trim(BEHIND);

        if (this.next >= this.segments.length || to - now > AHEAD) {
            return;
        }

        // Whatever is buffered already isn't fetched again.
        while (this.next < this.segments.length && this.segments[this.next].to <= to - 0.1) {
            this.next++;
        }

        if (this.next >= this.segments.length) {
            return;
        }

        var self    = this;
        var segment = this.segments[this.next];

        this.request = fetchRange(this.url, segment.start, segment.end, function (err, data) {
            self.request = null;

            if (err) {
                self.refused(err);

                return;
            }

            self.failures = 0;
            self.next++;
            self.append(data);
        });
    };

    /**
     * Moves the next fetch to where playback jumped.
     *
     * @param {number} time Where to
     *
     * @return {void}
     */
    Track.prototype.seek = function (time) {
        if (!this.segments) {
            return;
        }

        if (this.request) {
            this.request.abort();
            this.request = null;
        }

        this.queue   = [];
        this.retryAt = 0;
        this.next    = this.indexAtTime(Math.max(0, this.bufferedTo(time) - 0.1));
    };

    /**
     * Stops fetching.
     *
     * @return {void}
     */
    Track.prototype.stop = function () {
        this.stopped = true;

        if (this.request) {
            this.request.abort();
            this.request = null;
        }

        this.queue = [];
    };

    /**
     * Plays a video in a video element.
     *
     * @param {HTMLVideoElement} video   Where
     * @param {Object}           options {videoId, maxHeight, audioOnly, onError(error), onCaptions(tracks)}
     */
    function UtubePlayer(video, options) {
        this.video       = video;
        this.options     = options;
        this.manifestUrl = '/api/v0/manifest/' + encodeURIComponent(options.videoId) +
            (options.audioOnly ? '?audio=1' : '');
        this.tracks      = [];
        this.timer       = null;
        this.source      = null;
        this.objectUrl   = null;
        this.failed      = false;
        this.stopped     = false;
        this.restartedAt = 0;

        var self = this;

        this.onSeeking = function () {
            for (var i = 0; i < self.tracks.length; i++) {
                self.tracks[i].seek(video.currentTime);
            }
        };

        this.begin(0, false);
    }

    /**
     * Fetches the manifest and starts from it.
     *
     * @param {number}  at   Where to start (seconds)
     * @param {boolean} play Whether to play once ready (on a restart: whether it was playing)
     *
     * @return {void}
     */
    UtubePlayer.prototype.begin = function (at, play) {
        var self = this;

        fetchText(this.manifestUrl, function (err, text) {
            if (self.stopped) {
                return;
            }

            if (err) {
                self.fail(err);

                return;
            }

            self.load(new DOMParser().parseFromString(text, 'application/xml'), at, play);
        });
    };

    /**
     * Starts again from a new manifest, where playback had got to: once, after YouTube refused a source. The server
     * then serves another (as the web app's player does).
     *
     * @param {Error} err What went wrong, to report if it goes wrong again
     *
     * @return {void}
     */
    UtubePlayer.prototype.restart = function (err) {
        var now = new Date().getTime();

        if (this.stopped || now - this.restartedAt < RESTART_AFTER) {
            this.fail(err);

            return;
        }

        var at   = this.video.currentTime;
        var play = !this.video.paused;

        // Loading anew would put the speed back to normal.
        this.video.defaultPlaybackRate = this.video.playbackRate;
        this.restartedAt = now;
        this.teardown();
        this.tracks = [];
        this.begin(at, play);
    };

    /**
     * Sets playback up from the manifest.
     *
     * @param {Document} doc  The manifest
     * @param {number}   at   Where to start (seconds)
     * @param {boolean}  play Whether to play once ready
     *
     * @return {void}
     */
    UtubePlayer.prototype.load = function (doc, at, play) {
        var self   = this;
        var mpd    = doc.getElementsByTagName('MPD')[0];
        var length = mpd ? /PT([\d.]+)S/.exec(mpd.getAttribute('mediaPresentationDuration') || '') : null;
        var audio  = pick(doc, 'audio/mp4', /^mp4a\.40\.2/, 0) || pick(doc, 'audio/mp4', /^mp4a/, 0);
        var video  = this.options.audioOnly ? null : pick(doc, 'video/mp4', /^avc1/, this.options.maxHeight || 1080);

        if (!audio && !video) {
            this.fail(new Error('no format this TV plays'));

            return;
        }

        if (video) {
            this.tracks.push(new Track(this, video, 'video/mp4'));
            this.height = Number(video.getAttribute('height'));
        }

        if (audio) {
            this.tracks.push(new Track(this, audio, 'audio/mp4'));
        }

        if (this.options.onCaptions && !this.restartedAt) {
            this.options.onCaptions(captionTracks(doc, this.manifestUrl));
        }

        this.source    = new MediaSource();
        this.objectUrl = URL.createObjectURL(this.source);

        this.source.addEventListener('sourceopen', function () {
            if (self.stopped) {
                return;
            }

            if (length) {
                self.source.duration = Number(length[1]);
            }

            for (var i = 0; i < self.tracks.length; i++) {
                self.open(self.tracks[i]);
            }

            self.timer = setInterval(function () {
                self.tick();
            }, TICK_MS);
        });

        this.video.addEventListener('seeking', this.onSeeking);
        this.video.src = this.objectUrl;

        if (at || play) {
            var v = this.video;
            var ready = function () {
                v.removeEventListener('loadedmetadata', ready);

                if (at) {
                    v.currentTime = at;
                }

                if (play) {
                    v.play();
                }
            };

            v.addEventListener('loadedmetadata', ready);
        }
    };

    /**
     * Gives a format its SourceBuffer and starts it.
     *
     * @param {Track} track The format
     *
     * @return {void}
     */
    UtubePlayer.prototype.open = function (track) {
        try {
            track.buffer = this.source.addSourceBuffer(track.type);
        } catch (e) {
            this.fail(e);

            return;
        }

        track.buffer.addEventListener('updateend', function () {
            track.flush();
        });
        track.start(function () {
            track.next = track.indexAtTime(0);
        });
    };

    /**
     * Keeps every format fetching, and ends the stream once all of it is in.
     *
     * @return {void}
     */
    UtubePlayer.prototype.tick = function () {
        var done = true;

        for (var i = 0; i < this.tracks.length; i++) {
            var tr = this.tracks[i];

            tr.tick();

            if (!tr.segments || tr.next < tr.segments.length || tr.request || tr.queue.length || tr.buffer.updating) {
                done = false;
            }
        }

        if (done && this.source.readyState === 'open') {
            try {
                this.source.endOfStream();
            } catch (e) {
                // Already ended.
            }
        }
    };

    /**
     * Stops on an error, and says so once.
     *
     * @param {Error} err What went wrong
     *
     * @return {void}
     */
    UtubePlayer.prototype.fail = function (err) {
        if (this.failed || this.stopped) {
            return;
        }

        this.failed = true;
        this.destroy();

        if (this.options.onError) {
            this.options.onError(err);
        }
    };

    /**
     * Stops playback and lets everything go.
     *
     * @return {void}
     */
    UtubePlayer.prototype.destroy = function () {
        this.stopped = true;
        this.teardown();
        this.video.pause();
    };

    /**
     * Lets the media source go, leaving the player able to start again.
     *
     * @return {void}
     */
    UtubePlayer.prototype.teardown = function () {
        clearInterval(this.timer);

        for (var i = 0; i < this.tracks.length; i++) {
            this.tracks[i].stop();
        }

        this.video.removeEventListener('seeking', this.onSeeking);
        this.video.removeAttribute('src');

        try {
            this.video.load();
        } catch (e) {
            // Nothing to unload.
        }

        if (this.objectUrl) {
            URL.revokeObjectURL(this.objectUrl);
            this.objectUrl = null;
        }
    };

    window.UtubePlayer = UtubePlayer;
})();
