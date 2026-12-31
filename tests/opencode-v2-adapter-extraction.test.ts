import { describe, test, expect, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
import { setup } from "../src/opencode/v2";
import {
  addedTools,
  contextHook,
  currentHarness,
  makeContext,
  promptHook,
  queueEvent,
  SESSION_DIR,
  sessionCreateCalls,
  sessionPromptCalls,
  sessionRemoveCalls,
  setupTestEnv,
  teardownTestEnv,
  toolAfterHook,
  waitFor,
} from "./mocks/opencode-v2-harness";

// These tests pump async events through the v2 adapter harness; under a
// loaded CI runner the pump can lag. Bun's default per-test timeout is 5s
// with no margin for that (the 2026-11-03 fleet-contention CI reds). 90s =
// expected (ms-scale pump handling) x ~900 headroom, above the harness
// waitFor deadline so real hangs report the poll message.
setDefaultTimeout(90_000);

// The extraction child lifecycle on the v2 adapter: the zero-session-id
// end-to-end flows (parent idle -> child spawn -> fetch/ack via
// childToParent), the child's idle-time deletion, and the older-SDK floor
// for session.remove.

let cleanup: (() => Promise<void>) | undefined;

beforeEach(() => {
  setupTestEnv();
});

afterEach(async () => {
  if (cleanup) await cleanup();
  cleanup = undefined;
  await teardownTestEnv();
});

describe("opencode v2 adapter", () => {
  test("buffered tool entries get a derived title (v2 sends no title field)", async () => {
    cleanup = (await setup(makeContext() as any)) as () => Promise<void>;
    // v2's Tool.Result has no title: `output` is the typed output value.
    // The adapter derives the title from the tool name and args (same rule
    // as the MCP host path); a bash call's command text becomes the title.
    // The observable is the extraction payload the payload-fetch tool
    // serves: it lists each buffered entry's title.
    await toolAfterHook!({
      tool: "bash",
      sessionID: "ses_v2_title",
      input: { command: "mise run check" },
      status: "completed",
      result: { content: [{ type: "text", text: "all green" }] },
    });
    const payloadTool = addedTools.find((t) => t.name === "thatch_get_extraction_payload");
    expect(payloadTool).toBeDefined();
    // The v2 execute wraps (input, toolContext) - the host context carries
    // the session the buffer is keyed by.
    const result = await payloadTool!.execute({ limit: 20 }, { sessionID: "ses_v2_title", agent: "build" });
    // The tool returns { content: <the payload JSON string> } -
    // buildExtractionPayload's shape nested one level.
    const raw = typeof result === "string" ? result : (result as { content: string }).content;
    // The TITLE specifically pins deriveTitle's bash branch: the command
    // text also renders into the args field, so a substring assert on the
    // whole payload passes even with title derivation broken.
    expect(raw).not.toContain("No queued tool interactions");
    const parsed = JSON.parse(raw) as { interactions: { title: string }[] };
    expect(parsed.interactions.length).toBe(1);
    expect(parsed.interactions[0].title).toBe("mise run check");
  });

  test("v2 end-to-end: idle-triggered extraction child completes with zero session ids", async () => {
    // The whole opencode v2 lifecycle through the real adapter, with the
    // model passing NO session ids anywhere: parent work buffers -> parent
    // idle (session.execution.succeeded) creates the child via
    // sessionCreate with the parent's id in the create input (a true
    // subagent child; the eager childToParent set guards the gap before
    // the session.created event pumps)
    // -> the child fetches with no id (auto-resolves to the parent via
    // childToParent) -> the child acks with no id -> the parent's buffer is
    // drained. No prompt-hook injection ever carried an extraction nudge.
    const context = makeContext();
    cleanup = (await setup(context as any)) as () => Promise<void>;
    const fetchTool = addedTools.find((t) => t.name === "thatch_get_extraction_payload")!;
    expect(fetchTool).toBeDefined();

    await toolAfterHook!({
      tool: "bash",
      sessionID: "ses_v2_e2e",
      input: { command: "git log" },
      status: "completed",
      result: { content: "abc123 real work" },
    });

    // Parent idle: the plugin creates the extraction child itself, as a
    // true child (the create input carries the parent's session id).
    await queueEvent({
      type: "session.execution.succeeded",
      location: { directory: SESSION_DIR },
      data: { sessionID: "ses_v2_e2e" },
    });
    await waitFor("child created", () => sessionCreateCalls.length === 1);
    // The child was prompted with the parent's id interpolated by the
    // plugin - but the child below never uses it.
    await waitFor("child prompted", () => sessionPromptCalls.length >= 1);
    expect(sessionPromptCalls[0].text).toContain("thatch-fact-extractor");

    // The child fetches with NO session_id: the host supplies the child's
    // own id, and the provider retargets to the parent via childToParent.
    const served = await fetchTool.execute({}, { sessionID: "v2-test-child", agent: "general" });
    expect(String((served as any).content)).toContain("abc123");

    // The child acks with NO session_id: parentID is known, the claim
    // completes, and the parent's buffer is gone.
    await toolAfterHook!({
      tool: "thatch_extraction_done",
      sessionID: "v2-test-child",
      input: {},
      status: "completed",
      result: { content: "[acknowledged]" },
    });
    const drained = await fetchTool.execute({ session_id: "ses_v2_e2e" }, { sessionID: "ses_v2_other", agent: "general" });
    expect(String((drained as any).content)).not.toContain("abc123");

    // The prompt hook never injected an extraction nudge for the parent.
    const prompt = { text: "and now what" };
    await promptHook!({ sessionID: "ses_v2_e2e", messageID: "msg_e2e", prompt });
    const request = {
      sessionID: "ses_v2_e2e",
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "and now what" }] }],
    };
    await contextHook!(request);
    expect((request.messages[0].content as any[]).length).toBe(1);
  });

  test("v2 end-to-end: a model-dispatched sub-agent (info.parentID link) extracts with zero ids", async () => {
    // v2's session.created carries info.parentID for task-tool-dispatched
    // sub-agents (translateEvent). Such a child is linked in childToParent
    // the same way, so the auto-resolution and claim-scoped completion
    // cover it too - even though no plugin-side triggerExtraction created
    // it. Its memory write (not an ack) is the completion signal here.
    const context = makeContext();
    cleanup = (await setup(context as any)) as () => Promise<void>;
    const fetchTool = addedTools.find((t) => t.name === "thatch_get_extraction_payload")!;

    await toolAfterHook!({
      tool: "bash",
      sessionID: "ses_v2_task_parent",
      input: { command: "ls" },
      status: "completed",
      result: { content: "payload-xyz" },
    });
    await queueEvent({
      type: "session.created",
      location: { directory: SESSION_DIR },
      data: { sessionID: "ses_v2_task_child", info: { id: "ses_v2_task_child", parentID: "ses_v2_task_parent" } },
    });
    // The pump's handler is async: poll until the link is live, then fetch
    // with NO session_id - the child's own id retargets to the parent.
    let linked = "";
    const end = Date.now() + 5000;
    while (!linked.includes("payload-xyz")) {
      if (Date.now() > end) throw new Error("timed out waiting for: child linked");
      const r = await fetchTool.execute({}, { sessionID: "ses_v2_task_child", agent: "general" });
      linked = String((r as any).content);
      if (!linked.includes("payload-xyz")) await new Promise((res) => setTimeout(res, 25));
    }

    // Memory write in the linked child completes its claim.
    await toolAfterHook!({
      tool: "thatch_memory_remember",
      sessionID: "ses_v2_task_child",
      input: { label: "x", content: "y" },
      status: "completed",
      result: { content: "[saved]" },
    });
    const drained = await fetchTool.execute({ session_id: "ses_v2_task_parent" }, { sessionID: "ses_v2_other2", agent: "general" });
    expect(String((drained as any).content)).not.toContain("payload-xyz");
  });

  test("the extraction child's idle deletes it via session.remove on a current host", async () => {
    // The child deletion keeps the session picker clean on v2 (and `-c`
    // resume out of extraction children). finishExtractionChild drives it
    // from the child's idle event; the child routes through the
    // childSessions forwarding set (its events carry no location here).
    const context = makeContext();
    cleanup = (await setup(context as any)) as () => Promise<void>;
    await toolAfterHook!({
      tool: "bash",
      sessionID: "ses_v2_child_del",
      input: { command: "git log" },
      status: "completed",
      result: { content: "abc123 real work" },
    });
    await queueEvent({
      type: "session.execution.succeeded",
      location: { directory: SESSION_DIR },
      data: { sessionID: "ses_v2_child_del" },
    });
    await waitFor("extraction child created", () => sessionCreateCalls.length === 1);
    await queueEvent({ type: "session.execution.succeeded", data: { sessionID: "v2-test-child" } });
    await waitFor("child deleted", () => sessionRemoveCalls.length === 1);
    expect(sessionRemoveCalls[0]).toEqual({ sessionID: "v2-test-child" });
  });

  test("extraction child is a true child: native event linkage dedupes with the eager set", async () => {
    // The full lifecycle with the session.created event carrying the
    // parent natively (the server publishes info.parentID for a true
    // child, translateEvent maps it). The event's set and the eager set
    // in triggerExtraction write the same mapping - the observable
    // contract is exactly-once drain: the child's no-id fetch retargets
    // once, the ack completes the claim once, and nothing requeues (a
    // double-set that clobbered the snapshot would drain twice or leave
    // the buffer half-consumed).
    const context = makeContext();
    cleanup = (await setup(context as any)) as () => Promise<void>;
    const fetchTool = addedTools.find((t) => t.name === "thatch_get_extraction_payload")!;

    await toolAfterHook!({
      tool: "bash",
      sessionID: "ses_v2_native_link",
      input: { command: "git status" },
      status: "completed",
      result: { content: "native-link-work" },
    });
    await queueEvent({
      type: "session.execution.succeeded",
      location: { directory: SESSION_DIR },
      data: { sessionID: "ses_v2_native_link" },
    });
    await waitFor("child created", () => sessionCreateCalls.length === 1);
    expect(sessionCreateCalls[0].parentID).toBe("ses_v2_native_link");

    // The server's session.created for the created child, natively linked.
    await queueEvent({
      type: "session.created",
      location: { directory: SESSION_DIR },
      data: { sessionID: "v2-test-child", info: { id: "v2-test-child", parentID: "ses_v2_native_link" } },
    });
    await waitFor("child linked natively", () => sessionPromptCalls.length >= 1);

    const served = await fetchTool.execute({}, { sessionID: "v2-test-child", agent: "general" });
    expect(String((served as any).content)).toContain("native-link-work");

    await toolAfterHook!({
      tool: "thatch_extraction_done",
      sessionID: "v2-test-child",
      input: {},
      status: "completed",
      result: { content: "[acknowledged]" },
    });

    // Exactly-once: an explicit-id fetch for the parent now finds nothing
    // (the ack completed the claim; a duplicate linkage would have left
    // entries pending or requeued them).
    const drained = await fetchTool.execute(
      { session_id: "ses_v2_native_link" },
      { sessionID: "ses_v2_unrelated", agent: "general" },
    );
    expect(String((drained as any).content)).toContain("No queued tool interactions");

    // Negative assertion, house pattern (bounded settle, then expect no
    // change): a waitFor here would pass on the first poll and guard
    // nothing. Still exactly one child - the ack did not re-trigger.
    await new Promise((r) => setTimeout(r, 50));
    expect(sessionCreateCalls.length).toBe(1);
  });

  test("extraction child never appears in the parentID=null conversation list (server-semantics characterization)", async () => {
    // Characterization of the mobile/web conversation list against an
    // emulation of the server contract documented in
    // docs/plans/extraction-session-visibility.md: create stores
    // the session with parentID (replacing the passed location), and the
    // list endpoint with parentID=null returns only root, non-archived
    // sessions. The adapter's obligation is only the create input - the
    // test fails if the adapter ever stops sending parentID, because the
    // emulated list would then surface the child.
    const sessions = new Map<string, { id: string; parentID: string | null }>();
    const context = makeContext({
      create: async (input: any) => {
        const id = "v2-test-child";
        sessions.set(id, { id, parentID: input.parentID ?? null });
        return { id, parentID: input.parentID ?? null };
      },
      list: async (input: any) => {
        if (input.parentID === null) {
          const roots = [...sessions.values()].filter((s) => s.parentID === null);
          return { data: roots, cursor: {} };
        }
        return { data: [...sessions.values()], cursor: {} };
      },
    });
    cleanup = (await setup(context as any)) as () => Promise<void>;

    await toolAfterHook!({
      tool: "bash",
      sessionID: "ses_v2_list_shape",
      input: { command: "git log" },
      status: "completed",
      result: { content: "list-shape-work" },
    });
    await queueEvent({
      type: "session.execution.succeeded",
      location: { directory: SESSION_DIR },
      data: { sessionID: "ses_v2_list_shape" },
    });
    await waitFor("child created", () => sessionCreateCalls.length === 1);

    // The conversation-list query shape (SESSION_INDEX_PATH):
    // parentID=null, archived=false.
    const page = await currentHarness!.context.session.list({ parentID: null, archived: false });
    // Only the parent appears; the extraction child (parentID set) is
    // absent by construction. The parent itself was never registered in
    // the emulation (only created sessions are), so the page is empty -
    // the load-bearing assertion is the child's absence.
    const ids = page.data.map((s: { id: string }) => s.id);
    expect(ids).not.toContain("v2-test-child");
    expect(sessions.get("v2-test-child")!.parentID).toBe("ses_v2_list_shape");
  });
});
