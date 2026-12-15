# Plan: `thatch user-model export` / `import` / `status`

The knowledge-transfer command pair: export the user model from one thatch
install into a portable bundle file, import that bundle into another install.

Read this plan with zero context in mind: every factual claim about existing
code carries a `file:line` citation verified at the time of writing (2026-12-15,
thatch repo). "User model" here means the durable knowledge a thatch install
holds ABOUT THE USER, as distinct from per-project knowledge. "Bundle" means
the portable file this feature produces; it is a new, separate sqlite file with
its own tables, never a copy of the live database's tables.

## SYNOPSIS

Three new CLI subcommands under a `user-model` namespace:

- `thatch user-model export <file>` - spawns a headless agent (the
  `thatch prime` pattern) that curates which knowledge rows travel; the host
  then builds the bundle sqlite file from the agent's manifest. The host never
  rewrites content; it copies rows verbatim.
- `thatch user-model import <file> [--dry-run]` - fully mechanical, host-only
  merge of the bundle into the local database. No agent involved.
- `thatch user-model status [file]` - inspects a bundle: row counts by family,
  schema version, embedding model identity. With no file argument, summarizes
  the local side.

Supporting work: one new curation skill (`thatch-user-model-curator`) in
`artifacts/skills/`, a manifest-to-bundle builder module, unit tests, one QA
use case, and two-tier docs.

## 1. What travels (the boundary)

The bundle takes only rows where `store = 'global'`. The `global` store is
seeded unconditionally at schema init (src/db.ts:576) and is the fallback for
unidentified contexts (src/tool-defs.ts:71-73), so by convention global IS the
user store. Concretely:

| Family | Tables | Selection |
|---|---|---|
| Memory | `entries` (src/db.ts:318, PK `(slug, store)` at :332) | `WHERE store='global'` |
| Memory deletes | `memory_tombstones` (src/db.ts:691, PK `(store, slug, content_hash)`) | `WHERE store='global'` |
| Memory dedup | `dedup_pairs` (src/db.ts:337) | `WHERE store='global'` |
| Predictions | `prediction_matchers` :348, `predictions` :360, `prediction_edges` :376, `prediction_provenance` :388, `prediction_dedup_pairs` :404 | rows `WHERE store='global'` (see below) |
| Behaviors | `behavior_matchers` :421, `behaviors` :433, `behavior_edges` :449, `behavior_provenance` :461 | same shape |
| Locutus (drafting voice) | `locutus_matchers` :479, `locutus_rules` :491, `locutus_edges` :507, `locutus_provenance` :519 | All locutus rows live in `global` by construction - every write goes through a call site that passes `"global"` literally (src/db.ts:471-477 comment; the locutus write call sites: creation at src/tool-defs.ts:1918-1945, feedback at ~:2016, delete at ~:2040). What travels: the manifest's curated subset when the locutus feature is enabled; ALL locutus rows mechanically when it is disabled (section 3 - the agent cannot review rows it cannot list). If a future writer stops pinning to global, the same pollution visibility as predictions applies (`user-model status` counts). |

Edges and provenance cannot cross stores: the scoring engine always creates a
matcher and its items in one store together (src/scoring-engine.ts:255, :304),
so an engine family splits cleanly by its store column. `predictions` and
`behaviors` have no store-free join path; the builder selects items whose own
`store` column is global.

Project-store predictions/behaviors stay OUT even though they are semantically
user-flavored. Residual imprecision, named honestly: an agent can save a
project-flavored prediction into the global store (the store is an
agent-supplied argument). No structural fix exists short of re-modeling;
`user-model status` reports per-family counts so pollution is visible.

Stays out, with reasons: `repo_paths` (absolute local paths,
src/db.ts:309-315), `chat_*` tables (per-session delivery records,
:538-658), `runtime_state` (pid-scoped, :667-677), `notify_journal`
(machine delivery log, :711).

Archived entries travel: `archived` is a flag, not a delete (src/db.ts:327),
so the store='global' selection includes them; import preserves the flag.

### Branch-scoped entries: exclude by default

