import { describe, test, expect, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { ThatchDB } from "../src/db";
import { ExtractionPipeline, planJournalPrune, EXTRACTION_JOURNAL_KINDS, RUNTIME_STATE_TTL_MS, type ToolInteraction } from "../src/extraction";
import { WatcherRegistry } from "../src/watchers";
import { setup } from "../src/opencode/v2";
import { hostedSessionIds, unexpiredGraceRehosts } from "../src/chat";
import { EXIT_TAB_CLOSED_EVENT } from "../src/session-tab-shared";
import type { V2Harness } from "./mocks/v2-harness";
import { silenceConsoleError, captureConsoleError } from "./mocks/console-error";
import {
  currentHarness,
  makeContext,
  queueEvent,
  rpcEmitted,
  sessionCompactCalls,
  sessionRemoveCalls,
  sessionSyntheticCalls,
  toolAfterHook,
} from "./mocks/opencode-v2-harness";

// This file boots the real plugin runtime (setup() rehydrates journals,
// sweeps, and the chat poller). Bun's default per-test timeout is 5s with
// no margin for a loaded CI runner (the 2026-11-03 fleet-contention CI
// reds were exactly this shape). 90s = expected boot x ~40 headroom.
setDefaultTimeout(90_000);

// Persistence of volatile plugin-runtime state across v2 plugin reloads and
// process restarts (docs/dev/features/opencode-plugin.md, the dispose row of
// the capability table): the runtime
// journals buffers, child bookkeeping, wrap-up arms, and watcher definitions
// into runtime_state; setup() rehydrates same-pid rows (reload) and prunes
// foreign-pid rows unless the session is the startup resume (restart).

let dbDir: string;
let dbPath: string;
// The directory the test runtime runs in (the instance-scoping key).
// Created eagerly: the delivery guard skips wake attempts when the
// runtime's bound directory is gone, so every fixed fixture directory
// this file binds a runtime to must actually exist.
const WORK_DIR = "/tmp/thatch-state-workdir";
for (const dir of [WORK_DIR, "/tmp/thatch-state-a", "/tmp/thatch-state-b", "/tmp/thatch-test-worktree"]) {
  mkdirSync(dir, { recursive: true });
}

beforeEach(() => {
  dbDir = mkdtempSync(join(tmpdir(), "thatch-state-"));
  dbPath = join(dbDir, "test.db");
  // The rehydrate tests here drive the restart-branch finalize directly;
  // the boot-time strand sweep stays off so it can never act on the
  // developer's real opencode.db through the mock contexts.
  process.env.THATCH_STRAND_SWEEP = "off";
  // The v2 strand sweep would enumerate opencode.db from XDG_DATA_HOME;
  // isolate it (the sweep is off anyway - belt and braces for any future
  // db-reading boot path).
  process.env.XDG_DATA_HOME = join(dbDir, "home", ".local", "share");
  mkdirSync(process.env.XDG_DATA_HOME, { recursive: true });
});

afterEach(() => {
  rmSync(dbDir, { recursive: true, force: true });
  delete process.env.THATCH_STRAND_SWEEP;
  delete process.env.XDG_DATA_HOME;
});

const ix = (sessionID: string, tool = "bash"): ToolInteraction => ({
  tool,
  sessionID,
  args: { command: "echo hi" },
  title: "echo hi",
  output: "hi",
});

/**
 * Poll helper for the boot/restart wiring tests. The async work is
 * fire-and-forget inside setup(), so the tests poll; the deadline
 * is expected x 100+ headroom so a loaded CI runner cannot flake it. The
 * tests using it set an explicit per-test timeout ABOVE this deadline
 * (bun's default is 5s, which these booting tests can exceed under
 * load) so a genuine failure reports the poll message, not "(timeout)".
 */
async function waitForWiring(cond: () => boolean, message: string): Promise<void> {
  const end = Date.now() + 60_000;
  while (!cond()) {
    if (Date.now() > end) throw new Error(message);
    await new Promise((r) => setTimeout(r, 25));
  }
}

// Boots the v2 adapter against a per-test db (the caller sets
// THATCH_DB_PATH first) bound to the given instance/worktree directories.
// Returns the harness (its recorders and registered hooks/tools) and the
// adapter's dispose handle.
async function bootV2(opts?: {
  dir?: string;
  worktree?: string;
  get?: (input: any) => Promise<any>;
}): Promise<{ harness: V2Harness; dispose: () => Promise<void> }> {
  const dir = opts?.dir ?? WORK_DIR;
  const worktree = opts?.worktree ?? dir;
  const context = makeContext({
    location: { directory: dir, project: { directory: worktree, canonical: worktree } },
    ...(opts?.get ? { get: opts.get } : {}),
  });
  const harness = currentHarness;
  const dispose = (await setup(context as any)) as () => Promise<void>;
  return { harness, dispose };
}

describe("runtime_state db API", () => {
  test("put/get/all/delete round-trip with JSON values", () => {
    const db = new ThatchDB(dbPath);
    db.runtimeStatePut("buffer", "ses_a", [ix("ses_a")], "/test/dir");
    db.runtimeStatePut("buffer", "ses_a", [ix("ses_a"), ix("ses_a", "read")], "/test/dir");
    db.runtimeStatePut("wrapup", "ses_b", { kind: "compact" }, "/test/dir");

    const rows = db.runtimeStateAll();
    expect(rows).toHaveLength(2);
    const buf = rows.find((r) => r.sessionID === "ses_a");
    expect((buf?.value as ToolInteraction[]).length).toBe(2);
    expect(buf?.pid).toBe(process.pid);

    db.runtimeStateDelete("buffer", "ses_a");
    expect(db.runtimeStateAll().map((r) => r.sessionID)).toEqual(["ses_b"]);
    db.close();
  });
});

describe("ExtractionPipeline journal + hydrate", () => {
  test("mutations journal the session state; hydrate restores it", () => {
    const journal: { kind: string; sessionID: string; value: ToolInteraction[] | undefined }[] = [];
    const pipeline = new ExtractionPipeline((kind, sessionID, value) => journal.push({ kind, sessionID, value }));

    pipeline.push(ix("ses_j"));
    pipeline.accept("ses_j");
    pipeline.consume("ses_j");

    const kinds = journal.map((j) => `${j.kind}:${j.value === undefined ? "clear" : j.value.length}`);
    // push journals the buffer; accept journals the buffer clear AND the
    // accepted hold; consume journals another buffer clear (the accepted
    // hold persists - completeAccepted would clear it separately).
    expect(kinds).toEqual(["buffer:1", "buffer:clear", "accepted:1", "buffer:clear"]);

    // Rehydrate a fresh pipeline from the accepted snapshot mid-flight.
    const restored = new ExtractionPipeline();
    restored.hydrate([], [ix("ses_j")]);
    expect(restored.peekAccepted("ses_j").length).toBe(1);
  });
});

describe("WatcherRegistry journal + hydrate", () => {
  const quietGh: any = async (apiArgs: string[]) => {
    const joined = apiArgs.join(" ");
    if (/\/pulls\/\d+$/.test(joined)) return { head: { sha: "aaaa1111" }, state: "open", merged: false, title: "t", body: "" };
    if (/issues\/\d+\/comments/.test(joined)) return [];
    if (/pulls\/\d+\/comments/.test(joined)) return [];
    if (/pulls\/\d+\/reviews/.test(joined)) return [];
    if (/check-runs/.test(joined)) return { check_runs: [] };
    if (/^graphql/.test(joined)) return { data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } };
    throw new Error(`no route: ${joined}`);
  };
  const makeRegistry = (journal?: (sessionID: string, watchers: any[]) => void) =>
    new WatcherRegistry({
      deliver: async () => {},
      canDeliver: () => false,
      ghRunner: quietGh,
      journal,
      pollIntervalMs: 60_000,
    });

  test("create and cancel journal the session's watcher list", async () => {
    const journal: { sessionID: string; watchers: any[] }[] = [];
    const registry = makeRegistry((sessionID, watchers) => journal.push({ sessionID, watchers }));
    const res = await registry.createPr("ses_w", "sysread/thatch", 16, ["pr_commit", "pr_ci"], {});
    expect(res.ok).toBe(true);
    expect(journal.at(-1)?.watchers.length).toBe(1);

    expect(registry.cancel("ses_w", (res as any).watcher.id)).toBe(true);
    expect(journal.at(-1)?.watchers.length).toBe(0);
  });

  test("hydrate restores watchers without clobbering newer registrations", async () => {
    const registry = makeRegistry();
    const res = await registry.createPr("ses_w", "sysread/thatch", 16, ["pr_commit", "pr_ci"], {});
    const live = (res as any).watcher;
    // A stale journal copy of the LIVE watcher's id - written before the
    // watcher re-registered and moved its state forward - plus a stale one
    // under a different id. The hydrate guard (watchers.ts: do not clobber
    // a watcher created after the journal was written) must keep the live
    // state and still restore the foreign id.
    registry.hydrate([
      { ...live, state: { ...live.state, headSha: "journal-sha" } },
      { ...live, id: "watch_stale", state: { ...live.state, headSha: "journal-sha" }, createdAt: 1 },
    ]);
    const restored = registry.listForSession("ses_w").find((w) => w.id === live.id);
    expect((restored as any).state.headSha).toBe(live.state.headSha);
    expect((restored as any).state.headSha).not.toBe("journal-sha");
    expect(registry.listForSession("ses_w").map((w) => w.id).sort()).toEqual([live.id, "watch_stale"].sort());
  });
});

