import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectFlushHost, buildExtractionStage, buildSidebandNudgeParts, computePluginStage, computePluginChatWake, type FlushPayload } from "../src/flush";
import { pluginToolName } from "../src/prompts";
import { mcpSessionID } from "../src/chat";
import type { ToolInteraction } from "../src/extraction";
import { ThatchDB } from "../src/db";
import { MockEmbeddingModel } from "./mocks/embeddings";
import { saveConfig } from "../src/config";
import { SidebandServer, sidebandSocketPath } from "../src/sideband";
import { makeChatDbFixture, disposeChatDbFixture } from "./mocks/chat-harness";
import { Database } from "bun:sqlite";

let dir: string;
let originalQueueDir: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "thatch-flush-"));
  originalQueueDir = process.env.THATCH_QUEUE_DIR;
  process.env.THATCH_QUEUE_DIR = dir;
});

afterEach(() => {
  if (originalQueueDir === undefined) {
    delete process.env.THATCH_QUEUE_DIR;
  } else {
    process.env.THATCH_QUEUE_DIR = originalQueueDir;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("detectFlushHost", () => {
  test("session_id means Claude Code", () => {
    expect(detectFlushHost({ session_id: "s1" })).toBe("claude-code");
  });

  test("conversation_id means Cursor", () => {
    expect(detectFlushHost({ conversation_id: "c1" })).toBe("cursor");
  });

  test("session_id wins when both are present", () => {
    expect(detectFlushHost({ session_id: "s1", conversation_id: "c1" })).toBe("claude-code");
  });

  test("neither id returns null (no queue to peek)", () => {
    expect(detectFlushHost({ prompt: "hello" } as FlushPayload)).toBeNull();
  });
});

describe("buildExtractionStage", () => {
  const interactions: ToolInteraction[] = [
    { tool: "Bash", sessionID: "s1", args: { command: "ls" }, title: "ls", output: "file1" },
    { tool: "Read", sessionID: "s1", args: { file_path: "/a" }, title: "a", output: "a" },
  ];

  test("Claude Code takes the inline path: payload delivered, no dispatch instruction", () => {
    const out = buildExtractionStage({ interactions, missedCount: 0, host: "claude-code", sessionID: "s1", repo: "test/repo" });
    expect(out).not.toContain("Spawn a background sub-agent");
    expect(out).toContain("Process the queued tool interactions inline");
    expect(out).toContain("2 queued tool interactions are ready for extraction");
    expect(out).toContain('mcp__thatch__extraction_done with session_id "s1"');
    // The payload itself is delivered: buildExtractionPayload's shape.
    expect(out).toContain('"projectStore":"test/repo"');
    expect(out).toContain('"interactions"');
  });

  test("Cursor keeps the dispatched-extractor nudge (pin)", () => {
    const out = buildExtractionStage({ interactions, missedCount: 0, host: "cursor", sessionID: "s1", repo: "test/repo" });
    expect(out).toContain("Spawn a background sub-agent");
    expect(out).toContain("2 queued tool interactions");
    expect(out).toContain('session_id "s1"');
    expect(out).not.toContain("Process the queued tool interactions inline");
  });

  test("escalation is tone-only for both hosts - the payload is always delivered", () => {
    for (const host of ["claude-code", "cursor"] as const) {
      const polite = buildExtractionStage({ interactions, missedCount: 0, host, sessionID: "s1", repo: "r" });
      const insistent = buildExtractionStage({ interactions, missedCount: 2, host, sessionID: "s1", repo: "r" });
      const shouting = buildExtractionStage({ interactions, missedCount: 3, host, sessionID: "s1", repo: "r" });
      expect(polite).not.toContain("YOU HAVE NOT");
      expect(insistent).toContain("YOU HAVE NOT PROCESSED");
      expect(shouting).toContain("IGNORING EXTRACTION");
      if (host === "claude-code") {
        // Tone-only escalation: the payload body survives shouting, and the
        // identifiers stay verbatim (an uppercased session id drains a
        // nonexistent queue; an uppercased path fails on case-sensitive
        // filesystems).
        expect(shouting).toContain('"interactions"');
        expect(shouting).toContain('session_id "s1"');
        expect(shouting).not.toContain('SESSION_ID');
      }
    }
  });

  test("over-budget output degrades to instructions + queue-file path, never silence", () => {
    // The host caps hook stdout at 10,000 chars; the stage budget is under
    // it. This fixture deterministically exceeds the budget (20
    // interactions x ~900 chars), so the output must be the pointer form:
    // the process instructions with the queue file named, and NO payload
    // body.
    const big: ToolInteraction[] = Array.from({ length: 20 }, (_, i) => ({
      tool: `Tool${i}`,
      sessionID: "cap-s",
      args: { command: `cmd-${i} ${"x".repeat(400)}` },
      title: `tool-${i}`,
      output: "y".repeat(500),
    }));
    const out = buildExtractionStage({ interactions: big, missedCount: 0, host: "claude-code", sessionID: "cap-s", repo: "r" });
    expect(out.length).toBeLessThanOrEqual(9500);
    expect(out).toContain('mcp__thatch__extraction_done with session_id "cap-s"');
    expect(out).toContain("Read that file first");
    expect(out).toContain("queued at");
    expect(out).not.toContain('"interactions"');
  });

  test("the plugin regime's stage acks bare - no session id to copy", () => {
    // The bundled server resolves the acking session through its raw-id
    // anchor, so the plugin regime's stage nudge teaches the no-id ack.
    // The hooks fallback (above) keeps the id: its standalone server has
    // no session context, and there the id's presence is the drain
    // signal.
    const out = buildExtractionStage({ interactions, missedCount: 0, host: "claude-code", sessionID: "s1", repo: "r", ackWithoutSessionId: true, toolNamer: pluginToolName });
    expect(out).toContain("no session id needed, the host resolves your session automatically");
    expect(out).not.toContain('session_id "s1"');
    expect(out).toContain('"interactions"');
  });
});

describe("rehydrateOwnWatchers (the hijack fix)", () => {
  test("re-arms ONLY the session's own rows - foreign rows are never touched", async () => {
    // Observed live: a QA round's bundled server re-armed EVERY journaled
    // row on the machine, rewriting pid/directory on rows owned by LIVE
    // opencode daemons. The own-session scope is the fix; this pins it.
    const rows = [
      // The row lists TWO definitions; rearm drops one as expired and
      // re-arms one. The count that reaches the restore banner must be
      // what rearm ACTUALLY re-armed (1), not the row's length (2) - the
      // 2026-12-15 "watchers=2 restored" then "No active watchers" report.
      { kind: "watchers", sessionID: "own-session", value: [{ id: "w1" }, { id: "w-expired" }] },
      { kind: "watcher_pending", sessionID: "own-session", value: [{ event: { type: "pr_ci" }, queuedAt: 1 }] },
      // The foreign rows: the opencode daemon's live watchers.
      { kind: "watchers", sessionID: "daemon-session", value: [{ id: "w2" }] },
      { kind: "watcher_pending", sessionID: "daemon-session", value: [{ event: { type: "merged" }, queuedAt: 2 }] },
    ];
    const touched: string[] = [];
    const watchers = {
      rearm: async (sid: string) => {
        touched.push(`rearm:${sid}`);
        return { rearmed: [{ id: "w1" }], expired: 1, failed: 0 };
      },
      hydratePending: (sid: string) => {
        touched.push(`hydrate:${sid}`);
      },
    };
    const { rehydrateOwnWatchers } = await import("../src/flush");
    const n = await rehydrateOwnWatchers({ runtimeStateAll: () => rows }, watchers, "own-session");
    expect(n).toBe(1);
    expect(touched).toEqual(["rearm:own-session", "hydrate:own-session"]);
    // The foreign rows' shapes are never even parsed - the filter is the
    // session id alone.
  });
});

describe("computePluginChatWake (characterization - the socket-wake split refactors this)", () => {
  // The safe-to-modify audit found ZERO direct coverage on this function;
  // the gather-vs-stamp split must not silently change the mod poll's
  // contract ("returns text, stamps"). These tests pin today's behavior
  // BEFORE the split; the split's caller adjusts them deliberately.
  let cDbDir: string;
  let cDbPath: string;
  let cDb: ThatchDB;
  let cRaw: Database;

  beforeEach(() => {
    ({ dbDir: cDbDir, dbPath: cDbPath, db: cDb, raw: cRaw } = makeChatDbFixture(() => new Set()));
  });

  afterEach(() => {
    disposeChatDbFixture({ dbDir: cDbDir, dbPath: cDbPath, db: cDb, raw: cRaw, openTabsFixture: null });
  });

  test("no registered session returns empty", async () => {
    expect(await computePluginChatWake(cDb, "no-such-session")).toBe("");
  });

  test("pending mail returns the nudge and stamps delivered; the immediate re-poll returns empty", async () => {
    // The hook registers mcp rows under the HASHED id (chatHookLine ->
    // mcpSessionID(hookSessionID)); computePluginChatWake resolves the
    // same anchor. Seed exactly that shape.
    const anchor = mcpSessionID("claude-ses-1");
    cDb.registerChatSession(anchor, "p", null, "mcp", "claude");
    cDb.registerChatSession("ses_a", "p", null, "opencode", "alice");
    cDb.sendChatMessage("ses_a", "claude-a0001", "hello");
    const text = await computePluginChatWake(cDb, "claude-ses-1");
    expect(text).toContain("[thatch] Chat: 1 unread message from ");
    expect(text).toContain("thatch_chat_read");
    // Stamped: the immediate second poll finds nothing (the re-nudge
    // window bounds repeats).
    expect(await computePluginChatWake(cDb, "claude-ses-1")).toBe("");
  });

  test("mail to a DIFFERENT session does not leak into this wake", async () => {
    cDb.registerChatSession(mcpSessionID("claude-ses-2"), "p", null, "mcp", "c2");
    cDb.registerChatSession(mcpSessionID("claude-ses-3"), "p", null, "mcp", "c3");
    cDb.registerChatSession("ses_a", "p", null, "opencode", "alice");
    cDb.sendChatMessage("ses_a", "c3-a0001", "not mine");
    expect(await computePluginChatWake(cDb, "claude-ses-2")).toBe("");
  });
});

describe("computePluginStage locutus tier", () => {
  // The stage's locutus tier reads the config beside THATCH_DB_PATH for
  // the toggle and the profile; point it at this file's tempdir (never
  // the developer's real config) and restore after.
  let prevDbPath: string | undefined;

  afterEach(() => {
    if (prevDbPath === undefined) delete process.env.THATCH_DB_PATH;
    else process.env.THATCH_DB_PATH = prevDbPath;
    prevDbPath = undefined;
  });

  test("a matching drafting surface surfaces the drafting-voice nudge", async () => {
    const stageDbPath = join(dir, "thatch.db");
    prevDbPath = process.env.THATCH_DB_PATH;
    process.env.THATCH_DB_PATH = stageDbPath;
    const stageDb = new ThatchDB(stageDbPath);
    const stageModel = new MockEmbeddingModel();
    try {
      const matcherEmbed = await stageModel.passageEmbed("drafting a PR description");
      const ruleEmbed = await stageModel.passageEmbed("short declarative sentences");
      const matcherId = stageDb.createLocutusMatcher("global", "drafting a PR description", matcherEmbed, "mock");
      const ruleId = stageDb.createLocutusRule("global", "short declarative sentences", "correction", ruleEmbed, "mock");
      stageDb.createLocutusEdge(matcherId, ruleId, 1.0);

      const stage = await computePluginStage({ db: stageDb, model: stageModel, repo: "test", dbPath: stageDbPath }, "drafting a PR description", "ses_stage_1");
      expect(stage).toContain("Drafting voice");
      expect(stage).toContain("short declarative sentences");
    } finally {
      stageDb.close();
    }
  });

  test("the toggle gates the tier: a disabled engine surfaces no drafting voice", async () => {
    const stageDbPath = join(dir, "thatch.db");
    prevDbPath = process.env.THATCH_DB_PATH;
    process.env.THATCH_DB_PATH = stageDbPath;
    const stageDb = new ThatchDB(stageDbPath);
    const stageModel = new MockEmbeddingModel();
    try {
      const matcherEmbed = await stageModel.passageEmbed("drafting a PR description");
      const ruleEmbed = await stageModel.passageEmbed("short declarative sentences");
      const matcherId = stageDb.createLocutusMatcher("global", "drafting a PR description", matcherEmbed, "mock");
      const ruleId = stageDb.createLocutusRule("global", "short declarative sentences", "correction", ruleEmbed, "mock");
      stageDb.createLocutusEdge(matcherId, ruleId, 1.0);
      await saveConfig({ locutus: { enabled: false } }, stageDbPath);

      const stage = await computePluginStage({ db: stageDb, model: stageModel, repo: "test", dbPath: stageDbPath }, "drafting a PR description", "ses_stage_2");
      expect(stage).not.toContain("Drafting voice");
    } finally {
      stageDb.close();
    }
  });
});

describe("buildSidebandNudgeParts (hooks-regime tier 2)", () => {
  // Net-new coverage for the locutus arm wiring - previously an edit that
  // passed the wrong store set or dropped the gate failed no test (the
  // plan's test-first dependency, satisfied post-hoc in self-review).
  test("the locutus arm surfaces global rules and only global rules", async () => {
    const armDbPath = join(dir, "thatch.db");
    const armDb = new ThatchDB(armDbPath);
    const armModel = new MockEmbeddingModel();
    const sock = sidebandSocketPath(armDbPath);
    const server = new SidebandServer(sock, armModel, armDb);
    server.start();
    try {
      const surface = "drafting a Slack post for the user";
      const matcherEmbed = await armModel.passageEmbed(surface);
      const ruleEmbed = await armModel.passageEmbed("short declarative sentences");
      // A rule in the project store and one in global, both matching the
      // prompt: the arm must surface only the global one (["global"], not
      // [repo, "global"] - the engine's pinned scoping).
      const mProj = armDb.createLocutusMatcher("proj/repo", surface, matcherEmbed, "mock");
      const rProj = armDb.createLocutusRule("proj/repo", "project-store rule that must not surface", "r", ruleEmbed, "mock");
      armDb.createLocutusEdge(mProj, rProj, 1.0);
      const mGlob = armDb.createLocutusMatcher("global", surface, matcherEmbed, "mock");
      const rGlob = armDb.createLocutusRule("global", "short declarative sentences", "r", ruleEmbed, "mock");
      armDb.createLocutusEdge(mGlob, rGlob, 1.0);

      const parts = await buildSidebandNudgeParts({
        sockPath: sock,
        promptText: surface,
        repo: "proj/repo",
        thresholds: { recall: 0.55, predictions: 0.6, behaviors: 0.6, locutus: 0.6 },
        locutusOn: true,
        locutusProfile: "plain ASCII",
      });
      const locutusPart = parts.find((p) => p.includes("Drafting voice"));
      expect(locutusPart).toBeDefined();
      expect(locutusPart).toContain("short declarative sentences");
      expect(locutusPart).toContain("plain ASCII");
      expect(locutusPart).not.toContain("project-store rule");
    } finally {
      server.stop();
      armDb.close();
    }
  });

  test("a disabled engine produces no drafting-voice part", async () => {
    const armDbPath = join(dir, "thatch.db");
    const armDb = new ThatchDB(armDbPath);
    const armModel = new MockEmbeddingModel();
    const sock = sidebandSocketPath(armDbPath);
    const server = new SidebandServer(sock, armModel, armDb);
    server.start();
    try {
      const surface = "drafting a Slack post for the user";
      const matcherEmbed = await armModel.passageEmbed(surface);
      const ruleEmbed = await armModel.passageEmbed("short declarative sentences");
      const mGlob = armDb.createLocutusMatcher("global", surface, matcherEmbed, "mock");
      const rGlob = armDb.createLocutusRule("global", "short declarative sentences", "r", ruleEmbed, "mock");
      armDb.createLocutusEdge(mGlob, rGlob, 1.0);

      const parts = await buildSidebandNudgeParts({
        sockPath: sock,
        promptText: surface,
        repo: "proj/repo",
        thresholds: { recall: 0.55, predictions: 0.6, behaviors: 0.6, locutus: 0.6 },
        locutusOn: false,
      });
      expect(parts.find((p) => p.includes("Drafting voice"))).toBeUndefined();
    } finally {
      server.stop();
      armDb.close();
    }
  });
});
