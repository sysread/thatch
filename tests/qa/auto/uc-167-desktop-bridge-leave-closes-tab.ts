import { registerUseCase, type UseCase, type QaContext } from "../runner";
import { setup as setupV2 } from "../../../src/opencode/v2";
import { makeV2Harness } from "../../mocks/v2-harness";
import { SESSION_TAB_RPC, CHAT_LEAVE_EVENT } from "../../../src/session-tab-shared";
import { ThatchDB } from "../../../src/db";
import routing from "../../../gui/thatch-tabs/routing.js";

/**
 * UC-167: a chat leave or a session deletion closes the session's desktop
 * GUI tab (Jeff's 2026-12-21 order - a wrapped session's tab used to
 * linger in the strip for days after its session left the directory).
 *
 * Automatable: yes - the shipped routing.js runs under bun (no Psychoscript
 * runtime needed) and the v2 harness boots the real adapter, so the pinned
 * surface is: the wire contract declares chat-leave, the shipped bridge
 * handles the close class (tab-closed, exit-tab-closed, chat-leave, and the
 * daemon's native session.deleted) with a sessionless guard that can never
 * close a draft tab, and the chat_unregister tool emits exactly one
 * chat-leave event on a successful explicit leave (a re-run leaves no
 * second event). A live desktop-window leg is out of scope for auto
 * (closing a real GUI tab needs a window); the unit parity net
 * (tests/gui-bridge.test.ts) covers the routing detail this UC asserts at
 * the contract level.
 */

