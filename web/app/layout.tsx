// The frame around every page: the header (menu button, logo, search, account) and the left menu
// ("guide"). The guide only appears when it has something to offer: Subscriptions or History.
import type { JSX }                    from 'preact';
import type { ComponentChildren }      from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { useLocation }                 from 'preact-iso';
import { api, listsChanged, q }        from './api.ts';
import { t }                           from './i18n.ts';
import {
    guideOpen,
    instance,
    isAdmin,
    isUser,
    loadMe,
    me,
    narrowScreen,
    setting,
    wideScreen,
} from './state.ts';
import { TvRequests }                  from './tv-requests.tsx';
import { Avatar, CatMark, usePopover } from './ui.tsx';
import { useAsync, fromYouTubeUrl }    from './util.ts';

/** Outline icons: a 2-pixel line with round ends. */
const STROKED = {
    'fill':            'none',
    'stroke':          'currentColor',
    'stroke-width':    '2',
    'stroke-linecap':  'round',
    'stroke-linejoin': 'round',
} as const;

/** The loop of two arrows around the repeat icons. */
const REPEAT_LOOP = (
    <g {...STROKED}>
        <path d="M3 11V9a4 4 0 0 1 4-4h13.5M17.5 2l3 3-3 3M21 13v2a4 4 0 0 1-4 4H3.5M6.5 22l-3-3 3-3" />
    </g>
);