describe("runtime rehydration through setup()", () => {
  test("a foreign-pid extraction-child row is finalized through the host on restart, not just pruned", async () => {
    // The restart-window leak: the child's opencode session row is global
    // and outlives the journaled bookkeeping, so pruning alone left the
    // corpse in the session picker (and -c could land in it). The restart
    // branch must DELETE the child session through the host when the
    // journal row carries the extraction kind.
    const db = new ThatchDB(dbPath);
    db.runtimeStatePut(
      "child",
      "ses_corpse_child",
      { kind: "extraction", parentID: "ses_dead_parent", snapshot: [], metrics: { new: 0, updated: 0, deleted: 0 } },
      WORK_DIR,
      process.pid + 999,
    );
    db.runtimeStatePut(
      "child",
      "ses_task_child",
      { kind: "task", parentID: "ses_dead_parent", snapshot: [], metrics: { new: 0, updated: 0, deleted: 0 } },
      WORK_DIR,
      process.pid + 999,
    );
    db.close();

    const prevConfig = process.env.XDG_CONFIG_HOME;
    const prevDbPath = process.env.THATCH_DB_PATH;
    let dispose: (() => Promise<void>) | undefined;
    try {
      process.env.THATCH_DB_PATH = dbPath;
      process.env.XDG_CONFIG_HOME = join(dbDir, "config");
      ({ dispose } = await bootV2());

      // The finalize is fire-and-forget; poll for the remove call.
      await waitForWiring(() => sessionRemoveCalls.some((c: any) => c?.sessionID === "ses_corpse_child"), "restart finalize never deleted the extraction child");
      // A task-dispatched sub-agent is opencode's own record of subagent
      // work - the finalize must never touch it.
      expect(sessionRemoveCalls.map((c: any) => c?.sessionID)).toEqual(["ses_corpse_child"]);
      // Both journal rows are pruned either way (the pre-existing behavior).
      const check = new ThatchDB(dbPath);
      const ids = check.runtimeStateAll().map((r) => r.sessionID);
      expect(ids).not.toContain("ses_corpse_child");
      expect(ids).not.toContain("ses_task_child");
      check.close();
    } finally {
      await dispose?.();
      if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevConfig;
      if (prevDbPath === undefined) delete process.env.THATCH_DB_PATH;
      else process.env.THATCH_DB_PATH = prevDbPath;
    }
  }, { timeout: 90_000 });

  test("same-pid rows survive (reload); foreign-pid rows are pruned", async () => {
    const db = new ThatchDB(dbPath);
    // Reload case: written by THIS process (a v2 plugin reload re-runs
    // setup() in the same pid).
    db.runtimeStatePut("buffer", "ses_reload", [ix("ses_reload")], WORK_DIR);
    // Restart case: foreign pid (the api stamps the current pid by default,
    // so override), no startup resume -> pruned.
    db.runtimeStatePut("buffer", "ses_dead", [ix("ses_dead")], WORK_DIR, process.pid + 999);
    // A foreign-pid hosted set is RE-HOSTED under a grace window now (open
    // TUI tabs reconnect but emit no events until typed into) - the row
    // itself must survive startup so the grace survives further restarts.
    db.runtimeStatePut("hosted", WORK_DIR, ["ses_dead"], WORK_DIR, process.pid + 999);
    db.close();

    const prevConfig = process.env.XDG_CONFIG_HOME;
    const prevDbPath = process.env.THATCH_DB_PATH;
    let harness: V2Harness | undefined;
    let dispose: (() => Promise<void>) | undefined;
    try {
      process.env.THATCH_DB_PATH = dbPath;
      process.env.XDG_CONFIG_HOME = join(dbDir, "config");
      // The seeded foreign-pid hosted row re-hosts under the grace window,
      // so the init re-verification logs its fail-open skip (no readable
      // opencode.db here); the scope swallows that expected line so the
      // run's stderr stays clean.
      ({ harness, dispose } = await silenceConsoleError(async () =>
        (await bootV2()) as { harness: V2Harness; dispose: () => Promise<void> },
      ));

      // Reload row rehydrated: the payload tool serves the buffered entry.
      const payloadTool = harness!.addedTools.find((t) => t.name === "thatch_get_extraction_payload")!;
      const payload = await payloadTool.execute({ limit: 20 }, { sessionID: "ses_reload", agent: "build" });
      // The tool returns { content: <the payload JSON string> } - unwrap
      // before the structural pin (buildExtractionPayload's shape:
      // interactions[] + both store names), so structurally broken JSON
      // cannot pass a substring assert.
      const text = typeof payload === "string" ? payload : (payload as { content: string }).content;
      const reloaded = JSON.parse(text);
      expect(reloaded.interactions.length).toBeGreaterThan(0);
      expect(reloaded.interactions[0].title).toContain("echo hi");
      expect(reloaded.globalStore).toBe("global");
      expect(typeof reloaded.projectStore).toBe("string");

      // Foreign-pid row pruned at setup.
      const check = new ThatchDB(dbPath);
      const sessions = check.runtimeStateAll().map((r) => r.sessionID);
      expect(sessions).not.toContain("ses_dead");
      expect(sessions).toContain("ses_reload");
      // The hosted row SURVIVES the restart (grace rehosting): its session
      // set re-hosts under the grace instead of being dropped.
      expect(sessions).toContain(WORK_DIR);
      check.close();
    } finally {
      await dispose?.();
      if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevConfig;
      if (prevDbPath === undefined) delete process.env.THATCH_DB_PATH;
      else process.env.THATCH_DB_PATH = prevDbPath;
    }
  });

  test("a same-pid wrap-up arm rehydrates into pendingWrapUp; a foreign-pid row is pruned", async () => {
    // The rehydration pin for the wrap-up branch (src/runtime.ts, the
    // row.kind === "wrapup" arm of the journal restore): no other test
    // drives the real rehydrate path for wrap-up rows. Observable for
    // "landed back in the map": the greenlight tool flips the rehydrated
    // exit arm and the journal row gains greenlit - a row that never
    // rehydrated would refuse the tool as "no exit in progress".
    const db = new ThatchDB(dbPath);
    db.runtimeStatePut("wrapup", "ses_wrap_reload", { kind: "exit" }, WORK_DIR);
    db.runtimeStatePut("wrapup", "ses_wrap_dead", { kind: "exit" }, WORK_DIR, process.pid + 999);
    // The compact arm follows the same rehydration transitions; pinned with
    // its own rows so an exit-only regression cannot hide behind the shared
    // map.
    db.runtimeStatePut("wrapup", "ses_wrap_reload_c", { kind: "compact" }, WORK_DIR);
    db.runtimeStatePut("wrapup", "ses_wrap_dead_c", { kind: "compact" }, WORK_DIR, process.pid + 999);
    db.close();

    const prevConfig = process.env.XDG_CONFIG_HOME;
    const prevDbPath = process.env.THATCH_DB_PATH;
    let harness: V2Harness | undefined;
    let dispose: (() => Promise<void>) | undefined;
    try {
      process.env.THATCH_DB_PATH = dbPath;
      process.env.XDG_CONFIG_HOME = join(dbDir, "config");
      ({ harness, dispose } = await bootV2());

      // Foreign-pid rows pruned at setup; same-pid rows kept (rehydrated).
      const check = new ThatchDB(dbPath);
      const rows = check.runtimeStateAll().filter((r) => r.kind === "wrapup");
      check.close();
      expect(rows.map((r) => r.sessionID).sort()).toEqual(["ses_wrap_reload", "ses_wrap_reload_c"]);

      // The rehydrated un-greenlit arm survives the session's first idle:
      // a mid-exit wait must not consume the arm (the fix this branch
      // pins). Pinned for both kinds.
      const idle = (sessionID: string) =>
        queueEvent({
          type: "session.execution.succeeded",
          location: { directory: WORK_DIR },
          data: { sessionID },
        });
      await idle("ses_wrap_reload");
      await idle("ses_wrap_reload_c");
      await new Promise((r) => setTimeout(r, 300));
      const mid = new ThatchDB(dbPath);
      expect(mid.runtimeStateAll().some((r) => r.kind === "wrapup" && r.sessionID === "ses_wrap_reload")).toBe(true);
      expect(mid.runtimeStateAll().some((r) => r.kind === "wrapup" && r.sessionID === "ses_wrap_reload_c")).toBe(true);
      mid.close();

      // The arm is live in the map: the kind's tool greenlights it and the
      // journal row is rewritten with the flag (reload preserves greenlit).
      const exitTool = harness!.addedTools.find((t) => t.name === "thatch_exit")!;
      const compactTool = harness!.addedTools.find((t) => t.name === "thatch_compact")!;
      await exitTool.execute({}, { sessionID: "ses_wrap_reload", agent: "build" } as any);
      await compactTool.execute({}, { sessionID: "ses_wrap_reload_c", agent: "build" } as any);
      const after = new ThatchDB(dbPath);
      const arm = after.runtimeStateAll().find((r) => r.kind === "wrapup" && r.sessionID === "ses_wrap_reload");
      const armC = after.runtimeStateAll().find((r) => r.kind === "wrapup" && r.sessionID === "ses_wrap_reload_c");
      after.close();
      expect((arm?.value as any)?.greenlit).toBe(true);
      expect((armC?.value as any)?.greenlit).toBe(true);
    } finally {
      await dispose?.();
      if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevConfig;
      if (prevDbPath === undefined) delete process.env.THATCH_DB_PATH;
      else process.env.THATCH_DB_PATH = prevDbPath;
    }
  });

  test("a same-pid reload restores a GREENLIT arm (either kind); the next idle fires it", async () => {
    // The greenlit flag is journaled, so a same-pid plugin reload between
    // the tool call and the closing idle cannot strand a greenlit session.
    const db = new ThatchDB(dbPath);
    db.runtimeStatePut("wrapup", "ses_wrap_green", { kind: "exit", greenlit: true }, WORK_DIR);
    db.runtimeStatePut("wrapup", "ses_wrap_green_c", { kind: "compact", greenlit: true }, WORK_DIR);
    db.close();

    const prevConfig = process.env.XDG_CONFIG_HOME;
    const prevDbPath = process.env.THATCH_DB_PATH;
    let dispose: (() => Promise<void>) | undefined;
    try {
      process.env.THATCH_DB_PATH = dbPath;
      process.env.XDG_CONFIG_HOME = join(dbDir, "config");
      ({ dispose } = await bootV2());

      const idle = (sessionID: string) =>
        queueEvent({
          type: "session.execution.succeeded",
          location: { directory: WORK_DIR },
          data: { sessionID },
        });
      await idle("ses_wrap_green");
      // The close executor ran: the v2 exit host action (the
      // exit-tab-closed rpc event for the session's own tab).
      await waitForWiring(
        () => rpcEmitted.some((e) => e.name === EXIT_TAB_CLOSED_EVENT && e.data?.sessionID === "ses_wrap_green"),
        "the greenlit exit arm never closed on idle",
      );
      await idle("ses_wrap_green_c");
      // The compact executor ran: the v2 host action (session.compact).
      await waitForWiring(() => sessionCompactCalls.length === 1, "the greenlit compact arm never fired on idle");
      expect(sessionCompactCalls[0]).toEqual({ sessionID: "ses_wrap_green_c" });
      // The resolved arms' journal rows are gone.
      const after = new ThatchDB(dbPath);
      expect(after.runtimeStateAll().some((r) => r.kind === "wrapup" && (r.sessionID === "ses_wrap_green" || r.sessionID === "ses_wrap_green_c"))).toBe(false);
      after.close();
    } finally {
      await dispose?.();
      if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevConfig;
      if (prevDbPath === undefined) delete process.env.THATCH_DB_PATH;
      else process.env.THATCH_DB_PATH = prevDbPath;
    }
  });

  test("a command-armed wrap-up survives a full reload cycle: arm, dispose, reboot, greenlight", async () => {
    // The write-side pin for reload persistence (the rehydrate tests above
    // seed rows by hand; this one drives the REAL arming path - the
    // registered command's execute - then the reload's full teardown and
    // re-setup, then the greenlight tool). The friction report behind the
    // 2026-11-13 exit-arming bug suspected this cycle; the cycle holds, and
    // this test keeps it held.
    const prevConfig = process.env.XDG_CONFIG_HOME;
    const prevDbPath = process.env.THATCH_DB_PATH;
    let first: (() => Promise<void>) | undefined;
    let second: (() => Promise<void>) | undefined;
    try {
      process.env.THATCH_DB_PATH = dbPath;
      process.env.XDG_CONFIG_HOME = join(dbDir, "config");
      ({ dispose: first } = await bootV2());

      // The command's execute arms the map AND journals the row (the
      // disposed guard at the write must not fire on a live instance).
      const cmd = currentHarness.commands.find((c) => c.name === "thatch/exit");
      expect(cmd).toBeDefined();
      await cmd!.execute({ sessionID: "ses_wrap_cycle", prompt: { text: "" } });
      const armed = new ThatchDB(dbPath);
      expect(armed.runtimeStateGet("wrapup", "ses_wrap_cycle")).toMatchObject({
        directory: WORK_DIR,
        pid: process.pid,
        value: { kind: "exit" },
      });
      armed.close();

      // The reload: opencode closes the old activation's scope (the
      // adapter's cleanup) and runs setup fresh in the same process.
      await first!();
      first = undefined;
      ({ dispose: second } = await bootV2());

      const exitTool = currentHarness.addedTools.find((t) => t.name === "thatch_exit")!;
      const result = (await exitTool.execute({}, { sessionID: "ses_wrap_cycle", agent: "build" } as any)) as { content: string };
      expect(result.content).not.toContain("No exit in progress");
      const green = new ThatchDB(dbPath);
      expect((green.runtimeStateGet("wrapup", "ses_wrap_cycle")?.value as any)?.greenlit).toBe(true);
      green.close();
    } finally {
      await first?.();
      await second?.();
      if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevConfig;
      if (prevDbPath === undefined) delete process.env.THATCH_DB_PATH;
      else process.env.THATCH_DB_PATH = prevDbPath;
    }
  });

  test("a session that switches locations mid-checklist greenlights from the journal in the new location's instance", async () => {
    // The 2026-11-13 emma-bedding-00033 incident: opencode re-homed a
    // session whose worktree was merged and deleted under it, mid-checklist.
    // Every later tool call resolved through the NEW location's plugin
    // instance (one serve hosts one instance per directory), whose
    // pendingWrapUp never held the arm - thatch_exit refused with "No exit
    // in progress" even though the arm was durably journaled under the OLD
    // directory. The fix: the greenlight falls back to the journaled row
    // (pid-scoped, directory-blind), adopts it, and the greenlight write
    // re-stamps the row with the ADOPTING instance's directory.
    const OTHER_DIR = "/tmp/thatch-state-b"; // created eagerly at file top
    const prevConfig = process.env.XDG_CONFIG_HOME;
    const prevDbPath = process.env.THATCH_DB_PATH;
    let home: (() => Promise<void>) | undefined;
    let moved: (() => Promise<void>) | undefined;
    try {
      process.env.THATCH_DB_PATH = dbPath;
      process.env.XDG_CONFIG_HOME = join(dbDir, "config");
      // The arming instance: the session's original location.
      ({ dispose: home } = await bootV2());
      const cmd = currentHarness.commands.find((c) => c.name === "thatch/exit")!;
      await cmd.execute({ sessionID: "ses_wrap_moved", prompt: { text: "" } });
      const armed = new ThatchDB(dbPath);
      expect(armed.runtimeStateGet("wrapup", "ses_wrap_moved")?.directory).toBe(WORK_DIR);
      armed.close();

      // The new location's instance in the SAME process: a live sibling
      // sharing the db. Its rehydrate skips the old directory's rows, so
      // the arm exists only as a journal row here - the fallback's case.
      ({ dispose: moved } = await bootV2({ dir: OTHER_DIR, worktree: OTHER_DIR }));
      const exitTool = currentHarness.addedTools.find((t) => t.name === "thatch_exit")!;
      const result = (await exitTool.execute({}, { sessionID: "ses_wrap_moved", agent: "build" } as any)) as { content: string };
      expect(result.content).toContain("Greenlit");
      // The greenlight write migrated the row to the adopting instance.
      const after = new ThatchDB(dbPath);
      const row = after.runtimeStateGet("wrapup", "ses_wrap_moved");
      expect(row?.directory).toBe(OTHER_DIR);
      expect((row?.value as any)?.greenlit).toBe(true);
      after.close();
    } finally {
      await moved?.();
      await home?.();
      if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevConfig;
      if (prevDbPath === undefined) delete process.env.THATCH_DB_PATH;
      else process.env.THATCH_DB_PATH = prevDbPath;
    }
  });

  test("a greenlit arm whose session switched locations still closes on the new location's idle", async () => {
    // The same move, one step later: the model greenlit in the OLD
    // location, then the session re-homed before its closing idle. The new
    // instance's idle resolution falls back to the journaled (greenlit) row
    // and fires the host action - without the fallback the close would
    // strand and the session would sit open armed forever.
    const OTHER_DIR = "/tmp/thatch-state-b";
    const prevConfig = process.env.XDG_CONFIG_HOME;
    const prevDbPath = process.env.THATCH_DB_PATH;
    let home: (() => Promise<void>) | undefined;
    let moved: (() => Promise<void>) | undefined;
    try {
      process.env.THATCH_DB_PATH = dbPath;
      process.env.XDG_CONFIG_HOME = join(dbDir, "config");
      ({ dispose: home } = await bootV2());
      const homeHarness = currentHarness;
      const cmd = homeHarness.commands.find((c) => c.name === "thatch/exit")!;
      await cmd.execute({ sessionID: "ses_wrap_moved2", prompt: { text: "" } });
      await homeHarness.addedTools.find((t) => t.name === "thatch_exit")!
        .execute({}, { sessionID: "ses_wrap_moved2", agent: "build" } as any);

      // The new location's instance; the session's next idle lands here.
      ({ dispose: moved } = await bootV2({ dir: OTHER_DIR, worktree: OTHER_DIR }));
      const movedHarness = currentHarness;
      await movedHarness.queue({
        type: "session.execution.succeeded",
        location: { directory: OTHER_DIR },
        data: { sessionID: "ses_wrap_moved2" },
      });
      await waitForWiring(
        () => movedHarness.calls.emitted.some((e) => e.name === EXIT_TAB_CLOSED_EVENT && e.data?.sessionID === "ses_wrap_moved2"),
        "the moved session's greenlit exit never closed on the new location's idle",
      );
      const after = new ThatchDB(dbPath);
      expect(after.runtimeStateGet("wrapup", "ses_wrap_moved2")).toBeNull();
      after.close();
    } finally {
      await moved?.();
      await home?.();
      if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevConfig;
      if (prevDbPath === undefined) delete process.env.THATCH_DB_PATH;
      else process.env.THATCH_DB_PATH = prevDbPath;
    }
  });

  test("the journal fallback never adopts a foreign-pid arm, greenlit or not", async () => {
    // The restart skip stays absolute: an arm written by a dead process
    // must not greenlight or fire through the fallback any more than it
    // rehydrates. The row is seeded in a THIRD directory so the booting
    // instance's rehydrate partition would leave it alone either way -
    // this test pins the FALLBACK's pid check, not the partition's.
    const OTHER_DIR = "/tmp/thatch-state-b";
    const THIRD_DIR = "/tmp/thatch-state-a";
    const db = new ThatchDB(dbPath);
    db.runtimeStatePut("wrapup", "ses_wrap_foreign", { kind: "exit", greenlit: true }, THIRD_DIR, process.pid + 999);
    db.close();
    const prevConfig = process.env.XDG_CONFIG_HOME;
    const prevDbPath = process.env.THATCH_DB_PATH;
    let dispose: (() => Promise<void>) | undefined;
    try {
      process.env.THATCH_DB_PATH = dbPath;
      process.env.XDG_CONFIG_HOME = join(dbDir, "config");
      ({ dispose } = await bootV2({ dir: OTHER_DIR, worktree: OTHER_DIR }));
      const harness = currentHarness;

      const exitTool = harness.addedTools.find((t) => t.name === "thatch_exit")!;
      const result = (await exitTool.execute({}, { sessionID: "ses_wrap_foreign", agent: "build" } as any)) as { content: string };
      expect(result.content).toContain("No exit in progress");

      // A greenlit foreign-pid row must not fire on idle either.
      await harness.queue({
        type: "session.execution.succeeded",
        location: { directory: OTHER_DIR },
        data: { sessionID: "ses_wrap_foreign" },
      });
      await new Promise((r) => setTimeout(r, 300));
      expect(harness.calls.emitted.some((e) => e.name === EXIT_TAB_CLOSED_EVENT)).toBe(false);
      expect(harness.calls.compact.length).toBe(0);
    } finally {
      await dispose?.();
      if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevConfig;
      if (prevDbPath === undefined) delete process.env.THATCH_DB_PATH;
      else process.env.THATCH_DB_PATH = prevDbPath;
    }
  });

  test("a same-pid reload restores journaled watcher pending events to the live registry", async () => {
    // Regression wiring test for the reload-loss incident (watch_qn449jio):
    // pending events journaled while the session was busy must come back
    // through the REAL rehydrate path in setup() - the wiring was
    // missing once and a hand-called hydratePending unit test hid it.
    const db = new ThatchDB(dbPath);
    db.runtimeStatePut("watcher_pending", "ses_reload", [
      {
        event: { type: "pr_commit", target: "sysread/thatch#16", summary: "new commit aaaa2222", url: "https://github.com/sysread/thatch/pull/16" },
        queuedAt: Date.now(),
      },
    ], WORK_DIR);
    db.close();

    const prevConfig = process.env.XDG_CONFIG_HOME;
    const prevDbPath = process.env.THATCH_DB_PATH;
    let dispose: (() => Promise<void>) | undefined;
    try {
      process.env.THATCH_DB_PATH = dbPath;
      process.env.XDG_CONFIG_HOME = join(dbDir, "config");
      ({ dispose } = await bootV2());

      // The rehydrated queue delivers on the session's next idle event
      // (deliverPending on idle) - the same trigger the live poller uses.
      await queueEvent({
        type: "session.execution.succeeded",
        location: { directory: WORK_DIR },
        data: { sessionID: "ses_reload" },
      });
      await waitForWiring(
        () => sessionSyntheticCalls.some((c: any) => c?.sessionID === "ses_reload" && String(c?.text).includes("sysread/thatch#16")),
        "the rehydrated watcher pending queue never delivered on idle",
      );

      // Delivered events consume the durable row.
      const check = new ThatchDB(dbPath);
      expect(check.runtimeStateAll().some((r) => r.kind === "watcher_pending" && r.sessionID === "ses_reload")).toBe(false);
      check.close();
    } finally {
      await dispose?.();
      if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevConfig;
      if (prevDbPath === undefined) delete process.env.THATCH_DB_PATH;
      else process.env.THATCH_DB_PATH = prevDbPath;
    }
  });

  test("a second instance on the same db does not hydrate the first's watchers", async () => {
    // Two location instances share one server process AND one db: instance
    // scoping is the directory column, not the pid. Instance B must leave
    // instance A's rows alone (a live sibling owns them) and must not arm
    // its pollers with A's watchers.
    const dirA = "/tmp/thatch-state-a";
    const dirB = "/tmp/thatch-state-b";
    const db = new ThatchDB(dbPath);
    db.runtimeStatePut("watchers", "ses_a1", [{ id: "watch_a", source: "pr", sessionID: "ses_a1", repo: "sysread/thatch", pr: 16, events: ["pr_commit"], once: false, expiresAt: Date.now() + 600_000, createdAt: Date.now(), state: { headSha: "aaaa1111" } }], dirA);
    db.close();

    process.env.THATCH_DB_PATH = dbPath;
    const prevConfig = process.env.XDG_CONFIG_HOME;
    const prevDbPath = process.env.THATCH_DB_PATH;
    let disposeA: (() => Promise<void>) | undefined;
    let disposeB: (() => Promise<void>) | undefined;
    try {
      process.env.XDG_CONFIG_HOME = join(dbDir, "config");
      // Two live runtimes: capture each harness (the wrapper's exported
      // recorders rebind to the LAST makeContext, so per-instance
      // assertions go through the captured objects).
      makeContext({ location: { directory: dirA, project: { directory: dirA, canonical: dirA } } });
      const harnessA = currentHarness;
      makeContext({ location: { directory: dirB, project: { directory: dirB, canonical: dirB } } });
      const harnessB = currentHarness;
      disposeA = (await setup(harnessA.context as any)) as () => Promise<void>;
      disposeB = (await setup(harnessB.context as any)) as () => Promise<void>;

      // Instance A rehydrated its watcher (same pid, same directory).
      // Instance B must not see it in its own runtime. Observable: B's
      // tool-level watcher list is empty. Drive through B's watch_list tool.
      const listB = await harnessB.addedTools.find((t) => t.name === "thatch_watch_list")!.execute({}, { sessionID: "ses_b1", agent: "build" });
      const textB = typeof listB === "string" ? listB : JSON.stringify(listB);
      expect(textB).not.toContain("watch_a");
      // A still lists it.
      const listA = await harnessA.addedTools.find((t) => t.name === "thatch_watch_list")!.execute({}, { sessionID: "ses_a1", agent: "build" });
      const textA = typeof listA === "string" ? listA : JSON.stringify(listA);
      expect(textA).toContain("watch_a");

      // A's journal row survived B's setup (a live sibling - not pruned).
      const check = new ThatchDB(dbPath);
      const rows = check.runtimeStateAll();
      expect(rows.some((r) => r.kind === "watchers" && r.sessionID === "ses_a1")).toBe(true);
      check.close();
    } finally {
      await disposeA?.();
      await disposeB?.();
      if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevConfig;
      if (prevDbPath === undefined) delete process.env.THATCH_DB_PATH;
      else process.env.THATCH_DB_PATH = prevDbPath;
    }
  });
});