`entries.branch` (src/db.ts:325) marks branch-scoped memories: feature design,
PR status, temporary workarounds. These fail the durability test the agent
instructions apply to memories (what NOT to Store: branch-scoped context is
session-specific), so export excludes them by default. An `--include-branch` flag on export
pulls them in when wanted. Engine tables have no branch column, so the flag
touches only `entries`.

## 2. The curation skill

**Name:** `thatch-user-model-curator`. Lands in `artifacts/skills/` as a new
markdown file; registered in `loadSharedSkills()` (src/skills.ts:55) so every
host install gets it. The `thatch-` prefix follows the plugin-skill naming
rule (all shipped skills are prefixed; the installer prunes stale `thatch-*`
directories).

**Invocation:** export builds a one-line prompt, the same shape `prime` uses -
"Load the thatch-user-model-curator skill and follow its instructions to write
the curation manifest to <path>" - and never relies on the model doing anything
except producing that one file.

**Body contents:**

1. The inventory step: the agent reads memories, predictions, behaviors, and
   locutus rules across stores using the standard read tools
   (`memory_list`, `prediction_list`, `behavior_list`, and the locutus list
   surface). It reviews every row, not a sample.
2. The judgment criterion, verbatim from Jeff: **include a row if it applies
   to or might be useful for the user outside this project.** Concretely:
   user preferences, personality observations, working agreements, drafting
   voice, environment facts. Exclude: project architecture, ticket state,
   branch-scoped WIP, point-in-time facts (migration numbers, file counts,
   commit hashes), anything re-derivable from a codebase.
3. Branch-scoped global entries: skip WIP-ish rows (they are excluded by
   default anyway per section 1; the skill tells the agent not to fight for
   their inclusion).
4. Uncertainty handling: when unsure, exclude. Curation imperfection
   self-corrects on the receiving system - prediction/behavior engines refine
   via feedback, memories correct at use time. Under-curation is safer than
   over-curation because imported rows land in the target's global store.
5. The manifest output contract (below), written to a path the export command
   passes in the prompt.

