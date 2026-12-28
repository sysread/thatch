# Plan: store-resolution visibility (issue #36 follow-up)

Status: deep-mode refinement. Round 1: memory drift (in-session), cold read, seven
lenses (pattern/reuse, alternatives, hidden problems, safe-to-modify, archaeology,
evidence audit FAIL -> rerooted and folded, consistency audit FAIL -> folded), full
synthesis revision. Round 2: fresh reviewer - zero blockers, both audits PASS, five
should-fixes + four nice-to-haves folded. Round 3: fresh reviewer - zero blockers,
both audits PASS, three text-level should-fixes + two nice-to-haves folded (this
revision, per the reviewer's own close-out note). CONSENSUS - build.

## Problem

Issue #36: a user's retired store got silently written. Research (this session) showed
the code has no legacy fallback; remote-less repos get directory-derived stores. The
real gap is silence: when `detectRepo` resolves identity through a fallback (no origin
remote, not a git repo, deleted-directory cache row, or unknown), nothing anywhere says
which branch fired. The user finds out from a wrong store name in tool output after
rows have piled up.

Jeff greenlit two user-visible observability niceties (no routing changes):

1. A startup notice when the MCP server resolves identity off the remote path.
2. A `thatch doctor` finding reporting the resolved project store and how it resolved.

## Approach

### A. `detectRepoDetailed` (src/git.ts)

New export alongside `detectRepo`:

```ts
export type RepoDetectionMethod =
  | "remote"              // owner/repo parsed from the origin remote
  | "checkout-basename"   // main-checkout basename (git repo whose origin is absent
                          // OR whose origin URL does not parse - src/git.ts:255-262
                          // falls through to step 2 in both cases)
  | "directory-basename"  // cwd basename (not a git repo, bare/unresolvable, git
                          // missing from PATH (src/runtime-ops.ts:154-164), or the
                          // step-2 basename empty/literally "unknown" - src/git.ts:271)
  | "cache"               // repo_paths row served for a deleted directory
  | "unknown";            // nothing identifiable -> callers degrade to global

export interface RepoDetection { slug: string; method: RepoDetectionMethod; }

export async function detectRepoDetailed(cwd?: string, cache?: RepoPathCache): Promise<RepoDetection>
```

`detectRepo` becomes a wrapper returning `.slug` - one resolution path, no drift.
Every existing caller keeps working unchanged (7 production call sites, enumerated by
the alternatives lens: src/mcp.ts:204, src/runtime.ts:369, src/cli/context.ts:25,
src/cli/hooks.ts:79, src/cli/commands/hook-commands.ts:142 and :400,
src/opencode/v2.ts:828).

Implementation guards (from the safe-to-modify audit):

- `detectRepoDetailed` is the SINGLE execution path: `detectRepo` is
  `detectRepoDetailed(...).slug`, never detectRepoDetailed-calls-detectRepo-then-re-derives.
  Spawn counts are unpinned by tests, so a double-executing wrapper would pass the
  suite silently.
- The env-default chain is replicated identically
  (`cwd ?? CURSOR_PROJECT_DIR ?? CLAUDE_PROJECT_DIR ?? process.cwd()`, src/git.ts:252);
  only QA uc-102/uc-104 pin it.
- The empty-basename edge (trailing-slash directory: `dir.split("/").pop()` yields
  `""`, degrading to `"unknown"` at src/git.ts:285) reports method `unknown`, never
  `directory-basename`.
- While restructuring `detectRepo`, reword the ambiguous comment at src/git.ts:199-200
  ("Never called for the basename fallback"): the archaeology lens verified it refers
  to the directory-basename fallback (step 3), and a fresh reader parses it as step 2.

### B. Startup notice (src/mcp.ts)

Pure helper in src/git.ts (testable, no imports needed):

```ts
export function storeResolutionNotice(d: RepoDetection, dir: string): string | null
```

Returns null for `remote` (the normal case must not spam stderr). Otherwise the
UNPREFIXED sentence naming the store, the directory, and WHY the name is
directory-derived / cache-recovered / global-degraded. Wording rules:

- The `directory-basename` line stays NEUTRAL about the cause: "no git identity
  available for <dir>; using the directory-derived store <slug>". It must NOT say
  "not a git repository", because git missing from PATH throws the same way
  (src/runtime-ops.ts:154-164) and lands here - the diagnostic would be wrong in
  exactly the way issue #36 complains about. Same neutrality for
  `checkout-basename`: its cause is "no usable origin slug" (remote absent OR the
  URL does not parse - src/git.ts:255-262), not "no origin remote".
- The `unknown` line maps to the global store ITSELF ("using the global store"):
  the unknown-to-global mapping lives at the callers (src/mcp.ts:210,
  src/tool-defs.ts:74, src/cli/context.ts:26), so the helper cannot derive it from
  `RepoDetection` alone - it owns the wording.

The `[thatch] ` prefix is added
at the call site, matching the codebase convention: message builders return unprefixed
nullable strings and delivery sites add the prefix (src/mcp.ts:410, :413, :440, :603;
the closest shape precedent is `getUpdateWarning`, src/version-check.ts:344, consumed
at src/mcp.ts:437-440). The unprefixed return also lets the doctor detail (part C)
reuse the same wording without baking a stray prefix into doctor output. The
unknown-to-global mapping the `unknown` wording names lives at the callers
(src/mcp.ts:210, src/tool-defs.ts:74, src/cli/context.ts:26, src/cli/hooks.ts:83).

mcp.ts resolves identity via `detectRepoDetailed` and `console.error`s
`` `[thatch] ${notice}` `` when non-null (stderr is the established `[thatch]`
startup channel: src/mcp.ts:193, :298). Identity resolution happens exactly once per
server process - `detectRepo` runs at the top of `runMcpServer` (src/mcp.ts:204) and
the result is threaded into the single `CoreContext` as `defaultStore`
(src/mcp.ts:317-320) - so the notice prints at most once per process, never per
request.

Scope note (from the archaeology lens, evidence-backed): the notice prints in BOTH
MCP server modes - standalone (Claude Code, Cursor, opencode-when-configured-with-a-
spawned-server) and the Claude Code plugin's bundled server (`mode === "bundled"`,
gated at src/mcp.ts:265/:288/:314; bundled startup stderr is captured by Claude Code
and established practice, src/mcp.ts:298) - unconditionally after the :204 resolution.
The opencode in-process plugin regime resolves identity at src/runtime.ts:369 and
stays silent BY DESIGN: init-time console output inside opencode's TUI is invisible or
garbles the screen (src/debug.ts:4-9), so it is not a reliable delivery surface there
(runtime.ts does console.error elsewhere, but not at init-identity time). Plugin-regime
users get their visibility from the doctor finding (part C).
`THATCH_DEBUG` is not an alternative surface: it is opt-in, file-based, has no
identity tag (src/debug.ts:34-43), and src/mcp.ts never calls `createDebugLog`.

