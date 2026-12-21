import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import routing from "../gui/thatch-tabs/routing.js";
import { EVENT_TYPE_FIXTURES, OPEN_ROUTE_FIXTURES } from "./session-tab-fixtures";
import {
  isExitTabClosedEvent,
  isTabClosedEvent,
  isTabOpenedEvent,
  isToastEvent,
} from "../src/session-tab-shared";

/**
 * The desktop GUI half's routing guard: the parity net between the SHIPPED
 * CommonJS module (gui/thatch-tabs/routing.js - the same file the desktop's
 * plugin VM executes) and the TUI twin's guard in src/session-tab-shared.ts.
 * The fixtures live in tests/session-tab-fixtures.ts - one source of
 * fixtures, two executors; a disagreement fails here. The desktop plugin
 * has no test harness of its own (the Psychoscript runtime is Rust-side),
 * so this file IS its deterministic test surface.
 */
const root = join(import.meta.dir, "..");
const guiDir = join(root, "gui", "thatch-tabs");

describe("desktop bridge open routing (shipped routing.js)", () => {
  test("the shared open-routing fixtures hold for the desktop half", () => {
    for (const fixture of OPEN_ROUTE_FIXTURES) {
      const actual = routing.openActs({
        windowHoldsCoordinatorTab: fixture.windowHoldsCoordinatorTab,
        eventDirectory: fixture.eventDirectory,
        // The desktop's fallback input is the VIEWED session's directory -
        // the only per-window directory its contract exposes (the settled
        // row-2 decision). The TUI's cwd input is fixture.defaultDirectory.
        windowDirectory: fixture.viewedDirectory,
      });
      expect(`${fixture.name}: ${actual}`).toBe(`${fixture.name}: ${fixture.expectedDesktop}`);
    }
  });

  test("the directory guard fails closed on missing locations", () => {
    expect(routing.passesDirectoryGuard(undefined, "/repo")).toBe(false);
    expect(routing.passesDirectoryGuard("/repo", undefined)).toBe(false);
    expect(routing.passesDirectoryGuard("", "/repo")).toBe(false);
  });
});

describe("desktop bridge event types and close lookup (shipped routing.js)", () => {
  test("the type fixtures hold for BOTH halves: what the TUI consumes, what the desktop handles", () => {
    for (const fixture of EVENT_TYPE_FIXTURES) {
      const tuiConsumes =
        isTabOpenedEvent(fixture.type) ||
        isTabClosedEvent(fixture.type) ||
        isExitTabClosedEvent(fixture.type) ||
        isToastEvent(fixture.type);
      expect(`${fixture.type} tui: ${tuiConsumes}`).toBe(`${fixture.type} tui: ${fixture.tuiConsumes}`);
      expect(`${fixture.type} desktop: ${routing.handlesEventType(fixture.type)}`).toBe(
        `${fixture.type} desktop: ${fixture.desktopHandles}`,
      );
    }
  });

  test("tabForSession: finds the window's session tab by root id and server", () => {
    const tabs: import("../gui/thatch-tabs/routing").TabInfoLike[] = [
      { kind: "session", server: "local", sessionId: "ses_root_1" },
      { kind: "session", server: "srv-b", sessionId: "ses_root_2" },
      { kind: "draft", server: "local", sessionId: null },
    ];
    expect(routing.tabForSession(tabs, "ses_root_1", "local")?.sessionId).toBe("ses_root_1");
    expect(routing.tabForSession(tabs, "ses_root_1", "srv-b")).toBeNull();
    expect(routing.tabForSession(tabs, "ses_root_2", "srv-b")?.sessionId).toBe("ses_root_2");
    // Draft tabs are never close targets.
    expect(routing.tabForSession(tabs, "ses_root_3", "local")).toBeNull();
    // No server filter: any peer's tab for the session matches.
    expect(routing.tabForSession(tabs, "ses_root_2", undefined)?.sessionId).toBe("ses_root_2");
  });
});

