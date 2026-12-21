import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SESSION_TAB_RPC,
  TAB_OPENED_EVENT,
  TAB_CLOSED_EVENT,
  EXIT_TAB_CLOSED_EVENT,
  CHAT_LEAVE_EVENT,
  TOAST_EVENT,
  buildSubordinatePrompt,
  SUBORDINATE_GREETING,
  validateTitle,
  validateLocationArgs,
  isSameMainCheckout,
  isTabOpenedEvent,
  isTabClosedEvent,
  isExitTabClosedEvent,
  isChatLeaveEvent,
  isToastEvent,
  actsOnTabEvent,
  passesDirectoryGuard,
  tabOpenedEventType,
  tabClosedEventType,
  exitTabClosedEventType,
  toastEventType,
} from "../src/session-tab-shared";
import { TOOL_DEFS } from "../src/tool-defs";
import { ThatchDB } from "../src/db";
import { MockEmbeddingModel } from "./mocks/embeddings";
import { OPEN_ROUTE_FIXTURES } from "./session-tab-fixtures";
import { buildCoreContext } from "../src/tool-defs";

// The session-tab feature's shared contract: validators, the prompt
// composition, the rpc definition shape, and the TUI guard logic. Everything
// here runs without a host - the v2 adapter's flow test lives in
// the opencode-v2 harness (tests/mocks/opencode-v2-harness.ts, the makeContext double)..

describe("session_tab title validation", () => {
  test("accepts a normal task title, trimmed", () => {
    expect(validateTitle("Refine the session-tab plan")).toEqual({ ok: true, title: "Refine the session-tab plan" });
    expect(validateTitle("  padded  ")).toEqual({ ok: true, title: "padded" });
  });

  test("rejects empty and non-string titles", () => {
    expect(validateTitle("").ok).toBe(false);
    expect(validateTitle("   ").ok).toBe(false);
    expect(validateTitle(42).ok).toBe(false);
    expect(validateTitle(undefined).ok).toBe(false);
  });

  test("rejects over-80 titles with the length in the error", () => {
    const result = validateTitle("x".repeat(81));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("81");
    expect(validateTitle("x".repeat(80)).ok).toBe(true);
  });

  test("rejects the machinery title: the auto-register guard would refuse the session", () => {
    const result = validateTitle("thatch-extraction");
    expect(result.ok).toBe(false);
  });
});

describe("session_tab location validation", () => {
  test("neither arg is an error", () => {
    expect(validateLocationArgs({}).ok).toBe(false);
  });

  test("both args is an error", () => {
    expect(validateLocationArgs({ worktree: "/a", directory: "/b" }).ok).toBe(false);
  });

  test("each arg alone resolves to its kind, trimmed", () => {
    expect(validateLocationArgs({ worktree: " /repo/wt " })).toEqual({ ok: true, kind: "worktree", path: "/repo/wt" });
    expect(validateLocationArgs({ directory: " /tmp/scratch " })).toEqual({ ok: true, kind: "directory", path: "/tmp/scratch" });
  });

  test("empty-string args count as absent", () => {
    expect(validateLocationArgs({ worktree: "   " }).ok).toBe(false);
  });
});

describe("buildSubordinatePrompt", () => {
  test("embeds the coordinator name and preserves the task byte-for-byte (dollar signs included)", () => {
    const task = "Run the QA suite. Echo $ARGUMENTS and $$ literally.";
    const prompt = buildSubordinatePrompt("wanda-warpdrive-00009", task);
    expect(prompt.startsWith("Your work session was created by wanda-warpdrive-00009, who is coordinating your actions.")).toBe(true);
    expect(prompt).toContain("supersede the coordinating LLM's.");
    expect(prompt.endsWith(task)).toBe(true);
  });

  test("opens with the greeting instruction, verbatim", () => {
    const prompt = buildSubordinatePrompt("wanda-warpdrive-00009", "task");
    expect(prompt).toContain(`Open your first reply to the user with this line: "${SUBORDINATE_GREETING}"`);
    expect(SUBORDINATE_GREETING).toBe("Get in the car, loser. We're doing an *agentic*!");
  });

  test("carries the supervision contract: chain-of-command reporting and state-change reporting, both directions", () => {
    const prompt = buildSubordinatePrompt("wanda-warpdrive-00009", "task");
    expect(prompt).toContain("note aloud that the chain of command was broken");
    expect(prompt).toContain("report that decision to wanda-warpdrive-00009 over cross-session chat");
    expect(prompt).toContain("err on the side of reporting");
    expect(prompt).toContain("every pivot or state change in your work gets reported to wanda-warpdrive-00009");
    expect(prompt).toContain("The coordinator mirrors this downward");
  });
});

