/*
 * μTube's TV view, for TV browsers too old for the web app (webOS 3.5 is Chromium 38). Plain ES5, served as it is:
 * no fetch, Object.assign, Array.from, includes or startsWith (see /tv/check).
 *
 * Signing in needs no typing: the TV lists the accounts and asks to be one; that account or an admin allows it in the
 * web app (with the code the TV shows), and the TV then has a session cookie of its own. Guests need no one's say.
 */
(function () {
    'use strict';

    /** How often the account list is looked at again, so an account made while the TV waits shows up (ms). */
    var ACCOUNTS_MS = 5000;

    /** How often a waiting TV asks whether it was allowed (ms). */
    var WAIT_MS = 2000;

    /** Remembers that the TV chose to watch as a guest. */
    var GUEST_KEY = 'utube-tv-guest';

    /** The remote's keys (webOS). */
    var KEY = { left: 37, up: 38, right: 39, down: 40, enter: 13, back: 461 };

    var screen   = document.getElementById('screen');
    var messages = {};
    var timer    = null;

    /** What the waiting screen waits on: the request's secret, or null. */
    var waitingFor = null;

    /**
     * A message in the TV's language, with its {placeholders} filled in.
     *
     * @param {string} key      The message's key
     * @param {Object} [params] The placeholders' values
     *
     * @return {string}
     */
    function t(key, params) {
        var text = messages[key] || key;

        return text.replace(/\{(\w+)\}/g, function (all, name) {
            return params && params[name] !== undefined ? String(params[name]) : all;
        });
    }

    /**
     * Asks μTube's API.
     *
     * @param {string}   method   The HTTP method
     * @param {string}   path     The path, after /api/v1
     * @param {*}        body     What to send as JSON, or null
     * @param {Function} callback Called with (error, data): error is null, or {status, code, message}
     *
     * @return {void}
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
                message: code && messages['error.' + code] ? messages['error.' + code] : (data && data.error) || '',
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
    }

    /**
     * Loads the messages of a language (English when it can't), then carries on.
     *
     * @param {Object}   locale   The language, as the server worked it out ({lang, dir})
     * @param {Function} callback Called once they're loaded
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

        if (text !== undefined) {
            node.appendChild(document.createTextNode(text));
        }

        return node;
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
     * Shows a new screen in place of the last, stopping whatever the last one was waiting on.
     *
     * @param {string}        title The screen's heading
     * @param {HTMLElement[]} parts What goes under it
     *
     * @return {void}
     */
    function show(title, parts) {
        clearTimeout(timer);
        timer = null;
        screen.innerHTML = '';
        screen.appendChild(el('h1', '', title));

        for (var i = 0; i < parts.length; i++) {
            screen.appendChild(parts[i]);
        }

        var first = screen.querySelector('button');

        if (first) {
            first.focus();
        }
    }

    /**
     * Moves the focus to the nearest button in the arrow's direction.
     *
     * @param {number} keyCode The arrow's key code
     *
     * @return {void}
     */
    function moveFocus(keyCode) {
        var buttons  = screen.querySelectorAll('button');
        var current  = document.activeElement;
        var best     = null;
        var bestCost = Infinity;

        if (!current || current.tagName !== 'BUTTON') {
            if (buttons.length) {
                buttons[0].focus();
            }

            return;
        }

        var from = current.getBoundingClientRect();
        var fx   = from.left + from.width / 2;
        var fy   = from.top + from.height / 2;

        for (var i = 0; i < buttons.length; i++) {
            var r     = buttons[i].getBoundingClientRect();
            var dx    = r.left + r.width / 2 - fx;
            var dy    = r.top + r.height / 2 - fy;
            var ahead = keyCode === KEY.left ? -dx : keyCode === KEY.right ? dx : keyCode === KEY.up ? -dy : dy;
            var aside = keyCode === KEY.left || keyCode === KEY.right ? Math.abs(dy) : Math.abs(dx);

            if (buttons[i] === current || ahead <= 1) {
                continue;
            }

            // Straight ahead beats nearer but off to the side.
            var cost = ahead + aside * 3;

            if (cost < bestCost) {
                best     = buttons[i];
                bestCost = cost;
            }
        }

        if (best) {
            best.focus();
        }
    }

    document.addEventListener('keydown', function (e) {
        var code = e.keyCode;

        if (code === KEY.left || code === KEY.right || code === KEY.up || code === KEY.down) {
            e.preventDefault();
            moveFocus(code);
        } else if (code === KEY.back && waitingFor) {
            e.preventDefault();
            cancelWaiting();
        }
    });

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

    // ---- screens ------------------------------------------------------------------------------------------------

    /**
     * Starts: signed in already, a guest by choice, or someone to choose.
     *
     * @return {void}
     */
    function start() {
        api('GET', '/me', null, function (err, me) {
            if (!err && me && me.kind === 'user') {
                loadLanguage(me.locale, function () {
                    signedIn(me.user.displayName || me.user.username);
                });

                return;
            }

            if (!err && me && me.kind === 'guest' && localStorage.getItem(GUEST_KEY)) {
                loadLanguage(me.locale, function () {
                    signedIn(null);
                });

                return;
            }

            chooseAccount();
        });
    }

    /**
     * The accounts to choose from, and Guest when guests may watch. Looked at again every few seconds, keeping the
     * focus on the same tile.
     *
     * @return {void}
     */
    function chooseAccount() {
        waitingFor = null;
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

        var again = focused && screen.querySelector('[data-id="' + focused + '"]');

        if (again) {
            again.focus();
        }

        timer = setTimeout(function () {
            api('GET', '/tv/accounts', null, function (err, fresh) {
                if (!err && !waitingFor && screen.querySelector('.tiles')) {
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
     * Signed in (or a guest): for now, who it is and a way to switch.
     *
     * @param {string|null} name The account's name, or null for a guest
     *
     * @return {void}
     */
    function signedIn(name) {
        show(name ? t('tv.signedInAs', { name: name }) : t('tv.asGuest'), [
            el('p', 'muted', t('tv.comingSoon')),
            button('button', t('tv.switchAccount'), switchAccount),
        ]);
    }

    /**
     * Signs out (ending the TV's session, so it leaves the account's list of sessions) and lists the accounts again.
     *
     * @return {void}
     */
    function switchAccount() {
        localStorage.removeItem(GUEST_KEY);
        api('POST', '/auth/logout', null, function () {
            chooseAccount();
        });
    }

    start();
})();
