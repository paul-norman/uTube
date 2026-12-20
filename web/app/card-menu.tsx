// The three-dot menu on a video in any list: save it, mark it as watched, download it or copy its link
// without opening it.
import type { JSX }                    from 'preact';
import type { PlaylistPlay }           from '../../src/history/history.ts';
import { useRef, useState }            from 'preact/hooks';
import { api, type VideoItem }         from './api.ts';
import { t }                           from './i18n.ts';
import { Svg }                         from './layout.tsx';
import { DownloadMenu }                from './pages/download.tsx';
import { aboutVideo, SaveMenu }        from './pages/library.tsx';
import { enqueue }                     from './queue.ts';
import { isUser, playerOpen, setting } from './state.ts';
import { keepsWatched, usePopover }    from './ui.tsx';
import { copyText, shareLink }         from './util.ts';

/** How long a finished action's tick shows before the menu closes (ms). */
const DONE_SHOWN = 1200;

/** A video, and whether it counts as watched. */
interface CardMenuProps {
    /** The video, as the list has it. */
    video: VideoItem;

    /** Whether the viewer has finished it (or marked it as watched). */
    finished: boolean;

    /** Called once it has been marked as watched, or as not watched. */
    onWatched: (watched: boolean) => void;
}

/**
 * Marks a video as watched, as if it had just been played to its end.
 *
 * @param {VideoItem} video The video
 *
 * @return {Promise<unknown>}
 */
const markWatched = (video: VideoItem): Promise<unknown> =>
    api(`/history/${video.id}`, {
        method: 'POST',
        body: {
            ...aboutVideo(video),
            position: video.duration,
            playlist: (video as { playlist?: PlaylistPlay }).playlist,
            finished: true,
            left:     true,
        },
    });

/**
 * A video's three-dot menu: Play next and Add to queue (while a video is open), Save to Watch later, Save to playlist,
 * Mark as watched (or not), Save to device and Share, each only when the viewer can use it.
 *
 * @param {CardMenuProps} props The video, and whether it counts as watched
 *
 * @return {JSX.Element}
 */
export function CardMenu({ video, finished, onWatched }: CardMenuProps): JSX.Element {
    const { open, setOpen, ref: box } = usePopover();
    const [view, setView]             = useState<'actions' | 'playlists' | 'device'>('actions');
    const [done, setDone]             = useState<'later' | 'share' | 'next' | 'last' | null>(null);
    const [error, setError]           = useState('');
    const closing                     = useRef<ReturnType<typeof setTimeout>>(undefined);
    const canSave                     = isUser.value && !!setting('show.library');
    const canDownload                 = !!setting('playback.download') && !video.live && !video.upcoming;
    const canMark                     = keepsWatched() && !video.live && !video.upcoming;
    const toggle = () => {
        clearTimeout(closing.current);
        setView('actions');
        setDone(null);
        setError('');
        setOpen(!open);
    };
    const line = (where: 'next' | 'last') => {
        enqueue(video, where);
        finish(where);
    };
    const finish = (what: 'later' | 'share' | 'next' | 'last') => {
        setDone(what);
        clearTimeout(closing.current);
        closing.current = setTimeout(() => setOpen(false), DONE_SHOWN);
    };
    const saveForLater = async () => {
        setError('');

        try {
            await api(`/me/playlists/watch-later/items/${video.id}`, { method: 'PUT', body: aboutVideo(video) });
            finish('later');
        } catch (e) {
            setError((e as Error).message);
        }
    };
    const toggleWatched = async () => {
        setError('');

        try {
            await (finished ? api(`/history/${video.id}`, { method: 'DELETE' }) : markWatched(video));
            setOpen(false);
            onWatched(!finished);
        } catch (e) {
            setError((e as Error).message);
        }
    };
    const share = async () => {
        await copyText(shareLink(video.id));
        finish('share');
    };

    return (
        <div class="card-menu" ref={box}>
            <button
                class="icon-btn"
                onClick={toggle}
                aria-haspopup="menu"
                aria-expanded={open}
                title={t('watch.moreActions')}
                aria-label={t('watch.moreActions')}
            >
                <Svg d="more" />
            </button>
            {open && view === 'playlists' && <SaveMenu video={video} />}
            {open && view === 'device' && <DownloadMenu videoId={video.id} done={() => setOpen(false)} />}
            {open && view === 'actions' && (
                <div class="save-menu" role="menu" aria-label={t('watch.moreActions')}>
                    {/* Only with something on to play after. */}
                    {playerOpen.value && !video.upcoming && (
                        <>
                            <button class="save-row" role="menuitem" onClick={() => line('next')}>
                                <Svg d="playNext" />
                                {t(done === 'next' ? 'queue.added' : 'queue.playNext')}
                            </button>
                            <button class="save-row" role="menuitem" onClick={() => line('last')}>
                                <Svg d="queue" />
                                {t(done === 'last' ? 'queue.added' : 'queue.add')}
                            </button>
                        </>
                    )}
                    {canSave && setting('show.watchLater') !== false && (
                        <button class="save-row" role="menuitem" onClick={saveForLater}>
                            <Svg d="later" />
                            {done === 'later' ? t('library.savedToWatchLater') : t('library.saveToWatchLater')}
                        </button>
                    )}
                    {canSave && (
                        <button class="save-row" role="menuitem" onClick={() => setView('playlists')}>
                            <Svg d="bookmark" />
                            {t('library.saveDialog')}
                        </button>
                    )}
                    {canMark && (
                        <button class="save-row" role="menuitem" onClick={toggleWatched}>
                            <Svg d={finished ? 'unwatched' : 'watched'} />
                            {t(finished ? 'card.markUnwatched' : 'card.markWatched')}
                        </button>
                    )}
                    {canDownload && (
                        <button class="save-row" role="menuitem" onClick={() => setView('device')}>
                            <Svg d="download" />
                            {t('library.saveToDevice')}
                        </button>
                    )}
                    <button class="save-row" role="menuitem" onClick={share}>
                        <Svg d="share" />
                        {done === 'share' ? t('watch.linkCopied') : t('card.share')}
                    </button>
                    {error && <p class="error save-error">{error}</p>}
                </div>
            )}
        </div>
    );
}
