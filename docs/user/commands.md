# Slash commands

Thatch ships `/thatch/*` commands you run yourself, on top of the nudges the
plugin fires on its own schedule. The commands carry their own
instruction text: only `/thatch/extract` shares its core with the extraction nudge,
and the
hygiene command asks you before forgetting, where the session-start hygiene
nudge conservatively keeps anything not clearly obsolete. The standalone
commands (`refine`, `self-review`, `peer-review`, `whois`, `bug-intake`,
`coordinate`)
have no nudge counterpart at all.

## Commands

- `/thatch/defrag` — find duplicate-candidate memory pairs and clusters,
  classify each one, consolidate duplicates, and record a verdict on the
  rest so they stop being re-reported.
  Text after the command narrows the scope (for example, a store name).
- `/thatch/extract` - run fact extraction now, processing the tool
  interactions thatch buffered this session, instead of waiting
  for the next nudge or idle-time extraction. opencode only.
- `/thatch/hygiene` — run the hygiene report and act on it: stale
  memories, memories scoped to deleted branches, and pending dedup pairs.
  The agent asks before forgetting anything that may still matter.
- `/thatch/reflect` — run the session-reflection skill to persist what the
  current session learned.
- `/thatch/whois` — report the current session's chat identity: its handle,
  topic, project, and whether it runs in the project root or a worktree.
  Text after the command looks up another session instead (by handle or
  session id) — this is how you map a handle from the roster to the tab you
  see: the topic is the session's live title. opencode only.
- `/thatch/refine` — refine a plan for a code change under the current
  project type's requirements: the agent classifies the project (team,
  personal, shared library, spike, infrastructure, or open source
  contribution), confirms the pick, and runs the refinement loop with
  that type's expectations applied. Project type relaxes round counts
  and documentation bars, never the deep-mode triggers. Text after the
  command can name the type directly (for example, `/thatch/refine
  shared-lib`) to skip classification.
- `/thatch/peer-review` — review another author's change: the full review
  pipeline with findings weighted toward simpler designs, existing
  helpers, clear documentation, and risks to callers. Text after the command
  names the review target (for example, `/thatch/peer-review 1234` for a
  PR). The review walks the project's persistent memory for
  incidents, constraints, and footguns the author could not have known,
  and checks them against the change. Settled designs are not
  re-litigated, and "if someone changes this later it breaks" findings
  are never reported. After synthesis, the findings are presented to you
  one at a time for verdicts (`thatch-review-adjudicate`), and the kept
  ones are staged as a draft review you submit. See
  [code-review.md](code-review.md).
- `/thatch/self-review` — review your own completed work before
  submitting it: the full review pipeline weighted toward writing
  quality and design simplicity. Takes the same target argument as peer-review. Rounds
  iterate (fix or decline each finding, then re-review the updated
  state) until a round produces no meaningful findings (the loop stops
  only at ten rounds).
  See [code-review.md](code-review.md).
- `/thatch/bug-intake` — run a bug-intake session: triage incoming bug
  reports (from you, or from other agent sessions over cross-session
  chat), verify every claim against the source code, then route each
  confirmed bug to a filed issue in the project tracker or a coordinated
  fix, and close the loop with the reporter.
