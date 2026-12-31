# Development

The opencode integration is v2-only (the plugin requires opencode 2.1+);
its hook surface and capability mapping are catalogued in [features/opencode-plugin.md](features/opencode-plugin.md).

## Architecture

Thatch has three integration paths sharing a common core:

1. **OpenCode plugin** — runs inside opencode's Bun runtime (opencode 2.1+,
   v2 plugin API only). Full access to
   plugin hooks: system prompt injection, session events, tool buffering,
   compaction context.
2. **Claude Code plugin regime** — the default for current Claude Code
   (2.1.287+): an in-process mod (`src/claude-plugin/`) plus the MCP server
   bundled in the generated plugin. The mod delivers context at each prompt,
   runs the alert classifier and the chat-wake/watcher poller, and registers
   the wrap-up commands; the bundled server holds all durable state.
3. **Claude Code hooks + MCP, and Cursor MCP + hooks** — the fallback: a
   standalone stdio MCP server plus settings hooks (Claude Code) or Cursor
   hooks in a flat `hooks.json` format.

For feature parity and gaps across the three, see [mcp-parity.md](mcp-parity.md).
For the concrete files and hook events each host writes, see
[setup-and-hooks.md](setup-and-hooks.md). For non-obvious invariants, see
[gotchas.md](gotchas.md). For the skill system, see [skills.md](skills.md).

```text
Shared core
  ├── tool-defs.ts    → single source of truth: zod schemas + execute logic
  ├── db.ts           → SQLite CRUD, cosine search (recall + search), dedup verdicts
  ├── embeddings.ts   → embedding model via transformers.js
  ├── git.ts          → detect repo identity (store name) + worktree-deletion recovery (repo_paths cache)
  ├── hygiene.ts      → hygiene report (pending dedups, stale, orphaned branches)
  ├── prompts.ts      → system prompt, compaction, reminders, recall/prediction/behavior nudges, prompt cores, CLAUDE.md instructions
  ├── commands.ts     → /thatch slash-command registry: bodies load from artifacts/commands/*.md (prompt cores + skill couchings splice in at load), per-host sync
  ├── sideband.ts     → Unix socket server + client: warm-model semantic match for hook processes
  ├── embed-daemon/   → the shared per-DB-path embedding daemon for the MCP paths:
  │                     protocol.ts (wire contract), client.ts (resolver +
  │                     RemoteEmbeddingModel), supervisor.ts (one spawn attempt per socket path),
  │                     daemon.ts (process body: sqlite lock, idle exit)
  ├── skills.ts       → SKILL.md content + installer (shared + opencode-only arrays)
  ├── scoring-engine.ts → generic four-table scoring base (shared by prediction + behavior engines)
  ├── prediction.ts   → prediction engine wrapper (thin layer over ScoringEngine)
  ├── behavior.ts     → behavior engine wrapper (thin layer over ScoringEngine)
  ├── locutus.ts      → locutus engine wrapper: the user's drafting voice (thin layer over ScoringEngine)
  ├── config-cli.ts   → `thatch config` subcommand logic (validated key-value config surface)
  ├── seed-behaviors.ts → default behavior seeding on first run
  ├── session-db.ts   → read-only opencode.db access: session timeline, full parts,
  │                     decoded-content search, OpenAI transcript builder (backs the
  │                     `thatch session` CLI and the opencode-only session tools)
  └── vector-math.ts  → blobToVector + cosineSimilarity helpers

OpenCode plugin path
  ├── index.ts        → plugin entry: default export {id, setup}; the
  │                     host's module validator reads only the default
  │                     export and lazy-imports the adapter inside setup
  ├── opencode/v2.ts  → the adapter: @opencode/plugin promise-context
  │                     domains (tools, commands, hooks, event pump) and
  │                     the HostCapabilities implementation
  ├── opencode/tui-plugin.ts → TUI CLI plugin (./tui entrypoint):
  │                     consumes the session-tab rpc events, drives ui.tabs
  ├── gui/thatch-tabs/ → desktop GUI plugin (./gui-experimental entrypoint):
  │                     consumes the same rpc events, drives the desktop
  │                     app's Tabs service (Psychoscript plugin.toml)
  ├── session-tab-shared.ts → SDK-free cross-entry contract: session-tab rpc
  │                     definition, subordinate prompt builder, validators
  ├── capabilities.ts → HostCapabilities seam: the host operations the
  │                     runtime needs (implemented over the promise
  │                     context in opencode/v2.ts)
  ├── runtime.ts      → shared plugin runtime: nudges, system prompt
  │                     injection, session events, extraction triggers,
  │                     child-session bookkeeping (host-agnostic)
  ├── os-args.ts      → pure argv/OS-command-line helpers (startup session
  │                     resolution; SDK-free)
  ├── extraction.ts   → in-memory ring buffer + shared payload builders
  ├── watchers.ts     → in-memory watcher registry + poller (opencode-only,
  │                     event-driven PR notifications delivered as prompts)
  └── chat.ts         → cross-session chat: shared SQLite directory + inbox
                        (ChatStore) and the per-process wake-up poller
                        (ChatPoller, opencode-only)

MCP server path
  ├── mcp.ts          → stdio JSON-RPC server: z.toJSONSchema() for tools/list,
  │                     z.object().parse() for validation, dispatches to tool-defs;
  │                     STANDALONE mode (hooks regime + Cursor) opens the sideband
  │                     socket; BUNDLED mode (plugin regime) wires the stage,
  │                     lifecycle, chat-wake, and watch-poll tools plus the
  │                     watcher registry instead
  ├── flush.ts        → the flush tiers (extraction peek/escalation, recall,
  │                     prediction, behavior, write fallback) shared by the
  │                     flush-tools hook command and the plugin regime's
  │                     plugin_stage (computePluginStage)
  ├── sideband.ts     → Unix socket: SidebandServer (embed + search via warm model)
  │                     and sidebandMatch (thin client for hook processes)
  ├── extract-queue.ts → file-backed JSONL queue (hooks regime + Cursor + the
  │                     plugin regime's durable buffer)
  └── setup.ts        → `thatch setup --claude` / `--cursor`: generates the
                        plugin regime (the Claude Code default), or writes the
                        hooks regime's .mcp.json, CLAUDE.md / AGENTS.md,
                        settings/hooks JSON; installs skills

Claude Code plugin path
  └── claude-plugin/
      ├── mod.ts      → the mod's decision logic (node-free by contract):
      │                 prompt.submit staging, prompt.compose instructions,
      │                 tool.call buffering forward, session.start
      │                 registrations (wrap-up commands + greenlight tools),
      │                 the chat-wake/watch poller timer
      └── lifecycle.ts → event classification for the bundled server's
                        plugin_lifecycle tool: alerts, wrap-up
                        arming/greenlight, buffer push, session-end cleanup

bin/thatch (sh shim)   → runtime pick: probed node over dist/, then bun
bin/thatch.ts          → CLI: stores|list|show|forget|search|tombstones|remember|mcp|embed-daemon|reminder|hygiene|
                        prime|buffer-batch|buffer-tool|flush-tools|flush-predictions|setup|doctor|
                        notifications (journal)|session (archaeology)|chat (list|tail|broadcast)
```

