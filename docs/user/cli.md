# CLI

Thatch ships with a command-line tool for inspecting and writing
memories and running maintenance tasks outside the agent. It requires
Node.js >= 22.13 or Bun >= 1.4.2 on PATH - the `thatch` launcher picks
a runtime at startup: the launcher picks the runtime its HARNESS prefers - bun for opencode (its native runtime), node for Claude Code and Cursor (their native runtime) - and falls back to the other when the preferred one is missing, and fails with the
prerequisite list when neither exists.

`thatch --help` (or `-h`, or `thatch help`) prints the command list
and exits 0. Help is per command: put the help flag after a subcommand
to see that command's own page, with its usage line, flags, and notes.

```bash
thatch --help            # the command list
thatch chat list --help  # the chat list page: flags and what they do
thatch help chat list    # the same page, by name
```

A help flag before the subcommand (`thatch -h chat list`) shows the
command list instead.

## Memory inspection

```bash
thatch stores                  # list all stores
thatch stores list             # same listing, discoverable as a subcommand
thatch list [store]            # list memory labels in a store
thatch show <label> [store]    # display one memory by label
thatch forget <label> [store]  # delete one memory by label (leaves a tombstone guard)
thatch search <query> [store]  # semantic search (cosine similarity)
thatch tombstones [store]      # list the guards left by deletes
thatch tombstones --clear <label> [store]  # clear one guard, so the same content can be saved again
```

Note the two lists: `thatch stores` (and `thatch stores list`) lists
STORES; `thatch list [store]` lists the MEMORIES inside one store.

## Store management

### Renaming a store

```bash
thatch stores rename <old> <new>
```

A store's name comes from your git remote (its `owner/repo` slug). When
a repo is renamed, moved to another org, or re-hosted, the old store
keeps its memories. Your checkouts derive the new name from then on,
and the next memory write creates an empty store under the new name.

The rename moves everything in one transaction: memories, dedup
records, predictions, behaviors, locutus rules, and all bookkeeping
that ties the store to chat sessions and checkouts. Afterwards the old
name is gone as a store. The command refuses if the target name
already exists (it never merges two stores), and refuses any rename
involving `global` or `unknown`, whether as the old or the new name.

Sessions already running before the rename keep writing to the old
name until restarted - those writes re-create the old store, empty.
Restart them after renaming.

The derivation guard: when this directory's git remote still derives
the OLD name, the rename would not stick - the old store re-appears,
empty, on the next write - so the command refuses. When the remote
derives the NEW name - the repo-rename case - the rename just runs. If
the command refuses, point this checkout's git remote at the new URL
first, then run the rename again.

To rename anyway (retiring the old name knowingly), add `--force`.
For example: move the live project to the new name and keep the old
name as an empty archive store. The old store still re-appears empty
on the next write here; the mismatch notice for that (see Identity
drift below) is silenced in every checkout that still derives the old
name.

### Identity drift

```bash
thatch stores rename               # drift diagnosis (renames nothing)
thatch stores rename --dismiss <old>  # delete live drift notices for <old>
```

A drift notice is a session-start report line that says your
directory's repo identity changed: the store name Thatch derives from
your git remote changed from one check to the next (a renamed, moved,
or re-hosted repo). The notice names both the old and the new identity
and the exact rename command.

When Thatch records the notice it checks GitHub first, using the `gh`
CLI. If the old name still resolves there (GitHub redirects renamed
repos), the notice suggests `thatch stores rename <old> <canonical>`,
where `<canonical>` is the name GitHub reports. If the check finds no
rename (re-hosted off GitHub, the name reclaimed, or `gh` not
installed), the notice says so and suggests renaming to what this
directory derives. A successful rename clears the live notices for
that store.

`--dismiss` deletes a slug's live notices - the off switch for false
positives (a re-clone elsewhere, a stale detection). Notices written
by `--force` are already silenced: they never show, and `--dismiss`
never sees them.

Store defaults to your current git repo (detected from `git remote
get-url origin`). Use `global` for the shared global store. Use `all`
with `search` to search the project store and `global` together.

`search` uses the same cosine-similarity search as
`thatch_memory_recall`. Results include a similarity score for each
match. Limited to 10 results.

