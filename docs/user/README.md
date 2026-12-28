# Thatch

Persistent memory and working methods for AI coding agents.
Thatch gives your agent the ability to
remember information across sessions using local embeddings and SQLite. It
works with **OpenCode** (as a v2 plugin), **Claude Code** (as an in-process
plugin by default, with an MCP-server-plus-hooks fallback), and **Cursor**
(as an MCP server).

## Feature docs

This README is the overview. Each feature has its own guide:

- [memory.md](memory.md): persistent memory store
- [extraction.md](extraction.md): automatic fact extraction from tool calls
- [watchers.md](watchers.md): event-driven notifications (PR, branch, and command watching)
- [cross-session-chat.md](cross-session-chat.md): sessions messaging each other on one machine
- [notifications.md](notifications.md): banner and voice notifications, automatic LLM alerts (pause / done / error), user config, and the delivery journal (`thatch notifications`)
- [prediction-engine.md](prediction-engine.md): user decision model
- [behavior-engine.md](behavior-engine.md): agent self-discipline rules
- [locutus-engine.md](locutus-engine.md): your drafting voice, applied when the agent writes for you
- [default-behaviors.md](default-behaviors.md): what ships automatically
- [hygiene.md](hygiene.md): store maintenance signals
- [user-model-bundle.md](user-model-bundle.md): export/import/inspect the portable user-model bundle
- [deduplication.md](deduplication.md): duplicate detection and resolution
- [commands.md](commands.md): `/thatch/*` slash commands (on-demand actions and wrap-ups)
- [skills.md](skills.md): structured workflow skills
- [report-filing.md](report-filing.md): file a thatch bug report or feature request through your agent (with the release-notification loop)
- [code-review.md](code-review.md): multi-agent code review pipeline
- [setup.md](setup.md): installation and configuration
- [doctor.md](doctor.md): environment diagnostics (`thatch doctor`)
- [cli.md](cli.md): command-line tool reference

## Installation

### OpenCode

Add thatch to your opencode config. Requires opencode 2.1 or newer;
opencode v1 is not supported:

```jsonc
// opencode.jsonc or opencode.json
{
  "plugin": ["@jeffober/thatch"]
}
```

OpenCode installs the plugin and its dependencies automatically on next start.

The plugin does not put the `thatch` CLI on your PATH, but it keeps a
stable symlink to the newest installed copy of the binary, re-pointed
on every load:

```text
<configHome>/thatch/bin/thatch
```

That is `$XDG_CONFIG_HOME/thatch/bin/thatch`, or
`~/.config/thatch/bin/thatch` when `XDG_CONFIG_HOME` is unset.

To link that copy onto your PATH, run this in a session:

```text
/thatch/install-cli
```

The agent checks for an existing install first (and never clobbers
one), asks you where to put the link, refuses sudo and root-owned
directories, and verifies the result.

The CLI then tracks the plugin install: a plugin update refreshes both
together on the next load. See [setup.md](setup.md) for what the CLI
covers.

For async extraction (child sessions run in the background):

```bash
export OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true
```

Without this env var, extraction still works, but the child session
runs synchronously and can briefly block your turn instead of running
in the background. Put it in your shell rc,
`mise.toml` `[env]`, or `.envrc`.

For local development before publishing, use a file path:

```jsonc
{ "plugin": ["./path/to/thatch/src/index.ts"] }
```

The file's default export (`{ id, setup }`) is what the host loads. Or
place the thatch repo in `.opencode/plugins/` for auto-loading.

### Claude Code

`thatch setup --claude` installs the plugin regime by default on current
Claude Code (2.1.287 or newer - the release that introduced mods, Claude
Code's name for plugins): an in-process mod (context
injection at each prompt, alerts, the chat wake poller, the wrap-up
commands) plus the MCP server bundled in the plugin. `--hooks` opts out
for older versions or enterprise policies that disable mods:

```bash
thatch setup --claude                     # the plugin regime (the default)
thatch setup --claude --hooks             # the hooks regime: a standalone MCP server + settings hooks, no plugin
thatch setup --claude --hooks --global    # the hooks regime, user-scoped (~/.claude/)
```

See [setup.md](setup.md) for what each regime installs and how scopes
work.

### Cursor

```bash
thatch setup --cursor            # project-local (.cursor/mcp.json, AGENTS.md, .cursor/hooks.json)
thatch setup --cursor --global   # user-scoped (~/.cursor/)
```

Cursor has no `claude mcp add` equivalent. `setup` writes `~/.cursor/mcp.json`
directly. Hook output is JSON-wrapped (`--json`) so Cursor injects it as
`additional_context`.

### Before running setup

The `thatch` binary requires Node.js >= 22.13 or `bun` >= 1.4.2 on
PATH; the plugin ships no runtime of its own. The `thatch` launcher
picks a runtime at startup: the launcher picks the runtime its HARNESS prefers - bun for opencode (its native runtime), node for Claude Code and Cursor (their native runtime) - and falls back to the other when the preferred one is missing.  The node rows check for
`node:sqlite` support.