const useCase: UseCase = {
  name: "UC-167-desktop-bridge-leave-closes-tab",
  preconditions: [
    "- The opencode v2 adapter (src/opencode/v2.ts) loadable with a mock promise context",
    "- An isolated fixture with THATCH_DB_PATH and XDG_CONFIG_HOME set",
  ].join("\n"),
  steps: [
    "1. Verify the wire contract: SESSION_TAB_RPC declares the chat-leave event with a required sessionID and no extra fields.",
    "2. Verify the shipped routing.js: the close class (rpc.thatch-tabs.tab-closed / exit-tab-closed / chat-leave, and native session.deleted) is handled, and a sessionless payload resolves no close target (never a draft tab).",
    "3. Boot the v2 adapter, seed a chat roster row for a session, and call chat_unregister with that session's host identity.",
    "4. Verify the emit: exactly one chat-leave event carrying the session id.",
    "5. Call chat_unregister again (already left) and verify the 'not registered' reply adds no second event.",
  ].join("\n"),
  expected: [
    "- The bridge's close class covers all four leave/deleted event types, and a sessionless payload closes nothing.",
    "- A successful explicit chat leave emits exactly one chat-leave event with the session id; an already-left session emits nothing.",
  ].join("\n"),

  async run(ctx: QaContext) {
    // Step 1: the wire contract.
    const leaveSchema = (SESSION_TAB_RPC.events as Record<string, any>)[CHAT_LEAVE_EVENT]?.schema;
    if (!leaveSchema) {
      console.log(`  FAIL: SESSION_TAB_RPC does not declare ${CHAT_LEAVE_EVENT}`);
      return "FAIL";
    }
    if (leaveSchema.required?.join(",") !== "sessionID") {
      console.log(`  FAIL: chat-leave schema required = ${JSON.stringify(leaveSchema.required)}`);
      return "FAIL";
    }
    if (leaveSchema.properties?.chatName !== undefined) {
      console.log("  FAIL: chat-leave must not carry chatName (a leave is not a death)");
      return "FAIL";
    }

    // Step 2: the shipped bridge's close class and sessionless guard.
    const closeClass = [
      "rpc.thatch-tabs.tab-closed",
      "rpc.thatch-tabs.exit-tab-closed",
      "rpc.thatch-tabs.chat-leave",
      "session.deleted",
    ];
    for (const type of closeClass) {
      if (!routing.handlesEventType(type)) {
        console.log(`  FAIL: the shipped routing.js does not handle ${type}`);
        return "FAIL";
      }
    }
    const tabs = [{ kind: "session" as const, server: "local", sessionId: "ses_qa_167" }];
    const identityRoot = (id: string) => id;
    for (const data of [undefined, {}, { sessionID: "" }]) {
      if (routing.closeTarget(data as any, tabs, "local", identityRoot) !== null) {
        console.log(`  FAIL: a sessionless payload resolved a close target: ${JSON.stringify(data)}`);
        return "FAIL";
      }
    }
    if (routing.closeTarget({ sessionID: "ses_qa_167" }, tabs, "local", identityRoot)?.sessionId !== "ses_qa_167") {
      console.log("  FAIL: a leave payload for a tabbed session did not resolve its tab");
      return "FAIL";
    }

    // Step 3: the tool's emit through the adapter-wired seam.
    const db = new ThatchDB(ctx.env.THATCH_DB_PATH);
    try {
      db.registerChatSession("ses_qa_167_live", "test-owner/test-repo", null, "opencode", null, null);
    } finally {
      db.close();
    }

    const harness = makeV2Harness(ctx.dir, {});
    const prevDb = process.env.THATCH_DB_PATH;
    const prevXdg = process.env.XDG_CONFIG_HOME;
    const prevData = process.env.XDG_DATA_HOME;
    process.env.THATCH_DB_PATH = ctx.env.THATCH_DB_PATH;
    process.env.XDG_CONFIG_HOME = ctx.env.XDG_CONFIG_HOME;
    process.env.XDG_DATA_HOME = ctx.env.XDG_DATA_HOME;
    let dispose: (() => Promise<void>) | undefined;
    try {
      dispose = (await setupV2(harness.context as any)) as () => Promise<void>;
      const tool = harness.addedTools.find((t) => t.name === "thatch_chat_unregister");
      if (!tool) {
        console.log("  FAIL: thatch_chat_unregister not registered by the v2 adapter");
        return "FAIL";
      }
      const raw = await tool.execute({}, { sessionID: "ses_qa_167_live", agent: "build" });
      const result = typeof raw === "string" ? raw : (raw as any)?.content ?? "";

      // Step 4: exactly one chat-leave emit with the session id.
      if (!result.includes("[unregistered]")) {
        console.log(`  FAIL: chat_unregister did not report the leave:\n${result}`);
        return "FAIL";
      }
      const leaves = harness.calls.emitted.filter((e: { name: string }) => e.name === "chat-leave");
      if (leaves.length !== 1) {
        console.log(`  FAIL: expected exactly one chat-leave emit, got: ${JSON.stringify(harness.calls.emitted)}`);
        return "FAIL";
      }
      if (leaves[0].data?.sessionID !== "ses_qa_167_live") {
        console.log(`  FAIL: chat-leave payload addressed the wrong session: ${JSON.stringify(leaves[0].data)}`);
        return "FAIL";
      }

      // Step 5: an already-left session adds no second event.
      const before = harness.calls.emitted.length;
      const again = await tool.execute({}, { sessionID: "ses_qa_167_live", agent: "build" });
      const againResult = typeof again === "string" ? again : (again as any)?.content ?? "";
      if (!againResult.includes("You are not registered.")) {
        console.log(`  FAIL: the re-run did not report the already-left state:\n${againResult}`);
        return "FAIL";
      }
      const newLeaves = harness.calls.emitted.slice(before).filter((e: { name: string }) => e.name === "chat-leave");
      if (newLeaves.length !== 0) {
        console.log(`  FAIL: an already-left session re-announced the leave: ${JSON.stringify(newLeaves)}`);
        return "FAIL";
      }
    } finally {
      if (dispose) await dispose();
      if (prevDb === undefined) delete process.env.THATCH_DB_PATH;
      else process.env.THATCH_DB_PATH = prevDb;
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
      if (prevData === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = prevData;
    }

    return "PASS";
  },
};

registerUseCase(useCase);
