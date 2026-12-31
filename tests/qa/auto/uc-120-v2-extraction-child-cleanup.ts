import { registerUseCase, type UseCase, type QaContext } from "../runner";
import { setup as setupV2 } from "../../../src/opencode/v2";
import { makeV2Harness } from "../../mocks/v2-harness";

/**
 * UC-120: opencode v2 extraction-child cleanup (session.remove).
 *
 * Automatable: yes — drives the real v2 adapter with the shared mock
 * promise context (tests/mocks/v2-harness.ts): the parent's idle spawns the
 * extraction child, the child's idle finishes it, and the cleanup calls
 * session.remove on the promise domain (upstream #52387, a required typed
 * member since the v1 drop removed the runtime guard).
 */

const useCase: UseCase = {
  name: "UC-120-v2-extraction-child-cleanup",
  preconditions: [
    "- The opencode v2 adapter (src/opencode/v2.ts) loadable with a mock promise context",
    "- An isolated fixture with THATCH_DB_PATH and XDG_CONFIG_HOME set",
  ].join("\n"),
  steps: [
    "1. Load the v2 adapter. Buffer a real tool interaction for a parent session, then fire its idle: the adapter creates and prompts the extraction child (as a true subagent child - the create input carries the parent's session id).",
    "2. Fire the child's idle. Verify the cleanup called session.remove with the child's id (a completed extractor does not linger in the parent's subagent surface or the server's storage).",
  ].join("\n"),
  expected: [
    "- The extraction child's idle triggers session.remove({sessionID: childID}) - completed extraction children do not linger in the parent's subagent surface; and the create input carried the parent's session id.",
  ].join("\n"),

  async run(ctx: QaContext) {
    const v2wait = async (desc: string, fn: () => unknown): Promise<boolean> => {
      const end = Date.now() + 5000;
      while (!fn()) {
        if (Date.now() > end) {
          console.log(`  FAIL: timed out waiting for: ${desc}`);
          return false;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      return true;
    };
    const runLeg = async (): Promise<boolean> => {
      const harness = makeV2Harness(ctx.dir, { childID: "qa-120-child" });
      let dispose: (() => Promise<void>) | undefined;
      const prevXdg = process.env.XDG_CONFIG_HOME;
      const prevData = process.env.XDG_DATA_HOME;
      const prevDb = process.env.THATCH_DB_PATH;
      process.env.XDG_CONFIG_HOME = ctx.env.XDG_CONFIG_HOME;
      process.env.XDG_DATA_HOME = ctx.env.XDG_DATA_HOME;
      process.env.THATCH_DB_PATH = ctx.env.THATCH_DB_PATH;
      // XDG_DATA_HOME isolation is load-bearing here: the boot strand sweep
      // enumerates the opencode.db resolved from XDG_DATA_HOME, and with
      // the host's real db visible its corpse deletions would land in this
      // uc's session.remove recorder ahead of the child cleanup under
      // test. The fixture tree has no opencode.db, so the sweep no-ops.
      // (test.concurrent runs use cases in one process - env mutations leak
      // across concurrent legs, so the strand kill switch is NOT used
      // here; UC-123 is its only tester.)
      try {
        dispose = (await setupV2(harness.context as any)) as () => Promise<void>;
        // Buffer a real-work interaction so the parent's idle triggers the
        // direct-extraction child.
        await harness.toolAfter({
          tool: "bash",
          sessionID: "ses-qa-120-parent",
          input: { command: "git log" },
          status: "completed",
          result: { content: "abc123 real work" },
        });
        await harness.queue({
          type: "session.execution.succeeded",
          location: { directory: ctx.dir },
          data: { sessionID: "ses-qa-120-parent" },
        });
        if (!(await v2wait("extraction child created", () => harness.calls.create.length === 1))) return false;
        // The child is a true subagent child: the create input carries
        // the parent's session id (the QA-tier pin for the visibility
        // fix - the mobile/web conversation list filters parentID=null).
        if (harness.calls.create[0].parentID !== "ses-qa-120-parent") {
          console.log(`  FAIL: session.create should carry the parent's id, got ${JSON.stringify(harness.calls.create[0])}`);
          return false;
        }

        // The child's idle finishes the extraction child: metrics toast
        // (none - it wrote no memories), claim-scoped buffer completion,
        // map cleanup, and the session deletion under test. session.remove
        // is a required typed member since the v1 drop (the 2.2.5 pin
        // types it) - the older-SDK floor branch died with the guard.
        await harness.queue({ type: "session.execution.succeeded", data: { sessionID: "qa-120-child" } });
        if (!(await v2wait("child removed", () => harness.calls.remove.length === 1))) return false;
        if (harness.calls.remove[0].sessionID !== "qa-120-child") {
          console.log(`  FAIL: session.remove should carry the child's id, got ${JSON.stringify(harness.calls.remove)}`);
          return false;
        }
        return true;
      } finally {
        if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = prevXdg;
        if (prevData === undefined) delete process.env.XDG_DATA_HOME;
        else process.env.XDG_DATA_HOME = prevData;
        if (prevDb === undefined) delete process.env.THATCH_DB_PATH;
        else process.env.THATCH_DB_PATH = prevDb;
        await dispose?.();
      }
    };

    if (!(await runLeg())) return "FAIL";
    return "PASS";
  },
};

registerUseCase(useCase);
