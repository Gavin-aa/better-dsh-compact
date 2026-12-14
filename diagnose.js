/**
 * better-dsh-compact/diagnose — write one JSON snapshot of what the Host
 * actually resolves, stage by stage.
 *
 * Why this exists: every failure so far was invisible. A Host row that throws
 * only reaches `ctx.logger`, which the desktop app does not persist, so the
 * difference between "the swap never ran", "the swap ran but re-registration
 * was rejected", and "the engine module failed to import" was unknowable.
 *
 * The snapshot is rewritten after every stage, so a hang or a deadlock still
 * leaves the stages that already finished on disk.
 *
 * It changes nothing: no service is provided, no declaration is updated.
 *
 * @module better-dsh-compact/diagnose
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

/** Cordis plugin name shown in Loader diagnostics. */
export const name = 'better-dsh-compact-diagnose'

/** Only the Loader tree is required; every other service is looked up softly. */
export const inject = ['loader']

/** Where the snapshot lands when the row config omits `outputFile`. */
const DEFAULT_OUTPUT = join(homedir(), '.dsh', 'better-compact-diagnose.json')

/** How long one stage may take before the snapshot records it as stuck. */
const STAGE_TIMEOUT_MS = 8000

/**
 * Settle with the promise result or reject after `ms`.
 *
 * @param {Promise<unknown>} promise - work to bound.
 * @param {number} ms - budget in milliseconds.
 * @returns {Promise<unknown>} the result, or a rejection naming the timeout.
 */
function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)),
  ])
}

/**
 * Describe one module specifier without throwing.
 *
 * @param {string} specifier - module specifier or absolute file URL.
 * @returns {Promise<object>} resolution, exports, and class surface.
 */
async function describeModule(specifier) {
  const record = { specifier }
  try {
    record.resolved = import.meta.resolve(specifier)
  } catch (error) {
    record.resolveError = String(error?.message ?? error)
  }
  try {
    const namespace = await withTimeout(import(specifier), STAGE_TIMEOUT_MS)
    record.exports = Object.keys(namespace)
    const exported = namespace.default
    record.defaultType = typeof exported
    if (typeof exported === 'function') {
      record.staticMembers = Object.getOwnPropertyNames(exported)
        .filter((key) => !['length', 'name', 'prototype'].includes(key))
      record.prototypeMembers = Object.getOwnPropertyNames(exported.prototype ?? {})
    }
  } catch (error) {
    record.importError = String(error?.message ?? error)
  }
  return record
}

/**
 * Mount the diagnostic row.
 *
 * @param {object} ctx - Host Cordis context.
 * @param {Record<string, unknown>} config - row configuration.
 */
export function apply(ctx, config = {}) {
  const outputFile = typeof config.outputFile === 'string' && config.outputFile.trim()
    ? config.outputFile.trim()
    : DEFAULT_OUTPUT

  const report = { at: new Date().toISOString(), node: process.version, stages: [] }

  const write = () => {
    try {
      mkdirSync(dirname(outputFile), { recursive: true })
      writeFileSync(outputFile, `${JSON.stringify(report, null, 2)}\n`)
    } catch (error) {
      try { ctx.logger?.warn?.(`better-dsh-compact diagnose write failed: ${String(error)}`) } catch { }
    }
  }

  const stage = async (label, work) => {
    report.stages.push(label)
    write()
    try {
      await work()
    } catch (error) {
      report[`${label}Error`] = String(error?.message ?? error)
    }
    write()
  }

  const collect = async () => {
    await stage('base', async () => {
      report.base = await describeModule('@deepseek-ai/dsh-compaction-basic')
    })

    await stage('engine', async () => {
      report.engine = await describeModule(new URL('./lib/index.js', import.meta.url).href)
    })

    await stage('revisions', async () => {
      // The Host keeps imported plugin modules in the ESM cache for the life of
      // the process, so an edited file does not reach the running code until a
      // restart. These constants are the only reliable proof of which revision
      // is loaded.
      const load = async (specifier) => {
        try {
          const namespace = await withTimeout(import(specifier), STAGE_TIMEOUT_MS)
          return namespace.REVISION ?? null
        } catch (error) {
          return `error: ${String(error?.message ?? error)}`
        }
      }
      report.revisions = {
        engine: await load(new URL('./lib/index.js', import.meta.url).href),
        command: await load(new URL('./lib/command.js', import.meta.url).href),
      }
    })

    await stage('declarations', async () => {
      report.declarations = [...ctx.loader.entries()]
        .filter((entry) => entry.options?.name === '@deepseek-ai/dsh-agent-preset')
        .map((entry) => {
          const plugins = entry.options?.config?.plugins
          const serialized = JSON.stringify(plugins ?? [])
          return {
            entryId: entry.id,
            presetId: entry.options?.config?.id,
            pluginCount: Array.isArray(plugins) ? plugins.length : null,
            hasOurRow: serialized.includes('better-dsh-compact'),
            hasBaseRow: serialized.includes('dsh-compaction-basic'),
            fiberState: entry.fiber?.state ?? null,
          }
        })
    })

    await stage('roster', async () => {
      const presets = (() => {
        try { return ctx.get('agentPresets') } catch { return undefined }
      })()
      if (presets === undefined) {
        report.rosterError = 'agentPresets service is not available in this context'
        return
      }
      report.roster = await withTimeout(presets.list(), STAGE_TIMEOUT_MS)
    })

    await stage('client', async () => {
      const clientModules = (() => {
        try { return ctx.get('clientModules') } catch { return undefined }
      })()
      if (clientModules === undefined) {
        report.clientError = 'clientModules service is not available in this context'
        return
      }
      const graph = clientModules.graph()
      const serialized = JSON.stringify(graph ?? null)
      report.client = {
        hasOurs: serialized.includes('better-dsh-compact'),
        bytes: serialized.length,
        // The graph is large; keep only the package identities for the report.
        ids: [...new Set(serialized.match(/"(?:id|package|name)":"([^"]+)"/g) ?? [])]
          .slice(0, 80),
      }
    })

    report.done = true
    write()
  }

  ctx.effect(() => {
    void collect().catch((error) => {
      report.fatal = String(error?.stack ?? error)
      write()
    })
    return () => { }
  }, 'better-dsh-compact.diagnose')
}
