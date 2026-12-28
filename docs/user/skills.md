# Skills

Thatch ships skills that guide the agent through structured workflows:
code review, project investigation, memory management, PR and ticket
writing, and code change planning. Skills are markdown files with
frontmatter (name, description) that opencode auto-discovers.

## How they work

On startup, thatch installs skill files into the host's skills
directory: the repo's `.claude/skills/` or `.cursor/skills/` for
project-local `thatch setup`, `~/.claude/skills/` or `~/.cursor/skills/`
for `--global`, and `~/.config/opencode/skills/` for the opencode
plugin. The host's skill discovery scans these directories and
presents them to the agent as available skills.

The agent loads a skill when the user's request matches the skill's
description, or when another skill or the system prompt directs the
agent to load it. Once loaded, the skill body (the markdown content)
becomes part of the agent's context.

## What ships

Skills are split into shared (all hosts) and opencode-only:

### Memory skills

| Skill | Purpose |
|-------|---------|
| `thatch-fact-extractor` | Guides the agent through turning buffered tool interactions into memories. Auto-triggered by the extraction pipeline. |
| `thatch-dedup-classifier` | Guides the agent through classifying and resolving duplicate-candidate pairs. |
| `thatch-project-primer` | Investigates a new project from multiple angles and writes foundational memories. |
| `thatch-user-model-curator` | Curates which rows belong in a `thatch user-model export` bundle: reviews memories, predictions, behaviors, and locutus rules, includes what applies to the user outside the project, and writes the export manifest. |
| `thatch-session-reflection` | End-of-session skill for recording what was learned about the project, user, tools, and self. |
| `thatch-memory-verify` | Fact-checks a single memory against the current codebase and corrects stale claims. Uses git archaeology to preserve historical context when changes were intentional. |
| `thatch-knowledge-export` | Compiles everything thatch knows about a topic into a curated markdown file for knowledge transfer to another engineer. Searches across stores, curates out personal noise, fact-checks code-related memories. |

### Code review skills

| Skill | Focus |
|-------|-------|
| `thatch-review-pedantic` | Mechanical correctness: spelling, naming, doc accuracy, specs, guidelines, stale artifacts. |
| `thatch-review-acceptance` | Behavioral/product review: UX coherency, behavioral delta, integration effects, user assumptions. |
| `thatch-review-state-flow` | Data flow and contracts: module boundaries, implicit state machines, error propagation, separation of concerns. |
| `thatch-review-economy` | Design simplicity and maintainability: is the complexity earned? Evaluates both the overall change design (forest) and individual touch points (trees) for unnecessary complexity, redundancy, and simpler available alternatives. |
| `thatch-review-no-slop` | AI writing anti-patterns: change narration, fourth wall breaks, em dashes, tidy triads, hedging, filler. |
| `thatch-review-clarity` | Prose clarity in comments, docstrings, error strings, and docs: made-up phrases, buzzwords, untranslated jargon, clause chains, buried leads, doc/code responsibility splits, checked against the project's clear-writing rules regardless of who wrote the text. |
| `thatch-review-breadcrumbs` | Comment narrative: do comments form a coherent outline of the code's behavior? |
| `thatch-review-mark-and-sweep` | Mechanical change completeness: whole-repo sweep for stragglers after renames, flag removals, API substitutions. |
| `thatch-review-highlights` | Positive finding detection: notably clever solutions, cleanup done along the way, documentation that helps. Medium-high bar. |
| `thatch-review-technique` | Technique lens: teaching-grade notes on unseen helpers/internal packages, companion techniques, house patterns, test-craft, API-shape principles, next-reader discoverability. Informational only, never blocking. |
| `thatch-review-synthesizer` | Verifies and synthesizes findings from multiple specialists into a deduplicated, severity-grouped report. |
| `thatch-review-adjudicate` | Presents a completed peer review's findings to you one at a time in a fixed template with a verdict line, then stages the kept findings as a draft review you submit. Peer review only. |
| `thatch-review-context` | Gathers project context (PRs, tickets, linked docs/designs followed from the change, TODOs, deferred work, related PRs) before a review. Prevents false positives about intentionally deferred work and about pieces delivered by sibling PRs in a stack or release train. |
| `thatch-code-archaeology` | Investigates an existing feature, debugs an unfamiliar area, or begins a new ticket. The research skill; pair with `thatch-coding-workflow`. |
| `thatch-review-followup` | Verifies whether the author's responses and code changes since your last review adequately addressed your prior findings. |
| `thatch-review-response` | Author-side review response: triage findings on your own PR, fix bugs one by one, reply on each thread, post a top-level summary comment. |
| `thatch-code-review` | Multi-agent review coordinator. Dispatches parallel sub-agents for specialist fan-out and synthesis (the sub-agent dispatch tool: Task in opencode, Agent in Claude Code). Also the machinery behind the `/thatch/self-review` and `/thatch/peer-review` mode commands, which run it with a per-mode weighting on top; on hosts where the coordinator is not installed, the commands run the specialists inline instead. |