### C. Doctor finding (src/doctor.ts) - HELD until issue #35 lands

New finding in `commonFindings`, check name `project store`:

- `remote` -> verdict `pass`: `project store "<slug>" resolved from the origin remote`
- fallback methods -> verdict `info` with the same (unprefixed) wording the startup
  notice uses. Info is safe for scripted callers because `doctorExitCode` counts ONLY
  `fail` verdicts (src/doctor.ts:963-965); info and warn never move the exit code.
  Precedent for `info` in this section: the embed daemon's "disabled" branch.

Detail-string contract (contract of record: the issue-35 plan doc,
worktree issue-35-report-filing, docs/plans/issue-35-report-filing.md:44, pinned as
"single decision, applies everywhere"): the COLLECTOR (collectDoctorReport) shortens
the user's home directory to `~` in every part of the data it returns, BEFORE any
renderer or tool serializer touches it; renderers render as-is. (The desk's chat relay
described this as renderer-owned shortening; the pinned plan rule says collector-owned
- the pinned rule is the contract, and the desk has been notified of the divergence.)
Implementer-facing rule unchanged: write detail strings with RAW paths; do not
hand-shorten. Classic `thatch doctor` keeps absolute paths; report/tool output shows
~-shortened. WATCH ITEM: issue-35 is plan-stage only (worktree HEAD 7f2dc07), so this
contract is verified plan-to-plan; re-verify against implemented code before this part
un-holds. (The doctor's own current convention independently supports raw paths:
src/doctor.ts:173 embeds deps.dbPath raw.) HEAD pin refreshed after round-3: the
issue-35 worktree is at 8811ee7 (still plan-stage - every commit is a `plan:` commit;
the collector-owns-shortening rule is present in the current doc; its wiring bullet
moved from :147 to :154).

