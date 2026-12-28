# Plan: Bundled report-filing skills, `thatch doctor report`, and the release-notification loop

Implements sysread/thatch issue #35 (martinlocklear, filed 2026-12-26), as converged with Jeff on 2026-12-28. Refined 2026-12-28 through the deep-mode loop: cold read, seven lenses, one consolidated revision. Verification baselines: research ran against 766c880 (v0.7.6); the sync-surface and citation claims below were re-verified at 0bb67f5 and again during the lens pass at e21c5ce - the later baselines supersede the earlier for any overlap.

Terminology, pinned: **doctor report output** is the artifact produced by `thatch doctor report` / the `thatch_doctor` tool. A **filed report** is the GitHub issue the skills help file. The **registry** is the local record of filed reports.

## Goal

Three things, in one changeset:

1. Two bundled skills that walk an agent session through filing a well-formed bug report or feature request about the thatch plugin itself, with a privacy allowlist, a consent gate, and a local record of what was filed.
2. `thatch doctor report`: a subcommand that prints the full doctor findings plus an environment fact sheet (runtime, OS, install shape, env knobs, allowlisted config projection), with paths shortened everywhere. A shared `doctor` tool exposes the same data to LLMs, because the thatch CLI is not on PATH in every install shape.
3. A release-notification loop: reports filed through the skills are recorded locally; a daily background check combines two signals (release-body references and filed-issue state) and notifies locally through the standard gated notification path when a release likely shipped a filed report.

## The ask, in Martin's words

"An official bundled skill that walks an agent session through capturing, formatting, and filing a well-formed bug report or feature request about thatch - and then closes the loop by notifying the user locally when a later release ships something from a report they filed."

## Decisions Jeff made (binding)

- `thatch doctor report` is a subcommand, not a binary flag. Bare `thatch doctor` keeps running today's check unchanged.
- Two separate skills, not one conditional skill: `thatch-report-thatch-bug` and `thatch-request-thatch-feature`. The doubled target is deliberate: no LLM should mistake them for general bug-filing skills for other software.
- Feature requests carry the environment and targeted harness(es) too.
- Feature requests do NOT contain a proposed approach or acceptance criteria. They document the unmet need (THE GAP) and may brainstorm the user-facing / LLM-facing INTERFACE only. The maintainers answer ambiguities in issue threads.
- Bug reports open with `SYNOPSIS` (not `BUG SYNOPSIS`).
- Both skills instruct the agent it MAY arm a watcher on the filed issue, but must ask the user first.
- Sanitized config ships in the report as a hardcoded allowlist projection, never as scrubbed raw config.
- The doctor tool is required because the CLI is not hands-off on PATH in every install shape (setup offers the PATH link interactively; opencode plugin-only installs never link it - src/cli/commands/setup.ts:395-423, verified).

These decisions deviate from the issue's own text in three places (subcommand vs flag, template pruning, keyword-matching deferral). They are recorded only in this plan and the eventual PR description; the issue thread has no comments.

## Design

### 1. The fact-sheet collector (src/doctor.ts)

New exported function `collectDoctorReport(deps)` beside `collectDoctorFindings` (which is exported at src/doctor.ts:957 and consumed by src/cli/commands/doctor.ts:9,55; its `DoctorDeps` injection idiom at :66-100 is the shape to follow). The new collector takes the same injectable deps plus a module-path or install-shape input, and returns:

- `findings`: the `collectDoctorFindings` output.
- `env`: thatch version (package.json), OS + arch (process.platform / process.arch), JS runtime (bun vs node and version), install shape, DB presence. Install shape draws on THREE existing sources, not a new heuristic set: the plugin-cache root classification in src/cli-bin.ts:29-49, 98-112 (covers `opencode-plugin`), `checkSetup().scope` as consumed at src/mcp.ts:434-436 (covers npm-global vs npm-local), and NEW heuristics only for the two shapes no existing source distinguishes: `nix` (store-path prefix) and `dev-checkout` (a git worktree/checkout layout). The doctor report uses its OWN widened type (`DoctorInstallShape`) rather than extending the shared `UpdateInstall` union (src/prompts.ts:1079): widening the union bleeds into `updateRemedyText`'s fall-through (src/prompts.ts:1105-1114), whose npm-update advice is wrong for a nix shape, and into the case table at tests/version-check.test.ts:218.
- `knobs`: the `THATCH_*` knobs and their call-time values via `renderEnvKnobs(env)` (exported at src/env-knobs.ts:197, env injectable for tests).
- `config`: the allowlist projection. The v1 allowlist is `["notifications", "environment"]`. The projection renders `renderNotificationSection` (exported at src/config.ts:312) and `renderEnvKnobs`, assembled the way both existing consumers assemble sections (CONFIG_SECTIONS plus the presentation-only "environment"; see src/tool-defs.ts:2237-2258 and src/config-cli.ts:112-124). The collector receives the loaded config through deps (`loadConfig` called with the explicit path, as src/config-cli.ts:156-161 does) - never a bare `loadConfig()` inside the collector. The projection OMITS the `file: <path>` footer. Keys outside the allowlist never appear; adding a key is a code change to the allowlist, not a scrub.
- `provenance`: which process environment produced the values (the tool's host session or the CLI's shell), because knob values are read at call time and the two surfaces can legitimately differ - the motivating "notifications don't work" case.

**Path rule (single decision, applies everywhere):** doctor report output is the paste-target artifact, so the COLLECTOR shortens the user's home directory to `~` in EVERY part of the data it returns - findings, env, knobs, config - before any renderer or tool serializer touches it; renderers render as-is. (The collector, not the renderer, owns shortening: the doctor tool's JSON is collector output, so this is what keeps absolute paths out of the tool surface too.) No `shortenHome` helper exists (the nearest is `expandTilde`, the inverse, src/cli-bin.ts:301-305); a local helper follows the one-small-helper-per-module idiom. The classic `thatch doctor` check keeps its current output (absolute paths, local debugging) unchanged - the shortening applies to the collectDoctorReport path only. Residual identifying strings the shortening cannot cover (for example chat session names that findings can mention, src/doctor.ts:435,442) stay in the local output; for the POSTED text, the skills' pre-flight checklist treats them as machine-private.

Nothing in the collector posts anywhere; enforcement for posted PROSE lives in the skills. One known limit: `~`-shortening covers home-directory paths only; non-home absolute paths (for example `/opt/...`, `/etc/...`) survive it, which is acceptable because the consent gate shows the user the exact text and the skills' pre-flight checklist treats residual absolute paths as individually-approvable details.

### 2. The subcommand (src/cli/commands/doctor.ts)

`doctor` becomes a namespace Subcommand. This is the FIRST leaf-to-namespace conversion in registry history (session and chat were born as namespaces in 9da1310; user-model was born with children in 1c15b88); the mechanics are type-checked (`children?: Subcommand[]`, src/cli/types.ts:54-65) but the conversion precedent does not exist - flagged to Jeff in "Flags for Jeff" below.

- bare `thatch doctor` (no child token): classic check, unchanged output and exit codes. Deviates from the namespace precedent (bare session/chat print help) deliberately; run() special-cases `args.length === 0` by hand.
- `thatch doctor report`: prints the full doctor report output - findings first, then the fact sheet. Human-readable, pipeable, same color rules as today.
- `thatch doctor bogus` (unmatched child): the namespace convention is one `printCommandHelp(doctor)` call - the full page including the child listing to stderr, exit 1, no separate error line (src/cli/help.ts:118-121). Decided here so the implementer does not invent it twice.

Help pages regenerate from the registry (src/cli/registry.ts, src/cli/help.ts renders child listings at :88-107).

### 3. The doctor tool (src/tool-defs.ts)

New shared ToolDef `doctor` (public name `thatch_doctor` per opencodeToolName, `mcp__thatch__doctor` per mcpToolName - src/prompts.ts:1147-1148):

- No arguments. Returns the structured collector output as JSON.
- Shared (not opencodeOnly, flag defined at src/tool-defs.ts:449): it needs no host session context, so Claude Code and Cursor get it too. Its tool description states the cost: it runs subprocess probes and the embed probe can load the daemon model (src/doctor.ts:277-285), so it is not a cheap call.
- Project-scoped checks run against the tool context's projectDir on opencode; on MCP hosts they evaluate the server's spawn cwd, which can legitimately read "not detected" - the output includes the probed projectDir so a reader can tell.

Sync surface when adding a tool (verified at the tree; tests/tool-defs.test.ts and tests/plugin.test.ts no longer exist, and tests/tool-defs-memory-prediction-behavior.test.ts only does find-by-name - NOT a pin):