describe("WatcherRegistry rearm (dormant recovery)", () => {
  const quietGh: any = async (apiArgs: string[]) => {
    const joined = apiArgs.join(" ");
    if (/\/pulls\/\d+$/.test(joined)) return { head: { sha: "aaaa1111" }, state: "open", merged: false, title: "t", body: "" };
    if (/issues\/\d+\/comments/.test(joined)) return [];
    if (/pulls\/\d+\/comments/.test(joined)) return [];
    if (/pulls\/\d+\/reviews/.test(joined)) return [];
    if (/check-runs/.test(joined)) return { check_runs: [] };
    if (/^graphql/.test(joined)) return { data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } };
    throw new Error(`no route: ${joined}`);
  };
  const makeRegistry2 = (journal?: (sessionID: string, watchers: any[]) => void) =>
    new WatcherRegistry({
      deliver: async () => {},
      canDeliver: () => false,
      ghRunner: quietGh,
      journal,
      pollIntervalMs: 60_000,
    });
  const def = (id: string, sessionID: string, overrides: Record<string, unknown> = {}): any => ({
    id,
    source: "pr",
    sessionID,
    repo: "sysread/thatch",
    pr: 16,
    events: ["pr_commit"],
    once: false,
    expiresAt: Date.now() + 600_000,
    createdAt: Date.now(),
    state: { headSha: "aaaa1111" },
    ...overrides,
  });

  test("rearm restores definitions and rewrites the journal under the current pid", async () => {
    const journal: { sessionID: string; watchers: any[] }[] = [];
    const registry = makeRegistry2((sessionID, watchers) => journal.push({ sessionID, watchers }));
    const res = await registry.rearm("ses_w", [def("watch_d1", "ses_w")]);
    expect(res.rearmed).toHaveLength(1);
    expect(res.expired).toBe(0);
    expect(res.failed).toBe(0);
    expect(registry.listForSession("ses_w").map((w) => w.id)).toEqual(["watch_d1"]);
    // The journal rewrite is the point: the dormant row now belongs to this
    // process, so the next reload rehydrates it live.
    expect(journal.at(-1)).toEqual({ sessionID: "ses_w", watchers: res.rearmed });
  });

  test("rearm drops expired definitions and reports the count; an all-expired rearm clears the row", async () => {
    const journal: { sessionID: string; watchers: any[] }[] = [];
    const registry = makeRegistry2((sessionID, watchers) => journal.push({ sessionID, watchers }));
    const res = await registry.rearm("ses_w", [
      def("watch_old", "ses_w", { expiresAt: Date.now() - 1000, createdAt: Date.now() - 5000 }),
      def("watch_fresh", "ses_w"),
    ]);
    expect(res.rearmed.map((w) => w.id)).toEqual(["watch_fresh"]);
    expect(res.expired).toBe(1);

    const gone = makeRegistry2((sessionID, watchers) => journal.push({ sessionID, watchers }));
    const res2 = await gone.rearm("ses_x", [def("watch_old", "ses_x", { expiresAt: Date.now() - 1000 })]);
    expect(res2.rearmed).toHaveLength(0);
    expect(res2.expired).toBe(1);
    // Nothing re-armed -> the journal emits an empty list, deleting the row.
    expect(journal.at(-1)).toEqual({ sessionID: "ses_x", watchers: [] });
  });

  test("rearm revalidates pr targets: an unreachable target drops the definition as failed", async () => {
    const journal: { sessionID: string; watchers: any[] }[] = [];
    const failing = new WatcherRegistry({
      deliver: async () => {},
      canDeliver: () => false,
      ghRunner: async () => {
        throw new Error("target gone");
      },
      journal: (sessionID, watchers) => journal.push({ sessionID, watchers }),
      pollIntervalMs: 60_000,
    });
    const res = await failing.rearm("ses_w", [def("watch_gone", "ses_w")]);
    expect(res.rearmed).toHaveLength(0);
    expect(res.failed).toBe(1);
    // Nothing re-armed -> the journal row is cleared.
    expect(journal.at(-1)?.watchers).toEqual([]);
  });

  test("rearm caps at the per-session limit, newest first", async () => {
    const registry = makeRegistry2();
    registry.hydrate([
      def("live_1", "ses_w", { createdAt: 1 }),
      def("live_2", "ses_w", { createdAt: 2 }),
      def("live_3", "ses_w", { createdAt: 3 }),
      def("live_4", "ses_w", { createdAt: 4 }),
    ]);
    const res = await registry.rearm("ses_w", [
      def("dormant_old", "ses_w", { createdAt: 10 }),
      def("dormant_new", "ses_w", { createdAt: 20 }),
      def("dormant_newest", "ses_w", { createdAt: 30 }),
    ]);
    // Budget: 5 max - 4 live = 1 slot, filled by the newest dormant def.
    expect(res.rearmed.map((w) => w.id)).toEqual(["dormant_newest"]);
    expect(registry.listForSession("ses_w")).toHaveLength(5);
  });

  test("rearm does not clobber a live watcher re-registered after the restart", async () => {
    const registry = makeRegistry2();
    const live = def("watch_x", "ses_w", { state: { headSha: "live-sha" } });
    registry.hydrate([live]);
    await registry.rearm("ses_w", [def("watch_x", "ses_w", { state: { headSha: "stale-sha" } })]);
    const now = registry.listForSession("ses_w").find((w) => w.id === "watch_x");
    expect((now as any).state.headSha).toBe("live-sha");
    expect(registry.listForSession("ses_w")).toHaveLength(1);
  });
});