- `/thatch/coordinate` — run a mission coordinator: the text after the
  command is the mission brief (for example, "We're working on this
  project today - figure out the next steps and delegate them"). The
  coordinator surveys the project, breaks the brief into units, presents
  the breakdown, and asks you before dispatching delegate sessions
  (stored preferences and the project's own instruction files can change
  that default). The thatch-coordinate skill implements the whole
  lifecycle, so your own wrapper commands (slash commands you define that
  call it) can reuse it.
- `/thatch/install-cli` — link the `thatch` CLI onto your PATH from the
  plugin-maintained stable symlink (`<configHome>/thatch/bin/thatch`,
  where `<configHome>` is `$XDG_CONFIG_HOME` or `~/.config` when that
  variable is unset; the symlink is kept current on every plugin load).
  The agent checks for an existing `thatch`
  install first and never clobbers one (an npm -g install, nix, a dev
  checkout, a hand-made link), asks you where to put the link, refuses
  sudo and root-owned directories, links the stable copy into the
  directory you pick, and verifies it with `--version`. The CLI then
  tracks the plugin install: a plugin update refreshes both together on
  the next load.
- `/thatch/compact` and `/thatch/exit` — the wrap-up commands. They run a
  pre-flight checklist (flush extraction, finish promised memory writes,
  settle deferred thatch nudges, surface loose ends) before a compaction or
  an exit, gated by a greenlight
  (the zero-arg `thatch_compact` or `thatch_exit` tool call). The armed
  wrap-up survives plugin reloads and follows the session across a
  move to a different directory mid-checklist, so the checklist completes
  wherever the session ends up.
  Available on opencode and the Claude Code plugin regime; the greenlight
  mechanics are described in the
  [user guide overview](README.md).

## The TUI redo command: /s

opencode v2 also gets a thatch command in the TUI itself: `/s` undoes your
last message and resubmits it with a search-and-replace applied, in one
keystroke. No model turn is spent - it is instant and deterministic.

- `/s /colour/color/` reverts the last exchange (like `/undo`) and sends a
  new message with `colour` replaced by `color`.
- The pattern is a perl-style regular expression. The delimiter can be any
  punctuation character (`/s |a|b|`), `\1`-`\9` are capture groups, and the
  flags are `g` (all matches, not just the first), `i`, `m`, `s`, and `u`.
- The space after `/s` is required: the command and its substitution are
  separate words.
- Safety: every failure is a toast and nothing changes. If an undo is
  staged, if chat messages are queued, or if a chat wake (an incoming
  cross-session mail delivery) already landed in
  the range, `/s` refuses and points you at the built-in `/redo` or
  `/undo`. A pattern that matches nothing is not an error: nothing is
  done and nothing changes.
- `s/foo/bar` typed WITHOUT the slash goes to the agent as an ordinary
  message - only the `/s` form works.

## Host support

| Command | opencode | Claude Code | Cursor |
|---|---|---|---|
| `/thatch/defrag` | yes | yes | yes (as an MCP prompt) |
| `/thatch/extract` | yes | no | no |
| `/thatch/hygiene` | yes | yes | yes (as an MCP prompt) |
| `/thatch/reflect` | yes | yes | yes (as an MCP prompt) |
| `/thatch/whois` | yes | no | no |
| `/thatch/refine` | yes | yes | yes (as an MCP prompt) |
| `/thatch/peer-review` | yes | yes | yes (as an MCP prompt) |
| `/thatch/self-review` | yes | yes | yes (as an MCP prompt) |
| `/thatch/bug-intake` | yes | yes | yes (as an MCP prompt) |
| `/thatch/coordinate` | yes | yes | yes (as an MCP prompt) |
| `/thatch/install-cli` | yes | yes | yes (as an MCP prompt) |
| `/thatch/compact`, `/thatch/exit` | yes | yes (plugin regime) | no |

Why the gaps: `/thatch/extract` and `/thatch/whois` need the invoking
session's ID, which only the opencode plugin can supply. The wrap-up
commands need a plugin runtime to arm the greenlight and fire the host
action: opencode's adapter and the Claude Code plugin regime's mod both
provide one (Claude Code's exit reports it is safe to close the session
instead of closing it, which no mod API call can do). The hooks regime
(the `--hooks` install, which has no plugin) and Cursor have no plugin
runtime. Cursor has no file-based
commands; its prompts come from the MCP server (`prompts/list` and
`prompts/get`) - "as an MCP prompt" in the table means the command
surfaces through that prompt list, which you invoke the same way.

## Installation

- **opencode**: installed by the plugin on every load - no manual
  refresh; `opencode plugin update` (then a restart) upgrades the
  plugin.
- **Claude Code**: the hooks regime installs the action command files via
  `thatch setup --claude --hooks`, into the same scope as the skills
  (`.claude/commands/thatch/` project-local, or the Claude config dir for
  `--global`). Re-run `thatch setup --claude --hooks` to refresh after
  an upgrade. The plugin regime
  registers only the wrap-ups, as `/thatch_compact` and `/thatch_exit`
  (mod command names allow no slash inside the name); the on-demand actions are not
  commands there - load the corresponding skills directly instead. For
  coordination that is `thatch-coordinate`, which ships with the plugin
  install (it is
  shared; the older `thatch-coordination` skill is opencode-only).

Tool names inside the command text follow each host's spelling
(`thatch_memory_remember` on opencode, `mcp__thatch__memory_remember` on
Claude Code and Cursor).
