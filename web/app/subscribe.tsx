// The Subscribe button: below a video, on a channel's page, and on channels in lists (search results, say).
import type { JSX }            from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { api }                 from './api.ts';
import { t }                   from './i18n.ts';

/**
 * Subscribes to or unsubscribes from a channel (signed-in viewers only).
 *
 * @param {{ channelId: string }} props The channel's ID
 *
 * @return {JSX.Element}
 */
export function SubscribeButton({ channelId }: { channelId: string }): JSX.Element {
    const [state, setState] = useState<boolean | null>(null);
    const [busy, setBusy]   = useState(false);

    useEffect(() => {
        let stop = false;

        setState(null); // the last channel's says nothing about this one
        api<{ subscribed: boolean }>(`/subscriptions/${channelId}`).then(
            (r) => !stop && setState(r.subscribed),
            () => {},
        );

        return () => {
            stop = true;
        };
    }, [channelId]);

    const toggle = async () => {
        setBusy(true);

        try {
            await api(`/subscriptions/${channelId}`, { method: state ? 'DELETE' : 'PUT' });
            setState(!state);
        } finally {
            setBusy(false);
        }
    };

    return (
        <button class={`subscribe ${state ? 'on' : ''}`} disabled={busy || state === null} onClick={toggle}>
            {state ? t('watch.subscribed') : t('watch.subscribe')}
        </button>
    );
}
