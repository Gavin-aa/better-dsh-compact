/**
 * better-dsh-compact — segmented compaction backend.
 *
 * Replaces compaction-basic's eight-section global summary with a three-section
 * checkpoint: EVENTS (a previously compacted span, one sentence per event),
 * PROCESS (every turn since the last compaction, three parts per turn), and
 * ANCHORS (core thesis, core intent, key files, constraints, rejected
 * approaches).
 *
 * The automatic trigger comes from the base engine. This backend overrides
 * `compactIfNeeded()` and `compactPressure()` to apply the per-session switch,
 * `compactRegion()` to ask before summarizing, and `summarize()` /
 * `streamSummary()` for the checkpoint shape and stall handling. Trigger
 * policy, retention, transactions, the compaction lock, and the shrink guard
 * stay with `@deepseek-ai/dsh-compaction-basic`.
 *
 * @module better-dsh-compact
 */

import { appendFile, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { BlockAssembler, LlmError, contentHasImage, createUserMessage } from '@deepseek-ai/dsh-llm'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import {
  APPROVAL_QUESTION_ID,
  buildApprovalQuestions,
  readApproval,
} from './approval.js'
import { describeStream, retryDelayMs, shouldRetrySummary } from './stall.js'
import { sessionSwitches } from './switches.js'
import {
  TARGET_RATIO_MAX,
  TARGET_RATIO_MIN,
  buildInstruction,
  computeBudget,
  frameSummary,
} from './prompt.js'
import { validateSummary } from './validate.js'

/** Configuration keys owned by this backend rather than the base engine. */
const OWN_KEYS = new Set([
  'targetRatio',
  'minSummaryTokens',
  'askBeforeCompact',
  'askTimeoutMs',
  'declineCooldownMs',
  'runLog',
  'stallTimeoutMs',
  'firstTokenTimeoutMs',
  'stallRetries',
])

/** Defaults for the keys this backend owns. */
const OWN_DEFAULTS = Object.freeze({
  targetRatio: 18,
  minSummaryTokens: 1200,
  // Ask before automatic compaction by default. The per-session switch is the
  // gate for whether automatic passes run at all; when a session is on and a
  // pass reaches compactRegion, it asks first (optional note, 60 s wait).
  askBeforeCompact: true,
  askTimeoutMs: 60_000,
  declineCooldownMs: 60_000,
  runLog: true,
  stallTimeoutMs: 60_000,
  firstTokenTimeoutMs: 180_000,
  stallRetries: 2,
})

/** Shortest accepted silence before the summarization stream is considered dead. */
const MIN_STALL_TIMEOUT_MS = 5_000

/** Shortest accepted wait for the first byte of a summary. */
const MIN_FIRST_TOKEN_TIMEOUT_MS = 10_000

/** Most summary attempts a single compaction may spend. */
const MAX_STALL_RETRIES = 5

/** Shortest accepted pre-compaction question timeout. */
const MIN_ASK_TIMEOUT_MS = 5_000

/** Smallest accepted summary budget. */
const MIN_SUMMARY_TOKENS_FLOOR = 200

/**
 * Split one raw config object into base-engine keys and this backend's keys.
 *
 * The base engine rejects unknown keys at construction, so its keys must be
 * handed over alone.
 *
 * @param {Record<string, unknown>} config - untrusted loader configuration.
 * @returns {{ base: Record<string, unknown>, own: Record<string, unknown> }} split halves.
 */
export function splitConfig(config) {
  const source = config ?? {}
  const base = {}
  const own = {}
  for (const [key, value] of Object.entries(source)) {
    if (OWN_KEYS.has(key)) own[key] = value
    else base[key] = value
  }
  return { base, own }
}

/**
 * Validate and default this backend's own configuration keys.
 *
 * @param {Record<string, unknown>} own - this backend's keys as loaded.
 * @returns {object} resolved options.
 * @throws {Error} for an out-of-range ratio, an unusable floor, or a
 *   non-positive question timeout.
 */
export function resolveOwnConfig(own) {
  const targetRatio = own.targetRatio ?? OWN_DEFAULTS.targetRatio
  const minSummaryTokens = own.minSummaryTokens ?? OWN_DEFAULTS.minSummaryTokens
  const askBeforeCompact = own.askBeforeCompact ?? OWN_DEFAULTS.askBeforeCompact
  const askTimeoutMs = own.askTimeoutMs ?? OWN_DEFAULTS.askTimeoutMs
  const declineCooldownMs = own.declineCooldownMs ?? OWN_DEFAULTS.declineCooldownMs
  const runLog = own.runLog ?? OWN_DEFAULTS.runLog
  if (typeof targetRatio !== 'number' || !Number.isFinite(targetRatio)
    || targetRatio < TARGET_RATIO_MIN || targetRatio > TARGET_RATIO_MAX) {
    throw new Error(
      `better-dsh-compact: targetRatio (${String(targetRatio)}) must be a number in `
      + `[${TARGET_RATIO_MIN}, ${TARGET_RATIO_MAX}]`,
    )
  }
  if (!Number.isInteger(minSummaryTokens) || minSummaryTokens < MIN_SUMMARY_TOKENS_FLOOR) {
    throw new Error(
      `better-dsh-compact: minSummaryTokens (${String(minSummaryTokens)}) must be an integer >= `
      + `${MIN_SUMMARY_TOKENS_FLOOR}`,
    )
  }
  if (typeof askBeforeCompact !== 'boolean') {
    throw new Error(`better-dsh-compact: askBeforeCompact (${String(askBeforeCompact)}) must be a boolean`)
  }
  if (!Number.isInteger(askTimeoutMs) || askTimeoutMs < MIN_ASK_TIMEOUT_MS) {
    throw new Error(
      `better-dsh-compact: askTimeoutMs (${String(askTimeoutMs)}) must be an integer >= `
      + `${MIN_ASK_TIMEOUT_MS}`,
    )
  }
  if (!Number.isInteger(declineCooldownMs) || declineCooldownMs < 0) {
    throw new Error(
      `better-dsh-compact: declineCooldownMs (${String(declineCooldownMs)}) must be a `
      + 'non-negative integer',
    )
  }
  if (typeof runLog !== 'boolean') {
    throw new Error(`better-dsh-compact: runLog (${String(runLog)}) must be a boolean`)
  }
  const stallTimeoutMs = own.stallTimeoutMs ?? OWN_DEFAULTS.stallTimeoutMs
  const stallRetries = own.stallRetries ?? OWN_DEFAULTS.stallRetries
  if (!Number.isInteger(stallTimeoutMs) || stallTimeoutMs < MIN_STALL_TIMEOUT_MS) {
    throw new Error(
      `better-dsh-compact: stallTimeoutMs (${String(stallTimeoutMs)}) must be an integer >= `
      + `${MIN_STALL_TIMEOUT_MS}`,
    )
  }
  const firstTokenTimeoutMs = own.firstTokenTimeoutMs ?? OWN_DEFAULTS.firstTokenTimeoutMs
  if (!Number.isInteger(firstTokenTimeoutMs) || firstTokenTimeoutMs < MIN_FIRST_TOKEN_TIMEOUT_MS) {
    throw new Error(
      `better-dsh-compact: firstTokenTimeoutMs (${String(firstTokenTimeoutMs)}) must be an integer >= `
      + `${MIN_FIRST_TOKEN_TIMEOUT_MS}`,
    )
  }
  if (!Number.isInteger(stallRetries) || stallRetries < 0 || stallRetries > MAX_STALL_RETRIES) {
    throw new Error(
      `better-dsh-compact: stallRetries (${String(stallRetries)}) must be an integer in `
      + `[0, ${MAX_STALL_RETRIES}]`,
    )
  }
  return {
    targetRatio,
    minSummaryTokens,
    askBeforeCompact,
    askTimeoutMs,
    declineCooldownMs,
    runLog,
    stallTimeoutMs,
    firstTokenTimeoutMs,
    stallRetries,
  }
}

/**
 * Read the durable routed provider/model of the latest request.
 *
 * @param {object} session - owning session.
 * @returns {{ provider: string, model: string } | undefined} routed target.
 */
function routedTarget(session) {
  const config = session.requestHeader()?.config
  if (config === undefined || config.provider.length === 0 || config.model.length === 0) {
    return undefined
  }
  return { provider: config.provider, model: config.model }
}

/**
 * Resolve the summarization target: explicit config, then the latest logged
 * route, then the agent's own options.
 *
 * @param {object} config - resolved base configuration.
 * @param {object} agent - agent carrying routed history and options.
 * @returns {{ provider: string, model: string }} summarization target.
 * @throws {Error} when no target can be resolved.
 */
function resolveSummarizationTarget(config, agent) {
  const configured = config.summarizationProvider.length === 0
    ? undefined
    : { provider: config.summarizationProvider, model: config.summarizationModel }
  const latest = routedTarget(agent.session)
  const fromOptions = agent.options.provider !== undefined
    && agent.options.provider.length > 0
    && agent.options.model !== undefined
    && agent.options.model.length > 0
    ? { provider: agent.options.provider, model: agent.options.model }
    : undefined
  const target = configured ?? latest ?? fromOptions
  if (target === undefined) {
    throw new Error(
      'better-dsh-compact: no provider/model available for summarization: set both '
      + 'summarizationProvider and summarizationModel, route one request, or set both AgentOptions',
    )
  }
  return target
}

/**
 * Map a terminal summarization finish to its fail-closed error.
 *
 * @param {object} finish - assembled finish reason.
 * @returns {Error | undefined} terminal error, or undefined for a usable finish.
 */
function finishError(finish) {
  switch (finish.kind) {
    case 'error':
    case 'aborted': {
      const error = new Error(finish.failure.message)
      error.code = finish.failure.code
      return error
    }
    case 'max-tokens': {
      const error = new Error(
        'better-dsh-compact: summarization truncated at the token cap (incomplete checkpoint)',
      )
      error.code = 'MAX_TOKENS'
      return error
    }
    default:
      return undefined
  }
}

/**
 * Keep only text blocks, rejecting visual output before a user message is built.
 *
 * @param {readonly object[]} blocks - assembled model output.
 * @returns {object[]} text-only blocks.
 * @throws {LlmError} when the output contains an image block.
 */
function textOnly(blocks) {
  if (contentHasImage(blocks)) {
    throw new LlmError(
      'better-dsh-compact: compaction summary cannot contain image output',
      'UNSUPPORTED_CONTENT',
    )
  }
  return blocks.filter(block => block.type === 'text' && block.text.trim().length > 0)
}

/**
 * Segmented compaction backend: three-section checkpoints with a ratio-targeted
 * summary budget.
 */
export default class SegmentedCompactionEngine extends BasicCompactionEngine {
  /**
   * @param {object} ctx - owning Cordis context.
   * @param {Record<string, unknown>} config - loader configuration.
   */
  constructor(ctx, config = {}) {
    const { base, own } = splitConfig(config)
    super(ctx, base)
    /** Resolved options owned by this backend. */
    this.segmented = resolveOwnConfig(own)
    /** One-shot user notes captured before compaction, keyed by session id (Phase 2). */
    this.pendingHints = new Map()
    /**
     * Summary text produced by the most recent compaction, keyed by session id.
     *
     * The command surface hands this back to the caller so the row it renders can
     * carry the checkpoint itself: the Web UI only renders the expandable
     * compaction card for a command literally named `compact`, and a generic
     * command row is expandable only through its result text.
     */
    this.lastSummaries = new Map()
    /**
     * Last automatic-compaction decline per session: the user said "later", so
     * asking again on the very next step would be a prompt storm.
     */
    this.declinedAt = new Map()
    /** Session ids with a live approval request, so a retry loop asks once. */
    this.asking = new Set()
  }

  /**
   * Summarize the replayed region into one three-section checkpoint.
   *
   * The request reuses the conversation's own system prompt and tool schemas so
   * the auxiliary call is a genuine prefix of the last routed request. If the
   * model answers with a tool call instead of text, one retry runs without the
   * tool schemas.
   *
   * @param {object} input - replayed region (system, tools, leading messages).
   * @param {object} agent - owning agent, supplying routing and session id.
   * @param {AbortSignal} [signal] - cancellation forwarded to the adapter.
   * @returns {Promise<object>} summary blocks and the exact call envelope.
   */
  async summarize(input, agent, signal) {
    const target = resolveSummarizationTarget(this.config, agent)
    const meter = this.ctx.tokenMeter
    const regionTokens = input.messages
      .reduce((total, message) => total + meter.estimateMessage(message), 0)
    const { budget, ratio } = computeBudget({
      regionTokens,
      targetRatio: this.segmented.targetRatio,
      minSummaryTokens: this.segmented.minSummaryTokens,
      maxTokens: this.config.maxTokens,
    })
    const hint = this.pendingHints.get(agent.session.id)
    const startedAt = Date.now()
    const runBase = {
      sessionId: agent.session.id,
      regionTokens,
      budget,
      ratio: Number(ratio.toFixed(2)),
      hint: hint === undefined ? 0 : hint.length,
      route: `${target.provider}/${target.model}`,
      messages: input.messages.length,
    }
    await this.recordRun({ phase: 'start', ...runBase })

    try {
      let retriedWithoutTools = false
      for (const withTools of [true, false]) {
        retriedWithoutTools = !withTools
        const instruction = buildInstruction({ budget, hint, strict: !withTools })
        const messages = [
          ...input.messages,
          createUserMessage({
            content: [{ type: 'text', text: instruction }],
            source: { kind: 'plugin', plugin: 'better-dsh-compact' },
          }),
        ]
        const options = {
          provider: target.provider,
          model: target.model,
          messages,
          ...input.system === undefined ? {} : { system: input.system },
          ...withTools && input.tools !== undefined ? { tools: [...input.tools] } : {},
          maxTokens: this.config.maxTokens,
          sessionId: agent.session.id,
          purpose: 'compaction',
          ...signal === undefined ? {} : { signal },
        }
        const streamed = await this.streamSummary(options, signal, withTools)
        const assembler = streamed.assembler
        const failure = finishError(assembler.finish)
        if (failure !== undefined) throw failure

        const rawOutput = assembler.blocks()
        const blocks = textOnly(rawOutput)
        if (blocks.length === 0) {
          if (withTools) {
            this.ctx.logger.warn(
              'better-dsh-compact: summarization produced no text; retrying without tool schemas',
            )
            continue
          }
          throw new Error('better-dsh-compact: summarization produced no text output')
        }

        const report = validateSummary(blocks.map(block => block.text).join('\n'), {
          budget,
          maxTokens: this.config.maxTokens,
          estimateTokens: text => Math.ceil(text.length / 4),
        })
        this.lastSummaries.set(agent.session.id, blocks.map(block => block.text).join('\n'))
        this.ctx.logger.info(
          `better-dsh-compact: shadowed=${regionTokens} tokens; budget=${budget} ratio=1:${ratio.toFixed(1)}; `
          + `summary=${report.estimatedTokens}(events=${report.eventsTokens} process=${report.processTokens} `
          + `anchors=${report.anchorsTokens}); sections=${report.hasEvents ? 'EVENTS' : ''}`
          + `${report.hasProcess ? '+PROCESS' : ''}${report.hasAnchors ? '+ANCHORS' : ''}`
          + `${report.order === 'missing' ? '|missing' : report.order === 'flipped' ? '|order:flipped' : ''}; `
          + `retriedNoTools=${retriedWithoutTools ? 1 : 0}; hint=${hint === undefined ? 0 : 1}; `
          + `route=${target.provider}/${target.model}; usage=${assembler.usage?.inputTokens ?? '?'}/`
          + `${assembler.usage?.outputTokens ?? '?'}${report.warnings.length === 0
            ? '' : `; warnings=${report.warnings.join(',')}`}`,
        )

        await this.recordRun({
          phase: 'end',
          outcome: 'ok',
          ...runBase,
          durationMs: Date.now() - startedAt,
          summaryTokens: report.estimatedTokens,
          retriedNoTools: retriedWithoutTools,
          ...assembler.usage === undefined ? {} : {
            inputTokens: assembler.usage.inputTokens,
            outputTokens: assembler.usage.outputTokens,
          },
        })

        return {
          summary: blocks,
          rawOutput,
          llmStreamCall: true,
          provider: options.provider,
          model: options.model,
          maxTokens: this.config.maxTokens,
          ...assembler.usage === undefined ? {} : { usage: assembler.usage },
        }
      }
      /* c8 ignore next -- the loop always returns or throws. */
      throw new Error('better-dsh-compact: summarization loop exited without a result')
    } catch (error) {
      await this.recordRun({
        phase: 'end',
        outcome: 'error',
        ...runBase,
        durationMs: Date.now() - startedAt,
        message: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  }

  /**
   * Run one summarization stream under our own idle watchdog, retrying a stall.
   *
   * The provider's own idle timeout is the last-resort fuse and is measured in
   * minutes (300 s shipped), which is far too long to discover that a proxy never
   * answered. This watchdog aborts a silent stream after `stallTimeoutMs` and the
   * attempt is repeated: nothing was produced, the conversation prefix is still
   * cached, and a fresh request is the one thing that actually fixes a stalled
   * proxy. A cancellation from the turn is never retried.
   *
   * @param {object} options - the `ctx.llm.stream` request.
   * @param {AbortSignal} [callerSignal] - turn or command cancellation.
   * @param {boolean} withTools - whether this attempt carries the tool schemas.
   * @returns {Promise<{assembler: object, stats: object, attempts: number}>}
   *   the finished assembler plus how it went.
   */
  async streamSummary(options, callerSignal, withTools) {
    const retries = this.segmented.stallRetries
    let lastError
    let lastStats
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const stall = new AbortController()
      const signal = callerSignal === undefined
        ? stall.signal
        : AbortSignal.any([callerSignal, stall.signal])
      const assembler = new BlockAssembler()
      const startedAt = Date.now()
      const stats = { startedAt, firstChunkAt: null, chunks: 0, maxGapMs: 0 }
      let lastChunkAt = startedAt
      let stalled = false
      let timer
      // Two budgets, because the two failures mean different things: waiting for
      // the first byte of a 400k-token prefill is legitimately slow, while a gap
      // after the stream started is a stall worth abandoning.
      const arm = () => {
        clearTimeout(timer)
        const budget = stats.firstChunkAt === null
          ? this.segmented.firstTokenTimeoutMs
          : this.segmented.stallTimeoutMs
        timer = setTimeout(() => {
          stalled = true
          stall.abort(new Error(
            `better-dsh-compact: summarization stream went silent for ${budget}ms `
            + `(chunks=${stats.chunks})`,
          ))
        }, budget)
      }
      arm()
      try {
        for await (const chunk of this.ctx.llm.stream({ ...options, signal })) {
          const now = Date.now()
          if (stats.firstChunkAt === null) stats.firstChunkAt = now
          const gap = now - lastChunkAt
          if (gap > stats.maxGapMs) stats.maxGapMs = gap
          lastChunkAt = now
          stats.chunks += 1
          arm()
          assembler.push(chunk)
        }
        const described = describeStream(stats)
        if (attempt > 0 || described.ttftMs !== null && described.ttftMs > this.segmented.firstTokenTimeoutMs) {
          this.ctx.logger.info(
            `better-dsh-compact: summary stream recovered on attempt ${attempt + 1}; `
            + `ttft=${described.ttftMs ?? '?'}ms chunks=${described.chunks} `
            + `maxGap=${described.maxGapMs}ms total=${described.durationMs}ms tools=${withTools ? 1 : 0}`,
          )
        }
        return { assembler, stats: described, attempts: attempt + 1 }
      } catch (error) {
        lastError = error
        lastStats = describeStream(stats)
        const verdict = shouldRetrySummary({
          error,
          stalled,
          callerAborted: callerSignal?.aborted === true,
          attempt,
          maxRetries: retries,
        })
        this.ctx.logger.warn(
          `better-dsh-compact: summary attempt ${attempt + 1}/${retries + 1} failed `
          + `(${verdict.reason}); ttft=${lastStats.ttftMs ?? '?'}ms chunks=${lastStats.chunks} `
          + `maxGap=${lastStats.maxGapMs}ms stalled=${stalled ? 1 : 0}; `
          + `${error instanceof Error ? error.message : String(error)}`
          + `${verdict.retry ? '; retrying' : ''}`,
        )
        if (!verdict.retry) throw error
        await this.recordRun({
          phase: 'retry',
          reason: verdict.reason,
          attempt: attempt + 1,
          ...lastStats,
        })
        await new Promise(resolve => setTimeout(resolve, retryDelayMs(attempt)))
      } finally {
        clearTimeout(timer)
      }
    }
    /* c8 ignore next -- the loop returns or rethrows. */
    throw lastError ?? new Error('better-dsh-compact: summarization retry loop exited without a result')
  }

  /**
   * The per-session automatic-compaction switch, checked at the shared entry
   * for step pressure and context-overflow recovery.
   *
   * `agent/pre-step` (step pressure) and `agent/request-error` (context-overflow
   * recovery) both call this method; manual `/better-compact` goes through
   * `compactNow` instead. Switching a session off therefore silences both passes:
   * this returns the base engine's own "no summary ran" answer, `null`, and
   * nothing is asked, logged as a failure, or summarized. The switch is read on
   * every call, so the composer toggle applies to the very next step of a turn
   * that is already running.
   *
   * A third automatic path in DSH 0.3.0-rc.2 — model-switch pressure — calls
   * `compactPressure()` directly instead of entering here. That path is covered
   * by the override below.
   *
   * When the session is on, the base engine runs. If a pass then reaches the
   * threshold, it lands in `compactRegion()`, which by default asks the user
   * first: compact now or later, plus an optional reminder for the summarizer.
   * The switch off path never gets that far, and manual `/better-compact` is
   * never gated here.
   *
   * @param {object} agent - agent whose session pressure is being checked.
   * @param {'pressure'|'context-overflow'} trigger - which automatic trigger fired.
   * @param {AbortSignal} [signal] - live turn cancellation signal.
   * @returns {Promise<object|null>} the base engine's compaction result, or null when switched off or below threshold.
   */
  async compactIfNeeded(agent, trigger, signal) {
    if (!sessionSwitches.isAutoEnabled(agent.session.id)) return null
    return super.compactIfNeeded(agent, trigger, signal)
  }

  /**
   * Gate the direct pressure entry as well.
   *
   * In DSH 0.3.0-rc.2 the `agent/pre-step` model-switch branch calls
   * `compactPressure()` directly, bypassing `compactIfNeeded()`. Returning
   * `null` here keeps a switched-off session idle on that path too: no
   * summarization and no approval card, even with `askBeforeCompact: true`.
   * Ordinary step pressure reaches this override through `compactIfNeeded()`;
   * manual `compactNow()` never calls `compactPressure()`, so it is unaffected.
   *
   * @param {object} agent - agent whose session pressure is being checked.
   * @param {object} header - candidate request header to price.
   * @param {AbortSignal} [signal] - live turn cancellation signal.
   * @param {boolean} [requireBelowThreshold] - model-switch passes require the
   *   history to fit below the destination threshold.
   * @returns {Promise<object|null>} the base engine's compaction result, or null when switched off.
   */
  async compactPressure(agent, header, signal, requireBelowThreshold) {
    if (!sessionSwitches.isAutoEnabled(agent.session.id)) return null
    return super.compactPressure(agent, header, signal, requireBelowThreshold)
  }

  /**
   * Compact one automatic region, after asking the user about it.
   *
   * All automatic routes that actually compact — step pressure, model-switch
   * pressure and context-overflow recovery — eventually reach this method, so
   * this is the one place that sees "we are about to spend a summary" without
   * re-deriving the threshold policy, which stays in the base engine. A decline
   * throws: the base engine's step listener logs it and keeps the turn going,
   * which is exactly the behaviour "later" should have.
   *
   * Asking is on by default (`askBeforeCompact: true`): with the per-session
   * switch on, every automatic pass that reaches here asks first and carries
   * the returned note into the summary. A preset may explicitly set
   * `askBeforeCompact: false` for a silent automatic pass; switching the
   * session off never reaches here, so it neither compacts nor asks. The
   * manual `/better-compact [note]` command bypasses this method entirely.
   *
   * @param {number} start - inclusive first surface seq.
   * @param {number} end - inclusive last surface seq.
   * @param {object} agent - owner of the target session.
   * @param {AbortSignal} [signal] - turn cancellation signal.
   * @returns {Promise<object>} the committed compaction result.
   */
  async compactRegion(start, end, agent, signal) {
    const approval = await this.requestApproval(agent, signal)
    if (approval.decision === 'decline') {
      throw new Error(
        'better-dsh-compact: compaction postponed by the user; the turn continues above the threshold',
      )
    }
    const sessionId = agent.session.id
    const hadHint = approval.hint !== undefined
    if (hadHint) this.pendingHints.set(sessionId, approval.hint)
    try {
      return await super.compactRegion(start, end, agent, signal)
    } finally {
      if (hadHint) this.pendingHints.delete(sessionId)
    }
  }

  /**
   * Ask the user whether to compact, and what to remind the summarizer of.
   *
   * Every failure mode answers `proceed` without a note: no question service, no
   * attached UI, a timeout, or an ask that rejects. Declining to compact is the
   * one behaviour that can overflow the window, so it is never the fallback —
   * only an explicit "later" answer produces it.
   *
   * @param {object} agent - agent whose session would be compacted.
   * @param {AbortSignal} [signal] - turn cancellation signal.
   * @returns {Promise<{decision: 'proceed'|'decline', hint: string|undefined, reason: string}>}
   *   the resolved decision.
   */
  async requestApproval(agent, signal) {
    const options = this.segmented
    if (!options.askBeforeCompact) return { decision: 'proceed', hint: undefined, reason: 'disabled' }
    const sessionId = agent.session.id
    const service = this.ctx.get('userQuestions')
    if (service === undefined) return { decision: 'proceed', hint: undefined, reason: 'no-service' }
    if (this.asking.has(sessionId)) return { decision: 'proceed', hint: undefined, reason: 'in-flight' }
    if (signal?.aborted === true) return { decision: 'proceed', hint: undefined, reason: 'aborted' }

    const declinedAt = this.declinedAt.get(sessionId)
    if (declinedAt !== undefined && Date.now() - declinedAt < options.declineCooldownMs) {
      return { decision: 'decline', hint: undefined, reason: 'cooldown' }
    }
    this.declinedAt.delete(sessionId)

    const regionTokens = this.measureSurface(agent)
    const questions = buildApprovalQuestions({
      ...regionTokens === undefined ? {} : { regionTokens },
    })
    this.asking.add(sessionId)
    // The question is scoped to this one wait: aborting it must not cancel the
    // turn, so the timeout signal is combined with the turn signal rather than
    // replacing it.
    const timeout = AbortSignal.timeout(options.askTimeoutMs)
    const askSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    try {
      const answer = await this.raceWithSignal(service.ask({ questions, agent, signal: askSignal }), askSignal)
      const verdict = readApproval(answer)
      if (verdict.decision === 'decline') this.declinedAt.set(sessionId, Date.now())
      this.ctx.logger.info(
        `better-dsh-compact: approval ${verdict.decision} (${verdict.reason}); `
        + `hint=${verdict.hint === undefined ? 0 : verdict.hint.length}; `
        + `region=${regionTokens ?? '?'} tokens`,
      )
      return verdict
    } catch (error) {
      const reason = timeout.aborted && !(signal?.aborted === true) ? 'timeout' : 'error'
      this.ctx.logger.warn(
        `better-dsh-compact: approval ${reason}; compacting without a note: `
        + `${error instanceof Error ? error.message : String(error)}`,
      )
      return { decision: 'proceed', hint: undefined, reason }
    } finally {
      this.asking.delete(sessionId)
    }
  }

  /**
   * Settle with `promise`, or reject as soon as `signal` aborts.
   *
   * `UserQuestionService.ask()` forwards the request to whichever provider the UI
   * registered and adds no deadline of its own: if that provider ignored the
   * signal, the turn would wait forever. Racing here makes "one minute" a
   * property of this engine instead of a hoped-for behaviour of the window, and
   * the abandoned ask is still observed, so a late answer cannot surface as an
   * unhandled rejection.
   *
   * @param {Promise<unknown>} promise - the pending ask.
   * @param {AbortSignal} signal - deadline and cancellation.
   * @returns {Promise<unknown>} the answer, or a rejection when the signal fires.
   */
  raceWithSignal(promise, signal) {
    return new Promise((resolve, reject) => {
      const onAbort = () => { reject(signal.reason ?? new Error('better-dsh-compact: approval wait ended')) }
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        (error) => {
          signal.removeEventListener('abort', onAbort)
          reject(error)
        },
      )
    })
  }

  /**
   * Estimate the tokens the summarizer would read for this session's surface.
   *
   * Pricing is advisory here — the question only tells the user how large the
   * decision is — so an unreportable meter yields nothing instead of failing the
   * compaction.
   *
   * @param {object} agent - agent whose surface is measured.
   * @returns {number|undefined} estimated tokens.
   */
  measureSurface(agent) {
    try {
      const measurement = this.ctx.tokenMeter.measure(agent.session)
      const total = measurement?.totalTokens
      return Number.isFinite(total) && total > 0 ? total : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Append one run record so a stalled or aborted summarization leaves evidence.
   *
   * Compaction failures used to be invisible: nothing is logged to a file and the
   * session records only `compaction/start` then `compaction/end`. A pair of
   * records per attempt makes "started but never finished" observable without a
   * debugger.
   *
   * @param {object} record - fields to append; `phase` is `start` or `end`.
   */
  async recordRun(record) {
    if (!this.segmented.runLog) return
    try {
      const directory = join(homedir(), '.dsh')
      await mkdir(directory, { recursive: true })
      await appendFile(
        join(directory, 'better-compact-runs.jsonl'),
        `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`,
        'utf8',
      )
    } catch {
      // Telemetry must never break a compaction.
    }
  }

  /**
   * Compact now, folding a one-shot note from the user into the prompt.
   *
   * The note is stored under the session id for exactly one compaction: the
   * base implementation calls `summarize` while the entry is present, and the
   * entry is removed even when compaction fails, so a stale note can never be
   * inherited by the next attempt.
   *
   * @param {object} agent - agent whose session is compacted.
   * @param {string} [note] - free-form reminder from the user; empty means none.
   * @param {AbortSignal} [signal] - cancellation forwarded to the adapter.
   * @param {string} [sourceCommandId] - command id recorded on the compaction event.
   * @returns {Promise<object|null>} the base manual-compaction result.
   */
  async compactWithNote(agent, note, signal, sourceCommandId) {
    const sessionId = agent.session.id
    const trimmed = typeof note === 'string' ? note.trim() : ''
    if (trimmed.length > 0) this.pendingHints.set(sessionId, trimmed)
    try {
      return await this.compactNow(agent, signal, sourceCommandId)
    } finally {
      this.pendingHints.delete(sessionId)
    }
  }

  /**
   * Read the checkpoint text the most recent compaction of one session produced.
   *
   * The command surface uses it to render the checkpoint inside its own result,
   * because the Web UI only expands a compaction card for the command literally
   * named `compact`.
   *
   * @param {string} sessionId - session whose last compaction is asked for.
   * @returns {string|undefined} summary text, when the last compaction produced one.
   */
  lastSummaryFor(sessionId) {
    return this.lastSummaries.get(sessionId)
  }
}

export { frameSummary }

/**
 * Source revision of this module, reported by `better-dsh-compact/diagnose`.
 *
 * The Host imports plugin modules once and keeps them in the ESM cache, so an
 * edited file does not reach the running process until a restart. This constant
 * is how the diagnostic proves which revision is actually loaded.
 */
export const REVISION = 8
