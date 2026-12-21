import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Database as CompatDatabase } from "../src/sqlite-compat";
import { ThatchDB } from "../src/db";
import { ChatStore, ChatPoller, isStale, nowIso, CHAT_STALE_MS, CHAT_POLL_INTERVAL_MS, CHAT_AUTO_TTL_DAYS, isoMinutesAgo as cutoffAgo, renderChatParticipant, chatLiveness, splitChatRoster, sortChatRoster, createWakeGate, continuedInTarget, scanPredecessorTranscript, resolveRegisteredPredecessor, type ChatSessionRow } from "../src/chat";
import { DeliverySkippedError } from "../src/capabilities";
import { silenceConsoleError, captureConsoleError } from "./mocks/console-error";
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

const reg = makeReg(() => db);

// The departed-sender convention is a cross-surface contract; pin its
// exact shape so a reword in renderChatParticipant fails here.
test("departed participants render with the shared unknown convention", () => {
  expect(renderChatParticipant(null, "ses_abcdefgh1234")).toBe("unknown (ses_abcdefgh, departed)");
  expect(renderChatParticipant("alice", "ses_x")).toBe("alice");
  expect(renderChatParticipant(null, null)).toBe("unknown (, departed)");
});

describe("ChatPoller", () => {
  let deliveries: Array<{ sessionID: string; senders: string[]; count: number; batch: { fromUser: boolean; mixed: boolean } }>;
  let gateOpen: boolean;
  let hosted: string[];
  let poller: ChatPoller;

  beforeEach(() => {
    deliveries = [];
    gateOpen = false;
    hosted = ["ses_b"];
    reg("ses_a", "alice");
    reg("ses_b", "bob");
    poller = new ChatPoller({
      store: db,
      hostedSessions: () => [...hosted],
      deliver: async (sessionID, senders, count, batch) => {
        deliveries.push({ sessionID, senders, count, batch });
      },
      canDeliver: (sessionID) => gateOpen && hosted.includes(sessionID),
      pollIntervalMs: 60_000,
    });
  });

  afterEach(() => {
    poller.dispose();
  });

  test("poll heartbeats hosted sessions", async () => {
    raw.run("UPDATE chat_sessions SET last_seen = '2020-01-01T00:00:00Z'");
    await poller.poll();
    const row = db.listChatSessions().find((r) => r.session_id === "ses_b")!;
    expect(isStale(row)).toBe(false);
  });

  test("messages wait while the gate is closed, then deliver when idle", async () => {
    db.sendChatMessage("ses_a", "bob-a0001", "hello");
    db.sendChatMessage("ses_a", "bob-a0001", "again");
    await poller.poll();
    expect(deliveries.length).toBe(0);

    gateOpen = true;
    await poller.deliverPending();
    expect(deliveries.length).toBe(1);
    expect(deliveries[0].sessionID).toBe("ses_b");
    expect(deliveries[0].senders).toEqual(["alice-a0001"]);
    expect(deliveries[0].count).toBe(2);
    // Delivered: nothing pending until the re-nudge window passes.
    expect(db.pendingChatNotifications(["ses_b"], cutoffAgo(15)).length).toBe(0);
  });

  test("split parts arrive as ONE grouped nudge, not one per part", async () => {
    const body = ["A".repeat(1_900), "B".repeat(1_900), "C".repeat(1_900)].join("\n\n");
    const sent = db.sendChatMessage("ses_a", "bob-a0001", body);
    expect(sent.ok && sent.parts === 3).toBe(true);
    gateOpen = true;
    await poller.poll();
    // The poller groups pending rows per recipient, so a 3-part batch is a
    // single wake prompt counting 3 unread messages.
    expect(deliveries.length).toBe(1);
    expect(deliveries[0].sessionID).toBe("ses_b");
    expect(deliveries[0].senders).toEqual(["alice-a0001"]);
    expect(deliveries[0].count).toBe(3);
  });

  test("a CLI-sent row classifies the nudge batch as user-voiced", async () => {
    // Agent mail first, then the user's broadcast: the batch is mixed.
    db.sendChatMessage("ses_a", "bob-a0001", "agent mail");
    raw.run(
      `INSERT INTO chat_messages (from_session, to_session, body, created_at, via_broadcast, from_name, to_name)
       VALUES ('cli', 'ses_b', 'user words', '${nowIso()}', 1, 'Jeff Ober', 'bob-a0001')`,
    );
    gateOpen = true;
    await poller.poll();
    expect(deliveries.length).toBe(1);
    expect(deliveries[0].batch).toEqual({ fromUser: true, mixed: true });
  });

  test("an all-agent batch keeps the standard (non-user) nudge classification", async () => {
    db.sendChatMessage("ses_a", "bob-a0001", "just agent mail");
    gateOpen = true;
    await poller.poll();
    expect(deliveries.length).toBe(1);
    expect(deliveries[0].batch).toEqual({ fromUser: false, mixed: false });
  });

  test("a user-only batch nudges a closed-tab recipient once, then holds re-nudges", async () => {
    // The Nov 10-12 collapse class: an idle closed-tab session never runs
    // "the next prompt", so a gate that wakes only open tabs is mail the
    // recipient never reads. The gate now lets the batch's FIRST delivery
    // through as a single nudge, and holds every re-nudge of that same
    // batch until the tab reopens - the renudge machinery must not loop
    // on a tab that may never run a turn.
    raw.run(
      `INSERT INTO chat_messages (from_session, to_session, body, created_at, via_broadcast, from_name, to_name)
       VALUES ('cli', 'ses_b', 'fyi only', '${nowIso()}', 1, 'Jeff Ober', 'bob-a0001')`,
    );
    gateOpen = true;
    const tabs: string[] = [];
    const gated = new ChatPoller({
      store: db,
      hostedSessions: () => hosted,
      openTabs: () => new Set(tabs),
      deliver: async (sessionID, senders, count, batch) => {
        deliveries.push({ sessionID, senders, count, batch });
      },
      canDeliver: (sessionID) => gateOpen && hosted.includes(sessionID),
      pollIntervalMs: 60_000,
    });
    try {
      // Tab closed: the first delivery still nudges - once, user-voiced,
      // counted against the wake budget like every prompt.
      await gated.deliverPending();
      expect(deliveries.length).toBe(1);
      expect(deliveries[0].sessionID).toBe("ses_b");
      expect(deliveries[0].batch).toEqual({ fromUser: true, mixed: false });
      expect(db.chatWakeCount("ses_b", cutoffAgo(60))).toBe(1);
      expect(db.pendingChatNotifications(["ses_b"], cutoffAgo(15)).length).toBe(0);
      // The re-nudge window passes with the tab still closed: the gate
      // holds the re-nudge - no second prompt, no loop.
      raw.run("UPDATE chat_messages SET delivered_at = '2020-01-01T00:00:00Z'");
      await gated.deliverPending();
      expect(deliveries.length).toBe(1);
      // A second broadcast is NEW first-delivery mail: it nudges once
      // more (one prompt per batch), its re-nudges held the same way.
      raw.run(
        `INSERT INTO chat_messages (from_session, to_session, body, created_at, via_broadcast, from_name, to_name)
         VALUES ('cli', 'ses_b', 'fyi again', '${nowIso()}', 1, 'Jeff Ober', 'bob-a0001')`,
      );
      await gated.deliverPending();
      expect(deliveries.length).toBe(2);
      expect(deliveries[1].count).toBe(1);
      // The tab reopens: the gate lifts, and both rows' held re-nudges
      // wake in one prompt.
      raw.run("UPDATE chat_messages SET delivered_at = '2020-01-01T00:00:00Z' WHERE body = 'fyi again'");
      tabs.push("ses_b");
      await gated.deliverPending();
      expect(deliveries.length).toBe(3);
      expect(deliveries[2].count).toBe(2);
    } finally {
      gated.dispose();
    }
  });

  test("without a tab signal a user-only batch still nudges once and never re-nudges", async () => {
    // No openTabs provider: no tab signal, which the roster rule reads
    // as "not open". The gate holds RE-NUDGES only, so the no-signal
    // fail-safe is one prompt per batch - never the pre-gate fleet wake,
    // never a loop. The default poller here has no provider.
    raw.run(
      `INSERT INTO chat_messages (from_session, to_session, body, created_at, via_broadcast, from_name, to_name)
       VALUES ('cli', 'ses_b', 'fyi only', '${nowIso()}', 1, 'Jeff Ober', 'bob-a0001')`,
    );
    gateOpen = true;
    await poller.deliverPending();
    expect(deliveries.length).toBe(1);
    expect(db.chatWakeCount("ses_b", cutoffAgo(60))).toBe(1);
    raw.run("UPDATE chat_messages SET delivered_at = '2020-01-01T00:00:00Z'");
    await poller.deliverPending();
    expect(deliveries.length).toBe(1);
  });

  test("the hourly cap still binds re-nudges of a user-only batch once the tab is open", async () => {
    // The nudge-once relaxation must not touch the anti-loop brake: with
    // the tab open the gate is lifted, so a spent budget holds the
    // re-nudges of CLI rows exactly as it holds agent re-nudges, and
    // first deliveries still slip past the cap.
    raw.run(
      `INSERT INTO chat_messages (from_session, to_session, body, created_at, via_broadcast, from_name, to_name)
       VALUES ('cli', 'ses_b', 'fyi only', '${nowIso()}', 1, 'Jeff Ober', 'bob-a0001')`,
    );
    gateOpen = true;
    const capped = new ChatPoller({
      store: db,
      hostedSessions: () => hosted,
      openTabs: () => new Set(["ses_b"]),
      deliver: async (sessionID, senders, count, batch) => {
        deliveries.push({ sessionID, senders, count, batch });
      },
      canDeliver: (sessionID) => gateOpen && hosted.includes(sessionID),
      pollIntervalMs: 60_000,
      maxNudgesPerHour: 1,
    });
    await silenceConsoleError(async () => {
      await capped.deliverPending();
      expect(deliveries.length).toBe(1);
      // Re-nudge due (aged stamp), tab open, budget spent: the CAP holds
      // it - the gate is not the holder here.
      raw.run("UPDATE chat_messages SET delivered_at = '2020-01-01T00:00:00Z'");
      await capped.deliverPending();
      expect(deliveries.length).toBe(1);
      // New CLI mail in the same batch is first delivery: it slips past
      // the spent cap, one prompt covering only the fresh row.
      raw.run(
        `INSERT INTO chat_messages (from_session, to_session, body, created_at, via_broadcast, from_name, to_name)
         VALUES ('cli', 'ses_b', 'fyi again', '${nowIso()}', 1, 'Jeff Ober', 'bob-a0001')`,
      );
      await capped.deliverPending();
      expect(deliveries.length).toBe(2);
      expect(deliveries[1].count).toBe(1);
      const pending = db.pendingChatNotifications(["ses_b"], cutoffAgo(15));
      expect(pending.length).toBe(1);
    });
    capped.dispose();
  });

  test("agent mail in the batch lifts the user-broadcast wake gate", async () => {
    // One agent row makes the batch mixed: the agent message justifies
    // the turn, and the CLI rows ride along in the same prompt - even
    // with an (empty) tab signal that would hold a user-only batch.
    db.sendChatMessage("ses_a", "bob-a0001", "agent mail");
    raw.run(
      `INSERT INTO chat_messages (from_session, to_session, body, created_at, via_broadcast, from_name, to_name)
       VALUES ('cli', 'ses_b', 'user words', '${nowIso()}', 1, 'Jeff Ober', 'bob-a0001')`,
    );
    gateOpen = true;
    const gated = new ChatPoller({
      store: db,
      hostedSessions: () => hosted,
      openTabs: () => new Set<string>(),
      deliver: async (sessionID, senders, count, batch) => {
        deliveries.push({ sessionID, senders, count, batch });
      },
      canDeliver: (sessionID) => gateOpen && hosted.includes(sessionID),
      pollIntervalMs: 60_000,
    });
    try {
      await gated.deliverPending();
      expect(deliveries.length).toBe(1);
      expect(deliveries[0].batch).toEqual({ fromUser: true, mixed: true });
    } finally {
      gated.dispose();
    }
  });

  test("delivery failure leaves messages pending", async () => {
    // The production delivery path logs each failed delivery; the scope
    // swallows it so the expected failure does not leak into the output.
    const failing = new ChatPoller({
      store: db,
      hostedSessions: () => hosted,
      deliver: async () => {
        throw new Error("boom");
      },
      canDeliver: () => true,
      pollIntervalMs: 60_000,
    });
    await silenceConsoleError(async () => {
      db.sendChatMessage("ses_a", "bob-a0001", "hello");
      await failing.deliverPending();
      expect(db.pendingChatNotifications(["ses_b"], cutoffAgo(15)).length).toBe(1);
    });
    failing.dispose();
  });

  test("unhosted sessions are never delivered to", async () => {
    db.sendChatMessage("ses_b", "alice-a0001", "for the other process");
    gateOpen = true;
    await poller.deliverPending();
    // alice is not hosted by this poller; her host process owns delivery.
    expect(deliveries.length).toBe(0);
    expect(db.pendingChatNotifications(["ses_a"], cutoffAgo(15)).length).toBe(1);
  });

  test("the nudge rate cap stops repeated re-nudges", async () => {
    const capped = new ChatPoller({
      store: db,
      hostedSessions: () => hosted,
      deliver: async (sessionID, senders, count, batch) => {
        deliveries.push({ sessionID, senders, count, batch });
      },
      canDeliver: () => true,
      pollIntervalMs: 60_000,
      maxNudgesPerHour: 1,
    });
    await silenceConsoleError(async () => {
      db.sendChatMessage("ses_a", "bob-a0001", "first batch");
      await capped.deliverPending();
      expect(deliveries.length).toBe(1);
      // Age the delivery stamp so the re-nudge window re-opens, then poll
      // again: the hard cap holds despite the pending message.
      raw.run("UPDATE chat_messages SET delivered_at = '2020-01-01T00:00:00Z'");
      await capped.deliverPending();
      expect(deliveries.length).toBe(1);
    });
    capped.dispose();
  });

  test("the cap counts a re-nudge even when the delivered_at stamp fails", async () => {
    // The record-before-stamp ordering exists so a failing stamp cannot
    // turn into an uncounted re-delivery loop - the exact ping-pong the
    // cap exists to stop. Deliver succeeds; the stamp throws.
    const stampThrows = new ChatPoller({
      store: {
        heartbeatChatSessions: () => {},
        pendingChatNotifications: (ids, cutoff) => db.pendingChatNotifications(ids, cutoff),
        markChatDelivered: () => {
          throw new Error("db write failed");
        },
        recordChatWake: (to) => db.recordChatWake(to),
        chatWakeCount: (to, cutoff) => db.chatWakeCount(to, cutoff),
      },
      hostedSessions: () => hosted,
      deliver: async (sessionID, senders, count, batch) => {
        deliveries.push({ sessionID, senders, count, batch });
      },
      canDeliver: () => true,
      pollIntervalMs: 60_000,
      maxNudgesPerHour: 1,
    });
    // The production delivery path logs the failed stamp; the scope
    // swallows it so the expected failure does not leak into the output.
    await silenceConsoleError(async () => {
      db.sendChatMessage("ses_a", "bob-a0001", "counted even if the stamp fails");
      await stampThrows.deliverPending();
      expect(deliveries.length).toBe(1);
      // The mail stays pending (the stamp failed), but the budget is spent:
      // a later cycle must not re-deliver, stamp failure or not. The
      // sentIds marker classifies the retry as a budget-bound re-nudge
      // even though delivered_at is still NULL.
      await stampThrows.deliverPending();
      expect(deliveries.length).toBe(1);
    });
    stampThrows.dispose();
  });

  test("a FIRST delivery still delivers with the budget exhausted", async () => {
    // The live incident this fixes: a coordination hub received six
    // legitimate report batches, spent its budget, and every later batch
    // sat undelivered for 37 minutes. New mail is the recipient's actual
    // inbox - it never waits behind the cap.
    const capped = new ChatPoller({
      store: db,
      hostedSessions: () => hosted,
      deliver: async (sessionID, senders, count, batch) => {
        deliveries.push({ sessionID, senders, count, batch });
      },
      canDeliver: () => true,
      pollIntervalMs: 60_000,
      maxNudgesPerHour: 1,
    });
    await silenceConsoleError(async () => {
      db.sendChatMessage("ses_a", "bob-a0001", "first batch");
      await capped.deliverPending();
      expect(deliveries.length).toBe(1);
      // A brand-new message: never delivered, budget spent. It lands.
      db.sendChatMessage("ses_a", "bob-a0001", "second batch, fresh mail");
      await capped.deliverPending();
      expect(deliveries.length).toBe(2);
      // Only the re-nudge of delivered mail is budget-bound: age the first
      // batch's stamp so it re-queues, and confirm it is the thing held.
      db.sendChatMessage("ses_a", "bob-a0001", "third batch, fresh mail");
      raw.run("UPDATE chat_messages SET delivered_at = '2020-01-01T00:00:00Z' WHERE body = 'first batch'");
      await capped.deliverPending();
      expect(deliveries.length).toBe(3);
      expect(deliveries[2].count).toBe(1);
      const pending = db.pendingChatNotifications(["ses_b"], cutoffAgo(15));
      expect(pending.length).toBe(1);
    });
    capped.dispose();
  });

  test("a mixed batch delivers the new mail and holds the re-nudge when spent", async () => {
    const capped = new ChatPoller({
      store: db,
      hostedSessions: () => hosted,
      deliver: async (sessionID, senders, count, batch) => {
        deliveries.push({ sessionID, senders, count, batch });
      },
      canDeliver: () => true,
      pollIntervalMs: 60_000,
      maxNudgesPerHour: 1,
    });
    await silenceConsoleError(async () => {
      db.sendChatMessage("ses_a", "bob-a0001", "batch one");
      await capped.deliverPending();
      expect(deliveries.length).toBe(1);
      // Budget now spent. Age batch one's stamp (re-nudge due) and send
      // fresh mail: the cycle must deliver the fresh row and hold the
      // re-nudge, in one wake that counts only what it delivered.
      const heldId = (new Database(dbPath).query("SELECT id FROM chat_messages WHERE body = 'batch one'").get() as { id: number }).id;
      db.sendChatMessage("ses_a", "bob-a0001", "batch two, fresh");
      raw.run("UPDATE chat_messages SET delivered_at = '2020-01-01T00:00:00Z' WHERE body = 'batch one'");
      await capped.deliverPending();
      expect(deliveries.length).toBe(2);
      expect(deliveries[1].count).toBe(1);
      const pending = db.pendingChatNotifications(["ses_b"], cutoffAgo(15));
      expect(pending.length).toBe(1);
      expect(pending[0].id).toBe(heldId);
    });
    capped.dispose();
  });

  test("the wake budget survives a poller reload", async () => {
    // The budget lives in the shared DB, not process memory: a reloaded
    // plugin instance inherits the spent budget instead of resetting it.
    const first = new ChatPoller({
      store: db,
      hostedSessions: () => hosted,
      deliver: async (sessionID, senders, count, batch) => {
        deliveries.push({ sessionID, senders, count, batch });
      },
      canDeliver: () => true,
      pollIntervalMs: 60_000,
      maxNudgesPerHour: 1,
    });
    await silenceConsoleError(async () => {
      db.sendChatMessage("ses_a", "bob-a0001", "spent by the previous instance");
      await first.deliverPending();
      expect(deliveries.length).toBe(1);
      first.dispose();

      const second = new ChatPoller({
        store: db,
        hostedSessions: () => hosted,
        deliver: async (sessionID, senders, count, batch) => {
          deliveries.push({ sessionID, senders, count, batch });
        },
        canDeliver: () => true,
        pollIntervalMs: 60_000,
        maxNudgesPerHour: 1,
      });
      raw.run("UPDATE chat_messages SET delivered_at = '2020-01-01T00:00:00Z'");
      await second.deliverPending();
      // A re-nudge is due and the fresh instance has empty memory - the DB
      // budget still holds it.
      expect(deliveries.length).toBe(1);
      second.dispose();
    });
  });

  test("budget exhaustion logs once per recipient per hour, not per cycle", async () => {
    const capped = new ChatPoller({
      store: db,
      hostedSessions: () => hosted,
      deliver: async (sessionID, senders, count, batch) => {
        deliveries.push({ sessionID, senders, count, batch });
      },
      canDeliver: () => true,
      pollIntervalMs: 60_000,
      maxNudgesPerHour: 1,
    });
    db.sendChatMessage("ses_a", "bob-a0001", "one");
    await capped.deliverPending();
    raw.run("UPDATE chat_messages SET delivered_at = '2020-01-01T00:00:00Z'");
    const { lines } = await captureConsoleError(async () => {
      await capped.deliverPending();
      await capped.deliverPending();
      await capped.deliverPending();
    });
    const exhausted = lines.filter((l) => l.includes("wake budget exhausted"));
    expect(exhausted.length).toBe(1);
    expect(exhausted[0]).toContain("ses_b");
    capped.dispose();
  });

  test("the hourly sweep prunes wake rows outside the budget window", async () => {
    raw.run("INSERT INTO chat_wakes (to_session, at) VALUES ('ses_b', '2020-01-01T00:00:00Z')");
    raw.run(`INSERT INTO chat_wakes (to_session, at) VALUES ('ses_b', '${nowIso()}')`);
    await poller.poll();
    const remaining = new Database(dbPath)
      .query("SELECT COUNT(*) AS n FROM chat_wakes WHERE at <= '2020-01-02T00:00:00Z'")
      .get() as { n: number };
    expect(remaining.n).toBe(0);
  });

  test("re-nudges fire after the renudge window passes", async () => {
    db.sendChatMessage("ses_a", "bob-a0001", "hello");
    gateOpen = true;
    await poller.deliverPending();
    expect(deliveries.length).toBe(1);
    raw.run("UPDATE chat_messages SET delivered_at = '2020-01-01T00:00:00Z'");
    await poller.deliverPending();
    expect(deliveries.length).toBe(2);
  });

  test("senders deduplicate across a batch", async () => {
    reg("ses_c", "carol");
    db.sendChatMessage("ses_a", "bob-a0001", "one");
    db.sendChatMessage("ses_c", "bob-a0001", "two");
    db.sendChatMessage("ses_a", "bob-a0001", "three");
    gateOpen = true;
    await poller.deliverPending();
    expect(deliveries[0].senders.sort()).toEqual(["alice-a0001", "carol-a0001"]);
    expect(deliveries[0].count).toBe(3);
  });

  test("a departed sender renders under its snapshotted name in the wake prompt", async () => {
    db.sendChatMessage("ses_a", "bob-a0001", "from a sender about to leave");
    db.unregisterChatSession("ses_a");
    gateOpen = true;
    await poller.deliverPending();
    // The send captured the sender's name on the row, and names are never
    // reassigned - the name survives the directory row disappearing.
    const last = deliveries[deliveries.length - 1];
    expect(last.senders).toEqual(["alice-a0001"]);
  });

  test("a legacy NULL-snapshot row from a departed sender still renders unknown", async () => {
    // Fixture surgery: a row written before the snapshot columns existed.
    raw.run("INSERT INTO chat_messages (from_session, to_session, body) VALUES ('ses_a', 'ses_b', 'legacy')");
    db.unregisterChatSession("ses_a");
    gateOpen = true;
    await poller.deliverPending();
    // No snapshot and no roster row: the shared unknown convention is the
    // last fallback, same as chat_read.
    const last = deliveries[deliveries.length - 1];
    expect(last.senders).toEqual([`unknown (${"ses_a".slice(0, 12)}, departed)`]);
  });

  test("the poller's hourly sweep prunes stale auto rows", async () => {
    // A store fake that records prune calls, wired through the optional
    // ChatPollerStore method - the exact seam a regression would hide in.
    const prunes: string[] = [];
    const wakePrunes: string[] = [];
    const sweepPoller = new ChatPoller({
      store: {
        heartbeatChatSessions: () => {},
        pendingChatNotifications: (ids, cutoff) => db.pendingChatNotifications(ids, cutoff),
        markChatDelivered: (ids) => db.markChatDelivered(ids),
        recordChatWake: (to) => db.recordChatWake(to),
        chatWakeCount: (to, cutoff) => db.chatWakeCount(to, cutoff),
        pruneStaleChatAuto: (cutoff) => {
          prunes.push(cutoff);
          return 0;
        },
        pruneChatWakes: (cutoff) => {
          wakePrunes.push(cutoff);
        },
      },
      hostedSessions: () => [],
      deliver: async () => {},
      canDeliver: () => true,
      pollIntervalMs: 60_000,
    });
    // First poll sweeps immediately (#lastPrune starts at 0).
    await sweepPoller.poll();
    expect(prunes.length).toBe(1);
    // The wake-budget table rides the same sweep, pruned to its own window.
    expect(wakePrunes.length).toBe(1);
    expect(new Date(wakePrunes[0]).getTime()).toBeLessThan(Date.now() - 59 * 60_000);
    // The cutoff is the TTL: 7 days back.
    const cutoff = prunes[0];
    expect(new Date(cutoff).getTime()).toBeLessThan(Date.now() - 6.9 * 24 * 3600_000);
    // A poll an hour later sweeps again; a poll seconds later does not.
    await sweepPoller.poll();
    expect(prunes.length).toBe(1);
    sweepPoller.dispose();
  });

  test("start/stop/dispose manage the timer", () => {
    expect(poller.running).toBe(false);
    poller.start();
    expect(poller.running).toBe(true);
    poller.start(); // idempotent
    poller.stop();
    expect(poller.running).toBe(false);
    poller.dispose();
    expect(poller.running).toBe(false);
  });

  // The wake-swallow detector (issue #25): a wake prompt can be accepted
  // without ever executing - the observed cause is a session whose project
  // location switched mid-life. The detector arms on every successful wake
  // and judges on later poll cycles from the session's live activity time.
  describe("wake-swallow detector", () => {
    let activityCalls: string[];
    let warns: { sessionID: string; wakeAt: number }[];
    let condemned: string[];
    let swallowPoller: ChatPoller;
    // Latest-wins activity stub per test: 1 = stale (never turned),
    // null = unreadable, Date.now() = healthy.
    let lastActivity: number | null;
    let hostedSet: string[];

    beforeEach(() => {
      activityCalls = [];
      warns = [];
      condemned = [];
      lastActivity = 1;
      hostedSet = ["ses_b"];
      swallowPoller = new ChatPoller({
        store: db,
        hostedSessions: () => [...hostedSet],
        deliver: async () => {},
        canDeliver: () => true,
        pollIntervalMs: 60_000,
        swallowWatchMs: 0,
        sessionActivity: async (sessionID) => {
          activityCalls.push(sessionID);
          return lastActivity;
        },
        onSwallow: async (sessionID, detail) => {
          warns.push({ sessionID, wakeAt: detail.wakeAt });
        },
        onSwallowDead: (sessionID) => {
          condemned.push(sessionID);
        },
      });
    });

    afterEach(() => {
      swallowPoller.dispose();
    });

    const armBob = () => db.sendChatMessage("ses_a", "bob-a0001", "wake me");

    test("a silent wake warns once, then condemns after three consecutive observations", async () => {
      armBob();
      await swallowPoller.poll(); // delivers + arms; same cycle judges (watch window 0)
      await swallowPoller.poll();
      await swallowPoller.poll(); // third consecutive silence -> condemn
      expect(warns.length).toBe(1);
      expect(warns[0].sessionID).toBe("ses_b");
      expect(condemned).toEqual(["ses_b"]);
      // Exactly one judgment per poll: three polls, three activity reads.
      expect(activityCalls).toEqual(["ses_b", "ses_b", "ses_b"]);
      // The condemned watch is gone: a fourth poll judges nothing.
      await swallowPoller.poll();
      expect(activityCalls.length).toBe(3);
    });

    test("a turn after the wake resolves the watch silently", async () => {
      lastActivity = Date.now() + 1_000; // the wake produced a turn
      armBob();
      await swallowPoller.poll();
      expect(warns).toEqual([]);
      expect(condemned).toEqual([]);
      // The watch resolved: no further judgment.
      await swallowPoller.poll();
      expect(activityCalls.length).toBe(1);
    });

    test("an unreadable activity time drops the watch fail-open", async () => {
      lastActivity = null; // host unreachable / unknown session
      armBob();
      await swallowPoller.poll();
      expect(warns).toEqual([]);
      expect(condemned).toEqual([]);
      await swallowPoller.poll();
      expect(activityCalls.length).toBe(1);
    });

    test("armed watches survive un-hosting - the old instance is the only observer left", async () => {
      armBob();
      await swallowPoller.poll(); // delivers + arms
      hostedSet = []; // the location-switch release dropped the recipient
      await swallowPoller.poll();
      // The detector kept watching: it read activity and warned, even
      // though this poller no longer hosts the recipient.
      expect(activityCalls.length).toBe(2);
      expect(warns.length).toBe(1);
    });
  });

  // Directory re-verification (issue #25 fast path): the poller runs the
  // injected callback on poll cycles, before delivery, so a hosted session
  // that moved away is released before the same cycle could spend a wake
  // prompt on it. The callback itself (the db read plus the release) is
  // wired in runtime.ts and pinned in state-persistence.test.ts.
  describe("directory re-verification cadence", () => {
    let calls: string[];
    let reverifyPoller: ChatPoller;

    const makeReverifyPoller = (everyCycles?: number): ChatPoller =>
      new ChatPoller({
        store: db,
        hostedSessions: () => ["ses_b"],
        deliver: async () => {
          calls.push("deliver");
        },
        canDeliver: () => true,
        pollIntervalMs: 60_000,
        reverifyDirectories: () => {
          calls.push("reverify");
        },
        ...(everyCycles === undefined ? {} : { reverifyEveryCycles: everyCycles }),
      });

    beforeEach(() => {
      calls = [];
      reverifyPoller = makeReverifyPoller();
    });

    afterEach(() => {
      reverifyPoller.dispose();
    });

    test("runs on every cycle, before delivery", async () => {
      db.sendChatMessage("ses_a", "bob-a0001", "wake me");
      await reverifyPoller.poll();
      // Fresh mail for the second cycle: poll 1's delivery stamped its row
      // delivered, and a delivered-but-just-now row is inside the re-nudge
      // window (15 minutes), so it correctly re-delivers nothing.
      db.sendChatMessage("ses_a", "bob-a0001", "wake me again");
      await reverifyPoller.poll();
      expect(calls).toEqual(["reverify", "deliver", "reverify", "deliver"]);
    });

    test("reverifyEveryCycles=3 runs on every third cycle only", async () => {
      reverifyPoller.dispose();
      reverifyPoller = makeReverifyPoller(3);
      for (let i = 0; i < 5; i++) await reverifyPoller.poll();
      expect(calls).toEqual(["reverify"]); // cycle 3 only; 6 would be next
    });
  });

  describe("skipped-wake accounting (DeliverySkippedError)", () => {
    // The guard's dead-directory rejection, fed to the poller through the
    // injected deliver seam (chat.ts cannot import runtime.ts, so the
    // poller tests the CLASS, not the guard).
    let attempts: string[];
    let warns: { sessionID: string; wakeAt: number }[];
    let condemned: string[];
    let skipPoller: ChatPoller;
    // 0 = the guard skip (nothing sent); 1 = the wake went out.
    let failureMode: "skip" | "none";

    beforeEach(() => {
      attempts = [];
      warns = [];
      condemned = [];
      failureMode = "skip";
      skipPoller = new ChatPoller({
        store: db,
        hostedSessions: () => ["ses_b"],
        deliver: async (sessionID) => {
          attempts.push(sessionID);
          if (failureMode === "skip") throw new DeliverySkippedError(sessionID, "/gone");
        },
        canDeliver: () => true,
        pollIntervalMs: 60_000,
        swallowWatchMs: 0,
        sessionActivity: async () => 1, // stale: no turn ever follows a skip
        onSwallow: async (sessionID, detail) => {
          warns.push({ sessionID, wakeAt: detail.wakeAt });
        },
        onSwallowDead: (sessionID) => {
          condemned.push(sessionID);
        },
      });
    });

    afterEach(() => {
      skipPoller.dispose();
    });

    test("a skipped wake keeps the mail pending, unstamped, and off the wake budget", async () => {
      db.sendChatMessage("ses_a", "bob-a0001", "still pending");
      // The failed-delivery log is expected; capture it so the run's stderr
      // stays clean, and pin that the skip was logged against ses_b.
      const { lines } = await captureConsoleError(() => skipPoller.poll());
      expect(lines.length).toBe(1);
      expect(lines[0]).toContain("[thatch] chat delivery to ses_b failed: DeliverySkippedError");
      const pending = db.pendingChatNotifications(["ses_b"], cutoffAgo(15));
      expect(pending.length).toBe(1);
      expect(pending[0].delivered_at).toBeNull();
    });

    test("consecutive skips advance the watch and condemn - the missed-event gap", async () => {
      // A plugin reload across a move re-hosts the moved session at the
      // old instance WITHOUT the session.moved event: every cycle skips.
      // The skips themselves must walk the watch to condemnation.
      db.sendChatMessage("ses_a", "bob-a0001", "retry me");
      const { lines } = await captureConsoleError(async () => {
        await skipPoller.poll();
        await skipPoller.poll();
        await skipPoller.poll();
      });
      expect(lines.length).toBe(3);
      expect(condemned).toEqual(["ses_b"]);
      expect(warns.length).toBe(1);
    });

    test("wedged-not-dead: the retry lands once the wedge clears", async () => {
      db.sendChatMessage("ses_a", "bob-a0001", "wake me when I unstuck");
      failureMode = "skip";
      // The first cycle's skip logs the expected failed-delivery line;
      // capture it so the run's stderr stays clean.
      const { lines } = await captureConsoleError(() => skipPoller.poll());
      expect(lines.length).toBe(1);
      failureMode = "none";
      // The wedge clears and the session turns; the next cycle delivers.
      await skipPoller.poll();
      expect(attempts.length).toBe(2);
      // Delivered: nothing needs a first delivery or a re-nudge.
      expect(db.pendingChatNotifications(["ses_b"], cutoffAgo(15)).length).toBe(0);
      expect(condemned).toEqual([]);
    });
  });

  describe("wake spreading", () => {
    // The injected sleep records the gaps instead of waiting, so the
    // assertions pin the spacing the poller chose, not wall-clock time.
    const recordingSleep = (gaps: number[]) => async (ms: number) => {
      gaps.push(ms);
    };

    test("a multi-recipient cycle spreads wake prompts evenly across the window", async () => {
      const recipients = [
        ["ses_c", "carol"],
        ["ses_d", "dave"],
        ["ses_e", "erin"],
        ["ses_f", "frank"],
      ] as const;
      for (const [id, base] of recipients) reg(id, base);
      for (const [, base] of recipients) db.sendChatMessage("ses_a", `${base}-a0001`, `ping ${base}`);
      const gaps: number[] = [];
      const woken: string[] = [];
      const spread = new ChatPoller({
        store: db,
        hostedSessions: () => recipients.map(([id]) => id),
        deliver: async (sessionID) => {
          woken.push(sessionID);
        },
        canDeliver: () => true,
        pollIntervalMs: 60_000,
        wakeSpreadMs: 5_000,
        sleep: recordingSleep(gaps),
      });
      try {
        await spread.deliverPending();
        // First wake immediate; each later one one window/count further
        // in (5000/4 = 1250ms gaps).
        expect(woken.length).toBe(4);
        expect(gaps).toEqual([1_250, 1_250, 1_250]);
        // Every recipient's delivered_at landed despite the gaps.
        expect(db.pendingChatNotifications(recipients.map(([id]) => id), cutoffAgo(15)).length).toBe(0);
      } finally {
        spread.dispose();
      }
    });

    test("a single-recipient cycle adds no delay", async () => {
      const gaps: number[] = [];
      const single = new ChatPoller({
        store: db,
        hostedSessions: () => ["ses_b"],
        deliver: async () => {},
        canDeliver: () => true,
        pollIntervalMs: 60_000,
        wakeSpreadMs: 5_000,
        sleep: recordingSleep(gaps),
      });
      try {
        db.sendChatMessage("ses_a", "bob-a0001", "solo ping");
        await single.deliverPending();
        expect(gaps).toEqual([]);
      } finally {
        single.dispose();
      }
    });

    test("a zero window fires wakes back to back", async () => {
      reg("ses_c", "carol");
      db.sendChatMessage("ses_a", "bob-a0001", "to bob");
      db.sendChatMessage("ses_a", "carol-a0001", "to carol");
      const gaps: number[] = [];
      const woken: string[] = [];
      const off = new ChatPoller({
        store: db,
        hostedSessions: () => ["ses_b", "ses_c"],
        deliver: async (sessionID) => {
          woken.push(sessionID);
        },
        canDeliver: () => true,
        pollIntervalMs: 60_000,
        wakeSpreadMs: 0,
        sleep: recordingSleep(gaps),
      });
      try {
        await off.deliverPending();
        expect(woken.length).toBe(2);
        expect(gaps).toEqual([]);
      } finally {
        off.dispose();
      }
    });

    test("a large batch finishes inside the window", async () => {
      // 60 recipients: 59 gaps of window/60 sum to just under the window,
      // so the pass completes well before the next 30s poll tick.
      const ids: string[] = [];
      for (let i = 0; i < 60; i++) {
        const base = `bulk${i}`;
        const id = `ses_bulk_${i}`;
        reg(id, base);
        db.sendChatMessage("ses_a", `${base}-a0001`, `ping ${i}`);
        ids.push(id);
      }
      const gaps: number[] = [];
      const woken: string[] = [];
      const bulk = new ChatPoller({
        store: db,
        hostedSessions: () => ids,
        deliver: async (sessionID) => {
          woken.push(sessionID);
        },
        canDeliver: () => true,
        pollIntervalMs: 60_000,
        wakeSpreadMs: 5_000,
        sleep: recordingSleep(gaps),
      });
      try {
        await bulk.deliverPending();
        expect(woken.length).toBe(60);
        expect(gaps.length).toBe(59);
        expect(gaps.every((g) => g === 5_000 / 60)).toBe(true);
        expect(gaps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(5_000);
      } finally {
        bulk.dispose();
      }
    });
  });
});

describe("wake gate", () => {
  // The gate decides wake delivery for the chat poller AND the watcher
  // registry. The absence case is load-bearing: the `-s` startup session
  // is hosted before it emits any status event, so a gate that rejected
  // on map-absence would leave it mail-deaf (beating fine, never woken).
  const gate = (over?: {
    compacting?: boolean;
    mapped?: string;
  }) => {
    const canPrompt = createWakeGate({
      isCompacting: () => over?.compacting ?? false,
      mappedStatus: () => over?.mapped,
    });
    return { canPrompt };
  };

  test("map-absent session wakes (absence is not evidence of busy)", () => {
    const { canPrompt } = gate({});
    expect(canPrompt("ses_quiet")).toBe(true);
  });

  test("known busy/retry rejects", () => {
    expect(gate({ mapped: "busy" }).canPrompt("ses_busy")).toBe(false);
    expect(gate({ mapped: "retry" }).canPrompt("s")).toBe(false);
    // Mapped idle and unknown-but-mapped states wake.
    expect(gate({ mapped: "idle" }).canPrompt("s")).toBe(true);
  });

  test("compacting fails closed", () => {
    expect(gate({ compacting: true }).canPrompt("ses_c")).toBe(false);
  });
});

describe("chat delivery selection", () => {
  beforeEach(() => {
    reg("ses_a", "alice");
    reg("ses_b", "bob");
  });

  test("undelivered unread messages are pending; delivered ones are not", () => {
    db.sendChatMessage("ses_a", "bob-a0001", "hello");
    let pending = db.pendingChatNotifications(["ses_b"], cutoffAgo(15));
    expect(pending.length).toBe(1);
    expect(pending[0].from_name).toBe("alice-a0001");

    db.markChatDelivered(pending.map((m) => m.id));
    // Fresh delivery inside the re-nudge window: nothing pending.
    pending = db.pendingChatNotifications(["ses_b"], cutoffAgo(15));
    expect(pending.length).toBe(0);
  });

  test("read messages are never pending", () => {
    db.sendChatMessage("ses_a", "bob-a0001", "hello");
    db.readChatMessages("ses_b");
    expect(db.pendingChatNotifications(["ses_b"], cutoffAgo(15)).length).toBe(0);
  });

  test("delivered-but-unread messages re-queue once the re-nudge window passes", () => {
    db.sendChatMessage("ses_a", "bob-a0001", "hello");
    const pending = db.pendingChatNotifications(["ses_b"], cutoffAgo(15));
    db.markChatDelivered(pending.map((m) => m.id));
    // Age the delivery stamp past any plausible re-nudge window.
    raw.run("UPDATE chat_messages SET delivered_at = '2020-01-01T00:00:00Z'");
    const requeued = db.pendingChatNotifications(["ses_b"], cutoffAgo(15));
    expect(requeued.length).toBe(1);
    expect(requeued[0].id).toBe(pending[0].id);
  });

  test("pending selection only covers the given sessions", () => {
    reg("ses_c", "carol");
    db.sendChatMessage("ses_a", "bob-a0001", "for bob");
    db.sendChatMessage("ses_a", "carol-a0001", "for carol");
    const pending = db.pendingChatNotifications(["ses_b"], nowIso());
    expect(pending.length).toBe(1);
    expect(pending[0].to_session).toBe("ses_b");
  });

  test("unregistering stops wake selection for kept-but-unread mail", () => {
    db.sendChatMessage("ses_a", "bob-a0001", "unread after exit");
    // Degenerate zero-minute window: everything unread is selectable.
    expect(db.pendingChatNotifications(["ses_b"], nowIso()).length).toBe(1);
    db.unregisterChatSession("ses_b");
    // The mail is kept (still unread, chat_read can still drain it), but
    // no wake prompt may target a session that left the directory.
    expect(db.unreadChatCount("ses_b")).toBe(1);
    expect(db.pendingChatNotifications(["ses_b"], nowIso()).length).toBe(0);
  });
});

describe("staleness", () => {
  test("isStale flips on heartbeat age", () => {
    reg("ses_a", "alice");
    const fresh = db.listChatSessions()[0];
    expect(isStale(fresh)).toBe(false);
    raw.run("UPDATE chat_sessions SET last_seen = '2020-01-01T00:00:00Z'");
    const stale = db.listChatSessions()[0];
    expect(isStale(stale)).toBe(true);
  });

  test("heartbeat refreshes last_seen for hosted sessions only", () => {
    reg("ses_hosted", "alice");
    reg("ses_other", "bob");
    raw.run("UPDATE chat_sessions SET last_seen = '2020-01-01T00:00:00Z'");
    db.heartbeatChatSessions(["ses_hosted"]);
    const rows = new Map(db.listChatSessions().map((r) => [r.session_id, r]));
    expect(isStale(rows.get("ses_hosted")!)).toBe(false);
    expect(isStale(rows.get("ses_other")!)).toBe(true);
  });
});

describe("chatLiveness and roster split", () => {
  const NOW = Date.parse("2026-09-14T12:00:00Z");
  const ago = (ms: number) => new Date(NOW - ms).toISOString();
  const row = (over: Partial<ChatSessionRow>) =>
    ({
      session_id: "ses_x", name: "x-a0001", topic: null, project: "p",
      host_kind: "opencode", registered_at: "2026-09-14T11:00:00Z",
      last_seen: ago(5_000), worktree: null,
      ...over,
    }) as ChatSessionRow;

  test("stale is two missed beats: one late beat is still fresh", () => {
    expect(CHAT_STALE_MS).toBe(2 * CHAT_POLL_INTERVAL_MS);
    expect(chatLiveness(row({ last_seen: ago(CHAT_POLL_INTERVAL_MS + 5_000) }), NOW)).toBe("recent");
    expect(chatLiveness(row({ last_seen: ago(CHAT_STALE_MS) }), NOW)).toBe("recent");
    expect(chatLiveness(row({ last_seen: ago(CHAT_STALE_MS + 1) }), NOW)).toBe("stale");
  });

  test("fresh heartbeat splits open vs recent on the open-tab set", () => {
    const tabs = new Set(["ses_x"]);
    // Tab present: OPEN (session presence). Same heartbeat without a tab:
    // RECENT (host alive, presence unknown). No tab set at all degrades
    // everything to RECENT - never a false OPEN.
    expect(chatLiveness(row({ session_id: "ses_x" }), NOW, tabs)).toBe("open");
    expect(chatLiveness(row({ session_id: "ses_y" }), NOW, tabs)).toBe("recent");
    expect(chatLiveness(row({ session_id: "ses_x" }), NOW, new Set())).toBe("recent");
    expect(chatLiveness(row({ session_id: "ses_x" }), NOW)).toBe("recent");
    // Staleness wins over tab membership: a stale row with a tab is STALE.
    expect(chatLiveness(row({ session_id: "ses_x", last_seen: ago(CHAT_STALE_MS + 1) }), NOW, tabs)).toBe("stale");
  });

  test("mcp rows are turn-driven: idle is the normal between-prompts state", () => {
    expect(chatLiveness(row({ host_kind: "mcp" }), NOW)).toBe("active");
    expect(chatLiveness(row({ host_kind: "mcp", last_seen: ago(CHAT_STALE_MS + 1) }), NOW)).toBe("idle");
  });

  test("splitChatRoster splits fresh opencode rows into active (open tab) and recent; mcp rows are always active", () => {
    const tabbed = row({ session_id: "ses_f", name: "f-a0001" });
    const tabless = row({ session_id: "ses_r", name: "r-a0001" });
    const dead = row({ session_id: "ses_d", name: "d-a0001", last_seen: ago(CHAT_STALE_MS + 1) });
    const mcp = row({ session_id: "ses_m", name: "m-a0001", host_kind: "mcp", last_seen: ago(CHAT_STALE_MS + 1) });
    // Without the tab set every fresh opencode row degrades to recent -
    // chatLiveness's honest-degradation rule, never a false open.
    const degraded = splitChatRoster([tabbed, tabless, dead, mcp], NOW);
    expect(degraded.active.map((r) => r.session_id)).toEqual(["ses_m"]);
    expect(degraded.recent.map((r) => r.session_id)).toEqual(["ses_f", "ses_r"]);
    expect(degraded.stale.map((r) => r.session_id)).toEqual(["ses_d"]);
    // With the tab set, the tabbed row is active, the tab-less one recent.
    const split = splitChatRoster([tabbed, tabless, dead, mcp], NOW, null, new Set(["ses_f"]));
    expect(split.active.map((r) => r.session_id)).toEqual(["ses_f", "ses_m"]);
    expect(split.recent.map((r) => r.session_id)).toEqual(["ses_r"]);
    expect(split.stale.map((r) => r.session_id)).toEqual(["ses_d"]);
  });

  test("sortChatRoster orders by project, then most recently seen; unknown project last", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const zeta = row({ session_id: "ses_z", name: "z-a0001", project: "zeta/app", last_seen: ago(2 * DAY) });
    const alphaOld = row({ session_id: "ses_a2", name: "a2-a0001", project: "alpha/app", last_seen: ago(DAY) });
    const alphaNew = row({ session_id: "ses_a1", name: "a1-a0001", project: "alpha/app", last_seen: ago(60_000) });
    const orphan = row({ session_id: "ses_o", name: "o-a0001", project: null, last_seen: ago(60_000) });
    const sorted = sortChatRoster([zeta, orphan, alphaOld, alphaNew]);
    expect(sorted.map((r) => r.session_id)).toEqual(["ses_a1", "ses_a2", "ses_z", "ses_o"]);
    // Pure ordering: the input array itself is untouched.
    expect(zeta.session_id).toBe("ses_z");
  });

  test("splitChatRoster staleCapMs hides stale rows older than the cap and reports the count", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const fresh = row({ session_id: "ses_f", name: "f-a0001" });
    const dayOld = row({ session_id: "ses_d1", name: "d1-a0001", last_seen: ago(DAY) });
    const weekOld = row({ session_id: "ses_d7", name: "d7-a0001", last_seen: ago(7 * DAY) });
    const idleMcp = row({ session_id: "ses_m", name: "m-a0001", host_kind: "mcp", last_seen: ago(7 * DAY) });
    // No cap (null): today's default for the tool surface, nothing hidden.
    expect(splitChatRoster([fresh, dayOld, weekOld, idleMcp], NOW).staleHidden).toBe(0);
    // One-day cap (the CLI default): the week-old row is hidden and
    // counted, the day-old row sits exactly at the boundary so it shows,
    // and the old-but-idle MCP row stays active (the cap only bounds the
    // stale section). The fresh row gets a tab so it stays in active -
    // without one it degrades to recent, per chatLiveness's honest-degradation rule tested above.
    const capped = splitChatRoster([fresh, dayOld, weekOld, idleMcp], NOW, DAY, new Set(["ses_f"]));
    expect(capped.stale.map((r) => r.session_id)).toEqual(["ses_d1"]);
    expect(capped.staleHidden).toBe(1);
    expect(capped.active.map((r) => r.session_id)).toEqual(["ses_f", "ses_m"]);
  });
});

