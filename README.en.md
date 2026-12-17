# better-dsh-compact

A [DeepSeek Harness](https://github.com/deepseek-ai/dsh) bundle that replaces the
shipped compaction summarizer with a three-section checkpoint, adds a
note-taking `/better-compact` command, and puts a per-session switch for
automatic compaction in the composer.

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
- **A per-session auto-compaction switch** — a small pill in the composer tool row
  reads `自动压缩 开` or `自动压缩 关`. New sessions default to **on**: at 30% of
  the window it first shows the card asking whether to compact now and what to
  remind the summarizer of (waits up to 60 seconds). Click it off and that
  session stops compacting automatically at the threshold and stops asking too;
  only the manual command is left. Click again to turn it back on. The value is
  stored per session in `~/.dsh/better-compact-sessions.json`, survives restarts,
  and switching session A off does not touch session B. It is read on every
  automatic pass, so a click applies to the next step of a turn that is already
  running.
- **`/better-compact [note]`** — runs beside the shipped `/compact` (which stays
  registered and untouched). Typing just `/better-compact` first shows one
  optional-reminder question: "想给摘要器留一句提醒吗？" Type and submit to
  compact with that reminder; choose Skip to compact immediately without one.
  The prompt waits at most 60 seconds (`askTimeoutMs`) and then compacts without
  a note. If the composer supports inline arguments, `/better-compact note`
  still takes the one-message shortcut and does not prompt. There is no
  "compact now or later" choice on this card — invoking the command already
  asked for compaction. It still works with the switch off: only automatic
  compaction is switched off, the manual command is always there. The command's
  result row is expandable and shows the checkpoint it just produced. (The Web
  UI renders its dedicated compaction card only for a command literally named
  `compact`, so a generic command row is how this one becomes readable.)
- **Asking first is the default** — `askBeforeCompact` defaults to `true`. While
  a session's switch is on and a pass reaches the threshold, one card asks
  whether to compact now and what the summarizer should be reminded of. The wait
  is `askTimeoutMs` (60 s by default) and the note goes verbatim into the
  summary instruction. Only an explicit "later" postpones the pass; a timeout, a
  skipped question, or no window all continue with compaction and no note,
  because not compacting is what overflows the window. With the switch off
  nothing is asked and nothing runs automatically. An explicit
  `askBeforeCompact: false` in a preset is the only way to opt into silent
  automatic compaction.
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
Then **restart DSH, also so existing sessions pick up the engine and command**: the patch and Host/browser halves are picked up live, but the host imports plugin modules once and keeps them in its ESM cache, so a fresh JavaScript generation needs a new process. A session that was already open before the plugin was installed also keeps its old preset composition — it never gains `better-compact/engine` or `/better-compact`. After a restart it is recomposed from the new preset. The switch itself can respond immediately because its route is global to the host, but that old session's compaction still uses its original engine until a restart or a new session.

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
| `askBeforeCompact` | `true` | when a session is switched on and reaches the threshold, show the ask card (compact now/later plus optional note); only an explicit `false` compacts silently. With the session switch off, nothing is asked either way |
| `askTimeoutMs` | `60000` | how long the automatic ask card or the manual `/better-compact` note prompt waits before compaction proceeds without a note |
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

- it inserts one Host row, `better-compact-host`, named `better-dsh-compact`: it
  gives the package a resolvable name, hands the browser half (`client.js`) to
  `dsh-client-modules`, and mounts the switch route
  `GET/POST /api/better-compact/switch` after the web server becomes available
  through `ctx.inject(['webServer'], …)` (so a replaced server is remounted too).
  Reading `webServer` once synchronously inside `apply()` is not safe: on a cold
  start this row can activate first, see `undefined`, return early, and never
  register the route; the composer pill then stays at "自动压缩 不可用" / HTTP 404.
  The engine itself is not on this row; it is mounted per preset;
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
| `compactIfNeeded()` | the gate for step pressure and context-overflow recovery: it reads the session switch, and when the switch is off it returns `null` before the base engine runs — no compaction and no question. Manual `compactNow` does not pass through it |
| `compactPressure()` | the gate for the direct pressure entry used by DSH 0.3.0-rc.2's model-switch branch, which bypasses `compactIfNeeded()`: when the switch is off it returns `null` before the target threshold is priced; when on, it delegates unchanged to the base engine. Manual `compactNow` never calls it |
| `summarize()` | three-section instruction, ratio-targeted budget, one call, retry without tool schemas when the model answers with a tool call |
| `compactRegion()` | reached when a switched-on session hits the threshold: asks first by default and installs the pending note; only an explicit `askBeforeCompact: false` makes it silent |
| `streamSummary()` | two-phase idle watchdog and retry around `ctx.llm.stream()` |

It also adds `compactWithNote()` for the manual command: it installs the inline
or prompted reminder and delegates to the base `compactNow()`, independent of
the automatic switch.

Trigger policy, retention, transactions, the compaction lock and the shrink guard
stay with the base engine.

The browser half is one small React component registered through
`ctx.slots.register` on `conversation.input.left` (the composer tool row). It
reads the switch by `sessionId` and writes on click. If the read fails it disables
itself and reads unavailable; if a save fails it keeps the last confirmed state,
shows `重试` and puts the reason in `title`, so it never pretends the flip
worked. It only issues same-origin `fetch` requests; the route only accepts
`application/json` POSTs and only reads or writes the plugin's own preference
file.

## Files

```
client.js          browser half: the 自动压缩 switch in the composer tool row
lib/index.js       the engine (extends BasicCompactionEngine)
lib/switches.js    per-session switch store, default on, persisted to ~/.dsh/better-compact-sessions.json
lib/route.js       GET/POST /api/better-compact/switch
lib/host.js        exact-name Host row: registers the route, exposes ./client
lib/prompt.js      instruction, budget math (pure, no DSH imports)
lib/validate.js    output validation — warns, never fails a compaction (pure)
lib/approval.js    pure questions/answer policy, plus the optional-note prompt used by both automatic asks and the manual command (no DSH imports)
lib/stall.js       retry policy and stream statistics (pure)
lib/command.js     /better-compact
diagnose.js        read-only host diagnostic (optional, dev)
cordis.patch.yml   bundle patch: Host row + four preset overrides
locale/, icon.svg  Plugin Manager display metadata
docs/DETAIL.md     the detail page shown in Plugin Manager
test/              node:test unit tests + behavioural and load checks
```

## Verify

```powershell
npm test                # 84 unit tests: pure modules, switch store, manual note prompt, HTTP route, Host wiring
npm run test:approval   # 21 behavioural checks driving the real engine methods (default ask-first path: question, wait, note, decline cooldown)
npm run test:switch     # 29 behavioural checks: on asks first and carries the note; off skips step pressure, model-switch pressure and overflow recovery without asking; per-session persistence; manual command and its note unaffected
npm run smoke           # 13 load checks against the installed base engine
npm run verify          # all of the above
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
- **`/better-compact` asks for the note, not permission to compact.** Invoking
  the command already asks for compaction. With no inline argument it shows one
  optional free-text reminder question through `userQuestions`; submitting uses
  the note, while Skip, a timeout (`askTimeoutMs`), a missing question service,
  or a failing provider all proceed without a note. Cancelling the command
  itself stops before compaction. Inline `/better-compact note` skips the
  prompt when the argument reaches the handler.
- **The switch lives in the desktop/Web composer.** Hosts without a `webServer`
  (plain CLI, TUI) have no control and behave as if it were on. The preference is
  local only and is not part of the session log, so another machine starts on.
- **Off really means no automatic compaction.** Step pressure and recovery after
  a request overflows the window go through `compactIfNeeded`; DSH 0.3.0-rc.2's
  model-switch pressure goes directly through `compactPressure` and is stopped by
  the same switch there. All three are skipped, with no question, while the
  switch is off. The price is that you have to remember `/better-compact` when
  the window fills up; the manual command, `/compact`, the session and other
  plugins are unaffected.

## License

MIT
