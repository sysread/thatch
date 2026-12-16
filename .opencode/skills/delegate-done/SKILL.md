---
name: delegate-done
description: Definition-of-done for ANY code or artifact change in the thatch repo, whether by a delegate session or directly. Load when the change starts (so the checklist shapes the work) and when you believe it is complete (before committing or claiming done). Covers the quality gate, test coverage, QA use cases, documentation two-tier with cold-read gating, the no-clobber isolation audit, and the self-review report. Prevents the coordinator from having to ask "are docs up to date" after the fact.
---

# Change definition of done

Load this checklist twice: when the change starts, and at the finish line.
Every item exists because skipping it let something drift silently in a
past changeset. The checklist is the same for a delegate session in a
worktree and for a session editing directly - the delegate's report to
its coordinator must name each surface and its verdict.

## Worktree

- Create a worktree first (`opencode worktree_create`); never edit the
  shared main checkout directly. Jeff's live sessions run against it.
  Land via squash-merge of the worktree's HEAD SHA.

## The gate

- Run `mise run check` (typecheck + unit tests + markdownlint). It must
  pass before you commit. Never commit red.
- If a pre-existing failure is unrelated to your change, flag it to the
  coordinator instead of working around it.
- If a failure looks like a flake, rerun once before blaming your change.

## Test coverage

- If the area you are changing is undertested, add tests BEFORE changing
  code. Difficulty writing a test is a structural problem - report it.
- Tests never reach outside their sandbox: temp-dir SQLite,
  `MockEmbeddingModel` from `tests/mocks/embeddings.ts`, no network, no
  real `~/.config` or `~/.local` paths. Grep your new tests for
  default-path invocations of side-effecting helpers before running.
- New behavior gets a test that would fail without the change. A test
  that passes on the old code is decoration, not coverage.

## QA use cases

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

## Documentation

Doc-code drift is part of the changeset, not scope creep.

- Features change the **two tiers together**: `docs/user/<feature>.md`
  and `docs/dev/features/<feature>.md`. A change to one without the
  other is a finding.
- User-visible changes get a **root `README.md` check** (new command,
  flag, or count that belongs in the feature list).
- The user-facing doc for a new feature or behavior change gets a
  **cold read** before it ships: a zero-context reviewer sees only the
  doc and the audience profile; every passage-tied complaint gets
  verified at source and fixed or declined with a reason. The desk's
  editorial skill defines the procedure; the minimum is dispatching the
  read, triaging the findings, and fixing the real ones.
- Docs claims about host behavior are verified against the capability
  gate that controls them, not against the plan or memory.
- Search for deploy automation before deferring any docs surface as
  external: if a workflow mirrors the tracked docs, the in-changeset
  update IS the deploy, and the workflow running green on the landing
  commit is the verification.

## Isolation (for anything touching state)

- If your change reads or writes config, databases, or home-directory
  state: verify the test or QA path resolves to fixture dirs
  (`THATCH_DB_PATH`, `XDG_*`, `HOME` all pinned by the runner). A
  structural path-resolution audit is the guarantee; checksums of real
  files are only a tripwire on a machine with live sessions.

## Self-review

- After implementing, before reporting done: re-read the diff as
  someone who did not write it. Find what you would flag. Fix it. Then
  report the findings you made and what you did about each - a
  self-review with zero findings on a substantial change is a
  self-review that did not happen.
- For delegated work: the coordinator runs the structured review
  battery on the changeset (the thatch-code-review skill's specialist
  lenses). Your self-review is the first pass, not the last.

## The report

When you report done - to the coordinator over chat, or to Jeff
directly - name each surface and its verdict:

- Gate: pass/fail (and what you did about any failure)
- Tests: added/updated, what they cover
- QA: qa-auto pass/fail, use case added/updated/imported
- Docs: two-tier written, cold-read verdict (N findings, M fixed, K
  declined with reasons)
- Isolation: audit clean / not applicable
- Self-review: N findings found, M fixed, K declined with reasons

A report that does not name the surfaces is not a report; it is a claim.
