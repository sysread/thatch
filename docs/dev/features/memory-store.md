# Memory Store

The memory store is thatch's core feature: a SQLite-backed store of memories with semantic search via local embeddings. Everything else thatch does — extraction, hygiene, nudges, predictions, behaviors — reads from or writes to this store.

## The sqlite compat layer

Every database file goes through `src/sqlite-compat.ts` (the node:sqlite
driver plan, docs/plans/node-sqlite-driver.md): a class exposing the
bun-shaped surface (`query`/`run`/`exec`/`transaction`/`close`) over
node:sqlite's `DatabaseSync`. No source file imports `bun:sqlite`; a
drift gate (`tests/no-v1-sdk.test.ts`) keeps it that way. The module
absorbs the engine deltas in one place - array params spread to
positional, `.get()` normalizes `undefined` to bun's `null`, the
constructor translates bun's `{ readonly: true }` spelling, transactions
return a callable wrapper that nests via savepoints, and lock errors are
normalized to code `SQLITE_BUSY`.

The same source runs under Node.js >= 22.13 and bun >= 1.4.2 (both ship
node:sqlite). Bun is not required at runtime: prepack bundles a
node-runnable `dist/` over the CLI dispatcher (`src/packaging.ts`'s
`bundleNodeDist`, node_modules externalized), and the `bin/thatch` sh
shim picks the runtime at each invocation - a probed node (its
`node -e 'require("node:sqlite")'` must succeed, and `dist/thatch.js`
must exist), then bun on PATH. The bundle step refuses output that
embeds the build machine's path: bun build turns `__dirname` and
`__filename` into string literals, so source code finds its files with
`import.meta.url` instead (the full failure modes and the rule are in
[gotchas.md](../gotchas.md)). Bun's runtime globals were ported to
node APIs in `src/runtime-ops.ts` (spawn,
spawnSync, sha256, which, sleep, stdin); the only bun-specific step left
is setup's mod bundling (`Bun.build`), which fails with a named error
under node. `Bun.SHA256.hash` parity is load-bearing: chat identities
are stored under that hex digest, and `tests/runtime-ops.test.ts` pins
the byte-identity of the node crypto path against bun's.

## What it does

The store persists memories keyed by label, scoped to a project store or the shared "global" store. Each memory is a labeled chunk of text an agent writes for a future session of itself to read.

- Stores memories keyed by label within a store. The store name is auto-detected from the git remote — the `owner/repo` slug — or falls back to `"global"` for cross-project knowledge.
- Semantic search via cosine similarity over BGE-small-en-v1.5 embeddings (384 dimensions, ~34 MB). The model runs locally and is lazy-loaded.
- Six tools: `memory_remember`, `memory_recall`, `memory_list`, `memory_show`, `memory_forget`, and `store_list`. All are defined in `src/tool-defs.ts`.
- Branch scoping. Memories can be scoped to a git branch for work-in-progress context, or left unscoped for project-wide knowledge. Branch-scoped memories are recalled alongside project-wide ones when the branch matches. An empty branch string is not a scope: `remember` coerces `""` to unscoped (git refnames are never empty), and renderers show any non-null scope so no scoping is invisible.
- Confidence grading on a 1–10 scale, stored per memory.
- Archived flag. Archived memories are long-term records excluded from search and hygiene by default. Pass `includeArchived: true` to surface them.
- Write-time duplicate detection. When a new memory is similar to existing ones (cosine ≥ 0.85), the save returns a warning listing the near-duplicates. The save always proceeds — the warning asks the agent to reconcile, never blocks.
- Asymmetric search. Query text gets a BGE-specific prefix for retrieval; stored passages get no prefix. This follows the BGE training convention for asymmetric search.
- Multi-model dimension check. Entries embedded by a model with a different vector dimension are silently skipped during search, not ranked. The `model` column is informational — dimension is the discriminator.
- Recall tracking. Each memory carries `recall_count` and `last_recalled_at`, stamped when an agent-initiated search returns it. The hygiene system uses these to detect stale memories.

## How it works

### Store detection

`src/git.ts` parses `owner/repo` from the git remote URL. The resolution chain is worktree-safe:

1. Parse `owner/repo` from `git remote get-url origin`.
2. Fall back to the basename of the git common dir (worktree-safe).
3. Fall back to the directory basename.
4. Falls back to `"unknown"` if none of the above yield a result.

The "global" store always exists — it is inserted at schema init (`INSERT OR IGNORE INTO stores (name) VALUES ('global')`). Store creation is implicit: the first `memory_remember` to a new store calls `ensureStore`, which creates it via `INSERT OR IGNORE`.

### Embedding model

`src/embeddings.ts` defines the `BgeEmbeddingModel` class.

- Model: `Xenova/bge-small-en-v1.5` — 384 dimensions, ~34 MB.
- Lazy-loaded via the `@huggingface/transformers` `pipeline("feature-extraction")` API. The first load downloads from Hugging Face Hub; subsequent loads use the cached model.
- Query prefix: `"Represent this sentence for searching relevant passages: "` — the BGE asymmetric search convention. Queries get the prefix; passages do not.
- Mean pooling and L2 normalization are applied via pipeline options.
- Output is a `Float32Array`.
- `THATCH_MODEL=mock` selects `MockEmbeddingModel`: deterministic vectors derived from the exact input text (query path includes the prefix), no download and no ONNX. Supported in production source so the spawned tiers (MCP server, embedding daemon, hook one-shots) can assert real vectors hermetically; the in-process test mock in `tests/mocks/embeddings.ts` shares the same derivation.
- The model can be overridden via the `THATCH_MODEL` environment variable.
- Backend: runs on onnxruntime-web's pure-JS/wasm runtime, the only
  backend (the onnxruntime-node native mode was removed after the Claude
  distribution review). Before transformers initializes,
  `configureBackend()` pins
  `globalThis[Symbol.for("onnxruntime")]` to onnxruntime-web, so sessions
  never run on the onnxruntime-node NAPI addon (the NAPI wrap finalizers
  that panicked Bun at process teardown, oven-sh/bun#34664, belonged to
  that removed backend). Wasm runs single-threaded and uses
  `device: "auto"` with an explicit `wasm` execution provider (the pin
  leaves transformers' device allowlist empty, so named devices throw).
- darwin/x64 fallback: onnxruntime-node ships no native binding for Intel
  Macs (an upstream packaging gap - it declares the darwin os with no cpu
  restriction, so the package installs and then throws at first import),
  and transformers' node build imports it unconditionally. Before the
  transformers import, `ensureOnnxNodeStub()` gates on
  `needsOnnxNodeStub(process.platform, process.arch)` and, only on
  darwin/x64, intercepts the `onnxruntime-node` specifier with an empty
  module: `Bun.plugin` (runtime `Bun.plugin` build.module) under bun,
  a `module.register` resolve hook registered from an inlined data: URL
  under node (a separate hooks file would not exist in the dist bundle).
  The stub is inert under the pin - transformers reads the native addon
  only in its unpinned fallback branch - it just keeps the static import
  from throwing. Ordering matters: the stub must register before the
  first transformers import, and `src/embeddings.ts:117` (inside
  `defaultPipelineFactory`) is the package's only runtime import site.
  Registration is process-global and permanent; the memo resets via
  `resetOnnxNodeStubForTests()`.
- Native-memory hygiene: each embed copies the vector out of the output
  tensor, then disposes the tensor; after 10 idle minutes the pipeline's
  ONNX sessions are released (an embed lazily re-loads). The plugin's
  `dispose` hook releases them at shutdown. All release paths are
  best-effort and never throw.

### The degraded-runtime boundary (model-load failure)

Under node (any version the launcher admits; probed on 22.22.2 and
24.22.2), onnxruntime-web's ESM build cannot load its wasm session (it
goes through a `blob:` URL the node ESM loader rejects), so the first
embed on a tool path throws. The boundary treats ANY throw from an
embedding call as the model being unavailable - no runtime sniffing.