**Manifest format (the skill's deliverable).** A JSON file the host parses:

```json
{
  "manifest_version": 1,
  "entries": [
    { "label": "Jeff's personality and preferences", "store": "global",
      "why": "user personality" }
  ],
  "predictions": [ { "id": "<prediction uuid>", "why": "..." } ],
  "behaviors":  [ { "id": "<behavior uuid>", "why": "..." } ],
  "locutus":    [ { "id": "<rule uuid>", "why": "..." } ],
  "excluded_counts": { "entries": 12, "predictions": 400 }
}
```

Schema rules:
- Entries are addressed by `label` + `store`, because that is what the read
  tools show the agent (`memory_list` shows labels); the host resolves the
  slug with the same slugify the label-keyed tools use (defined at
  src/db.ts:953, called from `clearMemoryTombstones` at :1447). A
  label that resolves to nothing is reported as unresolvable. A manifest
  row whose `store` is not `global` is rejected and counted in the export
  summary (the boundary is fixed; the manifest does not widen it).
- Engine items are addressed by their item id alone. The read tools surface
  item ids for predictions and locutus (`prediction_list` prints `(id: ...)`
  per row, src/tool-defs.ts:1386; `locutus_list` likewise, src/tool-defs.ts:1980),
  but `behavior_list` does NOT print ids (src/tool-defs.ts:1731). A
  prerequisite of this feature is a one-line render change adding `(id: ...)`
  to `behavior_list`'s row format, matching its siblings. The manifest does
  not reference matchers (no list tool shows matcher ids): the builder
  derives the family closure (matchers, edges, provenance) from the
  referenced items mechanically (section 3). This is the settled "family
  rows follow their parents" design; the agent judges items, never plumbing.
- `why` is a one-line rationale, optional (the skill says so, so the agent
  does not stall on wording).
- `excluded_counts` is advisory only; the host never acts on it.
- The host IGNORES manifest rows that do not resolve to a live row (stale
  id, unknown label) and reports the count in the export summary.

## 3. The manifest-to-bundle builder

**Module:** new `src/user-model-bundle.ts`. Owns two operations:
`buildBundle(manifestPath | manifest, outFile)` and the query helpers export
needs. It reads NO config and holds no state; the CLI command wires it up.

**What the host adds around the manifest (family rows follow parents
mechanically):**

- Entries: the manifest's resolved `(slug, store)` rows, pulled verbatim -
  all columns including `embedding`, `model`, `confidence`, `archived`,
  timestamps, and the `recall_count` counter (src/db.ts:330). Excluded
  entries contribute nothing. Entry
  `dedup_pairs` rows come along ONLY when both slugs of the pair are
  included - a pair whose counterpart was excluded is dropped at build time
  (the same both-sides rule the engine dedup table gets below); a dangling
  verdict row pointing at an entry the target has never seen is noise at
  best and a suppressor of nothing.
- Engine items: for each manifest item id, the item row, its provenance
  rows, and the matcher rows its edges point at. Closure is ONE-DIRECTIONAL:
  included items pull their matchers, matchers never pull items. Edges
  travel only when both endpoints travel - an edge whose item was excluded
  by curation is dropped, because a mechanical closure rule that re-imports
  an agent-excluded prediction would silently override the curation judgment
  the whole feature rests on. A shared matcher travels with only the items
  the agent included; that is correct - the receiving system fires matchers
  against drafts and finds whatever items traveled.
  `prediction_dedup_pairs` rows (the ONLY engine dedup table - behavior and
  locutus have none, src/db.ts:404 vs its absence after :461/:527) come
  along only when both ids traveled.

Tombstones: the bundle carries memory tombstones for the global store in
full - not only those matching exported entries - because a delete must stay
deleted even when the live entry was excluded from the manifest. The bundle
ships tombstone rows with `embedding = NULL` - vectors are stripped at BUILD
time, not import time. No future importer could ever re-embed them (there is
no content text to embed from), no current importer keeps them (import
lands tombstones with NULL embeddings, section 5 step 2), so shipping the
stale-model vector is dead weight in a file whose whole job is to travel.

Locutus and the config gate: `locutus_list` refuses to list when the
locutus feature is disabled in config (src/tool-defs.ts:1973), so the
curation agent cannot review locutus rules in that configuration. The
mechanical rule: when locutus is disabled, export includes ALL locutus rows
without curation (the drafting voice is user-model by definition, and the
agent cannot judge rows it cannot see); the export summary states this.

**Bundle file schema.** A new sqlite file, its own tables, prefixed `um_`:

```sql
CREATE TABLE um_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- rows: schema_version = '1', embedding_model, embedding_dim,
--       source_machine, created_at
CREATE TABLE um_entries (/* columns identical to entries, db.ts:318-334 */);
CREATE TABLE um_dedup_pairs (/* = dedup_pairs, db.ts:337-345 */);
CREATE TABLE um_tombstones (/* = memory_tombstones, db.ts:691-700 */);
CREATE TABLE um_matchers (/* one table; family discriminated by um_family */);
CREATE TABLE um_items (/* same, = predictions/behaviors/locutus_rules shape */);
CREATE TABLE um_edges (/* = *_edges shape */);
CREATE TABLE um_provenance (/* = *_provenance shape */);
CREATE TABLE um_engine_dedup (/* = prediction_dedup_pairs shape, + um_family */);
```

Design points:
- The engine families share one table shape (matcher/item/edge/provenance
  have the same columns across prediction/behavior/locutus except the FK
  column names, which differ per family - `prediction_id` at src/db.ts:378,
  `behavior_id` at :451, `locutus_rule_id` at :509; src/db.ts:348-527); a
  `um_family` column ('prediction' | 'behavior' | 'locutus') discriminates.
  This keeps the bundle thin - one set of parallel tables, as decided. The
  shared shape is a claim about three independently evolving engines, so two
  guards keep it honest: the builder selects each family through an explicit
  per-family column list (never `SELECT *` against an assumed shape), and a
  unit test asserts the three families' column sets match, failing loudly
  when an engine adds a column.
- `um_meta.embedding_model` records the DOMINANT model string across the
  bundle's rows (informational for `status` display; ties broken by
  lexicographically smallest string, so `status` output is deterministic;
  rows with a NULL model tag are skipped by the tally; a bundle where NO
  row has a model tag - a mock-model test bundle - records NULL and
  `status` prints "unknown"). The re-embed
  decision for LIVE rows is
  per-row, not per-bundle: a source db can hold mixed-model rows (search
  silently skips dimension mismatches, src/db.ts:1211-1218, so old-model
  rows with a different dimension persist indefinitely; same-dimension
  different-model rows survive by scoring nonsense, the subtler form of
  the same rot), so a bundle stamped M2 can carry rows embedded
  under M1. Import compares each live row's own `model` column against the
  local model (section 5). Tombstones are the carve-out: they have no
  `model` column, so there is no per-row decision to make - their
  embeddings never ship at all (section 5, step 2).