const Icon = {
    menu: <path d="M3 6h18v2H3zm0 5h18v2H3zm0 5h18v2H3z" />,
    search: (
        <path
            d={`M15.5 14h-.8l-.3-.3A6.5 6.5 0 1 0 9.5 16a6.5 6.5 0 0 0 4.2-1.6l.3.3v.8l5 5 1.5-1.5-5-5zm-6 0
                A4.5 4.5 0 1 1 14 9.5 4.5 4.5 0 0 1 9.5 14z`}
        />
    ),
    home: <path d="M4 10v11h6v-6h4v6h6V10l-8-7z" />,
    subs: <path d="M10 18v-6l5 3zm7-15H7v1h10zm3 3H4v1h16zm2 3H2v12h20zM3 10h18v10H3z" />,
    later: (
        <path
            d={`M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 18a8 8 0 1 1 0-16 8 8 0 0 1 0 16zm.5-13H11v6
                l5.2 3.2.8-1.3-4.5-2.7z`}
        />
    ),
    playlists: <path d="M3 5h12v2H3zm0 4h12v2H3zm0 4h8v2H3zm13 0v6l5-3z" />,
    // Floppy disk: body with a cut corner, the shutter (with its window) and the label disc.
    download: (
        <path
            fill-rule="evenodd"
            d={`M5 3h11.6L21 7.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zm0 2v14h14V8.2L15.8 5H15v4H7V5zm7 .6h2
                V8h-2zm0 6.4a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z`}
        />
    ),
    // Saving to a playlist: a bookmark, as on YouTube.
    bookmark: (
        <path
            fill-rule="evenodd"
            d="M7 2.5h10a2 2 0 0 1 2 2V21.5l-7-4.2-7 4.2V4.5a2 2 0 0 1 2-2zm0 2V18l5-3 5 3V4.5z"
        />
    ),
    // Share: a curved arrow, as on YouTube.
    share: (
        <path
            fill-rule="evenodd"
            d={`M13 4.5l8.5 7-8.5 7v-4c-4.5 0-7.7 1.5-10 5 .8-6 4.3-9.9 10-10.9zm1.8 3.9v1.8
                c-4.4.5-7.3 2.6-8.8 5.7 2.2-1.7 5-2.6 8.8-2.6v1.8l4-3.3z`}
        />
    ),
    // Sound only: headphones.
    headphones: (
        <path
            d={`M12 3a9 9 0 0 0-9 9v7a2 2 0 0 0 2 2h3v-8H5v-1a7 7 0 0 1 14 0v1h-3v8h3a2 2 0 0 0 2-2v-7a9 9 0 0 0-9-9z`}
        />
    ),
    // Description: a page with lines of text.
    description: (
        <path
            fill-rule="evenodd"
            d={`M6 2h8.4L20 7.6V20a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zm0 2v16h12V9h-5V4zm2 8h8v1.6H8zm0 3.6h8
                v1.6H8z`}
        />
    ),
    history: (
        <path
            d={`M14.97 16.95 10 13.87V7h2v5.76l4.03 2.49zM12 3a9 9 0 1 0 9 9h-2a7 7 0 1 1-7-7c1.93 0 3.68.79 4.95 2.05
                L14 10h7V3l-2.64 2.64A8.96 8.96 0 0 0 12 3z`}
        />
    ),
    settings: (
        <path
            fill-rule="evenodd"
            d={`M19.45 9.69 L22.35 10.22 L22.35 13.78 L19.45 14.31 L19.21 14.98 L18.90 15.64 L20.57 18.06 L18.06 20.57
                L15.64 18.90 L14.98 19.21 L14.31 19.45 L13.78 22.35 L10.22 22.35 L9.69 19.45 L9.02 19.21 L8.36 18.90
                L5.94 20.57 L3.43 18.06 L5.10 15.64 L4.79 14.98 L4.55 14.31 L1.65 13.78 L1.65 10.22 L4.55 9.69
                L4.79 9.02 L5.10 8.36 L3.43 5.94 L5.94 3.43 L8.36 5.10 L9.02 4.79 L9.69 4.55 L10.22 1.65 L13.78 1.65
                L14.31 4.55 L14.98 4.79 L15.64 5.10 L18.06 3.43 L20.57 5.94 L18.90 8.36 L19.21 9.02Z M15.3 12
                a3.3 3.3 0 1 0-6.6 0a3.3 3.3 0 1 0 6.6 0Z`}
        />
    ),
    // Signing in: a person in a circle, as on YouTube.
    account: (
        <path
            d={`M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 2a8 8 0 0 1 6.36 12.85C16.93 15.1 14.4 14.5 12 14.5
                s-4.93.6-6.36 2.35A8 8 0 0 1 12 4zm0 2.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7zm0 2a1.5 1.5 0 1 1 0 3
                1.5 1.5 0 0 1 0-3zM12 16.5c1.88 0 4.3.73 4.97 1.72A7.96 7.96 0 0 1 12 20a7.96 7.96 0 0 1-4.97-1.78
                c.67-.99 3.09-1.72 4.97-1.72z`}
        />
    ),
    // Lined up to play: straight after this one (an arrow), or at the end of the list (a plus).
    playNext: <g {...STROKED}><path d="M4 6h16M4 12h8M4 18h8M15 11.5v7l5.5-3.5z" /></g>,
    queue:    <g {...STROKED}><path d="M4 6h16M4 12h16M4 18h8M18 15v6m-3-3h6" /></g>,
    chevron:  <g {...STROKED}><path d="m6 9 6 6 6-6" /></g>,
    channels: <path d="M4 6h16v2H4zm0 5h16v2H4zm0 5h10v2H4z" />,
    more: (
        <path
            d={`M12 8a2 2 0 1 0 0-4 2 2 0 0 0 0 4zm0 6a2 2 0 1 0 0-4 2 2 0 0 0 0 4zm0 6a2 2 0 1 0 0-4 2 2 0 0 0
                0 4z`}
        />
    ),
    admin: <path d="M12 2 4 5v6c0 5 3.4 9.7 8 11 4.6-1.3 8-6 8-11V5z" />,
    // A loudspeaker: its box, a small cone above a large one.
    speaker: (
        <path
            fill-rule="evenodd"
            d={`M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zm0 2v16h10V4zm5 1.2
                a1.8 1.8 0 1 1 0 3.6 1.8 1.8 0 0 1 0-3.6zM12 10a4.2 4.2 0 1 1 0 8.4 4.2 4.2 0 0 1 0-8.4zm0 2
                a2.2 2.2 0 1 0 0 4.4 2.2 2.2 0 0 0 0-4.4z`}
        />
    ),
    // The small player: a screen with a smaller one in its corner.
    miniPlayer: (
        <path
            fill-rule="evenodd"
            d="M3 4h18a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zm0 2v12h18V6zm9 5h7v5h-7z"
        />
    ),
    // Theatre mode: a wide, low screen.
    theatre: (
        <path
            fill-rule="evenodd"
            d="M3 6h18a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2zm0 2v8h18V8z"
        />
    ),
    // Back to the full page: arrows out to two corners.
    expand:    <path d="M14 3h7v7h-2V6.4l-5.3 5.3-1.4-1.4L17.6 5H14zM3 14h2v3.6l5.3-5.3 1.4 1.4L6.4 19H10v2H3z" />,
    close:     <path d="M19 6.4 17.6 5 12 10.6 6.4 5 5 6.4 10.6 12 5 17.6 6.4 19 12 13.4 17.6 19 19 17.6 13.4 12z" />,
    play:      <path d="M8 5v14l11-7z" />,
    // Watched (a tick in a circle) and not (an empty one).
    watched:   <g {...STROKED}><circle cx="12" cy="12" r="9" /><path d="m7.5 12.5 3 3 6-6.5" /></g>,
    unwatched: <g {...STROKED}><circle cx="12" cy="12" r="9" /></g>,
    // Search filters: three sliders, as on YouTube.
    filter: (
        <g fill="none" stroke="currentColor" stroke-width="1.5">
            <path d="M3 5h9.75m4.5 0H21M3 12h3.75m4.5 0H21M3 19h9.75m4.5 0H21" />
            <circle cx="15" cy="5" r="2.25" />
            <circle cx="9" cy="12" r="2.25" />
            <circle cx="15" cy="19" r="2.25" />
        </g>
    ),
    // A playlist's repeat: a loop of two arrows with, in the middle, a stop square (off), a play triangle (the whole
    // playlist) or a 1 (one video).
    repeatOff: (
        <>
            {REPEAT_LOOP}
            <path d="M9.5 9.5h5v5h-5z" />
        </>
    ),
    repeatAll: (
        <>
            {REPEAT_LOOP}
            <path d="M10 8.75v6.5L15.25 12z" />
        </>
    ),
    repeatOne: (
        <>
            {REPEAT_LOOP}
            <path fill="none" stroke="currentColor" stroke-width="1.75" d="M10.25 10.5 12.5 9v6.5" />
        </>
    ),
    // A playlist's order: top to bottom, bottom to top, or shuffled (two crossing arrows).
    orderDown: <g {...STROKED}><path d="M12 4v15m-6-6 6 6 6-6" /></g>,
    orderUp:   <g {...STROKED}><path d="M12 20V5m-6 6 6-6 6 6" /></g>,
    shuffle: (
        <g {...STROKED}>
            <path d="M3 7h1.5c5.5 0 8.5 10 14 10H21M3 17h1.5c5.5 0 8.5-10 14-10H21M18 4l3 3-3 3m0 4 3 3-3 3" />
        </g>
    ),
    pause:    <path d="M6 5h4v14H6zm8 0h4v14h-4z" />,
    next:     <path d="M6 5v14l9-7zm10 0h2.5v14H16z" />,
    previous: <path d="M18 5v14l-9-7zM8 5H5.5v14H8z" />,
    // A handle to drag by: six dots.
    drag: (
        <path
            d={`M7.4 6a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0-3.2 0m6 0a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0-3.2 0M7.4 12
                a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0-3.2 0m6 0a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0-3.2 0M7.4 18
                a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0-3.2 0m6 0a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0-3.2 0`}
        />
    ),
};

