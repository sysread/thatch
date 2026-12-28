import { registerUseCase, type UseCase, type QaContext } from "../runner";
import { setup as setupV2 } from "../../../src/opencode/v2";
import { makeV2Harness } from "../../mocks/v2-harness";
import { ThatchDB } from "../../../src/db";

/**
 * UC-173: the event-driven close-out wake - a stamped session-tab
 * subordinate's chat leave wakes its coordinator with one line, so the
 * coordinator closes the subordinate's tab and worktree immediately
 * instead of the close-out tail dropping off its stack under load (three
 * residue instances on 2026-12-28).
 *
 * Automatable: yes - the v2 harness boots the real adapter with a spawn
 * stamp on the subordinate's session.get, so the pinned surface is: the
 * explicit leave pushes exactly one waking close-out notice to the
 * stamped coordinator and deletes the durable chat_leave_wake row (no
 * double delivery by pickup), an already-left session wakes nobody, and a
 * STAMPLESS subordinate's leave wakes nobody (Claude Code / MCP sessions
 * never carry the stamp - their leaves are silent no-ops). The deferred
 * delivery (busy coordinator keeps the row for the coordinator-scoped
 * pickup) is pinned at the unit level in
 * tests/opencode-v2-adapter-caps.test.ts and
 * tests/state-persistence.test.ts.
 */

const WAKE_TEXT = "close out its tab and worktree";

/** Polls until fn() is true or the deadline passes - the UC runner has no
 *  waitFor of its own, and the wake is a fire-and-forget continuation. */
