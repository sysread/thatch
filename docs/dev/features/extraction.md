# Extraction Pipeline

Automated capture of durable facts from tool interactions. The agent does not
need to remember to save — the system buffers tool calls and nudges the agent
to extract memories from them.

The facts most worth remembering overwhelmingly surface in tool call results
(file contents, command output, API responses, git state) rather than in
conversation prose. So tool calls serve as both the **trigger** and the
**queue**. A fact that exists only in conversation never enters the buffer;
the system prompt instructs the agent to call `thatch_memory_remember`
directly for conversation-derived knowledge.

## What it does

- Buffers every non-`thatch_*`, non-`skill`, non-`task` tool call for later
  extraction
- Two paths: **direct extraction** via a plugin-created child session (the
  only opencode path) and **nudge-based extraction** (MCP hosts only)
- The MCP extraction nudge escalates: polite (0–1 missed), insistent (2),
  all-caps shouting (3+). There is deliberately no opencode nudge: the
  model-driven handshake it required raced its own state machine (acks
  before fetches, no-claim completions wiping in-flight sets, mis-targeted
  session ids making every transition a silent no-op) and was removed —
  see "Key invariants"
- `thatch_get_extraction_payload` fetches queued interactions as JSON,
  keeping the full payload out of the main session's context window; the
  fetch is also the **delivery record** (it claims the entries for that
  fetcher)
- `thatch_extraction_done` completes only the calling child's claimed
  delivery — never the whole accepted set
- AMQP-style buffer lifecycle for opencode: pending → accepted → completed,
  with requeue on failure
- File-backed JSONL queue for MCP hosts (no cross-call state)

## How it works

### Tool interaction buffering

After every tool execution, non-`thatch_*` tool calls are buffered for
later extraction, except harness meta-tools (below).

**opencode** — the `tool.hook("execute.after")` registration in `src/runtime.ts`:

- In-memory ring buffer per session (`ExtractionPipeline` in
  `src/extraction.ts`)
- Max 20 interactions per session
- For child sessions, also tracks new/updated/deleted metrics via
  `childMetrics`
- `tool.execute.after` is a **plugin hook, not a bus event**. Moving it into
  the `event` handler silently never fires it — the event bus has no such
  event
