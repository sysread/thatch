# Database

Thatch stores all data in a single SQLite file. The schema is organized around feature concerns: memory entries, the prediction engine, the behavior engine, and cross-session chat.

## Configuration

- Default path: `$XDG_CONFIG_HOME/thatch/thatch.db` (override via `THATCH_DB_PATH`)
- PRAGMAs: `journal_mode=WAL`, `busy_timeout=5000`, `foreign_keys=ON`
- Single file, no external services

## Schema overview

The tables fall into these groups:

| Group | Tables | Purpose |
|-------|--------|---------|
| Memory | `stores`, `entries`, `dedup_pairs`, `memory_tombstones` | Core memory CRUD + dedup verdicts + deletion guards |
| Prediction engine | `prediction_matchers`, `predictions`, `prediction_edges`, `prediction_provenance` | User decision model |
| Behavior engine | `behavior_matchers`, `behaviors`, `behavior_edges`, `behavior_provenance` | LLM self-discipline rules |
| Locutus engine | `locutus_matchers`, `locutus_rules`, `locutus_edges`, `locutus_provenance` | User drafting voice (all rows pinned to the global store) |
| Cross-session chat | `chat_sessions`, `chat_messages` | Session directory + message inbox (shared across opencode processes) |
| Repo identity | `repo_paths` | Worktree-to-main-checkout cache for identity recovery after deletion |

The prediction and behavior engines share the same four-table shape (matchers, items, edges, provenance) with different table names. They are separate because the semantics differ: predictions model what the user wants; behaviors model what the LLM should do.

The report-filing feature adds two single-purpose tables
([report-filing.md](report-filing.md)): `filed_reports` (one row per
issue the user's agent filed - the tracker's public fields only) and
`release_check_state` (the release loop's cursor: the daily-cap stamp,
the last release id seen, and the issues already notified about; a
single row, id pinned to 1).

## Memory tables

### stores

Registry of all store names. The `global` store is inserted automatically at schema init.

```sql
stores(name TEXT PRIMARY KEY)
```

### entries

The core table. Memory entries with embeddings, metadata, and usage telemetry.

```sql
entries(
  slug TEXT NOT NULL,
  store TEXT NOT NULL REFERENCES stores(name),
  label TEXT NOT NULL,
  content TEXT NOT NULL,
  embedding BLOB,
  model TEXT,
  branch TEXT,
  confidence INTEGER,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  recall_count INTEGER NOT NULL DEFAULT 0,
  last_recalled_at TEXT,
  PRIMARY KEY (slug, store)
)
```

