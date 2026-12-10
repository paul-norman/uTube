// The Download menu below a video: a quality as MP4, or the sound alone. The file comes from
// μTube (which fetches it from YouTube); the browser saves it like any other download.
import type { JSX } from 'preact';
import { api }      from '../api.ts';
import { t }        from '../i18n.ts';
import { Svg }      from '../layout.tsx';

import { ErrorBox, Spinner, usePopover } from '../ui.tsx';

import { useAsync } from '../util.ts';

/** One way to download a video, as the API describes it. */
interface DownloadOption {
    id:           string;
    kind:         'video' | 'audio';
    ext:          string;
    codec:        'h264' | 'av1' | 'aac' | 'opus';
    height?:      number;
    fps?:         number;
    size:         number;
    recommended?: boolean;
}

/**
 * An option's name: its quality ("1080p60"), or "Sound only".
 *
 * @param {DownloadOption} o The option
 *
 * @return {string}
 */
const labelOf = (o: DownloadOption): string =>
    o.kind === 'audio' ? t('download.audioOnly') : `${o.height}p${o.fps ? o.fps : ''}`;

/**
 * An option's details: container, codec and size ("MP4 · H.264 · 120 MB").
 *
 * @param {DownloadOption} o The option
 *
 * @return {string}
 */
const detailOf = (o: DownloadOption): string =>
    [
        o.ext === 'm4a' ? 'M4A' : o.ext === 'webm' ? 'WebM' : 'MP4',
        t(`download.codec.${o.codec}`),
        t('download.size', { mb: Math.max(1, Math.round(o.size / 1e6)) }),
    ].join(' · ');

/**
 * The download button beside a video, which opens the download menu.
 *
 * @param {{ videoId: string }} props The video's ID
 *
 * @return {JSX.Element}
 */
export function DownloadButton({ videoId }: { videoId: string }): JSX.Element {
    const { open, setOpen, ref } = usePopover();

    return (
        <div class="save" ref={ref}>
            <button
                class={`pill icon-pill ${open ? 'on' : ''}`}
                onClick={() => setOpen(!open)}
                aria-haspopup="menu"
                aria-expanded={open}
                title={t('download.button')}
                aria-label={t('download.title')}
            >
                <Svg d="download" />
            </button>
            {open && <DownloadMenu videoId={videoId} done={() => setOpen(false)} />}
        </div>
    );
}

/**
 * The ways a video can be downloaded, each a link that starts the download.
 *
 * @param {{ videoId: string; done: () => void }} props The video's ID, and what to call once a download starts
 *
 * @return {JSX.Element}
 */
function DownloadMenu({ videoId, done }: { videoId: string; done: () => void }): JSX.Element {
    const { data, error, reload } = useAsync(() => api<DownloadOption[]>(`/api/v0/download/${videoId}`), [videoId]);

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

    if (!data.length) {
        return (
            <div class="save-menu">
                <p class="muted save-title">{t('download.none')}</p>
            </div>
        );
    }

    const rec  = data.find((o) => o.recommended);
    const rest = data.filter((o) => o !== rec);
    const item = (o: DownloadOption, label = labelOf(o)) => (
        <a
            key={o.id}
            class="save-row download-row"
            href={`/api/v0/download/${videoId}/${o.id}`}
            download
            onClick={() => setTimeout(done, 100)}
            role="menuitem"
        >
            <span class="download-label">{label}</span>
            <span class="muted small">{detailOf(o)}</span>
        </a>
    );

    return (
        <div class="save-menu download-menu" role="menu" aria-label={t('download.title')}>
            <div class="save-title">{t('download.title')}</div>
            {rec && item(rec, t('download.recommended', { label: labelOf(rec) }))}
            {rest.filter((o) => o.kind === 'video').map((o) => item(o))}
            <div class="menu-line" />
            {rest.filter((o) => o.kind === 'audio').map((o) => item(o))}
        </div>
    );
}
