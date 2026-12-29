/**
 * The Claude Code socket wake: the bundled server's second, fast wake
 * channel. The mod's 30s poll (plugin_chat_wake -> $.prompt.submit)
 * stays as the fallback and is untouched; this loop posts pending chat
 * mail straight to the session's inbox socket (CLAUDE_CODE_MESSAGING_
 * SOCKET), which the host turns into a new turn when the session is
 * idle (live-verified 2026-12-28, v2.1.330).
 *
 * WHY THE LOOP LIVES IN THE BUNDLED SERVER: it is the one thatch process
 * that (a) knows the session's identity (the stage call anchors server
 * ppid -> raw session id), (b) holds the messaging env (the MCP
 * subprocess inherits CLAUDE_CODE_MESSAGING_SOCKET/_TOKEN and
 * CLAUDE_CODE_SESSION_ID - live-verified), and (c) rides the host's
 * own-child delivery bypass. The opencode poller gets none of those;
 * the mod has no Node APIs and cannot open a socket.
 *
 * THE CENTRAL HONESTY PROBLEM: the host ACCEPTS the post's bytes and
 * then silently drops them when crossSessionInbound is refuse/hold - a
 * poster cannot distinguish accepted-and-delivered from
 * accepted-and-dropped. Stamping delivered at post time would eat the
 * mail (every channel selects on the pending window). So the loop NEVER
 * stamps at post time: posted rows sit in-flight until ANY lifecycle
 * forward from the session arrives (a live conversation the post
 * reached), and a window that expires with no forward counts a swallow.
 * Two swallows with no confirmed post in between disable the channel -
 * the wake-swallow precedent: assume the worst, fall back loudly. The
 * mod's 30s poll carries delivery the whole time.
 *
 * TOKEN HYGIENE: the token lives in this process's env only. It is never
 * logged, never journaled, never forwarded - the journal row records
 * the socket path (presence for other readers), never the token.
 */
import * as net from "node:net";
import type { ThatchDB } from "./db";
import { gatherChatWake, withChatWakeLock, markChatWakeInFlight, clearChatWakeInFlight, snapshotChatWakeInFlight } from "./flush";

/** The wire format the host's docs show: an optional auth line (optional
 *  on macOS/Linux, required on Windows - v1 ships macOS/Linux where the
 *  socket is uid-checked and the line is optional), then one user-message
 *  line. Bounded like the sideband's UDS client, with TWO divergences:
 *  never unlink (the host owns the file), and a finer errno split
 *  (hard = ECONNREFUSED/ENOTSOCK; transient = timeout/EACCES/ENOENT -
 *  the sideband lumps them). Resolve-with-classification; no retries
 *  here - the loop retries next cycle. */
export interface PostResult {
  ok: boolean;
  /** The errno-ish classification, for the loop's failure classes. */
  kind: "ok" | "hard" | "transient";
  /** The raw errno code (ENOENT, EACCES, ...), for the loop's grace rule. */
  code?: string;
}

export type PostToInboxSocket = (socketPath: string, token: string | undefined, text: string, timeoutMs?: number) => Promise<PostResult>;

export const postToInboxSocket: PostToInboxSocket = (socketPath, token, text, timeoutMs = 5000) => {
  return new Promise((resolve) => {
    const lines: string[] = [];
    if (token) lines.push(JSON.stringify({ type: "auth", token }));
    lines.push(JSON.stringify({ type: "user", message: { role: "user", content: text } }));
    const payload = lines.join("\n") + "\n";
    const sock = new net.Socket();
    let settled = false;
    const done = (r: PostResult) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(r);
    };
    // The error handler attaches BEFORE connect (parallel-test-safe -
    // the sideband's rule): a refused/gone socket surfaces here.
    sock.on("error", (err: NodeJS.ErrnoException) => {
      const code = err.code ?? "";
      done({ ok: false, kind: code === "ECONNREFUSED" || code === "ENOTSOCK" ? "hard" : "transient", code });
    });
    sock.setTimeout(timeoutMs, () => done({ ok: false, kind: "transient" }));
    // OK resolves at the WRITE CALLBACK (the payload is in the kernel):
    // waiting for close would hang on a host that holds its side open
    // (the round-12 debug). end() sends the FIN after the data; the
    // unref lets the socket's own tail never hold the process.
    sock.on("connect", () => {
      sock.write(payload, () => {
        sock.end();
        sock.unref?.();
        done({ ok: true, kind: "ok" });
      });
    });
    sock.connect(socketPath);
  });
};

/** The wake loop's injectable timings - unit tests inject tiny values
 *  instead of sleeping real seconds. Only the CADENCE is an env knob. */
export interface SocketWakeTimings {
  /** The confirm window: a post with no forward inside it counts a swallow. */
  confirmWindowMs: number;
  /** Transient failures (timeout/EACCES/post-grace ENOENT) with no
   *  confirming post in between that disable the channel. */
  transientLimit: number;
  /** Swallows with no confirming post in between that disable the channel. */
  swallowLimit: number;
  /** A BUSY stamp older than this decays to idle (a wedged turn ages out). */
  busyDecayMs: number;
  /** ENOENT inside this window after loop start never counts (the host
   *  may create the socket file lazily after the server spawns). */
  enoentGraceMs: number;
}

