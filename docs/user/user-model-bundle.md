# The user-model bundle

Thatch can export everything it knows about YOU into a single portable
file, and import that file into another install. The typical use: you set
up a new machine, install thatch, and import - the new install starts with
your preference memories, what the agents have learned about how you make
decisions, the rules you gave the agents for how to work, and how you like
prose written, all already in place.

## What travels

Thatch keeps knowledge in named stores. The `global` store is the user
store by convention - it holds what is about you, not about a specific
codebase. The bundle carries the global store's contents only:

- **Memories** saved to the `global` store - your preferences, your
  history with the tool, facts about how you work.
- **Tombstones** - the guards left behind when you deliberately forget a
  memory. The tombstone travels, so a memory you deleted on purpose stays
  deleted after an import on the new machine.
- **Dedup pairs** - the record of which memories a previous cleanup pass
  already compared, so the new machine's cleanup does not re-propose
  those pairs for review.
- **Predictions** - the learned model of how you make decisions (what you
  tend to approve, reject, or defer), for the global store.
- **Behaviors** - the working rules you codified for the agents (how to
  react in specific recurring situations), for the global store.
- **Locutus rules** - how you like prose written, learned from your
  corrections. They always live in the global store, so
  `--skip-curation` takes all of them; with curation on, the agent
  decides each one. If the locutus feature is disabled in your config,
  the curation agent cannot see them - they travel wholesale so your
  drafting voice is never lost.

Project stores stay local. Their memories and their prediction and
behavior rows are tied to repos the other machine has never seen.
Branch-scoped memories (notes about a feature in progress, or a PR's
status) are excluded by default - they describe temporary state that will
be stale or meaningless on another machine. Pass `--include-branch` to
include them anyway.

"Global" is a convention, not a guarantee: an agent CAN save a
project-flavored prediction into the global store, and nothing structural
prevents it. `thatch user-model status` shows row counts per category
(memories, predictions, behaviors, locutus rules) - an unexpectedly large
count is your cue to look closer before you export; the counts cannot
tell you which rows are project-flavored.

## Exporting

```bash
thatch user-model export ~/backups/user-model.db
```

This spawns a headless agent session (via `opencode`, `agent`, or
`claude` - the first one of those found on your PATH; if none is
installed, export fails and tells you, so use `--skip-curation` or
install one) that loads the `thatch-user-model-curator` skill, reviews
every row, and decides what travels. The agent writes an include-list of
rows; the bundle is built from that list verbatim - content is never
rewritten. Rows can change between the agent's review and the build, so
include-list entries that no longer resolve are skipped and counted in
the output.

Flags:

- `--skip-curation` - bundle everything eligible without an agent.
- `--include-branch` - include branch-scoped entries.

The output prints row counts per category and, if the include-list named
a row that no longer exists in the live store, a count of those skipped
rows. A manifest that selected nothing prints a warning - if that is not
what you intended, the manifest is saved beside the bundle for
inspection.

## Importing

```bash
thatch user-model import ~/backups/user-model.db
thatch user-model import ~/backups/user-model.db --dry-run
```

Import is mechanical - no agent. Per row it prints one outcome:

- `[created]` - new here.
- `[updated]` - existed here, and the bundle's copy was newer, so the
  bundle's text fields won.
- `[unchanged]` - existed here and was already current, or the local copy
  was newer - the local text fields stayed.
- `[held]` - a tombstone guard matches the content: someone deleted it on
  purpose - either this machine or the machine the bundle came from - so
  the import refuses to resurrect it. The message names the guard, and
  `thatch tombstones --clear <label> global` removes it if the delete was
  a mistake.

The newer side is decided per row by each machine's own timestamp for
that row (the time of its last write). Clock skew between machines can
pick the wrong side for text, but the merge never erases data: evidence
counters (confirms, disconfirms, recall counts) always take the higher
number from either side, and rows that exist only locally are untouched.
Import never deletes anything.

Rows saved under a different embedding model are re-embedded from their
stored text, so they stay searchable after import. A bundle whose schema
version this binary does not read is refused outright with the remedy in
the error message - nothing lands partially.

## Inspecting

```bash
thatch user-model status ~/backups/user-model.db
thatch user-model status
```

With a file: the bundle's schema version, embedding model identity, source
machine, and row counts per category. With no file: the same report for
your LOCAL global store - what an export from this machine would take
today.

## Never share one live database file

The bundle is a snapshot, copied like any file. A LIVE thatch database is
different: never point two machines (or a sync service) at one live
`thatch.db`. SQLite over network file sync (Drive, Dropbox, NFS) is a
well-known way to corrupt a database - conflicting writes and torn copies
lose data. Transport bundles; never share the live store.

The same rule guards the export command itself: it refuses an output path
that resolves to your live `thatch.db`, because export overwrites the
file you name.

## Skills

Export uses the `thatch-user-model-curator` skill (see
[skills.md](skills.md)) whenever you do not pass `--skip-curation`.
