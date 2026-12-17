import { $ } from "bun";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerUseCase, type UseCase, type QaContext } from "../runner";


/**
 * UC-162: Session archaeology on an opencode v2-schema database (GH issue #31).
 *
 * Automatable: pure CLI calls over a controlled fixture. A fresh v2-era
 * opencode install (desktop v2.5.1+) bootstraps only session_v2 /
 * session_message / session_part and never creates the v1
 * session/message/part tables, so every part-level read must work off the
 * v2 tables. Also verifies the degraded signals: a database with no
 * session tables at all reports the unsupported-schema line (never a raw
 * SQLite error), and an unavailable embedding model degrades `thatch
 * search` to lexical mode instead of crashing.
 */

function buildV2Fixture(fixtureDir: string): string {
  const dbPath = join(fixtureDir, "opencode-v2.db");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE session_v2 (id text PRIMARY KEY, title text, directory text, agent text, model text, time_created integer, time_updated integer);
    CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL, time_created integer, time_updated integer, data text);
    CREATE TABLE session_part (message_id text NOT NULL, session_id text NOT NULL, ordinal integer NOT NULL, type text NOT NULL, call_id text, time_created integer, time_updated integer, data text, PRIMARY KEY (message_id, ordinal));
  `);
  db.exec(`INSERT INTO session_v2 VALUES ('ses_v2qa', 'V2 QA session', '/tmp/proj', 'build', 'test-model', 1000, 9000)`);
  const msg = db.query("INSERT INTO session_message VALUES (?, 'ses_v2qa', ?, ?, ?, ?, ?)");
  msg.run("msg_qa_u1", "user", 1, 1100, 1100, JSON.stringify({ type: "user", text: "fix the blarg pipeline" }));
  msg.run("msg_qa_a1", "assistant", 2, 1200, 1200, JSON.stringify({ type: "assistant" }));
  const part = db.query("INSERT INTO session_part VALUES (?, 'ses_v2qa', ?, ?, NULL, ?, ?, ?)");
  part.run("msg_qa_a1", 0, "text", 1201, 1201, JSON.stringify({ type: "text", text: "on it" }));
  part.run("msg_qa_a1", 1, "tool", 1202, 1202, JSON.stringify({
    type: "tool",
    id: "call_v2qa_1",
    name: "bash",
    state: {
      status: "completed",
      input: { command: "echo blarg" },
      content: [{ type: "text", text: "blarg" }],
    },
  }));
  db.close();
  return dbPath;
}

const useCase: UseCase = {
  name: "UC-162-session-search-v2-schema",
  preconditions: [
    "- Bun on PATH; thatch installed",
    "- An opencode.db fixture with the v2 schema (session_v2/session_message/session_part, no v1 tables)",
  ].join("\n"),
  steps: [
    "1. Run `thatch session list -s <id>` against the v2 fixture; verify the user prompt surfaces as a text part and the assistant turn carries text + tool parts with v1-shaped tool fields (tool, call_id, output).",
    "2. Run `thatch session get --id <tool part id from step 1>` (the synthetic prt_v2:<msg>:<ordinal> id) and verify the full tool output.",
    "3. Run `thatch session get --id <user message id>` and verify the message carries its synthesized text part.",
    "4. Run `thatch session search blarg` and verify decoded-content matches (user text + tool output + assistant text).",
    "5. Run `thatch session search` against a database with no session tables; verify the unsupported-schema message, not a raw SQLite error.",
    "6. Run `thatch search` (memory search) with THATCH_MODEL=fail; verify the one-line lexical-fallback warning on stderr and lexical results.",
    "7. Run `thatch remember` with THATCH_MODEL=fail; verify a clean one-line error and nothing saved.",
  ].join("\n"),
  expected: [
    "- Session commands work end to end on a v2-schema-only database.",
    "- Part ids are the synthetic prt_v2: composite and round-trip through session get.",
    "- Tool parts read in the v1 shape (tool name, call_id, output) on the timeline.",
    "- A session-table-less database yields the unsupported-schema signal on every session command (non-zero exit, message names the schema).",
    "- An unavailable embedding model degrades search to lexical mode with a warning; remember fails cleanly without a stack.",
  ].join("\n"),

  async run(ctx: QaContext) {
    const bin = `${ctx.repoRoot}/bin/thatch`;
    const fixtureDir = mkdtempSync(join(tmpdir(), "thatch-qa-uc162-"));
    const dbPath = buildV2Fixture(fixtureDir);
    const sessionEnv = { ...ctx.env, OPENCODE_DB: dbPath };
    try {
      // 1. list: user text synthesized, tool part normalized to v1 fields.
      const list = await $`${bin} session list -s ses_v2qa`.env(sessionEnv).cwd(ctx.dir).quiet().nothrow();
      if (list.exitCode !== 0) {
        console.log(`  FAIL: session list exited ${list.exitCode}: ${list.stderr.toString()}`);
        return "FAIL";
      }
      const lines = list.stdout.toString().trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
      const userLine = lines.find((l) => l.role === "user" && l.type === "text") as Record<string, unknown> | undefined;
      const toolLine = lines.find((l) => l.type === "tool") as Record<string, unknown> | undefined;
      if (!userLine || userLine.detail !== "fix the blarg pipeline") {
        console.log(`  FAIL: user prompt did not surface as a text part: ${list.stdout.toString().slice(0, 300)}`);
        return "FAIL";
      }
      if (!toolLine || toolLine.tool !== "bash" || toolLine.call_id !== "call_v2qa_1" || !(toolLine.output as string).includes("blarg")) {
        console.log(`  FAIL: tool timeline line not v1-normalized: ${JSON.stringify(toolLine)}`);
        return "FAIL";
      }

      // 2. get by the synthetic part id: full tool output round-trips.
      const toolPartId = String(toolLine.part_id);
      if (!toolPartId.startsWith("prt_v2:")) {
        console.log(`  FAIL: v2 part id should use the prt_v2: composite: ${toolPartId}`);
        return "FAIL";
      }
      const gotPart = await $`${bin} session get --id ${toolPartId}`.env(sessionEnv).cwd(ctx.dir).quiet().nothrow();
      if (gotPart.exitCode !== 0) {
        console.log(`  FAIL: session get (part) exited ${gotPart.exitCode}: ${gotPart.stderr.toString()}`);
        return "FAIL";
      }
      const partJson = JSON.parse(gotPart.stdout.toString()) as Record<string, unknown>;
      const state = (partJson.data as Record<string, unknown>).state as Record<string, unknown>;
      if (partJson.part_id !== toolPartId || state.output !== "blarg" || state.input == null) {
        console.log(`  FAIL: part get shape wrong: ${gotPart.stdout.toString().slice(0, 300)}`);
        return "FAIL";
      }

      // 3. get by message id: the user message carries its text part.
      const gotMsg = await $`${bin} session get --id msg_qa_u1`.env(sessionEnv).cwd(ctx.dir).quiet().nothrow();
      if (gotMsg.exitCode !== 0) {
        console.log(`  FAIL: session get (message) exited ${gotMsg.exitCode}`);
        return "FAIL";
      }
      const msgJson = JSON.parse(gotMsg.stdout.toString()) as Record<string, unknown>;
      if (msgJson.role !== "user" || (msgJson.parts as unknown[]).length !== 1) {
        console.log(`  FAIL: user message shape wrong: ${gotMsg.stdout.toString().slice(0, 300)}`);
        return "FAIL";
      }

      // 4. search: decoded content across user text, tool output, assistant text.
      const search = await $`${bin} session search blarg`.env(sessionEnv).cwd(ctx.dir).quiet().nothrow();
      const searchLines = search.stdout.toString().trim().split("\n").filter(Boolean);
      if (search.exitCode !== 0 || searchLines.length !== 2) {
        console.log(`  FAIL: search expected 2 decoded matches, got ${searchLines.length}: ${search.stdout.toString()}`);
        return "FAIL";
      }

      // 5. a database with no session tables: the schema signal, never raw SQLite.
      const unsupportedDir = mkdtempSync(join(tmpdir(), "thatch-qa-uc162-bad-"));
      const unsupportedDb = join(unsupportedDir, "no-sessions.db");
      const bad = new Database(unsupportedDb);
      bad.exec(`CREATE TABLE chat_sessions (id text PRIMARY KEY)`);
      bad.close();
      try {
        const badEnv = { ...ctx.env, OPENCODE_DB: unsupportedDb };
        const badSearch = await $`${bin} session search blarg`.env(badEnv).cwd(ctx.dir).quiet().nothrow();
        const badErr = badSearch.stderr.toString();
        if (badSearch.exitCode === 0 || !badErr.includes("session schema is not supported") || badErr.includes("no such table")) {
          console.log(`  FAIL: unsupported schema should report the schema signal: ${badErr}`);
          return "FAIL";
        }
      } finally {
        rmSync(unsupportedDir, { recursive: true, force: true });
      }

      // 6-7. embedding model unavailable: lexical fallback, not a crash.
      const memDir = mkdtempSync(join(tmpdir(), "thatch-qa-uc162-mem-"));
      try {
        // Seed via the mock model (hermetic), then search under the failing
        // model so the fallback has real content to find.
        const mockEnv = { ...ctx.env, THATCH_DB_PATH: join(memDir, "thatch.db"), THATCH_MODEL: "mock", XDG_CONFIG_HOME: memDir };
        const seed = await $`echo "lexical fallback needle content" | ${bin} remember --label LexicalNeedle --store global`.env(mockEnv).cwd(ctx.dir).quiet().nothrow();
        if (seed.exitCode !== 0) {
          console.log(`  FAIL: mock-model remember should succeed: ${seed.stderr.toString()}`);
          return "FAIL";
        }

        const failEnv = { ...ctx.env, THATCH_DB_PATH: join(memDir, "thatch.db"), THATCH_MODEL: "fail", XDG_CONFIG_HOME: memDir };
        const lexical = await $`${bin} search needle all`.env(failEnv).cwd(ctx.dir).quiet().nothrow();
        const lexOut = lexical.stdout.toString();
        if (!lexical.stderr.toString().includes("embedding model unavailable under this runtime; lexical search only")) {
          console.log(`  FAIL: lexical fallback warning missing: ${lexical.stderr.toString()}`);
          return "FAIL";
        }
        if (!lexOut.includes("[lexical] [global] LexicalNeedle")) {
          console.log(`  FAIL: lexical fallback should surface the seeded memory: ${lexOut}`);
          return "FAIL";
        }

        const rememberOut = await $`${bin} remember "some content"`.env(failEnv).cwd(ctx.dir).quiet().nothrow();
        const rememberErr = rememberOut.stderr.toString();
        if (rememberOut.exitCode === 0 || !rememberErr.includes("the memory was not saved") || rememberErr.includes("at ") && rememberErr.includes(".ts:")) {
          console.log(`  FAIL: remember should fail cleanly under a broken model: ${rememberErr}`);
          return "FAIL";
        }
      } finally {
        rmSync(memDir, { recursive: true, force: true });
      }

      return "PASS";
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  },
};

registerUseCase(useCase);
