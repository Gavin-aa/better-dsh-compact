/**
 * Behavioural checks for the pre-compaction question.
 *
 * The unit tests cover the pure policy; this file drives the real engine methods
 * so a wiring mistake cannot hide behind them. It answers three questions with
 * evidence: does an automatic compaction actually ask, does it really wait for a
 * whole timeout, and does a decline stop the pass.
 */

import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Keep the real per-session switch store out of the user's ~/.dsh: with a fresh
// DSH_HOME every session id below is unrecorded, so the engine's automatic gate
// is open and these checks exercise the default ask-first path
// (`askBeforeCompact` resolves to true).
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'better-compact-approval-'))

import SegmentedCompactionEngine from '../lib/index.js'

const proto = SegmentedCompactionEngine.prototype
const base = Object.getPrototypeOf(proto)

let failures = 0
const check = (name, condition, detail = '') => {
  if (condition) {
    console.log(`PASS  ${name}${detail === '' ? '' : `  (${detail})`}`)
  } else {
    failures += 1
    console.log(`FAIL  ${name}${detail === '' ? '' : `  (${detail})`}`)
  }
}

/** Minimal `this` for the engine methods under test. */
function engineThis({ service, options = {} } = {}) {
  const calls = []
  const logs = []
  // Inherit the prototype so the real helper methods run; only the context and
  // the mutable maps are faked.
  return Object.assign(Object.create(proto), {
    segmented: {
      askBeforeCompact: true,
      askTimeoutMs: 20,
      declineCooldownMs: 60_000,
      ...options,
    },
    asking: new Set(),
    declinedAt: new Map(),
    pendingHints: new Map(),
    calls,
    logs,
    ctx: {
      get: name => (name === 'userQuestions' ? service : undefined),
      logger: {
        info: message => logs.push(`info ${message}`),
        warn: message => logs.push(`warn ${message}`),
      },
      tokenMeter: { measure: () => ({ totalTokens: 312_000 }) },
    },
  })
}

const agent = { session: { id: 'session-under-test' } }

/** A provider that records the request and answers immediately. */
function answering(answers) {
  return {
    asks: [],
    ask(request) {
      this.asks.push(request)
      return Promise.resolve({ answers })
    },
  }
}

/** A provider that never answers and rejects when the ask signal aborts. */
function silent() {
  return {
    asks: [],
    ask(request) {
      this.asks.push(request)
      return new Promise((_resolve, reject) => {
        request.signal.addEventListener('abort', () => reject(new Error('This operation was aborted')), { once: true })
      })
    },
  }
}

// 1. An approval carrying a note reaches the prompt path.
{
  const service = answering([
    { id: 'compact-decision', selected: ['现在压缩'] },
    { id: 'compact-note', selected: [], custom: '别丢掉部署顺序' },
  ])
  const self = engineThis({ service })
  const verdict = await proto.requestApproval.call(self, agent, undefined)
  check('asks the user before compacting', service.asks.length === 1)
  check('one card carries both questions', service.asks[0]?.questions.length === 2)
  check('the wait is bounded by a signal', service.asks[0]?.signal !== undefined)
  check('the request names the live agent', service.asks[0]?.agent === agent)
  check('approval proceeds', verdict.decision === 'proceed', verdict.reason)
  check('the note becomes the hint', verdict.hint === '别丢掉部署顺序', String(verdict.hint))
}

// 2. A silent user costs a whole timeout, then compaction continues anyway.
{
  const service = silent()
  const self = engineThis({ service, options: { askTimeoutMs: 120 } })
  // A provider that never settles must still be bounded by our own race, not by
  // the loop staying alive for other reasons.
  const keepAlive = setTimeout(() => {}, 1_000)
  const startedAt = Date.now()
  const verdict = await proto.requestApproval.call(self, agent, undefined)
  const elapsed = Date.now() - startedAt
  clearTimeout(keepAlive)
  check('waits for the configured timeout', elapsed >= 110, `${elapsed}ms`)
  check('timeout still compacts', verdict.decision === 'proceed', verdict.reason)
  check('timeout carries no hint', verdict.hint === undefined)
  check('the timeout is recorded', self.logs.some(line => line.includes('timeout')), self.logs.at(-1)?.slice(0, 60))
}