- Filtering rationale: `thatch_*` tools would echo the store back into
  itself; harness meta-tools would create a feedback loop (extraction
  triggers a dispatch or schema load, which gets buffered, which triggers
  another extraction). The deny set matches every known dispatch and
  orchestration spelling: `skill`/`task`/`agent`/`subagent` (the harness
  dispatch tools on opencode, Claude Code, and Cursor), `SubagentHandback`
  (a Claude Code sub-agent's return call, which lands in the parent's
  queue), and `ToolSearch` (Claude Code's deferred MCP tool-schema loader,
  which the extraction nudge itself instructs - buffering it guarantees
  the nudge loop, GitHub issue #22)
- Code Mode `execute` calls are **unwrapped before filtering**
  (`unwrapExecuteThatchCalls` in `src/extraction.ts`): when the call's code
  invokes `tools.thatch_*` tools, the wrapped tools' hook semantics run
  (ack, drain, metrics) and the call itself is never buffered. Matching on
  the outer tool name alone re-queued the pipeline's own dispatch/ack
  traffic every cycle — each extraction run queued the next one, producing
  an infinite dispatch/ack loop (observed live, September 2026). Execute
  calls that touch no thatch tools buffer as normal.

**MCP hosts** — `bin/thatch`, `src/extract-queue.ts`:

- Claude Code: `PostToolBatch` hook → `thatch buffer-batch` (reads JSON from
  stdin: `{ session_id, tool_calls }`)
- Cursor: `postToolUse` hook → `thatch buffer-tool` (reads JSON from stdin,
  single tool, uses `conversation_id`)
- File-backed JSONL queue under
  `$XDG_CACHE_HOME/thatch/queue/<session>.jsonl` (max 20, oldest dropped)
- Silent on success (no stdout) so the agent loop is not delayed
- Filters the same tools as opencode (`mcp__thatch__memory_remember`,
  `mcp__thatch__extraction_done`, `mcp__thatch__*`, `skill`, `task`, `agent`)

### Direct extraction (opencode, the only opencode path)

When a parent session goes idle (`session.status` idle event) with pending
buffer interactions — after `requeueStaleAccepted()` has returned any
timed-out accepted entries to pending:

1. `triggerExtraction` adds the parent ID to the `extracting` set — this
   gates re-triggering while a child runs
2. Peeks the buffer to count pending interactions
3. Creates a child session via
   `session.create({ title: "thatch-extraction", parentID })` - a true
   subagent child of the triggering parent, so the mobile/web
   conversation list (parentID=null filter) never shows it; the runtime
   also records the parent link eagerly (idempotent with the event's)
4. The `session.created` event fires, populating `childToParent` and
   `parentSnapshots` (a snapshot of the full pending buffer at dispatch
   time — journal-recovery data only; claims subsumed the snapshot drain)
5. Adds the child ID to the `extractionChildren` set
6. Prompts the child with `extractionDirectPrompt(count)` — the prompt
   carries no session id at all: the extraction tools resolve the
   child's parent link (childToParent) at the tool-call boundary, so no
   model ever copies an opaque id (a corrupted copy reads as an empty
   queue, and the model cannot catch its own misread — the 2026-11-13
   corrupted-id report)
7. If background sub-agents are enabled
   (`OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS`): `promptAsync`. Otherwise:
   fire-and-forget `prompt`
8. On prompt failure: `cleanupChild` removes the child from all maps and
   deletes the child session. The entries stay pending; the next idle
   retries (there is no nudge fallback)

The child session then:

- Calls `thatch_get_extraction_payload` with no arguments — the host
  resolves the child to its parent's queue through the session link, and
  the fetch **claims** the entries for this fetcher (claim = accept +
  delivery record). A supplied `session_id` is tried first and one that
  resolves nothing falls back to the host resolution, so a corrupted copy
  of the parent's id cannot strand the run
- Runs the [thatch-fact-extractor](../skills.md) skill
- Writes memories via `thatch_memory_remember`
- Goes idle

On child idle (`session.status` idle event, extraction child):

1. `completeClaimed(childID)` — consumes only the entries this child
   claimed via its fetch. A no-claim idle is a no-op: a child that never
   fetched processed nothing, and its idle signal must not drop entries
   another extractor holds
2. Fires a toast with extraction metrics (only if memories were actually
   written)
3. Cleans up all maps
4. `consume(childID)` — drains the child's own buffer
5. Deletes the child session

If the extraction child is deleted before completing,
`requeueClaimed`/`requeueAccepted` returns what it held to pending. If its
completion signal never comes at all, `requeueStaleAccepted` (15 min)
returns the accepted entries to pending — the next idle re-extracts them.

### Nudge-based extraction (MCP hosts)

Claude Code and Cursor have no SDK client to create child sessions and no
plugin lifecycle (each hook invocation is a fresh process), so extraction
there is nudge-driven. When the buffer has pending interactions, the next
user prompt (`UserPromptSubmit`/`beforeSubmitPrompt`) gets an extraction
nudge — and the two hosts take different delivery shapes:

- **Claude Code (inline):** `flush-tools` prints the processing
  instructions and the FULL PAYLOAD (the same JSON `buildExtractionPayload`
  produces) as hook stdout, which `UserPromptSubmit` adds to context. The
  parent processes the payload inline — runs the fact-extractor skill,
  saves memories, then acks with `extraction_done` (its own session id),
  which drains the delivered queue. No sub-agent is dispatched and nothing
  is fetched: the dispatched handshake loops on this host — its exhaust
  class (dispatch tools, sub-agent handbacks, deferred-tool schema loads)
  is open-ended and every new host spelling re-opens the nudge loop
  (GitHub issue #22; the buffer's deny set only ever chases it), so this
  host processes inline and the class dies by construction. When the
  output crosses the ~9,500-character budget (which sits under the host's
  10,000-character stdout cap), the payload body is replaced by the queue
  file's path — the instructions say to Read that file first — so
  delivery degrades to a two-step fetch, never to silence. The payload is
  delivered at every escalation level; only the tone changes. The ack
  clause is regime-keyed within Claude Code: the HOOKS fallback's
  standalone server has no session context on tool calls, so its nudge
  keeps naming the id (there the id's PRESENCE in the ack is the drain
  signal); the PLUGIN regime's bundled server resolves the acking session
  through its raw-id anchor, so its stage nudge teaches the bare ack —
  no id to copy at all.
- **Cursor (dispatched):** the nudge carries the session ID and fetch tool
  name — not the full payload — so the sub-agent calls
  `thatch_get_extraction_payload` to retrieve the interactions as a tool
  response.

**Nudge escalation** (via the file-backed missed counter):

| Missed count | Tone |
|--------------|------|
| 0–1 | Polite |
| 2 | Insistent |
| 3+ | All-caps shouting |

The file-backed queue persists until a memory write saves, or — per host —
until the run's ack arrives. On Claude Code the parent's own
`extraction_done` ack IS the drain (the payload was delivered inline; the
nudge's save-first wording is the guard against an unprocessed ack). On
Cursor the parent's dispatch-time ack resets the escalation counter but
does NOT drain the queue — a drain at ack time deleted the queue before
the sub-agent fetched (the accept-before-fetch loss; the opencode path
removed the handshake for the same failure class).

### Buffer lifecycle (opencode, AMQP-style)

Buffered interactions move through four states in `ExtractionPipeline`
(`src/extraction.ts`):

- **pending** — interactions in the ring buffer. The idle trigger
  (`triggerExtraction`) fires on them; there is no model-facing nudge.
- **accepted** — moved from pending by `accept()` (a parent's legacy ack,
  or a fetcher's claim). Entries are held, not dropped, and are still
  served by the payload provider.
- **completed** — dropped by `completeClaimed()` (the fetcher's completion
  signal) or `completeAccepted()` (the parent session being deleted —
  nothing exists to replay into).
- **requeued** — moved back to pending by `requeueClaimed()` /
  `requeueAccepted()` (child error or deletion before completing) or
  `requeueStaleAccepted()` (15-minute completion timeout).

Key methods:

| Method | Action |
|--------|--------|
| `push()` | Add interaction to pending buffer (capped at 20) |
| `peek()` | Read without clearing |
| `consume()` | Delete the session's pending buffer (called on memory write) |
| `accept()` | Move pending to accepted — hold entries (non-destructive) |
| `claim()` | Accept + record WHICH fetcher received the entries — the delivery record |
| `completeClaimed()` | Drop only the completing fetcher's claimed entries |
| `completeAccepted()` | Drop accepted entries — used on parent deletion |
| `requeueClaimed()` / `requeueAccepted()` | Move held entries back to pending — extractor died |
| `requeueStaleAccepted()` | Requeue accepted entries held longer than 15 min |

### Parent-child delivery (claim semantics)

The payload fetch is the delivery record:

1. `thatch_get_extraction_payload` with a fetcher identity calls
   `claim(parentID, fetcherID)`: the pending buffer is accepted and the
   fetcher's claim records exactly which entries it received
2. The fetcher's completion signal (`extraction_done` or
   `memory_remember` from that child) calls `completeClaimed(fetcherID)` —
   consuming only the claimed entries, by reference identity
3. A completion from a fetcher with no claim is a **no-op** — it processed
   nothing, so it must not drop entries another extractor holds (a sibling
   sub-agent going idle, or a mis-ordered ack, once wiped the whole
   accepted set this way — the accept-then-racing-completion loss)
4. Entries that arrived after the fetch stay pending; the next idle
   re-extracts them

### MCP file-backed queue drain

- `drainExtractionQueue(sessionID)` calls `resetMissedCount` +
  `consumeQueue` (deletes the JSONL file)
- Triggered by: `thatch_extraction_done` called with the parent's
  `session_id` (the extractor's completion), or `thatch_memory_remember`
  called by the parent itself
- `appendBatch` in `extract-queue.ts` self-detects `memory_remember` and
  resets the counter + consumes the queue inline. It detects
  `extraction_done` too, but only resets the counter — draining at the
  parent's dispatch-time ack deleted the queue before the sub-agent
  fetched (the accept-before-fetch loss)

### The `extraction_done` tool

- No-op confirmation (`[acknowledged]`) on opencode: the real state
  transitions happen in the host's post-tool hook
  (`tool.execute.after`), which keys every branch on the CALLING session
  — completion is claim-scoped to the caller, so a corrupted `session_id`
  parameter cannot misroute it
- The tool exists primarily so the model has a recognizable name to key on
- Drain behavior (MCP, where `drainExtractionQueue` is wired): an explicit
  `session_id` drains that session's file-backed queue — on the standalone
  server the parameter's PRESENCE is the drain signal itself (Cursor's
  parent acks bare after dispatching, and that bare ack must not delete
  the queue before the extractor fetches; the inline parent and the
  extractor both drain by naming the session). A bare ack drains through
  the host-owned resolution where one is wired (the bundled Claude Code
  server resolves the acking session's raw id — extraction there is
  inline-only, so a bare ack unambiguously drains the acker's own queue)
- On opencode there is no parent ack any more: a parent-side
  `extraction_done` is tolerated as a non-destructive accept (entries
  held, not dropped) for backward compatibility with an in-flight older
  nudge

### The `get_extraction_payload` tool

- Fetches the queued tool interactions for extraction as serialized JSON
  (`interactions`, `projectStore`, `globalStore`)
- **opencode**: peeks accepted + pending interactions, builds JSON via
  `buildExtractionPayload`
- **MCP**: peeks the file-backed queue, builds the same JSON payload
- Target resolution order (the 2026-11-13 corrupted-id fix):
  1. A supplied `session_id` is tried first — the residual
     unlinked-sub-agent path naming an explicit target
  2. An id that resolves NOTHING falls back to the host-owned resolution
     of the calling session — the model cannot detect its own
     transcription corruption by re-reading the prompt, so the corrupted
     copy must not strand the run. The host resolution retargets a linked
     child to its parent's queue (`childToParent`, via the
     `extractionTargetResolver` CoreContext seam) and resolves any other
     caller to itself
  3. With neither (standalone MCP — no session context on tool calls),
     the parameter is the only key and an omitted one errors with the
     pass-the-parent-id rule
- Empty results are REPORTED WITH CAUSE: a host-resolved fetch that finds
  nothing says so authoritatively (the queue is empty or already drained
  — ack and finish); a retargeted child's empty fetch names the parent
  link; a param-only empty fetch on a context-less host says the id is
  the only key there and to check it against the source character by
  character (one wrong character reads exactly like an empty queue, and a
  purged session reads the same)
- Read-only — it peeks the queue; it does not consume it. Consumption is
  `extraction_done`'s job

### Memory display guard (the stamp)

Tool outputs that display stored memory content never enter the pipeline
as extractable material (November 2026, after a deliberate forget was
undone by the extractor re-deriving the memory from a buffered bash
`thatch show` output).

- **Emitters** stamp a marker line as the output's first line: the CLI
  `thatch show` command, and the `memory_show`/`memory_recall` tools via
  `withMemoryCaveat` (the single stamping point for both). The constant
  (`MEMORY_DISPLAY_MARKER`, `MEMORY_DISPLAY_STAMP`) lives in
  `src/extraction.ts` - the recognizer module - because extraction.ts is
  a zero-import leaf; the `[saved]`/`[forgotten]` family stays in
  tool-defs (the tool-execute emitter) and `[held]` in db.ts (the
  db.remember emitter). Three marker homes, three reasons.
- **Recognition** (`guardInteractionOutput`) uses three anchored forms
  built from the constant: the token at line start in raw text; the
  token after a JSON string-value opening (colon, optional whitespace,
  quote); and the token after a literal backslash-n. The two escaped
  forms are what make embedding transitive - a session dump or
  JSON-serialized content block carrying a stamped output is recognized
  even though JSON escaping buries the token mid-line. Deliberately NOT
  a bare substring match: this repo quotes its own token, and substring
  matching would withhold every thatch-dev session's read of the
  extraction surface.
- **Guard sites**: `ExtractionPipeline.push` (before the cap - every push
  caller, including the journal-snapshot re-push), both response paths
  of `appendBatch` (before the array path's 500-char slice - the array
  path buries the marker in JSON and can cut it), and
  `buildExtractionPayload` (the funnel every payload passes through -
  the backstop for skew-window rows and any future site). A recognized
  output is replaced WHOLE with a short placeholder note; whole-output
  replacement is conservative by design (a `thatch show x && ls` loses
  the `ls` facts too - surgical redaction would be content
  classification, the fragile class the stamp exists to avoid).
- **Marker self-collision discipline**: never place the token at the
  start of a line in source, tests, or docs, and never write the anchor
  sequences (colon-quote-token, colon-space-quote-token,
  backslash-n-token) literally in any file - compose fixtures from the
  constant. Files that violate this get their own reads withheld.
- **Residuals** (unstamped content the guard cannot reach): the model's
  own post-display context echoed into ordinary outputs, session-dump
  prose and remember args in transcript JSON, bash command lines
  carrying remember content, chat bodies, knowledge-export files, piped
  display output (`thatch show x | tail -5` strips the marker), pre-
  upgrade buffered rows, sliced array rows in the skew window, the
  Claude Code over-budget queue-file Read, depth-2 value-start
  re-embeddings, and cross-store re-mints. Deleted-content residuals
  are backstopped by the tombstone guard (memory-store.md); live-content
  echoes surface only through the write-time similarity warning.
- **Extractor contract**: the skill's instruction set names the
  placeholder ("never re-derive from withheld output") and the `[held]`
  result ("a hold is a completed decision; do not retry; finish and
  ack"). The fixed final-message contract is untouched.

### Background sub-agent support (opencode)

- Experimental flag: `OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS` (set in
  `mise.toml`)
- When enabled: `promptAsync` for child session creation (async extraction)
- When disabled: fire-and-forget `prompt` (synchronous but unawaited)

## Interactions with other features

- [Memory store](memory-store.md) — extraction writes memories via
  `thatch_memory_remember`
- [Nudge pipeline](nudge-pipeline.md) — the extraction nudge is tier 1
  (highest priority, returns early) on MCP hosts; opencode's
  `chat.message` runs the recall tier only
- [Session lifecycle](session-lifecycle.md) — direct extraction is triggered
  by `session.status` idle; child lifecycle is managed by the event handler
- [Skills](../skills.md) — the thatch-fact-extractor skill is dispatched to
  child sessions
- [Multi-host](multi-host.md) — in-memory ring buffer for opencode,
  file-backed queue for MCP hosts
- [Compaction recovery](compaction-recovery.md) — nudges are
  suppressed during compaction (tools are blocked)

## Source files

| File | Responsibility |
|------|----------------|
| `src/extraction.ts` | In-memory ring buffer (`ExtractionPipeline`), shared payload builders (`buildExtractionPayload`, `deriveTitle`, `summarizeArgs`) |
| `src/extract-queue.ts` | File-backed JSONL queue for MCP hosts |
| `src/runtime.ts` | opencode registrations: `tool.hook("execute.after")`, session idle (direct extraction trigger), `session.created`, `session.error`, `session.deleted`, the prompt hook (recall/prediction/behavior nudges; no extraction nudge) |
| `bin/thatch` | `buffer-batch`, `buffer-tool`, `flush-tools` subcommands |
| `src/prompts.ts` | `extractionNudge` (with escalation), `extractionDirectPrompt` |

## Key invariants

1. **Tool filtering is absolute.** `thatch_*` tools and harness meta-tools
   (`skill`, `task`, `agent`, `subagent`, `subagenthandback`, `toolsearch`)
   are never buffered. Buffering them would echo the store into itself or
   re-trigger the extraction nudge with the pipeline's own exhaust.
2. **Extraction never depends on model cooperation on opencode.** The
   plugin creates the extraction child, drives the lifecycle from
   events, and resolves every session id host-side — the dispatch prompt
   carries no id, and the tools resolve the calling session (retargeting
   a linked child to its parent) before trusting a prompt-supplied one.
   The old model-driven handshake (model dispatches, parent acks, child
   copies the ID) raced its own state machine — the September 2026
   dispatch-loop report (accept-before-fetch loss +
   never-terminating re-nudge) — and was removed; the residual id-copy
   contract (the 2026-11-13 corrupted-id report, fixed the same day)
   went with it. The opencode `chat.message` hook computes no extraction
   nudge.
3. **Completion is claim-scoped.** Only a fetcher that recorded a claim
   (via `get_extraction_payload`) can consume entries, and only the entries
   it received. No-claim completions are no-ops; no transition drops
   entries another extractor holds. The stale reaper bounds any orphan
   linger at 15 minutes.
4. **`tool.execute.after` is a plugin hook, not a bus event.** The event bus
   has no such event. Moving the buffering logic into the `event` handler
   silently never fires it.
5. **MCP host hooks must be silent.** `PostToolBatch`/`postToolUse` produce
   no stdout — only `flush-tools` prints. Any stdout delays the agent loop.
6. **The MCP queue is durable until the extractor completes.** The
   parent's dispatch-time ack must not drain it (see the invariant above);
   the drain happens at the extractor's completion or the parent's own
   memory write.
