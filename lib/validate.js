/**
 * Output validation for better-dsh-compact.
 *
 * Pure module: no DSH imports. Format problems are reported as warnings rather
 * than failures — re-running a large summarization call costs far more than the
 * formatting loss it would recover.
 *
 * @module better-dsh-compact/validate
 */

import { SECTION_HEADINGS } from './prompt.js'

/** Default heuristic token estimate for a plain text string. */
function defaultEstimate(text) {
  return Math.ceil(text.length / 4)
}

/**
 * Smallest checkpoint size for which the 70/30 PROCESS split is judged.
 *
 * Below it, a fixed-size ANCHORS block legitimately dominates the output.
 */
const MEANINGFUL_CHECKPOINT_TOKENS = 1200

/**
 * Split model output into the three section bodies by heading position.
 *
 * Missing headings yield an empty body; everything after the last present
 * heading belongs to that section.
 *
 * @param {string} text - complete model output.
 * @returns {{ events: string, process: string, anchors: string, positions: number[] }} split bodies.
 */
function splitSections(text) {
  const positions = SECTION_HEADINGS.map(heading => text.indexOf(heading))
  /**
   * Read one section, heading included, up to the next heading in order.
   *
   * Including the heading makes the three sections partition the text exactly,
   * so their sizes sum to the measured total.
   */
  const bodyAfter = (index) => {
    const start = positions[index]
    if (start === -1) return ''
    const later = positions
      .filter((position, other) => other > index && position !== -1 && position >= start)
    const to = later.length === 0 ? text.length : Math.min(...later)
    return text.slice(start, to)
  }
  return {
    events: bodyAfter(0),
    process: bodyAfter(1),
    anchors: bodyAfter(2),
    positions,
  }
}

/**
 * Validate one summarization output.
 *
 * @param {string} text - model output text.
 * @param {object} options - validation options.
 * @param {number} options.budget - the budget the instruction stated.
 * @param {number} options.maxTokens - the call's output cap.
 * @param {(text: string) => number} [options.estimateTokens] - token estimator.
 * @returns {object} validation report consumed by telemetry.
 * @throws {Error} when the text is empty.
 */
export function validateSummary(text, { budget, maxTokens, estimateTokens = defaultEstimate }) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new Error('better-dsh-compact: summarization produced empty text')
  }

  const warnings = []
  const sections = splitSections(text)
  const present = sections.positions.map(position => position !== -1)
  const [hasEvents, hasProcess, hasAnchors] = present

  SECTION_HEADINGS.forEach((heading, index) => {
    if (!present[index]) warnings.push(`missing:${heading.slice(3)}`)
  })

  let order = 'ok'
  if (!present.every(Boolean)) {
    order = 'missing'
  } else {
    const [events, process, anchors] = sections.positions
    if (!(events < process && process < anchors)) {
      order = 'flipped'
      warnings.push('order:flipped')
    }
  }

  const eventsTokens = estimateTokens(sections.events.trim())
  const processTokens = estimateTokens(sections.process.trim())
  const anchorsTokens = estimateTokens(sections.anchors.trim())
  const estimatedTokens = estimateTokens(text.trim())
  const sectionedTokens = processTokens + eventsTokens + anchorsTokens
  const processShare = sectionedTokens === 0 ? 0 : processTokens / sectionedTokens

  // ANCHORS carries a roughly fixed amount of text, so on a short checkpoint it
  // legitimately outweighs PROCESS. Only judge the split once the output is
  // large enough for the 70/30 expectation to be meaningful.
  if (hasProcess && sectionedTokens >= MEANINGFUL_CHECKPOINT_TOKENS && processShare < 0.6) {
    warnings.push('process-share')
  }

  if (estimatedTokens > Math.floor(maxTokens * 1.2)) {
    warnings.push('over-budget')
  }

  const hasUserTurn = /(^|\n)\s*[-*]\s*User:/m.test(sections.process)
  if (hasProcess && !hasUserTurn) warnings.push('no-user-turn')

  const hasCoreThesis = /Core thesis/i.test(sections.anchors)
  const hasConstraints = /Constraints/i.test(sections.anchors)
  const hasRejected = /Rejected approaches/i.test(sections.anchors)
  if (hasAnchors && !hasCoreThesis) warnings.push('no-core-thesis')
  if (hasAnchors && !hasConstraints) warnings.push('no-constraints')
  if (hasAnchors && !hasRejected) warnings.push('no-rejected')

  return {
    hasEvents,
    hasProcess,
    hasAnchors,
    order,
    hasUserTurn,
    hasCoreThesis,
    hasConstraints,
    hasRejected,
    estimatedTokens,
    processTokens,
    eventsTokens,
    anchorsTokens,
    processShare,
    budget,
    warnings,
  }
}
