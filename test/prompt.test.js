import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CHECKPOINT_PREAMBLE,
  TARGET_RATIO_MAX,
  TARGET_RATIO_MIN,
  buildInstruction,
  computeBudget,
  frameSummary,
} from '../lib/prompt.js'

test('computeBudget targets the configured ratio', () => {
  const { budget, ratio } = computeBudget({
    regionTokens: 300_000, targetRatio: 18, minSummaryTokens: 1200, maxTokens: 20_000,
  })
  assert.equal(budget, 16_666)
  assert.ok(Math.abs(ratio - 18) < 0.01)
})

test('computeBudget clamps to the floor for a small region', () => {
  const { budget } = computeBudget({
    regionTokens: 10_000, targetRatio: 18, minSummaryTokens: 1200, maxTokens: 20_000,
  })
  assert.equal(budget, 1200)
})

test('computeBudget clamps to 90% of the token cap', () => {
  const { budget } = computeBudget({
    regionTokens: 1_000_000, targetRatio: 18, minSummaryTokens: 1200, maxTokens: 20_000,
  })
  assert.equal(budget, 18_000)
})

test('computeBudget never budgets more than the region can shrink to', () => {
  // A region smaller than the quality floor: the floor would ask for a summary
  // larger than the content it replaces, which the backend rejects with
  // "summary is not smaller than the shadowed content".
  const { budget } = computeBudget({
    regionTokens: 237, targetRatio: 18, minSummaryTokens: 1200, maxTokens: 20_000,
  })
  assert.equal(budget, 71)
  assert.ok(budget < 237)
})

test('computeBudget leaves the floor intact while the region can afford it', () => {
  const { budget } = computeBudget({
    regionTokens: 5_000, targetRatio: 18, minSummaryTokens: 1200, maxTokens: 20_000,
  })
  assert.equal(budget, 1200)
})

test('ratio bounds are the documented ones', () => {
  assert.equal(TARGET_RATIO_MIN, 15)
  assert.equal(TARGET_RATIO_MAX, 20)
})

test('buildInstruction interpolates the budget and states the three sections', () => {
  const text = buildInstruction({ budget: 16_666 })
  assert.ok(text.includes('at most 16666 tokens'))
  assert.ok(text.includes('## EVENTS'))
  assert.ok(text.includes('## PROCESS'))
  assert.ok(text.includes('## ANCHORS'))
  assert.ok(text.includes('One sentence per event'))
  assert.ok(text.includes('Every turn since the last compaction'))
  assert.ok(text.includes('keep the original wording verbatim'))
  assert.ok(text.includes('at most 30% of that'))
  assert.ok(text.includes('never drop a Constraint'))
  assert.ok(!text.includes('{{'), 'no placeholder may survive')
})

test('buildInstruction states the two-mechanism split', () => {
  const text = buildInstruction({ budget: 2000 })
  assert.ok(text.includes('Two mechanisms, two regions'))
  assert.ok(/EVENTS record a span that was ALREADY compacted/.test(text))
  assert.ok(/PROCESS records raw conversation/.test(text))
  assert.ok(text.includes('do not merge them into groups'))
})

test('buildInstruction omits the user note when there is no hint', () => {
  const text = buildInstruction({ budget: 2000 })
  assert.ok(!text.includes('Note from the user about this compaction'))
})

test('buildInstruction injects the user note verbatim', () => {
  const text = buildInstruction({ budget: 2000, hint: '记得保留"不要动 public/"这条' })
  assert.ok(text.includes('## Note from the user about this compaction'))
  assert.ok(text.includes('记得保留"不要动 public/"这条'))
  assert.ok(text.includes('it does not override the rules below'))
})

test('buildInstruction treats a blank hint as absent', () => {
  const text = buildInstruction({ budget: 2000, hint: '   ' })
  assert.ok(!text.includes('Note from the user about this compaction'))
})

test('buildInstruction adds the no-tool reminder on the retry attempt', () => {
  const plain = buildInstruction({ budget: 2000 })
  const strict = buildInstruction({ budget: 2000, strict: true })
  assert.ok(!plain.includes('Output text only. Call no tool.'))
  assert.ok(strict.includes('Output text only. Call no tool.'))
})

test('frameSummary wraps blocks in the durable checkpoint framing', () => {
  const framed = frameSummary([{ type: 'text', text: '## EVENTS\n- x' }])
  assert.equal(framed.length, 3)
  assert.ok(framed[0].text.includes(CHECKPOINT_PREAMBLE))
  assert.ok(framed[0].text.includes('<compacted-summary>'))
  assert.equal(framed[1].text, '## EVENTS\n- x')
  assert.equal(framed[2].text, '</compacted-summary>')
})

test('checkpoint preamble tells the model it was compacted and to re-check files', () => {
  assert.ok(/was condensed to free context/.test(CHECKPOINT_PREAMBLE))
  assert.ok(/no longer present/.test(CHECKPOINT_PREAMBLE))
  assert.ok(/at most 3 of them/.test(CHECKPOINT_PREAMBLE))
  assert.ok(/the file wins/.test(CHECKPOINT_PREAMBLE))
})
