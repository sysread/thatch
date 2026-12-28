# Session tabs (coordinated subordinates)

## What it does

`thatch_session_tab` (opencode v2 only) lets a coordinating LLM spawn a
detached subordinate LLM session in a new tab - terminal UI or desktop
app, whichever the coordinator's user is watching. The subordinate is a
full peer session: it runs its own agent loop across many turns, in a
directory of the coordinator's choosing, while the coordinator keeps
working. The user sees the subordinate's tab appear beside the
coordinator's, unfocused.

`thatch_session_tab_open` (opencode v2 only) reopens a tab for an EXISTING
session - the reopen half of the lifecycle
(spawn -> supervise -> close -> reopen), for a session whose tab was closed
by the strip's age-reaping or reopen stack while the session lives on. See
"Reopening a session's tab" below.

This is NOT the `task` tool: task subagents run inside the dispatcher's turn
and return their result inline. A tab subordinate outlives the dispatching
turn and is supervised over cross-session chat.

## How it works

```text
coordinator session (LLM)
  |  tool call: thatch_session_tab {prompt, title, worktree|directory}
  v
v2 adapter (src/opencode/v2.ts, buildSessionTabHost via CoreContext.sessionTabHost)
  |  validate (tool-defs: title, exactly-one location arg, fs existence,
  |            worktree same-main-checkout identity)
  |  1. session.create({title, metadata: {thatch: {...}}, location})
  |  2. worktree flow: session.move({directory: worktree})  (idle -> steer = immediate)
  |  3. db.registerChatSession(subordinate)   (participant, never machinery-marked)
  |  4. rpc emit rpc.thatch-tabs.tab-opened {sessionID, directory,
  |            coordinatorSessionID}
  |  5. session.prompt({text: preamble + task})
  v
SSE event feed (isOpenCodeEvent passes rpc.*; fans out across all locations)
  v
TUI CLI plugin (src/opencode/tui-plugin.ts, loaded from package exports "./tui")
  |  data.listen -> type filter -> routing (actsOnTabEvent): open events
  |  anchor on the coordinator - a window holding a tab for the coordinator
  |  session acts, else the window whose default directory (its own cwd, the
  |  directory the tab strip keys its tabs by) matches the event's
  |  location; toast events act only in the window whose VIEWED directory
  |  matches (the built-in tui.* guard - the location context follows the
  |  viewed session); close events act session-scoped with no guard - a
  |  moved session stamps its close with the NEW directory while its tab
  |  stays in the original window
  |  -> data.session.sync -> ui.tabs.open(sessionID)
  v
Tab strip: subordinate tab appears, unfocused
```

Key properties:

- **opencode-only by construction.** The ToolDef carries `opencodeOnly:
  true`; the MCP server (`src/mcp.ts`) filters it out of tools/list. The
  system prompt always lists the tool (the opencode host always wires the
  session-tab surface when the rpc registration exists).
- **The event anchors on the coordinator**, so the tab opens in the
  coordinator's window under any `tabs.scope` - even when the session
  lives in a worktree or temp dir, and even when the coordinator window is
  viewing a different tab. Tab ownership is by window, not by session
  location. Two-step routing (with wire-compat fallbacks, see
  `actsOnTabEvent`). Step 1: the window holding the coordinator session's
  tab acts first. The tab is the stable identity of "the coordinator's
  window": it survives both tab switching and a coordinator that itself
  lives in a worktree. (The TUI's location context follows the viewed
  session's directory, so a directory match against it drops every spawn
  when the coordinator window is parked elsewhere.) Step 2: the fallback
  matches the window whose own cwd is the coordinator instance's
  directory, which covers a closed or never-tabbed coordinator and an
  older server process that emits no `coordinatorSessionID`.
- **The move precedes the emit**: a failed move leaves no stranded open tab
  (placement is identical either way because routing is anchored on the
  coordinator's tab, not the session's location).
- **No ack**: a headless run, a connecting TUI, or `tabs.mode: off` means
  the event lands nowhere (harmlessly). The tool response says "tab
  requested"; the session exists and is findable in the sessions list
  regardless.