describe("host-pid identity anchor", () => {
  test("records and resolves a fresh mapping when the session exists", () => {
    reg("ses_anchor", "anchor");
    db.recordChatHostPid(4242, "ses_anchor");
    expect(db.findChatSessionByHostPid(4242, 600)).toBe("ses_anchor");
  });

  test("stale mappings are ignored (pid reuse hazard)", () => {
    reg("ses_old", "oldpid");
    db.recordChatHostPid(5151, "ses_old");
    // Backdate the mapping past any reasonable freshness window.
    const raw = new Database(dbPath!);
    raw.run("UPDATE chat_host_pids SET seen_at = ?", [cutoffAgo(60)]);
    raw.close();
    expect(db.findChatSessionByHostPid(5151, 600)).toBeNull();
  });

  test("mapping to a pruned session resolves to null", () => {
    reg("ses_gone", "gonepid");
    db.recordChatHostPid(6262, "ses_gone");
    db.unregisterChatSession("ses_gone");
    expect(db.findChatSessionByHostPid(6262, 600)).toBeNull();
  });

  test("re-registration under the same session id revives the mapping", () => {
    reg("ses_back", "backpid");
    db.recordChatHostPid(7373, "ses_back");
    db.unregisterChatSession("ses_back");
    expect(db.findChatSessionByHostPid(7373, 600)).toBeNull();
    // Unregistering leaves a leave tombstone, and an opencode-kind register
    // refuses tombstoned sessions - clear it first, as an explicit rejoin
    // does.
    db.clearChatLeaveTombstone("ses_back");
    db.registerChatSession("ses_back", "p", null, "opencode");
    expect(db.findChatSessionByHostPid(7373, 600)).toBe("ses_back");
  });
});

