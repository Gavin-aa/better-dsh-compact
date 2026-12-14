/**
 * Prompt and budget construction for better-dsh-compact.
 *
 * Pure module: no DSH imports, no Cordis, no I/O. Unit-testable on plain Node.
 *
 * @module better-dsh-compact/prompt
 */

/** Target compression ratio bounds accepted by this backend. */
export const TARGET_RATIO_MIN = 15
export const TARGET_RATIO_MAX = 20

/** The three top-level section headings the model must emit, in order. */
export const SECTION_HEADINGS = Object.freeze(['## EVENTS', '## PROCESS', '## ANCHORS'])

/** Fraction of `maxTokens` the dynamic budget may never exceed. */
const BUDGET_CEILING_RATIO = 0.9

/**
 * Fraction of the replaced region the summary may occupy.
 *
 * The floor below is a quality floor, not a size guarantee: on a region smaller
 * than the floor the floor would ask for a summary larger than the region it
 * replaces, and the backend rejects that ("summary is not smaller than the
 * shadowed content"). Framing added around the model's text counts against the
 * same comparison, so the cap leaves real headroom rather than matching it.
 */
const BUDGET_REGION_RATIO = 0.3

/**
 * Resolve the token budget for one summary call.
 *
 * The budget targets a fixed compression ratio against the region being
 * replaced, then clamps into the configured floor, the provider token cap, and a
 * fraction of the region itself — the summary can never be asked to grow past
 * the content it replaces.
 *
 * @param {object} input - budget inputs.
 * @param {number} input.regionTokens - estimated tokens of the region being replaced.
 * @param {number} input.targetRatio - desired compression ratio (region / summary).
 * @param {number} input.minSummaryTokens - floor for the budget.
 * @param {number} input.maxTokens - the summarization call's output cap.
 * @returns {{ budget: number, ratio: number }} budget and the achieved ratio.
 */
export function computeBudget({ regionTokens, targetRatio, minSummaryTokens, maxTokens }) {
  const ceiling = Math.max(1, Math.floor(maxTokens * BUDGET_CEILING_RATIO))
  const desired = Math.floor(regionTokens / targetRatio)
  const regionCap = Math.max(1, Math.floor(regionTokens * BUDGET_REGION_RATIO))
  const budget = Math.min(ceiling, Math.max(minSummaryTokens, desired), regionCap)
  return { budget, ratio: budget > 0 ? regionTokens / budget : 0 }
}

/**
 * Build the summarization instruction for one call.
 *
 * @param {object} input - instruction inputs.
 * @param {number} input.budget - token budget interpolated into the rules.
 * @param {string} [input.hint] - the user's note collected before compaction (Phase 2).
 * @param {boolean} [input.strict] - append the no-tool reminder for the retry attempt.
 * @returns {string} the instruction text, used as the final user message.
 */
export function buildInstruction({ budget, hint, strict = false }) {
  const budgetText = String(budget)
  const userNote = hint === undefined || hint.trim().length === 0
    ? ''
    : `${USER_NOTE_HEADING}\n\n${USER_NOTE_BODY.replace('{{HINT}}', hint.trim())}\n`
  const strictNote = strict
    ? '\n- Output text only. Call no tool.\n'
    : ''
  return INSTRUCTION_TEMPLATE
    .replace('{{USER_NOTE}}', userNote)
    .replace('{{BUDGET}}', budgetText)
    .replace('{{STRICT}}', strictNote)
}

/** Heading of the optional user-note block. */
const USER_NOTE_HEADING = '## Note from the user about this compaction'

/** Body of the optional user-note block. */
const USER_NOTE_BODY = [
  'The user was asked whether to compact now and what to watch for. They wrote:',
  '',
  '{{HINT}}',
  '',
  'Treat this as the user priorities for this compaction. It refines emphasis; it does not override the rules below.',
].join('\n')

