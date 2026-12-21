/**
 * Shared routing fixtures for the session-tab bridge's TWO guards: the
 * TUI half's `actsOnTabEvent` (src/session-tab-shared.ts) and the desktop
 * GUI half's `openActs` (gui/thatch-tabs/routing.js). One source of
 * fixtures, two executors - the parity test fails when the shipped JS
 * guard and the TS guard disagree about a physical situation.
 *
 * Each case describes the PHYSICAL situation and names each half's
 * expected action. The twins differ deliberately in THREE places, all
 * settled (docs/plans/desktop-tab-bridge.md):
 *
 * - The desktop IGNORES exit-tab-closed (the runtime's death bookkeeping
 *   must stay single-pass); the TUI acts on it.
 * - The open FALLBACK input: the TUI uses the window's own cwd (stable
 *   under tab switches); the desktop uses the VIEWED session's directory
 *   (the only per-window directory its contract exposes; the
 *   coordinator-anchored row fences the instability Jeff accepted).
 * - The CLOSE lookup: the TUI matches the event's RAW session id against
 *   the strip; the desktop resolves the root first (its tabs are
 *   root-keyed). They agree in every real case - the emitter always
 *   closes with a subordinate's own id, which is a root session - so the
 *   difference has no fixture row; this header is its record.
 */

/** One physical open-routing situation, both halves' expected outcomes. */
export interface OpenRouteFixture {
  /** What the situation is, for the failure message. */
  name: string;
  /** The rpc envelope's location stamp (the emitting coordinator instance's directory). */
  eventDirectory: string | undefined;
  /** The directory of the session the window is viewing (the desktop's fallback input). */
  viewedDirectory: string | undefined;
  /** The window's own cwd (the TUI's fallback input). */
  defaultDirectory: string | undefined;
  /** Whether this window's strip holds a tab for the coordinator session. */
  windowHoldsCoordinatorTab: boolean;
  expectedTUI: boolean;
  expectedDesktop: boolean;
}

const OPEN_CASES: Array<Omit<OpenRouteFixture, "expectedTUI" | "expectedDesktop"> & { expected: { TUI: boolean; desktop: boolean } }> = [
  {
    name: "the window holds the coordinator's tab - acts whatever it is viewing, stamp or not",
    eventDirectory: "/repo",
    viewedDirectory: "/wt-other-repo",
    defaultDirectory: "/repo",
    windowHoldsCoordinatorTab: true,
    expected: { TUI: true, desktop: true },
  },
  {
    name: "coordinator anchored with no stamp anywhere",
    eventDirectory: undefined,
    viewedDirectory: "/anywhere",
    defaultDirectory: "/anywhere",
    windowHoldsCoordinatorTab: true,
    expected: { TUI: true, desktop: true },
  },
  {
    name: "untabbed coordinator; the window's cwd/viewed directory IS the stamp",
    eventDirectory: "/repo",
    viewedDirectory: "/repo",
    defaultDirectory: "/repo",
    windowHoldsCoordinatorTab: false,
    expected: { TUI: true, desktop: true },
  },
  {
    name: "untabbed coordinator; viewed matches the stamp but the TUI window's cwd is another project",
    eventDirectory: "/thog",
    viewedDirectory: "/thog",
    defaultDirectory: "/thatch",
    windowHoldsCoordinatorTab: false,
    expected: { TUI: false, desktop: true },
  },
  {
    name: "untabbed coordinator; the TUI window's cwd matches but the desktop window is routed elsewhere",
    eventDirectory: "/repo",
    viewedDirectory: "/viewed-elsewhere",
    defaultDirectory: "/repo",
    windowHoldsCoordinatorTab: false,
    expected: { TUI: true, desktop: false },
  },
  {
    name: "no stamp and no coordinator tab - both fail closed",
    eventDirectory: undefined,
    viewedDirectory: "/repo",
    defaultDirectory: "/repo",
    windowHoldsCoordinatorTab: false,
    expected: { TUI: false, desktop: false },
  },
  {
    name: "no routed session on the desktop side fails closed",
    eventDirectory: "/repo",
    viewedDirectory: undefined,
    defaultDirectory: "/repo",
    windowHoldsCoordinatorTab: false,
    expected: { TUI: true, desktop: false },
  },
];

export const OPEN_ROUTE_FIXTURES: OpenRouteFixture[] = OPEN_CASES.map(({ name, eventDirectory, viewedDirectory, defaultDirectory, windowHoldsCoordinatorTab, expected }) => ({
  name,
  eventDirectory,
  viewedDirectory,
  defaultDirectory,
  windowHoldsCoordinatorTab,
  expectedTUI: expected.TUI,
  expectedDesktop: expected.desktop,
}));

/** The full wire event types both halves consume (or deliberately refuse). */
export const EVENT_TYPE_FIXTURES: Array<{ type: string; tuiConsumes: boolean; desktopHandles: boolean }> = [
  { type: "rpc.thatch-tabs.tab-opened", tuiConsumes: true, desktopHandles: true },
  { type: "rpc.thatch-tabs.tab-closed", tuiConsumes: true, desktopHandles: true },
  // The desktop closes on the exit's close since Jeff's 2026-12-21 order
  // (the wrapped session's tab used to linger in the GUI strip); the pump
  // still never translates it (death bookkeeping stays single-pass).
  { type: "rpc.thatch-tabs.exit-tab-closed", tuiConsumes: true, desktopHandles: true },
  // The explicit unregister's leave: TUI-ignored (deliberate leave, not a
  // death; the terminal strip keeps its tab), desktop-closed.
  { type: "rpc.thatch-tabs.chat-leave", tuiConsumes: false, desktopHandles: true },
  // The daemon's native deletion event: desktop-closed, and no TUI action.
  { type: "session.deleted", tuiConsumes: false, desktopHandles: true },
  { type: "rpc.thatch-tabs.toast", tuiConsumes: true, desktopHandles: false },
  { type: "session.updated", tuiConsumes: false, desktopHandles: false },
  { type: "rpc.other.tab-opened", tuiConsumes: false, desktopHandles: false },
];
