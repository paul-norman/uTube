import type { JSX }              from 'preact';
import { useRoute, useLocation } from 'preact-iso';

import { api, q, type Channel as ChannelT, type Page, type PlaylistItem } from '../api.ts';

import { dayOfList } from '../days.ts';

import { t }               from '../i18n.ts';
import { isUser, setting } from '../state.ts';

import { Avatar, ErrorBox, ItemList, RichText, Spinner } from '../ui.tsx';

import { useAsync }        from '../util.ts';
import { SubscribeButton } from '../subscribe.tsx';

import { DayPage } from './days.tsx';

import { MyPlaylistPage, myPlaylistId, SavePlaylistButton } from './library.tsx';

/**
 * A channel's page: header, subscribe button and tabs.
 *
 * @return {JSX.Element}
 */
export function Channel(): JSX.Element {
    const { params } = useRoute();
    const { query }  = useLocation();
    const id         = decodeURIComponent(params.id ?? '');
    const search     = (query.query ?? '').trim(); // as in YouTube's addresses: /channel/…/search?query=
    const {
        data: ch,
        error,
        loading,
        reload,
    } = useAsync(() => api<ChannelT>(`/channels/${id.startsWith('@') ? id : q(id)}`), [id]);

    if (error) {
        return <ErrorBox error={error} retry={reload} />;
    }

    if (loading || !ch) {
        return <Spinner />;
    }

    const tab = params.tab && ch.tabs.includes(params.tab as never) ? params.tab : ch.tabs[0];

    document.title = `${ch.name} - μTube`;

    return (
        <div class="page">
            <div class="channel-head">
                <Avatar src={ch.avatar} size={120} />
                <div>
                    <h1>{ch.name}</h1>
                    <div class="muted">{[ch.handle, ch.subscribers].filter(Boolean).join(' • ')}</div>
                    {ch.description && setting<string>('show.description') !== 'hidden' && (
                        <p class="channel-desc">
                            <RichText text={ch.description.split('\n')[0]!.slice(0, 200)} />
                        </p>
                    )}
                    {isUser.value && setting('show.subscriptions') && <SubscribeButton channelId={ch.id} />}
                </div>
            </div>
            <nav class="tabs">
                {ch.tabs.map((tb) => (
                    <a key={tb} href={`/channel/${ch.id}/${tb}`} class={tb === tab && !search ? 'on' : ''}>
                        {t(`channel.tab.${tb}`)}
                    </a>
                ))}
                {ch.search && <ChannelSearch key={search} id={ch.id} text={search} />}
            </nav>
            {search ? (
                <ChannelResults key={search} id={ch.id} text={search} />
            ) : tab ? (
                <ChannelTab key={tab} id={ch.id} tab={tab} />
            ) : (
                <p class="muted">{t('channel.nothing')}</p>
            )}
        </div>
    );
}

/**
 * The search box at the end of a channel's tabs.
 *
 * @param {{ id: string; text: string }} props The channel's ID, and what's been searched for
 *
 * @return {JSX.Element}
 */
function ChannelSearch({ id, text }: { id: string; text: string }): JSX.Element {
    const { route } = useLocation();
    const onSubmit = (e: Event) => {
        e.preventDefault();

        const value = String(new FormData(e.target as HTMLFormElement).get('query') ?? '').trim();

        route(value ? `/channel/${id}/search?query=${q(value)}` : `/channel/${id}`);
    };

    return (
        <form class="channel-search" role="search" onSubmit={onSubmit}>
            <input
                type="search"
                name="query"
                defaultValue={text}
                placeholder={t('channel.search')}
                aria-label={t('channel.search')}
                enterkeyhint="search"
            />
        </form>
    );
}

/**
 * What a search of a channel found.
 *
 * @param {{ id: string; text: string }} props The channel's ID, and what to look for
 *
 * @return {JSX.Element}
 */
function ChannelResults({ id, text }: { id: string; text: string }): JSX.Element {
    const { data, error, reload } = useAsync(() => api<Page>(`/channels/${id}/search?q=${q(text)}`), [id, text]);

    if (error) {
        return <ErrorBox error={error} retry={reload} />;
    }

    if (!data) {
        return <Spinner />;
    }

    return (
        <ItemList
            first={data}
            layout="row"
            more={(n) => `/channels/${id}/search?next=${q(n)}`}
            empty={t('channel.searchNothing', { text })}
        />
    );
}

/**
 * One of a channel's tabs.
 *
 * @param {{ id: string; tab: string }} props The channel's ID and the tab
 *
 * @return {JSX.Element}
 */
function ChannelTab({ id, tab }: { id: string; tab: string }): JSX.Element {
    const { data, error, loading, reload } = useAsync(() => api<Page>(`/channels/${id}/${tab}`), [id, tab]);

    if (error) {
        return <ErrorBox error={error} retry={reload} />;
    }

    if (loading || !data) {
        return <Spinner />;
    }

    return <ItemList first={data} more={(n) => `/channels/${id}/${tab}?next=${q(n)}`} />;
}

/**
 * The playlist page: one of the viewer's own (`my-…`) or a YouTube playlist.
 *
 * @return {JSX.Element}
 */
export function Playlist(): JSX.Element {
    const { query } = useLocation();
    const mine      = myPlaylistId(query.list);

    const day = dayOfList(query.list);

    if (day) {
        return <DayPage key={day} date={day} />;
    }

    return mine ? <MyPlaylistPage key={mine} id={mine} /> : <YouTubePlaylist />;
}

/**
 * A YouTube playlist: its header and videos.
 *
 * @return {JSX.Element}
 */
function YouTubePlaylist(): JSX.Element {
    const { query } = useLocation();
    const id        = query.list ?? '';
    const { data, error, loading, reload } = useAsync(
        () => api<Page & Omit<PlaylistItem, 'type'> & { description?: string }>(`/playlists/${q(id)}`),
        [id],
    );

    if (error) {
        return <ErrorBox error={error} retry={reload} />;
    }

    if (loading || !data) {
        return <Spinner />;
    }

    document.title = `${data.title} - μTube`;

    return (
        <div class="page playlist-page">
            <div class="playlist-head">
                <h1>{data.title}</h1>
                <div class="muted">
                    {data.channel?.name && <a href={`/channel/${data.channel.id}`}>{data.channel.name}</a>}
                    {data.channel?.name && data.videoCount && ' • '}
                    {data.videoCount}
                </div>
                {data.items.some((i) => i.type === 'video') && (
                    <div class="playlist-actions">
                        <a
                            class="pill play-all"
                            href={`/watch?v=${data.items.find((i) => i.type === 'video')!.id}&list=${q(id)}`}
                        >
                            {t('playlist.playAll')}
                        </a>
                        {isUser.value && !!setting('show.library') && <SavePlaylistButton key={id} id={id} />}
                    </div>
                )}
                {data.description && setting<string>('show.description') !== 'hidden' && (
                    <p>
                        <RichText text={data.description} />
                    </p>
                )}
            </div>
            <ItemList first={data} layout="compact" list={id} more={(n) => `/playlists/${q(id)}?next=${q(n)}`} />
        </div>
    );
}