- Export writes the bundle in one transaction; a failed export leaves no
  partial file (write to `<file>.tmp`, rename on success).
- No WAL on the bundle file (journal_mode default) - the WAL sidecar is a
  copy-loss footgun when the file travels (db.ts:264 sets WAL on the LIVE db;
  the bundle must not inherit that).

## 4. `user-model export` (the command)

Spawn mechanics COPIED FROM `prime` WITH ONE DELIBERATE DEVIATION
(src/cli/commands/misc.ts:119-157): binary detection order opencode ->
agent (Cursor) -> claude, `spawnSync` with inherited stdio. `prime` exits
with the child's code because the child IS the whole job; export must keep
running after the agent exits, so it does NOT exit at the spawn site.
Instead:

- Export removes any pre-existing file at the manifest path BEFORE
  spawning, so a stale manifest from a previous run can never be mistaken
  for this run's output.
- Agent exits nonzero: export reports the child's failure (and its exit
  code), builds nothing, exits with the child's code.
- Agent exits zero: export validates the manifest exists and parses; a
  missing or unparseable manifest is a clean error, not a stack trace, and
  exits 1.
- Export then builds the bundle (section 3) and prints a summary: rows
  exported per family, manifest rows skipped as unresolvable, output path,
  bundle schema version, embedding model identity.

Flags: `--include-branch` (section 1), `--skip-curation` (bundle everything
the default boundary allows, with no agent: all global-store rows of every
family in section 1's table, which includes all locutus rows - the same
outcome set the locutus-disabled carve-out produces, just chosen here
rather than forced; branch-scoped entries stay excluded unless
`--include-branch` is also passed, so the flag pair composes rather than
overriding). Store selection is fixed to global; there is no `--store` flag
(the boundary is settled; a flag would reopen it).

## 5. `user-model import` (mechanical merge)

Host-only. Import is TWO-PHASE so no embedding work happens inside the write
lock. The lock matters: the live db is shared by the opencode plugin, the
Claude Code MCP, the Cursor MCP, and the CLI; busy_timeout is 5s
(src/db.ts:254) and the code documents real SQLITE_BUSY incidents from
concurrent thatch processes (src/db.ts:248-253).

- **Phase A (no lock held):** schema gate (step 1), read the bundle, read
  the local rows, compute the merge winners (step 5's per-column rules are
  deterministic from data), and compute every re-embed (step 3), including
  the conditional ones a NULL-vector winner produces. The embedding model
  loads
  here, in-process through the same factory the CLI's `search` command uses
  (`createEmbeddingModel`, src/cli/commands/memory.ts:164-169; CLI one-shots
  embed in-process and never resolve the daemon resolver - recorded in the
  source comment at src/cli/commands/memory.ts:166-168, which itself points
  at a nonexistent docs/plans/embedding-daemon.md; the surviving daemon
  doc is docs/dev/features/memory-store.md). Implications, stated honestly: a
  large bundle's re-embed runs in-process in the CLI with no daemon
  offload, and Phase A holds one vector per re-embedded row in memory (384
  floats each for the default model) - bounded by bundle size, not by
  anything in the db.
