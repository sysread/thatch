# Skills

Thatch installs SKILL.md files that give the agent task-specific workflows. All
skill content lives in `artifacts/skills/*.md` and is loaded by `src/skills.ts` and installed to a host-specific
directory. See `mcp-parity.md` for which skills each host gets.

## Naming convention

All plugin skills use the `thatch-` prefix. This brands them as part of the
thatch plugin and makes them easy to identify in the skills directory. The
`cleanupStaleSkills` function uses this prefix as its namespace: any
`thatch-*` directory not in the current install set is deleted on install.

## Skill file format

Each skill is a single `SKILL.md` with YAML frontmatter:

```markdown
---
name: thatch-fact-extractor
description: Extract durable project facts ... Use when ...
---

<role and instructions>
```

- `name` must match the directory name (`<skillsDir>/<name>/SKILL.md`).
- `description` drives when the agent loads the skill (opencode, Claude
  Code, and Cursor all auto-discover skills and use the description for
  relevance).

## The skills

**Shared** — installed everywhere:

| Skill | Role |
|-------|------|
| `thatch-fact-extractor` | Turn buffered tool interactions into `thatch_memory_remember` calls. |
| `thatch-dedup-classifier` | Classify and resolve `find_duplicates` pairs/clusters. |
| `thatch-project-primer` | Investigate a new project and write foundational memories. |
| `thatch-user-model-curator` | Export-time curation for the user-model bundle: applies the "useful outside this project" judgment per row and writes the curation manifest the export builder consumes. |
| `thatch-review-pedantic` | Mechanical correctness: spelling, naming, doc accuracy, specs, stale artifacts. |
| `thatch-review-acceptance` | Behavioral/product review: UX, behavioral delta, integration effects. |
| `thatch-review-state-flow` | Data flow and contracts: module boundaries, implicit FSMs, error propagation. |
| `thatch-review-economy` | Design simplicity and maintainability: is the complexity earned? Evaluates both the overall change design (forest) and individual touch points (trees) for unnecessary complexity, redundancy, and simpler available alternatives. |
| `thatch-review-no-slop` | AI writing anti-patterns: change narration, fourth-wall breaks, em dashes, tidy triads, filler. |
| `thatch-review-clarity` | Prose clarity in comments, docstrings, error strings, and docs: made-up phrases, buzzwords, untranslated jargon, clause chains, buried leads, doc/code responsibility splits, checked against the project's clear-writing rules regardless of who wrote the text. |
| `thatch-review-breadcrumbs` | Comment narrative: do comments form a coherent outline of behavior? |
| `thatch-review-mark-and-sweep` | Mechanical change completeness: whole-repo sweep for stragglers after renames, flag removals, API substitutions. |
| `thatch-review-highlights` | Positive finding detection: notably clever solutions, cleanup done along the way, documentation that helps. Medium-high bar against generic praise. |
| `thatch-review-technique` | Technique lens: teaching-grade notes on unseen helpers/internal packages, companion techniques, house patterns, test-craft, API-shape principles, next-reader discoverability. Informational only, verified citations, never blocking. |
| `thatch-review-synthesizer` | Verify specialist findings against code, dedupe, classify, calibrate severity. Starts the final report with a workflow-change preface, then cross-references findings against prior review comments when a follow-up round register is provided, and against sibling PR registers when related PRs were detected (cross-PR notes appendix). |
| `thatch-review-adjudicate` | Present a completed review's findings to the user for adjudication: the walkthrough first, then one finding at a time in a fixed template (location, shape, plain-English description) with a verdict line (keep, drop, reframe, verify, elaborate, abort, post as draft), highlights and technique notes in the same loop, then a staged draft review the user submits. Peer review only: self-review and subordinate-session work route findings over chat and stay automatic. |
| `thatch-review-context` | Gather project/feature context (PR descriptions, git archaeology, ticket references, linked docs/tickets followed from the change, memory) before fan-out. Prevents false positives about intentionally deferred work, and checks whether main moved past the merge-base touching the same paths (staleness signal for the synthesizer). Also fetches prior review comments on a connected PR/MR for follow-up-round detection and builds a register with preliminary addressed-check status per comment. Also discovers related PRs (stacks chained through base branches, release trains ordered by tracker relations) and builds a sibling register with targeted consistency verdicts. |
| `thatch-code-archaeology` | Investigate an existing feature, debug an unfamiliar area, or begin a new ticket. Explores the code base from multiple angles (data model, state flow, git history, sibling features, skeletons) before proposing changes. The research skill; pair with `thatch-coding-workflow`. |
| `thatch-review-followup` | Alternate entrypoint for follow-up review rounds. Verifies whether the author's responses and code changes since your last review round adequately addressed your prior findings, offers to reply on resolved items, then optionally re-runs the full structured review. |
| `thatch-code-review` | The review coordinator. Resolves the review target (incl. VCS detection and connected PR/MR lookup for follow-up round detection), gathers project context, researches affected workflows, estimates complexity, partitions, dispatches the review specialists in parallel (the Task tool, named `Agent` on Claude Code; flat, depth-1 dispatch every sub-agent-capable host supports), synthesizes with a workflow-change preface, prior-comment cross-reference, and sibling-register cross-reference. Also the machinery behind the `/thatch/self-review` and `/thatch/peer-review` mode commands. |
| `thatch-change-walkthrough` | Explain a change to the user as a teaching walkthrough: resolve the delta, research each affected workflow at the merge-base, teach current behavior, then overlay the modifications with file:line citations and analogies. |
| `thatch-code-walkthrough` | Explain a feature, module, or workflow to the user as a teaching walkthrough: identify the code area (optionally from a branch or PR), research how it works, teach it with file:line citations and analogies, list the key files. |
| `thatch-session-reflection` | End-of-session memory recording (project, user, tools, self). |
| `thatch-coding-workflow` | Plan and execute code changes with a task-list-driven workflow. Use when implementing features, fixing bugs, or making multi-file changes. |
| `thatch-plan-refinement` | Refine a plan before implementing it: every refinement opens with a cold read (a zero-context reviewer seeing only the plan and the problem statement; findings verified against the code and the plan), then fresh-context reviewer rounds until consensus, with an optional deep-mode lens fan-out (reuse, alternatives, hidden problems, safe-to-modify, archaeology, evidence, consistency) and a memory-drift lens the session runs itself before it. The lens fan-out is opencode-only; on Claude Code and Cursor the lenses run inline. Before the fan-out, the session runs the memory-drift lens inline: recalled project memories are classified (policy memories pass through marked as policy; artifact memories are fact-checked against the current code), stale ones are corrected immediately, and only verified memories reach the lens prompts. The generic core loop. Every round reviewer runs the two introspection audits - defined in the `thatch-plan-evidence` and `thatch-plan-consistency` skills - on the plan text under review; both verdicts appear in the round report and both must pass for consensus, and an audit FAIL triggers reroot analysis (re-derive the plan downstream from the earliest wrong conclusion), not in-place patches. Plans with UI or session state carry a state-and-transition matrix; template ports carry a deltas-from-template ledger; a revision self-check runs between revise and re-review; user-extended runs rotate reviewer lenses and stop on a round with no build-changing findings. Deep-mode triggers are binding. |
| `thatch-plan-evidence` | Evidence audit for a plan document: verifies that every file, line, function, constraint, and prior decision the plan cites exists and says what the plan claims, with per-citation verdicts and an overall AUDIT PASS/FAIL verdict; an audit FAIL triggers reroot analysis, not in-place patches. Dispatched as a sub-agent on opencode or run inline on other hosts. Canonical home of the Evidence audit method; runs every round inside `thatch-plan-refinement`. |
| `thatch-plan-consistency` | Consistency audit for a plan document: section-vs-section contradiction sweep (approach against constraints, acceptance criteria against approach, goal against steps, terminology drift) with an overall AUDIT PASS/FAIL verdict; meaning-bearing term drift escalates to a contradiction, and an audit FAIL triggers reroot analysis. Needs no repo access. Dispatched as a sub-agent on opencode or run inline on other hosts. Canonical home of the Consistency audit method; runs every round inside `thatch-plan-refinement`. |
| `thatch-refine` | Classify the project (audience, lifecycle, surface) and refine a plan under that type's requirements. Entry point for the `thatch-refine-*` family; also the `/thatch/refine` command. Deep-mode triggers in the core skill are binding; type deltas relax round counts, never mode selection. |
| `thatch-refine-team-app` | Refinement deltas for multi-developer team codebases: consistency outranks cleverness, intent breadcrumbs are deliverables, pre-mortem and safe-to-modify lenses dominate. |
| `thatch-refine-personal` | Refinement deltas for solo projects with no downstream consumers: relaxed coordination, cleverness and experimentation welcome, premise verification stays honest. Relaxes round counts only, never mode selection. |
| `thatch-refine-shared-lib` | Refinement deltas for changes touching a library's API surface: flexible on input, strict on output, keep special cases out of the API, never foreclose caller options, docs are a deliverable. |
| `thatch-refine-spike` | Refinement deltas for throwaway prototypes: skip the loop, verify only the premises the experiment's conclusion depends on, state the question and the time box. |
| `thatch-refine-infra` | Refinement deltas for CI, Terraform, and k8s changes: blast radius across pipelines and environments, rollback plan and staged verification are mandatory, pattern-following is near-absolute. |
| `thatch-refine-oss-contribution` | Refinement deltas for PRs to repos you do not maintain: the maintainer's design authority governs, minimal diff, upstream discussion gates significant design work. |
| `thatch-pr-description` | Draft PR descriptions with SYNOPSIS / PURPOSE / DESCRIPTION / WALK-THROUGH / NOTES, project-context research, clarity checks, a thatch-editorial cold read before submitting, and bold+italic emphasis for scanning. Queries the locutus drafting-voice engine first when that tool is available. |
| `thatch-ticket-description` | Draft ticket/issue descriptions with clear sections, project-context research, clarity checks, a thatch-editorial cold read before filing, and bold+italic emphasis for scanning. Queries the locutus drafting-voice engine first when that tool is available. |
| `thatch-bug-intake` | Coordinate incoming bug reports: triage, verify each claim against the source, route to a filed issue or a coordinated fix, close the loop with the reporter. |
| `thatch-report-thatch-bug` | File a bug report about the thatch plugin itself to sysread/thatch: verify-first (thatch_doctor tool, duplicate search), allowlist drafting with a pre-flight privacy check, consent gate, gh filing, registry record, watcher offer. |
| `thatch-request-thatch-feature` | File a feature request about the thatch plugin itself to sysread/thatch: gap-first template (no proposed approach, no acceptance criteria, optional interface ideas), same allowlist/consent/filing/registry spine as the bug skill. |
| `thatch-coordinate` | Coordinate a mission as a working coordinator session: survey the project, break the mission brief into units, present the breakdown, dispatch and supervise delegate sessions, and land the work by the convention the project itself defines. |
| `thatch-split-overlarge-pr` | Split already-completed work from an overlarge PR into human-reviewable, release-safe PRs targeting main. |
| `thatch-review-response` | Author-side review response: triage findings, fix bugs one by one, reply on each thread, post a top-level summary comment. |
| `thatch-memory-verify` | Fact-check a single memory against the current codebase and correct stale claims. Uses git archaeology to preserve historical context when changes were intentional. |
| `thatch-knowledge-export` | Compile everything thatch knows about a topic into a curated markdown file for knowledge transfer. Searches across stores, curates out personal noise, fact-checks code-related memories via `thatch-memory-verify`. |
| `thatch-clear-writing` | Prose rules for any human-facing text not covered by a dedicated writing skill: PR and ticket comments, documentation, plans, reports, chat replies, and code comments. Clarity over compression; dedicated skills win when loaded. Queries the locutus drafting-voice engine first when that tool is available. |
| `thatch-editorial` | Review a finished draft from the named audience's perspective with an empty-context reviewer (dispatched read-only sub-agent on opencode, inline cold read on Claude Code and Cursor): passage-tied complaints about where a real reader stops, re-reads, or guesses, ending with an interpretability verdict. When the draft makes behavioral claims about a system, a second reviewer with repo access verifies each claim against the code, config, and docs, separate from the cold read and after it. Not a diff lens - load after drafting, before posting. |

