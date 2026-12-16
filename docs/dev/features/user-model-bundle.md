# The user-model bundle (dev)

The portable knowledge-transfer file: export the global-store user model
from one install, import it into another. User-facing guide:
[user-model-bundle.md](../../user/user-model-bundle.md).

## Files

| File | Role |
|---|---|
| `src/user-model-bundle.ts` | The builder, inspector, and mechanical import (owns its own connections) |
| `src/cli/commands/user-model.ts` | The CLI namespace (export / import / status) |
| `artifacts/skills/thatch-user-model-curator.md` | The export-time curation skill |
| `tests/user-model-bundle.test.ts` | Unit tests (builder, holds, merge, gates, atomicity) |
| `tests/qa/auto/uc-159-user-model-cli.ts` | The CLI-surface QA use case |

## The boundary

The bundle takes global-store rows only - the store column is the only
structural boundary the data model offers, and global IS the user store by
convention (seeded at init, db.ts:576; the unidentified-context fallback,
tool-defs.ts:71-73):

| Family | Tables | Selection |
|---|---|---|
| Memory | `entries` (db.ts:318, PK `(slug, store)`), `memory_tombstones` (:691), `dedup_pairs` (:337) | `WHERE store='global'` |
| Predictions | matchers :348, items :360, edges :376, provenance :388, dedup :404 | global rows |
| Behaviors | matchers :421, items :433, edges :449, provenance :461 | global rows |
| Locutus | matchers :479, rules :491, edges :507, provenance :519 | curated subset; ALL rows when the feature is disabled (the agent cannot review rows it cannot list - tool-defs.ts:1973) |

Engine family closure is ONE-DIRECTIONAL: manifest items pull their
matchers; matchers never pull items; edges travel only when both endpoints
travel (a mechanical rule that re-imported an agent-excluded item would
override the curation judgment). Memory tombstones travel in full
regardless of the manifest - a delete stays deleted even when its live
entry was excluded. `prediction_dedup_pairs` is the only engine dedup
table (db.ts:404); both-sides selection applies there too.

Residual imprecision, named: an agent can save project-flavored rows into
global (the store is an agent-supplied argument). Status's per-family
counts are how pollution shows.

## The bundle file

A separate sqlite file, `um_*` tables, schema version in `um_meta`
(`schema_version`, `embedding_model` (dominant tally, lexicographic
tie-break, NULL-model rows skipped), `embedding_dim`, `source_machine`,
`created_at`). The engine families share one physical table set with a
`um_family` discriminator; a unit test asserts the three live families'
column sets still match (PRAGMA table_info, modulo the per-family FK
column). Tombstone vectors are stripped at BUILD time (no content text
ships to re-embed from; a stale-model vector could false-hold in the
target's sweep). No WAL on the bundle file (the WAL sidecar is a
copy-loss footgun for a file whose job is to travel). Export writes to
`<file>.tmp` and renames - a failed build leaves no partial file.

## Export (the agent step)

The `prime` spawn pattern (src/cli/commands/misc.ts:119-157) with one
deliberate deviation: export must keep running after the agent exits, so
it does not exit at the spawn site. The manifest path is pre-cleared
before the spawn (a stale manifest must never be read as this run's
output); a nonzero child exit builds nothing; a missing or unparseable
manifest is a clean error (exit 1).

## Import (mechanical, two-phase)

Phase A (no lock held): schema gate (only versions the reader knows; a
per-row dimension check against `um_meta.embedding_dim`), read bundle +
local rows, compute merge winners, run the tombstone guards against the
merged (local + bundle tombstone) set, and compute every re-embed. The
model loads in-process via `createEmbeddingModel`
(src/cli/commands/memory.ts:164-169) - CLI one-shots never resolve the
daemon resolver.

Phase B (BEGIN IMMEDIATE, rollback on error, remember's clean busy
message): tombstones insert-if-absent, then per-item guards are already
decided, then matchers (only those with a surviving item - a held item's
exclusive matcher is pruned, never left as a junk row), then entries and
items, then edges/provenance/dedup. Parents precede children
(`PRAGMA foreign_keys = ON`, db.ts:276). Echo lines print only after the
commit.

Merge rules (per column, never row-replace):

- Text and scalar fields: the newer `updated_at` side wins; a tie keeps
  local. Entries carry confidence/archived/model/branch/last_recalled_at;
  engine items confidence/model; matchers description only.
- `embedding` + `model` travel as a unit. A NULL-vector winner over a live
  local vector re-embeds from the winning text (the content is live; a
  NULL vector under live content would silently hide the row from search,
  db.ts:1211-1218). A NULL-vector row that is absent locally stays NULL -
  verbatim insert, not an upgrade.
- Counters (`confirm_count`, `disconfirm_count`, `recall_count`): max.
- Append-only rows: insert-if-absent by PK. Edges keep their local
  `weight`. Dedup pairs canonicalize (sorted) before the lookup -
  the convention `markPairChecked` applies (db.ts:2083) - and canonicalization
  NEVER applies to edges (their columns are role-distinct, db.ts:381-383).

The guard replicates `#findTombstoneMatch` semantics (db.ts:1395): exact
hash first, then the dimension-guarded cosine sweep at
`MEMORY_TOMBSTONE_THRESHOLD`. Engine items' statements are hashed too,
though the hash arm can never fire for them (memory tombstones carry
entry-content hashes only) - the sweep is the live arm there.

No live-duplicate guard on import, deliberately: merge-by-slug is the
contract; `remember`'s findSimilar ask (tool-defs.ts:723-725) would break
the mechanical, atomic merge. Importing over a populated store is a
known, chosen risk, documented in the user doc.

## Curation skill

`thatch-user-model-curator` (registered in `loadSharedSkills`,
src/skills.ts:55): one judgment - include a row if it applies to or might
be useful for the user outside this project; when unsure, exclude. The
manifest addresses entries by label + store (resolved with the same
`slugify`, db.ts:953), engine rows by item id alone (`prediction_list`
and `locutus_list` print ids, tool-defs.ts:1386/:1980; `behavior_list`
gained the id render as a prerequisite - it did not print one before this
feature). The builder ignores and counts unresolvable manifest rows.
