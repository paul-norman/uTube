// Saved videos: the Save menu, below a video (with "Save to device", the downloads, last) and in its three-dot menu in
// lists, the Playlists page, and your own playlists (Watch later among them). Your playlists use the address
// /playlist?list=my-<id>, so playing one works just like a YouTube playlist (Play all, the panel beside the player,
// autoplay).
import type { ComponentChildren, JSX }                   from 'preact';
import { useEffect, useRef, useState }                   from 'preact/hooks';
import { useLocation }                                   from 'preact-iso';
import { api, q, type Page, type Video, type VideoItem } from '../api.ts';
import { fmtDate, t, tj }                                from '../i18n.ts';
import { setting }                                       from '../state.ts';
import { ErrorBox, ItemList, Spinner, usePopover }       from '../ui.tsx';
import { useAsync }                                      from '../util.ts';
import { DownloadMenu }                                  from './download.tsx';
import { Svg }                                           from '../layout.tsx';

/** One of the viewer's own playlists. */
export interface MyPlaylist {
    id:         number;
    name:       string;
    watchLater: boolean;
    count:      number;
    thumbnail?: string;
    updatedAt:  number;
}

/**
 * "my-12" / "my-watch-later" → the API's id, or null for a YouTube playlist.
 *
 * @param {string | undefined} list The `list` parameter
 *
 * @return {string | null}
 */
export const myPlaylistId = (list: string | undefined): string | null =>
    list?.startsWith('my-') ? list.slice(3) : null;

/**
 * The address of one of the viewer's own playlists.
 *
 * @param {Pick<MyPlaylist, 'id' | 'watchLater'>} p The playlist
 *
 * @return {string}
 */
export const myPlaylistHref = (p: Pick<MyPlaylist, 'id' | 'watchLater'>): string =>
    `/playlist?list=my-${p.watchLater ? 'watch-later' : p.id}`;

/**
 * A playlist's name as shown: Watch later's in the viewer's language (it's stored in English), others as named.
 *
 * @param {Pick<MyPlaylist, 'name' | 'watchLater'>} p The playlist
 *
 * @return {string}
 */
export const playlistName = (p: Pick<MyPlaylist, 'name' | 'watchLater'>): string =>
    p.watchLater ? t('nav.watchLater') : p.name;

/**
 * Whether a playlist is shown: all of the viewer's own, and Watch later unless it's switched off (show.watchLater).
 *
 * @param {Pick<MyPlaylist, 'watchLater'>} p The playlist
 *
 * @return {boolean}
 */
const shown = (p: Pick<MyPlaylist, 'watchLater'>): boolean => !p.watchLater || setting('show.watchLater') !== false;

/** What's needed to save a video: a watch page's details or a list's item will do. */
export type Savable = Pick<VideoItem, 'id' | 'title' | 'duration'> & {
    originalTitle?: string;
    channel?:       { id: string; name?: string };
};

/** What the server stores about a saved video. */
interface AboutVideo {
    title:        string;
    channelId?:   string;
    channelName?: string;
    duration?:    number;
}

/**
 * What the server stores about a saved video: whatever this page already knows.
 *
 * @param {Savable} v The video
 *
 * @return {AboutVideo}
 */
export const aboutVideo = (v: Savable): AboutVideo => ({
    title:       v.originalTitle ?? v.title,
    channelId:   v.channel?.id,
    channelName: v.channel?.name,
    duration:    v.duration,
});

// ---- Save menu ---------------------------------------------------------------------------------

/** The video, and where it can be saved. */
interface SaveButtonProps {
    /** The video. */
    video: Video;

    /** To the viewer's playlists (an account with saved videos on). */
    playlists: boolean;

    /** To the viewer's device: downloads are on and the video isn't live. */
    download: boolean;
}

/**
 * The save button (a bookmark) beside a video. Its menu has the viewer's playlists and, last, "Save to device",
 * which turns it into the download menu. With only one of the two, the button opens that one (a floppy disk when it's
 * the downloads).
 *
 * @param {SaveButtonProps} props The video, and where it can be saved
 *
 * @return {JSX.Element}
 */