Install from npm or run from a checkout:

```bash
npm i -g @jeffober/thatch
# or, from a checkout:
bun bin/thatch.ts
```

## How it works

### Stores

Every git repo gets its own store, named after the repo's remote identity
(e.g., `sysread/thatch`). There is also a shared `global` store for
information that applies across all projects.

Stores are created automatically. No setup required.

### Memory tools

| Tool | What it does |
|------|-------------|
| `thatch_memory_remember` | Save a piece of information; thatch embeds it for later recall. The label is optional - it is derived from the content's first heading or line when omitted. Content is required in practice: a call without it saves nothing and returns guidance naming the parameter. |
| `thatch_memory_recall` | Search for relevant information using natural language. Searches both the current project's store and `global` by default. |
| `thatch_memory_list` | List all memory labels in a store. |
| `thatch_memory_show` | Read the full content of a memory by its exact, full label. A call without the label returns guidance pointing at `memory_list`/`memory_recall`; a typo'd label gets a `Did you mean "..."?` suggestion when one is close. |
| `thatch_memory_forget` | Delete a memory by its exact, full label. A call without the label returns guidance pointing at `memory_list`/`memory_recall`; a typo'd label gets a `Did you mean "..."?` suggestion when one is close. Deleting also leaves a tombstone (a guard record): creating a memory with the same content is refused until you clear it (`thatch tombstones --clear`). |

### Store tools

| Tool | What it does |
|------|-------------|
| `thatch_store_list` | List all available stores. |

### Deduplication tools

| Tool | What it does |
|------|-------------|
| `thatch_find_duplicates` | Surface pairs of memories with suspiciously similar content. |
| `thatch_dedup_mark_checked` | Record the verdict for a reviewed pair so it stops being re-reported. |

### Extraction tools

| Tool | What it does |
|------|-------------|
| `thatch_extraction_done` | Acknowledge extraction buffer work. When extraction runs as a reminder in the conversation (the fallback used on Claude Code and Cursor), calling this quiets the reminder while keeping the queued entries until the extractor finishes. When extraction runs in a child session, calling this marks its entries complete. Called by the model after dispatching the fact-extractor skill. |
| `thatch_get_extraction_payload` | Retrieve the queued tool interactions for the fact-extractor sub-agent. Fetches by session ID so the full payload stays out of the main session's context window. |

### Prediction tools

| Tool | What it does |
|------|-------------|
| `thatch_prediction_query` | Query the user decision model for scored predictions matching a context. Returns predictions with confidence and evidence count. |
| `thatch_prediction_update` | Create, reinforce, or weaken a prediction. Takes a matcher (context description), a prediction (preference statement), and a signal (confirm/disconfirm/soft/create). |
| `thatch_prediction_list` | List all predictions in a store with their ids, matchers, confidence, and provenance. |
| `thatch_prediction_delete` | Delete a prediction by exact id (preferred; the list shows ids) or by semantic match on the statement. Statements under three words are refused as too short to match safely. |
| `thatch_prediction_find_duplicates` | List the pending prediction dedup pairs with both ids, statements, and similarity scores - the same pairs the session-start hygiene report counts. |
| `thatch_prediction_mark_checked` | Record a verdict (duplicate/distinct) on a pair the hygiene nudge flagged, so it stops resurfacing. Both ids must be live predictions in the pair's store. |

### Behavior tools

