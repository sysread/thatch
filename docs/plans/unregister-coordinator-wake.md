# Plan: Event-driven close-out wake on chat unregister

Status: REFINED - consensus round 2 (cold read + 7 lenses + round-2 reviewer; both audits PASS, no blockers; the 5 mechanical fold-ins after round 2 are unaudited revisions, disclosed to the desk)
Delegate: umbra-the-grue-baiter-a0005 (session ses_d41358f7dffdKBE84qFXHTlJb7), for coordinator osgar-the-mimic-checker-00042
Jeff greenlight: 2026-12-28, "option (a)" - the desk dispatch's label for the event-driven close-out design (this plan), as opposed to a prompt-level alternative discussed in the dispatch exchange. Not related to the Alternatives section's A/B lettering.

## Problem statement

A session-tab subordinate finishes its work and unregisters from cross-session
chat. Its coordinator must then remember the close-out tail: close the
subordinate's tab and delete its worktree. Under load that tail drops off the
coordinator's stack (three residue instances on 2026-12-28 alone, per the
coordinator osgar-the-mimic-checker-00042's dispatch observation of that
date - the desk's own operational count, no log measurement behind it). The
fix is event-driven: when a stamped subordinate leaves the chat directory,
its coordinator is woken with one line so it closes the tab and worktree
immediately.

SCOPE: opencode hosts only (v1 and v2). The spawn stamp exists only on
opencode (see Verified machinery); Claude Code / MCP subordinates have no
stamp, so their leaves are silent no-ops. Carrying the stamp on Claude Code
is a named upstream gap (src/claude-plugin/lifecycle.ts:252-254), explicitly
out of scope here.

## Verified machinery (all read at source today, main @ 94b2159)

- Spawn stamp: `session_tab` writes `thatch.coordinatorSessionID` into the
  subordinate session's metadata (src/tool-defs.ts:3987 via
  `ctx.sessionTabHost.spawnSubordinate`; the only stamp writer is
  src/opencode/v2.ts:~802-810 inside `spawnSubordinate` at :787 -
  `session_tab_open` at tool-defs.ts:4060 passes the id to `openTab` only,
  which writes no metadata). Read pattern:
  `caps.sessionGet(id).metadata.thatch.coordinatorSessionID`
  (src/runtime.ts:562-568). Claude Code sessions do NOT carry the stamp;
  routing their notices is "a named gap, not wired here"
  (src/claude-plugin/lifecycle.ts:252-254).
- All chat leaves funnel through `ChatStore.unregister`
  (src/chat.ts:1065-1096, sync, DB-layer: leave tombstone + name claim + row
  delete in one transaction) via `db.unregisterChatSession` (src/db.ts:2304).
  Call sites:
  - tool-defs.ts:3775 - `chat_unregister` tool, reason "explicit"
  - runtime.ts:2950 - wrap-up exit, reason "exit"
  - runtime.ts:3008, 3026 - machinery corpse cleanup, reason "deleted"
  - runtime.ts:3176 - session.deleted, reason "deleted"
- The chat poller (src/chat.ts:2987, 30s interval) delivers pending mail to
  hosted sessions. It never observes roster leaves; there is no roster-diff
  anywhere.
- Wake precedent (watcher death): `deliverWatcherDeathNotices`
  (src/runtime.ts:547-607) reads the stamp, places a durable `watcher_death`
  runtime_state row, banners the user (always), then gates a direct
  `caps.promptSession` push on `canPromptSession` (src/runtime.ts:488,
  compacting + busy-status gate); success deletes the row, failure keeps it
  for the coordinator-scoped pickup `surfaceWatcherDeaths`
  (src/runtime.ts:1451-1467, ID-match alone, row deleted on delivery).
- `caps.promptSession` enqueues a prompt for any session by ID through the
  host API; it is not instance-local (the death-notice path relies on this).
