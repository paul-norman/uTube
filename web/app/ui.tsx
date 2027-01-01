// Small shared pieces: cards, lists with "load more", linkified text, spinners, errors.
import type { ComponentChildren, JSX, RefObject } from 'preact';

import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type StateUpdater } from 'preact/hooks';

import { api, ApiError, type Item, type Page } from './api.ts';

import { CardMenu }        from './card-menu.tsx';
import { fmtAgo, t }       from './i18n.ts';
import { Svg }             from './layout.tsx';
import type { Place }      from './places.ts';
import { isUser, setting } from './state.ts';
import { SubscribeButton } from './subscribe.tsx';

import { fmtCount, fmtTime, linkParts, watchHref, type PlaylistPlay } from './util.ts';

/**
 * A loading spinner.
 *
 * @return {JSX.Element}
 */
export function Spinner(): JSX.Element {
    return <div class="spinner" role="status" aria-label={t('common.loading')} />;
}

/**
 * An error message with a retry button, or a sign-in link when the error is that the viewer must sign in.
 *
 * @param {{ error: Error; retry?: () => void }} props The error and how to retry
 *
 * @return {JSX.Element}
 */
export function ErrorBox({ error, retry }: { error: Error; retry?: () => void }): JSX.Element {
    const signIn   = error instanceof ApiError && error.status === 401;
    const tryAgain = retry && <button onClick={retry}>{t('common.tryAgain')}</button>;

    return (
        <div class="error-box">
            <p>{error.message}</p>
            {signIn ? <a href="/login">{t('nav.signIn')}</a> : tryAgain}
        </div>
    );
}

/**
 * A channel's round avatar, or nothing if it has none (or avatars are switched off).
 *
 * @param {{ src?: string; size?: number }} props The image's address and its size (pixels)
 *
 * @return {JSX.Element | null}
 */
export function Avatar({ src, size = 36 }: { src?: string; size?: number }): JSX.Element | null {
    return src ? <img class="avatar" src={src} width={size} height={size} alt="" loading="lazy" /> : null;
}

/**
 * Where a list item links to. A video in the History opens in the playlist it was watched in, playing as it was.
 *
 * @param {Item}   it     The item
 * @param {string} [list] The playlist a video is being played from
 *
 * @return {string}
 */
const hrefOf = (it: Item, list?: string): string =>
    it.type === 'video'
        ? watchHref(it.id, list ? { id: list } : (it as { playlist?: PlaylistPlay }).playlist)
        : it.type === 'channel'
            ? `/channel/${it.id}`
            : `/playlist?list=${it.id}`;

/**
 * The small grey details under an item's title: channel, views and age for a video, handle and subscribers for a
 * channel, video count for a playlist.
 *
 * @param {Item} it The item
 *
 * @return {string[]}
 */
function metaOf(it: Item): string[] {
    if (it.type === 'video') {
        // Feed items also carry the exact count and time, which the viewer's language can word. YouTube's own count is
        // sometimes just a number and a unit ("2,3 Tr" in Vietnamese, where English has "2.3M views"): add the word.
        const views =
            it.viewCount !== undefined
                ? t('card.views', { views: fmtCount(it.viewCount) })
                : it.views && /^[\d.,]+[\s\u00a0]?[^\s\d]{0,3}$/.test(it.views)
                    ? t('card.views', { views: it.views })
                    : it.views;

        return [views, it.publishedAt ? fmtAgo(Date.parse(it.publishedAt)) : it.published].filter(Boolean) as string[];
    }

    if (it.type === 'channel') {
        return [it.handle, it.subscribers].filter(Boolean) as string[];
    }

    return [it.videoCount].filter(Boolean) as string[];
}

/** A popover's state: whether it's open, a setter, and the ref for its outer element. */
export interface Popover {
    open:    boolean;
    setOpen: Dispatch<StateUpdater<boolean>>;
    ref:     RefObject<HTMLDivElement | null>;
}

/** The gap between a menu and its button, and between a menu and the edge of the window (pixels). */
const POPOVER_MARGIN = 8;

