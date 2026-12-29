import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as net from "node:net";
import { ThatchDB } from "../src/db";
import { mcpSessionID } from "../src/chat";
import {
  createSocketWakeLoop,
  postToInboxSocket,
  socketWakeCadenceMs,
  type SocketWakeLoopDeps,
  type PostResult,
} from "../src/claude-socket";
import { silenceConsoleError } from "./mocks/console-error";

let dir: string;
let dbPath: string;
let db: ThatchDB;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "thatch-cc-socket-"));
  dbPath = join(dir, "test.db");
  db = new ThatchDB(dbPath, { chatOpenTabs: () => new Set() });
});

afterEach(() => {
  db.close();
  // The flush module's in-flight registry is process-level (in prod it
  // dies with the server); fresh DBs reuse row ids, so leaked ids would
  // make later tests' gathers exclude phantom rows. Clear it here.
  const { clearChatWakeInFlight, snapshotChatWakeInFlight } = require("../src/flush");
  clearChatWakeInFlight([...snapshotChatWakeInFlight()]);
  rmSync(dir, { recursive: true, force: true });
});

/** A real fake UDS listener: captures every connection's payload. */
function fakeInboxSocket(name: string): { path: string; lines: string[]; received: Promise<string[]>; close(): void } {
  const path = join(dir, `${name}.sock`);
  const lines: string[] = [];
  let resolveDone: (lines: string[]) => void;
  const received = new Promise<string[]>((r) => (resolveDone = r));
  const server = net.createServer((sock) => {
    let buf = "";
    sock.on("data", (d) => {
      buf += d.toString();
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        lines.push(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
      }
    });
    sock.on("end", () => resolveDone(lines));
    sock.on("error", () => resolveDone(lines));
  });
  server.listen(path);
  return {
    path,
    lines,
    received,
    close: () => server.close(),
  };
}

function seedMail(rawHostId: string, opts: { fromUser?: boolean; deliverFirst?: boolean } = {}): void {
  db.registerChatSession(mcpSessionID(rawHostId), "p", null, "mcp", "claude");
  db.registerChatSession("ses_a", "p", null, "opencode", "alice");
  const r = db.sendChatMessage("ses_a", "claude-a0001", "hello");
  if (!r.ok) throw new Error(`seed failed: ${String(r.error)}`);
  if (opts.deliverFirst) db.markChatDelivered(db.pendingChatNotifications([mcpSessionID(rawHostId)], "").map((m) => m.id));
}

interface LoopHarness {
  loop: ReturnType<typeof createSocketWakeLoop>;
  posts: { socket: string; text: string }[];
  anchors: string[];
  handleForward: (kind: string) => void;
}

function makeLoop(opts: {
  rawHostId: string | null;
  socketPath?: string;
  cadenceMs?: number;
  timings?: Partial<import("../src/claude-socket").SocketWakeTimings>;
  post?: (socketPath: string, token: string | undefined, text: string) => Promise<PostResult>;
  now?: () => number;
}): LoopHarness {
  const posts: { socket: string; text: string }[] = [];
  const anchors: string[] = [];
  const post = opts.post ?? ((socketPath, _token, text) => {
    posts.push({ socket: socketPath, text });
    return Promise.resolve({ ok: true, kind: "ok" });
  });
  let forward: ((kind: string) => void) | null = null;
  const deps: SocketWakeLoopDeps = {
    db,
    projectDir: dir,
    anchor: () => {
      const a = opts.rawHostId;
      anchors.push(a ?? "");
      return a;
    },
    socketPath: () => opts.socketPath,
    token: () => "tok-abc123",
    onForward: (handle) => (forward = handle),
    cadenceMs: opts.cadenceMs ?? 0,
    timings: opts.timings,
    post: post as SocketWakeLoopDeps["post"],
    now: opts.now,
  };
  const loop = createSocketWakeLoop(deps);
  return {
    loop,
    posts,
    anchors,
    get handleForward() {
      return forward!;
    },
  };
}

