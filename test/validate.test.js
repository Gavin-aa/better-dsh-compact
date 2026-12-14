import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateSummary } from '../lib/validate.js'

const GOOD = `## EVENTS
[turns 1-3] decided to stream the endpoint -> chose SSE over chunked JSON (proxy-safe) -> touched src/api/a.js

## PROCESS
- User: 把 /api/events 改成流式返回，别动 public/ 目录
- Agent: read src/api/a.js:12, replaced the buffered writer with a stream; verified by running pnpm test
- Answer: endpoint now streams; public/ untouched; timeout behaviour still unverified

- User: 再加一个心跳
- Agent: added a 15s comment frame in src/api/a.js:40; verified with curl -N
- Answer: heartbeat lands; tests pass

## ANCHORS
Core thesis: the gateway is stream-first.
Core intent: migrate /api/events to SSE.
Key files: src/api/a.js:12 — response writer — buffered writer replaced by stream — changed-but-unverified
Constraints: "别动 public/ 目录" (verbatim)
Rejected approaches: websocket — the proxy drops upgrade headers
`

const OPTIONS = { budget: 16_666, maxTokens: 20_000 }

test('validate accepts a well-formed checkpoint', () => {
  const report = validateSummary(GOOD, OPTIONS)
  assert.equal(report.hasEvents, true)
  assert.equal(report.hasProcess, true)
  assert.equal(report.hasAnchors, true)
  assert.equal(report.order, 'ok')
  assert.equal(report.hasUserTurn, true)
  assert.equal(report.hasCoreThesis, true)
  assert.equal(report.hasConstraints, true)
  assert.equal(report.hasRejected, true)
  assert.deepEqual(report.warnings, [])
  // A two-turn checkpoint legitimately has ANCHORS in the majority, so the
  // 70/30 split is deliberately not judged below MEANINGFUL_CHECKPOINT_TOKENS.
  assert.ok(report.processShare > 0.3, 'process must still be a material share')
  assert.equal(report.budget, 16_666)
})

test('validate throws on empty output', () => {
  assert.throws(() => validateSummary('   ', OPTIONS), /empty text/)
})

test('validate warns on a missing section and reports order=missing', () => {
  const text = GOOD.replace('## ANCHORS', 'Orphan anchors')
  const report = validateSummary(text, OPTIONS)
  assert.equal(report.hasAnchors, false)
  assert.equal(report.order, 'missing')
  assert.ok(report.warnings.includes('missing:ANCHORS'))
})

test('validate warns when the section order is flipped', () => {
  const text = '## PROCESS\n- User: x\n\n## EVENTS\n- y\n\n## ANCHORS\nCore thesis: z\n'
  const report = validateSummary(text, OPTIONS)
  assert.equal(report.order, 'flipped')
  assert.ok(report.warnings.includes('order:flipped'))
})

test('validate warns when PROCESS has no User line', () => {
  const text = GOOD.replace('- User:', '- user:').replace(/- User:/g, '- user:')
  const report = validateSummary(text, OPTIONS)
  assert.equal(report.hasUserTurn, false)
  assert.ok(report.warnings.includes('no-user-turn'))
})

test('validate warns when ANCHORS drops a permanent anchor', () => {
  const text = GOOD.replace('Constraints:', 'Rules:')
  const report = validateSummary(text, OPTIONS)
  assert.equal(report.hasConstraints, false)
  assert.ok(report.warnings.includes('no-constraints'))
})

test('validate warns when the output exceeds the token cap', () => {
  const report = validateSummary(`${GOOD}\n${'x'.repeat(120_000)}`, { budget: 2000, maxTokens: 20_000 })
  assert.ok(report.warnings.includes('over-budget'))
})

test('validate warns when PROCESS is a minority of the output', () => {
  const text = '## EVENTS\n' + 'e'.repeat(4000) + '\n\n## PROCESS\n- User: x\n\n## ANCHORS\n' + 'a'.repeat(4000) + '\n'
  const report = validateSummary(text, { budget: 2000, maxTokens: 20_000 })
  assert.ok(report.warnings.includes('process-share'))
})

test('validate measures section sizes separately', () => {
  const report = validateSummary(GOOD, OPTIONS)
  assert.ok(report.processTokens > 0)
  assert.ok(report.eventsTokens > 0)
  assert.ok(report.anchorsTokens > 0)
  assert.equal(
    report.estimatedTokens,
    report.processTokens + report.eventsTokens + report.anchorsTokens,
  )
})