The `remote` finding's detail appends "(created on first write)" - a fresh clone has
no store rows yet, and "project store acme/widgets resolved from origin" printed
beside the database check's "(1 store)" would read as a false alarm without it.

Doctor must stay read-only: `detectRepoDetailed` writes `repo_paths` rows on success.
The doctor passes a read-only cache adapter built on an optional new
`DoctorDb.repoPathGet?` slice (`put`/`evict` are no-ops). The member is named
`repoPathGet` DELIBERATELY: ThatchDB already exposes exactly that member
(src/db.ts:2058, with `repoPathPut`/`repoPathEvict` beside it), so a real ThatchDB
passed by the doctor command (src/cli/commands/doctor.ts:55-60) satisfies the slice
structurally with zero wiring edits. A member named `repoPath` would match nothing in
ThatchDB and silently diverge production (always `unknown` for dead dirs) from tests
(carrying the slice, reporting `cache`). Cache semantics, precisely:

- A cache row SERVES only when it validates: `findValidRow` (src/git.ts:184-193)
  returns the first row whose main checkout is live and whose identity still agrees
  (`validateMainPath`, src/git.ts:148-182). A validated row for a deleted worktree
  directory yields method `cache` - that is the recovery case the cache exists for.
- Rows that do NOT validate are never served - `findValidRow` returns null and
  detection yields `unknown`. There is nothing to re-derive from: the cache is
  consulted only when the project directory itself no longer exists
  (src/git.ts:280-283), so steps 1-2 cannot run. `validateMainPath` splits the
  non-serving cases into `kept` (main checkout gone or spawn hiccup - TRANSIENT, the
  row STAYS: a re-clone may be in progress; src/git.ts:137, :149-159) and `evicted`
  (definitive: not a repo anymore, or slug mismatch; src/git.ts:161-181). The doctor's
  no-op `evict` only skips PERSISTING the definitive eviction - it must NOT change
  kept/evicted classification; the next real session persists evictions as usual.
- When the `repoPathGet?` slice is absent (old stubs, some tests), no cache is consulted
  at all - a deleted directory reports `unknown`, which is honest for a diagnostic
  that cannot recover identity without the cache. Existing DoctorDb stubs are inline
  `{ listStores, listChatSessions }` objects (tests/doctor.test.ts:33-34, 89, 262,
  274), none carries `repoPathGet`, so the absence path holds with zero test churn.

Detection runs against `deps.projectDir` explicitly (the dep already exists,
src/doctor.ts:74; no ambient env fallback), so doctor tests stay hermetic.

When C lands, also update the module-header section charter (src/doctor.ts:15-16
defines common as "the database and thatch's own version currency" - a `project store`
check extends that charter).

### D. Tests (before code, per the gate)

