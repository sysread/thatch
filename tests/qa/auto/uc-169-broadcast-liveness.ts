import { registerUseCase, type UseCase, type QaContext } from "../runner";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { ThatchDB } from "../../../src/db";
import { MockEmbeddingModel } from "../../../tests/mocks/embeddings";
import { TOOL_DEFS, type CoreContext } from "../../../src/tool-defs";

/**
 * UC-169: chat_broadcast delivers to the wakeable set only.
 *
 * Automatable: yes - the chat tools execute against a temp-dir SQLite
 * database with a fixture open-tab provider. A desk broadcast reported
 * "28 sessions" reached when exactly 5 sessions were open in tabs: the
 * fan-out counted raw registration rows (queued stale rows, mcp rows)
 * as recipients. The audience is now the wakeable set - open-tab
 * opencode rows deliver and count as woken, mcp rows deliver but are
 * reported separately (never counted as woken), and stale rows are
 * skipped with nothing queued.
 */

const useCase: UseCase = {
  name: "UC-169-broadcast-liveness",
  preconditions: [
    "- No prerequisites beyond the source tree; the chat store runs on a temp-dir database.",
  ].join("\n"),
  steps: [
    "1. Register a sender, an open-tab session, a closed-tab session, a stale session, and an mcp session.",
    "2. Broadcast from the sender through the chat_broadcast tool.",
    "3. Confirm the report counts exactly one wakeable session and states the mcp delivery separately.",
    "4. Confirm the stale and closed-tab sessions were skipped with no inbox rows, and the open and mcp sessions each hold one.",
  ].join("\n"),
  expected: [
    "- '[broadcast] to 1 wakeable session' names only the open-tab session.",
    "- The mcp session's delivery is reported as 'read at next prompt, not woken'.",
    "- Stale and closed-tab sessions have no unread mail: a broadcast is a wake event, not a letterbox.",
  ].join("\n"),

  async run(_ctx: QaContext) {
    const findTool = (name: string) => TOOL_DEFS.find((t) => t.name === name)!;
    const host = { sessionID: "ses_uc169", agent: "build" };

    const dbDir = mkdtempSync(join(tmpdir(), "thatch-uc169-"));
    const dbPath = join(dbDir, "uc169.db");
    const db = new ThatchDB(dbPath, { chatOpenTabs: () => new Set(["ses_uc169_open"]) });
    try {
      const toolCtx: CoreContext = {
        db,
        model: new MockEmbeddingModel(),
        defaultStore: "test-owner/test-repo",
      };

      await findTool("chat_register").execute({}, toolCtx, host);
      const openReg = await findTool("chat_register").execute({}, toolCtx, { sessionID: "ses_uc169_open", agent: "build" });
      const openName = (String(openReg).match(/\[registered\] (.+)/) ?? [])[1];
      if (!openName) {
        console.log(`  FAIL: could not read the registered name from: ${openReg}`);
        return "FAIL";
      }
      await findTool("chat_register").execute({}, toolCtx, { sessionID: "ses_uc169_closed", agent: "build" });
      await findTool("chat_register").execute({}, toolCtx, { sessionID: "ses_uc169_mcp", agent: "build" });
      await findTool("chat_register").execute({}, toolCtx, { sessionID: "ses_uc169_stale", agent: "build" });
      new Database(dbPath).run("UPDATE chat_sessions SET host_kind = 'mcp' WHERE session_id = 'ses_uc169_mcp'");
      new Database(dbPath).run("UPDATE chat_sessions SET last_seen = '2020-01-01T00:00:00Z' WHERE session_id = 'ses_uc169_stale'");

      const result = await findTool("chat_broadcast").execute(
        { body: "uc169 fleet check" },
        toolCtx,
        host,
      );
      if (typeof result !== "string") {
        console.log(`  FAIL: broadcast should return a string report: ${result}`);
        return "FAIL";
      }
      if (!result.includes("[broadcast] to 1 wakeable session")) {
        console.log(`  FAIL: wakeable count should be exactly the open-tab session: ${result}`);
        return "FAIL";
      }
      if (!result.includes("wakeable recipients:")) {
        console.log(`  FAIL: report should name the wakeable recipients: ${result}`);
        return "FAIL";
      }
      if (!result.includes(`wakeable recipients: ${openName}`)) {
        console.log(`  FAIL: the open-tab session should be named as woken: ${result}`);
        return "FAIL";
      }
      if (!result.includes("delivered to 1 mcp session (read at next prompt, not woken)")) {
        console.log(`  FAIL: the mcp delivery should be reported separately, not counted as woken: ${result}`);
        return "FAIL";
      }
      const skipped = result.includes("skipped (stale or no open tab):");
      const inboxes = (q: string) => (new Database(dbPath).query(q).get() as any).n;
      const staleUnread = inboxes("SELECT COUNT(*) AS n FROM chat_messages WHERE to_session = 'ses_uc169_stale'");
      const closedUnread = inboxes("SELECT COUNT(*) AS n FROM chat_messages WHERE to_session = 'ses_uc169_closed'");
      const openUnread = inboxes("SELECT COUNT(*) AS n FROM chat_messages WHERE to_session = 'ses_uc169_open'");
      const mcpUnread = inboxes("SELECT COUNT(*) AS n FROM chat_messages WHERE to_session = 'ses_uc169_mcp'");
      if (staleUnread !== 0 || closedUnread !== 0) {
        console.log(`  FAIL: stale and closed-tab sessions must get no rows (stale=${staleUnread}, closed=${closedUnread})`);
        return "FAIL";
      }
      if (openUnread !== 1 || mcpUnread !== 1) {
        console.log(`  FAIL: open and mcp sessions should each hold one row (open=${openUnread}, mcp=${mcpUnread})`);
        return "FAIL";
      }
      if (!skipped) {
        console.log(`  FAIL: the report should name the skipped sessions: ${result}`);
        return "FAIL";
      }
      console.log("  OK: wakeable count, mcp split, and skip classes all honest.");
      return "PASS";
    } finally {
      db.close();
      rmSync(dbDir, { recursive: true, force: true });
    }
  },
};

registerUseCase(useCase);
