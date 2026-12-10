import type { JSX }       from 'preact';
import { useState }       from 'preact/hooks';
import { useLocation }    from 'preact-iso';
import { api }            from '../api.ts';
import { fmtDate, t, tj } from '../i18n.ts';

import { instance, loadInstance, loadMe, me } from '../state.ts';

import { ErrorBox, Spinner } from '../ui.tsx';
import { useAsync }          from '../util.ts';

/** A form's state: the last error, whether it's being sent, and its submit handler. */
interface FormState {
    error:    string;
    busy:     boolean;
    onSubmit: (e: Event) => Promise<void>;
}

/**
 * A form's error and busy state, and a submit handler that reads its fields.
 *
 * @param {(f: FormData) => Promise<void>} submit Sends the form's data; throws to show an error
 *
 * @return {FormState}
 */
function useForm(submit: (f: FormData) => Promise<void>): FormState {
    const [error, setError] = useState('');
    const [busy, setBusy]   = useState(false);
    const onSubmit = async (e: Event) => {
        e.preventDefault();
        setBusy(true);
        setError('');

        try {
            await submit(new FormData(e.target as HTMLFormElement));
        } catch (x) {
            setError((x as Error).message);
        } finally {
            setBusy(false);
        }
    };

    return { error, busy, onSubmit };
}

/**
 * The username field. Phone keyboards would otherwise capitalise, autocorrect and predict it as if it were a word,
 * replacing what was typed. `autoCorrect` is spelt so on purpose: Preact then sets the HTML attribute, whereas
 * `autocorrect` goes to the browser's true / false property, where "off" counts as true.
 *
 * @param {{ autofocus?: boolean }} props Whether it takes the focus when the page opens
 *
 * @return {JSX.Element}
 */
function UsernameInput({ autofocus = false }: { autofocus?: boolean }): JSX.Element {
    return (
        <input
            name="username"
            placeholder={t('login.username')}
            autocomplete="username"
            autocapitalize="none"
            autoCorrect="off"
            spellcheck={false}
            required
            autofocus={autofocus}
        />
    );
}

/**
 * The sign-in page.
 *
 * @return {JSX.Element}
 */
export function Login(): JSX.Element {
    const { route } = useLocation();
    const { error, busy, onSubmit } = useForm(async (f) => {
        await api('/auth/login', {
            method: 'POST',
            body:   { username: f.get('username'), password: f.get('password') },
        });
        await loadMe();
        route('/');
    });

    return (
        <form class="box" onSubmit={onSubmit}>
            <h1>{t('login.title')}</h1>
            <UsernameInput autofocus />
            <input
                name="password"
                type="password"
                placeholder={t('login.password')}
                autocomplete="current-password"
                required
            />
            <button class="primary" disabled={busy}>
                {t('login.title')}
            </button>
            {error && <p class="error">{error}</p>}
            <p class="muted small">{t('login.note')}</p>
        </form>
    );
}

/**
 * First-run setup: create the first admin with the code from the log.
 *
 * @return {JSX.Element}
 */
export function Setup(): JSX.Element {
    const { route, query } = useLocation();
    // Windows desktop mode opens this page with the code already in the address.
    const code             = query.code ?? '';
    const { error, busy, onSubmit } = useForm(async (f) => {
        await api('/setup', {
            method: 'POST',
            body: {
                setupCode:   f.get('code'),
                username:    f.get('username'),
                password:    f.get('password'),
                displayName: f.get('displayName') || undefined,
            },
        });
        await Promise.all([loadMe(), loadInstance()]);
        route('/admin');
    });

    if (instance.value && !instance.value.setupRequired) {
        return <p class="muted">{t('setup.done')}</p>;
    }

    return (
        <form class="box" onSubmit={onSubmit}>
            <h1>{t('setup.title')}</h1>
            <p class="muted">{t('setup.intro')}</p>
            <input
                name="code"
                placeholder={t('setup.code')}
                autocomplete="off"
                defaultValue={code}
                required
                autofocus={!code}
            />
            <UsernameInput autofocus={!!code} />
            <input name="displayName" placeholder={t('setup.displayName')} />
            <input
                name="password"
                type="password"
                placeholder={t('setup.password')}
                autocomplete="new-password"
                minLength={8}
                required
            />
            <button class="primary" disabled={busy}>
                {t('setup.create')}
            </button>
            {error && <p class="error">{error}</p>}
        </form>
    );
}

