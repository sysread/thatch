/**
 * Watchers: event-driven notifications from external sources, delivered into
 * a live opencode session as injected prompts.
 *
 * The registry supports multiple source types behind one mechanism. The
 * first source was GitHub pull requests (source "pr"); GitHub branches
 * (source "branch") arrived second, for watching CI and workflow runs
 * against main; shell commands (source "command") arrived third, for
 * waiting on arbitrary local conditions. A source contributes: event
 * types, a fetch function that produces a snapshot of the watched state,
 * and a pure diff between two snapshots. Everything else - registry,
 * pending queue, delivery gating - is source-agnostic. The command source
 * stretches the recipe in two ways: its fetch runs the watched command
 * instead of reading an API, and its diff is a trivial exit-code check -
 * the command is a condition variable, and only its exit code is read,
 * never its output (injection hygiene: command output can be external
 * content, so it never rides a notification).
 *
 * Lifetime is deliberately process-scoped for the LIVE registry: the
 * poller and delivery state live in plugin memory, never in SQLite -
 * opencode loads thatch in-process, so the plugin process is the natural
 * owner of its watchers, and no cross-process "who polls this?" claim
 * logic is needed. The DEFINITIONS, however, are journaled to
 * runtime_state (the optional journal hook) so they survive v2 plugin
 * reloads and, as dormant rows, full restarts - see the rearm() and the
 * runtime's dormant-watcher scan.
 */

// ---------------------------------------------------------------------------
// Event types
// ---------------------------------------------------------------------------

import { sha256Hex, spawn, type Subprocess } from "./runtime-ops";

/** Event types for source "pr". */
export type PrWatcherEventType =
  | "pr_comment"
  | "pr_review_comment"
  | "pr_review_reply"
  | "pr_review_resolved"
  | "pr_review_submitted"
  | "pr_commit"
  | "pr_status"
  | "pr_description"
  | "pr_ci";

/** Event types for source "branch" (typically main): commits land, CI and workflow runs execute. */
export type BranchWatcherEventType = "branch_commit" | "branch_ci" | "branch_workflow";

/** Event types for source "command": the watched command reached a watched exit code. */
export type CommandWatcherEventType = "command_exit";

/**
 * Lifecycle event the registry itself emits, not tied to a source: a watch
 * passed its TTL and was dropped. Delivered to the owning session instead of
 * vanishing silently.
 */
export type LifecycleWatcherEventType = "watch_expired" | "watch_stalled";

export type WatcherEventType =
  | PrWatcherEventType
  | BranchWatcherEventType
  | CommandWatcherEventType
  | LifecycleWatcherEventType;

export const PR_EVENT_TYPES: PrWatcherEventType[] = [
  "pr_comment",
  "pr_review_comment",
  "pr_review_reply",
  "pr_review_resolved",
  "pr_review_submitted",
  "pr_commit",
  "pr_status",
  "pr_description",
  "pr_ci",
];

export const BRANCH_EVENT_TYPES: BranchWatcherEventType[] = [
  "branch_commit",
  "branch_ci",
  "branch_workflow",
];

export const COMMAND_EVENT_TYPES: CommandWatcherEventType[] = ["command_exit"];

/**
 * The watched exit-code set when the caller does not widen it: the command
 * is a condition variable, and exit 0 is the historical "wait is over"
 * signal. Two live consumers plus tests must agree, so the default lives
 * here and not inline: #pollOne (definitions journaled before the
 * exitCodes field existed hydrate verbatim WITHOUT the field, so the
 * poller defaults them) and createCommand.
 */
export const DEFAULT_COMMAND_EXIT_CODES: number[] = [0];

/**
 * How long a one-shot watcher polls without its event firing before it
 * sends the single verification nudge. A never-matching condition (a typo'd
 * check-run name in the condition command, a wrong URL, always-false logic)
 * is otherwise silent until the TTL expires - 8 hours by default - and two
 * such incidents (2026-11-11, 2026-12-14) were found only by luck. The
 * nudge is informational: the watch keeps waiting.
 */
export const STALL_NUDGE_MS = 30 * 60_000;

/** Every event type across all sources plus registry lifecycle events - for diagnostics and tests. */
export const WATCHER_EVENT_TYPES: WatcherEventType[] = [
  ...PR_EVENT_TYPES,
  ...BRANCH_EVENT_TYPES,
  ...COMMAND_EVENT_TYPES,
  "watch_expired",
  "watch_stalled",
];

/**
 * A single detected change, ready for delivery. Pointer data plus machine
 * status (check names, conclusions, counts) - never external content.
 */
export interface WatcherEvent {
  type: WatcherEventType;
  /** Which watch produced this event, e.g. "acme/widgets#7" or "acme/widgets@main". */
  target: string;
  /** Short summary: who/what/where plus machine status (CI conclusions) - never body text or other external content. */
  summary: string;
  url: string;
  /**
   * The id of the watch that produced this event. Absent on events journaled
   * before the field existed. The pending-queue dedup keys on it: a one-shot
   * that fired in a second registry copy (reload rehydration, adoption,
   * dormant rearm all re-add journaled definitions) must deliver ONE
   * notification, and the summary is not a stable key - command summaries
   * carry the run duration, which differs between fires.
   */
  watcherId?: string;
  /**
   * Repeat-mode coalescing count: how many watched exits collapsed into
   * this pending event before delivery. Set (greater than 1) only when a
   * repeat watcher fired again while an earlier event from the same watch
   * was still queued undelivered - the pending queue holds at most one
   * event per watcher (the dedup invariant from the 44d1981 double-fire
   * fix), so the count is how the delivered notification stays honest
   * about fires it merges.
   */
  coalescedFires?: number;
}

/** A comment seen on the PR. Only identifying fields - never comment text. */
export interface CommentRef {
  id: number;
  author: string;
  url: string;
  /** True when the comment is a reply to another review comment. */
  isReply: boolean;
}

/**
 * A review submission seen on the PR (the reviews list). Only identifying
 * fields - never the review body. Covers the bare-review case: an APPROVED
 * or CHANGES_REQUESTED with no body and no inline comments produces no
 * comment or thread events, so this is the only signal such a review gives.
 */
export interface ReviewRef {
  id: number;
  author: string;
  /** The GitHub review state: APPROVED, CHANGES_REQUESTED, COMMENTED, or DISMISSED. */
  state: string;
  url: string;
}

/** One CI check run, keyed by id in state snapshots. */
export interface CheckRunRef {
  name: string;
  status: string;
  conclusion: string | null;
  url: string | null;
}

/** One GitHub Actions workflow run, keyed by run id. */
export interface WorkflowRunRef {
  name: string;
  status: string;
  conclusion: string | null;
  url: string;
  /** What triggered the run: push, pull_request, schedule, workflow_run, ... */
  event: string;
  /** The branch the run's head commit is on (a tag-triggered run puts the TAG name here). */
  headBranch: string;
  headSha: string;
}

// ---------------------------------------------------------------------------
// Watchers: a discriminated union over sources
// ---------------------------------------------------------------------------

/**
 * The last-seen state of a PR, captured at watch creation and updated each
 * poll. Comment arrays are kept whole so each diff can name individual new
 * comments; they are capped at the fetch page size (100).
 */
export interface PrState {
  headSha: string;
  state: string;
  merged: boolean;
  title: string;
  /** SHA-256 of the PR body text - detects description edits without storing the body. */
  bodySha: string;
  lastIssueCommentId: number;
  lastReviewCommentId: number;
  /** High-water mark over review submission ids - the pr_review_submitted diff. */
  lastReviewId: number;
  issueComments: CommentRef[];
  reviewComments: CommentRef[];
  /** Review submissions, kept whole so each diff can name each new one; capped at the fetch page size (100). */
  reviews: ReviewRef[];
  /** Sorted ids of review threads currently in the resolved state. */
  resolvedThreads: string[];
  checkRuns: Record<string, CheckRunRef>;
}

/** The last-seen state of a branch. */
export interface BranchState {
  headSha: string;
  checkRuns: Record<string, CheckRunRef>;
  /** Workflow runs on the branch, keyed by run id (last 20). */
  workflowRuns: Record<string, WorkflowRunRef>;
}

export interface PrWatcher {
  id: string;
  source: "pr";
  sessionID: string;
  /** owner/repo */
  repo: string;
  pr: number;
  events: PrWatcherEventType[];
  /** One-shot: cancelled automatically after the first matching event. */
  once: boolean;
  /** Epoch ms. When now > expiresAt the watcher is silently dropped. */
  expiresAt: number;
  createdAt: number;
  state: PrState;
}

export interface BranchWatcher {
  id: string;
  source: "branch";
  sessionID: string;
  /** owner/repo */
  repo: string;
  branch: string;
  events: BranchWatcherEventType[];
  /** Substring filters on workflow run names; empty means all workflows. */
  workflows: string[];
  /** One-shot: cancelled automatically after the first matching event. */
  once: boolean;
  /** Epoch ms. When now > expiresAt the watcher is silently dropped. */
  expiresAt: number;
  createdAt: number;
  state: BranchState;
}

/** The last-seen state of a command watch: the most recent observed exit code. */
export interface CommandState {
  lastExit: number;
  /**
   * Epoch ms of the most recent cycle whose run exited a watched code (a
   * "fire"). Set only on an actual fire; definitions hydrated from journals
   * before the field existed have none. Consumed by the stall nudge: a
   * repeat watcher that has already fired once never gets the nudge, so its
   * "has not fired in N min" text stays truthful.
   */
  lastFireAt?: number;
}

