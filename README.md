# better-dsh-compact

A [DeepSeek Harness](https://github.com/deepseek-ai/dsh) bundle that replaces the
shipped compaction summarizer with a three-section checkpoint, adds a
note-taking `/better-compact` command, and asks before an automatic compaction
runs.

The shipped backend summarizes a conversation into an eight-section portrait of
the whole session. That shape globalizes: it says what the session was about, not
what any particular turn decided. This bundle replaces it with:

| Section | Covers | Shape |
|---|---|---|
| `## EVENTS` | a span that was **already compacted** (the previous checkpoint) | one sentence per event, one event covering several turns |
| `## PROCESS` | **every raw turn since the last compaction** | per turn: User 30–100 / Agent ~500 / Answer ~200 tokens |
| `## ANCHORS` | facts that outlive a turn | core thesis / core intent / key files / constraints / rejected approaches |

Prose is written in English; anything quoted from the conversation keeps its
original wording. One model call produces the whole checkpoint.

## What you get

- **Segmented checkpoints** — the three-section summary above, sized against the
  region it replaces. Default target ratio 1:18, clamped to `[15, 20]`; the budget
  is `clamp(regionTokens / targetRatio, minSummaryTokens, 0.9 × maxTokens)`.
- **`/better-compact [note]`** — runs beside the shipped `/compact` (which stays
  registered and untouched) and carries an optional note for the summarizer. The
  command's result row is expandable and shows the checkpoint it just produced.
  (The Web UI renders its dedicated compaction card only for a command literally
  named `compact`, so a generic command row is how this one becomes readable.)
- **Ask before compacting** — before an automatic pass, one card asks whether to
  compact now and what the summarizer should be reminded of. The wait is
  `askTimeoutMs` (60 s). Only an explicit "later" postpones the pass; a timeout,
  a skipped question, or no window all continue with compaction and no note,
  because not compacting is what overflows the window.
- **Stall watchdog and retry** — a provider's own stream idle timeout is measured
  in minutes. This backend watches the stream itself: a long wait for the first
  byte (`firstTokenTimeoutMs`, default 180 s) is tolerated, a silence after the
  stream started (`stallTimeoutMs`, default 60 s) is treated as a stall, and the
  summarization is retried (`stallRetries`, default 2). A cancellation from the
  turn is never retried.
- **Run log** — one JSON record per attempt in `~/.dsh/better-compact-runs.jsonl`:
  region size, budget, time to first chunk, chunk count, longest gap, duration,
  outcome. Compaction failures used to leave no evidence anywhere.

## Install

Requires DeepSeek Harness desktop **0.3.0-rc.1** (the bundle patch restates that
version's preset plugin lists — see [Limits](#limits)).

```powershell
gh repo clone Gavin-aa/better-dsh-compact
```

Then in DSH: **Plugins → Add plugin →** choose the cloned directory. Or from an
agent session:

```
plugin_manager  action=install_bundle  target=<path to the cloned directory>
plugin_manager  action=set_bundle      target=better-dsh-compact  enabled=true
```

`install_bundle` installs the package and `set_bundle` adds it to
`dsh.profile.bundles`; a bundle that is only a dependency contributes nothing.
Then **restart DSH**: the patch is picked up live, but the host imports plugin
modules once and keeps them in its ESM cache, so a fresh JavaScript generation
needs a restart.

On a development checkout Node resolves a symlinked package by its real path, so
the directory needs its own `node_modules` linked to the profile's installed
packages:

```powershell
New-Item -ItemType Junction -Path .\node_modules `
  -Target "$env:USERPROFILE\.dsh\profiles\node_modules"
```

## Configuration

Base-engine keys, validated by `compaction-basic` (values used by the bundled
preset overrides):

| Key | Value | Meaning |
|---|---|---|
| `thresholdRatio` | `0.30` | compact when the measured request reaches 30% of the window |
| `retainRatio` | `0.02` | keep the newest 2% of the window verbatim |
| `maxTokens` | `20000` | summary output cap; the dynamic budget may use up to 90% of it |
| `auto` | `true` | automatic pressure compaction |
| `compactionRetries` / `maxOverflowRetries` | `1` | retry budgets of the base engine |

Keys owned by this backend:

| Key | Default | Meaning |
|---|---|---|
| `targetRatio` | `18` | desired compression ratio, accepted range `[15, 20]` |
| `minSummaryTokens` | `1200` | floor for the dynamic budget |
| `askBeforeCompact` | `true` | ask before an automatic compaction |
| `askTimeoutMs` | `60000` | how long that question waits before compaction proceeds without a note |
| `declineCooldownMs` | `60000` | how long an explicit "later" suppresses asking again |
| `runLog` | `true` | append one record per summarization attempt to `~/.dsh/better-compact-runs.jsonl` |
| `firstTokenTimeoutMs` | `180000` | how long a summary stream may go without its first chunk |
| `stallTimeoutMs` | `60000` | how long a gap between chunks may last before the attempt is abandoned |
| `stallRetries` | `2` | retries after a stall or transport failure, `0`–`5` |

The measurement is anchored on the provider's reported usage, cached input
included. When a region is compacted, the summarizer reads the whole region in one
call.

## How it is wired

`package.json` declares `dsh.bundle.patch`; `cordis.patch.yml` is the whole
composition:

- it inserts one Host row, `better-compact-host`, named `better-dsh-compact`
  (an inert module — the engine is mounted per preset);
- it overrides the four shipped agent presets `standard`, `ptc`, `minimal`,
  `cordis`: each declaration is restated with its full plugin list and exactly two
  changes — `compaction-basic` becomes `better-dsh-compact/engine`, and the
  tool-result pruner is dropped from the group.

The override exists because a shipped declaration lives inside `app.asar` and a
declaration cannot be changed in place at runtime (the registry rejects a second
registration of the same preset id). Do not mount `tool-result-pruner` in the
group: the base engine reads it through `ctx.get('toolResultPruner')`, and it
truncates tool results before the summarizer sees them.

`lib/index.js` extends `BasicCompactionEngine` from
`@deepseek-ai/dsh-compaction-basic` and overrides only:

| Method | Why |
|---|---|
| `summarize()` | three-section instruction, ratio-targeted budget, one call, retry without tool schemas when the model answers with a tool call |
| `compactRegion()` | the one place both automatic triggers pass through; asks the user and installs a pending note before the base engine reads it |
| `streamSummary()` | two-phase idle watchdog and retry around `ctx.llm.stream()` |

Trigger policy, retention, transactions, the compaction lock and the shrink guard
stay with the base engine.

## Files

```
lib/index.js       the engine (extends BasicCompactionEngine)
lib/prompt.js      instruction, budget math (pure, no DSH imports)
lib/validate.js    output validation — warns, never fails a compaction (pure)
lib/approval.js    questions and answer policy for the pre-compaction ask (pure)
lib/stall.js       retry policy and stream statistics (pure)
lib/command.js     /better-compact
lib/host.js        inert Host row so the package manifest resolves
diagnose.js        read-only host diagnostic (optional, dev)
cordis.patch.yml   bundle patch: Host row + four preset overrides
locale/, icon.svg  Plugin Manager display metadata
docs/DETAIL.md     the detail page shown in Plugin Manager
test/              node:test unit tests + behavioural and load checks
```

## Verify

```powershell
npm test            # 57 unit tests over the pure modules
npm run test:approval   # 21 behavioural checks driving the real engine methods
npm run smoke       # 11 load checks against the installed base engine
npm run verify      # all three
```

## Limits

- **Preset coverage.** Only `standard`, `ptc`, `minimal` and `cordis` are
  overridden. Other presets in the profile keep the shipped backend. Presets
  derived in memory by another plugin (for example `dsh-custom-preset`) cannot be
  reached by a Loader row and need the same configuration passed through their own
  `compactionBackend` block.
- **Version pinning.** The overrides restate the shipped preset plugin lists of
  DSH 0.3.0-rc.1. When a DSH upgrade renames or adds a package in those presets,
  the restated declaration becomes invalid and sessions using it fail to start
  with a generic error. Re-sync the lists from the new `app.asar` before upgrading.
- **Validation is advisory.** `validateSummary` reports missing sections, a wrong
  order, or an over-budget summary in the run log; it never fails a compaction.
- **Cost follows region size.** A session that has never been compacted asks one
  model call to read its entire history. A stalling provider is retried, not
  resumed: an abandoned attempt produces nothing and the next attempt starts over.
- **`/better-compact` does not ask** — the command argument is the note.

## License

MIT