- **Phase B (BEGIN IMMEDIATE, like `remember`, src/db.ts:1032; rollback on
  any error):** tombstones land (step 2), the guard runs (step 4), rows
  merge (step 5). Guard results come BEFORE parent inserts: a held item
  must not leave its mechanically-derived matcher in the db with zero
  items (a junk row that fires against drafts and finds nothing), so the
  insert order is tombstones -> per-item guards -> matchers (ONLY those
  with at least one item that passed the guard; pruned matchers are
  counted in the summary) -> entries and items -> edges, provenance, and
  dedup pairs. The order respects foreign keys (`PRAGMA
  foreign_keys = ON` per connection, src/db.ts:276). The
  builder uses the same parents-first discipline when writing the bundle
  (same pragma pattern on its own connection). A
  busy error at BEGIN gets remember's clean failure
  message, not a stack trace (the isBusyError arm, src/db.ts:1059-1063).
  Per-row echo lines print only after the commit (step 6), so the output
  never claims a row landed in a transaction that rolled back.

The steps below are in DEPENDENCY order, not wall-clock order: step 3's
computation happens in Phase A; steps 2, 4, 5 run in Phase B in this
relative order.

1. **Schema gate.** Refuse a bundle whose `um_meta.schema_version` is not a
   version this reader knows. Version 1 is the only version today; when a
   future binary adds one, it writes the reader for it at the same time.
   The refusal message names the bundle's version and says to re-export
   from a binary that can read it. Also refuse (same clean-error path) any
   bundle whose `um_meta.embedding_dim` disagrees with an actual row's
   vector length - the honest-bundle guarantee is cheap to assert and
   catches a hand-tampered or truncated file before its rows land. A row
   with a NULL embedding passes the gate (nothing to compare; the merge
   handles it like any never-embedded row).
2. **Tombstones land first.** Bundle tombstones insert-if-absent into local
   `memory_tombstones`. The bundle already ships them with `embedding =
   NULL` (section 3), so no vector enters the sweep - a same-dimension
   different-model tombstone vector would false-hold legitimate new
   memories (the sweep's dimension guard skips wrong-dimension vectors at
   src/db.ts:1417, but a same-dimension vector from a different model
   scores nonsense, and the sweep cannot tell which it is comparing).
   NULL is safe by construction: `#findTombstoneMatch` skips NULL-embedding
   rows in the sweep and the hash path still covers them
   (doc comment src/db.ts:1391-1393, executing skip at :1413). The sweep's
   fuzzy matching is a nicety; the hash
   arm carries correctness. Tombstones store no content text
   (src/db.ts:691-700), so re-embedding them is impossible. Doing this
   BEFORE the live-row check means the step-4 guard runs against the merged
   tombstone set: a bundle row can hold its own siblings from a stale
   bundle, and a bundle tombstone holds a live-looking row the local db has
   already deleted.
3. **Re-embed, decided per row, computed in Phase A.** Any incoming live row
   whose OWN `model` column differs from the local model is re-embedded from
   its verbatim text and tagged with the local model - independent of the
   bundle-level `um_meta.embedding_model`, because mixed-model source dbs
   are possible (a source db's old-model rows survive indefinitely once
   search stops matching them, src/db.ts:1211-1218). A NULL-vector row that
   is ABSENT locally stays NULL (verbatim insert, not an upgrade); a
   NULL-vector MERGE winner over a live local vector re-embeds (the step-5
   case, computed in Phase A). This is lossless
   because each family's vector is computed over exactly one stored text
   column - entries embed their content, matchers embed their description,
   items embed their statement (src/tool-defs.ts:1297-1298 for the
   prediction path; entries embed content at `remember`, src/tool-defs.ts:721).
   The alternative is silent invisibility: search skips vectors whose
   dimension differs from the query embedding (src/db.ts:1211-1218), and no
   lazy re-embed path exists. The re-embedded vectors are what step 4's
   guard and step 5's inserts consume: a bundle-carried vector from a
   different model would make the guard's cosine arm either
   dimension-skipped (hold never fires) or same-dimension nonsense
   (meaningless similarity).
4. **Guard per incoming live row.** For each entry or engine item about to
   be created, run the `#findTombstoneMatch` semantics (exact content hash
   first, then dimension-guarded cosine sweep, src/db.ts:1395-1423) against
   the LOCAL tombstones - which now include the bundle's (step 2) - using
   the row's Phase-A vector (re-embedded where step 3 said so). For
   entries, the hashed text is the entry content. For engine items, the
   hashed text is the item's `statement`, store-scoped to global; note the
   hash arm can never actually fire for engine items (memory tombstones
   carry entry-content hashes, never statement hashes) - the sweep is the
   live arm there. Do not invent a different hash input to make the hash
   arm match; state it and move on. A match holds the
   row: report it like `remember`'s `[held]` result
   (src/db.ts:1042-1047), never drop silently.
