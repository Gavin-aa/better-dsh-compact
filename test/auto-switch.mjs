/**
 * Behavioural checks for the per-session automatic-compaction switch (option A).
 *
 * The unit tests cover the store and the route; this file drives the real
 * engine prototype with the real store, pointed at a temp DSH_HOME:
 *   - default: automatic passes go through, and no question is asked;
 *   - switched off: automatic passes return "nothing ran" before any work;
 *   - switched back on: the next pass runs again, without a restart;
 *   - manual /better-compact still works with the switch off and keeps its note;
 *   - `askBeforeCompact: true` explicitly set still asks, as before.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Must be set before the first store access; the module reads it lazily.
const home = mkdtempSync(join(tmpdir(), 'better-compact-switch-'))
process.env.DSH_HOME = home

const { default: SegmentedCompactionEngine, resolveOwnConfig } = await import('../lib/index.js')
const { sessionSwitches } = await import('../lib/switches.js')

const proto = SegmentedCompactionEngine.prototype
const base = Object.getPrototypeOf(proto)

let failures = 0
const check = (name, condition, detail = '') => {
  if (condition) console.log(`PASS  ${name}${detail === '' ? '' : `  (${detail})`}`)
  else {
    failures += 1
    console.log(`FAIL  ${name}${detail === '' ? '' : `  (${detail})`}`)
  }
}

/** Minimal engine `this`: only what the methods under test touch. */
function engineThis(segmented = resolveOwnConfig({})) {
  return Object.assign(Object.create(proto), {
    segmented,
    asking: new Set(),
    declinedAt: new Map(),
    pendingHints: new Map(),
    logs: [],
    ctx: {
      logger: { info: () => {}, warn: (message) => { this?.logs?.push?.(message) } },
    },
  })
}

const agentA = { session: { id: 'switch-session-a' } }
const agentB = { session: { id: 'switch-session-b' } }

// 1. Default configuration no longer asks.
{
  const options = resolveOwnConfig({})
  check('askBeforeCompact defaults to false', options.askBeforeCompact === false)

  const asked = []
  const self = engineThis(options)
  self.ctx.get = name => (name === 'userQuestions' ? { ask: (request) => { asked.push(request); return Promise.resolve({ answers: [] }) } } : undefined)
  self.ctx.tokenMeter = { measure: () => ({ totalTokens: 312_000 }) }
  const verdict = await proto.requestApproval.call(self, agentA, undefined)
  check('with defaults an automatic pass does not ask', verdict.decision === 'proceed' && asked.length === 0, verdict.reason)
}

// 2. An explicit askBeforeCompact: true is still honoured.
{
  const options = resolveOwnConfig({ askBeforeCompact: true, askTimeoutMs: 5000 })
  check('explicit askBeforeCompact: true survives resolution', options.askBeforeCompact === true)
  const asked = []
  const self = engineThis(options)
  self.ctx.get = name => (name === 'userQuestions' ? { ask: (request) => { asked.push(request); return Promise.resolve({ answers: [{ id: 'compact-decision', selected: ['现在压缩'] }, { id: 'compact-note', selected: [], custom: '显式询问仍可带备注' }] }) } } : undefined)
  self.ctx.tokenMeter = { measure: () => ({ totalTokens: 312_000 }) }
  const verdict = await proto.requestApproval.call(self, agentA, undefined)
  check('explicit true still asks one card', asked.length === 1 && asked[0].questions.length === 2)
  check('explicit true still returns the note', verdict.hint === '显式询问仍可带备注')
}

