/**
 * better-dsh-compact/approval — the pre-compaction conversation with the user.
 *
 * Phase 2 turns an automatic compaction from a silent event into a decision:
 * before an automatic pass, the session asks two questions in one card — whether
 * to compact now, and what the summarizer should be reminded of. Both answers are
 * optional; a timeout, a missing UI, or an unanswerable caller falls back to
 * compacting without a note, because refusing to compact is what overflows the
 * window.
 *
 * This module is deliberately pure: it builds the questions and reads the
 * answer, so the policy can be tested without a Cordis context.
 *
 * @module better-dsh-compact/approval
 */

/** Question id carrying the compact/skip decision. */
export const APPROVAL_QUESTION_ID = 'compact-decision'

/** Question id carrying the free-form reminder for the summarizer. */
export const NOTE_QUESTION_ID = 'compact-note'

/** Option label that agrees to compact now. */
export const APPROVAL_LABEL = '现在压缩'

/** Option label that postpones compaction. */
export const DECLINE_LABEL = '稍后再说'

/** Longest reminder accepted from the user, in characters. */
export const NOTE_MAX_CHARS = 2000

/** Default wait for the optional note prompt of a manual `/better-compact`. */
export const DEFAULT_NOTE_TIMEOUT_MS = 60_000

/**
 * Render a token count the way the rest of the surface does.
 *
 * @param {number} tokens - approximate token count.
 * @returns {string} human-readable count.
 */