export const DEFAULT_SOCKET_WAKE_TIMINGS: SocketWakeTimings = {
  confirmWindowMs: 30_000,
  transientLimit: 3,
  swallowLimit: 2,
  busyDecayMs: 120_000,
  enoentGraceMs: 60_000,
};

export interface SocketWakeLoopDeps {
  db: ThatchDB;
  /** The project directory for the journal row's directory stamp. */
  projectDir: string;
  /** The anchored raw session id, or null when no anchor exists yet (no
   *  stage call has run and no env fallback). */
  anchor: () => string | null;
  /** The session's socket path from the env, or undefined. */
  socketPath: () => string | undefined;
  /** The session's messaging token from the env, or undefined. */
  token: () => string | undefined;
  /** The lifecycle forwards' activity feed: the loop registers this
   *  handler as the consumer of every forward. Wired in src/mcp.ts at
   *  the pluginLifecycle dispatch. */
  onForward: (handle: (kind: string) => void) => void;
  /** Cadence in ms (the knob's parsed value; 0 = the caller never
   *  starts the loop). */
  cadenceMs: number;
  timings?: Partial<SocketWakeTimings>;
  /** Injected poster for tests. */
  post?: PostToInboxSocket;
  now?: () => number;
}

export interface SocketWakeLoop {
  start(): void;
  stop(): void;
  readonly running: boolean;
  readonly disabled: boolean;
  /** One cycle, exposed for tests (normally driven by the interval). */
  poll(): Promise<void>;
  /** Test seam: the forward handler the loop registered (what onForward
   *  received), so tests can drive confirmations directly. */
  handleForward(kind: string): void;
}

/**
 * The socket wake loop. One unref'd interval (the WatcherRegistry's
 * start/stop pattern; the registry already runs in this process). States:
 * DORMANT (no anchor) -> ARMED (anchor + socket env) -> DISABLED (hard
 * failure, transient limit, or swallow limit - terminal for the process
 * lifetime; a server restart starts DORMANT).
 */
