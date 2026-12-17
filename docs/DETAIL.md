# Segmented compaction

DeepSeek Harness's shipped compaction backend summarizes a conversation into an
eight-section portrait of the whole session: primary request, key concepts, files,
errors, pending jobs, current work, next step, critical context. That shape
globalizes. It says what the session was about, not what any particular turn
decided, so the assistant that reads the checkpoint after a compaction reliably
loses the middle of the conversation — the part where a wrong approach was ruled
out, a constraint was quoted verbatim, or a file was changed for a specific
reason.

This bundle replaces that summarizer with a three-section checkpoint, adds a
command that accepts a note, and puts a per-session switch for automatic
compaction in the composer.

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

`/better-compact [note]` runs the same backend and optionally carries a note for
the summarizer. The note reaches the prompt as a labelled block, and the command's
result row is expandable: it contains the checkpoint it just produced, because the
Web UI only renders its dedicated compaction card for a command named exactly
`compact`.

With no inline note, `/better-compact` asks one optional-reminder question
through `userQuestions`: type a reminder and submit to include it, or choose
Skip to compact immediately without one. The manual prompt waits up to
`askTimeoutMs` (60 seconds by default); a timeout, missing question service, or
failing provider still compacts without a note. Only cancellation of the command
stops before compaction. The card does not ask whether to compact — the command
itself is that decision. When inline arguments reach the handler (for example
`/better-compact note`), they become the note directly and the prompt is
skipped.

## The per-session automatic-compaction switch

The composer tool row carries a small pill that reads `自动压缩 开` or
`自动压缩 关`. It is a real `role="switch"` button: click or press it to flip the
value for the session on screen.

- **On (default for every new session):** when the measured request reaches the
  threshold (30% of the window in the bundled presets), the engine first shows
  the question card described below: compact now or later, plus an optional note
  for the summarizer. A timeout or skipped question proceeds without a note.
- **Off:** that session stops compacting automatically. All automatic routes —
  step pressure, model-switch pressure (DSH 0.3.0-rc.2) and recovery from a
  context-overflow error — return before any work, and nothing is asked. The only
  way to compact while the switch is off is to run the command yourself.
- **Manual stays manual:** `/better-compact [note]` and the shipped `/compact` are
  not gated by the switch. The manual command may prompt once for an optional
  reminder, but never asks permission to compact; the note still reaches the
  summarizer.
- **Per session, persisted locally:** values live in
  `~/.dsh/better-compact-sessions.json` (under `DSH_HOME` when the host sets it).
  Only explicit "off" sessions are written down; a session with no record is on.
  Closing a session, switching to another one or restarting the app keeps the
  choice, and switching session A off never touches session B.
- **Applies immediately:** the engine reads the store on every automatic pass, so
  flipping the pill in a running turn changes what the very next step does.

### Asking before compaction is the default

`askBeforeCompact` defaults to `true`. When a session's switch is on and an
automatic pass reaches the threshold, it asks two questions in one card:

1. whether to compact now — `现在压缩` or `稍后再说`;
2. what the summarizer should be reminded of (free text, can be skipped).

The wait is 60 seconds. A timeout, a missing window, a skipped question, or an
unanswerable caller all continue with compaction and no note, because not
compacting is what overflows the window. Only an explicit `稍后再说` postpones the
pass, and only for a 60-second cooldown so the next step does not ask again
immediately. While a session's switch is off, nothing is asked regardless of this
setting. Only a preset that explicitly sets `askBeforeCompact: false` opts into
silent automatic compaction while its session switch is on.

### How the browser half talks to the engine

The bundle's Host row waits for `webServer` via `ctx.inject(['webServer'], …)`
and only then registers `/api/better-compact/switch` on that scoped context. The
deferred mount matters on a cold start: the Host row can activate before the web
server service exists, so reading it once synchronously in `apply()` would skip
registration for the whole process and the composer pill would report
`HTTP 404` / `不可用` even while automatic compaction still works. The dynamic
injection also remounts the route if the web server is replaced.
`GET ?sessionId=…` returns `{ ok, sessionId, auto }`; `POST` with
`content-type: application/json` and `{ sessionId, auto }` stores the value and
returns what was actually saved. The route validates the id and the boolean,
caps the body at 4 KiB, rejects non-JSON content types, and answers JSON for
every outcome. It only touches this plugin's preference file. If the read fails,
the pill disables itself, reads `不可用` and puts the reason in its tooltip. If a
save fails, the last confirmed state stays (`aria-checked` unchanged), the pill
reads `重试`, and its tooltip carries the reason; clicking sends the same write
again. It never shows a value the Host did not accept.

## Limitations

- The three-section shape is enforced by prompt and validated afterwards; a model
  that ignores the instruction produces a warning in the run log, never a failed
  compaction.
- Cost and latency follow the region size. A session that has never been compacted
  asks one model call to read its entire history; if the provider streams nothing
  for five minutes, its own idle watchdog aborts the attempt and the history is
  left unchanged.
- Presets this bundle does not override keep the shipped backend. The bundle patch
  covers `standard`, `ptc`, `minimal`, and `cordis`. A session that was already
  open before the plugin was installed keeps its old preset composition until DSH
  restarts or a new session is created. The composer switch route is Host-global,
  so the pill can appear and respond in such a session even though that session's
  old composition has neither this engine nor `/better-compact` yet. Restarting
  DSH after installation is required for existing sessions to pick both up.
- Diagnostics are written to `~/.dsh/better-compact-runs.jsonl` (one record per
  attempt) when `runLog` is enabled.
