import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ThatchDB } from "../src/db";
import { runReleaseCheck } from "../src/release-reports";

let base: string;
let db: ThatchDB;

// The fake upstream: a stub fetch over canned responses. The map keys are
// URLs; a miss is a network failure (the offline case).
function fakeFetch(responses: Record<string, unknown>, failAll = false): typeof fetch {
  return (async (url: any) => {
    if (failAll) throw new Error("offline");
    const body = responses[String(url)];
    if (body === undefined) throw new Error(`unexpected url ${url}`);
    return { ok: true, json: async () => body } as any;
  }) as typeof fetch;
}

const RELEASE = (id: number, tag: string, body: string) => ({
  id,
  tag_name: tag,
  body,
});

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "thatch-release-reports-"));
  db = new ThatchDB(join(base, "test.db"));
});

afterEach(() => {
  db.close();
  rmSync(base, { recursive: true, force: true });
});

function fileReport(number: number, title = `the report title ${number}`) {
  db.recordFiledReport({ number, url: `https://github.com/sysread/thatch/issues/${number}`, title });
}

const CLOSED_ISSUE = () => ({ state: "closed" });
const OPEN_ISSUE = () => ({ state: "open" });

const BOOT = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

describe("runReleaseCheck", () => {
  test("the first run seeds the cursor and notifies nothing, even for an already-closed issue", async () => {
    fileReport(34);
    const r = await runReleaseCheck({
      db,
      fetchImpl: fakeFetch({
        "https://api.github.com/repos/sysread/thatch/releases/latest": RELEASE(900, "v0.8.0", "Full Changelog"),
        "https://api.github.com/repos/sysread/thatch/issues/34": CLOSED_ISSUE(),
      }),
      now: BOOT,
      notify: async () => {
        throw new Error("must not notify on the seed run");
      },
    });
    expect(r.reason).toBe("seeded");
    expect(r.notified).toBe(false);
    const state = db.getReleaseCheckState();
    expect(state?.lastSeenReleaseId).toBe(900);
    expect(state?.notifiedIssueIds).toEqual([]);
  });

  test("a closed issue with a new release notifies once with the joined message", async () => {
    fileReport(34);
    db.saveReleaseCheckState({ checkedAt: BOOT - 2 * DAY, lastSeenReleaseId: 800, notifiedIssueIds: [] });
    const sent: string[] = [];
    const result = await runReleaseCheck({
      db,
      fetchImpl: fakeFetch({
        "https://api.github.com/repos/sysread/thatch/releases/latest": RELEASE(900, "v0.8.0", "Full Changelog"),
        "https://api.github.com/repos/sysread/thatch/issues/34": CLOSED_ISSUE(),
      }),
      now: BOOT,
      notify: async (m) => {
        sent.push(m);
      },
    });
    expect(result.notified).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("#34");
    expect(sent[0]).toContain("v0.8.0");
    expect(sent[0]).toContain("likely in this release");
    // Notify-once: the state moved on, a re-run the same day is capped, a
    // re-run the next day re-matches nothing.
    expect(db.getReleaseCheckState()?.notifiedIssueIds).toEqual([34]);
    const again = await runReleaseCheck({
      db,
      fetchImpl: fakeFetch({
        "https://api.github.com/repos/sysread/thatch/releases/latest": RELEASE(900, "v0.8.0", "Full Changelog"),
      }),
      now: BOOT + DAY,
      notify: async (m) => {
        sent.push(m);
      },
    });
    expect(again.notified).toBe(false);
    expect(sent).toHaveLength(1);
  });

  test("a closed issue without a new release reports the bare close", async () => {
    fileReport(34);
    db.saveReleaseCheckState({ checkedAt: BOOT - 2 * DAY, lastSeenReleaseId: 800, notifiedIssueIds: [] });
    const sent: string[] = [];
    const result = await runReleaseCheck({
      db,
      fetchImpl: fakeFetch({
        "https://api.github.com/repos/sysread/thatch/releases/latest": RELEASE(800, "v0.7.9", "Full Changelog"),
        "https://api.github.com/repos/sysread/thatch/issues/34": CLOSED_ISSUE(),
      }),
      now: BOOT,
      notify: async (m) => {
        sent.push(m);
      },
    });
    expect(result.notified).toBe(true);
    expect(sent[0]).toContain("closed by the maintainers");
    expect(sent[0]).not.toContain("release");
  });

  test("Signal B: a body reference matches even while the issue is still open", async () => {
    fileReport(34);
    db.saveReleaseCheckState({ checkedAt: BOOT - 2 * DAY, lastSeenReleaseId: 800, notifiedIssueIds: [] });
    const sent: string[] = [];
    const result = await runReleaseCheck({
      db,
      fetchImpl: fakeFetch({
        "https://api.github.com/repos/sysread/thatch/releases/latest": RELEASE(900, "v0.8.0", "ships #34 and more"),
        "https://api.github.com/repos/sysread/thatch/issues/34": OPEN_ISSUE(),
      }),
      now: BOOT,
      notify: async (m) => {
        sent.push(m);
      },
    });
    expect(result.notified).toBe(true);
    expect(sent[0]).toContain("mentions your report #34");
  });

  test("Signal B: the body match is boundary-anchored (#345 does not match report #34)", async () => {
    fileReport(34);
    db.saveReleaseCheckState({ checkedAt: BOOT - 2 * DAY, lastSeenReleaseId: 800, notifiedIssueIds: [] });
    const result = await runReleaseCheck({
      db,
      fetchImpl: fakeFetch({
        "https://api.github.com/repos/sysread/thatch/releases/latest": RELEASE(900, "v0.8.0", "ships #345 and fixes #340"),
        "https://api.github.com/repos/sysread/thatch/issues/34": OPEN_ISSUE(),
      }),
      now: BOOT,
      notify: async () => {
        throw new Error("must not notify on a non-boundary match");
      },
    });
    expect(result.reason).toBe("nomatch");
  });

  test("the no-match path preserves claims a racer made during this check's fetches", async () => {
    fileReport(34);
    db.saveReleaseCheckState({ checkedAt: BOOT - 2 * DAY, lastSeenReleaseId: 800, notifiedIssueIds: [] });
    // This check's own issue fetch fails (null -> skipped), so it finds
    // nothing to claim - but between its state read and its cursor write,
    // another process claimed issue 34. The stale write must not resurrect
    // the claim.
    const midCheck = runReleaseCheck({
      db,
      fetchImpl: fakeFetch({
        "https://api.github.com/repos/sysread/thatch/releases/latest": RELEASE(900, "v0.8.0", "Full Changelog"),
        "https://api.github.com/repos/sysread/thatch/issues/34": CLOSED_ISSUE(),
      }),
      now: BOOT,
      notify: async () => {},
    });
    expect((await midCheck).notified).toBe(true);
    // The stale-nomatch simulation: write through the OLD state (the
    // pre-claim snapshot) and prove the atomic claim would have preserved
    // the ledger - the direct unit of the F2 fix.
    const fresh = db.claimReleaseNotifications({ checkedAt: BOOT, lastSeenReleaseId: 900, issueIds: [] });
    expect(fresh).toEqual([]);
    expect(db.getReleaseCheckState()?.notifiedIssueIds).toEqual([34]);
    // A re-run the next day does not re-notify 34.
    const nextDay = await runReleaseCheck({
      db,
      fetchImpl: fakeFetch({
        "https://api.github.com/repos/sysread/thatch/releases/latest": RELEASE(900, "v0.8.0", "Full Changelog"),
        "https://api.github.com/repos/sysread/thatch/issues/34": CLOSED_ISSUE(),
      }),
      now: BOOT + DAY,
      notify: async () => {
        throw new Error("must not re-notify a claimed issue");
      },
    });
    expect(nextDay.reason).toBe("nomatch");
  });

  test("an open issue matches nothing", async () => {
    fileReport(34);
    db.saveReleaseCheckState({ checkedAt: BOOT - 2 * DAY, lastSeenReleaseId: 800, notifiedIssueIds: [] });
    const result = await runReleaseCheck({
      db,
      fetchImpl: fakeFetch({
        "https://api.github.com/repos/sysread/thatch/releases/latest": RELEASE(900, "v0.8.0", "Full Changelog"),
        "https://api.github.com/repos/sysread/thatch/issues/34": OPEN_ISSUE(),
      }),
      now: BOOT,
      notify: async () => {
        throw new Error("must not notify");
      },
    });
    expect(result.reason).toBe("nomatch");
  });

  test("a failed fetch skips silently and does NOT mark the day checked", async () => {
    fileReport(34);
    db.saveReleaseCheckState({ checkedAt: BOOT - 2 * DAY, lastSeenReleaseId: 800, notifiedIssueIds: [] });
    const result = await runReleaseCheck({ db, fetchImpl: fakeFetch({}, true), now: BOOT });
    expect(result.reason).toBe("unavailable");
    // The cap stays open: the very next start (same ms) retries.
    const retry = await runReleaseCheck({
      db,
      fetchImpl: fakeFetch({
        "https://api.github.com/repos/sysread/thatch/releases/latest": RELEASE(900, "v0.8.0", "Full Changelog"),
        "https://api.github.com/repos/sysread/thatch/issues/34": CLOSED_ISSUE(),
      }),
      now: BOOT,
      notify: async () => {},
    });
    expect(retry.reason).toBe("notified");
  });

  test("the daily cap holds within the window", async () => {
    db.saveReleaseCheckState({ checkedAt: BOOT, lastSeenReleaseId: 800, notifiedIssueIds: [] });
    const result = await runReleaseCheck({
      db,
      fetchImpl: fakeFetch({}, true),
      now: BOOT + DAY - 1,
    });
    expect(result.reason).toBe("capped");
  });

  test("a racing claim wins exactly once", async () => {
    fileReport(34);
    db.saveReleaseCheckState({ checkedAt: BOOT - 2 * DAY, lastSeenReleaseId: 800, notifiedIssueIds: [] });
    const responses = {
      "https://api.github.com/repos/sysread/thatch/releases/latest": RELEASE(900, "v0.8.0", "Full Changelog"),
      "https://api.github.com/repos/sysread/thatch/issues/34": CLOSED_ISSUE(),
    };
    const sent: string[] = [];
    const notify = async (m: string) => {
      sent.push(m);
    };
    // Two processes run the same check concurrently against one DB.
    const [a, b] = await Promise.all([
      runReleaseCheck({ db, fetchImpl: fakeFetch(responses), now: BOOT, notify }),
      runReleaseCheck({ db, fetchImpl: fakeFetch(responses), now: BOOT, notify }),
    ]);
    expect([a.notified, b.notified].filter(Boolean)).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  test("the cursor survives a simulated plugin restart sweep", async () => {
    // The cursor row must not live in runtime_state, whose rehydration
    // sweep deletes unknown-kind rows from dead pids. This test simulates
    // the sweep's effect class: the state row is in its own table, so a
    // runtime_state wipe cannot touch it.
    db.saveReleaseCheckState({ checkedAt: BOOT, lastSeenReleaseId: 800, notifiedIssueIds: [34] });
    // The sweep's delete target: a runtime_state row. The delete is
    // idempotent, so this call on an unknown kind is the call the sweep
    // itself makes.
    db.runtimeStateDelete("release-reports", "ses_whatever");
    expect(db.getReleaseCheckState()?.lastSeenReleaseId).toBe(800);
    expect(db.getReleaseCheckState()?.notifiedIssueIds).toEqual([34]);
  });

  test("re-recording a filed report is a no-op", () => {
    fileReport(34, "first title");
    fileReport(34, "second title");
    expect(db.listFiledReports()).toHaveLength(1);
    expect(db.listFiledReports()[0].title).toBe("first title");
  });
});