// 2b. A provider that ignores the abort signal cannot hold the turn hostage.
{
  const stubborn = { asks: 0, ask() { this.asks += 1; return new Promise(() => {}) } }
  const self = engineThis({ service: stubborn, options: { askTimeoutMs: 120 } })
  const keepAlive = setTimeout(() => {}, 1_000)
  const startedAt = Date.now()
  const verdict = await proto.requestApproval.call(self, agent, undefined)
  const elapsed = Date.now() - startedAt
  clearTimeout(keepAlive)
  check('a provider that never settles is still bounded', elapsed < 400, `${elapsed}ms`)
  check('and compaction proceeds without a note', verdict.decision === 'proceed' && verdict.hint === undefined, verdict.reason)
}

// 3. "稍后再说" declines, and the cooldown stops an immediate re-ask.
{
  const service = answering([
    { id: 'compact-decision', selected: ['稍后再说'] },
    { id: 'compact-note', selected: [] },
  ])
  const self = engineThis({ service })
  const first = await proto.requestApproval.call(self, agent, undefined)
  check('explicit decline postpones', first.decision === 'decline', first.reason)
  const second = await proto.requestApproval.call(self, agent, undefined)
  check('cooldown declines without asking again', second.decision === 'decline' && service.asks.length === 1, second.reason)
}

// 4. No question service (headless profile) never blocks.
{
  const self = engineThis({ service: undefined })
  const verdict = await proto.requestApproval.call(self, agent, undefined)
  check('no user-questions service proceeds', verdict.decision === 'proceed', verdict.reason)
}

// 5. A cancelled turn does not ask at all.
{
  const service = answering([])
  const self = engineThis({ service })
  const verdict = await proto.requestApproval.call(self, agent, AbortSignal.abort())
  check('an aborted turn skips the question', verdict.decision === 'proceed' && service.asks.length === 0, verdict.reason)
}

// 6. compactRegion wires the approval into the real automatic path.
{
  const service = answering([
    { id: 'compact-decision', selected: ['现在压缩'] },
    { id: 'compact-note', selected: [], custom: '记住 23:47 那次中断' },
  ])
  const self = engineThis({ service })
  const original = base.compactRegion
  let seenHint
  let seenArgs
  base.compactRegion = function stub(start, end, owner, signal) {
    seenArgs = { start, end, signal }
    seenHint = this.pendingHints.get(owner.session.id)
    return Promise.resolve({ shadowedSeqs: [start, end], shadowedTokenCount: 1, summarySeq: end })
  }
  try {
    const result = await proto.compactRegion.call(self, 10, 20, agent, undefined)
    check('compactRegion forwards the range', seenArgs.start === 10 && seenArgs.end === 20)
    check('the hint is installed before summarizing', seenHint === '记住 23:47 那次中断', String(seenHint))
    check('the hint is cleared afterwards', self.pendingHints.size === 0)
    check('the compaction result is returned', result?.summarySeq === 20)
  } finally {
    base.compactRegion = original
  }
}

// 7. A decline throws, which the base engine's step listener catches by design.
{
  const service = answering([
    { id: 'compact-decision', selected: ['稍后再说'] },
    { id: 'compact-note', selected: [] },
  ])
  const self = engineThis({ service })
  const original = base.compactRegion
  let called = false
  base.compactRegion = function stub() {
    called = true
    return Promise.resolve(null)
  }
  try {
    let threw = false
    try {
      await proto.compactRegion.call(self, 1, 2, agent, undefined)
    } catch (error) {
      threw = /postponed/.test(String(error?.message))
    }
    check('a decline stops the pass before summarizing', threw && called === false)
  } finally {
    base.compactRegion = original
  }
}

console.log(failures === 0 ? '\nall behavioural checks passed' : `\n${failures} behavioural check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