describe("hostedSessionIds (reload re-hosting)", () => {
  test("rehosted sessions join the hosted set; children and duplicates excluded", () => {
    const hosted = hostedSessionIds({
      statusKeys: ["ses_child", "ses_seen", "ses_seen"],
      resumedSessions: ["ses_resumed"],
      rehostedSessions: ["ses_rehydrated", "ses_seen"],
      exclude: ["ses_child"],
    });
    expect(hosted.sort()).toEqual(["ses_rehydrated", "ses_resumed", "ses_seen"]);
  });

  test("moved-in sessions join the hosted set (location-switch adoption)", () => {
    const hosted = hostedSessionIds({
      statusKeys: [],
      resumedSessions: [],
      rehostedSessions: [],
      movedInSessions: ["ses_newcomer", "ses_child"],
      exclude: ["ses_child"],
    });
    expect(hosted).toEqual(["ses_newcomer"]);
  });
});

describe("unexpiredGraceRehosts (restart grace re-hosting)", () => {
  test("live grace entries join the set; expired ones are pruned", () => {
    const now = 1_000_000;
    const grace = new Map<string, number>([
      ["ses_open_tab", now + 60_000],
      ["ses_closed_tab", now - 1],
    ]);
    const live = unexpiredGraceRehosts(grace, now);
    expect(live).toEqual(["ses_open_tab"]);
    expect(grace.has("ses_closed_tab")).toBe(false); // expired: pruned
    expect(grace.has("ses_open_tab")).toBe(true); // live: kept
  });

  test("an empty or fully-expired grace map contributes nothing", () => {
    const grace = new Map<string, number>([["ses_gone", 0]]);
    expect(unexpiredGraceRehosts(grace, Date.now())).toEqual([]);
    expect(grace.size).toBe(0);
  });
});