- WRITE tools (memory_remember, prediction_update, prediction_delete,
  behavior_codify, behavior_feedback, behavior_delete, locutus_update,
  locutus_delete) wrap their embeds in `embedOrFail`
  (src/tool-defs.ts), which rethrows as `EmbeddingUnavailableError`
  (src/embeddings.ts) carrying one clean line: "the memory was not
  saved (...)", "the prediction was not saved (...)", and so on. There
  is no degraded write: a row stored without its vector can never be
  recalled semantically. The MCP server renders the line as an
  isError result; the CLI's remember catch passes the class through
  unwrapped (other throws keep its own wrapping).
- READ tools decide per surface. `memory_recall` catches the failure
  and falls back to `ThatchDB.lexicalSearch` (substring over label and
  content, branch and archived filters mirrored from the semantic
  path), with the warning line "embedding model unavailable under this
  runtime; lexical search only" riding in the result text.
  `prediction_query` and `locutus_query` have no lexical surface, so
  they return their calm "search is unavailable" line instead.
- The CLI splits along the same boundary (src/cli/commands/memory.ts):
  `search` degrades lexically, `remember` fails clean.

`THATCH_MODEL=fail` selects `FailingEmbeddingModel` (src/embeddings.ts),
a model whose load always throws - the hermetic stand-in that drives the
degraded-path tests (tests/mcp-embedding-degrade.test.ts,
tests/cli-search-lexical-fallback.test.ts) and QA UC-163 end to end.

### The shared embedding daemon

On Claude Code, every session runs its own `thatch mcp` process, and each
would otherwise load its own copy of the model (~1.6 GB warm RSS at 0.4.3;
issue #26 measured ~935 MB per session across 72 concurrent sessions on
0.3.5). Every embedding caller (the MCP paths, the opencode plugin, the
CLI one-shots) therefore shares ONE engine through a daemon:
`src/embed-daemon/` moves the model into one long-lived process per DB
path and model, and every caller keeps its session-scoped state (store
detection, branch scope, chat identity) and sends raw embed requests to
it.

- EVERY embedding caller - the MCP server, the opencode plugin, and the CLI one-shots - obtains its model from `resolveEmbeddingModel` (`src/embed-daemon/client.ts`), a `RemoteEmbeddingModel` implementing the same `EmbeddingModel` interface. The resolver memo is process-wide and keyed by (db path, model) - the scope the deleted `SharedModelPool` map had, plus the model component. The daemon is the sharing boundary: with the knob on, no caller process ever constructs a real ONNX model.
- THE ENGINE'S HOME IS RUNTIME-AWARE: the daemon spawns under a VALIDATED bun when one is on PATH (or `~/.bun/bin/bun` - the fixed-path fallback for GUI-launched processes), else under the caller's own runtime. The node path works because `defaultPipelineFactory` sets `ort.env.wasm.wasmPaths` to the installed onnxruntime-web's `dist/` (node-gated): node's ESM loader rejects onnxruntime-web's blob:-loaded glue, and file: URLs fix it at the root. The package root derives from the supervisor MODULE (walk up at most three dirs to a package.json) - never `process.argv[1]`, which in the opencode plugin regime is opencode's entry.
- The resolver is REMOTE-ONLY: when the daemon cannot serve an embed, the resolver raises `EmbeddingUnavailableError` and the existing degrade paths do their job (write boundary -> clean "not saved"; read paths -> lexical fallback). There is no in-process fallback to silently ride a blip. Failure posture is decision D4 of docs/plans/embedding-daemon-rethink.md - the decision table:

| # | State at embed | What happens |
|---|---|---|
| 1 | knob off | in-process model with the 10-min idle release; no socket contact |
| 2 | cooldown active | fail fast - no socket contact (a starved daemon gets no embeds); the error carries the failure that armed the cooldown, first line only |
| 3 | probe ok, model match | embed round trip; a served embed resets the failure counter |
| 4 | probe ok, model mismatch | fail with a one-time note; standard cooldown, no counter |
| 5 | probe fail, CONNECT REFUSED (ENOENT/ECONNREFUSED - the only class that proves no listener) | one spawn attempt; the spawning embed runs an EXTENDED 30s timeout (extended from the normal 2s embed timeout) while the fresh daemon loads |
| 5b | probe fail, UNANSWERED (hello/connect timeout, fd-pressure errno, error response, malformed hello - the timeout and the fd-pressure errno both fire against a listener that may be merely busy, and an error response means the daemon spoke: none of these proves it is gone) | bounded busy-wait: re-probe until the budget `probeBusyWaitMs` (6s default, `THATCH_EMBED_DAEMON_BUSY_WAIT_MS` overrides; measured from BEFORE the first probe, so the first probe is inside the window) is spent, each retry re-classified - an answer proceeds to row 3/4, a mid-wait refusal drops to row 5. Exhaustion arms the standard 60s cooldown WITHOUT spawning (an unanswered failure never proves the daemon is gone - a spawn would race a possibly-live lock holder) and WITHOUT a counter increment (a busy-alive daemon must never reach the 30-minute escalation of row 7 merely for being busy) |
| 6 | failure on the embed request itself, after the probe/handshake succeeded (timeout, error response, transport) | counter += 1; fail with the degrade error |
| 7 | after any failure | cooldown armed: 60s, or 30 MINUTES once three consecutive embed-stage failures - the starvation rule: 30 minutes matches the daemon's own idle-exit window, so the client fails fast long enough for the alive-but-broken daemon to die on its own (hello probes never re-arm the daemon's idle timer) and the next re-probe spawns a fresh one |

