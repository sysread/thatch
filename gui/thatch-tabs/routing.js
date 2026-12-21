// The desktop GUI half's routing guard: the port of the open half of
// actsOnTabEvent and the session-scoped close lookup in
// src/session-tab-shared.ts. Zero requires on purpose: bun imports this
// file directly in tests/gui-bridge.test.ts with no Psychoscript runtime
// present, and the desktop executes the same file in the plugin VM. The
// parity test pins this port against the TS twin's fixtures; if the two
// guards ever disagree about a fixture, that test fails.
//
// The full design lives in docs/plans/desktop-tab-bridge.md. The shape of
// the rule: every desktop window's plugin copy evaluates the guard on
// window-local data only (Tabs.List() is window-scoped), and the
// cross-window effect - a tab opens where the condition holds, closes in
// every window showing it - emerges from the fan-out, never from global
// visibility.

/**
 * Whether an OPEN event should act in the window that received it. The
 * coordinator-anchored check comes first (a window holding the
 * coordinator's tab never falls through to the directory check); the
 * fallback matches the window whose VIEWED session's directory equals the
 * rpc envelope's location stamp. The TUI twin's fallback uses the window's
 * own cwd; the desktop has no per-window cwd, so the viewed session's
 * directory is the only contract-exposed input. The 2026-10-20 root-cause
 * lesson's exposure is fenced by the coordinator-anchored row: the
 * fallback only fires when no window holds a coordinator tab.
 */
function openActs(route) {
  const { windowHoldsCoordinatorTab, eventDirectory, windowDirectory } = route;
  if (windowHoldsCoordinatorTab) return true;
  return passesDirectoryGuard(eventDirectory, windowDirectory);
}

/**
 * Whether the event's location stamp matches a window directory. Fails
 * closed on either side missing - an event with no stamp, or a window
 * with no routed session, never acts on the fallback (the same
 * inequality check the built-in tui.* handlers apply).
 */
function passesDirectoryGuard(eventDirectory, windowDirectory) {
  if (!eventDirectory || !windowDirectory) return false;
  return eventDirectory === windowDirectory;
}

/**
 * The window's tab for a session, or null. Tabs are keyed by ROOT session
 * id (desktop tabs key by root; the caller resolves the target's root
 * through parent links before calling, the same walk the desktop host
 * applies on open). The lookup is scoped to the emitting server's key: a
 * desktop can hold several connections, and the strip keys tabs per
 * server, so the exact match is the tab the event is about.
 */
function tabForSession(tabInfos, sessionId, serverId) {
  for (const tab of tabInfos) {
    if (tab.kind !== "session") continue;
    if (serverId !== undefined && tab.server !== serverId) continue;
    if (tab.sessionId === sessionId) return tab;
  }
  return null;
}

/**
 * The tab a CLOSE-class event should close in this window, or null. Covers
 * tab-closed, exit-tab-closed, chat-leave, and session.deleted alike: all
 * four are session-scoped closes, so there is no directory guard (a moved
 * session stamps its leave with the NEW directory while its tab lives in
 * the original window - the 2026-10-15 lesson). The guard that matters is
 * the sessionless one: a payload without a sessionID must never reach
 * Tabs.Close, and a lookup miss (the session has no tab here, or its only
 * tabs are drafts) means nothing to do. The rpc envelope's location stamp
 * rides data.eventLocation, but closes never read it - there is no
 * directory comparison to make.
 */
function closeTarget(data, tabInfos, serverId, resolveRoot) {
  const sessionId = data && data.sessionID;
  if (!sessionId) return null;
  return tabForSession(tabInfos, resolveRoot(sessionId), serverId);
}

// The event types this half handles. The close class spans the rpc
// transport (tab-closed, exit-tab-closed, chat-leave) and the daemon's
// native stream (session.deleted): a leave or deletion closes the tab in
// every window showing it (Jeff's 2026-12-21 order - the wrapped session's
// tab used to linger for days). exit-tab-closed was desktop-ignored until
// that order; the old reason (the runtime's death bookkeeping single-pass)
// lives in the server-side pump, never in this window-local half, and the
// desktop close is the plain Tabs.Close. chat-leave is the explicit
// unregister's event - a deliberate leave, not a death. toast is TUI-only
// by nature (a toast has no desktop surface in this bridge).
const HANDLED_EVENT_TYPES = new Set([
  "rpc.thatch-tabs.tab-opened",
  "rpc.thatch-tabs.tab-closed",
  "rpc.thatch-tabs.exit-tab-closed",
  "rpc.thatch-tabs.chat-leave",
  "session.deleted",
]);

function handlesEventType(type) {
  return HANDLED_EVENT_TYPES.has(type);
}

module.exports = { openActs, passesDirectoryGuard, tabForSession, closeTarget, handlesEventType };