/**
 * Opens a menu on whichever side of its button has more room, above or below, and caps its height to that room (it
 * scrolls beyond), so it never runs off the window. Sets `pop-up` on the menu's outer element when it opens upwards,
 * and `--pop-room` to the room it has. The sticky header counts as off the window.
 *
 * @param {HTMLElement} box The menu's outer element (holding its button)
 *
 * @return {void}
 */
function placePopover(box: HTMLElement): void {
    // On narrow screens the watch page's menus hang from the row of buttons, not from their own.
    const anchor = getComputedStyle(box).position === 'static' && box.parentElement ? box.parentElement : box;
    const rect   = anchor.getBoundingClientRect();
    const top    = document.querySelector('.masthead')?.getBoundingClientRect().bottom ?? 0;
    const above  = rect.top - top - 2 * POPOVER_MARGIN;
    const below  = window.innerHeight - rect.bottom - 2 * POPOVER_MARGIN;
    const up     = above > below;

    box.classList.toggle('pop-up', up);
    box.style.setProperty('--pop-room', `${Math.max(120, Math.round(up ? above : below))}px`);
}

/**
 * A small menu that closes on a click elsewhere or Escape, and opens above or below its button, wherever there's more
 * room (checked again as the page scrolls or the window changes size).
 *
 * @return {Popover}
 */
export function usePopover(): Popover {
    const [open, setOpen] = useState(false);
    const ref             = useRef<HTMLDivElement>(null);

    // Before the menu is painted, so it never shows on the wrong side first.
    useLayoutEffect(() => {
        const box = ref.current;

        if (!open || !box) {
            return;
        }

        const place = () => placePopover(box);

        place();
        window.addEventListener('scroll', place, { passive: true });
        window.addEventListener('resize', place);

        return () => {
            window.removeEventListener('scroll', place);
            window.removeEventListener('resize', place);
        };
    }, [open]);

    useEffect(() => {
        if (!open) {
            return;
        }

        // Pointer events, not mouse ones: a phone doesn't send mousedown for a tap on the bare page.
        const close = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
        const esc   = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);

        document.addEventListener('pointerdown', close);
        document.addEventListener('keydown', esc);

        return () => (document.removeEventListener('pointerdown', close), document.removeEventListener('keydown', esc));
    }, [open]);

    return { open, setOpen, ref };
}

/** How much of a video the viewer has watched, as the History records it. */
export interface WatchedMark {
    progress?: number;
    watched:   boolean;
    /** Watched to the end once, or near enough. */
    finished?: boolean;
    /** Finished before, and part way through again: `progress` is how far this time. */
    again?:    boolean;
}

/**
 * Whether the account keeps what it has watched (a history or resume positions), so that lists can mark it.
 *
 * @return {boolean}
 */
export const keepsWatched = (): boolean =>
    isUser.value && !!(setting('privacy.history') || setting('privacy.resume'));

/**
 * Watched markers for the videos in a list (one request per new batch), when the account keeps a history or resume
 * positions. Nothing is asked otherwise.
 *
 * @param {Item[]} items The items in the list
 *
 * @return {Record<string, WatchedMark>}
 */
export function useWatched(items: Item[]): Record<string, WatchedMark> {
    const [marks, setMarks] = useState<Record<string, WatchedMark>>({});
    const ids               = keepsWatched() ? items.filter((i) => i.type === 'video').map((i) => i.id) : [];
    const key               = ids.join(',');

    useEffect(() => {
        if (!ids.length) {
            return;
        }

        let stop = false;

        (async () => {
            const found: Record<string, WatchedMark> = {};

            for (let i = 0; i < ids.length; i += 100) {
                Object.assign(
                    found,
                    await api<Record<string, WatchedMark>>(
                        `/history/progress?ids=${ids.slice(i, i + 100).join(',')}`,
                    ).catch(() => ({})),
                );
            }

            if (!stop) {
                setMarks(found);
            }
        })();

        return () => {
            stop = true;
        };
    }, [key]);

    return marks;
}

/** An item, how much of it has been watched, and how to mark that. */
interface ThumbProps {
    /** The video, channel or playlist. */
    it: Item;

    /** How much of it has been watched, if known. */
    mark?: WatchedMark;

    /** Whether to mark it so that it stands out (finished: greyed out), rather than with a thin bar. */
    obvious: boolean;
}