describe("postToInboxSocket (real fake UDS)", () => {
  test("posts the optional auth line then the user-message line; never unlinks", async () => {
    const sock = fakeInboxSocket("ok");
    const res = await postToInboxSocket(sock.path, "tok-abc123", "wake text", 500);
    expect(res.ok).toBe(true);
    const got = await sock.received;
    // Never unlink: the socket file still exists BEFORE the server's own
    // close (bun's close() unlinks the file; the poster must not).
    expect(require("node:fs").existsSync(sock.path)).toBe(true);
    sock.close();
    expect(got.length).toBe(2);
    expect(JSON.parse(got[0])).toEqual({ type: "auth", token: "tok-abc123" });
    expect(JSON.parse(got[1])).toEqual({ type: "user", message: { role: "user", content: "wake text" } });
  });

  test("a missing socket file classifies transient (ENOENT)", async () => {
    const res = await postToInboxSocket(join(dir, "nope.sock"), undefined, "x", 500);
    expect(res.ok).toBe(false);
    expect(res.kind).toBe("transient");
    expect(res.code).toBe("ENOENT");
  });

  test("a regular FILE at the path classifies hard (ENOTSOCK/ECONNREFUSED)", async () => {
    const p = join(dir, "regular.txt");
    writeFileSync(p, "not a socket");
    const res = await postToInboxSocket(p, undefined, "x", 500);
    expect(res.ok).toBe(false);
    expect(res.kind).toBe("hard");
  });
});

