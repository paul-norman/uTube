/*
 * μTube's TV view, for TV browsers too old for the web app (webOS 3.5 is Chromium 38). Plain ES5, served as it is:
 * no fetch, Object.assign, Array.from, includes or startsWith (see /tv/check, and the lint rules for web/tv).
 *
 * Signing in needs no typing: the TV lists the accounts and asks to be one; that account or an admin allows it in the
 * web app (with the code the TV shows), and the TV then has a session cookie of its own. Guests need no one's say.
 *
 * Screens live in the address's hash (#/search/cats, #/watch/<id>...), so the remote's Back key steps back through
 * them. The remote's arrows move the focus to the nearest button in their direction; OK presses it.
 */
(function () {
    'use strict';

    /** How often the account list is looked at again, so an account made while the TV waits shows up (ms). */
    var ACCOUNTS_MS = 5000;

    /** How often a waiting TV asks whether it was allowed (ms). */
    var WAIT_MS = 2000;

    /** How long the player's controls stay up after the last key press, while playing (ms). */
    var CONTROLS_MS = 4000;

    /** How often watching is reported, for history and resuming (ms). */
    var REPORT_MS = 15000;

    /** Seconds the arrows jump in a video. */
    var JUMP = 10;

    /** Seconds before the next video starts. */
    var UP_NEXT = 5;

    /** The screens kept for stepping back to, with their scroll and focus. */
    var KEEP_SCREENS = 6;

    /** Remembers that the TV chose to watch as a guest. */
    var GUEST_KEY = 'utube-tv-guest';

    /** How long to wait before each new try for a picture that didn't arrive (ms). */
    var PICTURE_WAITS = [500, 2000, 6000];

    /** The remote's keys: webOS, and the media keys other remotes have. */
    var KEY = {
        left:      37,
        up:        38,
        right:     39,
        down:      40,
        enter:     13,
        back:      461,
        play:      415,
        pause:     19,
        playPause: 10252,
        stop:      413,
        rewind:    412,
        forward:   417,
    };

    /** The SVG paths of the player's buttons (24-unit squares). */
    var ICONS = {
        play:  'M8 5v14l11-7z',
        pause: 'M6 19h4V5H6v14zm8-14v14h4V5h-4z',
        next:  'M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z',
        search: 'M15.5 14h-.79l-.28-.27A6.47 6.47 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28' +
            'v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z',
    };

    var root     = document.getElementById('screen');
    var messages = {};
    var me       = null;
    var timer    = null;

    /** What the waiting screen waits on: the request's secret, or null. */
    var waitingFor = null;

    /** Screens kept by their hash: {node, focus, scroll}. */
    var kept = {};

    /** The order screens were kept in, oldest first. */
    var keptOrder = [];

    /** The account panel, while it's open: {node, close}. */
    var panel = null;

    /** The open video's player and timers, while a video is open. */
    var watching = null;

    /** The videos to play one after another (a playlist): {ids, index}, or null. */
    var queue = null;

    // ---- basics ------------------------------------------------------------------------------------------------

    /**
     * A message in the TV's language, with its {placeholders} filled in.
     *
     * @param {string} key      The message's key
     * @param {Object} [params] The placeholders' values
     *
     * @return {string}
     */
    function t(key, params) {
        var text = messages[key];

        if (text && typeof text === 'object') {
            text = params && params.n === 1 && text.one ? text.one : text.other;
        }

        if (typeof text !== 'string') {
            text = key;
        }

        return text.replace(/\{(\w+)\}/g, function (all, name) {
            return params && params[name] !== undefined ? String(params[name]) : all;
        });
    }

    /**
     * A setting of the viewer's.
     *
     * @param {string} key The setting's key
     *
     * @return {*}
     */
    function setting(key) {
        return me && me.settings && me.settings.values ? me.settings.values[key] : undefined;
    }

    /**
     * Asks μTube's API.
     *
     * @param {string}   method   The HTTP method
     * @param {string}   path     The path, after /api/v1
     * @param {*}        body     What to send as JSON, or null
     * @param {Function} callback Called with (error, data): error is null, or {status, code, message}
     *
     * @return {XMLHttpRequest}
     */
    function api(method, path, body, callback) {
        var xhr = new XMLHttpRequest();

        xhr.open(method, '/api/v1' + path);
        xhr.onload = function () {
            var data = null;

            try {
                data = xhr.responseText ? JSON.parse(xhr.responseText) : null;
            } catch (e) {
                data = null;
            }

            if (xhr.status >= 200 && xhr.status < 300) {
                callback(null, data);

                return;
            }

            var code = data && data.code;

            callback({
                status:  xhr.status,
                code:    code,
                message: code && messages['error.' + code] ? t('error.' + code) : (data && data.error) || '',
            }, data);
        };
        xhr.onerror = function () {
            callback({ status: 0, code: 'network', message: t('error.network') }, null);
        };

        if (body !== null) {
            xhr.setRequestHeader('content-type', 'application/json');
            xhr.send(JSON.stringify(body));
        } else {
            xhr.send();
        }

        return xhr;
    }

    /**
     * Loads the messages of a language, then carries on.
     *
     * @param {Object}   locale   The language, as the server worked it out ({lang, dir})
     * @param {Function} callback Called once they're loaded (or failed to)
     *
     * @return {void}
     */
    function loadLanguage(locale, callback) {
        var lang = locale && locale.lang ? locale.lang : 'en';
        var xhr  = new XMLHttpRequest();

        if (messages._lang === lang) {
            callback();

            return;
        }

        xhr.open('GET', '/i18n/' + lang + '.json');
        xhr.onload = function () {
            try {
                messages       = JSON.parse(xhr.responseText);
                messages._lang = lang;
                document.documentElement.lang = lang;
                document.documentElement.dir  = locale && locale.dir === 'rtl' ? 'rtl' : 'ltr';
            } catch (e) {
                // Keeps the messages it had: the keys show at worst.
            }

            callback();
        };
        xhr.onerror = callback;
        xhr.send();
    }

    /**
     * Makes an element.
     *
     * @param {string} tag         Its tag
     * @param {string} [className] Its classes
     * @param {string} [text]      Its text
     *
     * @return {HTMLElement}
     */
    function el(tag, className, text) {
        var node = document.createElement(tag);

        if (className) {
            node.className = className;
        }

        if (text !== undefined && text !== null) {
            node.appendChild(document.createTextNode(text));
        }

        return node;
    }

    /**
     * An icon.
     *
     * @param {string} name Its name in ICONS
     *
     * @return {HTMLElement}
     */
    function icon(name) {
        var span = el('span', 'icon');

        span.innerHTML = '<svg viewBox="0 0 24 24" width="40" height="40"><path fill="currentColor" d="' +
            ICONS[name] + '"></path></svg>';

        return span;
    }

    /**
     * Makes a button that the remote's OK and the pointer both press.
     *
     * @param {string}   className Its classes
     * @param {string}   text      Its label
     * @param {Function} onPress   What pressing it does
     *
     * @return {HTMLElement}
     */
    function button(className, text, onPress) {
        var node = el('button', className, text);

        node.type = 'button';
        node.addEventListener('click', onPress);
        // The Magic Remote's pointer moves the focus too, so OK and the arrows carry on from where it points.
        node.addEventListener('mouseover', function () {
            node.focus();
        });

        return node;
    }

    /**
     * A length of time as the player shows it: 4:05, or 1:02:03.
     *
     * @param {number} seconds The length
     *
     * @return {string}
     */
    function clock(seconds) {
        var s = Math.max(0, Math.floor(seconds || 0));
        var h = Math.floor(s / 3600);
        var m = Math.floor((s % 3600) / 60);
        var r = s % 60;
        var two = function (n) {
            return n < 10 ? '0' + n : String(n);
        };

        return h ? h + ':' + two(m) + ':' + two(r) : m + ':' + two(r);
    }

    /**
     * Shows a short message over the screen for a few seconds.
     *
     * @param {string} text The message
     *
     * @return {void}
     */
    function toast(text) {
        var old  = document.getElementById('toast');
        var node = el('div', 'toast', text);

        if (old) {
            old.parentNode.removeChild(old);
        }

        node.id = 'toast';
        document.body.appendChild(node);
        setTimeout(function () {
            if (node.parentNode) {
                node.parentNode.removeChild(node);
            }
        }, 4000);
    }

    // ---- the remote ---------------------------------------------------------------------------------------------

    /**
     * Brings an element into view, scrolling the page no more than needed.
     *
     * @param {HTMLElement} node The element
     *
     * @return {void}
     */
    function reveal(node) {
        var r      = node.getBoundingClientRect();
        var margin = 120;

        if (r.bottom > window.innerHeight - margin / 2) {
            window.scrollBy(0, r.bottom - window.innerHeight + margin);
        } else if (r.top < margin) {
            window.scrollBy(0, r.top - margin);
        }
    }

    /**
     * Focuses an element and brings it into view.
     *
     * @param {HTMLElement} node The element
     *
     * @return {void}
     */
    function focusOn(node) {
        node.focus();
        reveal(node);
    }

    /**
     * Moves the focus to the nearest button (or field) in the arrow's direction, within an area.
     *
     * @param {number}      keyCode The arrow's key code
     * @param {HTMLElement} area    Where to look
     *
     * @return {boolean} Whether the focus moved
     */
    function moveFocus(keyCode, area) {
        var items    = area.querySelectorAll('button, input');
        var current  = document.activeElement;
        var best     = null;
        var bestCost = Infinity;

        if (!current || !area.contains(current) || current === document.body) {
            if (items.length) {
                focusOn(items[0]);
            }

            return !!items.length;
        }

        var from = current.getBoundingClientRect();
        var fx   = from.left + from.width / 2;
        var fy   = from.top + from.height / 2;

        for (var i = 0; i < items.length; i++) {
            var r = items[i].getBoundingClientRect();

            if (items[i] === current || !r.width) {
                continue;
            }

            var dx    = r.left + r.width / 2 - fx;
            var dy    = r.top + r.height / 2 - fy;
            var ahead = keyCode === KEY.left ? -dx : keyCode === KEY.right ? dx : keyCode === KEY.up ? -dy : dy;
            var aside = Math.abs(dy) * 3;

            // Up and down, what's above or below any part of it is straight ahead, if not as much as what's centred: a
            // button at the start of a line of its own isn't passed over.
            if (keyCode === KEY.up || keyCode === KEY.down) {
                aside = Math.max(0, r.left - from.right, from.left - r.right) * 3 + Math.abs(dx) / 2;
            }

            if (ahead <= 1) {
                continue;
            }

            // Straight ahead beats nearer but off to the side.
            var cost = ahead + aside;

            if (cost < bestCost) {
                best     = items[i];
                bestCost = cost;
            }
        }

        if (best) {
            focusOn(best);
        }

        return !!best;
    }

    document.addEventListener('keydown', function (e) {
        var code   = e.keyCode;
        var arrow  = code === KEY.left || code === KEY.right || code === KEY.up || code === KEY.down;
        var active = document.activeElement;

        if (panel) {
            if (arrow) {
                e.preventDefault();
                moveFocus(code, panel.node);
            } else if (code === KEY.back) {
                e.preventDefault();
                panel.close();
            }

            return;
        }

        if (watching && watching.onKey(e)) {
            e.preventDefault();

            return;
        }

        // In a text field, left and right move along the text.
        if (active && active.tagName === 'INPUT' && (code === KEY.left || code === KEY.right)) {
            return;
        }

        if (arrow) {
            e.preventDefault();
            moveFocus(code, root);
        } else if (code === KEY.back && waitingFor) {
            e.preventDefault();
            cancelWaiting();
        }
    });

    // ---- screens ------------------------------------------------------------------------------------------------

    /**
     * Puts a screen in place of the last, stopping whatever the last one was waiting on.
     *
     * @param {HTMLElement} node  The screen
     * @param {HTMLElement} [focus] What to focus (else its first button)
     *
     * @return {void}
     */
    function place(node, focus) {
        clearTimeout(timer);
        timer = null;
        root.innerHTML = '';
        root.appendChild(node);

        var first = focus || node.querySelector('button, input');

        window.scrollTo(0, 0);

        if (first) {
            first.focus();
        }
    }

    /**
     * Shows a simple screen: a heading and what goes under it.
     *
     * @param {string}        title The heading
     * @param {HTMLElement[]} parts What goes under it
     *
     * @return {HTMLElement} The screen
     */
    function show(title, parts) {
        var node = el('div', 'page');

        node.appendChild(el('div', 'logo masthead', 'μTube'));
        node.appendChild(el('h1', '', title));

        for (var i = 0; i < parts.length; i++) {
            node.appendChild(parts[i]);
        }

        place(node);

        return node;
    }

    /**
     * Keeps the screen on show, so stepping back to it finds it as it was.
     *
     * @return {void}
     */
    function keepScreen() {
        var hash = location.hash;
        var node = root.firstChild;

        if (!node || !node.getAttribute || !node.getAttribute('data-keep')) {
            return;
        }

        if (!kept[hash]) {
            keptOrder.push(hash);
        }

        kept[hash] = { node: node, focus: document.activeElement, scroll: window.pageYOffset };

        while (keptOrder.length > KEEP_SCREENS) {
            delete kept[keptOrder.shift()];
        }
    }

    /**
     * Forgets a kept screen, so that opening it loads it afresh: the top bar's lists change while the TV is on (Back
     * still finds them as they were).
     *
     * @param {string} hash The screen's hash
     *
     * @return {void}
     */
    function forgetScreen(hash) {
        delete kept[hash];
        keptOrder = keptOrder.filter(function (h) {
            return h !== hash;
        });
    }

    /**
     * Shows a kept screen again, as it was left.
     *
     * @param {string} hash The screen's hash
     *
     * @return {boolean} Whether there was one
     */
    function restoreScreen(hash) {
        var k = kept[hash];

        if (!k) {
            return false;
        }

        root.innerHTML = '';
        root.appendChild(k.node);
        window.scrollTo(0, k.scroll);

        if (k.focus && k.node.contains(k.focus)) {
            k.focus.focus();
        }

        return true;
    }

    /**
     * Where the screens go: the hash's parts.
     *
     * @return {string[]}
     */
    function route() {
        var parts = location.hash.replace(/^#\/?/, '').split('/');

        for (var i = 0; i < parts.length; i++) {
            parts[i] = decodeURIComponent(parts[i]);
        }

        return parts;
    }

    /**
     * Opens a screen, adding it to the history (so Back returns).
     *
     * @param {string}  hash      The screen's hash, without the #
     * @param {boolean} [replace] Replace the current screen in the history instead
     *
     * @return {void}
     */
    function go(hash, replace) {
        keepScreen();

        if (replace) {
            location.replace('#' + hash);
        } else {
            location.hash = hash;
        }
    }

    /**
     * Shows the screen the hash names.
     *
     * @return {void}
     */
    function render() {
        var r = route();

        if (panel) {
            panel.close();
        }

        stopWatching();
        document.body.className = r[0] === 'watch' ? 'watching' : '';
        document.title          = 'μTube';

        if (r[0] !== 'watch' && restoreScreen(location.hash)) {
            return;
        }

        if (r[0] === 'watch' && r[1]) {
            watch(r[1]);
        } else if (r[0] === 'search') {
            searchScreen(r[1] || '');
        } else if (r[0] === 'channel' && r[1]) {
            channelScreen(r[1], r[2] || 'videos');
        } else if (r[0] === 'playlist' && r[1]) {
            playlistScreen(r[1], false);
        } else if (r[0] === 'saved' && r[1]) {
            playlistScreen(r[1], true);
        } else if (r[0] === 'history') {
            listScreen('history', t('nav.history'), '/history', t('history.empty'));
        } else if (setting('show.subscriptions') && me.kind === 'user') {
            feedScreen();
        } else {
            searchScreen('');
        }
    }

    window.addEventListener('hashchange', function () {
        if (me) {
            render();
        }
    });

    // ---- the top bar and lists ----------------------------------------------------------------------------------

    /**
     * The bar along the top: μTube's name, where to go, the search box, and who's watching.
     *
     * @param {string} current Which entry is the screen's own
     * @param {string} [query] What the search box holds
     *
     * @return {HTMLElement}
     */
    function topBar(current, query) {
        var bar = el('nav', 'topbar');
        var entry = function (id, label, hash) {
            bar.appendChild(button('tab' + (id === current ? ' on' : ''), label, function () {
                if (id !== current) {
                    forgetScreen('#' + hash);
                    go(hash);
                }
            }));
        };

        bar.appendChild(el('span', 'logo', 'μTube'));

        if (me.kind === 'user' && setting('show.subscriptions')) {
            entry('home', t('nav.subscriptions'), '/');
        }

        if (me.kind === 'user' && setting('show.library') && setting('show.watchLater') !== false) {
            entry('watch-later', t('nav.watchLater'), '/saved/watch-later');
        }

        if (me.kind === 'user' && setting('privacy.history')) {
            entry('history', t('nav.history'), '/history');
        }

        bar.appendChild(searchBox(query || ''));

        var who = me.kind === 'user' ? me.user.displayName || me.user.username : t('tv.guest');
        var acc = button('tab account', '', function () {
            accountPanel(acc);
        });

        acc.appendChild(el('span', 'avatar small', initial(who)));
        acc.appendChild(document.createTextNode(who));
        bar.appendChild(acc);

        return bar;
    }

    /**
     * The search box: a field (OK opens the TV's keyboard) and a button.
     *
     * @param {string} query What it holds
     *
     * @return {HTMLElement}
     */
    function searchBox(query) {
        var form  = el('form', 'search');
        var input = el('input', 'search-input');
        var goBtn = button('button search-go', '', function () {
            submit();
        });
        var submit = function () {
            var q = input.value.replace(/^\s+|\s+$/g, '');

            if (q && q !== query) {
                input.blur();
                go('/search/' + encodeURIComponent(q));
            }
        };

        input.type        = 'text';
        input.value       = query;
        input.placeholder = t('search.placeholder');
        input.setAttribute('autocomplete', 'off');
        input.addEventListener('mouseover', function () {
            input.focus();
        });
        goBtn.appendChild(icon('search'));
        form.appendChild(input);
        form.appendChild(goBtn);
        form.addEventListener('submit', function (e) {
            e.preventDefault();
            submit();
        });

        return form;
    }

    /**
     * Who's watching, with a way to switch: a panel over the screen, so a stray press doesn't sign the TV out.
     *
     * @param {HTMLElement} from The button that opened it, to return to
     *
     * @return {void}
     */
    function accountPanel(from) {
        var shade = el('div', 'panel-shade');
        var box   = el('div', 'panel');
        var close = function () {
            panel = null;
            shade.parentNode.removeChild(shade);
            from.focus();
        };
        var title = me.kind === 'user' ? t('tv.signedInAs', { name: me.user.displayName || me.user.username }) :
            t('tv.asGuest');

        box.appendChild(el('h2', '', title));
        box.appendChild(button('button', t('tv.switchAccount'), function () {
            close();
            switchAccount();
        }));
        box.appendChild(button('button', t('tv.cancel'), close));
        shade.appendChild(box);
        shade.addEventListener('click', function (e) {
            if (e.target === shade) {
                close();
            }
        });
        document.body.appendChild(shade);
        panel = { node: box, close: close };
        box.querySelector('button').focus();
    }

    /**
     * A screen with the top bar, kept for stepping back to.
     *
     * @param {string} current Which top bar entry is its own
     * @param {string} [title] Its heading
     * @param {string} [query] What the search box holds
     *
     * @return {HTMLElement}
     */
    function page(current, title, query) {
        var node = el('div', 'page');

        node.setAttribute('data-keep', '1');
        node.appendChild(topBar(current, query));

        if (title) {
            node.appendChild(el('h1', '', title));
        }

        return node;
    }

    /**
     * One item of a list, as a card: a video, channel or playlist.
     *
     * @param {Object}   item     The item
     * @param {Function} [onOpen] What opening it does (else: open it)
     *
     * @return {HTMLElement}
     */
    function card(item, onOpen) {
        var node  = button('card card-' + item.type, '', onOpen || function () {
            open(item);
        });
        var thumb = el('span', 'thumb');
        var image = item.type === 'channel' ? item.avatar : item.thumbnail;

        if (image) {
            var img = document.createElement('img');

            img.src = image;
            img.alt = '';
            thumb.appendChild(img);
        }

        if (item.live) {
            thumb.appendChild(el('span', 'badge live', t('card.live')));
        } else if (item.duration) {
            thumb.appendChild(el('span', 'badge', clock(item.duration)));
        } else if (item.type === 'playlist') {
            thumb.appendChild(el('span', 'badge', t('card.playlist')));
        }

        if (item.progress || item.finished) {
            var bar = el('span', 'progress');

            bar.style.width = item.finished ? '100%' : Math.round(Math.min(1, item.progress) * 100) + '%';
            thumb.appendChild(bar);

            // Finished before and watched again since: how far this time, over the full bar.
            if (item.again) {
                var again = el('span', 'progress again');

                again.style.width = Math.max(3, Math.round(item.progress * 100)) + '%';
                thumb.appendChild(again);
            }
        }

        node.appendChild(thumb);
        node.appendChild(el('span', 'title', item.type === 'channel' ? item.name : item.title));

        var meta = [];

        if (item.channel && item.channel.name) {
            meta.push(item.channel.name);
        }

        // The feed words these in English (see docs/api.md): shown in English only.
        if (item.views && (!item.publishedAt || messages._lang === 'en')) {
            // Most say "views" already; some are just a number and a unit ("2,3 Tr"), as in the web app's lists.
            meta.push(/^[\d.,]+[\s\u00a0]?[^\s\d]{0,3}$/.test(item.views) ? t('card.views', { views: item.views }) :
                item.views);
        }

        if (item.published && (!item.publishedAt || messages._lang === 'en')) {
            meta.push(item.published);
        }

        if (item.subscribers) {
            meta.push(item.subscribers);
        }

        if (meta.length) {
            node.appendChild(el('span', 'meta', meta.join(' · ')));
        }

        return node;
    }

    /**
     * Opens an item: a video plays; a channel or playlist shows.
     *
     * @param {Object} item The item
     *
     * @return {void}
     */
    function open(item) {
        if (item.type === 'channel') {
            go('/channel/' + encodeURIComponent(item.id));
        } else if (item.type === 'playlist') {
            go('/playlist/' + encodeURIComponent(item.id));
        } else {
            queue = null;
            go('/watch/' + encodeURIComponent(item.id));
        }
    }

    /**
     * A grid of items filled from the API, page by page: the next page comes when the focus reaches the end.
     *
     * @param {string}   path      The list's API path
     * @param {string}   empty     What to say when there's nothing
     * @param {Object}   [options] {inQueue: play its videos one after another; onItems(items): told of each page;
     *                             focusFirst: focus the first item once it's there}
     *
     * @return {HTMLElement}
     */
    function grid(path, empty, options) {
        var node    = el('div', 'grid');
        var all     = [];
        var loading = null;
        var more    = null;

        options = options || {};

        var load = function (next) {
            var status = el('p', 'muted', t('common.loading'));

            node.appendChild(status);
            loading = api('GET', path + (next ? (path.indexOf('?') < 0 ? '?' : '&') + 'next=' +
                encodeURIComponent(next) : ''), null, function (err, data) {
                loading = null;
                node.removeChild(status);

                if (err) {
                    if (err.status === 401) {
                        start();

                        return;
                    }

                    node.appendChild(el('p', 'error', err.message));
                    node.appendChild(button('button', t('common.tryAgain'), function () {
                        node.removeChild(this.previousSibling);
                        node.removeChild(this);
                        load(next);
                    }));

                    return;
                }

                var items   = data.items || [];
                var hadNone = !all.length;
                var first   = null;

                for (var i = 0; i < items.length; i++) {
                    var item  = items[i];
                    var index = all.length;
                    var c     = card(item, options.inQueue && item.type === 'video' ? playFrom(all, index) : null);

                    all.push(item);
                    node.appendChild(c);
                    first = first || c;
                }

                if (options.onItems) {
                    options.onItems(items);
                }

                if (!all.length && !data.next) {
                    node.appendChild(el('p', 'muted', empty));
                }

                if (data.next) {
                    more = button('button more', t('common.showMore'), function () {
                        node.removeChild(more);
                        more = null;
                        load(data.next);
                    });
                    // Reaching it with the arrows is enough.
                    more.addEventListener('focus', function () {
                        if (more && !loading) {
                            var gone = more;

                            more = null;
                            node.removeChild(gone);
                            load(data.next);
                        }
                    });
                    node.appendChild(more);
                }

                // A further page carries on from where Show more was; the first starts on the top bar, unless the
                // screen asks for its first item (a channel).
                var idle = document.activeElement === document.body || isTopBarFocused();

                if (first && (!hadNone || options.focusFirst && idle)) {
                    focusOn(first);
                }
            });
        };

        load(null);

        return node;
    }

    /**
     * Whether the focus is on the top bar.
     *
     * @return {boolean}
     */
    function isTopBarFocused() {
        for (var n = document.activeElement; n; n = n.parentNode) {
            if (n.className === 'topbar') {
                return true;
            }
        }

        return false;
    }

    /**
     * What opening a video of a list does when its videos play one after another.
     *
     * @param {Object[]} items The list's items, as loaded so far
     * @param {number}   index The video's place in it
     *
     * @return {Function}
     */
    function playFrom(items, index) {
        return function () {
            var ids = [];
            var at  = 0;

            for (var i = 0; i < items.length; i++) {
                if (items[i].type === 'video') {
                    if (i === index) {
                        at = ids.length;
                    }

                    ids.push(items[i].id);
                }
            }

            queue = { ids: ids, index: at };
            go('/watch/' + encodeURIComponent(ids[at]));
        };
    }

    /**
     * A screen of one list under the top bar: the feed, or the history.
     *
     * @param {string} current Its top bar entry
     * @param {string} title   Its heading
     * @param {string} path    The list's API path
     * @param {string} empty   What to say when there's nothing
     *
     * @return {void}
     */
    function listScreen(current, title, path, empty) {
        var node = page(current, title);

        node.appendChild(grid(path, empty));
        place(node, node.querySelector('.tab.on'));
    }

    /**
     * The subscriptions: Play today, if anything came out, and the newest videos.
     *
     * @return {void}
     */
    function feedScreen() {
        var node = page('home', t('nav.subscriptions'));
        var list = grid('/feed', t('feed.empty'));

        node.appendChild(list);
        place(node, node.querySelector('.tab.on'));

        api('GET', todayPath(), null, function (err, day) {
            if (!err && day && day.playFrom) {
                node.insertBefore(button('button play-all', t('feed.playToday'), playToday), list);
            }
        });
    }

    /**
     * The API path of today's videos, by the TV's own clock. Old browsers may not name their time zone, but its
     * distance from UTC does for today.
     *
     * @return {string}
     */
    function todayPath() {
        var two  = function (n) {
            return (n < 10 ? '0' : '') + n;
        };
        var now  = new Date();
        var east = -now.getTimezoneOffset();
        var away = Math.abs(east);
        var zone = (east < 0 ? '-' : '+') + two(Math.floor(away / 60)) + ':' + two(away % 60);

        return '/feed/days/' + now.getFullYear() + '-' + two(now.getMonth() + 1) + '-' + two(now.getDate()) +
            '?tz=' + encodeURIComponent(zone);
    }

    /**
     * Plays today's videos one after another, from the first not watched yet: as they are now, not when the screen was
     * drawn.
     *
     * @return {void}
     */
    function playToday() {
        var path  = todayPath();
        var items = [];
        var from  = null;
        var load  = function (next) {
            api('GET', path + (next ? '&next=' + encodeURIComponent(next) : ''), null, function (err, day) {
                if (err || !day) {
                    return;
                }

                items = items.concat(day.items);
                from  = from || day.playFrom;

                if (day.next) {
                    load(day.next);

                    return;
                }

                for (var i = 0; i < items.length; i++) {
                    if (items[i].id === from) {
                        playFrom(items, i)();

                        return;
                    }
                }
            });
        };

        load(null);
    }

    /**
     * Search: what was found, under the search box (which starts with the focus when nothing was searched yet).
     *
     * @param {string} query What was searched for ('' for nothing yet)
     *
     * @return {void}
     */
    function searchScreen(query) {
        var node = page('search', null, query);

        if (query) {
            node.appendChild(grid('/search?q=' + encodeURIComponent(query), t('search.noResults'), {
                focusFirst: true,
            }));
        }

        place(node, node.querySelector('.search-input'));
    }

    /**
     * A channel: its name, its tabs, and the chosen tab's list.
     *
     * @param {string} id  The channel
     * @param {string} tab Which tab
     *
     * @return {void}
     */
    function channelScreen(id, tab) {
        var node   = page('');
        var header = el('div', 'channel-head');
        var path   = '/channels/' + encodeURIComponent(id);

        node.appendChild(header);
        node.appendChild(grid(path + '/' + tab, t('channel.nothing'), { focusFirst: true }));
        place(node);

        api('GET', path, null, function (err, ch) {
            if (err || !ch) {
                return;
            }

            if (ch.avatar) {
                var img = document.createElement('img');

                img.src       = ch.avatar;
                img.alt       = '';
                img.className = 'avatar';
                header.appendChild(img);
            }

            header.appendChild(el('h1', '', ch.name));

            var tabs = el('div', 'tabs');

            for (var i = 0; i < ch.tabs.length; i++) {
                (function (name) {
                    tabs.appendChild(button('tab' + (name === tab ? ' on' : ''), t('channel.tab.' + name), function () {
                        if (name !== tab) {
                            go('/channel/' + encodeURIComponent(id) + '/' + name, true);
                        }
                    }));
                })(ch.tabs[i]);
            }

            if (ch.tabs.length > 1) {
                header.appendChild(tabs);
            }
        });
    }

    /**
     * A playlist (YouTube's, or one of the account's own): Play all, and its videos.
     *
     * @param {string}  id    The playlist
     * @param {boolean} saved Whether it's the account's own ('watch-later', or a number)
     *
     * @return {void}
     */
    function playlistScreen(id, saved) {
        var node  = page(saved && id === 'watch-later' ? 'watch-later' : '');
        var title = el('h1', '', '');
        var items = [];
        var all   = button('button play-all', t('playlist.playAll'), function () {
            if (items.length) {
                playFrom(items, 0)();
            }
        });
        var path = saved ? '/me/playlists/' + encodeURIComponent(id) : '/playlists/' + encodeURIComponent(id);
        var list  = grid(path, saved && id === 'watch-later' ? t('library.emptyWatchLater') : t('common.nothingHere'), {
            inQueue: true,
            onItems: function (page) {
                for (var i = 0; i < page.length; i++) {
                    items.push(page[i]);
                }
            },
        });

        node.appendChild(title);
        node.appendChild(all);
        node.appendChild(list);
        place(node, all);

        api('GET', path, null, function (err, p) {
            if (!err && p) {
                title.appendChild(document.createTextNode(saved && id === 'watch-later' ? t('nav.watchLater') :
                    p.title || p.name || ''));
            }
        });
    }

    // ---- watching -----------------------------------------------------------------------------------------------

    /**
     * Stops the open video, saying where it got to.
     *
     * @return {void}
     */
    function stopWatching() {
        if (!watching) {
            return;
        }

        var w = watching;

        watching = null;
        w.stop();
    }

    /**
     * Plays a video: full screen, with controls that come up with the remote's keys or the pointer.
     *
     * @param {string} id The video
     *
     * @return {void}
     */
    function watch(id) {
        var node     = el('div', 'watch');
        var video    = document.createElement('video');
        var shade    = el('div', 'controls');
        var titleBox = el('div', 'video-title', t('common.loading'));
        var channel  = el('div', 'video-channel', '');
        var seekbar  = button('seekbar', '', function () {
            togglePlay();
        });
        var fill  = el('span', 'seek-fill');
        var times = el('div', 'times', '');
        var row   = el('div', 'buttons');
        var playBtn  = button('button round', '', function () {
            togglePlay();
        });
        var details   = null;
        var player    = null;
        var hideAt    = null;
        var reported  = 0;
        var liveSent  = false;
        var finished  = false;
        var pastEnd   = 0;
        var lastTime  = 0;
        var nextTimer = null;
        var muted     = false;
        var track     = null;
        var ccBtn     = null;

        var state = {
            stop: function () {
                clearTimeout(hideAt);
                clearInterval(nextTimer);
                clearInterval(reportTimer);
                report(true);

                if (player) {
                    player.destroy();
                } else {
                    video.pause();
                    video.removeAttribute('src');
                }
            },
            onKey: onKey,
        };

        watching = state;

        seekbar.appendChild(fill);
        shade.appendChild(titleBox);
        shade.appendChild(channel);
        shade.appendChild(seekbar);
        shade.appendChild(times);
        shade.appendChild(row);
        node.appendChild(video);
        node.appendChild(shade);
        place(node, playBtn);

        playBtn.appendChild(icon('play'));
        row.appendChild(button('button', '−' + t('watch.seconds', { n: JUMP }), function () {
            jump(-JUMP);
        }));
        row.appendChild(playBtn);
        row.appendChild(button('button', '+' + t('watch.seconds', { n: JUMP }), function () {
            jump(JUMP);
        }));

        var reportTimer = setInterval(function () {
            report(false);
        }, REPORT_MS);

        video.addEventListener('click', function () {
            togglePlay();
        });
        node.addEventListener('mousemove', function () {
            showControls();
        });
        video.addEventListener('play', updateButtons);
        // Played or stepped back after the end: the next video no longer follows.
        video.addEventListener('play', stayHere);
        video.addEventListener('seeking', stayHere);
        video.addEventListener('pause', function () {
            updateButtons();
            showControls();
            report(false);
        });
        video.addEventListener('timeupdate', onTime);
        video.addEventListener('ended', onEnded);
        video.addEventListener('error', function () {
            if (!player) {
                failed(video.error ? 'media error ' + video.error.code : '');
            }
        });

        showControls();

        api('GET', '/videos/' + encodeURIComponent(id), null, function (err, v) {
            if (watching !== state) {
                return;
            }

            if (err) {
                if (err.status === 401) {
                    start();

                    return;
                }

                titleBox.innerHTML = '';
                titleBox.appendChild(document.createTextNode(err.message || t('watch.cannotPlay')));

                return;
            }

            details = v;
            onTime();
            titleBox.innerHTML = '';
            titleBox.appendChild(document.createTextNode(v.title));
            document.title = v.title + ' - μTube';

            if (v.channel && v.channel.name) {
                channel.appendChild(document.createTextNode(v.channel.name));
                row.appendChild(button('button', t('watch.channel'), function () {
                    go('/channel/' + encodeURIComponent(v.channel.id));
                }));
            }

            if (nextId()) {
                var nb = button('button round', '', function () {
                    playNext();
                });

                nb.appendChild(icon('next'));
                row.appendChild(nb);
            }

            if (!v.playable || v.upcoming) {
                titleBox.appendChild(el('div', 'error', v.reasonCode && messages['error.' + v.reasonCode] ?
                    t('error.' + v.reasonCode) : v.reason || t('watch.cannotPlay')));

                return;
            }

            begin(v);
        });

        /**
         * Starts playback, at the point last left when resuming is on.
         *
         * @param {Object} v The video's details
         *
         * @return {void}
         */
        function begin(v) {
            var speed = Number(setting('playback.speed')) || 1;
            var start = function (at) {
                video.addEventListener('loadedmetadata', function once() {
                    video.removeEventListener('loadedmetadata', once);
                    video.playbackRate = speed;

                    if (at) {
                        video.currentTime = at;
                        toast(t('watch.resumed', { time: clock(at) }));
                    }
                });
                video.addEventListener('canplay', function once() {
                    video.removeEventListener('canplay', once);
                    tryPlay();
                });

                if (v.live) {
                    video.src = '/api/v0/live/' + encodeURIComponent(id) + '/master.m3u8';
                } else {
                    var quality = Number(setting('playback.quality')) || 1080;

                    player = new window.UtubePlayer(video, {
                        videoId:   id,
                        maxHeight: Math.min(quality, 1080),
                        audioOnly: !!setting('playback.audioOnly'),
                        onError:    function (e) {
                            failed(e && e.code && messages['error.' + e.code] ? t('error.' + e.code) : e && e.message);
                        },
                        onCaptions: captions,
                    });
                }
            };

            if (me.kind === 'user' && setting('privacy.resume') && !v.live) {
                api('GET', '/history/' + encodeURIComponent(id), null, function (err, h) {
                    if (watching === state) {
                        start(!err && h && h.position ? h.position : 0);
                    }
                });
            } else {
                start(0);
            }
        }

        /**
         * Says playback failed.
         *
         * @param {string} [why] What went wrong
         *
         * @return {void}
         */
        function failed(why) {
            titleBox.appendChild(el('div', 'error', t('watch.playbackFailed', { error: why || '' })));
            updateButtons();
            showControls();
        }

        /**
         * Adds the captions the viewer reads best, shown when they have captions on.
         *
         * @param {Array<{lang: string, label: string, auto: boolean, url: string}>} tracks What the video has
         *
         * @return {void}
         */
        function captions(tracks) {
            var lang = (messages._lang || 'en').split('-')[0];
            var best = null;
            var rank = function (tr) {
                return (tr.lang.split('-')[0] === lang ? 2 : 0) + (tr.auto ? 0 : 1);
            };

            for (var i = 0; i < tracks.length; i++) {
                if (!best || rank(tracks[i]) > rank(best)) {
                    best = tracks[i];
                }
            }

            if (!best) {
                return;
            }

            var el2 = document.createElement('track');

            el2.kind    = 'subtitles';
            el2.src     = best.url;
            el2.srclang = best.lang;
            el2.label   = best.label;
            video.appendChild(el2);
            track = el2.track || null;
            setCaptions(!!setting('playback.captions'));

            ccBtn = button('button', '', function () {
                setCaptions(!(track && track.mode === 'showing'));
            });
            row.appendChild(ccBtn);
            updateButtons();
        }

        /**
         * Shows or hides the captions.
         *
         * @param {boolean} on Show them
         *
         * @return {void}
         */
        function setCaptions(on) {
            var tr = track || (video.textTracks && video.textTracks[0]);

            if (tr) {
                track    = tr;
                tr.mode  = on ? 'showing' : 'hidden';
            }

            updateButtons();
        }

        /**
         * Brings the controls up, hiding them again after a while if playing.
         *
         * @return {void}
         */
        function showControls() {
            node.className = 'watch show';
            clearTimeout(hideAt);
            hideAt = setTimeout(function () {
                if (!video.paused) {
                    node.className = 'watch';
                }
            }, CONTROLS_MS);
        }

        /**
         * Whether the controls are up.
         *
         * @return {boolean}
         */
        function controlsShown() {
            return node.className.indexOf('show') >= 0;
        }

        /**
         * Plays, showing the controls paused if the browser won't (newer browsers wait for a key press first).
         *
         * @return {void}
         */
        function tryPlay() {
            var p = video.play();

            if (p && p.then) {
                p.then(null, function () {
                    updateButtons();
                    showControls();
                });
            }
        }

        /**
         * Plays or pauses.
         *
         * @return {void}
         */
        function togglePlay() {
            if (video.paused) {
                tryPlay();
            } else {
                video.pause();
            }

            showControls();
        }

        /**
         * Jumps forward or back.
         *
         * @param {number} by Seconds (back when negative)
         *
         * @return {void}
         */
        function jump(by) {
            var end = video.duration || (details && details.duration) || 0;

            video.currentTime = Math.max(0, Math.min(end ? end - 1 : Infinity, video.currentTime + by));
            showControls();
            onTime();
        }

        /**
         * Keeps the buttons' faces in step with playback.
         *
         * @return {void}
         */
        function updateButtons() {
            playBtn.innerHTML = '';
            playBtn.appendChild(icon(video.paused ? 'play' : 'pause'));

            if (ccBtn) {
                ccBtn.innerHTML = '';
                ccBtn.appendChild(document.createTextNode(track && track.mode === 'showing' ?
                    t('watch.captionsOn') : t('watch.captionsOff')));
            }
        }

        /**
         * Follows playback: the bar and times, SponsorBlock's skips and mutes, and live watching's one report.
         *
         * @return {void}
         */
        function onTime() {
            var now = video.currentTime;
            var end = video.duration && isFinite(video.duration) ? video.duration : details && details.duration;

            fill.style.width = end ? Math.min(100, (now / end) * 100) + '%' : '0';
            times.innerHTML  = '';
            times.appendChild(document.createTextNode(clock(now) + (end ? ' / ' + clock(end) : '')));

            // Finished after a few seconds' play past the point the server gave, so passing it while seeking doesn't
            // count.
            var step = now - lastTime;

            lastTime = now;

            if (details && details.finishAt !== undefined && now >= details.finishAt && step > 0 && step < 5 &&
                !video.paused) {
                pastEnd += step;

                if (pastEnd >= 3) {
                    finish();
                }
            }

            var segs = (details && details.segments) || [];
            var mute = false;

            for (var i = 0; i < segs.length; i++) {
                var s = segs[i];

                if (s.start === undefined || s.end === undefined || now < s.start || now >= s.end - 0.3) {
                    continue;
                }

                if (s.action === 'skip') {
                    video.currentTime = s.end;
                    toast(t('watch.skipped', {
                        category: t('setting.sponsorblock.' + s.category),
                        from:     clock(s.start),
                        to:       clock(s.end),
                    }));

                    return;
                }

                if (s.action === 'mute') {
                    mute = true;
                }
            }

            if (mute !== muted) {
                muted       = mute;
                video.muted = mute;
            }

            if (details && details.live && !liveSent && now > 30) {
                liveSent = true;
                record({ live: true });
            }
        }

        /**
         * Says where watching got to, for history and resuming (the server ignores it unless they're on).
         *
         * @param {boolean} left Whether the viewer is leaving the video
         *
         * @return {void}
         */
        function report(left) {
            if (!details || details.live || me.kind !== 'user' || !video.currentTime) {
                return;
            }

            // Leaving a finished video always says so: it may go from Watch later.
            if (Math.abs(video.currentTime - reported) < 1 && !(left && finished)) {
                return;
            }

            send(left);
        }

        /**
         * Sends where watching got to, and whether the video counts as finished.
         *
         * @param {boolean} left Whether the viewer is leaving the video
         *
         * @return {void}
         */
        function send(left) {
            reported = video.currentTime;
            record({
                position: video.currentTime,
                duration: video.duration || details.duration,
                finished: finished,
                finishAt: details.finishAt,
                left:     left,
            });
        }

        /**
         * Marks the video finished, once, and says so.
         *
         * @return {void}
         */
        function finish() {
            if (finished || !details || details.live) {
                return;
            }

            finished = true;
            send(false);
        }

        /**
         * Sends a history report.
         *
         * @param {Object} fields What to report
         *
         * @return {void}
         */
        function record(fields) {
            if (me.kind !== 'user') {
                return;
            }

            fields.title       = details.title;
            fields.channelId   = details.channel && details.channel.id;
            fields.channelName = details.channel && details.channel.name;
            api('POST', '/history/' + encodeURIComponent(id), fields, function () {});
        }

        /**
         * The video to play next: the queue's next, or with "always", the first related video.
         *
         * @return {string|null}
         */
        function nextId() {
            var mode = setting('playback.next') || 'playlists';

            if (mode === 'never') {
                return null;
            }

            if (queue && queue.ids[queue.index] === id && queue.index + 1 < queue.ids.length) {
                return queue.ids[queue.index + 1];
            }

            if (mode === 'always' && details && details.related) {
                for (var i = 0; i < details.related.length; i++) {
                    if (details.related[i].type === 'video' && !details.related[i].live) {
                        return details.related[i].id;
                    }
                }
            }

            return null;
        }

        /**
         * Plays the next video, in place of this one (Back still returns to the list).
         *
         * @return {void}
         */
        function playNext() {
            var next = nextId();

            if (!next) {
                return;
            }

            if (queue && queue.ids[queue.index + 1] === next) {
                queue.index++;
            } else {
                queue = null;
            }

            go('/watch/' + encodeURIComponent(next), true);
        }

        /**
         * Stops counting down to the next video.
         *
         * @return {void}
         */
        function stayHere() {
            clearInterval(nextTimer);
        }

        /**
         * At the end: counts down to the next video, if there is one.
         *
         * @return {void}
         */
        function onEnded() {
            finish();
            report(false);

            if (!nextId()) {
                showControls();

                return;
            }

            var left = UP_NEXT;

            clearInterval(nextTimer);
            toast(t('watch.upNextIn', { n: left }));
            nextTimer = setInterval(function () {
                left--;

                if (left <= 0) {
                    clearInterval(nextTimer);
                    playNext();
                } else {
                    toast(t('watch.upNextIn', { n: left }));
                }
            }, 1000);
        }

        /**
         * The remote, while a video is open. With the controls down, OK plays or pauses and left and right jump;
         * with them up, the arrows move between the buttons (left and right jump on the bar).
         *
         * @param {KeyboardEvent} e The key press
         *
         * @return {boolean} Whether it was handled
         */
        function onKey(e) {
            var code = e.keyCode;

            if (code === KEY.play || code === KEY.pause || code === KEY.playPause) {
                if (code === KEY.play && video.paused || code === KEY.pause && !video.paused ||
                    code === KEY.playPause) {
                    togglePlay();
                }

                return true;
            }

            if (code === KEY.rewind || code === KEY.forward) {
                jump(code === KEY.rewind ? -JUMP : JUMP);

                return true;
            }

            if (code === KEY.stop) {
                history.back();

                return true;
            }

            var arrow = code === KEY.left || code === KEY.right || code === KEY.up || code === KEY.down;

            if (!controlsShown()) {
                if (code === KEY.enter) {
                    togglePlay();

                    return true;
                }

                if (code === KEY.left || code === KEY.right) {
                    jump(code === KEY.left ? -JUMP : JUMP);
                    seekbar.focus();

                    return true;
                }

                if (arrow) {
                    showControls();
                    playBtn.focus();

                    return true;
                }

                return false;
            }

            showControls();

            if (document.activeElement === seekbar && (code === KEY.left || code === KEY.right)) {
                jump(code === KEY.left ? -JUMP : JUMP);

                return true;
            }

            if (arrow) {
                moveFocus(code, shade);

                return true;
            }

            return false;
        }
    }

    // ---- signing in ---------------------------------------------------------------------------------------------

    /**
     * Starts: signed in already, a guest by choice, or someone to choose.
     *
     * @return {void}
     */
    function start() {
        stopWatching();
        me = null;
        api('GET', '/me', null, function (err, data) {
            var guestChosen = !!localStorage.getItem(GUEST_KEY);

            if (!err && data && (data.kind === 'user' || data.kind === 'guest' && guestChosen)) {
                loadLanguage(data.locale, function () {
                    me = data;
                    document.body.className = '';
                    render();
                });

                return;
            }

            chooseAccount();
        });
    }

    /**
     * What the TV calls itself in a request (the person allowing it can change it).
     *
     * @return {string}
     */
    function tvName() {
        var ua = navigator.userAgent;

        if (/Web0S|webOS|NetCast/i.test(ua)) {
            return 'LG TV (webOS)';
        }

        if (/Tizen/i.test(ua)) {
            return 'Samsung TV (Tizen)';
        }

        if (/Android/i.test(ua)) {
            return 'Android TV';
        }

        return 'TV';
    }

    /**
     * The first letter of a name, for its tile.
     *
     * @param {string} name The name
     *
     * @return {string}
     */
    function initial(name) {
        return name ? name.charAt(0).toUpperCase() : '?';
    }

    /**
     * The accounts to choose from, and Guest when guests may watch. Looked at again every few seconds, keeping the
     * focus on the same tile.
     *
     * @return {void}
     */
    function chooseAccount() {
        waitingFor = null;
        me         = null;
        document.body.className = '';
        api('GET', '/tv/accounts', null, function (err, data) {
            if (err) {
                loadLanguage(null, function () {
                    show(t('tv.whoIsWatching'), [
                        el('p', 'error', err.message),
                        button('button', t('tv.chooseAgain'), chooseAccount),
                    ]);
                });

                return;
            }

            loadLanguage(data.locale, function () {
                showAccounts(data);
            });
        });
    }

    /**
     * Shows the account tiles.
     *
     * @param {Object} data The account list: {accounts, guests}
     *
     * @return {void}
     */
    function showAccounts(data) {
        var tiles   = el('div', 'tiles');
        var focused = document.activeElement && document.activeElement.getAttribute('data-id');

        for (var i = 0; i < data.accounts.length; i++) {
            tiles.appendChild(tile(data.accounts[i].displayName, String(data.accounts[i].id), '', ask));
        }

        if (data.guests) {
            tiles.appendChild(tile(t('tv.guest'), 'guest', 'guest', watchAsGuest));
        }

        show(t('tv.whoIsWatching'), [tiles]);

        var again = focused && root.querySelector('[data-id="' + focused + '"]');

        if (again) {
            again.focus();
        }

        timer = setTimeout(function () {
            api('GET', '/tv/accounts', null, function (err, fresh) {
                if (!err && !waitingFor && !me && root.querySelector('.tiles')) {
                    showAccounts(fresh);
                }
            });
        }, ACCOUNTS_MS);
    }

    /**
     * One account's tile.
     *
     * @param {string}   name    The account's name
     * @param {string}   id      Its ID ('guest' for Guest)
     * @param {string}   extra   More classes
     * @param {Function} onPress Called with the ID and name when it's chosen
     *
     * @return {HTMLElement}
     */
    function tile(name, id, extra, onPress) {
        var node = button('tile ' + extra, '', function () {
            onPress(id, name);
        });

        node.setAttribute('data-id', id);
        node.appendChild(el('span', 'avatar', initial(name)));
        node.appendChild(el('span', 'name', name));

        return node;
    }

    /**
     * Watches as a guest: no one needs to allow it.
     *
     * @return {void}
     */
    function watchAsGuest() {
        localStorage.setItem(GUEST_KEY, '1');
        start();
    }

    /**
     * Asks to be an account, then waits for it to be allowed.
     *
     * @param {string} id   The account's ID
     * @param {string} name Its name
     *
     * @return {void}
     */
    function ask(id, name) {
        clearTimeout(timer);
        api('POST', '/tv/link', { userId: Number(id), name: tvName() }, function (err, data) {
            if (err) {
                show(t('tv.whoIsWatching'), [
                    el('p', 'error', err.message),
                    button('button', t('tv.chooseAgain'), chooseAccount),
                ]);

                return;
            }

            waitingFor = data.secret;
            show(t('tv.waiting', { name: name }), [
                el('div', 'code', data.code),
                el('p', 'muted', t('tv.waitingHow', { name: name, code: data.code })),
                button('button', t('tv.cancel'), cancelWaiting),
            ]);
            timer = setTimeout(checkAnswer, WAIT_MS);
        });
    }

    /**
     * Asks whether the TV was allowed yet.
     *
     * @return {void}
     */
    function checkAnswer() {
        var secret = waitingFor;

        api('GET', '/tv/link/' + encodeURIComponent(secret), null, function (err, data) {
            if (secret !== waitingFor) {
                return;
            }

            if (err) {
                // A dropped connection is asked about again.
                timer = setTimeout(checkAnswer, WAIT_MS);

                return;
            }

            if (data.status === 'pending') {
                timer = setTimeout(checkAnswer, WAIT_MS);

                return;
            }

            waitingFor = null;

            if (data.status === 'allowed') {
                localStorage.removeItem(GUEST_KEY);
                start();

                return;
            }

            show(t(data.status === 'denied' ? 'tv.denied' : 'tv.expired'), [
                button('button', t('tv.chooseAgain'), chooseAccount),
            ]);
        });
    }

    /**
     * Withdraws the request, back to the accounts.
     *
     * @return {void}
     */
    function cancelWaiting() {
        var secret = waitingFor;

        waitingFor = null;
        api('DELETE', '/tv/link/' + encodeURIComponent(secret), null, function () {
            chooseAccount();
        });
    }

    /**
     * Signs out (ending the TV's session, so it leaves the account's list of sessions) and lists the accounts again.
     *
     * @return {void}
     */
    function switchAccount() {
        localStorage.removeItem(GUEST_KEY);
        kept      = {};
        keptOrder = [];
        api('POST', '/auth/logout', null, function () {
            chooseAccount();
        });
    }

    /**
     * Asks again for a picture that didn't arrive (the connection was cut, say), a few times at most.
     *
     * @param {Event} e The image's error event
     *
     * @return {void}
     */
    function retryPicture(e) {
        var img   = e.target;
        var tries = img.pictureTries || 0;

        if (img.tagName !== 'IMG' || tries >= PICTURE_WAITS.length) {
            return;
        }

        img.pictureTries = tries + 1;
        setTimeout(function () {
            if (document.contains(img)) {
                img.src = img.src;
            }
        }, PICTURE_WAITS[tries] * (1 + Math.random() / 2));
    }

    // It doesn't bubble, but it can be caught on the way down.
    document.addEventListener('error', retryPicture, true);
    start();
})();
