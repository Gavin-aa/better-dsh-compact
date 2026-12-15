/**
 * Per-session automatic-compaction switch.
 *
 * One boolean per session id, defaulting to ON. A session that has never been
 * touched is not stored at all: only an explicit "off" (or an explicit "on"
 * after a previous "off" is cleared) leaves a record, so the file stays tiny
 * and an unknown session is always the default.
 *
 * The store is plugin-owned preference data, not conversation state: it never
 * enters the session log and never changes what the model sees.
 *
 * Both the engine (which reads it on every automatic pass) and the Host row
 * behind the composer switch (which serves reads and writes over HTTP) import
 * this module. Node caches one module instance per resolved URL, so they share
 * the same in-memory map; writes go through a temp file + rename so a crash
 * mid-write cannot leave half a JSON document behind.
 *
 * @module better-dsh-compact/switches
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** What an unrecorded session gets: automatic compaction is on. */
export const DEFAULT_AUTO_COMPACT = true

/** Longest session id the store accepts, and the route validates against. */
export const MAX_SESSION_ID_LENGTH = 200

/**
 * Where the switch file lives.
 *
 * `DSH_HOME` wins when the host was started with it; otherwise `<home>/.dsh`,
 * the same directory the run log is written to. Read at call time so a test
 * can point `DSH_HOME` at a temp directory before the first access.
 *
 * @returns {string} absolute path of `better-compact-sessions.json`.
 */
export function defaultSwitchesFile() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.length > 0
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'better-compact-sessions.json')
}

/**
 * Validate a session id arriving from a request or from the engine.
 *
 * @param {unknown} value - candidate id.
 * @returns {boolean} true for a non-empty printable string within the limit.
 */
export function isValidSessionId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_SESSION_ID_LENGTH
    && !/[\u0000-\u001f\u007f]/.test(value)
}

/**
 * Create one switch store.
 *
 * @param {object} [options] - store options.
 * @param {() => string} [options.file] - resolves the backing file on demand.
 * @param {(message: string) => void} [options.warn] - sink for persistence problems.
 * @returns {{ isAutoEnabled: (sessionId: string) => boolean, setAuto: (sessionId: string, enabled: boolean) => boolean, knownOff: () => string[], file: () => string }}
 *   the store.
 */
export function createSessionSwitches(options = {}) {
  const file = typeof options.file === 'function' ? options.file : defaultSwitchesFile
  const warn = typeof options.warn === 'function' ? options.warn : () => {}
  /** @type {Map<string, boolean>} explicit overrides only (auto === false). */
  const overrides = new Map()
  let loaded = false

  function load() {
    if (loaded) return
    loaded = true
    let text
    try {
      text = readFileSync(file(), 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') warn(`better-dsh-compact: cannot read ${file()}: ${error?.message ?? error}`)
      return
    }
    try {
      const parsed = JSON.parse(text)
      const sessions = parsed?.sessions
      if (sessions === null || typeof sessions !== 'object') return
      for (const [id, entry] of Object.entries(sessions)) {
        if (!isValidSessionId(id)) continue
        if (typeof entry?.auto === 'boolean') overrides.set(id, entry.auto)
      }
    } catch (error) {
      warn(`better-dsh-compact: ignoring unreadable ${file()}: ${error?.message ?? error}`)
    }
  }

  function persist() {
    const sessions = {}
    for (const [id, auto] of overrides) sessions[id] = { auto }
    const text = `${JSON.stringify({ version: 1, sessions }, null, 2)}\n`
    const target = file()
    mkdirSync(dirname(target), { recursive: true })
    const temp = `${target}.${process.pid}.tmp`
    writeFileSync(temp, text, 'utf8')
    renameSync(temp, target)
  }

  return {
    /**
     * @param {string} sessionId - session to ask about.
     * @returns {boolean} whether automatic compaction is on for it.
     */
    isAutoEnabled(sessionId) {
      load()
      return overrides.get(sessionId) ?? DEFAULT_AUTO_COMPACT
    },

    /**
     * Record a new value. Setting the default removes the override instead of
     * writing it. A failure to persist rolls the in-memory change back and
     * throws, so the caller (and the switch in the page) never reports a state
     * the next process start would forget.
     *
     * @param {string} sessionId - session to change.
     * @param {boolean} enabled - wanted value.
     * @returns {boolean} the stored value.
     */
    setAuto(sessionId, enabled) {
      if (!isValidSessionId(sessionId)) throw new Error('better-dsh-compact: invalid session id')
      if (typeof enabled !== 'boolean') throw new Error('better-dsh-compact: switch value must be a boolean')
      load()
      const had = overrides.has(sessionId)
      const previous = overrides.get(sessionId)
      if ((overrides.get(sessionId) ?? DEFAULT_AUTO_COMPACT) === enabled) return enabled
      if (enabled === DEFAULT_AUTO_COMPACT) overrides.delete(sessionId)
      else overrides.set(sessionId, enabled)
      try {
        persist()
      } catch (error) {
        if (had) overrides.set(sessionId, previous)
        else overrides.delete(sessionId)
        throw new Error(`better-dsh-compact: could not save the switch: ${error?.message ?? error}`)
      }
      return enabled
    },

    /** @returns {string[]} session ids explicitly switched off. */
    knownOff() {
      load()
      return [...overrides.entries()].filter(([, auto]) => auto === false).map(([id]) => id)
    },

    /** @returns {string} the backing file path. */
    file,
  }
}

/** Process-wide store shared by the engine and the Host route. */
export const sessionSwitches = createSessionSwitches({
  warn: message => console.warn(message),
})
