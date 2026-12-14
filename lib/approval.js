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
  const note = items.find(item => item?.id === NOTE_QUESTION_ID)

  const selected = Array.isArray(decision?.selected) ? decision.selected : []
  const custom = typeof decision?.custom === 'string' ? decision.custom.trim() : ''
  const declined = selected.includes(DECLINE_LABEL)
    && !selected.includes(APPROVAL_LABEL)
    && custom === ''

  const reminder = firstNonEmpty([
    typeof note?.custom === 'string' ? note.custom : '',
    ...(Array.isArray(note?.selected) ? note.selected : []),
    // Typing into the decision question instead of choosing a label reads as
    // "yes, and here is what matters": the composer sends it as `custom`.
    custom,
  ])

  if (declined) return { decision: 'decline', hint: undefined, reason: 'declined' }
  const proceeded = selected.includes(APPROVAL_LABEL) || custom !== ''
  return {
    decision: 'proceed',
    hint: reminder === undefined ? undefined : truncate(reminder, NOTE_MAX_CHARS),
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