5. **Merge, field-level, never row-replace** (the research report section 3
   semantics):
   - Text/content fields: the side with the newer `updated_at` wins. The
     same rule covers the remaining scalar columns, per family what each
     schema actually has: entries take `confidence`, `archived`, `model`,
     `branch`, and `last_recalled_at` (src/db.ts:324-331); engine items take
     `confidence` and `model` (src/db.ts:366-371 - engine items have no
     `archived`, `branch`, or `last_recalled_at` column); MATCHERS take
     `description` (their text field) - the matcher schema has no confidence
     or archived column (src/db.ts:348-357). Newer `updated_at` side
     wins, per column. A merged row keeps the OLDER `created_at`: it
     records origin, not currency.
   - `embedding` and `model` travel as a UNIT: the winning side's vector
     comes with the winning side's model tag, never one from each. When
     the winning side's vector is NULL and the row exists locally with a
     vector, the merged row re-embeds from the winning text under the
     local model (Phase A already computed it): the content is live, and a
     NULL vector under live content would silently hide the row from
     search. A row that is ABSENT locally and NULL-vector stays NULL -
     verbatim insert, not an upgrade.
   - Monotonic counters (`confirm_count`, `disconfirm_count`,
     `recall_count`): `max(local, incoming)` so a merge never erases signal.
   - Equal `updated_at` values: local wins. Verbatim copies and same-second
     writes must not make the winner arbitrary; the conservative default
     keeps what the receiving system already has.
   - Append-only rows (provenance, edges, dedup pairs): insert-if-absent by
     primary key. Dedup pairs additionally canonicalize their two ids/slugs
     (sorted) before the lookup so (a,b) and (b,a) are the same pair (the
     convention `prediction_dedup_pairs` documents, src/db.ts:398-402;
     the memory-side writer canonicalizes the same way, `markPairChecked`'s
     sort at src/db.ts:2083) -
     canonicalization applies to the SYMMETRIC dedup-pair tables ONLY,
     never to edges, whose two columns are role-distinct (matcher_id,
     prediction_id - src/db.ts:381-383; sorting them would swap an item id
     into the matcher slot). An edge that
     exists locally keeps its local `weight` no matter which side is newer -
     insert-if-absent means the bundle never rewrites it. Dedup pairs
     whose other side exists neither in the bundle nor locally are skipped
     and counted - DEFENSIVE: the builder's both-sides rule (section 3)
     should make this unreachable, but the check costs one lookup and
     protects against a future builder relaxing that rule.
   - Absent locally: insert. This is creation-shaped, so the tombstone guard
     applies (guard applies to creations, not updates of live rows -
     src/db.ts:1033-1041).
6. **Per-row echo.** One line per row: `created` / `updated` / `unchanged` /
   `held (label, forgotten_at)`, the display discipline `remember` uses.

Flags: `--dry-run` (run every step except writes; print the same echo marked
`would create/updated/...`). Dry-run fidelity, both directions: since step
2's tombstone insert is a write, dry-run simulates it IN MEMORY - the
step-4 guard runs against the merged (local + simulated bundle) tombstone
set. The simulated set is the same set a real import commits, so a real
import never reports `held` where the dry-run printed `would create`, and
never prints `would create` where a real import would hold.
Import never deletes local rows, never touches non-global stores. The
import summary notes when the LOCAL locutus feature is disabled: imported
locutus rows are stored but `locutus_list` will not show them until the
feature is re-enabled (src/tool-defs.ts:1973).

**No live-duplicate guard, deliberately.** `remember` runs a similarity
check against LIVE entries before writing and asks on a near-duplicate
(src/tool-defs.ts:723-725). Import does not: merge-by-slug is the import
contract, and a bundle row whose slug differs from a local near-duplicate
lands as its own row. Rationale: import is mechanical and non-interactive;
a hold-style prompt mid-merge would break atomicity, and the primary use
case (a fresh install) has no live rows to duplicate. The user doc names
this so an import over a populated store is a known, chosen risk.