| Tool | What it does |
|------|-------------|
| `thatch_behavior_codify` | Codify a self-discipline rule: when situation X arises, the agent should do Y. For the agent's own operational discipline, not user preferences. |
| `thatch_behavior_feedback` | Record ham/spam feedback on a surfaced behavior, by id (preferred), rule text, or situation line. `relevant: true` (ham) confirms the rule applies; `relevant: false` (spam) disconfirms. Trains the classifier. |
| `thatch_behavior_list` | List codified behaviors as compact rows (id, statement preview, matcher preview, confidence). `verbose: true` adds rationale, all matchers, and provenance (the rule's feedback history). |
| `thatch_behavior_delete` | Delete a behavior by id (preferred, from `thatch_behavior_list` rows) or by semantic match, along with the ham/spam feedback history recorded for it. |

### Locutus tools

| Tool | What it does |
|------|-------------|
| `thatch_locutus_update` | Create or reinforce a drafting-voice rule from your corrections and phrasing patterns. Rules live in the global store: they apply in every project. |
| `thatch_locutus_list` | List all drafting-voice rules with matchers, confidence, and ids. |
| `thatch_locutus_delete` | Delete a rule by exact id (preferred) or semantic match. |
| `thatch_locutus_query` | Look up your style rules for the kind of text about to be drafted (a Slack post, a PR description) before the agent drafts on your behalf. |

### Config tools

| Tool | What it does |
|------|-------------|
| `thatch_config_get` | Read the user config (`~/.config/thatch/config.json`), with defaults annotated. The `environment` section lists the `THATCH_*` env knobs and their effective values (read-only). The agent manages config through these tools; you can also edit the file by hand. |
| `thatch_config_set` | Update config fields. Field-level merge: only fields you pass change; pass `null` as a field's value to unset it (the default applies again). The environment section is refused (set env vars in your shell). Returns the resulting section so the agent can verify. Unknown sections or fields are rejected with a `Did you mean ...?` suggestion, and nothing is written. |

### Notification tools

| Tool | What it does |
|------|-------------|
| `thatch_notify_user` | Notify the user out-of-band: desktop banner and/or spoken voice. Use for long-running outcomes worth interrupting for (CI results, deploys, watcher events). A `tone` argument adds the announcement prefix ("Amaze! Amaze!" / "Sad sad sad"); the spoken line is a few words, hard-capped at 140 characters. macOS and Linux. |
| `thatch_doctor` | Run the full environment diagnostics and return the fact sheet as JSON: every doctor finding, plus environment facts (thatch version, OS and architecture, JS runtime, install shape, database path), the notifications config section, and the `THATCH_*` environment knobs. Read-only; posts nothing anywhere; home paths arrive shortened to `~`. The ENVIRONMENT header the report-filing skills use. |
| `thatch_record_filed_report` | Record a report just filed to the sysread/thatch tracker (through the report-filing skills), so a later release that ships it notifies the user locally. Pass the issue number and URL, and the title exactly as filed. |

See [notifications.md](notifications.md) for the full behavior and
configuration. Every delivery attempt is journaled;
`thatch notifications` prints the most recent ones.

### Session tools (opencode only)

| Tool | What it does |
|------|-------------|
| `thatch_get_session_info` | Report the current session's ID and the agent name running this turn. opencode doesn't surface its session ID to the model; the agent needs it to fetch extraction payloads or look up past sessions. MCP hosts (Claude Code, Cursor, and any other harness speaking the Model Context Protocol) have no session concept, so this tool doesn't exist there. |
| `thatch_session_search` | Search past opencode conversations by substring or regex. Matches decoded message text, tool outputs, and reasoning across all sessions. Returns JSONL hits with ids for follow-up. Reads both of opencode's own database layouts: the current one (`session_v2`, `session_message`, `session_part`) and the older one (`session`, `message`, `part`), preferring the current layout when both exist. A database with neither reports `session schema is not supported` instead of a raw SQLite error. |
| `thatch_session_get` | Retrieve the full content of one part or message found via `thatch_session_search`, including complete tool inputs and outputs. |

The same functionality is available on the command line as `thatch session
list`, `thatch session get`, `thatch session transcript`, and `thatch session
search` - JSONL output designed for piping to `jq` or `grep`.

### Watcher tools (opencode and the Claude Code plugin regime)

| Tool | What it does |
|------|-------------|
| `thatch_watch_create` | Watch a GitHub PR for events (comments, review comments and replies, thread resolutions, commits, status changes, description edits, CI completions). The plugin polls in the background and prompts the session when a watched event happens. |
| `thatch_watch_branch_create` | Watch a GitHub branch (typically main) for commit landings, CI check-run completions, and workflow runs, with an optional workflow-name filter. |
| `thatch_watch_command_create` | Wait on any local condition via a shell command that exits a watched exit code when the wait is over (exit 0 by default; `exit_codes` widens the set so terminal failures notify too). One-shot: one notification on the first watched exit, then it cancels itself. Accepts a `cd` path to run somewhere other than the project directory. |
| `thatch_watch_list` | List this session's active watchers, plus events waiting for idle delivery. |
| `thatch_watch_cancel` | Cancel one of this session's watchers by id. |

See [watchers.md](watchers.md) for the full behavior, lifetime, and
requirements.

### Session tab tools (opencode v2 only)

| Tool | What it does |
|------|-------------|
| `thatch_session_tab` | Spawn a detached subordinate LLM session in a new tab in the terminal UI or desktop app: creates the session, pre-assigns its chat name - the display handle the chat tools address it by (returned in the response, for messaging it) - and opens its tab beside yours (unfocused). In the desktop app the tab appears automatically; the desktop's plugin trust prompt gates it on first use (see setup.md). The framing also instructs the subordinate to keep you current: it messages you over chat when it pivots or changes state (a new approach, a finished stage, a blocked step). Takes `prompt` and `title` (required) plus exactly one of `worktree` (an existing git worktree of the current repository) or `directory` (any existing directory). Requires opencode v2; the `thatch-coordination` skill describes the supervisor workflow. |
| `thatch_session_tab_open` | Reopen a session tab (terminal UI or desktop app) for an EXISTING session whose tab was closed (opencode reaps tabs by age): the librarian flow (find a vaguely-remembered session with `thatch_session_search`, then open it by id) and a coordinator restoring a still-active subordinate's tab. Tab-level only - nothing is created or prompted; the tab opens unfocused and an already-open tab is a no-op. Refuses (with the path) when the session's checkout no longer exists. Target: the session's chat name or session id; an unmatched target responds with the closest registered names. opencode v2 only. |
| `thatch_session_tab_close` | Close a dispatched subordinate's session tab (terminal UI or desktop app) when its task is verified and done. Tab-level only: the session survives and the user can reopen the tab (or you can, with `thatch_session_tab_open`); nothing is deleted. Target: the subordinate's chat name or session id; an unmatched target responds with the closest matching names. The close request is sent without delivery confirmation, so if the tab is still open a few seconds later, re-run the tool. opencode v2 only. |

These tools compose into two reopen stories: the **librarian flow** - you
half-remember a session, so the agent finds it with `thatch_session_search`
(or `thatch session search` on the CLI) and reopens its tab with
`thatch_session_tab_open` - and the **coordinator flow** - a coordinator
whose subordinate's tab was reaped by age reopens it instead of spawning a
replacement, since the session (and its chat roster row) are still alive.

### Chat tools

| Tool | What it does |
|------|-------------|
| `thatch_chat_register` | Join the cross-session chat directory, so other sessions on this machine can message you. Display handles are assigned by thatch, never chosen (a pool name plus a never-reused counter), so a handle always refers to the same session. Call with no arguments to join, rejoin after unregistering, or check your handle. On hosts without session context (Claude Code, Cursor), pass the handle your thatch hook printed as `as`. |
| `thatch_chat_list` | List registered sessions grouped into Active, Recent, and Stale sections (recent = alive but no open tab, so a wake may not be guaranteed; stale = two missed heartbeats, about a minute; its host process has probably stopped), with how long ago each last checked in, each session's project and checkout kind (project root or linked worktree), its topic, and your unread count. |
| `thatch_chat_send` | Send a message to another registered session, by name or session id. The recipient is nudged when its session is idle; an unknown recipient suggests close registered names. |
| `thatch_chat_read` | Drain your inbox: all unread messages oldest-first, marked read. Senders identified by display name. |
| `thatch_chat_unregister` | Leave the chat directory. |
| `thatch_chat_broadcast` | Send one message to every other live registered session at once. Fresh opencode sessions without an open tab are skipped and reported by name; stale opencode sessions that the opencode session database can still resume get the message queued for their next run; sessions that are gone entirely are skipped silently. Use sparingly: every open session pays a model turn for a broadcast. |

See [cross-session-chat.md](cross-session-chat.md) for the full behavior,
liveness model, and limitations.

## Automatic behaviors

Beyond the tools, thatch hooks into opencode itself:

- **System prompt.** Every session's system prompt gains a section describing
  the available stores and when to save/recall memories.
- **Session-start reminder.** New sessions receive a prompt nudging the agent
  to recall user preferences and project context before its first response.
- **Hygiene heartbeat.** The session-start reminder also reports store
  maintenance signals when there are any: duplicate candidates pending review,
  memories neither updated nor recalled in 60+ days, and memories scoped to
  git branches that no longer exist. The agent is told to tend the store right
  after your request, or to hand it to a sub-agent right away (in the
  background where the host supports it) if your work runs longer. Thatch
  never deletes memories on its own.
- **Write-time similarity warning.** Saving a memory that closely resembles an
  existing one succeeds, but the response warns the agent and lists the
  similar entries so it can merge them or record that they're distinct.
- **Fact extraction.** Thatch buffers the session's recent tool calls (up
  to 20, per session). When the session goes idle, the plugin creates a
  child session and prompts it to run the fact-extractor skill directly. No
  nudge text in your conversation. The child writes memories via
  `thatch_memory_remember` and is cleaned up when it finishes. A toast
  notification shows the results (`💭 new: 2, updated: 1`). If the
  direct path fails, a nudge is injected into the next message as a
  fallback. On Claude Code and Cursor, the nudge-and-acknowledge path is
  the only mechanism (no SDK client to create child sessions). The agent
  does the writing. Thatch never saves memories on its own.