/**
 * An item's thumbnail with its duration, badges and watched bar, or a channel's avatar.
 *
 * @param {ThumbProps} props The item, how much of it has been watched, and how to mark that
 *
 * @return {JSX.Element | null}
 */
function Thumb({ it, mark, obvious }: ThumbProps): JSX.Element | null {
    const src = it.type === 'channel' ? it.avatar : it.thumbnail;

    if (!src) {
        return null;
    }

    return (
        <div class={`thumb ${it.type === 'channel' ? 'round' : ''} ${obvious && mark?.finished ? 'finished' : ''}`}>
            <img src={src} alt="" loading="lazy" />
            {it.type === 'video' &&
                (it.live ? (
                    <span class="badge live">{t('card.live')}</span>
                ) : it.duration ? (
                    <span class="badge">{fmtTime(it.duration)}</span>
                ) : null)}
            {it.type === 'playlist' && it.videoCount && <span class="badge">{it.videoCount}</span>}
            {it.type === 'video' && <Watched mark={mark} obvious={obvious} />}
        </div>
    );
}

/**
 * A thumbnail's watched marker.
 *
 * @param {{ mark?: WatchedMark; obvious: boolean }} props How much of the video has been watched, and how to mark that
 *
 * @return {JSX.Element | null}
 */
function Watched({ mark, obvious }: { mark?: WatchedMark; obvious: boolean }): JSX.Element | null {
    if (!mark) {
        return null;
    }

    // A sliver of red for anything started, the whole width once finished, with how far it has been watched again
    // since over it in pink; "Watched" when only the history (not the position) is kept.
    const badge = <span class="badge watched">{t('card.watched')}</span>;

    if (mark.progress != null) {
        const width = `${Math.max(3, Math.round(mark.progress * 100))}%`;
        const thick = obvious ? 'thick' : '';

        return (
            <>
                <span class={`progress ${thick}`} style={{ width: mark.finished ? '100%' : width }} />
                {mark.again && <span class={`progress again ${thick}`} style={{ width }} />}
                {obvious && mark.finished && badge}
            </>
        );
    }

    return mark.watched || mark.finished ? badge : null;
}

/** An item and how to show it. */
export interface CardProps {
    /** The video, channel or playlist. */
    it: Item;

    /** A grid tile, a search-style row, or a compact row for the related videos. */
    layout?: 'grid' | 'row' | 'compact';

    /** Anything to add under the details (e.g. a remove button). */
    extra?: ComponentChildren;

    /** The playlist a video is being played from, kept in its link. */
    list?: string;

    /** How much of the video has been watched, if not in the item itself. */
    mark?: WatchedMark;

    /** Whether a video has the three-dot menu (it does unless this is false). */
    menu?: boolean;

    /** Takes it out of the list: shows a cross, below the three-dot menu. */
    remove?: () => void;

    /** Called once a video has been marked as watched, or as not watched, in the three-dot menu. */
    onWatched?: (watched: boolean) => void;
}

/**
 * One video, channel or playlist in a list.
 *
 * @param {CardProps} props The item and how to show it
 *
 * @return {JSX.Element}
 */