describe("dormant watcher recovery through setup()", () => {
  const prDef = (id: string, sessionID: string, overrides: Record<string, unknown> = {}): any => ({
    id,
    source: "pr",
    sessionID,
    repo: "sysread/thatch",
    pr: 16,
    events: ["pr_commit"],
    once: false,
    expiresAt: Date.now() + 600_000,
    createdAt: Date.now(),
    state: { headSha: "aaaa1111" },
    ...overrides,
  });
  const startServer = async () => {
    const prevConfig = process.env.XDG_CONFIG_HOME;
    const prevDbPath = process.env.THATCH_DB_PATH;
    process.env.THATCH_DB_PATH = dbPath;
    process.env.XDG_CONFIG_HOME = join(dbDir, "config");
    const { harness, dispose } = await bootV2();
    return {
      harness,
      finally: async () => {
        await dispose();
        if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = prevConfig;
        if (prevDbPath === undefined) delete process.env.THATCH_DB_PATH;
        else process.env.THATCH_DB_PATH = prevDbPath;
      },
    };
  };
  // Short prompt (< MIN_PROMPT_LEN): the recall nudge's embedding-model path
  // stays untouched, keeping the test hermetic. Returns the turn's INJECTED
  // parts (v2's prompt + context hook pair; v1 read synthetic output.parts).
  const sendMessage = async (harness: V2Harness, sessionID: string): Promise<any[]> => {
    const text = "hi";
    await harness.hooks["prompt"]!({ sessionID, messageID: `msg_${sessionID}`, prompt: { text } });
    const request = { sessionID, system: [], messages: [{ role: "user", content: [{ type: "text", text }] }] };
    await harness.hooks["context"]!(request);
    return (request.messages[0].content as any[]).slice(1);
  };
  const harnessToasts = () => rpcEmitted.filter((e) => e.name === "toast");

  test("a restarted session's dormant watchers re-arm on its first message", async () => {
    // Seeded as a COMMAND watcher: rearm() revalidates pr/branch baselines
    // through the registry's real gh runner (network!), so a setup()-level
    // test must use the command source - it skips revalidation by design
    // and keeps the test hermetic. CI has no gh CLI; a pr-def rearm would
    // fail the fetch and re-arm nothing.
    const db = new ThatchDB(dbPath);
    db.runtimeStatePut(
      "watchers",
      "ses_w",
      [{
        id: "watch_w", source: "command", sessionID: "ses_w",
        command: "mise run ci-green", cwd: WORK_DIR, timeoutMs: 30_000,
        events: ["command_exit"], once: true,
        expiresAt: Date.now() + 600_000, createdAt: Date.now(),
        state: { lastExit: 124 },
      }],
      WORK_DIR,
      -1,
    );
    db.close();

    const { harness, finally: done } = await startServer();
    try {
      const injections = await sendMessage(harness, "ses_w");
      const rearm = injections.find((p: any) => p.text.includes("re-armed"));
      expect(rearm).toBeTruthy();
      expect(rearm.text).toContain("mise run ci-green");

      // The watcher is live in the registry: watch_list shows it.
      const list = await harness.addedTools.find((t) => t.name === "thatch_watch_list")!.execute({}, { sessionID: "ses_w", agent: "build" });
      expect(typeof list === "string" ? list : JSON.stringify(list)).toContain("watch_w");

      // The journal row now belongs to this process, so the next reload
      // rehydrates it live instead of re-dormanting it.
      const check = new ThatchDB(dbPath);
      const row = check.runtimeStateAll().find((r) => r.kind === "watchers" && r.sessionID === "ses_w");
      expect(row?.pid).toBe(process.pid);
      check.close();
    } finally {
      await done();
    }
  });

  test("a live session's dormant scan banners the user about dead sessions' watchers; no peer notice", async () => {
    // A process that already exited: a genuinely dead pid, not a guess.
    const deadPid = Bun.spawnSync(["true"]).pid;
    const db = new ThatchDB(dbPath);
    db.runtimeStatePut("watchers", "ses_d1", [prDef("watch_d1", "ses_d1")], WORK_DIR, deadPid);
    db.close();

    const { harness, finally: done } = await startServer();
    try {
      const p1 = await sendMessage(harness, "ses_live1");
      // Care-based routing: the user gets the source-labeled banner (the
      // notify pipeline's toast), and NO death-notice part lands in any
      // session - an arbitrary peer is never prompted.
      expect(harnessToasts().some((e) => String(e.data?.message).includes("watcher died"))).toBe(true);
      expect(p1.some((p: any) => p.text.includes("no longer running"))).toBe(false);
      // The dormant row survives the banner - its session may still be
      // resumed, and resuming re-arms it.
      const mid = new ThatchDB(dbPath);
      expect(mid.runtimeStateAll().some((r) => r.sessionID === "ses_d1")).toBe(true);
      mid.close();

      // No session ever hears a death notice about another: the next
      // session's scan produces no notice part either.
      const p2 = await sendMessage(harness, "ses_live2");
      expect(p2.some((p: any) => p.text.includes("no longer running"))).toBe(false);
    } finally {
      await done();
    }
  });

  test("a live sibling process's watcher rows are never reported dead", async () => {
    // A sibling TUI window: its own process, same project db, alive for
    // the duration of the test.
    const sibling = Bun.spawn(["sleep", "5"]);
    try {
      const db = new ThatchDB(dbPath);
      db.runtimeStatePut("watchers", "ses_sib", [prDef("watch_s", "ses_sib")], WORK_DIR, sibling.pid);
      db.close();

      const { harness, finally: done } = await startServer();
      try {
        const injections = await sendMessage(harness, "ses_live");
        expect(injections.some((p: any) => p.text.includes("no longer running"))).toBe(false);
        // The pid-liveness gate covers the banner too: a live sibling's
        // watchers must not banner the user as dead.
        expect(harnessToasts().some((e) => String(e.data?.message).includes("watcher died"))).toBe(false);
      } finally {
        await done();
      }
    } finally {
      sibling.kill();
    }
  });

  test("rehydration keeps stamped unexpired death rows and deletes unstamped or expired ones", async () => {
    // The discriminated cleanup at BOTH rehydration sites: a stamped row's
    // consumer (the dead subordinate's coordinator) may simply be busy - a
    // routine reload or restart must not eat its pickup row. An unstamped
    // row has no care party left (pickup matches the coordinator id only),
    // and an expired one is past the age-out.
    const at = new Date().toISOString();
    const db = new ThatchDB(dbPath);
    // Same-pid rows: the v2 plugin-reload site.
    db.runtimeStatePut("watcher_death", "ses_reload_stamped", { name: "n", targets: ["acme/widgets#1"], project: "p", at, coordinatorSessionID: "ses_coord" }, WORK_DIR);
    db.runtimeStatePut("watcher_death", "ses_reload_unstamped", { name: "n", targets: ["acme/widgets#2"], project: "p", at }, WORK_DIR);
    // Foreign-pid rows: the process-restart site.
    db.runtimeStatePut("watcher_death", "ses_reboot_stamped", { name: "n", targets: ["acme/widgets#3"], project: "p", at, coordinatorSessionID: "ses_coord" }, WORK_DIR, -1);
    db.runtimeStatePut("watcher_death", "ses_reboot_unstamped", { name: "n", targets: ["acme/widgets#4"], project: "p", at }, WORK_DIR, -1);
    // Stamped but expired: falls through to the generic delete.
    db.runtimeStatePut(
      "watcher_death",
      "ses_expired",
      { name: "n", targets: ["acme/widgets#5"], project: "p", at: new Date(Date.now() - RUNTIME_STATE_TTL_MS - 60_000).toISOString(), coordinatorSessionID: "ses_coord" },
      WORK_DIR,
      -1,
    );
    db.close();

    const { finally: done } = await startServer();
    try {
      const check = new ThatchDB(dbPath);
      const survivors = check.runtimeStateAll().filter((r) => r.kind === "watcher_death").map((r) => r.sessionID).sort();
      check.close();
      expect(survivors).toEqual(["ses_reboot_stamped", "ses_reload_stamped"]);
    } finally {
      await done();
    }
  });

  test("rehydration keeps stamped unexpired chat_leave_wake rows and deletes unstamped or expired ones", async () => {
    // The close-out wake's row mirrors the death row's discriminated
    // cleanup at BOTH rehydration sites: a busy coordinator must not lose
    // the wake to a routine reload or restart.
    const at = new Date().toISOString();
    const db = new ThatchDB(dbPath);
    db.runtimeStatePut("chat_leave_wake", "ses_wake_reload_stamped", { name: "n", at, reason: "exit", coordinatorSessionID: "ses_coord" }, WORK_DIR);
    db.runtimeStatePut("chat_leave_wake", "ses_wake_reload_unstamped", { name: "n", at, reason: "exit" }, WORK_DIR);
    db.runtimeStatePut("chat_leave_wake", "ses_wake_reboot_stamped", { name: "n", at, reason: "explicit", coordinatorSessionID: "ses_coord" }, WORK_DIR, -1);
    db.runtimeStatePut("chat_leave_wake", "ses_wake_expired", { name: "n", at: new Date(Date.now() - RUNTIME_STATE_TTL_MS - 60_000).toISOString(), reason: "exit", coordinatorSessionID: "ses_coord" }, WORK_DIR, -1);
    db.close();

    const { harness, finally: done } = await startServer();
    try {
      const check = new ThatchDB(dbPath);
      const survivors = check.runtimeStateAll().filter((r) => r.kind === "chat_leave_wake").map((r) => r.sessionID).sort();
      check.close();
      expect(survivors).toEqual(["ses_wake_reboot_stamped", "ses_wake_reload_stamped"]);
      // The rehydrated wake row is about the leaving session, never FOR
      // it: the reload ping must not reach the leaving session (it just
      // exited; a "plugin reloaded - persisted state restored" prompt
      // would be a spurious wake to a corpse).
      const woken = await sendMessage(harness, "ses_wake_reload_stamped");
      expect(woken.some((p: any) => p.text.includes("plugin reloaded"))).toBe(false);
    } finally {
      await done();
    }
  });

  test("a death row surfaces only to its stamped coordinator, whatever directory wrote it", async () => {
    const db = new ThatchDB(dbPath);
    // Written by the dead subordinate's own runtime instance in its
    // WORKTREE directory (the session_tab tool's preferred flow): the
    // coordinator-ID match alone authorizes pickup - no directory or
    // project filter gates it.
    db.runtimeStatePut(
      "watcher_death",
      "ses_dead_sub",
      { name: "grep-goblin-00004", targets: ["sysread/thatch#16"], project: "sysread/thatch", at: new Date().toISOString(), coordinatorSessionID: "ses_coord" },
      "/tmp/thatch-state-a",
      -1,
    );
    db.close();

    const { harness, finally: done } = await startServer();
    try {
      // An unrelated session's prompt leaves the row alone: the misroute
      // this change fixes never happens.
      const pOther = await sendMessage(harness, "ses_bystander");
      expect(pOther.some((p: any) => p.text.includes("no longer running"))).toBe(false);
      const mid = new ThatchDB(dbPath);
      expect(mid.runtimeStateAll().some((r) => r.kind === "watcher_death" && r.sessionID === "ses_dead_sub")).toBe(true);
      mid.close();

      // The coordinator's own next message picks the row up and deletes it.
      const pCoord = await sendMessage(harness, "ses_coord");
      const notice = pCoord.find((p: any) => p.text.includes("no longer running"));
      expect(notice).toBeTruthy();
      expect(notice.text).toContain("sysread/thatch#16");
      expect(notice.text).toContain("grep-goblin-00004");
      const after = new ThatchDB(dbPath);
      expect(after.runtimeStateAll().some((r) => r.kind === "watcher_death" && r.sessionID === "ses_dead_sub")).toBe(false);
      after.close();
    } finally {
      await done();
    }
  });

  test("a chat_leave_wake row surfaces only to its stamped coordinator, whatever directory wrote it", async () => {
    const db = new ThatchDB(dbPath);
    // Written by the leaving subordinate's own runtime instance in its
    // WORKTREE directory: the coordinator-ID match alone authorizes
    // pickup - no directory or project filter gates it.
    db.runtimeStatePut(
      "chat_leave_wake",
      "ses_left_sub",
      { name: "grep-goblin-00004", at: new Date().toISOString(), reason: "explicit", coordinatorSessionID: "ses_coord" },
      "/tmp/thatch-state-a",
      -1,
    );
    db.close();

    const { harness, finally: done } = await startServer();
    try {
      // An unrelated session's prompt leaves the row alone.
      const pOther = await sendMessage(harness, "ses_bystander");
      expect(pOther.some((p: any) => p.text.includes("close out its tab and worktree"))).toBe(false);
      const mid = new ThatchDB(dbPath);
      expect(mid.runtimeStateAll().some((r) => r.kind === "chat_leave_wake" && r.sessionID === "ses_left_sub")).toBe(true);
      mid.close();

      // The coordinator's own next message picks the wake up and deletes
      // it - exactly once.
      const pCoord = await sendMessage(harness, "ses_coord");
      const notice = pCoord.find((p: any) => p.text.includes("close out its tab and worktree"));
      expect(notice).toBeTruthy();
      expect(notice.text).toContain("grep-goblin-00004");
      expect(notice.text).toContain("ses_left_sub");
      const after = new ThatchDB(dbPath);
      expect(after.runtimeStateAll().some((r) => r.kind === "chat_leave_wake" && r.sessionID === "ses_left_sub")).toBe(false);
      after.close();
    } finally {
      await done();
    }
  });

  test("dormant rows age out at setup past the watcher TTL plus grace", async () => {
    const db = new ThatchDB(dbPath);
    db.runtimeStatePut(
      "watchers",
      "ses_old",
      [prDef("watch_o", "ses_old", { expiresAt: Date.now() - 25 * 60 * 60 * 1000, createdAt: Date.now() - 26 * 60 * 60 * 1000 })],
      WORK_DIR,
      -1,
    );
    db.close();

    const { finally: done } = await startServer();
    try {
      const check = new ThatchDB(dbPath);
      expect(check.runtimeStateAll().some((r) => r.sessionID === "ses_old")).toBe(false);
      check.close();
    } finally {
      await done();
    }
  });

  test("a restart prunes only its own directory's rows - other locations' rows survive", async () => {
    // Two TUI windows on different projects share one thatch db: this
    // instance's restart prune must not sweep the other location's rows -
    // they belong to a live sibling instance's lifecycle, and deleting them
    // destroyed its crash-recovery state. The foreign directory must exist
    // on disk: the extraction journal sweep reclaims rows whose directory
    // is gone, and this test pins the sibling rule for live ones.
    const db = new ThatchDB(dbPath);
    db.runtimeStatePut("buffer", "ses_otherdir", [ix("ses_otherdir")], "/tmp/thatch-state-b", -1);
    db.runtimeStatePut("buffer", "ses_own", [ix("ses_own")], WORK_DIR, -1);
    db.close();

    const { finally: done } = await startServer();
    try {
      const check = new ThatchDB(dbPath);
      const sessions = check.runtimeStateAll().map((r) => r.sessionID);
      expect(sessions).toContain("ses_otherdir"); // foreign directory - untouched
      expect(sessions).not.toContain("ses_own"); // own directory, not the startup resume - pruned
      check.close();
    } finally {
      await done();
    }
  });

  test("a restored child that went idle during the reload window is finalized", async () => {
    // Same-pid reload with a child row: the plugin restores `extracting`
    // for the parent - if the child's idle event was lost to the reload
    // window, nothing would ever clear it and BOTH extraction paths stay
    // suppressed for the session's life. The reconciler must finalize the
    // child (delete its session, drop the bookkeeping) when it is no longer
    // running. The production reload window is 10s; the runtime reads it
    // from the environment at call time, so shorten it here - the suite
    // must stay fast, and the wait itself is not what is under test.
    const db = new ThatchDB(dbPath);
    db.runtimeStatePut(
      "child",
      "ses_child_r",
      { parentID: "ses_parent_r", snapshot: [ix("ses_parent_r")], metrics: { new: 1, updated: 0, deleted: 0 } },
      WORK_DIR,
    );
    db.close();

    const prevWindow = process.env.THATCH_CHILD_RECONCILE_MS;
    process.env.THATCH_CHILD_RECONCILE_MS = "50";
    const { finally: done } = await startServer();
    try {
      // Finalization journals the child row gone (the maps are cleared, and
      // journalChild journals a delete for a parentless child), then deletes
      // the session through the host's remove endpoint. Poll for it - the
      // reconciler waits out the (shortened) reload window first.
      // ONE connection held across the polls: reopen-per-poll churn makes
      // every close checkpoint the WAL under the running server's feet.
      const pollDb = new ThatchDB(dbPath);
      await waitForWiring(() => {
        const rows = pollDb.runtimeStateAll().filter((r) => r.sessionID === "ses_child_r");
        return rows.length === 0;
      }, "restart finalize never journaled the child row gone");
      pollDb.close();
      const check = new ThatchDB(dbPath);
      expect(check.runtimeStateAll().some((r) => r.sessionID === "ses_child_r")).toBe(false);
      check.close();
      await waitForWiring(
        () => sessionRemoveCalls.some((c: any) => c?.sessionID === "ses_child_r"),
        "restart finalize never deleted the child session through the host",
      );
    } finally {
      await done();
      if (prevWindow === undefined) delete process.env.THATCH_CHILD_RECONCILE_MS;
      else process.env.THATCH_CHILD_RECONCILE_MS = prevWindow;
    }
  }, 90_000);

  test("a task-kind child row restores without the extraction sets", async () => {
    // A task-dispatched sub-agent journaled with kind "task" must come back
    // from a reload OUTSIDE the extraction machinery: no `extracting` for
    // the parent (its pending entries must still nudge) and no
    // `extractionChildren` (the child's idle must take the task path, not
    // the extraction branch whose consumeSnapshot drops buffered entries
    // without extraction and deletes a session the task tool needs).
    const db = new ThatchDB(dbPath);
    db.runtimeStatePut("child", "ses_task_child", {
      kind: "task", parentID: "ses_parent_t",
      snapshot: [ix("ses_parent_t")], metrics: { new: 0, updated: 0, deleted: 0 },
    }, WORK_DIR);
    db.runtimeStatePut("buffer", "ses_parent_t", [ix("ses_parent_t")], WORK_DIR);
    db.close();

    const { harness, finally: done } = await startServer();
    try {
      const injections = await sendMessage(harness, "ses_parent_t");
      // There is no model-facing extraction nudge on opencode any more -
      // chat.message stays clean even with pending entries.
      expect(injections.some((p: any) => p.text?.includes("fact-extractor"))).toBe(false);
      // The buffered entries survive the reload and are still served for
      // extraction by the plugin.
      const payloadTool = harness.addedTools.find((t) => t.name === "thatch_get_extraction_payload")!;
      const served = await payloadTool.execute(
        { session_id: "ses_parent_t" },
        { sessionID: "ses_ext_t", agent: "general" },
      );
      const servedText = typeof served === "string" ? served : (served as { content: string }).content;
      const servedParsed = JSON.parse(servedText);
      expect(servedParsed.interactions.length).toBeGreaterThan(0);
      expect(servedParsed.interactions[0].title).toContain("echo hi");
      expect(servedParsed.globalStore).toBe("global");
      // The task child's row survives - its idle event, not the reconciler,
      // owns its cleanup.
      const check = new ThatchDB(dbPath);
      expect(check.runtimeStateAll().some((r) => r.kind === "child" && r.sessionID === "ses_task_child")).toBe(true);
      check.close();
    } finally {
      await done();
    }
  }, 30_000);

  test("legacy child rows without a kind restore as extraction children", async () => {
    // Pre-marker rows were only meant to hold extraction children, so the
    // default keeps their old restore behavior: `extracting` comes back for
    // the parent and tier 1 stays suppressed while the child runs.
    const db = new ThatchDB(dbPath);
    db.runtimeStatePut("child", "ses_legacy_child", {
      parentID: "ses_parent_l",
      snapshot: [ix("ses_parent_l")], metrics: { new: 0, updated: 0, deleted: 0 },
    }, WORK_DIR);
    db.runtimeStatePut("buffer", "ses_parent_l", [ix("ses_parent_l")], WORK_DIR);
    db.close();

    const { harness, finally: done } = await startServer();
    try {
      const injections = await sendMessage(harness, "ses_parent_l");
      expect(injections.some((p: any) => p.text?.includes("fact-extractor"))).toBe(false);
    } finally {
      await done();
    }
  }, 30_000);

  test("journalChild records the child kind from the live sets", async () => {
    const { finally: done } = await startServer();
    try {
      // A task-dispatched sub-agent: session.created with a parentID, no
      // extraction machinery - journaled as kind "task".
      await queueEvent({
        type: "session.created",
        location: { directory: WORK_DIR },
        data: { sessionID: "ses_j_task", info: { id: "ses_j_task", parentID: "ses_j_parent" } },
      });
      // An extraction child: buffered parent work + idle triggers the
      // direct-extraction child (the harness's session.create returns
      // "v2-test-child").
      await toolAfterHook!({
        tool: "bash",
        sessionID: "ses_j_parent",
        input: { command: "echo hi" },
        status: "completed",
        result: { content: "hi" },
      });
      await queueEvent({
        type: "session.execution.succeeded",
        location: { directory: WORK_DIR },
        data: { sessionID: "ses_j_parent" },
      });
      await waitForWiring(() => new ThatchDB(dbPath).runtimeStateAll().some((r) => r.kind === "child" && r.sessionID === "v2-test-child"), "the extraction child was never journaled");

      const check = new ThatchDB(dbPath);
      const rows = check.runtimeStateAll().filter((r) => r.kind === "child");
      check.close();
      const taskRow = rows.find((r) => r.sessionID === "ses_j_task");
      const extractionRow = rows.find((r) => r.sessionID === "v2-test-child");
      expect(taskRow?.value ? (taskRow.value as any).kind : undefined).toBe("task");
      expect(extractionRow?.value ? (extractionRow.value as any).kind : undefined).toBe("extraction");
    } finally {
      await done();
    }
  }, 30_000);
});