export function createSocketWakeLoop(deps: SocketWakeLoopDeps): SocketWakeLoop {
  const timings: SocketWakeTimings = { ...DEFAULT_SOCKET_WAKE_TIMINGS, ...deps.timings };
  const now = deps.now ?? Date.now;
  const post = deps.post ?? postToInboxSocket;
  const startedAt = now();
  // Per-type failure counters, scoped to "no CONFIRMED post in between"
  // (only a confirmation resets them - interleaved failures cannot
  // interleave into never disabling). Not the opencode detector's
  // CHAT_SWALLOW_DEAD_COUNT=3; only the pattern is borrowed.
  let transientFailures = 0;
  let swallows = 0;
  // The one in-flight batch: ids posted and unconfirmed. While non-null,
  // the loop posts nothing new (a 2s cadence against a 30s window would
  // machine-gun the host's burst caps).
  let inFlight: number[] | null = null;
  let inFlightAt = 0;
  let disabled = false;
  let polling = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  // Session activity, fed by the lifecycle forwards. busy/realwork/ask/
  // arm/greenlight -> BUSY; complete/resolved/error -> IDLE immediately
  // (a finished turn IS idle - a decay here would put the most common
  // wake, mail right after a turn, behind a dead zone); session-end ->
  // cancel the in-flight batch without a swallow (a RECEIVED end is
  // distinguishable from silence - and NOT a channel failure). An empty
  // map reads as IDLE.
  const activity = new Map<string, ActivityEntry>();

  const handleForward = (kind: string) => {
    const rawId = deps.anchor();
    if (!rawId) return;
    if (kind === "session-end") {
      if (inFlight) {
        clearChatWakeInFlight(inFlight);
        inFlight = null;
      }
      activity.delete(rawId);
      return;
    }
    const busy = kind === "busy" || kind === "realwork" || kind === "ask" || kind === "arm" || kind === "greenlight";
    activity.set(rawId, { busy, at: now() });
    if (!busy && inFlight) {
      // A confirming forward (complete/resolved/error): the batch is
      // delivered - stamp and clear UNCONDITIONALLY. A failed stamp
      // leaves the rows pending (at-least-once); the confirmation's
      // meaning (a live conversation reached) does not depend on the
      // stamp write's success.
      const ids = inFlight;
      inFlight = null;
      clearChatWakeInFlight(ids);
      console.error(`[thatch] socket wake: confirming ${ids.length} row(s) via the ${kind} forward`);
      try {
        deps.db.markChatDelivered(ids);
      } catch (err) {
        console.error(`[thatch] socket wake: the delivered stamp failed (the poll will re-deliver): ${err}`);
      }
      transientFailures = 0;
      swallows = 0;
      journalRow(rawId);
    }
  };
  deps.onForward(handleForward);

  const journalRow = (rawId: string) => {
    const sock = deps.socketPath();
    if (!sock) return;
    try {
      deps.db.runtimeStatePut("claude_socket", rawId, { socket: sock, at: new Date().toISOString() }, deps.projectDir);
    } catch (err) {
      console.error(`[thatch] socket wake: the journal write failed: ${err}`);
    }
  };

  const journalDelete = (rawId: string) => {
    try {
      deps.db.runtimeStateDelete("claude_socket", rawId);
    } catch { /* best-effort - the row has no readers */ }
  };

  const disable = (rawId: string | null, why: string) => {
    if (rawId) journalDelete(rawId);
    console.error(`[thatch] socket wake disabled (${why}); the mod's 30s poll carries chat delivery`);
    disabled = true;
  };

  const poll = async (): Promise<void> => {
    if (polling || disabled) return;
    polling = true;
    try {
      const rawId = deps.anchor();
      if (!rawId) return; // DORMANT
      const sock = deps.socketPath();
      if (!sock) return; // no socket env - the poll path carries
      const t = now();
      // Confirm-window expiry FIRST (before any new post): a batch past
      // its window with no forward is a swallow - indistinguishable from
      // a refuse/hold drop or a user boundary (no forward fires for
      // either).
      if (inFlight && t - inFlightAt >= timings.confirmWindowMs) {
        clearChatWakeInFlight(inFlight);
        inFlight = null;
        swallows += 1;
        if (swallows >= timings.swallowLimit) {
          disable(rawId, `${swallows} swallowed posts with no confirming forward - refuse/hold or a dead-but-listening socket`);
          return;
        }
        console.error(`[thatch] socket wake: a post was swallowed (no lifecycle forward in ${timings.confirmWindowMs}ms); mail returned to pending for the poll`);
      }
      if (inFlight) return; // one in-flight batch at a time

      // Busy gate: the event-fed activity map must say IDLE (fail-open
      // on absence - the opencode gate's shape). A fresh BUSY stamp
      // skips the cycle; a stamp older than the decay is a wedged turn
      // aging out.
      const stamp = activity.get(rawId);
      if (stamp && stamp.busy && t - stamp.at < timings.busyDecayMs) return;

      const g = await withChatWakeLock(() =>
        gatherChatWake(deps.db, rawId, { excludeIds: snapshotChatWakeInFlight() }),
      );
      if (!g.text) return;
      // Budget: the shared gather already split fresh/held; the send
      // records here, at POST time (the send-time rule).
      g.recordSend();
      const res = await post(sock, deps.token(), g.text);
      if (res.kind === "ok") {
        inFlight = g.ids;
        inFlightAt = now();
        markChatWakeInFlight(g.ids);
        return;
      }
      if (res.kind === "hard") {
        disable(rawId, "the inbox socket refused or is not a socket");
        return;
      }
      // Transient: timeout, EACCES, or ENOENT. The ENOENT STARTUP GRACE
      // (round-7 finding): the host may create the socket file lazily
      // after the server spawns - an ENOENT inside the grace window
      // never counts toward the transient counter; after the grace it
      // counts like a timeout.
      if (res.code === "ENOENT" && now() - startedAt < timings.enoentGraceMs) return;
      transientFailures += 1;
      if (transientFailures >= timings.transientLimit) {
        disable(rawId, `${transientFailures} transient failures with no confirming post in between`);
        return;
      }
    } catch (err) {
      console.error(`[thatch] socket wake cycle failed: ${err}`);
    } finally {
      polling = false;
    }
  };

  const loop: SocketWakeLoop = {
    start: () => {
      if (timer !== null || deps.cadenceMs <= 0) return;
      timer = setInterval(() => void poll(), deps.cadenceMs);
      timer.unref?.();
    },
    stop: () => {
      if (timer === null) return;
      clearInterval(timer);
      timer = null;
    },
    get running() {
      return timer !== null;
    },
    get disabled() {
      return disabled;
    },
    poll,
    handleForward,
  };
  return loop;
}

interface ActivityEntry {
  busy: boolean;
  at: number;
}

// --- the knob: cadence parse, 0-check BEFORE the clamp ---

export const SOCKET_WAKE_KNOB = "THATCH_CLAUDE_SOCKET_WAKE_MS";
const KNOB_DEFAULT = 2000;
const KNOB_MIN = 500;
const KNOB_MAX = 30_000;

/** Parses the cadence knob: 0 disables (checked BEFORE the clamp - a
 *  bare Math.max(500, 0) would silently un-disable), non-numeric falls
 *  back, anything else clamps to 500..30000. */
export function socketWakeCadenceMs(env: string | undefined): number {
  if (env === undefined || env.trim() === "") return KNOB_DEFAULT;
  const parsed = Number(env);
  if (!Number.isFinite(parsed)) return KNOB_DEFAULT;
  if (parsed === 0) return 0;
  return Math.min(KNOB_MAX, Math.max(KNOB_MIN, parsed));
}
