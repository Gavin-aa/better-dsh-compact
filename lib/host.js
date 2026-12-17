/**
 * better-dsh-compact/host — the package's exact-name Loader row.
 *
 * Why this row exists at all: `dsh-client-modules` resolves a browser half by
 * walking the active Loader rows and mapping each row **name** to a package
 * manifest. A row named `better-dsh-compact/presets` or `…/command` is a subpath
 * entry and is explicitly skipped (`src/index.ts`: "subpath entries (…/gateway)
 * land here — not a client row"), so the package's `dsh.client` declaration is
 * only reachable through a row named exactly `better-dsh-compact`.
 *
 * The engine itself cannot sit on that row: this row is mounted on the Host
 * plane, while compaction is a per-preset service inside each preset's isolated
 * `compaction` group. So the engine is exposed as `better-dsh-compact/engine`,
 * which the preset declarations mount, and this row carries the two things
 * that are profile-wide:
 *
 *   - the browser half's loadable manifest (`dsh.client`, `./client`), through
 *     the exact package name above;
 *   - the HTTP route the composer switch talks to (`/api/better-compact/…`),
 *     registered on the Host's own web server when the profile has one.
 *
 * @module better-dsh-compact/host
 */

import { createSwitchHandler, ROUTE_PREFIX } from './route.js'
import { sessionSwitches } from './switches.js'

/** Cordis plugin name shown in Loader diagnostics. */
export const name = 'better-dsh-compact'

/**
 * Mount the switch route on `ctx.webServer` whenever one is composed.
 *
 * Profiles without a web server (CLI, ACP) simply have no switch UI; the store
 * still answers its default, so automatic compaction works there unchanged.
 *
 * Registration is deliberately deferred through `ctx.inject(['webServer'])`
 * rather than read once during `apply()`: on a cold start this row can
 * activate before the web server service is ready, and a one-shot
 * `ctx.get('webServer')` would return `undefined`, skip the route forever, and
 * leave the composer pill stuck at HTTP 404 / 不可用. Dynamic injection also
 * remounts the route if the web server is replaced.
 *
 * @param {object} ctx - Host Cordis context.
 */
export function apply(ctx) {
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(
      () => webCtx.webServer.register({
        kind: 'prefix',
        path: ROUTE_PREFIX,
        handler: createSwitchHandler(sessionSwitches),
      }),
      'better-dsh-compact switch route',
    )
  })
}