- `slug`: derived from label via `slugify()`. Unicode letters/digits preserved. All-symbol labels fall back to hash.
- `embedding`: raw Float32Array bytes. Null if not yet embedded.
- `model`: embedding model tag (informational; dimension is the real discriminator).
- `branch`: git branch scope. Null = project-wide. Empty string is not a valid scope: `remember` coerces `branch: ""` to null, and an init migration normalizes legacy rows (git refnames are never empty).
- `confidence`: 1-10 scale. Null = unset.
- `archived`: 0 = live, 1 = archived. Search, dedup, and all hygiene queries exclude archived by default.
- `recall_count` / `last_recalled_at`: usage telemetry, stamped by `db.recall()` / `db.recallWithTotal()` (not the nudge's `db.searchWithTotal()`).

### dedup_pairs

Records which duplicate-candidate pairs have been reviewed.

```sql
dedup_pairs(
  store TEXT NOT NULL,
  slug_a TEXT NOT NULL,
  slug_b TEXT NOT NULL,
  status TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  PRIMARY KEY (store, slug_a, slug_b)
)
```

- Slugs stored sorted (a < b) for canonical matching.
- `status`: "duplicate", "supplement", "contradiction", or "unrelated".
- Overwriting or forgetting either memory clears the verdict (DELETE in `remember()` and `forgetEntry()`).

### memory_tombstones

The forget guard ledger: every deliberate forget writes a row, and every
remember checks the store's rows before writing ("deleted, and
guarded" - see [memory-store.md](memory-store.md)).

```sql
memory_tombstones(
  store TEXT NOT NULL,
  slug TEXT NOT NULL,
  label TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  embedding BLOB,
  forgotten_at TEXT NOT NULL,
  PRIMARY KEY (store, slug, content_hash)
)
```

- `content_hash`: SHA-256 hex of the stored-form content - the exact-match
  key at the write check.
- `embedding`: the deleted entry's embedding blob for the similarity
  path; NULL rows are skipped by it (the hash path still covers them).
- PK allows one row per content generation per label; the forget's insert
  is INSERT OR REPLACE (the version-skew collision path).
- No TTL, unlike `chat_leave_tombstones`: chat rows are leave markers for
  never-reused session ids, while these guard re-mintable content.
- Rows are removed only by `clearMemoryTombstones` (the
  `thatch tombstones --clear` un-guard), which never touches entries.

## Prediction engine tables

### prediction_matchers

Situation descriptions that trigger predictions. Embedded, cosine-matched at `chat.message`.

```sql
prediction_matchers(
  id TEXT PRIMARY KEY,
  store TEXT NOT NULL REFERENCES stores(name),
  description TEXT NOT NULL,
  embedding BLOB,
  model TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL -- last change to the matcher row or its edge set
)
```

### predictions

User preference predictions with Bayesian confidence.

```sql
predictions(
  id TEXT PRIMARY KEY,
  store TEXT NOT NULL REFERENCES stores(name),
  statement TEXT NOT NULL,
  rationale TEXT,
  embedding BLOB,
  model TEXT,
  confidence REAL NOT NULL DEFAULT 0.5,
  confirm_count REAL NOT NULL DEFAULT 0,
  disconfirm_count REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL -- written at creation, then last confidence change
)
```

- `confidence`: Bayesian posterior. `p = (confirm + K*P0) / (confirm + disconfirm + K)`, K=5, P0=0.5.
- `confirm_count` / `disconfirm_count`: REAL (fractional for soft signals, weight 0.25).

### prediction_edges

Many-to-many links between matchers and predictions.

```sql
prediction_edges(
  matcher_id TEXT NOT NULL REFERENCES prediction_matchers(id) ON DELETE CASCADE,
  prediction_id TEXT NOT NULL REFERENCES predictions(id) ON DELETE CASCADE,
  weight REAL NOT NULL DEFAULT 1.0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (matcher_id, prediction_id)
)
```

### prediction_provenance

Audit trail of every signal applied to a prediction.

```sql
prediction_provenance(
  id TEXT PRIMARY KEY,
  prediction_id TEXT NOT NULL REFERENCES predictions(id) ON DELETE CASCADE,
  signal TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL
)
```

- `signal`: "confirm", "disconfirm", "soft", or "create".

## Behavior engine tables

Same shape as prediction engine, with behavior-specific semantics.

### behavior_matchers

```sql
behavior_matchers(
  id TEXT PRIMARY KEY,
  store TEXT NOT NULL REFERENCES stores(name),
  description TEXT NOT NULL,
  embedding BLOB,
  model TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL -- last change to the matcher row or its edge set
)
```

### behaviors

```sql
behaviors(
  id TEXT PRIMARY KEY,
  store TEXT NOT NULL REFERENCES stores(name),
  statement TEXT NOT NULL,
  rationale TEXT,
  embedding BLOB,
  model TEXT,
  confidence REAL NOT NULL DEFAULT 0.5,
  confirm_count REAL NOT NULL DEFAULT 0,
  disconfirm_count REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL -- written at creation, then last confidence change
)
```

### behavior_edges

```sql
behavior_edges(
  matcher_id TEXT NOT NULL REFERENCES behavior_matchers(id) ON DELETE CASCADE,
  behavior_id TEXT NOT NULL REFERENCES behaviors(id) ON DELETE CASCADE,
  weight REAL NOT NULL DEFAULT 1.0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (matcher_id, behavior_id)
)
```

### behavior_provenance

```sql
behavior_provenance(
  id TEXT PRIMARY KEY,
  behavior_id TEXT NOT NULL REFERENCES behaviors(id) ON DELETE CASCADE,
  signal TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL
)
```

- `signal`: "confirm" (ham), "disconfirm" (spam), or "codify".

### locutus_matchers / locutus_rules / locutus_edges / locutus_provenance

Same four-table shape as the prediction and behavior engines (see
[locutus-engine.md](locutus-engine.md) for the full SQL and the global
store pinning). `signal` values: "confirm" (draft accepted as written),
"disconfirm" (user rewrote it), "soft", "create".

## Cross-session chat tables

### chat_sessions

```sql
chat_sessions(
  session_id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  topic TEXT,
  project TEXT,
  host_kind TEXT NOT NULL DEFAULT 'opencode',
  registered_at TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  auto INTEGER NOT NULL DEFAULT 0,
  worktree TEXT NOT NULL DEFAULT ''
)
```

- The machine-wide session directory. `last_seen` is the heartbeat: each
  host process refreshes it for its own sessions every poll cycle, and a
  stale value marks a crashed or closed process. Name uniqueness is
  case-insensitive; databases whose chat_sessions table predates the NOCASE
  constraint are rebuilt at schema init (first row wins per case group).

### chat_messages

```sql
chat_messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_session TEXT NOT NULL,
  to_session TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  read_at TEXT,
  via_broadcast INTEGER NOT NULL DEFAULT 0,
  from_name TEXT,
  to_name TEXT
)
```

- `delivered_at` is the last wake-prompt stamp (restamped on re-nudges);
  `read_at` is set when the recipient drains its inbox. `via_broadcast`
  marks rows a chat_broadcast fan-out created (the CLI tail's `sent`
  events carry it as `broadcast: true` beside the real recipient). The
  endpoints are
  plain columns, not foreign keys: unregistering a session must not be
  blocked by message history.
- `from_name`/`to_name` snapshot each participant's roster name at send
  time. Names are never reused, so a snapshot cannot go stale the way a
  cache would, and a departed sender renders under the name it sent with.
- Rows written before the snapshot columns existed have NULL snapshots:
  rendering falls back to the live roster join for them, and to the
  `unknown (id, departed)` fallback when the sender has also left.

See [cross-session-chat.md](cross-session-chat.md) for the delivery model.

### repo_paths

```sql
repo_paths(
  worktree_path TEXT PRIMARY KEY,
  main_path     TEXT NOT NULL,
  repo_slug     TEXT NOT NULL,
  resolved_at   INTEGER NOT NULL
)
```

- Records, per worktree directory (realpath-canonicalized key), the main
  checkout path and the repo identity that `detectRepo` resolved while the
  directory was alive. Read after the directory is deleted -- the recovery
  and validation rules live in [repo-identity.md](repo-identity.md).
- Written by `detectRepo` on successful remote or common-dir resolution,
  never from the directory-basename fallback (the `checkout-basename`
  branch DOES record -- only the step-3 directory basename does not). Rows
  are evicted only on definitive invalidation (the main checkout exists but
  is no longer the recorded repo); a missing main checkout keeps the row,
  since a re-clone may be in progress.

See [repo-identity.md](repo-identity.md) for the resolution and eviction
rules.

### identity_drift

```sql
identity_drift(
  worktree_path       TEXT PRIMARY KEY,
  old_slug            TEXT NOT NULL,
  new_slug            TEXT NOT NULL,
  detected_at         INTEGER NOT NULL,
  upstream_slug       TEXT,
  upstream_checked_at INTEGER,
  dismissed           INTEGER NOT NULL DEFAULT 0
)
```

- The identity-drift ledger: one row per worktree directory whose derived
  repo slug CHANGED between live resolutions (a renamed, moved, or
  re-hosted repo). Written by the `repoPathCache` adapter's `noteDrift`
  when `recordRepoPath` sees the cached row disagree with the fresh
  derivation - the only detection point, and best-effort (a failed write
  must never divert identity resolution, which runs inside `detectRepo`'s
  catch).
- Read by the session-start hygiene notice (see [hygiene.md](hygiene.md))
  and the doctor. The render pass is also the maintenance pass: rows whose
  worktree path no longer exists are pruned, and the current row's
  upstream verdict is resolved once through GitHub's rename redirect and
  cached (see [repo-drift.ts](../../../src/repo-drift.ts)).
- `upstream_slug` is set ONLY for a definitive renamed verdict; `self` and
  `not-found` stay NULL with `upstream_checked_at` stamped (checked, do not
  re-resolve), and both stay NULL while unchecked (transport failure -
  retriable). `setUpstreamVerdict` is UPDATE-only so a render that loses a
  race with a rename's cleanup cannot resurrect a deleted row.
- `dismissed = 1` exists solely for `stores rename --force`'s pre-written
  inverse pair (the paths that keep deriving the old name): the same-pair
  re-detection preserves it, so the notice those paths would raise stays
  silent. User-initiated dismissal (`stores rename --dismiss`) DELETES
  non-dismissed rows only.
- `renameStore` deletes every row whose `old_slug` matches the renamed
  store, on every path - a rename resolves the drift it names.

### Store rename

`renameStore(oldName, newName, { inverseDismissPaths? })` repoints every
slug-bearing surface in ONE `BEGIN IMMEDIATE` transaction: the 10
store-referencing tables (`entries`, `dedup_pairs`, `memory_tombstones`,
`predictions`, `prediction_matchers`, `prediction_dedup_pairs`,
`behaviors`, `behavior_matchers`, `locutus_rules`, `locutus_matchers` -
7 with FK `REFERENCES stores(name)`, 3 plain), `chat_sessions.project`
(same slug, different column name - `register()` never updates it on an
existing row), and `repo_paths.repo_slug` (UPDATE, not DELETE: the rows
back deleted-worktree recovery). Refusal checks (reserved names both
directions, no-op, collision, missing) run INSIDE the transaction - a
pre-transaction check is a TOCTOU window against a concurrent
`ensureStore` auto-create - and a refusal COMMITS the empty transaction
(the remember pattern; an early return would leave the transaction
open). FK order: the new `stores` row is inserted before children are
repointed; the old row is deleted last. The derivation guard itself is
the CLI's job (it shells git and must not hold the write lock) - see
[repo-identity.md](repo-identity.md).

## Schema migration

`recall_count`, `last_recalled_at`, and `archived` are added to pre-existing databases by an idempotent column migration at init. The migration uses `PRAGMA table_info` to check for the column's existence, then `ALTER TABLE ADD COLUMN` if missing. This handles databases created before these columns existed. A separate init migration normalizes legacy empty-string branch scopes to NULL: such rows passed the `IS NOT NULL` hygiene filters while rendering no branch marker, so they inflated the orphaned-branch list invisibly.

The chat tables' later columns (`auto`, `worktree`, `host_kind`, `via_broadcast`, the `chat_messages` name snapshots, the tombstone `reason`) follow the same pattern: a guarded `PRAGMA table_info` + conditional `ALTER TABLE` per column, run at every open.

## Embedding serialization

Embeddings are raw Float32Array bytes stored as BLOBs. Serialization honors `byteOffset`/`byteLength` — transformers.js can return views into larger tensor buffers, and serializing the whole backing buffer corrupts vectors. Always serialize the view's own bytes, not the underlying buffer.

## Key invariants

- Single SQLite file, WAL mode, 5s busy timeout, foreign keys ON.
- Embedding spaces are discriminated by vector dimension, not model tag.
- Embedding serialization honors `byteOffset`/`byteLength` (views into larger buffers).
- Slugs are slugified labels; slug + store = composite PK.
- Dedup verdicts auto-clear when either memory is overwritten or forgotten.
- Archived memories excluded from search, dedup, and hygiene signals by default.
- Column migration is idempotent (`PRAGMA table_info` + `ALTER TABLE`).

## Interactions with other features

- Memory store ([memory-store.md](memory-store.md)): `entries` table is the core; `stores` table is the registry
- Deduplication ([deduplication.md](deduplication.md)): `dedup_pairs` table tracks reviewed pairs
- Prediction engine ([prediction-engine.md](prediction-engine.md)): the prediction tables
- Behavior engine ([behavior-engine.md](behavior-engine.md)): the behavior tables
- Cross-session chat ([cross-session-chat.md](cross-session-chat.md)): the chat tables, shared across opencode processes
- Hygiene ([hygiene.md](hygiene.md)): `staleEntryCount` uses `recall_count` and `last_recalled_at`; `branchesInStore` uses the `branch` column; both exclude archived entries
- User-model bundle ([user-model-bundle.md](user-model-bundle.md)): the portable `um_*` bundle schema - a separate file, never part of this database's schema

## Source files

- `src/db.ts` — all schema, CRUD, search, scoring, migrations