const waitFor = async (fn: () => boolean, timeoutMs = 15_000): Promise<boolean> => {
  const end = Date.now() + timeoutMs;
  while (!fn()) {
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
};

const useCase: UseCase = {
  name: "UC-173-event-driven-close-out-wake",
  preconditions: [
    "- The opencode v2 adapter (src/opencode/v2.ts) loadable with a mock promise context",
    "- An isolated fixture with THATCH_DB_PATH and XDG_CONFIG_HOME set",
  ].join("\n"),
  steps: [
    "1. Boot the v2 adapter with session.get returning the spawn stamp (thatch.coordinatorSessionID) for the subordinate session only.",
    "2. Register the subordinate in the chat roster, then call thatch_chat_unregister with its host identity.",
    "3. Verify the coordinator received exactly one waking close-out notice naming the subordinate, and the durable chat_leave_wake row is deleted after the push.",
    "4. Call chat_unregister again (already left) and verify no second wake.",
    "5. A stampless subordinate registers and leaves; verify no wake anywhere and no chat_leave_wake row.",
  ].join("\n"),
  expected: [
    "- A stamped subordinate's explicit leave wakes its stamped coordinator exactly once with the close-out line, and leaves no pickup row behind.",
    "- An already-left session and a stampless session wake nobody.",
  ].join("\n"),

  async run(ctx: QaContext) {
    const stampedSession = "ses_qa_173_sub";
    const coordinator = "ses_qa_173_coord";
    const harness = makeV2Harness(ctx.dir, {
      get: async (input: any) =>
        input?.sessionID === stampedSession
          ? { title: "subordinate", metadata: { thatch: { coordinatorSessionID: coordinator } } }
          : { title: "some title" },
    } as any);
    const prevDb = process.env.THATCH_DB_PATH;
    const prevXdg = process.env.XDG_CONFIG_HOME;
    const prevData = process.env.XDG_DATA_HOME;
    process.env.THATCH_DB_PATH = ctx.env.THATCH_DB_PATH;
    process.env.XDG_CONFIG_HOME = ctx.env.XDG_CONFIG_HOME;
    process.env.XDG_DATA_HOME = ctx.env.XDG_DATA_HOME;
    let dispose: (() => Promise<void>) | undefined;
    try {
      dispose = (await setupV2(harness.context as any)) as () => Promise<void>;
      const register = harness.addedTools.find((t) => t.name === "thatch_chat_register");
      const unregister = harness.addedTools.find((t) => t.name === "thatch_chat_unregister");
      if (!register || !unregister) {
        console.log("  FAIL: chat register/unregister tools not registered by the v2 adapter");
        return "FAIL";
      }

      // Step 2: the stamped subordinate registers and leaves.
      await register.execute({}, { sessionID: stampedSession, agent: "build" });
      const left = await unregister.execute({}, { sessionID: stampedSession, agent: "build" });
      const leftText = typeof left === "string" ? left : (left as any)?.content ?? "";
      if (!leftText.includes("[unregistered]")) {
        console.log(`  FAIL: the leave did not report success:\n${leftText}`);
        return "FAIL";
      }

      // Step 3: exactly one waking close-out notice to the coordinator.
      if (!(await waitFor(() =>
        harness.calls.synthetic.some((c: any) => c?.sessionID === coordinator && String(c?.text).includes(WAKE_TEXT)),
      ))) {
        console.log("  FAIL: timed out waiting for the close-out wake to the coordinator");
        return "FAIL";
      }
      const wakes = harness.calls.synthetic.filter((c: any) => c?.sessionID === coordinator && String(c?.text).includes(WAKE_TEXT));
      if (wakes.length !== 1) {
        console.log(`  FAIL: expected exactly one close-out wake, got ${wakes.length}`);
        return "FAIL";
      }
      if (!String(wakes[0]?.text).includes(stampedSession)) {
        console.log(`  FAIL: the wake does not name the leaving session:\n${wakes[0]?.text}`);
        return "FAIL";
      }
      if (wakes[0]?.resume !== undefined) {
        console.log("  FAIL: the wake must be a waking synthetic (no resume flag)");
        return "FAIL";
      }
      // The row is gone after the successful push - the pickup must not
      // re-deliver.
      const check = new ThatchDB(ctx.env.THATCH_DB_PATH);
      const rowAfter = check.runtimeStateAll().some((r) => r.kind === "chat_leave_wake" && r.sessionID === stampedSession);
      check.close();
      if (rowAfter) {
        console.log("  FAIL: the chat_leave_wake row survived a successful push (pickup would double-deliver)");
        return "FAIL";
      }

      // Step 4: an already-left session wakes nobody.
      const wakesBefore = harness.calls.synthetic.filter((c: any) => String(c?.text).includes(WAKE_TEXT)).length;
      const again = await unregister.execute({}, { sessionID: stampedSession, agent: "build" });
      const againText = typeof again === "string" ? again : (again as any)?.content ?? "";
      if (!againText.includes("You are not registered.")) {
        console.log(`  FAIL: the re-run did not report the already-left state:\n${againText}`);
        return "FAIL";
      }
      const wakesAfter = harness.calls.synthetic.filter((c: any) => String(c?.text).includes(WAKE_TEXT)).length;
      if (wakesAfter !== wakesBefore) {
        console.log(`  FAIL: the already-left re-run woke again (${wakesBefore} -> ${wakesAfter})`);
        return "FAIL";
      }

      // Step 5: a stampless subordinate's leave wakes nobody (the harness
      // get returns no metadata for any other session).
      const stampless = "ses_qa_173_stampless";
      await register.execute({}, { sessionID: stampless, agent: "build" });
      const left2 = await unregister.execute({}, { sessionID: stampless, agent: "build" });
      const left2Text = typeof left2 === "string" ? left2 : (left2 as any)?.content ?? "";
      if (!left2Text.includes("[unregistered]")) {
        console.log(`  FAIL: the stampless leave did not report success:\n${left2Text}`);
        return "FAIL";
      }
      await new Promise((r) => setTimeout(r, 300));
      const finalWakes = harness.calls.synthetic.filter((c: any) => String(c?.text).includes(WAKE_TEXT));
      if (finalWakes.length !== 1) {
        console.log(`  FAIL: expected only the stamped leave's wake, got ${finalWakes.length}`);
        return "FAIL";
      }
      const check2 = new ThatchDB(ctx.env.THATCH_DB_PATH);
      const stamplessRow = check2.runtimeStateAll().some((r) => r.kind === "chat_leave_wake" && r.sessionID === stampless);
      check2.close();
      if (stamplessRow) {
        console.log("  FAIL: a stampless leave placed a chat_leave_wake row");
        return "FAIL";
      }
      return "PASS";
    } finally {
      if (dispose) await dispose();
      process.env.THATCH_DB_PATH = prevDb;
      process.env.XDG_CONFIG_HOME = prevXdg;
      process.env.XDG_DATA_HOME = prevData;
    }
  },
};

registerUseCase(useCase);
