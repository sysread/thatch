# Per-Message Nudge Pipeline

Behavior is described in runtime terms; the host-surface registrations and the HostCapabilities mapping are in [opencode-plugin.md](opencode-plugin.md).

Runs on every user message. Priority tiers share one embedding
computation. The pipeline injects *synthetic parts*---text the model sees in
the conversation but the user does not see in the TUI. This is the inverse of
toast notifications, which are TUI-visible but model-invisible.

The nudge pipeline is thatch's core innovation. It is not a passive
store-and-retrieve system. It is a nudge layer that changes agent behavior by
injecting context at the right moment. See [extraction.md](extraction.md) for
the extraction pipeline (plugin-driven on opencode; nudged on MCP hosts only),
[prediction-engine.md](prediction-engine.md) for the
prediction auto-fire, and [behavior-engine.md](behavior-engine.md) for the
behavior auto-fire.

## What it does

On every user message, thatch runs through the priority tiers:

1. **Extraction nudge** (MCP hosts only)---if tool interactions are queued,
   tell the agent to extract. Claude Code prints the queued payload inline
   (the parent processes it in its own context, no sub-agent); Cursor
   tells the agent to dispatch an extractor. There is deliberately no
   opencode extraction nudge: extraction is plugin-driven at session idle.
2. **Recall nudge**---semantically search stored memories for context
   relevant to the user's prompt.
3. **Prediction nudge**---surface user decision-model predictions relevant to
   the current situation.
4. **Behavior nudge**---surface LLM self-discipline rules relevant to the
   current situation.
5. **Locutus nudge**---surface the user's drafting-voice rules when the
   prompt looks like a drafting request. Scans only the global store (the
   drafting voice is the user's, not a repo's) and renders the capped
   locutus.profile preamble ahead of the rules. See
   [locutus-engine.md](locutus-engine.md).

Tiers 2--5 fire independently and share one embedding computation. Tier 1
(extraction) exists only on the MCP path.

### Handle now, never park

Sessions used to read a nudge, add it to their task list, and report it as
remaining work instead of handling it. Every task-like nudge now says when to
act and forbids parking:

- Each tier above ends its instructions with a *handle-now line*: act on
  this turn, and do not add it to your task list or report it as remaining
  work. The shared refusal comes from `notTaskListWork` in
  `src/prompts.ts`, so the wording cannot drift between nudges.
- The hygiene report is not a per-message tier. It rides the session-start
  reminder, and its instructions (`hygieneNudgeDirective`) say to tend the
  store right after the user's request. It also carries the worktree-
  scoped identity-drift notice (a renamed/moved/re-hosted repo's suggested
  rename command - see [hygiene.md](hygiene.md)); when the report has
  multiple lines, each line renders with its own `[thatch hygiene]`
  prefix. When the user's work runs longer,
  the agent dispatches a sub-agent now (in the background where the host
  supports it) and passes it the report.
