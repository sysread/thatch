---
name: dev-workflow
description: The workflow for making changes in the thatch repo, from worktree to landing. Load when you start a change so the process shapes the work from the first edit; the same skill is the finish-line gate before you commit or claim done. Covers the worktree (always), the quality gate, test coverage, QA use cases, and the two-tier docs with cold-read gating.
---

# How to build changes in this repo

This is the workflow, not a checklist you retro-fit at the end. Load it
when the change starts so the process shapes the work from the first
edit; load it again at the finish line to walk each surface before you
commit. Most items are cheap while you work and expensive to retrofit.

## Step 1: Worktree - always, no exceptions

Create a worktree FIRST (`opencode worktree_create`), before any edit,
and do all work there. Never edit the shared main checkout directly -
Jeff's live sessions run against it and the dev shim hot-swaps plugin
code under them. Uncommitted edits in the shared tree break running
sessions and steal their state. A one-line docs edit is the only
sanctioned exception, and only with a roster check first.

Land by pushing the worktree HEAD to main and ff-merging the main
checkout. Never push from the main checkout while others work.

## Step 2: Plan refinement (non-trivial changes)

Anything beyond a trivial fix gets its plan through
`thatch-plan-refinement` before implementation. A trivial fix is
one you can describe completely in a single sentence and that touches
one concern - a typo, a log-level change, a one-line flag description.
If the change touches multiple files, adds a new behavior, or has a
design decision in it, refine the plan. The refinement battery (cold
read, fresh reviewers, audits) catches premise errors that no amount
of test coverage will.

Skip with a one-line justification in your report, not silently.

## Step 3: The gate

- Run `mise run check` (typecheck + unit tests + markdownlint). It must
  pass before you commit. Never commit red.
- If a pre-existing failure is unrelated to your change, flag it to the
  coordinator instead of working around it.
- If a failure looks like a flake, rerun once before blaming your change.

## Step 4: Test coverage

- If the area you are changing is undertested, add tests BEFORE changing
  code. Difficulty writing a test is a structural problem - report it.
- Tests never reach outside their sandbox: temp-dir SQLite,
  `MockEmbeddingModel` from `tests/mocks/embeddings.ts`, no network, no
  real `~/.config` or `~/.local` paths.
- New behavior gets a test that would fail without the change.

## Step 5: QA use cases

`mise run check` does NOT execute `tests/qa/`. Run `mise run qa-auto`
yourself.

- New or changed user-visible behavior gets a use case in
  `tests/qa/auto/` (custom `run(ctx)`, direct assertions, no model
  tokens). Import it from the suite's `index.test.ts` barrel.
- Count assertions (uc-005/uc-014/uc-060/uc-112/uc-124) must be updated
  when you add or remove anything they count.
- If count assertions fail for no obvious reason, the QA master cache
  may be stale: `rm -rf "$TMPDIR"/thatch-qa-master-*` and rerun.

## Step 6: Documentation

Doc-code drift is part of the changeset, not scope creep.

- Features change the **two tiers together**: `docs/user/<feature>.md`
  and `docs/dev/features/<feature>.md`.
- User-visible changes get a **root `README.md` check**.
- User-facing docs for a new feature get a **cold read** before they
  ship: a zero-context reviewer sees only the doc and the audience
  profile; every complaint gets verified at source and fixed or declined
  with a reason.
- Docs claims about host behavior are verified against the capability
  gate, not against the plan or memory.
- Search for deploy automation before deferring any docs surface as
  manual: the wiki-sync workflow mirrors `docs/` on every push.

## Step 7: Finish

Before you claim done, run the structured battery: load the
`thatch-code-review` skill and run its specialist lenses on your
changeset. Verify every finding at source; fix what is real, decline
what is not with a reason. Your own first pass (re-reading the diff
as someone who did not write it) happens before the battery - it
catches the obvious so the lenses can catch the subtle. Then report
the findings from both passes, what you fixed, and what you declined.