**opencode-only** — it drives the v2 session-tab rpc bridge, which no other
host has:

| Skill | Role |
|-------|------|
| `thatch-coordination` | Supervisor workflow for subordinate LLM sessions: dispatch with `thatch_session_tab`, track each subordinate in the task list, supervise over cross-session chat, verify before declaring done. The one opencode-only skill, for a named reason - no other host has session tabs to drive. |

## Repo-local QA skills

One skill never ships in any install set: `thatch-plugin-qa`
(`QA_LOCAL_SKILLS` in `src/skills.ts`). It is tracked in THIS repo's
`.claude/skills/` and runs the Claude-plugin QA pin checklists (see
tests/qa/README.md). Stale cleanup exempts it by name, so a setup run
inside the thatch checkout cannot delete it mid-QA (it did once).

## REVIEW_COMMON

The problem-finding review specialists share a framework interpolated via `${REVIEW_COMMON}` (the technique and highlights specialists do not use it: technique reports informational notes and highlights finds positive things, each with its own structure):

- **Static analysis only** — no running tests/linters/compilers.
- **Scope gathering** — resolve the git range, `git diff --stat`, read changed
  files in full for context.
- **Runtime model** — CLI/long-lived server/library/batch — this determines
  which bug classes are realistic.
- **Reachability gate** — every finding must describe a concrete normal-usage
  trigger; "the code allows this" is not enough.