- **Recall, prediction, and behavior toasts.** When your prompt matches stored
  memories, learned decision patterns, or codified behaviors, thatch injects a
  synthetic nudge (invisible to you, visible to the agent) and fires a toast
  notification (`💭 matched 3 of 12 memories`, `💭 2 of 5
  predictions surfaced`, or `💭 2 behaviors surfaced`). The toast is
  ephemeral. It fades after a few seconds.
- **Wrap-up commands.** `/thatch/compact` and `/thatch/exit` (opencode and
  the Claude Code plugin regime)
  run a pre-flight checklist before you compact or close a session: the agent
  flushes pending fact extraction, finishes any promised memory writes, and
  surfaces todos or follow-ups it never addressed. When the checklist is
  clean, the agent greenlights by calling the zero-arg tool for that
  command (`thatch_compact` or `thatch_exit`). Thatch watches for
  the greenlight and then runs the compaction or closes the session
  (opencode closes the session's own tab; the Claude Code plugin regime
  fires the host compaction, and its exit reports it is safe to close -
  no mod API can close a session).
  The armed wrap-up is durable: it survives plugin reloads, and it follows
  the session when opencode re-homes it mid-checklist (for example, when
  its worktree is merged and deleted) - the checklist completes wherever
  the session lands.
  Either way the session's watches are cancelled, and reopening or resuming
  the session does not re-arm them - re-create watches you still want with
  `thatch_watch_create`. With items outstanding, the agent lists them and
  nothing fires -- you decide when to retry.
  Text typed
  after the command reaches the agent first, labeled as a `User Message`
  section ahead of the checklist (say goodbye or hand off context:
  `/thatch/exit Good work - see you tomorrow`). Alongside the wrap-ups,
  on-demand actions run the memory-maintenance flows (`/thatch/defrag`,
  `/thatch/extract`, `/thatch/hygiene`, `/thatch/reflect`) whenever you
  want (the session-start hygiene nudge tends the store separately, with
  more conservative rules), plus the standalone commands: plan
  refinement (`/thatch/refine`), the review modes (`/thatch/self-review`,
  `/thatch/peer-review`), the bug-intake coordinator (`/thatch/bug-intake`),
  the mission coordinator (`/thatch/coordinate`),
  and the chat identity report (`/thatch/whois`)
  -- see [commands.md](commands.md).
  A greenlit `/thatch/exit` also unregisters the session from the chat
  directory, so other sessions stop sending it mail. The commands
  self-install into `~/.config/opencode/command/thatch/` at plugin startup;
  a first install becomes available after the next opencode start.
