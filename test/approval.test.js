/**
 * Tests for the pre-compaction approval policy.
 *
 * These cover the pure decision surface: the questions the session asks and how
 * an answer (or the absence of one) turns into proceed/decline plus a reminder.
 * The engine wiring is exercised through `requestApproval` in the smoke test.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  APPROVAL_LABEL,
  APPROVAL_QUESTION_ID,
  DECLINE_LABEL,
  NOTE_MAX_CHARS,
  NOTE_QUESTION_ID,
  buildApprovalQuestions,
  formatTokens,
  readApproval,
} from '../lib/approval.js'
import { resolveOwnConfig, splitConfig } from '../lib/index.js'

describe('buildApprovalQuestions', () => {
  it('asks the decision and the reminder in one request', () => {
    const questions = buildApprovalQuestions({ regionTokens: 312_000, thresholdTokens: 300_000 })
    assert.equal(questions.length, 2)
    assert.equal(questions[0].id, APPROVAL_QUESTION_ID)
    assert.equal(questions[1].id, NOTE_QUESTION_ID)
    // The reminder question offers no options, so the composer renders its
    // optionless textarea instead of a radio group.
    assert.equal(questions[1].options, undefined)
    assert.deepEqual(questions[0].options.map(option => option.label), [APPROVAL_LABEL, DECLINE_LABEL])
  })

  it('shows the size of the decision when the numbers exist', () => {
    const withNumbers = buildApprovalQuestions({ regionTokens: 312_000, thresholdTokens: 300_000 })
    assert.match(withNumbers[0].detail, /312k tokens/)
    assert.match(withNumbers[0].detail, /300k tokens/)

    const without = buildApprovalQuestions()
    assert.equal(without[0].detail, undefined)
  })
})

describe('readApproval', () => {
  it('proceeds with a reminder when the user approves and writes one', () => {
    const verdict = readApproval({
      answers: [
        { id: APPROVAL_QUESTION_ID, selected: [APPROVAL_LABEL] },
        { id: NOTE_QUESTION_ID, selected: [], custom: '  记得 X 已废弃  ' },
      ],
    })
    assert.equal(verdict.decision, 'proceed')
    assert.equal(verdict.hint, '记得 X 已废弃')
    assert.equal(verdict.reason, 'confirmed')
  })

  it('proceeds without a reminder when only the approval is answered', () => {
    const verdict = readApproval({
      answers: [
        { id: APPROVAL_QUESTION_ID, selected: [APPROVAL_LABEL] },
        { id: NOTE_QUESTION_ID, selected: [] },
      ],
    })
    assert.equal(verdict.decision, 'proceed')
    assert.equal(verdict.hint, undefined)
  })

  it('declines only on an explicit "later" answer', () => {
    const verdict = readApproval({
      answers: [
        { id: APPROVAL_QUESTION_ID, selected: [DECLINE_LABEL] },
        { id: NOTE_QUESTION_ID, selected: [] },
      ],
    })
    assert.equal(verdict.decision, 'decline')
    assert.equal(verdict.hint, undefined)
    assert.equal(verdict.reason, 'declined')
  })

  it('proceeds when nothing was answered, because refusing overflows the window', () => {
    for (const answer of [undefined, { answers: [] }, { answers: [{ id: APPROVAL_QUESTION_ID, selected: [] }] }]) {
      const verdict = readApproval(answer)
      assert.equal(verdict.decision, 'proceed')
      assert.equal(verdict.reason, 'unanswered')
    }
  })

  it('treats typed text as an approval that also carries the reminder', () => {
    const verdict = readApproval({
      answers: [{ id: APPROVAL_QUESTION_ID, selected: [], custom: '先压吧，注意保留部署步骤' }],
    })
    assert.equal(verdict.decision, 'proceed')
    assert.equal(verdict.hint, '先压吧，注意保留部署步骤')
  })

  it('does not decline when the user picks both labels', () => {
    const verdict = readApproval({
      answers: [{ id: APPROVAL_QUESTION_ID, selected: [DECLINE_LABEL, APPROVAL_LABEL] }],
    })
    assert.equal(verdict.decision, 'proceed')
  })

  it('caps a runaway reminder', () => {
    const verdict = readApproval({
      answers: [
        { id: APPROVAL_QUESTION_ID, selected: [APPROVAL_LABEL] },
        { id: NOTE_QUESTION_ID, selected: [], custom: 'x'.repeat(NOTE_MAX_CHARS + 50) },
      ],
    })
    assert.equal(verdict.hint.length, NOTE_MAX_CHARS + '…（已截断）'.length)
    assert.match(verdict.hint, /（已截断）$/)
  })

  it('accepts a selected reminder option as the hint', () => {
    const verdict = readApproval({
      answers: [
        { id: APPROVAL_QUESTION_ID, selected: [APPROVAL_LABEL] },
        { id: NOTE_QUESTION_ID, selected: ['保住迁移顺序'] },
      ],
    })
    assert.equal(verdict.hint, '保住迁移顺序')
  })
})

describe('formatTokens', () => {
  it('renders counts the way the surface does', () => {
    assert.equal(formatTokens(0), '未知')
    assert.equal(formatTokens(312_000), '312k')
    assert.equal(formatTokens(870), '870')
  })
})

describe('resolveOwnConfig', () => {
  it('splits approval keys away from the base engine', () => {
    const { base, own } = splitConfig({
      maxTokens: 8192,
      targetRatio: 16,
      askBeforeCompact: false,
      askTimeoutMs: 30_000,
      declineCooldownMs: 120_000,
      runLog: false,
    })
    assert.deepEqual(base, { maxTokens: 8192 })
    assert.deepEqual(own, {
      targetRatio: 16,
      askBeforeCompact: false,
      askTimeoutMs: 30_000,
      declineCooldownMs: 120_000,
      runLog: false,
    })
  })

  it('defaults the approval knobs', () => {
    const resolved = resolveOwnConfig({})
    assert.equal(resolved.askBeforeCompact, false)
    assert.equal(resolved.askTimeoutMs, 60_000)
    assert.equal(resolved.declineCooldownMs, 60_000)
    assert.equal(resolved.runLog, true)
  })

  it('rejects a timeout below the usable floor', () => {
    assert.throws(() => resolveOwnConfig({ askTimeoutMs: 100 }), /askTimeoutMs.*>= 5000/)
  })

  it('rejects non-boolean flags', () => {
    assert.throws(() => resolveOwnConfig({ askBeforeCompact: 'yes' }), /askBeforeCompact/)
    assert.throws(() => resolveOwnConfig({ runLog: 1 }), /runLog/)
  })

  it('rejects a negative cooldown', () => {
    assert.throws(() => resolveOwnConfig({ declineCooldownMs: -1 }), /declineCooldownMs/)
  })
})