describe("watcher continuity across reloads, restarts, and re-homes", () => {
  // The 2026-11-13 watcher-vanishing report (mervyn-of-the-pumpkin-patch
  // + coordinator corroboration): a live-TTL watch died silently across a
  // day of plugin reloads that followed a service upgrade, and a
  // re-homed worktree session's CI cycle went wholly unwatched. The
  // watcher journal row is (kind, session) keyed with a pid + directory
  // stamp; every survival path below pins one leg of the matrix a watch
  // with live TTL must survive: same-pid reload, restart + resume, and a
  // location move - plus the reclaims that must still happen.
  const OLD_DIR = "/tmp/thatch-state-a";
  const FAR_DIR = "/tmp/thatch-state-b";
  const cmdDef = (id: string, sessionID: string, overrides: Record<string, unknown> = {}): any => ({
    id,
    source: "command",
    sessionID,
    command: "mise run ci-green",
    cwd: WORK_DIR,
    timeoutMs: 30_000,
    events: ["command_exit"],
    once: true,
    expiresAt: Date.now() + 600_000,
    createdAt: Date.now(),
    state: { lastExit: 124 },
    ...overrides,
  });
  const startServer = async () => {
    const prevConfig = process.env.XDG_CONFIG_HOME;
    const prevDbPath = process.env.THATCH_DB_PATH;
    process.env.THATCH_DB_PATH = dbPath;
    process.env.XDG_CONFIG_HOME = join(dbDir, "config");
    const booted = await bootV2();
    return {
      harness: booted.harness,
      finally: async () => {
        await booted.dispose();
        if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = prevConfig;
        if (prevDbPath === undefined) delete process.env.THATCH_DB_PATH;
        else process.env.THATCH_DB_PATH = prevDbPath;
      },
    };
  };
  const sendMessage = async (harness: V2Harness, sessionID: string): Promise<any[]> => {
    const text = "hi";
    await harness.hooks["prompt"]!({ sessionID, messageID: `msg_${sessionID}`, prompt: { text } });
    const request = { sessionID, system: [], messages: [{ role: "user", content: [{ type: "text", text }] }] };
    await harness.hooks["context"]!(request);
    return (request.messages[0].content as any[]).slice(1);
  };
  const watchList = async (harness: V2Harness, sessionID: string): Promise<string> => {
    const tool = harness.addedTools.find((t) => t.name === "thatch_watch_list")!;
    const out = await tool.execute({}, { sessionID, agent: "build" });
    return typeof out === "string" ? out : JSON.stringify(out);
  };
  const watchersRow = (): { directory: string; pid: number; value: any } | undefined => {
    const check = new ThatchDB(dbPath);
    try {
      return check.runtimeStateAll().find((r) => r.kind === "watchers" && r.sessionID === "ses_c");
    } finally {
      check.close();
    }
  };

  test("a same-pid reload rehydrates the session's watchers live", async () => {
    // Arm in a first activation (the row is written by THIS process), then
    // dispose and re-init: the reload partition must hand the definitions
    // to the new registry before any watch tool runs.
    const seed = new ThatchDB(dbPath);
    seed.runtimeStatePut("watchers", "ses_c", [cmdDef("watch_c", "ses_c")], WORK_DIR);
    seed.close();

    const prevConfig = process.env.XDG_CONFIG_HOME;
    const prevDbPath = process.env.THATCH_DB_PATH;
    let first: (() => Promise<void>) | undefined;
    let second: (() => Promise<void>) | undefined;
    try {
      process.env.THATCH_DB_PATH = dbPath;
      process.env.XDG_CONFIG_HOME = join(dbDir, "config");
      ({ dispose: first } = await bootV2());
      await first!();
      first = undefined;
      const { harness, dispose } = await bootV2();
      second = dispose;

      expect(await watchList(harness, "ses_c")).toContain("watch_c");
      // The reloaded instance owns the row unchanged: same pid, same stamp.
      expect(watchersRow()?.pid).toBe(process.pid);
      expect(watchersRow()?.directory).toBe(WORK_DIR);
    } finally {
      await first?.();
      await second?.();
      if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevConfig;
      if (prevDbPath === undefined) delete process.env.THATCH_DB_PATH;
      else process.env.THATCH_DB_PATH = prevDbPath;
    }
  });

  test("a re-homed session's same-pid row adopts at its first message, silently", async () => {
    // The row was written by THIS process under the OLD location's stamp
    // (the session armed before opencode re-homed it). The boot partition
    // skips it as a presumed-live sibling, so before the session speaks
    // nothing polls it; its first message must adopt it - hydrate
    // verbatim (the baselines are this process's own), re-stamp the row,
    // and stay SILENT (the watch continues; a notice would be noise).
    const seed = new ThatchDB(dbPath);
    seed.runtimeStatePut("watchers", "ses_c", [cmdDef("watch_c", "ses_c")], OLD_DIR);
    seed.close();

    const { harness, finally: done } = await startServer();
    try {
      // Pre-message: the row survives the boot untouched (same pid,
      // foreign directory - skipped, not pruned, not adopted).
      expect(watchersRow()?.directory).toBe(OLD_DIR);

      const injections = await sendMessage(harness, "ses_c");
      expect(injections.some((p: any) => p.text?.includes("re-armed"))).toBe(false);
      expect(await watchList(harness, "ses_c")).toContain("watch_c");
      expect(watchersRow()?.directory).toBe(WORK_DIR);
      expect(watchersRow()?.pid).toBe(process.pid);
    } finally {
      await done();
    }
  });

  test("a restart's foreign-pid row for a re-homed session re-arms from any directory", async () => {
    // The pre-upgrade process wrote the row; the session then re-homed.
    // The dormant scan is directory-blind for the session's own rows:
    // first message re-arms (with revalidation) wherever the row points.
    const seed = new ThatchDB(dbPath);
    seed.runtimeStatePut("watchers", "ses_c", [cmdDef("watch_c", "ses_c")], OLD_DIR, -1);
    seed.close();

    const { harness, finally: done } = await startServer();
    try {
      const injections = await sendMessage(harness, "ses_c");
      const rearm = injections.find((p: any) => p.text?.includes("re-armed"));
      expect(rearm).toBeTruthy();
      expect(await watchList(harness, "ses_c")).toContain("watch_c");
      expect(watchersRow()?.directory).toBe(WORK_DIR);
      expect(watchersRow()?.pid).toBe(process.pid);
    } finally {
      await done();
    }
  });

  test("session.moved adopts the mover's watchers at the destination and releases them at the origin", async () => {
    const seed = new ThatchDB(dbPath);
    seed.runtimeStatePut("watchers", "ses_c", [cmdDef("watch_c", "ses_c")], OLD_DIR);
    // Undelivered events queued at the origin (its in-memory queue died
    // with the move; the row is what survives): the destination must pick
    // the queue up with the definitions, or the events wait in the row
    // until this instance's next reload.
    seed.runtimeStatePut(
      "watcher_pending",
      "ses_c",
      [{ event: { type: "command_exit", target: "mise run ci-green", summary: "command exited 0 (took 1.0s)", url: "" }, queuedAt: Date.now() - 5_000 }],
      OLD_DIR,
    );
    seed.close();

    const { harness, finally: done } = await startServer();
    try {
      // Moved IN: the destination instance adopts before any message or
      // tool call, so polling resumes from here immediately.
      await queueEvent({
        type: "session.moved",
        location: { directory: OLD_DIR },
        data: { sessionID: "ses_c", location: { directory: WORK_DIR } },
      });
      await waitForWiring(() => watchersRow()?.directory === WORK_DIR, "session.moved never re-stamped the watchers row");
      expect(await watchList(harness, "ses_c")).toContain("watch_c");
      // The queued event rode along and is visible as pending delivery.
      expect(await watchList(harness, "ses_c")).toContain("waiting for idle to deliver");

      // Moved AWAY: the origin registry drops the in-memory watcher but
      // the row survives for the next destination - the move must never
      // delete a live watch, and the row's stamp keeps the last adopter.
      await queueEvent({
        type: "session.moved",
        location: { directory: WORK_DIR },
        data: { sessionID: "ses_c", location: { directory: FAR_DIR } },
      });
      await new Promise((r) => setTimeout(r, 200));
      const row = watchersRow();
      expect(row).toBeTruthy();
      expect(row?.value).toHaveLength(1);
    } finally {
      await done();
    }
  });

  test("the reload notice names the kinds actually restored", async () => {
    // The old static text claimed "(extraction buffers, watchers,
    // wrap-ups)" even when zero watchers rehydrated - the 2026-11-13
    // triage evidence was exactly this banner. The notice must carry the
    // real counts.
    const seed = new ThatchDB(dbPath);
    seed.runtimeStatePut("buffer", "ses_c", [ix("ses_c")], WORK_DIR);
    seed.close();

    const prevConfig = process.env.XDG_CONFIG_HOME;
    const prevDbPath = process.env.THATCH_DB_PATH;
    let first: (() => Promise<void>) | undefined;
    let second: (() => Promise<void>) | undefined;
    try {
      process.env.THATCH_DB_PATH = dbPath;
      process.env.XDG_CONFIG_HOME = join(dbDir, "config");
      ({ dispose: first } = await bootV2());
      await first!();
      first = undefined;
      const { dispose } = await bootV2();
      second = dispose;

      await waitForWiring(
        () => sessionSyntheticCalls.some((c: any) => c?.sessionID === "ses_c" && String(c?.text).includes("persisted state restored")),
        "the re-attach notice never fired",
      );
      const notice = sessionSyntheticCalls.find((c: any) => c?.sessionID === "ses_c" && String(c?.text).includes("persisted state restored"));
      expect(String(notice?.text)).toContain("buffer=");
      expect(String(notice?.text)).not.toContain("watchers");
    } finally {
      await first?.();
      await second?.();
      if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevConfig;
      if (prevDbPath === undefined) delete process.env.THATCH_DB_PATH;
      else process.env.THATCH_DB_PATH = prevDbPath;
    }
  });
});