### Walkthrough skills

| Skill | Purpose |
|-------|---------|
| `thatch-change-walkthrough` | Explains a change to you as a teaching walkthrough: researches each affected workflow at the merge-base, teaches current behavior, then overlays the modifications with file:line citations. |
| `thatch-code-walkthrough` | Explains a feature, module, or workflow as a teaching walkthrough with file:line citations. Also used to draft high-level docs for new or undocumented features. |

### Writing skills

| Skill | Purpose |
|-------|---------|
| `thatch-pr-description` | Drafts PR descriptions with SYNOPSIS / PURPOSE / DESCRIPTION / WALK-THROUGH / NOTES, using bold and italic emphasis for scanning. Runs a thatch-editorial cold read on the finished draft before submitting. Queries the locutus drafting-voice engine first when that tool is available. |
| `thatch-ticket-description` | Drafts ticket or issue descriptions (Linear or Jira) with clear sections and bold/italic emphasis for scanning. Runs a thatch-editorial cold read on the finished ticket before filing. Queries the locutus drafting-voice engine first when that tool is available. |
| `thatch-split-overlarge-pr` | Splits already-completed work from an overlarge PR into human-reviewable, release-safe PRs targeting main. |
| `thatch-clear-writing` | Prose rules for every human-facing text the dedicated writing skills do not cover: PR and ticket comments, documentation, plans, reports, chat replies, and code comments. Clarity over compression. Queries the locutus drafting-voice engine first when that tool is available. |
| `thatch-editorial` | Reviews a finished draft from the named audience's perspective with an empty-context reviewer: passage-tied complaints about where a real reader stops, re-reads, or guesses, ending with an interpretability verdict. When the draft makes behavioral claims about a system, a second reviewer with repo access verifies each claim against the code, config, and docs, separate from the cold read. Load after drafting, before posting. |

### Workflow skills

| Skill | Purpose |
|-------|---------|
| `thatch-coding-workflow` | Plans and executes code changes with a task-list-driven workflow: complexity triage, milestone planning, research before coding, post-coding verification. Pairs with `thatch-code-archaeology` (research first, then plan). |
| `thatch-plan-refinement` | Refines a plan before it is implemented: every refinement opens with a cold read - a zero-context reviewer that sees only the plan and the problem statement, finding what context-loaded reviewers miss, its findings verified before the first round. Then a fresh-context reviewer subagent re-checks the plan each round until consensus; deep mode adds specialist lenses (reuse, alternatives, hidden problems, safe-to-modify, intent archaeology, evidence, consistency), dispatched on opencode and run inline on other hosts, plus a memory-drift lens the session runs itself first. Before the fan-out, it classifies the recalled project memories: policy memories (user preferences and standing rules) pass through marked as policy, artifact memories are fact-checked against the current code, stale ones are corrected immediately, and only verified memories reach the lens prompts. In every round the reviewer also runs the two introspection audits - defined in the `thatch-plan-evidence` and `thatch-plan-consistency` skills - on the plan text under review; both verdicts appear in the round report, both must pass for consensus, and an audit FAIL triggers reroot analysis (re-derive the plan downstream from the earliest wrong conclusion), not in-place patches. Plans with UI or session state must include a state-and-transition matrix; a revision self-check runs after each revision; extended runs rotate reviewer lenses and stop on a round that produces no findings that would change what gets built. |
| `thatch-plan-evidence` | The Evidence audit for a plan document: checks that every file, line, function, constraint, and prior decision the plan cites exists and says what the plan claims, reporting per-citation verdicts and an overall AUDIT PASS/FAIL verdict; an audit FAIL triggers reroot analysis, not in-place patches. Runs as a dispatched sub-agent on opencode or inline on other hosts. Usable standalone or as part of plan refinement. |
| `thatch-plan-consistency` | The Consistency audit for a plan document: reads the plan's sections against each other for contradictions (approach vs constraints, acceptance criteria vs approach, goal vs steps) and terminology drift, reporting an overall AUDIT PASS/FAIL verdict; an audit FAIL triggers reroot analysis. Needs no repo access. Runs as a dispatched sub-agent on opencode or inline on other hosts. Usable standalone or as part of plan refinement. |
| `thatch-bug-intake` | Coordinates incoming bug reports: triage, verify each claim against the source, route to a filed issue or a coordinated fix, close the loop with the reporter. |
| `thatch-report-thatch-bug` | Files a bug report about the thatch plugin itself to sysread/thatch: verifies against the installed version, drafts from the privacy allowlist, gets your consent to the exact text, files with gh, records it so a later release notifies you locally. Never for other software. |
| `thatch-request-thatch-feature` | Files a feature request about the thatch plugin itself to sysread/thatch: documents the unmet need (no implementation plan, no acceptance criteria), verifies the gap, drafts from the privacy allowlist, gets your consent, files with gh, records it for the release-notification loop. Never for other software. |
| `thatch-coordinate` | Coordinates a mission as a working coordinator session: survey the project, break the mission brief into units, present the breakdown, dispatch and supervise delegate sessions, and land the work by the convention the project itself defines. |

