// The desktop GUI half of the session-tab bridge: the sibling of the TUI
// half's consumer (docs/dev/features/session-tabs.md,
// docs/plans/desktop-tab-bridge.md). Loaded by the OpenCode desktop app
// from the package's ./gui-experimental entrypoint; runs once per desktop
// window, in the Window half next to the tab strip it drives.
//
// The flow mirrors the TUI half: the server adapter emits
// rpc.thatch-tabs.tab-opened/tab-closed on the server event bus, the
// desktop's per-server SSE hub fans every event to every window's plugin
// copy, and THIS module acts on it with the Tabs service. Routing (the
// guard lives in ./routing.js): open events anchor on the coordinator -
// a window holding a tab for the coordinator's session acts, else the
// window whose VIEWED session's directory matches the event's envelope
// location stamp; close-class events (tab-closed, the wrap-up exit's
// exit-tab-closed, the explicit unregister's chat-leave, and the daemon's
// native session.deleted) act session-scoped in every window showing the
// session's tab - a leave or deletion closes the GUI tab (Jeff's
// 2026-12-21 order; the wrapped session's tab used to linger for days).
//
// Server scoping is explicit, never defaulted: the subscription passes
// { server: "*" } so a window parked on server B still sees a spawn on
// server A, and every lookup and action is scoped to event.serverId (a
// desktop can hold several server connections; ids are namespaced per
// server). Opens pass spec.server = event.serverId so a spawn never
// roots a tab at the window's active server. The toast event stays
// TUI-only (a toast has no desktop surface in this bridge). The close
// class arrives on TWO subscriptions: the rpc transport carries
// tab-closed, exit-tab-closed, and chat-leave under the "rpc.thatch-tabs."
// prefix, while session.deleted is a native daemon event - both fan out
// through the same per-server SSE hub, so both run the same guarded
// handler.
//
// Failure posture: every action runs inside a guard that catches, logs
// to the plugin console, and never throws across the event boundary - a
// per-window failure affects only that window's copy. ui.tabs-equivalent
// opens are idempotent (the host reuses an existing session tab), so no
// dedupe state is kept; stale opens buffered while the window slept are
// accepted, capped by the host's 256-event dormant buffer.

const plugin = require("@opencode/plugin");
const routing = require("./routing");

const OPEN_EVENT = "rpc.thatch-tabs.tab-opened";
const CLOSE_EVENT = "rpc.thatch-tabs.tab-closed";
// Parent-link walk cap, matching the host's cross-server root walk
// (peer_root_of's 32-hop loop; the active-server walk uses cycle
// detection instead and never terminates early - mid-cycle at hop 32 is
// this module's accepted difference).
const MAX_ROOT_WALK = 32;

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Tabs = ctx.GetService("Tabs");
  const Sessions = ctx.GetService("Sessions");

  // Resolves a session id to its root session id on `serverId` by walking
  // parent links through the Sessions service (the same walk the host
  // applies internally when opening). Falls back to the id itself when
  // the service can't see the session or the walk runs off the top.
  function rootOf(sessionId, serverId) {
    let current = sessionId;
    for (let i = 0; i < MAX_ROOT_WALK; i++) {
      let session = null;
      try {
        session = Sessions.Get(current, serverId);
      } catch {
        return current;
      }
      const parent = session && session.parentId;
      if (!parent) return current;
      current = parent;
    }
    return current;
  }

  function onOpen(event) {
    const serverId = event.serverId;
    const data = event.data || {};
    // A payload without a sessionID must never reach Tabs.Open: an open
    // spec without a session id opens a DRAFT tab on the desktop, which is
    // never what a bridge event means.
    if (!data.sessionID) return;
    const coordinatorRoot = data.coordinatorSessionID
      ? rootOf(data.coordinatorSessionID, serverId)
      : null;
    const tabs = Tabs.List();
    const routed = Sessions.Routed();
    const act = routing.openActs({
      windowHoldsCoordinatorTab: coordinatorRoot
        ? tabs.some((tab) => tab.sessionId === coordinatorRoot && tab.server === serverId)
        : false,
      // The rpc envelope's location stamp rides the SSE frame's top-level
      // `location`, which the desktop's wire parser moves into
      // `data.eventLocation` - ServerEvent.directory is a contract field
      // the host's event builder does not populate.
      eventDirectory: data.eventLocation?.directory,
      windowDirectory: routed ? routed.directory : undefined,
    });
    if (!act) return;
    if (!Tabs.Open({ server: serverId, sessionId: data.sessionID, focus: false })) {
      // Open-without-focus returns null when the host refused (the TUI
      // twin logs its failed opens the same way).
      console.error(`[thatch] tab open refused for session ${data.sessionID}`);
    }
  }

  function onClose(event) {
    const serverId = event.serverId;
    const data = event.data || {};
    // The close lookup carries the sessionless guard: a payload without a
    // sessionID (or a session with no tab in this window) closes nothing,
    // and a draft tab never matches a session id.
    const tab = routing.closeTarget(data, Tabs.List(), serverId, (id) => rootOf(id, serverId));
    if (!tab) return;
    Tabs.Close(tab.id);
  }

  function handle(event) {
    if (!routing.handlesEventType(event.type)) return;
    if (event.type === OPEN_EVENT) onOpen(event);
    else onClose(event);
  }

  function guarded(event) {
    try {
      handle(event);
    } catch (error) {
      console.error(`thatch-tabs bridge: ${error && error.message ? error.message : error}`);
    }
  }

  Server.OnEvent("rpc.thatch-tabs.", { server: "*" }).Connect(guarded);
  Server.OnEvent("session.deleted", { server: "*" }).Connect(guarded);
});