- **Compaction context.** When opencode compacts a long session, thatch injects
  a reminder so the summarized session still knows memory tools exist.
- **Prediction auto-fire.** When a prompt matches learned contexts, thatch
  injects a `User decision model` block alongside the recall nudge. The block
  lists scored predictions (confidence, evidence count) that the agent can
  follow silently (strong prediction), surface to the user (ambiguous), or
  use to update the model after the user responds. No extra model call. The
  prediction search reuses the same prompt embedding as the recall nudge.
- **Behavior auto-fire.** When a prompt matches codified behavior matchers,
  thatch injects a `Situational behaviors` block listing scored rules
  (confidence, evidence count). The agent evaluates each rule against the
  current situation: if relevant (ham), it follows the rule and calls
  `behavior_feedback` with `relevant: true`; if not relevant (spam), it calls
  `behavior_feedback` with `relevant: false`. This trains the classifier so
  future nudges are more accurate. No extra model call. It reuses the same
  embedding as recall and prediction.

### Setup detection (Claude Code and Cursor)

When the MCP server starts (Claude Code or Cursor), it checks whether
`thatch setup` was run for the current host by looking for the instruction
markers in `CLAUDE.md` (Claude Code) or `AGENTS.md` (Cursor). It checks local
first (in the project directory), then global (in the config directory). If
setup was never run, or if the instruction markers are broken (e.g. the file
was edited externally and the thatch block was partially modified), the server
emits a warning to stderr and prepends it to the first tool response so the
agent can tell the user to run `thatch setup`.

## Skills

On startup thatch installs [skills](https://opencode.ai/docs/skills/) into your global opencode config
(`~/.config/opencode/skills/`, or `$XDG_CONFIG_HOME/opencode/skills`).
With `thatch setup --claude`, skills follow the install scope: the
repo's `.claude/skills/` for project-local, `~/.claude/skills/` (or
`$CLAUDE_CONFIG_DIR/skills/`) for `--global`. `thatch setup --cursor`
works the same way with `.cursor/skills/` and `~/.cursor/skills/`.
Setup reports the skills directory and how many skills were added,
updated, removed, or already current.

### Memory skills

| Skill | Purpose |
|-------|---------|
| `thatch-fact-extractor` | Guides the agent through turning buffered tool interactions into memories. |
| `thatch-dedup-classifier` | Guides the agent through classifying and resolving duplicate-candidate pairs. |
| `thatch-project-primer` | Investigates a new project from multiple angles and writes foundational memories. |
| `thatch-session-reflection` | End-of-session skill for recording what was learned about the project, user, tools, and self. |
| `thatch-memory-verify` | Fact-checks a single memory against the current codebase and corrects stale claims. Uses git archaeology to preserve historical context when changes were intentional. |
| `thatch-knowledge-export` | Compiles everything thatch knows about a topic into a curated markdown file for knowledge transfer to another engineer. Searches across stores, curates out personal noise, fact-checks code-related memories. |

### Code review skills

The specialist review lenses, plus the synthesizer, adjudicate, context, followup,
response, walkthrough, and workflow skills that support the review pipeline:

| Skill | Focus |
|-------|-------|
| `thatch-review-pedantic` | Mechanical correctness: spelling, naming, doc accuracy, specs, guidelines, stale artifacts. |
| `thatch-review-acceptance` | Behavioral/product review: UX coherency, behavioral delta, integration effects, user assumptions. |
| `thatch-review-state-flow` | Data flow and contracts: module boundaries, implicit state machines, error propagation, separation of concerns. |
| `thatch-review-economy` | Design simplicity and maintainability: is the complexity earned? Evaluates both the overall change design (forest) and individual touch points (trees) for unnecessary complexity, redundancy, and simpler available alternatives. |
| `thatch-review-no-slop` | AI writing anti-patterns: change narration, fourth wall breaks, em dashes, tidy triads, hedging, filler. |
| `thatch-review-clarity` | Prose clarity in comments, docstrings, error strings, and docs: made-up phrases, buzzwords, untranslated jargon, clause chains, buried leads, doc/code responsibility splits, checked against the project's clear-writing rules regardless of who wrote the text. |
| `thatch-review-breadcrumbs` | Comment narrative: do comments form a coherent outline of the code's behavior? |
| `thatch-review-mark-and-sweep` | Mechanical change completeness: whole-repo sweep for stragglers after renames, flag removals, API substitutions. |
| `thatch-review-highlights` | Positive finding detection: notably clever solutions, cleanup done along the way, documentation that helps. Medium-high bar against generic praise. |
| `thatch-review-technique` | Technique lens: teaching-grade notes on unseen helpers/internal packages, companion techniques, house patterns, test-craft, API-shape principles, next-reader discoverability. Informational only, never blocking. |
| `thatch-review-synthesizer` | Verifies and synthesizes findings from multiple specialists into a report that starts with workflow changes, then highlights, then deduplicated severity-grouped findings. |
| `thatch-review-adjudicate` | Presents a completed peer review's findings to you for adjudication: the walkthrough first, then one finding at a time in a fixed template with a verdict line (keep, drop, reframe, verify, elaborate, abort, post as draft), highlights and technique notes in the same loop, then a staged draft review you submit. Peer review only; self-review and subordinate-session work route findings over chat and stay automatic. |
| `thatch-review-context` | Gathers project context (PR descriptions, git archaeology, ticket references, linked docs/tickets, memory, related PRs) before a review. Prevents false positives about intentionally deferred work and about pieces delivered by sibling PRs in a stack or release train. |
| `thatch-code-archaeology` | Investigates an existing feature, debugs an unfamiliar area, or begins a new ticket. Explores the code base from multiple angles (data model, state flow, git history, sibling features, skeletons) before proposing changes. Pairs with `thatch-coding-workflow`. |
| `thatch-review-followup` | Alternate entrypoint for follow-up review rounds. Verifies whether the author's responses and code changes since your last review adequately addressed your prior findings, offers to reply on resolved items, then optionally re-runs the full structured review. |
| `thatch-review-response` | Author-side review response: triage findings on your own PR, fix bugs one by one, reply on each thread, post a top-level summary comment. |
| `thatch-code-review` | Multi-agent review coordinator. Dispatches parallel sub-agents for triage, decomposition, specialist fan-out, and synthesis with a workflow-change preface (the sub-agent dispatch tool is called Task in opencode and Agent in Claude Code). Also the machinery behind the `/thatch/self-review` and `/thatch/peer-review` commands. |
| `thatch-change-walkthrough` | Explains a change to the user as a teaching walkthrough: researches each affected workflow at the merge-base, teaches current behavior, then overlays the modifications with file:line citations. |
| `thatch-code-walkthrough` | Explains a feature, module, or workflow to the user as a teaching walkthrough with file:line citations. Also used to draft high-level docs for new or undocumented features. |
| `thatch-coding-workflow` | Plans and executes code changes with a task-list-driven workflow: complexity triage, milestone planning, research before coding, post-coding verification. Pairs with `thatch-code-archaeology` (research first, then plan). |
| `thatch-plan-refinement` | Refines a plan before it is implemented: a fresh-context reviewer subagent re-checks the plan each round until consensus; deep mode adds specialist lenses (reuse, alternatives, hidden problems, safe-to-modify, intent archaeology, evidence, consistency), dispatched on opencode and run inline on other hosts, plus a memory-drift lens the session runs itself first. Before the fan-out, it classifies the recalled project memories: policy memories (user preferences and standing rules) pass through marked as policy, artifact memories are fact-checked against the current code, stale ones are corrected immediately, and only verified memories reach the lens prompts. Every round reviewer also runs the two introspection audits - defined in the `thatch-plan-evidence` and `thatch-plan-consistency` skills - on the plan text under review; both verdicts appear in the round report, both must pass for consensus, and an audit FAIL triggers reroot analysis (re-derive the plan downstream from the earliest wrong conclusion), not in-place patches. Plans with UI or session state must include a state-and-transition matrix; a revision self-check runs after each revision; extended runs rotate reviewer lenses and stop on a round with no build-changing findings. |
| `thatch-plan-evidence` | The Evidence audit for a plan document: checks that every file, line, function, constraint, and prior decision the plan cites exists and says what the plan claims, reporting per-citation verdicts and an overall AUDIT PASS/FAIL verdict; an audit FAIL triggers reroot analysis, not in-place patches. Runs as a dispatched sub-agent on opencode or inline on other hosts. Usable standalone or as part of plan refinement. |
| `thatch-plan-consistency` | The Consistency audit for a plan document: reads the plan's sections against each other for contradictions (approach vs constraints, acceptance criteria vs approach, goal vs steps) and terminology drift, reporting an overall AUDIT PASS/FAIL verdict; an audit FAIL triggers reroot analysis. Needs no repo access. Runs as a dispatched sub-agent on opencode or inline on other hosts. Usable standalone or as part of plan refinement. |
| `thatch-refine` | Classifies the project (audience, lifecycle, surface) and refines a plan under that type's requirements. The entry point for the `thatch-refine-*` family; also the `/thatch/refine` command. Deep-mode triggers in the core skill are binding; type deltas relax round counts, never mode selection. |
| `thatch-refine-team-app` | Team codebases: consistency outranks cleverness, intent breadcrumbs are deliverables, pre-mortem and safe-to-modify lenses dominate. |
| `thatch-refine-personal` | Solo projects: relaxed coordination, cleverness and experimentation welcome, premise verification stays honest. Relaxes round counts, never mode selection. |
| `thatch-refine-shared-lib` | Library API surfaces: flexible on input, strict on output, keep special cases out of the API, never foreclose caller options, docs are a deliverable. |
| `thatch-refine-spike` | Throwaway prototypes: skip the loop, verify only the premises the experiment's conclusion depends on. |
| `thatch-refine-infra` | CI, Terraform, and k8s changes: blast radius, mandatory rollback plan and staged verification, pattern-following is near-absolute. |
| `thatch-refine-oss-contribution` | PRs to repos you do not maintain: the maintainer's design authority governs, minimal diff, upstream discussion gates significant design work. |
| `thatch-bug-intake` | Coordinates incoming bug reports: triage, verify each claim against the source, route to a filed issue or a coordinated fix, close the loop with the reporter. |
| `thatch-coordinate` | Coordinates a mission as a working coordinator session: survey the project, break the mission brief into units, present the breakdown, dispatch and supervise delegate sessions, and land the work by the convention the project itself defines. |