### Plan refinement skills

| Skill | Purpose |
|-------|---------|
| `thatch-refine` | Classifies the project (audience, lifecycle, surface) and refines a plan under that type's requirements. The entry point for the `thatch-refine-*` family; also the `/thatch/refine` command. Deep-mode triggers in the core skill are binding; the project type relaxes round counts, never mode selection. |
| `thatch-refine-team-app` | Team codebases: consistency outranks cleverness, intent breadcrumbs are deliverables, pre-mortem and safe-to-modify lenses dominate. |
| `thatch-refine-personal` | Solo projects: relaxed coordination, cleverness and experimentation welcome, premise verification stays honest. Relaxes round counts, never mode selection. |
| `thatch-refine-shared-lib` | Library API surfaces: flexible on input, strict on output, keep special cases out of the API, never foreclose caller options, docs are a deliverable. |
| `thatch-refine-spike` | Throwaway prototypes: skip the loop, verify only the premises the experiment's conclusion depends on. |
| `thatch-refine-infra` | CI, Terraform, and k8s changes: blast radius, mandatory rollback plan and staged verification, pattern-following is near-absolute. |
| `thatch-refine-oss-contribution` | PRs to repos you do not maintain: the maintainer's design authority governs, minimal diff, upstream discussion gates significant design work. |

### opencode-only

| Skill | Purpose |
|-------|---------|
| `thatch-coordination` | Supervisor workflow for subordinate LLM sessions: dispatch with `thatch_session_tab` (opencode v2 only), track each subordinate in the task list, supervise over cross-session chat, verify before declaring done. It is the only opencode-only skill - it drives TUI session tabs, which no other host has. |

## Stale skill cleanup

When skills are renamed or removed in a new release, thatch automatically
deletes the old skill directories from your config on next startup.
Prefixed skills (`thatch-*`) are always cleaned up. Old non-prefixed
skill directories (from before the v0.1.27 rename) are the one
exception: their automatic cleanup ran through a window of versions
that closed with v0.1.35, so upgrading from that far back means
deleting the old directories manually.

## Limitations

- Skills are installed as copies, not symlinks. If you manually edit
  an installed copy, your changes are lost on next startup (thatch
  re-installs from its canonical source). Edit the canonical source
  in the thatch repo instead.
- The coordinator (`thatch-code-review`) is shared: it dispatches
  sub-agents in parallel (no nesting), which every supported host can
  do. The one
  opencode-only skill is `thatch-coordination` - it drives TUI session
  tabs, which no other host has. Where the coordinator is not installed,
  the `/thatch/self-review` and `/thatch/peer-review` commands run the
  same specialists inline instead.
- Skill content is markdown read at runtime, not compiled into the
  binary. If the skill file is missing or corrupted, the skill will
  not load (silent failure).

See [code-review.md](code-review.md) for the review pipeline,
[extraction.md](extraction.md) for the fact-extractor skill,
[memory.md](memory.md) for the memory skills, and
[setup.md](setup.md) for installation.
