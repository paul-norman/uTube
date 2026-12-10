// /api/v1/admin/server: Windows desktop mode's Server section (port, other devices, start with Windows). Only mounted
// in desktop mode; elsewhere these come from the command line. See docs/api.md.
import { Hono }                                     from 'hono';
import { AccountError }                             from '../accounts/store.ts';
import { parseServerSettings, ServerSettingsError } from '../desktop/server-settings.ts';
import type { DesktopControl }                      from '../desktop/server-settings.ts';
import { requireAdmin, type AppEnv }                from './auth.ts';

/**
 * The Server section's routes.
 *
 * @param {DesktopControl} desktop What the section can see and change
 *
 * @return {Hono<AppEnv>}
 */
export function createDesktopRoutes(desktop: DesktopControl): Hono<AppEnv> {
    const api = new Hono<AppEnv>();

    api.get('/admin/server', (c) => {
        requireAdmin(c);

        return c.json(desktop.state());
    });

    api.patch('/admin/server', async (c) => {
        requireAdmin(c);

        let body: unknown;

        try {
            body = await c.req.json();
        } catch {
            throw new AccountError('expected a JSON object');
        }

        const { autostart, ...rest } = (body ?? {}) as Record<string, unknown>;

        if (autostart !== undefined && typeof autostart !== 'boolean') {
            throw new AccountError('autostart must be true or false');
        }

        try {
            return c.json(desktop.update(parseServerSettings(rest), autostart as boolean | undefined));
        } catch (err) {
            if (err instanceof ServerSettingsError) {
                throw new AccountError(err.message);
            }

            throw err;
        }
    });

    return api;
}