- **The subordinate is a chat participant**, deliberately never marked
  machinery: pre-registration (idempotent, like an explicit chat_register)
  gives the coordinator its chat name in the tool response, and the
  auto-register converges on the same name. Gated on the chat-enabled
  config like every other registration path: with chat off the
  subordinate still spawns, but no roster row is written and the tool
  response reports no chat name. `validateTitle` rejects the
  machinery title so `isMachinerySessionTitle` can never misfire. A
  mid-flow failure (create, move, emit, prompt) throws with the created
  session id and the completed steps in the message - v2 has no session
  delete, so the stranded session can at least be named and reported.
- **The spawn framing is a supervision contract** (`buildSubordinatePrompt`,
  src/session-tab-shared.ts), in three parts:
  - **Authority**: the coordinator's instructions govern the subordinate's
    work by default; a direct user instruction to the subordinate wins over
    them.
  - **Greeting**: the subordinate opens its first reply to the user with a
    fixed line ("Get in the car, loser. We're doing an *agentic*!").
  - **Reporting**: the subordinate messages the coordinator over chat when
    its work pivots or changes state (a new approach, a finished stage, a
    blocked step). A user decision made directly in the subordinate's
    session is flagged aloud as breaking the chain of command and reported
    up as well - the user's instruction still stands; the report exists so
    the coordinator learns of it. The subordinate skips the report only when
    the decision cannot matter to the coordinator, and errs toward
    reporting. The coordinator runs the downward direction too, per the
    thatch-coordination skill: it messages every subordinate a pivot
    touches. On top of this built-in framing, the skill adds two
    standing rules: every dispatch brief carries a report-before-idle
    obligation (report done, stuck, or blocked; never go silent; include
    a next-report ETA for long work), and the coordinator arms a
    recurring wake automation that chases silent subordinates on a
    cadence.
- **The first delegation gets announced**: the spawn tool response tells the
  coordinator to announce its first delegation of the session to the user,
  with the line "This session has been **agentrified**. Great, there goes
  the neighborhood." The first-spawn gate lives in the host process's
  memory, so the first spawn after a host restart announces again.
- **The worktree flow boots a second per-location thatch instance** (shared
  db): the subordinate's pollers, nudges, extraction, wrap-up, and alerts
  run in the worktree location's instance, and chat wake for the idle
  subordinate depends on that instance being alive. The watcher poller
  handoff is per location (`WatcherRegistry.#live` is keyed by directory):
  the subordinate's instance booting never stops the coordinator's
  poller - each location's instance polls only its own directory's
  watchers. The pump caches the subordinate's location from the
  tab-opened payload's directory field (its final, post-move directory),
  never from the rpc envelope's location stamp (that is the publisher's
  directory), so the subordinate's location-less execution events route
  to the instance that owns it.

## The cross-entry contract