export function Card({
    it,
    layout = 'grid',
    extra,
    list,
    mark: known,
    menu = true,
    remove,
    onWatched,
}: CardProps): JSX.Element {
    // Marked in the menu since the list was loaded: how it is now (null: not watched).
    const [marked, setMarked] = useState<WatchedMark | null>();

    const channel = it.type !== 'channel' ? it.channel : undefined;
    const meta    = metaOf(it);
    const obvious = setting<string>('appearance.watched') === 'obvious';
    const own     = it as { progress?: number; again?: boolean; finished?: boolean };
    const listed  = known ?? (own.progress != null ? { ...own, watched: true } : undefined);
    const mark    = marked === undefined ? listed : (marked ?? undefined);

    const changeWatched = (watched: boolean) => {
        const full = it.type === 'video' && it.duration && setting('privacy.resume');

        setMarked(watched ? { progress: full ? 1 : undefined, watched: true, finished: true } : null);
        onWatched?.(watched);
    };

    return (
        <div class={`card ${layout} ${it.type}`}>
            <a href={hrefOf(it, list)} class="card-link">
                <Thumb it={it} mark={mark} obvious={obvious} />
            </a>
            <div class="card-body">
                {layout === 'grid' && channel?.id && channel.avatar && (
                    <a href={`/channel/${channel.id}`} class="card-avatar">
                        <Avatar src={channel.avatar} />
                    </a>
                )}
                <div class="card-text">
                    <a href={hrefOf(it, list)} class="card-title" title={it.type === 'channel' ? it.name : it.title}>
                        {it.type === 'video' && it.short && <span class="tag">{t('card.short')}</span>}
                        {it.type === 'video' && it.streamed && <span class="tag">{t('card.liveStream')}</span>}
                        {it.type === 'playlist' && <span class="tag">{t('card.playlist')}</span>}
                        {it.type === 'channel' ? it.name : it.title}
                    </a>
                    {/* Without an ID there's no page to link to. */}
                    {channel?.name && (
                        <a href={channel.id ? `/channel/${channel.id}` : undefined} class="card-channel">
                            {layout === 'row' && <Avatar src={channel.avatar} size={24} />}
                            {channel.name}
                        </a>
                    )}
                    {meta.length > 0 && <div class="card-meta">{meta.join(' • ')}</div>}
                    {extra}
                </div>
                <div class="card-side">
                    {it.type === 'channel' && isUser.value && setting('show.subscriptions') && (
                        <SubscribeButton channelId={it.id} />
                    )}
                    {menu && it.type === 'video' && (
                        <CardMenu video={it} finished={!!mark?.finished} onWatched={changeWatched} />
                    )}
                    {remove && (
                        <button
                            class="icon-btn card-remove"
                            onClick={remove}
                            title={t('common.remove')}
                            aria-label={t('common.remove')}
                        >
                            <Svg d="close" />
                        </button>
                    )}
                </div>
            </div>
        </div>
    );
}

/** The first page of a list, how to fetch more, and how to show it. */
export interface ItemListProps {
    /** The first page. */
    first: Page;

    /** The API path for the page after a `next` token; without it there's no "more" button. */
    more?: (next: string) => string;

    /** Where the viewer was in it: starts with the pages loaded then, and notes those loaded from now on. */
    place?: Place;

    /** How to show each item. */
    layout?: 'grid' | 'row' | 'compact';

    /** What to say when the list is empty. */
    empty?: string;

    /** Anything to add under an item's details. */
    extra?: (it: Item) => ComponentChildren;

    /** The playlist the videos are being played from, kept in their links. */
    list?: string;

    /** Whether videos have the three-dot menu (they do unless this is false). */
    menu?: boolean;

    /** Takes an item out of the list: each has a cross to do it. */
    remove?: (it: Item) => void;

    /** The IDs of items taken out since the list was loaded: left out, whichever page they're on. */
    removed?: ReadonlySet<string>;

    /** Called once a video has been marked as watched, or as not watched, in its three-dot menu. */
    onWatched?: (it: Item, watched: boolean) => void;
}

/**
 * The items of a list some have been taken out of. Pages loaded after that may overlap the ones before: each item is
 * kept once.
 *
 * @param {Page[]}              pages   The pages loaded
 * @param {ReadonlySet<string>} removed The IDs of the items taken out
 *
 * @return {Item[]}
 */
function remaining(pages: Page[], removed: ReadonlySet<string>): Item[] {
    const seen = new Set(removed);

    return pages.flatMap((p) => p.items).filter((it) => !seen.has(it.id) && !!seen.add(it.id));
}

/**
 * A list that can load more pages (the API's `next` tokens).
 *
 * @param {ItemListProps} props The first page, how to fetch more, and how to show it
 *
 * @return {JSX.Element}
 */