describe("SESSION_TAB_RPC definition", () => {
  test("defines exactly five events with object JSON schemas and no methods", () => {
    expect(SESSION_TAB_RPC.id).toBe("thatch-tabs");
    expect(Object.keys(SESSION_TAB_RPC.methods)).toEqual([]);
    expect(Object.keys(SESSION_TAB_RPC.events).sort()).toEqual(
      [CHAT_LEAVE_EVENT, EXIT_TAB_CLOSED_EVENT, TAB_CLOSED_EVENT, TAB_OPENED_EVENT, TOAST_EVENT].sort(),
    );
    for (const event of Object.values(SESSION_TAB_RPC.events)) {
      expect((event.schema as any).type).toBe("object");
      expect((event.schema as any).properties).toBeDefined();
      expect((event.schema as any).required).toBeDefined();
    }
  });

  test("tab-closed requires sessionID and the nullable chatName", () => {
    const schema = SESSION_TAB_RPC.events[TAB_CLOSED_EVENT].schema as any;
    expect(schema.properties.chatName.type).toEqual(["string", "null"]);
    expect(schema.required).toEqual(["sessionID", "chatName"]);
  });

  test("exit-tab-closed is TUI-only: sessionID and nothing else", () => {
    // No chatName: the wrap-up exit records the session's deaths itself
    // before emitting, and the pump never translates this event - a
    // session_tab_close-style payload would invite that translation.
    const schema = SESSION_TAB_RPC.events[EXIT_TAB_CLOSED_EVENT].schema as any;
    expect(schema.properties.chatName).toBeUndefined();
    expect(schema.required).toEqual(["sessionID"]);
  });

  test("chat-leave carries sessionID and nothing else", () => {
    // The explicit unregister's leave: no chatName and no death payload -
    // the pump must never mistake a deliberate leave for a death, and the
    // desktop bridge closes by session id alone.
    const schema = SESSION_TAB_RPC.events[CHAT_LEAVE_EVENT].schema as any;
    expect(schema.properties.chatName).toBeUndefined();
    expect(schema.required).toEqual(["sessionID"]);
    expect(schema.additionalProperties).toBe(false);
  });

  test("toast carries the ToastInput fields, all required", () => {
    const schema = SESSION_TAB_RPC.events[TOAST_EVENT].schema as any;
    expect(schema.properties.variant.enum).toEqual(["info", "success", "warning", "error"]);
    expect(schema.required).toEqual(["message", "variant", "duration"]);
  });

  test("tab-opened carries the optional nullable coordinatorSessionID", () => {
    // Optional + nullable, NOT required: an older server process (the shim's
    // server and TUI halves load in separate processes) emits without it and
    // the TUI guard degrades to default-directory matching.
    const schema = SESSION_TAB_RPC.events[TAB_OPENED_EVENT].schema as any;
    expect(schema.properties.coordinatorSessionID.type).toEqual(["string", "null"]);
    expect(schema.required).toEqual(["sessionID", "directory"]);
  });
});

