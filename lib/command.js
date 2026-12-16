/**
 * better-dsh-compact/command — `/better-compact`, the note-taking sibling of
 * the shipped `/compact`.
 *
 * The shipped command stays registered and untouched: it is argument-free by
 * design (`Usage: /compact (no arguments)`) and it is the entry point every DSH
 * surface already knows, so a path that cannot break stays available.
 *
 * Both commands drive the same backend — the preset's `compaction` group
 * provides this project's engine — so the only behavioural difference is the
 * optional note, which reaches the summarizer through `compactWithNote` on the
 * engine. With no inline note the command asks one optional-reminder question
 * through the same user-question surface as automatic compaction; skipping,
 * timing out, or having no question service still compacts without a note.
 *
 * Command errors are matched by string rather than `instanceof`, because the
 * branded error class would come from whichever copy of
 * `@deepseek-ai/dsh-compaction` this package resolves, which is not necessarily
 * the one the Host throws.
 *
 * @module better-dsh-compact/command
 */

import { DEFAULT_NOTE_TIMEOUT_MS, askForNote } from './approval.js'

/** Cordis plugin name shown in Loader diagnostics. */
export const name = 'better-dsh-compact-command'

/**
 * Source revision of this module, reported by `better-dsh-compact/diagnose`.
 *
 * The Host imports plugin modules once and keeps them in the ESM cache, so an
 * edited file does not reach the running process until a restart. This constant
 * is how the diagnostic proves which revision is actually loaded.
 */
export const REVISION = 4

/** The command registry and the compaction seam, both in this realm. */
export const inject = ['commands', 'compaction']

/** Identity recorded for every `/better-compact` execution. */
const DEFINITION_ID = 'better-dsh-compact/command'

/** Failure texts, mirroring the shipped `/compact` wording. */
const FAILURES = {
  busy: 'Compaction is unavailable because this process has an active compaction, or the agent is not idle.',
  cancelled: 'Compaction cancelled.',
  changed: 'The history selected for compaction changed before it could be replaced. The attempt is recorded in the session log.',
  summary: 'Compaction could not produce a useful summary. The attempt is recorded in the session log.',
  commit: 'Compaction did not finish cleanly; some session history may have changed. Inspect the current session state before retrying.',
  persistence: 'Compaction finished, but the session could not be saved.',
}

/**
 * Run one manual compaction, optionally carrying the user's note.
 *
 * An inline argument wins as the note. With no argument, the command prompts
 * once for an optional reminder: typing and submitting uses it; skipping or a
 * 60-second timeout compacts immediately without a note. A missing question
 * service (CLI/headless) also compacts directly. Only cancellation of the
 * command itself stops before compaction.
 *
 * @param {object} ctx - context carrying the compaction seam and user questions.
 * @param {object} invocation - the command invocation.
 * @returns {Promise<object>} the command result.
 */
export async function executeCompact(ctx, invocation) {
  let note = invocation.rawInput.trim()
  if (note.length === 0) {
    const configured = ctx.compaction?.segmented?.askTimeoutMs
    const timeoutMs = Number.isInteger(configured) && configured > 0
      ? configured
      : DEFAULT_NOTE_TIMEOUT_MS
    const prompted = await askForNote({
      ctx,
      agent: invocation.agent,
      signal: invocation.signal,
      timeoutMs,
    })
    if (prompted.cancelled === true) return { kind: 'error', text: 'Compaction cancelled.' }
    note = prompted.hint ?? ''
  }
  const engine = ctx.compaction
  try {
    const result = typeof engine.compactWithNote === 'function'
      ? await engine.compactWithNote(invocation.agent, note, invocation.signal, invocation.commandId)
      : await engine.compactNow(invocation.agent, invocation.signal, invocation.commandId)
    if (result === null) return { kind: 'success', text: 'No compactable history yet.' }
    const withNote = note.length > 0 ? ' with your note' : ''
    const headline = `Compacted ${result.shadowedSeqs.length} history items (~${result.shadowedTokenCount} tokens)${withNote}.`
    // The Web UI renders the expandable compaction card only for a command named
    // exactly `compact`, and a generic command row is expandable only through its
    // result text. Returning the checkpoint here is what makes this row openable.
    const summary = typeof engine.lastSummaryFor === 'function'
      ? engine.lastSummaryFor(invocation.agent.session.id)
      : undefined
    return {
      kind: 'success',
      text: summary === undefined || summary.trim().length === 0 ? headline : `${headline}\n\n${summary}`,
      sourceEventSeq: result.summarySeq,
    }
  } catch (error) {
    if (invocation.signal.aborted) return { kind: 'error', text: 'Compaction cancelled.' }
    const text = typeof error?.code === 'string' ? FAILURES[error.code] : undefined
    if (text !== undefined) return { kind: 'error', text }
    throw error
  }
}

/**
 * Register `/compact` with the optional note.
 *
 * @param {object} ctx - context carrying the command registry and the seam.
 */
export function apply(ctx) {
  const active = new Set()
  const handler = (invocation) => {
    const operation = executeCompact(ctx, invocation)
    active.add(operation)
    const retire = () => { active.delete(operation) }
    // Both branches retire without rethrowing, so the derived observer promise
    // cannot become an unhandled mirror of an expected handler rejection.
    void operation.then(retire, retire)
    return operation
  }

  ctx.effect(function* () {
    // Yield drain before registration: composite teardown is LIFO, so no new
    // invocation can enter while already-started handler promises quiesce.
    yield async () => { await Promise.allSettled(active) }
    yield ctx.commands.register({
      definitionId: DEFINITION_ID,
      name: 'better-compact',
      description: 'Compact older conversation history, with an optional note for the summarizer',
      input: { hint: 'Optional note for the summarizer' },
      handler,
    })
  }, 'better-dsh-compact command lifecycle')
}