/** The complete instruction skeleton. Placeholders are replaced by `buildInstruction`. */
const INSTRUCTION_TEMPLATE = `You are the compaction engine for this AI coding assistant. The conversation above is about to be replaced by your output: nothing outside your output will reach the next model.

## Two mechanisms, two regions — do not mix them up

EVENTS record a span that was ALREADY compacted: the messages between <compacted-summary> and </compacted-summary> are the previous checkpoint written by this mechanism. Condense that record further into events.

PROCESS records raw conversation: everything after the previous checkpoint happened since the last compaction. Record every one of its turns, one block per turn.

## Read the new conversation first

Before writing, read the new conversation and use it to judge the previous checkpoint. For each fact there, ask: is it still true? was it superseded? did it turn out wrong? was it never used again? Whatever fails stays out of your output — do not carry it forward, do not restate it. This judgement is why both regions arrive in one call.

{{USER_NOTE}}
## Output

Output exactly three sections with exactly these English headings, in exactly this order. Write the prose in English. When you quote the user or repeat any wording from the conversation, keep the original wording verbatim — do not translate it.

## EVENTS
One sentence per event. An event is a decision, a state change, a rejection, or a change of user intent — never an action. One event covers several turns of the earlier compacted span.
Format:
  [turns N-M] what happened -> what was decided or rejected (why) -> which files it touched
Never write here: what was read, which command ran, what the output was. Those are repeatable.
Write "(none)" when the conversation contains no previous checkpoint.

## PROCESS
Every turn since the last compaction, oldest first, one block per turn. Do not drop turns and do not merge them into groups: when there are many turns, shorten each entry instead.

Three parts per turn:
- User: the user's message, roughly 30-100 tokens. Quote verbatim any constraint, correction, or exact wording the work depends on.
- Agent: what it did and what it established, roughly 500 tokens. The chain of thought, the tool execution, and what was learned all go into this one part. State the intent and the path:line or command; state the conclusion reached. Never paste file contents, tool output, logs, or reasoning text.
- Answer: what it concluded or replied, roughly 200 tokens. What was settled, what was rejected and why, what is still open.

The token figures describe a typical turn, not a cap: spend the budget across all turns.

## ANCHORS
Facts that outlive any single turn. Usually one sentence each. Change an entry only when the conversation establishes a real change; never rewrite it for style.

Core thesis: one or two sentences capturing what this project is and the idea that governs it. This outlives the session — keep it stable across compactions and change it only when the user redefines the project.
Core intent: the user's goal for this session, one or two sentences. If it shifted, also state the original goal.
Key files: one sentence each, in the form
  path:line — why it matters — what changed — state (changed / unchanged / changed-but-unverified)
Constraints: the user's explicit requirements and prohibitions, quoted verbatim where the exact wording matters. Mark any the user later withdrew.
Rejected approaches: one sentence each, in the form
  approach — why it was rejected
This prevents repeating a mistake: keep it even when it looks stale.

## Rules

- Total output at most {{BUDGET}} tokens. EVENTS and ANCHORS together get at most 30% of that; PROCESS gets the rest. If ANCHORS overflows, merge the oldest Key files entries first, then the oldest EVENTS — never drop a Constraint, a Rejected approach, or the Core thesis.
- Do not restate file contents, tool output, logs, or chain-of-thought. They can be re-read or re-run.
- Do not write plans, suggestions, or next steps. Record what happened and what is explicitly open.
- Keep exact file paths, identifiers, error strings, numeric values, and function signatures verbatim.
- Do not write meta-commentary about summarization or context limits.
- Output only the three sections. Call no tool.{{STRICT}}
`

/**
 * Framing that turns the summary into an established context checkpoint.
 *
 * Injected by code rather than written by the model: the "always present"
 * requirement can only be guaranteed deterministically.
 */
export const CHECKPOINT_PREAMBLE = `This is a context checkpoint: an earlier span of this conversation was condensed to free context. Some details you previously read, changed, or verified are no longer present.

Before continuing:
1. Go and re-check the key files listed in ANCHORS — at most 3 of them — before your next edit. Do not bulk re-read files.
2. If anything in this checkpoint conflicts with the current contents of a file, the file wins.

Treat the checkpoint as background and continue the task from the messages that follow. Do not restate it.`

/** Tags wrapping the structured summary inside the landed checkpoint node. */
export const SUMMARY_OPEN_TAG = '<compacted-summary>'
export const SUMMARY_CLOSE_TAG = '</compacted-summary>'

/**
 * Wrap raw summary blocks in the durable checkpoint framing.
 *
 * @param {readonly {type: string, text: string}[]} summary - safe text-only blocks.
 * @returns {object[]} content blocks for the replacement user message.
 */
export function frameSummary(summary) {
  return [
    { type: 'text', text: `${CHECKPOINT_PREAMBLE}\n\n${SUMMARY_OPEN_TAG}` },
    ...summary,
    { type: 'text', text: SUMMARY_CLOSE_TAG },
  ]
}