describe("TUI plugin guard logic", () => {
  test("matches only the fully-qualified tab-opened event type", () => {
    expect(isTabOpenedEvent("rpc.thatch-tabs.tab-opened")).toBe(true);
    expect(isTabOpenedEvent("rpc.thatch-tabs.tab-closed")).toBe(false);
    expect(isTabOpenedEvent("rpc.other.tab-opened")).toBe(false);
    expect(isTabOpenedEvent("session.created")).toBe(false);
    expect(isTabOpenedEvent("tui.session.select")).toBe(false);
  });

  test("matches only the fully-qualified tab-closed event type", () => {
    expect(isTabClosedEvent("rpc.thatch-tabs.tab-closed")).toBe(true);
    expect(isTabClosedEvent("rpc.thatch-tabs.tab-opened")).toBe(false);
    expect(isTabClosedEvent("rpc.thatch-tabs.exit-tab-closed")).toBe(false);
    expect(isTabClosedEvent("session.deleted")).toBe(false);
  });

  test("matches only the fully-qualified exit-tab-closed event type", () => {
    expect(isExitTabClosedEvent("rpc.thatch-tabs.exit-tab-closed")).toBe(true);
    expect(isExitTabClosedEvent("rpc.thatch-tabs.tab-closed")).toBe(false);
    expect(isExitTabClosedEvent("session.deleted")).toBe(false);
  });

  test("matches only the fully-qualified chat-leave event type", () => {
    expect(isChatLeaveEvent("rpc.thatch-tabs.chat-leave")).toBe(true);
    expect(isChatLeaveEvent("rpc.thatch-tabs.tab-closed")).toBe(false);
    expect(isChatLeaveEvent("session.deleted")).toBe(false);
  });

  test("matches only the fully-qualified toast event type", () => {
    expect(isToastEvent("rpc.thatch-tabs.toast")).toBe(true);
    expect(isToastEvent("rpc.thatch-tabs.tab-closed")).toBe(false);
    expect(isToastEvent("tui.toast.show")).toBe(false);
  });

  test("directory guard: equality, and missing locations fail closed", () => {
    expect(passesDirectoryGuard("/repo", "/repo")).toBe(true);
    expect(passesDirectoryGuard("/repo", "/other")).toBe(false);
    expect(passesDirectoryGuard(undefined, "/repo")).toBe(false);
    expect(passesDirectoryGuard("/repo", undefined)).toBe(false);
  });

  test("actsOnTabEvent: close events act session-scoped, regardless of directories", () => {
    // A moved session stamps its close with the NEW directory while the tab
    // lives in the ORIGINAL window - the close must not be guarded.
    expect(actsOnTabEvent({ type: tabClosedEventType, eventDirectory: "/wt-thog/branch", viewedDirectory: "/thog", defaultDirectory: "/thog", windowHoldsCoordinatorTab: false })).toBe(true);
    expect(actsOnTabEvent({ type: exitTabClosedEventType, eventDirectory: "/wt-thog/branch", viewedDirectory: "/thog", defaultDirectory: "/thog", windowHoldsCoordinatorTab: false })).toBe(true);
    expect(actsOnTabEvent({ type: exitTabClosedEventType, eventDirectory: "/wt-thog/branch", viewedDirectory: "/elsewhere", defaultDirectory: "/elsewhere", windowHoldsCoordinatorTab: false })).toBe(true);
    expect(actsOnTabEvent({ type: exitTabClosedEventType, eventDirectory: undefined, viewedDirectory: undefined, defaultDirectory: undefined, windowHoldsCoordinatorTab: false })).toBe(true);
  });

  test("actsOnTabEvent: toast keeps the viewed-directory guard", () => {
    // A toast is attached to the session whose runtime emitted it - "show it
    // where that session is on screen" - the built-in tui.* guard exactly.
    expect(actsOnTabEvent({ type: toastEventType, eventDirectory: "/repo", viewedDirectory: "/repo", defaultDirectory: "/other", windowHoldsCoordinatorTab: false })).toBe(true);
    expect(actsOnTabEvent({ type: toastEventType, eventDirectory: "/repo", viewedDirectory: "/other", defaultDirectory: "/repo", windowHoldsCoordinatorTab: false })).toBe(false);
    expect(actsOnTabEvent({ type: toastEventType, eventDirectory: "/repo", viewedDirectory: undefined, defaultDirectory: "/repo", windowHoldsCoordinatorTab: false })).toBe(false);
  });

  test("actsOnTabEvent: the shared open-routing fixtures hold for the TUI half", () => {
    // The physical situations live in tests/session-tab-fixtures.ts -
    // ONE source of fixtures for BOTH guards (the desktop half's parity
    // test runs the same array through gui/thatch-tabs/routing.js). The
    // twins agree everywhere except the two disclosed divergences: the
    // exit-tab-closed event and the fallback's directory input.
    for (const fixture of OPEN_ROUTE_FIXTURES) {
      const actual = actsOnTabEvent({
        type: tabOpenedEventType,
        eventDirectory: fixture.eventDirectory,
        viewedDirectory: fixture.viewedDirectory,
        defaultDirectory: fixture.defaultDirectory,
        windowHoldsCoordinatorTab: fixture.windowHoldsCoordinatorTab,
      });
      expect(`${fixture.name}: ${actual}`).toBe(`${fixture.name}: ${fixture.expectedTUI}`);
    }
  });

  test("actsOnTabEvent: open falls back to the window's default directory", () => {
    // No window holds the coordinator's tab (closed or never tabbed): the
    // window whose own cwd IS the coordinator instance's directory acts -
    // that is the directory the opened tab is filed under.
    expect(actsOnTabEvent({ type: tabOpenedEventType, eventDirectory: "/repo", viewedDirectory: "/viewed-elsewhere", defaultDirectory: "/repo", windowHoldsCoordinatorTab: false })).toBe(true);
    expect(actsOnTabEvent({ type: tabOpenedEventType, eventDirectory: "/repo", viewedDirectory: "/repo", defaultDirectory: "/other", windowHoldsCoordinatorTab: false })).toBe(false);
    // Missing locations still fail closed without the tab anchor.
    expect(actsOnTabEvent({ type: tabOpenedEventType, eventDirectory: undefined, viewedDirectory: "/repo", defaultDirectory: "/repo", windowHoldsCoordinatorTab: false })).toBe(false);
    expect(actsOnTabEvent({ type: tabOpenedEventType, eventDirectory: "/repo", viewedDirectory: "/repo", defaultDirectory: undefined, windowHoldsCoordinatorTab: false })).toBe(false);
  });
});

