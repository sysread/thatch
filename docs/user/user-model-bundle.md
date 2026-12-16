# The user-model bundle

Thatch can export everything it knows about YOU into a single portable
file, and import that file into another install. The typical use: you set
up a new machine, install thatch, and import - the new install starts with
your personality notes, your decision patterns, the agent's discipline
rules, and your drafting voice already in place.

## What travels

The bundle carries the **global store only**:

- **Memories** saved to the `global` store (the user store by convention).
- **Tombstones** - the guards that deliberate deletes leave behind. Deletes
  travel, so a memory you deliberately forgot stays deleted after an
  import.
- **Dedup pairs** for the global store.
- **Predictions** (the user decision model) in the global store.
- **Behaviors** (the agent's self-discipline rules) in the global store.
- **Locutus rules** (your drafting voice) - always, because they belong to
  the person, not the repo.

Project stores stay local: their memories and engine rows are entangled
with repos the other machine has never seen. Branch-scoped memories
(feature design, PR status) are excluded by default - they fail the
durability test by definition. Pass `--include-branch` to override.

One honesty note: "global" is a convention, not a guarantee. An agent CAN
save a project-flavored prediction into the global store. `thatch
user-model status` shows per-family counts so a polluted global store is
visible before you export.

## Exporting

```bash
thatch user-model export ~/backups/user-model.db
```

This spawns a headless agent (via `opencode`, `agent`, or `claude` - the
first on your PATH) that loads the `thatch-user-model-curator` skill,
reviews every row, and decides what travels. The bundle is built from the
agent's manifest verbatim - content is never rewritten.

Flags:

- `--skip-curation` - bundle everything eligible without an agent.
- `--include-branch` - include branch-scoped entries.

The output prints per-family counts and how many manifest rows named
nothing live (skipped, counted).

## Importing

```bash
thatch user-model import ~/backups/user-model.db
thatch user-model import ~/backups/user-model.db --dry-run
```

Import is mechanical - no agent. Per row it prints one outcome:

- `[created]` - new here.
- `[updated]` - existed here, and the bundle's copy was newer.
- `[unchanged]` - existed here and was already current.
- `[held]` - a tombstone guard on this machine matches the content. The
  row is NOT imported and NOT deleted silently; the message names the
  guard, and `thatch tombstones --clear <label> global` removes it if the
  delete was a mistake.

Merge rules, in plain terms: text fields take whichever side was edited
more recently; evidence counters (confirms, disconfirms) take the higher
number, so a merge never erases signal; rows that exist only locally are
untouched; and import never deletes anything.

Rows saved under a different embedding model are re-embedded from their
stored text, so they stay searchable after import.

## Inspecting

```bash
thatch user-model status ~/backups/user-model.db
thatch user-model status
```

With a file: the bundle's schema version, embedding model identity, source
machine, and row counts per family. With no file: the same report for your
LOCAL global store - what an export from this machine would take today.

## Never share one live database file

The bundle is a snapshot, copied like any file. A LIVE thatch database is
different: never point two machines (or a sync service) at one live
`thatch.db`. SQLite over network file sync (Drive, Dropbox, NFS) is a
documented corruption class - conflicting writes and torn copies lose data.
Transport bundles; never share the live store.

## Skills

Export uses the `thatch-user-model-curator` skill (see
[skills.md](skills.md)) when it runs with curation.
