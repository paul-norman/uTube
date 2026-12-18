// The three-dot menu on a video in any list: save it, download it or copy its link without opening it.
import type { JSX }             from 'preact';
import { useRef, useState }     from 'preact/hooks';
import { api, type VideoItem }  from './api.ts';
import { t }                    from './i18n.ts';
import { Svg }                  from './layout.tsx';
import { DownloadMenu }         from './pages/download.tsx';
import { aboutVideo, SaveMenu } from './pages/library.tsx';
import { isUser, setting }      from './state.ts';
import { usePopover }           from './ui.tsx';
import { copyText, shareLink }  from './util.ts';

/** How long a finished action's tick shows before the menu closes (ms). */
const DONE_SHOWN = 1200;

/**
 * A video's three-dot menu: Save to Watch later, Save to playlist, Save to device and Share, each only when the viewer
 * can use it.
 *
 * @param {{ video: VideoItem }} props The video, as the list has it
 *
 * @return {JSX.Element}
 */
export function CardMenu({ video }: { video: VideoItem }): JSX.Element {
    const { open, setOpen, ref: box } = usePopover();
    const [view, setView]             = useState<'actions' | 'playlists' | 'device'>('actions');
    const [done, setDone]             = useState<'later' | 'share' | null>(null);
    const [error, setError]           = useState('');
    const closing                     = useRef<ReturnType<typeof setTimeout>>(undefined);
    const canSave                     = isUser.value && !!setting('show.library');
    const canDownload                 = !!setting('playback.download') && !video.live && !video.upcoming;
    const toggle = () => {
        clearTimeout(closing.current);
        setView('actions');
        setDone(null);
        setError('');
        setOpen(!open);
    };
    const finish = (what: 'later' | 'share') => {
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