export function ItemList({
    first,
    more,
    place,
    layout = 'grid',
    empty = t('common.nothingHere'),
    extra,
    list,
    menu,
    remove,
    removed,
    onWatched,
}: ItemListProps): JSX.Element {
    const [pages, setPages]     = useState<Page[]>(place?.pages.length ? place.pages : [first]);
    const [loading, setLoading] = useState(false);
    const [error, setError]     = useState<Error>();
    const items                 = removed ? remaining(pages, removed) : pages.flatMap((p) => p.items);
    const marks                 = useWatched(items);
    const next                  = pages.at(-1)?.next;
    const loadMore = async () => {
        if (!next || !more) {
            return;
        }

        setLoading(true);
        setError(undefined);

        try {
            const all = [...pages, await api<Page>(more(next))];

            setPages(all);

            if (place) {
                place.pages = all;
            }
        } catch (e) {
            setError(e as Error);
        } finally {
            setLoading(false);
        }
    };

    // Nothing to show so far, but more to come (a run of pages that are all hidden Shorts, say): offer the rest.
    if (!items.length && !(next && more)) {
        return <p class="muted">{empty}</p>;
    }

    return (
        <>
            {!items.length && <p class="muted">{empty}</p>}
            <div class={`items ${layout}`}>
                {items.map((it) => (
                    <Card
                        key={`${it.type}:${it.id}`}
                        it={it}
                        layout={layout}
                        extra={extra?.(it)}
                        list={list}
                        mark={marks[it.id]}
                        menu={menu}
                        remove={remove && (() => remove(it))}
                        onWatched={onWatched && ((watched) => onWatched(it, watched))}
                    />
                ))}
            </div>
            {error && <ErrorBox error={error} retry={loadMore} />}
            {next && more && !error && (
                <div class="more">
                    {loading ? <Spinner /> : <button onClick={loadMore}>{t('common.showMore')}</button>}
                </div>
            )}
        </>
    );
}

/**
 * Text from YouTube with links (YouTube links stay in μTube) and clickable timestamps.
 *
 * @param {{ text: string; onSeek?: (s: number) => void }} props The text, and a way to seek for its timestamps
 *
 * @return {JSX.Element}
 */
export function RichText({ text, onSeek }: { text: string; onSeek?: (s: number) => void }): JSX.Element {
    return (
        <>
            {linkParts(text).map((p, i) =>
                p.href ? (
                    <a
                        key={i}
                        href={p.href}
                        {...(p.href.startsWith('/') ? {} : { target: '_blank', rel: 'noreferrer noopener' })}
                    >
                        {p.text}
                    </a>
                ) : p.seek !== undefined && onSeek ? (
                    <a key={i} href="#" onClick={(e) => (e.preventDefault(), onSeek(p.seek!))}>
                        {p.text}
                    </a>
                ) : (
                    p.text
                ),
            )}
        </>
    );
}

/** A switch's state, label and change handler. */
export interface ToggleProps {
    /** Whether it's on. */
    checked: boolean;

    /** Whether it can't be changed (e.g. locked by the admin). */
    disabled?: boolean;

    /** Called with the new state. */
    onChange: (v: boolean) => void;

    /** The accessible label, when there's no visible one. */
    label?: string;
}

/**
 * An on / off switch.
 *
 * @param {ToggleProps} props Its state, label and change handler
 *
 * @return {JSX.Element}
 */
export function Toggle({ checked, disabled, onChange, label }: ToggleProps): JSX.Element {
    return (
        <label class={`toggle ${disabled ? 'disabled' : ''}`}>
            <input
                type="checkbox"
                checked={checked}
                disabled={disabled}
                onChange={(e) => onChange((e.target as HTMLInputElement).checked)}
                aria-label={label}
            />
            <span class="track" />
        </label>
    );
}

/**
 * SponsorBlock's own colours for its categories, as its browser extension shows them: on the seek bar, and beside each
 * category's setting so the two can be matched up.
 */
export const SB_COLOURS: Record<string, string> = {
    sponsor:        '#00d400',
    selfpromo:      '#ffff00',
    interaction:    '#cc00ff',
    intro:          '#00ffff',
    outro:          '#0202ed',
    preview:        '#008fd6',
    hook:           '#395699',
    filler:         '#7300ff',
    music_offtopic: '#ff9900',
    poi_highlight:  '#ff1684',
};

// ---- the logo -------------------------------------------------------------------------------------

