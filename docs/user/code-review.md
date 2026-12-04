# Code Review

Thatch ships a multi-agent code review pipeline. The specialist
review lenses run in parallel, then a synthesizer verifies and
deduplicates their findings into a single report.

## How it works

The coordinator skill (`thatch-code-review`) orchestrates
the review:

1. **Resolve the target**: fetch origin, compute the merge-base against
   `origin/main`, and accept a branch, PR, or explicit commit range as
   the review target. All file reads and
   comment anchors are computed against the PR head ref, not the
   working tree (the working tree may be checked out on a different
   branch).
2. **Gather project context**: PR descriptions, git archaeology (digging
   through git history for context),
   ticket references, links to docs/designs/tickets found in the
   change (each followed one level deep, for scope and design
   context), TODO
   markers, prior reviews, project memory. Also discovers related
   PRs (stacks chained through base branches, release trains
   ordered by ticket relations) and checks consistency between
   them and the change. Also checks whether main
   has moved past the merge-base touching the same paths — a stale
   branch can make findings true only at the merge-base.
3. **Research affected workflows**: load `thatch-code-archaeology`,
   trace the code paths the change touches.
4. **Estimate complexity**: partition the diff into review units.
5. **Dispatch specialists**: fan out the specialists as
   parallel sub-agents, each with the context brief.
6. **Synthesize**: the synthesizer reads all specialist output,
   verifies each finding (cited text exists, claim is accurate,
   severity is justified), deduplicates by root cause, and produces
   the final report. When the branch is stale relative to main, it
   re-verifies behavioral findings against current main and reports
   merge-base-only findings as rebase notes rather than defects.
   When related PRs were detected, it cross-references findings
   against that register of sibling PRs: a missing piece delivered by a
   sibling is not a defect, and inconsistencies between connected
   PRs surface as cross-PR notes. The context brief always states the
   stack - either the sibling register or a verified statement that
   the change stands alone - so a missing-piece finding on a change
   that is actually part of a
   stack is reported as a gap in the brief, not a defect in the PR.

## The specialists

| Skill | What it checks |
|-------|-------------|
| `thatch-review-pedantic` | Spelling, naming, doc accuracy, specs, guidelines, stale artifacts, structural conventions (file/directory placement). |
| `thatch-review-acceptance` | UX coherency, behavioral delta, integration effects, user assumptions. |
| `thatch-review-state-flow` | Module boundaries, implicit state machines, error propagation, separation of concerns. |
| `thatch-review-economy` | Design simplicity and maintainability: is the complexity earned? Evaluates both the overall change design (forest) and individual touch points (trees) for unnecessary complexity, redundancy, and simpler available alternatives. |
| `thatch-review-no-slop` | AI writing anti-patterns: change narration, fourth wall breaks, em dashes, tidy triads, hedging, filler. |
| `thatch-review-clarity` | Prose clarity in comments, docstrings, error strings, and docs: made-up phrases, buzzwords, untranslated jargon, clause chains, buried leads, cases where the docs say one thing and the code does another, checked against the project's clear-writing rules regardless of who wrote the text. |
| `thatch-review-breadcrumbs` | Comment narrative: do comments form a coherent outline of the code's behavior? |
| `thatch-review-mark-and-sweep` | Mechanical change completeness: whole-repo sweep for stragglers after renames, flag removals, API substitutions. |
| `thatch-review-highlights` | Positive finding detection: clever solutions, cleanup done along the way, documentation that helps. Medium-high bar. |
| `thatch-review-technique` | Technique lens: teaching-grade notes on unseen helpers/internal packages, companion techniques, house patterns, test-craft, API-shape principles, next-reader discoverability. Informational only, never blocking. |

Each specialist is a self-contained static-analysis pass. They can run
individually or as part of the coordinated review.

## Review modes: /thatch/self-review and /thatch/peer-review

Two slash commands run the same pipeline with the findings weighted for
whose work is under review.

- `/thatch/self-review` reviews your own completed work before you
  submit it. The slop, clarity, technique, and breadcrumbs lenses weigh
  heaviest; on shared projects, the simplicity lens gets extra weight.
  Technique or highlights findings that would simplify the design are
  surfaced for an adopt-or-dismiss decision rather than left as
  footnotes. The review iterates: after each round you fix or decline
  each finding, and the next round re-reviews the updated state until
  a round produces no meaningful findings (the loop stops only at ten
  unproductive rounds).
- `/thatch/peer-review` reviews another author's change. Findings are
  weighted toward what helps the team move fast:
  simpler ways to the same outcome, existing
  helpers that already do the work, extremely clear documentation, and
  unintended consequences for callers and sibling PRs. The review walks
  the project's persistent memory for incidents, constraints, and
  footguns the author could not have known, and checks them against
  the change. Settled designs are not re-litigated, and "if someone
  changes this later it breaks" findings are never reported; instead
  the review verifies the change leaves a breadcrumb trail to wherever
  the project records how the feature works. After synthesis, the
  findings are presented to you through the `thatch-review-adjudicate`
  skill: a walkthrough of the change first, then one finding at a time
  in a fixed template with a verdict line (keep, drop, reframe, verify,
  elaborate, abort, post as draft), highlights and technique notes in
  the same loop, and finally a staged draft review that you submit -
  the agent never submits it for you.

Both commands work on every host. Where the coordinator is installed
they drive it with sub-agents (opencode, Claude Code, and Cursor can all
dispatch sub-agents in parallel, with no nesting). Where it is not, the
same procedure runs the
specialists inline, in sequence.

## Follow-up rounds

After the author responds or pushes changes, `thatch-review-followup`
verifies whether prior findings were adequately addressed before
deciding whether to re-run the full review. The author must either
fix the code, prove the finding is not a concern with a checkable
argument, or file a follow-up ticket with a risk explanation.
Between rounds the author may merge the default branch into the branch
(or, on a stacked PR, merge or rebase the base branch into it);
the followup excludes those commits so only the author's own changes
are verified. When the author's own fixes introduce or modify
comments, docstrings, error strings, or docs, the followup checks
that new text against the clarity and no-slop standards and reports
problems as fix-introduced findings.

## Author-side response

When you receive review comments on your own PR,
`thatch-review-response` helps you triage findings (legitimate,
intentional, false positive, unlikely edge case), fix bugs one by
one, reply on each thread, and post a top-level summary comment.
Fixes that add comments, docstrings, error strings, or docs get a
clarity and slop check before the summary comment is posted.

## Limitations

- The coordinator (`thatch-code-review`) ships on every host and
  dispatches sub-agents in parallel, which every supported host can do.
  Where it is not
  installed, run specialists individually instead; the
  `/thatch/self-review` and `/thatch/peer-review` commands package
  exactly that inline sequence, with the per-mode weighting from the
  section above applied on top.
- The review quality depends on the model. Weak models may
  hallucinate findings or miss subtle issues.
- The synthesizer verifies cited text exists, but it does not
  re-run the specialist's analysis. A specialist that cites
  correctly but reasons incorrectly will pass verification.
- The review covers the diff (merge-base..HEAD). It does not
  review the entire codebase. Pre-existing bugs are only found
  if the change makes them more reachable.

See [skills.md](skills.md) for the full skill list and
[default-behaviors.md](default-behaviors.md) for the review-adjacent
default behaviors (the day-turnover and planning-archaeology rules).
