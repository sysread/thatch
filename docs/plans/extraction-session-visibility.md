# Extraction Session Visibility

## Synopsis

Martin reported the opencode mobile/web conversation list filling with
noise: dozens of `thatch-extraction` sessions, all with unread dots.
The design fixes it by spawning extraction children as true subagent
children of the triggering parent session, which the conversation
list's `parentID=null` query never shows.

Status: the core design (create with `parentID`; update the stale
comments; keep the eager `childToParent` set, idle cleanup, and corpse
sweeps unchanged) is implemented in this repo. The optional
archive-on-create hardening below was considered and is NOT part of the
implementation - the true-child linkage already removes the child from
the conversation list, and archive would add a second mechanism to the
same effect.

Investigated 2026-12-31 against thatch and opencode (anomalyco/opencode
source checkouts). Verified live the same day: against a local
`opencode serve` driven by the pinned `@opencode/client` 2.2.5, create
with `parentID` returns the parent on the child's info, the server
replaces the passed location with the parent's directory, and a
`parentID=null` list query excludes the child.

## Problem

The opencode mobile/web app's conversation list fills with noise:
dozens of `thatch-extraction` sessions, all with unread dots. These
are the child sessions thatch's extraction worker spawns in the
background, and they are fully user-visible.

## How the noise is produced

`triggerExtraction` (`src/runtime.ts`) fires when a parent session
goes idle with pending buffer interactions. It creates the extraction
child through the plugin capability seam:

- `caps.sessionCreate({ title: "thatch-extraction" })`.
- The v2 adapter implemented that capability with
  `session.create({ location: { directory: worktree }, title })` - a
  TOP-LEVEL session in the parent's project directory.

