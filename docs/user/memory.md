# Persistent Memory

Thatch gives your AI coding agent the ability to remember information across
sessions. Memories are stored in a local SQLite database using local
embeddings (no network calls, no API keys).

## How it works

Each memory has a label, content, and an embedding vector. When you ask the
agent to save something, it embeds the text and stores it. When a future
session's prompt semantically matches a stored memory, thatch injects a
nudge telling the agent to recall it.

You never see the nudge. The agent sees it and decides whether to act
on it. The memory surfaces as context the agent reads, not as text
printed to your terminal.

## Stores

Memories are organized into stores:

- **global**: user preferences, personality, system environment. Shared
  across all projects.
- **Per-project**: detected from your git remote. Each repo gets its
  own store.
- **Branch-scoped**: memories can be scoped to a git branch for
  feature-specific context (design decisions, WIP notes, PR status).

The agent defaults to searching both the project store and the global
store when recalling.

When a repo is renamed or moved, the old store's name stops matching
what your checkouts derive. Thatch records the mismatch and shows a
notice in the session-start hygiene report; `thatch stores rename <old>
<new>` migrates the store's contents to the new name in one
transaction. See [cli.md](cli.md#store-management) for the rename
command, its `--force` and `--dismiss` flags, and the
running-session caveat.

## Tools

| Tool | What it does |
|------|-------------|
| `thatch_memory_remember` | Save a memory with a label and content. The label may be omitted - it is derived from the content's first heading or line. Content is required in practice: a call without it saves nothing and returns guidance naming the missing `content` parameter. Optional: branch (an empty string, as when a script reads a detached HEAD, saves unscoped - the same as omitting it), confidence (1-10), archived flag, overwrite. |
| `thatch_memory_recall` | Semantic search across stores. Returns matching memories with similarity scores. When the embedding model cannot load, it falls back to lexical matching with no scores (see "When the embedding daemon is unreachable" below). |
| `thatch_memory_list` | List all memories in a store (metadata only, no content). |
| `thatch_memory_show` | Show full content of a single memory by its exact, full label. A call without the label returns guidance pointing at `thatch_memory_list`/`thatch_memory_recall` for finding labels; a typo'd label gets a `Did you mean "..."?` suggestion when one is close. |
| `thatch_memory_forget` | Delete a memory by its exact, full label. A call without the label returns guidance pointing at `thatch_memory_list`/`thatch_memory_recall` for finding labels; a typo'd label gets a `Did you mean "..."?` suggestion when one is close. Deleting also leaves a guard: creating a memory with the same content is held (see Deleted memories are guarded below). |
| `thatch_store_list` | List all active stores. |
| `thatch_find_duplicates` | Surface pairs of memories with suspiciously similar content. |
| `thatch_dedup_mark_checked` | Record a verdict for a reviewed pair so it stops being re-reported. |

## When the embedding daemon is unreachable

Thatch runs on two kinds of hosts: the opencode plugin (inside
opencode) and the MCP server (inside Claude Code and Cursor). On both,
every embedding goes through the shared embedding daemon (one per
database and model). When embeddings are unavailable - the daemon died,
or `THATCH_EMBED_DAEMON=off` is set and the engine fails to load - the
tools degrade instead of crashing, and the agent sees a warning line in
the tool result - it is not hidden from you: the result text appears in
your session the same way every tool result does. Recovery is automatic:
after a short cooldown the session re-probes the daemon (and spawns a
fresh one if it is gone), with no restart on your side.

- `thatch_memory_recall` answers with lexical matching (case-insensitive
  substring matches over memory labels and content) instead of semantic
  search. Lexical results carry no similarity scores, and each line is
  marked `[lexical]`. The first line of the result says "embedding
  model unavailable under this runtime; lexical search only". A busy
  daemon (heavy concurrent embedding) does not trigger this fallback:
  the session waits a few seconds for it to answer before giving up.
  Only a daemon that cannot answer in that window - wedged, failing, or
  gone with no way to respawn - falls back.
- Write and delete tools (`thatch_memory_remember` and its siblings for
  predictions, behaviors, and drafting-voice rules) fail with a
  one-line error naming what was not saved, and nothing is written: a
  memory saved without its embedding would be invisible to semantic
  search. The content is not stored anywhere else - retry the same
  call once the model loads again.
- `thatch_prediction_query` and `thatch_locutus_query` have no lexical
  fallback, so they return a one-line "search is unavailable" message.

## Configuration

- `THATCH_DB_PATH`: path to the SQLite database file. Defaults to
  `~/.config/thatch/thatch.db` on every host.
- `THATCH_MODEL`: Hugging Face model name for embeddings. Defaults to
  `Xenova/bge-small-en-v1.5` (34 MB, 384-dimensional).
- `THATCH_RECALL_THRESHOLD`: cosine score threshold for the recall
  nudge. Defaults to 0.55. Lower surfaces more matches (noisier);
  higher surfaces fewer (stricter).

## Limitations

- Search is brute-force cosine similarity across all entries in the
  store. No approximate nearest neighbor index. Fine for thousands of
  memories; would slow down at tens of thousands.
- Embeddings are local (bge-small-en-v1.5). Quality is good for
  code-related content but not state-of-the-art compared to large
  API-based models.
- There is no full-text search of your own. Recall is semantic only
  (cosine on embeddings). The one exception is the degraded mode above:
  when the embedding model cannot load, recall falls back to exact
  substring matching. If you need exact string matching at other times,
  use the agent's grep or read tools.
- Memories are not versioned. Updating a memory with `overwrite: true`
  replaces the content and embedding; the old content is gone for good,
  with no history to recover it from.

## Deleted memories are guarded

Deleting a memory really deletes it, and the delete writes a
tombstone: a small record of the deleted content (an exact content hash
plus its embedding) that stays in the store permanently.

Every memory creation - from the tool, from the CLI, or from the
fact-extractor (the background run that saves memories from your
session's tool activity; see
[extraction.md](extraction.md)) - checks the tombstones first. Creating a
memory whose
content matches a deleted memory (byte-identical, or semantically very
close) is not saved and not silently dropped. It is held, and the agent
sees a refusal message that includes:

- the store and label of the refused write,
- the deleted memory's label and the date it was deleted,
- the command that clears the guard, `thatch tombstones --clear <label> [store]`.

Updating an existing memory with `overwrite: true` is never held by the
guards. An update cannot resurrect the deleted memory - the deleted
memory stays deleted. Guards skip updates because holding them blocked
legitimate corrections: a corrected memory and the duplicate it
replaced can look semantically close, and even a correction that
reverses a memory's
meaning looks close to the original. The guards apply in full whenever
a write would create a new entry.

If the deletion was right, no action is needed - the hold is the guard
working as designed. The agent should not retry the write.

To deliberately re-admit deleted knowledge (the only path), clear the
guard first and repeat the write: `thatch tombstones --clear <label>`
(with the store as the second argument for non-project stores). The
clear never touches live memories - a live memory sharing the label is
untouched - and the memory itself stays gone until re-saved. List the
standing guards with `thatch tombstones [store]`.

Guards are permanent until cleared. There is no expiry, because a guard
that expires can silently undo a deliberate deletion.

Guards also come in from `thatch user-model import`: a bundle carries the
deleted memories of the machine it was exported from, and importing it
plants those guards here too - the same command clears them.

One accepted trade: re-creating a memory under a tombstoned label with
only slightly different wording can be held (the semantic match). That
is recoverable with the clear command above, and it is the price of the
guarantee that deleted content stays deleted - the alternative is
deleted content quietly re-entering the
store through the fact-extractor re-deriving it from a tool output that
displayed the deleted memory.

A second accepted trade: overwriting a live memory with deliberately
deleted content is not held, because the hold cannot tell a deliberate
overwrite from a legitimate correction. The clear command above remains
the deliberate path for re-admitting deleted knowledge.

## Archived memories

Memories can be marked `archived` to exclude them from default search
results without deleting them. Archived memories are useful for
consolidating branch-scoped context after a merge: the branch-scoped
memories become a single archived record that future sessions can find
with `includeArchived: true` but that does not clutter normal recall.

See [prediction-engine.md](prediction-engine.md) for the user decision
model and [behavior-engine.md](behavior-engine.md) for self-discipline
rules.