/**
 * One of μTube's icons.
 *
 * @param {{ d: keyof typeof Icon; size?: number }} props The icon's name and size (pixels)
 *
 * @return {JSX.Element}
 */
export const Svg = ({ d, size = 24 }: { d: keyof typeof Icon; size?: number }): JSX.Element => (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true">
        {Icon[d]}
    </svg>
);

/**
 * The search box, with YouTube's suggestions as you type.
 *
 * @return {JSX.Element}
 */
function SearchBox(): JSX.Element {
    const { route, path, query }        = useLocation();
    const [text, setText]               = useState(path === '/results' ? (query.search_query ?? '') : '');
    const [suggestions, setSuggestions] = useState<string[]>([]);
    // The suggestion picked with the arrow keys (-1: none, so Enter searches for what's typed).
    const [active, setActive]           = useState(-1);
    const timer                         = useRef<ReturnType<typeof setTimeout>>(undefined);
    const input                         = useRef<HTMLInputElement>(null);
    // Counts what was typed and searched for: suggestions that arrive after either are too late.
    const typed                         = useRef(0);

    // "/" jumps to the search box, as on YouTube (not while typing elsewhere).
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) {
                return;
            }

            if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable]')) {
                return;
            }

            e.preventDefault();
            input.current?.focus();
            input.current?.select();
        };

        document.addEventListener('keydown', onKey);

        return () => document.removeEventListener('keydown', onKey);
    }, []);
    useEffect(() => {
        if (path === '/results') {
            setText(query.search_query ?? '');
        }
    }, [path, query.search_query]);

    const go = (value: string) => {
        const v = value.trim();

        if (!v) {
            return;
        }

        typed.current++;
        clearTimeout(timer.current);
        setText(v);
        showSuggestions([]);
        route(fromYouTubeUrl(v) ?? `/results?search_query=${q(v)}`);
    };
    const showSuggestions = (list: string[]) => {
        setSuggestions(list);
        setActive(-1);
    };
    // Up and down move through the suggestions (round to "none" at either end), Enter or Tab searches for the one
    // picked, and Escape closes the list.
    const onKeyDown = (e: KeyboardEvent) => {
        if (!suggestions.length) {
            return;
        }

        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();

            const next = active + (e.key === 'ArrowDown' ? 1 : -1);

            if (next >= suggestions.length) {
                setActive(-1);
            } else if (next < -1) {
                setActive(suggestions.length - 1);
            } else {
                setActive(next);
            }
        } else if (e.key === 'Tab' && active >= 0) {
            e.preventDefault();
            go(suggestions[active]!);
        } else if (e.key === 'Escape') {
            showSuggestions([]);
        }
    };
    const onInput = (v: string) => {
        setText(v);

        if (!setting('show.searchSuggestions')) {
            return;
        }

        const mine = ++typed.current;

        clearTimeout(timer.current);
        timer.current = setTimeout(async () => {
            const found =
                v.trim().length >= 2 ? await api<string[]>(`/search/suggestions?q=${q(v.trim())}`).catch(() => []) : [];

            if (mine === typed.current) {
                showSuggestions(found);
            }
        }, 250);
    };

    const open = suggestions.length > 0;

    return (
        <form
            class={`search ${open ? 'open' : ''}`}
            role="search"
            onSubmit={(e) => (e.preventDefault(), go(active >= 0 ? suggestions[active]! : text))}
        >
            <input
                ref={input}
                type="search"
                placeholder={t('search.placeholder')}
                value={text}
                onInput={(e) => onInput((e.target as HTMLInputElement).value)}
                onKeyDown={onKeyDown}
                onBlur={() => setTimeout(() => showSuggestions([]), 150)}
                aria-label={t('search.placeholder')}
                autocomplete="off"
                role="combobox"
                list={undefined}
                aria-autocomplete="list"
                aria-expanded={open}
                aria-controls="search-suggestions"
                aria-activedescendant={active >= 0 ? `search-suggestion-${active}` : undefined}
            />
            <button type="submit" aria-label={t('search.placeholder')}>
                <Svg d="search" />
            </button>
            {open && (
                <ul class="suggestions" id="search-suggestions" role="listbox">
                    {suggestions.map((s, i) => (
                        <li
                            key={s}
                            id={`search-suggestion-${i}`}
                            role="option"
                            aria-selected={i === active}
                            class={i === active ? 'on' : undefined}
                            onMouseEnter={() => setActive(i)}
                            onMouseDown={() => go(s)}
                        >
                            {s}
                        </li>
                    ))}
                </ul>
            )}
        </form>
    );
}