export interface CommandWatcher {
  id: string;
  source: "command";
  sessionID: string;
  /** The shell command, run via bash -c in cwd every poll. A condition variable: only its exit code is read, never its output. */
  command: string;
  /** Working directory the command runs in, captured at registration. */
  cwd: string;
  /** Per-run kill timeout in ms - a hanging command must not stall the shared poll cycle. */
  timeoutMs: number;
  events: CommandWatcherEventType[];
  /**
   * Exit codes that mean "the wait is over" and fire the one-shot
   * notification; DEFAULT_COMMAND_EXIT_CODES when the caller does not
   * widen it. Required here because createCommand always assigns it -
   * but definitions journaled before the field existed hydrate verbatim
   * without it, so #pollOne must still default.
   */
  exitCodes: number[];
  /**
   * True (the default) is one-shot: the watcher fires on the first watched
   * exit and cancels. False is repeat mode (the tool's repeat argument):
   * the watcher stays registered and fires on EVERY cycle whose command
   * run exits a watched code, until watch_cancel, TTL expiry, session
   * deletion, or dispose stops it. Pr/branch watchers only ever use true;
   * definitions hydrated from journals restore this field verbatim.
   */
  once: boolean;
  /** Epoch ms. When now > expiresAt the watcher is silently dropped. */
  expiresAt: number;
  createdAt: number;
  state: CommandState;
}

export type Watcher = PrWatcher | BranchWatcher | CommandWatcher;

/** Runs one GitHub API call via the gh CLI and parses the JSON response.
 *  The array is the argument list after `gh api`: a REST path like
 *  ["/repos/o/r/pulls/7"] or a GraphQL invocation like
 *  ["graphql", "-f", "query={...}"]. Array-shaped so both transports fit
 *  without the callers string-concatenating shell quotes. */
export type GhRunner = (apiArgs: string[]) => Promise<unknown>;

/**
 * Runs one watched command and reports how it ended. The command's stdout is
 * drained but discarded - the watcher treats the command as a condition
 * variable (exit code only), so command output never reaches a notification.
 * stderr is kept (capped) for registration-time error messages only.
 */
export interface CommandRunResult {
  exitCode: number;
  /** True when the runner killed the command at the timeout instead of letting it finish. */
  timedOut: boolean;
  stderr: string;
  /** Wall-clock duration of the run in ms, for the notification summary. */
  durationMs: number;
}

export type CommandRunner = (command: string, cwd: string, timeoutMs: number) => Promise<CommandRunResult>;

/**
 * Wraps a CommandRunner so the spawn cwd is resolved per poll: the given
 * resolver returns the directory to run in (the project dir when alive, or
 * the cached main checkout when the worktree was deleted mid-watch), or null
 * to keep the original cwd (which then fails as before). A fallback fires
 * at most once per dead directory - onFallback, when given, reports it so
 * the host can log; per-cycle logging is the poll loop's existing failure
 * mode and it spams. Exported for the fallback unit tests; the plugin wires
 * the production instance.
 */
export function withCwdFallback(
  base: CommandRunner,
  resolve: (cwd: string) => Promise<string | null>,
  onFallback?: (from: string, to: string) => void,
): CommandRunner {
  const logged = new Set<string>();
  return async (command, cwd, timeoutMs) => {
    const resolved = await resolve(cwd);
    if (resolved && resolved !== cwd && !logged.has(cwd)) {
      logged.add(cwd);
      onFallback?.(cwd, resolved);
    }
    return base(command, resolved ?? cwd, timeoutMs);
  };
}

export interface WatcherRegistryOptions {
  /**
   * The constructing instance's location directory. Scopes the per-process
   * live handoff: a new registry stops only a same-directory predecessor,
   * so a second per-location instance (a worktree subordinate's boot) never
   * stops the coordinator's poller. Omitted by tests and non-plugin hosts.
   */
  directory?: string;
  /** Delivers a batch of events for a session. Injected so tests never spawn. */
  deliver: (sessionID: string, events: WatcherEvent[]) => Promise<void>;
  /**
   * Gate for delivery. The plugin passes a predicate that returns true only
   * when the session can accept a proactive prompt right now (idle, not
   * compacting). May be async - the plugin's gate verifies against the
   * server's live session status, because the event-fed map can be stale
   * and a wake injected into a running turn is mid-turn context injection.
   * Undeliverable events stay pending and retry on later cycles or when
   * the session next goes idle.
   */
  canDeliver: (sessionID: string) => boolean | Promise<boolean>;
  ghRunner: GhRunner;
  /** Runs watched commands. Injected so tests never spawn; defaults to runWatchedCommand. */
  commandRunner?: CommandRunner;
  /** Per-run kill timeout for watched commands; defaults to THATCH_WATCH_COMMAND_TIMEOUT_SECONDS or 30s. */
  commandTimeoutMs?: number;
  pollIntervalMs?: number;
  ttlMinutes?: number;
  maxPerSession?: number;
  /** Persistence hook: called after membership changes with the session's watcher list. */
  journal?: (sessionID: string, watchers: Watcher[]) => void;
  /**
   * Persistence hook for the PENDING event queue (the reload-loss fix):
   * called whenever a session's queue changes. undefined clears the
   * session's row. Without this, a plugin reload between detection and
   * delivery silently eats the notification (observed 2026-10-07:
   * watch_qn449jio's CI notice lost in the 09b805f reload window).
   */
  journalPending?: (sessionID: string, pending: { event: WatcherEvent; queuedAt: number }[] | undefined) => void;
  /**
   * Death callback: the registry declares a session dead (pending queue
   * aged out with consecutive thrown deliveries, 404-class re-check
   * passed) and has already cancelled its watchers and dropped its queue.
   * The runtime removes the chat hosting state and delivers the death
   * care-based: the user gets a toast banner, and the dead subordinate's
   * coordinator (read from the session's `thatch.coordinatorSessionID`
   * spawn metadata) gets one prompt push, falling back to a durable
   * `watcher_death` row the coordinator picks up on its own next message.
   */
  onSessionDeath?: (sessionID: string, death: { chatName: string | null; targets: string[] }) => void;
  /** Eligibility for death detection: only sessions this process hosts are eligible (sibling v1 processes and MCP sessions never qualify). */
  isHostedSession?: (sessionID: string) => boolean;
  /** Pending-age threshold for death detection in minutes; defaults to THATCH_WATCH_DEATH_MINUTES or 120. */
  deathMinutes?: number;
  /** Clock for the pending-age test; injectable for tests. */
  now?: () => number;
}

/**
 * Minimum consecutive THROWN deliveries before the death scan may fire -
 * a lone 404 (a transient blip mid-outage) must not kill watches.
 */
const MIN_DEATH_THROWS = 5;

/**
 * Whether a delivery error is the "session's route is gone" class - the
 * closed-tab signature (verified live 2026-10-07: prompt_async to a closed
 * v2 tab returns 404 while the session row persists). 5xx loops are a
 * wedged server - an outage must never mass-cancel watches.
 */
export function isNotFoundClass(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { statusCode?: number; status?: number; message?: string };
  if (e.statusCode === 404 || e.status === 404) return true;
  return /404|not found/i.test(String(e.message ?? ""));
}

// ---------------------------------------------------------------------------
// GitHub access via the gh CLI
// ---------------------------------------------------------------------------

/**
 * The default GhRunner. Shells out to `gh api` so auth comes from the user's
 * existing gh session - thatch never sees or stores a token. Throws on
 * non-zero exit or unparseable output. See ghApiRunWithTimeout for the
 * drain-race hardening.
 */
export async function ghApiRun(apiArgs: string[]): Promise<unknown> {
  return ghApiRunWithTimeout(apiArgs, GH_API_TIMEOUT_MS);
}

/** Per-call timeout for gh api invocations. */
const GH_API_TIMEOUT_MS = 15_000;

/**
 * Reads a spawned process's output stream to EOF. A read ERROR is not EOF -
 * the pipe may still be delivering - so the loop backs off briefly and keeps
 * reading until the caller's drain race abandons it; only the abandonment's
 * cancel settles the loop early (a cancelled host process must never be
 * pinned by a pending read). Treating an error as EOF here would turn the
 * abandonment path - the orphaned-child timeout message - into a fast, wrong
 * exit.
 * Exported for the drain unit tests.
 */
export async function drainStreamOutput(
  reader: ReadableStreamDefaultReader,
  isCancelled: () => boolean,
): Promise<string> {
  let text = "";
  const decoder = new TextDecoder();
  for (;;) {
    let res: { done: boolean; value?: any };
    try {
      res = await reader.read();
    } catch {
      if (isCancelled()) return text;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 50);
        t.unref?.();
      });
      continue;
    }
    if (res.done) return text;
    text += decoder.decode(res.value, { stream: true });
  }
}

/**
 * One gh api call with the drain-race hardening: the pipe drains are raced
 * against a hard deadline (timeout plus COMMAND_DRAIN_GRACE_MS) so a gh
 * child process holding the pipes past the kill rejects cleanly instead of
 * deadlocking the shared poll cycle (same hardening as runWatchedCommand).
 * The stderr read on the error path gets the same race - a descendant that
 * dup2'd stdout away but kept stderr would otherwise wedge the cycle.
 */