- The wake gate is INSTANCE-LOCAL: `canPromptSession` reads the per-instance
  `compacting` set and `sessionStatus` map (runtime.ts:488-491, fed at
  ~2872-2877). A worktree subordinate's instance never sees the
  coordinator's status events, and absence from the map is treated as idle
  (runtime.ts:480-483) - so for the common cross-instance case the gate is
  effectively always-open, and a mid-turn coordinator can be interrupted.
  This is the death path's own accepted residual ("a stale 'idle' can wake
  into a mid-turn session", runtime.ts:485-487); this plan inherits it
  rather than fixing it.
- `runtimeStatePut` is an upsert (`ON CONFLICT (kind, session_id) DO
  UPDATE`, src/db.ts:~2314-2321): last write wins; `created_at` is
  overwritten, so the TTL clock restarts on overwrite.
- Chat row name is readable before unregister: `db.findChatSession(id)?.name`
  (runtime.ts:2945 - an inline expression there, not a bound variable; the
  implementation hoists it to a const). After unregister the row is gone.
- Tab-close cleanup deliberately never unregisters chat (verified:
  src/opencode/v2.ts:877 `closeTab` only emits `tab_closed`). This plan
  does not touch the tab-close path.
- Rehydration/prune touchpoints a new runtime_state kind must join (from
  docs/plans/watcher-death-notice-removal.md + greps): the foreign-pid
  rehydration keep-condition src/runtime.ts:1127 (the LOAD-BEARING one; the
  same-pid per-kind branch at :1259 is explicitness only - unknown kinds
  already survive untouched via the fallback at :1268-1269); the journal
  prune call-site list :1831; the dead-directory exemption in
  src/extraction.ts:607 (age-only doom). The death branch at :1259
  `continue`s BEFORE the `rehydrated` bookkeeping at :1271-1272 - the new
  branch must do the same, or the leaving session's ID lands in
  `rehydratedSessions` and gets a spurious "[thatch] plugin reloaded" ping.

## Decision 1 - hook point: the leave sites, runtime layer

