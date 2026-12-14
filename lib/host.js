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
 * `compaction` group. So the exact-name row stays inert and the engine is
 * exposed as `better-dsh-compact/engine`, which the preset declarations mount.
 *
 * It also gives the client scan the live `internal/plugin` emission it listens
 * for, which is what makes the browser half appear without a restart.
 *
 * @module better-dsh-compact/host
 */

/** Cordis plugin name shown in Loader diagnostics. */
export const name = 'better-dsh-compact'

/**
 * Mount nothing: this row exists for package resolution, not for behaviour.
 */
export function apply() {}