export function formatTokens(tokens) {
  if (!Number.isFinite(tokens) || tokens <= 0) return '未知'
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}k`
  return String(Math.round(tokens))
}

/**
 * Build the single request that asks both questions at once.
 *
 * One request means one timeout and one card: the composer already walks several
 * questions in sequence, so asking twice would double the time the turn blocks.
 *
 * @param {object} [context] - optional sizing facts shown with the question.
 * @param {number} [context.regionTokens] - tokens the summarizer would read.
 * @param {number} [context.thresholdTokens] - pressure threshold that was crossed.
 * @returns {object[]} questions for `ctx.userQuestions.ask()`.
 */
export function buildApprovalQuestions(context = {}) {
  const detail = describePressure(context)
  return [
    {
      id: APPROVAL_QUESTION_ID,
      header: '上下文压缩',
      question: '上下文已达到压缩阈值，现在压缩一次吗？',
      ...detail === undefined ? {} : { detail },
      options: [
        { label: APPROVAL_LABEL, description: '立刻压缩较早的历史，保留最近的内容' },
        { label: DECLINE_LABEL, description: '这一轮先不压缩，稍后再次询问' },
      ],
      multiSelect: false,
    },
    {
      id: NOTE_QUESTION_ID,
      header: '给压缩的提醒',
      question: '想提醒压缩 agent 什么？（可留空，直接选“跳过”）',
      detail: '这段备注会原样进入本次摘要指令，用于保住你关心的细节。',
    },
  ]
}

/**
 * Build the one optional-note question shown after a manual `/better-compact`.
 *
 * The options list is deliberately absent: the generic question UI renders a
 * free-text field with its built-in Skip action. Typing a reminder and
 * submitting carries it into this compaction; skipping compacts immediately
 * with no note. There is no "compact or later" choice here because the user
 * already asked for compaction by running the command.
 *
 * @returns {object[]} one question for `ctx.userQuestions.ask()`.
 */
export function buildManualNoteQuestions() {
  return [
    {
      id: NOTE_QUESTION_ID,
      header: '给压缩的提醒',
      question: '想给摘要器留一句提醒吗？输入后提交即可；不需要备注就选“跳过”，会立即压缩。',
      detail: '这段备注会原样进入本次摘要指令，用来保住你关心的细节。',
    },
  ]
}

/**
 * Ask for the optional note after `/better-compact`, without holding the
 * command hostage: no UI, a timeout, or a failing question provider falls back
 * to compacting without a note. Only cancellation of the invoking command is
 * reported back so the caller can stop instead of compacting.
 *
 * This helper takes an explicit timeout; `/better-compact` passes the engine's
 * configured `askTimeoutMs` when available, otherwise this default.
 *
 * @param {object} request - prompt inputs.
 * @param {object} request.ctx - command context, for `get('userQuestions')`.
 * @param {object} request.agent - agent owning the compaction.
 * @param {AbortSignal} [request.signal] - invoking command's cancellation signal.
 * @param {number} [request.timeoutMs] - prompt deadline in milliseconds.
 * @returns {Promise<{hint?: string, reason: string, cancelled?: true}>} outcome.
 */
export async function askForNote({ ctx, agent, signal, timeoutMs = DEFAULT_NOTE_TIMEOUT_MS }) {
  const service = typeof ctx?.get === 'function' ? ctx.get('userQuestions') : undefined
  if (service === undefined || typeof service.ask !== 'function') {
    return { hint: undefined, reason: 'no-service' }
  }
  if (signal?.aborted === true) return { hint: undefined, reason: 'cancelled', cancelled: true }

  const timeout = AbortSignal.timeout(timeoutMs)
  const askSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  try {
    const answer = await raceWithAbort(service.ask({
      questions: buildManualNoteQuestions(),
      agent,
      signal: askSignal,
    }), askSignal)
    const hint = readNoteAnswer(answer)
    return { hint, reason: hint === undefined ? 'skipped' : 'answered' }
  } catch (error) {
    if (signal?.aborted === true) return { hint: undefined, reason: 'cancelled', cancelled: true }
    const reason = timeout.aborted ? 'timeout' : 'error'
    try {
      ctx.logger?.warn?.(
        `better-dsh-compact: manual note prompt ${reason}; compacting without a note: `
        + `${error instanceof Error ? error.message : String(error)}`,
      )
    } catch { /* telemetry must never block the manual compaction */ }
    return { hint: undefined, reason }
  }
}

/**
 * Settle with `promise`, or reject as soon as `signal` aborts.
 *
 * `UserQuestionService.ask()` adds no deadline of its own, so racing the ask
 * against our timeout signal makes the manual prompt's deadline real even if
 * the provider ignores the abort. The rejection handler stays attached, so an
 * abandoned ask cannot later surface as an unhandled rejection.
 *
 * @param {Promise<unknown>} promise - pending ask.
 * @param {AbortSignal} signal - timeout and cancellation.
 * @returns {Promise<unknown>} answer or abort rejection.
 */
function raceWithAbort(promise, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => { reject(signal.reason ?? new Error('better-dsh-compact: note prompt ended')) }
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/**
 * Read the optional reminder out of one answer envelope.
 *
 * @param {object|undefined} answer - `{ answers: [...] }` from `ask()`.
 * @returns {string|undefined} the trimmed, length-capped reminder, if any.
 */
export function readNoteAnswer(answer) {
  const items = Array.isArray(answer?.answers) ? answer.answers : []
  const note = items.find(item => item?.id === NOTE_QUESTION_ID)
  const reminder = firstNonEmpty([
    typeof note?.custom === 'string' ? note.custom : '',
    ...(Array.isArray(note?.selected) ? note.selected : []),
  ])
  return reminder === undefined ? undefined : truncate(reminder, NOTE_MAX_CHARS)
}

/**
 * Describe the pressure that triggered this decision, when the numbers exist.
 *
 * @param {object} context - sizing facts.
 * @returns {string|undefined} one sentence, or nothing when unpriced.
 */
function describePressure(context) {
  const parts = []
  if (Number.isFinite(context.regionTokens) && context.regionTokens > 0) {
    parts.push(`这次要读取约 ${formatTokens(context.regionTokens)} tokens`)
  }
  if (Number.isFinite(context.thresholdTokens) && context.thresholdTokens > 0) {
    parts.push(`阈值是 ${formatTokens(context.thresholdTokens)} tokens`)
  }
  return parts.length === 0 ? undefined : `${parts.join('，')}，压缩后无法恢复原文。`
}

/**
 * Read the user's decision out of one answer envelope.
 *
 * Absence is meaningful: a skipped question, an aborted ask, or an answer that
 * names neither option all fall back to `proceed`, so an unattended session keeps
 * compacting and never overflows because nobody was at the keyboard.
 *
 * @param {object|undefined} answer - `{ answers: [...] }` from `ask()`.
 * @returns {{decision: 'proceed'|'decline', hint: string|undefined, reason: string}}
 *   the decision, the trimmed reminder, and which branch produced it.
 */
export function readApproval(answer) {
  const items = Array.isArray(answer?.answers) ? answer.answers : []
  const decision = items.find(item => item?.id === APPROVAL_QUESTION_ID)

  const selected = Array.isArray(decision?.selected) ? decision.selected : []
  const custom = typeof decision?.custom === 'string' ? decision.custom.trim() : ''
  const declined = selected.includes(DECLINE_LABEL)
    && !selected.includes(APPROVAL_LABEL)
    && custom === ''

  // Typing into the decision question instead of choosing a label reads as
  // "yes, and here is what matters": the composer sends it as `custom`.
  const reminder = readNoteAnswer(answer) ?? firstNonEmpty([custom])

  if (declined) return { decision: 'decline', hint: undefined, reason: 'declined' }
  const proceeded = selected.includes(APPROVAL_LABEL) || custom !== ''
  return {
    decision: 'proceed',
    hint: reminder,
    reason: proceeded ? 'confirmed' : 'unanswered',
  }
}

/**
 * Pick the first value that survives trimming.
 *
 * @param {string[]} candidates - values in preference order.
 * @returns {string|undefined} the first non-empty value.
 */
function firstNonEmpty(candidates) {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue
    const trimmed = candidate.trim()
    if (trimmed.length > 0) return trimmed
  }
  return undefined
}

/**
 * Cut a string to a maximum length, marking the cut.
 *
 * @param {string} text - source text.
 * @param {number} max - maximum characters kept.
 * @returns {string} the original or the truncated form.
 */
function truncate(text, max) {
  if (text.length <= max) return text
  return `${text.slice(0, max)}…（已截断）`
}