- The daemon itself self-exits after three consecutive embed-stage failures (D8) - protocol refusals never count, so a buggy client cannot kill the daemon.
- The cache dir is `/tmp/thatch-<uid>/thatch-<sha256(dbPath + "\0" + model)[:16]>` on unix (created 0700 by the daemon; `tmpdir()` where /tmp is missing or unwritable, and on Windows). The base deliberately does NOT use `tmpdir()`: a direnv'd nix develop shell gives every shell its own TMPDIR, and that once produced 18 daemons for one DB path, each holding its own lock - the single-owner lock is only single-owner within one TMPDIR base, so the daemon anchors on `/tmp`, which no shell can vary (`<uid>` scopes the dir per user on shared machines). The MODEL joins the hash because different THATCH_MODEL values are different vector spaces that cannot share a daemon. The sideband socket and version file keep `tmpdir()` because they are same-env by construction (hooks inherit their server's env); the daemon is the only cross-session actor.
- The spawned daemon's own stdout+stderr land in `embed-daemon.log` beside its socket: the supervisor creates the directory and truncates the file at every spawn attempt, so a daemon that dies at startup is diagnosable instead of silent. When the file cannot be opened the spawn still runs without it - the spawn never depends on the log being writable.
- The wire contract (`src/embed-daemon/protocol.ts`) is newline-delimited JSON: connect, hello (answered with model, version, pid - before any model load, so cold starts never fail), at most one embed, close. Vector length is opaque; the DB discriminates spaces by dimension.
- Idle release: the daemon runs its model WITHOUT the internal idle timer (its idle exit is the one release mechanism - the shipped daemon-era design value of 30 minutes); the model's 10-minute idle TTL is now opt-in, and only the knob-off branch opts in (an in-process model has no idle exit to rely on). The knob-off branch exists so the escape hatch keeps its meaning - and after the wasmPaths fix it works under node too.
- Lifecycle: the daemon's single-owner lock is SQLite's own - a `BEGIN EXCLUSIVE` transaction held for its lifetime on a dedicated `embed.lock.db` beside the socket (never on `thatch.db`, which would starve every writer). The kernel releases the lock when the holder dies, so there is no stale-lock path. A losing daemon exits 0 before touching the socket; the daemon idles out after `embedDaemon.idleExitMinutes` (default 30; `THATCH_EMBED_DAEMON_IDLE_MS` overrides) with no embed requests (hello never re-arms the timer), and disposes the model before every exit path (the dispose-before-exit contract; the Bun #34664 NAPI-finalizer panic that motivated it applied to the removed native backend). Clients never unlink socket files; the next daemon unlinks a stale one under the lock.
- Bundled (plugin-regime) sessions participate fully - they probe, connect, and spawn like standalone sessions. The bundled mode's founding rule (skip machine-shared state) applies to state with COLLIDING multi-writer semantics (sideband socket, version file); the daemon has single-owner semantics (the sqlite lock), so the exclusion does not apply.

### Write path (memory_remember)

```text
agent calls memory_remember(label?, content, opts) - label is derived from the content's first heading or line when omitted
  → model.passageEmbed("# label\n\ncontent")  →  Float32Array
  → db.findSimilar(store, embedding, { excludeSlug })  →  write-time collision check
  → db.remember(store, label, content, embedding, model.name, opts)
      one write-lock-first transaction (BEGIN IMMEDIATE) around everything below
      entry creation (bare save, or overwrite onto an absent label):
        tombstone check FIRST (see Deletion guards) → held on a match
        bare save onto an existing label → the "already exists" error (PK constraint)
      entry update (overwrite: true resolving to a live row):
        tombstone check skipped → upsert + clear stale dedup verdicts for that slug
  → return confirmation + warning if similar memories found
```

The tool prepends `# ${label}\n\n` to the content before embedding. The stored `content` column holds this full formatted text — it is the exact input that was embedded, so a future re-embed requires no reconstruction.

The `findSimilar` call is a write-time collision check with no telemetry. It excludes the slug being written (self-exclusion on overwrite). If it finds entries with cosine ≥ 0.85, the return value includes a warning listing them.

The save always proceeds. The warning asks the agent to reconcile — merge into one entry (overwrite + forget the other) or record that they are genuinely distinct via `dedup_mark_checked`.

On overwrite, the upsert clears stale dedup verdicts: any `dedup_pairs` rows referencing that slug are deleted, since the content change may resolve or create duplicates.

The transaction is write-lock-first (`BEGIN IMMEDIATE`, `forgetEntry`'s pattern): the lock is taken before the tombstone and entry reads, so two thatch processes doing label maintenance on one store serialize — one commits, the other re-reads fresh state under the lock and upserts — instead of racing a deferred read snapshot into a spurious busy failure the agent must retry its way out of. A busy error is caught onto the failure arm rather than thrown (a thrown remember would surface as a host tool error and drain the extraction buffer through the fail-open gate on unreadable output shapes).

The tool description carries the overwrite hygiene line — an overwrite replaces the entry's whole content; do not overwrite with placeholder or test text. Prompt-level guidance by design: a mechanical similarity floor would block a legitimate two-word correction exactly as well as it blocks junk (both are dissimilar to the old content).

### Deletion guards (tombstones)

Forgetting a memory means "deleted, and guarded" (ruled November 2026,
after a live incident: a deliberate forget was silently undone ~90
seconds later because the fact-extractor re-derived the deleted memory
from a buffered `thatch show` output and minted it back).

`db.forgetEntry` is transactional and write-lock-first: it takes the
write lock (BEGIN IMMEDIATE), reads the doomed row's content and
embedding under the lock, INSERT OR REPLACEs a `memory_tombstones` row,
then deletes the entry and its dedup verdicts. Tombstone before delete,
the chat subsystem's ordering for the same hazard class.

`db.remember` runs the tombstone check FIRST on entry-creation writes -
before the label checks and before `ensureStore` (a held write creates
nothing). A creation is held when the content hash matches exactly or
the embedding's cosine similarity against a tombstone embedding is ≥
0.90 (`MEMORY_TOMBSTONE_THRESHOLD`; higher than `findSimilar`'s 0.85
because a hold is heavier than a warning, and the asymmetry favors
matching: a false hold is visible and one-step recoverable, a false
miss silently undoes a deliberate forget).

Scope inversion (November 2026): the guard originally policed every
write path (`bd2872c`); it now governs entry creation only. A write
carrying `overwrite: true` that resolves to a live row at `(slug,
store)` is an update and skips the guard entirely — updating a live
record cannot resurrect a deleted one, and the deleted sibling stays
deleted. Three live reports drove the narrowing: a keeper restore, an
enriched correction, and a polarity-negating correction of live
siblings were all held by tombstones of deleted near-duplicates.
Deleting a near-duplicate plants a guard in the content neighborhood
the live sibling shares, and an embedding of a negation sits close to
what it negates — so on the overwrite path the guard's only observable
effect was holding legitimate corrections. Accepted cost: a deliberate
overwrite can carry deliberately forgotten content under a live label
without a hold. The create-path hold and the CLI un-guard remain the
deliberate-deletion defenses.

The check and the insert run inside remember's write-lock-first
transaction (see the write path above); a busy/snapshot error from that
wrapping is caught onto the failure arm rather than thrown (a thrown
remember would drain the buffer through the fail-open gate on
unreadable output shapes).

The held write returns `{ ok: false, error, held }` - the error field
carries the fully formatted `[held]` message (the `MEMORY_HELD_MARKER`
constant lives in `src/db.ts`, the emitter), which the tool execute and
the CLI emit verbatim. The message contains no `[saved]` marker anywhere
(the MCP queue's drain gate is inclusion-based) and names the guard's
label, the deletion date, and the un-guard command. `held` is metadata
for tests, never a formatting source.

The un-guard is CLI-only by design: `thatch tombstones --clear <label>
[store]` calls `clearMemoryTombstones`, which removes every content
generation's row for the (store, slug) and never touches entries.
`memory_forget` deliberately does NOT clear guards: in the coexist state
(a live entry plus a same-label tombstone from an earlier generation),
overloading forget would delete the live entry and still not re-admit.
The tool API stays special-case-free; forget's output contract is
byte-identical to before the feature.

Guards also arrive from outside the machine: the user-model bundle's
import lands the source's tombstones (embedding stripped to NULL - the
hash arm needs no vector) as insert-if-absent rows, so a deliberate
delete stays deleted on the receiving install (see
[user-model-bundle.md](user-model-bundle.md)). The import's live-row
guard re-runs `#findTombstoneMatch` semantics against the merged
(local + imported) tombstone set and reports holds with the same
`[held]` message; the CLI un-guard clears imported guards like local
ones.

Tombstones are permanent until cleared - no TTL (unlike
`chat_leave_tombstones`, which age out: those are leave markers for
never-reused session ids; these guard re-mintable content). Residual
blind spots, named: the guard is store-scoped like every other memory
surface, so a cross-store re-mint passes; a sufficiently different
paraphrase of deleted content passes (the threshold trade); and
pre-feature deletions wrote no tombstones.

### Accept-then-teach guards

Three memory-tool keys are schema-optional but required in practice:
`memory_remember`'s `content` and `memory_show`/`memory_forget`'s `label`.
When a call omits the key, execute returns a teaching message naming the
right parameter and, for show/forget, how to find exact labels
(`memory_list` or `memory_recall`, then retry with the label copied in
full) instead of the call dying at validation. When the call MISNAMES the
key, the near-miss reaches the guard (unknown keys survive host
validation: the MCP validator clone deep-passthroughs and the opencode
plugin's declared schema permits them), and the guard answers with the
correction: "you passed 'labels'; did you mean
'label'?" - teach-only, the misnamed key's value is never applied.
Optionality is what makes the teaching reachable: on the
opencode v2 host the plugin's zod schema is compiled to JSON Schema and the
HOST validates, so a key left in the schema's required array rejects the
call before any plugin code runs (the declared v2 schema permits unknown
keys for the same reason - see `docs/dev/mcp-parity.md`). A `[saved]`
output is what drains the
extraction buffer and completes claims (both the opencode hook and the
MCP-host queue gate on the shared `MEMORY_SAVED_MARKER` constant from
`src/tool-defs.ts`), so a teaching-only call never drains; a `[forgotten]`
output only bumps the child deletion metric. The gates are fail-open on
output shapes they cannot read, and the execute-wrapped Code Mode path
stays ungated (its code-scan cannot see results); the residual
false-positives and the full contract are in `docs/dev/gotchas.md`
("LLMs guess tool-call shapes").

### Miss suggestions (did-you-mean)

A `memory_show`/`memory_forget` miss against a stored label appends a
fuzzy suggestion line: `Did you mean "X"?` (or git's "one of these"
phrasing for several, max 3). Candidates are the labels of the SAME store,
archived included. The matcher (`src/fuzzy.ts`) is a restricted
Damerau-Levenshtein with git's empirically-derived weights (adjacent
transposition free, substitution 2, insertion 1, deletion 3) and a
length-scaled threshold; it is git-strict - when nothing is close, no
suggestion line is appended, and a far-off label never gets a fallback guess.

### Read path (memory_recall)

```text
agent calls memory_recall(query, opts)
  → model.queryEmbed(query)  →  Float32Array
  → db.recallWithTotal([repo, "global"], queryEmbedding, { branch?, limit })
      → db.searchWithTotal()  →  cosine scoring, sort desc, top-N (totalAbove = every scored row)
      → stamp recall_count + last_recalled_at on returned rows
  → return formatted results with scores (+ "top N of M scored memories" when the corpus outran the limit)
```

The tool layer hardcodes `[repo, "global"]` as the default search scope. Omitting the `store` parameter searches both. Passing a specific store searches only that store.

Entries with a mismatched embedding dimension are skipped during search — the `emb.length !== queryEmbedding.length` guard in `db.searchWithTotal()`. This handles the case where a different embedding model was used for older entries.

### Search vs. recall

Two methods, one scoring engine, different telemetry policy:

| Method | Telemetry | Used by |
|--------|-----------|---------|
| `db.search()` / `db.searchWithTotal()` | None | Prompt-aware recall nudge (see [nudge-pipeline.md](nudge-pipeline.md)) |
| `db.recall()` / `db.recallWithTotal()` | Stamps `recall_count` / `last_recalled_at` | `thatch_memory_recall` tool, CLI `thatch search` |

The distinction is deliberate. The recall nudge checks whether memories relate to a prompt — the plugin is looking, not the agent. Stamping telemetry on a nudge would inflate the "used recently" signal that hygiene reporting depends on. Only explicit agent-initiated recall stamps telemetry.

### Default recall scope

The tool layer hardcodes `[repo, "global"]` as the default search scope. This means a `memory_recall` call with no `store` argument searches both the project store and the global store. There is no way to search only the project store without the global store via the tool — pass an explicit `store` argument to scope to one.

### Archived memories

The `archived` column is an integer flag: `0` (default) is live, `1` is archived.

- `search()`, `findDuplicates()`, and the hygiene queries (`staleEntryCount`, `branchesInStore`) all filter `WHERE archived = 0`.
- To search archived memories: pass `includeArchived: true` to `memory_recall`.
- To archive: write with `archived: true`. To unarchive: write with `archived: false`.
- Updating an already-archived memory requires an explicit `archived` parameter. The guard prevents accidental unarchival — the caller must consciously pass `archived: true` to keep it archived or `archived: false` to unarchive it.

### Slug generation

`slugify()` converts a label to a slug: lowercase, whitespace to hyphen, Unicode letters and digits preserved. All-symbol labels fall back to a hash so no label ever maps to an empty slug. ASCII labels produce the same slugs as earlier releases.

The slug plus store name form the composite primary key: `PRIMARY KEY (slug, store)`.

### CLI access

The `bin/thatch` CLI reads the store, and writes one way: `thatch
remember` saves through the same `memory_remember` tool execute() the
agents use (see [cli.md](cli.md)):

| Command | Description |
|---------|-------------|
| `thatch stores` | List all stores |
| `thatch stores list` | Same listing, as a subcommand |
| `thatch stores rename [<old> <new>] [--force \| --dismiss <old>]` | Atomic store rename; bare, prints the drift diagnosis; `--dismiss`, deletes drift notices |
| `thatch list [store]` | List memory labels in a store |
| `thatch show <label> [store]` | Display one memory |
| `thatch forget <label> [store]` | Delete one memory |
| `thatch search <query> [store]` | Semantic cosine search (limit 10; `"all"` searches project + global) |
| `thatch remember <content> [flags]` | Save a memory (tool-equivalent write; `--label`, `--store`, `--branch`, `--confidence`, `--overwrite`) |

## Interactions with other features

- **Extraction pipeline** ([extraction.md](extraction.md)): the extraction sub-agent writes memories via `memory_remember`. The extraction buffer drains on any `memory_remember` call.
- **Deduplication** ([deduplication.md](deduplication.md)): `find_duplicates` scans stored memories for cosine-similar pairs. `dedup_mark_checked` records verdicts in the `dedup_pairs` table. Overwriting or forgetting a memory clears its dedup verdicts.
- **Hygiene** ([hygiene.md](hygiene.md)): staleness checks use `recall_count` and `last_recalled_at` to find memories nobody has read recently. Duplicate checks use cosine search. Orphaned-branch detection finds branch-scoped memories whose branch no longer exists.
- **Nudge pipeline** ([nudge-pipeline.md](nudge-pipeline.md)): the recall nudge uses `db.searchWithTotal()` — not `db.recall()` — to avoid inflating telemetry. The nudge fires when search results exceed the similarity threshold (default 0.55); when more than the top-5 shown list matched, the nudge says "Top 5 of M" instead of a bare count.
- **Prediction engine** ([prediction-engine.md](prediction-engine.md)) and **behavior engine** ([behavior-engine.md](behavior-engine.md)): these share the same embedding model but store vectors in separate tables (`prediction_matchers`, `prediction_predictions`, `behavior_matchers`, `behavior_behaviors`). They do not read from or write to the `entries` table.

## Source files

| File | Responsibility |
|------|---------------|
| `src/db.ts` | SQLite schema, CRUD for entries and stores, brute-force cosine search (`search` vs. `recall`), dedup verdict tracking, prediction and behavior tables |
| `src/embeddings.ts` | `BgeEmbeddingModel` (lazy-load, query/passage embed, mean pooling, L2 normalization), `MockEmbeddingModel` and `FailingEmbeddingModel` for tests, and `EmbeddingUnavailableError` (the write boundary's rethrow type) |
| `src/git.ts` | Detect repo identity (store name) from git remote; worktree-safe fallback chain |
| `src/tool-defs.ts` | Tool definitions — single source of truth for all tools, including the six memory tools |
| `bin/thatch` | CLI subcommands: `stores`, `list`, `show`, `forget`, `search`, `remember` |
| `src/memory-write.ts` | `thatch remember` input parsing (shell flags + stdin -> memory_remember's argument shape); the write itself stays in the tool |

## Key invariants

1. **No global mutable state.** Every module accepts dependencies explicitly. `ThatchDB` takes a path; `BgeEmbeddingModel` takes an optional pipeline factory; tools receive a `ctx` with `db` and `model`.

2. **Embedding is a separate concern.** `db.ts` stores and retrieves BLOBs and compares vectors handed to it. It knows nothing about embedding models — it never calls `passageEmbed` or `queryEmbed`. The tool layer is the bridge: it embeds, then hands the vector to the DB.

3. **Embedding spaces are discriminated by vector dimension, not model tag.** The `model` column is written on every save and returned on every read, but no code path filters or branches on it. Dimension mismatch is the only guard. This means a same-dimension model switch produces silently wrong cosine scores, while a different-dimension switch produces silently skipped entries.

4. **Store creation is implicit. The first `memory_remember` to a new store creates it. There is no explicit "create store" operation.** Renaming a store is explicit: `thatch stores rename` (src/db.ts `renameStore`) repoints every slug-bearing surface in one transaction - see [database.md](database.md#store-rename) and [repo-identity.md](repo-identity.md#identity-drift-the-ledger-and-the-notice).

5. **Default recall scope is repo + global.** The tool layer hardcodes `[ctx.defaultStore, "global"]` when no `store` argument is provided. This is intentional — cross-project knowledge in the global store is always searched alongside project-specific memories.

6. **The write-time similarity warning never blocks the save.** `findSimilar` returns a warning, `remember` proceeds regardless. The warning asks the agent to reconcile after the fact.

7. **`search()` records no usage. `recall()` stamps telemetry. This is deliberate.** The recall nudge (plugin checking relevance) must not inflate the "used recently" signal. Only agent-initiated recall counts as actual usage.
