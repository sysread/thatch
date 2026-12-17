import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  SESSION_SCHEMA_UNSUPPORTED_MESSAGE,
  SessionDB,
  SessionSchemaError,
  partToTimelineEntry,
  partToTranscriptEntries,
} from "../src/session-db";
import { TOOL_DEFS } from "../src/tool-defs";

/**
 * Builds a minimal opencode.db fixture with the v2 schema the host
 * bootstraps on a fresh v2-era install (schema.gen.ts: session_v2,
 * session_message, session_part; no v1 tables at all). Only the columns
 * SessionDB queries exist. Part data uses the real v2 shapes: tool parts
 * carry `name`/`id`/`state.content` (not v1's tool/callID/state.output),
 * user text lives in session_message.data (no part rows for user
 * messages).
 */
function makeV2FixtureDb(path: string): void {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE session_v2 (id text PRIMARY KEY, title text, directory text, agent text, model text, time_created integer, time_updated integer);
    CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL, time_created integer, time_updated integer, data text);
    CREATE TABLE session_part (message_id text NOT NULL, session_id text NOT NULL, ordinal integer NOT NULL, type text NOT NULL, call_id text, time_created integer, time_updated integer, data text, PRIMARY KEY (message_id, ordinal));
  `);
  db.exec(`INSERT INTO session_v2 VALUES ('ses_v2', 'V2 session', '/tmp/proj', 'build', 'test-model', 1000, 9000)`);

  const msg = (id: string, type: string, seq: number, time: number, data: Record<string, unknown>): void => {
    db.query("INSERT INTO session_message VALUES (?, 'ses_v2', ?, ?, ?, ?, ?)")
      .run(id, type, seq, time, time, JSON.stringify(data));
  };
  const part = (messageId: string, ordinal: number, time: number, type: string, data: Record<string, unknown>): void => {
    db.query("INSERT INTO session_part VALUES (?, 'ses_v2', ?, ?, NULL, ?, ?, ?)")
      .run(messageId, ordinal, type, time, time, JSON.stringify(data));
  };

  // User prompt: text in the message data, no part rows.
  msg("msg_v2_u1", "user", 1, 1100, { type: "user", text: "hello blarg world" });
  // Assistant turn: text + tool + reasoning parts in v2 shapes.
  msg("msg_v2_a1", "assistant", 2, 1200, { type: "assistant" });
  part("msg_v2_a1", 0, 1201, "text", { type: "text", text: "running the thing" });
  part("msg_v2_a1", 1, 1202, "tool", {
    type: "tool",
    id: "call_v2_1",
    name: "bash",
    state: {
      status: "completed",
      input: { command: "echo blarg" },
      content: [{ type: "text", text: "blarg\nsecond line" }],
    },
  });
  part("msg_v2_a1", 2, 1203, "reasoning", { type: "reasoning", text: "thinking about blarg" });
  // A synthetic note (text in message data, non-user non-assistant).
  msg("msg_v2_s1", "synthetic", 3, 1300, { type: "synthetic", text: "context compaction happened" });
  // A shell message (no .text - must not surface as a part).
  msg("msg_v2_sh1", "shell", 4, 1400, { type: "shell", command: "ls", status: "completed" });

  db.close();
}

/** A database with neither v1 nor v2 session tables: the unsupported schema. */
function makeUnsupportedFixtureDb(path: string): void {
  const db = new Database(path);
  db.exec(`CREATE TABLE chat_sessions (id text PRIMARY KEY)`);
  db.close();
}

let dbDir: string;
let dbPath: string;
let db: SessionDB;

beforeEach(() => {
  dbDir = mkdtempSync(join(tmpdir(), "thatch-session-db-v2-"));
  dbPath = join(dbDir, "opencode.db");
  makeV2FixtureDb(dbPath);
  process.env.OPENCODE_DB = dbPath;
  db = new SessionDB(dbPath);
});

afterEach(() => {
  db.close();
  delete process.env.OPENCODE_DB;
  rmSync(dbDir, { recursive: true, force: true });
});

describe("SessionDB v2 schema", () => {
  test("detects the v2 schema", () => {
    expect(db.schema).toBe("v2");
  });

  test("getSession reads session_v2 rows", () => {
    const session = db.getSession("ses_v2")!;
    expect(session.title).toBe("V2 session");
    expect(session.agent).toBe("build");
    expect(session.timeCreated).toBe(1000);
    expect(db.getSession("ses_nope")).toBeNull();
  });

  test("listParts returns stored parts and synthesized user text in conversation order", () => {
    const parts = db.listParts("ses_v2");
    expect(parts.map((p) => p.partId)).toEqual([
      "prt_v2:msg_v2_u1:0",
      "prt_v2:msg_v2_a1:0",
      "prt_v2:msg_v2_a1:1",
      "prt_v2:msg_v2_a1:2",
      "prt_v2:msg_v2_s1:0",
    ]);
    expect(parts[0].role).toBe("user");
    expect(parts[0].type).toBe("text");
    expect((parts[0].data.text as string)).toBe("hello blarg world");
    expect(parts[1].role).toBe("assistant");
    expect(parts[4].role).toBe("synthetic");
    // The shell message has no text and must not surface.
    expect(parts.some((p) => p.messageId === "msg_v2_sh1")).toBe(false);
  });

  test("listParts honors the time window", () => {
    expect(db.listParts("ses_v2", 1202, undefined).map((p) => p.partId)).toEqual([
      "prt_v2:msg_v2_a1:1",
      "prt_v2:msg_v2_a1:2",
      "prt_v2:msg_v2_s1:0",
    ]);
    expect(db.listParts("ses_v2", undefined, 1201).map((p) => p.partId)).toEqual([
      "prt_v2:msg_v2_u1:0",
      "prt_v2:msg_v2_a1:0",
    ]);
  });

  test("tool parts are normalized to the v1 shape (tool, callID, state.output)", () => {
    const part = db.getPart("prt_v2:msg_v2_a1:1")!;
    expect(part.type).toBe("tool");
    expect(part.data.tool).toBe("bash");
    expect(part.data.callID).toBe("call_v2_1");
    const state = part.data.state as Record<string, unknown>;
    expect(state.output).toBe("blarg\nsecond line");
  });

  test("getPart round-trips synthesized user-text ids", () => {
    const part = db.getPart("prt_v2:msg_v2_u1:0")!;
    expect(part.role).toBe("user");
    expect(part.data.text).toBe("hello blarg world");
    expect(db.getPart("prt_v2:msg_nope:0")).toBeNull();
    expect(db.getPart("not-a-v2-id")).toBeNull();
  });

  test("getMessage returns the message with its parts", () => {
    const message = db.getMessage("msg_v2_a1")!;
    expect(message.role).toBe("assistant");
    expect(message.parts.map((p) => p.partId)).toEqual([
      "prt_v2:msg_v2_a1:0",
      "prt_v2:msg_v2_a1:1",
      "prt_v2:msg_v2_a1:2",
    ]);
    expect(db.getMessage("msg_nope")).toBeNull();
  });

  test("listMessages groups parts per message with roles from the type column", () => {
    const messages = db.listMessages("ses_v2");
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "synthetic", "shell"]);
    expect(messages[0].parts.map((p) => p.partId)).toEqual(["prt_v2:msg_v2_u1:0"]);
    expect(messages[1].parts).toHaveLength(3);
  });

  test("search matches decoded content across user text, tool output, and assistant text", () => {
    const hits = db.search("BLARG");
    expect(hits.map((p) => p.partId).sort()).toEqual([
      "prt_v2:msg_v2_a1:1",
      "prt_v2:msg_v2_a1:2",
      "prt_v2:msg_v2_u1:0",
    ]);
  });

  test("search does not match raw JSON syntax", () => {
    expect(db.search('"type":"tool"')).toEqual([]);
    expect(db.search("bash").length).toBeGreaterThan(0);
  });

  test("search supports regex, session narrowing, and limit", () => {
    expect(db.search("^hello", { regex: true }).map((p) => p.partId)).toEqual(["prt_v2:msg_v2_u1:0"]);
    expect(db.search("blarg", { sessionID: "ses_other" })).toEqual([]);
    expect(db.search("blarg", { limit: 2 }).length).toBe(2);
  });

  test("timeline and transcript builders work on the normalized v2 shape", () => {
    const toolPart = db.getPart("prt_v2:msg_v2_a1:1")!;
    const entry = partToTimelineEntry(toolPart) as Record<string, string>;
    expect(entry.call_id).toBe("call_v2_1");
    expect(entry.tool).toBe("bash");
    expect(entry.output).toContain("blarg");

    const userParts = db.listParts("ses_v2").filter((p) => p.messageId === "msg_v2_u1");
    expect(partToTranscriptEntries("user", userParts)).toEqual([{ role: "user", content: "hello blarg world" }]);
  });

  test("transcript builds assistant + tool lines from the normalized v2 tool part", () => {
    const parts = db.listParts("ses_v2").filter((p) => p.messageId === "msg_v2_a1");
    const entries = partToTranscriptEntries("assistant", parts);
    expect(entries).toHaveLength(2);
    const assistant = entries[0] as Record<string, unknown>;
    expect(assistant.role).toBe("assistant");
    expect(assistant.content).toBe("running the thing");
    const toolCalls = assistant.tool_calls as Record<string, unknown>[];
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].id).toBe("call_v2_1");
    expect(toolCalls[0].function).toEqual({
      name: "bash",
      arguments: JSON.stringify({ command: "echo blarg" }),
    });
    const toolResult = entries[1] as Record<string, unknown>;
    expect(toolResult).toEqual({ role: "tool", tool_call_id: "call_v2_1", content: "blarg\nsecond line" });
  });

  test("a mid-stream tool part's string input is decoded for the timeline", () => {
    // v2's ToolStateStreaming carries input as the raw JSON string (a
    // session that crashed mid-tool); the normalized shape must hand the
    // builders the decoded object.
    const streamDb = new Database(dbPath);
    streamDb
      .query("INSERT INTO session_message VALUES (?, 'ses_v2', ?, ?, ?, ?, ?)")
      .run("msg_v2_a2", "assistant", 5, 1500, 1500, JSON.stringify({ type: "assistant" }));
    streamDb
      .query("INSERT INTO session_part VALUES (?, 'ses_v2', ?, ?, NULL, ?, ?, ?)")
      .run("msg_v2_a2", 0, "tool", 1501, 1501, JSON.stringify({
        type: "tool",
        id: "call_v2_2",
        name: "bash",
        state: { status: "streaming", input: "{\"command\":\"echo mid\"}" },
      }));
    streamDb.close();

    const part = db.getPart("prt_v2:msg_v2_a2:0")!;
    const entry = partToTimelineEntry(part) as Record<string, unknown>;
    expect(entry.args_preview).toBe(JSON.stringify({ command: "echo mid" }));
  });
});

describe("SessionDB unsupported schema", () => {
  let unsupportedPath: string;

  beforeEach(() => {
    unsupportedPath = join(dbDir, "unsupported.db");
    makeUnsupportedFixtureDb(unsupportedPath);
    process.env.OPENCODE_DB = unsupportedPath;
  });

  test("detects the unsupported schema and reports it, never a raw SQLite error", () => {
    const bad = new SessionDB(unsupportedPath);
    try {
      expect(bad.schema).toBe("unsupported");
      for (const attempt of [
        () => bad.search("x"),
        () => bad.listParts("ses_x"),
        () => bad.getPart("prt_x"),
        () => bad.getSession("ses_x"),
        () => bad.getMessage("msg_x"),
        () => bad.listMessages("ses_x"),
      ]) {
        try {
          attempt();
          throw new Error("expected SessionSchemaError");
        } catch (err) {
          expect(err).toBeInstanceOf(SessionSchemaError);
          expect((err as Error).message).toBe(SESSION_SCHEMA_UNSUPPORTED_MESSAGE);
        }
      }
    } finally {
      bad.close();
    }
  });

  test("session_search returns the schema signal as a result, not a crash", async () => {
    const def = TOOL_DEFS.find((t) => t.name === "session_search")!;
    const result = await def.execute({ query: "blarg" }, {} as never);
    expect(result).toContain(SESSION_SCHEMA_UNSUPPORTED_MESSAGE);
  });

  test("session_get returns the schema signal as a result, not a crash", async () => {
    const def = TOOL_DEFS.find((t) => t.name === "session_get")!;
    const result = await def.execute({ id: "msg_x" }, {} as never);
    expect(result).toContain(SESSION_SCHEMA_UNSUPPORTED_MESSAGE);
  });
});
