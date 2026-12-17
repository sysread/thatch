---
name: build-workflow
description: The workflow for making ANY change in the thatch repo, from worktree to landing, whether by a delegate session or directly. Load when the change starts so the process shapes the work from the first edit; the same skill is the finish-line gate before committing or claiming done. Covers the worktree (always), plan refinement, the quality gate, test coverage, QA use cases, documentation two-tier with cold-read gating, the no-clobber isolation audit, and the structured self-review with report format. One skill for delegates and direct sessions alike.
---

# How to build changes in this repo

This is the workflow, not a checklist you retro-fit at the end. Load it
when the change starts; load it again at the finish line. The workflow
is the same whether you are a delegate session reporting to a
coordinator or a session working directly - the only difference is
where your done-report goes (chat to the coordinator, or directly to
the user).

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
  real `~/.config` or `~/.local` paths. Grep your new tests for
  default-path invocations of side-effecting helpers before running.
- New behavior gets a test that would fail without the change. A test
  that passes on the old code is decoration, not coverage.

## Step 5: QA use cases

`mise run check` does NOT execute `tests/qa/`. Run `mise run qa-auto`
yourself.

- New or changed user-visible behavior gets a use case in
  `tests/qa/auto/` (custom `run(ctx)`, direct assertions, no model
  tokens). Import it from the suite's `index.test.ts` barrel - without
  the import, bun never discovers it.
- Count assertions (uc-005/uc-014/uc-060/uc-112/uc-124 assert skill and
  tool counts) must be updated when you add or remove anything they
  count. They fail qa-auto, not check, so the gate will not remind you.
- If count assertions fail for no obvious reason, the QA master cache
  may be stale: `rm -rf "$TMPDIR"/thatch-qa-master-*` and rerun.

## Step 6: Documentation

Doc-code drift is part of the changeset, not scope creep.

- Features change the **two tiers together**: `docs/user/<feature>.md`
  and `docs/dev/features/<feature>.md`. A change to one without the
  other is a finding.
- User-visible changes get a **root `README.md` check** (new command,
  flag, or count that belongs in the feature list).
- User-facing docs for a new feature or behavior change get a **cold
  read** before they ship: a zero-context reviewer sees only the doc and
  the audience profile; every passage-tied complaint gets verified at
  source and fixed or declined with a reason.
- Docs claims about host behavior are verified against the capability
  gate that controls them, not against the plan or memory.
- Search for deploy automation before deferring any docs surface as
  external: the wiki-sync workflow mirrors `docs/` on every push, so
  the in-changeset update IS the deploy.

## Step 7: Isolation (for anything touching state)

- If your change reads or writes config, databases, or home-directory
  state: verify the test or QA path resolves to fixture dirs
  (`THATCH_DB_PATH`, `XDG_*`, `HOME` all pinned by the runner). A
  structural path-resolution audit is the guarantee; checksums of real
  files are only a tripwire on a machine with live sessions.

## Step 8: Self-review - the structured battery

After implementation and QA, load the `thatch-code-review` skill and
run its specialist lenses on your changeset. The lenses that matter
most depend on the change's shape - state-flow for lock boundaries,
mark-and-sweep for completeness, economy for abstraction weight,
pedantic for naming and doc accuracy - but run the full set the skill
prescribes. Verify every finding at source before folding it into a
fix; fix what is real, decline what is not with a reason.

Your own first pass (re-reading the diff as someone who did not write
it) happens BEFORE the battery - it catches the obvious so the lenses
can catch the subtle. A self-review with zero findings on a substantial
change is a self-review that did not happen.

## The report

When you report done - to the coordinator over chat, or to the user
directly - name each surface and its verdict:

- Gate: pass/fail (and what you did about any failure)
- Tests: added/updated, what they cover
- QA: qa-auto pass/fail, use case added/updated/imported
- Docs: two-tier written, cold-read verdict (N findings, M fixed, K
  declined with reasons). State the cold read RAN; verifying the docs'
  claims against source is evidence-checking, not a cold read, and must
  not be reported as one.
- Isolation: audit clean / not applicable
- Self-review: state WHICH form ran - the full lens battery (the
  structured thatch-code-review fan-out) or an inline pass - stated
  plainly. A skipped battery is reported as skipped, never folded into
  a green-sounding line. Then N findings found, M fixed, K declined
  with reasons

A report that does not name the surfaces is not a report; it is a claim.