export async function ghApiRunWithTimeout(apiArgs: string[], timeoutMs: number): Promise<unknown> {
  const proc = spawn(["gh", "api", ...apiArgs], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const timeout = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
  const deadlineMs = timeoutMs + COMMAND_DRAIN_GRACE_MS;
  let raceTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  // Set by the abandonment path so the drain loops settle on their cancelled
  // reads instead of retrying (a cancelled host must never be pinned).
  let cancelled = false;
  try {
    const stdoutReader = proc.stdout.getReader();
    const stderrReader = proc.stderr.getReader();
    const drain = Promise.all([
      drainStreamOutput(stdoutReader, () => cancelled),
      proc.exited,
    ]);
    // If the drain does not finish by the deadline (orphaned grandchild
    // holding the pipes), abandon it - and cancel the readers so the pending
    // reads settle instead of pinning the host process at shutdown.
    const raced = await Promise.race([
      drain.then(([stdout, exitCode]) => ({ stdout, exitCode })),
      new Promise<null>((resolve) => {
        raceTimer = setTimeout(() => resolve(null), deadlineMs);
        raceTimer.unref?.();
      }),
    ]);
    if (raced === null) {
      cancelled = true;
      void stdoutReader.cancel().catch(() => {});
      void stderrReader.cancel().catch(() => {});
      throw new Error(`gh api ${apiArgs.join(" ")} timed out (orphaned child holding the output pipe; killed at the ${timeoutMs}ms timeout, drains abandoned after ${Math.round(deadlineMs / 1000)}s)`);
    }
    if (raced.exitCode !== 0) {
      const racedErr = await Promise.race([
        drainStreamOutput(stderrReader, () => cancelled),
        new Promise<string>((resolve) => {
          const t = setTimeout(() => resolve(""), deadlineMs);
          t.unref?.();
        }),
      ]);
      throw new Error(`gh api ${apiArgs.join(" ")} failed (exit ${raced.exitCode}): ${racedErr.trim().slice(0, 200)}`);
    }
    return JSON.parse(raced.stdout);
  } finally {
    clearTimeout(timeout);
    clearTimeout(raceTimer);
  }
}

/**
 * The stable target label a watcher reports in events, lists, and recovery
 * notices: "owner/repo#N" for PRs, "owner/repo@branch" for branches, and a
 * one-line clip of the command for command watches.
 */
export function watcherTarget(watcher: Watcher): string {
  if (watcher.source === "pr") return `${watcher.repo}#${watcher.pr}`;
  if (watcher.source === "branch") return `${watcher.repo}@${watcher.branch}`;
  return commandTargetLabel(watcher.command);
}

let ghAvailability: boolean | null = null;

/**
 * Checks whether the gh CLI is usable, once per process. A tool that fails
 * this check reports unavailability instead of registering a watcher that
 * can never poll.
 */
export async function ghAvailable(): Promise<boolean> {
  if (ghAvailability !== null) return ghAvailability;
  try {
    const proc = spawn(["gh", "--version"], { stdout: "ignore", stderr: "ignore" });
    const timeout = setTimeout(() => proc.kill(), 5_000);
    const code = await proc.exited;
    clearTimeout(timeout);
    ghAvailability = code === 0;
  } catch {
    ghAvailability = false;
  }
  return ghAvailability;
}

// For testing: reset the cached availability check.
export function _resetGhAvailability(): void {
  ghAvailability = null;
}

// ---------------------------------------------------------------------------
// Watched command execution
// ---------------------------------------------------------------------------

/** Per-run timeout for watched commands, overridable via THATCH_WATCH_COMMAND_TIMEOUT_SECONDS. */
export function defaultCommandTimeoutMs(): number {
  const env = Number(process.env.THATCH_WATCH_COMMAND_TIMEOUT_SECONDS ?? 0);
  return env > 0 ? env * 1000 : 30_000;
}

/** One-line clip of a command for use as a watcher target label. */
export function commandTargetLabel(command: string): string {
  const oneLine = command.replace(/\s+/g, " ").trim();
  return oneLine.length <= 60 ? oneLine : oneLine.slice(0, 57) + "...";
}

const COMMAND_STDERR_CAP = 2000;

/**
 * Grace past the spawn timeout before the pipe drains are abandoned. The
 * direct child has already been SIGKILLed by then, so anything still holding
 * the pipes is an orphaned grandchild - its output is lost, but the poll
 * cycle survives.
 */
const COMMAND_DRAIN_GRACE_MS = 2_000;

/**
 * The default CommandRunner: bash -c in the given cwd, killed at the timeout.
 * Both pipes are always drained even though stdout is discarded - a child
 * writing more than the pipe buffer would otherwise block forever. A timeout
 * counts as "condition not met yet", not an error, so the watch keeps polling.
 *
 * The kill cannot always terminate the whole process tree: a command that
 * backgrounds a long-lived child leaves a grandchild holding the pipe
 * write-ends, so the pipe reads may never reach EOF. The drains are therefore
 * raced against a hard deadline (timeout plus a short grace period) - the
 * run completes as timed-out even when the pipes stay open, and a leaked
 * reader (and its buffered output) is abandoned rather than stalling the
 * shared poll cycle forever. An abandoned grandchild itself keeps running
 * until it exits on its own; nothing reaps it.
 */
export async function runWatchedCommand(command: string, cwd: string, timeoutMs: number): Promise<CommandRunResult> {
  const startedAt = Date.now();
  let killed = false;
  let proc: Subprocess;
  try {
    proc = spawn(["bash", "-c", command], { cwd, stdout: "pipe", stderr: "pipe" });
  } catch (err) {
    throw new Error(`failed to start the watched command (check the command and project directory): ${err instanceof Error ? err.message : String(err)}`);
  }
  const timeout = setTimeout(() => {
    killed = true;
    proc.kill("SIGKILL");
  }, timeoutMs);
  const deadlineMs = timeoutMs + COMMAND_DRAIN_GRACE_MS;
  let raceTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  // Set by the abandonment path so the drain loops settle on their cancelled
  // reads instead of retrying (a cancelled host must never be pinned).
  let cancelled = false;
  try {
    // Explicit readers instead of Response.text(): a held reader lock keeps
    // stream.cancel() from working, but reader.cancel() both settles the
    // pending reads and releases the host when the deadline wins.
    const stdoutReader = proc.stdout.getReader();
    const stderrReader = proc.stderr.getReader();
    const drain = Promise.all([
      drainStreamOutput(stdoutReader, () => cancelled),
      drainStreamOutput(stderrReader, () => cancelled),
      proc.exited,
    ]);
    // If the drain does not finish by the deadline (orphaned grandchild
    // holding the pipes), abandon it - and cancel the readers so the pending
    // reads settle instead of pinning the host process at shutdown.
    // The race timer is unref'd and cleared so a lingering fallback can
    // never keep the host process alive on its own.
    const result = await Promise.race([
      drain.then(([stdout, stderr, exitCode]) => ({ stdout, stderr, exitCode })),
      new Promise<null>((resolve) => {
        raceTimer = setTimeout(() => resolve(null), Math.max(0, deadlineMs - (Date.now() - startedAt)));
        raceTimer.unref?.();
      }),
    ]);
    if (result === null) {
      cancelled = true;
      void stdoutReader.cancel().catch(() => {});
      void stderrReader.cancel().catch(() => {});
      return { exitCode: 124, timedOut: true, stderr: "", durationMs: Date.now() - startedAt };
    }
    const timedOut = killed || result.exitCode === null;
    if (timedOut) {
      console.error(`[thatch] watched command killed at the ${timeoutMs}ms timeout: ${commandTargetLabel(command)}`);
    }
    return {
      exitCode: result.exitCode ?? 124,
      timedOut,
      stderr: result.stderr.slice(-COMMAND_STDERR_CAP),
      durationMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timeout);
    clearTimeout(raceTimer);
  }
}

// ---------------------------------------------------------------------------
// Snapshot construction
// ---------------------------------------------------------------------------

function sha256(text: string): string {
  return sha256Hex(text);
}

interface RawComment {
  id?: number;
  user?: { login?: string };
  html_url?: string;
  in_reply_to_id?: number;
}

function toCommentRefs(raw: unknown): CommentRef[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((c): c is RawComment => typeof (c as RawComment).id === "number")
    .map((c) => ({
      id: c.id!,
      author: c.user?.login ?? "unknown",
      url: c.html_url ?? "",
      isReply: typeof c.in_reply_to_id === "number",
    }));
}

interface RawReview {
  id?: number;
  user?: { login?: string };
  state?: string;
  html_url?: string;
}

function toReviewRefs(raw: unknown): ReviewRef[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((r): r is RawReview => typeof (r as RawReview).id === "number")
    .map((r) => ({
      id: r.id!,
      author: r.user?.login ?? "unknown",
      state: r.state ?? "unknown",
      url: r.html_url ?? "",
    }));
}

function maxCommentId(refs: { id: number }[]): number {
  return refs.reduce((max, c) => Math.max(max, c.id), 0);
}

function parseCheckRuns(raw: unknown): Record<string, CheckRunRef> {
  const runs: Record<string, CheckRunRef> = {};
  const rawRuns = (raw as { check_runs?: Array<{
    id?: number;
    name?: string;
    status?: string;
    conclusion?: string | null;
    html_url?: string | null;
  }> }).check_runs ?? [];
  for (const run of rawRuns) {
    if (run.id === undefined) continue;
    runs[String(run.id)] = {
      name: run.name ?? "check",
      status: run.status ?? "unknown",
      conclusion: run.conclusion ?? null,
      url: run.html_url ?? null,
    };
  }
  return runs;
}

function parseWorkflowRuns(raw: unknown): Record<string, WorkflowRunRef> {
  const runs: Record<string, WorkflowRunRef> = {};
  const rawRuns = (raw as { workflow_runs?: Array<{
    id?: number;
    name?: string;
    status?: string;
    conclusion?: string | null;
    html_url?: string;
    event?: string;
    head_branch?: string;
    head_sha?: string;
  }> }).workflow_runs ?? [];
  for (const run of rawRuns) {
    if (run.id === undefined) continue;
    runs[String(run.id)] = {
      name: run.name ?? "workflow",
      status: run.status ?? "unknown",
      conclusion: run.conclusion ?? null,
      url: run.html_url ?? "",
      event: run.event ?? "unknown",
      headBranch: run.head_branch ?? "",
      headSha: run.head_sha ?? "",
    };
  }
  return runs;
}

function parseResolvedThreads(raw: unknown): string[] {
  const nodes = (raw as {
    data?: { repository?: { pullRequest?: { reviewThreads?: { nodes?: Array<{ id?: string; isResolved?: boolean }> } } } };
  }).data?.repository?.pullRequest?.reviewThreads?.nodes ?? [];
  return nodes
    .filter((n) => n.id && n.isResolved)
    .map((n) => n.id!)
    .sort();
}

/**
 * Fetches the current state of a PR plus everything the diff functions need.
 * Six gh calls per poll per watcher: the PR itself, issue comments
 * (top-level PR conversation), review comments (inline diff comments), review
 * submissions (the reviews list), check runs on the head SHA, and one GraphQL
 * query for review-thread resolution state (isResolved exists only in
 * GraphQL, not the REST API). All non-pull fetches run in parallel.
 */
export async function fetchPrState(gh: GhRunner, repo: string, pr: number): Promise<PrState> {
  const pull = (await gh([`/repos/${repo}/pulls/${pr}`])) as {
    head?: { sha?: string };
    state?: string;
    merged?: boolean;
    title?: string;
    body?: string | null;
  };
  const headSha = pull.head?.sha ?? "";
  const [owner, repoName] = repo.split("/");
  const graphqlQuery =
    `query { repository(owner: "${owner}", name: "${repoName}") { ` +
    `pullRequest(number: ${pr}) { reviewThreads(first: 100) { nodes { id isResolved } } } } }`;
  const [issueComments, reviewComments, checkRuns, threads, reviews] = await Promise.all([
    gh([`/repos/${repo}/issues/${pr}/comments?per_page=100&sort=created&direction=desc`]),
    gh([`/repos/${repo}/pulls/${pr}/comments?per_page=100&sort=created&direction=desc`]),
    gh([`/repos/${repo}/commits/${headSha}/check-runs?per_page=100`]),
    gh(["graphql", "-f", `query=${graphqlQuery}`]),
    gh([`/repos/${repo}/pulls/${pr}/reviews?per_page=100`]),
  ]);

  const issueRefs = toCommentRefs(issueComments);
  const reviewRefs = toCommentRefs(reviewComments);
  const reviewSubmissionRefs = toReviewRefs(reviews);

  return {
    headSha,
    state: pull.state ?? "unknown",
    merged: pull.merged ?? false,
    title: pull.title ?? "",
    bodySha: sha256(pull.body ?? ""),
    lastIssueCommentId: maxCommentId(issueRefs),
    lastReviewCommentId: maxCommentId(reviewRefs),
    lastReviewId: maxCommentId(reviewSubmissionRefs),
    issueComments: issueRefs,
    reviewComments: reviewRefs,
    reviews: reviewSubmissionRefs,
    resolvedThreads: parseResolvedThreads(threads),
    checkRuns: parseCheckRuns(checkRuns),
  };
}

/**
 * Fetches the current state of a branch: the head commit, check runs on that
 * head, and recent workflow runs relevant to the branch. The branch and
 * workflow-run calls run in parallel; check runs need the head SHA first.
 *
 * Workflow runs are fetched WITHOUT the API's branch filter and filtered
 * client-side: keep runs whose head_branch matches the branch (push runs)
 * or whose head_sha is the branch's current head (tag-triggered runs like a
 * release Publish run - their head_branch is the tag name, so the API's
 * branch filter would hide exactly the runs a release watch exists for).
 */
export async function fetchBranchState(gh: GhRunner, repo: string, branch: string): Promise<BranchState> {
  const [branchInfo, runs] = await Promise.all([
    gh([`/repos/${repo}/branches/${branch}`]),
    gh([`/repos/${repo}/actions/runs?per_page=30`]),
  ]);
  const headSha = (branchInfo as { commit?: { sha?: string } }).commit?.sha ?? "";
  const allRuns = parseWorkflowRuns(runs);
  const relevant = Object.fromEntries(
    Object.entries(allRuns).filter(([, run]) => run.headBranch === branch || run.headSha === headSha),
  );
  const checkRuns = await gh([`/repos/${repo}/commits/${headSha}/check-runs?per_page=100`]);
  return {
    headSha,
    checkRuns: parseCheckRuns(checkRuns),
    workflowRuns: relevant,
  };
}

// ---------------------------------------------------------------------------
// Diffing
// ---------------------------------------------------------------------------

/** At most this many events per watcher per cycle; comment floods collapse. */
const MAX_EVENTS_PER_DIFF = 10;

/**
 * Describes the check runs already present on a head at watcher creation,
 * for the registration response. The diff only fires on a not-completed ->
 * completed transition, so runs that are ALREADY completed in the baseline
 * can never produce a CI event for this head - a watcher registered after a
 * fast CI (one that finishes in under a minute) is silently dead for the
 * head it was meant to cover. Saying so at creation lets the caller just
 * read the result instead of waiting on a notification that cannot come.
 * Returns null when there is nothing to say: no runs yet, or some still
 * running (those WILL transition and notify).
 */
export function describeBaselineCheckRuns(checkRuns: Record<string, CheckRunRef>, headSha: string): string | null {
  const runs = Object.values(checkRuns);
  if (runs.length === 0) return null;
  const completed = runs.filter((r) => r.status === "completed");
  if (completed.length < runs.length) return null;
  const counts = new Map<string, number>();
  for (const r of completed) {
    const key = r.conclusion ?? "no conclusion";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const breakdown = [...counts.entries()].map(([k, n]) => `${n} ${k}`).join(", ");
  return (
    `NOTE: all ${completed.length} check run${completed.length === 1 ? "" : "s"} on ${headSha.slice(0, 7)} ` +
    `${completed.length === 1 ? "has" : "have"} already completed (${breakdown}). ` +
    `CI events fire only on a running -> completed transition, so this watcher will NOT notify for this head's CI - ` +
    `read the result now (gh api repos/<owner>/<repo>/commits/${headSha.slice(0, 7)}/check-runs) ` +
    `rather than waiting. To catch a push's CI, register the watcher BEFORE pushing.`
  );
}

/**
 * Shared check-run diff: emits one event per run that reaches a completed
 * status. A run that was already completed before produces nothing; a run
 * that appears between polls already completed produces one.
 */
function diffCheckRuns(
  before: Record<string, CheckRunRef>,
  after: Record<string, CheckRunRef>,
  eventType: "pr_ci" | "branch_ci",
  fallbackUrl: string,
  out: WatcherEvent[],
): void {
  for (const [runId, run] of Object.entries(after)) {
    const previous = before[runId];
    if (run.status !== "completed") continue;
    if (previous && previous.status === "completed") continue;
    const conclusion = run.conclusion ? ` (${run.conclusion})` : "";
    out.push({
      type: eventType,
      target: "",
      summary: `check "${run.name}" completed${conclusion}`,
      url: run.url ?? fallbackUrl,
    });
  }
}

/**
 * Pure diff between the last-seen and current PR state. Detects comments by
 * id monotonicity, commits by head SHA, description by body hash, review
 * submissions by id monotonicity, CI by check-run transitions, thread
 * resolution by symmetric difference of the sorted resolved-id lists.
 */
export function diffPrState(before: PrState, after: PrState, target: string, baseUrl: string): WatcherEvent[] {
  const events: WatcherEvent[] = [];

  if (after.headSha !== before.headSha && after.headSha) {
    events.push({ type: "pr_commit", target, summary: `head moved to ${after.headSha.slice(0, 7)}`, url: baseUrl });
  }

  if (after.state !== before.state || after.merged !== before.merged) {
    const status = after.merged ? "merged" : after.state;
    events.push({ type: "pr_status", target, summary: `PR is now ${status}`, url: baseUrl });
  }

  if (after.bodySha !== before.bodySha || after.title !== before.title) {
    events.push({ type: "pr_description", target, summary: "PR title or description changed", url: baseUrl });
  }

  const fresh = (refs: CommentRef[], lastSeenId: number) =>
    refs.filter((c) => c.id > lastSeenId);

  for (const c of fresh(after.issueComments, before.lastIssueCommentId)) {
    events.push({ type: "pr_comment", target, summary: `comment by ${c.author}`, url: c.url || baseUrl });
  }
  for (const c of fresh(after.reviewComments, before.lastReviewCommentId)) {
    events.push({
      type: c.isReply ? "pr_review_reply" : "pr_review_comment",
      target,
      summary: `comment by ${c.author}`,
      url: c.url || baseUrl,
    });
  }
  for (const r of after.reviews) {
    // id monotonicity like the comment diffs. A snapshot from before the
    // reviews field existed hydrates without lastReviewId, and every id
    // compares false against undefined, so no spurious fire on the first
    // poll after an upgrade; the state journal refreshes on that poll.
    if (!(r.id > before.lastReviewId)) continue;
    events.push({
      type: "pr_review_submitted",
      target,
      summary: `review by ${r.author}: ${r.state}`,
      url: r.url || baseUrl,
    });
  }

  const afterResolved = new Set(after.resolvedThreads);
  const beforeResolved = new Set(before.resolvedThreads);
  for (const id of after.resolvedThreads) {
    if (!beforeResolved.has(id)) {
      events.push({ type: "pr_review_resolved", target, summary: "review thread resolved", url: baseUrl });
    }
  }
  for (const id of before.resolvedThreads) {
    if (!afterResolved.has(id)) {
      events.push({ type: "pr_review_resolved", target, summary: "review thread reopened", url: baseUrl });
    }
  }

  diffCheckRuns(before.checkRuns, after.checkRuns, "pr_ci", baseUrl, events);

  return events.slice(0, MAX_EVENTS_PER_DIFF);
}

/**
 * Pure diff between the last-seen and current branch state: head movement,
 * check-run completions on the head, and workflow runs appearing or
 * transitioning on the branch.
 */
export function diffBranchState(
  before: BranchState,
  after: BranchState,
  target: string,
  repo: string,
): WatcherEvent[] {
  const events: WatcherEvent[] = [];

  if (after.headSha !== before.headSha && after.headSha) {
    events.push({
      type: "branch_commit",
      target,
      summary: `head moved to ${after.headSha.slice(0, 7)}`,
      url: `https://github.com/${repo}/commit/${after.headSha}`,
    });
  }

  diffCheckRuns(before.checkRuns, after.checkRuns, "branch_ci", `https://github.com/${repo}/actions`, events);

  for (const [runId, run] of Object.entries(after.workflowRuns)) {
    const previous = before.workflowRuns[runId];
    const transition = !previous
      ? `started (${run.status})`
      : previous.status !== run.status
        ? run.status === "completed"
          ? `completed (${run.conclusion ?? "no conclusion"})`
          : `${previous.status} -> ${run.status}`
        : null;
    if (!transition) continue;
    events.push({
      type: "branch_workflow",
      target,
      summary: `workflow "${run.name}" ${transition} [${run.event}]`,
      url: run.url,
    });
  }

  return events.slice(0, MAX_EVENTS_PER_DIFF);
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

/**
 * Error returned by the create methods when dispose() ran while their
 * baseline read was in flight (a v2 plugin reload mid-registration). The
 * wording mirrors the closed-db retry hint in src/opencode/v2.ts: the
 * reloaded instance is live, so retrying the same call registers and
 * journals the watcher normally.
 */
const CREATE_AFTER_DISPOSE_ERROR =
  "the plugin reloaded while the watcher's baseline was being read, so this instance can no longer register or persist it. The reloaded instance is live - retry the same watch creation.";

export class WatcherRegistry {
  #watchers = new Map<string, Watcher>();
  /** sessionID -> events detected but not yet delivered. */
  #pending = new Map<string, WatcherEvent[]>();
  /** sessionID -> queuedAt of the oldest still-pending event (death-test clock). */
  #firstPendingAt = new Map<string, number>();
  /** Watcher ids that already sent the stalled one-shot nudge (in-memory only:
   * transient runtime state, never journaled with the watcher definition). */
  #stallNudged = new Set<string>();
  /** sessionID -> consecutive THROWN delivery attempts; skips and successes reset. */
  #consecutiveDeliveryThrows = new Map<string, number>();
  #timer: ReturnType<typeof setInterval> | null = null;
  #delivering = false;
  #polling = false;
  #now: () => number;
  /** True once dispose() ran. A create whose baseline read was in flight
   *  across a v2 plugin reload resumes here AFTER the swap: the runtime's
   *  journal hook drops its write (disposed guard) and the db is closed, so
   *  registering would return ok while the watcher never persists - the
   *  watcher answers "no such watcher" after the reload (nak incident,
   *  2026-12-18). Such a create fails with a retry hint instead; the
   *  reloaded instance registers and journals it normally. */
  #disposed = false;
  /** Persistence hook (optional): called after every membership change with
   * the session's current watcher list, so the runtime can journal the
   * definitions and re-arm them after a v2 plugin reload. Passing no hook
   * (tests, MCP) keeps the registry in-memory only.
   */
  #journal?: (sessionID: string, watchers: Watcher[]) => void;
  /** Persistence hook for the pending queue - see WatcherRegistryOptions. */
  #journalPending?: WatcherRegistryOptions["journalPending"];
  /** Death callback - see WatcherRegistryOptions. */
  #onSessionDeath?: WatcherRegistryOptions["onSessionDeath"];
  /** Hosting eligibility - see WatcherRegistryOptions. */
  #isHostedSession?: WatcherRegistryOptions["isHostedSession"];
  readonly #opts: WatcherRegistryOptions & {
    pollIntervalMs: number;
    ttlMinutes: number;
    maxPerSession: number;
    commandRunner: CommandRunner;
    commandTimeoutMs: number;
    deathThresholdMs: number;
  };
  /**
   * The most recently constructed instance per location directory. opencode
   * v2 re-runs plugin setup() when the session's directory changes
   * (session_move between directories of the same repo) or on plugin-file
   * changes; each setup() built a fresh registry while the OLD instance's
   * poller timer kept running - the watch tools then queried an empty
   * registry ("No active watchers" / "No watcher in this session") while
   * delivery kept flowing from the orphaned poller. The handoff stops the
   * predecessor at construction so at most one registry polls PER LOCATION:
   * a reload (same directory) hands off as before, while a second
   * per-location instance (a worktree subordinate's boot) must NOT stop the
   * coordinator's poller - one serve process hosts one instance per
   * location, and each polls only its own directory's watchers. The watch
   * tools' journal reconcile covers the state transfer.
   */
  static #live = new Map<string, WatcherRegistry>();
  /** This registry's live-map key: the instance directory, or "" when the
   *  constructing test/host passes no directory. */
  readonly #liveKey: string;

  constructor(options: WatcherRegistryOptions) {
    const envDeathMinutes = Number(process.env.THATCH_WATCH_DEATH_MINUTES ?? 0) || 120;
    this.#opts = {
      pollIntervalMs: Number(process.env.THATCH_WATCH_POLL_SECONDS ?? 0) * 1000 || 60_000,
      ttlMinutes: Number(process.env.THATCH_WATCH_TTL_MINUTES ?? 0) || 480,
      maxPerSession: Number(process.env.THATCH_WATCH_MAX_PER_SESSION ?? 0) || 5,
      commandRunner: runWatchedCommand,
      commandTimeoutMs: defaultCommandTimeoutMs(),
      deathThresholdMs: (options.deathMinutes ?? envDeathMinutes) * 60_000,
      ...options,
    };
    this.#now = options.now ?? Date.now;
    this.#journal = options.journal;
    this.#journalPending = options.journalPending;
    this.#onSessionDeath = options.onSessionDeath;
    this.#isHostedSession = options.isHostedSession;
    this.#liveKey = options.directory ?? "";
    WatcherRegistry.#live.get(this.#liveKey)?.stop();
    WatcherRegistry.#live.set(this.#liveKey, this);
  }

  // -- Lifecycle -----------------------------------------------------------

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => {
      void this.poll();
    }, this.#opts.pollIntervalMs);
    // Never keep the host process alive just for the poller.
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  /** True while the background poller timer is armed. */
  get running(): boolean {
    return this.#timer !== null;
  }

  /**
   * Poll cadence in seconds, surfaced in tool output and notifications so
   * watcher-vs-poll choices compare real numbers even when the interval is
   * overridden via THATCH_WATCH_POLL_SECONDS.
   */
  get pollSeconds(): number {
    return Math.round(this.#opts.pollIntervalMs / 1000);
  }

  /** Stops polling and drops all state. Called from the plugin's dispose. */
  dispose(): void {
    this.#disposed = true;
    this.stop();
    // Only clear the live slot if THIS instance still owns it - a reload's
    // replacement registered under the same key after this one.
    if (WatcherRegistry.#live.get(this.#liveKey) === this) WatcherRegistry.#live.delete(this.#liveKey);
    this.#watchers.clear();
    this.#pending.clear();
    this.#stallNudged.clear();
    this.#firstPendingAt.clear();
    this.#consecutiveDeliveryThrows.clear();
  }

  // -- CRUD ----------------------------------------------------------------

  /** Journal the session's current watcher list (no-op without a hook). */
  #emit(sessionID: string): void {
    this.#journal?.(sessionID, this.listForSession(sessionID));
  }

  /**
   * Restore persisted watchers (reload rehydration). Returns the number of
   * definitions actually re-armed. Expired definitions are NOT resurrected
   * - a stale journal row re-adding a DOA watcher counted as restored while
   * the poller expired it again; instead each expired definition gets the
   * shared expiry notice, the row is rewritten without it, and only live
   * definitions join the registry. Do not clobber a watcher created after
   * the journal was written.
   */
  hydrate(watchers: Watcher[]): number {
    const now = Date.now();
    let rearmed = 0;
    const expiredSessions = new Set<string>();
    for (const w of watchers) {
      if (now > w.expiresAt) {
        this.#reportExpiry(w);
        expiredSessions.add(w.sessionID);
        continue;
      }
      if (!this.#watchers.has(w.id)) {
        this.#watchers.set(w.id, w);
        rearmed++;
      }
    }
    // The expired definitions' notices journal a pending row, but the
    // WATCHER row itself still lists them until re-emitted - without this,
    // every later hydrate (the watch tools' reconcile runs on every call)
    // would re-report the same expiry.
    for (const sessionID of expiredSessions) this.#emit(sessionID);
    return rearmed;
  }

  /**
   * Adopts a re-homed session's persisted definitions into the live
   * registry. The journal row was written by THIS process under the
   * session's OLD location, so the baselines are current and hydrate
   * verbatim - no revalidation (a network blip must not kill a watch this
   * process was already polling). The immediate re-journal re-stamps the
   * row to THIS instance's directory and pid, so the origin instance's
   * later release cannot rewrite it and the next reload of this directory
   * hydrates it directly. The paired release() on the origin drops its
   * in-memory copy without journaling, or the two registries would fight
   * over the row's stamp (and double-poll the target).
   */
  adopt(sessionID: string, defs: Watcher[]): void {
    this.hydrate(defs);
    // Only journal when the session actually holds watchers: an empty-list
    // emit would DELETE the row the adoption was supposed to claim.
    if (this.listForSession(sessionID).length > 0) this.#emit(sessionID);
  }

  /**
   * Re-arms persisted watcher definitions recovered on session resume after
   * a restart (the dormant journal rows the runtime keeps instead of
   * pruning). Definitions whose TTL expired while the session was away are
   * dropped - a watch that outlived its own expiry must not fire on a stale
   * baseline. PR and branch definitions are REVALIDATED by re-fetching
   * their baseline: a deleted branch or closed PR would otherwise re-arm
   * into silent poll failure, and a stale baseline would flood the session
   * with every event that happened while it was away; fetch failures drop
   * the definition and count as failed. The rest join the live registry
   * newest-first up to the per-session limit (the session may have created
   * watchers since the restart), and the journal is rewritten either way:
   * with the current process's pid when anything re-arms, deleted when
   * nothing does.
   */
  async rearm(sessionID: string, defs: Watcher[]): Promise<{ rearmed: Watcher[]; expired: number; failed: number }> {
    const now = Date.now();
    const fresh = defs.filter((w) => now <= w.expiresAt).sort((a, b) => b.createdAt - a.createdAt);
    const stale = defs.filter((w) => now > w.expiresAt);
    // Same reporting contract as the live poller: a watch that outlived its
    // TTL while the session was away is DROPPED (never re-armed onto a stale
    // baseline) but never silently - each one gets the expiry notice, or the
    // session sees its watches vanish with no word (the 2026-12-15 report).
    for (const w of stale) this.#reportExpiry(w);
    const budget = Math.max(0, this.#opts.maxPerSession - this.listForSession(sessionID).length);
    const rearmed: Watcher[] = [];
    let failed = 0;
    for (const def of fresh.slice(0, budget)) {
      if (def.source !== "command") {
        try {
          def.state = def.source === "pr"
            ? await fetchPrState(this.#opts.ghRunner, def.repo, def.pr)
            : await fetchBranchState(this.#opts.ghRunner, def.repo, def.branch);
        } catch {
          failed++;
          continue;
        }
      }
      // Do not clobber a watcher created after the journal was written.
      if (!this.#watchers.has(def.id)) this.#watchers.set(def.id, def);
      rearmed.push(def);
    }
    this.#emit(sessionID);
    return { rearmed, expired: defs.length - fresh.length, failed };
  }

  /**
   * Registers a PR watcher and captures the baseline state immediately. The
   * baseline fetch doubles as validation: a bad repo, missing PR, or broken
   * gh setup fails here with a real error instead of a watcher that never
   * fires.
   */
  async createPr(
    sessionID: string,
    repo: string,
    pr: number,
    events: PrWatcherEventType[],
    opts: { once?: boolean } = {},
  ): Promise<{ ok: true; watcher: PrWatcher } | { ok: false; error: string }> {
    const limit = this.#checkLimit(sessionID);
    if (limit) return { ok: false, error: limit };
    if (events.length === 0) return { ok: false, error: "No events to watch - pass at least one event type." };

    let state: PrState;
    try {
      state = await fetchPrState(this.#opts.ghRunner, repo, pr);
    } catch (err) {
      return { ok: false, error: `Failed to read ${repo}#${pr}: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (this.#disposed) return { ok: false, error: CREATE_AFTER_DISPOSE_ERROR };
    if (!state.headSha) {
      return { ok: false, error: `Could not resolve a head SHA for ${repo}#${pr}. Is it an open PR?` };
    }

    const watcher: PrWatcher = {
      id: `watch_${Math.random().toString(36).slice(2, 10)}`,
      source: "pr",
      sessionID,
      repo,
      pr,
      events,
      once: opts.once === true,
      expiresAt: Date.now() + this.#opts.ttlMinutes * 60_000,
      createdAt: Date.now(),
      state,
    };
    this.#watchers.set(watcher.id, watcher);
    this.#emit(sessionID);
    return { ok: true, watcher };
  }

  /**
   * Cross-checks workflow filter entries against the names in the baseline
   * state, using the poll-time match semantics (case-insensitive substring).
   * A filter matching no recent workflow run can never fire its
   * branch_workflow events - the classic silent never-fires (2026-12-14: a
   * filter for "Tests" on a repo whose workflows are lowercase; CI went
   * green in 2 minutes, the watcher never woke). Returned as registration
   * warnings, never refusals: a brand-new workflow whose first run has not
   * happened yet is the legitimate-miss case, so always-allow stands.
   */
  #workflowFilterWarnings(workflows: string[], state: BranchState): string[] {
    if (workflows.length === 0) return [];
    const available = [...new Set(Object.values(state.workflowRuns).map((r) => r.name))];
    const lower = available.map((n) => n.toLowerCase());
    const unmatched = workflows.filter((wf) => !lower.some((n) => n.includes(wf.toLowerCase())));
    if (unmatched.length === 0) return [];
    const shown = available.length > 8 ? `${available.slice(0, 8).join(", ")}, +${available.length - 8} more` : available.join(", ");
    return [
      `workflow filter ${unmatched.map((w) => `"${w}"`).join(", ")} matches no workflow run in ${state.headSha.slice(0, 7)}'s recent history ` +
        `(recent runs: ${shown || "none"}) - it may be a typo, or a new workflow whose first run has not happened; ` +
        `the watcher would never fire its workflow events for that filter. Verify the filter or cancel this watcher.`,
    ];
  }

  /**
   * Registers a branch watcher (typically main): commit landings, check-run
   * completions on the head, and workflow runs on the branch. Same baseline
   * validation as createPr. Workflow filters that match no recent run are
   * returned as warnings (see #workflowFilterWarnings) rather than refused.
   */
  async createBranch(
    sessionID: string,
    repo: string,
    branch: string,
    events: BranchWatcherEventType[],
    workflows: string[] = [],
    opts: { once?: boolean } = {},
  ): Promise<{ ok: true; watcher: BranchWatcher; warnings?: string[] } | { ok: false; error: string }> {
    const limit = this.#checkLimit(sessionID);
    if (limit) return { ok: false, error: limit };
    if (events.length === 0) return { ok: false, error: "No events to watch - pass at least one event type." };

    let state: BranchState;
    try {
      state = await fetchBranchState(this.#opts.ghRunner, repo, branch);
    } catch (err) {
      return { ok: false, error: `Failed to read ${repo}@${branch}: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (this.#disposed) return { ok: false, error: CREATE_AFTER_DISPOSE_ERROR };
    if (!state.headSha) {
      return { ok: false, error: `Could not resolve a head SHA for ${repo}@${branch}. Does the branch exist and have commits?` };
    }
    const warnings = this.#workflowFilterWarnings(workflows, state);

    const watcher: BranchWatcher = {
      id: `watch_${Math.random().toString(36).slice(2, 10)}`,
      source: "branch",
      sessionID,
      repo,
      branch,
      events,
      workflows,
      once: opts.once === true,
      expiresAt: Date.now() + this.#opts.ttlMinutes * 60_000,
      createdAt: Date.now(),
      state,
    };
    this.#watchers.set(watcher.id, watcher);
    this.#emit(sessionID);
    return { ok: true, watcher, ...(warnings.length > 0 ? { warnings } : {}) };
  }

  /**
   * Registers a command watcher: the poller runs the command (as a condition
   * variable - exit code only) every cycle until it exits a watched code,
   * notifies, and - in the default one-shot mode - cancels. Watched codes
   * default to [0]; exitCodes widens the set so a terminal failure (a
   * finished-but-red CI run) can fire too. The baseline run doubles as
   * validation, like createPr: a command that already exits a watched code
   * means the condition is already met (refuse, so the caller proceeds
   * now), exit 127 means the command does not exist (refused even when 127
   * is watched - the more specific error teaches more), and a spawn failure
   * fails with a real error instead of a watcher that can never fire.
   * opts.repeat keeps the watcher registered after each fire: it notifies
   * on EVERY cycle whose run exits a watched code, and stops only on
   * watch_cancel, TTL expiry, session deletion, or dispose (same journal
   * persistence as a one-shot across plugin reloads).
   */
  async createCommand(
    sessionID: string,
    command: string,
    cwd: string,
    opts: { exitCodes?: number[]; repeat?: boolean } = {},
  ): Promise<{ ok: true; watcher: CommandWatcher } | { ok: false; error: string }> {
    const limit = this.#checkLimit(sessionID);
    if (limit) return { ok: false, error: limit };
    if (!command.trim()) return { ok: false, error: "No command to watch - pass a shell command." };
    const exitCodes = opts.exitCodes ?? DEFAULT_COMMAND_EXIT_CODES;
    if (exitCodes.length === 0) {
      return { ok: false, error: "No watched exit codes - an empty exit_codes list can never fire. Pass at least one exit code." };
    }
    // Process exit codes are 0-255; anything else is a typo that can never
    // be observed, and a silently unwatchable code is exactly the
    // never-fires mode this arg exists to fix.
    const invalid = exitCodes.find((c) => !Number.isInteger(c) || c < 0 || c > 255);
    if (invalid !== undefined) {
      return { ok: false, error: `Invalid exit_codes: ${invalid}. Watched exit codes must be integers between 0 and 255.` };
    }

    let baseline: CommandRunResult;
    try {
      baseline = await this.#opts.commandRunner(command, cwd, this.#opts.commandTimeoutMs);
    } catch (err) {
      return { ok: false, error: `Failed to run the command: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (this.#disposed) return { ok: false, error: CREATE_AFTER_DISPOSE_ERROR };
    if (!baseline.timedOut && baseline.exitCode === 127) {
      return {
        ok: false,
        error: `The command exited 127 (command not found) - nothing to wait for until it exists. stderr: ${baseline.stderr.trim() || "(none)"}`,
      };
    }
    if (!baseline.timedOut && exitCodes.includes(baseline.exitCode)) {
      return { ok: false, error: `The command already exits ${baseline.exitCode} - a watched exit code - so the condition is already met and no watcher was registered. Proceed now, or re-run the command yourself if you need its output.` };
    }

    const watcher: CommandWatcher = {
      id: `watch_${Math.random().toString(36).slice(2, 10)}`,
      source: "command",
      sessionID,
      command,
      cwd,
      timeoutMs: this.#opts.commandTimeoutMs,
      events: [...COMMAND_EVENT_TYPES],
      exitCodes,
      // Repeat mode is stored as once: false - the single bit the poller
      // and watch_list already read. No separate flag survives hydration.
      once: opts.repeat !== true,
      expiresAt: Date.now() + this.#opts.ttlMinutes * 60_000,
      createdAt: Date.now(),
      // A timed-out baseline has no meaningful exit code - the killed process
      // may have exited 0 while dying. Record the 124 sentinel so watch_list
      // and the registration output never display a misleading 0 for a
      // watcher that has not observed a real exit yet.
      state: { lastExit: baseline.timedOut ? 124 : baseline.exitCode },
    };
    this.#watchers.set(watcher.id, watcher);
    this.#emit(sessionID);
    return { ok: true, watcher };
  }

  #checkLimit(sessionID: string): string | null {
    const existing = this.listForSession(sessionID);
    if (existing.length >= this.#opts.maxPerSession) {
      return `Watcher limit reached: ${this.#opts.maxPerSession} active watchers per session. Cancel one with watch_cancel first.`;
    }
    return null;
  }

  /** Summaries of one session's watchers, newest first. */
  listForSession(sessionID: string): Watcher[] {
    return [...this.#watchers.values()]
      .filter((w) => w.sessionID === sessionID)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Cancels one watcher. Returns false if it does not exist or belongs to another session. */
  cancel(sessionID: string, id: string): boolean {
    const watcher = this.#watchers.get(id);
    if (!watcher || watcher.sessionID !== sessionID) return false;
    this.#watchers.delete(id);
    this.#emit(sessionID);
    return true;
  }

  /** Drops every watcher for a session. Called on session.deleted. */
  cancelSession(sessionID: string): void {
    for (const [id, w] of this.#watchers) {
      if (w.sessionID === sessionID) this.#watchers.delete(id);
    }
    this.#pending.delete(sessionID);
    this.#firstPendingAt.delete(sessionID);
    this.#consecutiveDeliveryThrows.delete(sessionID);
    this.#journalPending?.(sessionID, undefined);
    this.#emit(sessionID);
  }

  /**
   * Drops a session's in-memory state WITHOUT touching the journal - the
   * release path for a session that moved to another directory. The row
   * stays for the destination instance to adopt (session.moved adoption or
   * the resumed session's first message); an empty-list journal write here
   * would delete the row the adopter is about to claim. Contrast with
   * cancelSession, which journals the drop because the session itself is
   * gone and no adopter exists.
   */
  release(sessionID: string): void {
    for (const [id, w] of this.#watchers) {
      if (w.sessionID === sessionID) this.#watchers.delete(id);
    }
    this.#pending.delete(sessionID);
    this.#firstPendingAt.delete(sessionID);
    this.#consecutiveDeliveryThrows.delete(sessionID);
  }

  // -- Polling and delivery ------------------------------------------------

  /**
   * One poll cycle: diff every watcher, queue events, then deliver whatever
   * is pending for sessions that can accept a prompt. Errors are per-watcher:
   * one bad target never blocks the others. Reentrant calls (a cycle slower
   * than the interval) are dropped - overlapping diffs against the same
   * baseline would queue duplicate events.
   */
  /**
   * Queues the TTL-expiry notice for a watcher and journals both the
   * notice and the (now watcher-less) session row. The single shared
   * emitter for every expiry site: the live poller (since 8d850ad), the
   * restore paths' expired-definition drops (hydrate and rearm - added
   * 2026-12-15 after a live report: "watchers=2 restored" followed by "No
   * active watchers" and no notice, because both restore paths dropped
   * expired definitions silently), so an expiring watch is never a silent
   * death regardless of which path discovers it.
   */
  #reportExpiry(watcher: Watcher): void {
    const minutes = Math.max(1, Math.round((watcher.expiresAt - watcher.createdAt) / 60_000));
    const target = watcherTarget(watcher);
    const queue = this.#pending.get(watcher.sessionID) ?? [];
    queue.push({
      type: "watch_expired",
      target,
      summary: `watch on ${target} expired after ${minutes} min - no further notifications will arrive from it`,
      url: this.#watchUrl(watcher),
    });
    this.#pending.set(watcher.sessionID, queue);
    this.#journalPendingNow(watcher.sessionID);
    this.#emit(watcher.sessionID);
  }

  async poll(): Promise<void> {
    if (this.#polling) return;
    this.#polling = true;
    try {
      const now = Date.now();
      for (const [id, watcher] of this.#watchers) {
        if (now > watcher.expiresAt) {
          this.#watchers.delete(id);
          // Report the expiry instead of dropping the watch silently: a
          // notification that just stops arriving looks identical to a
          // broken poller, and a session waiting on a watch that gated
          // greenlit work must be told the wait ended without the event.
          this.#reportExpiry(watcher);
          continue;
        }
        try {
          const { events, stateChanged } = await this.#pollOne(watcher);
          if (events.length > 0) {
            const queue = this.#pending.get(watcher.sessionID) ?? [];
            // A fired one-shot can be live in a second registry copy (reload
            // rehydration, adoption, and dormant rearm all re-add journaled
            // definitions). The queue may already hold that copy's event for
            // this watch - dedup on watcherId, not the summary, because
            // command summaries carry the run duration and differ between
            // fires.
            const alreadyQueued = new Set(queue.map((e) => e.watcherId).filter(Boolean));
            const fresh = events.filter((e) => !e.watcherId || !alreadyQueued.has(e.watcherId));
            if (fresh.length > 0) {
              queue.push(...fresh);
              this.#pending.set(watcher.sessionID, queue);
              this.#journalPendingNow(watcher.sessionID);
            } else if (!watcher.once) {
              // Repeat mode: a fire while an earlier event from this same
              // watch is still queued undelivered coalesces into that event
              // instead of dropping. The queue keeps at most one pending
              // event per watcher (the dedup invariant below), so the
              // coalesced count is what keeps the delivered notification
              // honest about the fires it merges.
              const queued = queue.find((e) => e.watcherId === watcher.id);
              if (queued) {
                const count = (queued.coalescedFires ?? 1) + events.length;
                queued.coalescedFires = count;
                queued.summary = `${events[events.length - 1]!.summary} (+${count - 1} more watched exit${count === 2 ? "" : "s"} coalesced while pending)`;
                this.#journalPendingNow(watcher.sessionID);
              }
            }
            // One-shot watchers end at first detection, not first delivery:
            // the queued events deliver through the normal pending path even
            // if the session is busy. Cancellation at detection time keeps
            // "wait for this run to finish" from leaving a standing watch
            // polling a target nobody is waiting on anymore. A fully deduped
            // fire (another copy's event is already queued) still cancels -
            // every copy of the watch is spent.
            if (watcher.once) {
              this.#watchers.delete(id);
              this.#emit(watcher.sessionID);
              continue;
            }
          }
          // Journal on state change, not just membership change: the poller
          // advances watcher.state in memory, and registry rebuilds (v2
          // reload rehydration, the watch tools' journal reconcile) hydrate
          // the journaled state back in verbatim. A journal that lags the
          // poller replays already-delivered events on the next diff.
          if (stateChanged) this.#emit(watcher.sessionID);

          // The stalled-watch nudge: a never-matching condition is
          // otherwise silent until the TTL expires (8h default) - two live
          // incidents of exactly that (2026-11-11, 2026-12-14), both found
          // by luck. One-shot watchers of every source are eligible; a
          // repeat command watcher is eligible only while it has never
          // fired, so the "has not fired" text stays truthful. (A repeat
          // watcher that fired and then went quiet is the one gap: the
          // nudge is a registration-time sanity check, not a liveness
          // monitor - the TTL expiry is the backstop.) Informational only;
          // the watch keeps waiting. No watcherId on the event: the
          // delivery dedup keys on it, and the real event that follows this
          // nudge must not be swallowed as its duplicate.
          const stallEligible =
            watcher.once || (watcher.source === "command" && watcher.state.lastFireAt === undefined);
          if (stallEligible && !this.#stallNudged.has(id) && now - watcher.createdAt >= STALL_NUDGE_MS) {
            this.#stallNudged.add(id);
            const target = watcherTarget(watcher);
            const kind = watcher.once ? "one-shot watch" : "repeating watch";
            const queue = this.#pending.get(watcher.sessionID) ?? [];
            queue.push({
              type: "watch_stalled",
              target,
              summary: `${kind} ${id} (condition: ${target}) has not fired in ${Math.round((now - watcher.createdAt) / 60_000)} min. If the condition can never match, it stays silent until its TTL expires - verify it or cancel with watch_cancel ${id}`,
              url: this.#watchUrl(watcher),
            });
            this.#pending.set(watcher.sessionID, queue);
            this.#journalPendingNow(watcher.sessionID);
            this.#emit(watcher.sessionID);
          }
        } catch (err) {
          console.error(`[thatch] watcher ${id} poll failed: ${err}`);
        }
      }
      await this.deliverPending();
    } finally {
      this.#polling = false;
    }
  }

  /**
   * Fetches and diffs one watcher, filtered to its watched event types. Also
   * reports whether the fetched snapshot differed from the last-seen state -
   * the caller journals on change so a rebuild rehydrates a current baseline
   * instead of replaying old transitions.
   */
  async #pollOne(watcher: Watcher): Promise<{ events: WatcherEvent[]; stateChanged: boolean }> {
    if (watcher.source === "pr") {
      const after = await fetchPrState(this.#opts.ghRunner, watcher.repo, watcher.pr);
      const events = diffPrState(watcher.state, after, watcherTarget(watcher), this.#prUrl(watcher))
        .filter((e) => watcher.events.includes(e.type as PrWatcherEventType));
      for (const e of events) e.watcherId = watcher.id;
      const stateChanged = JSON.stringify(watcher.state) !== JSON.stringify(after);
      watcher.state = after;
      return { events, stateChanged };
    }
    if (watcher.source === "command") {
      const result = await this.#opts.commandRunner(watcher.command, watcher.cwd, watcher.timeoutMs);
      // The events array is deliberately not filtered here: command watchers
      // carry a single fixed event type, and definitions hydrated from old
      // journals may carry a stale events value - filtering would silently
      // kill them.
      // A timed-out run produced no meaningful exit code, so the last-seen
      // exit stays as-is and the watch keeps waiting.
      // Definitions journaled before exit_codes existed hydrate verbatim
      // without the field; absent means the historical exit-0-only behavior.
      const exitCodes = watcher.exitCodes ?? DEFAULT_COMMAND_EXIT_CODES;
      const watched = exitCodes.includes(result.exitCode);
      // No transition guard on the watched-exit side: the baseline refusal
      // keeps lastExit outside the watched set at registration, and a
      // one-shot's cancel in poll() removes the watcher the moment this
      // event fires. The 124-sentinel baseline is the one exception -
      // harmless, since firing is what the caller asked for anyway.
      const stateChanged = !result.timedOut && watcher.state.lastExit !== result.exitCode;
      if (!result.timedOut) {
        watcher.state = {
          lastExit: result.exitCode,
          // A fire stamps lastFireAt (the stall nudge reads it); a run that
          // did not fire must preserve an earlier stamp, not erase it.
          ...(!watched
            ? watcher.state.lastFireAt !== undefined
              ? { lastFireAt: watcher.state.lastFireAt }
              : {}
            : { lastFireAt: Date.now() }),
        };
      }
      if (result.timedOut || !watched) return { events: [], stateChanged };
      return {
        events: [{
          type: "command_exit",
          target: watcherTarget(watcher),
          summary: `command exited ${result.exitCode} (took ${(result.durationMs / 1000).toFixed(1)}s)`,
          url: "",
          watcherId: watcher.id,
        }],
        stateChanged,
      };
    }
    const after = await fetchBranchState(this.#opts.ghRunner, watcher.repo, watcher.branch);
    const all = diffBranchState(watcher.state, after, watcherTarget(watcher), watcher.repo);
    const stateChanged = JSON.stringify(watcher.state) !== JSON.stringify(after);
    watcher.state = after;
    // The workflow-name filter narrows branch_workflow events only -
    // commits and check runs pass through unfiltered, or a watch filtered
    // to "Publish" would silently drop its commit and CI notifications.
    const matchesFilter = (e: WatcherEvent) =>
      e.type !== "branch_workflow" ||
      watcher.workflows.length === 0 ||
      watcher.workflows.some((wf) => e.summary.toLowerCase().includes(wf.toLowerCase()));
    const events = all
      .filter((e) => watcher.events.includes(e.type as BranchWatcherEventType) && matchesFilter(e));
    for (const e of events) e.watcherId = watcher.id;
    return { events, stateChanged };
  }

  /**
   * Delivers pending events for every session that can accept a prompt.
   * Failed deliveries stay pending and retry on the next cycle or the next
   * idle event. A THROWN delivery is death evidence: consecutive throws
   * with the pending queue aged past the threshold (and a 404-class error)
   * declare the session dead. A skipped attempt (busy/compacting) is the
   * OPPOSITE - alive by definition - and resets the throw chain.
   */
  async deliverPending(): Promise<void> {
    if (this.#delivering) return;
    this.#delivering = true;
    try {
      for (const [sessionID, events] of this.#pending) {
        if (events.length === 0) continue;
        // A throwing gate must not escape poll() - an unhandled rejection
        // here would take down the whole poll cycle, the same failure class
        // as a hung fetch. Fail closed: the mail stays pending.
        let deliverable = false;
        try {
          deliverable = await this.#opts.canDeliver(sessionID);
        } catch (err) {
          console.error(`[thatch] canDeliver gate failed for ${sessionID}: ${err}`);
        }
        if (!deliverable) {
          // A skipped attempt is never death evidence - a busy or
          // compacting session is alive by definition.
          this.#consecutiveDeliveryThrows.delete(sessionID);
          continue;
        }
        try {
          await this.#opts.deliver(sessionID, events);
          this.#pending.delete(sessionID);
          this.#firstPendingAt.delete(sessionID);
          this.#consecutiveDeliveryThrows.delete(sessionID);
          this.#journalPending?.(sessionID, undefined);
        } catch (err) {
          console.error(`[thatch] watcher delivery to ${sessionID} failed: ${err}`);
          this.#maybeDeclareDeath(sessionID, err);
        }
      }
    } finally {
      this.#delivering = false;
    }
  }

  /**
   * Death scan for one failed delivery. Death requires ALL of: the
   * session's pending queue aged past the threshold, a run of CONSECUTIVE
   * thrown attempts, a 404-class throw (a wedged server's 5xx loop is not
   * death - an outage must not mass-cancel watches), and hosting
   * eligibility (sibling v1 processes and MCP sessions are never declared
   * dead here). On death the watchers and queue are dropped and the
   * runtime's death callback carries the notice.
   */
  #maybeDeclareDeath(sessionID: string, err: unknown): void {
    const firstAt = this.#firstPendingAt.get(sessionID);
    const throws = (this.#consecutiveDeliveryThrows.get(sessionID) ?? 0) + 1;
    this.#consecutiveDeliveryThrows.set(sessionID, throws);
    if (!firstAt || this.#now() - firstAt < this.#opts.deathThresholdMs) return;
    if (throws < MIN_DEATH_THROWS) return;
    if (this.#isHostedSession && !this.#isHostedSession(sessionID)) return;
    if (!isNotFoundClass(err)) return;
    this.sessionDied(sessionID);
  }

  /**
   * Declares a session dead: cancels its watchers, drops its pending
   * queue, and hands the runtime the death summary. Two callers: the
   * delivery-persistence heuristic (above) and the session-tab
   * `tab-closed` event (a CONFIRMED close skips the heuristic entirely -
   * instant path).
   */
  sessionDied(sessionID: string, death: { chatName?: string | null } = {}): void {
    const watchers = this.listForSession(sessionID);
    const pending = this.#pending.get(sessionID) ?? [];
    for (const w of watchers) this.#watchers.delete(w.id);
    this.#pending.delete(sessionID);
    this.#firstPendingAt.delete(sessionID);
    this.#consecutiveDeliveryThrows.delete(sessionID);
    this.#emit(sessionID); // empty list - the runtime's journal callback deletes the row
    this.#journalPending?.(sessionID, undefined);
    const targets = [...new Set([...watchers.map(watcherTarget), ...pending.map((e) => e.target)])];
    this.#onSessionDeath?.(sessionID, { chatName: death.chatName ?? null, targets });
  }

  /**
   * Restores persisted pending events (reload rehydration, or a resumed
   * session's dormant scan rehydrating its own queue). Dedups by event
   * fingerprint and keeps the OLDEST queuedAt so the death-test clock
   * stays honest.
   */
  hydratePending(sessionID: string, pending: { event: WatcherEvent; queuedAt: number }[]): void {
    if (!pending || pending.length === 0) return;
    const queue = this.#pending.get(sessionID) ?? [];
    // Two dedup keys: the legacy type:target:summary (events journaled
    // before watcherId existed), and the watcher id - a one-shot fired in
    // two registry copies produces two events whose summaries differ
    // (command run durations vary) and must collapse to one.
    const seen = new Set<string>();
    const seenWatchers = new Set<string>();
    for (const e of queue) {
      seen.add(`${e.type}:${e.target}:${e.summary}`);
      if (e.watcherId) seenWatchers.add(e.watcherId);
    }
    for (const { event, queuedAt } of pending) {
      if (event.watcherId && seenWatchers.has(event.watcherId)) continue;
      if (seen.has(`${event.type}:${event.target}:${event.summary}`)) continue;
      if (event.watcherId) seenWatchers.add(event.watcherId);
      seen.add(`${event.type}:${event.target}:${event.summary}`);
      queue.push(event);
      const existing = this.#firstPendingAt.get(sessionID);
      if (existing === undefined || queuedAt < existing) this.#firstPendingAt.set(sessionID, queuedAt);
    }
    this.#pending.set(sessionID, queue);
    // Re-journal the hydrated queue. Hydration consumers delete the durable
    // row as they hand it over (the rehydrate loop, the dormant scan), and
    // delivery may not run before the NEXT reload - the queue must be
    // durable again the moment it is back in memory, or a second reload
    // loses the events.
    this.#journalPendingNow(sessionID);
  }

/** Journals the session's current pending queue, or clears the row when empty. */
  #journalPendingNow(sessionID: string): void {
    const queue = this.#pending.get(sessionID);
    if (!queue || queue.length === 0) {
      this.#journalPending?.(sessionID, undefined);
      return;
    }
    if (!this.#firstPendingAt.has(sessionID)) this.#firstPendingAt.set(sessionID, this.#now());
    const queuedAt = this.#firstPendingAt.get(sessionID)!;
    this.#journalPending?.(sessionID, queue.map((event) => ({ event, queuedAt })));
  }

  /** Snapshot of the events waiting for a session, oldest first. */
  pendingEvents(sessionID: string): WatcherEvent[] {
    return [...(this.#pending.get(sessionID) ?? [])];
  }

  /** The PULL-delivery drain: returns the session's pending events and
   *  clears the queue (journal included). The plugin regime's poll uses
   *  this - the mod pulls on its timer beat and delivers by starting a
   *  turn ($.prompt.submit), the in-process pattern; canDeliver stays
   *  false so the push path never double-delivers. */
  consumePending(sessionID: string): WatcherEvent[] {
    const events = this.pendingEvents(sessionID);
    if (events.length > 0) {
      this.#pending.delete(sessionID);
      this.#firstPendingAt.delete(sessionID);
      this.#consecutiveDeliveryThrows.delete(sessionID);
      this.#journalPending?.(sessionID, undefined);
    }
    return events;
  }

  /** Diagnostic: number of events waiting for a session. */
  pendingCount(sessionID: string): number {
    return this.pendingEvents(sessionID).length;
  }

  #prUrl(watcher: PrWatcher): string {
    return `https://github.com/${watcher.repo}/pull/${watcher.pr}`;
  }

  /** Best pointer for a lifecycle event about a watch: the watched target itself. */
  #watchUrl(watcher: Watcher): string {
    if (watcher.source === "pr") return this.#prUrl(watcher);
    if (watcher.source === "branch") return `https://github.com/${watcher.repo}/actions`;
    return "";
  }
}
