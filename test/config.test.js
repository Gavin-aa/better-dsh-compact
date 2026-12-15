import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveOwnConfig, splitConfig } from '../lib/index.js'

test('splitConfig hands the base engine only its own keys', () => {
  const { base, own } = splitConfig({
    thresholdRatio: 0.3,
    retainRatio: 0.02,
    maxTokens: 20000,
    targetRatio: 18,
    minSummaryTokens: 1500,
  })
  assert.deepEqual(base, { thresholdRatio: 0.3, retainRatio: 0.02, maxTokens: 20000 })
  assert.deepEqual(own, { targetRatio: 18, minSummaryTokens: 1500 })
})

test('splitConfig tolerates missing configuration', () => {
  const { base, own } = splitConfig(undefined)
  assert.deepEqual(base, {})
  assert.deepEqual(own, {})
})

test('resolveOwnConfig applies defaults', () => {
  assert.deepEqual(resolveOwnConfig({}), {
    targetRatio: 18,
    minSummaryTokens: 1200,
    askBeforeCompact: false,
    askTimeoutMs: 60_000,
    declineCooldownMs: 60_000,
    runLog: true,
    stallTimeoutMs: 60_000,
    firstTokenTimeoutMs: 180_000,
    stallRetries: 2,
  })
})

test('resolveOwnConfig rejects a ratio outside [15, 20]', () => {
  assert.throws(() => resolveOwnConfig({ targetRatio: 12 }), /targetRatio .* in \[15, 20\]/)
  assert.throws(() => resolveOwnConfig({ targetRatio: 25 }), /targetRatio .* in \[15, 20\]/)
  assert.throws(() => resolveOwnConfig({ targetRatio: '18' }), /targetRatio/)
})

test('resolveOwnConfig accepts the ratio bounds', () => {
  assert.equal(resolveOwnConfig({ targetRatio: 15 }).targetRatio, 15)
  assert.equal(resolveOwnConfig({ targetRatio: 20 }).targetRatio, 20)
})

test('resolveOwnConfig rejects an unusable budget floor', () => {
  assert.throws(() => resolveOwnConfig({ minSummaryTokens: 100 }), /minSummaryTokens/)
  assert.throws(() => resolveOwnConfig({ minSummaryTokens: 1200.5 }), /minSummaryTokens/)
})