export function SaveButton({ video, playlists, download }: SaveButtonProps): JSX.Element {
    const { open, setOpen, ref: box } = usePopover();
    const [device, setDevice]         = useState(false);
    const title                       = playlists ? t('library.save') : t('download.button');
    const toggle = () => {
        setDevice(!playlists);
        setOpen(!open);
    };
    const toDevice = download && (
        <>
            <div class="menu-line" />
            <button class="save-row" onClick={() => setDevice(true)}>
                {t('library.saveToDevice')}
            </button>
        </>
    );

    return (
        <div class="save" ref={box}>
            <button
                class={`pill icon-pill ${open ? 'on' : ''}`}
                onClick={toggle}
                aria-haspopup="menu"
                aria-expanded={open}
                title={title}
                aria-label={title}
            >
                <Svg d={playlists ? 'bookmark' : 'download'} />
            </button>
            {open &&
                (device ? (
                    <DownloadMenu videoId={video.id} done={() => setOpen(false)} />
                ) : (
                    <SaveMenu video={video}>{toDevice}</SaveMenu>
                ))}
        </div>
    );
}

/** The video, and what goes below its playlists. */
interface SaveMenuProps {
    /** The video. */
    video: Savable;

    /** Shown at the bottom, whatever the state ("Save to device"). */
    children?: ComponentChildren;
}

/**
 * The viewer's playlists, ticked where the video is in them, and a box to make a new one.
 *
 * @param {SaveMenuProps} props The video, and what goes below its playlists
 *
 * @return {JSX.Element}
 */
export function SaveMenu({ video, children }: SaveMenuProps): JSX.Element {
    const { data, error, reload } = useAsync(
        () => Promise.all([api<MyPlaylist[]>('/me/playlists'), api<{ playlists: number[] }>(`/me/saved/${video.id}`)]),
        [video.id],
    );
    const [busy, setBusy] = useState<number | null>(null);
    const [name, setName] = useState('');

    if (error) {
        return (
            <div class="save-menu">
                <ErrorBox error={error} retry={reload} />
                {children}
            </div>
        );
    }

    if (!data) {
        return (
            <div class="save-menu">
                <Spinner />
                {children}
            </div>
        );
    }

    const [lists, saved] = data;
    const toggle = async (p: MyPlaylist, on: boolean) => {
        setBusy(p.id);

        try {
            await api(
                `/me/playlists/${p.id}/items/${video.id}`,
                on ? { method: 'PUT', body: aboutVideo(video) } : { method: 'DELETE' },
            );
            reload();
        } finally {
            setBusy(null);
        }
    };
    const create = async (e: Event) => {
        e.preventDefault();

        if (!name.trim()) {
            return;
        }

        await api('/me/playlists', { method: 'POST', body: { name, videoId: video.id, ...aboutVideo(video) } });
        setName('');
        reload();
    };

    return (
        <div class="save-menu" role="dialog" aria-label={t('library.saveDialog')}>
            <div class="save-title">{t('library.saveTo')}</div>
            {lists.filter(shown).map((p) => {
                const on = saved.playlists.includes(p.id);

                return (
                    <label key={p.id} class="save-row">
                        <input
                            type="checkbox"
                            checked={on}
                            disabled={busy === p.id}
                            onChange={(e) => toggle(p, (e.target as HTMLInputElement).checked)}
                        />
                        <span>{playlistName(p)}</span>
                    </label>
                );
            })}
            <form class="save-new" onSubmit={create}>
                <input
                    value={name}
                    onInput={(e) => setName((e.target as HTMLInputElement).value)}
                    placeholder={t('library.newPlaylist')}
                    aria-label={t('library.newPlaylistName')}
                    maxLength={150}
                />
                <button disabled={!name.trim()}>{t('library.create')}</button>
            </form>
            {children}
        </div>
    );
}

/** What an import did. */
interface Imported {
    playlist: MyPlaylist;
    found:    number;
    added:    number;
}

// ---- Playlists page ------------------------------------------------------------------------------