The wake helper lives in runtime.ts next to `deliverWatcherDeathNotices` and
is invoked from the two wake-worthy leave sites. NOT inside
`ChatStore.unregister` (the DB layer is sync and has no host capabilities;
note: this layering is structural fact, not a recorded rule - the
implementation's comment must present it as such). NOT a poller roster-diff
(the coordinator's runtime would need to track its subordinate set as new
durable state, with restart gaps - re-implementing what the leave site
already knows).

Cross-process safety: the push goes through the host prompt API addressed by
session ID, exactly the death-notice precedent, so the wake fires regardless
of which instance/process executes the unregister.

Tool-path seam: `CoreContext` (src/tool-defs.ts:207 - the seam type every
precedent lives on; NOT opencode's own `ToolContext` plugin type) gains an
optional async callback
(`notifyCoordinatorOfChatLeave`), wired UNCONDITIONALLY by the runtime's own
tool-context construction - closing over `caps` + `db`, both runtime-owned -
NOT through the v2-only `sessionTabHost` seam object (which is wired by the
v2 adapter only and degrades when the rpc surface is missing, v2.ts:178-189).
This keeps the tool-path wake working on v1 and v2 alike (on v1 the claim
is theoretical - only v2's `spawnSubordinate` writes the stamp, so no v1
session can carry one - but the unconditional wiring costs nothing and
keeps the seam host-agnostic). The pattern
precedents are `sessionTabHost` (tool-defs.ts:324) and `wrapUpGreenlight`
(tool-defs.ts:331, wired at runtime.ts:2182 via extensions at
tool-defs.ts:4403).

- `chat_unregister` tool: reads the row name BEFORE unregistering (hoist
  `db.findChatSession(identity.sessionID)?.name ?? null` to a const), then
  after a successful unregister (gated on `removed`, tool-defs.ts:3776)
  fires the wake as a fire-and-forget continuation (try/catch +
  console.error, matching the emitChatLeave pattern at
  tool-defs.ts:3782-3786). The helper's structure makes this safe against
  the v2 plugin-reload dispose race: the ROW WRITE IS SYNCHRONOUS and comes
  first; the `disposed` check guards only the push. A reload that lands
  after the row write leaves the row for the reloaded instance (the
  reload-ownership rule the plan already cites) and the coordinator still
  gets it by pickup - no loss window.
- Exit path (runtime.ts:2950): the wake is AWAITED between the unregister
  and `exitHost`. The exit path must NOT copy the tool path's
  fire-and-forget: at exit, a process-shutdown or instance-dispose race
  could pass the disposed check before the push lands - awaiting closes
  that window. Two host round trips of exit delay is the cost; trivial.

## Decision 2 - wake content

New `chatLeaveWakeNotice(name, sessionID)` in src/prompts.ts (next to
`watcherDeathNotice`, :1690), one line, pinned by test:

    "<name>" (session <id>) left the chat directory - close out its tab and worktree.

Delivered as a single synthetic text part via `caps.promptSession`
(same shape as runtime.ts:598-601). The close-out check for uncommitted
work in the worktree stays in the coordinator's skill knowledge
(artifacts/skills/thatch-coordination.md, tab-hygiene section update) - the
one-line wake points at the close-out; the skill owns the checklist.

## Decision 3 - guards

1. Stamp present on the leaving session, else NO-OP ENTIRELY: no row, no
   banner, no push. The stamp check PRECEDES the row put (the death path
   writes the row first and deletes it when no coordinator exists,
   runtime.ts:576-592; the leave path must not copy that shape).
2. Self-wake guard: stamp === leaving sessionID is skipped (defense in
   depth; session_tab cannot produce it).
3. Reason filter: only "explicit" and "exit" wake. "deleted" (machinery
   corpse cleanup and session.deleted bookkeeping) never wakes: a deleted
   session's close-out is the confirmed-death/tab-closed path's job, and
   waking there would double-notify.
4. `canPromptSession` gate before the push. KNOWN BLINDNESS: the gate is
   instance-local (Verified machinery), so for cross-instance pushes - the
   common worktree case - it is effectively always-open and a mid-turn
   coordinator can be interrupted. Accepted residual, identical to the
   death path's; fixing the gate is out of scope.
5. Degrade, split by failure kind (the death path's own "a closed gate is
   not a throw" distinction, src/runtime.ts:595-596):
   - Gate-false (same-instance compacting/mid-turn): row kept, SILENT - no
     banner. The coordinator is alive and busy; the pickup delivers the
     notice on its next prompt. A busy coordinator is the common case under
     load, and toasting on every busy-leave would train Jeff to ignore
     banners (desk ruling, recorded in cross-session chat message id 11795,
     2026-12-28 22:38Z - the desk speaks for the close-out UX here; Jeff's
     on-record ruling covers the death path's banner-always, which this
     diverges from deliberately).
   - Thrown push (host error - coordinator unreachable/dead): row kept AND
     user banner toast (`caps.showToast`, warning): "subordinate <name>
     left the chat directory but its coordinator could not be woken - close
     out its tab and worktree". The user banner and a later coordinator
     pickup can BOTH act; that is intentional - the row is the durable
     channel and the close-out action is idempotent.
   Divergence from the death template, which banners always: a successful
   or merely-deferred leave must not toast on every subordinate unregister.

## Notice stacking (documented, accepted)

On a stamped subordinate's exit, two notices can reach the coordinator:
the pre-unregister `watchers.sessionDied` (runtime.ts:2945) can place a
`watcher_death` row/push for armed watchers, AND the new wake fires for the
close-out. Both are correct and carry different news (watcher state vs
close-out instruction); the stacking is documented here so a reviewer does
not file it as a double-notify bug. Suppressing the wake when a death notice
fires would lose the close-out line, which the death notice does not carry.

## Durable row and pickup

New runtime_state kind `chat_leave_wake` (named to avoid prose collision
with the `chat_leave_tombstones` table - two same-named different-lifetime
mechanisms in one feature area is a bug factory), keyed by the leaving
session's ID: `{ name, at, reason, coordinatorSessionID }` (no targets, no
project). Lifecycle mirrors `watcher_death`:

| State | Transition | Winner / rule |
|---|---|---|
| absent | -> placed | leave with stamp, reason explicit/exit, push attempted |
| placed | -> deleted | push succeeded (delivered immediately) |
| placed | -> placed (overwritten) | a later leave by the same session: upsert, LAST LEAVE WINS (fresh name/at/reason; TTL clock restarts) |
| placed | -> delivered by pickup | coordinator's next prompt, ID match alone |
| placed | (unchanged) | session.deleted bookkeeping: a pending row is NEVER pruned by session deletion - it delivers by pickup or ages out |
| placed | -> deleted by TTL | age > RUNTIME_STATE_TTL_MS (dead-directory exempt) |
| never placed | (no stamp / self-stamp / reason deleted / unregister failed) | no wake, no row, no banner |

Pickup: a SIBLING function next to `surfaceWatcherDeaths` (same call site,
runtime.ts:~2426), NOT an inside-out generalization - the death pickup's
malformed-row cleanup keys on `targets` (runtime.ts:1456-1459) and would
delete targetless chat_leave_wake rows as malformed. Routing stays
coordinatorSessionID === forSessionID, row deleted on delivery. The
sibling pickup states its toast policy in code: NONE - the wake is
coordinator-facing; the user only hears about thrown pushes (guard 5).

Touchpoints that gain the `chat_leave_wake` kind:
- foreign-pid rehydration keep-condition runtime.ts:1127 + its own
  `leaveRowWorthKeeping` predicate (name/at/coordinator fields; the death
  path's `deathRowWorthKeeping` at :1037-1044 is watcher-specific)
- same-pid per-kind branch :1259 - add it for explicitness, mirroring the
  death branch INCLUDING the early `continue` before the `rehydrated`
  bookkeeping (:1271-1272) so the leaving session is never pinged
- journal prune call-site list :1831
- dead-directory exemption in src/extraction.ts:607 (the row is written
  under the leaving session's WORKTREE directory; the worktree may be
  deleted before pickup - same reason watcher_death is exempt)
- docs/plans/generalized-session-heartbeat.md:12 and :88-91 already flag
  that a future heartbeat pickup consumes `watcher_death` rows: add one
  line there noting it must learn `chat_leave_wake` too.

## Decision 4 - no wake loops and no double wakes

The wake is a one-shot prompt per leave event. The coordinator does not
unregister in response. A nested coordinator (itself a subordinate) that
later leaves wakes ITS coordinator - correct by construction. The self-stamp
guard covers the degenerate case.

Per-site arming rule (closes the explicit-unregister-then-exit double-wake
gap): each leave site fires the wake ONLY when its own
`db.unregisterChatSession` call returned true (a row existed). The
`chat_unregister` tool already gates on `removed` (tool-defs.ts:3776); the
exit path currently ignores the return value (runtime.ts:2950) and the
implementation must change it to gate the wake the same way. A subordinate
that unregisters explicitly and then exits therefore wakes once - the exit
path's unregister returns false.

Delivery is at-least-once under one failure: a push that succeeds followed
by a row-delete throw leaves the row for pickup - a second, identical
notice. This is the death path's accepted residual (same push-then-delete
ordering, src/runtime.ts:600-603); the close-out action is idempotent, so a
duplicate notice costs a no-op line. Acceptance criterion 1's "exactly
once" means exactly once under normal operation, at-least-once under that
failure.

SEMANTIC ASSUMPTION (stated, load-bearing): "unregister" is treated as
"done" - the wrap-up checklist owns unregistering, so a wake may yank the
tab. A future subordinate pattern that unregisters MID-TASK would get its
tab closed prematurely; if such a pattern emerges, the wake needs a
"still working" reason or the checklist changes. Recorded here so the
assumption is visible, not assumed invisible.

Row collision on repeated leaves (unregister, rejoin, unregister again
while a row is still placed): `runtimeStatePut` is an upsert - the row is
OVERWRITTEN, last leave wins, carrying the fresh name (a rejoin re-mints
the handle) and timestamp. No queue, no error.

## Blast radius and consumers

- Every `chat_unregister` caller: stampless sessions (the vast majority,
  and ALL Claude Code / MCP sessions - they never carry the stamp) see zero
  behavior change beyond one metadata read. Stamped opencode subordinates
  gain the wake - the feature.
- Exit path: one awaited helper call (row write + push attempt) before
  `exitHost`; two host round trips of exit delay.
- The pickup call site: surfaces two row kinds now (sibling function).
- Rehydration/prune/sweep: enumerated above; existing watcher_death tests
  must stay green. Nothing counts runtime_state kinds (no doctor/stats/QA
  count assertions on totals - grepped).
- v1 hosts: exit-path wake works (shared runtime); tool-path wake works
  because the seam is wired unconditionally by the runtime. Multi-host
  setups sharing the chat DB: runtime_state is per-machine
  (docs/plans/shared-storage-drivers.md:251 does not list it as shared) and
  `caps.promptSession` is host-local - a subordinate leaving on machine A
  with its coordinator on machine B gets a guaranteed warning banner and a
  row stranded until TTL. Same residual as the death path; one sentence in
  docs/user/cross-session-chat.md.
- No schema migration (runtime_state is a kv journal).

## Migration and rollback

Additive change, single commit range, no data migration. Rollback: revert
the commit; leftover chat_leave_wake rows are inert - the old code never
reads the kind, and they self-clean at the next daemon restart (the
foreign-pid rehydration fall-through deletes unknown kinds,
src/runtime.ts:1150); a same-pid reload keeps them until that restart.

## Intent breadcrumbs (comments the implementation writes)

- At the seam + helper: why the wake exists (the close-out tail drops off
  the coordinator's stack under load; the desk's three residue instances
  2026-12-28) and why the hook is at the leave sites, not the DB layer or
  the poller.
- At the notice: it is ONE LINE - it points at the close-out; the
  verify-then-close checklist lives in the coordination skill.
- At the DB-layer boundary: the leave site needs host capabilities (async
  metadata read, prompt push) that the sync DB layer does not have -
  stated as structural fact, not cited as a recorded rule.
- At the reason filter: why "deleted" never wakes (death bookkeeping owns
  that surface; double-notify).
- At the banner divergence: why the user only hears about THROWN pushes,
  and that the divergence from the death path's banner-always is deliberate
  (desk ruling, chat id 11795).
- At the seam choice: the wake deliberately does NOT ride CHAT_LEAVE_EVENT
  - that rpc event is TUI/GUI transport, deliberately pump-untranslated
  (src/session-tab-shared.ts:34-37), its payload lacks the name, and the
  exit path has no bus. Prevents a future "consolidation" that would break
  the exit-path wake.
- At the exit path: the await-before-exitHost ordering (the disposed-check
  race that would lose the row write).
- At the stacking: exit can produce both a death notice and the wake;
  different news, both correct.

## Reviewer orientation

A subordinate leaves chat; the runtime that executes the leave reads the
leaving session's coordinator stamp and pushes a one-line close-out notice
to that coordinator, with a durable row for later pickup when the push
cannot land, and a user banner only when the push throws. The leave sites
call the helper (each gated on its own unregister success; the exit path
awaits it); the DB layer and the poller are untouched; the only shared-state
change is a new runtime_state kind (`chat_leave_wake`) that mirrors
watcher_death's lifecycle. opencode-only by the stamp's existence.

## Alternatives considered

A. Chat-mail close-out: the runtime sends a chat message from the leaving
   session to the coordinator's handle BEFORE unregistering, reusing the
   entire mail machinery (durability, budgets, poller wake). No new
   runtime_state kind, no pickup/rehydration edits. REJECTED by the desk
   (chat id 11795): ~30s latency and the closed-tab silent-swallow family -
   the exact failure class this feature exists to kill - are disqualifying;
   an event-driven close-out that can itself be swallowed by tab state is
   an irony too far.
B. Poller roster-diff: rejected - new durable subordinate-set state on the
   coordinator side, restart gaps, re-implements knowledge the leave site
   has for free.
C. Machinery auto-close (runtime closes tab + worktree itself at the leave
   site): rejected - destructive without the coordinator's verification
   (the worktree can hold unpushed work), and the TUI deliberately ignores
   the leave event, so tabs would leak anyway. The wake keeps the
   destructive decision with the party that owns verification.

## Acceptance criteria

1. A stamped subordinate's "explicit" or "exit" leave wakes its coordinator
   exactly once under normal operation: immediately when the push lands,
   else via pickup on the coordinator's next prompt. At-least-once under
   the push-succeeds/delete-throws failure (Decision 4).
2. Stampless leave: nothing (no wake, no row, no banner).
3. Self-stamped leave: nothing.
4. "deleted"-reason leaves: nothing.
5. Gate-false: durable row survives, SILENT (no banner); coordinator picks
   it up on next prompt; row deleted on delivery. Thrown push: row
   survives AND user banner fires.
6. A session that unregisters explicitly and then exits wakes once.
7. A pending row survives session deletion; it delivers or ages out.
8. Rehydration of a pending row never prompts the leaving session.
9. No wake loop is possible; no schema migration; all gates green
   (mise run check, lint-md, qa-auto) with logs to files.

## Tests (added before code)

- prompts: chatLeaveWakeNotice wording pinned.
- runtime/tool path: wake fires on explicit unregister with stamp; no wake
  stampless; no self-wake; "deleted" silent; gate-false keeps row silently;
  thrown push keeps row + banner; success deletes row; exit path gates its
  wake on its own unregister return (explicit-then-exit wakes once);
  exit path AWAITS the wake before exitHost (no lost row on dispose race);
  repeated leave overwrites the row (last wins); session.deleted leaves a
  pending row alone. (Mirror the opencode-v2-adapter-caps/pump death-row
  tests at tests/opencode-v2-adapter-pump.test.ts:195-205 and
  tests/opencode-v2-adapter-caps.test.ts:375-427; the tool-path seam
  injection mirrors tests/tool-defs-watch-chat.test.ts:613-668.)
- state-persistence: chat_leave_wake prune/TTL + foreign-pid rehydration
  keep (mirror tests/state-persistence.test.ts:1028-1086, 1663-1696), plus:
  rehydration never adds the leaving session to the rehydrated-ping set.
- extraction sweep: dead-directory exemption for chat_leave_wake (mirror
  tests/extraction.test.ts:724-742).
- QA: auto UC for the event-driven close-out (subordinate unregisters ->
  coordinator's next prompt carries the one-line notice), imported into the
  suite barrel.

## Docs (two-tier, same changeset)

- docs/user/cross-session-chat.md: unregister's side effect now includes
  the coordinator wake; opencode-only scope; the multi-host stranded-row
  residual (banner + TTL).
- docs/dev/features/session-tabs.md: the close-out tail is event-driven;
  stamp exists on opencode only.
- artifacts/skills/thatch-coordination.md: tab-hygiene section - close-out
  is wake-driven; the coordinator still verifies (uncommitted work check)
  and performs the close, but no longer must remember it.
- docs/plans/generalized-session-heartbeat.md: one-line pointer that the
  future pickup learns chat_leave_wake.
- README: no new tool or count; verify no drift.
- Cold read on the user-facing doc prose before landing.

## Process

Worktree (desk-created) before any edit; commit early; gates: mise run
check + lint-md + qa-auto, logs to files; NO push; report to the desk,
which verifies and lands under the greenlight.
