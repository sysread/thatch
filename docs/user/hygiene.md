# Hygiene

Thatch checks your memory store for maintenance issues at the start of
every session. The agent sees the report and tends the store right
after responding to your request; if the work ahead looks long, it
hands the job to a sub-agent right away (in the background where the
host supports it) so the tending does not wait on your session. Thatch
never deletes memories on its own.

## How it works

At session start, thatch runs the checks below against the current project
store and the global store. Both stores are scanned because every
session searches both for reminders, so both stores' maintenance debt
is reported; the orphaned-branch check applies to the project
store only, since the global store has no branches. Only non-zero signals
are reported. A healthy store stays silent.

### Duplicate candidates

Memories whose content is very similar (cosine similarity >= 0.83).
These are the same pairs that `thatch_find_duplicates` surfaces. The
hygiene report shows the count, not the full list. To see the actual
pairs, the agent calls `thatch_find_duplicates`.

See [deduplication.md](deduplication.md) for the full dedup workflow.

### Identity drift

When your directory's derived repo identity changed since the last
resolution (a renamed, moved, or re-hosted repo), the report shows one
line naming the old and new identity and the exact rename command.
When the old repo still exists on GitHub, thatch verifies the rename
upstream before rendering the line. The line is signal only - nothing
renames a store on its own. See
[cli.md](cli.md#store-management) for the rename command and
`--dismiss`, the false-positive off switch.

### Stale entries

Memories that have not been updated or recalled in 60+ days. The
recall tools and the CLI `thatch search` command record the time of
last recall, and the check reads that record. Archived memories
are excluded.

If a memory is stale but still accurate, the agent can recall it
(which resets the timer). If it is stale and wrong, the agent can
update it with `overwrite: true` or delete it with
`thatch_memory_forget`.

### Orphaned branch memories

Memories scoped to a git branch that no longer exists. The check
cross-references the `branch` column against the repo's branches, both
local and remote-tracking: a branch that still exists on the remote
(for example, one pushed for an open pull request) is not orphaned, so
its memories are not flagged. This
check is skipped when the working directory is not a git repo, so it
never produces false positives outside a repo. Archived memories are
excluded: a branch whose memories are all archived does not appear,
because a consolidated branch leaves only archived records behind.

To fix orphaned memories, the agent can consolidate them into
project-wide memories (re-save without the `branch` param) or archive
them.

## CLI

```bash
thatch hygiene    # print the hygiene report standalone
```

The session-start reminder (`thatch reminder`, called automatically by
hooks) also includes the hygiene report when any signal is non-zero.

## What you see

You do not see the hygiene report directly. The agent sees it in the
session-start reminder and tends the store without being asked: right after
your request, or through a sub-agent if your work runs longer. It never
parks the job in its task list or reports it as remaining work. It forgets a
memory only when the memory is clearly obsolete; when unsure, it keeps it.

On opencode, the reminder is a synthetic prompt injected at session
start. On Claude Code and Cursor, it is printed by the SessionStart
hook and fed into the session as context.

## Limitations

- The plugin never deletes memories. It surfaces problems; the agent
  decides what to do.
- Stale entries use a 60-day window (hardcoded `STALE_DAYS = 60`).
  There is no configuration for this.
- The duplicate threshold (0.83) is higher than the recall nudge
  threshold (0.55) because "duplicate" is a stronger claim than
  "relates to."
- Orphaned branch check is skipped outside a git repo (and for the
  global store, which has no branch scoping).

See [memory.md](memory.md) for the memory system and
[deduplication.md](deduplication.md) for the dedup workflow.
