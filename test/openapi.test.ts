import { expect, test }     from 'bun:test';
import { AccountStore }     from '../src/accounts/store.ts';
import { openDatabase }     from '../src/db/db.ts';
import { createApp }        from '../src/http/app.ts';
import { documentedRoutes } from '../src/http/openapi.ts';
import { HistoryStore }     from '../src/history/history.ts';
import { LibraryStore }     from '../src/library/library.ts';

test('every /api/v1 route is in the OpenAPI description, and nothing else is', () => {
    const db   = openDatabase(':memory:');
    const stub = { status: () => ({}) } as never;
    const app = createApp({
        service:   stub,
        minters:   stub,
        store:     new AccountStore(db),
        setup:     { code: null },
        content:   stub,
        images:    stub,
        community: stub,
        subs:      stub,
        history:   new HistoryStore(db),
        library:   new LibraryStore(db),
        speakers:  stub,
        sessions:  stub,
        links:     stub,
        // As in Windows desktop mode, so its routes are there too.
        desktop:   stub,
    });
    const actual = new Set<string>();

    for (const r of app.routes) {
        if (!r.path.startsWith('/api/v1/') || r.method === 'ALL' || r.path === '/api/v1/openapi.json') {
            continue;
        }

        const path = r.path
            .slice('/api/v1'.length)
            .replace(/:host\{[^}]+\}\/\*/, '{host}/{path}')
            .replace(/:(\w+)(\{[^}]*\})?/g, '{$1}');

        actual.add(`${r.method} ${path}`);
    }

    expect([...actual].sort()).toEqual(documentedRoutes().sort());
});