describe("watcher-row sweep (session-liveness reclaim)", () => {
  // Watcher rows ride the STRAND sweep, not the extraction journal sweep:
  // the reclaim judgment needs opencode.db's session enumeration (the
  // sweep's own liveness test), because a dead-directory stamp alone does
  // not doom a row - a re-homed session's live watch keeps a dead
  // directory's stamp until adoption re-stamps it.
  const OLD_DIR = "/tmp/thatch-state-a";
  const cmdDef = (id: string, sessionID: string, overrides: Record<string, unknown> = {}): any => ({
    id,
    source: "command",
    sessionID,
    command: "mise run ci-green",
    cwd: WORK_DIR,
    timeoutMs: 30_000,
    events: ["command_exit"],
    once: true,
    expiresAt: Date.now() + 600_000,
    createdAt: Date.now(),
    state: { lastExit: 124 },
    ...overrides,
  });
  const makeOpencodeDb = (rows: { id: string; directory: string }[]): string => {
    const path = join(dbDir, "opencode.db");
    const raw = new Database(path);
    raw.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, directory TEXT, parent_id TEXT, project_id TEXT)");
    // The project table must exist even when empty: the enumeration's
    // canonical-checkout read throws on a missing table and the whole
    // pass would degrade to "nothing known".
    raw.exec("CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT)");
    for (const r of rows) raw.run("INSERT INTO session_v2 (id, directory) VALUES (?, ?)", [r.id, r.directory]);
    raw.close();
    return path;
  };
  const rowsFor = (sessionID: string): { kind: string; directory: string; pid: number }[] => {
    const check = new ThatchDB(dbPath);
    try {
      return check
        .runtimeStateAll()
        .filter((r) => r.sessionID === sessionID)
        .map((r) => ({ kind: r.kind, directory: r.directory, pid: r.pid }));
    } finally {
      check.close();
    }
  };

  test("gone sessions' rows are reclaimed; re-homed sessions' rows re-stamp; live ones stay", async () => {
    // The boot sweep is off in beforeEach; this pass needs it ON with a
    // fixture opencode.db (never the developer's real one).
    const prevSweep = process.env.THATCH_STRAND_SWEEP;
    const prevOcDb = process.env.OPENCODE_DB;
    delete process.env.THATCH_STRAND_SWEEP;
    process.env.OPENCODE_DB = makeOpencodeDb([
      // ses_gone is deliberately ABSENT: its session row is gone from the
      // host db (deleted with its worktree), only thatch.db still holds
      // its watcher rows.
      { id: "ses_moved", directory: WORK_DIR },
      { id: "ses_here", directory: WORK_DIR },
      { id: "ses_zombie", directory: WORK_DIR },
    ]);
    const seed = new ThatchDB(dbPath);
    // Deleted with its worktree: not in opencode.db at all. Both its
    // watchers and its pending-events row must go.
    seed.runtimeStatePut("watchers", "ses_gone", [cmdDef("watch_g", "ses_gone")], WORK_DIR, -1);
    seed.runtimeStatePut("watcher_pending", "ses_gone", [{ event: { type: "command_exit", target: "t", summary: "s", url: "" }, queuedAt: Date.now() }], WORK_DIR, -1);
    // Alive, re-homed: the row keeps the OLD stamp until something
    // adopts it; the sweep re-stamps it to the session's current
    // directory so the next boot of that directory hydrates it.
    seed.runtimeStatePut("watchers", "ses_moved", [cmdDef("watch_m", "ses_moved")], OLD_DIR, -1);
    // Alive, matching stamp: untouched.
    seed.runtimeStatePut("watchers", "ses_here", [cmdDef("watch_h", "ses_here")], WORK_DIR, -1);
    // An alive session whose every def is past TTL plus the dormant
    // grace - the immortal-orphan class (no boot partition or dormant
    // scan ever looks at a same-pid foreign-directory row, and the
    // session outlived its watch anyway).
    seed.runtimeStatePut(
      "watchers",
      "ses_zombie",
      [cmdDef("watch_z", "ses_zombie", { expiresAt: Date.now() - 25 * 60 * 60 * 1000 })],
      OLD_DIR,
    );
    seed.close();

    const prevConfig = process.env.XDG_CONFIG_HOME;
    const prevDbPath = process.env.THATCH_DB_PATH;
    process.env.THATCH_DB_PATH = dbPath;
    process.env.XDG_CONFIG_HOME = join(dbDir, "config");
    const { dispose } = await bootV2();
    try {
      await waitForWiring(() => rowsFor("ses_gone").length === 0, "the sweep never reclaimed the gone session's rows");
      await waitForWiring(() => rowsFor("ses_zombie").length === 0, "the sweep never aged out the stale-def orphan row");
      // ses_moved's live-TTL row re-stamped to the session's current
      // directory (the pid stays the writer's - dormant semantics ride
      // the pid, not the stamp).
      await waitForWiring(
        () => rowsFor("ses_moved").some((r) => r.kind === "watchers" && r.directory === WORK_DIR),
        "the sweep never re-stamped the re-homed session's row",
      );
      expect(rowsFor("ses_moved")).toEqual([{ kind: "watchers", directory: WORK_DIR, pid: -1 }]);
      expect(rowsFor("ses_here")).toEqual([{ kind: "watchers", directory: WORK_DIR, pid: -1 }]);
    } finally {
      await dispose();
      if (prevSweep === undefined) delete process.env.THATCH_STRAND_SWEEP;
      else process.env.THATCH_STRAND_SWEEP = prevSweep;
      if (prevOcDb === undefined) delete process.env.OPENCODE_DB;
      else process.env.OPENCODE_DB = prevOcDb;
      if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevConfig;
      if (prevDbPath === undefined) delete process.env.THATCH_DB_PATH;
      else process.env.THATCH_DB_PATH = prevDbPath;
    }
  }, 90_000);
});