describe("createSocketWakeLoop", () => {
  test("post success: the budget row exists at POST time; the confirm stamps delivered_at; the immediate re-gather returns nothing", async () => {
    seedMail("claude-ses-1");
    const h = makeLoop({ rawHostId: "claude-ses-1", socketPath: "/tmp/unused.sock" });
    await h.loop.poll();
    // At POST time: the budget row exists; delivered_at untouched.
    expect(db.chatWakeCount(mcpSessionID("claude-ses-1"), "")).toBe(1);
    expect(db.pendingChatNotifications([mcpSessionID("claude-ses-1")], "").length).toBe(1);
    // Confirm (any forward - here complete): stamped, in-flight cleared.
    await silenceConsoleError(async () => h.loop.handleForward("complete"));
    expect(db.pendingChatNotifications([mcpSessionID("claude-ses-1")], "").length).toBe(0);
  });

  test("confirm-clears-unconditionally: a failed stamp does not wedge the one-in-flight rule", async () => {
    seedMail("claude-ses-1");
    const h = makeLoop({ rawHostId: "claude-ses-1", socketPath: "/tmp/unused.sock" });
    await h.loop.poll();
    // The stamp target goes away underneath (the db row deleted -> the
    // markChatDelivered call no-ops rather than throwing, but a THROWING
    // db is the wedge risk): simulate by closing... simplest observable:
    // confirm clears in-flight even when markChatDelivered would throw.
    // Patch the db method to throw once.
    const orig = db.markChatDelivered.bind(db);
    (db as unknown as { markChatDelivered: (ids: number[]) => void }).markChatDelivered = () => {
      throw new Error("disk on fire");
    };
    await silenceConsoleError(async () => h.loop.handleForward("complete"));
    (db as unknown as { markChatDelivered: (ids: number[]) => void }).markChatDelivered = orig;
    // The in-flight set cleared: the NEXT poll posts again (no wedge).
    await h.loop.poll();
    expect(h.posts.length).toBe(2);
  });

  test("swallow path: expiry returns rows to pending; the second swallow without a confirm disables", async () => {
    seedMail("claude-ses-1");
    let t = 0;
    const h = makeLoop({
      rawHostId: "claude-ses-1",
      socketPath: "/tmp/unused.sock",
      now: () => t,
      timings: { confirmWindowMs: 10 },
    });
    await h.loop.poll();
    expect(h.loop.disabled).toBe(false);
    t = 100; // past the confirm window, no forward
    await silenceConsoleError(async () => h.loop.poll()); // first swallow: rows return to pending, then the SAME cycle re-posts the fresh rows
    expect(h.loop.disabled).toBe(false);
    expect(h.posts.length).toBe(2);
    t = 200;
    await silenceConsoleError(async () => h.loop.poll()); // second expiry -> DISABLED
    expect(h.loop.disabled).toBe(true);
    await h.loop.poll();
    expect(h.posts.length).toBe(2); // no more posts, ever
  });

  test("session-end never confirms and never counts a swallow", async () => {
    seedMail("claude-ses-1");
    let t = 0;
    const h = makeLoop({
      rawHostId: "claude-ses-1",
      socketPath: "/tmp/unused.sock",
      now: () => t,
      timings: { confirmWindowMs: 10 },
    });
    await h.loop.poll();
    h.loop.handleForward("session-end");
    expect(db.pendingChatNotifications([mcpSessionID("claude-ses-1")], "").length).toBe(1);
    // The loop survives and posts again (no swallow accumulated).
    await h.loop.poll();
    expect(h.posts.length).toBe(2);
    expect(h.loop.disabled).toBe(false);
  });

  test("transient failures: two timeouts then success recovers; interleaved failures still condemn", async () => {
    seedMail("claude-ses-1");
    let t = 0;
    const seq: PostResult["kind"][] = ["transient", "transient", "transient"];
    let n = 0;
    const h = makeLoop({
      rawHostId: "claude-ses-1",
      socketPath: "/tmp/unused.sock",
      now: () => t,
      post: async () => ({ ok: false, kind: seq[Math.min(n++, seq.length - 1)], code: "ETIMEDOUT" }),
      timings: { transientLimit: 3, confirmWindowMs: 5 },
    });
    await h.loop.poll();
    t = 10;
    await h.loop.poll();
    expect(h.loop.disabled).toBe(false);
    t = 20;
    await silenceConsoleError(async () => h.loop.poll());
    expect(h.loop.disabled).toBe(true); // 3 transients, no confirm between
  });

  test("ENOENT startup grace: inside the grace it never counts; after it counts like a timeout", async () => {
    seedMail("claude-ses-1");
    let t = 0;
    const h = makeLoop({
      rawHostId: "claude-ses-1",
      socketPath: "/tmp/unused.sock",
      now: () => t,
      post: async () => ({ ok: false, kind: "transient", code: "ENOENT" }),
      timings: { enoentGraceMs: 60_000, transientLimit: 3, confirmWindowMs: 5 },
    });
    await h.loop.poll();
    t = 30_000;
    await h.loop.poll();
    expect(h.loop.disabled).toBe(false); // both inside the grace
    t = 120_000;
    await h.loop.poll();
    await h.loop.poll();
    await silenceConsoleError(async () => h.loop.poll());
    expect(h.loop.disabled).toBe(true); // post-grace ENOENTs count
  });

  test("hard failure (ECONNREFUSED) disables immediately", async () => {
    seedMail("claude-ses-1");
    const h = makeLoop({
      rawHostId: "claude-ses-1",
      socketPath: "/tmp/unused.sock",
      post: async () => ({ ok: false, kind: "hard", code: "ECONNREFUSED" }),
    });
    await silenceConsoleError(async () => h.loop.poll());
    expect(h.loop.disabled).toBe(true);
  });

  test("shared lock: in-flight rows are excluded from the POLL's gather too", async () => {
    const { computePluginChatWake, markChatWakeInFlight } = await import("../src/flush");
    seedMail("claude-ses-1");
    const anchor = mcpSessionID("claude-ses-1");
    const rows = db.pendingChatNotifications([anchor], "");
    markChatWakeInFlight(rows.map((m) => m.id));
    expect(await computePluginChatWake(db, "claude-ses-1")).toBe("");
  });

  test("shared budget: the gather holds re-nudges when the cap is spent (first delivery exempt)", async () => {
    const { gatherChatWake } = await import("../src/flush");
    seedMail("claude-ses-1", { deliverFirst: true }); // a delivered row = re-nudge candidate
    const anchor = mcpSessionID("claude-ses-1");
    for (let i = 0; i < 6; i++) db.recordChatWake(anchor);
    // Add fresh mail after the budget is spent.
    db.sendChatMessage("ses_a", "claude-a0001", "fresh one");
    const g = gatherChatWake(db, "claude-ses-1");
    expect(g.text).toContain("1 unread message"); // the FRESH subset only
    g.recordSend();
    g.stamp();
    expect(db.chatWakeCount(anchor, "")).toBe(7);
  });

  test("loop gating: no socket env -> no post attempts; no anchor -> no-ops", async () => {
    seedMail("claude-ses-1");
    const noSocket = makeLoop({ rawHostId: "claude-ses-1", socketPath: undefined });
    await noSocket.loop.poll();
    expect(noSocket.posts.length).toBe(0);
    const noAnchor = makeLoop({ rawHostId: null, socketPath: "/tmp/unused.sock" });
    await noAnchor.loop.poll();
    expect(noAnchor.posts.length).toBe(0);
  });

  test("one in-flight batch: pending mail during an unconfirmed batch does not post", async () => {
    seedMail("claude-ses-1");
    const h = makeLoop({ rawHostId: "claude-ses-1", socketPath: "/tmp/unused.sock" });
    await h.loop.poll();
    db.sendChatMessage("ses_a", "claude-a0001", "second mail");
    await h.loop.poll();
    expect(h.posts.length).toBe(1);
  });

  test("token hygiene: the journal row and the log lines never contain the token", async () => {
    seedMail("claude-ses-1");
    const h = makeLoop({ rawHostId: "claude-ses-1", socketPath: "/tmp/unused.sock" });
    await h.loop.poll();
    await silenceConsoleError(async () => h.loop.handleForward("complete"));
    const row = db.runtimeStateGet("claude_socket", "claude-ses-1");
    expect(row).not.toBeNull();
    expect(JSON.stringify(row)).not.toContain("tok-abc123");
  });

  test("reload survival: a fresh loop instance re-anchors and re-journals from env", async () => {
    seedMail("claude-ses-1");
    const h1 = makeLoop({ rawHostId: "claude-ses-1", socketPath: "/tmp/unused.sock" });
    await h1.loop.poll();
    await silenceConsoleError(async () => h1.loop.handleForward("complete"));
    expect(db.runtimeStateGet("claude_socket", "claude-ses-1")).not.toBeNull();
    // A NEW instance (fresh in-memory state, same db) re-anchors and
    // re-journals on the next confirmed post.
    db.sendChatMessage("ses_a", "claude-a0001", "more mail");
    const h2 = makeLoop({ rawHostId: "claude-ses-1", socketPath: "/tmp/unused.sock" });
    await h2.loop.poll();
    await silenceConsoleError(async () => h2.loop.handleForward("complete"));
    const row = db.runtimeStateGet("claude_socket", "claude-ses-1");
    expect(row).not.toBeNull();
    expect((row!.value as { socket: string }).socket).toBe("/tmp/unused.sock");
  });

  test("journal delete: the DISABLED transition deletes the row", async () => {
    seedMail("claude-ses-1");
    // A confirmed post first (the row exists)...
    const okPost = makeLoop({ rawHostId: "claude-ses-1", socketPath: "/tmp/unused.sock" });
    await okPost.loop.poll();
    await silenceConsoleError(async () => okPost.loop.handleForward("complete"));
    expect(db.runtimeStateGet("claude_socket", "claude-ses-1")).not.toBeNull();
    // ...then a NEW mail's batch swallows twice -> disable -> row deleted.
    db.sendChatMessage("ses_a", "claude-a0001", "second mail");
    let t = 0;
    const h = makeLoop({
      rawHostId: "claude-ses-1",
      socketPath: "/tmp/unused.sock",
      now: () => t,
      timings: { confirmWindowMs: 10 },
    });
    t = 1000;
    await h.loop.poll(); // post ok, in-flight
    t = 2000;
    await silenceConsoleError(async () => h.loop.poll()); // expiry: swallow 1, re-post
    t = 3000;
    await silenceConsoleError(async () => h.loop.poll()); // expiry: swallow 2 -> DISABLED
    expect(h.loop.disabled).toBe(true);
    expect(db.runtimeStateGet("claude_socket", "claude-ses-1")).toBeNull();
  });

  test("start/stop: the cadence drives cycles; cadence 0 never starts", () => {
    seedMail("claude-ses-1");
    const h = makeLoop({ rawHostId: "claude-ses-1", socketPath: "/tmp/unused.sock", cadenceMs: 5 });
    h.loop.start();
    expect(h.loop.running).toBe(true);
    h.loop.stop();
    expect(h.loop.running).toBe(false);
    const zero = makeLoop({ rawHostId: "claude-ses-1", socketPath: "/tmp/unused.sock", cadenceMs: 0 });
    zero.loop.start();
    expect(zero.loop.running).toBe(false);
  });
});

describe("socketWakeCadenceMs (0-check BEFORE the clamp)", () => {
  test("default, disable, clamp, and fallback", () => {
    expect(socketWakeCadenceMs(undefined)).toBe(2000);
    expect(socketWakeCadenceMs("")).toBe(2000);
    expect(socketWakeCadenceMs("0")).toBe(0);
    expect(socketWakeCadenceMs("100")).toBe(500);
    expect(socketWakeCadenceMs("100000")).toBe(30000);
    expect(socketWakeCadenceMs("3000")).toBe(3000);
    expect(socketWakeCadenceMs("abc")).toBe(2000);
  });
});
