# Desktop tab bridge: thatch's session-tab events reach the OpenCode desktop GUI

Status: SETTLED - implemented on this branch (see git history); the ship
gate is Jeff's manual GUI test plus release timing. Research verified
2026-12-18 against opencode `dev` and thatch `main`. Desktop-repo paths
are relative to `packages/desktop/` in the anomalyco/opencode monorepo
(~/dev/opencode); thatch paths are relative to the repo root.

## Problem

`thatch_session_tab` spawns a subordinate session and emits
`rpc.thatch-tabs.tab-opened` on the server event bus. The only
TAB-DISPLAY consumer is the TUI CLI plugin (`src/opencode/tui-plugin.ts`,
loaded from the package's `./tui` entrypoint); the v2 pump
(`src/opencode/v2.ts`) also consumes the events for bookkeeping - the
subordinate's directory cache and the confirmed-death path - but nothing
that shows a tab. A delegate spawned from the desktop GUI gets its
session created and its ack returned clean, but no tab appears: the
desktop GUI has zero consumers of the rpc events (verified by grep, both
repos). The gap is the missing GUI half of the bridge - a half that was
never deferred, it simply never existed (the feature landed TUI-only,
2026-10-07, with no desktop mention in any commit or plan) - not a bug
in the spawn flow
([session-tabs.md](../dev/features/session-tabs.md)).

## Goal

When a coordinator spawns (or closes, or reopens) a subordinate tab, the
desktop GUI shows the tab, exactly as the TUI does for every normal
desktop spawn - the one narrowed edge case is disclosed in the routing
matrix and deltas ledger (a coordinator session with no tab anywhere,
whose every window is routed to another workspace, no-ops in the GUI
where the TUI's cwd-based fallback would act). When Martin upgrades
thatch, the GUI half arrives with the upgrade: no install step, no config
edit, no "run this first". The one interaction is the desktop's own trust
prompt (one OK click when the plugin's files changed); it is the desktop
app's security design, outside this package's control, and no
third-party delivery path can avoid it. ACCEPTED by Jeff (2026-12-18,
via the desk).

## Non-goals

- No new tools, skills, or system-prompt surface. The tool list, skill
  counts, and QA count assertions are untouched.
- No automated end-to-end or integration suite as a CI gate (Jeff's
  standing rule). The GUI verification is Jeff's manual test.
- No changes to the desktop app or the opencode server (anomalyco/opencode).
  Everything the plan needs already ships there (verified below).

## Tier choice: a thatch-shipped Psychoscript plugin (Lane A equivalent)

The desktop plugin tier can already do everything the bridge needs, with
no capability grants and no contract change:

- Subscribe to server events: `ctx.GetService("Server").OnEvent(prefix,
  options?)` returns a `Signal<ServerEvent>` for events whose type starts
  with `prefix` (contract.json:3032; `plugins/opencode.d.ts:12308`).
- Open a session tab: `ctx.GetService("Tabs").Open(spec)` with
  `TabOpenSpec { server?, sessionId, directory?, focus? }`
  (`opencode.d.ts:12509`; spec shape at
  `crates/opencode-plugin-spec/src/generated/data_ext.rs:324-333`).
- Close: `Tabs.Close(tabId)`; list for routing: `Tabs.List()` returns
  `TabInfo { id, kind, title, server, directory, sessionId, active }`
  (`data_ext.rs:303-316`).
- Neither the `Server` nor the `Tabs` service requires a capability
  (`required_capability()` returns None for both,
  `generated/services.rs:898-914`). A trust dialog describes the plugin
  as read-only.

So the bridge is a small CommonJS Psychoscript plugin (`plugin.toml` +
`init.js`) shipped inside the thatch npm package. Trade-offs considered:

- **Lane B (Rust feature crate in the desktop repo)** rejected: it puts
  thatch-specific behavior inside anomalyco/opencode, couples the fix to
  desktop release cycles, and contradicts the desktop's contract-surface
  rule (new contract additions must be reusable primitives, and a tab
  bridge for one MCP plugin is not one). ARCHITECTURE.md's three-lane
  rule also puts this in Lane A: no GPU, no hot path, no OS access.
- **A `--plugin-dir` or user-folder install** rejected: both are manual
  steps, violating the no-friction requirement (see Distribution).

No `contract.json` change is needed, so no desktop app change is needed.

## Distribution: the `./gui-experimental` package export (satisfies no-friction)

Verified chain, both repos:

1. The desktop scans `~/.config/opencode/plugins/` (User tier,
   `apps/desktop/src/plugin_host/runtime/sources.rs:292-298`) AND polls
   the connected opencode server for package plugins with
   `features.gui` active (`apps/desktop/src/plugin_host/runtime/sidecar/fetch.rs:165-221`,
   `server.list_plugins` filtered to `features.gui && state=active`,
   then `server.plugin_gui` returns the bundle).
2. The server core marks a package plugin's `features.gui: true` when the
   package exports `./gui-experimental` pointing at a Psychoscript
   `plugin.toml` (`packages/core/src/plugin/module.ts:139-182`; schema
   comment at `packages/schema/src/plugin.ts:28-33`).
3. thatch is already installed as an npm plugin resolved by the opencode
   server from its package cache (that is how Martin and Jeff install
   it). Adding `exports["./gui-experimental"]` to thatch's package.json
   therefore needs NO user action: the next server start resolves the
   new entrypoint, the desktop fetches the bundle, and the plugin runs.

**Trust hash granularity (verified at source):** the trust record
hashes the PLUGIN DIRECTORY's files, not the whole npm package - the
desktop computes `content_hash()` over the scanned plugin folder's own
files when `needs_trust()` (`apps/desktop/src/plugin_host/runtime/sources.rs`,
`folders()`: `item.hash = Some(item.origin.content_hash())`). A thatch
release that touches nothing under `gui/thatch-tabs/` does not
re-prompt.

Residual friction (ACCEPTED by Jeff, 2026-12-18, via the desk): a
Tier::Package plugin waits for the user's trust OK before first run
(`Tier::needs_trust()`,
`crates/opencode-plugin-runtime/src/sources.rs:27-29`). The trust
record is the SHA-256 of the plugin's files, so the prompt re-fires
whenever a thatch upgrade changes the bridge's files - expected on
releases that touch the bridge, absent otherwise (trust.rs header: "a
changed plugin ... asks again"). This is the desktop's security design;
no third-party delivery path avoids it (built-ins and `--plugin-dir`
are the only trust-free paths, and neither is available to an npm
package). One OK click per changed upgrade is the floor.

Version gates (both upstream, both already shipped on current dev):

- The connected server must resolve `./gui-experimental` and serve
  `/api/plugin/gui`. Older servers never set `features.gui`, so the
  desktop silently never loads the bridge - the GUI stays broken, the
  TUI half unaffected.
- The desktop must have the `Tabs` service (contract 1.14). A
  contract-version mismatch fails the plugin's compat check and it does
  not load.

Skew is bounded by one knob in practice: the desktop app runs its own
server sidecar of the matching version, so the real gate is the desktop
app version. The desktop's browser build (apps/web, wasm32) is expected
to run GUI plugins through the same plugin host with no wasm gate on
`Server` or `Tabs` (the runtime has wasm32 branches; the web app's
plugin-host boot is not exhaustively verified here), so the bridge
mirrors there too - intentional: with
`spec.server` passed explicitly (below) a remote-server web window
behaves like a native window, which is where multi-server scoping stops
being an edge case.

## Behavior

The plugin runs in the desktop's Window half (`Tabs` is a Window-half
service, `generated/services.rs:186-199`), so every desktop window gets
a copy, exactly as every TUI window loads the TUI half. Events arrive at
every window; routing decides which one acts.

Events consumed: `tab-opened` and `tab-closed` only. `toast` stays
TUI-only (the shared module already documents toast as TUI-only by
nature), and `exit-tab-closed` stays out of the desktop for the same
reason the v2 pump ignores it (double death bookkeeping).

**Server scoping is explicit, never defaulted.** A desktop can hold
several server connections, and BOTH defaults point at "the window's
current server" - wrong on both ends: a spawn on server B must not open
a tab rooted at window A's active server (`services/tabs.rs:58-85`
resolves an omitted `spec.server` against the active server; a foreign
session id there yields an empty, unrenderable tab), and a window
parked on server B must still see a spawn on server A. So the plugin
subscribes with `OnEvent(prefix, { server: "*" })` and passes
`spec.server = event.serverId` on every open and close-routed action.
Use `serverId` (always populated, contract.json:1587), NOT the `server`
alias (populated only on multi-server subscriptions since contract
1.22; the plugin pins 1.14). With `focus: false` the open never
switches the window's active server (`services/tabs.rs:159-179`), so
the explicit key is safe on single-server desktops too. The TUI twin
has no row for this: the TUI is single-server by construction.

Stale opens from dormant buffering are accepted: a sleeping window's
plugin copy buffers events (FIFO capped at 256) and may act on a spawn
whose subordinate has since died, opening a dead session's tab late.
The desktop half adds no at-delivery existence re-check - the TUI has
none (its missed-event honesty is "no tab", never "no session"), and
the buffer cap bounds the window.

### Routing matrix

The TUI twin's rule, ported exactly (`actsOnTabEvent`,
src/session-tab-shared.ts:323-329, and `passesDirectoryGuard`:262-265).
The guard runs PER WINDOW on window-local data only: `Tabs.List()` is
window-scoped (the service reads this window's own strip,
`services/tabs.rs` `existing_session_tab`/`tabs_version` over the
window's `app.tabs`), so no window can see another window's tabs and no
rule may depend on global visibility. The cross-window effect (a tab
closes in every window showing it) EMERGES from every window's plugin
copy evaluating the same guard. Opens may act in MORE than one window
(two windows both showing a session of the stamped workspace both match
row 2; the coordinator's session tabbed in two windows matches row 1 in
both) - extra tabs, no data hazard, and the same is true of the TUI
twin, whose fallback matches every same-cwd window. "Exactly one
window" was never the invariant; idempotence per window is.

| Event | Window-local condition (evaluated by each window's copy) | Action |
| --- | --- | --- |
| tab-opened | This window's strip holds a tab whose sessionId matches the event's `coordinatorSessionID` (root-id match, the `existing_session_tab` aliasing included) | `Tabs.Open({sessionId, focus: false})` |
| tab-opened | No coordinator tab in THIS window, and the event's envelope location stamp (defined below) equals this window's VIEWED session's workspace directory (`Sessions.Routed()?.directory`) | `Tabs.Open({sessionId, focus: false})` |
| tab-opened | Neither | no-op |
| tab-closed | This window shows a tab for `sessionID` | `Tabs.Close(tabId)` for this window's tab (session-scoped, no directory guard) |
| tab-closed | No such tab here | no-op |

Two distinct directories ride one event; the guard reads exactly one:

- **Envelope location stamp**: the rpc envelope's location - the
  EMITTING coordinator instance's directory, stamped by the server when
  the event is published. On the wire it is the SSE frame's top-level
  `location`; the desktop's wire parser moves it into
  `data.eventLocation` (crates/opencode-kit/src/client/sse/mod.rs
  `parse_payload_value`), and the host's `ServerEvent` builder never
  populates the contract's `directory` field (`build_event_val` sets
  only `type`, `data`, `serverId`, `server`) - so the plugin reads the
  stamp from `event.data.eventLocation?.directory`. Row 2 routes on
  this, matching the TUI's
  `passesDirectoryGuard(eventDirectory, defaultDirectory)` contract.
- **Payload `directory` field**: the SUBORDINATE's post-move directory,
  carried in the event body for the v2 pump's location cache. The open
  guard never reads it (src/session-tab-shared.ts:66-69: "The OPEN
  guard never reads this field").

**Reconnect is the app's job; the manual test pins it.** The plugin
holds no connection of its own: it registers a prefix against the app's
per-server SSE hub (`crates/opencode-kit/src/client/hub.rs` - "one
event stream for several windows of one app"), and the app's poll
dispatches matches into the plugin half. Server reconnects re-read the
same hub, so the subscription should survive the way the TUI's
data.listen did not (the TUI's 2026-10-20 dead-listener race bound the
listener to a dying event source; the desktop half has no such
binding). "Should", not "verified": Jeff's manual test gains a
reconnect leg - spawn, restart the server, spawn again, watch the
second tab appear.

**A declined trust prompt means the bridge does not run** - not that a
stale previous version runs: the changed content hash leaves the plugin
awaiting trust, and the GUI half stays dormant until approved (the TUI
half is unaffected). The tabs stop appearing silently; the sessions
list still shows the subordinates.

Precedence: row 1 beats row 2 inside a window (a window holding the
coordinator's tab never falls through to the directory check). No
cross-window negotiation exists or is needed.

**The row-2 decision (SETTLED by Jeff, 2026-12-18, via the desk):** the
2026-10-20 root-cause lesson says NEVER route opens by the viewed
session's directory, because it flips as the user switches tabs and
drops spawns for the parked coordinator window. The desktop contract
exposes NO stable per-window cwd - the only per-window directory input
is `Sessions.Routed()?.directory`, literally "The session this window
shows" (contract.json:3015; the Session record's `directory` docstring
at `generated/data.rs:125`). So row 2 routes opens by a VIEWED
directory, deliberately, and the exposure to the lesson's failure mode
is bounded by construction: row 1 (the coordinator's own tab) covers
every window that has tabbed the coordinator - the parked case the
lesson protects - so row 2 only fires when NO window holds a
coordinator tab, where the coordinator is untabbed (headless spawn,
old server) and "a window showing a session in that workspace" is the
correct actor by definition of a desktop project window. Ruling:
KEEP row 2 ("it shouldn't happen at all, but if it does, it will at
least work") - a delegate spawn always results in a visible tab. The
alternative (strictly coordinator-anchored opens, headless spawns
invisible in the GUI) was declined.

The desktop fallback is also slightly NARROWER than the TUI's (a
coordinator session with no tab anywhere whose every window is routed
to another workspace does not match); the narrowing is recorded in the
deltas ledger rather than papered over.

Deltas from the TUI twin (the template, `src/opencode/tui-plugin.ts`):

| Delta | TUI does | Desktop plugin does | Why |
| --- | --- | --- | --- |
| focus flag | `ui.tabs.open` is open-without-focus by construction | `TabOpenSpec.focus` defaults to TRUE; the plugin must pass `focus: false` explicitly | Match the TUI's unfocused-tab contract |
| toast | shows `rpc.thatch-tabs.toast` via `ui.toast` | not consumed | toast is TUI-only by design |
| close fan-out | `ui.tabs.close(sessionID)` closes the tab in every window showing one, host-side | each window's copy closes its OWN tab for the session (find it via window-scoped `Tabs.List()`); the every-window effect emerges from the fan-out, not the primitive | `Tabs.Close(tabId)` is window-local and tab-id-addressed |
| idempotence | `ui.tabs.open` is idempotent; no dedupe state | verify `Tabs.Open` on an already-open session reuses the tab (`existing_session_tab` in `services/tabs.rs:73-84,116-121`) rather than duplicating | same no-dedupe-state property must hold |
| open-fallback directory input | the window's own cwd (the strip keys by process cwd) - stable under tab switches | the window's VIEWED session's directory (`Sessions.Routed()?.directory`) - the only per-window directory the desktop contract exposes; the instability the 2026-10-20 lesson warns about is fenced by row 1 (see the row-2 decision) | the desktop has no per-window process cwd; this is an accepted substitute, not an equivalent |
| server scoping | single-server by construction; no server key anywhere | subscribe `{ server: "*" }`, pass `spec.server = event.serverId` on every action | the desktop is multi-server; both service defaults point at the window's ACTIVE server, which is wrong on spawns from any other server |
| window visibility | each TUI window loads the plugin with window-local state | each desktop Window half runs the same guard on window-scoped `Tabs.List()` | identical per-window evaluation; global effects emerge from the fan-out |

The dead-directory guard (a session whose checkout was deleted would
open "Session location unavailable") lives host-side in the spawn tool's
`openTab` and does NOT need porting: it already ran before the emit, and
the event's `directory` field has been post-move-validated by the
adapter. The GUI half opens what the adapter already vetted.

### Code shape and the drift risk

The gui plugin is CommonJS (`plugin.toml` + `init.js`) in a new
`gui/thatch-tabs/` directory, shipped via the package `files` array and
pointed at by `exports["./gui-experimental"]`. The file shape follows
the built-in patterns (`plugins/usage/` for the defineWindow shape,
`plugins/goal/` for the OnEvent idiom - goal already consumes an
`rpc.*` server event through `Server.OnEvent(...).Connect(...)` and
reads `Sessions.Routed()?.directory` as its window identity): `init.js`
is `module.exports = plugin.defineWindow((ctx) => { ... })`, acquiring
services only inside the callback, with `entry = "init.js"` declared in
`plugin.toml` and the contract version pinned to 1.14 (the first
carrying `Tabs`; `Server.OnEvent` predates it).

`require("@opencode/plugin")` resolves host-side (the runtime registers
it as a VM module, `crates/opencode-plugin-runtime/src/contribs.rs:232-253`),
so the plugin needs no runtime dependency on the package's
node_modules. Files stay `.js` - the runtime's `is_script` accepts only
`.js/.jsx/.tsx/.ts`, so a `.cjs` sibling would be dropped from the
module set (`crates/opencode-plugin-runtime/src/sources.rs:620-625`).

Two runtimes execute these files, and they disagree about `.js` in a
`"type": "module"` package (which thatch's package.json is): the
Psychoscript runtime reads raw text and never consults `type` (asserted
from behavior; no `type` consultation found in the VM module registry -
the bun spike verifies the nested manifest either way), but bun honors
`type` and would import `module.exports` code as ESM and fail. The fix
ships in the plugin directory: a nested
`gui/thatch-tabs/package.json` with `{"type": "commonjs"}` (nested
`.json` files ship per the runtime's `kept()` rule,
`sources.rs:641`). A bun spike verifies the nested-manifest import
before implementation proceeds; the spike's finding lands in the plan
if it surprises.

The routing guard lives in a SEPARATE sibling module,
`gui/thatch-tabs/routing.js`: plain CommonJS, zero requires, no runtime
dependencies, exporting the pure seams - the per-window OPEN guard (the
port of `actsOnTabEvent`'s open half), the directory guard it composes,
the close-lookup helper `tabForSession(tabInfos, sessionId, serverId)`
returning the window-local tab id or null (the port of the TUI's
session-scoped close lookup; the helper filters on the tab's server key
too - exactness at one argument's cost, since `TabInfo.server` carries
it), and `handlesEventType` (the desktop's event-type filter - the seam
that pins the exit-tab-closed divergence). Close ROUTING is not guard
logic in the TS twin either - its guard returns true unconditionally
for closes while the per-window tab-existence check lives in the
caller - so the desktop split mirrors that shape while keeping BOTH
halves deterministic-testable. `init.js` requires `routing.js` and
feeds it window-local inputs. This shape is a design constraint, not an
implementation accident: bun imports `routing.js` directly in the test
suite with no Psychoscript runtime present, and the desktop executes
the same file. A `gui/thatch-tabs/routing.d.ts` declaration accompanies
it so `mise run check`'s typecheck accepts the test's import.

Event-handler failure posture: every action (`Tabs.Open`, `Tabs.Close`)
runs inside a guard that catches, logs via the plugin console, and
never throws across the event boundary - a per-window failure affects
only that window's copy, and one broken window never takes down the
fan-out.

Drift between the JS guard and `actsOnTabEvent` in
`src/session-tab-shared.ts` is pinned by test, not by discipline: the
bun test suite imports `gui/thatch-tabs/routing.js` DIRECTLY and runs
the same routing cases against the same event fixtures the TS side
tests (`tests/session-tab-shared.test.ts`). One source of fixtures, two
executors. If the JS and TS guards ever disagree about a fixture, the
test fails. The parity test encodes the ONE deliberate divergence:
`exit-tab-closed` acts in the TUI guard and is ignored by the desktop
half. No TS-to-JS parity test precedent exists in either repo (the
desktop's built-in gui plugins are generated elsewhere); this test is
novel surface by design.

One contract fact needs a live-fire check during implementation (the
bridge would be the FIRST JavaScript caller of the `Tabs` service in
either repo - its only consumers today are the `.d.ts` declaration and
Rust host code): verify that a moved/subsession coordinator's
`coordinatorSessionID` compares equal to `Tabs.List()`'s
`sessionId` (desktop tabs are keyed by ROOT session id,
`services/tabs.rs:75-77`; the plugin has no root-of helper). If the
ids disagree for moved coordinators, row 1 of the routing matrix routes
by root id resolved how the spike determines - e.g. via
`Sessions.Get(coordinatorSessionID)`'s root - and the finding lands
back in this plan before the guard ships.

## Test surface (deterministic only)

- `tests/gui-bridge.test.ts`: routing matrix cases executed against the
  SHIPPED `gui/thatch-tabs/routing.js` - open anchored, open fallback,
  open no-op, close scoped (`tabForSession` finds the window's tab),
  close no-op (returns null) - and event-fixture parity with the TS
  guard, with the route fixtures lifted into a shared array both test
  files iterate (they live inline in
  `tests/session-tab-shared.test.ts` today); the exit-tab-closed
  divergence (TUI acts, desktop ignores) asserted explicitly.
- Packaging pins: the on-disk pins live in `tests/gui-bridge.test.ts`
  (exports entry, files array, manifest parse, nested CommonJS type,
  CommonJS-only sources, plugin.toml version follows package.json); the
  shipped-manifest pin lives in `tests/packaging.test.ts` (the SLIMMED
  manifest `slimPackageJson` emits - what the desktop's resolution
  actually reads - keeps the gui-experimental export); the regression
  net `tests/session-tab-shared.test.ts`'s exports-map describe now
  pins all three entries.
- NO e2e or integration suite is proposed as a CI gate (Jeff's standing
  rule; stated here as skipped by design). The GUI verification is
  Jeff's manual test, covering the Goal's three verbs plus the
  reconnect story: spawn (the subordinate tab appears unfocused), close
  (the tab disappears), reopen (`thatch_session_tab_open` brings it
  back), and reconnect (spawn, restart the server, spawn again - the
  second tab still appears).
- QA use case: a qa-auto UC asserting the packaging pins (no model
  tokens). Count-assertion UCs are untouched (no new tools or skills).

## Docs surface

- `docs/dev/features/session-tabs.md`: new "Desktop GUI half" section
  (distribution via `./gui-experimental`, the routing matrix deltas, the
  version gates, the trust prompt).
- `docs/dev/features/opencode-plugin.md`: its session-tabs row names
  the `./tui` CLI plugin as the events' consumer (~line 70); it gains
  the desktop half when this lands, or it goes stale in the same
  changeset.
- `docs/user/`: session-tabs has no user-tier page today; the upgrade
  note in the setup/README user docs gains one line (the desktop asks
  for trust when the bridge's files changed - expected behavior, not a
  bug).
- Root README: no count or feature-list change needed (no new tool).
- `mise run lint-md` gates the markdown.

## Risks

- **Upstream drift**: `./gui-experimental`, `/api/plugin/gui`, and the
  `Tabs` service are desktop-repo surfaces this package does not
  control. The `experimental` name marks an API on a documented path to
  stabilization ("we plan to move GUI plugins to stable soon" - the
  surface's own changelog), and it already churned once: the
  Electron-bundle format was retired for Psychoscript `plugin.toml` in
  December 2026. Mitigation: the plugin fails soft (contract/compat
  check) when the desktop lacks the surface; the TUI half is unaffected.
- **First JS caller of `Tabs`**: the service has zero JavaScript
  consumers in either repo today; its contract is verified at source,
  but the open/close/idempotence path has never been exercised from
  JS. Mitigation: the root-id spike above plus Jeff's manual test.
- **Trust re-prompt per upgrade**: accepted by Jeff (above); the
  alternative (shipping inside the desktop binary) is not available to
  a third-party package.
- **Silent absence on old servers**: an old server never reports
  `features.gui`, so the GUI half quietly never loads. Acceptable: the
  ack already words tabs as requested, not guaranteed, and the TUI half
  keeps working.

## Open questions for Jeff (decisions, not blockers)

1. **Ship now, or wait for the gui-experimental stable rename?** The
   upstream changelog promises stabilization "soon" with no date; the
   rework history shows the surface can churn. Shipping now fixes
   Martin's gap immediately; the stable rename may cost a one-line
   export-map follow-up later.

Settled (2026-12-18, via the desk): the row-2 directory fallback is
KEPT - see the row-2 decision in Behavior; the one-click trust prompt
is ACCEPTED - see Distribution.