- **Intent verification** — trace callers, check git history, and `thatch_memory_recall`
  for design rationale before flagging a behavior as a bug.
- **Project context awareness** — if a context brief is provided (from the
  coordinator or from loading `thatch-review-context`), use it to avoid false
  positives about intentionally deferred work.
- **Sibling PR context** — when the brief's sibling register is present
  (related PRs detected), check it before flagging anything as referenced but
  missing; a stack member or release-train sibling may deliver the piece.
- **Workflow context awareness** — if a workflow guide is provided (from the
  coordinator or from loading `thatch-code-archaeology`), use it to understand
  the purpose and evolution of the code, distinguishing intentional behavior
  and long-standing design decisions from new issues.
- **TODO ($ticket) markers** — recognize `TODO ($TICKET-ID): ...` as legitimate
  breadcrumbs for deferred work, not stale artifacts. Flag only if the referenced
  ticket is closed or merged.
- **Output format** — `[SEVERITY] [CATEGORY] file:line` with finding, evidence
  (quoted), trigger, reachability, source of truth, producer chain, provenance.
- **Wording** — findings are prose for humans, not shorthand: one idea per
  sentence, no method names as verbs, one sentence per hop for producer chains.

The synthesizer reuses the same verification rigor but has its own structure
(it does not interpolate `REVIEW_COMMON`).