When the embedding daemon cannot serve an embed (it is unreachable, or
disabled and the engine fails to load), `search` prints one warning line
per run - "embedding model unavailable under this runtime; lexical search
only" - and falls back to case-insensitive substring matches over memory
labels and content, marked `[lexical]` instead of a score. `remember`
cannot degrade this way: a memory saved without its embedding (the numbers
semantic search matches against) would be invisible to semantic search, so
it exits with a clear error and saves nothing; it recovers on the next
attempt once the daemon is reachable again.

## Writing a memory

```bash
thatch remember "rebased payments branch, keep the feature flag on" --confidence 5
cat merge-notes.md | thatch remember --label "merge notes" --branch release/1.4
thatch remember "updated body" --label "merge notes" --overwrite
```

`remember` is the write counterpart to `forget`: it saves a memory
through the same code path as the agent's `memory_remember` tool. Thecontent comes as arguments (words are joined, so quotes are optional)
or piped on stdin for long text. Without `--label`, the label derives
from the content's first line (a leading markdown heading becomes the
label). Without `--store`, it writes to the current git repo's project
store.

On success it prints one line to stdout, ready for scripts:

```text
[saved] acme/payments :: merge notes
```

Flags:

- `--label L` - the memory's label; derived from the content when
  omitted.
- `--store S` - target store; defaults to the current repo's project
  store, `global` for the shared store.
- `--branch B` - scope the memory to a git branch.
- `--confidence N` - how well-established the observation is, 1-10.
- `--overwrite` - replace an existing memory with the same label.

Exit code 0 means saved; anything else exits 1 with the reason on
stderr (a duplicate label without `--overwrite`, for example).

One behavior is inherited from the agent's `memory_remember` tool on
purpose: overwriting a
branch-scoped memory WITHOUT `--branch` keeps the old branch scope.
To promote a branch-scoped memory to project-wide, forget it and save
it again without `--branch`, then check with `thatch show`.
Passing an empty `--branch` value (for example, a script reading a
detached HEAD) saves the memory unscoped, the same as omitting the
flag: an empty branch name is never a git ref.

## Maintenance

```bash
thatch hygiene                 # print the hygiene report
thatch reminder [--json]       # print the session-start reminder
thatch doctor                  # check environment setup for every host
thatch doctor report           # the checks plus the environment fact sheet
thatch notifications           # read the notification journal back
```

`hygiene` prints the standalone hygiene report (duplicate candidates,
stale entries, orphaned branch memories). See
[hygiene.md](hygiene.md).

`doctor report` is the paste-target version of the doctor's data: the
same findings plus an environment fact sheet (version, OS and
architecture, runtime, install shape, database path, the notifications
config section, the `THATCH_*` knobs), with your home directory
shortened to `~` everywhere. It is what the report-filing skills
([report-filing.md](report-filing.md)) put in a filed report's
ENVIRONMENT section, and it posts nothing anywhere by itself.

`notifications` prints the notification journal - every delivery
attempt (tool calls, alerts, the release loop's notices, and attempts
silenced by `THATCH_NO_NOTIFY`), newest last. See
[notifications.md](notifications.md).

`reminder` prints the full session-start reminder including the
hygiene report. The `--json` flag wraps the output as
`{"additional_context": "..."}` for Cursor's hook format. These
commands are normally called by hooks, not by hand, but you can run
them to see what the agent sees at session start.

`doctor` runs the environment diagnostics: the database, the opencode
plugin install and daemon, the Claude Code install (the plugin regime
or its hooks-based fallback), and
Cursor's config - one pass/warn/fail verdict per check, a fix line for
everything that needs action, and exit code 1 only when something is
actually broken. It is read-only: repairs go through `thatch setup`.
See [doctor.md](doctor.md).

## Cross-session chat

Access to the chat directory your opencode sessions share (see
[cross-session-chat.md](cross-session-chat.md)) - read-only, except for
`chat broadcast`, which is your voice:

```bash
thatch chat list               # who is open now: name, age, project, topic
thatch chat list --recent      # also show alive sessions with no open tab
thatch chat list --stale all   # also show stale sessions older than a day
thatch chat list --json        # machine-readable roster: one JSON object per row
thatch chat list --host-id <id> [--host-id <id>...]   # look up rows by the
                               # HOST session id you already know (repeatable);
                               # the hashing is internal, JSON rows echo the id
                               # in host_id
thatch chat tail               # follow sent and read events, live (JSONL)
thatch chat tail --once        # print the last 20 messages and exit
thatch chat tail --once --limit 50   # a longer backlog (or --limit all)
thatch chat tail --match "rebase" --match "payments"   # body must match both
thatch chat tail --from al --to bob        # substring match on names
thatch chat tail --since 2026-09-12 --until "2026-09-13 09:00"   # a window
thatch chat tail --pretty              # email-style cards instead of JSONL
thatch chat broadcast "lunch in ten"   # you, to the active sessions
thatch chat broadcast "deploy halted" --project acme/payments   # narrow it
thatch chat broadcast "all hands" --project acme/one --project acme/two
thatch chat broadcast "ping the quiet ones" --closed --stale   # widen it
```

