// μTube's TV check (/tv/check): what this TV's browser can do (syntax, APIs, CSS, the video formats its player takes,
// the remote's keys), shown on the page and sent to μTube, where admins read it at /api/v1/admin/tv-checks. It decides
// how the TV view (/tv) is built.
//
// Plain ES5 on purpose, and checked as such by ESLint: it has to run on webOS 3.5 (Chromium 38, 2014) and older. So no
// let / const, arrow functions, template literals or Promise; strings are joined with +.
(function () {
    'use strict';

    var VIDEO_TYPES = [
        ['H.264 baseline 3.0 (360p)', 'video/mp4; codecs="avc1.42E01E"'],
        ['H.264 main 3.0 (480p)', 'video/mp4; codecs="avc1.4D401E"'],
        ['H.264 main 3.1 (720p)', 'video/mp4; codecs="avc1.4D401F"'],
        ['H.264 high 4.0 (1080p)', 'video/mp4; codecs="avc1.640028"'],
        ['H.264 high 4.2 (1080p60)', 'video/mp4; codecs="avc1.64002A"'],
        ['H.264 high 5.0 (1440p)', 'video/mp4; codecs="avc1.640032"'],
        ['H.264 high 5.1 (4K)', 'video/mp4; codecs="avc1.640033"'],
        ['H.264 high 5.2 (4K60)', 'video/mp4; codecs="avc1.640034"'],
        ['VP9 (WebM)', 'video/webm; codecs="vp9"'],
        ['VP9 profile 0, level 4.0 (1080p)', 'video/webm; codecs="vp09.00.40.08"'],
        ['VP9 profile 0, level 5.1 (4K)', 'video/webm; codecs="vp09.00.51.08"'],
        ['VP9 profile 2, 10-bit (HDR)', 'video/webm; codecs="vp09.02.51.10"'],
        ['VP8 (WebM)', 'video/webm; codecs="vp8"'],
        ['AV1', 'video/mp4; codecs="av01.0.08M.08"'],
        ['HEVC (hev1)', 'video/mp4; codecs="hev1.1.6.L120.90"'],
        ['HEVC (hvc1)', 'video/mp4; codecs="hvc1.1.6.L150.90"'],
    ];
    var AUDIO_TYPES = [
        ['AAC-LC', 'audio/mp4; codecs="mp4a.40.2"'],
        ['HE-AAC', 'audio/mp4; codecs="mp4a.40.5"'],
        ['Opus (WebM)', 'audio/webm; codecs="opus"'],
        ['Vorbis (WebM)', 'audio/webm; codecs="vorbis"'],
        ['Dolby Digital (AC-3)', 'audio/mp4; codecs="ac-3"'],
        ['Dolby Digital Plus (E-AC-3)', 'audio/mp4; codecs="ec-3"'],
    ];
    var FILE_TYPES = [
        ['MP4, H.264 + AAC in one file (360p)', 'video/mp4; codecs="avc1.42001E, mp4a.40.2"'],
        ['HLS (application/vnd.apple.mpegurl)', 'application/vnd.apple.mpegurl'],
        ['HLS (application/x-mpegURL)', 'application/x-mpegURL'],
        ['HLS (audio/mpegurl)', 'audio/mpegurl'],
    ];
    var SYNTAX = [
        ['let and const', 'let a = 1; const b = 2;'],
        ['Arrow functions', 'var f = (a) => a;'],
        ['Template literals', 'var s = `a${1}`;'],
        ['Classes', 'class A {}'],
        ['Destructuring', 'var { a } = {}; var [b] = [];'],
        ['Spread', 'var a = [...[1]];'],
        ['Default parameters', 'function f(a = 1) {}'],
        ['for...of', 'for (var a of []) {}'],
        ['Generators', 'function* g() {}'],
        ['async / await', 'async function f() { await 1; }'],
        ['Object spread', 'var a = { ...{} };'],
        ['Optional chaining', 'var a = {}; a?.b;'],
        ['Nullish coalescing', 'var a = null ?? 1;'],
    ];
    var API_NAMES = [
        'Promise',
        'fetch',
        'Map',
        'Set',
        'WeakMap',
        'Symbol',
        'Proxy',
        'URL',
        'URLSearchParams',
        'TextDecoder',
        'IntersectionObserver',
        'MutationObserver',
        'requestAnimationFrame',
        'CustomEvent',
        'AbortController',
        'localStorage',
        'sessionStorage',
    ];
    var CSS_FEATURES = [
        ['Flexbox', 'display', 'flex'],
        ['Flexbox (-webkit-)', 'display', '-webkit-flex'],
        ['Grid', 'display', 'grid'],
        ['Custom properties (var())', 'color', 'var(--a)'],
        ['calc()', 'width', 'calc(10px + 1em)'],
        ['vw / vh units', 'width', '10vw'],
        ['object-fit', 'object-fit', 'cover'],
        ['position: sticky', 'position', 'sticky'],
        ['transform', 'transform', 'translateX(1px)'],
        ['transform (-webkit-)', '-webkit-transform', 'translateX(1px)'],
        ['transition', 'transition', 'opacity 1s'],
        ['Gap in flexbox', 'gap', '4px'],
    ];
    var SEND_DELAY = 1500;

    var id      = 'tv-' + new Date().getTime().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    var keys    = [];
    var results = {};
    var timer   = null;

    /**
     * Runs a test, turning an exception into its message so one broken test doesn't stop the others.
     *
     * @param {function(): *} fn The test
     *
     * @return {*}
     */
    function attempt(fn) {
        try {
            return fn();
        } catch (e) {
            return 'error: ' + (e && e.message ? e.message : String(e));
        }
    }

    /**
     * Whether this browser can parse a piece of code (without running it).
     *
     * @param {string} code The code
     *
     * @return {boolean}
     */
    function parses(code) {
        try {
            new Function(code);

            return true;
        } catch (e) {
            return false;
        }
    }

    /**
     * Whether the CSS engine accepts a declaration: through CSS.supports where there is one, otherwise by setting it on
     * an element's style and reading it back.
     *
     * @param {string} property The property
     * @param {string} value    Its value
     *
     * @return {boolean}
     */
    function cssSupports(property, value) {
        var el;

        if (window.CSS && typeof window.CSS.supports === 'function') {
            return window.CSS.supports(property, value);
        }

        el = document.createElement('div');
        el.style.cssText = property + ':' + value;

        return el.style.length > 0;
    }

    /**
     * The device: what the browser says it is, the screen, and how this page was reached.
     *
     * @return {Object}
     */
    function device() {
        return {
            userAgent:  navigator.userAgent,
            platform:   navigator.platform,
            language:   navigator.language,
            protocol:   location.protocol,
            screen:     screen.width + 'x' + screen.height,
            available:  screen.availWidth + 'x' + screen.availHeight,
            window:     window.innerWidth + 'x' + window.innerHeight,
            pixelRatio: window.devicePixelRatio,
            colorDepth: screen.colorDepth,
            webOSDevice: attempt(function () {
                return window.PalmSystem && window.PalmSystem.deviceInfo ? window.PalmSystem.deviceInfo : 'not an app';
            }),
        };
    }

    /**
     * Which newer JavaScript syntax this browser parses.
     *
     * @return {Object}
     */
    function syntax() {
        var out = {};
        var i;

        for (i = 0; i < SYNTAX.length; i++) {
            out[SYNTAX[i][0]] = parses(SYNTAX[i][1]);
        }

        return out;
    }

    /**
     * Which browser APIs exist, and a few details of the ones a player needs.
     *
     * @return {Object}
     */
    function apis() {
        var root = document.documentElement;
        var out  = {};
        var i;

        for (i = 0; i < API_NAMES.length; i++) {
            out[API_NAMES[i]] = attempt(function () {
                return typeof window[API_NAMES[i]] !== 'undefined';
            });
        }

        out['XHR arraybuffer'] = attempt(function () {
            var xhr = new XMLHttpRequest();

            xhr.open('GET', '/', true);
            xhr.responseType = 'arraybuffer';

            return xhr.responseType === 'arraybuffer';
        });
        out['ArrayBuffer.slice'] = typeof ArrayBuffer !== 'undefined' && !!ArrayBuffer.prototype.slice;
        /* eslint-disable no-restricted-properties -- whether these exist is what's being found out */
        out['Object.assign']     = typeof Object.assign === 'function';
        out['Array.from']        = typeof Array.from === 'function';
        out['Array includes']    = typeof Array.prototype.includes === 'function';
        out['String startsWith'] = typeof String.prototype.startsWith === 'function';
        out['classList']         = 'classList' in root;
        out['Element.closest']   = typeof root.closest === 'function';
        /* eslint-enable no-restricted-properties */
        out['history.pushState'] = !!(window.history && history.pushState);
        out['Fullscreen']        = !!(root.requestFullscreen || root.webkitRequestFullscreen);

        return out;
    }

    /**
     * Which CSS features the page can use.
     *
     * @return {Object}
     */
    function css() {
        var out = {};
        var i;

        for (i = 0; i < CSS_FEATURES.length; i++) {
            out[CSS_FEATURES[i][0]] = attempt(function () {
                return cssSupports(CSS_FEATURES[i][1], CSS_FEATURES[i][2]);
            });
        }

        return out;
    }

    /**
     * What the video player takes: Media Source Extensions (the formats a script can feed it piece by piece, as μTube's
     * players do) and what the video element plays from a plain address.
     *
     * @return {Object}
     */
    function media() {
        var MS    = window.MediaSource || window.WebKitMediaSource;
        var video = document.createElement('video');
        var out   = {
            mediaSource:      MS ? (window.MediaSource ? 'MediaSource' : 'WebKitMediaSource') : false,
            encrypted:        typeof navigator.requestMediaKeySystemAccess === 'function',
            pictureInPicture: typeof video.requestPictureInPicture === 'function',
            mse:              {},
            element:          {},
        };
        var all = VIDEO_TYPES.concat(AUDIO_TYPES);
        var i;

        for (i = 0; i < all.length; i++) {
            out.mse[all[i][0]] = MS && typeof MS.isTypeSupported === 'function'
                ? attempt(function () {
                    return MS.isTypeSupported(all[i][1]);
                })
                : false;
        }

        all = all.concat(FILE_TYPES);

        for (i = 0; i < all.length; i++) {
            out.element[all[i][0]] = attempt(function () {
                return video.canPlayType(all[i][1]) || 'no';
            });
        }

        return out;
    }

    /**
     * A table cell's text and class for a result: yes and no in colour, anything else as it is.
     *
     * @param {*} value The result
     *
     * @return {Array}
     */
    function shown(value) {
        if (value === true || value === 'probably' || value === 'maybe') {
            return [value === true ? 'yes' : 'yes (' + value + ')', 'yes'];
        }

        if (value === false || value === 'no' || value === '') {
            return ['no', 'no'];
        }

        return [typeof value === 'object' ? JSON.stringify(value) : String(value), ''];
    }

    /**
     * Adds a row to a table.
     *
     * @param {HTMLTableElement} table The table
     * @param {string}           label The row's label
     * @param {*}                value Its result
     *
     * @return {void}
     */
    function row(table, label, value) {
        var tr   = table.insertRow(-1);
        var th   = document.createElement('th');
        var td   = document.createElement('td');
        var show = shown(value);

        th.textContent = label;
        td.textContent = show[0];
        td.className   = show[1];
        tr.appendChild(th);
        tr.appendChild(td);
    }

    /**
     * The best of a list of formats the player takes, by label, or "none".
     *
     * @param {Object} found  Results by label
     * @param {Array}  labels The labels, worst first
     *
     * @return {string}
     */
    function best(found, labels) {
        var i;

        for (i = labels.length - 1; i >= 0; i--) {
            if (found[labels[i]] === true) {
                return labels[i];
            }
        }

        return 'none';
    }

    /**
     * Shows the summary, the answers that decide how the TV view is built.
     *
     * @return {void}
     */
    function showSummary() {
        var table = document.getElementById('summary');
        var mse   = results.media.mse;
        var el    = results.media.element;
        var h264  = [];
        var vp9   = [];
        var i;

        for (i = 0; i < 8; i++) {
            h264.push(VIDEO_TYPES[i][0]);
        }

        for (i = 8; i < 12; i++) {
            vp9.push(VIDEO_TYPES[i][0]);
        }

        row(table, 'Screen (window)', results.device.screen + ' (' + results.device.window + ')');
        row(table, 'Reached over', results.device.protocol.replace(':', '').toUpperCase());
        row(table, 'Media Source Extensions', results.media.mediaSource);
        row(table, 'Best H.264 for a player', best(mse, h264));
        row(table, 'Best VP9 for a player', best(mse, vp9));
        row(table, 'AAC / Opus for a player', shown(mse['AAC-LC'])[0] + ' / ' + shown(mse['Opus (WebM)'])[0]);
        row(table, 'Plays HLS itself (live)', el['HLS (application/vnd.apple.mpegurl)']);
        row(table, 'Plays 360p MP4 itself', el[FILE_TYPES[0][0]]);
        row(table, 'Modern JavaScript (arrow functions)', results.syntax['Arrow functions']);
        row(table, 'Promise / fetch', shown(results.apis.Promise)[0] + ' / ' + shown(results.apis.fetch)[0]);
    }

    /**
     * Shows every result, one table per group.
     *
     * @return {void}
     */
    function showDetails() {
        var box = document.getElementById('details');
        var groups = [
            ['Device', results.device],
            ['JavaScript syntax', results.syntax],
            ['Browser APIs', results.apis],
            ['CSS', results.css],
            ['Player formats (Media Source Extensions)', results.media.mse],
            ['Video element (a plain address)', results.media.element],
        ];
        var i;
        var key;
        var div;
        var h3;
        var table;

        for (i = 0; i < groups.length; i++) {
            div   = document.createElement('div');
            h3    = document.createElement('h3');
            table = document.createElement('table');

            div.className  = 'group';
            h3.textContent = groups[i][0];

            for (key in groups[i][1]) {
                if (Object.prototype.hasOwnProperty.call(groups[i][1], key)) {
                    row(table, key, groups[i][1][key]);
                }
            }

            div.appendChild(h3);
            div.appendChild(table);
            box.appendChild(div);
        }
    }

    /**
     * Sends the results, and the keys pressed so far, to μTube, which keeps the last few for its admins.
     *
     * @return {void}
     */
    function send() {
        var xhr  = new XMLHttpRequest();
        var note = document.getElementById('sent');

        timer = null;
        xhr.open('POST', '/tv/check', true);
        xhr.setRequestHeader('Content-Type', 'application/json');
        xhr.onload = function () {
            note.textContent = xhr.status === 204
                ? 'Sent to μTube at ' + new Date().toLocaleTimeString() + '.'
                : 'μTube answered ' + xhr.status + '.';
        };
        xhr.onerror = function () {
            note.textContent = 'Could not send to μTube.';
        };
        xhr.send(JSON.stringify({ id: id, results: results, keys: keys }));
    }

    /**
     * Records a key press from the remote, shows it, and sends everything again shortly after the last one.
     *
     * @param {KeyboardEvent} e The key press
     *
     * @return {void}
     */
    function onKey(e) {
        var key  = { keyCode: e.keyCode, key: e.key, code: e.code, keyIdentifier: e.keyIdentifier };
        var item = document.createElement('li');

        keys.push(key);
        item.textContent = 'keyCode ' + key.keyCode + ', key ' + key.key + ', code ' + key.code + ', keyIdentifier ' +
            key.keyIdentifier;
        document.getElementById('keys').appendChild(item);

        if (timer) {
            clearTimeout(timer);
        }

        timer = setTimeout(send, SEND_DELAY);
    }

    results = {
        device: device(),
        syntax: syntax(),
        apis:   apis(),
        css:    css(),
        media:  media(),
    };

    showSummary();
    showDetails();
    document.addEventListener('keydown', onKey, false);
    send();
}());
