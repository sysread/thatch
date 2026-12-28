import { loadConfig, notificationDefaults } from "./config";
import type { NotifyChannel } from "./notify";
import { sendNotification, defaultSpawner } from "./notify";
import type { ThatchDB } from "./db";

/**
 * The release-report loop (issue #35's "closing the loop"): a daily,
 * read-only check that matches sysread/thatch's releases against the local
 * registry of reports the user's agent filed through the report-filing
 * skills, and notifies locally when a release likely shipped one.
 *
 * Two signals, because the repo's release bodies are auto-generated compare
 * links that carry no issue references (verified against every published
 * release):
 *
 * - Signal A (issue state): a registered issue's state flips to closed -
 *   the strongest signal that exists today. When a NEW release was also
 *   seen since the last check, the message joins the two facts ("likely in
 *   this release"); without one, it reports the bare close.
 * - Signal B (body match): the release body references the issue by
 *   number. Dead against today's bodies; live the moment the release
 *   workflow publishes commit subjects (a separate, Jeff-gated change to
 *   .github/workflows/publish.yml).
 *
 * Mechanics follow the version-check precedent where the scope check
 * passes: fetched from the long-running processes, fire-and-forget, 5s
 * timeout, silent skip on failure. It does NOT follow version-check into
 * the tmp cache: the cursor (what was already notified) is durable state,
 * and tmp is where reapers and divergent TMPDIR eat it - it lives in the
 * release_check_state table, read and advanced inside one transaction
 * (claim-then-notify), so the plugin and the standalone server racing the
 * same daily check cannot both fire.
 *
 * Privacy posture: the check sends nothing - it fetches PUBLIC release and
 * issue state, matches locally against the registry (whose rows are the
 * tracker's own public fields), and notifies through the user's configured
 * notification path.
 */

const RELEASES_URL = "https://api.github.com/repos/sysread/thatch/releases/latest";
const ISSUE_URL = (number: number) => `https://api.github.com/repos/sysread/thatch/issues/${number}`;
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 5000;
const SOURCE = "release-reports";

export interface ReleaseCheckState {
  checkedAt: number;
  lastSeenReleaseId: number;
  notifiedIssueIds: number[];
}

export interface ReleaseCheckResult {
  /** Whether the claim advanced (a notification dispatched, or would have
   *  under the user's notification settings - the mode:none path journals
   *  a suppressed row and still reports true). */
  notified: boolean;
  /** Why the check did what it did: "capped" (checked recently), "seeded"
   *  (first run - cursor only), "unavailable" (fetch failed - retries at a
   *  later start), "nomatch", "claimed-elsewhere" (a racing process claimed
   *  the notification), or "notified". */
  reason: string;
}

interface ReleaseInfo {
  id: number;
  tagName: string;
  body: string | null;
}

/** Fetches the latest release, or null on any failure (offline, non-OK,
 *  timeout, unexpected shape). GitHub's API requires a User-Agent; the
 *  request carries no other data - nothing about the user or the machine. */
async function fetchLatestRelease(fetchImpl: typeof fetch): Promise<ReleaseInfo | null> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const res = await fetchImpl(RELEASES_URL, {
      signal: controller.signal,
      headers: { "User-Agent": "thatch-release-check (public release data only)" },
    });
    clearTimeout(timeout);
    if (!res.ok) return null;
    const data = (await res.json()) as any;
    if (typeof data?.id !== "number") return null;
    return {
      id: data.id,
      tagName: typeof data.tag_name === "string" ? data.tag_name : "",
      body: typeof data.body === "string" ? data.body : null,
    };
  } catch {
    return null;
  }
}

/** Reads a registered issue's state ("open"/"closed"), or null on failure. */
async function fetchIssueState(fetchImpl: typeof fetch, number: number): Promise<"open" | "closed" | null> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const res = await fetchImpl(ISSUE_URL(number), {
      signal: controller.signal,
      headers: { "User-Agent": "thatch-release-check (public release data only)" },
    });
    clearTimeout(timeout);
    if (!res.ok) return null;
    const data = (await res.json()) as any;
    return data?.state === "closed" ? "closed" : data?.state === "open" ? "open" : null;
  } catch {
    return null;
  }
}

/**
 * One daily check. Runs the fetches first (network never inside a
 * transaction), then claims the notifications in one transaction - re-reading
 * the cursor inside it, so a racing process's claim wins cleanly - and
 * dispatches after the claim. A dispatch lost to a crash between claim and
 * send is at-most-once by design; a notification twice is the failure mode
 * that trains the user to ignore them.
 */