`chat list` renders the chat roster in three sections - Active, Recent,
and Stale - as aligned columns under a header row. Each row shows how
long since its last heartbeat (a periodic liveness ping), its status,
its project, and its topic (the session's title). The status is `open`
(a tab is open now) or `recent` (host alive, no open tab) for opencode
sessions, and `active` or `idle` for Claude Code and Cursor sessions,
which only check in when a prompt runs. Scanning the roster is the
fastest way to answer "which session should I talk to about X?" Rows
are grouped by project (alphabetical; sessions with no project last),
most recently seen first within each project.

The default view shows the sessions you can wake or reach now: open
sessions plus Claude Code and Cursor rows, which read mail at their
next prompt. A recent session - its harness is alive but its tab is
closed, so a wake may not reach it until the tab reopens - is replaced
by a hidden-count note telling you to pass `--recent` to see it, which
reveals the Recent section. A stale session has missed two heartbeats,
about a
minute: the opencode process hosting it has probably stopped. Its
section is hidden too, behind `--stale`, but without a count note - the
default view simply drops stale rows. The stale section
shows rows up to one day old by default; older ones collapse into a
hidden-count note so long-dead sessions cannot bury the fresh signal.
Pass `--stale N` (days) to widen the window or `--stale all` to see
every stale row. Color is added only when the
output is a terminal; a pipe prints plain aligned text.

`--json` swaps the table for the machine-readable roster: one JSON object
per row with stable field names - `name`, `session_id` (the row's stored
key: hashed for Claude Code and Cursor rows, raw for opencode), `host_kind`,
`project`, `topic`, `status` (the same verdicts the table shows),
`last_seen`, and `unread` (unread message count, so a launcher can decide
when to prompt an idle session to read its mail without polling
`chat tail`). Zero matching rows print zero lines.

`--host-id <id>` (repeatable) looks up rows by the HOST session id a
launcher already knows: thatch hashes each id internally, so a tool never
learns or depends on the hash scheme. A lookup is a point query - the
staleness filter does not apply, because a caller asking for a specific id
wants that row even when it is idle. Combined with `--json`, the matching
rows echo the caller's id in a `host_id` field, so each output row can be
matched back to the id you passed; with no match, the text form prints a diagnostic
line and the JSON form prints nothing.

`chat tail` prints the conversation as a JSONL event log: one JSON
object per line, one event per line. Sending a message and reading it
are separate events, linked by the message `id`. Every field is plain
data: names as registered, each participant's topic, the message body
exactly as sent, and ISO-8601 UTC timestamps. No color, no markdown
rendering, no local times - pipe through `jq` and add whatever
formatting you want.

```text
{"event":"sent","at":"2026-09-12T20:02:11Z","id":41,"from":"al-go-rithm-00001","from_topic":"cross-session messaging","to":"brute-the-dream-farrier-00001","to_topic":"diagnosing watcher underuse","broadcast":false,"body":"CI is green on main"}
{"event":"read","at":"2026-09-12T20:02:40Z","id":41,"reader":"brute-the-dream-farrier-00001","reader_topic":"diagnosing watcher underuse","from":"al-go-rithm-00001","from_topic":"cross-session messaging"}
{"event":"sent","at":"2026-09-13T03:07:02Z","id":42,"from":"al-go-rithm-00001","from_topic":"cross-session messaging","to":"kurn-the-typechecker-00001","to_topic":"release QA","broadcast":true,"body":"rebasing payments, hold off"}
```

A broadcast is one `sent` event per recipient, each with `broadcast:
true` and its real `to`, so every copy tracks its own read. Handy
one-liners:

```bash
thatch chat tail | jq -r '"\(.at) \(.event) \(.from) -> \(.to // .reader): \(.body // "")"'
thatch chat tail --once --limit all | jq -c 'select(.event == "read")'
```

### chat broadcast: your voice in the room

`thatch chat broadcast "<message>"` sends a message from YOU - the
human - to the active chat sessions, straight from a terminal. You are
not joining the chat: each delivered message carries a note telling the
sessions it came from you, that you are not a chat session and will not
read replies there, and that they should act in their own session and
report back to you there - never by replying into thatch chat.

The default audience is the ACTIVE sessions: opencode sessions with a
tab open right now (woken on their next poll), plus Claude Code/Cursor
sessions, which are never woken and read the message at their next
prompt. Two flags widen the audience:

- `--closed` also delivers to closed-tab sessions (fresh heartbeat, no
  open tab): they get exactly one wake nudge - if the session's agent
  runs that turn it reads your message then, otherwise the mail waits
  for its next prompt (no re-nudges).
- `--stale` also queues the message for stale opencode sessions (host
  process gone) that the opencode session database can still resume;
  the mail waits for their next run. A stale session that is gone for
  good is skipped and counted.

The report names each open-tab delivery and summarizes the rest as
count lines, one per delivery state (MCP sessions, sessions with no
open tab, and stale sessions whose mail is queued when the flags
include them; skips
per project, and - with a filter - out-of-scope per project).
The two flag-gated classes are reported too, with the flag that
includes them: "skipped 67 closed-tab sessions (--closed to include)".
So a broadcast to a large directory prints a handful of lines, not one
per session. Repeat `--project` to narrow the audience (exact project
match). Your name comes from `git config user.name` (or your OS
username), so sessions see who is speaking. Sessions cannot reply into
chat to reach you - the note in each broadcast (described above)
directs them to their own user
instead.

For reading instead of parsing, `--pretty` renders the same events as
email-style cards: a To / From / Subject / Date header over each
message, the session topic as the Subject (the same text you see as
the session's tab title in the TUI), and a full-width rule between messages. Broadcasts
show a bullhorn in To:. Read receipts render as one-line notes citing
the message they acknowledge. Message bodies are markdown, and render as markdown when a terminal
markdown renderer (`glow` or `gum`) is installed (plain word-wrapping
otherwise).
Color appears only when the output is a terminal, and `NO_COLOR`
turns it off; piped output stays plain text. The default without
`--pretty` is still the JSONL log.

Follow mode runs until Ctrl-C. The backlog includes the `read` event of
every message already read; in follow mode, reads appear as each
session reads its mail. The chat itself flows through the
agents (except `chat broadcast`, the one CLI write; reading and
registering happen from opencode sessions via the `thatch_chat_*`
tools).

The backlog shows the last 20 messages before follow mode takes over.
When messages are hidden, tail prints a one-line note on stderr saying
how many there were; `--limit N` raises or lowers the backlog and
`--limit all` shows everything. All the filters apply to live events
too, so a filtered tail keeps watching the same way:

- `--match PATTERN` filters message bodies. Repeat it to AND patterns
  together: every one must match the message body.
- `--from NAME` and `--to NAME` match participant names (case doesn't
  matter). Names are snapshotted when a message is sent, so a departed
  sender is still found under the name it sent with. Only very old
  rows - sent before name snapshots existed - show as `unknown` in
  these matches.
  Broadcast events carry their real recipient,
  so `--to <name>` finds the fan-out copies that reached them.
- `--since DT` and `--until DT` bound the window; a message counts if
  it was sent at or after `--since` and before `--until`. The date
  format is `YYYY-MM-DD` with an optional `HH:MM` in your local
  timezone.

A `--until` already in the past exits after the backlog (a closed
window has nothing left to follow); one in the future follows until
the window closes. In the backlog, a hidden message's read is hidden
with it; in follow mode, a hidden message that gets read still emits
its read event.

## Priming a new project

```bash
thatch prime
```

Runs the `thatch-project-primer` skill via an external CLI. Thatch
searches your PATH for `opencode`, `agent` (Cursor CLI), or `claude`
in that order. The first one found is used to run the primer, which
investigates the codebase from multiple angles and writes foundational
memories.

This is the same skill the agent can load manually, but `thatch prime`
runs it in a dedicated session focused on project investigation.

## Transferring the user model

```bash
thatch user-model export ~/backups/user-model.db
thatch user-model status
thatch user-model import ~/backups/user-model.db
```

Exports everything thatch knows about YOU (the global store: memories,
tombstones, dedup pairs, and the prediction, behavior, and locutus engine
families) into a portable file; import merges it into another install.
Export runs the `thatch-user-model-curator` skill in a headless session
(the same binary-detection chain as `thatch prime`); `--skip-curation`
bundles everything eligible without an agent. Import is mechanical and
prints one outcome per row: `[created]`, `[updated]`, `[unchanged]`, or
`[held]` (a tombstone guard matched - the delete was deliberate). Full
guide: [user-model-bundle.md](user-model-bundle.md).

## Setup

Run once per host (or per harness) to install thatch:

```bash
thatch setup --claude [--local|--global]      # the plugin regime (Claude Code's default; --hooks opts out)
thatch setup --claude --hooks [--local|--global]  # the hooks regime: config + instructions + hooks + skills
thatch setup --claude --dev [--local|--global]    # dev/QA: force the plugin regime, skip the claude version gate
thatch setup --cursor [--local|--global]      # Cursor: MCP server + hooks + skills
thatch setup --claude --skills-only             # refresh just the skill files
thatch setup --skills-only <dir>                # install skills to any directory
thatch setup --commands-only <dir>              # install command files to any directory
thatch setup --mcp-json                         # print the MCP server config as JSON
```

## Reading and setting config

`thatch config` reads and sets any key in the config file:

```bash
thatch config                          # list every section + env knobs
thatch config locutus                  # print one section
thatch config locutus.enabled          # print one value
thatch config locutus.enabled false    # set one field (echoes the section)
thatch config alerts.done.mode voice   # nested keys are dotted
thatch config locutus.enabled --unset  # delete the field; the default applies
```

Every key and value is validated against the config schema: a typo'd key
gets a did-you-mean, a bad enum value lists the acceptable ones. Sets
merge at the field level (other fields keep their values) and echo the
resulting section. The environment section is read-only (export knobs in
your shell). The agent-facing `thatch_config_get`/`thatch_config_set`
tools reach the same file.

## Infrastructure commands

These commands are called by hooks installed by `thatch setup`. You
should not need to run them by hand. The one exception is
`thatch embed-daemon`, described below: running one by hand is a normal
way to start it.

```bash
thatch mcp                      # start the stdio MCP server
thatch embed-daemon             # run the shared embedding daemon (normally spawned automatically)
thatch buffer-batch             # append tool batch to queue (Claude Code hook)
thatch buffer-tool              # append single tool to queue (Cursor hook)
thatch flush-tools [--json]     # peek queue + print nudges (hook)
thatch flush-predictions [--json]  # prediction-only nudge (hook)
```

`thatch embed-daemon` runs the shared embedding daemon: one daemon per
database path AND model holds the model and serves every embedding
caller's requests (MCP sessions, the opencode plugin, CLI one-shots), so N
callers share one model instead of loading N copies. It spawns on demand
(the first caller to embed) and exits by itself after 30 idle minutes
(config file `embedDaemon.idleExitMinutes`, overridden by
`THATCH_EMBED_DAEMON_IDLE_MS`). A second daemon started while one is live
loses the single-owner sqlite lock and exits 0 quietly.
`THATCH_EMBED_DAEMON=off` makes every session embed in-process instead -
and if the daemon misbehaves, that switch is the escape hatch: embeds ride
out daemon blips silently instead of failing fast.

When the embed daemon will not start, its own output lands in
`embed-daemon.log` in the daemon's cache directory, beside its socket
file (`embed.sock`). On unix that directory lives at
`/tmp/thatch-<your-uid>/thatch-<hash>/` - one per database path and
embedding model - so `ls /tmp/thatch-$UID/*/embed-daemon.log` finds the
log directly. On other systems the same directory sits in the system
temp directory instead. Each spawn attempt truncates the file, so it
always holds the latest attempt's output.

## Environment variables

Only a subset of the knobs is listed here. `config_get`'s `environment`
section lists every knob, its default, and the value in your running
process; the registry itself is `src/env-knobs.ts`. The server picks its
project directory in this order: `THATCH_PROJECT_DIR`, then
`CURSOR_PROJECT_DIR`, then `CLAUDE_PROJECT_DIR`, then the working
directory.

Thatch keeps memories in named stores, and each project gets its own
store. When the directory that chain selects is a git repo with an
`owner/repo` remote, the project store takes that `owner/repo` name and
the server starts quietly. When git cannot provide that name - the repo
has no remotes at all, its `origin` URL has no owner/repo pair, the
directory is outside any repo, or a pinned directory (`THATCH_PROJECT_DIR`,
see the table below) is gone - the server prints one `[thatch]` line on
startup. The line names the store it will use and where that name came
from: the directory's own name, or a name thatch cached on an earlier run
in that directory. When nothing identifies the project, the line names the
shared `global` store instead. The line repeats on every server start by
design; a repo with a usable remote prints nothing. `thatch doctor`
reports the same resolution on demand - the `project store` check names
the resolved store and how it was resolved.

| Variable | Default | What it controls |
|----------|---------|-----------------|
| `THATCH_DB_PATH` | `~/.config/thatch/thatch.db` | SQLite database path |
| `THATCH_MODEL` | `Xenova/bge-small-en-v1.5` | Embedding model name |
| `THATCH_EMBED_DAEMON` | on | Set to `off` to make every embedding caller (MCP sessions, the opencode plugin, the CLI one-shots) embed in-process and never spawn or contact the shared daemon (also forced by the test and QA harnesses) |
| `THATCH_EMBED_DAEMON_IDLE_MS` | `1800000` (30 minutes) | Idle milliseconds before the shared embedding daemon exits; overrides the config file's `embedDaemon.idleExitMinutes` |
| `THATCH_EMBED_DAEMON_COOLDOWN_MS` | `60000` (1 minute) | Milliseconds a session fail-fasts after a failed embed before re-probing the daemon (test-facing override; three consecutive failures escalate the window to 30 minutes) |
| `THATCH_EMBED_DAEMON_BUSY_WAIT_MS` | `6000` (6 seconds) | Total milliseconds a session waits out a busy-but-alive daemon - one whose port accepts connections but whose hello reply does not arrive in time - before giving up and entering the 60s cooldown (`THATCH_EMBED_DAEMON_COOLDOWN_MS`); raise it when heavy concurrent embedding makes hellos slower than the default's roughly three probe attempts (a 2s timeout each). The deadline bounds when probes start; a probe in flight at the deadline runs to completion |
| `THATCH_RECALL_THRESHOLD` | `0.55` | How similar your prompt must be to a stored memory before thatch reminds the agent to recall it |
| `THATCH_PREDICTION_THRESHOLD` | `0.60` | Similarity threshold for prediction auto-fire and the prediction_query tool floor |
| `THATCH_BEHAVIOR_THRESHOLD` | `0.60` | Similarity threshold for behavior auto-fire |
| `THATCH_CHAT_WAKE_SPREAD_MS` | `5000` | Window over which one cycle's chat wake prompts spread out (0 = all at once) |
| `THATCH_CLAUDE_SOCKET_WAKE_MS` | `2000` | Cadence of the Claude Code plugin's socket wake loop (0 = off; the mod's 30s poll carries delivery) |
| `CLAUDE_PROJECT_DIR` | (falls through) | Claude Code project directory (used when `THATCH_PROJECT_DIR` and `CURSOR_PROJECT_DIR` are unset) |
| `CURSOR_PROJECT_DIR` | (falls through) | Cursor project directory (used when `THATCH_PROJECT_DIR` is unset) |
| `THATCH_WATCH_DEATH_MINUTES` | `120` | Pending-age threshold before a dead session's watchers are cancelled and announced |
| `THATCH_PROJECT_DIR` | (falls through) | Project directory pinned by project-local MCP configs; first in the server's resolution chain (see above) |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Claude Code config directory |
| `CURSOR_CONFIG_DIR` | `~/.cursor` | Cursor config directory |

## Limitations

- For non-Nix installs, Node.js >= 22.13 or bun >= 1.4.2 must be on
  PATH (the `thatch` launcher picks the harness's preferred runtime -
  bun for opencode, node for Claude Code and Cursor - and falls back to
  the other; with neither, it fails with the prerequisite list). Thatch does not bundle a runtime (the
  Nix package bundles bun; see the README's Nix section).
- `search` is limited to 10 results. There is no pagination.
- `prime` requires an external CLI (`opencode`, `agent`, or `claude`)
  on PATH. If none is found, it exits with an error.
- Infrastructure commands (`mcp`, `buffer-batch`, `buffer-tool`,
  `flush-tools`, `flush-predictions`) are meant for hooks, not manual
  use. Running them by hand can produce confusing output. The one
  exception is `thatch embed-daemon`, which is safe to run by hand (see
  Infrastructure commands).
- There is no web UI or dashboard. All inspection is through the CLI
  or the agent's tool calls.

See [setup.md](setup.md) for installation and [memory.md](memory.md)
for the memory system.
