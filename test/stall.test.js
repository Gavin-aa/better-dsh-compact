/**
 * Tests for the summarization stall policy.
 *
 * The policy decides two things the engine cannot afford to get wrong: never
 * retry a turn the user cancelled, and always retry a stream that died on its own
 * — the second case is what a stalling proxy actually produces.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { describeStream, retryDelayMs, shouldRetrySummary } from '../lib/stall.js'
import { resolveOwnConfig } from '../lib/index.js'

const failure = (code, message = 'boom') => Object.assign(new Error(message), code === undefined ? {} : { code })

describe('shouldRetrySummary', () => {
  it('never retries a caller cancellation', () => {
    const verdict = shouldRetrySummary({
      error: failure('ABORTED'),
      callerAborted: true,
      attempt: 0,
      maxRetries: 2,
    })
    assert.equal(verdict.retry, false)
    assert.equal(verdict.reason, 'caller-aborted')
  })

  it('retries our own stall watchdog, which produced nothing', () => {
    const verdict = shouldRetrySummary({ error: failure(undefined), stalled: true, attempt: 0, maxRetries: 2 })
    assert.equal(verdict.retry, true)
    assert.equal(verdict.reason, 'stalled')
  })

  it('retries an abort nobody asked for, because that is the transport dying', () => {
    assert.equal(shouldRetrySummary({ error: failure('ABORTED'), attempt: 0, maxRetries: 2 }).retry, true)
    assert.equal(shouldRetrySummary({ error: new Error('Request was aborted'), attempt: 0, maxRetries: 2 }).retry, true)
  })

  it('retries timeout and transport failures', () => {
    for (const code of ['TIMEOUT', 'TRANSPORT', 'SERVER', 'RATE_LIMIT']) {
      assert.equal(shouldRetrySummary({ error: failure(code), attempt: 0, maxRetries: 2 }).retry, true, code)
    }
  })

  it('does not retry a permanent failure', () => {
    for (const code of ['UNSUPPORTED_CONTENT', 'MAX_TOKENS', 'AUTH']) {
      const verdict = shouldRetrySummary({ error: failure(code), attempt: 0, maxRetries: 2 })
      assert.equal(verdict.retry, false, code)
      assert.match(verdict.reason, /^permanent:/)
    }
  })

  it('does not retry an unclassified error without an abort message', () => {
    assert.equal(shouldRetrySummary({ error: new Error('bad request shape'), attempt: 0, maxRetries: 2 }).retry, false)
  })

  it('stops after the configured number of retries', () => {
    const facts = { error: failure('TIMEOUT'), maxRetries: 2 }
    assert.equal(shouldRetrySummary({ ...facts, attempt: 1 }).retry, true)
    const last = shouldRetrySummary({ ...facts, attempt: 2 })
    assert.equal(last.retry, false)
    assert.equal(last.reason, 'exhausted')
  })
})

describe('retryDelayMs', () => {
  it('starts short, grows, and stays capped', () => {
    assert.equal(retryDelayMs(0), 0)
    assert.equal(retryDelayMs(1), 2_000)
    assert.equal(retryDelayMs(3), 6_000)
    assert.equal(retryDelayMs(99), 15_000)
  })
})

describe('describeStream', () => {
  it('reports time to first chunk, gaps, and duration', () => {
    const described = describeStream({
      startedAt: Date.now() - 1_000,
      firstChunkAt: Date.now() - 700,
      chunks: 12,
      maxGapMs: 512.4,
    })
    assert.equal(described.chunks, 12)
    assert.equal(described.maxGapMs, 512)
    assert.ok(described.ttftMs >= 290 && described.ttftMs <= 320)
    assert.ok(described.durationMs >= 990)
  })

  it('reports no time to first chunk when nothing arrived', () => {
    const described = describeStream({ startedAt: Date.now(), firstChunkAt: null, chunks: 0, maxGapMs: 0 })
    assert.equal(described.ttftMs, null)
    assert.equal(described.chunks, 0)
  })
})

describe('stall configuration', () => {
  it('defaults to a long first-token wait, a shorter stream gap, and two retries', () => {
    const resolved = resolveOwnConfig({})
    assert.equal(resolved.firstTokenTimeoutMs, 180_000)
    assert.equal(resolved.stallTimeoutMs, 60_000)
    assert.equal(resolved.stallRetries, 2)
    assert.ok(resolved.firstTokenTimeoutMs > resolved.stallTimeoutMs)
  })

  it('rejects an unusable silence window and a runaway retry count', () => {
    assert.throws(() => resolveOwnConfig({ stallTimeoutMs: 1_000 }), /stallTimeoutMs.*>= 5000/)
    assert.throws(() => resolveOwnConfig({ firstTokenTimeoutMs: 1_000 }), /firstTokenTimeoutMs.*>= 10000/)
    assert.throws(() => resolveOwnConfig({ stallRetries: 9 }), /stallRetries.*\[0, 5\]/)
    assert.throws(() => resolveOwnConfig({ stallRetries: -1 }), /stallRetries/)
  })
})