1. tests/git-integration.test.ts - new `detectRepoDetailed` cases:
   - In the `detectRepo` describe (live-dir cases): remote -> `remote`; no-remote
     repo -> `checkout-basename` (NOTE: the existing test named "falls back to
     directory basename when no remote" at :60-66 actually exercises step 2 - main
     checkout basename - because main == cwd in a plain repo; the new cases assert
     `checkout-basename`, not `directory-basename`); outside git -> `directory-basename`;
     trailing-slash directory -> `unknown`; live dir with a validating repo_paths row
     -> method is `remote` or `checkout-basename`, never `cache` (pins cache
     precedence for live directories).
   - In the worktree-deletion-recovery describe (it already has the cache fixtures:
     `git()` helper, `setupMainRepo`, `addWorktree`, `memoryCache` at :111-159):
     deleted dir with a validating recorded row -> `cache` (mirrors the existing
     deletion-recovery test); deleted dir with a row whose main checkout is gone ->
     `unknown` (pins the validation-fail skip); deleted dir, no row -> `unknown`.
2. New pure tests for `storeResolutionNotice` in tests/git.test.ts (same module under
   test, no git fixtures needed): one per method, `remote` -> null, and
   the returned string carries NO `[thatch] ` prefix (the call site adds it). The
   `unknown` case asserts the wording names the global store (the helper owns that
   mapping).
3. Boot-level stderr wiring test (safe-to-modify audit: without it the console.error
   call site is the only modified line with no regression net): extend
   tests/mcp-boot.test.ts to assert the notice appears on a fallback boot and is
   absent on a remote boot. Requires a small additive stderr-reader in
   tests/helpers/stdio-client.ts:45 (it spawns with `stderr: "pipe"` but never reads
   it). Existing boot tests set `CLAUDE_PROJECT_DIR` to a never-created dir
   (tests/mcp-boot.test.ts:34), so the notice fires in every current boot test - no
   existing assertion reads stderr, and the JSON-RPC contract is stdout-only. Sweep
   note: uc-163 spawns a server with a never-created `CLAUDE_PROJECT_DIR`, and uc-018
   creates its projectDir but never makes it a git repo - the notice fires in both
   (directory-basename); their asserts are includes-style on stdout/tool text, and the
   runner combines stderr into asserted output only for the live opencode harness
   (tests/qa/runner.ts:578 - plugin regime, no notice there), so they stay green.
4. tests/doctor.test.ts - fixture dirs (mkdtemp + git init, with/without remote);
   assert the new finding's check/verdict/detail for `remote`, `checkout-basename`,
   and `directory-basename`; no-cache absence path stays green for existing stubs.
   ADD a database-level read-only guard: assert the `repo_paths` row set is unchanged
   across a doctor run (the existing read-only test checks a filesystem sentinel only,
   tests/doctor.test.ts:498-502, and uc-145's step 4 checks planted files - the marker
   exact, the CLAUDE.md via `includes`, uc-145:100-105 - neither would catch an
   adapter accidentally wired to the real cache, where recordRepoPath's put would
   write rows during live-dir resolutions). HELD with part C until the issue-35
   changeset lands.

### E. QA use cases

