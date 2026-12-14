/**
 * better-dsh-compact/stall — deciding what a stalled summarization means.
 *
 * A provider's stream idle timeout is a last-resort fuse, and it is measured in
 * minutes: the shipped default is 300 s of continuous silence. On a proxy that
 * stalls (no first token, or a dead gap mid-stream) that fuse burns five minutes
 * of a turn before anything is decided.
 *
 * This module owns the cheaper judgement: our own stall watchdog aborts a silent
 * stream far earlier, and this policy says which failures are worth another
 * attempt. It is pure so the decision can be tested without a Context.
 *
 * @module better-dsh-compact/stall
 */

/** Failure codes worth another summarization attempt. */
const RETRYABLE_CODES = new Set(['TIMEOUT', 'TRANSPORT', 'ABORTED', 'SERVER', 'RATE_LIMIT'])

/**
 * Decide whether one failed summarization attempt should be repeated.
 *
 * A caller cancellation is final: the turn or the compaction was aborted, so
 * retrying would fight the user. A stall we detected ourselves is the opposite —
 * nothing was produced, the prefix cache is still warm, and another attempt costs
 * only the wait.
 *
 * @param {object} facts - what happened during the attempt.
 * @param {object} [facts.error] - the thrown failure, if any.
 * @param {boolean} [facts.stalled] - whether our idle watchdog aborted the stream.
 * @param {boolean} [facts.callerAborted] - whether the caller's signal was already aborted.
 * @param {number} [facts.attempt] - zero-based attempt index that just failed.
 * @param {number} [facts.maxRetries] - retries allowed after the first attempt.
 * @returns {{retry: boolean, reason: string}} the verdict and why.
 */
export function shouldRetrySummary(facts) {
  const attempt = Number.isInteger(facts?.attempt) ? facts.attempt : 0
  const maxRetries = Number.isInteger(facts?.maxRetries) ? facts.maxRetries : 0
  if (facts?.callerAborted === true) return { retry: false, reason: 'caller-aborted' }
  if (attempt >= maxRetries) return { retry: false, reason: 'exhausted' }
  if (facts?.stalled === true) return { retry: true, reason: 'stalled' }
  const code = typeof facts?.error?.code === 'string' ? facts.error.code : undefined
  const message = typeof facts?.error?.message === 'string' ? facts.error.message : ''
  if (code === undefined) {
    // An abort nobody asked for is the transport dying, which is exactly the
    // failure a flaky proxy produces. The caller's own cancellation was already
    // ruled out above.
    if (/abort/i.test(message)) return { retry: true, reason: 'transport-aborted' }
    return { retry: false, reason: 'unclassified' }
  }
  if (code === 'ABORTED') return { retry: true, reason: 'transport-aborted' }
  if (RETRYABLE_CODES.has(code)) return { retry: true, reason: code.toLowerCase() }
  return { retry: false, reason: `permanent:${code}` }
}

/**
 * Delay before the next attempt: short, capped, and growing.
 *
 * A stall is not rate limiting, so the wait stays small — the point is to get a
 * fresh request in flight, not to back off a busy server.
 *
 * @param {number} attempt - zero-based attempt index that just failed.
 * @returns {number} milliseconds to wait.
 */
export function retryDelayMs(attempt) {
  return Math.min(2_000 * Math.max(0, attempt), 15_000)
}

/**
 * Summarize one attempt's stream behaviour for the run log.
 *
 * Time to first chunk is the number that separates "the server was thinking" from
 * "nothing ever arrived"; the longest gap shows a mid-stream death.
 *
 * @param {object} stats - raw counters collected while streaming.
 * @param {number} stats.startedAt - epoch milliseconds before the request.
 * @param {number|null} stats.firstChunkAt - epoch milliseconds of the first chunk.
 * @param {number} stats.chunks - chunks received.
 * @param {number} stats.maxGapMs - longest silence between chunks.
 * @returns {{ttftMs: number|null, chunks: number, maxGapMs: number, durationMs: number}}
 *   rounded measurements.
 */
export function describeStream(stats) {
  const endedAt = Date.now()
  return {
    ttftMs: stats.firstChunkAt === null ? null : stats.firstChunkAt - stats.startedAt,
    chunks: stats.chunks,
    maxGapMs: Math.round(stats.maxGapMs),
    durationMs: endedAt - stats.startedAt,
  }
}