## The two arrays

```ts
const SHARED_SKILLS: SkillDef[] = [ /* all shared skills above */ ];
const OPENCODE_ONLY_SKILLS: SkillDef[] = [ /* thatch-coordination */ ];
```

`installSkills(skillsDir, skills?)` defaults to `SHARED_SKILLS`. The opencode
plugin passes `[...SHARED_SKILLS, ...OPENCODE_ONLY_SKILLS]`; `thatch setup --claude`
and `--cursor` pass only the shared set.

## Install mechanics

- **Location**: `$XDG_CONFIG_HOME/opencode/skills` (opencode);
  scope-dependent for MCP hosts — the repo's `.claude/skills/` or
  `.cursor/skills/` for project-local `thatch setup`, the host config
  dirs (`$CLAUDE_CONFIG_DIR/skills`, `~/.cursor/skills`) for `--global`.
- **Trigger**: opencode installs at plugin init; Claude Code/Cursor install via
  `thatch setup`.
- **Drift detection**: `installSkills` only writes when the on-disk content
  differs from the definition. This is how skill improvements ship with new
  versions without users manually deleting files.
- **Stale cleanup**: before installing, `installSkills` removes stale skill
  directories. Any `thatch-*` directory not in the current install set is
  deleted (the `thatch-` prefix is our namespace). Non-prefixed directories
  are never touched: the v0.1.27 rename migration (pr-description,
  ticket-description, split-overlarge-pr) cleaned up old installs only
  through a version window that closed with v0.1.35, after which those names
  are fair game for third parties and the cleanup no longer runs. Users
  upgrading from before v0.1.27 delete the old directories manually.
- **Idempotent**: re-running init or setup overwrites drifted content but leaves
  unrelated (non-`thatch-*`) skill files alone.

## Adding a skill

1. Write `artifacts/skills/thatch-<name>.md` with YAML frontmatter. If it's a problem-finding review specialist, include `${REVIEW_COMMON}` (interpolated from `artifacts/skills/common.md`). The technique and highlights specialists do not use REVIEW_COMMON — technique reports informational notes and highlights finds positive things, so the problem-finding framework does not apply to either.
2. Add the skill name to the `names` array in `loadSharedSkills()` (or `loadOpencodeOnlySkills()` if the skill drives opencode-only surfaces, like session tabs). The loader in `src/skills.ts` reads `.md` files at init.
3. If the skill name appears in a tool's workflow (e.g. `thatch-fact-extractor`), update `src/prompts.ts`.
4. Run `mise run check` — tests verify counts; `installSkills` picks up new files on next init.

## Memory review skills in practice

- **Quick single lens**: load any specialist directly and point it at a branch.
- **Full review**: load `thatch-code-review` — it gathers project context, researches affected workflows, dispatches all review specialists in parallel (with both the context brief and workflow guide injected into each briefing), then synthesizes a report that starts with the workflow changes before findings. It works on every host: the dispatch is flat, and Claude Code names the dispatch tool `Agent`.
- **Without the coordinator**: run each specialist in sequence, then
  run `thatch-review-synthesizer` to verify and aggregate.
- **Presenting findings to the user**: when the reviewed work is another
  author's (peer review), load `thatch-review-adjudicate` after synthesis. It
  walks the user through the findings one at a time with a verdict per
  finding, then stages the kept findings as a draft review the user submits.
  Self-review and subordinate-session work skip it: those findings route over
  chat and the loop stays automatic.
- **Follow-up round (re-review)**: load `thatch-review-followup` when the author
  has responded or pushed changes after your initial review. It verifies whether
  your prior findings were adequately addressed, offers to reply on resolved
  items, then optionally hands off to `thatch-code-review` for a fresh round.
- **Author-side review response**: load `thatch-review-response` when responding
  to review comments on your own PR. It triages findings, collapses comments
  sharing a root cause, fixes bugs one by one with the user, drafts per-thread
  replies, and posts a top-level summary comment. Works on all hosts (no
  sub-agents required).

`thatch-coordination` is the only skill fenced to one host, and the fence is
the session-tab bridge - not sub-agent support (flat dispatch works
everywhere).