describe("continuation adoption", () => {
  test("continuedInTarget reads the hand-off record from the file tail", () => {
    const dir = mkdtempSync(join(tmpdir(), "thatch-cont-"));
    try {
      const file = join(dir, "aaaa-1111.jsonl");
      writeFileSync(file, '{"type":"user","message":{"content":"hi"}}\n{"type":"continued-in","sessionId":"aaaa-1111","continuedInSessionId":"bbbb-2222"}\n');
      expect(continuedInTarget(file)).toBe("bbbb-2222");
      writeFileSync(file, '{"type":"user","message":{"content":"hi"}}\n{"type":"assistant","message":{"content":"hello"}}\n');
      expect(continuedInTarget(file)).toBeNull();
      writeFileSync(file, "not json\n");
      expect(continuedInTarget(file)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("scanPredecessorTranscript finds the sibling handing off to this session", () => {
    const dir = mkdtempSync(join(tmpdir(), "thatch-cont-"));
    try {
      writeFileSync(join(dir, "old-one.jsonl"), '{"type":"continued-in","sessionId":"old-one","continuedInSessionId":"new-one"}\n');
      writeFileSync(join(dir, "unrelated.jsonl"), '{"type":"continued-in","sessionId":"x","continuedInSessionId":"y"}\n');
      writeFileSync(join(dir, "new-one.jsonl"), '{"type":"user"}\n');
      expect(scanPredecessorTranscript(join(dir, "new-one.jsonl"), "new-one")).toBe("old-one");
      expect(scanPredecessorTranscript(join(dir, "old-one.jsonl"), "old-one")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resolveRegisteredPredecessor walks to the nearest registered ancestor", () => {
    const dir = mkdtempSync(join(tmpdir(), "thatch-cont-"));
    try {
      // Chain: gen0 -> gen1 -> gen2 (the hook knows only gen2).
      writeFileSync(join(dir, "gen0.jsonl"), `{"type":"continued-in","sessionId":"gen0","continuedInSessionId":"gen1"}\n`);
      writeFileSync(join(dir, "gen1.jsonl"), `{"type":"continued-in","sessionId":"gen1","continuedInSessionId":"gen2"}\n`);
      writeFileSync(join(dir, "gen2.jsonl"), '{"type":"user"}\n');
      // Nothing registered -> null.
      expect(resolveRegisteredPredecessor(join(dir, "gen2.jsonl"), "gen2", () => null)).toBeNull();
      // gen1 registered -> adopt gen1.
      expect(resolveRegisteredPredecessor(join(dir, "gen2.jsonl"), "gen2", (id) => (id === "gen1" ? "mcp_gen1" : null))).toBe("mcp_gen1");
      // Only gen0 registered -> walk through gen1 and adopt gen0.
      expect(resolveRegisteredPredecessor(join(dir, "gen2.jsonl"), "gen2", (id) => (id === "gen0" ? "mcp_gen0" : null))).toBe("mcp_gen0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("continueSession moves the identity, mail, anchors, and tombstone", () => {
    reg("ses_old_cont", "oldname");
    const anchor = db.registerChatSession("ses_old_cont", "p", null, "mcp");
    if (!anchor.ok) throw new Error(`anchor registration failed: ${anchor.error}`);
    const expectedName = anchor.name;
    reg("ses_peer_cont", "peername");
    db.sendChatMessage("ses_peer_cont", "ses_old_cont", "mail for you");
    db.sendChatMessage("ses_old_cont", "ses_peer_cont", "and one back");
    db.recordChatHostPid(999, "ses_old_cont");

    db.continueChatSession("ses_old_cont", "ses_new_cont");
    // The row is gone from the old key...
    expect(db.findChatSession("ses_old_cont")).toBeNull();
    // ...and lives on the new key under the SAME name, with the mail.
    const row = db.findChatSession("ses_new_cont");
    expect(row?.name).toBe(expectedName);
    const mail = db.readChatMessages("ses_new_cont");
    expect(mail.length).toBe(1); // the peer's unread mail followed
    // The host-pid anchor points at the new key.
    expect(db.findChatSessionByHostPid(999, 600)).toBe("ses_new_cont");

    // A leave tombstone follows the conversation too. (One is created by
    // unregistering, which deletes the row - so it is seeded directly here
    // to test the migration of a tombstone coexisting with a live row.)
    const raw = new Database(dbPath!);
    raw.run(
      "INSERT INTO chat_leave_tombstones (session_id, left_at) VALUES (?, ?)",
      ["ses_new_cont", cutoffAgo(1)],
    );
    raw.close();
    db.continueChatSession("ses_new_cont", "ses_newer_cont");
    expect(db.hasChatLeaveTombstone("ses_new_cont")).toBe(false);
    expect(db.hasChatLeaveTombstone("ses_newer_cont")).toBe(true);
  });

  test("continueSession with no old row is a no-op", () => {
    db.continueChatSession("ses_never_was", "ses_whatever");
    expect(db.findChatSession("ses_whatever")).toBeNull();
  });
});

describe("chat name reclaim after reap", () => {
  test("a reaped auto session reclaims its name; other sessions never do", () => {
    const dir = mkdtempSync(join(tmpdir(), "thatch-reclaim-"));
    // ThatchDB owns the schema; the store shares the file (WAL, like prod).
    const schemaDb = new ThatchDB(join(dir, "test.db"));
    schemaDb.close();
    // The store's handle is the compat layer's connection (what ChatStore
    // receives in production); raw bun:sqlite stays for seeding elsewhere.
    const raw = new CompatDatabase(join(dir, "test.db"));
    const store = new ChatStore(raw);
    // Backdate the row so the 7-day auto TTL sees it as prunable - the
    // register path stamps last_seen with now. One extra day keeps the
    // row strictly older than the cutoff (same-second equality is not
    // < cutoff).
    const expire = () => raw.run("UPDATE chat_sessions SET last_seen = ?", [cutoffAgo((CHAT_AUTO_TTL_DAYS + 1) * 24 * 60)]);
    const first = store.register("ses_reap_me", "/proj", null, "opencode");
    expect(first.ok).toBe(true);
    const name = (first as { ok: true; name: string }).name;

    // The reaper removes the row and records the claim.
    expire();
    store.pruneStaleAuto(cutoffAgo(CHAT_AUTO_TTL_DAYS * 24 * 60));
    expect(store.find(name)).toBeNull();

    // The SAME session id re-registers: reclaims its old name.
    const again = store.register("ses_reap_me", "/proj", null, "opencode");
    expect(again.ok).toBe(true);
    expect((again as { ok: true; name: string }).name).toBe(name);

    // A DIFFERENT session never receives that name: the claim was consumed,
    // and the counter only moves forward.
    const other = store.register("ses_other", "/proj", null, "opencode");
    expect(other.ok).toBe(true);
    expect((other as { ok: true; name: string }).name).not.toBe(name);

    // Reap again: the claim is re-recorded for the same session, so a
    // second crash-resume still reclaims.
    expire();
    store.pruneStaleAuto(cutoffAgo(CHAT_AUTO_TTL_DAYS * 24 * 60));
    const third = store.register("ses_reap_me", "/proj", null, "opencode");
    expect(third.ok).toBe(true);
    expect((third as { ok: true; name: string }).name).toBe(name);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("chat name claim on unregister", () => {
  test("an unregistered session reclaims its name on rejoin; other sessions never do", () => {
    const dir = mkdtempSync(join(tmpdir(), "thatch-unreg-reclaim-"));
    // ThatchDB owns the schema; the store shares the file (WAL, like prod).
    const schemaDb = new ThatchDB(join(dir, "test.db"));
    schemaDb.close();
    const raw = new CompatDatabase(join(dir, "test.db"));
    const store = new ChatStore(raw);

    const first = store.register("ses_leave_me", "/proj", null, "opencode");
    expect(first.ok).toBe(true);
    const name = (first as { ok: true; name: string }).name;

    // Unregister removes the row but records the name claim.
    expect(store.unregister("ses_leave_me", "explicit")).toBe(true);
    expect(store.find(name)).toBeNull();
    const claim = raw.query("SELECT session_id FROM chat_name_claims WHERE name = ?").get(name) as any;
    expect(claim?.session_id).toBe("ses_leave_me");

    // A DIFFERENT session never receives that name.
    const other = store.register("ses_other", "/proj", null, "opencode");
    expect(other.ok).toBe(true);
    expect((other as { ok: true; name: string }).name).not.toBe(name);

    // The SAME session id rejoins (an explicit rejoin goes through the
    // mcp-kind gate, which clears the tombstone): the exact handle comes back.
    const again = store.register("ses_leave_me", "/proj", null, "mcp");
    expect(again.ok).toBe(true);
    expect((again as { ok: true; name: string }).name).toBe(name);
    expect(raw.query("SELECT name FROM chat_name_claims WHERE session_id = ?").all("ses_leave_me")).toEqual([]);

    // Leaving again re-records the claim, so a second rejoin still reclaims.
    store.unregister("ses_leave_me", "exit");
    const third = store.register("ses_leave_me", "/proj", null, "mcp");
    expect(third.ok).toBe(true);
    expect((third as { ok: true; name: string }).name).toBe(name);
    rmSync(dir, { recursive: true, force: true });
  });

  test("a claim conflict never reassigns the standing claim", () => {
    const dir = mkdtempSync(join(tmpdir(), "thatch-claim-conflict-"));
    const schemaDb = new ThatchDB(join(dir, "test.db"));
    schemaDb.close();
    const raw = new CompatDatabase(join(dir, "test.db"));
    const store = new ChatStore(raw);

    // An erroneous state the floor should make unreachable, pinned as
    // defense-in-depth: ses_old's claim on a handle predates ses_new's live
    // row holding the same handle string. The leave must not upsert the
    // claim over to ses_new.
    raw.run(
      "INSERT INTO chat_sessions (session_id, name, project, host_kind, auto, registered_at, last_seen) VALUES ('ses_new', 'h-a0001', 'p', 'opencode', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
    );
    raw.run("INSERT INTO chat_name_claims (name, session_id) VALUES ('h-a0001', 'ses_old')");
    expect(store.unregister("ses_new", "explicit")).toBe(true);
    expect(store.find("h-a0001")).toBeNull();
    const claim = raw.query("SELECT session_id FROM chat_name_claims WHERE name = ?").get("h-a0001") as any;
    expect(claim.session_id).toBe("ses_old");
    // ses_new got no claim of its own: a rejoin draws fresh via the
    // register path's retry leg.
    expect(raw.query("SELECT name FROM chat_name_claims WHERE session_id = ?").all("ses_new")).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("the hourly sweep's parented-corpse cleanup (broadcast-wake-gap)", () => {
  // Task-tool sub-agent corpses are heartbeated FRESH by a hosted set, so
  // the TTL prune's stale-only candidate set structurally cannot see them.
  // The sweep's parented cleanup consults the host db over the FULL auto
  // roster instead and deletes those rows plus their unread mail.

  test("pruneParentedChatAuto on the real store deletes a fresh-hosted parented row and its unread mail, leaves top-level rows alone", async () => {
    reg("ses_a", "alice");
    reg("ses_top", "top-level");
    reg("ses_lens", "lens-corpse");
    // The corpse is FRESH (the hosted-corpse shape) and carries unread
    // broadcast mail; the top-level row is fresh and clean.
    db.sendChatMessage("ses_a", "lens-corpse-a0001", "intake desk note");
    expect(db.unreadChatCount("ses_lens")).toBe(1);
    // The host db knows ses_lens is parented; ses_top is not.
    const sweeping = new ThatchDB(dbPath, {
      chatParentedSessions: (ids) => new Set(ids.filter((id) => id === "ses_lens")),
    });
    try {
      const deleted = sweeping.pruneParentedChatAuto();
      expect(deleted).toBe(1);
      expect(sweeping.findChatSession("ses_lens")).toBeNull();
      expect(sweeping.findChatSession("ses_top")).toBeDefined();
      // The corpse's unread mail died with the row - the re-nudge
      // machinery has nothing left to fire on.
      expect(sweeping.unreadChatCount("ses_lens")).toBe(0);
      // The name claim is recorded (the never-reuse invariant holds for
      // every delete path, even ones that can never re-register).
      const claim = raw.query("SELECT session_id FROM chat_name_claims WHERE name = 'lens-corpse-a0001'").get() as any;
      expect(claim?.session_id).toBe("ses_lens");
    } finally {
      sweeping.close();
    }
  });

  test("an unreadable host-db consult deletes nothing (fail-open)", async () => {
    reg("ses_lens2", "lens-corpse");
    const sweeping = new ThatchDB(dbPath, { chatParentedSessions: () => null });
    try {
      expect(sweeping.pruneParentedChatAuto()).toBe(0);
      expect(sweeping.findChatSession("ses_lens2")).toBeDefined();
    } finally {
      sweeping.close();
    }
  });

  test("the poller's hourly sweep calls the parented cleanup after the TTL prune", async () => {
    const calls: string[] = [];
    const sweepPoller = new ChatPoller({
      store: {
        heartbeatChatSessions: () => {},
        pendingChatNotifications: (ids, cutoff) => db.pendingChatNotifications(ids, cutoff),
        markChatDelivered: (ids) => db.markChatDelivered(ids),
        recordChatWake: (to) => db.recordChatWake(to),
        chatWakeCount: (to, cutoff) => db.chatWakeCount(to, cutoff),
        pruneStaleChatAuto: (_cutoff) => {
          calls.push("ttl");
          return 0;
        },
        pruneParentedChatAuto: () => {
          calls.push("parented");
          return 0;
        },
      },
      hostedSessions: () => [],
      deliver: async () => {},
      canDeliver: () => true,
      pollIntervalMs: 60_000,
    });
    // First poll sweeps immediately (#lastPrune starts at 0); the parented
    // cleanup rides the same hourly gate, after the TTL prune.
    await sweepPoller.poll();
    expect(calls).toEqual(["ttl", "parented"]);
    await sweepPoller.poll();
    expect(calls).toEqual(["ttl", "parented"]);
    sweepPoller.dispose();
  });
});