describe("desktop bridge leave/deleted closes (shipped routing.js)", () => {
  // The shipped init.js resolves the target's root through Sessions.Get
  // parent links; these fabrications use the identity walk (a subordinate
  // is a root session, so its tab key IS its own id).
  const identityRoot = (sessionId: string) => sessionId;
  const tabs: import("../gui/thatch-tabs/routing").TabInfoLike[] = [
    { kind: "session", server: "local", sessionId: "ses_sub" },
    { kind: "draft", server: "local", sessionId: null },
  ];

  test.each([
    ["rpc.thatch-tabs.tab-closed", { sessionID: "ses_sub", chatName: "quirky-coder" }],
    ["rpc.thatch-tabs.exit-tab-closed", { sessionID: "ses_sub" }],
    ["rpc.thatch-tabs.chat-leave", { sessionID: "ses_sub" }],
    ["session.deleted", { sessionID: "ses_sub" }],
  ])("a fabricated %s event closes the session's tab", (type, data) => {
    expect(routing.handlesEventType(type)).toBe(true);
    expect(routing.closeTarget(data, tabs, "local", identityRoot)?.sessionId).toBe("ses_sub");
  });

  test("a sessionless payload closes nothing - never a draft tab", () => {
    for (const data of [undefined, null, {}, { sessionID: "" }, { eventLocation: { directory: "/repo" } }]) {
      expect(routing.closeTarget(data as Record<string, never>, tabs, "local", identityRoot)).toBeNull();
    }
    // A draft tab exists for the strip, but no session id means no close.
    expect(routing.closeTarget({ sessionID: undefined }, tabs, "local", identityRoot)).toBeNull();
  });

  test("a leave for an untabbed session is a silent no-op", () => {
    expect(routing.closeTarget({ sessionID: "ses_other" }, tabs, "local", identityRoot)).toBeNull();
  });

  test("the close is server-scoped: the same session's tab on another server does not match", () => {
    expect(routing.closeTarget({ sessionID: "ses_sub" }, tabs, "srv-b", identityRoot)).toBeNull();
  });
});

describe("desktop bridge packaging", () => {
  test("the exports map carries the gui-experimental entry, pointing at a plugin.toml on disk", async () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(pkg.exports["./gui-experimental"]).toBe("./gui/thatch-tabs/plugin.toml");
    expect(await Bun.file(join(root, pkg.exports["./gui-experimental"])).exists()).toBe(true);
  });

  test("the files array ships the gui directory", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(pkg.files).toContain("gui");
  });

  test("plugin.toml parses and pins the contract that carries Tabs and Server.OnEvent", () => {
    // A minimal line parser: the manifest is flat key = "value" pairs
    // (plus the schema comment), which is all this plugin declares.
    const text = readFileSync(join(guiDir, "plugin.toml"), "utf8");
    const manifest: Record<string, string> = {};
    for (const line of text.split("\n")) {
      const match = /^([a-z_]+)\s*=\s*"(.*)"$/.exec(line.trim());
      if (match) manifest[match[1]] = match[2];
    }
    expect(manifest.id).toBe("thatch-tabs");
    expect(manifest.entry).toBe("init.js");
    // Contract 1.14 is the first carrying the Tabs service; Server.OnEvent
    // predates it. Neither service requires a capability.
    const minor = Number(manifest.contract?.split(".")[1]);
    expect(minor).toBeGreaterThanOrEqual(14);
  });

  test("the nested package.json pins CommonJS for bun (the desktop runtime never consults type)", () => {
    const nested = JSON.parse(readFileSync(join(guiDir, "package.json"), "utf8"));
    expect(nested.type).toBe("commonjs");
  });

  test("every gui .js file is CommonJS - no ESM import/export statements", () => {
    // The desktop's is_script accepts only .js/.jsx/.tsx/.ts, so a .cjs
    // escape hatch is unavailable; the runtime needs module.exports shape.
    for (const name of ["init.js", "routing.js"]) {
      const text = readFileSync(join(guiDir, name), "utf8");
      for (const line of text.split("\n")) {
        expect(line.trim().startsWith("import ")).toBe(false);
        expect(line.trim().startsWith("export ")).toBe(false);
      }
      expect(text).toContain("module.exports");
    }
    expect(readFileSync(join(guiDir, "routing.js"), "utf8")).not.toContain("require(");
  });
});