/**
 * The account button and its menu: account, settings, administration and sign out (or sign in for guests).
 *
 * @return {JSX.Element}
 */
function AccountMenu(): JSX.Element {
    const { open, setOpen, ref } = usePopover();
    const { route }              = useLocation();
    const user                   = me.value?.user;

    if (!user) {
        return (
            <div class="account">
                <a href="/settings" class="icon-btn" title={t('nav.settings')}>
                    <Svg d="settings" />
                </a>
                <a href="/login" class="icon-btn" title={t('nav.signIn')} aria-label={t('nav.signIn')}>
                    <Svg d="account" />
                </a>
            </div>
        );
    }

    const signOut = async () => {
        await api('/auth/logout', { method: 'POST' });
        await loadMe();
        setOpen(false);
        route('/');
    };

    return (
        <div class="account" ref={ref}>
            <button
                class="initial"
                onClick={() => setOpen(!open)}
                aria-haspopup="menu"
                aria-expanded={open}
                title={user.displayName}
            >
                {user.displayName.slice(0, 1).toUpperCase()}
            </button>
            {open && (
                <div class="menu" role="menu" onClick={() => setOpen(false)}>
                    <div class="menu-head">
                        <strong>{user.displayName}</strong>
                        <span class="muted">
                            @{user.username}
                            {user.role !== 'member' ? ` · ${t(`role.${user.role}`)}` : ''}
                        </span>
                    </div>
                    <a href="/settings">{t('nav.settings')}</a>
                    <a href="/account">{t('nav.account')}</a>
                    {isAdmin.value && <a href="/admin">{t('nav.administration')}</a>}
                    <button onClick={signOut}>{t('nav.signOut')}</button>
                </div>
            )}
        </div>
    );
}

