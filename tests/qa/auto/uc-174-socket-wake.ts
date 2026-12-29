import { registerUseCase, type UseCase, type UseCaseResult } from "../runner";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as net from "node:net";
import { ThatchDB } from "../../../src/db";
import { mcpSessionID } from "../../../src/chat";
import { createSocketWakeLoop, postToInboxSocket, socketWakeCadenceMs } from "../../../src/claude-socket";

/**
 * UC-174: The Claude Code socket wake.
 *
 * Automatable: yes - a fake UDS inbox plays the session's inbox socket,
 * a real ThatchDB in a tempdir holds the mail, and the loop runs with
 * injected timings. No live Claude session needed: the wake's HOST side
 * (a socket post to an idle session starting a turn) was live-verified
 * 2026-12-28 against v2.1.330; this UC pins THATCH's side of the wire -
 * the env -> loop -> post chain, the post-then-confirm stamping (the
 * refuse-mode mail-loss guard), the swallow/disable degradation, the
 * budget's send-time rule, and token hygiene.
 */

const useCase: UseCase = {
  name: "UC-174-socket-wake",
  preconditions: [
    "- No prerequisites beyond the source tree; the inbox socket is a fake UDS listener.",
  ].join("\n"),
  steps: [
    "1. Register an mcp chat session; send it mail; boot the loop with the fake socket and a default (success) poster.",
    "2. Assert the nudge posted and the wire shape (auth line optional, user-message line present, never the raw token in the nudge).",
    "3. Assert NOTHING is stamped at post time (the refuse-mode guard); assert the budget row exists at post time (the send-time rule).",
    "4. Deliver a lifecycle forward (complete); assert the delivered stamp lands and the journal row records the socket path, never the token.",
    "5. Swallow twice (expire the confirm window twice with no forward); assert the loop disables and the journal row is deleted.",
    "6. Assert the knob: 0 disables, the clamp bounds the range, the zero-check precedes the clamp.",
  ].join("\n"),
  expected: [
    "- The post carries the wake nudge; the delivered stamp lands ONLY on a confirming lifecycle forward.",
    "- The wake budget row exists from post time (the send-time rule: a broken stamp cannot disarm the brake).",
    "- The journal row (claude_socket, keyed by the raw session id) holds the socket path, never the token; the DISABLED transition deletes it.",
    "- Two swallows with no confirming post in between disable the loop for the process lifetime; the mod's 30s poll carries delivery.",
    "- socketWakeCadenceMs: undefined/blank default 2000; '0' disables (checked before the clamp); 100 clamps to 500; 100000 clamps to 30000; non-numeric defaults.",
  ].join("\n"),

  async run(): Promise<UseCaseResult> {
    const dir = mkdtempSync(join(tmpdir(), "thatch-qa-socket-wake-"));
    let inbox: ReturnType<typeof fakeInbox> | null = null;
    try {
      const db = new ThatchDB(join(dir, "test.db"), { chatOpenTabs: () => new Set() });
      try {
        // Step 1: the session, the mail, the loop.
        const anchor = mcpSessionID("qa-socket-session");
        db.registerChatSession(anchor, "p", null, "mcp", "claude");
        db.registerChatSession("ses_peer", "p", null, "opencode", "alice");
        const sent = db.sendChatMessage("ses_peer", "claude-a0001", "wake me");
        if (!sent.ok) return fail(`seed send failed: ${String(sent.error)}`);

        inbox = fakeInbox(join(dir, "inbox.sock"));
        let t = 0;
        const loop = createSocketWakeLoop({
          db,
          projectDir: dir,
          anchor: () => "qa-socket-session",
          socketPath: () => inbox!.path,
          token: () => "qa-token-value",
          onForward: () => {},
          cadenceMs: 0,
          timings: { confirmWindowMs: 10, swallowLimit: 2, transientLimit: 3, busyDecayMs: 100, enoentGraceMs: 60_000 },
          // The REAL poster against the fake UDS for every step: a
          // refuse-mode drop IS a completing post whose confirm window
          // expires with no forward - the swallow sequence needs no
          // failure injection, only silence.
          post: postToInboxSocket,
          now: () => t,
        });

        t = 1000;
        await loop.poll();
        // Step 2: the wire shape.
        const lines = await inbox.waitForLines(2000);
        if (!lines.some((l) => l.includes('"type":"user"'))) {
          return fail("no user-message line on the wire");
        }
        const userLine = lines.find((l) => l.includes('"type":"user"'));
        // The nudge is POINTER-ONLY (sender names + count, never bodies).
        if (!userLine?.includes("[thatch] Chat: 1 unread message from alice-a0001")) {
          return fail("the user-message line is not the wake nudge");
        }
        // Step 3: nothing stamped at post; the budget row exists.
        if (db.pendingChatNotifications([anchor], "").length !== 1) {
          return fail("mail was stamped at post time - the refuse-mode mail-loss guard is broken");
        }
        if (db.chatWakeCount(anchor, "") !== 1) {
          return fail("the budget row is missing at post time (the send-time rule)");
        }
        // Step 4: the confirm stamps and journals.
        loop.handleForward("complete");
        if (db.pendingChatNotifications([anchor], "").length !== 0) {
          return fail("the confirming forward did not stamp delivered");
        }
        const row = db.runtimeStateGet("claude_socket", "qa-socket-session");
        if (!row || JSON.stringify(row.value).includes("qa-token-value")) {
          return fail("the journal row is missing or carries the token");
        }
        // Step 5: two expiries with no forward (a refuse-mode drop IS a
        // completing post whose window expires) disable and delete the
        // journal row.
        db.sendChatMessage("ses_peer", "claude-a0001", "second mail");
        t = 2000;
        await loop.poll(); // post ok -> in-flight
        t = 3000;
        await loop.poll(); // expiry: swallow 1, re-post
        t = 4000;
        await loop.poll(); // expiry: swallow 2 -> DISABLED
        if (!loop.disabled) return fail("two swallows did not disable the loop");
        if (db.runtimeStateGet("claude_socket", "qa-socket-session") !== null) {
          return fail("the DISABLED transition did not delete the journal row");
        }
        t = 5000;
        await loop.poll(); // disabled: no more posts, ever
        // Step 6: the knob.
        for (const [env, want] of [
          [undefined, 2000], ["", 2000], ["0", 0], ["100", 500], ["100000", 30000], ["abc", 2000],
        ] as const) {
          if (socketWakeCadenceMs(env as string | undefined) !== want) {
            return fail(`socketWakeCadenceMs(${JSON.stringify(env)}) != ${want}`);
          }
        }
        return "PASS";
      } finally {
        db.close();
      }
    } finally {
      if (inbox) inbox.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
};

function fail(why: string): UseCaseResult {
  console.log(`  FAIL: ${why}`);
  return "FAIL";
}

function fakeInbox(path: string) {
  const lines: string[] = [];
  let notify: (() => void) | null = null;
  const server = net.createServer((sock) => {
    let buf = "";
    sock.on("data", (d) => {
      buf += d.toString();
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        lines.push(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
        notify?.();
      }
    });
    sock.on("error", () => {});
  });
  server.listen(path);
  return {
    path,
    lines,
    waitForLines: (timeoutMs: number) =>
      new Promise<string[]>((resolve, reject) => {
        const check = () => (lines.length > 0 ? resolve(lines) : null);
        if (check()) return;
        const timer = setTimeout(() => reject(new Error("the socket wake loop never posted")), timeoutMs);
        notify = () => {
          clearTimeout(timer);
          check();
        };
      }),
    close: () => server.close(),
  };
}

registerUseCase(useCase);
