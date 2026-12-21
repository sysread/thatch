/**
 * Type declarations for gui/thatch-tabs/routing.js - the pure routing
 * guard the bun test suite imports (gui/ stays outside every tsconfig
 * include, so the import needs this declaration to typecheck).
 */

export interface TabInfoLike {
  kind: "session" | "draft";
  server: string;
  sessionId: string | null | undefined;
}

export interface OpenRoute {
  windowHoldsCoordinatorTab: boolean;
  eventDirectory: string | undefined;
  windowDirectory: string | undefined;
}

export function openActs(route: OpenRoute): boolean;
export function passesDirectoryGuard(
  eventDirectory: string | undefined,
  windowDirectory: string | undefined,
): boolean;
export function tabForSession(
  tabInfos: TabInfoLike[],
  sessionId: string,
  serverId?: string,
): TabInfoLike | null;

/** The event payload's sessionID, guarded: null when sessionless. */
export function closeTarget(
  data: { sessionID?: string } | null | undefined,
  tabInfos: TabInfoLike[],
  serverId: string | undefined,
  resolveRoot: (sessionId: string) => string,
): TabInfoLike | null;

export function handlesEventType(type: string): boolean;