/** Where a guide link goes, its icon and its text. */
interface GuideLinkProps {
    /** Where it goes. */
    href: string;

    /** Its icon's name. */
    icon: keyof typeof Icon;

    /** Its text. */
    children: ComponentChildren;
}

/**
 * A link in the side guide, highlighted on its own page.
 *
 * @param {GuideLinkProps} props Where it goes, its icon and its text
 *
 * @return {JSX.Element}
 */
function GuideLink({ href, icon, children }: GuideLinkProps): JSX.Element {
    const { path, url } = useLocation();

    return (
        <a href={href} class={`guide-link ${path === href || url === href ? 'on' : ''}`}>
            <Svg d={icon} />
            <span>{children}</span>
        </a>
    );
}

/** How many channels or playlists a section of the guide lists before linking to the rest. */
const SECTION_MAX = 12;

/**
 * Whether a section of the guide is unfolded, remembered in this browser.
 *
 * @param {string}  name   The section
 * @param {boolean} before Whether it's unfolded until the viewer chooses
 *
 * @return {[boolean, () => void]} Whether it is, and a way to switch it
 */
function useUnfolded(name: string, before: boolean): [boolean, () => void] {
    const key = `utube.guide.${name}`;
    const [open, setOpen] = useState(() => {
        try {
            return (localStorage.getItem(key) ?? String(before)) === 'true';
        } catch {
            return before; // no storage (a private window, say)
        }
    });
    const toggle = () => {
        setOpen(!open);

        try {
            localStorage.setItem(key, String(!open));
        } catch {
            // It just isn't remembered.
        }
    };

    return [open, toggle];
}