describe("isSameMainCheckout", () => {
  let base: string;
  let mainRepo: string;
  let worktree: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "thatch-tab-shared-"));
    mainRepo = join(base, "main");
    mkdirSync(mainRepo);
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  async function git(cmd: string, dir: string) {
    const { $ } = await import("bun");
    const proc = await $`git ${cmd.split(" ")}`.cwd(dir).quiet();
    if (proc.exitCode !== 0) throw new Error(`git ${cmd} failed: ${proc.stderr}`);
  }

  async function setupRepoWithWorktree() {
    await git("init", mainRepo);
    await git("config user.email test@example.com", mainRepo);
    await git("config user.name Test", mainRepo);
    writeFileSync(join(mainRepo, ".gitkeep"), "");
    await git("add .gitkeep", mainRepo);
    await git("commit -m init", mainRepo);
    worktree = join(base, "wt-feature");
    await git(`worktree add -b feature ${worktree}`, mainRepo);
  }

  test("a worktree and its main checkout share identity", async () => {
    await setupRepoWithWorktree();
    expect(await isSameMainCheckout(worktree, mainRepo)).toBe(true);
    expect(await isSameMainCheckout(mainRepo, mainRepo)).toBe(true);
  });

  test("different repos do not share identity", async () => {
    await setupRepoWithWorktree();
    const other = join(base, "other");
    mkdirSync(other);
    await git("init", other);
    expect(await isSameMainCheckout(worktree, other)).toBe(false);
  });

  test("a plain non-git directory matches nothing", async () => {
    await setupRepoWithWorktree();
    const plain = join(base, "plain");
    mkdirSync(plain);
    expect(await isSameMainCheckout(plain, mainRepo)).toBe(false);
    expect(await isSameMainCheckout(plain, plain)).toBe(false);
  });

  test("survives symlinked paths (macOS /tmp vs /private/tmp)", async () => {
    await setupRepoWithWorktree();
    // mkdtemp under tmpdir() already resolves through /private on macOS;
    // the explicit realpath round-trip pins the convention.
    expect(await isSameMainCheckout(realpathSync(worktree), mainRepo)).toBe(true);
  });
});

describe("session_tab registration invariants", () => {
  test("the def is flagged opencodeOnly (rides host surfaces MCP lacks)", () => {
    const def = TOOL_DEFS.find((d) => d.name === "session_tab");
    expect(def).toBeDefined();
    expect(def?.opencodeOnly).toBe(true);
  });

  test("the execute refuses when no host session context is supplied", async () => {
    const def = TOOL_DEFS.find((d) => d.name === "session_tab")!;
    let dbDir = mkdtempSync(join(tmpdir(), "thatch-session-tab-"));
    const db = new ThatchDB(join(dbDir, "test.db"));
    const ctx = buildCoreContext(db, new MockEmbeddingModel(), "test-owner/test-repo");
    const result = await def.execute({ prompt: "p", title: "t" }, ctx, undefined);
    expect(result).toContain("unavailable");
    db.close();
    rmSync(dbDir, { recursive: true, force: true });
  });

  test("the execute refuses when the host wired no sessionTabHost seam", async () => {
    const def = TOOL_DEFS.find((d) => d.name === "session_tab")!;
    let dbDir = mkdtempSync(join(tmpdir(), "thatch-session-tab-"));
    const db = new ThatchDB(join(dbDir, "test.db"));
    const ctx = buildCoreContext(db, new MockEmbeddingModel(), "test-owner/test-repo");
    const result = await def.execute({ prompt: "p", title: "t", directory: "/tmp" }, ctx, {
      sessionID: "ses_test",
      agent: "build",
    });
    expect(result).toContain("did not wire the session-tab surface");
    db.close();
    rmSync(dbDir, { recursive: true, force: true });
  });
});

describe("package exports map", () => {
  test("resolves the root, TUI, and gui-experimental entries, and all exist on disk", async () => {
    // Regression guard: package.json had NO exports field before this
    // feature, and an exports map without "." would break the bare-specifier
    // npm install path (plugins: ["@jeffober/thatch"]). The QA suite bypasses
    // package resolution (absolute-path shims), so this test is the only net.
    const root = join(import.meta.dir, "..");
    const pkg = JSON.parse(await Bun.file(join(root, "package.json")).text());
    expect(pkg.exports["."]).toBe("./src/index.ts");
    expect(pkg.exports["./tui"]).toBe("./src/opencode/tui-plugin.ts");
    expect(pkg.exports["./gui-experimental"]).toBe("./gui/thatch-tabs/plugin.toml");
    for (const file of [pkg.exports["."], pkg.exports["./tui"], pkg.exports["./gui-experimental"], pkg.main]) {
      expect(await Bun.file(join(root, file as string)).exists()).toBe(true);
    }
  });
});