/**
 * What an import did, in words: how many videos it added, and how many were there already.
 *
 * @param {Imported} r What the server answered
 *
 * @return {string}
 */
const importedText = (r: Imported): string =>
    r.found > r.added
        ? t('library.importedFileAlready', {
            name:    playlistName(r.playlist),
            added:   r.added,
            already: r.found - r.added,
        })
        : t('library.importedFile', { name: playlistName(r.playlist), added: r.added });

/**
 * Copies a YouTube playlist into the viewer's own, or adds what's new in it to the copy they have.
 *
 * @param {string} url The playlist's link or ID
 *
 * @return {Promise<Imported>}
 */
const copyPlaylist = (url: string): Promise<Imported> =>
    api<Imported>('/me/playlists/import', { method: 'POST', body: { url } });

/**
 * The Save button on a YouTube playlist's page: copies it, then links to the copy.
 *
 * @param {{ id: string }} props The YouTube playlist's ID
 *
 * @return {JSX.Element}
 */
export function SavePlaylistButton({ id }: { id: string }): JSX.Element {
    const [busy, setBusy]   = useState(false);
    const [saved, setSaved] = useState<Imported | null>(null);
    const [error, setError] = useState('');
    const save = async () => {
        setBusy(true);
        setError('');

        try {
            setSaved(await copyPlaylist(id));
        } catch (e) {
            setError((e as Error).message);
        } finally {
            setBusy(false);
        }
    };

    return (
        <>
            {saved ? (
                <a class="pill" href={myPlaylistHref(saved.playlist)} title={importedText(saved)}>
                    {t('playlist.saved')}
                </a>
            ) : (
                <button class="pill" onClick={save} disabled={busy}>
                    <Svg d="bookmark" size={20} />
                    {busy ? t('playlist.saving') : t('library.save')}
                </button>
            )}
            {error && <span class="error">{error}</span>}
        </>
    );
}

/**
 * The viewer's playlists: create, rename, delete, and import from a YouTube link or Google Takeout.
 *
 * @return {JSX.Element}
 */
export function PlaylistsPage(): JSX.Element {
    const { data, error, reload } = useAsync(() => api<MyPlaylist[]>('/me/playlists'), []);
    const [name, setName]         = useState('');
    const [status, setStatus]     = useState('');
    const [link, setLink]         = useState('');
    const [copied, setCopied]     = useState('');
    const [copying, setCopying]   = useState(false);

    if (error) {
        return <ErrorBox error={error} retry={reload} />;
    }

    if (!data) {
        return <Spinner />;
    }

    const create = async (e: Event) => {
        e.preventDefault();

        if (!name.trim()) {
            return;
        }

        await api('/me/playlists', { method: 'POST', body: { name } });
        setName('');
        reload();
    };
    const onLink = async (e: Event) => {
        e.preventDefault();
        setCopying(true);
        setCopied(t('playlist.saving'));

        try {
            setCopied(importedText(await copyPlaylist(link)));
            setLink('');
            reload();
        } catch (x) {
            setCopied((x as Error).message);
        } finally {
            setCopying(false);
        }
    };
    const onFiles = async (e: Event) => {
        const files          = [...((e.target as HTMLInputElement).files ?? [])];
        const done: string[] = [];

        for (const f of files) {
            setStatus(t('library.importingFile', { file: f.name }));

            try {
                const r = await api<Imported>('/me/playlists/import', {
                    method: 'POST',
                    body:   { name: f.name, data: await f.text() },
                });

                done.push(importedText(r));
            } catch (x) {
                done.push(`${f.name}: ${(x as Error).message}`);
            }
        }

        setStatus(t('library.importDone', { results: done.join(' · ') }));
        (e.target as HTMLInputElement).value = '';
        reload();
    };

    return (
        <div class="page library">
            <h1 class="page-title">{t('nav.playlists')}</h1>
            <div class="items grid">
                {data.filter(shown).map((p) => (
                    <a key={p.id} href={myPlaylistHref(p)} class="card grid playlist">
                        <div class="thumb">
                            {p.thumbnail ? (
                                <img src={p.thumbnail} alt="" loading="lazy" />
                            ) : (
                                <div class="thumb-empty" />
                            )}
                            <span class="badge">
                                {t('library.videoCount', { n: p.count })}
                            </span>
                        </div>
                        <div class="card-body">
                            <div class="card-text">
                                <span class="card-title">{playlistName(p)}</span>
                                <span class="card-meta">
                                    {p.watchLater
                                        ? t('library.savedForLater')
                                        : t('library.updated', { when: fmtDate(p.updatedAt, { dateStyle: 'medium' }) })}
                                </span>
                            </div>
                        </div>
                    </a>
                ))}
            </div>
            <section class="panel">
                <h2>{t('library.newPlaylist')}</h2>
                <form class="inline-form" onSubmit={create}>
                    <input
                        value={name}
                        onInput={(e) => setName((e.target as HTMLInputElement).value)}
                        placeholder={t('library.name')}
                        maxLength={150}
                    />
                    <button class="primary" disabled={!name.trim()}>
                        {t('library.create')}
                    </button>
                </form>
                <h3>{t('library.linkTitle')}</h3>
                <p class="muted small">{t('library.linkNote')}</p>
                <form class="inline-form" onSubmit={onLink}>
                    <input
                        class="link-input"
                        value={link}
                        onInput={(e) => setLink((e.target as HTMLInputElement).value)}
                        placeholder="https://www.youtube.com/playlist?list=…"
                        aria-label={t('library.linkTitle')}
                        dir="ltr"
                        maxLength={500}
                    />
                    <button class="primary" disabled={copying || !link.trim()}>
                        {t('library.import')}
                    </button>
                </form>
                {copied && <p class="muted">{copied}</p>}
                <h3>{t('library.importTitle')}</h3>
                <p class="muted small">{tj('library.importNote', { folder: <code>playlists</code> })}</p>
                <input type="file" accept=".csv,text/csv" multiple onChange={onFiles} />
                {status && <p class="muted">{status}</p>}
            </section>
        </div>
    );
}