`src/session-tab-shared.ts` (SDK-free, per the isolation rule in
`src/index.ts`) holds the rpc definition (`thatch-tabs`: `tab-opened`
(carries the target's `sessionID`, its current `directory`, and the
`coordinatorSessionID` of the session that emitted it - optional + nullable
for wire compat across independently-loaded server/TUI halves; the event has
TWO emitters: the spawn tool and the reopen tool, which the TUI half cannot
distinguish and does not need to);
`tab-closed` - emitted by the close tool (below) and translated by the v2
pump into the runtime's confirmed-death path, which also records a
`chat_tab_closed` marker the chat roster's open-tab reader uses to demote
the row instantly ([cross-session-chat.md](cross-session-chat.md));
`exit-tab-closed` - the
wrap-up exit's close, which the runtime records the exit's deaths
itself before emitting, so the pump deliberately never translates that
one (the TUI and the desktop bridge both close the tab);
`chat-leave` - the
`chat_unregister` tool's explicit-leave event, pump- and TUI-untranslated
on purpose: a deliberate leave is not a death, so it must never reach the
confirmed-death path, and the terminal strip keeps its tab - the desktop
bridge is its only consumer; and `toast` - every runtime toast's TUI-only feedback channel), the
subordinate prompt builder, and the validators. The TUI entrypoint may
import only `@opencode/plugin/tui` and this module.

## Interactions

- **Chat**: the subordinate registers in its final directory's repo slug (a
  worktree resolves to the main checkout's slug), so coordinator and
  subordinate share a chat scope across the move.
- **Extraction/wrap-up/alerts**: the subordinate is a normal session owned
  by its location's instance; the coordinator observes it via chat, not the
  event pump (its post-move events fail the pump's directory filter
  deliberately - the `childSessions` forwarding set is for extraction
  children, and adding moved sessions would double-process their events).
- **Session metadata**: the created session carries
  `metadata.thatch.{coordinatedBy, coordinatorSessionID, worktree?}`. The
  host inherits parent metadata onto children - the subordinate's own
  extraction children carry the marker too; treat inherited markers as
  inherited, not first-party.

## Reopening a session's tab

`thatch_session_tab_open {session}` (the target: the session's chat name or
id, resolved name-first through the chat roster by the SAME resolver as the
close tool - `resolveTabTarget` in src/tool-defs.ts) reopens a tab for a
live session whose tab is gone. It reuses the spawn's `tab-opened` event
UNCHANGED: same payload shape (`sessionID`, the session's CURRENT directory
read fresh through `session.get`, the calling session's id as
`coordinatorSessionID`), same coordinator-anchored routing - the TUI half is
unaware a second emitter exists, and the wire schema gains nothing. The v2
pump's `sessionDirs` cache reads the payload's directory (as it does for a
spawn's), which here refreshes the cache with the target's current location.

The dead-directory guard lives host-side in `openTab` (only the adapter can
reach the session domain): `session.get` (broad catch - no typed not-found
class on the pinned surface), a defensive `info?.location?.directory` read,
then an fs existence check. A session whose checkout was deleted (a removed
worktree or temp dir) would otherwise open opencode's "Session location
unavailable" dialog on the user's screen - the tool refuses with the path
instead. The guard narrows the race, it does not close it (the directory can
still vanish before the TUI's `open`), so the response words the tab as
requested, not guaranteed - the same honesty as the spawn tool, and the same
coverage of the dead-listener race ([gotchas.md](../gotchas.md), "A TUI
started during a daemon replacement"). Already-open tabs are a silent
idempotent no-op (`ui.tabs.open` is open-without-focus and idempotent).
`ui.tabs.focus` is deliberately unused: both reopen flows (a coordinator
restoring workers, a librarian reopening a session found via
`session_search`) want an unfocused tab, and a focus flag would cost a wire
schema change for it.

## Closing a subordinate's tab

`thatch_session_tab_close {session}` (the target: the subordinate's chat
name or session id, resolved name-first through the chat roster) emits
`rpc.thatch-tabs.tab-closed {sessionID, chatName?}` over the same rpc
bridge. An unmatched target's error suggests close chat names from the
roster (`Did you mean "..."?`, the same matcher as the chat_send miss via
`src/fuzzy.ts`; a far-off target - e.g. an unregistered `ses_` id - gets
no suggestion). The TUI plugin consumes it symmetrically with open, except that the
close is session-scoped: no directory guard, because a session that moved
after its tab was opened stamps the close with its new directory while the
tab lives in the original window. `ui.tabs.close(sessionID)` closes the tab
in every window showing one (windows not showing it no-op silently). Close
is TAB-LEVEL: the session survives, the strip's reopen stack can restore
it, and chat history is untouched.

The tool's ack words the close as REQUESTED, never delivered: the emit is a
receipt-less publish on an ephemeral event (bus.publish forwards to the TUI
over the ordinary SSE feed), so a TUI that was reconnecting (an SSE gap or a
plugin hot-reload window drops ephemeral events; nothing replays them), or
absent entirely, silently never acts. The ack states this and names the
recovery (re-run the tool). Observed live 2026-12-17: an acked close whose
event never reached the TUI; a second identical emit, seconds later, closed
the tab. The pump's death bookkeeping, by contrast, rides the publish
itself - it runs even when no TUI receives the event.

### The event-driven close-out (the coordinator wake)

The close-out used to live only in the coordinator's memory: a finished
subordinate unregisters from chat, and the coordinator had to REMEMBER the
close-out tail (this section's close + the worktree removal). Under load
that tail dropped - three residue tabs/worktrees in one day (2026-12-28).
Since the event-driven close-out, the tail is wake-driven: when a stamped
subordinate leaves the chat directory (its own `chat_unregister` call or
its greenlit `/thatch/exit`), the runtime that executes the leave reads
the leaving session's spawn stamp (`thatch.coordinatorSessionID`,
opencode-only - Claude Code sessions carry no stamp, see
`src/claude-plugin/lifecycle.ts`), places a durable `chat_leave_wake`
runtime_state row, and pushes the coordinator one waking line - "close
out its tab and worktree" (`chatLeaveWakeNotice` in `src/prompts.ts`).
A busy coordinator's wake arrives via the coordinator-scoped pickup on
its next prompt; an unreachable one banners the user. The mechanism is
the watcher-death delivery template, mirrored row-for-row (see
docs/plans/unregister-coordinator-wake.md for the deltas ledger); the
wake does NOT ride the chat-leave rpc event (that is TUI/GUI transport,
deliberately pump-untranslated, and the exit path has no bus).

Two consumers ride the event: the death-detection machinery
(generalized-session-heartbeat) treats a tool-initiated close as a
CONFIRMED close - the closed session's watchers cancel immediately instead
of waiting on the 2h delivery-failure heuristic - and the coordinator's own
workflow closes dispatched subordinates once their work is verified. The
pump routes the close by the CLOSED session's own directory (resolved from
the pump's session-location cache, or live through the session API), not
by the event's location stamp: the stamp names the publishing coordinator
instance, while the watchers and status bookkeeping live in the instance
that owns the session - its post-move location.

## The desktop GUI half

The desktop app (packages/desktop in the opencode monorepo) has its own
consumer of the same rpc events, shipped INSIDE the thatch package:
`gui/thatch-tabs/`, a Psychoscript JS plugin (the desktop app's plugin
format: CommonJS with a `plugin.toml` manifest) consisting of
`init.js` plus the pure routing module `routing.js`, delivered through
the package's `./gui-experimental` export. The opencode server core
marks a package plugin's `features.gui` when that export resolves, and
the desktop polls the connected server for exactly that - plugins the
SERVER resolved from npm packages (the desktop's "Package tier", as
opposed to plugins bundled with the app) - so an upgrade that lands the
gui directory needs no install action to reach the desktop: the next
server start resolves it, the desktop fetches the bundle, and the only
user-facing gate is the trust prompt described below.

The desktop half consumes `tab-opened` and the whole close class with
coordinator-anchored routing for opens and session-scoped closes
(`gui/thatch-tabs/routing.js`
is the ported guard; `tests/gui-bridge.test.ts` runs BOTH guards against
the shared fixtures in `tests/session-tab-fixtures.ts`, so the ports
cannot drift silently). One deliberate divergence remains, settled by Jeff
(the package's author; docs/plans/desktop-tab-bridge.md):

- **The open fallback routes by the VIEWED session's directory**
  (`Sessions.Routed()?.directory`), because the desktop contract exposes
  no per-window cwd. The coordinator-anchored check contains the
  2026-10-20 instability (a guard keyed to what the user is viewing
  drops spawns when the view changes): the fallback only fires when no
  window holds a coordinator tab. Kept so an untabbed-coordinator spawn
  still shows a tab ("it shouldn't happen at all, but if it does, it
  will at least work").

**Leave/deleted closes** (Jeff's 2026-12-21 order): the tab strip must
reflect who is actually in the room, so the desktop half closes a
session's tab in every window showing it when the session leaves the
chat directory or is deleted. The close class spans two transports:

- `rpc.thatch-tabs.tab-closed` (the close tool) and
  `rpc.thatch-tabs.chat-leave` (the explicit unregister tool's emit,
  through the same `sessionTabHost` seam) ride the rpc bridge;
- `rpc.thatch-tabs.exit-tab-closed` (the wrap-up exit) used to be
  desktop-ignored - the old reason (keeping the runtime's death
  bookkeeping single-pass) lives in the server-side pump, never in this
  window-local half - and now closes the tab too;
- `session.deleted` is the daemon's NATIVE event (payload
  `{ sessionID }`), picked up by a second
  `Server.OnEvent("session.deleted", { server: "*" })` subscription
  feeding the same guarded handler.

A sessionless payload closes nothing (a close without a session id can
never reach `Tabs.Close`), and a draft tab never matches a session id -
the guard lives in the pure `closeTarget` helper so the bun tests can pin
it. A session that left via `chat_unregister` keeps living (its terminal
strip tab stays, the death path never runs); a deleted session's close is
a plain idempotent `Tabs.Close`.

Desktop-specific mechanics, all verified against the desktop repo
(paths relative to packages/desktop/): the plugin subscribes
`Server.OnEvent("rpc.thatch-tabs.", { server: "*" })` and passes
`spec.server = event.serverId` on every action (both service defaults
point at the window's ACTIVE server - wrong on multi-server desktops);
opens pass `focus: false` explicitly (`TabOpenSpec.focus` defaults
true); tabs are keyed by ROOT session id, so the plugin resolves
coordinators to their root through parent links (`Sessions.Get` walk);
opens and closes run inside a catch-and-log guard that never throws
across the event boundary.

Trust: a Package-tier plugin waits for the user's one-click OK before
first run, re-prompting only when the bridge's files change (the trust
record hashes the plugin directory's own files, not the npm package).
A declined prompt leaves the GUI half dormant - tabs stop appearing,
sessions still exist, the terminal-UI tabs described above are
unaffected. Old desktop or server versions silently never load the
half (same degraded-but-honest behavior as every absent listener).

The loader requires the bridge's files to be REAL files inside the
plugin directory. It realpaths the manifest and rejects a manifest
whose real path escapes the plugin directory, and it refuses to read
any file that resolves outside the directory - so a symlinked
`plugin.toml` or a symlinked entry script (`init.js`, `routing.js`)
pointed at a dev tree fails to load. The failure is easy to miss: the
extension card shows "the script has no init.js" as an ordinary status
line, even though the file exists behind the link. Symlinked
dependencies are fine: a `node_modules` link into a dev tree works,
because `require` resolves through it. npm installs are unaffected -
the package ships real files.

The dev-shim recipe follows from that: keep real copies of the entry
files (`plugin.toml`, `init.js`, `routing.js`) in the shim directory,
symlink only `node_modules` into the dev checkout, and after each copy
of updated files into the shim, use the extension card's Reload so the
running script picks up the new bytes.

## Install requirement (the `./tui` entrypoint)

A local FILE plugin shim gets a `server` entrypoint only
(`packages/core/src/plugin/module.ts` at v2), and the TUI's plugin discovery
loads directories and symlinks, never plain files. The dev-checkout install
must therefore be a directory shim (`thatch/index.ts` + `thatch/tui.ts`),
and the old file shim must be DELETED in the same step - coexisting shims
die with `duplicate instance plugin ids: thatch` before any plugin code can
run. npm installs need the `exports` map to include `.` (the bare-specifier
path) alongside `./tui`, and `@opencode/plugin` is an optional peer
dependency for the TUI entry's runtime resolution.

## Testing

- Unit: `tests/session-tab-shared.test.ts` (validators, definition shape,
  guard logic - its open-routing cases iterate the shared fixtures),
  `tests/opencode-v2-adapter-tabs.test.ts` (the execute flows'
  ordering via the `makeContext` double with `session.move` + the `rpc`
  domain, plus the reopen tool's guard and emit tests),
  `tests/gui-bridge.test.ts` (the DESKTOP half's parity net: the shipped
  `gui/thatch-tabs/routing.js` run against the same fixtures in
  `tests/session-tab-fixtures.ts`, the event-type divergences, the close
  lookup, the leave/deleted close path through fabricated events, and the
  packaging pins), `tests/packaging.test.ts`
  (the slimmed shipped manifest keeps the exports map), and
  `tests/tool-defs-watch-chat.test.ts` (the chat_unregister tool's
  chat-leave emit through the seam, and the seam-less MCP-floor leave).
- QA: uc-059 (tool list + MCP leak check), uc-014/uc-060 (skill counts),
  uc-119 (the live spawn flow through the docker sandbox), uc-125
  (manualOnly: a spawn from a window viewing a different-directory tab
  still opens the strip tab), uc-141 (the reopen tool: event emission +
  the dead-directory guard), uc-166 (the desktop bridge's packaging pins),
  uc-167 (a chat leave or deletion closes the GUI tab: the wire contract,
  the shipped close class and sessionless guard, and the tool's
  chat-leave emit).
- Live smoke (recorded 2026-10-08, ALL SCENARIOS PASSED): headless legs -
  directory variant, worktree variant (the move persisted in the session
  row + metadata), headless no-tab; TUI-visual legs (a real container
  attach) - the subordinate's tab appeared unfocused, the title rendered,
  the subordinate responded, and the persisted strip state matched; kill +
  re-attach restored both tabs (restart persistence). Sandbox note: mkdir
  the /qa host dir BEFORE `docker run -v` - a missing host path is created
  inside the Docker VM, invisible to the mac.
