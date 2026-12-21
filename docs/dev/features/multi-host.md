# Multi-Host Support

Thatch runs as both an opencode plugin and an MCP server for Claude Code and
Cursor. Three integration paths share a common core---the tool definitions in
`src/tool-defs.ts`---but differ in how they deliver system prompts, prefix tool
names, and handle session lifecycle events.

## What it does

Thatch supports three host agents from a single codebase:

- **opencode plugin**---in-process, direct event hooks, warm embedding model,
  `thatch_` tool prefix
- **Claude Code MCP**---stdio MCP server, external CLI hooks,
  `mcp__thatch__` tool prefix, system prompt in CLAUDE.md
- **Cursor MCP**---same stdio MCP server, `--json` hook output format,
  `mcp__thatch__` tool prefix, system prompt in AGENTS.md

All paths share the tool definitions from `src/tool-defs.ts`: the
host-agnostic tools plus the per-host fenced sets. The fences name REAL
constraints, not historical hosts:

- `opencodeOnly` - needs opencode host surfaces (the session concept, the
  event bus, the poller). The STANDALONE MCP server filters these out.
  ONE bounded exception: the five watch tools
  (`watch_create`/`watch_branch_create`/`watch_command_create`/
  `watch_list`/`watch_cancel`, flagged `bundledServable`) un-fence on the
  PLUGIN regime's bundled server, because it wires `ctx.watchers` (the
  registry) and the mod's timer is both poller and delivery. The other
  opencodeOnly tools - the archaeology trio (`opencodeDbOnly`) and
  `exit`/`compact` (they need opencode's wrapUpGreenlight host-action
  state) - stay fenced on every MCP server.
- `opencodeDbOnly` - reads opencode.db (`get_session_info`,
  `session_search`, `session_get`): wrong corpus on ANY Claude Code
  server, bundled included. Never serves outside opencode.
- `v2Only` - rides opencode v2 plugin surfaces (session move, the rpc
  event bridge).
- `bundledOnly` - wired through the PLUGIN regime's bundled server's
  CoreContext only (`plugin_stage`, `plugin_lifecycle`,
  `plugin_chat_wake`, `plugin_watch_poll`); the standalone server would
  advertise a tool that answers "not available".

The shared tools take args and a `CoreContext`
(`{ db, model, defaultStore }`) and return a string. The host-specific
wrapping---prefixing, transport, session hooks---lives outside the core.

## The three paths

### opencode plugin (`src/opencode/v2.ts`)

Runs inside opencode's Bun runtime as a loaded plugin (opencode 2.1+). No
setup command is needed---opencode discovers the plugin from
`opencode.json` and loads it at startup.

**System prompt**: injected at runtime via the `session.hook("context")`
registration. The hook calls `systemPrompt(repo)` and pushes the result
into the request's system array every turn. No files are written.
The repo name is baked in at runtime, so the prompt always reflects the current
worktree. Identity detection reads the session's own directory (not just the
framework worktree) and recovers from the `repo_paths` cache when that
directory was deleted - see [repo-identity.md](repo-identity.md).

**Tools**: registered through the promise context's ToolEditor in
`src/opencode/v2.ts`, which adds the `thatch_` prefix. The agent sees
`thatch_memory_remember`, `thatch_memory_recall`, etc.

**Skills**: installed to `$XDG_CONFIG_HOME/opencode/skills` at plugin init.
Both the shared skill array and the opencode-only skill array are installed.
See [../skills.md](../skills.md) for the skill system.

**Capabilities unique to this path**:

- Full access to plugin hooks: system prompt injection, session events, tool
  buffering, compaction context
- TUI toast notifications---best-effort, silently ignored in headless mode
- Direct extraction via child sessions (see [session-lifecycle.md](session-lifecycle.md))
- Compaction recovery (see [compaction-recovery.md](compaction-recovery.md))
- Background sub-agents (experimental)---extraction child sessions can run
  asynchronously instead of fire-and-forget (the env var in
  [../../user/setup.md](../../user/setup.md))

### Claude Code MCP server (`src/mcp.ts`)