// ---- one of your playlists ---------------------------------------------------------------------

/** How near the top or bottom of the window a dragged row scrolls the page, and how fast (pixels a frame). */
const AUTOSCROLL_EDGE  = 80;
const AUTOSCROLL_SPEED = 12;

/**
 * Drags a playlist's row to a new place, by its handle: with a mouse, a finger or a pen alike (pointer events: the
 * browser's own drag and drop doesn't work on phones). The row follows the pointer, the rows it passes slide out of its
 * way, and the page scrolls when it's held near the top or bottom of the window. Nothing changes until it's let go.
 *
 * @param {PointerEvent}                       e      The press on the handle
 * @param {number}                             from   The row's place in the list
 * @param {number}                             count  How many rows can be reordered (the videos loaded)
 * @param {(from: number, to: number) => void} onDrop Called with the new place, if it moved
 *
 * @return {void}
 */
function dragRow(e: PointerEvent, from: number, count: number, onDrop: (from: number, to: number) => void): void {
    const handle = e.currentTarget as HTMLElement;
    const row    = handle.closest<HTMLElement>('.card');
    const list   = row?.parentElement;

    if (!row || !list || from < 0 || e.button !== 0) {
        return;
    }

    e.preventDefault();

    try {
        handle.setPointerCapture(e.pointerId); // the moves keep coming to the handle when the pointer leaves it
    } catch {
        // Not a pointer the browser knows as pressed: the drag still works while over the handle.
    }

    const rows = [...list.children].filter((el) => el.classList.contains('card')).slice(0, count) as HTMLElement[];
    // Where each row sits in the page (not the window, which may scroll), and how far a row moves to make room.
    const tops = rows.map((r) => r.getBoundingClientRect().top + window.scrollY);
    const mids = rows.map((r, i) => tops[i]! + r.offsetHeight / 2);
    const gap  = rows.length > 1 ? tops[1]! - tops[0]! - rows[0]!.offsetHeight : 0;
    const step = row.offsetHeight + gap;

    const startY = e.clientY + window.scrollY;
    let pointerY = e.clientY;
    let to       = from;
    let frame    = 0;

    const layout = () => {
        const dy     = pointerY + window.scrollY - startY;
        const centre = mids[from]! + dy;

        to = mids.filter((m, i) => i !== from && m < centre).length;
        row.style.transform = `translateY(${dy}px)`;
        rows.forEach((r, i) => {
            if (i === from) {
                return;
            }

            const shift = from < to && i > from && i <= to ? -step : from > to && i >= to && i < from ? step : 0;

            r.style.transform = shift ? `translateY(${shift}px)` : '';
        });
    };
    const tick = () => {
        const edge = pointerY < AUTOSCROLL_EDGE ? -1 : pointerY > window.innerHeight - AUTOSCROLL_EDGE ? 1 : 0;

        if (edge) {
            window.scrollBy(0, edge * AUTOSCROLL_SPEED);
            layout();
        }

        frame = requestAnimationFrame(tick);
    };
    const onMove = (ev: PointerEvent) => {
        pointerY = ev.clientY;
        layout();
    };
    const onEnd = () => {
        cancelAnimationFrame(frame);
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onEnd);
        handle.removeEventListener('pointercancel', onEnd);
        list.classList.remove('sorting');
        row.classList.remove('dragging');
        document.body.classList.remove('dragging-row');
        rows.forEach((r) => (r.style.transform = ''));

        if (to !== from) {
            onDrop(from, to);
        }
    };

    list.classList.add('sorting');
    row.classList.add('dragging');
    document.body.classList.add('dragging-row');
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onEnd);
    handle.addEventListener('pointercancel', onEnd);
    frame = requestAnimationFrame(tick);
}