/**
 * The chevron that folds a section of the guide away, or unfolds it.
 *
 * @param {{ open: boolean; toggle: () => void; of: string }} props Whether it's unfolded, the switch, and its name
 *
 * @return {JSX.Element}
 */
function Chevron({ open, toggle, of }: { open: boolean; toggle: () => void; of: string }): JSX.Element {
    const label = t(open ? 'nav.fold' : 'nav.unfold', { name: of });

    return (
        <button
            class={`icon-btn guide-chevron ${open ? 'open' : ''}`}
            onClick={toggle}
            aria-expanded={open}
            title={label}
            aria-label={label}
        >
            <Svg d="chevron" />
        </button>
    );
}

/**
 * The viewer's subscriptions in the side guide.
 *
 * @return {JSX.Element | null}
 */
function SubscribedChannels(): JSX.Element | null {
    const [open, toggle] = useUnfolded('channels', true);
    const { data } = useAsync(
        () => api<Array<{ id: string; name: string }>>('/subscriptions'),
        [me.value?.user?.id, listsChanged.value],
    );

    if (!data?.length) {
        return null;
    }

    return (
        <>
            <hr />
            <div class="guide-head">
                <h3>{t('nav.subscriptions')}</h3>
                <Chevron open={open} toggle={toggle} of={t('nav.subscriptions')} />
            </div>
            {open &&
                data.slice(0, SECTION_MAX).map((c) => (
                    <a key={c.id} href={`/channel/${c.id}`} class="guide-link channel">
                        <span class="dot">{c.name.slice(0, 1)}</span>
                        <span>{c.name}</span>
                    </a>
                ))}
            {open && data.length > SECTION_MAX && (
                <a href="/feed/channels" class="guide-link">
                    <Svg d="channels" />
                    <span>{t('nav.allChannels', { n: data.length })}</span>
                </a>
            )}
        </>
    );
}

/**
 * The Playlists link with, under its chevron, the viewer's own playlists (Watch later has a link of its own).
 *
 * @return {JSX.Element}
 */
function PlaylistsSection(): JSX.Element {
    const [open, toggle] = useUnfolded('playlists', false);
    const { url }        = useLocation();
    const { data } = useAsync(
        () => api<Array<{ id: number; name: string; watchLater: boolean }>>('/me/playlists'),
        [me.value?.user?.id, listsChanged.value],
    );
    const own = data?.filter((p) => !p.watchLater) ?? [];

    return (
        <>
            <div class="guide-head">
                <GuideLink href="/feed/playlists" icon="playlists">
                    {t('nav.playlists')}
                </GuideLink>
                {own.length > 0 && <Chevron open={open} toggle={toggle} of={t('nav.playlists')} />}
            </div>
            {open &&
                own.slice(0, SECTION_MAX).map((p) => {
                    const href = `/playlist?list=my-${p.id}`;

                    return (
                        <a key={p.id} href={href} class={`guide-link nested ${url === href ? 'on' : ''}`}>
                            <span>{p.name}</span>
                        </a>
                    );
                })}
            {open && own.length > SECTION_MAX && (
                <a href="/feed/playlists" class="guide-link nested">
                    <span>{t('nav.allPlaylists', { n: own.length })}</span>
                </a>
            )}
        </>
    );
}

/**
 * Whether the guide has anything beyond "Home": otherwise it isn't shown at all.
 *
 * @return {boolean}
 */
export function guideHasContent(): boolean {
    return isUser.value && !!(setting('show.subscriptions') || setting('privacy.history') || setting('show.library'));
}

/**
 * Whether the side guide waits behind the ☰ button and opens over the page: on narrow screens, on the watch page
 * (which needs the width), and everywhere with `appearance.menuButton` on.
 *
 * @param {string} path The page's path
 *
 * @return {boolean}
 */