Claude Code's DEFAULT integration is the plugin regime: an in-process mod
(`src/claude-plugin/`) plus this same server bundled inside the plugin
(`thatch mcp --bundled` - see [setup.md](setup.md) for the regime story).
This section describes the STANDALONE server the hooks regime and Cursor
spawn. Runs as a stdio JSON-RPC 2.0 process spawned by the host. The MCP
server exposes tools via `tools/list` and `tools/call`. It is long-lived for
the session duration, keeping the embedding model warm in memory.

**System prompt**: static text appended to `CLAUDE.md` by
`thatch setup --claude`. The text is written between marker constants
(`THATCH_MARKER` / `THATCH_END_MARKER`) using the `appendBlock` helper in
`src/setup.ts`. The block is idempotent---re-running setup replaces the content
between the markers rather than duplicating it. Claude Code loads `CLAUDE.md`
at session start.

**Tools**: the MCP server exposes bare names (`memory_remember`,
`memory_recall`). Claude Code's MCP client applies the `mcp__thatch__` prefix,
so the agent sees `mcp__thatch__memory_remember`. Thatch itself does not apply
this prefix.

**Skills**: installed to the scope's skills dir (repo `.claude/skills/` for
project-local setup, `$CLAUDE_CONFIG_DIR/skills/` for `--global`)---shared
skills only. `thatch-coordination` is opencode-v2-only (it drives the
session-tab rpc bridge - the named documented gap on other hosts); the
code-review coordinator is SHARED (it dispatches sub-agents flat, depth 1 -
the earlier "requires sub-agent dispatch, which Claude Code does not
support" claim was stale: Claude Code's Agent tool renames Task and allows
three layers of nesting).

**Session behavior**: driven by external CLI hook processes (`bin/thatch`).
The hooks are registered in `.claude/settings.json` during setup. Each hook
spawns a short-lived `thatch` process that communicates with the long-lived MCP
server via the sideband socket (see [sideband.md](sideband.md)) for warm-model
access. This avoids loading the ~34 MB embedding model in every one-shot hook
process.

**Setup**: `thatch setup --claude` writes `.mcp.json` (server config),
`CLAUDE.md` (instructions block), `.claude/settings.json` (hooks), and
installs skills. See [setup.md](setup.md) for the setup system.

### Cursor MCP server (same `src/mcp.ts`)

The same stdio MCP server as Claude Code. The differences are in hook format,
system prompt file, and tool batching granularity.

**System prompt**: static text appended to `AGENTS.md` by
`thatch setup --cursor`, using the same `appendBlock` helper and marker pair.
Cursor loads `AGENTS.md` at session start.

**Tools**: same bare names over MCP, same `mcp__thatch__` prefix applied by
Cursor's MCP client.

**Skills**: installed to `$CURSOR_CONFIG_DIR/skills/`---shared skills only.

**Session behavior**: driven by Cursor hooks in flat `hooks.json` format
(`.cursor/hooks.json`). Hook output uses the `--json` flag, producing
`{ additional_context: "..." }` objects that Cursor injects into the agent's
context. The `postToolUse` hook fires per-tool---there is no batch equivalent
of Claude Code's `PostToolBatch`. Tool buffering uses `thatch buffer-tool` on
each individual tool call. Cursor uses `conversation_id` instead of
`session_id` for session tracking.

**Setup**: `thatch setup --cursor` writes `.cursor/mcp.json`, `AGENTS.md`,
`.cursor/hooks.json`, and installs skills.

## The shared embedding daemon