describe("extraction journal sweep", () => {
  // Minimal boot harness: env isolation is NOT optional - without
  // THATCH_DB_PATH/XDG_CONFIG_HOME the runtime boots against the
  // developer's real ~/.config/thatch/thatch.db and the boot sweep acts on
  // it. (bootV2 rebinds the wrapper's shared recorders; the sweep tests
  // read rows through ThatchDB directly.)
  const bootServer = async () => {
    const prevDbPath = process.env.THATCH_DB_PATH;
    const prevConfig = process.env.XDG_CONFIG_HOME;
    process.env.THATCH_DB_PATH = dbPath;
    process.env.XDG_CONFIG_HOME = join(dbDir, "config");
    const { dispose } = await bootV2();
    return {
      finally: async () => {
        await dispose();
        if (prevDbPath === undefined) delete process.env.THATCH_DB_PATH;
        else process.env.THATCH_DB_PATH = prevDbPath;
        if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = prevConfig;
      },
    };
  };

  // The sweep's decision core is planJournalPrune (unit-tested in
  // extraction.test.ts); here it is wired to the real db API: rows seeded
  // through ThatchDB, one backdated past the TTL through raw SQL, deletes
  // applied the way runtime.ts applies them (the swept kinds are the
  // runtime call site's set: extraction kinds, watcher_death, wrapup).
  test("prunes dead-directory and past-TTL rows including wrapup, leaves watcher_death pickup rows", () => {
    const live = "/tmp/thatch-state-a"; // created eagerly at file top
    const dead = join(dbDir, "swept-away-dir"); // never created
    const db = new ThatchDB(dbPath);
    db.runtimeStatePut("buffer", "ses_dead", [ix("ses_dead")], dead);
    db.runtimeStatePut("buffer", "ses_live", [ix("ses_live")], live);
    db.runtimeStatePut("buffer", "ses_stale", [ix("ses_stale")], live);
    db.runtimeStatePut("accepted", "ses_dead", [ix("ses_dead")], dead);
    // A wrap-up arm in a dead directory: the location-switch orphan (the
    // session re-homed when its worktree was merged and deleted; no
    // instance will ever boot in the dead directory to prune the row) -
    // the sweep is its only reclaim. A LIVE-directory arm survives.
    db.runtimeStatePut("wrapup", "ses_wrap_dead", { kind: "compact" }, dead);
    db.runtimeStatePut("wrapup", "ses_wrap_live", { kind: "exit" }, live);
    // A stamped watcher death row is exempt from the path check: its
    // coordinator picks it up from the MAIN checkout, so a dead worktree
    // must not eat it (age is its only doom criterion).
    db.runtimeStatePut("watcher_death", "ses_death_pickup", { coordinatorSessionID: "ses_coord", at: new Date().toISOString() }, dead);
    // Backdate one live-directory row past the TTL (8 days).
    const raw = new Database(dbPath);
    raw.run(`UPDATE runtime_state SET created_at = ? WHERE kind = 'buffer' AND session_id = 'ses_stale'`, [
      new Date(Date.now() - RUNTIME_STATE_TTL_MS - 86_400_000).toISOString(),
    ]);
    raw.close();

    const doomed = planJournalPrune(db.runtimeStateJournalRows([...EXTRACTION_JOURNAL_KINDS, "watcher_death", "wrapup"]), {
      nowMs: Date.now(),
      ttlMs: RUNTIME_STATE_TTL_MS,
      pathExists: (p) => p === live,
    });
    for (const r of doomed) db.runtimeStateDelete(r.kind, r.sessionID);

    const survivors = db.runtimeStateAll().map((r) => `${r.kind}:${r.sessionID}`);
    expect(survivors.sort()).toEqual(["buffer:ses_live", "watcher_death:ses_death_pickup", "wrapup:ses_wrap_live"]);
    db.close();
  });

  test("session.deleted drops the session's buffer journal row", async () => {
    const { finally: done } = await bootServer();
    try {
      await toolAfterHook!({
        tool: "bash",
        sessionID: "ses_delrow",
        input: { command: "ls" },
        status: "completed",
        result: { content: "file.txt" },
      });
      // The row exists while the session lives...
      const before = new ThatchDB(dbPath);
      expect(before.runtimeStateAll().some((r) => r.kind === "buffer" && r.sessionID === "ses_delrow")).toBe(true);
      before.close();

      await queueEvent({
        type: "session.deleted",
        location: { directory: WORK_DIR },
        data: { sessionID: "ses_delrow" },
      });
      await waitForWiring(
        () => !new ThatchDB(dbPath).runtimeStateAll().some((r) => r.kind === "buffer" && r.sessionID === "ses_delrow"),
        "session.deleted never dropped the buffer journal row",
      );

      // ...and the journal row dies with the session - no future prompt can
      // nudge it, so the row would otherwise strand until a restart.
      const after = new ThatchDB(dbPath);
      expect(after.runtimeStateAll().some((r) => r.kind === "buffer" && r.sessionID === "ses_delrow")).toBe(false);
      after.close();
    } finally {
      await done();
    }
  });

  test("THATCH_RUNTIME_STATE_TTL_MS shortens the sweep's age bound end-to-end", async () => {
    const db = new ThatchDB(dbPath);
    db.runtimeStatePut("buffer", "ses_hour_old", [ix("ses_hour_old")], WORK_DIR);
    db.runtimeStatePut("buffer", "ses_fresh", [ix("ses_fresh")], WORK_DIR);
    db.close();
    const raw = new Database(dbPath);
    raw.run(`UPDATE runtime_state SET created_at = ? WHERE session_id = 'ses_hour_old'`, [
      new Date(Date.now() - 3_600_000).toISOString(),
    ]);
    raw.close();

    // A 1-minute TTL dooms the hour-old row but not the fresh one; the env
    // knob is read at sweep time, so no rebuild is needed.
    process.env.THATCH_RUNTIME_STATE_TTL_MS = "60000";
    const { finally: done } = await bootServer();
    try {
      // ONE connection held across the polls (reopen-per-poll churn makes
      // every close checkpoint the WAL under the running server's feet).
      const pollDb = new ThatchDB(dbPath);
      const check = () => pollDb.runtimeStateAll().filter((r) => r.kind === "buffer").map((r) => r.sessionID);
      await waitForWiring(() => !check().includes("ses_hour_old"), "boot journal sweep never honored the TTL env override");
      expect(check()).toEqual(["ses_fresh"]);
      pollDb.close();
    } finally {
      delete process.env.THATCH_RUNTIME_STATE_TTL_MS;
      await done();
    }
  }, { timeout: 90_000 });

  test("the interval sweep reclaims rows that go stale while the process lives", async () => {
    // Boot wiring for the recurring path: a short THATCH_STRAND_SWEEP_MS
    // makes the shared timer fire the journal sweep every 50ms. The row is
    // doomed by the TTL env knob, not the timer speed.
    process.env.THATCH_STRAND_SWEEP_MS = "50";
    process.env.THATCH_RUNTIME_STATE_TTL_MS = "60000";
    const db = new ThatchDB(dbPath);
    db.runtimeStatePut("buffer", "ses_ages", [ix("ses_ages")], WORK_DIR);
    db.close();
    const raw = new Database(dbPath);
    raw.run(`UPDATE runtime_state SET created_at = ? WHERE session_id = 'ses_ages'`, [
      new Date(Date.now() - 3_600_000).toISOString(),
    ]);
    raw.close();

    const { finally: done } = await bootServer();
    try {
      // ONE connection held across the polls (reopen-per-poll churn makes
      // every close checkpoint the WAL under the running server's feet).
      const pollDb = new ThatchDB(dbPath);
      const check = () => pollDb.runtimeStateAll().filter((r) => r.kind === "buffer").map((r) => r.sessionID);
      await waitForWiring(() => !check().includes("ses_ages"), "interval journal sweep never ran");
      pollDb.close();
    } finally {
      delete process.env.THATCH_STRAND_SWEEP_MS;
      delete process.env.THATCH_RUNTIME_STATE_TTL_MS;
      await done();
    }
  }, { timeout: 90_000 });
});

describe("hosted directory re-verification", () => {
  // The init re-verification (issue #25 fast path): setup() re-verifies the
  // rehydrated hosted set against session_v2.directory in opencode.db and
  // releases sessions that moved away, even when their session.moved event
  // was missed (a move across a plugin reload). The observable is the
  // hosted journal row: releaseSessionHosting prunes the released id from
  // it, so a later reload cannot resurrect the stale hosting.
  //
  // OPENCODE_DB isolation is NOT optional: without it the check would read
  // the developer's real (potentially multi-GB) opencode.db at boot.
  const OTHER_DIR = "/tmp/thatch-reverify-elsewhere";
  const makeOpencodeDb = (rows: { id: string; directory: string }[]): string => {
    const path = join(dbDir, "opencode.db");
    const raw = new Database(path);
    raw.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT)");
    for (const r of rows) raw.run("INSERT INTO session_v2 (id, directory) VALUES (?, ?)", [r.id, r.directory]);
    raw.close();
    return path;
  };

  const bootServer = async () => {
    const prevDbPath = process.env.THATCH_DB_PATH;
    const prevConfig = process.env.XDG_CONFIG_HOME;
    const prevOcDb = process.env.OPENCODE_DB;
    process.env.THATCH_DB_PATH = dbPath;
    process.env.XDG_CONFIG_HOME = join(dbDir, "config");
    const { dispose } = await bootV2();
    return {
      finally: async () => {
        await dispose();
        if (prevDbPath === undefined) delete process.env.THATCH_DB_PATH;
        else process.env.THATCH_DB_PATH = prevDbPath;
        if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = prevConfig;
        if (prevOcDb === undefined) delete process.env.OPENCODE_DB;
        else process.env.OPENCODE_DB = prevOcDb;
      },
    };
  };

  const hostedRowIds = (): string[] => {
    const check = new ThatchDB(dbPath);
    try {
      const row = check.runtimeStateAll().find((r) => r.kind === "hosted" && r.sessionID === WORK_DIR);
      return row && Array.isArray(row.value) ? (row.value as string[]) : [];
    } finally {
      check.close();
    }
  };

  test("a rehydrated hosted session whose directory moved away is released at init", async () => {
    process.env.OPENCODE_DB = makeOpencodeDb([
      { id: "ses_moved", directory: OTHER_DIR },
      { id: "ses_stayed", directory: WORK_DIR },
    ]);
    const seed = new ThatchDB(dbPath);
    // Same pid + same directory: the reload-rehydration partition. Default
    // pid stamp is process.pid, so this row rehydrates into rehostedSessions.
    seed.runtimeStatePut("hosted", WORK_DIR, ["ses_moved", "ses_stayed"], WORK_DIR);
    seed.close();

    const { finally: done } = await bootServer();
    try {
      // The moved session is out of the hosted journal (and so out of the
      // rehydrated set); the stayed session keeps its hosting.
      expect(hostedRowIds()).toEqual(["ses_stayed"]);
    } finally {
      await done();
    }
  });

  test("an unreadable opencode db fails open - nothing is released", async () => {
    // A missing OPENCODE_DB file resolves to null: the check skips rather
    // than releasing everything it cannot verify. The swallow detector
    // remains the backstop for a genuinely moved session.
    process.env.OPENCODE_DB = join(dbDir, "no-such-opencode.db");
    const seed = new ThatchDB(dbPath);
    seed.runtimeStatePut("hosted", WORK_DIR, ["ses_any"], WORK_DIR);
    seed.close();

    // The fail-open skip log IS the observable of this test: the init
    // re-verification must say it verified nothing, not silently pretend.
    const { result: server, lines } = await captureConsoleError(() => bootServer());
    const { finally: done } = server as { finally: () => Promise<void> };
    try {
      expect(lines.join("\n")).toContain(
        "[thatch] chat directory re-verification skipped: opencode.db unreadable (plugin init)",
      );
      expect(hostedRowIds()).toEqual(["ses_any"]);
    } finally {
      await done();
    }
  });
});
