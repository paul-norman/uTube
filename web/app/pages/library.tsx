// Saved videos: the Save menu on the watch page, the Playlists page, and your own playlists
// (Watch later among them). Your playlists use the address /playlist?list=my-<id>, so playing
// one works just like a YouTube playlist (Play all, the panel beside the player, autoplay).
import type { JSX }                                      from 'preact';
import { useEffect, useState }                           from 'preact/hooks';
import { useLocation }                                   from 'preact-iso';
import { api, q, type Page, type Video, type VideoItem } from '../api.ts';
import { fmtDate, t, tj }                                from '../i18n.ts';
import { ErrorBox, ItemList, Spinner, usePopover }       from '../ui.tsx';
import { useAsync }                                      from '../util.ts';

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
 * @param {Video} v The video
 *
 * @return {AboutVideo}
 */
const aboutVideo = (v: Video): AboutVideo => ({
    title:       v.originalTitle ?? v.title,
    channelId:   v.channel?.id,
    channelName: v.channel?.name,
    duration:    v.duration,
});

// ---- Save menu ---------------------------------------------------------------------------------

/**
 * The save button beside a video, which opens the playlist menu.
 *
 * @param {{ video: Video }} props The video
 *
 * @return {JSX.Element}
 */
export function SaveButton({ video }: { video: Video }): JSX.Element {
    const { open, setOpen, ref: box } = usePopover();

    return (
        <div class="save" ref={box}>
            <button
                class={`pill ${open ? 'on' : ''}`}
                onClick={() => setOpen(!open)}
                aria-haspopup="dialog"
                aria-expanded={open}
            >
                {t('library.save')}
            </button>
            {open && <SaveMenu video={video} />}
        </div>
    );
}

/**
 * The viewer's playlists, ticked where the video is in them, and a box to make a new one.
 *
 * @param {{ video: Video }} props The video
 *
 * @return {JSX.Element}
 */
function SaveMenu({ video }: { video: Video }): JSX.Element {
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
            </div>
        );
    }

    if (!data) {
        return (
            <div class="save-menu">
                <Spinner />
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
            {lists.map((p) => {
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
        </div>
    );
}

// ---- Playlists page ------------------------------------------------------------------------------

/**
 * The viewer's playlists: create, rename, delete, and import from Google Takeout.
 *
 * @return {JSX.Element}
 */
export function PlaylistsPage(): JSX.Element {
    const { data, error, reload } = useAsync(() => api<MyPlaylist[]>('/me/playlists'), []);
    const [name, setName]         = useState('');
    const [status, setStatus]     = useState('');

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
    const onFiles = async (e: Event) => {
        const files          = [...((e.target as HTMLInputElement).files ?? [])];
        const done: string[] = [];

        for (const f of files) {
            setStatus(t('library.importingFile', { file: f.name }));

            try {
                const r = await api<{ playlist: MyPlaylist; found: number; added: number }>('/me/playlists/import', {
                    method: 'POST',
                    body:   { name: f.name, data: await f.text() },
                });

                done.push(
                    r.found > r.added
                        ? t('library.importedFileAlready', {
                            name:    playlistName(r.playlist),
                            added:   r.added,
                            already: r.found - r.added,
                        })
                        : t('library.importedFile', { name: playlistName(r.playlist), added: r.added }),
                );
            } catch (x) {
                done.push(`${f.name}: ${(x as Error).message}`);
            }
        }

        setStatus(t('library.importDone', { results: done.join(' · ') }));
        (e.target as HTMLInputElement).value = '';
        reload();
    };

    return (
        <div class="library">
            <h1 class="page-title">{t('nav.playlists')}</h1>
            <div class="items grid">
                {data.map((p) => (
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
                <h3>{t('library.importTitle')}</h3>
                <p class="muted small">{tj('library.importNote', { folder: <code>playlists</code> })}</p>
                <input type="file" accept=".csv,text/csv" multiple onChange={onFiles} />
                {status && <p class="muted">{status}</p>}
            </section>
        </div>
    );
}

// ---- one of your playlists ---------------------------------------------------------------------

/**
 * One of the viewer's own playlists: play it, reorder its videos, or remove them.
 *
 * @param {{ id: string }} props The playlist's ID (or `watch-later`)
 *
 * @return {JSX.Element}
 */
export function MyPlaylistPage({ id }: { id: string }): JSX.Element {
    const { route }               = useLocation();
    const { data, error, reload } = useAsync(() => api<MyPlaylist & Page<VideoItem>>(`/me/playlists/${id}`), [id]);
    const [items, setItems]       = useState<VideoItem[] | null>(null);

    useEffect(() => setItems(data ? data.items : null), [data]);

    if (error) {
        return <ErrorBox error={error} retry={reload} />;
    }

    if (!data || !items) {
        return <Spinner />;
    }

    document.title = `${playlistName(data)} - μTube`;

    const list = `my-${data.watchLater ? 'watch-later' : data.id}`;

    const remove = async (videoId: string) => {
        setItems(items.filter((i) => i.id !== videoId));
        await api(`/me/playlists/${data.id}/items/${videoId}`, { method: 'DELETE' });
    };
    const move = async (from: number, to: number) => {
        if (to < 0 || to >= items.length) {
            return;
        }

        const next = [...items];
        const [it] = next.splice(from, 1);

        next.splice(to, 0, it!);
        setItems(next);

        const before = next[to + 1]?.id;

        await api(`/me/playlists/${data.id}/items/${it!.id}`, { method: 'PATCH', body: before ? { before } : {} });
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

    return (
        <div class="playlist-page">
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
                key={items.map((i) => i.id).join()}
                first={{ items, next: data.next }}
                more={(n) => `/me/playlists/${data.id}?next=${q(n)}`}
                layout="row"
                list={list}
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
                                class="link"
                                disabled={i <= 0}
                                onClick={() => move(i, i - 1)}
                                title={t('library.moveUp')}
                            >
                                ↑
                            </button>
                            <button
                                class="link"
                                disabled={i < 0 || i >= items.length - 1}
                                onClick={() => move(i, i + 1)}
                                title={t('library.moveDown')}
                            >
                                ↓
                            </button>
                            <button class="link" onClick={() => remove(it.id)}>
                                {t('common.remove')}
                            </button>
                        </div>
                    );
                }}
            />
        </div>
    );
}