Both MCP paths (standalone and bundled) - and the CLI one-shots and the
opencode plugin - share the embedding engine per (DB path, model) through
the daemon in `src/embed-daemon/` - the full architecture, the remote-only
resolver policy, the degrade contract, and the lifecycle live in
[memory-store.md](memory-store.md#the-shared-embedding-daemon). In
multi-host terms: the daemon is HOST-AGNOSTIC on purpose (one daemon
serves every client on the machine - Claude Code bundled, Cursor
standalone, manual runs - from one DB path and model), which is why its config
section (`embedDaemon.idleExitMinutes`) is not scoped under a host key, and
why `THATCH_EMBED_DAEMON=off` (every session embeds in-process) is the
harness-forced default in tests and QA runs. Its socket and lock paths
anchor on `/tmp/thatch-<uid>` rather than `tmpdir()` for the same reason:
shells that override TMPDIR (direnv, nix develop) must still find the one
daemon per DB path and model.

## System prompt delivery

Three mechanisms, one per host. The prompt functions all live in
`src/prompts.ts`.

1. **opencode**: the `experimental.chat.system.transform` hook calls
   `systemPrompt(repo)` and pushes the result into `output.system` at runtime.
   No files are written. The prompt is generated fresh every turn.

2. **Claude Code**: `claudeInstructions()` produces the text that
   `thatch setup --claude` appends to `CLAUDE.md` between
   `THATCH_MARKER` / `THATCH_END_MARKER`. The file is loaded once at session
   start by Claude Code.

3. **Cursor**: `cursorInstructions()` produces the text that
   `thatch setup --cursor` appends to `AGENTS.md` between the same markers.
   Loaded once at session start by Cursor.

The three prompt functions are near-identical. They differ only in host name
string, config file reference (`OPENCODE.md` / `CLAUDE.md` / `AGENTS.md`), and
tool name prefix in the tool list line. Their shared prose sections---"When to
Write", "What NOT to Store", "Before Responding", "Stores", "Skills"---are
verbatim copies with these token substitutions.

There is no single-source-of-truth template that generates all three. Each
variant is an independent string constant in `src/prompts.ts`. Editing shared
prose in one variant requires mirroring the edit in the other two, or the
variants silently drift.

The tool list line in all three prompts must be kept in sync with
`TOOL_DEFS` in `src/tool-defs.ts`. The historical failure mode: a tool is added
to `TOOL_DEFS` but only two of the three prompt functions are updated, creating
an asymmetry a reviewer can catch by diffing the tool lines.

## Tool name prefixing

The tool definitions in `src/tool-defs.ts` use bare names:
`memory_remember`, `memory_recall`, `memory_list`, etc. Each host applies its
own prefix.

| Host | Prefix | Applied by | Example |
|------|--------|------------|---------|
| opencode | `thatch_` | `tool()` wrapper in `src/tools.ts` | `thatch_memory_remember` |
| Claude Code | `mcp__thatch__` | Claude Code's MCP client | `mcp__thatch__memory_remember` |
| Cursor | `mcp__thatch__` | Cursor's MCP client | `mcp__thatch__memory_remember` |

The MCP server (`src/mcp.ts`) always exposes bare names. The
`mcp__thatch__` prefix is a convention of the MCP client, not of thatch.
The opencode prefix is applied in-process by the `tool()` wrapper.

## Feature availability differences

Not all features are available on all hosts. The opencode plugin has direct
access to session events, child sessions, and compaction hooks. The MCP hosts
rely on external hook processes and the sideband socket for equivalent
behavior, with some features having no MCP counterpart.

| Feature | opencode | Claude Code | Cursor |
|---------|----------|-------------|--------|
| Direct extraction (child sessions) | Yes | No | No |
| Compaction recovery | Yes | No | No |
| TUI toast notifications | Yes | No | No |
| Sideband socket | No (in-process) | Hooks regime: Yes (plugin regime: in-process) | Yes |
| code-review coordinator skill | Yes | Yes | Yes |
| Wrap-up commands (`/thatch/compact`, `/thatch/exit`) | Yes | Yes (plugin regime; exit notifies instead of closing) | No |
| Automatic LLM alerts | Yes | Yes (plugin regime) | No |
| Background sub-agents | Yes (experimental) | No | No |
| Tool batching | N/A (in-process) | PostToolBatch (batch) | postToolUse (per-tool) |
| `get_session_info` (session identity) | Yes | No | No |
| `session_search` / `session_get` (conversation archaeology) | Yes (tools) | CLI only (`thatch session ...`) | CLI only (`thatch session ...`) |
| `watch_*` (PR, branch, and command watchers) | Yes (tools) | Yes (plugin regime; fenced under hooks) | No |
| `chat_*` (cross-session chat) | Yes (wake on delivery) | Yes (wake under the plugin regime; mail at prompt time under hooks) | Yes (mail at prompt time) |

For the full parity matrix, see [../mcp-parity.md](../mcp-parity.md).

## Interactions with other features

The shared tools are available on all hosts via the single source of truth
in `src/tool-defs.ts`; opencode-only tools (e.g. `get_session_info`) are
filtered out by the MCP server. Individual tool behavior is documented in
[memory-store.md](memory-store.md), [extraction.md](extraction.md),
[prediction-engine.md](prediction-engine.md),
[behavior-engine.md](behavior-engine.md),
[locutus-engine.md](locutus-engine.md), and
[deduplication.md](deduplication.md).

The **nudge pipeline** (see [nudge-pipeline.md](nudge-pipeline.md)) runs
in-process for opencode. For MCP hosts, it runs via the sideband socket---hook
processes query the long-lived MCP server for memory matches, predictions,
behavior, and drafting-voice nudges through a Unix domain socket. See [sideband.md](sideband.md)
for the socket protocol.

The **extraction pipeline** (see [extraction.md](extraction.md)) uses an
in-memory ring buffer for opencode. For MCP hosts, it uses a file-backed JSONL
queue that hook processes append to and the MCP server drains.

The **setup system** (see [setup.md](setup.md)) handles Claude Code and Cursor
installation. opencode auto-installs skills and injects the system prompt at
plugin init---no setup command is needed.

**Skills** (see [../skills.md](../skills.md)) install both the shared and
opencode-only arrays for opencode. MCP hosts receive shared skills only:
`thatch-coordination` is the one opencode-only skill left, and for a named
reason - it drives the session-tab rpc bridge (a documented gap on other
hosts). The code-review coordinator is SHARED (flat sub-agent dispatch
works on Claude Code and Cursor).

## Source files

| File | Role |
|------|------|
| `src/index.ts` | plugin entry (default export `{ id, setup }`) |
| `src/opencode/v2.ts` | the host adapter: promise-context domains (tools, commands, hooks, event pump), HostCapabilities implementation |
| `src/runtime.ts` | shared plugin runtime: nudges, system prompt injection, session events |
| `src/mcp.ts` | MCP server (standalone for the hooks regime and Cursor; bundled for the Claude Code plugin regime)---stdio JSON-RPC, tool dispatch |
| `src/embed-daemon/` | The shared embedding daemon for the MCP paths: `protocol.ts` (wire contract), `client.ts` (resolver + `RemoteEmbeddingModel`), `supervisor.ts` (one spawn attempt per socket path), `daemon.ts` (process body). See [memory-store.md](memory-store.md#the-shared-embedding-daemon) |
| `src/claude-plugin/` | The Claude Code plugin regime's mod: `mod.ts` (the node-free decision logic: prompt.submit staging, registrations, the wake/watch poller) and `lifecycle.ts` (event classification: alerts, wrap-up arming/greenlight, buffer push) |
| `src/setup.ts` | Setup installer for Claude Code and Cursor---markers, hooks, skills |
| `src/prompts.ts` | All three system prompt variants---`systemPrompt()`, `claudeInstructions()`, `cursorInstructions()` |
| `src/tool-defs.ts` | Single source of truth for all tool definitions---name, description, zod schema, execute, `opencodeOnly` flag |
| `bin/thatch` | CLI hook commands for MCP hosts---`reminder`, `buffer-tool`, `flush-tools`, `setup` |

## Key invariants

- All hosts share the tool definitions from `src/tool-defs.ts` (shared tools plus opencode-only tools marked `opencodeOnly: true`, which the standalone MCP server filters out - the bundled plugin-regime server serves the watch family, flagged `bundledServable`). Adding a tool requires updating `TOOL_DEFS` and all three prompt functions; opencode-only tools go in the opencode prompt only.
- The MCP server always exposes bare names. The `mcp__thatch__` prefix is applied by the MCP client, not thatch.
- The three system prompt variants are independent string constants in `src/prompts.ts` with no shared template. Editing shared prose in one requires mirroring in the other two, or they drift.
- The tool list line in all three prompts must match `TOOL_DEFS` in `src/tool-defs.ts` (opencode's list includes opencode-only tools; the MCP lists exclude them). The historical failure mode: a tool is added to `TOOL_DEFS` but only two of three prompts are updated.
- opencode-only features (direct extraction, compaction recovery, background sub-agents, TUI toasts, `get_session_info`, `exit`/`compact` as MCP tools, `session_search`/`session_get`, the session-tab family) have no standalone-MCP counterpart; the watch family and chat wake-up are additionally served on the plugin regime's bundled server and mod. The `thatch session` CLI subcommands work anywhere - they only need an opencode.db file to read.
