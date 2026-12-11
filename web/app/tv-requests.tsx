// The banner that lets a TV in: a TV asking to be signed in as an account (see src/http/tv-routes.ts) shows here, at
// the top of every page, for that account and for admins, with its code and Allow / Deny.
import type { JSX }            from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { api }                 from './api.ts';
import { t }                   from './i18n.ts';
import { me }                  from './state.ts';

/** How often to look for TVs waiting, while the page is shown (ms): whoever sets a TV up is there, waiting too. */
const POLL_MS = 5000;

/** A TV waiting to be allowed, as the server describes it. */
interface TvRequest {
    id:   string;
    /** Shown on the TV too, to tell TVs apart. */
    code: string;
    /** What the TV calls itself. */
    name: string;
    user: { id: number; displayName: string };
}

/**
 * The TVs waiting to be allowed as the viewer's account (or any account, for admins), each with Allow and Deny.
 *
 * @return {JSX.Element | null}
 */
export function TvRequests(): JSX.Element | null {
    const signedIn                = me.value?.kind === 'user';
    const [requests, setRequests] = useState<TvRequest[]>([]);

    useEffect(() => {
        if (!signedIn) {
            setRequests([]);

            return;
        }

        let stopped = false;
        const look = async () => {
            if (document.visibilityState !== 'visible') {
                return;
            }

            try {
                const r = await api<{ requests: TvRequest[] }>('/tv/requests');

                if (!stopped) {
                    setRequests(r.requests);
                }
            } catch {
                // A missed look is retried at the next one.
            }
        };
        const timer = setInterval(() => void look(), POLL_MS);

        void look();
        document.addEventListener('visibilitychange', look);

        return () => {
            stopped = true;
            clearInterval(timer);
            document.removeEventListener('visibilitychange', look);
        };
    }, [signedIn]);

    /** Drops an answered request from the banner, without waiting for the next look. */
    const drop = (id: string) => setRequests((rs) => rs.filter((x) => x.id !== id));

    if (!requests.length) {
        return null;
    }

    return (
        <div class="tv-requests">
            {requests.map((r) => (
                <TvRequestRow key={r.id} request={r} onDone={() => drop(r.id)} />
            ))}
        </div>
    );
}

/**
 * One TV waiting: its code, a name to give it, and Allow / Deny.
 *
 * @param {{ request: TvRequest; onDone: () => void }} props The request, and what to do once it's answered
 *
 * @return {JSX.Element}
 */
function TvRequestRow({ request, onDone }: { request: TvRequest; onDone: () => void }): JSX.Element {
    const [name, setName]   = useState(request.name);
    const [busy, setBusy]   = useState(false);
    const [error, setError] = useState('');
    const answer = async (allow: boolean) => {
        setBusy(true);
        setError('');

        try {
            await api(`/tv/requests/${encodeURIComponent(request.id)}`, { method: 'POST', body: { allow, name } });
            onDone();
        } catch (e) {
            setError((e as Error).message);
            setBusy(false);
        }
    };

    return (
        <div class="notice tv-request" role="alert">
            <p>{t('tvLink.asks', { name: request.user.displayName, code: request.code })}</p>
            <div class="tv-request-actions">
                <label>
                    {t('tvLink.name')}
                    <input
                        type="text"
                        value={name}
                        maxLength={64}
                        onInput={(e) => setName((e.target as HTMLInputElement).value)}
                    />
                </label>
                <button class="primary" disabled={busy} onClick={() => void answer(true)}>
                    {t('tvLink.allow')}
                </button>
                <button disabled={busy} onClick={() => void answer(false)}>
                    {t('tvLink.deny')}
                </button>
            </div>
            {error && <p class="error">{error}</p>}
        </div>
    );
}