/**
 * One of the viewer's own playlists: play it, reorder its videos, or remove them.
 *
 * @param {{ id: string }} props The playlist's ID (or `watch-later`)
 *
 * @return {JSX.Element}
 */
export function MyPlaylistPage({ id }: { id: string }): JSX.Element {
    const { route } = useLocation();
    const { data, error, reload } = useAsync(
        () => api<MyPlaylist & Page<VideoItem> & { finished?: number }>(`/me/playlists/${id}`),
        [id],
    );
    const [items, setItems] = useState<VideoItem[] | null>(null);

    // What's been removed since the list was drawn, and a number that changes to draw it afresh. Removing a video
    // doesn't draw it afresh: the pages loaded so far stay.
    const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
    const [drawn, setDrawn]     = useState(0);
    const redraw                = useRef(false);

    useEffect(() => {
        setItems(data ? data.items : null);

        if (redraw.current) {
            redraw.current = false;
            setRemoved(new Set());
            setDrawn((n) => n + 1);
        }
    }, [data]);

    if (error) {
        return <ErrorBox error={error} retry={reload} />;
    }

    if (!data || !items) {
        return <Spinner />;
    }

    document.title = `${playlistName(data)} - μTube`;

    const list = `my-${data.watchLater ? 'watch-later' : data.id}`;

    const reloadList = () => {
        redraw.current = true;
        reload();
    };
    const hide = (videoId: string) => {
        setItems(items.filter((i) => i.id !== videoId));
        setRemoved((ids) => new Set([...ids, videoId]));
    };
    const onWatched = (videoId: string, watched: boolean) => {
        // The server has taken it out of Watch later, as after watching it.
        if (watched && data.watchLater && setting('playback.removeWatched')) {
            hide(videoId);
        }

        reload(); // the counts
    };
    const remove = async (videoId: string) => {
        hide(videoId);

        try {
            await api(`/me/playlists/${data.id}/items/${videoId}`, { method: 'DELETE' });
            reload(); // the counts
        } catch {
            reloadList(); // it's still there
        }
    };
    const move = async (from: number, to: number) => {
        if (to < 0 || to >= items.length) {
            return;
        }

        const next = [...items];
        const [it] = next.splice(from, 1);

        next.splice(to, 0, it!);
        setItems(next);
        setRemoved(new Set());
        setDrawn(drawn + 1);

        try {
            // At the bottom of the first page, what comes next is at the top of the second.
            const before =
                next[to + 1]?.id ??
                (data.next
                    ? (await api<Page<VideoItem>>(`/me/playlists/${data.id}?next=${q(data.next)}`)).items[0]?.id
                    : undefined);

            await api(`/me/playlists/${data.id}/items/${it!.id}`, { method: 'PATCH', body: before ? { before } : {} });
        } catch {
            reloadList(); // it's where it was
        }
    };
    const rename = async () => {
        const name = prompt(t('library.renamePrompt'), data.name);

        if (!name?.trim()) {
            return;
        }

        await api(`/me/playlists/${data.id}`, { method: 'PATCH', body: { name } });
        reload();
    };
    const del = async () => {
        if (!confirm(t('library.deleteConfirm', { name: data.name }))) {
            return;
        }

        await api(`/me/playlists/${data.id}`, { method: 'DELETE' });
        route('/feed/playlists');
    };

    const removeAll = async (what: 'all' | 'finished') => {
        const question = what === 'all' ? 'library.removeAllConfirm' : 'library.removeWatchedConfirm';

        if (!confirm(t(question, { name: playlistName(data) }))) {
            return;
        }

        await api(`/me/playlists/${data.id}/items?what=${what}`, { method: 'DELETE' });
        reloadList();
    };

    return (
        <div class="page playlist-page">
            <div class="playlist-head">
                <h1>{playlistName(data)}</h1>
                <div class="muted">
                    {t('library.private', { count: t('library.videoCount', { n: data.count }) })}
                </div>
                <div class="playlist-actions">
                    {items[0] && (
                        <a class="pill play-all" href={`/watch?v=${items[0].id}&list=${list}`}>
                            {t('playlist.playAll')}
                        </a>
                    )}
                    {items.length > 0 && data.finished !== undefined && (
                        <button class="pill" disabled={!data.finished} onClick={() => removeAll('finished')}>
                            {t('library.removeWatched', { n: data.finished })}
                        </button>
                    )}
                    {items.length > 0 && (
                        <button class="pill" onClick={() => removeAll('all')}>
                            {t('library.removeAll')}
                        </button>
                    )}
                    {!data.watchLater && (
                        <>
                            <button class="pill" onClick={rename}>
                                {t('library.rename')}
                            </button>
                            <button class="pill" onClick={del}>
                                {t('library.delete')}
                            </button>
                        </>
                    )}
                </div>
            </div>
            <ItemList
                key={drawn}
                first={{ items, next: data.next }}
                // `next` counts the videos before the page: fewer now than when the list was drawn.
                more={(n) => `/me/playlists/${data.id}?next=${q(String(Number(n) - removed.size))}`}
                removed={removed}
                layout="compact"
                list={list}
                remove={(it) => remove(it.id)}
                onWatched={(it, watched) => onWatched(it.id, watched)}
                empty={
                    data.watchLater
                        ? t('library.emptyWatchLater')
                        : t('library.empty')
                }
                extra={(it) => {
                    const i = items.findIndex((x) => x.id === it.id);

                    return (
                        <div class="row-actions">
                            <button
                                class="pill icon-pill drag-handle"
                                disabled={i < 0 || items.length < 2}
                                onPointerDown={(e) => dragRow(e, i, items.length, move)}
                                title={t('library.dragToMove')}
                                aria-label={t('library.dragToMove')}
                            >
                                <Svg d="drag" />
                            </button>
                            <button
                                class="pill icon-pill"
                                disabled={i <= 0}
                                onClick={() => move(i, i - 1)}
                                title={t('library.moveUp')}
                                aria-label={t('library.moveUp')}
                            >
                                <Svg d="orderUp" />
                            </button>
                            <button
                                class="pill icon-pill"
                                disabled={i < 0 || i >= items.length - 1}
                                onClick={() => move(i, i + 1)}
                                title={t('library.moveDown')}
                                aria-label={t('library.moveDown')}
                            >
                                <Svg d="orderDown" />
                            </button>
                        </div>
                    );
                }}
            />
        </div>
    );
}