- The Cursor extraction nudge already dispatches a sub-agent; its
  handle-now line says to dispatch on this turn. The Claude Code inline
  nudge never offers a sub-agent, because processing inline is what ended
  the dispatch loop (GitHub issue #22).
- In the extraction nudge's polite tier, the handle-now line sits before
  the "system nudge, not user input" ending, which stays last. In the
  prediction and behavior blocks, it sits directly above the snapshot
  footer, which stays last.

The write nudge, the version warning, chat wake notifications, and watcher
notifications carry no handle-now line. The write nudge is already an
"after responding" check on the current turn. The others are events or
messages to relay, not work to park.

## How it works

Two host paths deliver the tiers through different mechanisms. The opencode
path runs in-process with direct event hooks and has FOUR tiers (recall,
prediction, behavior, locutus - extraction is plugin-driven at session
idle, not nudged). The MCP path runs via external CLI hook processes that
communicate with the long-lived MCP server through the sideband socket and
keeps all five; the Claude Code plugin regime delivers the same tiers
in-process through computePluginStage (src/flush.ts) instead.

### opencode path (`src/runtime.ts`, `onChatMessage` - the `session.hook("prompt")` registration)

#### Compaction guard

If the session is in the `compacting` set, thatch checks whether the incoming
message is a compaction summary. If it is, all nudges are suppressed---tools
are blocked during summary generation, so a nudge that says "call
`thatch_memory_recall`" would trigger a blocked-tool error. If the message is
not a compaction summary, compaction has already failed (the auto-continue
never fired). Thatch clears the stale `compacting` flag and proceeds normally.
See [compaction-recovery.md](compaction-recovery.md).

#### Task sub-agent guard

If the session is a child in `childToParent` but not in `extractionChildren`
(a task-dispatched sub-agent), all nudge tiers are skipped and the hook
returns early. Dispatched sub-agents may have restricted tool lists
that exclude the thatch tools, and even where the tools exist the child is
driven by its dispatch prompt, so a nudge only produces "No tool named"
error rounds or noise. See
[session-lifecycle.md](session-lifecycle.md) for the `extractionChildren`
distinction.

#### Tier 1---Extraction nudge: REMOVED from opencode

There is deliberately no extraction nudge on the opencode path. The old
model-driven handshake (nudge → model dispatches a sub-agent → parent acks
with `thatch_extraction_done` → child fetches by a model-copied session ID)
raced its own state machine: the parent's ack accepted the buffer before
the child fetched, a no-claim completion wiped the accepted set, and
mis-targeted IDs made every transition a silent no-op - so the same queued
count re-fired forever while buffered interactions were silently lost (the
September 2026 dispatch-loop report, both defects). Extraction on opencode
is now plugin-driven end-to-end (`triggerExtraction` at session idle); see
[extraction.md](extraction.md). The MCP path keeps its nudge - see below.

#### Tier 2---Recall nudge

- Extracts user prompt text from non-synthetic text parts. Skips if the text
  is shorter than `MIN_PROMPT_LEN` (10 characters, hardcoded). Trivially short
  prompts like "yes" or "ok" match too broadly to be useful.
- Embeds the prompt through the embedding daemon (the resolver's remote embed): `model.queryEmbed(text)`.
- Searches memories via `db.searchWithTotal([repo, "global"], embedding, { limit: 5, minScore: RECALL_THRESHOLD })`.
  `minScore` filters before the slice, so the limit only caps output size;
  `totalAbove` counts everything above threshold, un-capped. This uses
  `searchWithTotal`, not `db.recall`, to avoid inflating recall telemetry.
  The agent has not actually read the memories yet---the nudge only checks
  whether they relate to the prompt.
- Threshold: 0.55 (env: `THATCH_RECALL_THRESHOLD`).
- If matches survive: injects `recallNudge(matches, totalAbove)` as a
  synthetic text part and fires a toast notification via the session-tab
  bridge's toast event. When `totalAbove` exceeds the shown count, the
  nudge says "Top 5 of 43 memories relate to this prompt" instead of a
  bare count. A bare "5 memories relate" reads to the model as "nothing
  else matches", so the model defers the recall call.
- Wrapped in its own try/catch. A recall failure does not block prediction or
  behavior tiers.

#### Tier 3---Prediction auto-fire

- Reuses the same embedding from tier 2. No extra model call.
- Scores prediction matchers via
  `db.scorePredictionNudge([repo, "global"], embedding, PREDICTION_THRESHOLD)`.
  This is a mechanical query: the threshold filters across ALL matchers
  first (relevance is the threshold's job), then linked predictions are
  scored by Bayesian confidence, and only then is the result capped at the
  top 5 items. The old cap-then-filter ordering (top-5 matchers sliced
  before the threshold applied) silently dropped most of the firing set on
  dense stores. On thog, 152 of 397 matchers fired for a review prompt;
  the old slice dropped 147 of them before the threshold was consulted.
- Threshold: 0.60 (env: `THATCH_PREDICTION_THRESHOLD`). Higher than recall
  because surfacing a preference nudge is more disruptive---the agent may act
  on it or surface it to the user.
- If matches: injects `predictionNudge(items, tool, { matchersFired,
  itemsTotal })` as a synthetic text part and fires a toast. When the cap
  truncated the set (`itemsTotal > items.length`), the nudge appends a
  "Top 5 of 89 matching predictions shown" line pointing at
  `prediction_query`---the model is supposed to read competing predictions
  for itself, and it can only do that if it knows the shown list is partial.
- Independent try/catch.

See [prediction-engine.md](prediction-engine.md) for the confidence model,
matcher/prediction/edge data model, and the ambiguity-surfacing behavior.

#### Tier 4---Behavior auto-fire

- Reuses the same embedding. One more cosine scan, this time against
  `behavior_matchers`.
- Scores via
  `db.scoreBehaviorNudge([repo, "global"], embedding, BEHAVIOR_THRESHOLD)`.
  Same filter-then-cap ordering and `ScoredNudge` stats as tier 3.
- Threshold: 0.60 (env: `THATCH_BEHAVIOR_THRESHOLD`).
- If matches: injects `behaviorNudge(items, tool, truncation)` as a synthetic
  text part and fires a toast. Truncation is disclosed the same way,
  pointing at `behavior_list`.
- Independent try/catch.

See [behavior-engine.md](behavior-engine.md) for the ham/spam feedback loop
and the self-discipline rule data model.

#### Tier independence

Tiers 2, 3, and 4 all fire independently. Any subset may inject. All share
one embedding computation, reused across three cosine scans against
different tables.

#### Snapshot semantics

A nudge block is computed once, when the message is submitted, and stays
attached to that message for the whole turn - including every model round
trip after mid-turn tool calls. Predictions, behaviors, or memories the
conversation mutates mid-turn do NOT refresh an already-injected block
(`pendingInjections` re-injects the prompt-time text into every outbound
request of the turn, bound to the message it was computed for - see
[opencode-plugin.md](opencode-plugin.md)). The prediction and behavior
blocks therefore end with a snapshot footer naming the store state they
reflect and the live tool to re-check. The recall nudge carries no footer:
it lists memory labels without confidence claims.

### MCP path (`bin/thatch`, `flush-tools` subcommand)

The `flush-tools` subcommand fires on `UserPromptSubmit` (Claude Code) or
`beforeSubmitPrompt` (Cursor). It reads JSON from stdin:

```json
{
  "session_id": "...",
  "conversation_id": "...",
  "prompt": "...",
  "message": "...",
  "text": "...",
  "user_input": "...",
  "input": "..."
}
```

Session ID is `session_id ?? conversation_id`. Prompt text is the first
present field from `prompt`, `message`, `text`, `user_input`, `input`.

Three priority tiers, first match wins:

#### Tier 1---Extraction nudge

- `peekQueue(sessionID)` peeks the file-backed JSONL queue without draining
  it. The queue persists until the extractor completes
  (`extraction_done` with the parent's session id) or the agent calls
  `memory_remember`, which triggers `consumeQueue`. The parent's
  dispatch-time ack resets the escalation counter but does NOT drain - a
  drain at ack time deleted the queue before the sub-agent fetched (the
  accept-before-fetch loss).
- If interactions are pending: increments the missed count, prints
  `extractionNudge(count, missed, sessionID)`.
- Breaks. Tiers 2--3 are skipped.

See [extraction.md](extraction.md) for the file-backed queue and the
`buffer-batch` subcommand that populates it.

#### Tier 2---Recall + prediction + behavior via sideband

- Extracts prompt text. Skips if shorter than 10 characters.
- Connects to the sideband socket and fetches all three in parallel:
  `sidebandMatch`, `sidebandPredictions`, `sidebandBehaviors`. The response
  payloads carry the truncation stats (`totalAbove` for matches,
  `matchersFired`/`itemsTotal` for nudges); clients fall back to the shown
  list's length when an old server omits them (version skew), which renders
  as "no truncation known".
- Same thresholds as opencode: 0.55 recall, 0.60 prediction, 0.60 behavior.
- Concatenates any non-empty results: `claudeRecallNudge`,
  `predictionNudge`, `behaviorNudge`.
- Prints to stdout. Breaks.

The sideband socket lets short-lived hook processes use the warm embedding
model in the long-lived MCP server, avoiding a cold ~34 MB model load on every
prompt. See [sideband.md](sideband.md) for the socket protocol.

#### Tier 3---Static write nudge

Fallback for conversational turns with no tool use and no memory matches.
Prints `claudeWriteNudge()`:

> After responding, check: did you learn new project knowledge, user
> preferences, or corrections worth persisting? If so, save to thatch.

On any error, falls back to the static write nudge. If that import also fails,
silent failure---the hook never blocks the user's prompt over an unrelated
error.

### `flush-predictions` subcommand

Standalone prediction fire---queries the sideband for scored predictions
only. Not installed as a hook. Exists for testing and for hosts that want
prediction-only output. `flush-tools` already fires predictions in tier 2.

### Output format

- **Claude Code**: plain text to stdout. Claude Code feeds hook stdout into
  the agent's context.
- **Cursor**: `--json` flag wraps output as `{ additional_context: "..." }`.
  Cursor injects `additional_context` into the session.

## Thresholds

All thresholds are env-overridable.

| Threshold | Default | Env var |
|-----------|---------|---------|
| Recall nudge | 0.55 | `THATCH_RECALL_THRESHOLD` |
| Prediction auto-fire | 0.60 | `THATCH_PREDICTION_THRESHOLD` |
| Behavior auto-fire | 0.60 | `THATCH_BEHAVIOR_THRESHOLD` |
| Min prompt length | 10 chars | hardcoded (`MIN_PROMPT_LEN`) |

The recall threshold (0.55) is lower than `findDuplicates`'s 0.83
(`DEDUP_PAIR_THRESHOLD`) because "relates to" is a weaker signal than
"duplicate." The prediction and behavior
thresholds (0.60) are higher than recall because surfacing a preference or
self-discipline rule is more disruptive than surfacing a memory---the agent
may act on it or interrupt the user.

## Cap discipline

Every nudge list is capped at the top 5 to bound token cost per message.
Every cap is disclosed. Relevance is decided by the threshold, applied to
all matchers and rows first; the limit only trims the rendered output. The
stats survive the cap (`totalAbove`, `matchersFired`, `itemsTotal`) and the
renderers turn a gap between shown and total into an explicit "Top N of M"
line naming the tool that shows more; the followUp never promises more
than that tool delivers. A silent cap is the failure
mode this replaces: on a 1,700-memory store the old top-5-then-threshold
ordering surfaced an arbitrary 5 of the 150+ memories that scored above
the threshold, and told the model nothing was missing.

## Toast notifications (opencode only)

The bridge toast event is best-effort. If the TUI is not connected (headless
mode), the call is silently ignored. Toasts are model-invisible: they go to
the user only, not into the conversation history.

| Trigger | Message | Variant | Duration |
|---------|---------|---------|----------|
| Recall matches | matched N of M memories (plain N when the cap didn't bite) | info | 3s |
| Prediction matches | N of M predictions surfaced (plain N when the cap didn't bite) | info | 3s |
| Behavior matches | N of M behaviors surfaced (plain N when the cap didn't bite) | info | 3s |
| Extraction child goes idle | new: N, updated: M, deleted: K | success | 4s |

The extraction metrics toast fires only when memories were actually written.
No-save runs produce no toast to avoid notification fatigue.

## Synthetic nudge parts (opencode only)

Per-message nudges (recall, prediction, behavior) ride the prompt-hook /
context-hook pair: the prompt hook computes them and the context hook
appends them to the outbound request's user message - the model sees the
nudge text on every round of its turn, and the user never sees it in the
TUI transcript because the injections never enter the stored message.
Wake nudges (watcher events, chat mail) ride `session.synthetic` inbox
items. The `synthetic` flag is a TUI-visibility marker, not a
model-routing flag. The model sees the nudge text in the conversation. The
user does not see it in the TUI transcript. This asymmetry is what makes the
nudge-injection pattern work: the model can act on the nudge without
cluttering the user's view.

Do not confuse `synthetic` with `ignored`. A part marked `ignored` is dropped
from the LLM-bound message. A part marked `synthetic` is only hidden from the
TUI display. The opencode framework's history serializer filters on
`!part.ignored`, not `!part.synthetic`.

## Interactions with other features

- **Extraction pipeline** ([extraction.md](extraction.md)): the MCP tier 1
  is the extraction nudge. On opencode there is no extraction
  nudge - extraction is plugin-driven at session idle, so the prompt hook
  runs the recall/prediction/behavior tiers only.
- **Memory store** ([memory-store.md](memory-store.md)): tier 2 searches
  stored memories via `db.searchWithTotal()`. This path records no
  telemetry---the agent has not read the memories yet.
- **Prediction engine** ([prediction-engine.md](prediction-engine.md)): tier
  3 scores prediction matchers by cosine, then scores linked predictions by
  Bayesian confidence.
- **Behavior engine** ([behavior-engine.md](behavior-engine.md)): tier 4
  scores behavior matchers by cosine, then scores linked behaviors by
  ham/spam confidence.
- **Sideband IPC** ([sideband.md](sideband.md)): MCP hosts use the sideband
  socket for warm-model access. The hook process sends the prompt text; the
  MCP server embeds it and runs the cosine scans.
- **Compaction recovery** ([compaction-recovery.md](compaction-recovery.md)):
  the nudge pipeline is suppressed during compaction. The compaction guard
  clears stale flags when compaction fails.
- **Session lifecycle** ([session-lifecycle.md](session-lifecycle.md)):
  direct extraction (`triggerExtraction`) is triggered by session idle;
  there is no extraction tier to suppress on opencode.

## Source files

| File | Role |
|------|------|
| `src/runtime.ts` | opencode: per-message nudges (recall/prediction/behavior tiers; no extraction nudge), compaction guard |
| `bin/thatch` | MCP: `flush-tools` and `flush-predictions` subcommands (all 4 tiers) |
| `src/sideband.ts` | MCP: sideband client helpers (`sidebandMatch`, `sidebandPredictions`, `sidebandBehaviors`) |
| `src/prompts.ts` | All nudge formatting functions (`recallNudge`, `claudeRecallNudge`, `predictionNudge`, `behaviorNudge`, `extractionNudge`, `claudeWriteNudge`) |

## Key invariants

- Tier 1 (extraction, MCP only) returns early. Tiers 2-4 are skipped when tier 1 fires.
- Tiers 2-4 share one embedding computation. One embed, three cosine scans against different tables.
- Each tier is wrapped in its own try/catch. A failure in one tier does not block the others.
- Filter-then-cap: the threshold decides relevance across the full matcher/row set; the limit only caps output. Capped output always discloses the gap ("Top N of M").
- The recall nudge uses `searchWithTotal()`, not `db.recall()`, to avoid inflating telemetry. The agent has not read the memories yet.
- The recall threshold (0.55) is lower than prediction/behavior (0.60) because "relates to" is weaker than "should surface to user."
- Nudges are suppressed during compaction. Tools are blocked during summary generation, so a nudge saying "call `memory_recall`" would trigger a blocked-tool error.
- `synthetic` means TUI-invisible, not model-invisible. The model sees the nudge text; the user does not. Do not confuse with `ignored`, which drops the part from the LLM-bound message.
- MCP host hooks must be silent on success. Only `flush-tools` prints. Any stdout from other hooks delays the agent loop.
