import { registerUseCase, type UseCase, type QaContext } from "../runner";
import { ThatchDB } from "../../../src/db";
import { MockEmbeddingModel } from "../../mocks/embeddings";
import { TOOL_DEFS, type CoreContext } from "../../../src/tool-defs";

/**
 * UC-165: Host-enforced sub-agent chat_register rejection.
 *
 * Friction (nak coordination desk, relayed December 2026): the auto-
 * registration paths already skip sub-agent children, but the explicit
 * chat_register tool path did not - a dispatched sub-agent whose briefing
 * missed the prompt-level rule joined the directory, then its registration
 * lapsed mid-task and broke peers that messaged it. The tool now enforces
 * the top-level-only rule host-side. Automatable: yes - a CoreContext with
 * a wired isSubAgentSession predicate; no host, no network, no model.
 */

const useCase: UseCase = {
  name: "UC-165-subagent-register-rejection",
  preconditions: [
    "- An empty DB (the runner provisions a throwaway one); chat enabled by default.",
  ].join("\n"),
  steps: [
    "1. Register a session that the wired isSubAgentSession predicate reports as a sub-agent child.",
    "2. Confirm the refusal names the top-level-only rule and no roster row exists for the child.",
    "3. Register a top-level session through the same tool and predicate.",
    "4. Confirm a session with the predicate unwired (MCP/host-less shape) still registers.",
  ].join("\n"),
  expected: [
    "- The child's registration is refused with a one-line error naming the rule (sub-agent sessions must never register).",
    "- The refusal precedes any directory mutation: no registration row, no tombstone side effects.",
    "- The gate is host-wired only: without the predicate the tool cannot know parentage and behaves as before.",
  ].join("\n"),

  async run(ctx: QaContext) {
    const db = new ThatchDB(ctx.env.THATCH_DB_PATH);
    const model = new MockEmbeddingModel();
    const coreCtx: CoreContext = { db, model, defaultStore: "sysread/thatch" };
    const findTool = (name: string) => TOOL_DEFS.find((t) => t.name === name)!;
    const register = findTool("chat_register");

    try {
      // Step 1-2: the child is refused; the refusal is one line naming the
      // rule, and no row exists.
      const gated: CoreContext = { ...coreCtx, isSubAgentSession: (id) => id === "ses_uc165_child" };
      const refused = await register.execute({}, gated, { sessionID: "ses_uc165_child", agent: "build" });
      if (!refused.includes("Registration refused") || !refused.includes("sub-agent")) {
        console.log(`  FAIL: expected a refusal naming the sub-agent rule, got: ${refused}`);
        return "FAIL";
      }
      if (db.listChatSessions().some((r) => r.session_id === "ses_uc165_child")) {
        console.log("  FAIL: a refused sub-agent session must not appear in the roster");
        return "FAIL";
      }

      // Step 3: a top-level session registers through the same tool.
      const ok = await register.execute({}, gated, { sessionID: "ses_uc165_top", agent: "build" });
      if (!ok.startsWith("[registered]")) {
        console.log(`  FAIL: a top-level session must register normally, got: ${ok}`);
        return "FAIL";
      }

      // Step 4: without the wired predicate (hosts with no parentage
      // signal), registration behaves exactly as before.
      const unwired = await register.execute({}, coreCtx, { sessionID: "ses_uc165_unwired", agent: "build" });
      if (!unwired.startsWith("[registered]")) {
        console.log(`  FAIL: an unwired context must not gate registration, got: ${unwired}`);
        return "FAIL";
      }
      return "PASS";
    } finally {
      db.close();
    }
  },
};

registerUseCase(useCase);