- tests/tool-defs-catalog-session.test.ts:15 - `TOOL_DEFS.length` count (currently 51)
- tests/mcp.test.ts:130 - `compileTools().size` (currently 34; the shared-name presence check at :91 auto-covers the new name)
- tests/plugin-entry.test.ts:66 - exhaustive sorted `thatch_*` name list
- tests/qa/auto/uc-059-tool-prefixing.ts:42+ - expected bare-name array
- src/prompts.ts:186 (`Tools:` line in systemPrompt) and src/prompts.ts:728 (bare-name array in mcpInstructions, shared by Claude Code and Cursor) are BOTH TEST-ENFORCED: the `Tools:` slice of systemPrompt is pinned by tests/tool-defs-catalog-session.test.ts:91-107 (every non-bundledOnly ToolDef must appear as `thatch_<name>`), and the :728 array by the same test file at :109-118 (every shared ToolDef must appear in mcpInstructions). A missed edit fails the gate loudly, not silently.
- docs: table ROWS naming tools if a doc enumerates them; docs/dev/mcp-parity.md and docs/dev/features/multi-host.md carry NO tool-count numbers today (verified), so no count bumps exist to make there.

### 4. The skills (artifacts/skills/)

Two new files, added to the name list in `loadSharedSkills()` (src/skills.ts:55-97). Unconditional; no type branching inside a skill. tests/setup-skills.test.ts is a bidirectional net (every .md registered, nothing extra, strict frontmatter, :265/:275/:639) - registration is mandatory by design, and `cleanupStaleSkills` would delete unregistered `thatch-*` dirs anyway.

Shared spine (same sections in both, worded once per skill):

- When to use / when NOT to use: only for the thatch plugin itself; never for opencode, other plugins, CLIs, or other software. Cross-reference `thatch-bug-intake` for the difference: that skill coordinates INBOUND triage for a maintainer; these file OUTBOUND reports about thatch, and both share the verify-then-file discipline (thatch-bug-intake already encodes "check the tracker for an existing issue, then `gh issue create -R <owner>/<repo>`").
- Verify-first: pin the installed version and gather the environment header via the `thatch_doctor` TOOL; fall back to the `thatch doctor report` CLI only when the tool is unavailable. Search open and closed issues for duplicates, and verify schema/behavior claims against the live install, marking claims verified-live vs assumed.
- Filing mechanics: `gh issue create --repo sysread/thatch` with the approved body (temp file, not argv). If `gh` is absent or unauthenticated, the skill STOPS at the approved draft and hands the exact text to the user to file by hand. The registry record is written only for reports actually filed: gh prints the new issue's URL only - the number and URL parse from it, and the title comes from the approved draft (the tracker assigns no title of its own).
- Privacy: two mechanisms, honestly labeled. The CODE surfaces (env facts, knobs, config projection) are allowlisted by construction. The POSTED PROSE is guarded by draft-time discipline (draft only from allowlisted material), a pre-flight checklist on the final draft, and the user's review of the exact text; that prose gate is instruction plus a human gate, not code, and the skill states the residual risk. Machine-private by default: memory content and derivatives (labels, slugs, confidences, hashes, embeddings), store names, session history and session names, file paths (already ~-shortened by the collector; the skill genericizes what prose adds), people. Fail-safe: unclassifiable content stays out.
- Consent gate: show the exact final text and target repo; post only on explicit approval.
- Disclosure line, ALWAYS appended and pinned: `Authored by AI using [thatch](https://github.com/sysread/thatch)` - the same attribution convention this project's agents use when filing reports on external repos, with the repo link. Not user-configurable in v1 (Jeff: the report always says an LLM filed it). The consent gate shows the footer as part of the exact text; it rides in the template's NOTES section.
- Registry record: after filing (section 5).
- Watcher offer: offer to arm `thatch_watch_create` on the filed issue - ask the user first, never auto-arm. On hosts without the watcher tools, say the user can arm one from an opencode session.

`thatch-report-thatch-bug` template:

```
SYNOPSIS
ENVIRONMENT            the doctor's report data via the thatch_doctor tool
                       (or `thatch doctor report` on CLI), plus
                       Harness(es): <opencode v2 / Claude Code plugin or
                       hooks / Cursor / standalone MCP> and which one
                       reproduces it
STEPS TO REPRODUCE
EXPECTED vs ACTUAL
EVIDENCE
NOTES                  related issues, disclosure line
                       (always: "Authored by AI using
                       [thatch](https://github.com/sysread/thatch)")
```