const guideBehindButton = (path: string): boolean =>
    narrowScreen.value || path === '/watch' || !!setting('appearance.menuButton');

/**
 * The side guide: home, subscriptions, history, playlists, and the subscribed channels.
 *
 * @return {JSX.Element}
 */
function Guide(): JSX.Element {
    const subs    = isUser.value && setting('show.subscriptions');
    const history = isUser.value && setting('privacy.history');
    const overlay = guideBehindButton(useLocation().path);
    const full    = overlay ? guideOpen.value : wideScreen.value;

    // Behind ☰, the open guide lies over the page, so choosing anything in it closes it again.
    const onClick = (e: MouseEvent) => {
        if (overlay && e.target instanceof Element && e.target.closest('a')) {
            guideOpen.value = false;
        }
    };

    return (
        <nav
            class={`guide ${full ? 'open' : 'mini'} ${overlay ? 'overlay' : ''}`}
            aria-label={t('nav.main')}
            onClick={onClick}
        >
            <GuideLink href="/" icon="home">
                {t('nav.home')}
            </GuideLink>
            {subs && (
                <GuideLink href="/feed/subscriptions" icon="subs">
                    {t('nav.subscriptions')}
                </GuideLink>
            )}
            {history && (
                <GuideLink href="/feed/history" icon="history">
                    {t('nav.history')}
                </GuideLink>
            )}
            {isUser.value && setting('show.library') && (
                <>
                    {full && setting('show.menuPlaylists') ? (
                        <PlaylistsSection />
                    ) : (
                        <GuideLink href="/feed/playlists" icon="playlists">
                            {t('nav.playlists')}
                        </GuideLink>
                    )}
                    {setting('show.watchLater') !== false && (
                        <GuideLink href="/playlist?list=my-watch-later" icon="later">
                            {t('nav.watchLater')}
                        </GuideLink>
                    )}
                </>
            )}
            {full && subs && setting('show.menuChannels') && <SubscribedChannels />}
            <hr />
            <GuideLink href="/settings" icon="settings">
                {t('nav.settings')}
            </GuideLink>
            {isAdmin.value && (
                <GuideLink href="/admin" icon="admin">
                    {t('nav.admin')}
                </GuideLink>
            )}
        </nav>
    );
}

/**
 * The page frame: top bar, side guide, and the page itself.
 *
 * @param {{ children: ComponentChildren }} props The page
 *
 * @return {JSX.Element}
 */
export function Layout({ children }: { children: ComponentChildren }): JSX.Element {
    const { path }     = useLocation();
    const setupPending = !!instance.value?.setupRequired;
    const withGuide    = !setupPending && guideHasContent();
    const overlay      = withGuide && guideBehindButton(path);

    // Opened over one page, it doesn't stay open over the next (going back, say).
    useEffect(() => void (guideOpen.value = false), [path]);

    return (
        <>
            <header class="masthead">
                <div class="start">
                    {overlay && (
                        <button
                            class="icon-btn"
                            onClick={() => (guideOpen.value = !guideOpen.value)}
                            aria-label={t('nav.menu')}
                            aria-expanded={guideOpen.value}
                        >
                            <Svg d="menu" />
                        </button>
                    )}
                    <a href="/" class="logo" aria-label={t('nav.logoHome')}>
                        <CatMark />μTube
                    </a>
                </div>
                {!setupPending && <SearchBox />}
                {!setupPending && <AccountMenu />}
            </header>
            <div class="shell">
                {withGuide && <Guide />}
                {overlay && guideOpen.value && (
                    <div class="guide-scrim" onClick={() => (guideOpen.value = false)} aria-hidden="true" />
                )}
                <main>
                    <TvRequests />
                    {children}
                </main>
            </div>
        </>
    );
}

export { Avatar };