**Store creation:** import calls the `ensureStore` path before ANY insert
(the same call `remember` makes, src/db.ts:1049) - matchers precede entries
in the Phase B order and also FK to `stores(name)`, so the store must exist
before the first parent insert. The bundle carries
no `stores` table; 'global' is guaranteed by init (src/db.ts:576).

## 6. `user-model status`

- `thatch user-model status <file>`: bundle schema version, embedding model
  identity + dimension, row counts per family (entries, tombstones, dedup
  pairs, per-engine matcher/item/edge/provenance counts), source machine,
  created_at. A file that is not a readable bundle (missing, not sqlite,
  missing um_meta) gets the same clean-error treatment as export's manifest
  validation - a message, not a stack trace.
- `thatch user-model status` (no file): the LOCAL side of the same report -
  global-store row counts per family, local model identity, so the user can
  predict what export would take and spot a polluted global store.
- No `--json` flag initially; add when a consumer exists (YAGNI).

## 7. Registry placement

New file `src/cli/commands/user-model.ts` exporting a namespace Subcommand
with `children: [exportCmd, importCmd, statusCmd]` (namespace = Subcommand
with `children`, src/cli/types.ts:58-66). Registered in `REGISTRY`
(src/cli/registry.ts:16). Each child follows the `name` / `summary` /
`usage()` / `run(args, ctx)` contract; the dispatcher owns the db handle
(src/cli/types.ts:40-51).

## 8. Tests and QA

Unit tests (`tests/user-model-bundle.test.ts`, using the existing test
helpers/mock model pattern in `tests/mocks/`):

1. **Builder:** manifest-to-bundle round trip; family closure follows
   referenced items one-directionally (a shared matcher travels with its
   included items only, never pulling excluded siblings);
   unresolvable manifest rows are skipped and counted; branch-scoped
   entries excluded by default, included with the flag; memory dedup pairs
   dropped when one side is excluded; the three engine families' column
   sets still match (the shared `um_` shape drift alarm).
2. **Import tombstone-hold case:** local tombstone matches an incoming
   entry (hash arm AND cosine arm); row held, reported, not inserted. Plus
   the bundle-carried tombstone holding its own stale sibling; a held
   engine item leaves NO orphan matcher behind (its exclusive matcher is
   pruned and counted).
3. **Import re-embed case:** bundle with rows whose model differs from the
   local model (and a bundle carrying mixed per-row models); rows re-embed
   under the local model; search finds them afterward (asserts the
   db.ts:1218 failure is not reproduced); the guard's cosine arm works on
   re-embedded vectors; a bundle tombstone ALWAYS lands with embedding NULL
   (never ships a vector into the cosine sweep) and still holds via the
   hash arm.
4. **Counter-merge case:** local confirm_count=3, incoming=5 -> 5;
   reversed -> 5; text field takes the NEWER updated_at side whichever
   bundle holds it.
5. **Insert-if-absent case:** re-importing the same bundle twice is a no-op
   (unchanged echo, no duplicate provenance/edges); a bundle (a,b) against
   a local (b,a) dedup pair is the same row, not a second one.
6. **Schema gate:** unknown bundle version refused with the re-export hint;
   version 1 accepted; a row whose vector length disagrees with
   `um_meta.embedding_dim` refuses the bundle.
7. **Import atomicity:** a forced failure mid-merge (FK violation) leaves
   the local db LOGICALLY unchanged (same row sets, no echo lines) - not
   byte-identical, which no assertion on a WAL database can promise.
8. **Matcher closure respects curation:** an excluded item sharing a
   matcher with an included item does not re-enter the bundle; the shared
   matcher travels with only its included items.
9. **Export selection rules:** `--skip-curation` selects every global row
   of every family (branch entries still excluded without
   `--include-branch`); a locutus-disabled config selects ALL locutus rows
   wholesale; the export summary's promised contents are asserted
   (per-family counts, unresolvable count, model identity).