`thatch-request-thatch-feature` template:

```
SYNOPSIS
ENVIRONMENT            same header: requestor's environment and harness(es),
                       via thatch_doctor or the CLI
THE GAP                what need the current feature set leaves unmet; the
                       concrete situation, who hits it, what they do today
INTERFACE IDEAS        optional: the user-facing/LLM-facing surface the
                       requestor envisions; explicitly not a spec
NOTES                  related issues, disclosure line
                       (always: "Authored by AI using
                       [thatch](https://github.com/sysread/thatch)")
```

### 5. The registry (src/db.ts)

New table, idempotent DDL in `#initSchema()` beside its ~28 siblings (src/db.ts:298-711):

```
CREATE TABLE IF NOT EXISTS filed_reports (
  number INTEGER PRIMARY KEY,   -- upstream issue number
  url TEXT NOT NULL,
  title TEXT NOT NULL,          -- the tracker's public title
  filed_at TEXT NOT NULL
)
```

Accessors on ThatchDB: `recordFiledReport` (INSERT OR IGNORE by number - a re-file or retry after a partial run updates nothing and errors nowhere) and `listFiledReports`. Nothing else is stored; the registry never leaves the machine.

### 6. The release check (new src/release-reports.ts)

REROTTED after the lenses verified the data: every release body checked live (v0.5.1, v0.6.5, v0.6.6, v0.7.0, and v0.7.6 directly by the research pass; the v0.6.6 through v0.7.6 range again by the pre-mortem lens) is a bare auto-generated compare link with ZERO issue references, and issue-number references are RARE in commit messages - roughly 3-7% under any reasonable pattern (25 of 814 full-message matches at the round-2 re-check; the research baseline's "33 of 809" did not reproduce exactly and should be read as an order-of-magnitude, not a count). A match rule that reads release bodies for `#N` is a permanent no-op against today's data. The loop therefore runs on TWO signals:

- **Signal A (works today): issue state.** The daily check queries each registered issue's state (public API, read-only). When a registered issue is CLOSED, the user is notified that their report was closed; if a NEW release exists since the last check (releases/latest id greater than the last-seen id), the message says the release likely shipped it: "a new thatch release (vX) is out and your report #N is closed - it is likely in this release." Otherwise: "your report #N was closed by the maintainers."
- **Signal B (works once release bodies carry content): body match.** If the release body contains `#N` for a registered N, that issue is matched explicitly. To make Signal B real, this changeset ALSO changes how release bodies are composed: the body is produced by `.github/workflows/publish.yml:31` (`gh release create "$GITHUB_REF_NAME" --generate-notes` - verified; `bin/release` only bumps versions, tags, and pushes), so the edit replaces the `--generate-notes` body with generated notes PLUS a commit-subject section since the previous tag. Flagged to Jeff below as a scope expansion to CI, and a bigger edit than a one-liner.

Notification wording and lifecycle, pinned for BOTH signals (notify-once per issue, whichever signal fires first):

- Signal A, close without a new release: "your report #N was closed by the maintainers."
- Signal A, close with a new release: "a new thatch release (vX) is out and your report #N is closed - it is likely in this release."
- Signal B, body reference: "a new thatch release (vX) mentions your report #N."
- An issue enters `notified_issue_ids` at the transactional claim that fires its first notification from EITHER signal; entries are permanent. A body match suppresses the later close notification for the same issue (the release already told the user); a close notification suppresses nothing that was not already fired.

Shared mechanics (following src/version-check.ts's precedent where the scope check passes):

- `startReleaseReportCheck(deps)` with the module-level singleton guard (`activeChecker` pattern, src/version-check.ts:406-419) because opencode v2 reloads rebuild the runtime. Fire-and-forget; never blocks startup. The pattern includes the STOP half: `stopReleaseReportCheck()` is wired at the same teardown paths as `stopVersionChecker` (src/mcp.ts:525, :656 and src/runtime.ts:3214) or the daily timer survives reloads - the exact problem the singleton exists for.
- Wiring: BOTH call sites that hold a live db - src/runtime.ts:421 (opencode plugin) AND src/mcp.ts, OUTSIDE the `mode === "standalone"` gate (:500-503). The gate exists to protect skew detection from plugin-era writes (comment at :495-499); that rationale does not transfer, and standalone-only wiring would leave Claude-plugin-only machines - the exact install shape the doctor tool serves - with no loop.
- Daily cap + cursor state in its OWN single-row table, NOT `runtime_state` and NOT the tmp cache: `release_check_state (id INTEGER PRIMARY KEY CHECK (id = 1), checked_at, last_seen_release_id, notified_issue_ids)` following the filed_reports idempotent-DDL pattern. Two verified reasons `runtime_state` is wrong: it is documented as "Volatile plugin-runtime state" (src/db.ts:661-666), and the plugin's rehydration sweep DELETES unknown-kind rows from foreign pids at src/runtime.ts:1142 - the cursor would vanish at the next opencode restart, reset the daily cap, and re-notify for every registered closed issue (the exact failure the tmp design died of). The tmp cache is equally wrong: the tree's own regime-marker comment (src/version-check.ts:109-121) and divergent TMPDIR across shells. First-run seeding: the FIRST run with no state row seeds `last_seen_release_id` from `releases/latest` and notifies NOTHING, regardless of issue states - an ancient closed issue must not fire "a new release is out and your report is closed" against arbitrarily old releases, and the all-open first run seeds the cursor the same way.
- Double-notification dedup, claim-then-notify: the cursor row is read and advanced in one transaction (`transaction()` helper at src/db.ts:2130, BEGIN IMMEDIATE precedents at :1021-1032, :1391-1395) BEFORE the notification dispatches, so two processes racing the daily check cannot both notify; the dispatch itself (voice especially) runs OUTSIDE the transaction, never holding the SQLite write lock across a seconds-long say/banner call. A crash between claim and dispatch loses one notification (at-most-once by design, never twice).
- `releases/latest`-only is acceptable BECAUSE Signal A carries the loop: a release that ships and is superseded while offline only delays the issue-state signal until the next check, and no release is missed twice unless two ship within one cap window (accepted, silent skip per the issue's own "checks run at most daily").
- Watcher overlap: a user who armed the offered issue watcher AND gets the loop's close notification hears about the close twice (watcher + loop). The skills note the loop makes the watcher redundant for close-events, while the watcher still earns its keep on comments.
- Fetch: injected as a deps parameter (`fetchImpl`), 5s AbortController timeout, silent skip on failure or non-OK (403 rate limits included; the repo publishes releases, verified, so the 404-on-no-releases case is a plain skip). The injection seam is REQUIRED - version-check uses bare global fetch and its network path has zero test coverage, which is the failure mode to avoid, not the pattern to copy.
- Notification path: composed like the notify_user tool, NOT bare sendNotification: config `notifications.mode === "none"` skips entirely (gate at src/tool-defs.ts:2556-2564), otherwise channel/voice/sound come from the user's notification prefs, source label `release-reports`, and the delivery lands in the journal via `ThatchDB.recordNotifyJournal` (src/db.ts:1516) with the NotifyJournalWriter seam (src/notify.ts:264-284; binding precedents at src/runtime.ts:466, src/mcp.ts:325).

### 7. Docs and tests

Docs two-tier and the full surface:

- docs/user/report-filing.md (NEW): the user guide for the two skills, the consent gate, the privacy posture, and the release loop.
- docs/dev/features/report-filing.md (NEW): the dev-tier architecture doc for the skills + registry + release loop (the two-tier convention applies to this feature, not just the doctor half).
- docs/user/skills.md: the two new skills in the catalog. docs/dev/skills.md: one row per skill in the dev-tier catalog table (thatch-bug-intake row is the precedent at :74).
- Host prompt skill bullets: src/prompts.ts:269-270 (systemPrompt) and :788-789 (mcpInstructions) hand-maintain the skill catalog as bullets; the check at tests/setup-prompts.test.ts:12-39 runs one direction only, so missing bullets fail nothing - sync them in the same changeset.
- docs/user/doctor.md AND docs/dev/features/doctor.md: the report subcommand, the namespace, the collector (the dev doc carries the "host-scoped state is reportable here" contract that must keep holding).
- docs/user/cli.md:100 (doctor command-table row) AND docs/dev/features/cli.md:36 (the dev-tier doctor row - the namespace conversion changes both), docs/user/setup.md:44 and :393 (doctor references, updated if the wording changes), docs/dev/features/database.md:13-23 (the tables-by-group doc gains `filed_reports` and `release_check_state`).
- docs/dev/features/qa-system.md UC table (new UC rows; UC-145 row is the precedent at :70). A cross-reference row in docs/user/notifications.md (and its dev tier) for the new notification producer - the journal/mode story stays in one place.
- README feature list.

Tests:

- Unit: collector output shape and injection; ~-shortening applied BY THE COLLECTOR (findings AND projections; the tool's JSON gets no absolute home paths); config projection emits ONLY allowlisted sections (renderNotificationSection has no direct unit test today - this test names it); provenance field shape; restart persistence for `release_check_state` (simulate the plugin's rehydration sweep over a populated state row - the row must survive); first-run seeding (pre-closed issue + no state row notifies nothing and seeds the cursor); registry CRUD (INSERT OR IGNORE); release matching per signal (A: issue closed with/without new release; B: body ref match, no-match); offline skip; daily cap; singleton guard; namespace dispatch (`doctor` bare, `doctor report`, `doctor bogus`).
- QA use cases (tests/qa/auto/, imported from index.test.ts:122 pattern): doctor report via CLI; doctor tool presence/shape; the two skills installed; release-check notification with the injected fetch. Count pins shift in FIVE files, numeric AND string literals: uc-005-setup-install.ts (45/44 numerics at :141/:233, "44 unchanged" report strings at :285 for Claude AND :289 for Cursor), uc-014-skill-install-drift.ts (:77/:96), uc-060-feature-availability.ts (:57/:84 plus prose :28-30), uc-112-skills-only-setup.ts (numerics :82/:138/:184/:208 PLUS report strings :109/:159/:241 and prose :34-35), uc-124-skills-custom-dir-mcp-json.ts (numerics :97/:115/:188/:210 PLUS report strings :103/:132/:192/:228 and prose :36/:39); bump every literal or qa-auto fails loudly. Arithmetic summary: Cursor dir 44→46; Claude repo dir 45→47; opencode user dir 45→47 (thatch-coordination rides along there - uc-060 prose :28-30). uc-145-doctor-diagnostics.ts pins bare `thatch doctor` end-to-end and must stay green unchanged. uc-088-schema-creation.ts:51 EXPECTED_TABLES is a lower bound (cannot fail) but gains `filed_reports` and `release_check_state` for the docs' sake; tests/version-skew.test.ts:72 is likewise a lower bound (auto-passes, listed for inventory completeness).

## Out of scope (per the issue and Jeff)

- A `thatch report`/`issue` subcommand workflow.
- Keyword/label release matching (v2 candidate).
- Skills for filing reports about other software.

## Flags for Jeff (decisions this plan makes that Jeff has not seen)

1. **Release-body change (scope expansion to CI):** Signal B requires release bodies with content; the plan edits `.github/workflows/publish.yml` (the `--generate-notes` composition at :31) to publish generated notes plus a commit-subject section. Not `bin/release` - the script never touches the body. Jeff's call; it is CI, not local tooling.
2. **First leaf-to-namespace conversion:** no precedent converts a leaf command to a namespace; mechanics are proven, uc-145 keeps bare `doctor` pinned. Jeff's call if he had an unstated reason for the leaf.
3. **Prose-gate residual risk:** the posted report's privacy rests on skill instructions plus the human consent gate; only the code surfaces are enforceably allowlisted. Accepted by design; named here so it is on the record.
4. **releases/latest-only:** a release superseded while offline is never body-matched (Signal B miss); Signal A still fires. Accepted.

## Open questions for refinement

1. ANSWERED: the config projection reuses the standalone render functions (src/config.ts:312, src/env-knobs.ts:197); the projection skips the `file:` footer.
2. ANSWERED by the reroot: releases/latest suffices because Signal A carries the loop; body matching (Signal B) gains nothing from paging that matters.
3. ANSWERED: notify wording pinned per signal in section 6, with the notify-once lifecycle covering both signals and their interplay.
4. Install-shape detection: pinned to the cli-bin.ts root classification plus the separate `DoctorInstallShape` type (section 1); nix-store and dev-checkout patterns are derivable from the layouts cli-bin.ts already documents.