// Gate tests: stub the base's compactIfNeeded so "did the pass get through" is observable.
{
  const original = base.compactIfNeeded
  const calls = []
  base.compactIfNeeded = function stub(agent, trigger, signal) {
    calls.push({ sessionId: agent.session.id, trigger, signal })
    return Promise.resolve({ shadowedSeqs: [1, 2], shadowedTokenCount: 1, summarySeq: 2 })
  }
  try {
    const self = engineThis()
    const signal = new AbortController().signal

    // 3. Default (never toggled): automatic pass goes through without asking.
    let askedInApproval = 0
    self.ctx.get = name => (name === 'userQuestions' ? { ask: () => { askedInApproval += 1; return Promise.resolve({ answers: [] }) } } : undefined)
    const onResult = await proto.compactIfNeeded.call(self, agentA, 'pressure', signal)
    check('default session: automatic pressure pass runs', calls.length === 1 && calls[0].trigger === 'pressure')
    check('default session: the base receives the same agent and signal', calls[0]?.signal === signal && onResult?.summarySeq === 2)
    check('default session: no approval question is involved', askedInApproval === 0)

    const overflow = await proto.compactIfNeeded.call(self, agentA, 'context-overflow', signal)
    check('default session: context-overflow recovery passes through too', calls.length === 2 && overflow !== null)

    // 4. Switch off: nothing runs, nothing is asked, no error is thrown.
    sessionSwitches.setAuto('switch-session-a', false)
    const before = calls.length
    let threw = false
    let offResult
    try {
      offResult = await proto.compactIfNeeded.call(self, agentA, 'pressure', signal)
    } catch { threw = true }
    check('switched off: the pass returns null (the base\'s "no summary ran")', offResult === null && threw === false)
    check('switched off: the base engine is never reached', calls.length === before)
    const offOverflow = await proto.compactIfNeeded.call(self, agentA, 'context-overflow', signal)
    check('switched off: overflow recovery is skipped as well', offOverflow === null && calls.length === before)

    // 5. Per session: B is untouched by A's switch.
    const bResult = await proto.compactIfNeeded.call(self, agentB, 'pressure', signal)
    check('another session stays on', bResult !== null && calls.length === before + 1 && calls.at(-1).sessionId === 'switch-session-b')

    // 6. Persisted: the file records only the off session, and a fresh reader agrees.
    const stored = JSON.parse(readFileSync(join(home, 'better-compact-sessions.json'), 'utf8'))
    check('the off session is on disk, nobody else', JSON.stringify(stored) === JSON.stringify({ version: 1, sessions: { 'switch-session-a': { auto: false } } }), JSON.stringify(stored))
    const { createSessionSwitches } = await import('../lib/switches.js')
    const afterRestart = createSessionSwitches({ file: () => join(home, 'better-compact-sessions.json') })
    check('a fresh store (next process) still reads it as off', afterRestart.isAutoEnabled('switch-session-a') === false)

    // 7. On again: immediately effective, no restart.
    sessionSwitches.setAuto('switch-session-a', true)
    const backOn = await proto.compactIfNeeded.call(self, agentA, 'pressure', signal)
    check('switching back on resumes automatic compaction at once', backOn !== null && calls.at(-1).sessionId === 'switch-session-a')
    check('the file no longer lists it as off', JSON.stringify(JSON.parse(readFileSync(join(home, 'better-compact-sessions.json'), 'utf8')).sessions) === '{}')

    // 8. Manual /better-compact is not gated by the switch and keeps its note.
    sessionSwitches.setAuto('switch-session-a', false)
    const manual = engineThis()
    let seen
    manual.compactNow = function compactNowStub(agent, _signal, sourceCommandId) {
      seen = { hint: this.pendingHints.get(agent.session.id), sourceCommandId }
      return Promise.resolve({ manual: true })
    }
    const manualResult = await proto.compactWithNote.call(manual, agentA, '  别丢掉部署顺序  ', undefined, 'cmd-1')
    check('switch off: manual /better-compact still compacts', manualResult?.manual === true && seen?.sourceCommandId === 'cmd-1')
    check('switch off: the manual note still reaches the summarizer', seen?.hint === '别丢掉部署顺序', String(seen?.hint))
    check('the note is consumed once', manual.pendingHints.size === 0)
    sessionSwitches.setAuto('switch-session-a', true)
  } finally {
    base.compactIfNeeded = original
  }
}

console.log(failures === 0 ? '\nall auto-switch checks passed' : `\n${failures} auto-switch check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