/** The logo cat's outline (whiskers and tail included), on a 552 × 389 grid. */
const CAT_BODY =
    'M472 1C468 1 468 1 466 2C463 3 461 3 458 5C456 7 452 9 450 12C448 14 446 17 445 20' +
    'C444 22 443 24 443 26C443 29 443 30 443 32C443 35 444 38 445 40C446 43 444 41 448 46' +
    'C452 52 465 67 470 72C475 78 474 78 476 82C477 86 479 91 480 96C480 102 480 109 479 114' +
    'C478 120 475 125 472 130C469 134 466 137 462 140C459 143 457 144 454 146C450 148 444 150 442 151' +
    'C439 152 436 151 436 151C436 151 426 138 418 131C411 124 401 117 392 110C382 103 370 97 360 92' +
    'C349 87 337 83 328 80C318 77 311 76 302 74C294 72 285 72 276 71C268 70 260 70 252 71' +
    'C243 72 234 72 224 74C216 76 205 78 198 80C190 82 182 85 182 85C182 85 172 79 169 76' +
    'C166 72 166 66 165 62C163 59 163 58 161 56C159 53 152 47 152 47C152 47 146 47 144 47' +
    'C142 47 143 48 140 49C138 51 135 53 132 56C128 59 122 66 122 66C122 66 114 64 110 64' +
    'C105 64 94 65 94 65C94 65 87 57 84 54C81 50 78 48 76 46C73 45 70 44 70 44C70 44 67 45 66 46' +
    'C64 47 63 48 62 50C61 53 60 54 59 58C58 63 56 78 56 78C56 78 45 84 40 89C36 94 26 106 26 106' +
    'C26 106 16 105 12 105C10 105 8 106 8 106L6 110L8 113C8 113 10 115 12 115C14 115 20 115 20 115' +
    'L20 118C20 118 20 120 18 121C15 121 8 122 8 122L4 126L6 131L16 132C16 132 18 144 17 150' +
    'C16 157 10 164 8 172C6 179 3 190 2 198C1 206 1 211 1 220C1 228 1 239 2 246C3 254 4 257 5 262' +
    'C7 268 9 275 11 282C13 288 16 294 20 302C24 309 33 316 36 326C39 334 37 349 38 356' +
    'C39 362 39 362 40 364C41 368 43 371 44 374C45 376 45 376 48 377C50 378 54 380 58 381' +
    'C61 382 66 382 70 381C75 380 84 376 84 376C84 376 85 379 87 380C88 382 89 383 92 384' +
    'C94 385 97 386 100 387C102 388 103 388 108 388C112 388 120 388 126 386C133 384 134 376 144 376' +
    'C154 376 172 382 186 384C201 386 213 387 230 387C246 387 273 386 284 386C296 386 292 386 300 384' +
    'C309 382 327 377 334 376C342 376 343 379 346 380C348 381 349 380 352 380C354 380 355 381 358 380' +
    'C362 379 370 377 370 377C370 377 377 381 380 383C382 385 384 385 388 386C392 387 399 387 404 387' +
    'C408 387 411 385 414 384C418 383 421 380 422 379C424 377 424 379 426 376C428 372 431 368 435 360' +
    'C439 353 446 337 450 328C454 320 456 316 458 308C461 301 463 291 465 284C467 276 468 274 468 264' +
    'C468 256 469 238 468 230C467 220 464 210 464 210C464 210 463 210 466 209C468 208 474 207 478 206' +
    'C482 205 486 203 490 201C493 199 496 197 500 195C503 193 505 191 508 188C512 185 518 179 522 174' +
    'C526 170 530 164 533 160C536 155 538 152 540 146C542 141 546 131 548 124C550 118 550 115 551 108' +
    'C552 100 551 88 551 82C551 75 550 74 549 70C547 64 546 58 543 52C540 45 536 38 532 32' +
    'C528 27 521 20 516 16C512 12 509 10 504 8C500 6 495 3 490 2C484 1 476 1 472 1Z';

/**
 * The logo's mark: a chubby cat (μ is said "mew") in the accent colour, with YouTube's white play symbol in the middle
 * of its body. The size comes from the stylesheet.
 *
 * @return {JSX.Element}
 */
export const CatMark = (): JSX.Element => (
    <svg class="logo-mark" viewBox="0 0 552 389" aria-hidden="true">
        <path class="cat-body" d={CAT_BODY} />
        <path class="cat-play" d="M200 173V307L318 240Z" />
    </svg>
);
