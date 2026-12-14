# Segmented compaction

DeepSeek Harness's shipped compaction backend summarizes a conversation into an
eight-section portrait of the whole session: primary request, key concepts, files,
errors, pending jobs, current work, next step, critical context. That shape
globalizes. It says what the session was about, not what any particular turn
decided, so the assistant that reads the checkpoint after a compaction reliably
loses the middle of the conversation — the part where a wrong approach was ruled
out, a constraint was quoted verbatim, or a file was changed for a specific
reason.

This bundle replaces that summarizer with a three-section checkpoint and adds a
command that accepts a note.

## What a checkpoint contains

| Section | Scope | Rule |
|---|---|---|
| `## EVENTS` | history already compacted by an earlier pass | one sentence per event; an event spans several turns and is never a single action |
| `## PROCESS` | every turn since the last compaction | three parts per turn — User (30–100 tokens), Agent, Answer; turns are never dropped or merged |
| `## ANCHORS` | the whole project | core thesis, core intent, key files with their current state, constraints, rejected approaches |

Prose is English; anything quoted from the conversation keeps its original
wording, so a Chinese instruction stays Chinese. The summary is sized against the
region it replaces — default target ratio 1:18, clamped to [15, 20] — and one
model call produces the whole checkpoint.

## Commands

`/compact` is untouched and still available.

`/better-compact [note]` runs the same backend and additionally carries a note for
the summarizer. The note reaches the prompt as a labelled block, and the command's
result row is expandable: it contains the checkpoint it just produced, because the
Web UI only renders its dedicated compaction card for a command named exactly
`compact`.

## Automatic compaction asks first

When automatic pressure compaction is about to run, the session asks two questions
in one card:

1. whether to compact now — `现在压缩` or `稍后再说`;
2. what the summarizer should be reminded of (free text, can be skipped).

The wait is 60 seconds. A timeout, a missing window, a skipped question, or an
unanswerable caller all continue with compaction and no note, because not
compacting is what overflows the window. Only an explicit `稍后再说` postpones the
pass, and only for a 60-second cooldown so the next step does not ask again
immediately.

## Limitations

- The three-section shape is enforced by prompt and validated afterwards; a model
  that ignores the instruction produces a warning in the run log, never a failed
  compaction.
- Cost and latency follow the region size. A session that has never been compacted
  asks one model call to read its entire history; if the provider streams nothing
  for five minutes, its own idle watchdog aborts the attempt and the history is
  left unchanged.
- Presets this bundle does not override keep the shipped backend. The bundle patch
  covers `standard`, `ptc`, `minimal`, and `cordis`.
- Diagnostics are written to `~/.dsh/better-compact-runs.jsonl` (one record per
  attempt) when `runLog` is enabled.