/** One of the viewer's signed-in browsers or device tokens. */
interface SessionRow {
    id:         number;
    kind:       'web' | 'device';
    name:       string;
    createdAt:  number;
    lastUsedAt: number;
    current?:   boolean;
}

/**
 * The viewer's account: display name, password, signed-in browsers and device tokens.
 *
 * @return {JSX.Element}
 */
export function Account(): JSX.Element {
    const sessions                = useAsync(() => api<SessionRow[]>('/me/sessions'), []);
    const [token, setToken]       = useState<string>();
    const [pwStatus, setPwStatus] = useState('');
    const pw = useForm(async (f) => {
        await api('/me/password', {
            method: 'POST',
            body:   { currentPassword: f.get('current'), newPassword: f.get('new') },
        });
        setPwStatus(t('account.passwordChanged'));
        sessions.reload();
    });
    const device = useForm(async (f) => {
        const r = await api<{ token: string }>('/me/devices', { method: 'POST', body: { name: f.get('name') } });

        setToken(r.token);
        sessions.reload();
    });
    const revoke = async (id: number) => {
        await api(`/me/sessions/${id}`, { method: 'DELETE' });
        sessions.reload();
    };
    const user = me.value?.user;

    if (!user) {
        return <p class="muted">{t('account.signInFirst')}</p>;
    }

    return (
        <div class="narrow">
            <h1 class="page-title">{t('account.title')}</h1>
            <p>
                <strong>{user.displayName}</strong>{' '}
                <span class="muted">
                    @{user.username} · {t(`role.${user.role}`)}
                </span>
            </p>

            <section class="panel">
                <h2>{t('account.changePassword')}</h2>
                <form class="inline-form" onSubmit={pw.onSubmit}>
                    <input
                        name="current"
                        type="password"
                        placeholder={t('account.currentPassword')}
                        autocomplete="current-password"
                        required
                    />
                    <input
                        name="new"
                        type="password"
                        placeholder={t('account.newPassword')}
                        autocomplete="new-password"
                        minLength={8}
                        required
                    />
                    <button disabled={pw.busy}>{t('account.change')}</button>
                </form>
                {(pw.error || pwStatus) && <p class={pw.error ? 'error' : 'muted'}>{pw.error || pwStatus}</p>}
            </section>

            <section class="panel">
                <h2>{t('account.sessions')}</h2>
                {sessions.error ? (
                    <ErrorBox error={sessions.error} />
                ) : !sessions.data ? (
                    <Spinner />
                ) : (
                    <ul class="rows">
                        {sessions.data.map((s) => (
                            <li key={s.id}>
                                <span>
                                    {s.kind === 'device' ? '📱 ' : '🌐 '}
                                    {s.name}
                                    {s.current && <span class="tag">{t('account.thisBrowser')}</span>}
                                </span>
                                <span class="muted small">
                                    {t('account.lastUsed', { when: fmtDate(s.lastUsedAt) })}
                                </span>
                                {!s.current && (
                                    <button class="link" onClick={() => revoke(s.id)}>
                                        {t('nav.signOut')}
                                    </button>
                                )}
                            </li>
                        ))}
                    </ul>
                )}
                <h3>{t('account.addDevice')}</h3>
                <p class="muted small">{t('account.deviceNote')}</p>
                <form class="inline-form" onSubmit={device.onSubmit}>
                    <input name="name" placeholder={t('account.deviceName')} required />
                    <button disabled={device.busy}>{t('account.createToken')}</button>
                </form>
                {device.error && <p class="error">{device.error}</p>}
                {token && (
                    <p class="notice">
                        {tj('account.token', { token: <code class="token">{token}</code> })}
                    </p>
                )}
            </section>
        </div>
    );
}