- NOW batch: new tests/qa/auto/uc-170 (next free number; barrel-import it in the
  suite's index.test.ts or bun never discovers it) - boot `thatch mcp` from a
  remote-less fixture repo and assert the stderr notice names the directory-derived
  store; this is the NOW batch's user-visible-behavior QA coverage.
- HELD with part C: extend tests/qa/auto/uc-145-doctor-diagnostics.ts (the doctor's
  existing use case, verified present; it asserts output lines with `includes`, so an
  added finding line passes existing assertions) - run `thatch doctor` from a
  remote-less fixture repo and assert the `project store` finding names the
  directory-derived store. Grep the QA suite for count assertions touching doctor
  findings or common-section counts and update them if any exist (uc-145 asserts
  substrings, not counts; the full sweep happens when this un-holds).

### F. Docs (two-tier + README check)

- docs/dev/features/repo-identity.md: NOW-batch content - `detectRepoDetailed`, the
  method labels (including the unparseable-URL sub-case of `checkout-basename`), the
  startup notice and its server scope (BOTH standalone and bundled MCP server modes;
  the opencode in-process plugin regime stays silent by design), and the fact that
  resolution WRITES
  (`recordRepoPath`, src/git.ts:202-219; validation evicts, src/git.ts:154, 166-167,
  178-179) with the doctor's read-only adapter neutralizing that when C lands. Also
  in the NOW batch: the silent-resolver list (src/runtime.ts:369 plugin regime,
  src/cli/hooks.ts:79 per-prompt with a REAL cache - it persists rows AND evictions,
  src/cli/commands/hook-commands.ts:142 and :400, src/cli/context.ts:25, and
  src/opencode/v2.ts:828 which passes NO cache), the stale Source-files pointer
  fix (line 111 says bin/thatch owns defaultStore; it lives in src/cli/context.ts),
  and the docs/dev/features/cli.md:95 line documenting detectRepo's unknown-to-global
  degradation (candidate for a method-label mention).
  HELD-with-C content: the sentence naming the doctor finding as the second surface.
  The intro's "resolved once per process at init by `detectRepo()`" (line 6) gets the
  `detectRepoDetailed` mention in the NOW batch.
- docs/dev/features/doctor.md: add the `project store` check to the checks inventory
  (the table at :52-70). HELD with part C.
- docs/user/cli.md (resolution chain at :395-402, table row :418): the startup-notice
  note lands NOW, including that the notice recurs on every MCP server start by design
  (no dedup state) so it is not read as an error; the doctor-surface note is HELD with
  part C (single edit when C lands, so the section is written once against the final
  state).
- docs/user/doctor.md: verdict-legend samples (:22-34) are doctor-shaped; check
  whether the checks enumeration needs the new check. HELD with part C.
- Root README: verified prose-only on doctor (README.md:239-242), no check list or
  counts; nothing to update unless C's landing changes that. HELD with part C.
- Doc-sample rule (project policy): any documented CLI output sample that gains the
  new line gets the sample updated in the same changeset.

## Coordination gate

The desk (osgar-the-mimic-checker-00042) resolved the doctor collision on 2026-12-28:

- mervyn-of-the-pumpkin-patch-a0005 (issue #35, worktree issue-35-report-filing) is
  adding a `thatch doctor report` subcommand + MCP tool that WRAPS
  `collectDoctorFindings` - it does not rewrite the findings model, so an additive
  finding here is compatible with its wrapper.
- NOT changeset-disjoint (evidence-audit correction): issue-35's plan also edits
  src/mcp.ts (release-loop wiring at both db-holding call sites, outside the
  standalone gate; issue-35 plan doc :147). Insertion regions differ (~204 vs ~500+),
  so conflicts should be trivial, but a rebase on this branch is expected when #35
  lands. The desk sequenced A/B to proceed now and accepted that risk (desk chat
  2026-12-28).
- Sequence: parts A, B, their tests (D1-D3), the notice's QA use case (E's uc-170),
  and the docs now-batch proceed NOW. The doctor finding (C), its tests (D4), the
  uc-145 extension (E's held half), and the doctor-shaped docs (F holds) are HELD
  until mervyn's changeset lands on main, then added on the fresh base - a mid-flight
  wrapper landing under this changeset would force a rebase for nothing. The desk's
  review covers both changesets. Whether the branch lands as one changeset after C or
  A+B land first is the desk's call at review time.

## Non-goals

- No routing change: fallbacks still resolve exactly as today.
- No refuse-and-ask for remote-less repos (breaks legitimate local projects).
- No store rename/retire command (issue #34 owns that).
- No startup notice in the opencode plugin regime (src/runtime.ts:369): console output
  there is invisible or garbles the TUI (src/debug.ts:4-9); the doctor finding is that
  regime's visibility surface.
