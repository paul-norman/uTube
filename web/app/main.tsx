import type { JSX }                                                    from 'preact';
import { render }                                                      from 'preact';
import { ErrorBoundary, LocationProvider, Route, Router, useLocation } from 'preact-iso';
import { useEffect, useRef }                                           from 'preact/hooks';
import { Layout }                                                      from './layout.tsx';
import { Account, Login, Setup }                                       from './pages/account.tsx';
import { Admin }                                                       from './pages/admin.tsx';
import { Channel, Playlist }                                           from './pages/channel.tsx';
import { ChannelsPage, HistoryPage, SubscriptionsPage }                from './pages/feeds.tsx';
import { Home, Results }                                               from './pages/home.tsx';
import { PlaylistsPage }                                               from './pages/library.tsx';
import { Settings }                                                    from './pages/settings.tsx';
import { Welcome }                                                     from './pages/welcome.tsx';
import { WatchHost, WatchRoute }                                       from './pages/watch.tsx';
import { t }                                                           from './i18n.ts';
import { installImageRetry }                                           from './image-retry.ts';
import { ApiError }                                                    from './api.ts';
import { instance, loadInstance, loadMe, me, meError }                 from './state.ts';
import { SpeakerBars }                                                 from './speakers.tsx';
import { ErrorBox }                                                    from './ui.tsx';
import { fromYouTubeUrl }                                              from './util.ts';

/**
 * /shorts/ID and youtu.be-style paths → the watch page.
 *
 * @return {null}
 */
function ShortsRedirect(): null {
    const { path, route } = useLocation();

    useEffect(() => route(`/watch?v=${path.split('/')[2] ?? ''}`, true), [path]);

    return null;
}

/**
 * Android's share sheet (see the web app manifest): a shared YouTube link opens here.
 *
 * @return {JSX.Element | null}
 */
function Share(): JSX.Element | null {
    const { query, route } = useLocation();
    const shared           = [query.url, query.text, query.title].filter(Boolean).join(' ');
    const link             = /https?:\/\/\S+/.exec(shared)?.[0] ?? shared.trim();
    const target           = fromYouTubeUrl(link);

    useEffect(() => {
        if (target) {
            route(target, true);
        }
    }, [target]);

    return target ? null : <p class="muted">{t('share.notYouTube')}</p>;
}

/**
 * The page for an address μTube doesn't have.
 *
 * @return {JSX.Element}
 */
function NotFound(): JSX.Element {
    return <p class="muted">{t('page.notFound')}</p>;
}

/**
 * The app: loads who the viewer is, then routes to each page inside the layout.
 *
 * @return {JSX.Element}
 */
function App(): JSX.Element {
    const { path, route, wasPush } = useLocation();
    const titledPath               = useRef('');

    // A new page starts with the plain title, before it renders: pages with a name of their own (a search, a video, a
    // channel...) then set theirs, and the rest no longer keep the last page's.
    if (titledPath.current !== path) {
        titledPath.current = path;
        document.title     = 'μTube';
    }

    useEffect(() => {
        if (instance.value?.setupRequired && path !== '/setup') {
            route('/setup', true);
        }
    }, [instance.value, path]);
    useEffect(() => {
        // Going back to a search, its page goes to where the viewer was.
        if (path !== '/results' || wasPush) {
            window.scrollTo(0, 0);
        }
    }, [path]);

    // Not an account, and guests aren't allowed: there's only signing in (or setting μTube up).
    if (!me.value && instance.value && meError.value instanceof ApiError && meError.value.status === 401) {
        return (
            <div class="shell">
                <main>{instance.value.setupRequired ? <Setup /> : <Login />}</main>
            </div>
        );
    }

    if (!me.value || !instance.value) {
        return <ErrorBox error={meError.value ?? new Error(t('error.network'))} retry={() => void load()} />;
    }

    if (me.value.welcome) {
        return (
            <Layout>
                <Welcome />
            </Layout>
        );
    }

    return (
        <Layout>
            <ErrorBoundary>
                <WatchHost />
                <SpeakerBars />
                <Router>
                    <Route path="/" component={Home} />
                    <Route path="/results" component={Results} />
                    <Route path="/watch" component={WatchRoute} />
                    <Route path="/shorts/:id" component={ShortsRedirect} />
                    <Route path="/channel/:id/:tab?" component={Channel} />
                    <Route path="/playlist" component={Playlist} />
                    <Route path="/feed/subscriptions" component={SubscriptionsPage} />
                    <Route path="/feed/channels" component={ChannelsPage} />
                    <Route path="/feed/history" component={HistoryPage} />
                    <Route path="/feed/playlists" component={PlaylistsPage} />
                    <Route path="/settings" component={Settings} />
                    <Route path="/login" component={Login} />
                    <Route path="/setup" component={Setup} />
                    <Route path="/account" component={Account} />
                    <Route path="/admin" component={Admin} />
                    <Route path="/share" component={Share} />
                    <Route default component={NotFound} />
                </Router>
            </ErrorBoundary>
        </Layout>
    );
}

/**
 * Loads who the viewer is and the server's state; if it can't be reached, the app says so and offers to try again.
 *
 * @return {Promise<void>}
 */
async function load(): Promise<void> {
    await Promise.all([loadMe(), loadInstance().catch(() => {})]);
}

// Installable app. The manifest link is added here, not in index.html: Bun's HTML bundler would
// try to bundle it as a file. The worker needs HTTPS (or localhost).
const manifestLink = Object.assign(document.createElement('link'), { rel: 'manifest', href: '/manifest.webmanifest' });

document.head.append(manifestLink);

if ('serviceWorker' in navigator && window.isSecureContext) {
    addEventListener('load', () => void navigator.serviceWorker.register('/sw.js').catch(() => {}));
}

installImageRetry();
await load();
render(
    <LocationProvider>
        <App />
    </LocationProvider>,
    document.getElementById('app')!,
);
