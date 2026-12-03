# Completion-sweep audit plan: v0.5.3 (4ff85f3) .. origin/main (2f28964)

Worker: anna-log-00041 (completion-sweep worktree). Coordinator: lrrr-of-omicron-persei-8-00037.
Revision 2 (post review round 1): uc-157 import blocker added, WAL/stranded-harness premises corrected, audit scope widened to all modified UCs and full tier coverage.

## Goal

Audit (not rubber-stamp) that tests, QA use cases, and docs for everything since v0.5.3 are current AND useful. Small fixes land in this worktree. Structural gaps get reported to the coordinator, not implemented. Gates before every commit: `mise run check` and `mise run qa-auto` green. No push, no land.

## The changeset (26 commits, verified via `git rev-list --count` + log)

1. Nudge anti-stacking prompts + host-aware upgrade remedies (fdf63f3, 7006e1d, a1dae51; QA uc-153 c104b35)
2. Undefined-env debris fix: guarded restores + dropUndefinedEnv, including the tests/qa/runner.ts hermeticity changes (404aaf6, e5a1f90 + gotcha)
3. Command-cores doc correction (docs/dev/features/commands.md, docs/user/commands.md)
4. PR #29 node-dist boot fix + refinement: skills find artifacts from import.meta.url, version-check fileURLToPath, artifacts-resolution doc (80e0051, 12a746f, 93a68bf)
5. Notify-test flake fix (59e70b0, explicit per-test timeout)
6. /thatch/coordinate command + thatch-coordinate skill (da022e5; QA uc-155)
7. Locutus engine + thatch config CLI (6ceeaf9..8bb1a1e, dc43b99; QA uc-154, uc-156; uc-059/uc-088 list updates)
8. Broadcast-wake fix: parented-session gates + prune (2f28964; QA uc-157 - file exists but NOT imported, see Step 0)

CORRECTED PREMISES (review round 1, verified by worker):
- The WAL readonly-open fix (042eeb1) is an ancestor of v0.5.3 - NOT in this changeset. The coordinator's brief listed it; the sweep treats it as out of scope and reports the discrepancy.
- "Stranded qa-harness fix" is not a separate commit; the runner.ts changes in range belong to item 2.
- Session-db changes in range (+65) are parent_id lookups from the broadcast fix (2f28964), not WAL work.

## Audit steps

### Step 0 (blocker fix, first): uc-157 is orphaned from the QA registry

tests/qa/auto/uc-157-broadcast-parented-skip.ts exists but tests/qa/auto/index.test.ts imports only uc-153/154/155/156 (lines 111, 130-132). Since bin/qa-run executes the barrel, uc-157 never runs. Fix: add the import, run `mise run qa-auto` to prove it passes.

### Step 1: Test spot-audit (usefulness, not presence)

Read each load-bearing test and judge: would it catch a real regression, or is it a smoke assertion?

| Surface | Files |
|---|---|
| Nudge tier injection + locutus arm rendering (unit) | tests/plugin-nudge-tiers.test.ts, tests/flush.test.ts |
| handle-now ordering (QA pins only; no unit pin exists) | tests/qa/auto/uc-121-nudge-snapshot-footer.ts, uc-076 |
| Version-check fileURLToPath (PR #29 refinement) | tests/version-check.test.ts |
| Bundle build-path guard | tests/packaging-bundle.test.ts |
| Locutus fire sites (runtime, plugin stage, sideband/hooks arm) | tests/locutus.test.ts, tests/sideband.test.ts, tests/plugin-entry.test.ts, tests/tool-defs-memory-prediction-behavior.test.ts |
| Broadcast parented gates + prune | tests/chat-store.test.ts, tests/chat-poller.test.ts, tests/plugin-chat-registration.test.ts, tests/session-db.test.ts |

Also: orphan sweep - grep tests/ for symbols deleted or renamed in the changeset; glance at tests/mcp.test.ts, tests/plugin-wrapup.test.ts, tests/tool-defs-catalog-session.test.ts for behavior drift (all changed in range).

### Step 2: QA registry audit

- uc-153..157 present AND imported (step 0 fixes the uc-157 gap).
- Numbering: zero duplicate UC numbers within the auto suite (128 unique). Five cross-suite collisions (uc-119, 122, 129, 130, 146: auto vs live files sharing a number) all pre-date v0.5.3 - report only.
- Feature coverage: every user-visible feature maps to a UC or a justified absence. Candidates: node-dist boot fix (install behavior - check coverage or justify), notify flake fix (test-only), env debris fix (test-infra - justify).
- Modified pre-existing UCs (11 in range: uc-005, 014, 059, 060, 088, 103, 106, 112, 120, 124, 141): confirm each still tests what its name claims after the remedy-text and hermeticity edits.
- docs/dev/features/qa-system.md and the QA tables: no hardcoded counts, reflects the current use-case set.

### Step 3: Docs audit

- Stale-phrase greps across README + docs/: "When convenient this session" (must be gone), `npm update @jeffober/thatch` without `-g` or host context (must be gone), "thatch-coordination remains directly loadable" (must be gone), any doc claiming commands share text with nudges (must be gone).
- Two-tier check per changeset feature, not per example: locutus-engine, coordinate command, cross-session-chat (both tiers changed in range), setup, cli, nudge-pipeline, opencode-plugin, database, sideband, commands - verify docs/dev/features/<feature>.md and docs/user/<feature>.md exist and match current behavior where both tiers are warranted.
- Skills-doc wiring: thatch-clear-writing/pr-description/ticket-description gained the locutus pre-draft query (c83ef2b); check docs/user/skills.md and docs/dev/skills.md mention it.
- Cross-reference claims: every doc-stated tool list, skill list, command list matches the source-of-truth arrays in src/ (src/tool-defs.ts, src/capabilities.ts, src/commands.ts, src/skills.ts) - grep the arrays, not other docs. No hardcoded counts in docs (per Jeff's standing preference).
- Gotchas: each docs/dev/gotchas.md entry added in range references real behavior in the named files (note: the WAL gotcha entry, if present, refers to pre-v0.5.3 code - verify it describes current behavior correctly regardless of when it landed).

### Step 4: Fix policy

- Wrong command, stale claim, missing prerequisite, missing barrel import, test pinning the wrong thing: fix in this worktree, gates green, commit (terse fragment titles, no AI attribution).
- Missing doc tier, structural redesign, feature-shaped gap: REPORT to coordinator, do not implement.

### Step 5: Closeout

- Summary over thatch chat to the coordinator: fixed / judged-fine / structural escalations + gate status. Include the two brief discrepancies (WAL fix pre-dates v0.5.3; stranded-harness not a separate commit).

## Open questions (none blocking the audit itself)

- None at revision 2.
