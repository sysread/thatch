# Session Lifecycle Management (opencode)

Behavior is described in runtime terms; the host-surface registrations and the HostCapabilities mapping are in [opencode-plugin.md](opencode-plugin.md).

opencode emits bus events for session lifecycle changes. Thatch subscribes to these events to manage the extraction pipeline, send session-start reminders, handle child session cleanup, and resolve wrap-up commands.

## What it does

- Session-start reminder + hygiene heartbeat for top-level sessions
- Child session tracking (`childToParent` map, `parentSnapshots`)
- Direct extraction: trigger child session when parent goes idle with pending buffer
- Extraction child lifecycle: created on parent idle, drains parent's snapshot on completion, deleted after
- Sub-agent lifecycle: task-dispatched sub-agents complete accepted entries but are not deleted
- Session error recovery: child errors requeue parent's accepted entries
- Session deletion recovery: child deletion requeues; parent deletion completes accepted entries
- Stranded-session self-heal: sessions whose recorded directory is gone (a merged + deleted worktree) are deleted when machinery (`thatch-extraction` corpses) and moved to the project's canonical checkout when real
- Location-switch hand-off: a session moved mid-life (`session.moved` event) is un-hosted by the old instance and adopted by the new one, so chat wake delivery follows the session
- Wrap-up commands: `/thatch/compact` and `/thatch/exit` arm a greenlight check; each resolves on the model's zero-arg tool call (`thatch_compact` / `thatch_exit`) and the next idle

## How it works

### Event handler (`src/runtime.ts`, shared by both adapters)

Subscribes to all session bus events. Dispatches based on `event.type`.

### session.created with parentID (child session)

1. Record `childToParent.set(childID, parentID)`
2. Snapshot the parent's current pending buffer: `parentSnapshots.set(childID, [...extraction.peek(parentID)])`
3. Return early -- child sessions don't get the session-start reminder

The snapshot is journal-recovery data only (restored child bookkeeping
after a reload); live delivery is claim-based: the child's payload fetch
records exactly which entries it received, and its completion signal
consumes only those.

### session.moved (location switch)

A v2 session's project location can change mid-life: the user's
`session_move`, the stranded-session sweep's move, or opencode's
"location unavailable" recovery dialog. opencode publishes a
`session.moved` bus event carrying the new directory and routes it to BOTH
the old and the new directory's plugin instances; the v2 pump forwards it
past the generic instance gate and each instance reacts on its own
membership:

- **Moved away** (the session was hosted here, the new directory is not
  ours): release hosting -- drop the status-map key, the rehost/resume
  sets, and the hosted journal row (so a reload cannot resurrect it).
  Without the release the old instance keeps heartbeating and delivering
  for a session that no longer lives here; when its own directory was also
  deleted, the delivery guard silently skips the prompt while the chat
  delivery loop stamps the mail delivered -- the wake-accepted-but-never-
  executed zombie (issue #25).
- **Moved here**: adopt the session into hosting (the `movedInSessions`
  set plus a durable hosted-journal merge), so wake delivery resumes from
  this instance without waiting for the session's first turn.

The stranded-session sweep's own move path releases hosting eagerly (same
routine, before the event round-trip) because the sweep performed the move
itself and needs no event to know. A move whose `session.moved` event was
never observed (a move across a plugin reload) is caught by the hosted
directory re-verification: init and each poll cycle compare the hosted
set's directories against `session_v2` in opencode.db and release
move-aways (see cross-session-chat.md).

### session.created without parentID (top-level session)