The adapter's comment used to say "the session API cannot create a
CHILD session (no parentID in its create input)". That claim was
stale: the pinned SDK (`@opencode/client` 2.2.5) declares
`SessionCreateInput.parentID`, and the server honors it (when
`parentID` is present, the server ignores the passed `location` and
uses the parent session's directory). The session was made
top-level deliberately once and the API has since grown the field.

The child is deleted on completion (`sessionDelete`; runtime cleanup
at idle), but corpses accumulate whenever cleanup misses (daemon
restart, prompt failure timing, dead-directory strands - 81 corpse
rows by 2026-10-07 per `docs/dev/gotchas.md`). Every live or corpse
child was a top-level session, so all of them landed in the
conversation list.

## How the mobile app sources its conversation list

OpenCode Web (the mobile-capable PWA, `packages/desktop/apps/web`)
shares the desktop data layer. The session index it renders is
fetched with:

```
GET /api/session?parentID=null&archived=false&order=desc&limit=500
```

(`SESSION_INDEX_PATH` in
`opencode/packages/desktop/crates/opencode-kit/src/client/worker.rs`).
So the list shows exactly:

1. ROOT sessions only (`parentID=null`). Task-tool subagents and any
   other child sessions never appear.
2. Non-archived sessions only (`archived=false`).

The unread dot is a client-side comparison of server timestamps
(`opencode/packages/tui/src/context/session-tabs.tsx`, the same
`time.viewed` / `time.idle` semantics the web app reads off session
info): a session is unread when it has an `idle` time and either has
never been viewed or its last idle is newer than its last view.
`Session.view` in core guards the event.

## Option (a): a visibility flag on session creation

**Verdict: not available as asked; the goal is achievable through the
two mechanisms opencode already ships.**

The create input accepts only `id`, `parentID`, `title`, `agent`,
`model`, `location`, `metadata`, `permissions`
(`opencode/packages/server/src/handlers/session.ts`). There is no
hidden / unlisted / visibility field on create, and none in the SDK
or the mobile list query.

What opencode has instead, both proven in-tree:

- **Child sessions** are invisible to the root-session list by
  construction (the list query filters `parentID=null`).
- **Archived sessions** are excluded by the list query. opencode's
  own machinery uses create-then-archive:
  - the home-memory plugin creates its maintenance session then
    immediately `session.update({ sessionID, archived: true })`
    (`opencode/packages/core/src/plugin/home-memory.ts`);
  - `opencode run --archived` does the same after the run creates
    its session (`opencode/packages/cli/src/run/run.ts` - update
    with `archived` so scripted runs stay out of lists, CHANGELOG
    PR #61270).

Archive is a pure event stamp with no execution side effects
(`Session.archive`; the projector only sets `time_archived`). An
archived session keeps running and stays promptable - home-memory
prompts its archived maintenance session repeatedly.

## Option (b): spawn workers that never enter the list

**Verdict: works today, no opencode change required. This is the
implemented fix.**

Create the extraction child as a true child of the triggering parent
session:

```ts
session.create({ parentID, title: EXTRACTION_CHILD_TITLE })
```

The pinned SDK supports it, the server supports it, and the child
then sits in the same class as Task-tool subagent sessions, which
the conversation list never shows. Everything downstream keeps
working unchanged:

- thatch sets `childToParent` eagerly anyway and the
  `session.created` event now carries the parent natively, so the
  mapping is doubly set (idempotent, as the code comments). The
  eager set is the redundancy guarantee: the event pump is async,
  and the mapping must exist before the child's first payload fetch.
- Tool-side target resolution resolves the child to its parent's
  queue through `childToParent`, not through any list - unaffected.
- Cleanup deletion at idle is unaffected.

Two incidental wins:

- The `-c` "continue last session" hazard disappears: the old
  comment existed precisely because extraction children were
  top-level and newer than the user's real sessions. As children,
  they are skipped by newest-root logic by definition.
- Corpses stop polluting the list even when cleanup misses, because
  a corpse child is still a child.

Tradeoffs:

- The child inherits the parent's location: when `parentID` is
  present the server ignores the passed `location` and uses the
  parent session's directory, which is the same directory today -
  no behavior change. Verified live (see Synopsis).
- The child may surface in the parent session's own subagent UI
  surface (opencode's desktop/web subagents feature lists a
  session's direct children,
  `opencode/packages/core/src/session/compaction-subagents.ts`).
  That is correct visibility - machinery next to the work that
  triggered it - and it does not touch the conversation list.

Not viable: routing extraction through the harness's own Task tool
dispatch. Extraction must stay plugin-driven and event-lifecycled -
thatch removed model-driven handshakes deliberately (invariant 2,
`docs/dev/features/extraction.md`), and the Task tool route would
reintroduce model cooperation as a load-bearing step.

## Option (c): mark the spawned session read post-spawn

**Verdict: partially possible, weak; do not rely on it.**

The unread state lives in `time.viewed` vs `time.idle` on the
session row. There is a server route to advance it
(`session.view`, `opencode/packages/server/src/handlers/session.ts`),
but:

- The guard only publishes a Viewed event when the passed `idle` is
  not after the session's current `time.idle` and does not regress
  an existing `viewed` (`core/src/session/session.ts`). A
  just-spawned, still-running child has no `idle` for this
  execution yet, so a mark-read at spawn time is a silent no-op.
  The unread dot appears as soon as the child's run records state.
- Marking read after the child goes idle is possible in principle,
  but the child is deleted at idle by thatch's own cleanup - the
  mark would only matter for corpse cases.
- The plugin's `SessionDomain` does not even include `view`
  (`opencode/packages/plugin/src/promise/session.ts`), so the
  plugin would need a wider seam or a raw HTTP call.

Marking read removes the highlight, not the row. The dozens of
`thatch-extraction` entries would remain in the list, just dimmer.
It treats one symptom.

## Decisions

| Decision | Choice | Rationale |
|---|---|---|
| Visibility mechanism | True child (`parentID` on create) | The mobile/web list filters `parentID=null`; child sessions are excluded by construction, no opencode change needed |
| Eager `childToParent` set | Keep (redundant-but-load-bearing) | The session.created event pumps asynchronously; the mapping must exist before the child's first payload fetch |
| Archive-on-create hardening | Not implemented | Same effect as the child linkage for the list; a second mechanism would be redundant |
| Session cleanup (`sessionDelete` at idle) | Unchanged | A completed extractor still should not linger in the parent's subagent surface or server storage |
| Option (c) mark-read | Rejected | Silent no-op at spawn; removes the dot, not the row |

## Source index

| Claim | Source |
|-------|--------|
| Spawn call | `src/runtime.ts` (`triggerExtraction`) |
| Adapter create (was top-level, stale comment) | `src/opencode/v2.ts` (`sessionCreate`) |
| SDK create input has parentID | `@opencode/client` 2.2.5 `promise/generated/types.d.ts` (`SessionCreateInput`) |
| Server create honors parentID | `opencode/packages/server/src/handlers/session.ts` |
| List query (root, non-archived) | `opencode/packages/desktop/crates/opencode-kit/src/client/worker.rs` `SESSION_INDEX_PATH` |
| List filter fields | `opencode/packages/schema/src/session.ts` |
| Unread rule | `opencode/packages/tui/src/context/session-tabs.tsx` |
| View guard | `opencode/packages/core/src/session/session.ts` |
| View route | `opencode/packages/server/src/handlers/session.ts` |
| Plugin domain lacks view | `opencode/packages/plugin/src/promise/session.ts` |
| Archive stamp, no side effects | `opencode/packages/core/src/session/session.ts` |
| Create-then-archive precedent | `opencode/packages/core/src/plugin/home-memory.ts` |
| `run --archived` same pattern | `opencode/packages/cli/src/run/run.ts` |
| Subagent children list | `opencode/packages/core/src/session/compaction-subagents.ts` |
| Extraction design + invariants | `docs/dev/features/extraction.md` |