10. The `behavior_list` id-render prerequisite: existing tests asserting
   `behavior_list` output get updated in the same changeset (the render
   gains `(id: ...)`; a new assertion checks the id is present).

QA use case (`tests/qa/auto/uc-159-user-model-cli.ts` - uc-158 is the
latest today): export with `--skip-curation` in a sandbox store, assert
the bundle exists and `status` reports its counts; `import --dry-run` on a
second sandbox database, assert echo output; import, assert rows landed;
re-import,
assert `unchanged`. Registration: the use case needs its
`import "./uc-159-user-model-cli";` line in the leg's `index.test.ts`
barrel file (the mechanism tests/qa/README.md documents under "Adding a
use case"; the README's numbered list does not label this as "step 6").

Docs, all tiers and touch points:
- `docs/user/user-model-bundle.md` - what the feature does, how to export,
  import, inspect; the WAL warning (never share one live db file across
  machines); the honesty note that global is a convention, not a guarantee.
- `docs/dev/features/user-model-bundle.md` - the boundary table (section 1),
  builder mechanics, merge semantics, re-embed rule, file map.
- `docs/user/cli.md` - a `user-model` section alongside the other
  subcommands.
- `docs/user/skills.md` - the new curation skill's row in the skills table.
- `docs/dev/features/commands.md` - the new command file's entry (note: the
  file lives in docs/dev/features/, not docs/dev/ directly).
- `docs/dev/features/cli.md` - the per-subcommand registry table gets a
  `user-model` row (this is the dev-side command roster, distinct from
  docs/user/cli.md's user-facing section).
- `docs/dev/skills.md` - the shared-skill roster: the new registered skill
  gets a row there too.
- `docs/dev/features/memory-store.md` - the tombstone section gains the
  import note: imported tombstones always land with embedding NULL, and the
  bundle ships them NULL already (section 5 step 2).
- `docs/user/memory.md` - the deleted-memories-are-guarded section gains a
  line: an imported bundle's tombstones create guards too, and `thatch
  tombstones --clear` clears them like any local guard.
- `docs/dev/features/database.md` - a cross-reference row pointing at
  `docs/dev/features/user-model-bundle.md` for the bundle schema (the
  live-schema doc itself needs no change; bundle tables live outside it).
- Count touch points (README skill count, any list that hard-codes a
  number): per house rules, grep for stale counts after the change and
  replace hard-coded counts with references to the source of truth.
- `mise run lint-md` before committing doc changes (the house doc gate).
- The `behavior_list` id-render ripples beyond unit tests: QA use cases
  with output-text-dependent assertions (uc-026, uc-027, uc-028, uc-051,
  uc-052, uc-053, uc-054 - uc-051/052/053 use substring `includes` checks
  that an `(id: ...)` addition likely survives, but they get verified, not
  assumed) and the tool-defs behavior test block
  (tests/tool-defs-memory-prediction-behavior.test.ts, describe at :974
  through ~:1113) get updated in the same changeset.

## 9. Sequencing

Mechanically load-bearing order only:

1. Bundle schema + builder module + unit tests (no CLI surface; everything
   downstream imports it).
2. Curation skill file + registration in `loadSharedSkills()`, plus the
   `behavior_list` id-render prerequisite it depends on (section 2). The
   QA fixture's skill mirror is a MANUAL-refresh contract
   (tests/qa/README.md:79-83: a stale mirror passes silently while
   exercising nothing new) - sequencing step 6 includes the mirror
   refresh the README prescribes before running the QA leg.
3. `user-model status` (read-only; useful to verify bundles before import
   exists; its test surface at this step is unit-test fixtures, since no
   exporter exists yet).
4. `user-model export` (depends on 1, 2).
5. `user-model import` (depends on 1; the merge tests).
6. QA use case + both doc tiers (QA needs the CLI from 3-5; docs last so
   they describe the final surface).

## Deliberately out (decided; do not re-propose)

No two-way sync, no write-through mirror, no shared-location machinery, no
config surface for mirror paths. The bundle is a parallel thin structure with
its own tables and a schema version row - never the engines' tables. Version
numbers and release timing are absent from this plan by instruction.