export async function runReleaseCheck(deps: {
  db: ThatchDB;
  fetchImpl?: typeof fetch;
  now?: number;
  /** Dispatch override for tests. Production composes the notify_user
   *  path: mode "none" skips (journaled as suppressed), otherwise the
   *  user's channel/voice prefs, journaled either way. */
  notify?: (message: string) => Promise<unknown>;
}): Promise<ReleaseCheckResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now();

  const state = deps.db.getReleaseCheckState();
  if (state && now - state.checkedAt < CHECK_INTERVAL_MS) return { notified: false, reason: "capped" };

  const release = await fetchLatestRelease(fetchImpl);
  // A failed fetch is NOT a checked day: the cap stays open so the next
  // session start retries (the issue's "retries at a later session start").
  if (!release) return { notified: false, reason: "unavailable" };

  // First run: seed the cursor silently. Registered issues that closed
  // long ago must not fire "closed" news against an old release the user
  // has been living with all along. The empty claim advances the cursor
  // atomically and notifies nothing.
  if (!state) {
    deps.db.claimReleaseNotifications({ checkedAt: now, lastSeenReleaseId: release.id, issueIds: [] });
    return { notified: false, reason: "seeded" };
  }

  const reports = deps.db.listFiledReports();
  const newRelease = release.id > state.lastSeenReleaseId ? release : null;
  const alreadyNotified = new Set(state.notifiedIssueIds);

  const messages = new Map<number, string>();
  for (const report of reports) {
    if (alreadyNotified.has(report.number)) continue;
    // Signal B first: an explicit reference is exact news. The match is
    // boundary-anchored - "#345" must not match report #3's one lifetime
    // notification.
    if (release.body && new RegExp(`#${report.number}\\b`).test(release.body)) {
      messages.set(report.number, `A thatch release (${release.tagName}) mentions your report #${report.number}: ${report.title}`);
      continue;
    }
    // Signal A: the issue's state, only for issues not yet notified.
    const issueState = await fetchIssueState(fetchImpl, report.number);
    if (issueState !== "closed") continue;
    if (newRelease) {
      messages.set(report.number, `A new thatch release (${release.tagName}) is out and your report #${report.number} is closed - it is likely in this release: ${report.title}`);
    } else {
      messages.set(report.number, `Your report #${report.number} was closed by the maintainers: ${report.title}`);
    }
  }

  // Claim-then-notify: ONE atomic operation claims the message's issues
  // (or just advances the cursor when there is nothing to claim) and
  // returns what is genuinely fresh. A racing process's claims are
  // filtered here; the commit lands BEFORE any dispatch.
  const fresh = deps.db.claimReleaseNotifications({
    checkedAt: now,
    lastSeenReleaseId: release.id,
    issueIds: [...messages.keys()],
  });

  if (fresh.length === 0) {
    return { notified: false, reason: messages.size === 0 ? "nomatch" : "claimed-elsewhere" };
  }

  const notify = deps.notify ?? releaseNotifier(deps.db);
  for (const number of fresh) {
    await notify(messages.get(number)!);
  }
  return { notified: true, reason: "notified" };
}

/** The production dispatcher: the notify_user composition (mode gate,
 *  user's channel/voice/sound prefs) with the journal writer bound. The
 *  THATCH_NO_NOTIFY kill switch and platform support are sendNotification's
 *  own checks - they journal their outcomes, so nothing here duplicates
 *  them. */
export function releaseNotifier(db: ThatchDB): (message: string) => Promise<unknown> {
  return async (message: string) => {
    const prefs = loadConfig().config.notifications ?? {};
    const mode = prefs.mode ?? notificationDefaults().mode;
    if (mode === "none") {
      // The user chose silence. The claim still advances (notify-once
      // semantics), and the journal records what would have been said so
      // `thatch notifications` can read it back.
      db.recordNotifyJournal({ channel: "both", source: SOURCE, title: "", message, outcome: "suppressed" });
      return;
    }
    await sendNotification(
      { message, source: SOURCE, channel: mode as NotifyChannel, voice: prefs.voice, sound: prefs.sound },
      defaultSpawner,
      (entry) => db.recordNotifyJournal(entry),
    );
  };
}

/** The wiring entry point both long-running processes call at init:
 *  fire-and-forget, never blocking startup, failures silently skipped.
 *  The module flag is the activeChecker pattern's guard: an opencode v2
 *  reload rebuilds the runtime and calls start again while the previous
 *  check's fetches may still be in flight - the second start waits for
 *  the next process instead of doubling the fetch, and the transactional
 *  claim still dedups the notification either way. stopReleaseReportCheck
 *  is wired beside stopVersionChecker in both processes' teardown so a
 *  disposed runtime does not leave the flag set. */
let checkInFlight = false;

export function startReleaseReportCheck(db: ThatchDB, fetchImpl?: typeof fetch): void {
  if (checkInFlight) return;
  checkInFlight = true;
  void runReleaseCheck({ db, fetchImpl }).catch(() => {
    // Best-effort by contract: an offline or failing check retries at the
    // next process start.
  });
}

export function stopReleaseReportCheck(): void {
  checkInFlight = false;
}