### Writing skills

| Skill | Purpose |
|-------|---------|
| `thatch-pr-description` | Drafts PR descriptions with SYNOPSIS / PURPOSE / DESCRIPTION / WALK-THROUGH / NOTES, project-context research, clarity checks, a thatch-editorial cold read before submitting, and bold/italic emphasis for scanning. |
| `thatch-ticket-description` | Drafts ticket or issue descriptions (Linear or Jira) with clear sections, project-context research, clarity checks, a thatch-editorial cold read before filing, and bold/italic emphasis for scanning. |
| `thatch-split-overlarge-pr` | Splits already-completed work from an overlarge PR into human-reviewable, release-safe PRs targeting main. |
| `thatch-clear-writing` | Prose rules for every human-facing text the dedicated writing skills do not cover: PR and ticket comments, documentation, plans, reports, chat replies, and code comments. Clarity over compression. |
| `thatch-editorial` | Reviews a finished draft from the named audience's perspective with an empty-context reviewer: passage-tied complaints about where a real reader stops, re-reads, or guesses, ending with an interpretability verdict. When the draft makes behavioral claims about a system, a second reviewer with repo access verifies each claim against the code, config, and docs, separate from the cold read. Load after drafting, before posting. |

### opencode-only skills

| Skill | Purpose |
|-------|---------|
| `thatch-coordination` | Supervisor workflow for subordinate LLM sessions: dispatch with `thatch_session_tab` (opencode v2 only), track each subordinate in the task list, supervise over cross-session chat, verify before declaring done. It is the only opencode-only skill - it drives TUI session tabs, which no other host has. |

### Host availability

| Skill | opencode | Claude Code | Cursor |
|-------|----------|-------------|--------|
| Memory skills | Yes | Yes | Yes |
| Review specialists | Yes | Yes | Yes |
| Review synthesizer | Yes | Yes | Yes |
| Review adjudication | Yes | Yes | Yes |
| Review context + code archaeology | Yes | Yes | Yes |
| Review followup | Yes | Yes | Yes |
| Review response (author-side) | Yes | Yes | Yes |
| Walkthrough skills | Yes | Yes | Yes |
| Writing skills | Yes | Yes | Yes |
| Editorial review (`thatch-editorial`) | Yes (dispatched) | Yes (inline) | Yes (inline) |
| Code review coordinator | Yes | Yes | Yes |
| Mission coordination (`thatch-coordinate`) | Yes | Yes | Yes |
| Session-tab coordination (`thatch-coordination`) | Yes (v2) | No | No |

### Using review skills

For a **quick single-lens review**, load any specialist skill directly and
point it at a branch or commit range:

```text
Load thatch-review-pedantic and review the changes on this branch.
```

For a **full multi-specialist review**, load the coordinator (it
dispatches the specialists as parallel sub-agents on every host; Claude
Code names the dispatch tool `Agent`):

```text
Load thatch-code-review and review branch feature-x.
```

The coordinator will triage the change, dispatch parallel sub-agents (one per
specialist lens), and synthesize a final report. The report starts with the
workflow-level changes so the findings have context.

Without the coordinator, run each
specialist in sequence, then synthesize:

```text
1. Load thatch-review-pedantic, review branch feature-x, report findings.
2. Load thatch-review-acceptance, review the same branch.
3. ... repeat for state-flow, no-slop, clarity, breadcrumbs, mark-and-sweep ...
4. Load thatch-review-synthesizer, verify and aggregate all findings.
5. Load thatch-review-adjudicate, walk me through the findings one at a time
   for verdicts, then stage the kept ones as a draft review I submit.
```

Step 5 applies when the work is another author's (peer review). For your own
work or a subordinate session's, skip it: those findings route over chat and
the loop stays automatic.

For a **follow-up round** (the author responded or pushed changes after your
review), load the re-check skill:

```text
Load thatch-review-followup and check whether my prior review comments
on this PR were adequately addressed.
```

It verifies whether each finding was resolved (by code change, proof, or
follow-up ticket with a risk explanation), offers to reply on the resolved
ones, then optionally hands off to the coordinator for a fresh full review.

For **responding to review on your own PR**, load the author-side skill:

```text
Load thatch-review-response and help me work through the review comments
on my PR.
```

It triages every finding (legitimate, intentional, false positive, unlikely
edge case), collapses comments sharing a root cause, works through each bug
with you, drafts replies on each thread, then posts a top-level summary
comment so reviewers can see what changed without re-reading the full diff.

These files are plugin-owned: local edits are overwritten the next time the
plugin initializes (this is how skill improvements ship with new versions).

## CLI

Thatch ships with a command-line tool for reviewing and writing memories
outside opencode. It requires Node.js >= 22.13 or Bun >= 1.4.2 on PATH
(the launcher picks the runtime its HARNESS prefers - bun for opencode (its native runtime), node for Claude Code and Cursor (their native runtime) - and falls back to the other when the preferred one is missing):

```bash
# After npm publish: available globally
thatch stores
thatch stores list                       # same listing, as a subcommand
thatch list [store]
thatch show <label> [store]
thatch forget <label> [store]
thatch search <query> [store]
thatch tombstones [store]
thatch tombstones --clear <label> [store]
thatch stores rename <old> <new>         # migrate a store after a repo rename/move
thatch stores rename                     # read-only identity-drift diagnosis
thatch remember "one-line memory" [--label L] [--branch B] [--confidence N]
cat notes.md | thatch remember --label "merge notes"   # long content via stdin
thatch notifications [--limit N]   # recent notification delivery attempts

# Before publish: run from a git checkout or symlink
bin/thatch stores
# or
ln -s ~/dev/thatch/bin/thatch ~/.local/bin/thatch
```

`search` uses the same cosine-similarity search as `thatch_memory_recall`.
`remember` is the write path: the same code as the agent's
`memory_remember` tool, from any terminal or script. It prints
`[saved] <store> :: <label>` on success. Creating a memory whose content
matches a deleted memory is refused instead: it prints
`[held] <store> :: <label>`
with the guard's label and the `tombstones --clear` command that
re-admits it (see the memory guide's "Deleted memories are guarded").
Updating a live memory with `--overwrite` is never held.
`forget` deletes the memory and leaves a guard behind;
`tombstones` lists the standing guards and `--clear` removes one.
Store defaults to your current git repo.

## Configuration

Most configuration needs none. Two layers exist:

- **Preferences the agent manages** live in
  `~/.config/thatch/config.json` (beside the database): notification mode,
  voice, sound, the automatic LLM alerts (pause / done / error, each
  independently set to banner, voice, both, or none), and the shared
  embedding daemon's idle exit (the daemon is a background process that
  loads the embedding model once and serves all your sessions' searches;
  `embedDaemon.idleExitMinutes`, default 30, sets how long it idles before
  exiting).
  Ask your agent ("set notifications to banner only", "silence the done
  alert") or edit the file by hand. See [notifications.md](notifications.md).
- **Environment variables** for infrastructure:

Only a subset of the knobs is listed here. `config_get`'s `environment`
section lists every knob, its default, and the value in your running
process; the registry itself is `src/env-knobs.ts`.

| Variable | Default | Description |
|----------|---------|-------------|
| `THATCH_DB_PATH` | `$XDG_CONFIG_HOME/thatch/thatch.db` | Override database location (the config file follows it) |
| `THATCH_MODEL` | `Xenova/bge-small-en-v1.5` | Override embedding model |
| `THATCH_DEBUG` | unset (off) | Diagnostic logging to `debug.log` beside the database. `1` logs everything; or a comma-separated list of tags, e.g. `chat` or `chat:startup` |

Unchanged defaults: the database is created automatically, the embedding
model downloads once and is cached, the store name is auto-detected from
`git remote get-url origin`, and search always includes the project store
and `global`.

`$XDG_CONFIG_HOME` defaults to `~/.config` when unset.

**Changing `THATCH_MODEL` on an existing database:** memories embedded by a
model with a different vector dimension are skipped by search (not corrupted,
not deleted, just invisible) until re-saved. There is no automatic
re-embedding.

## Privacy

- All data stays on your machine. No network calls for embeddings or storage.
- The embedding model is downloaded once from Hugging Face Hub on first use, then cached locally.
- Your memories are stored in a local SQLite database. Nothing is sent to any service.
