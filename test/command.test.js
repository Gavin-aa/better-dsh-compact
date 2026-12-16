import { test } from 'node:test'
import assert from 'node:assert/strict'
import { executeCompact } from '../lib/command.js'

/** Minimal command context: question service, compaction seam, warning sink. */
function makeCtx({ service, notes, timeoutMs = 25 }) {
  return {
    get: name => (name === 'userQuestions' ? service : undefined),
    logger: { warn: () => {}, info: () => {} },
    compaction: {
      segmented: { askTimeoutMs: timeoutMs },
      async compactWithNote(agent, note, signal, sourceCommandId) {
        notes.push({ agent, note, signal, sourceCommandId })
        return { shadowedSeqs: [1, 2], shadowedTokenCount: 42, summarySeq: 77 }
      },
      lastSummaryFor: () => '## ANCHORS\nkeep the rollout order',
    },
  }
}

const makeInvocation = (overrides = {}) => ({
  agent: { session: { id: 'manual-command-session' } },
  rawInput: '',
  signal: new AbortController().signal,
  commandId: 'cmd-manual-1',
  ...overrides,
})

test('no inline note: /better-compact asks one optional reminder and uses the submitted text', async () => {
  const asks = []
  const service = {
    ask(request) {
      asks.push(request)
      return Promise.resolve({ answers: [{ id: 'compact-note', selected: [], custom: '  保留部署顺序  ' }] })
    },
  }
  const notes = []
  const invocation = makeInvocation()
  const result = await executeCompact(makeCtx({ service, notes }), invocation)

  assert.equal(asks.length, 1)
  assert.equal(asks[0].agent, invocation.agent)
  assert.equal(asks[0].signal.aborted, false)
  assert.equal(asks[0].questions.length, 1)
  assert.equal(asks[0].questions[0].id, 'compact-note')
  assert.equal(asks[0].questions[0].options, undefined)
  assert.match(asks[0].questions[0].question, /跳过/)
  assert.equal(notes.length, 1)
  assert.equal(notes[0].note, '保留部署顺序')
  assert.equal(notes[0].sourceCommandId, 'cmd-manual-1')
  assert.equal(result.kind, 'success')
  assert.match(result.text, /with your note/)
  assert.match(result.text, /keep the rollout order/)
})

test('skipping the reminder compacts immediately without a note', async () => {
  const service = { ask: () => Promise.resolve({ answers: [{ id: 'compact-note', selected: [] }] }) }
  const notes = []
  const result = await executeCompact(makeCtx({ service, notes }), makeInvocation())

  assert.equal(notes.length, 1)
  assert.equal(notes[0].note, '')
  assert.equal(result.kind, 'success')
  assert.doesNotMatch(result.text, /with your note/)
})

test('an inline argument remains a one-message shortcut and does not prompt', async () => {
  let asked = 0
  const service = { ask: () => { asked += 1; return Promise.resolve({ answers: [] }) } }
  const notes = []
  const result = await executeCompact(makeCtx({ service, notes }), makeInvocation({ rawInput: '  别丢掉部署顺序  ' }))

  assert.equal(asked, 0)
  assert.equal(notes[0].note, '别丢掉部署顺序')
  assert.equal(result.kind, 'success')
  assert.match(result.text, /with your note/)
})

test('a silent question provider cannot hold the manual command past its timeout', async () => {
  const service = { ask: () => new Promise(() => {}) }
  const notes = []
  const keepAlive = setInterval(() => {}, 1_000)
  const startedAt = Date.now()
  const result = await executeCompact(makeCtx({ service, notes, timeoutMs: 30 }), makeInvocation())
  const elapsed = Date.now() - startedAt
  clearInterval(keepAlive)

  assert.ok(elapsed >= 25 && elapsed < 500, `elapsed ${elapsed}ms`)
  assert.equal(notes.length, 1)
  assert.equal(notes[0].note, '')
  assert.equal(result.kind, 'success')
})

test('a failing or absent question service falls back to compacting without a note', async () => {
  const notes = []
  const rejecting = { ask: () => Promise.reject(new Error('provider unavailable')) }
  const failed = await executeCompact(makeCtx({ service: rejecting, notes }), makeInvocation())
  assert.equal(failed.kind, 'success')
  assert.equal(notes.at(-1).note, '')

  const absent = await executeCompact(makeCtx({ service: undefined, notes }), makeInvocation())
  assert.equal(absent.kind, 'success')
  assert.equal(notes.length, 2)
  assert.equal(notes.at(-1).note, '')
})

test('cancelling the command before the prompt settles cancels compaction', async () => {
  let asked = 0
  const service = { ask: () => { asked += 1; return new Promise(() => {}) } }
  const notes = []
  const result = await executeCompact(makeCtx({ service, notes }), makeInvocation({ signal: AbortSignal.abort() }))

  assert.equal(asked, 0)
  assert.equal(notes.length, 0)
  assert.deepEqual(result, { kind: 'error', text: 'Compaction cancelled.' })
})
