# Intel Mac embedding fallback (GH #32)

Refinement status: deep mode. Cold read done (4 findings, all folded).
Memory-drift lens done in-session (all artifact memories CURRENT; one commit-SHA
correction applied). Seven lenses done (pattern/reuse, alternatives, pre-mortem,
safe-to-modify, archaeology, evidence, consistency). This revision folds in all
lens findings, including one blocker (node-runtime shapes) found by the
pre-mortem.

## Synopsis

`@huggingface/transformers@4.2.0`'s Node entry statically imports
`onnxruntime-node`, which ships no darwin/x64 native binding. On Intel Macs the
import throws at module load, before thatch's `configureBackend` pin can
matter, so every embedding feature fails: `remember` (exit 1), `search`
(lexical fallback), `memory_remember`, `memory_recall`, `locutus_query`.

Fix: gate on the broken platform (darwin/x64) and, before transformers' first
import, register a runtime module interception that replaces the
`onnxruntime-node` specifier with an empty stub - `Bun.plugin` under bun, a
`module.register` resolve hook under node. The pinned wasm runtime then does all
the work it already does on every other platform. Platforms with a shipped
binding never register anything: zero behavior change.

## Verified root cause

Confirmed at source, matching Martin's issue #32 reading exactly:

- `@huggingface/transformers@4.2.0` `package.json` exports map: `"node"` ->
  `dist/transformers.node.mjs` (import), `"default"` -> `dist/transformers.web.js`.
  Bun resolves the `node` condition, so under bun every import of the package
  specifier loads the node entry.
- `dist/transformers.node.mjs` line 7545: top-level
  `import * as ONNX_NODE from "onnxruntime-node"`. Static, unconditional.
- `onnxruntime-node@1.24.3` ships `bin/napi-v6/` bindings for exactly five
  platforms: `darwin/arm64`, `linux/x64`, `linux/arm64`, `win32/x64`,
  `win32/arm64`. No `darwin/x64`. Its package declares
  `os: ["win32", "darwin", "linux"]` with no `cpu` field, so install succeeds
  on Intel Macs and fails at first import.
- `ONNX_NODE` has exactly one use in the node entry (line 11554): the
  fallback backend selection when `globalThis[Symbol.for("onnxruntime")]` is
  not pinned. The pin thatch already performs makes the native addon
  unreachable for sessions; only the import itself kills darwin/x64.
- `src/embeddings.ts:117` is the only runtime import site of
  `@huggingface/transformers` in the codebase (`src/packaging.ts:134` mentions
  it in a comment about keeping that import external when bundling); every
  embedding flow passes through `defaultPipelineFactory`.

## Probe results (this machine: darwin/arm64, bun on PATH 1.4.5; project mise pins 1.4.2)

Probes live in `scratch/probe-web-entry.mjs` and `scratch/probe-stub-embed.mjs`
(worktree scratch dir; gitignored by convention). Summary:

1. **Web entry under bun does not work as-is.** The web build stubs
   `node:fs`, `node:path`, `node:url` at build time (`ignore-modules`
   directives at the top of `transformers.web.js`). Consequences:
   `IS_FS_AVAILABLE` is false, so `env.useFS`, `env.useFSCache`, and
   `env.cacheDir` are inert; there is no `FileCache`; local model loading is
   impossible; and downloads throw `"Unable to get model file path or
   buffer"` because the node-env `return_path=true` path skips the buffer
   read (upstream `loadResourceFile`, same empty branch in both builds) and
   no cache layer exists to return the file afterward. Bun has no Cache API
   (`typeof caches === "undefined"`), so `env.useBrowserCache` is false too.
   Making the web entry work would require implementing a custom cache
   (`env.useCustomCache`) whose `match` returns a stored file-path string and
   whose `put` writes response bytes to disk - new cache code replacing
   transformers' own, only exercised on the broken platform.