- Send session-start reminder as a turn-free `noReply` delivery (`session.synthetic({ resume: false })` - a synthetic inbox item that starts no model turn; the bubble materializes at the session's next turn)
- The reminder includes the hygiene heartbeat (pending dedup pairs, stale count, orphaned branch memories) when any signal is non-zero
- See [hygiene.md](hygiene.md)

### session.status idle -- extraction child

When a child created by `triggerExtraction` goes idle:

1. `completeClaimed(childID)` -- consume only the entries this child
   claimed via its payload fetch. A no-claim idle is a no-op: a child that
   never fetched processed nothing, and its idle signal must not drop
   entries another extractor holds. Held entries with no completer are
   bounded by the 15-minute stale reaper
2. Fire a toast with extraction metrics (new/updated/deleted counts) -- only if memories were actually written
3. Clean up all maps: `extracting`, `childToParent`, `parentSnapshots`, `childMetrics`, `extractionChildren`
4. `consume(childID)` -- drain child's own buffer
5. Delete the child session via `session.remove`

### session.status idle -- task-dispatched sub-agent

When a task-dispatched sub-agent (not created by `triggerExtraction`) goes idle:

- `completeClaimed(childID)` -- complete only what THIS child claimed via
  its payload fetch (a no-claim idle consumes nothing)
- Does NOT drain the buffer or delete the session -- the task tool that dispatched the sub-agent needs to read its output

### session.status idle -- parent session

When a parent session (no parentID) goes idle:

- Wrap-up resolution first (below): a pending wrap-up resolves here only when greenlit, and a greenlit action returns early
- `requeueStaleAccepted()` first: accepted entries whose completion signal never came (15 min) return to pending
- If not compacting, not already extracting, and buffer has pending interactions: `triggerExtraction(sessionID)`
- On failure: log error, clear `extracting` flag (the next idle retries -- there is no model-facing nudge fallback)

### Wrap-up commands (`/thatch/compact`, `/thatch/exit`)

User-invoked slash commands, shipped as command markdown synced by the plugin (see `src/commands.ts`). The template instructs the model to flush pending fact extraction (`thatch_get_extraction_payload` + `thatch_extraction_done`), finish promised memory writes, and surface unaddressed todos -- then greenlight only when safe to proceed. Text typed after the command is forwarded into a labeled `# User Message` section ahead of the `# Pre-*-wrap-up` checklist section (opencode's `$ARGUMENTS` substitution): the headers give the user's words provenance, so they cannot be misread as part of the wrap-up instructions. opencode's substitution is purely mechanical with no default-value form (verified against v1.18.30), so the template cannot switch on emptiness; instead the section always carries a fallback line telling the model to treat an empty section as n/a (bare command, no user text).

The greenlight protocol is the same for both kinds:

- The model greenlights by calling the kind's zero-arg tool (`thatch_compact` / `thatch_exit`, both opencode-only; the calling session resolves from the per-call host context, never a model-supplied argument). The tool flips `greenlit` on the arm and rewrites the journal row with the flag, so a same-pid plugin reload between the call and the closing idle cannot strand a greenlit session. The templates' rescind rule lives in the prompt channel: with outstanding blockers the model must NOT call the tool, and if the user moves on to unrelated work after blockers were listed, the user re-runs the command when ready (the arm has no runtime expiry).

The arm lookup is map-first with a journaled fallback. opencode can re-home a session mid-checklist (its worktree merged and deleted under it -- one serve hosts one plugin instance per directory, so every later tool call and idle resolves through the NEW location's instance): the arming instance's map and the journal row's directory stamp still name the OLD location, and a map-only lookup would refuse the greenlight ("no exit in progress", the 2026-11-13 emma-bedding-00033 incident). On a map miss, both the greenlight lookup and the idle resolution read the journal row pid-scoped (THIS process, any directory): a hit is adopted as the arm, the greenlight write re-stamps the row with the adopting instance's directory, and a greenlit row fires the host action from wherever the session's idle lands. Foreign-pid rows are invisible to the fallback -- the restart skip stays absolute (a restored greenlit exit would close a session the new process has no context for).

Both arms are journaled to `runtime_state` (kind `wrapup`) at arming. Resolution:

1. `command.execute.before` arms the session in `pendingWrapUp` when the command runs (on v2 the registered command's `execute` runs the same arming through `onCommandExecuteBefore`). A re-arm overwrites and resets `greenlit`.
2. On the session's next idle: an un-greenlit arm does nothing -- a mid-wrap-up wait (e.g. a background fact-extractor running) must not consume it. Only a greenlit arm resolves.
3. Greenlit: trigger the host action and return early -- compaction is starting (the checklist drained the buffer) or the session is closing. The wrap-up executor deletes the arm and journal row FIRST, then runs the host sequence.
   - compact: `session.compact({sessionID})` on the promise domain directly (upstream #52385) - the same core compaction the built-in `/compact` runs
   - exit: record the session's watcher deaths first (`watchers.sessionDied` -- BEFORE the unregister below, because the death row is placed by the session's chat row and the unregister deletes it; the callback also captures the project there -- the durable row write and the care-based delivery ride an async continuation, since the coordinator link is read from the dead session's spawn metadata over the host), unregister the session from the chat directory (a greenlit exit's host is about to vanish; other sessions must stop addressing mail to it; the tombstone's `exit` reason is what a later restore clears), then close the session out on the host: the session-tab bridge's `exit-tab-closed` event, a strip-only close of the session's OWN tab (the TUI plugin and the desktop GUI bridge both close it; the daemon hosts every tab, so an app-wide exit would take down unrelated sessions), and the pump deliberately never translates this event (the deaths were already recorded; a second pass would erase the durable death row). The unregister is plugin-side only, after the death recording: the template deliberately does NOT ask the model to call `thatch_chat_unregister`, because a mid-turn unregister would delete the chat row before the death placement could use it. Compaction deliberately does NOT unregister - the session continues

### Restore-rejoin

Restoring an exited session undoes the exit's chat-directory leave: the
startup resume paths (`-s <id>` / `-c`) and the prompt auto-register path
clear the session's `exit` (or `deleted`) leave tombstone and register a
fresh roster row under the session's reclaimed handle (the "rejoined chat
as ..." toast announces it). A
deliberate leave -- the `chat_unregister` tool's `explicit` tombstone --
is NOT cleared by restore; it persists until an explicit
`thatch_chat_register`. The clear lives at those call sites only
(`db.clearRejoinableTombstone`), never inside the register path's
tombstone gate, which stays reason-blind as the in-flight-race and
deleted-zombie backstop. See cross-session-chat.md's Leave tombstones
section for the full reason list.

### Command file install

`installOpencodeCommands` syncs the command markdown into
`$XDG_CONFIG_HOME/opencode/command/thatch/` on every plugin load, writing only
files whose on-disk content differs (template updates self-heal). opencode
loads config -- including command discovery -- before plugins, so a
first-ever install is invisible until the next server start.

### session.error (child session)

- `requeueClaimed(childID)` if it fetched (the delivery was never
  processed), else `requeueAccepted(parentID)` -- the error is a terminal
  death signal, so a claim-less child falls back to whole-set requeue for
  immediate recovery
- Clear `extracting` for the parent (the next idle re-triggers)
- Clean up all maps for the child

### session.deleted -- child

- Extraction child: `requeueClaimed(childID)`, else
  `requeueAccepted(parentID)` (never processed)
- Task-kind child: `requeueClaimed(childID)` only -- task children are
  deleted ROUTINELY, so a claim-less task child's deletion must not requeue
  the whole accepted set (it would yank an in-flight extractor's payload
  back to pending for duplicate extraction)
- Clean up all maps for the child

### session.deleted -- parent

- `completeAccepted(id)` -- a deleted parent takes its accepted entries with it
- Clear `extracting` for the parent
- Clear `pendingWrapUp` for the parent

### session.compacted

- Clear the `compacting` flag so chat.message nudges resume
- See [compaction-recovery.md](compaction-recovery.md)

### Stranded-session self-heal sweep

Why it exists: opencode v2 records a directory on every session row, and
opening a session whose directory is gone (a merged + deleted worktree) boots
a dead path and shows the "session location unavailable" recovery dialog.
Sessions get stranded there in two ways: extraction children leaked by hosts
older than v2.0.22 (whose session domain had no `remove`, so cleanup was a
silent no-op) and children whose idle event died with a daemon restart. The
sweep runs at setup and on an interval (`THATCH_STRAND_SWEEP_MS`), and the
rehydrate pass finalizes journaled extraction children through the host
before pruning their rows, so both the corpse population and the leak paths
are covered.

What it does, decided by `planStrandActions` (pure, unit-tested):

- Sessions in a live directory are never touched, whatever the row looks like
- Machinery (`thatch-extraction` title) in a dead directory: delete via the
  host's session delete
- Real top-level sessions in a dead directory: MOVE to the project's
  canonical checkout (`project.worktree` in opencode.db) -- the same outcome
  as the manual recovery dialog, minus the picking; history is preserved and
  user sessions are never deleted
- Host-created task children (parentId set): always skipped -- they are
  opencode's own records of subagent work and deleting them would break the
  parent transcript's subagent rendering
- Unresolvable canonical or no move endpoint: skipped and logged

The host supplies the enumeration (readonly read of opencode.db - the
sweep needs machine-wide rows including
never-activated directories, which `session.list`'s per-directory filter
cannot express) plus the move/delete endpoints; every leg
degrades silently. A summary toast fires only when something was healed. Set
`THATCH_STRAND_SWEEP=off` to disarm the sweep entirely (tests do, so it can
never act on a developer's real database through mocks).

### Extraction journal sweep

The `runtime_state` rows for the extraction pipeline (`buffer`, `accepted`)
can strand: their only deletion paths are the pipeline's own consume/complete
calls, which stop running when the owning session ends or its worktree is
deleted. The rehydrate pass prunes foreign-pid rows for the booting
directory, but another directory's rows wait for that directory's own
restart - and a deleted worktree never restarts (a 2026-10-14 census found
7.9MB stranded in ten dead worktrees). A sweep on the same boot + interval
timer as the strand sweep drops rows that are past the TTL
(`THATCH_RUNTIME_STATE_TTL_MS`, default 7 days - a live session rewrites its
row on every tool call, so a week of silence means nobody is coming back) or
whose directory no longer exists. It touches only thatch.db, so
`THATCH_STRAND_SWEEP=off` does not cover it, and the `-c`/`-s` startup
resume's inherited rows are always kept - the rehydrate pass deliberately
kept those, and the sweep must not contradict it. `wrapup` rows ride the
same sweep (a location-switched session's arm can strand in a dead worktree
directory - the 2026-11-13 incident left one there; an in-flight arm is
minutes old in a live directory, so the dead-directory/TTL rules cannot
touch it). Watcher rows do NOT ride this sweep: their reclaim judgment
needs opencode.db's session enumeration (a dead directory stamp alone
does not doom a watcher row - a re-homed session's live watch keeps one
until adoption re-stamps it), so they ride the strand sweep's
session-liveness pass instead (see
[watchers.md](watchers.md), "Watcher-row reclaim"). Three companion bounds
keep rows small in the first place: journaled tool outputs and top-level
string args are truncated to `INTERACTION_OUTPUT_MAX` (2000 chars; the
extractor payload reads only 500 chars of output and 120 of args), a deleted
session's pending buffer row is dropped with the session instead of
stranding until the next restart, and live sessions re-journal their
in-memory state on the next tool call, so a swept-but-alive row heals
itself.

### Internal state maps

- **childToParent**: `Map<childID, parentID>` -- maps child sessions to their parents
- **parentSnapshots**: `Map<childID, Interaction[]>` -- snapshot of parent's buffer at child creation time (journal recovery only; live delivery is claim-based)
- **childMetrics**: `Map<childID, {new, updated, deleted}>` -- extraction metrics per child
- **extracting**: `Set<parentID>` -- parent IDs with an active direct-extraction child (gates re-triggering)
- **extractionChildren**: `Set<childID>` -- distinguishes extraction children from task-dispatched sub-agents
- **compacting**: `Set<sessionID>` -- sessions currently being compacted (suppresses nudges)
- **pendingWrapUp**: `Map<sessionID, {kind, greenlit?}>` -- wrap-up commands awaiting their greenlight; armed by `command.execute.before` (a re-arm overwrites and resets `greenlit`), greenlit by the kind's zero-arg tool (`thatch_compact` / `thatch_exit`) and fired on the next idle, cleared on session deletion. Map-first with a pid-scoped journal fallback on both the greenlight and the idle lookups (a session that switched locations mid-checklist armed in another instance -- see the wrap-up commands section); wrapup rows also ride the journal sweep, so an arm orphaned in a dead worktree directory (the location-switch case) is reclaimed by the dead-directory/TTL rules

## Interactions with other features

- Extraction pipeline ([extraction.md](extraction.md)): direct extraction is triggered by `session.status idle`; child lifecycle managed here
- Nudge pipeline ([nudge-pipeline.md](nudge-pipeline.md)): `compacting` set suppresses all nudges; task-dispatched sub-agents (in `childToParent`, not in `extractionChildren`) suppress all tiers
- Hygiene ([hygiene.md](hygiene.md)): hygiene report runs at `session.created` for top-level sessions
- Compaction recovery ([compaction-recovery.md](compaction-recovery.md)): `session.compacted` event clears the compacting flag
- Memory store ([memory-store.md](memory-store.md)): child sessions write memories via `memory_remember`, which completes their claimed delivery via `tool.execute.after`

## Source files

- `src/runtime.ts` -- event handler (all session events), `triggerExtraction`, `cleanupChild`, internal state maps
- `src/opencode/v2.ts` -- the host adapter wiring the runtime into the opencode plugin API

## Key invariants

- Child sessions don't get the session-start reminder (early return in `session.created` with parentID).
- Delivery is claim-based: the payload fetch records what the fetcher received; only the fetcher's completion consumes it. A no-claim completion is a no-op, never a whole-set drop.
- Extraction children are deleted after going idle; task-dispatched sub-agents are NOT deleted (task tool reads output).
- Child errors requeue what the child held (never processed). Child deletion also requeues.
- Parent deletion completes accepted entries (takes them with it).
