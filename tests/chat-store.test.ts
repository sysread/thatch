import { describe, test, expect, beforeEach, afterEach, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { ThatchDB } from "../src/db";
import { MockEmbeddingModel } from "./mocks/embeddings";
import { nowIso, isoMinutesAgo as cutoffAgo, NAME_CHARSET, slugifyTitle, isDefaultSessionTitle, humanAge, renderChatParticipant, CHAT_CLI_SENDER, cliBroadcastFrame, sanitizeCliSenderName, matchesHostSessionID, buildChatRosterJsonRow, mcpSessionID, renderBroadcastReport, type ChatSessionRow } from "../src/chat";
import { CHAT_NAME_POOL } from "../src/chat-names";
import { TOOL_DEFS } from "../src/tool-defs";
import { makeChatDbFixture, disposeChatDbFixture, makeReg } from "./mocks/chat-harness";

let dbDir: string;
let dbPath: string;
let db: ThatchDB;
// A second, raw connection for fixture surgery: aging timestamps and other
// row-level manipulation the public API deliberately does not expose.
let raw: Database;
// Open-tab fixture for the broadcast/liveness surfaces. null = "every
// registered session has a tab" (preserves the pre-tab-signal pins); a
// test replaces it with an explicit set to exercise the open/recent split.
let openTabsFixture: ReadonlySet<string> | null;

beforeEach(() => {
  openTabsFixture = null;
  ({ dbDir, dbPath, db, raw } = makeChatDbFixture(
    () => openTabsFixture ?? new Set(db.listChatSessions().map((r) => r.session_id)),
  ));
});

afterEach(() => {
  disposeChatDbFixture({ dbDir, dbPath, db, raw, openTabsFixture });
});

const ISO_SECOND = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

const reg = makeReg(() => db);

describe("ChatStore via ThatchDB", () => {
  test("register assigns a slug-counter name and creates the directory row", () => {
    const result = reg("ses_a", "alice", "acme/widgets");
    expect(result.name).toBe("alice-a0001");
    const rows = db.listChatSessions();
    expect(rows.length).toBe(1);
    expect(rows[0].name).toBe("alice-a0001");
    expect(rows[0].session_id).toBe("ses_a");
    expect(rows[0].project).toBe("acme/widgets");
    expect(rows[0].registered_at).toMatch(ISO_SECOND);
    expect(rows[0].last_seen).toMatch(ISO_SECOND);
    expect(nowIso()).toMatch(ISO_SECOND);
    // The row is marked auto: the TTL prune and the title-topic refresh
    // only ever touch auto rows.
    const auto = raw.query("SELECT auto FROM chat_sessions WHERE session_id = 'ses_a'").get() as any;
    expect(auto.auto).toBe(1);
  });

  test("a title-less registration draws a pool slug as the base", () => {
    const result = reg("ses_a");
    // The name is <slug-of-a-pool-name>-<counter>: lowercase, hyphenated.
    const base = result.name.replace(/-[0-9a-f]{5}$/, "");
    expect(result.name).toMatch(/^[\p{L}\p{N}-]+-[0-9a-f]{5}$/u);
    // Membership must go through the production slugifier: pool names with
    // apostrophes (K'Vir, K'Leth, B'Etor) slug lossily, and a hand-rolled
    // lowercase-and-hyphenate check disagrees on exactly those draws.
    expect(CHAT_NAME_POOL.map((n) => slugifyTitle(n))).toContain(base);
  });

  test("the same base handed to two sessions yields distinct counters", () => {
    const a = reg("ses_a", "fix-auth");
    const b = reg("ses_b", "fix-auth");
    expect(a.name).toBe("fix-auth-a0001");
    expect(b.name).toBe("fix-auth-a0002");
  });

  test("a decimal-era handle is never reissued: hex renders are letter-initial", () => {
    // The format-switch invariant: decimal-era suffixes were all digits and
    // hex renders start with [a-f], so a new mint can never textually equal
    // a retired decimal handle - including one whose name claim persists.
    raw.run("INSERT INTO chat_name_claims (name, session_id) VALUES ('fix-auth-00050', 'ses_decimal')");
    const a = reg("ses_a", "fix-auth");
    expect(a.name).toBe("fix-auth-a0001");
    // The decimal-era claim is untouched: its owner can still reclaim it.
    const claim = raw.query("SELECT session_id FROM chat_name_claims WHERE name = 'fix-auth-00050'").get() as any;
    expect(claim.session_id).toBe("ses_decimal");
  });

  test("a decimal-era legacy row does not collide with new mints", () => {
    raw.run("INSERT INTO chat_sessions (session_id, name, project, host_kind, auto) VALUES ('ses_legacy', 'fix-auth-00001', 'p', 'opencode', 0)");
    const a = reg("ses_a", "fix-auth");
    expect(a.name).toBe("fix-auth-a0001");
    expect(db.findChatSession("ses_legacy")?.name).toBe("fix-auth-00001");
  });

  test("a legacy row holding a drawn name makes the next draw bump the counter", () => {
    // The collision path: a manual/legacy row (pre-assignment claim) already
    // owns "fix-auth-a0001". Assignment must skip past it, not fail.
    raw.run("INSERT INTO chat_sessions (session_id, name, project, host_kind, auto) VALUES ('ses_legacy', 'fix-auth-a0001', 'p', 'opencode', 0)");
    const a = reg("ses_a", "fix-auth");
    expect(a.name).toBe("fix-auth-a0002");
    // The legacy row is untouched.
    expect(db.findChatSession("ses_legacy")?.name).toBe("fix-auth-a0001");
  });

  test("pruning an auto row never reissues its name; counters only grow", () => {
    const a = reg("ses_a", "fix-auth");
    expect(a.name).toBe("fix-auth-a0001");
    // Age the row past the TTL and prune.
    raw.run("UPDATE chat_sessions SET last_seen = '2020-01-01T00:00:00Z'");
    expect(db.pruneStaleChatAuto("2026-01-01T00:00:00Z")).toBe(1);
    expect(db.findChatSession("ses_a")).toBeNull();
    // A new session with the same base gets the NEXT number, never 1 again.
    const b = reg("ses_b", "fix-auth");
    expect(b.name).toBe("fix-auth-a0002");
  });

  test("prune removes dead mail addressed to pruned sessions, keeps history", () => {
    reg("ses_a", "alice");
    reg("ses_b", "bob");
    reg("ses_ghost", "ghost");
    // Mail a -> b: read (history, kept). Mail a -> ghost: unread and the
    // recipient is about to be pruned (dead mail). Mail a -> b unread:
    // recipient stays registered, so it is kept.
    db.sendChatMessage("ses_a", "bob-a0001", "read already");
    db.readChatMessages("ses_b");
    db.sendChatMessage("ses_a", "ghost-a0001", "nobody will read this");
    db.sendChatMessage("ses_a", "bob-a0001", "still unread");
    raw.run("UPDATE chat_messages SET created_at = '2020-01-01T00:00:00Z'");
    // Age only the ghost: the live sessions keep fresh last_seen stamps, so
    // a fixed cutoff prunes exactly one row regardless of clock timing.
    raw.run("UPDATE chat_sessions SET last_seen = '2020-01-01T00:00:00Z' WHERE session_id = 'ses_ghost'");
    db.pruneStaleChatAuto("2026-01-01T00:00:00Z");
    expect(db.findChatSession("ses_ghost")).toBeNull();
    // The live sessions survive: only the ghost crosses the fixed cutoff.
    expect(db.findChatSession("ses_a")).not.toBeNull();
    const dead = raw.query("SELECT COUNT(*) AS n FROM chat_messages WHERE body = 'nobody will read this'").get() as any;
    expect(dead.n).toBe(0);
    // Read history and live-recipient mail survive.
    expect(db.unreadChatCount("ses_b")).toBe(1);
    expect(db.readChatMessages("ses_b").map((m) => m.body)).toEqual(["still unread"]);
  });

  test("topics are optional, sanitized to one roster line, and set at registration", () => {
    // Omitted: no topic.
    expect(reg("ses_a", "alice").topic).toBeNull();
    // Registration-time topic: cleaned and capped. (Re-registering ignores
    // the topic argument - only the auto path sets topics, and refresh
    // updates them.)
    expect(reg("ses_b", "bob", "p", "QAing the release").topic).toBe("QAing the release");
    expect(db.findChatSession("bob-a0001")?.topic).toBe("QAing the release");
    const dirty = reg("ses_c", "carol", "p", "  multi\nline   topic  that runs far past the eighty character limit for topics ");
    expect(dirty.topic).toBe("multi line topic that runs far past the eighty character limit for topics");
    const long = reg("ses_d", "dave", "p", "x".repeat(200));
    expect(long.topic?.length).toBe(80);
    // Re-register (ensure path) keeps the existing topic; refreshAutoTopic
    // is the only writer for auto rows.
    expect(reg("ses_b", "bob").topic).toBe("QAing the release");
    expect(db.findChatSession("bob-a0001")?.topic).toBe("QAing the release");
  });

  test("refreshAutoTopic updates auto rows only", () => {
    reg("ses_a", "alice", "p", "old title");
    // A legacy manual row: auto=0, model-set topic.
    raw.run("INSERT INTO chat_sessions (session_id, name, project, host_kind, auto, topic) VALUES ('ses_legacy', 'landru', 'p', 'opencode', 0, 'user topic')");
    db.refreshChatTopic("ses_a", "new title from autotitler");
    db.refreshChatTopic("ses_legacy", "sneaky title");
    expect(db.findChatSession("alice-a0001")?.topic).toBe("new title from autotitler");
    expect(db.findChatSession("ses_legacy")?.topic).toBe("user topic");
    // An empty title never blanks a topic.
    db.refreshChatTopic("ses_a", "   ");
    expect(db.findChatSession("alice-a0001")?.topic).toBe("new title from autotitler");
  });

  test("generated names satisfy the charset and never shadow session IDs", () => {
    const a = reg("ses_a", "fix auth");
    expect(NAME_CHARSET.test(a.name)).toBe(true);
    // Underscores matter for a different reason: find() resolves
    // name-first, and opencode session IDs contain underscores - a legal
    // display name with an underscore could shadow an ID.
    expect(a.name).not.toContain("_");
  });

  test("re-registering is idempotent and keeps the assigned name", () => {
    const first = reg("ses_a", "alice");
    const again = reg("ses_a", "alice");
    expect(again.name).toBe(first.name);
    expect(db.listChatSessions().length).toBe(1);
  });

  test("find resolves by name or session id; misses return null", () => {
    reg("ses_a", "alice");
    expect(db.findChatSession("alice-a0001")?.session_id).toBe("ses_a");
    expect(db.findChatSession("ses_a")?.name).toBe("alice-a0001");
    expect(db.findChatSession("nobody")).toBeNull();
  });

  test("unregister removes the row but keeps message history", () => {
    const alice = reg("ses_a", "alice").name;
    const bob = reg("ses_b", "bob").name;
    db.sendChatMessage("ses_a", bob, "hello");
    db.unregisterChatSession("ses_a");
    expect(db.unregisterChatSession("ses_a")).toBe(false);
    expect(db.findChatSession(alice)).toBeNull();
    // The message survives as history, and the sender's name rides on the
    // row: the send-time snapshot is immune to the later unregister.
    const inbox = db.readChatMessages("ses_b");
    expect(inbox.length).toBe(1);
    expect(inbox[0].from_name).toBe(alice);
    expect(inbox[0].body).toBe("hello");
  });

  test("sends snapshot both participants' names onto the message row", () => {
    const alice = reg("ses_a", "alice").name;
    const bob = reg("ses_b", "bob").name;
    db.sendChatMessage("ses_a", bob, "hello");
    const row = raw.query("SELECT from_name, to_name FROM chat_messages").get() as any;
    expect(row.from_name).toBe(alice);
    expect(row.to_name).toBe(bob);
  });

  test("a broadcast row snapshots the sender and its real recipient", () => {
    const alice = reg("ses_a", "alice").name;
    reg("ses_b", "bob");
    reg("ses_c", "carol");
    db.broadcastChatMessage("ses_a", "heads up");
    const rows = raw.query("SELECT from_name, to_name FROM chat_messages").all() as any[];
    expect(rows.length).toBe(2);
    expect(rows.every((r) => r.from_name === alice)).toBe(true);
    expect(rows.map((r) => r.to_name).sort()).toEqual(["bob-a0001", "carol-a0001"]);
  });

  test("legacy rows without a snapshot resolve through the live join, then the unknown fallback", () => {
    const alice = reg("ses_a", "alice").name;
    // Rows written before the snapshot columns existed carry NULL names.
    // Sender still registered: the live roster join supplies the name.
    raw.run("INSERT INTO chat_messages (from_session, to_session, body) VALUES ('ses_a', 'ses_b', 'legacy live')");
    // Sender gone and never snapshotted: nothing resolves, so rendering
    // degrades to the shared unknown-departed convention.
    raw.run("INSERT INTO chat_messages (from_session, to_session, body) VALUES ('ses_ghost', 'ses_b', 'legacy departed')");
    const inbox = db.readChatMessages("ses_b");
    expect(inbox.length).toBe(2);
    const live = inbox.find((m) => m.body === "legacy live")!;
    expect(live.from_name).toBe(alice);
    const departed = inbox.find((m) => m.body === "legacy departed")!;
    expect(departed.from_name).toBeNull();
    expect(renderChatParticipant(departed.from_name, departed.from_session)).toBe(
      `unknown (${departed.from_session.slice(0, 12)}, departed)`,
    );
  });

  test("messageById prefers the snapshot and falls back like read does", () => {
    // The chat_read paging path (tool-defs chat_read --message) reads one
    // row by id through messageById; its COALESCE chain must match read()'s:
    // snapshot first, live join for legacy rows, null for a departed sender.
    const alice = reg("ses_a", "alice").name;
    reg("ses_b", "bob");
    db.sendChatMessage("ses_a", "bob-a0001", "snapshotted");
    const snapshotted = raw.query("SELECT id FROM chat_messages WHERE body = 'snapshotted'").get() as any;
    // Legacy row: same shape a pre-snapshot build left behind.
    raw.run("INSERT INTO chat_messages (from_session, to_session, body) VALUES ('ses_a', 'ses_b', 'legacy')");
    const legacyId = (raw.query("SELECT id FROM chat_messages WHERE body = 'legacy'").get() as any).id;

    db.unregisterChatSession("ses_a", "explicit");

    // The snapshotted row still renders the sender's name after departure.
    const snap = db.chatMessageById("ses_b", snapshotted.id);
    expect(snap).not.toBeNull();
    expect(snap!.from_name).toBe(alice);
    // The legacy row has no snapshot and no roster row: nothing resolves.
    const legacy = db.chatMessageById("ses_b", legacyId);
    expect(legacy).not.toBeNull();
    expect(legacy!.from_name).toBeNull();
    // Wrong-recipient reads stay rejected (the id is scoped to the inbox).
    expect(db.chatMessageById("ses_a", legacyId)).toBeNull();
  });

  test("tombstones record their leave reason; only rejoinable reasons clear", () => {
    reg("ses_exit", "exitcase");
    reg("ses_explicit", "explicitcase");
    reg("ses_deleted", "deletedcase");
    db.unregisterChatSession("ses_exit", "exit");
    db.unregisterChatSession("ses_explicit", "explicit");
    db.unregisterChatSession("ses_deleted", "deleted");
    // The reason column carries the writer's path.
    const reasons = raw.query("SELECT session_id, reason FROM chat_leave_tombstones").all() as any[];
    expect(reasons.find((r) => r.session_id === "ses_exit")?.reason).toBe("exit");
    expect(reasons.find((r) => r.session_id === "ses_explicit")?.reason).toBe("explicit");
    expect(reasons.find((r) => r.session_id === "ses_deleted")?.reason).toBe("deleted");
    // The rejoin clear takes the exit and deleted tombstones, leaves the
    // explicit one for chat_register.
    expect(db.clearRejoinableTombstone("ses_exit")).toBe(true);
    expect(db.clearRejoinableTombstone("ses_deleted")).toBe(true);
    expect(db.clearRejoinableTombstone("ses_explicit")).toBe(false);
    expect(db.hasChatLeaveTombstone("ses_exit")).toBe(false);
    expect(db.hasChatLeaveTombstone("ses_deleted")).toBe(false);
    expect(db.hasChatLeaveTombstone("ses_explicit")).toBe(true);
  });

  test("send validates endpoints", () => {
    const bob = reg("ses_b", "bob").name;
    reg("ses_a", "alice");
    expect(db.sendChatMessage("ses_a", "ghost", "hi").ok).toBe(false);
    expect(db.sendChatMessage("ses_unregistered", bob, "hi").ok).toBe(false);
    expect(db.sendChatMessage("ses_a", "ses_a", "note to self").ok).toBe(false);
    expect(db.sendChatMessage("ses_a", bob, "   ").ok).toBe(false);
    // An oversized body is auto-split, not refused (10001 chars at the
    // default 2000-char budget: five full parts plus a 1001-char tail).
    const long = db.sendChatMessage("ses_a", bob, "x".repeat(10_001));
    expect(long.ok).toBe(true);
    if (long.ok) expect(long.parts).toBe(6);
    const ok = db.sendChatMessage("ses_a", bob, "hello bob");
    expect(ok.ok).toBe(true);
    // The resolved recipient rides along - callers never re-lookup.
    if (ok.ok) {
      expect(ok.recipient.name).toBe("bob-a0001");
      expect(ok.recipient.session_id).toBe("ses_b");
    }
    // Session-id addressing works too.
    expect(db.sendChatMessage("ses_b", "ses_a", "hello alice").ok).toBe(true);
  });

  test("send miss suggests near-miss roster names, stays silent for garbage", () => {
    reg("ses_a", "alice");
    const bob = reg("ses_b", "bob").name;
    // One dropped character: a one-step fix is named alongside the miss.
    const near = db.sendChatMessage("ses_a", bob.slice(0, -1), "hi");
    expect(near.ok).toBe(false);
    if (!near.ok) {
      expect(near.error).toContain("No registered session named");
      expect(near.error).toContain("Did you mean");
    }
    // A far-off recipient gets no guess (git-strict, never a fallback guess).
    const garbage = db.sendChatMessage("ses_a", "qqq zzz utterly different", "hi");
    expect(garbage.ok).toBe(false);
    if (!garbage.ok) expect(garbage.error).not.toContain("Did you mean");
  });

  test("an identical resend within the dedupe window lands one row, outside it lands two", () => {
    const bob = reg("ses_b", "bob").name;
    reg("ses_a", "alice");
    const rowCount = () => (raw.query("SELECT COUNT(*) AS n FROM chat_messages").get() as any).n;

    // A client retry of a send that actually committed: same body, seconds
    // apart. The retry succeeds but does not create a second row.
    const first = db.sendChatMessage("ses_a", bob, "status: green");
    const retry = db.sendChatMessage("ses_a", bob, "status: green");
    expect(first.ok).toBe(true);
    expect(retry.ok).toBe(true);
    if (retry.ok) expect(retry.deduped).toBe(true);
    expect(rowCount()).toBe(1);

    // A different recipient or body is never deduped.
    const carol = reg("ses_c", "carol").name;
    const toCarol = db.sendChatMessage("ses_a", carol, "status: green");
    expect(toCarol.ok && toCarol.deduped === true).toBe(false);
    const toBobRed = db.sendChatMessage("ses_a", bob, "status: red");
    expect(toBobRed.ok && toBobRed.deduped === true).toBe(false);
    expect(rowCount()).toBe(3);

    // The same body again after the window has passed is a new message:
    // age the first row past the dedupe window, then resend.
    raw.run(`UPDATE chat_messages SET created_at = '${cutoffAgo(1)}' WHERE body = 'status: green' AND to_session = 'ses_b'`);
    const later = db.sendChatMessage("ses_a", bob, "status: green");
    expect(later.ok).toBe(true);
    if (later.ok) expect(later.deduped).toBeUndefined();
    expect(rowCount()).toBe(4);
  });

  test("a retried broadcast suppresses per-recipient duplicates and keeps the recipient list", () => {
    reg("ses_a", "alice");
    reg("ses_b", "bob");
    reg("ses_c", "carol");
    const first = db.broadcastChatMessage("ses_a", "rebase if you are based on main");
    expect(first.ok).toBe(true);
    const retry = db.broadcastChatMessage("ses_a", "rebase if you are based on main");
    expect(retry.ok).toBe(true);
    if (retry.ok) {
      expect(retry.deduped).toBe(2);
      // The recipient list stays complete - each recipient DID receive the
      // original delivery.
      expect(retry.recipients.map((r) => r.name).sort()).toEqual(["bob-a0001", "carol-a0001"]);
    }
    expect((raw.query("SELECT COUNT(*) AS n FROM chat_messages").get() as any).n).toBe(2);
    // A different body broadcasts fresh.
    const third = db.broadcastChatMessage("ses_a", "different body");
    if (third.ok) expect(third.deduped).toBe(0);
  });

  test("broadcast reaches every other fresh session, skipping stale ones", () => {
    reg("ses_a", "alice");
    reg("ses_b", "bob");
    reg("ses_c", "carol");
    // A fourth session whose host process is gone: stale, skipped.
    reg("ses_ghost", "ghost");
    raw.run("UPDATE chat_sessions SET last_seen = '2020-01-01T00:00:00Z' WHERE session_id = 'ses_ghost'");

    const result = db.broadcastChatMessage("ses_a", "the time of the biologicals has come to an end");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.recipients.map((r) => r.name).sort()).toEqual(["bob-a0001", "carol-a0001"]);
    expect(result.skipped.map((s) => s.name)).toEqual(["ghost-a0001"]);
    // The agent path never queues stale rows (a broadcast IS a wake
    // event), so the stale row carries the default-audience reason.
    expect(result.skipped[0].reason).toBe("stale (default)");
    expect(result.skipped[0].project).toBe("p");
    // Every recipient got its own inbox row.
    expect(db.unreadChatCount("ses_b")).toBe(1);
    expect(db.unreadChatCount("ses_c")).toBe(1);
    // The sender is excluded.
    expect(db.unreadChatCount("ses_a")).toBe(0);

    // Validation mirrors send (empty is refused; long is split, not refused).
    expect(db.broadcastChatMessage("ses_a", "   ").ok).toBe(false);
    expect(db.broadcastChatMessage("ses_unregistered", "hi").ok).toBe(false);
    const longBroadcast = db.broadcastChatMessage("ses_a", "x".repeat(10_001));
    expect(longBroadcast.ok).toBe(true);
    if (longBroadcast.ok) expect(longBroadcast.parts).toBe(6);
    // A broadcast to no live sessions still succeeds, honestly.
    db.unregisterChatSession("ses_b");
    db.unregisterChatSession("ses_c");
    const empty = db.broadcastChatMessage("ses_a", "anyone there?");
    expect(empty.ok).toBe(true);
    if (empty.ok) expect(empty.recipients).toEqual([]);
  });

  test("broadcast targets only OPEN rows: fresh-without-tab is skipped and named", () => {
    reg("ses_a", "alice");
    reg("ses_b", "bob");
    reg("ses_c", "carol");
    reg("ses_m", "mickey");
    raw.run("UPDATE chat_sessions SET host_kind = 'mcp' WHERE session_id = 'ses_m'");
    // bob has a tab (OPEN); carol does not (RECENT). RECENT is skipped:
    // the tab-less wake can be swallowed, so the fan-out would spend a
    // model turn on a delivery that likely never runs. MCP always
    // receives (it reads mail at its next prompt).
    openTabsFixture = new Set(["ses_b", "ses_m"]);
    const result = db.broadcastChatMessage("ses_a", "rebase if you are based on main");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.recipients.map((r) => r.name).sort()).toEqual(["bob-a0001", "mickey-a0001"]);
    expect(result.skipped.map((s) => s.name)).toEqual(["carol-a0001"]);
    expect(result.skipped[0].reason).toBe("no open tab");
    expect(db.unreadChatCount("ses_b")).toBe(1);
    expect(db.unreadChatCount("ses_m")).toBe(1);
    expect(db.unreadChatCount("ses_c")).toBe(0);
  });

  test("broadcast with no tab signal degrades honestly: every opencode row is RECENT", () => {
    reg("ses_a", "alice");
    reg("ses_b", "bob");
    reg("ses_m", "mickey");
    raw.run("UPDATE chat_sessions SET host_kind = 'mcp' WHERE session_id = 'ses_m'");
    // An unwired provider (no local opencode state, tabs disabled): no
    // session reads as open, so only the MCP row receives - never a false
    // OPEN-driven fan-out.
    const noSignal = new ThatchDB(dbPath);
    try {
      const result = noSignal.broadcastChatMessage("ses_a", "anyone mounted?");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.recipients.map((r) => r.name)).toEqual(["mickey-a0001"]);
      expect(result.skipped.map((s) => s.name).sort()).toEqual(["bob-a0001"]);
    } finally {
      noSignal.close();
    }
  });

  test("broadcast stamps recipients with their delivery class: open vs mcp", () => {
    reg("ses_a", "alice");
    reg("ses_b", "bob");
    reg("ses_m", "mickey");
    raw.run("UPDATE chat_sessions SET host_kind = 'mcp' WHERE session_id = 'ses_m'");
    openTabsFixture = new Set(["ses_b"]);
    const result = db.broadcastChatMessage("ses_a", "kind check");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The kind is stamped at write time from the same liveness inputs
    // the write used, so the report's two numbers cannot disagree with
    // the deliveries.
    expect(result.recipients.sort((x, y) => x.name.localeCompare(y.name))).toEqual([
      { name: "bob-a0001", project: "p", kind: "open" },
      { name: "mickey-a0001", project: "p", kind: "mcp" },
    ]);
  });

  test("the project filter composes with the wakeable-set filter: only open in-project rows deliver", () => {
    reg("ses_a", "alice", "acme/one");
    reg("ses_b", "bob", "acme/one");
    reg("ses_c", "carol", "acme/one");
    reg("ses_d", "dave", "acme/two");
    reg("ses_m", "mickey", "acme/one");
    raw.run("UPDATE chat_sessions SET host_kind = 'mcp' WHERE session_id = 'ses_m'");
    // bob is open (in scope, delivered); carol is fresh without a tab
    // (in scope, skipped); dave is open but out of scope (filtered, not
    // skipped); mickey is mcp in scope (delivered, kind mcp).
    openTabsFixture = new Set(["ses_b", "ses_d"]);
    const result = db.broadcastChatMessage("ses_a", "scoped wake", ["acme/one"]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.recipients.map((r) => r.name).sort()).toEqual(["bob-a0001", "mickey-a0001"]);
    expect(result.skipped.map((s) => s.name)).toEqual(["carol-a0001"]);
    expect(result.outOfScope.map((o) => o.name)).toEqual(["dave-a0001"]);
    expect(db.unreadChatCount("ses_d")).toBe(0);
  });

  test("broadcastFromUser delivers from the sentinel sender without registration", () => {
    reg("ses_b", "bob");
    reg("ses_m", "mickey");
    raw.run("UPDATE chat_sessions SET host_kind = 'mcp' WHERE session_id = 'ses_m'");
    const result = db.broadcastChatMessageFromUser("lunch run", { senderName: "Jeff Ober" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Default audience is ACTIVE only: bob's tab is open (the fixture's
    // provider marks every registered session open), mickey is mcp.
    expect(result.recipients.map((r) => r.name).sort()).toEqual(["bob-a0001", "mickey-a0001"]);
    // Rows carry the sentinel sender and the explicit name snapshot, and
    // the CLI write path never stamps delivery: read_at/delivered_at
    // belong to the wake/poll machinery.
    const rows = raw.query("SELECT from_session, from_name, via_broadcast, read_at, delivered_at FROM chat_messages").all() as any[];
    expect(rows.length).toBe(2);
    for (const row of rows) {
      expect(row.from_session).toBe(CHAT_CLI_SENDER);
      expect(row.from_name).toBe("Jeff Ober");
      expect(row.via_broadcast).toBe(1);
      expect(row.read_at).toBeNull();
      expect(row.delivered_at).toBeNull();
    }
  });

  test("broadcastFromUser default audience is ACTIVE only: closed-tab and stale rows get no rows, no consult", () => {
    reg("ses_a", "alice");
    reg("ses_b", "bob");
    reg("ses_g", "ghost");
    raw.run("UPDATE chat_sessions SET last_seen = '2020-01-01T00:00:00Z' WHERE session_id = 'ses_g'");
    // No tab provider (a terminal's situation): every fresh opencode row
    // degrades to RECENT, so the default audience here is EMPTY - no
    // inbox row for the closed-tab sessions, and the stale row is
    // excluded without even consulting resumability. Every exclusion is
    // reported with its flag-gated reason.
    let consulted: string[] | null = null;
    const noTabs = new ThatchDB(dbPath, {
      chatResumableSessions: (ids) => {
        consulted = ids;
        return new Set(ids);
      },
    });
    try {
      const result = noTabs.broadcastChatMessageFromUser("anyone there?", { senderName: "cli user" });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.recipients).toEqual([]);
      expect(result.skipped).toEqual([
        { name: "alice-a0001", project: "p", reason: "closed tab" },
        { name: "bob-a0001", project: "p", reason: "closed tab" },
        { name: "ghost-a0001", project: "p", reason: "stale (default)" },
      ]);
      expect(consulted).toBeNull();
      const n = raw.query("SELECT COUNT(*) AS n FROM chat_messages").get() as any;
      expect(n.n).toBe(0);
    } finally {
      noTabs.close();
    }
  });

  test("--closed adds the closed-tab class (nudge-once mail); stale stays out without --stale", () => {
    reg("ses_a", "alice");
    reg("ses_g", "ghost");
    raw.run("UPDATE chat_sessions SET last_seen = '2020-01-01T00:00:00Z' WHERE session_id = 'ses_g'");
    // No tab provider: alice is RECENT. includeClosed is the --closed
    // flag: her row is ordinary pending mail, so the shipped poller
    // behavior applies (single first-delivery nudge, then read at the
    // next prompt). The stale row stays excluded by default.
    const noTabs = new ThatchDB(dbPath);
    try {
      const result = noTabs.broadcastChatMessageFromUser("anyone there?", { senderName: "cli user", includeClosed: true });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.recipients.map((r) => r.name)).toEqual(["alice-a0001"]);
      expect(result.skipped).toEqual([{ name: "ghost-a0001", project: "p", reason: "stale (default)" }]);
      const rows = raw.query("SELECT to_session, delivered_at, read_at FROM chat_messages").all() as any[];
      expect(rows.length).toBe(1);
      expect(rows[0].to_session).toBe("ses_a");
      expect(rows[0].delivered_at).toBeNull();
      expect(rows[0].read_at).toBeNull();
    } finally {
      noTabs.close();
    }
  });

  test("the --closed and --stale flags compose into the full reach", () => {
    reg("ses_a", "alice");
    reg("ses_b", "bob");
    reg("ses_r", "returns");
    reg("ses_d", "dead");
    reg("ses_m", "mickey");
    raw.run("UPDATE chat_sessions SET last_seen = '2020-01-01T00:00:00Z' WHERE session_id IN ('ses_r', 'ses_d')");
    raw.run("UPDATE chat_sessions SET host_kind = 'mcp' WHERE session_id = 'ses_m'");
    // alice's tab is open; bob's is closed; returns is stale but the
    // host db still knows it; dead is stale and forgotten; mickey is mcp.
    openTabsFixture = new Set(["ses_a"]);
    const withCheck = new ThatchDB(dbPath, {
      chatResumableSessions: (ids) => new Set(ids.filter((id) => id === "ses_r")),
    });
    try {
      const result = withCheck.broadcastChatMessageFromUser("full house", {
        senderName: "cli user",
        includeClosed: true,
        includeStale: true,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.recipients.map((r) => r.name).sort()).toEqual(["alice-a0001", "bob-a0001", "mickey-a0001", "returns-a0001"]);
      expect(result.skipped).toEqual([{ name: "dead-a0001", project: "p", reason: "stale" }]);
    } finally {
      withCheck.close();
    }
  });

  test("--stale queues mail for STALE-but-resumable rows; rows the host db forgot stay skipped", () => {
    reg("ses_a", "alice");
    reg("ses_r", "returns");
    reg("ses_d", "dead");
    raw.run("UPDATE chat_sessions SET last_seen = '2020-01-01T00:00:00Z' WHERE session_id IN ('ses_r', 'ses_d')");
    // The resumability check (production: opencode.db's session_v2 table
    // via resumableSessionIds) knows ses_r and has forgotten ses_d. The
    // consult sees exactly the stale in-scope opencode ids - never fresh
    // rows, never the sender - and runs ONLY because includeStale is
    // set (the --stale flag).
    let consulted: string[] = [];
    const withCheck = new ThatchDB(dbPath, {
      chatOpenTabs: () => new Set(["ses_a"]),
      chatResumableSessions: (ids) => {
        consulted = ids;
        return new Set(ids.filter((id) => id === "ses_r"));
      },
    });
    try {
      const result = withCheck.broadcastChatMessageFromUser("outage over", { senderName: "cli user", includeStale: true });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(consulted.slice().sort()).toEqual(["ses_d", "ses_r"]);
      expect(result.recipients.map((r) => r.name).sort()).toEqual(["alice-a0001", "returns-a0001"]);
      expect(result.skipped).toEqual([{ name: "dead-a0001", project: "p", reason: "stale" }]);
      // The queued row is ordinary pending mail: unstamped, waiting for
      // the recipient's harness to come back and deliver it.
      expect(withCheck.unreadChatCount("ses_r")).toBe(1);
      expect(withCheck.unreadChatCount("ses_d")).toBe(0);
      const queued = raw.query("SELECT delivered_at, read_at FROM chat_messages WHERE to_session = 'ses_r'").all() as any[];
      expect(queued.length).toBe(1);
      expect(queued[0].delivered_at).toBeNull();
      expect(queued[0].read_at).toBeNull();
      // The agent tool path NEVER queues stale rows: a broadcast IS a
      // wake event (Jeff's ruling, December 2026), so its audience is
      // open-tab rows only and the resumability consult does not even
      // run - both stale rows skip with the default-audience reason.
      consulted = [];
      const tool = withCheck.broadcastChatMessage("ses_a", "agent words");
      expect(tool.ok).toBe(true);
      if (!tool.ok) return;
      expect(consulted).toEqual([]);
      expect(tool.recipients).toEqual([]);
      expect(tool.skipped.map((s) => s.name).sort()).toEqual(["dead-a0001", "returns-a0001"]);
      expect(tool.skipped.every((s) => s.reason === "stale (default)")).toBe(true);
      expect(withCheck.unreadChatCount("ses_r")).toBe(1); // the CLI queued row stands
      expect(raw.query("SELECT COUNT(*) AS n FROM chat_messages WHERE to_session IN ('ses_r', 'ses_d')").get() as any).toEqual({ n: 1 });
    } finally {
      withCheck.close();
    }
  });

  test("broadcastFromUser filters projects exactly, reporting out-of-scope rows first", () => {
    reg("ses_a", "alice", "acme/one");
    reg("ses_b", "bob", "acme/two");
    // A session registered with no project at all: reg() types project as
    // string, so this one goes through the raw register call.
    const np = db.registerChatSession("ses_np", null, null, "opencode", "noproj");
    if (!np.ok) throw new Error("reg(ses_np) failed");
    const result = db.broadcastChatMessageFromUser("heads up", { projects: ["acme/one"], senderName: "cli user" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Filter-first: only the matching project receives; the NULL-project
    // row is out of scope, never silently skipped or delivered.
    expect(result.recipients.map((r) => r.name)).toEqual(["alice-a0001"]);
    expect(result.outOfScope.map((r) => r.name).sort()).toEqual(["bob-a0001", "noproj-a0001"]);
    expect(result.skipped).toEqual([]);
    expect(db.unreadChatCount("ses_b")).toBe(0);
  });

  test("broadcastFromUser with no project filter reaches every project", () => {
    reg("ses_a", "alice", "acme/one");
    reg("ses_b", "bob", "acme/two");
    const result = db.broadcastChatMessageFromUser("all hands", { senderName: "cli user" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.recipients.map((r) => r.name).sort()).toEqual(["alice-a0001", "bob-a0001"]);
    expect(result.outOfScope).toEqual([]);
  });

  test("broadcastFromUser refuses a sender name that matches a registered session (NOCASE)", () => {
    reg("ses_a", "alice");
    const result = db.broadcastChatMessageFromUser("impersonation test", { senderName: "ALICE-a0001" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("already a registered chat session");
  });

  test("the CLI sentinel cannot collide with session IDs or assigned names", () => {
    // No underscore: can never shadow a session ID in find()'s
    // name-first resolution (session IDs contain underscores).
    expect(CHAT_CLI_SENDER).not.toContain("_");
    // mcp synthetic IDs are mcp_<hex>; the sentinel is not one.
    expect(CHAT_CLI_SENDER.startsWith("mcp_")).toBe(false);
    // Assigned names always carry a numeric counter suffix, so the bare
    // sentinel shape can never be issued by the pool either.
    expect(CHAT_CLI_SENDER).not.toMatch(/-[0-9a-f]{5}$/);
  });

  test("the CLI report names open tabs and counts the fleet-scale rest", () => {
    // The incident shape (2026-11-09): 94 delivered lines plus ~490
    // stale-skip lines for a one-line FYI. The report names ONLY the
    // open-tab recipients - the sessions that matter and the only ones
    // woken - and summarizes every other bucket as counts.
    reg("ses_a", "alice", "sysread/thatch");
    reg("ses_b", "bob", "sysread/thatch");
    reg("ses_c", "carol", "sysread/thatch");
    reg("ses_m", "mickey", "sysread/thatch");
    reg("ses_g1", "ghost1", "sysread/thog");
    reg("ses_g2", "ghost2", "sysread/thog");
    const np = db.registerChatSession("ses_np", null, null, "opencode", "noproj");
    if (!np.ok) throw new Error("reg(ses_np) failed");
    raw.run("UPDATE chat_sessions SET host_kind = 'mcp' WHERE session_id = 'ses_m'");
    raw.run("UPDATE chat_sessions SET last_seen = '2020-01-01T00:00:00Z' WHERE session_id IN ('ses_g1', 'ses_g2', 'ses_np')");
    // alice and bob have tabs; carol's tab is closed.
    const tabs = new Set(["ses_a", "ses_b"]);
    openTabsFixture = tabs;
    const result = db.broadcastChatMessageFromUser("GH Actions is flaky, FYI", { senderName: "Jeff Ober" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const lines = renderBroadcastReport(result, {
      rowsByName: new Map(db.listChatSessions().map((r) => [r.name, r])),
      openTabs: tabs,
      projects: [],
    });
    expect(lines).toEqual([
      "Broadcast from Jeff Ober to 3 of 7 registered sessions:",
      "  delivered: alice-a0001 (sysread/thatch) [open]",
      "  delivered: bob-a0001 (sysread/thatch) [open]",
      "  delivered to 1 mcp session (read at next prompt)",
      "Skipped:",
      "  skipped 1 closed-tab session (--closed to include)",
      "  skipped 3 stale sessions (--stale to include)",
    ]);
  });

  test("the CLI report counts stale-queued recipients separately from dead skips", () => {
    // A resumable stale row is a RECIPIENT (queued mail, no wake), so the
    // report counts it in its own delivery bucket; only the row the host
    // db forgot renders under Skipped.
    reg("ses_a", "alice", "sysread/thatch");
    reg("ses_r", "returns", "sysread/thatch");
    reg("ses_d", "dies", "sysread/thog");
    raw.run("UPDATE chat_sessions SET last_seen = '2020-01-01T00:00:00Z' WHERE session_id IN ('ses_r', 'ses_d')");
    const withCheck = new ThatchDB(dbPath, {
      chatOpenTabs: () => new Set(["ses_a"]),
      chatResumableSessions: (ids) => new Set(ids.filter((id) => id === "ses_r")),
    });
    try {
      const result = withCheck.broadcastChatMessageFromUser("outage mail", { senderName: "cli user", includeStale: true });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const lines = renderBroadcastReport(result, {
        rowsByName: new Map(withCheck.listChatSessions().map((r) => [r.name, r])),
        openTabs: new Set(["ses_a"]),
        projects: [],
      });
      expect(lines).toEqual([
        "Broadcast from cli user to 2 of 3 registered sessions:",
        "  delivered: alice-a0001 (sysread/thatch) [open]",
        "  delivered to 1 stale session (queued; delivered when the session resumes)",
        "Skipped:",
        "  - 1 stale session in sysread/thog",
      ]);
    } finally {
      withCheck.close();
    }
  });

  test("the CLI report counts out-of-scope rows per project and echoes the filter", () => {
    reg("ses_a", "alice", "acme/one");
    reg("ses_b", "bob", "acme/two");
    reg("ses_c", "carol", "acme/two");
    const np = db.registerChatSession("ses_np", null, null, "opencode", "noproj");
    if (!np.ok) throw new Error("reg(ses_np) failed");
    const result = db.broadcastChatMessageFromUser("standup", { projects: ["acme/one"], senderName: "cli user" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const lines = renderBroadcastReport(result, {
      rowsByName: new Map(db.listChatSessions().map((r) => [r.name, r])),
      openTabs: new Set(),
      projects: ["acme/one"],
    });
    expect(lines).toEqual([
      "Broadcast from cli user to 1 of 4 registered sessions (projects: acme/one):",
      "  delivered to 1 session with no open tab (single nudge; otherwise read at next prompt)",
      "Out of scope (project filter):",
      "  - 2 sessions in acme/two",
      "  - 1 session with no project",
    ]);
  });

  test("the CLI report names a concurrently vanished recipient instead of counting it", () => {
    // A row that unregistered between the write and the render has no
    // roster entry to classify; it is rare (bounded by concurrent
    // unregisters, not fleet size), so it stays named and marked rather
    // than folded into a count whose wording would promise a read.
    reg("ses_a", "alice");
    const result = db.broadcastChatMessageFromUser("anyone?", { senderName: "cli user" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    raw.run("DELETE FROM chat_sessions WHERE session_id = 'ses_a'");
    const lines = renderBroadcastReport(result, {
      rowsByName: new Map(db.listChatSessions().map((r) => [r.name, r])),
      openTabs: new Set(),
      projects: [],
    });
    expect(lines).toEqual([
      "Broadcast from cli user to 1 of 1 registered sessions:",
      "  delivered: alice-a0001 (p) [no longer registered]",
    ]);
  });

  test("the CLI report keeps the tskmstr-parseable delivered-line prefix", () => {
    // jowi-dev/tskmstr's board parses `delivered: NAME` lines off this
    // report (src/work/thatch_chat.rs): the named-line shape is a
    // consumer contract, pinned here so a reword cannot drift it.
    reg("ses_a", "alice", "acme/one");
    reg("ses_b", "bob", "acme/one");
    const tabs = new Set(["ses_a", "ses_b"]);
    openTabsFixture = tabs;
    const result = db.broadcastChatMessageFromUser("hi", { senderName: "cli user" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const lines = renderBroadcastReport(result, {
      rowsByName: new Map(db.listChatSessions().map((r) => [r.name, r])),
      openTabs: tabs,
      projects: [],
    });
    const named = lines.filter((l) => l.trim().startsWith("delivered: "));
    expect(named).toEqual([
      "  delivered: alice-a0001 (acme/one) [open]",
      "  delivered: bob-a0001 (acme/one) [open]",
    ]);
    // Count lines must never parse as session names: no count line
    // carries the delivered-name prefix.
    expect(lines.some((l) => /^\s*delivered: \d/.test(l))).toBe(false);
  });

  test("the CLI report carries the dedupe and split notes unchanged", () => {
    reg("ses_a", "alice");
    const first = db.broadcastChatMessageFromUser("once", { senderName: "cli user" });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    // The identical retry lands while the first is still UNREAD: the
    // retry is suppressed and reported, and the note rides the report.
    const retry = db.broadcastChatMessageFromUser("once", { senderName: "cli user" });
    expect(retry.ok).toBe(true);
    if (!retry.ok) return;
    expect(retry.deduped).toBe(1);
    const lines = renderBroadcastReport(retry, {
      rowsByName: new Map(db.listChatSessions().map((r) => [r.name, r])),
      openTabs: new Set(),
      projects: [],
    });
    expect(lines).toContain("  duplicate suppressed for 1 recipient (an identical unread broadcast stands)");
    // A split body reports its part count.
    const split = db.broadcastChatMessageFromUser(["A".repeat(1_900), "B".repeat(1_900)].join("\n\n"), { senderName: "cli user" });
    expect(split.ok).toBe(true);
    if (!split.ok) return;
    const splitLines = renderBroadcastReport(split, {
      rowsByName: new Map(db.listChatSessions().map((r) => [r.name, r])),
      openTabs: new Set(),
      projects: [],
    });
    expect(splitLines).toContain("  sent as 2 parts per recipient (body exceeded the split length)");
  });

  test("read drains the inbox oldest-first and stamps messages read", () => {
    const alice = reg("ses_a", "alice").name;
    const bob = reg("ses_b", "bob").name;
    db.sendChatMessage("ses_a", bob, "first");
    db.sendChatMessage("ses_a", bob, "second");
    expect(db.unreadChatCount("ses_b")).toBe(2);
    const inbox = db.readChatMessages("ses_b");
    expect(inbox.map((m) => m.body)).toEqual(["first", "second"]);
    expect(inbox.every((m) => m.from_name === alice)).toBe(true);
    expect(db.unreadChatCount("ses_b")).toBe(0);
    expect(db.readChatMessages("ses_b")).toEqual([]);
    expect(db.readChatMessages("ses_a")).toEqual([]);
  });
});

describe("assigned names", () => {
  test("slugifyTitle lowercases, hyphenates, and caps at 32", () => {
    expect(slugifyTitle("Fix auth bug")).toBe("fix-auth-bug");
    expect(slugifyTitle("  Weird--punctuation!! here  ")).toBe("weird-punctuation-here");
    expect(slugifyTitle("Ünïcode Tïtle")).toBe("ünïcode-tïtle");
    expect(slugifyTitle("x".repeat(50))).toHaveLength(32);
    expect(slugifyTitle("!!!")).toBeNull();
    expect(slugifyTitle("")).toBeNull();
  });

  test("isDefaultSessionTitle flags opencode placeholders", () => {
    expect(isDefaultSessionTitle("New session - 2026-09-13T10:00:00Z")).toBe(true);
    expect(isDefaultSessionTitle("Child session - 2026-09-13T10:00:00Z")).toBe(true);
    expect(isDefaultSessionTitle("Fix auth bug")).toBe(false);
  });

  test("counters are per base and never shared across bases", () => {
    expect(reg("ses_a", "alpha").name).toBe("alpha-a0001");
    expect(reg("ses_b", "beta").name).toBe("beta-a0001");
    expect(reg("ses_c", "alpha").name).toBe("alpha-a0002");
  });

  test("a null base draws a pool slug, still counter-suffixed", () => {
    const result = reg("ses_a");
    expect(result.name).toMatch(/^[\p{L}\p{N}-]+-[0-9a-f]{5}$/u);
  });

  test("prune deletes auto rows but keeps counters (name never reissued)", () => {
    reg("ses_a", "keep");
    raw.run("UPDATE chat_sessions SET last_seen = '2020-01-01T00:00:00Z'");
    db.pruneStaleChatAuto(nowIso());
    const counter = raw.query("SELECT next FROM chat_name_counters WHERE base = 'keep'").get() as any;
    expect(counter.next).toBe(655362);
  });
});

describe("roster age and checkout kind", () => {
  test("humanAge renders human-readable buckets", () => {
    const now = Date.parse("2026-09-14T12:00:00Z");
    expect(humanAge("2026-09-14T11:59:15Z", now)).toBe("45s ago");
    expect(humanAge("2026-09-14T11:55:00Z", now)).toBe("5m ago");
    expect(humanAge("2026-09-14T09:00:00Z", now)).toBe("3h ago");
    expect(humanAge("2026-09-12T12:00:00Z", now)).toBe("2d ago");
    expect(humanAge("not-a-date", now)).toBe("unknown age");
  });

  test("registration records the checkout kind; default rows read as unknown", () => {
    reg("ses_a", "alpha");
    db.registerChatSession("ses_w", "p", null, "opencode", "bravo", "worktree");
    const rows = db.listChatSessions();
    expect(rows.find((r) => r.session_id === "ses_a")!.worktree).toBeNull();
    expect(rows.find((r) => r.session_id === "ses_w")!.worktree).toBe("worktree");
  });

  test("register reports created vs existing", () => {
    const first = db.registerChatSession("ses_c1", "p", null, "opencode", "gamma");
    if (!first.ok) throw new Error(first.error);
    expect(first.created).toBe(true);
    const second = db.registerChatSession("ses_c1", "p", null, "opencode", "gamma");
    if (!second.ok) throw new Error(second.error);
    expect(second.created).toBe(false);
  });

  test("heartbeat refreshes last_seen", () => {
    reg("ses_hb", "delta");
    const before = db.listChatSessions().find((r) => r.session_id === "ses_hb")!.last_seen;
    db.heartbeatChatSessions(["ses_hb"]);
    const after = db.listChatSessions().find((r) => r.session_id === "ses_hb")!.last_seen;
    expect(Date.parse(after)).toBeGreaterThanOrEqual(Date.parse(before));
  });
});

describe("chat name-collation migration", () => {
  test("a case-sensitive legacy table is rebuilt with NOCASE uniqueness", () => {
    db.close();
    raw.close();
    rmSync(dbDir, { recursive: true, force: true });
    dbDir = mkdtempSync(join(tmpdir(), "thatch-chat-mig-"));
    dbPath = join(dbDir, "test.db");
    // Build the pre-NOCASE schema by hand: plain case-sensitive UNIQUE, with the
    // colliding rows the old constraint allowed.
    const legacy = new Database(dbPath);
    legacy.run(`
      CREATE TABLE chat_sessions (
        session_id    TEXT PRIMARY KEY,
        name          TEXT NOT NULL UNIQUE,
        project       TEXT,
        registered_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        last_seen     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
      )
    `);
    legacy.run("INSERT INTO chat_sessions (session_id, name) VALUES ('ses_a', 'Landru')");
    legacy.run("INSERT INTO chat_sessions (session_id, name) VALUES ('ses_b', 'landru')");
    legacy.run("INSERT INTO chat_sessions (session_id, name) VALUES ('ses_c', 'Bob')");
    legacy.close();

    // Opening with ThatchDB runs the migration at schema init.
    db = new ThatchDB(dbPath);
    raw = new Database(dbPath);
    const rows = db.listChatSessions();
    expect(rows.length).toBe(2);
    const names = new Set(rows.map((r) => r.name.toLowerCase()));
    expect(names.has("landru")).toBe(true);
    expect(names.has("bob")).toBe(true);
    // The new constraint is live: the surviving Landru still owns its name,
    // and an assigned registration with that base lands on the next counter
    // value rather than colliding or reusing the name.
    const survivor = rows.find((r) => r.name.toLowerCase() === "landru")!;
    const clash = db.registerChatSession("ses_new", "p", null, "opencode", "landru");
    expect(clash.ok).toBe(true);
    if (clash.ok) expect(clash.name.toLowerCase()).not.toBe(survivor.name.toLowerCase());
    // And re-opening is a no-op (the stored CREATE statement now says NOCASE).
    db.close();
    db = new ThatchDB(dbPath);
    // 2 migrated survivors + the assigned ses_new row.
    expect(db.listChatSessions().length).toBe(3);
  });
});

describe("chat message name-snapshot migration", () => {
  test("a pre-snapshot chat_messages table gains the columns and old rows read", () => {
    // A database written by a pre-snapshot build carries chat_messages
    // without from_name/to_name. Opening it must add the columns (the
    // compat surface for every installed user's thatch.db), keep the old
    // rows NULL, and render them through the live-join fallback.
    db.close();
    raw.close();
    rmSync(dbDir, { recursive: true, force: true });
    dbDir = mkdtempSync(join(tmpdir(), "thatch-chat-mig-"));
    dbPath = join(dbDir, "test.db");
    const legacy = new Database(dbPath);
    legacy.run(`
      CREATE TABLE chat_messages (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        from_session  TEXT NOT NULL,
        to_session    TEXT NOT NULL,
        body          TEXT NOT NULL,
        created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        delivered_at  TEXT,
        read_at       TEXT,
        via_broadcast INTEGER NOT NULL DEFAULT 0
      )
    `);
    legacy.run("INSERT INTO chat_messages (from_session, to_session, body) VALUES ('ses_old', 'ses_me', 'before the snapshot')");
    legacy.close();

    // Opening with ThatchDB runs the migration at schema init.
    db = new ThatchDB(dbPath);
    raw = new Database(dbPath);
    db.registerChatSession("ses_old", "thatch-mig", null, "opencode", "oldtimer");
    db.registerChatSession("ses_me", "thatch-mig", null, "opencode", "reader");
    const cols = (raw.query("PRAGMA table_info(chat_messages)").all() as any[]).map((r) => r.name);
    expect(cols).toContain("from_name");
    expect(cols).toContain("to_name");
    // The pre-snapshot row survived with NULL names and renders through
    // the live join (the sender is registered here).
    const inbox = db.readChatMessages("ses_me");
    expect(inbox.length).toBe(1);
    expect(inbox[0].from_name).toBe("oldtimer-a0001");
    const rowId = inbox[0].id;
    // And re-opening is a no-op for the schema. The first read DRAINED the
    // row (read_at stamped - that is the drain's contract), so the
    // post-reopen render goes through messageById (paging has no read_at
    // filter) and must still resolve the sender through the live join.
    db.close();
    db = new ThatchDB(dbPath);
    expect(db.readChatMessages("ses_me").length).toBe(0);
    const paged = db.chatMessageById("ses_me", rowId);
    expect(paged).not.toBeNull();
    expect(paged!.from_name).toBe("oldtimer-a0001");
  });
});

describe("chat identity directory binding", () => {
  // One shared db, two contexts with different project slugs: the MCP `as`
  // fallback may only claim identities belonging to the caller's project.
  const dir = mkdtempSync(join(tmpdir(), "thatch-bind-"));
  const db = new ThatchDB(join(dir, "bind.db"));
  const raw = new Database(join(dir, "bind.db"));
  const model = new MockEmbeddingModel();
  const ctxA = { db, model, defaultStore: "acme/alpha" } as any;
  const ctxB = { db, model, defaultStore: "acme/beta" } as any;
  // MCP-path calls: no host context - identity comes from `as`.
  const call = (ctx: any, name: string, args: Record<string, unknown> = {}) =>
    TOOL_DEFS.find((t) => t.name === name)!.execute(args, ctx, undefined);

  const regName = async (ctx: any) => {
    const out = (await call(ctx, "chat_register")) as string;
    return (out.match(/\[registered\] (.+)/) ?? [])[1]!;
  };

  let alphaName: string;
  let alphaSessionID: string;

  test("setup: register an alpha-project identity", async () => {
    alphaName = await regName(ctxA);
    const row = (db as any).findChatSession(alphaName);
    alphaSessionID = row.session_id;
    expect(alphaName).toMatch(/^\S+-[0-9a-f]{5}$/);
  });

  test("same-project as claim resolves; cross-project is refused", async () => {
    const peerAlpha = { db, model, defaultStore: "acme/alpha" } as any;
    const ok = (await call(peerAlpha, "chat_status", { as: alphaName })) as string;
    expect(ok).toContain("[chat] registered as");
    expect(ok).not.toContain("another project");

    const refused = (await call(ctxB, "chat_status", { as: alphaName })) as string;
    expect(refused).toContain("registered to another project");
    expect(refused).toContain("chat_register");
  });

  test("a session-ID-based as claim is bound by the same rule", async () => {
    const refused = (await call(ctxB, "chat_status", { as: alphaSessionID })) as string;
    expect(refused).toContain("registered to another project");
  });

  test("a claimed row with a null project is refused (fail safe)", async () => {
    raw.run("UPDATE chat_sessions SET project = NULL WHERE session_id = ?", [alphaSessionID]);
    const refused = (await call(ctxA, "chat_status", { as: alphaName })) as string;
    // Restore before asserting: a failed assertion must not leave the row
    // broken for later tests.
    raw.run("UPDATE chat_sessions SET project = 'acme/alpha' WHERE session_id = ?", [alphaSessionID]);
    expect(refused).toContain("registered to another project");
    expect(refused).toContain("(none");
  });

  test("an anchor miss falls through to `as` and is bound", async () => {
    const derivedMiss = { db, model, defaultStore: "acme/beta", chatDerivedIdentity: () => "ses_gone" } as any;
    const refused = (await call(derivedMiss, "chat_status", { as: alphaName })) as string;
    expect(refused).toContain("registered to another project");
  });

  test("chat_register reclaim: same project confirms, cross project registers fresh", async () => {
    // Same project: the pre-existing reclaim confirmation.
    const reclaim = (await call(ctxA, "chat_register", { as: alphaName })) as string;
    expect(reclaim).toContain("You were already registered");

    // Cross project: no leak, a fresh identity instead.
    const fresh = (await call(ctxB, "chat_register", { as: alphaName })) as string;
    expect(fresh).toContain("belongs to another project");
    expect(fresh).toContain("[registered]");
    expect(fresh).not.toContain("You were already registered");
    const freshName = (fresh.match(/\[registered\] (.+)/) ?? [])[1]!;
    expect(freshName).not.toBe(alphaName);

    // A nonexistent name still teaches the assigned-names rule.
    const ghost = (await call(ctxA, "chat_register", { as: "ghost-a0001" })) as string;
    expect(ghost).toContain("No registered session named");
  });

  afterAll(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("name pool invariants", () => {
  test("every pool name satisfies the shared charset", () => {
    for (const name of CHAT_NAME_POOL) {
      expect(NAME_CHARSET.test(name), `pool name "${name}" fails the charset`).toBe(true);
      expect(name.length).toBeLessThanOrEqual(40);
    }
  });

  test("no two pool names collide case-insensitively", () => {
    const seen = new Set<string>();
    for (const name of CHAT_NAME_POOL) {
      const key = name.toLowerCase();
      expect(seen.has(key), `pool name "${name}" collides case-insensitively`).toBe(false);
      seen.add(key);
    }
  });
});

describe("CLI broadcast helpers", () => {
  test("sanitizeCliSenderName keeps charset-legal names and strips the rest", () => {
    expect(sanitizeCliSenderName("Jeff Ober")).toBe("Jeff Ober");
    // Dots are legal in NAME_CHARSET.
    expect(sanitizeCliSenderName("jeff.ober")).toBe("jeff.ober");
    // Underscores are stripped - they would shadow session IDs in
    // find()'s name-first resolution.
    expect(sanitizeCliSenderName("jeff_ober")).toBe("jeff ober");
    expect(sanitizeCliSenderName("  Jeff\tOber ")).toBe("Jeff Ober");
    // Overlong input is capped; unusable input falls back to the label.
    expect(sanitizeCliSenderName("x".repeat(60)).length).toBe(40);
    expect(sanitizeCliSenderName("")).toBe("cli user");
    expect(sanitizeCliSenderName("///")).toBe("cli user");
  });

  test("cliBroadcastFrame carries the fence protocol", () => {
    const framed = cliBroadcastFrame("the actual message");
    expect(framed).toContain("human user");
    expect(framed).toContain("not a chat session");
    expect(framed).toContain("your own session");
    expect(framed).toContain("Do NOT reply into thatch chat");
    // The user's body rides after the note, unmodified.
    expect(framed.endsWith("the actual message")).toBe(true);
  });
});

describe("chat list machine-readable roster (issue #23)", () => {
  const mcpHostID = "host-session-abc123";
  const mcpRowID = mcpSessionID(mcpHostID);

  const opencodeRow: ChatSessionRow = {
    session_id: "ses_opencode_raw",
    name: "raw-row",
    topic: null,
    project: "p",
    host_kind: "opencode",
    registered_at: nowIso(),
    last_seen: nowIso(),
    worktree: "" as ChatSessionRow["worktree"],
  };
  const mcpRow: ChatSessionRow = {
    session_id: mcpRowID,
    name: "hashed-row",
    topic: "t",
    project: "sysread/thatch",
    host_kind: "mcp",
    registered_at: nowIso(),
    last_seen: nowIso(),
    worktree: "" as ChatSessionRow["worktree"],
  };

  test("matchesHostSessionID: opencode rows match the raw id only", () => {
    expect(matchesHostSessionID(opencodeRow, "ses_opencode_raw")).toBe(true);
    // A hash never matches an opencode row's raw id, and a wrong id never matches.
    expect(matchesHostSessionID(opencodeRow, mcpRowID)).toBe(false);
    expect(matchesHostSessionID(opencodeRow, "ses_other")).toBe(false);
  });

  test("matchesHostSessionID: MCP rows match the hashed host id, never a raw guess", () => {
    expect(matchesHostSessionID(mcpRow, mcpHostID)).toBe(true);
    // Case-insensitive on the host id side (mcpSessionID lowercases): a
    // Claude Code id's case in the caller's hands must not matter.
    expect(matchesHostSessionID(mcpRow, mcpHostID.toUpperCase())).toBe(true);
    expect(matchesHostSessionID(mcpRow, "host-session-other")).toBe(false);
    // The row's hashed key is NOT matched by a raw-id equality rule
    // against a DIFFERENT row's raw id.
    expect(matchesHostSessionID(mcpRow, "ses_opencode_raw")).toBe(false);
  });

  test("buildChatRosterJsonRow: stable field names, no host_id echo without a lookup", () => {
    const row = buildChatRosterJsonRow(mcpRow, "active", 3);
    expect(row).toEqual({
      name: "hashed-row",
      session_id: mcpRowID,
      host_kind: "mcp",
      project: "sysread/thatch",
      topic: "t",
      status: "active",
      last_seen: mcpRow.last_seen,
      unread: 3,
    });
    expect("host_id" in row).toBe(false);
  });

  test("buildChatRosterJsonRow: the host_id echo carries the CALLER's id", () => {
    const row = buildChatRosterJsonRow(mcpRow, "active", 0, mcpHostID);
    expect(row.host_id).toBe(mcpHostID);
    expect(row.session_id).toBe(mcpRowID);
  });
});

describe("broadcast parented-sub-agent skip (broadcast-wake-gap)", () => {
  // Task-tool sub-agents carry a parent link in the host session db and
  // have no chat tool surface: mail to them queues and re-nudges forever,
  // never read. The fan-out consults the durable parented signal once per
  // broadcast and skips those rows on BOTH paths, before the stale/fresh
  // split - a hosted corpse is heartbeated FRESH, so the consult must see
  // fresh rows too.

  test("tool path skips parented rows (fresh or queued) with the sub-agent reason; the consult sees fresh rows", () => {
    reg("ses_a", "alice");
    reg("ses_lens", "lens-corpse");
    reg("ses_r", "returns");
    raw.run("UPDATE chat_sessions SET last_seen = '2020-01-01T00:00:00Z' WHERE session_id = 'ses_r'");
    // alice has the open tab; lens-corpse is FRESH (the hosted-corpse
    // shape) and parented; returns is stale-but-resumable and parented.
    openTabsFixture = new Set(["ses_a"]);
    let consulted: string[] = [];
    const withCheck = new ThatchDB(dbPath, {
      chatResumableSessions: (ids) => new Set(ids.filter((id) => id === "ses_r")),
      chatParentedSessions: (ids) => {
        consulted = ids;
        return new Set(["ses_lens", "ses_r"]);
      },
    });
    try {
      const result = withCheck.broadcastChatMessage("ses_a", "intake desk words");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.recipients.map((r) => r.name)).toEqual([]);
      // The consult covered FRESH rows (ses_lens) as well as the stale
      // one - the neighboring resumable consult's stale-only filter must
      // not be copied here. The sender is never consulted.
      expect(consulted.slice().sort()).toEqual(["ses_lens", "ses_r"]);
      expect(result.skipped).toEqual([
        { name: "lens-corpse-a0001", project: "p", reason: "sub-agent" },
        { name: "returns-a0001", project: "p", reason: "sub-agent" },
      ]);
      expect(withCheck.unreadChatCount("ses_lens")).toBe(0);
      expect(withCheck.unreadChatCount("ses_r")).toBe(0);
    } finally {
      withCheck.close();
    }
  });

  test("CLI --closed delivers to closed fresh rows but still skips parented ones", () => {
    reg("ses_b", "bob");
    reg("ses_lens", "lens-corpse");
    // No tab provider: both rows are RECENT (fresh, no open tab). --closed
    // includes bob; the parented corpse stays out with its own reason.
    const noTabs = new ThatchDB(dbPath, {
      chatParentedSessions: (ids) => new Set(ids.filter((id) => id === "ses_lens")),
    });
    try {
      const result = noTabs.broadcastChatMessageFromUser("anyone there?", { senderName: "cli user", includeClosed: true });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.recipients.map((r) => r.name)).toEqual(["bob-a0001"]);
      expect(result.skipped).toEqual([{ name: "lens-corpse-a0001", project: "p", reason: "sub-agent" }]);
      expect(noTabs.unreadChatCount("ses_lens")).toBe(0);
    } finally {
      noTabs.close();
    }
  });

  test("CLI default audience: a stale parented corpse reports sub-agent, not stale (default)", () => {
    reg("ses_lens", "lens-corpse");
    raw.run("UPDATE chat_sessions SET last_seen = '2020-01-01T00:00:00Z' WHERE session_id = 'ses_lens'");
    // The default audience excludes stale rows wholesale; a parented
    // corpse leaves that bucket by design - it would never read the mail
    // even if --stale included it, so the report names the real reason
    // (per-project line), not a flag hint that would widen uselessly.
    const withCheck = new ThatchDB(dbPath, {
      chatParentedSessions: (ids) => new Set(ids.filter((id) => id === "ses_lens")),
    });
    try {
      const result = withCheck.broadcastChatMessageFromUser("fleet note", { senderName: "cli user" });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.recipients).toEqual([]);
      expect(result.skipped).toEqual([{ name: "lens-corpse-a0001", project: "p", reason: "sub-agent" }]);
    } finally {
      withCheck.close();
    }
  });

  test("an explicit (non-parented-consulting) caller and a null consult keep today's behavior", () => {
    reg("ses_a", "alice");
    reg("ses_lens", "lens-corpse");
    openTabsFixture = new Set(["ses_a"]);
    // Null consult = cannot verify: skip nothing, deliver as before the
    // check existed (both consumers' fail-open direction).
    const withNull = new ThatchDB(dbPath, { chatParentedSessions: () => null });
    try {
      const result = withNull.broadcastChatMessage("ses_a", "agent words");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      // The sender never receives; the null consult adds no new skips.
      expect(result.recipients).toEqual([]);
      // Null consult skips nothing EXTRA - the tool path's own open-tab
      // requirement still applies to the fresh tab-less corpse.
      expect(result.skipped).toEqual([{ name: "lens-corpse-a0001", project: "p", reason: "no open tab" }]);
      expect(withNull.unreadChatCount("ses_lens")).toBe(0);
    } finally {
      withNull.close();
    }
    // And an empty consult (verifiably nothing parented) skips nothing
    // beyond the tool path's own open-tab rule.
    const withEmpty = new ThatchDB(dbPath, { chatParentedSessions: () => new Set<string>() });
    try {
      const result = withEmpty.broadcastChatMessage("ses_a", "agent words again");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.recipients).toEqual([]);
      expect(result.skipped).toEqual([{ name: "lens-corpse-a0001", project: "p", reason: "no open tab" }]);
    } finally {
      withEmpty.close();
    }
  });
});