2. **Bun runtime plugin stub works.** `Bun.plugin({ setup(build) {
   build.module("onnxruntime-node", () => ({ exports: {}, loader: "object"
   })) } })` registered before the import makes the full node entry load and
   a real embed run end-to-end on the pinned wasm runtime (384-dim output,
   norm 1.0, through the node build's own FS cache machinery). `ONNX_NODE`
   being empty is inert: with the pin, line 11554 never selects it.
3. **Upstream has not fixed the packaging.** `onnxruntime-node@1.30.0`
   (pinned by transformers 4.3.2) and `1.31.1` (latest) ship the same five
   `bin/napi-v6/` platform dirs, no darwin/x64. A version bump does not fix
   the bug.
4. **The bug spans transformers 4.x, and the stub covers both import
   shapes.** thatch declares `@huggingface/transformers: ^4.0.0` (since the
   initial commit `d421be2` - the spec was never bumped; 4.2.0 is just what
   bun.lock resolved from day one), so consumer installs outside the lockfile
   can resolve 4.3.x. In 4.3.2 the node entry still loads onnxruntime-node at
   top level, via `requireFromHere("onnxruntime-node")` (line 8498 of its
   `transformers.node.mjs`) instead of a static ESM import. The plugin stub
   intercepts BOTH the ESM import and a `createRequire` CJS require of
   `onnxruntime-node` under bun (verified in-session with a `bun -e` probe;
   the evidence auditor re-ran and confirmed it live), so the fix does not
   depend on which 4.x version resolves.

## Runtime shapes: what runs where (behavior matrix)

The launcher `bin/thatch` prefers node: row 1 execs `node dist/thatch.js`
whenever node >= 22.13 probes clean (`node:sqlite` resolves) and dist exists;
bun is row 2. The MCP server, CLI one-shots, and the embed daemon (which
re-execs the parent runtime, `src/embed-daemon/supervisor.ts:46`) therefore
run under node on typical installs. The fix must cover both runtimes.

| Platform x runtime | Before | After |
| --- | --- | --- |
| darwin/x64 + bun | import crash, all embedding dead | stub registered; wasm embed runs (probe-verified on the pinned bun 1.4.2) |
| darwin/x64 + node (any version the launcher admits, 22.13+) | import crash -> clean lexical degradation | stub passes the import; the wasm session then fails with the pre-existing onnxruntime-web blob:-URL ESM limitation ("no available backend found"; gate-probed on node 22.22.2 and 24.22.2 - the limitation is NOT node >= 24 only) and degrades cleanly to lexical. Identical UX to every other platform under node, where embeddings are degraded today (issue #31 lineage); the registrar is parity plus future-proofing for the day node's wasm path works |
| darwin/arm64, linux/*, win32/* + bun or node | wasm embed works under bun; lexical degradation under node (pre-existing) | unchanged: no interception registered |

The node rows are parity, not new capability: the plan claims darwin/x64 reaches
the same level every other platform has on that runtime, nothing more. (An
earlier draft claimed node 22.13-23 would run the wasm session, read from the
issue #31 comment's "node >= 24" boundary; the gate probe disproved it - the
blob:-URL failure hits node 22.22.2 too. The `FailingEmbeddingModel` comment in
src/embeddings.ts carries the same stale boundary; flagged to the desk.)

## Solution space

**(a) try-node-then-web at the import site** - as originally framed:
attempt the normal import; on the missing-binding failure, import the web
entry. Rejected in its literal form by probe result 1: the web entry cannot
load models under bun/node-env without a hand-rolled custom fs cache, and the
failure happens per-model-file at runtime, not at import. The viable variant
is web entry + custom cache, which is strictly more new code than the
recommended fix and replaces proven machinery with new machinery on the one
platform nobody can test in CI.

**(a') PLATFORM-GATED MODULE INTERCEPTION (recommended)** - when
`process.platform === "darwin" && process.arch === "x64"`, register the stub
interception (Bun.plugin under bun, module.register loader hook under node)
before transformers' first import; otherwise do nothing. An earlier draft of
this plan gated on an `existsSync` check of the binding path instead; the
pre-mortem lens refined it away: the stub is inert whenever the pin holds
(ONNX_NODE's only use is the unpinned fallback), wasm is the only backend
since `59df46d` so no native fallback exists to preserve, and the
path-resolution variant carried the `../..` trap, a `resolve()`-throw failure
mode, and layout drift (pnpm/bun-isolated installs resolve dependencies from
inside their own trees, not the root package's). The platform gate is
deterministic, touches no filesystem, and has no new failure mode. Impact
profile matches the bar exactly: only darwin/x64 changes, from "crashes at
import" to "runs on wasm".

**(b) always-web** - rejected: downgrades every platform to a cacheless
fetch-only loader and violates the impact bar.

**(c) upstream version bump** - rejected: no shipping onnxruntime-node has
darwin/x64 (probe result 3). Worth an upstream issue report (Jeff's call; the
README still claims macOS x64 CPU support), but thatch cannot wait on it.

Install-time alternatives (dependency `overrides`, patched dependencies,
bunfig preloads) were weighed by the alternatives lens and rejected: they are
platform-blind (every install gets the stub) or need the same platform gate
plus config-file surface, and they move the behavior out of the code into the
lockfile.

## Recommended change (mechanics)

All in `src/embeddings.ts` unless noted.

1. **Decision helper** (pure, exported for tests):
   `needsOnnxNodeStub(platform: string, arch: string): boolean` - true only
   for darwin/x64. No fs, no resolve, no environment reads beyond the
   injected arguments.
2. **Bun registrar** (exported for tests, injectable registrar):
   `registerOnnxNodeStubBun(register = (p) => Bun.plugin(p))` - registers
   `Bun.plugin({ name: "onnxruntime-node-stub", setup(build) {
   build.module("onnxruntime-node", () => ({ exports: {}, loader: "object"
   })) } })`. Guarded by `typeof Bun === "undefined"` no-op, following the
   existing pattern at `src/setup.ts:682-686`.
3. **Node registrar** (exported for tests, injectable register call):
   `registerOnnxNodeStubNode(register = (spec, parent) =>
   module.register(spec, parentURL))` - registers a resolve hook that
   short-circuits the `onnxruntime-node` specifier to an empty module
   (`data:text/javascript,export default {}` with `shortCircuit: true`), so
   the missing `.node` file never enters resolution. The hook-registration
   module is registered **from an inlined data: URL**, not a file on disk:
   `bundleNodeDist` inlines first-party src into the single
   `dist/thatch.js` (`packages: "external"` covers only node_modules), so a
   separate hooks file would not exist at runtime. Verified live on node
   24.22.2 and 22.24.0: `module.register` hooks DO intercept a bare specifier
   inside the static-import graph of a subsequent dynamic
   `import("@huggingface/transformers")`, and a data:-URL resolve-hook stub
   loads cleanly. `module.register` does NOT intercept a `createRequire` CJS
   require (verified negative); `module.registerHooks` (present on 22.15+)
   does, but a CJS stub must be a real `.cjs` file (the CJS loader cannot
   read data: URLs). Since the published package ships an
   `npm-shrinkwrap.json` generated from bun.lock at prepack
   (`scripts/prepack.ts:99-101`, `publish.yml:129`), every shrinkwrap install
   gets transformers 4.2.0, whose node entry is pure ESM - `module.register`
   alone is sufficient there. registerHooks-with-a-file stub is optional
   defense-in-depth for non-shrinkwrap installs only; implement it only if
   cheap, and guard its presence (`typeof module.registerHooks ===
   "function"`) since the launcher floor admits node 22.13/22.14, which
   likely lack it (boundary unverified; verified present on 22.24.0 and
   24.22.2). Also record in the dev doc that `module.register()` returns
   undefined - ordering rests on empirical verification (probe-verified on
   node 22.24.0 and 24.22.2), not a spec guarantee.
4. **Wiring** (exported for testability, per the safe-to-modify lens):
   `ensureOnnxNodeStub(platform, arch, { registerBun, registerNode })` -
   checks `needsOnnxNodeStub`, dispatches to the right registrar for the
   runtime (`typeof Bun`), memoized once via a module-level flag, with
   `resetOnnxNodeStubForTests()` clearing the memo (mirroring
   `resetBackendForTests` at `src/embeddings.ts:110-113`, whose comment
   documents the shared-test-process hazard this pattern exists for).
   `defaultPipelineFactory` calls it before `await configureBackend()` /
   `await import("@huggingface/transformers")`. The ordering invariant is
   verified at source (single import site, root-cause section above); if
   embeddings.ts ever gains a second import site, the wiring must move to
   cover the earliest one.
5. **Pre-flight, not try/catch-retry**: a failed dynamic import may be cached
   as failed by the module system; registering before the first import is
   deterministic. If the gate somehow misses, the error surfaces exactly as
   today - no new failure mode.

## Test surface (design; implementation lands with the code change)

- `needsOnnxNodeStub`: true for darwin/x64; false for darwin/arm64,
  linux/x64, linux/arm64, win32/x64, win32/arm64 (table-driven).
- Registrar tests with injected fakes: `registerOnnxNodeStubBun` asserts the
  plugin shape and the `typeof Bun` no-op (Bun mocked absent);
  `registerOnnxNodeStubNode` asserts the resolve-hook registration is made
  with the hooks-module URL and the parent URL; both respect the once-memo,
  and `resetOnnxNodeStubForTests()` restores it between cases (the
  shared-process hazard documented at `src/embeddings.ts:102-109`).
- `ensureOnnxNodeStub` dispatch test: bun runtime -> Bun registrar; node
  runtime -> node registrar; healthy platform -> no registration.
- No test registers the real interception: `Bun.plugin` and
  `module.register` are process-global and permanent, and would poison later
  imports in the shared test process. The stub+import combination is proven
  by `scratch/probe-stub-embed.mjs` plus the evidence auditor's live rerun;
  Martin's Intel Mac is the live-fire check after release (Jeff's rule: no
  e2e). NOTE: the probe script computes the old one-level-up binding path and
  prints `exists: false` - cosmetic, since it forces the stub; fix the print
  when the script is next touched.
- **QA use cases: no change**, stated explicitly: the behavior change is
  invisible off darwin/x64 (no registration anywhere else), so no
  `tests/qa/` use case can exercise it without an Intel Mac; the QA
  requirement is discharged by this statement plus the live-fire plan.
- **Gate additions (run at implementation time):**
  - `scratch/probe-stub-embed.mjs` under the project-pinned bun 1.4.2 (mise):
    DONE, PASS - full embed through the stub, 384-dim, norm 1.0. (CI's only
    bun leg is 1.4.2, `.github/workflows/ci.yml:19`; an earlier draft and
    project memory said 1.3.14 + 1.4.2, which is dropped policy per the
    workflow's own comment.)
  - Node-side probe (shipped `ensureOnnxNodeStub`/`registerOnnxNodeStubNode`
    bundled for node, then dynamic import through transformers): DONE -
    hook intercepts the import on node 22.22.2 and 24.22.2; the wasm session
    then fails with the pre-existing blob:-URL limitation on BOTH versions
    (see the corrected behavior matrix). The node floor 22.13 itself was not
    installed here; 22.22.2 is the nearest available.
  - Bun's runtime-plugin subsystem has upstream churn (oven-sh/bun#40397),
    though its repro shows `onResolve` failing where this plan's
    `build.module` exact-specifier mechanism works - the probe is cheap
    insurance against a silent non-interception on the pinned runtime, which
    would leave the fix inert exactly where it is needed.
- Existing embeddings tests stay green unchanged. Scope correction from the
  safe-to-modify lens: they do NOT execute `defaultPipelineFactory` (every
  `BgeEmbeddingModel` test injects its own factory,
  `tests/embeddings.test.ts:175-197`); their value here is guarding the pin
  tests and process-global symbol hygiene (`:479-517`), which the change must
  not disturb.

## Docs two-tier

- `docs/user/setup.md`: the note lands in the existing "Limitations" section
  (~lines 403-425; embedding-model bullet at ~414-419) - darwin/x64 runs the
  embedding model on the wasm runtime (native binding unavailable upstream);
  under node >= 24 all platforms degrade to lexical search (pre-existing,
  issue #31 lineage).
- `docs/dev/features/memory-store.md`: the "Embedding model" section
  (~lines 64-121, already documents `configureBackend` and the wasm-only
  backend) gains the interception mechanism, the pre-flight order guarantee,
  the process-global-registration note (host-lifetime scope, confined to
  darwin/x64, no other consumer of the specifier in any thatch or opencode
  graph - grep-verified), and the upstream gap reference. Two precision notes
  for that doc: (1) the platform gate is platform-based, not capability-based
  - if upstream ever ships a darwin/x64 binding, revisit the gate, since the
  stub would shadow a real backend if the wasm-only architecture ever changes;
  (2) the node >= 24 surfaced error is transformers' wrapped "no available
  backend found" (no `.code` property); `ERR_UNSUPPORTED_ESM_URL_SCHEME` is
  the underlying loader error. The module-table row at
  `docs/dev/README.md:138` may need a sentence.
- Root README: no platform or install-support list exists (grep-verified);
  per the plan's own conditional, README stays untouched.

## Acceptance criteria mapping (issue #32)

The stub path removes the blocking failure (the module-load crash) on both
runtimes. Full verification of Martin's first three criteria (`remember`
exits 0, semantic search works, plugin tools work) is Martin's Intel Mac, the
live-fire check after release (Jeff's rule: no e2e) - the plan claims the
blocker is removed, not that the criteria are verified. Under node runtimes
the outcome is clean lexical degradation on every platform (pre-existing
onnxruntime-web blob:-URL limitation, issue #31 lineage; gate-probed), so
criteria 1-2 hold for bun-run installs; the opencode plugin host is bun, which
is where Martin's plugin tools run. Criterion 4 (regression test) is met at
the decision/dispatch level: the simulated broken platform lives in the
`needsOnnxNodeStub` and dispatch tests. The import-level failure cannot be
automated cross-platform without registering the process-global interception
in the shared test process, which the suite cannot safely do; this limitation
is stated, not hidden.

## History and intent (archaeology lens, evidenced)

- The wasm pin was introduced 2026-09-10 in `78ab2c1` ("run ONNX on wasm
  backend by default to avoid Bun NAPI exit panic"); the companion `5160adc`
  (2026-09-09) added session disposal with the fullest statement of the
  mechanism (NAPI wrap finalizers panic Bun at teardown, oven-sh/bun#34664).
- The native backend was removed 2026-11-23 in `59df46d` ("drop the native
  embedding backend; wasm is the only backend"); commit `f3065a2` is a
  dangling duplicate object of the same commit - cite `59df46d`. (Project
  memory corrected accordingly this session.)
- No PR review trail exists for either change (direct commits on main); the
  choice of `Symbol.for("onnxruntime")` as the injection mechanism has no
  recorded rationale beyond the in-code mechanism description - unknown, not
  enough detail available.
- Issue #31 (closed) established the node >= 24 wasm degradation and the
  `FailingEmbeddingModel` machinery; issue #32's body is the sole record of
  the Intel failure (zero comments).

## Risks / pre-mortem notes (post-lens disposition)

- **Node-runtime shapes (was the blocker):** resolved by the two-registrar
  mechanics above; the behavior matrix section records exactly what each
  shape gets.
- **Wasm-under-node regressions on healthy platforms:** the pre-mortem sweep
  found none. The platform gate cannot fire on a platform with a shipped
  binding; even a hypothetical wrong registration is inert under the pin (it
  would take a second independent failure - the `configureBackend` catch at
  `src/embeddings.ts:95-97` leaving the symbol unpinned - to matter). No path
  math remains to misfire.
- **Bun.plugin vs `Bun.build`** (`src/packaging.ts:166`, `src/setup.ts:691`):
  inert by construction - `bundleNodeDist` externalizes all packages
  (`packages: "external"`) and the mod bundle graph is node-free by rule
  (`src/claude-plugin/mod.ts` header). The gate mandate stands: run
  `mise run check` and the packaging path (`thatch setup`) during
  implementation.
- **Process-global interception in the opencode host:** confined to darwin/x64
  hosts where embedding is already broken; documented in the dev feature doc
  (including the one-time hooks worker thread `module.register` spawns per
  process under node). No other consumer of the `onnxruntime-node` specifier
  exists in the thatch graph (grep-verified) or the opencode host's source
  tree (grep-verified against /Users/jeff.ober/dev/opencode packages, 0
  matches). If a registrar ever throws on darwin/x64, the throw lands in the
  existing degraded boundary - but scope that correctly: read paths
  (`search`, `recall`) fall back to lexical search, while write paths
  (`remember`) surface `EmbeddingUnavailableError` with a clean "not saved"
  error and nonzero exit (`tool-defs.ts:92-108`) - degraded, not crashed, and
  the same surface a failed import hits today.
- **Bun version churn:** gate addition above (probe under the pinned 1.4.2;
  1.3.14 optional, no CI leg).