## Module responsibilities

| Module | Responsibility |
|--------|---------------|
| `tool-defs.ts` | **Single source of truth** for all tools. Each tool has a name, description, zod schema (args), and execute function. Framework-agnostic — neither opencode nor MCP specific. `buildCoreContext` constructs the shared per-call context. Embedding-dependent tools share the degraded-runtime boundary (`embedOrFail` + `EmbeddingUnavailableError`): a failed model load becomes one clean line on writes, a lexical fallback on memory_recall, and a calm unavailable line on prediction_query/locutus_query - never a raw runtime stack. |
| `mcp.ts` | Stdio JSON-RPC 2.0 server with two modes: standalone (hooks regime + Cursor - opens the sideband socket, runs auto-refresh and version-skew detection) and bundled (the plugin regime - serves the watch family and the plugin-internal stage/lifecycle/chat-wake/watch-poll tools, wires the DB-backed watcher registry, skips the sideband). Compiles zod schemas to JSON Schema via `z.toJSONSchema()` for `tools/list`. Validates args via `z.object().parse()` in `tools/call`. All logging to stderr (stdout is the transport). |
| `index.ts` | OpenCode plugin entry: the default export `{ id, setup }` is the whole plugin surface (the host's module validator ignores named exports). The adapter is lazy-imported inside `setup`. |
| `opencode/v2.ts` | The host adapter. Registers through the promise-context domains (ToolEditor, session.hook, event.subscribe, CommandEditor) and implements HostCapabilities over the promise context. Wires the session-tab host flow (create -> move -> chat-register -> rpc emit -> prompt) through the `CoreContext.sessionTabHost` seam, plus the reopen flow (sessionGet + dead-directory guard -> tab-opened emit) behind the same seam. |
| `opencode/tui-plugin.ts` | The TUI CLI plugin (the package's `./tui` entrypoint): listens for `rpc.thatch-tabs.tab-opened` and `rpc.thatch-tabs.tab-closed` events and opens/closes the subordinate session's tab via `ui.tabs.open`/`ui.tabs.close`. See [features/session-tabs.md](features/session-tabs.md). |
| `gui/thatch-tabs/` | The desktop GUI plugin (the package's `./gui-experimental` entrypoint, a Psychoscript `plugin.toml` + CommonJS `init.js`): the desktop app's Package tier loads it from the connected server; it consumes the same rpc events and drives the desktop tab strip through the contract's `Tabs` service, with the routing guard (`routing.js`) ported from the TUI half and parity-tested against it. See [features/session-tabs.md](features/session-tabs.md)'s desktop GUI half. |
| `capabilities.ts` | The `HostCapabilities` seam: the host operations the shared runtime needs (session create/prompt/get/list/enumerate/move/messages/delete, toast, compaction trigger, session close-out - the session's own tab). Implemented over the promise context in `opencode/v2.ts`. |
| `runtime.ts` | Shared plugin runtime: wires DB, model, extraction; the nudge tiers, system prompt injection, session event handling, child-session bookkeeping, wrap-up resolution. Host-agnostic: consumed by the adapter. |
| `cli-bin.ts` | Stable CLI symlink maintenance: finds the newest runnable thatch binary across the host caches and atomically re-points `<configHome>/thatch/bin/thatch` at it on every plugin load (called from `runtime.ts` and `mcp.ts`). See [features/cli.md](features/cli.md). |
| `os-args.ts` | Pure argv / OS-command-line helpers for startup session resolution (`-s`/`-c`). SDK-free. |
| `setup.ts` | `thatch setup --claude` / `--cursor` installer. For Claude Code the default is the plugin regime: generates the plugin directory (manifest + bundled-server entry + mod) and deactivates the fallback's delivery writers; `--hooks` installs the classic regime instead (MCP config `.mcp.json`, CLAUDE.md instructions, settings hooks). Cursor always gets the classic regime (`.cursor/mcp.json`, AGENTS.md, hooks.json). All paths install skills. |
| `hygiene.ts` | Hygiene report: pending dedup pairs, prediction duplicate pairs, stale count, orphaned branch memories. Shared by the plugin's session-start hook and the CLI's `thatch reminder` command. |
| `git.ts` | Parse `owner/repo` from git remote. Worktree-safe fallback chain, plus recovery from the `repo_paths` cache when the directory is deleted, and the spawn-cwd fallback. See [features/repo-identity.md](features/repo-identity.md). |
| `db.ts` | SQLite schema, CRUD for entries/stores, brute-force cosine search (`search` = pure scoring, `recall` = search + telemetry stamping), dedup-pair verdict tracking. Prediction tables: matchers, predictions, edges, provenance. `scorePredictionNudge` is the shared auto-fire entry point for both host paths. Behavior tables: same four-table shape (matchers, behaviors, edges, provenance) with `scoreBehaviorNudge` as the shared entry point. |
| `embeddings.ts` | Lazy-load the embedding model. Expose `queryEmbed`/`passageEmbed` and the model `name` (stored as an informational tag). `MockEmbeddingModel` for tests (hermetic deterministic vectors, `THATCH_MODEL=mock`) and `FailingEmbeddingModel` (`THATCH_MODEL=fail`): a load that always throws, for exercising the degraded paths. On darwin/x64 a platform-gated module interception (`ensureOnnxNodeStub`) stubs the `onnxruntime-node` specifier before the transformers import - the addon has no Intel Mac native binding upstream. |
| `extraction.ts` | Per-session in-memory ring buffer (cap 20) that buffers non-thatch tool interactions and serializes them into the JSON payload the `get_extraction_payload` tool returns. The in-memory pipeline is opencode-only, but the payload builders (`buildExtractionPayload`, `deriveTitle`) are shared by every path — `extract-queue.ts` imports `deriveTitle`, `mcp.ts` imports `buildExtractionPayload` for the extraction payload provider. `summarizeArgs` is used internally by `buildExtractionPayload`. |
| `extract-queue.ts` | File-backed per-session JSONL queue (caps 20, oldest dropped). Shared by the Claude Code and Cursor hook paths, which fire one-shot per event with no cross-call state. This is the MCP-side equivalent of `extraction.ts`. |
| `config.ts` | User config file (`~/.config/thatch/config.json`, beside the DB): Zod section schemas (strict — unknown keys fail validation), load with missing/invalid fallback to defaults, field-level merge, atomic save (temp + rename). Backs the `config_get`/`config_set` tools. |
| `env-knobs.ts` | The registry of `THATCH_*` environment knobs (name, one-sentence description, default): the single source of truth for what the env layer tunes. `config_get`'s read-only `environment` section renders it with effective values read from `process.env` at call time; `config_set` refuses the section. A drift test (`tests/env-knobs.test.ts`) enforces the registry against the source tree in both directions. |
| `notify.ts` | Out-of-band notification dispatch: darwin (`osascript` banner + `/usr/bin/say` voice; a PATH-installed terminal-notifier is preferred for the banner, with a click action that copies the text to the clipboard), linux (`notify-send` + `spd-say`/`espeak`), other platforms report unsupported. Injectable spawner (`CoreContext.spawner`) so tests never fire real commands, and an injectable journal writer (`CoreContext.notifyJournal`) that records every delivery attempt into `notify_journal`. Owns the default voice (`DEFAULT_VOICE`), the tone announcement prefixes (`applyTonePrefix`), and the 140-char spoken-line cap (`capSpokenLine`). Backs the `notify_user` tool and the alert state machine. |
| `alerts.ts` | LLM alert state machine: pause/done/error decisions from session events, per-session dedup (no timer-based debounce - one alert per busy->idle transition, per request id for pauses). Fed by `runtime.ts`'s event hook (opencode) AND by the plugin regime's mod (its events forward through the bundled server's `plugin_lifecycle`); delivers through `notify.ts`. Plain memory by design (a reload loses at most one transition). See [features/notifications.md](features/notifications.md). |
| `session-db.ts` | Read-only access to the opencode session database (opencode.db): session timeline (`session list`), full part/message retrieval (`session get`), OpenAI chat-completions transcript builder (`session transcript`), and decoded-content search (`session search`). Backs the `thatch session` CLI subcommands and the opencode-only `session_search`/`session_get` tools. Reads both host schema generations - v1 (`session`/`message`/`part`) and v2 (`session_v2`/`session_message`/`session_part`, preferred when present; v2 has no part id column, so part ids are the synthetic `prt_v2:<message_id>:<ordinal>` composite, and non-assistant message text is synthesized into text parts since v2 projects parts only for assistant messages). A database with no session tables is an explicit unsupported-schema error (`SessionSchemaError`), never a raw SQLite error. Path resolution honors `OPENCODE_DB`, then the XDG default; the db opens read-only so a thatch bug cannot corrupt host history. |
| `watchers.ts` | Watcher registry and poller for event-driven notifications. Three sources: GitHub PRs and branches via `gh api` (injected `GhRunner`), and local shell commands via `bash -c` (injected `CommandRunner`) run as condition variables - only the exit code is read, never the command's output. Diffs against last-seen state, queues events (pointer data plus machine status like check conclusions and exit codes, never external content) per session, and delivers them through a plugin-supplied callback when the session is idle. The opencode plugin holds the registry in memory (process-lifetime state by design); the bundled plugin-regime server persists it through `runtime_state` so watches survive mod reloads. The `pollSeconds` getter surfaces the poll cadence to tool output and notifications. |
| `chat.ts` | Cross-session chat between agent sessions on one machine (opencode, Claude Code, and Cursor). `ChatStore` holds the shared directory and inbox in SQLite so any process can read/write them; `ChatPoller` heartbeats hosted sessions and delivers wake prompts through an injected callback when the recipient is idle - opencode's poller and the Claude Code plugin regime's mod timer both wake; the hooks paths surface mail at their hook points. Heartbeat staleness flags crashed sessions; a per-recipient nudge rate cap is the anti-loop hard brake. See [features/cross-session-chat.md](features/cross-session-chat.md). |
| `chat-names.ts` | The static display-name pool for the chat directory: whimsical geek-culture names in fnord's Nomenclater style, baked in so name assignment never costs a model call. The pool is the fallback base for registrations with no usable session title. |
| `tab-state.ts` | Read-only open-tab reader for the chat roster: globs every opencode channel's `tabs.json` (global + cwd scopes), subtracts fresh confirmed tab closes, and composes the provider the roster surfaces and broadcast targeting consume. Degrades to an empty set - never a false OPEN. See [features/cross-session-chat.md](features/cross-session-chat.md). |
| `sideband.ts` | Unix domain socket server + client. The MCP server (long-lived, warm model) runs `SidebandServer` so one-shot hook processes can ask it to embed a prompt and search for matches without loading the model themselves. Handles three methods: `match` (recall nudge), `predictions` (prediction auto-fire), and `behaviors` (behavior auto-fire). Socket path is a hash of the DB path — both processes compute it independently. |
| `embed-daemon/` | The shared embedding daemon for every embedding caller - MCP paths, the opencode plugin, and the CLI one-shots (issue #26 + the rethink): one daemon per (DB path, model) holds the ONNX model; callers forward raw embeds over a Unix socket and DEGRADE cleanly when the daemon is unreachable (no in-process fallback - the daemon is the only engine home). `protocol.ts` is the newline-JSON wire contract (connect, hello, at most one embed, close); `client.ts` is the remote-only resolver (the D4 decision table: probe, spawn, cooldown escalation, cold-start window) plus `RemoteEmbeddingModel`; `supervisor.ts` spawns once per socket path (a validated bun preferred, the caller runtime as fallback, a module-relative package root) and exposes `resetSpawnMemo`; `daemon.ts` is the process body (bind before model load, a held `BEGIN EXCLUSIVE` on a dedicated lock db as the single-owner lock, idle exit on `embedDaemon.idleExitMinutes` / `THATCH_EMBED_DAEMON_IDLE_MS`, self-exit after three consecutive embed-stage failures, model dispose on every exit path). See [features/memory-store.md](features/memory-store.md#the-shared-embedding-daemon). |
| `prompts.ts` | Text constants: opencode system prompt, compaction context, session-start reminder and its shared hygiene instructions (`hygieneNudgeDirective`), the shared handle-now refusal every nudge carries (`notTaskListWork`), prompt-aware recall nudge (`recallNudge` / `claudeRecallNudge`), prediction nudge (`predictionNudge`), behavior nudge (`behaviorNudge`), prediction verb selection (`predictionVerb`), watcher notification (`watcherNotificationNudge`), version warning (`versionWarningNudge`), chat wake notification (`chatNotificationNudge`), chat transcript echo text (`chatEchoText`), Claude Code CLAUDE.md instructions, Cursor AGENTS.md instructions, Claude Code hook text. Also the prompt cores (`defragCore`, `hygieneCore`, `reflectCore`, `extractionCore`) - host-agnostic behavior instruction bodies for the `/thatch` commands and MCP prompts (`extractionCore` also backs the extraction nudge's dispatched-extractor prompt), parameterized by a `ToolNamer` for per-host tool spellings. See [features/commands.md](features/commands.md). |
| `commands.ts` | Slash-command registry and sync. Command bodies load from `artifacts/commands/<name>.md` templates (the same artifacts layout as skills); a `${...}` placeholder resolves at load - `${CORE:name}` for the prompt cores (defrag, extract, hygiene, reflect, so file-command and MCP-prompt wording cannot drift), `${COUCHING:...}` for the text shared by the review-mode commands (target and pipeline couchings), and `${CHECKLIST}` for the wrap-up scaffolding - and an unresolved placeholder throws instead of passing through. `actionDefs()` renders the actions; the wrap-ups (compact, exit) are not file-installed (they register in code through the CommandEditor) and their template bodies load through `wrapUpCommandContent` / `wrapUpCommandDescription`. Renderers produce full command files for opencode (`installOpencodeCommands`, action files only, synced by the plugin at init) and Claude Code (`installClaudeCommands`, synced by setup); `compilePrompts` in `mcp.ts` exposes the same actions as MCP prompts for Cursor. A parity-guard test pins the three sets to the documented exclusions. See [features/commands.md](features/commands.md). |
| `skills.ts` | `SKILL.md` content for all thatch skills, plus the installer. Skills are split into `SHARED_SKILLS` (everything that works on all three hosts: the memory workflows, the review specialists - whose roster comes from `REVIEW_SPECIALISTS` in prompts.ts - plus the coordinator, synthesizer, adjudicate, context, followup, and response skills, the walkthrough and archaeology skills, the refinement family, the mission-coordination skill, the writing skills, the editorial review skill, and verification/export) and `OPENCODE_ONLY_SKILLS` (just `thatch-coordination` - it drives the v2 session-tab bridge, which no other host has). `installSkills(dir, skills)` defaults to `SHARED_SKILLS`; the opencode plugin passes `[...SHARED_SKILLS, ...OPENCODE_ONLY_SKILLS]`. |
| `claude-plugin/mod.ts` | The Claude Code plugin regime's mod decision logic (node-free by contract — the mods runtime allows no Node APIs). `prompt.submit` calls the bundled server's stage and injects the returned nudge text as context; `prompt.compose` injects the rendered one-template instructions; `session.start` registers the wrap-up commands and greenlight tools and arms the chat-wake/watch poller; every handler fails open so a broken pin never blocks the host. |
| `claude-plugin/lifecycle.ts` | The mod's event classifier: turn/tool/permission events forward to the bundled server's `plugin_lifecycle` tool, which feeds the shared alerts state machine; wrap-up arm/greenlight state resolves at `turn.complete` (compact fires `$.session.compact`, exit reports safe-to-close); `session.end` (branched on reason) reports watcher death. |
| `flush.ts` | The flush tiers — extraction peek/escalation, recall, prediction, behavior, write fallback — shared by the `flush-tools` hook command (hooks regime, via the sideband) and the plugin regime's `plugin_stage` (`computePluginStage`, in-process). |
| `scoring-engine.ts` | Generic four-table scoring engine with Bayesian confidence. Shared base for prediction and behavior engines — each wraps it with table-specific names. |
| `prediction.ts` | Thin wrapper around `ScoringEngine` with prediction-specific table names. |
| `behavior.ts` | Thin wrapper around `ScoringEngine` with behavior-specific table names. |
| `locutus.ts` | Thin wrapper around `ScoringEngine` with locutus table names: the user's drafting-voice rules, all rows pinned to the global store. See [features/locutus-engine.md](features/locutus-engine.md). |
| `config-cli.ts` | The `thatch config` subcommand's logic: dotted key-path resolution and value validation derived from the config zod schemas, so the CLI cannot drift from what the file accepts. See [features/cli.md](features/cli.md). |
| `seed-behaviors.ts` | Default behavior seeding on first run. Populates starter self-discipline rules. |
| `vector-math.ts` | `blobToVector` and `cosineSimilarity` helpers used across the codebase. |
| `debug.ts` | Opt-in diagnostic logging (`THATCH_DEBUG`) to `debug.log` beside the database, never to the host's stdout/stderr (invisible inside the TUI; would leak into the quality gate from tests). Lines are `<iso> [feature:aspect] msg`; the env var is `1`/`all`/`*` for everything or a comma-separated list of tag filters matching a whole tag or its feature part. Add a tagged line wherever a live harness might need to answer "what did the plugin actually see here?" - the first consumer is `chat:startup`, which records the resolved `-s` session and every registration guard. |

## Plugin hooks

The adapter (`src/opencode/v2.ts`) registers these opencode integration
points; every one of them routes into a shared runtime method:

| Registration | What it does |
|------|-------------|
| `session.hook("context")` | Appends the thatch system prompt (store names, usage rules) to the request's system array; also appends the turn's stored nudge injections to the outbound user message matching their prompt text (the prompt hook computed them - see the prompt row). |
| `session.hook("compaction")` | Marks the session as compacting and appends re-familiarization context so a compacted session still knows thatch exists. |
| `command.transform` (CommandEditor) | Registers the wrap-up commands in code. `/thatch/compact` and `/thatch/exit` arm the greenlight check: the model greenlights by calling the kind's zero-arg tool (`thatch_compact` / `thatch_exit`, which flips and journals the arm's `greenlit` flag); idles before that call leave the arm alone, and the next idle after greenlit deletes the arm and runs the host action (compact: `session.compact` on the promise domain; exit: record the session's watcher deaths, unregister it from chat, then emit the exit-tab-closed rpc event closing the session's own tab). See [features/session-lifecycle.md](features/session-lifecycle.md). |
| `tool.hook("execute.after")` | Buffers every non-`thatch_*` tool call into the session's extraction buffer, except harness meta-tools (skill/task/agent/subagent are excluded — buffering them creates a feedback loop where the nudge triggers a dispatch, which gets buffered, which triggers another nudge). Memory writes (`thatch_memory_remember`) and `thatch_extraction_done` drain the buffer and reset the missed-nudge counter. For child sessions (`childToParent.has(sessionID)`), also tracks metrics: `remember` with `overwrite:false` → new++, `overwrite:true` → updated++, `forget` → deleted++. For `thatch_chat_*` tool calls, builds the transcript echo (`chatEchoText`) and posts it as a visible non-synthetic noReply delivery. This is a plugin hook, NOT a bus event — do not move it into the `event` handler; the event bus has no such event and it will silently never fire. |
| `session.hook("prompt")` | Recall nudge: embeds the user's prompt text with the in-process warm model, searches `db.searchWithTotal()` across repo + global, and pushes a recall nudge if matches exceed the threshold (default 0.55); the nudge states "Top N of M" when more matched than the 5 shown. The same embedding also feeds the prediction auto-fire (`db.scorePredictionNudge`, injects `[thatch] User decision model`) and the behavior auto-fire (`db.scoreBehaviorNudge`, injects `[thatch] Situational behaviors`). All three nudges fire independently in separate try/catch blocks with separate synthetic parts. There is deliberately NO extraction nudge here - extraction is plugin-driven at session idle (see the extraction feature doc); a nudge here would race its own state machine. Skipped entirely while the session is compacting (tool calls are blocked during summary generation), and for task-dispatched sub-agent sessions (`childToParent` without `extractionChildren`) - their tool lists may exclude the thatch tools and their work is driven by the dispatch prompt. |
| `event.subscribe` (bus pump) | Subscribes to all session bus events, filtered client-side by directory. `session.created`: records `childToParent` + `parentSnapshots` (shallow copy of the parent's buffer for snapshot-aware drain), then sends the session-start reminder via `promptSession` (a resume:false synthetic) carrying the hygiene heartbeat (pending dedup pairs, prediction duplicate pairs, stale count, orphaned branch memories) when any signal is non-zero. `session.execution.*` (translated to the runtime's busy/idle taxonomy): records the session's live status for the watcher and chat delivery gates; on idle, if the session is a child, drains its snapshot, fires a toast with `childMetrics`, and deletes the child session; if the session is a parent with pending tool interactions and not already extracting, calls `triggerExtraction` to create a direct-extraction child, then flushes pending watcher events and pending chat mail (the session just became deliverable). `session.error` (from `session.execution.failed`): requeues the parent's buffer (child died without draining). `session.deleted`: cleans up `childToParent`, `parentSnapshots`, `childMetrics`, and `extracting`, cancels the session's watchers, and unregisters it from the chat directory (the crash path — a dead process fires no event — is covered by heartbeat staleness). `session.compaction.ended`: clears the compacting flag so prompt-hook nudges resume. |
| cleanup (returned from `setup`) | Stops the version checker, the watcher poller, and the chat poller, closes the DB. Idempotent - the host auto-reloads plugins on file change. |

Hook failures are logged with a `[thatch]` prefix — never swallowed silently.
Two of these hooks were dead for weeks because failures were invisible.

## Design invariants

1. **No global mutable state.** Every module accepts its dependencies
   explicitly. The plugin entry wires real defaults; tests inject mocks.
2. **Embedding is a separate concern.** `db.ts` knows nothing about embedding
   models — it stores/retrieves BLOBs and compares vectors handed to it.
3. **Extraction and dedup are agent-driven.** The plugin never writes memories
   on its own. It buffers, nudges, and surfaces candidates; the agent does the
   writing through the ordinary tools (guided by the installed skills). There
   is deliberately no background classification or locking machinery.
4. **Embedding spaces are discriminated by vector dimension, not model tag.**
   `recall`/`findDuplicates` skip vectors whose length differs from the query.
   The `model` column is informational. Switching `THATCH_MODEL` makes old
   memories invisible to search (not corrupted) until re-embedded.
5. **Store creation is implicit.** First `remember` to a new store creates it.
6. **Default recall scope is repo + global.** The tool layer hardcodes this.
7. **Skills are plugin-owned files.** Installed to
   `$XDG_CONFIG_HOME/opencode/skills` (opencode); for MCP hosts,
   scope-dependent — the repo's `.claude/skills/` or `.cursor/skills/`
   for project-local `thatch setup`, `~/.claude/skills/` or
   `~/.cursor/skills/` for `--global`. Drifted content is overwritten
   on plugin init or re-running `thatch setup`. Skills are split into
   `SHARED_SKILLS` (work on all
   three hosts) and `OPENCODE_ONLY_SKILLS` (just `thatch-coordination`,
   which drives the v2 session-tab bridge). The opencode plugin
   installs both arrays; `thatch setup --claude` and `--cursor` install
   only shared.
8. **Tool definitions are the single source of truth.** `tool-defs.ts` defines
   each tool once (name, zod schema, execute function). The opencode plugin
   registers each through the ToolEditor with a `thatch_` prefix; the MCP
   server wraps them in `z.object()` for validation and `z.toJSONSchema()`
   for the protocol. Adding a tool means adding one entry to `TOOL_DEFS`.
9. **Proactive save is prompt-instructed, not hook-driven.** All three system
   prompts include a "Before Responding" section instructing the agent to
   check for durable knowledge (via `thatch_memory_recall` for dedup, then
   `thatch_memory_remember`) before composing a final response after
   substantial work. No plugin hook fires between generation and response
   delivery, so the only viable path is prompt instruction. If the agent
   forgets to save, extraction still sweeps the buffered tool interactions
   at the session's next idle (plugin-driven; there is no model-facing
   extraction nudge any more). This is an experiment — model reliability on
   meta-instructions is uncertain.
10. **Background completion narration is suppressed, not prevented.** When a
    background sub-agent completes, opencode injects a `<task_result>` block
    into the parent session and triggers a full model generation. Thatch
    cannot cancel this turn (no pre-response hook). The mitigations: the
    fact-extractor skill's return value is a fixed string so the injected
    block has nothing to narrate AND the string self-identifies as a
    completion, not an extraction nudge (a bare "Extraction complete." was
    misread mid-loop as new nudge traffic and re-dispatched - the September
    2026 re-dispatch loop); the system prompt's "Background Task
    Completions" section instructs the model not to narrate completions or
    treat them as approval to act, and that a completion is never a
    re-dispatch signal.
11. **Prediction engine is a statistical model, not an LLM call.** The query
    (embed prompt, cosine-match against matchers, score linked predictions)
    is mechanical — same shape as `thatch_memory_recall` but against different
    tables. The agent drives formation and evaluation via tools
    (`thatch_prediction_update` with confirm/disconfirm/soft/create signals)
    guided by system prompt instructions. No wall-clock decay; confidence is
    relevance-gated (being tested moves it, not being ignored). See the
    prediction DB tables, auto-fire in `chat.message`, and the sideband
    `predictions` method for the MCP path.
12. **Behavior engine mirrors the prediction engine but is self-graded.** Same
    four-table data model, same Bayesian confidence, same auto-fire pipeline.
    The difference: predictions model what the USER wants (graded by user
    feedback); behaviors model what the LLM should do (graded by the LLM's own
    ham/spam relevance judgment via `behavior_feedback`). The firewall
    principle from predictions (the model that uses predictions cannot grade
    them) does not apply: the LLM grading its own behavioral rules is the
    point, not a violation. The ham/spam is a relevance judgment ("does this
    rule apply here?"), not a value judgment ("is this a good rule?"). An
    anti-laziness guard in the prompt prevents the agent from codifying
    shortcuts. See the behavior DB tables, auto-fire in `chat.message`, and
    the sideband `behaviors` method for the MCP path.

## Data flow

```text
thatch_memory_remember(label?, content)
  → model.passageEmbed("# label\n\ncontent") → Float32Array
  → db.findSimilar(store, embedding) — write-time collision check (no telemetry)
  → db.remember(store, label, content, embedding, model.name, opts)
      overwrite:false → atomic INSERT (PK constraint rejects duplicates)
      overwrite:true  → upsert + clear stale dedup verdicts for that slug
  → confirmation string, plus a ⚠ warning naming ≥0.85-similar existing
    memories — the save always proceeds; the agent decides how to reconcile

thatch_memory_recall(query)
  → model.queryEmbed(query) → Float32Array
  → db.recallWithTotal([repo, "global"], queryEmbedding, {branch?, limit})
      skips entries with mismatched embedding dimension
      cosine similarity, sort desc, top-N
      stamps recall_count/last_recalled_at on returned rows (usage telemetry)
  → formatted results with scores

dedup cycle (agent-driven)
  → thatch_find_duplicates → pairs above threshold, minus checked pairs,
    grouped into clusters (connected components; presentation-only)
  → agent loads thatch-dedup-classifier skill; classifies pairs, consolidates
    clusters of 3+ into one memory
  → merges/deletes via thatch_memory_remember(overwrite)/thatch_memory_forget
  → thatch_dedup_mark_checked records verdicts for surviving pairs
  (overwriting or forgetting an entry clears its verdicts → can re-flag)

extraction cycle
  → tool.execute.after buffers non-thatch, non-skill, non-task tool calls
    per session (max 20); for child sessions, also tracks new/updated/deleted
    metrics
  → direct extraction (the only opencode path):
    parent goes idle (session.status idle) with pending tool interactions
    → stale accepted entries requeue (15-min bound), then triggerExtraction
      adds parentID to the `extracting` set, creates a child session via
      client.session.create, and prompts it with extractionDirectPrompt
      (the parent's session ID is interpolated by the plugin)
    → child fetches the payload via thatch_get_extraction_payload - the
      fetch records its claim (the delivery record)
    → child runs the fact-extractor skill, writes memories via
      thatch_memory_remember - each write (or extraction_done) completes
      the child's claimed delivery, consuming only what it received
    → child goes idle → event handler finalizes, fires a toast with
      childMetrics, deletes the child session
  → failure recovery (no model-facing nudge exists): a child error or
    deletion requeues what it held to pending; a completion signal that
    never comes is bounded by the 15-minute stale reaper; either way the
    next idle re-triggers extraction from the same pending buffer
  → MCP path (Claude Code/Cursor): unchanged — no SDK client, no child
    sessions; extract-queue.ts + flush-tools drives the nudge via hooks

toast notifications (opencode-only, TUI-rendered; the bridge's toast
  event -> the TUI plugin's ui.toast.show on v2)
  → client.tui.showToast — best-effort, silently ignored if TUI not
    connected (headless mode); model-invisible (goes to the user only,
    not the conversation history — the inverse of synthetic nudge parts,
    which are model-visible but TUI-hidden)
  → extraction metrics: `💭 new: N, updated: M, deleted: K` (success
    variant, 4s) — fires when an extraction child goes idle, but ONLY when
    memories were actually written; no-save runs show nothing (no
    notification fatigue)
  → recall matches: `💭 matched N of M memories` (info variant, 3s; the
    fraction only when the cap cut the set) —
    fires when chat.message matches stored memories
  → prediction matches: `💭 N of M predictions surfaced` (info variant,
     3s; the fraction only when the cap cut the set) — fires when
     chat.message matches decision-model patterns
  → behavior matches: `💭 N of M behaviors surfaced` (info variant,
     3s; the fraction only when the cap cut the set) — fires when
     chat.message matches codified behavior matchers

prompt-aware recall nudge (every path)
  → opencode: chat.message hook embeds prompt text via the embedding daemon
    (the resolver's remote embed),
    searches db.searchWithTotal([repo, global]), pushes nudge part if matches ≥ threshold
  → plugin regime: prompt.submit calls the bundled server's plugin_stage
    in-process (same tiers, no socket)
  → hooks-regime Claude Code / Cursor: flush-tools connects to the standalone
    MCP server's sideband socket,
    warm server embeds + searches, returns labels; hook prints nudge or falls
    back to write nudge if socket unavailable or no matches
  → threshold: THATCH_RECALL_THRESHOLD env (default 0.55) — lower than
    findDuplicates' 0.83 because "relates to" is a weaker signal than "duplicate"
  → no telemetry stamped: uses db.searchWithTotal(), not db.recall()

hygiene heartbeat (session start)
  → hygieneReport(db, repo, worktree): pending dedup pairs; entries neither
    updated nor recalled in 60+ days; memories scoped to branches that no
    longer exist (skipped when worktree isn't a git repo)
  → non-zero signals appended to the session-start reminder with
    hygieneNudgeDirective: tend the store right after the user's request, or
    dispatch a sub-agent now (background where the host supports it) if the
    work runs longer; never park it — the plugin never deletes memories itself

prediction cycle (agent-driven, statistical model)
  → formation: agent calls thatch_prediction_update(matcher, prediction, signal)
    with signal = create|confirm|disconfirm|soft. The tool embeds the matcher
    text (raw, no header prepend — unlike memory_remember), finds or creates
    a matcher (0.85 dedup), finds or creates a prediction (0.85 store-wide
    dedup), links them via an edge, and adjusts confidence via a Bayesian
    posterior: (confirm + K*P0) / (confirm + disconfirm + K), K=5, P0=0.5.
    Soft signals count as 0.25 of a full signal. No wall-clock decay;
    confidence is relevance-gated (being tested moves it, not being ignored).
  → auto-fire (opencode): chat.message reuses the prompt embedding already
    computed for the recall nudge. db.scorePredictionNudge([repo, global],
     embedding, 0.60) finds matchers above threshold, follows edges to
    predictions, scores by cosine * weight * confidence, dedups by
    prediction_id, and returns top 5. Injects a separate synthetic part
    with a [thatch] User decision model block. 0-evidence predictions use
    "you may prefer"; predictions with evidence use "you tend to".
  → auto-fire (Claude Code/Cursor): flush-tools fires the prediction query
    via the sideband socket's `predictions` method in parallel with the
    recall nudge. Same scorePredictionNudge entry point prevents scoring
    drift between host paths.
  → consumption: agent follows strong predictions silently, surfaces
    ambiguous/competing predictions to the user, and calls
    thatch_prediction_update to reinforce or weaken after the user responds.
    thatch_prediction_list inspects the model with ids and provenance;
    thatch_prediction_delete removes bad predictions by exact id (or by
    semantic match on a three-word-or-longer statement; cascade clears
    edges and provenance).

behavior cycle (agent-driven, self-graded)
  → formation: agent calls thatch_behavior_codify(situation, behavior, rationale)
    when it recognizes a situation it should react to in a specific, repeatable
    way. The tool embeds the situation text, finds or creates a behavior matcher
    (0.85 dedup), finds or creates a behavior (0.85 store-wide dedup), links
    them via an edge. Confidence starts at p0 (0.5) with 0 evidence.
  → auto-fire (opencode): chat.message reuses the prompt embedding. db.
     scoreBehaviorNudge([repo, global], embedding, 0.60) finds behavior matchers
    above threshold, follows edges to behaviors, scores by cosine * weight *
    confidence, dedups by behavior_id, returns top 5. Injects a separate
    synthetic part with a [thatch] Situational behaviors block. 0-evidence
    behaviors use "consider"; behaviors with evidence use "do".
  → auto-fire (Claude Code/Cursor): flush-tools fires the behavior query via
    the sideband socket's `behaviors` method in parallel with recall and
    predictions. Same scoreBehaviorNudge entry point prevents scoring drift.
  → consumption: agent evaluates each surfaced behavior against the current
    situation. If relevant (ham), follows it and calls behavior_feedback with
    relevant: true (confirm). If not relevant (spam), calls behavior_feedback
    with relevant: false (disconfirm). Feedback resolves by id (preferred),
    statement, or situation line. The feedback adjusts the Bayesian
    confidence the same way prediction signals do. thatch_behavior_list
    lists compact rows (id, statement preview, matcher preview) with full
    detail behind verbose; thatch_behavior_delete removes bad rules
    (cascade clears edges and provenance), resolving by id (preferred),
    statement, or situation line - the same resolver as feedback.
```

## Database

- Single SQLite file at `$XDG_CONFIG_HOME/thatch/thatch.db`
  (default `~/.config/thatch/thatch.db`), WAL mode, 5s busy timeout.
- Tables: `stores(name PK)`,
  `entries(slug, store, label, content, embedding BLOB, model, branch,
  confidence, archived, created_at, updated_at, recall_count,
  last_recalled_at, PK(slug, store))`,
  `dedup_pairs(store, slug_a, slug_b, status, checked_at, PK(store, slug_a, slug_b))`,
  `prediction_matchers(id PK, store, description, embedding BLOB, model, created_at, updated_at)`,
  `predictions(id PK, store, statement, rationale, embedding BLOB, model, confidence REAL, confirm_count REAL, disconfirm_count REAL, created_at, updated_at)`,
  `prediction_edges(matcher_id, prediction_id, weight REAL, PK(matcher_id, prediction_id), FK CASCADE)`,
  `prediction_provenance(id PK, prediction_id, signal, detail, created_at, FK CASCADE)`,
  `behavior_matchers(id PK, store, description, embedding BLOB, model, created_at, updated_at)`,
  `behaviors(id PK, store, statement, rationale, embedding BLOB, model, confidence REAL, confirm_count REAL, disconfirm_count REAL, created_at, updated_at)`,
  `behavior_edges(matcher_id, behavior_id, weight REAL, PK(matcher_id, behavior_id), FK CASCADE)`,
  `behavior_provenance(id PK, behavior_id, signal, detail, created_at, FK CASCADE)`,
  `chat_sessions(session_id PK, name UNIQUE COLLATE NOCASE, topic, project, host_kind, registered_at, last_seen, auto, worktree)`,
  `chat_messages(id PK AUTOINCREMENT, from_session, to_session, body, created_at, delivered_at, read_at, via_broadcast, from_name, to_name)` - from_name/to_name snapshot each participant's roster name at send time (names are never reused, so the snapshot cannot go stale the way a cache would; legacy pre-snapshot rows are NULL and render via the live roster join, then the unknown-departed fallback).
  `chat_name_counters(base PK, next)` - per-base counters for assigned chat names; only ever increments.
  `chat_leave_tombstones(session_id PK, left_at, reason)` - reason: `exit` (the wrap-up exit's unregister) / `deleted` (session.deleted) clear as rejoinable on resume or the session's next prompt; `explicit` (the chat_unregister tool) suppresses auto-registration until chat_register rejoins.
  `notify_journal(id PK AUTOINCREMENT, created_at, channel, source, title, message, outcome)` - one row per notification delivery attempt (delivered / failed / suppressed / unsupported), appended by `sendNotification` through the injected journal writer and read back by `thatch notifications`. Append-only; nothing prunes it.
- `recall_count`, `last_recalled_at`, and `archived` are added to pre-existing
  databases by an idempotent column migration at init (`PRAGMA table_info` +
  `ALTER TABLE`). The `archived` column is `INTEGER NOT NULL DEFAULT 0` (0 =
  live, 1 = archived); search, dedup, and hygiene queries (staleness,
  orphaned-branch enumeration) all exclude archived entries by default. A
  second init migration rebuilds a
  pre-NOCASE `chat_sessions` table to enforce case-insensitive name
  uniqueness, and a third normalizes legacy empty-string branch scopes to
  unscoped (see [features/database.md](features/database.md)).
- Embeddings are raw Float32Array bytes. Serialization honors
  `byteOffset`/`byteLength` — transformers.js can return views into larger
  tensor buffers, and serializing the whole backing buffer corrupts vectors.
- Slugs: lowercase, whitespace→`-`, unicode letters/digits preserved,
  hash fallback for all-symbol labels. ASCII slugs match earlier releases.

## Embeddings

- Default model: `Xenova/bge-small-en-v1.5` (384-dim), override with
  `THATCH_MODEL`.
- First load downloads ~34 MB from Hugging Face Hub; cached thereafter.
  Load is lazy (first embed call) and memoized against concurrent init.
- Query prefix: `"Represent this sentence for searching relevant passages: "`;
  passages get no prefix (BGE asymmetric-search convention).
- All embedding computation is local — no API calls.

## Local development

```bash
bun install        # deps
bun test           # full suite; no network, no real config dirs
mise run check     # typecheck + bun test + markdownlint + linkguard (the CI gate)
opencode           # self-host via opencode.json plugin path (see root README)
```

The markdownlint gate lints `README.md` and `docs/` (excluding the historical
`docs/plans/`) via `.markdownlint-cli2.jsonc`. It disables three rules that
conflict with intentional house style (line length, table alignment, and the
use-case template's bold-label + tight-list format). Run `mise run lint-md`
alone to check docs without the test suite. Run `mise run typecheck` for
`tsc` alone (uses `tsconfig.check.json`, which includes the test files that
the build's `tsconfig.json` excludes).

To watch what a live harness's plugin actually sees at init, launch opencode
with `THATCH_DEBUG=chat` (or `=1` for every tag) and tail
`~/.config/thatch/debug.log`. The env var must be set on the `opencode`
process itself: the plugin runs in a worker thread that inherits the
process environment but not its argv.

## Release

```bash
mise run release patch|minor|major
```

`bin/release` runs the full flow:

1. Runs `bun test` (aborts on failure — no broken releases).
2. `npm version <bump> --no-git-tag-version` bumps `package.json`, and
   `gui/thatch-tabs/plugin.toml` is bumped to match.
3. Prompts to commit, tag (`v<next>`), and push; declining reverts
   `package.json` and `plugin.toml` and exits cleanly.
4. On confirm: commits, tags `v<next>`, pushes commits and the tag.

Publishing is tag-driven and **passwordless**. Pushing a `v*` tag triggers
`.github/workflows/publish.yml`, which publishes to npm via **OIDC trusted
publishing** — no stored npm token. The `id-token: write` permission lets npm
authenticate through GitHub's OIDC exchange instead. Prerequisites:

- A Trusted Publisher configured on npmjs.com for `@jeffober/thatch` pointing at
  the `sysread/thatch` repo and this workflow file.
- npm >= 11.5.1 (the OIDC exchange needs it). `publish.yml` installs
  `setup-node@v4` (node 24) and `npm install -g npm@11` — npm 12 shipped a
  sigstore bug that broke OIDC publishing; the pin prevents it. The workflow
  deliberately sets **no `registry-url`**, which would write a
  token-expecting `.npmrc` that preempts the OIDC exchange.

CI (`.github/workflows/ci.yml`) runs `tsc` (typecheck), `bun test`,
`markdownlint-cli2`, and `bin/linkguard.ts` (internal links and anchors) on
pushes to `main` and PRs targeting `main` — the never-merge-broken
guard before a release.
