# Plan: issue 37 - `behavior_delete` accepts the behavior id

## Problem

`behavior_list` compact rows show `(id: <uuid>)`, but `behavior_delete` only
accepts a `statement` and resolves it semantically. A behavior codified in a
different session cannot be reliably deleted: the compact row truncates the
statement to 80 chars, and delete did not accept the id.
(sysread/thatch#37, observed on thatch 0.7.6 by martinlocklear.)

The sibling tool `behavior_feedback` already accepts ids first
(`0249a32`, in v0.7.3 and later); delete never got the same path.

## Verified premises

All verified on `main` (766c880) in this worktree:

1. `behavior_delete` args are exactly `{ statement: string; store?: string }`;
   execute resolves via `resolveBehaviorForFeedback` only (semantic cosine
   match plus a 20+ char unique-prefix fallback). No id lookup anywhere in the
   tool. `src/tool-defs.ts:1869-1908`.
2. `behavior_feedback` resolves id-first: `ctx.db.getBehavior(behaviorText)`
   before the semantic path, with the documented "id wins" convention.
   `src/tool-defs.ts:1788-1798`.
3. `ctx.db.getBehavior(id)` is a primary-key lookup (`WHERE id = ?`),
   `src/behavior.ts:101-103` -> `src/scoring-engine.ts:368-372`. A non-id
   string returns null, so trying id first cannot misfire on a plain sentence.
4. Compact `behavior_list` truncates statements to 80 chars;
   `verbose: true` returns the full statement. `src/tool-defs.ts:1853, 1860`.
5. The not-found message of delete says "Use behavior_list to see the exact
   statements" (misleading for compact output); feedback's message says
   "ids and statements". `src/tool-defs.ts:1892-1894, 1800-1803`.
6. `behavior_list`'s description says "Use the ids with behavior_feedback
   (the exact and preferred path)" - delete is not mentioned.
   `src/tool-defs.ts:1826-1832`.
7. Existing delete tests exercise the statement path only:
   `tests/tool-defs-memory-prediction-behavior.test.ts:1084-1105`; QA cases
   `uc-028`, `uc-056`, `uc-109` likewise.

## Design decision

Accept the id in the EXISTING `statement` parameter, resolved id-first, mirroring
`behavior_feedback`'s single-param "id wins" convention. The schema shape does
not change; the arg description and the resolution logic do.

Rejected alternative: a separate optional `id` arg with `statement` made
optional. More honest naming, but it changes the tool schema shape, splits the
resolution into two paths, and diverges from the sibling tool's convention.
The id-wins convention is the one the codebase already documents and tests for
behaviors; passing a uuid into a param named `statement` is cosmetically odd
but governed by the description (the same tradeoff `behavior_feedback` makes
for nudge situation lines). Note the codebase holds two delete conventions:
`prediction_delete` and `locutus_delete` take a dedicated `id` parameter
(`src/tool-defs.ts:1500-1506, 2127-2133`). The feedback convention wins here
because delete shares feedback's resolver and domain. The rejected
alternative needs a schema-shape change (a dedicated `id` arg with
`statement` optional), and avoiding that change is the deciding factor.

## Deltas from the template (`behavior_feedback`, `src/tool-defs.ts:1750-1821`)

| Aspect | feedback (template) | delete (this change) |
|---|---|---|
| Param name | `behavior` | `statement` (kept; schema stability) |
| Id resolution | `getBehavior(trimmed)` first, `src/tool-defs.ts:1795` | same, on the trimmed `statement` value |
| Fallthrough | semantic text match via `resolveBehaviorForFeedback` | same |
| Not-found message | "No behavior with id or text matching ... ids and statements" | updated to match verbatim |
| Ambiguous message | "re-run with the behavior's id from behavior_list" | updated to match (was "re-run with the exact statement") |
| Store arg on id match | ignored: the PK lookup has no store filter, so the id wins across stores; the semantic fallthrough scans `dedupScanStores(store)` = target store + global (`src/tool-defs.ts:115-117`) | same |
| Success result | `[confirm/disconfirm]` + statement + confidence | `[deleted]` + statement + the row's actual store via `rowBefore.store` (unchanged; adding the id here is scope creep) |

The store-arg semantic is inherited from feedback's shipped behavior, not
invented here: ids are globally unique primary keys, so an id match has no
store ambiguity, and the delete confirmation reports the store the row
actually lived in (`rowBefore?.store ?? store`, `src/tool-defs.ts:1906`).

## Steps

1. **Code** - `behaviorDeleteDef` in `src/tool-defs.ts`:
   - description: state the accepted forms (id from compact rows - exact and
     preferred path - or the statement/situation line; id wins).
   - `args.statement` describe: same forms.
   - execute: trim, `getBehavior` id-first, then the existing
     `embedOrFail(resolveBehaviorForFeedback(...))` as the fallthrough.
   - id+store semantic: an id match ignores the `store` arg (globally unique
     PK) and the confirmation reports the row's actual store; the semantic
     fallthrough keeps scanning `dedupScanStores(store)` - identical to
     feedback's shipped behavior.
   - not-found and ambiguous messages: mirror feedback's wording.
2. **`behavior_list` description** - "Use the ids with behavior_feedback and
   behavior_delete (the exact and preferred path)."
3. **Unit tests** - `tests/tool-defs-memory-prediction-behavior.test.ts`:
   new test "behavior_delete accepts the behavior's id": codify, take the id
   from a compact `behavior_list` row using the file's existing regex
   precedent (`list.match(/\(id: ([^)]+)\)/)![1]`,
   `tests/tool-defs-memory-prediction-behavior.test.ts:1144`), delete by id,
   assert `[deleted]` and the store is empty. The not-found test's message
   assertion (line 1104, `"No behavior matching"`) is updated to the new
   wording - the mirrored message is "No behavior with id or text matching
   ..."; all other statement-path tests pass unchanged.
4. **QA use cases**:
   - `uc-109-behavior-feedback-via-situation.ts` gains a delete-by-id step
     (parse the remaining behavior's id from a compact `behavior_list` row
     with the same regex approach - no existing QA case parses ids from rows,
     so this parse is written fresh - then `findTool("behavior_delete")` with
     it, verify `[deleted]` and the store).
     This is the tool-path QA surface: its `run()` already drives the tools
     via `findTool`, which uc-028's DB-level `run()` does not.
   - Message-wording sweep: `uc-056` (docstring line 25, assertion line 52)
     and `uc-028` (docstring line 30) quote the old not-found message and are
     updated to the new wording. No doc file quotes the message (verified by
     grep across `docs/`). No count assertions touched (no tools added or
     removed).
5. **Docs, two tiers**:
   - `docs/user/behavior-engine.md:83` and `docs/user/README.md:196` - the
     two identical `thatch_behavior_delete` table rows: "Delete a behavior by
     id (preferred, from `thatch_behavior_list` rows) or by semantic
     match..."
   - `docs/user/default-behaviors.md:59-62` - the "Delete a default" bullet
     teaches statement-text delete; mention the id as the preferred handle
     (the re-seed-on-startup behavior is unchanged).
   - `docs/dev/features/behavior-engine.md` - name both spots: the Feedback
     section (lines 93-116) documents id-first resolution, and the List
     section's closing ids sentence (lines 129-130) names only feedback as
     the "exact and preferred input"; update both for delete, and note that
     the id path skips the embedding model, so delete-by-id works when the
     embedding model is unavailable (mirroring feedback).
   - Root README: it has no behavior tool list at all - no diff available or
     needed.
   - `docs/dev/README.md:407` - the delete sentence stays accurate as-is;
     while the file is open, add the id mention to match feedback's line 403.
6. **Gate** - `mise run check`, then `mise run qa-auto`.

## Non-goals

- No change to `behavior_list` truncation (verbose mode already returns full
  statements; issue's alternative fix is not needed).
- No change to feedback, codify, or the db layer.
- No schema/store migration; no stored data changes.

## Isolation

Tests run under the runner's pinned fixture dirs; the change adds no new
config, db, or home-directory reads. The id-first branch calls only
`ctx.db.getBehavior`, a pure SQLite read.
