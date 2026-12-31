import { existsSync } from "node:fs";
import { join } from "node:path";
import { createDebugLog, type DebugLog } from "./debug";
import { ThatchDB, repoPathCache, MEMORY_HELD_MARKER } from "./db";
import { chatOpenTabs as chatOpenTabsProvider } from "./tab-state";
import { DEFAULT_EMBEDDING_MODEL } from "./embeddings";
import { resolveEmbeddingModel } from "./embed-daemon/client";
import { detectRepo, detectWorktreeKind, resolveSpawnCwd } from "./git";
import { buildCoreContext, MEMORY_SAVED_MARKER, MEMORY_FORGOTTEN_MARKER } from "./tool-defs";
import {
  systemPrompt,
  compactionContext,
  sessionStartReminder,
  recallNudge,
  extractionDirectPrompt,
  predictionNudge,
  behaviorNudge, locutusNudge,
  opencodeToolName,
  versionWarningNudge,
  skewWarningText,
  type NudgeMatch,
} from "./prompts";
import {
  ExtractionPipeline,
  isMetaToolName,
  unwrapExecuteThatchCalls,
  planJournalPrune,
  EXTRACTION_JOURNAL_KINDS,
  RUNTIME_STATE_TTL_MS,
  type ToolInteraction,
} from "./extraction";
import { createAlerts, alertDelivery, deriveRoundShape, isNoWorkTool, replyRequestID } from "./alerts";
import { mostRecentTopLevelSessionId, parentedSessionIds, sessionDirectories, resumableSessionIds } from "./session-db";
import type { CoreContext } from "./tool-defs";
import { installSkills, SHARED_SKILLS, OPENCODE_ONLY_SKILLS } from "./skills";
import { installOpencodeCommands, removeWrapUpCommandFiles } from "./commands";
import { maintainStableCliSymlink } from "./cli-bin";
import { hygieneReport } from "./hygiene";
import { seedDefaultBehaviors } from "./seed-behaviors";
import { startVersionChecker, stopVersionChecker, getVersionChecker, readOnDiskVersion, compareSemver } from "./version-check";
import { startReleaseReportCheck, stopReleaseReportCheck } from "./release-reports";
import { WatcherRegistry, ghApiRun, ghAvailable, runWatchedCommand, watcherTarget, withCwdFallback, type Watcher, type WatcherEvent } from "./watchers";
import { watcherNotificationNudge, watcherRearmNotice, watcherDeathNotice, chatLeaveWakeNotice, chatNotificationNudge, chatEchoText } from "./prompts";
import { ChatPoller, createWakeGate, EXTRACTION_CHILD_TITLE, hostedSessionIds, isDefaultSessionTitle, isMachinerySessionTitle, nowIso, unexpiredGraceRehosts } from "./chat";
import { chatEnabled, chatAutoRegister, loadConfig, locutusEnabled, notificationDefaults } from "./config";
import { sendNotification, defaultSpawner } from "./notify";
import { osProcessArgs, startupSessionId, continuesLastSessionFromArgv, continuesLastSessionId } from "./os-args";
import { type HostCapabilities, DeliverySkippedError } from "./capabilities";
import pkg from "../package.json";

// ---------------------------------------------------------------------------
// Shared plugin runtime - host-agnostic across opencode v1 and v2
// ---------------------------------------------------------------------------

// Minimum cosine score for the prompt-aware recall nudge. Lower than
// findDuplicates' 0.83 (near-dupes) because "relates to" is a weaker signal
// than "duplicate." Tunable via THATCH_RECALL_THRESHOLD.
const RECALL_THRESHOLD = parseFloat(process.env.THATCH_RECALL_THRESHOLD ?? "0.55");

// How long a dormant watcher journal row (a restart kept it because its
// session may yet be resumed) survives past its newest definition's TTL
// before aging out. The TTL alone would kill the row the morning after an
// overnight watch; the grace keeps recovery possible for sessions the user
// returns to days later.
const DORMANT_WATCHER_GRACE_MS = 24 * 60 * 60 * 1000;

// Grace rehosting after a RESTART (see the hosted-row branch in the
// rehydration loop): the dead daemon's hosted set re-hosts for this window.
// Open TUI tabs reconnect to the new daemon but emit no events until the
// user types, so without the grace they go falsely stale ("presumed gone")
// while alive-idle, and mail stops waking them. Sessions that emit activity
// graduate to permanent hosting via the event stream; still-silent ones
// (closed tabs) age out at the grace and go stale again. Matches
// DORMANT_WATCHER_GRACE_MS - same resumability shape, same trade.
const CHAT_REHOST_GRACE_MS =
  (Number(process.env.THATCH_CHAT_REHOST_GRACE_MINUTES ?? 0) * 60_000) || 24 * 60 * 60 * 1000;

/**
 * True when every definition in a dormant watcher row is past its TTL plus
 * the dormant grace period - the row is a corpse no resume can usefully
 * re-arm. An empty or malformed payload counts as stale.
 */
function dormantWatchersStale(defs: Watcher[]): boolean {
  if (!Array.isArray(defs) || defs.length === 0) return true;
  const lastExpiry = Math.max(...defs.map((w) => Number((w as { expiresAt?: number })?.expiresAt ?? 0)));
  return Date.now() > lastExpiry + DORMANT_WATCHER_GRACE_MS;
}

/**
 * Process-wide resolver memo, keyed by (db path, model) - the same scope
 * the deleted SharedModelPool's map had: one v2 serve process can host plugin
 * instances for multiple locations, each with its own socket and daemon,
 * and per-instance resolvers would probe independently and multiply the
 * stderr notes. The resolvers themselves hold no ONNX model (the daemon
 * does); "resolving" means constructing the lightweight wrapper.
 */
const resolverMemo = new Map<string, ReturnType<typeof resolveEmbeddingModel>>();

function resolverFor(dbPath: string, modelName: string, mode: "standalone" | "bundled") {
  const key = `${dbPath}\0${modelName}`;
  let model = resolverMemo.get(key);
  if (!model) {
    model = resolveEmbeddingModel(dbPath, modelName, mode);
    resolverMemo.set(key, model);
  }
  return model;
}

// Prompts shorter than this skip the recall nudge - trivially short prompts
// like "yes" or "ok" match too broadly to be useful.
const MIN_PROMPT_LEN = 10;

// Minimum cosine score for the prediction auto-fire. Higher than the
// recall nudge (0.55) because surfacing a user-preference nudge is more
// disruptive than surfacing a memory -- the agent may act on it or
// surface it to the user. 0.60 cuts noise in dense embedding spaces
// while still catching genuinely related contexts.
const PREDICTION_THRESHOLD = parseFloat(process.env.THATCH_PREDICTION_THRESHOLD ?? "0.60");

// Same threshold for behavior auto-fire. Same rationale: surfacing a
// self-discipline rule is disruptive and should only fire when the
// situation genuinely matches.
const BEHAVIOR_THRESHOLD = parseFloat(process.env.THATCH_BEHAVIOR_THRESHOLD ?? "0.60");

// Locutus auto-fire threshold: the user's drafting-voice rules. Same env
// knob as the locutus_query matcher floor (tool-defs.ts) so the tool's
// promises match what the nudge surfaces at any setting.
const LOCUTUS_THRESHOLD = parseFloat(process.env.THATCH_LOCUTUS_THRESHOLD ?? "0.60");

// Wrap-up command registry: command name as opencode derives it from the
// installed file path (~/.config/opencode/command/thatch/<name>.md), and
// which wrap-up protocol and TUI action the command arms. The greenlight
// for either kind is the kind's zero-arg tool call (thatch_compact /
// thatch_exit), so an arm carries no token.
const WRAPUP_COMMANDS: Record<string, { kind: "compact" | "exit" }> = {
  "thatch/compact": { kind: "compact" },
  "thatch/exit": { kind: "exit" },
};

// The handler-set shape both host adapters consume. The methods correspond
// to the v1 hook surface (plus the per-call coreContext and the
// host-agnostic debug log); the v2 adapter routes its domain hooks into
// these same methods. Part and message shapes are kept structural (the v1
// bodies already treat parts loosely) so neither adapter has to convert
// host SDK types.
export interface ThatchRuntime {
  /** The shared per-call context both adapters register TOOL_DEFS with. */
  coreContext: CoreContext;
  /** The host-agnostic diagnostic log (THATCH_DEBUG; no-op when unset). */
  debug(tag: string, message: string): void;
  /**
   * Session IDs with live child bookkeeping (in-flight extraction children).
   * The v2 adapter seeds its event-forwarding set from this after a reload:
   * the rehydrated child maps must be visible to the pump's directory
   * filter, or a below-root launch drops the child's events again.
   */
  childSessionIds(): string[];
  onSystemTransform(output: { system: string[] }): Promise<void>;
  onSessionCompacting(input: { sessionID: string }, output: { context: string[] }): Promise<void>;
  onCompactionAutocontinue(input: { sessionID: string }): Promise<void>;
  onToolExecuteAfter(
    input: { tool: string; sessionID: string; args?: unknown },
    output: { title: string; output: string },
  ): Promise<void>;
  onCommandExecuteBefore(input: { command: string; sessionID: string }): Promise<void>;
  onChatMessage(
    input: { sessionID: string; messageID?: string },
    output: { parts: any[]; message: { id: string } },
  ): Promise<void>;
  onEvent(event: any): Promise<void>;
  dispose(): Promise<void>;
}

/**
 * Whether a wake delivery's target directory can host the attempt right
 * now. existsSync cannot say WHY a path is absent - deleted worktree,
 * broken symlink, permission on a parent - and none of those states can
 * host a wake attempt, so one false answer covers the class (deliberate:
 * the alternative, surfacing non-ENOENT errors through the attempt, buys
 * a toast back for no recovery the mail does not already get from its
 * pending-and-retry cycle). Synchronous on purpose: fire-and-forget
 * callers and test harnesses observe promptSession timing with no added
 * microtask between the gate and the wrapped call.
 */
export function directoryAvailable(path: string): boolean {
  return existsSync(path);
}

// Re-exported for the guard's callers and tests; the class lives in
// capabilities.ts (runtime.ts imports chat.ts, so chat.ts cannot import
// the class from here).
export { DeliverySkippedError } from "./capabilities";

/**
 * The delivery guard: wraps the host's promptSession so a wake attempt
 * never runs against a session whose directory has been deleted. The
 * attempt itself would error, and opencode surfaces that failure to the
 * user as a toast. Skipping instead REJECTS with a DeliverySkippedError -
 * the check runs fresh on every attempt, so a worktree recreated at the
 * same path (or a session revived in a live directory) resumes delivery
 * with nothing lost. This covers every wake site at once because chat
 * nudges, watcher notifications, watcher death notices, rehydrate pings,
 * chat echoes, and extraction-child dispatch all funnel through
 * promptSession, and a host instance is bound to its sessions' own
 * directory.
 */
export function guardDelivery(
  promptSession: HostCapabilities["promptSession"],
  directory: string,
  debug: DebugLog,
): HostCapabilities["promptSession"] {
  return (sessionID, body) => {
    if (!directoryAvailable(directory)) {
      debug("runtime:delivery", `skipped wake to ${sessionID}: directory ${directory} no longer exists`);
      return Promise.reject(new DeliverySkippedError(sessionID, directory));
    }
    return promptSession(sessionID, body);
  };
}

/** What the strand sweep should do, decided purely from enumerated session rows. */
export interface StrandPlan {
  /** Machinery sessions (this plugin's extraction children) to delete via the host. */
  remove: string[];
  /** Real sessions to relocate out of a dead directory, to their project's canonical checkout. */
  move: { id: string; to: string }[];
  /** Rows the sweep saw but deliberately left alone. */
  skipped: number;
}

/**
 * Decides, per session row, whether a stranded session gets deleted
 * (machinery), moved (a real session whose directory is gone - the same
 * outcome as opencode's manual "session location unavailable" recovery, minus
 * the directory picking), or left alone. Everything hinges on the directory
 * being dead on disk: a session in a live directory is someone's working
 * state, however it looks. Host-created task children (parentId set) are
 * always skipped - they are opencode's own records of subagent work,
 * invisible in top-level session lists, and deleting them would break the
 * parent transcript's subagent rendering.
 */
export function planStrandActions(input: {
  sessions: { id: string; title: string; directory: string; parentId: string | null; projectId: string | null }[];
  canonicalByProject: Record<string, string>;
  pathExists: (path: string) => boolean;
  /** When false (host has no move endpoint), real sessions count as skipped. */
  canMove: boolean;
}): StrandPlan {
  const plan: StrandPlan = { remove: [], move: [], skipped: 0 };
  for (const s of input.sessions) {
    if (input.pathExists(s.directory)) continue;
    if (isMachinerySessionTitle(s.title)) {
      plan.remove.push(s.id);
      continue;
    }
    if (s.parentId) {
      plan.skipped++;
      continue;
    }
    const canonical = s.projectId ? input.canonicalByProject[s.projectId] : undefined;
    if (input.canMove && canonical && canonical !== s.directory && input.pathExists(canonical)) {
      plan.move.push({ id: s.id, to: canonical });
    } else {
      plan.skipped++;
    }
  }
  return plan;
}

/** One watcher journal row as the sweep planner sees it (parsed value: the
 *  stale test reads the definitions' expiresAt). */
export interface WatcherRowRef {
  kind: "watchers" | "watcher_pending";
  sessionID: string;
  directory: string;
  pid: number;
  value: unknown;
}

/** The watcher-row sweep's verdict: rows to delete, rows to re-stamp. */
export interface WatcherRowPlan {
  delete: WatcherRowRef[];
  restamp: { row: WatcherRowRef; to: string }[];
}

/**
 * Decides which watcher journal rows the strand sweep reclaims or re-stamps.
 * The judgment is SESSION liveness from the sweep's own opencode.db
 * enumeration, not the row's directory stamp: a re-homed session's live
 * watch keeps a dead directory's stamp until adoption re-stamps it, so a
 * dead-directory rule would eat live rows (the exact 2026-11-13
 * watcher-vanishing class). A row is deleted when its session is gone
 * (deleted with its worktree, or a corpse the strand plan is removing) or
 * when every definition is past the watcher TTL plus the dormant grace -
 * the immortal-orphan case: same-pid foreign-directory rows are invisible
 * to the boot partition's stale check and to the dormant scan. A row whose
 * session lives elsewhere is re-stamped to the session's current directory
 * (or the strand plan's move target), so the next boot of that directory
 * hydrates it. Rows whose session matches their stamp are untouched.
 */
export function planWatcherRowActions(input: {
  rows: WatcherRowRef[];
  sessions: { id: string; directory: string }[];
  strandRemove: string[];
  strandMove: { id: string; to: string }[];
}): WatcherRowPlan {
  const plan: WatcherRowPlan = { delete: [], restamp: [] };
  const removing = new Set(input.strandRemove);
  const moveTargets = new Map(input.strandMove.map((m) => [m.id, m.to]));
  const byId = new Map(input.sessions.map((s) => [s.id, s.directory]));
  for (const row of input.rows) {
    if (row.kind === "watchers" && dormantWatchersStale((row.value as Watcher[] | null) ?? [])) {
      plan.delete.push(row);
      continue;
    }
    if (removing.has(row.sessionID)) {
      plan.delete.push(row);
      continue;
    }
    const current = moveTargets.get(row.sessionID) ?? byId.get(row.sessionID);
    if (current === undefined) {
      // The session row is gone from the host db: deleted with its
      // worktree, and no resume can ever deliver the watch's events.
      plan.delete.push(row);
      continue;
    }
    if (current !== row.directory) plan.restamp.push({ row, to: current });
  }
  return plan;
}

export async function createRuntime(input: {
  capabilities: HostCapabilities;
  directory: string;
  worktree: string;
}): Promise<ThatchRuntime> {
  const { capabilities, directory, worktree } = input;
  // The opencode server's cwd is wherever the server happened to start;
  // `worktree` is the project this plugin instance actually serves.
  // `directory` is the session's own directory - on resume after the
  // worktree was deleted, opencode reassigns worktree to "/" (it walks up
  // from the missing dir, finds no .git, and boots the global project) but
  // still forwards the original path as directory, which is the only input
  // the repo_paths cache can recover identity from.
  const home = process.env.HOME ?? "/tmp";
  const configHome = process.env.XDG_CONFIG_HOME ?? join(home, ".config");
  const dbPath = process.env.THATCH_DB_PATH ?? join(configHome, "thatch", "thatch.db");
  const modelName = process.env.THATCH_MODEL ?? DEFAULT_EMBEDDING_MODEL;

  // Set by dispose(). Delayed async work (the child-reconcile timer, the
  // extraction pipeline's queued finalization, queued event handlers) can
  // fire after the db is closed; anything running past this flag must not
  // touch the db - and journal writes must no-op BEFORE the lazy reopen
  // accessor (src/db.ts) would hand them a fresh connection, because after
  // a v2 plugin reload the RELOADED instance owns those rows.
  let disposed = false;

  // The DB must exist before identity detection: detectRepo consults the
  // repo_paths cache when the session directory is gone.
  // chatOpenTabs composes the tab-state reader (tabs.json across channels,
  // minus confirmed closes) lazily per call - never cached - so roster
  // rendering and broadcast targeting see the current tab state.
  const db: ThatchDB = new ThatchDB(dbPath, {
    chatOpenTabs: chatOpenTabsProvider(() => db.chatTabClosures()),
    // Stale-but-resumable broadcast recipients (the same opencode.db
    // point lookup the directory re-verification uses).
    chatResumableSessions: resumableSessionIds,
  });
  const repoCache = repoPathCache(db);
  const repo = await detectRepo(directory ?? worktree, repoCache);

  // Whether cross-session chat is on (chat.enabled, default on). Read once
  // at init: it gates the chat poller and the prompt's chat section. The
  // chat tools re-read the file per call, so a toggle takes effect there
  // without a restart.
  const chatOn = chatEnabled(loadConfig(dbPath).config);

  const debug = createDebugLog(dbPath);

  // The delivery guard wraps the host's promptSession once, so no wake
  // attempt in this instance runs against a deleted directory (see
  // guardDelivery). The v2 wrap-up command in opencode/v2.ts calls
  // capabilities.promptSession directly and deliberately bypasses this
  // wrapper: it is user-invoked in a live tab, not a wake.
  const caps: HostCapabilities = {
    ...capabilities,
    promptSession: guardDelivery(capabilities.promptSession, directory ?? worktree, debug),
  };

  // Shared embedding engine: the daemon is the sharing boundary (the
  // original #26 asymmetry, closed on the opencode side). The serve
  // process holds no ONNX model; the resolver routes embeds to the daemon.
  const model = resolverFor(dbPath, modelName, "bundled");

  // Extraction buffer, journaled to runtime_state so a v2 plugin reload
  // (same process, graph rebuilt) can rehydrate it. The journal callback
  // checks the disposed flag FIRST: a finalization delayed past dispose
  // (await points inside the pipeline) must not write through the lazy
  // reopen accessor after the reload - the reloaded instance owns those
  // rows. Same ownership rule as journalChild below.
  const extraction = new ExtractionPipeline((kind, sessionID, value) => {
    if (disposed) return;
    if (value === undefined) db.runtimeStateDelete(kind, sessionID);
    else db.runtimeStatePut(kind, sessionID, value, directory);
  });

  // Seed default behaviors into the global store on first run, and
  // update them when their content changes across releases. Idempotent:
  // behaviors are matched by key stamp, not by cosine similarity, so
  // user-codified behaviors are never overwritten. See seed-behaviors.ts
  // for the full mechanism.
  await seedDefaultBehaviors(db, model);

  // Start background npm update polling. The checker caches the latest
  // version in memory and to a file. Never blocks the plugin or tool calls.
  // The opencode plugin path has no hook/server split, so version skew
  // between hooks and server is not a concern here. But two opencode
  // sessions on different versions sharing one DB can cause schema/data
  // corruption. The npm update nudge covers the "please update" case.
  // The on-disk version check (readOnDiskVersion) catches the case where
  // the user ran `npm update` but hasn't restarted opencode yet.
  startVersionChecker(dbPath);

  // The release-report loop (issue #35): daily check that filed reports
  // shipped. Both processes run it - unlike the version checker, whose
  // bundled-mode exclusion above protects the skew story, nothing here
  // writes version state, and the claim-then-notify dedup makes the two
  // processes' races safe. Fire-and-forget; never blocks startup.
  startReleaseReportCheck(db);

  // The running version, frozen at module load time. Compared against the
  // on-disk package.json version on each chat.message to detect post-upgrade
  // non-restart.
  const runningVersion = pkg.version;

  // Latest observed opencode session status per session ("busy" | "idle" |
  // "retry"). Keys enter from session.status events and leave only in
  // session.deleted (which shrinks the chat poller's hosted set). Readers:
  // the watcher registry's and the chat poller's canDeliver gates
  // (proactive prompts only fire into idle sessions, never into a running
  // turn), and the chat poller's hostedSessions set (the sessions this
  // process may deliver chat mail to - the map's keys).
  const sessionStatus = new Map<string, string>();

  // LLM alerts (docs/dev/features/notifications.md): notify when the LLM pauses for
  // human input or finishes a round of real work. Plain in-memory state -
  // a v2 reload mid-turn loses that turn's transition and stays silent
  // (accepted). Delivery reuses the notify_user dispatcher; the alerts
  // config section picks the channel per event, defaulting to banner. The
  // config is re-read per delivery so a config_set (or hand edit) applies
  // without a restart, the same contract the chat tools' per-call config
  // read gives the chat section.
  const alerts = createAlerts({
    config: () => loadConfig(dbPath).config,
    roundShape: async (sessionID) =>
      deriveRoundShape(await caps.sessionMessages(sessionID)),
    sessionTitle: async (sessionID) => (await caps.sessionGet(sessionID))?.title,
    notify: async ({ kind, title, message, config }) => {
      // alertDelivery composes the whole machine-path contract - the
      // channel gate, the user's configured voice/sound, the announcement
      // tone - and is pinned in alerts.test.ts. The gate snapshots its
      // config into the input so a concurrent config_set cannot flip the
      // mode between gate and delivery; the fallback read covers test
      // spies that record deliveries without composing them.
      const delivery = alertDelivery(config ?? loadConfig(dbPath).config, notificationDefaults(), kind);
      await sendNotification({
        message,
        title,
        source: title,
        tone: delivery.tone,
        channel: delivery.channel,
        voice: delivery.voice,
        sound: delivery.sound,
      }, defaultSpawner, (entry) => db.recordNotifyJournal(entry));
    },
  });

  // The proactive-prompt gate, shared by both delivery registries (watchers
  // and chat). Two layers, in cost order: the compacting set and the
  // event-fed sessionStatus map. ABSENCE from the map is not evidence of
  // busy: the `-s` startup session is hosted from init, before it has
  // emitted any status event, so a gate that rejected on absence would
  // leave that session mail-deaf - beating fine, never woken - until its
  // first turn. (A live server-side status check used to back this map;
  // it died with the v1 host, whose status endpoint it read. The map is
  // only as fresh as the event stream - a stale "idle" can wake into a
  // mid-turn session, an accepted residual.)
  const canPromptSession = createWakeGate({
    isCompacting: (sessionID) => compacting.has(sessionID),
    mappedStatus: (sessionID) => sessionStatus.get(sessionID),
  });

  // In-memory watcher registry for proactive event notifications (GitHub PR
  // and branch watching, plus local command watches). Live state is
  // process-scoped; definitions are journalled for reload rehydration and
  // restart dormancy. See src/watchers.ts for the rationale.
  //
  // Delivery prompts the session with a synthetic part - the same mechanism
  // opencode uses for background task completions - so a watched event
  // triggers a model turn even when the user is away. Events carry pointer
  // data plus machine status (check conclusions, exit codes); the model
  // fetches logs and further details itself with gh.
  // Watched-command runner: resolves the spawn cwd per poll. When the
  // project directory is deleted mid-watch (worktree merged and cleaned up),
  // the poll falls back to the repo_paths cache's main checkout instead of
  // spinning ENOENT errors until the TTL. The wrapper logs the fallback
  // once per dead directory - per-cycle error logging is the existing
  // failure mode and it spams.
  const watchedCommandRunner = withCwdFallback(runWatchedCommand, (cwd) => resolveSpawnCwd(cwd, repoCache), (from, to) => {
    console.error(`[thatch] project directory ${from} deleted; watcher falling back to main checkout ${to}`);
  });

  /** User-facing banner for a watcher death - the notify pipeline's toast,
   *  short and source-labeled per the notification wording rule. The
   *  user's channel: it is their watch, and re-arming is their call.
   *  Best-effort - the TUI may not be connected (headless mode). */
  const bannerWatcherDeath = async (targets: string[], owner: { name: string | null; sessionID: string }): Promise<void> => {
    const who = owner.name ? `${owner.name} (${owner.sessionID})` : owner.sessionID;
    try {
      await caps.showToast({
        message: `⏰ watcher died: ${targets.join(", ")} - session ${who}`,
        variant: "warning",
        duration: 6000,
      });
    } catch {
      // TUI may not be connected. Best-effort.
    }
  };

  /** Care-based watcher-death delivery: a notice about a dead session's
   *  watchers goes only to parties that CARE - the user (banner, always)
   *  and the dead subordinate's coordinator (one prompt push). Never an
   *  arbitrary same-project peer. The coordinator link is READ from the
   *  spawn stamp `thatch.coordinatorSessionID` that the session_tab tool
   *  wrote into the dead session's metadata at spawn - an async host read,
   *  so onSessionDeath schedules this as a continuation after its
   *  synchronous cleanup (the project below is captured there, while the
   *  chat row still places the session - the wrap-up exit unregisters that
   *  row right after recording, and it cannot be re-derived later).
   *
   *  A successful coordinator push deletes the durable row; the
   *  coordinator-scoped pickup would otherwise re-inject the identical
   *  notice on the coordinator's next message (double delivery). The row
   *  survives a gate-false or thrown push - the pickup path catches the
   *  coordinator on its next message. With no linkable coordinator the row
   *  is deleted after the banner: no care party can ever consume it. */
  const deliverWatcherDeathNotices = async (
    deadSessionID: string,
    death: { chatName: string | null; targets: string[] },
    deadProject: string | null,
  ) => {
    if (death.targets.length === 0) {
      // A watchless death is nobody's news, and onSessionDeath never
      // writes a row for one - so there is nothing to deliver or clean
      // here. Deleting unconditionally would erase an earlier placed row
      // for the same session (a reopened session's second greenlit
      // /thatch/exit); the surfacing pass cleans any legacy empty row.
      return;
    }
    // Best-effort metadata read: a non-subordinate session (or a host
    // without the surface) yields no coordinator - banner-only delivery.
    let coordinatorSessionID: string | null = null;
    try {
      const info = await caps.sessionGet(deadSessionID);
      const thatch = info?.metadata?.thatch as { coordinatorSessionID?: unknown } | undefined;
      if (typeof thatch?.coordinatorSessionID === "string" && thatch.coordinatorSessionID.length > 0) {
        coordinatorSessionID = thatch.coordinatorSessionID;
      }
    } catch (err) {
      debug("watcher-death", `coordinator metadata read failed for ${deadSessionID}: ${err}`);
    }
    // Delayed journal writer (post-await): the reload ownership rule
    // applies - a disposed runtime's rows belong to the reloaded
    // instance (docs/dev/gotchas.md).
    if (disposed) return;
    db.runtimeStatePut(
      "watcher_death",
      deadSessionID,
      { name: death.chatName, targets: death.targets, project: deadProject, at: nowIso(), coordinatorSessionID },
      directory,
    );
    // The user hears every death - including an unplaceable one (no chat
    // row to derive a project from): the banner must not be gated on
    // placeability.
    await bannerWatcherDeath(death.targets, { name: death.chatName, sessionID: deadSessionID });
    if (!coordinatorSessionID) {
      // Nobody but the user cares. The row could never be picked up
      // (pickup is coordinator-scoped), so delete it after the banner
      // rather than stranding it for the TTL sweep.
      if (disposed) return;
      db.runtimeStateDelete("watcher_death", deadSessionID);
      return;
    }
    try {
      // A closed gate is not a throw: both a gate-false and a thrown gate
      // or push leave the row for the coordinator-scoped pickup.
      if (!(await canPromptSession(coordinatorSessionID))) return;
      await caps.promptSession(
        coordinatorSessionID,
        { parts: [{ type: "text", text: watcherDeathNotice(death.targets, { name: death.chatName, sessionID: deadSessionID }, { rearmsOnResume: false }), synthetic: true }] },
      );
      if (disposed) return;
      db.runtimeStateDelete("watcher_death", deadSessionID);
    } catch (err) {
      console.error(`[thatch] death-notice delivery to coordinator ${coordinatorSessionID} failed: ${err}`);
    }
  };

  /** Event-driven close-out wake (docs/plans/unregister-coordinator-wake.md):
   *  a session-tab subordinate LEFT the chat directory - by its own
   *  chat_unregister call or the wrap-up exit - and its coordinator must
   *  close out the subordinate's tab and worktree now, instead of the
   *  tail dropping off the coordinator's stack under load. The hook lives
   *  at the leave sites (never inside ChatStore.unregister: the DB layer
   *  is sync and holds no host capabilities), and delivery is the
   *  death-notice precedent: host prompt push addressed by session ID, so
   *  the wake fires regardless of which instance executes the leave.
   *
   *  Guards, in order: no spawn stamp on the leaving session means no
   *  wake at all (Claude Code / MCP sessions never carry one - their
   *  leaves are silent no-ops); a self-stamped leave never wakes itself;
   *  the wake gate (canPromptSession) refuses a compacting or busy
   *  coordinator. The gate is instance-local, so for the common
   *  cross-instance case (worktree subordinate -> main-checkout
   *  coordinator) it is effectively always-open and a mid-turn coordinator
   *  can be interrupted - the death path's own accepted residual.
   *
   *  Degrade, split the death path's way ("a closed gate is not a
   *  throw"): a gate-false keeps the durable row SILENT - the coordinator
   *  is alive and busy, and the pickup delivers on its next prompt; a
   *  THROWN push keeps the row AND banners the user. The user does not
   *  hear about successful or merely-deferred leaves - a toast per
   *  subordinate unregister would train Jeff to ignore banners (desk
   *  ruling, 2026-12-28), which is why this diverges from the death
   *  path's banner-always.
   *
   *  The row is written BEFORE the push (synchronous db write, stamped
   *  with the coordinator id and the leave's reason), so a failed or lost
   *  push always leaves the pickup row behind. `reason` is "explicit"
   *  (the chat_unregister tool) or "exit" (the wrap-up) - the callers
   *  filter; a "deleted" leave never reaches here (death bookkeeping owns
   *  that surface). Delivery is at-least-once: a push that succeeds
   *  followed by a row-delete throw yields a second, identical notice on
   *  the coordinator's next prompt - the close-out action is idempotent. */
  const notifyCoordinatorOfChatLeave = async (
    sessionID: string,
    name: string | null,
    reason: "explicit" | "exit",
  ): Promise<void> => {
    // Best-effort metadata read: a session with no spawn stamp (or a host
    // without the surface) has no coordinator - nothing to do.
    let coordinatorSessionID: string | null = null;
    try {
      const info = await caps.sessionGet(sessionID);
      const thatch = info?.metadata?.thatch as { coordinatorSessionID?: unknown } | undefined;
      if (
        typeof thatch?.coordinatorSessionID === "string" &&
        thatch.coordinatorSessionID.length > 0 &&
        thatch.coordinatorSessionID !== sessionID
      ) {
        coordinatorSessionID = thatch.coordinatorSessionID;
      }
    } catch (err) {
      debug("chat-leave-wake", `coordinator metadata read failed for ${sessionID}: ${err}`);
    }
    if (!coordinatorSessionID) return;
    // Delayed journal writer (post-await): the reload ownership rule
    // applies - a disposed runtime's rows belong to the reloaded instance
    // (docs/dev/gotchas.md). The synchronous put comes before the push, so
    // everything after this point can only lose the push, never the row.
    if (disposed) return;
    db.runtimeStatePut(
      "chat_leave_wake",
      sessionID,
      { name, at: nowIso(), reason, coordinatorSessionID },
      directory,
    );
    try {
      // A closed gate is not a throw: the row stays for the
      // coordinator-scoped pickup, silently.
      if (!(await canPromptSession(coordinatorSessionID))) return;
      await caps.promptSession(
        coordinatorSessionID,
        { parts: [{ type: "text", text: chatLeaveWakeNotice(name, sessionID), synthetic: true }] },
      );
      if (disposed) return;
      db.runtimeStateDelete("chat_leave_wake", sessionID);
    } catch (err) {
      console.error(`[thatch] close-out wake to coordinator ${coordinatorSessionID} failed: ${err}`);
      try {
        await caps.showToast({
          message: `${name ? `subordinate ${name}` : `session ${sessionID}`} left the chat directory but its coordinator could not be woken - close out its tab and worktree`,
          variant: "warning",
          duration: 6000,
        });
      } catch {
        // TUI may not be connected. Best-effort.
      }
    }
  };

  const watchers = new WatcherRegistry({
    // Scope the per-process live handoff to THIS location: a worktree
    // subordinate's instance boots in the same serve process and must not
    // stop this coordinator's poller (one registry polls per directory).
    directory,
    // Journal watcher definitions so a v2 plugin reload (same process) can
    // re-arm them; the registry journals after every membership change.
    // Disposed check FIRST: a poll cycle suspended at an await can outlive
    // watchers.dispose() and reach this callback after db.close(); with the
    // lazy reopen it would otherwise hand a stale writer a fresh connection
    // and resurrect an expired watcher after the reload. Same ownership rule
    // as the extraction callback and journalChild.
    journal: (sessionID, sessionWatchers) => {
      if (disposed) return;
      if (sessionWatchers.length === 0) db.runtimeStateDelete("watchers", sessionID);
      else db.runtimeStatePut("watchers", sessionID, sessionWatchers, directory);
    },
    deliver: async (sessionID, events) => {
      // Events carry their watch's target label from the registry, so the
      // notification header is correct for every source (PRs, branches,
      // commands, CI events whose URLs would not parse).
      await caps.promptSession(
        sessionID,
        {
          parts: [
            { type: "text", text: watcherNotificationNudge(events[0]?.target ?? "watched target", events, watchers.pollSeconds), synthetic: true },
          ],
        },
      );
      // Toast: the notification part is TUI-hidden, so without this the
      // user watching the session sees the model wake up with no visible
      // cause. Announce what fired. Failed checks/workflows surface as a
      // warning variant; routine events as info. Best-effort - the TUI may
      // not be connected (headless mode).
      const failed = events.some((e) => e.summary.includes("failure"));
      const more = events.length > 1 ? ` +${events.length - 1} more` : "";
      try {
        await caps.showToast({
          message: `⏰ ${events[0]?.target ?? "watched target"}: ${events[0]?.summary ?? ""}${more}`,
          variant: failed ? "warning" : "info",
          duration: 5000,
        });
      } catch {
        // TUI may not be connected. Best-effort.
      }
    },
    canDeliver: canPromptSession,
    ghRunner: ghApiRun,
    commandRunner: watchedCommandRunner,
    journalPending: (sessionID, pending) => {
      // Disposed check FIRST - same ownership rule as the journal hook: a
      // poll cycle suspended at an await can outlive watchers.dispose()
      // and reach this callback after the reload, and the lazy reopen
      // would hand the stale writer a fresh connection to delete or
      // overwrite the RELOADED instance's pending row.
      if (disposed) return;
      if (pending === undefined) db.runtimeStateDelete("watcher_pending", sessionID);
      else db.runtimeStatePut("watcher_pending", sessionID, pending, directory);
    },
    isHostedSession: (sessionID) =>
      hostedSessionIds({
        statusKeys: sessionStatus.keys(),
        resumedSessions,
        rehostedSessions: [...rehostedSessions, ...unexpiredGraceRehosts(rehostGrace, Date.now())],
        movedInSessions: movedInSessions,
        exclude: childToParent.keys(),
      }).includes(sessionID),
    onSessionDeath: (deadSessionID, death) => {
      // The dead tab's chat-hosting state dies with it - the session.deleted
      // cleanup minus the chat unregister (the session is not deleted, only
      // its tab: unregistering would tombstone a legitimate resume, and the
      // roster row ages out through the reaper).
      sessionStatus.delete(deadSessionID);
      rehostGrace.delete(deadSessionID);
      const hostedRow = db.runtimeStateAll().find((r) => r.kind === "hosted" && r.sessionID === directory);
      if (hostedRow && Array.isArray(hostedRow.value)) {
        db.runtimeStatePut("hosted", directory, (hostedRow.value as string[]).filter((sid) => sid !== deadSessionID), directory);
      }
      // Durable death record + care-based delivery run as an ASYNC
      // continuation (the coordinator link is read from the dead session's
      // spawn metadata over the host). The project is captured HERE (while
      // the chat row still places it): the wrap-up exit unregisters the
      // row right after recording, so the project cannot be re-derived at
      // delivery time. A watchless death writes no row at all:
      // runtimeStatePut upserts, so an empty-targets write would erase an
      // earlier placed row for the same session (a reopened session that
      // greenlights /thatch/exit a second time).
      const deadRow = db.findChatSession(deadSessionID);
      const deadProject = deadRow?.project ?? null;
      void deliverWatcherDeathNotices(deadSessionID, death, deadProject);
    },
  });
  // gh presence decides whether watch_create and watch_branch_create work;
  // checked lazily by the tools, but log once at startup so misconfiguration
  // is visible in debug logs. watch_command_create needs only bash, not gh.
  void ghAvailable().then((ok) => {
    if (!ok) console.error("[thatch] gh CLI not found - GitHub watch tools will report unavailable");
  });
  watchers.start();

  // The session this harness was launched to resume, resolved at startup:
  // `-s <id>` names it on the command line, `-c` means "most recent in this
  // directory" and resolves through the SDK. Either way the poller hosts it
  // from the first beat, so the heartbeat and delivery are live before the
  // user's first prompt.
  // Startup-resumed chat sessions. A Set (not a scalar): one plugin
  // instance can serve several sessions - shared-server tabs in the same
  // directory each resolve their own -c/-s target.
  const resumedSessions = new Set<string>();

  // Chat names assigned by the startup resume paths (-s and -c) wait here
  // until the session's first message or idle event, which toast them. At
  // plugin-init time the TUI is not yet connected, so an immediate toast
  // would be dropped silently.
  const chatStartupNames = new Map<string, string>();

  const chatPoller = new ChatPoller({
    store: db,
    // The poller's open-tab signal for user-voiced broadcast batches: the
    // same tab-state reader the roster and the broadcast fan-out use, so
    // the wake gate and every render surface agree on who is open.
    openTabs: chatOpenTabsProvider(() => db.chatTabClosures()),
    hostedSessions: () => {
      const now = Date.now();
      const hosted = hostedSessionIds({
        statusKeys: sessionStatus.keys(),
        resumedSessions: resumedSessions,
        rehostedSessions: [...rehostedSessions, ...unexpiredGraceRehosts(rehostGrace, now)],
        movedInSessions: movedInSessions,
        exclude: childToParent.keys(),
      });
      // The journal NEVER SHRINKS within a process lifetime: a plugin
      // reload rebuilds the hosted set empty (sessionStatus is in-memory),
      // so a session that was idle across a reload would otherwise be
      // dropped from the set and never re-hosted - falsely stale while its
      // tab is open. The union means the next reload re-graces everything
      // this process ever hosted (bounded by the 24h grace decay);
      // shrinking happens only through session.deleted, which rewrites the
      // row.
      const prevRow = db
        .runtimeStateAll()
        .find((r) => r.kind === "hosted" && r.sessionID === directory);
      const prevIds = prevRow && Array.isArray(prevRow.value) ? (prevRow.value as string[]) : [];
      const merged = [...new Set([...prevIds, ...hosted])];
      db.runtimeStatePut("hosted", directory, merged, directory);
      return hosted;
    },
    deliver: async (sessionID, senders, count, batch) => {
      await caps.promptSession(
        sessionID,
        {
          parts: [{ type: "text", text: chatNotificationNudge(senders, count, batch), synthetic: true }],
        },
      );
      try {
        await caps.showToast({
          message: `💬 chat: ${count} unread from ${senders.join(", ")}`,
          variant: "info",
          duration: 5000,
        });
      } catch {
        // TUI may not be connected. Best-effort.
      }
    },
    canDeliver: canPromptSession,
    // Wake-swallow detector (issue #25): a wake whose recipient never turns
    // surfaces loudly, then condemns the recipient - releaseSessionHosting
    // drops it from this instance's hosted sets so a moved session's old
    // instance stops prompting into a pipeline that no longer consumes.
    sessionActivity: async (sessionID) => {
      try {
        const info = await caps.sessionGet(sessionID);
        const raw = info?.time?.updated;
        if (typeof raw === "number") return raw;
        if (typeof raw === "string") {
          const ms = Date.parse(raw);
          return Number.isNaN(ms) ? null : ms;
        }
        return null;
      } catch {
        return null;
      }
    },
    onSwallow: async (sessionID, { wakeAt }) => {
      console.error(
        `[thatch] chat wake swallowed: session ${sessionID} was woken at ${new Date(wakeAt).toISOString()} but no turn followed - ` +
          `it may have moved to another directory or stopped consuming prompts`,
      );
      try {
        await caps.showToast({
          message: `💬 chat: session ${sessionID} swallowed its wake prompt - it may be unreachable after a location switch`,
          variant: "warning",
          duration: 6000,
        });
      } catch {
        // TUI may not be connected. Best-effort.
      }
    },
    onSwallowDead: (sessionID) => releaseSessionHosting(sessionID, "swallow detector"),
    // Periodic directory re-verification (issue #25 fast path): each cycle
    // re-reads the hosted sessions' directories from opencode.db and
    // releases the ones that moved away, even when no session.moved event
    // was observed. The closure references verifyHostedDirectories, defined
    // below with the rest of the location-switch bookkeeping - same TDZ
    // shape as onSwallowDead above.
    reverifyDirectories: () => verifyHostedDirectories("poll cycle"),
  });
  // With chat disabled the tools refuse, so the poller would only heartbeat
  // sessions and burn wake budget against a feature the user turned off.
  if (chatOn) chatPoller.start();

  // Startup registration: `opencode -s <id>` continues a session whose
  // directory row may predate this process (its harness died, or the
  // machine restarted); `opencode -c` continues the most recent session in
  // this directory. The framework passes no session id to plugins and
  // resuming fires no events, so the command line is the source (see
  // startupSessionId). Registering here RECLAIMS the row - the name is
  // owned by the session id and never changes - and refreshes its
  // heartbeat: synchronously for -s (local SQLite, it cannot fail on a
  // server that is still starting); for -c after an SDK list call resolves
  // the target. The async tail (title fetch, asleep-mail delivery) is
  // best-effort - the poller retries whatever it misses, and the first
  // idle converges the topic.
  const reclaimTail = (sessionID: string) => {
    void (async () => {
      try {
        const data = await caps.sessionGet(sessionID);
        const title = data?.title ?? "";
        const topic = title && !isDefaultSessionTitle(title) ? title : null;
        if (topic) db.refreshChatTopic(sessionID, topic);
      } catch {
        // Server may still be starting; the topic converges on the
        // session's first idle either way.
      }
      try {
        // Asleep-mail: deliver what queued while this session was away,
        // through the normal path (gate, nudge, toast, stamps).
        await chatPoller.deliverPending();
      } catch {
        // The poller cycle retries delivery; nothing to do here.
      }
    })();
  };
  const osArgs = osProcessArgs();
  const startupSession = startupSessionId(osArgs);
  const continueLast = !startupSession && (continuesLastSessionFromArgv(process.argv) || continuesLastSessionFromArgv(osArgs));
  // The session whose journalled runtime state a restart inherits: -s names
  // it on the command line; -c means "most recent top-level session in this
  // directory", resolved straight from the session database because the
  // rehydration loop below is synchronous and the v2 plugin context has no
  // session.list for the SDK route. Resolving it HERE is the point -
  // after the loop, the inherited rows are already pruned.
  const continueTarget = continueLast && startupSession === undefined
    ? mostRecentTopLevelSessionId(directory ?? worktree)
    : null;
  const inheritSession = startupSession ?? continueTarget ?? undefined;
  const autoRegisterOn = chatAutoRegister(loadConfig(dbPath).config);
  const tombstoned = startupSession ? db.hasChatLeaveTombstone(startupSession) : false;
  debug("chat:startup", `init: argv=${JSON.stringify(process.argv.slice(0, 8))} osArgs=${JSON.stringify(osArgs.slice(0, 8))} parsed=${startupSession} continue=${continueLast} chatOn=${chatOn} autoRegister=${autoRegisterOn} tombstone=${startupSession ? tombstoned : "n/a"}`);
  if (chatOn && autoRegisterOn && startupSession && !tombstoned) {
    resumedSessions.add(startupSession);
    const res = db.registerChatSession(startupSession, repo, null, "opencode", null, detectWorktreeKind(worktree));
    debug("chat:startup", `registration for ${startupSession}: ok=${res.ok} name=${res.ok ? res.name : res.error}`);
    if (res.ok) {
      chatStartupNames.set(startupSession, res.name);
      reclaimTail(startupSession);
    }
  } else if (chatOn && autoRegisterOn && startupSession && tombstoned) {
    // Restore-rejoin: a resumed session whose tombstone came from an exit
    // (or a deleted-and-resumed subordinate) rejoins instead of staying
    // chat-deaf. Deliberate leaves ("explicit") keep suppressing - only an
    // explicit chat_register undoes those.
    if (db.clearRejoinableTombstone(startupSession)) {
      resumedSessions.add(startupSession);
      const res = db.registerChatSession(startupSession, repo, null, "opencode", null, detectWorktreeKind(worktree));
      debug("chat:startup", `restore-rejoin for ${startupSession}: ok=${res.ok} name=${res.ok ? res.name : res.error}`);
      if (res.ok) {
        chatStartupNames.set(startupSession, res.name);
        reclaimTail(startupSession);
      }
    }
  } else if (chatOn && autoRegisterOn && continueLast) {
    void (async () => {
      try {
        const data = await caps.sessionList();
        const target = continuesLastSessionId(data ?? []);
        debug("chat:startup", `-c resolved: ${target ?? "none"}`);
        if (!target) return;
        if (db.hasChatLeaveTombstone(target) && !db.clearRejoinableTombstone(target)) return;
        resumedSessions.add(target);
        const res = db.registerChatSession(target, repo, null, "opencode", null, detectWorktreeKind(worktree));
        debug("chat:startup", `registration for ${target}: ok=${res.ok} name=${res.ok ? res.name : res.error}`);
        if (res.ok) {
          chatStartupNames.set(target, res.name);
          reclaimTail(target);
        }
      } catch (err) {
        console.error(`[thatch] chat -c startup registration failed: ${err}`);
      }
    })();
  }


  // Sessions currently being compacted. chat.message nudges are skipped while
  // a session is in this set - the agent can't call tools during summary
  // generation, so a recall or extraction nudge would cause a blocked-tool
  // error. Cleared by experimental.compaction.autocontinue (success), the
  // session.compacted event (redundant belt-and-suspenders), or chat.message
  // itself when a non-compaction message arrives (compaction failure fallback
  // - autocontinue never fired, so the next real user message clears the
  // stale flag). If all three somehow miss, the flag leaks (graceful
  // degradation: nudges stay off for that session, but no crash).
  const compacting = new Set<string>();

  // Parent-child session mapping for cross-session buffer drain. opencode
  // creates real child sessions with their own IDs for sub-agents; without
  // this map, a memory_remember call in a child (e.g. a background
  // fact-extractor task) drains the child's empty buffer but leaves the
  // parent's buffer untouched, causing the nudge to replay indefinitely.
  // Populated from session.created events that carry a parentID.
  const childToParent = new Map<string, string>();

  // Per-child kind ("extraction" | "task"), recorded at session.created from
  // the live extractionChildren set and at restore from the journal record.
  // The parent-state mutations a child's lifecycle triggers (snapshot drain
  // on memory write, whole-set requeue on error/deletion) are only correct
  // for extraction children - a task sub-agent saving its own findings never
  // processed the parent's buffer, and treating its lifecycle as extraction
  // evidence silently dropped in-flight or pending entries (the v2
  // all-children-linked loss vector, September 2026).
  const childKinds = new Map<string, "extraction" | "task">();

  // Snapshot of the parent's buffer at the moment each child was dispatched.
  // When the child writes a memory, consumeSnapshot drains only these entries
  // (by reference identity), preserving interleaved-turn entries that arrived
  // while the sub-agent was running. Without this, the child's memory_remember
  // would drain the parent's ENTIRE buffer - silently dropping facts from
  // any tool calls the parent made concurrently with the sub-agent.
  const parentSnapshots = new Map<string, ToolInteraction[]>();

  // Parent sessions with an active direct-extraction child. When the parent
  // goes idle with pending tool interactions, the plugin creates a child
  // session and prompts it directly through the host's prompt capability.
  // This set prevents re-triggering if the parent goes idle again before
  // the child finishes. Cleared when the child goes idle, errors, or is
  // deleted. If direct extraction fails, the set is cleared so the next
  // idle retries - there is no model-facing nudge fallback.
  const extracting = new Set<string>();

  // Child session IDs created by triggerExtraction (direct extraction only).
  // The child idle handler uses this to distinguish plugin-created extraction
  // children from task-dispatched sub-agents (code review specialists, any
  // model-dispatched task). Only extraction children get the full cleanup:
  // buffer drain, session deletion, toast. Non-extraction children get
  // claim-scoped completion (a no-op for a child that never fetched a
  // payload) so their sessions are not deleted out from under the task tool
  // that dispatched them.
  const extractionChildren = new Set<string>();

  // Per-child-session extraction metrics for the toast notification. When the
  // child session goes idle, these counts are formatted into a toast that
  // shows the user thatch is working without polluting the conversation.
  // Keyed by child session ID. Cleaned up on child idle, error, or deletion.
  const childMetrics = new Map<string, { new: number; updated: number; deleted: number; held: number }>();

  // Journal the child bookkeeping (parent link, buffer snapshot, metrics) so
  // a v2 plugin reload can rehydrate an in-flight extraction instead of
  // orphaning it. A child with no parent entry journals a delete. The kind
  // marker distinguishes extraction children from task-dispatched sub-agents
  // (the live source of truth is the extractionChildren set): restoring a
  // task sub-agent as an extraction child let its idle take the extraction
  // branch - consumeSnapshot silently dropped the parent's buffered entries
  // without extraction, and the task tool's session got a delete call.
  const journalChild = (childId: string) => {
    if (disposed) return;
    const parentID = childToParent.get(childId);
    if (!parentID) {
      db.runtimeStateDelete("child", childId);
      return;
    }
    db.runtimeStatePut("child", childId, {
      kind: extractionChildren.has(childId) ? "extraction" : "task",
      parentID,
      snapshot: parentSnapshots.get(childId) ?? [],
      metrics: childMetrics.get(childId) ?? { new: 0, updated: 0, deleted: 0, held: 0 },
    }, directory);
  };

  // Wrap-up slash commands (/thatch/compact, /thatch/exit) awaiting their
  // greenlight. command.execute.before marks the session when one of these
  // commands runs. The model greenlights by calling the kind's zero-arg
  // tool (thatch_compact / thatch_exit), which flips greenlit on this arm;
  // idles before that call leave the arm alone (a mid-wrap-up wait - e.g. a
  // background extractor running - must not strand the close or the
  // compaction). The next idle after greenlit runs the host action. Cleared
  // on resolution, on session deletion, or by a re-arm (a fresh command
  // write resets greenlit).
  const pendingWrapUp = new Map<string, { kind: "compact" | "exit"; greenlit?: boolean }>();

  // The wrap-up arm's durable fallback (the 2026-11-13 location-switch bug,
  // emma-bedding-00033): opencode re-homes a session whose worktree was
  // merged and deleted under it, mid-checklist, and every later tool call
  // and idle then resolves through the NEW location's plugin instance. The
  // arming instance's map - and the journal row's directory stamp - still
  // name the OLD location, so a map-only lookup answers "no exit in
  // progress" even though the arm is durably journaled. The journal row is
  // pid-scoped, not directory-scoped: on a map miss, a row written by THIS
  // process is the arm wherever the session now lives. Foreign-pid rows are
  // invisible here on purpose - an arm inherited across a process restart
  // is the restart skip the rehydration partition already enforces (a
  // restored greenlit exit would close a session the new process has no
  // context for). Disposed instances skip the fallback: a straggler tool
  // call must not adopt rows the reloaded instance now owns.
  const journaledWrapUpArm = (sessionID: string): { kind: "compact" | "exit"; greenlit?: boolean } | undefined => {
    if (disposed) return undefined;
    const row = db.runtimeStateGet("wrapup", sessionID);
    if (!row || row.pid !== process.pid) return undefined;
    const value = row.value as { kind?: unknown; greenlit?: unknown } | null;
    if (value?.kind !== "compact" && value?.kind !== "exit") return undefined;
    return { kind: value.kind, ...(value.greenlit === true ? { greenlit: true } : {}) };
  };

  /** Whether a watcher_death row still has a care party worth keeping it
   *  for: stamped with the dead subordinate's coordinator AND not yet past
   *  the runtime-state TTL (the env-tunable 7-day default - the same knob
   *  the journal sweep ages out by). The row value's `at` stamp decides;
   *  an unparseable stamp keeps the row (deletion is the destructive
   *  move). The coordinator-scoped pickup deletes the row on delivery. */
  const deathRowWorthKeeping = (value: unknown): boolean => {
    const death = (value ?? {}) as { coordinatorSessionID?: unknown; at?: unknown };
    if (typeof death.coordinatorSessionID !== "string" || death.coordinatorSessionID.length === 0) return false;
    const at = Date.parse(typeof death.at === "string" ? death.at : "");
    if (!Number.isFinite(at)) return true;
    const ttlMs = Number(process.env.THATCH_RUNTIME_STATE_TTL_MS) || RUNTIME_STATE_TTL_MS;
    return Date.now() - at <= ttlMs;
  };

  /** Whether a chat_leave_wake row still has a care party worth keeping it
   *  for: stamped with the leaving subordinate's coordinator AND not yet
   *  past the runtime-state TTL - the same knob and shape as the death
   *  rows. The wake helper only ever writes stamped rows (no stamp means
   *  no row at all), so an unstamped row here is hand-crafted or legacy
   *  and deletion is safe. The coordinator-scoped pickup deletes the row
   *  on delivery. */
  const leaveRowWorthKeeping = (value: unknown): boolean => {
    const leave = (value ?? {}) as { coordinatorSessionID?: unknown; at?: unknown };
    if (typeof leave.coordinatorSessionID !== "string" || leave.coordinatorSessionID.length === 0) return false;
    const at = Date.parse(typeof leave.at === "string" ? leave.at : "");
    if (!Number.isFinite(at)) return true;
    const ttlMs = Number(process.env.THATCH_RUNTIME_STATE_TTL_MS) || RUNTIME_STATE_TTL_MS;
    return Date.now() - at <= ttlMs;
  };

  // Rehydrate persisted runtime state (docs/dev/features/opencode-plugin.md,
  // the runtime_state row).
  // Rows are instance-scoped (kind+session, tagged with the writer's pid and
  // location directory):
  // - same pid, same directory: a v2 plugin reload rebuilt THIS instance's
  //   graph - rehydrate everything.
  // - same pid, other directory: a live sibling instance's rows (one serve
  //   hosts one instance per location) - leave them alone; hydrating them
  //   would double-poll watchers and re-deliver another instance's state.
  // - foreign pid: a process restart, whose sessions died with their
  //   harness. Only a startup-resumed session (-s/-c) in this directory
  //   inherits recovery-safe state; everything else is pruned.
  const rehydratedSessions = new Set<string>();
  // Extraction children restored by a same-pid reload (childId -> parentId).
  // Their idle event may have fired during the reload window and been lost;
  // reconciled after setup (see reconcileRestoredChildren).
  const restoredChildren = new Map<string, string>();
  // Sessions this instance hosted, restored from the journal on a reload
  // (same pid + same directory). Written through by the poller's hosted-set
  // read, so the next reload picks up the latest set.
  const rehostedSessions = new Set<string>();
  // Foreign-pid hosted rows (restart): the dead daemon's hosted set,
  // re-hosted under a grace window instead of dropped - open TUI tabs
  // reconnect but emit no events until the user types. id -> grace
  // deadline (epoch ms).
  const rehostGrace = new Map<string, number>();
  const rehydrated: Record<string, number> = {};
  for (const row of db.runtimeStateAll()) {
    // Per-row contribution to the reload banner's counts: 1 row for most
    // kinds; the watchers kind counts DEFINITIONS actually re-armed (see
    // the hydrate call below).
    let rowDelta = 1;
    const samePid = row.pid === process.pid;
    const ownDirectory = row.directory === directory;
    const isStartup = inheritSession !== undefined && row.sessionID === inheritSession;
    if (samePid && !ownDirectory) continue; // live sibling - untouched
    if (!samePid && !ownDirectory) {
      // Another location's instance owns these rows - its own restart
      // cleans them. Exception: a directory that no longer exists (a merged
      // and deleted worktree) will never boot an instance again, so its
      // journaled extraction children are stranded forever - the opencode
      // session row is global and outlives this journal. Finalize the child
      // through the host and drop the journal row; the strand sweep (below)
      // is the backstop for corpses this journal never knew about.
      if (row.kind === "child" && !existsSync(row.directory)) {
        const rec = row.value as { kind?: "extraction" | "task" };
        if (rec?.kind === "extraction") {
          void caps.sessionDelete(row.sessionID).catch((err) =>
            debug("strand-sweep", `dead-directory finalize failed for ${row.sessionID}: ${err}`),
          );
          db.runtimeStateDelete(row.kind, row.sessionID);
        }
      }
      continue;
    }
    if (!samePid && !isStartup) {
      // Watcher definitions survive a restart as DORMANT rows instead of
      // being pruned: the defining session's harness died with the old
      // process, but the session itself is resumable (session picker, v2
      // tab reopen), and resuming it re-arms the watches through
      // scanDormantWatchers. Rows whose every definition outlived the
      // watcher TTL plus the dormant grace period age out here instead -
      // corpses of sessions that will probably never return.
      if (row.kind === "watchers" && !dormantWatchersStale((row.value as Watcher[] | null) ?? [])) {
        continue;
      }
      // A foreign-pid HOSTED row re-hosts under a grace window instead of
      // being pruned: open TUI tabs reconnect to the new daemon but emit
      // no events until the user types, so dropping the set made them
      // falsely stale ("presumed gone") while alive-idle, and mail to
      // them stopped waking the tab. Sessions that emit activity graduate
      // to permanent hosting via the event stream; still-silent ones
      // (closed tabs) age out at the grace and go stale. The row itself
      // stays: the poller's next hosted-set journal rewrites it, and a
      // further restart re-graces whatever it then holds.
      if (row.kind === "hosted") {
        for (const id of (row.value ?? []) as string[]) {
          rehostGrace.set(id, Date.now() + CHAT_REHOST_GRACE_MS);
        }
        continue;
      }
      if (
        row.kind === "watcher_pending" ||
        (row.kind === "watcher_death" && deathRowWorthKeeping(row.value)) ||
        (row.kind === "chat_leave_wake" && leaveRowWorthKeeping(row.value))
      ) {
        // Durable pending events and CARE-placed death/wake records
        // survive restarts: the pending queue rides a resumed session's
        // rearm, and a stamped death or leave-wake record waits for its
        // coordinator's next prompt (ID-matched, any directory).
        // Unstamped or expired rows fall through to the generic delete:
        // no coordinator can ever pick them up.
        continue;
      }
      // Restart-window leak fix (same as the child-row branch below): the
      // child's opencode session row is global and outlives this journal,
      // so an extraction child whose idle event died with the old process
      // must be finalized through the host before the row goes. Task
      // children and kindless pre-marker rows are left to the strand
      // sweep's title-based pass.
      if (row.kind === "child") {
        const rec = row.value as { kind?: "extraction" | "task" };
        if (rec?.kind === "extraction") {
          void caps.sessionDelete(row.sessionID).catch((err) =>
            debug("strand-sweep", `restart finalize failed for ${row.sessionID}: ${err}`),
          );
        }
      }
      db.runtimeStateDelete(row.kind, row.sessionID);
      continue;
    }
    if (row.kind === "buffer") {
      extraction.hydrate(row.value as ToolInteraction[], []);
    } else if (row.kind === "accepted") {
      // On a RESTART the extractor child died with the old process - there
      // is nobody left to complete the accepted queue, and the first
      // unrelated completion signal would silently drop it. Requeue as
      // pending instead: the resumed session's next nudge honestly
      // re-extracts it. On a reload the child may still be running and
      // stays accepted.
      if (!samePid) extraction.hydrate(row.value as ToolInteraction[], []);
      else extraction.hydrate([], row.value as ToolInteraction[]);
    } else if (row.kind === "watchers") {
      // The count that reaches the reload banner: hydrate returns the
      // definitions actually re-armed (expired ones get expiry notices and
      // never join the registry), so "watchers=N" counts definitions, not
      // journal rows - the old row-count banner read as "N watchers
      // restored" while meaning "N sessions' rows seen" (the 2026-12-15
      // report: a session read watchers=2 as its two expired watches back).
      const restoredDefs = watchers.hydrate((row.value ?? []) as Watcher[]);
      rowDelta = restoredDefs;
    } else if (row.kind === "hosted") {
      // Same-pid reload: re-host permanently (the plugin re-ran in place;
      // the sessions may still be running). Foreign-pid rows were graced
      // in the restart branch above.
      for (const id of (row.value ?? []) as string[]) rehostedSessions.add(id);
    } else if (row.kind === "child") {
      const rec = row.value as { kind?: "extraction" | "task"; parentID?: string; snapshot?: ToolInteraction[]; metrics?: { new: number; updated: number; deleted: number; held?: number } };
      if (samePid && rec?.parentID) {
        // Reload: the child may still be running - restore its live
        // bookkeeping so its idle event finds the maps populated. The
        // default covers rows written before the marker existed; it errs
        // toward extraction (defaulting to task would strand a legacy
        // in-flight extraction child with extracting never restored,
        // suppressing both extraction paths for the session's life), at
        // the cost of resurrecting the restore-time misclassification for
        // the rarer pre-upgrade in-flight task child - a one-window trade,
        // self-healing as rows are rewritten with kinds.
        const kind = rec.kind ?? "extraction";
        childKinds.set(row.sessionID, kind);
        childToParent.set(row.sessionID, rec.parentID);
        parentSnapshots.set(row.sessionID, rec.snapshot ?? []);
        if (rec.metrics) {
          // Pre-upgrade journaled rows carry no held field; default it so
          // the toast branch below never reads undefined.
          childMetrics.set(row.sessionID, { ...rec.metrics, held: rec.metrics.held ?? 0 });
        }
        if (kind === "extraction") {
          extractionChildren.add(row.sessionID);
          extracting.add(rec.parentID);
          restoredChildren.set(row.sessionID, rec.parentID);
        }
      } else {
        // Restart: the child ran in the dead process and no execution event
        // will ever arrive for it. Recover the snapshot as plain pending
        // entries (extraction stays available) and drop the record - never
        // restore `extracting`, which would suppress both extraction paths
        // for the resumed session forever. The guard tests the child's
        // PARENT against the inherited session, not the row's own session
        // id: child rows are keyed by child id, so an isStartup-style check
        // could never hold and the snapshot recovery was unreachable.
        if (inheritSession !== undefined && rec?.parentID === inheritSession && Array.isArray(rec.snapshot)) {
          for (const interaction of rec.snapshot) extraction.push(interaction);
        }
        // Restart-window leak fix: the child's opencode session row is
        // global and outlives this journal, so an extraction child whose
        // idle event died with the old process would linger in the
        // server's storage and the parent's subagent surface. Finalize
        // through the host, best-effort. Kindless pre-marker rows are
        // left to the strand sweep's title-based pass, which never
        // touches host-created task children.
        if (rec?.kind === "extraction") {
          void caps.sessionDelete(row.sessionID).catch((err) =>
            debug("strand-sweep", `restart finalize failed for ${row.sessionID}: ${err}`),
          );
        }
        db.runtimeStateDelete(row.kind, row.sessionID);
        continue;
      }
    } else if (row.kind === "wrapup") {
      if (!samePid) {
        // An armed wrap-up inherited across a restart is too dangerous to
        // inherit: a greenlit compact arm could auto-fire compaction on the
        // resumed session's next idle, and a greenlit exit arm would close
        // the session - either on a tool call the restarted process has no
        // context for.
        db.runtimeStateDelete(row.kind, row.sessionID);
        continue;
      }
      pendingWrapUp.set(row.sessionID, row.value as { kind: "compact" | "exit"; greenlit?: boolean });
    } else if (row.kind === "watcher_pending") {
      // Journaled pending watcher events (the reload-loss fix). On a
      // same-process reload the plugin re-ran in place and its sessions are
      // still live, so hand the events straight back to the rehydrated
      // registry - before this branch they fell into "unknown kind" and
      // notifications queued while a session was busy were stranded until a
      // full process restart. The startup-resume case rides along: the
      // registry rehydrated this session's watcher definitions above, and
      // its queued events belong with them. hydratePending re-journals the
      // queue, so the events stay durable until delivery even across
      // repeated reloads. (Foreign-pid non-startup rows took the dormant
      // path above; scanDormantWatchers hydrates those at the resumed
      // session's first message.)
      db.runtimeStateDelete("watcher_pending", row.sessionID);
      if (Array.isArray(row.value) && row.value.length > 0) {
        watchers.hydratePending(row.sessionID, row.value as { event: WatcherEvent; queuedAt: number }[]);
      }
    } else if (row.kind === "watcher_death") {
      // Discriminated cleanup: a death row stamped with the dead
      // subordinate's coordinator stays for the coordinator-scoped pickup
      // (a busy coordinator must not lose the notice to a routine reload);
      // an unstamped row has no care party left (pickup matches the
      // coordinator id only) and is deleted.
      if (deathRowWorthKeeping(row.value)) continue;
      db.runtimeStateDelete(row.kind, row.sessionID);
      continue;
    } else if (row.kind === "chat_leave_wake") {
      // Same discriminated cleanup for the close-out wake rows. The early
      // continue BEFORE the rehydrated bookkeeping below is load-bearing:
      // the leaving session's ID must never join rehydratedSessions, or it
      // would get a spurious "plugin reloaded" ping - the session just
      // exited, and this row is about it, not for it.
      if (leaveRowWorthKeeping(row.value)) continue;
      db.runtimeStateDelete(row.kind, row.sessionID);
      continue;
    } else {
      continue; // unknown kind - leave it for a future version
    }
    rehydrated[row.kind] = (rehydrated[row.kind] ?? 0) + rowDelta;
    rehydratedSessions.add(row.sessionID);
  }
  if (Object.keys(rehydrated).length > 0) {
    const counts = Object.entries(rehydrated)
      .map(([kind, n]) => `${kind}=${n}`)
      .join(" ");
    debug("runtime:rehydrate", `restored ${counts}`);
    // Ping the restored sessions directly: the reload/restart happened
    // outside their event stream, so without this the sessions would not
    // know the plugin is back. The noReply delivery starts no model turn:
    // a resume:false synthetic (materializes at the next turn's inbox
    // delivery - no wake; live-probed 2026-11-05). The parenthetical lists
    // the kinds ACTUALLY restored with counts - the 2026-11-13
    // watcher-vanishing triage was misled by a static "(...watchers...)"
    // that printed even when zero watchers rehydrated.
    if (chatOn) {
      for (const sessionID of rehydratedSessions) {
        void caps
          .promptSession(
            sessionID,
            {
              parts: [
                {
                  type: "text",
                  text: `[thatch] plugin reloaded - persisted state restored (${counts}). No action needed.`,
                  synthetic: true,
                },
              ],
              noReply: true,
            },
          )
          .catch(() => {
            // The session may be gone (restart prune edge) - the poller's
            // normal gates handle delivery; nothing to do here.
          });
      }
    }
  }

  // Location-switch bookkeeping (issue #25). A v2 session's project location
  // can change mid-life (the user's session_move, the strand sweep's
  // self-heal, the location-unavailable recovery dialog); the move publishes
  // a session.moved bus event routed to BOTH the old and the new directory's
  // instances. Each instance acts on its own membership:
  //   - the OLD instance releases hosting (status map, rehost sets, and the
  //     hosted journal row). Without the release it keeps heartbeating and
  //     "delivering" mail through its own directory guard - which silently
  //     skips when the old directory was deleted, while the delivery loop
  //     stamps the mail delivered. That is the zombie-session black hole:
  //     wake stamps written, no prompt sent, no turn ever runs.
  //   - the NEW instance adopts the session into hosting so mail delivery
  //     resumes from there without waiting for the session's first turn.
  // Both halves are idempotent and no-op for sessions this instance never
  // hosted (child sessions are excluded - they are never hosted).
  const movedInSessions = new Set<string>();
  const releaseSessionHosting = (sessionID: string, reason: string): void => {
    sessionStatus.delete(sessionID);
    rehostGrace.delete(sessionID);
    rehostedSessions.delete(sessionID);
    resumedSessions.delete(sessionID);
    movedInSessions.delete(sessionID);
    // The session's watchers leave with it: this registry must stop polling
    // them (the destination instance adopts the row and polls from there -
    // two live registries would double-poll and double-deliver the same
    // transitions). Journalless: the row is the adopter's to re-stamp.
    watchers.release(sessionID);
    // Prune the hosted journal row (keyed by this instance's directory) so a
    // plugin reload's rehydration cannot resurrect the released session.
    const hostedRow = db.runtimeStateAll().find((r) => r.kind === "hosted" && r.sessionID === directory);
    if (hostedRow && Array.isArray(hostedRow.value)) {
      const ids = hostedRow.value as string[];
      const next = ids.filter((sid) => sid !== sessionID);
      if (next.length !== ids.length) db.runtimeStatePut("hosted", directory, next, directory);
    }
    debug("runtime:move", `released hosting for ${sessionID} (${reason})`);
  };
  const adoptSessionHosting = (sessionID: string): void => {
    if (childToParent.has(sessionID)) return;
    movedInSessions.add(sessionID);
    // Merge into the hosted journal eagerly: adoption is durable before the
    // poller's first tick, so a reload in between re-hosts the newcomer.
    // The poller's next hosted-set write produces the identical row.
    const hostedRow = db.runtimeStateAll().find((r) => r.kind === "hosted" && r.sessionID === directory);
    const ids = hostedRow && Array.isArray(hostedRow.value) ? (hostedRow.value as string[]) : [];
    if (!ids.includes(sessionID)) db.runtimeStatePut("hosted", directory, [...ids, sessionID], directory);
    debug("runtime:move", `adopted moved-in session ${sessionID}`);
  };

  // Directory re-verification (issue #25 fast path). The session.moved
  // handler above only releases hosting when its bus event arrives; a
  // session that moved while the plugin was reloading (or between the move
  // and the reloaded instance's first event drain) misses the event, and the
  // rehydrated hosted set then carries it at the OLD directory - the wake
  // swallow detector's eventual condemnation is the only cleanup, ~3 silent
  // wakes later. opencode.db holds the ground truth: session_v2.directory is
  // the session's current project location. Verifying the hosted set against
  // it releases a moved-away session immediately, at init (rehydration has
  // restored the journal above by this point) and on every poll cycle after
  // (wired into the poller as reverifyDirectories).
  //
  // This is a release-only cleanup: it never ADOPTS a session whose row
  // points here - move-in adoption stays with the session.moved handler,
  // which learns the destination directory from the event. Fail-open: an
  // unreadable host db verifies nothing, logged at most hourly rather than
  // once per cycle - the swallow detector remains the backstop. A MISSING
  // row verifies nothing either: a session the db no longer knows is the
  // session.deleted path's business.
  let lastReverifyLog = 0;
  const verifyHostedDirectories = (reason: string): void => {
    const hosted = hostedSessionIds({
      statusKeys: sessionStatus.keys(),
      resumedSessions: resumedSessions,
      rehostedSessions: [...rehostedSessions, ...unexpiredGraceRehosts(rehostGrace, Date.now())],
      movedInSessions: movedInSessions,
      exclude: childToParent.keys(),
    });
    if (hosted.length === 0) return;
    const currentDirs = sessionDirectories(hosted);
    if (!currentDirs) {
      const now = Date.now();
      if (now - lastReverifyLog > 3_600_000) {
        lastReverifyLog = now;
        console.error(`[thatch] chat directory re-verification skipped: opencode.db unreadable (${reason})`);
      }
      return;
    }
    const instanceDirectory = directory ?? worktree;
    for (const id of hosted) {
      const current = currentDirs[id];
      if (current && current !== instanceDirectory) {
        releaseSessionHosting(id, `${reason}: session directory moved to ${current}`);
      }
    }
  };
  // The init check: a reload that happened across a move drops the stale
  // hosting now, before the poller's first cycle could wake a session this
  // instance can no longer reach.
  verifyHostedDirectories("plugin init");

  // Dormant watcher recovery (watcher-continuity fast-follow). A restart
  // keeps foreign-pid watcher journal rows instead of pruning them (see the
  // rehydration loop): the defining session's harness died, but the session
  // is resumable. A resumed session's first message scans the dormant rows:
  //   - the session's own rows re-arm into the live registry (no
  //     re-registration step, so stated watch policy survives reboots);
  //   - rows of other still-dead sessions in THIS directory banner the
  //     user (the care-based routing: no coordinator link is derivable
  //     from a dormant definition row, and an arbitrary same-project peer
  //     must never be prompted - a watch that will never fire is at least
  //     heard about by the person who owns it). Gated on the owning pid
  //     actually being dead: a v1 sibling process (separate TUI window,
  //     shared project db, different pid, still alive) owns live watchers
  //     that must never be reported dead;
  //   - rows past the TTL plus the dormant grace age out silently.
  const dormantScanned = new Set<string>();
  const pidAlive = (pid: number): boolean => {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      // ESRCH: no such process. Anything else (e.g. EPERM on a foreign-user
      // pid) means the pid exists - fail toward "alive" and stay silent.
      return (err as NodeJS.ErrnoException).code !== "ESRCH";
    }
  };
  /** Surfaces persisted watcher-death rows addressed to THIS session -
   *  the coordinator-scoped pickup. A row is delivered only to the session
   *  whose id matches the dead subordinate's `coordinatorSessionID` spawn
   *  stamp; never to an arbitrary same-project peer. The old directory +
   *  project filters are deliberately dropped as gating conditions: the
   *  subordinate's own per-directory runtime journaled the row under the
   *  WORKTREE's directory (which never matches the coordinator's
   *  main-directory instance), and worktree spawns are the session_tab
   *  tool's preferred flow - the coordinator-ID match alone authorizes
   *  pickup, and the row is deleted on delivery. Runs per prompt - deaths
   *  are rare and the row read is cheap - so the once-per-process
   *  dormantScanned guard deliberately does NOT apply: a death row
   *  persisted after this session's first prompt must still surface. */
  const surfaceWatcherDeaths = (forSessionID: string): string[] => {
    const notices: string[] = [];
    for (const row of db.runtimeStateAll()) {
      if (row.kind !== "watcher_death") continue;
      const death = (row.value ?? {}) as { name?: string | null; targets?: string[]; coordinatorSessionID?: string | null };
      if (!Array.isArray(death.targets) || death.targets.length === 0) {
        // Malformed or fully-consumed row - clean it up.
        db.runtimeStateDelete("watcher_death", row.sessionID);
        continue;
      }
      // Care-based routing: only the stamped coordinator hears the row.
      if (death.coordinatorSessionID !== forSessionID) continue;
      notices.push(watcherDeathNotice(death.targets, { name: death.name ?? null, sessionID: row.sessionID }, { rearmsOnResume: false }));
      db.runtimeStateDelete("watcher_death", row.sessionID);
    }
    return notices;
  };

  /** Surfaces persisted chat_leave_wake rows addressed to THIS session -
   *  the close-out wake's coordinator-scoped pickup, the sibling of
   *  surfaceWatcherDeaths (same call site, same care-based routing: the
   *  stamped coordinator id match alone authorizes pickup, and the row is
   *  deleted on delivery). A SIBLING function, not an inside-out
   *  generalization of the death pickup: that one's malformed-row cleanup
   *  keys on the `targets` array, which wake rows do not carry. Wake rows
   *  are always written stamped, so a stranded unstamped row here is
   *  impossible by construction; the TTL sweep is the only janitor it
   *  needs. Delivered as a notice part; the toast in the delivery site is
   *  deliberately NOT extended to these - the wake is coordinator-facing,
   *  and the user only hears about thrown pushes. */
  const surfaceChatLeaveWakes = (forSessionID: string): string[] => {
    const notices: string[] = [];
    for (const row of db.runtimeStateAll()) {
      if (row.kind !== "chat_leave_wake") continue;
      const leave = (row.value ?? {}) as { name?: string | null; coordinatorSessionID?: unknown };
      if (leave.coordinatorSessionID !== forSessionID) continue;
      notices.push(chatLeaveWakeNotice(leave.name ?? null, row.sessionID));
      db.runtimeStateDelete("chat_leave_wake", row.sessionID);
    }
    return notices;
  };

  /**
   * Adopts a re-homed session's watchers journal row into THIS registry.
   * The row is pid-scoped (THIS process, any directory): a session that
   * moved to this location mid-life left its row stamped with the old
   * location, and the boot partition skips it as a presumed-live sibling -
   * nothing polls it until adoption. Two triggers: the session.moved event
   * (immediate, the destination instance learns the move directly) and the
   * dormant scan at the session's first message (the backstop for a move
   * that happened while no destination instance was up). Foreign-pid rows
   * are invisible here on purpose - a restart's row revalidates through
   * rearm() instead, like any other dormant recovery.
   *
   * Undelivered pending events ride along (delete-then-hydrate, the same
   * dance the dormant scan and the boot partition do): the origin's
   * journalPending row outlives its in-memory queue - release() drops the
   * map, not the row - and without this pickup a moved session's queued
   * events would wait in the row until this instance's next reload
   * hydrated them. hydratePending re-journals the queue immediately, so
   * the events are durable again under THIS directory's stamp. Pending
   * adoption runs independently of definitions: a one-shot watch that
   * fired and cancelled itself still has undelivered events worth
   * delivering.
   */
  const adoptMovedWatchers = (sessionID: string): void => {
    if (disposed) return;
    try {
      const row = db.runtimeStateAll().find(
        (r) => r.kind === "watchers" && r.sessionID === sessionID && r.pid === process.pid && r.directory !== directory,
      );
      if (row && Array.isArray(row.value) && row.value.length > 0) {
        watchers.adopt(sessionID, row.value as Watcher[]);
        debug("runtime:watchers", `adopted re-homed session ${sessionID}'s watchers (row was stamped ${row.directory})`);
      }
      const pendingRow = db.runtimeStateAll().find(
        (r) => r.kind === "watcher_pending" && r.sessionID === sessionID && r.pid === process.pid && r.directory !== directory,
      );
      if (pendingRow && Array.isArray(pendingRow.value) && pendingRow.value.length > 0) {
        db.runtimeStateDelete("watcher_pending", sessionID);
        watchers.hydratePending(sessionID, pendingRow.value as { event: WatcherEvent; queuedAt: number }[]);
      }
    } catch (err) {
      // Adoption must never break the message or event that triggered it.
      console.error(`[thatch] watcher adoption for ${sessionID} failed: ${err}`);
    }
  };

  const scanDormantWatchers = async (sessionID: string): Promise<string[]> => {
    if (dormantScanned.has(sessionID)) return [];
    dormantScanned.add(sessionID);
    try {
      // Same-pid adoption first (the re-home backstop): the session's
      // row may live under a foreign directory stamp this process wrote
      // before the move. Verbatim hydrate - the baselines are current.
      adoptMovedWatchers(sessionID);
      const rows = db.runtimeStateAll().filter((r) => r.kind === "watchers" && r.pid !== process.pid);
      const own: Watcher[] = [];
      for (const row of rows) {
        const defs = Array.isArray(row.value) ? (row.value as Watcher[]) : [];
        if (dormantWatchersStale(defs)) {
          db.runtimeStateDelete("watchers", row.sessionID);
          continue;
        }
        if (row.sessionID === sessionID) {
          // The startup-resume case hydrated these live at setup already -
          // re-arming is a no-op there and the notice would be redundant.
          if (!rehydratedSessions.has(sessionID)) own.push(...defs);
        } else if (row.directory === directory && !pidAlive(row.pid)) {
          // A restart-killed session's watchers: banner the user instead
          // of prompting a peer (care-based routing - the dead session's
          // coordinator link, if any, is not recoverable from a dormant
          // definition row).
          await bannerWatcherDeath(defs.map(watcherTarget), {
            name: db.findChatSession(row.sessionID)?.name ?? null,
            sessionID: row.sessionID,
          });
        }
      }
      const notices: string[] = [];
      if (own.length > 0) {
        const { rearmed, expired, failed } = await watchers.rearm(sessionID, own);
        // Durable pending events ride along: the reload-loss fix journals
        // the pending queue separately from the definitions, and a resumed
        // session's undelivered notifications must still deliver.
        const pendingRow = db.runtimeStateAll().find((r) => r.kind === "watcher_pending" && r.sessionID === sessionID);
        if (pendingRow && Array.isArray(pendingRow.value) && pendingRow.value.length > 0) {
          // Delete-then-hydrate: hydratePending re-journals the queue, so
          // the events are durable again until delivery even across a
          // second reload (hydrating without the re-journal lost them).
          db.runtimeStateDelete("watcher_pending", sessionID);
          watchers.hydratePending(sessionID, pendingRow.value as { event: WatcherEvent; queuedAt: number }[]);
        }
        if (rearmed.length > 0) notices.push(watcherRearmNotice(rearmed.map(watcherTarget), expired, failed));
      }
      return notices;
    } catch (err) {
      // Recovery must never break the message that triggered it.
      console.error(`[thatch] dormant watcher scan failed for ${sessionID}: ${err}`);
      return [];
    }
  };

  // Finalizes an extraction child that finished. The session.status idle
  // handler calls it when the child's idle event arrives; the reload
  // reconciler calls it for restored children whose idle event was lost to
  // the reload window.
  const finishExtractionChild = async (sessionID: string, parentID: string) => {
    if (extractionChildren.has(sessionID)) {
      // The child's claimed delivery is consumed by completeClaimed below -
      // the fetch recorded exactly what the child received, so nothing else
      // is dropped here. Entries the child never received (post-fetch
      // arrivals, or a never-fetched payload) stay pending and re-nudge;
      // the old snapshot drain here would have silently dropped the
      // never-fetched case without extraction. (Snapshot drain removed
      // September 2026 - claim semantics subsume it. The journal's
      // snapshot field remains for restart recovery.)

      // Fire a toast with the extraction metrics. Only show a toast when
      // memories were actually written - no toast for no-save runs to avoid
      // notification fatigue. The one knowing exception: `held` fires the
      // toast on an otherwise no-save run, because a tombstone guard
      // refusing a write is exactly the visibility this toast exists for
      // (silent guards are how the forget-undo bug class stayed invisible).
      const metrics = childMetrics.get(sessionID);
      const parts: string[] = [];
      if (metrics) {
        if (metrics.new > 0) parts.push(`new: ${metrics.new}`);
        if (metrics.updated > 0) parts.push(`updated: ${metrics.updated}`);
        if (metrics.deleted > 0) parts.push(`deleted: ${metrics.deleted}`);
        if (metrics.held > 0) parts.push(`held: ${metrics.held}`);
      }
      if (parts.length > 0) {
        try {
          await caps.showToast({
            message: `💭 ${parts.join(", ")}`,
            variant: "success",
            duration: 4000,
          });
        } catch {
          // TUI may not be connected (e.g. headless mode).
        }
      }

      // Scope the completion to THIS child's claimed delivery. A fetcher
      // that never fetched (a sibling sub-agent going idle, an extractor
      // that crashed before its payload call) has no claim and must not
      // drop the accepted set - another extractor may hold it in flight.
      extraction.completeClaimed(sessionID);
      extracting.delete(parentID);
      childKinds.delete(sessionID);
      childToParent.delete(sessionID);
      parentSnapshots.delete(sessionID);
      childMetrics.delete(sessionID);
      extractionChildren.delete(sessionID);
      journalChild(sessionID);
      extraction.consume(sessionID);
      // Delete the child session to avoid clutter.
      try {
        await caps.sessionDelete(sessionID);
      } catch {
        // Best-effort - the child is idle and harmless if not deleted.
      }
    } else {
      // Task-dispatched sub-agent went idle. Complete only what THIS child
      // claimed via its payload fetch - sibling specialists going idle have
      // no claim and must be a no-op, or their idle signal drops another
      // extractor's in-flight accepted payload. An extractor that never
      // fetched leaves its entries held; requeueStaleAccepted bounds the
      // linger.
      extraction.completeClaimed(sessionID);
    }
  };

  // A restored child may have gone idle DURING the reload window - its idle
  // event fired before the plugin's event pump resubscribed and was lost.
  // Without reconciliation, `extracting` stays populated forever and BOTH
  // extraction paths stay suppressed for the session's life. Wait a beat
  // for the pump to repopulate the status map, then finalize any restored
  // child that is no longer running. A child genuinely mid-turn keeps its
  // own idle event, and the finalize is idempotent if both paths race.
  // Liveness reads the event-fed map only (the host exposes no live status
  // endpoint to plugins; a child that emitted no status event during the
  // window reads as idle and finalizes - the idempotent finalize makes
  // that safe).
  const reconcileRestoredChildren = async () => {
    if (restoredChildren.size === 0) return;
    // The reload window: how long to let the event pump repopulate the
    // status map before judging a restored child "no longer running".
    // Read at call time (not module load) so the test suite can shorten it
    // per setup() instance instead of waiting out the production 10s.
    const windowMs = Number(process.env.THATCH_CHILD_RECONCILE_MS) || 10_000;
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, windowMs);
      t.unref?.();
    });
    // Dispose (a plugin reload or process exit) may have closed the db
    // during the window; finalizing into it would throw on the journal
    // write. The reloaded instance's own reconciler owns the rows now.
    if (disposed) return;
    for (const [childId, parentId] of restoredChildren) {
      const mapped = sessionStatus.get(childId);
      if (mapped === "busy" || mapped === "retry") continue;
      restoredChildren.delete(childId);
      await finishExtractionChild(childId, parentId);
    }
  };
  void reconcileRestoredChildren();

  // Self-heal for sessions stranded in directories that no longer exist
  // (merged + deleted worktrees): opencode v2 records the directory on
  // every session, and opening a stranded one boots a dead path and shows
  // the "session location unavailable" recovery dialog. Machinery corpses
  // (this plugin's extraction children, leaked by pre-2.0.22 hosts or a
  // daemon restart mid-extraction) are deleted; REAL sessions are moved to
  // their project's canonical checkout - never deleted. Runs at setup and
  // on an interval, because worktrees die while the daemon lives on. The
  // host supplies the enumeration (v1: client list; v2: readonly
  // opencode.db read) and the move/delete endpoints; every leg degrades
  // silently. Concurrent instances each run their own sweep - the actions
  // are idempotent (a second delete of the same corpse throws NotFound
  // into the catch, a second move lands on an already-moved session).
  let sweepInFlight = false;
  const sweepStrandedSessions = async (trigger: string): Promise<void> => {
    // Kill switch read at call time: tests set THATCH_STRAND_SWEEP=off so
    // the boot sweep never acts on the developer's real opencode.db through
    // test mocks, and an operator can disarm the sweep without a rebuild.
    const gate = process.env.THATCH_STRAND_SWEEP;
    if (gate === "0" || gate === "false" || gate === "off") return;
    if (disposed || sweepInFlight) return;
    sweepInFlight = true;
    try {
      let enumerated: Awaited<ReturnType<typeof caps.enumerateSessions>> = null;
      try {
        enumerated = await caps.enumerateSessions();
      } catch (err) {
        debug("strand-sweep", `enumerate failed (${trigger}): ${err}`);
        return;
      }
      if (!enumerated || disposed) return;
      debug(
        "strand-sweep",
        `enumerated ${enumerated.sessions.length} session row(s), ${Object.keys(enumerated.canonicalByProject).length} project(s) [${trigger}]`,
      );
      const plan = planStrandActions({
        sessions: enumerated.sessions,
        canonicalByProject: enumerated.canonicalByProject,
        pathExists: (p) => existsSync(p),
        canMove: typeof caps.sessionMove === "function",
      });
      let removed = 0;
      let moved = 0;
      for (const id of plan.remove) {
        if (disposed) return;
        try {
          await caps.sessionDelete(id);
          // The journal row may exist for restart-window children; a
          // historical corpse has none, and a no-op delete is fine.
          db.runtimeStateDelete("child", id);
          removed++;
        } catch (err) {
          debug("strand-sweep", `remove failed for ${id} (${trigger}): ${err}`);
        }
      }
      for (const m of plan.move) {
        if (disposed) return;
        try {
          await caps.sessionMove?.(m.id, m.to);
          // Eager release (L3 of the location-switch fix): this instance
          // just performed the move itself - the strongest possible move
          // signal. Un-host immediately instead of waiting for the
          // session.moved event round-trip (the sweep may have moved a
          // session this instance still hosted; idempotent when it did
          // not).
          releaseSessionHosting(m.id, "strand-sweep move");
          moved++;
        } catch (err) {
          debug("strand-sweep", `move failed for ${m.id} (${trigger}): ${err}`);
        }
      }
      // Watcher rows ride THIS sweep (not the extraction journal sweep):
      // the reclaim judgment needs the opencode.db session enumeration
      // this pass already holds, because a dead directory stamp alone
      // does not doom a row - a re-homed session's live watch keeps one
      // until adoption re-stamps it. Deleted-with-its-worktree sessions
      // and past-TTL orphans are reclaimed; re-homed sessions' rows are
      // re-stamped to where the session lives now. Touches only
      // thatch.db, but the enumeration read makes THATCH_STRAND_SWEEP the
      // honest gate for it (unlike the journal sweep's own pass).
      const watcherPlan = planWatcherRowActions({
        rows: db
          .runtimeStateAll()
          .filter((r) => r.kind === "watchers" || r.kind === "watcher_pending")
          .map((r) => ({
            kind: r.kind as "watchers" | "watcher_pending",
            sessionID: r.sessionID,
            directory: r.directory,
            pid: r.pid,
            value: r.value,
          })),
        sessions: enumerated.sessions,
        strandRemove: plan.remove,
        strandMove: plan.move,
      });
      for (const doomed of watcherPlan.delete) {
        if (disposed) return;
        db.runtimeStateDelete(doomed.kind, doomed.sessionID);
      }
      for (const { row, to } of watcherPlan.restamp) {
        if (disposed) return;
        // The pid stays the writer's: dormant-vs-reload semantics ride the
        // pid, and only the owning instance re-stamps its own pid.
        db.runtimeStatePut(row.kind, row.sessionID, row.value, to, row.pid);
      }
      if (watcherPlan.delete.length + watcherPlan.restamp.length > 0) {
        debug(
          "strand-sweep",
          `watcher rows: reclaimed ${watcherPlan.delete.length}, re-stamped ${watcherPlan.restamp.length} [${trigger}]`,
        );
      }
      if (removed + moved > 0) {
        debug(
          "strand-sweep",
          `healed ${removed + moved} stranded session(s): ${moved} moved, ${removed} removed, ${plan.skipped} skipped [${trigger}]`,
        );
        try {
          await caps.showToast({
            message: `[thatch] healed ${removed + moved} stranded session${removed + moved === 1 ? "" : "s"} from dead worktrees (${moved} moved, ${removed} removed)`,
            variant: "info",
            duration: 6000,
          });
        } catch {
          // TUI may not be connected (headless mode).
        }
      }
    } finally {
      sweepInFlight = false;
    }
  };
  // Journal sweep for the extraction pipeline's runtime_state rows: rows
  // whose directory died (a merged + deleted worktree - no instance will
  // ever boot there to consume them) or that have gone untouched past the
  // TTL are dropped. The rehydration partition above prunes foreign-pid
  // rows for THIS directory at boot, but nothing reclaims other
  // directories' rows between that directory's restarts, and dead
  // directories never restart (observed 7.9MB stranded in deleted
  // worktrees, 2026-10-14). watcher_death rows ride along as a GLOBAL
  // age-only pass - the bound on unpicked stamped rows whose coordinator
  // never prompts again - and planJournalPrune exempts them from the
  // dead-directory rule: a busy coordinator's pickup row must survive its
  // subordinate's merged-and-deleted worktree. Runs on the same timer as
  // the strand sweep (boot + interval) but reads its own gate: it touches
  // only thatch.db, never opencode.db, so THATCH_STRAND_SWEEP does not
  // cover it.
  const sweepExtractionJournal = (trigger: string): void => {
    if (disposed) return;
    try {
      const ttlMs = Number(process.env.THATCH_RUNTIME_STATE_TTL_MS) || RUNTIME_STATE_TTL_MS;
      // wrapup rides the sweep for the location-switch orphans: an armed
      // session whose worktree was merged and deleted re-homes to another
      // directory, and the arm row keeps the dead directory's stamp - no
      // instance will ever boot there to prune it through the rehydration
      // partition. Dead-directory and TTL rules are safe for live arms: an
      // in-flight arm is minutes old in a directory that exists.
      // chat_leave_wake rides for the same reason as watcher_death: the
      // wake row is written under the leaving subordinate's WORKTREE
      // directory, which the coordinator may merge and delete before its
      // next prompt.
      const doomed = planJournalPrune(db.runtimeStateJournalRows([...EXTRACTION_JOURNAL_KINDS, "watcher_death", "chat_leave_wake", "wrapup"]), {
        nowMs: Date.now(),
        ttlMs,
        pathExists: (p) => existsSync(p),
        keepSessionID: inheritSession,
      });
      for (const row of doomed) db.runtimeStateDelete(row.kind, row.sessionID);
      if (doomed.length > 0) {
        debug(
          "journal-sweep",
          `pruned ${doomed.length} stale journal row(s) (${doomed.map((r) => r.kind).join(", ")}) [${trigger}]`,
        );
      }
    } catch (err) {
      debug("journal-sweep", `sweep failed (${trigger}): ${err}`);
    }
  };

  const STRAND_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;
  let strandSweepTimer: ReturnType<typeof setInterval> | undefined;
  const armStrandSweep = () => {
    // Env override read at call time per house convention (test/ops knob).
    const ms = Number(process.env.THATCH_STRAND_SWEEP_MS) || STRAND_SWEEP_INTERVAL_MS;
    strandSweepTimer = setInterval(() => {
      void sweepStrandedSessions("interval");
      sweepExtractionJournal("interval");
    }, ms);
    strandSweepTimer.unref?.();
  };
  void sweepStrandedSessions("boot");
  sweepExtractionJournal("boot");
  armStrandSweep();

  // Skills always install to the global opencode config - installing into the
  // worktree would mutate the user's repo (untracked files in git status).
  // A failed install degrades the nudge workflow but must not kill the plugin.
  try {
    installSkills(join(configHome, "opencode", "skills"), [
      ...SHARED_SKILLS,
      ...OPENCODE_ONLY_SKILLS,
    ]);
  } catch (err) {
    console.error(`[thatch] skill install failed: ${err}`);
  }

  // Same for the action slash commands: synced into the global config dir on
  // every load so template updates self-heal. Config is loaded before plugins
  // during server startup, so a first-ever install lands on the next start.
  // The wrap-ups are NOT installed as files - they register in code
  // (onCommandExecuteBefore arming via the CommandEditor), and a file with
  // the same name as a registered command would collide. Files written by
  // pre-drop runs (which installed the wrap-ups) are removed first.
  try {
    removeWrapUpCommandFiles(configHome);
    installOpencodeCommands(configHome);
  } catch (err) {
    console.error(`[thatch] command install failed: ${err}`);
  }

  // Re-point the stable CLI symlink (<configHome>/thatch/bin/thatch) at the
  // newest runnable cached binary, so a user PATH link made by
  // /thatch/install-cli tracks the plugin install. Best effort: a failed
  // re-point degrades the CLI link but must not kill the plugin load.
  try {
    maintainStableCliSymlink(configHome);
  } catch (err) {
    console.error(`[thatch] stable CLI symlink maintenance failed: ${err}`);
  }

  const sys = systemPrompt(repo, chatOn);
  const compact = compactionContext(repo);

  // Direct extraction: create a child session linked to the parent and prompt
  // it with the extraction payload. The child runs the fact-extractor skill,
  // writes memories, and goes idle. The childToParent / claim machinery
  // handles buffer cleanup. If this throws, the entries stay pending and
  // the next idle retries.
  //
  // Does NOT call extraction.accept - entries stay in pending. The child's
  // payload fetch claims them (the fetch is the delivery record); entries
  // that arrive after the fetch stay pending for the next idle. The
  // extracting set (not accept) suppresses nothing any more - there is no
  // model-facing extraction nudge - but it still gates re-triggering while
  // a child runs.
  //
  // The child ID is added to extractionChildren so the idle handler can
  // distinguish plugin-created extraction children from task-dispatched
  // sub-agents. Only extraction children get the full cleanup (buffer drain,
  // session deletion, toast).
  async function triggerExtraction(parentID: string): Promise<void> {
    extracting.add(parentID);

    const batch = extraction.peek(parentID);
    const promptText = extractionDirectPrompt(batch.length);

    // parentID makes the child a true subagent child: the server
    // replaces the passed location with the parent's, and the mobile/web
    // conversation list (parentID=null filter) never shows it - the
    // visibility fix for the extraction-session-noise report.
    const result = await caps.sessionCreate({
      title: EXTRACTION_CHILD_TITLE,
      parentID,
    });
    // session.created event fires here, setting childToParent and
    // parentSnapshots (snapshot of the full pending buffer, since we
    // have not called accept).
    const childId = result.id;
    extractionChildren.add(childId);
    // Durable machinery marker: the in-memory maps below are lost to a
    // plugin reload or daemon restart, and without a durable signal the
    // chat auto-registration paths would register the child as a chat
    // participant the moment its events land in an instance that lost the
    // mapping (the thatch-extraction corpse rows, 81 by 2026-10-07). The
    // marker is never removed on child cleanup - ids are never reused, so
    // it can only ever refer to this machinery session, and it ages out
    // with the auto-row TTL.
    db.markChatMachinery(childId, "extraction");
    // The event carries the parent mapping natively (the child was
    // created with parentID); this eager set is the redundancy
    // guarantee. Correctness rests on the pump's sequential per-event
    // await and this call site running in-pump: the child's
    // session.created event queues behind this block, so the mapping
    // exists before the pump can act on the child - and before the
    // child's first payload fetch, which retargets to the parent
    // through it. childToParent is first-write-wins here (the event
    // writes the same value); parentSnapshots is not - the event's
    // unconditional re-set can widen the snapshot with buffer entries
    // that arrived in between (the pre-existing event-path behavior,
    // left unchanged).
    if (!childToParent.has(childId)) {
      childToParent.set(childId, parentID);
      parentSnapshots.set(childId, [...extraction.peek(parentID)]);
    }
    journalChild(childId);

    // Clean up the child session and all map entries if prompting fails.
    // Without this, the child exists on the server but was never prompted,
    // so it never goes idle and the maps leak.
    const cleanupChild = () => {
      extracting.delete(parentID);
      extractionChildren.delete(childId);
      childKinds.delete(childId);
      childToParent.delete(childId);
      parentSnapshots.delete(childId);
      childMetrics.delete(childId);
      journalChild(childId);
      try { void caps.sessionDelete(childId); } catch {}
    };

    const bgEnabled =
      process.env.OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS === "true" ||
      process.env.OPENCODE_EXPERIMENTAL === "true";

    if (bgEnabled) {
      try {
        await caps.promptSession(
          childId,
          {
            parts: [{ type: "text", text: promptText }],
          },
        );
      } catch (err) {
        console.error(`[thatch] extraction child prompt failed: ${err}`);
        cleanupChild();
        throw err;
      }
    } else {
      // Fire and forget - the parent is already idle, so blocking the event
      // handler would only delay other event processing. The child runs to
      // completion and its idle event triggers cleanup.
      caps
        .promptSession(
          childId,
          {
            parts: [{ type: "text", text: promptText }],
          },
        )
        .catch((err: unknown) => {
          console.error(`[thatch] extraction child failed: ${err}`);
          cleanupChild();
        });
    }
  }

  // Hook-semantics handlers for the memory/extraction tools. Both direct
  // tool calls (input.tool match in onToolExecuteAfter) and Code Mode
  // execute calls that wrap them (unwrapExecuteThatchCalls) must run the
  // same logic, so the bodies live here instead of inline in the hook.
  const toolMemoryRemember = async (sessionID: string, overwrite: unknown) => {
    extraction.consume(sessionID);
    // A session that fetched its own payload (direct parent-side fetch or a
    // child's payload call) completes its claim when it writes a memory -
    // the write proves the delivered entries were processed.
    extraction.completeClaimed(sessionID);
    // Track extraction metrics for toast display. Counted for any
    // child session (both direct-extraction and nudge-path sub-agents)
    // since childToParent covers both. The toast only fires for
    // extraction children (extractionChildren set) on idle.
    const parentID = childToParent.get(sessionID);
    if (parentID) {
      const metrics = childMetrics.get(sessionID) ?? { new: 0, updated: 0, deleted: 0, held: 0 };
      if (overwrite) metrics.updated++;
      else metrics.new++;
      childMetrics.set(sessionID, metrics);
      journalChild(sessionID);
      // Complete the parent's accepted entries (the extractor confirmed
      // it is alive and saving). Completion is scoped to THIS child's
      // claimed delivery - the fetch IS the delivery record, so whatever
      // the child received is consumed here and nothing else. Accepted
      // entries the child never received stay held; requeueStaleAccepted
      // bounds their linger: no silent loss, no whole-set wipe.
      extraction.completeClaimed(sessionID);
      journalChild(sessionID);
    }
  };
  const toolExtractionDone = (sessionID: string, targetID?: string) => {
    const parentID = childToParent.get(sessionID);
    if (parentID) {
      // The child's completion consumes its own claimed delivery. A child
      // that acks without ever fetching (its payload call errored, or it
      // acked before fetching) has no claim - it processed NOTHING, so its
      // ack must be a no-op here, never a whole-set drop: the accepted set
      // may be another extractor's in-flight delivery. Held entries without
      // a completer requeue via requeueStaleAccepted (15 min bound).
      extraction.completeClaimed(sessionID);
      extraction.consume(sessionID);
    } else if (targetID && targetID !== sessionID) {
      // A completion ack for ANOTHER session - the fact-extractor sub-agent
      // naming its parent. The runtime may not hold this linkage (an MCP
      // host has no session event feed to learn it from), so the explicit
      // session_id is the only signal that
      // the target's accepted entries are accounted for. Completion is
      // scoped to the child's claimed delivery; a no-claim ack is a no-op
      // for the same reason as above - the ack proves nothing was
      // processed, so it must not drop entries another extractor holds.
      // (The old whole-set completeAccepted fallback here was the
      // accept-before-fetch interaction loss: a child acking - or mis-
      // targeting - before its fetch wiped the accepted set the new
      // extractor was about to claim, silently, every round. September
      // 2026 dispatch-loop report, defect 1.)
      extraction.completeClaimed(sessionID);
    } else {
      // A top-level session acking its own buffer. Two legitimate shapes:
      // - The wrap-up checklist (/thatch/compact, /thatch/exit): the
      //   parent fetched its OWN payload (recording a claim on itself),
      //   processed it inline, and acks - a no-save run writes no memory,
      //   so this ack is the only completion signal for that claim.
      // - A legacy dispatch-time ack (MCP-style habit, or an in-flight
      //   nudge from an older plugin version) with no claim: accept is
      //   non-destructive - entries move to the holding area and a
      //   crashed extractor's entries requeue via requeueStaleAccepted.
      // Note the opencode plugin no longer ASKS the parent to ack after a
      // dispatch - direct extraction (triggerExtraction at idle) owns the
      // whole lifecycle; the accept branch is tolerance, not protocol.
      if (!extraction.completeClaimed(sessionID)) {
        extraction.accept(sessionID);
      }
    }
  };
  const toolMemoryForget = (sessionID: string) => {
    const metrics = childMetrics.get(sessionID) ?? { new: 0, updated: 0, deleted: 0, held: 0 };
    metrics.deleted++;
    childMetrics.set(sessionID, metrics);
  };
  // A held write: the tombstone guard refused the save. Counts for the
  // toast but DRAINS NOTHING - a hold is not a save (the [saved]-gates
  // stay closed; the run completes via extraction_done as on any no-save
  // run). This knowingly overrides the no-save toast suppression below: a
  // guard firing is exactly the visibility the toast exists for. Note
  // "held" here is the tombstone hold - a third sense alongside the
  // extraction buffer's accepted-held entries and chat's budget-split
  // message clipping; the gotchas entry disambiguates all three.
  const toolMemoryHeld = (sessionID: string) => {
    const parentID = childToParent.get(sessionID);
    if (!parentID) return;
    const metrics = childMetrics.get(sessionID) ?? { new: 0, updated: 0, deleted: 0, held: 0 };
    metrics.held++;
    childMetrics.set(sessionID, metrics);
    journalChild(sessionID);
  };

  // The wrap-up tools' greenlight callback factory (the state-access seam:
  // pendingWrapUp is module-local to this file, and the journal fallback
  // reads the row per key). ONE factory builds both kinds' closures, so the
  // disposed-guard + journal body is written once - two verbatim closures
  // is how a disposed-guard drifts. Each callback owns the kind check: the
  // other kind's arm reads as "none" (a cross-kind tool call is a refusal,
  // never a greenlight), and no arm at all reads as "none" too.
  const makeWrapUpGreenlight = (kind: "compact" | "exit"): CoreContext["wrapUpGreenlight"] =>
    (sessionID: string) => {
      // Map first; on a miss, adopt the journaled arm (a session that
      // switched locations mid-checklist armed in the OLD location's
      // instance - see journaledWrapUpArm). The adoption seeds this map, so
      // the kind check and the write below treat it like any local arm, and
      // the row's directory stamp migrates here on the greenlight write.
      const arm = pendingWrapUp.get(sessionID) ?? journaledWrapUpArm(sessionID);
      if (!arm || arm.kind !== kind) return { status: "none" };
      if (arm.greenlit) return { status: "greenlit", already: true };
      arm.greenlit = true;
      pendingWrapUp.set(sessionID, arm);
      // Durable across a same-pid plugin reload (a reload between the
      // tool call and the closing idle must not strand a greenlit
      // session). Same disposed guard as the arm journaling in
      // onCommandExecuteBefore: a call still in flight when the reload's
      // cleanup runs must not land a row through the lazy reopen.
      if (!disposed) db.runtimeStatePut("wrapup", sessionID, arm, directory);
      return { status: "greenlit", already: false };
    };

  return {
    coreContext: buildCoreContext(db, model, repo, {
      openTabs: chatOpenTabsProvider(() => db.chatTabClosures()),
      dbPath,
      extractionPayloadProvider: (targetID: string, fetcherID?: string): string | null => {
        // A fetcher identity turns the fetch into the delivery record: the
        // claimed entries stay accepted, and THAT fetcher's completion
        // signal consumes only them (claim semantics). Without a fetcher
        // (no host session context) the fetch is a pure peek - legacy
        // behavior.
        //
        // A self-named target resolves to the fetcher's own session -
        // which for a child is the WRONG key: the buffer belongs to the
        // parent. When the plugin knows the parent link (childToParent -
        // populated for plugin-created extraction children and for
        // model-dispatched sub-agents), retarget to the parent so the
        // model never has to copy a session ID at all. The extraction
        // tools resolve linked callers through extractionTargetResolver
        // BEFORE calling the provider, so this retarget is the fallback
        // for a self-named fetch arriving without the tool-side
        // resolution (direct provider calls, older hosts).
        const resolved = (fetcherID && targetID === fetcherID && childToParent.has(fetcherID))
          ? childToParent.get(fetcherID)!
          : targetID;
        const all = fetcherID
          ? extraction.claim(resolved, fetcherID)
          : [...extraction.peekAccepted(resolved), ...extraction.peek(resolved)];
        if (all.length === 0) return null;
        return extraction.buildPayload(all, repo);
      },
      // Host-owned resolution of the extraction target for the CALLING
      // session - the tool-side half of the 2026-11-13 corrupted-id fix.
      // The opencode host context always carries the calling session's
      // id. A linked child - plugin-created extraction children (set
      // eagerly at creation) and task-dispatched sub-agents (linked via
      // the session.created parentID) - retargets to its parent's
      // buffer; every other caller resolves to itself. The extraction
      // tools consult this BEFORE trusting a prompt-supplied session_id,
      // and fall back to it when a supplied id resolves nothing (a
      // model cannot detect its own transcription corruption by
      // re-reading the prompt).
      extractionTargetResolver: (callerID?: string): { sessionID: string; retargeted: boolean } | null => {
        if (callerID === undefined) return null;
        const parentID = childToParent.get(callerID);
        return parentID !== undefined
          ? { sessionID: parentID, retargeted: true }
          : { sessionID: callerID, retargeted: false };
      },
      // Host-side sub-agent gate for chat_register: the same childToParent
      // link the auto-registration paths check, so an explicit register
      // from a task-dispatched sub-agent (or an extraction child) is
      // refused in deterministic code instead of left to the prompt rule.
      isSubAgentSession: (sessionID: string): boolean => childToParent.has(sessionID),
      watcherRegistry: watchers,
      projectDir: worktree,
      wrapUpGreenlight: makeWrapUpGreenlight("exit"),
      wrapUpCompactGreenlight: makeWrapUpGreenlight("compact"),
      notifyCoordinatorOfChatLeave: notifyCoordinatorOfChatLeave,
    }),
    debug,
    childSessionIds: () => [...extractionChildren],

    // 1. System prompt - always in context.
    onSystemTransform: async (output) => {
      output.system.push(sys);
    },

    // 2. Compaction context - re-familiarizes after compaction. The flag
    //    suppresses chat.message nudges during summary generation (tool
    //    calls are blocked there).
    onSessionCompacting: async (input, output) => {
      compacting.add(input.sessionID);
      output.context.push(compact);
    },

    // 2b. Clear the compacting flag after compaction succeeds so chat.message
    //     nudges resume for the synthetic auto-continue turn and beyond.
    onCompactionAutocontinue: async (input) => {
      compacting.delete(input.sessionID);
    },

    // 3. Tool buffering - feeds the extraction pipeline (direct extraction
    //    via SDK at session idle). Excluded tools:
    //    - thatch_*: extracting facts from memory ops would echo the store
    //    - skill/task: meta-tools that orchestrate agent behavior (loading
    //      skills, dispatching sub-agents). Buffering them creates a feedback
    //      loop - extraction triggers a skill load, which gets buffered, which
    //      triggers another extraction on the next turn.
    //    Memory writes consume the buffer and reset the missed-nudge counter.
    //    The buffer is NOT drained on nudge delivery - it persists until the
    //    agent writes a memory, so ignored nudges accumulate and the payload
    //    grows with each missed cycle.
    //
    //    Buffer lifecycle is AMQP-style accept/complete, so a failed
    //    extractor does not silently drop unprocessed interactions:
    //    - thatch_extraction_done in the parent ACCEPTS the buffer: it moves
    //      to a holding area and the nudge quiets, but entries are not
    //      dropped yet.
    //    - COMPLETE drops the held entries. Signals: a memory_remember or
    //      extraction_done call in a child session of that parent (the
    //      extractor confirming it processed them), or the child going idle
    //      (a no-save run that never acks still counts as processed).
    //      Completion is CLAIM-SCOPED: the pipeline records which fetcher
    //      received the payload (get_extraction_payload), and a completion
    //      signal consumes only that fetcher's delivery. A sibling
    //      sub-agent going idle - a code-review specialist, a slow child
    //      from a previous round - has no claim and is a no-op, so it can
    //      no longer silently drop another extractor's in-flight payload
    //      (the accept-then-racing-completion loss, fixed September 2026).
    //    - REQUEUE returns the held entries to pending. Signals: the child
    //      session errors or is deleted before completing.
    //
    //    A memory_remember call in a child session (sub-agent) also drains
    //    the parent's pending buffer - but only the entries that existed at
    //    dispatch time (the snapshot). Entries from interleaved turns survive
    //    so their facts aren't silently dropped.
    //
    //    Code Mode `execute` calls are unwrapped before this filter applies
    //    (unwrapExecuteThatchCalls): an execute call whose code invokes
    //    tools.thatch_* runs the wrapped tool's hook semantics and is never
    //    buffered. Matching on the outer tool name alone would re-queue the
    //    pipeline's own dispatch/ack traffic every cycle - the self-feeding
    //    extraction loop this removes (September 2026, observed live in an
    //    oink session).
    onToolExecuteAfter: async (input, output) => {
      const { tool, sessionID } = input;
      if (tool === "thatch_memory_remember") {
        // A remember call whose output is a string either saved, returned
        // teaching guidance (missing or misnamed args, nothing written),
        // or was HELD by the tombstone guard (nothing written, the hold
        // message says so). Only a save may drain the extraction buffer
        // and complete claims - the write is the proof the delivered
        // entries were processed. A hold counts for the toast but drains
        // nothing. The gate is fail-open: an output shape we cannot read
        // (legacy hosts) keeps the unconditional drain, so a payload
        // change can only cost the false-positive it has today, never
        // stall the buffer. The prefix test is exact because tool outputs
        // are marker-first.
        const outputText = typeof output.output === "string" ? output.output : null;
        if (outputText === null || outputText.startsWith(MEMORY_SAVED_MARKER)) {
          await toolMemoryRemember(sessionID, (input.args as Record<string, unknown> | undefined)?.overwrite);
        } else if (outputText.startsWith(MEMORY_HELD_MARKER)) {
          toolMemoryHeld(sessionID);
        }
        return;
      }
      // thatch_extraction_done has two roles depending on the session:
      // - parent, after dispatching the fact-extractor: ACCEPT the buffer
      //   (quiet the nudge, hold the entries for completion).
      // - child extractor, at the end of its run: COMPLETE the parent's
      //   accepted entries, including no-save runs that write no memory,
      //   and drop the child's own buffer (its work is done).
      if (tool === "thatch_extraction_done") {
        toolExtractionDone(sessionID, (input.args as { session_id?: string } | undefined)?.session_id);
        return;
      }
      // Track memory deletions in child sessions for the toast metrics.
      // Same child-session scoping as the remember handler above; the
      // MEMORY_FORGOTTEN_MARKER gate keeps a guidance-only forget (no
      // label, nothing deleted) from counting as a deletion.
      if (tool === "thatch_memory_forget" && childToParent.has(sessionID)) {
        const outputText = typeof output.output === "string" ? output.output : null;
        if (outputText === null || outputText.startsWith(MEMORY_FORGOTTEN_MARKER)) {
          toolMemoryForget(sessionID);
        }
        return;
      }
      // Chat conversational events echo back into the transcript as visible
      // message parts. Plugin tools render as muted one-line entries with
      // the output hidden behind a default-off TUI toggle, so without this
      // the human watching a session never sees the conversation happen.
      // Delivery is a noReply prompt: the part renders as a visible bubble
      // and starts no model turn (a resume:false synthetic). Non-synthetic
      // also means later turns see the echo in context - a small
      // duplication of the tool call it mirrors, accepted for visibility.
      // Fire-and-forget: an echo failure must never fail the tool call it
      // follows.
      if (input.tool.startsWith("thatch_chat_")) {
        const echo = chatEchoText(
          input.tool,
          (input.args ?? {}) as Record<string, unknown>,
          typeof output.output === "string" ? output.output : "",
        );
        // noReply delivery is structural on this host (the resume:false
        // synthetic), so every echo delivers turn-free.
        if (echo) {
          void caps
            .promptSession(
              input.sessionID,
              {
                noReply: true,
                parts: [{ type: "text", text: echo }],
              },
            )
            .catch((err) => {
              // The echo must never fail the tool call, but a silent catch
              // would hide a systemic promptAsync failure (bubbles would
              // stop appearing everywhere with no diagnostics).
              console.error(`[thatch] chat echo delivery failed: ${err}`);
            });
        }
        return;
      }
      // "task" and "subagent" are the host's dispatch tool spellings ("agent"
      // the MCP-path spelling) - a dispatch buffers itself otherwise, and
      // the nudge then fires on the pipeline's own exhaust (the
      // subagent-dispatch loop, sibling of the execute-wrapped-ack loop
      // below). isMetaToolName owns the set.
      if (isMetaToolName(input.tool)) return;
      // Code Mode execute calls: when the code wraps thatch_* invocations,
      // run the wrapped tools' hook semantics and never buffer the call
      // itself - it is the pipeline's own traffic, and buffering it feeds
      // the extraction loop with its own exhaust (the September 2026
      // infinite dispatch/ack loop). Execute calls that do not touch thatch
      // tools fall through and buffer as normal: they did real work.
      if (input.tool === "execute") {
        const wrapped = unwrapExecuteThatchCalls(input.args);
        if (wrapped.tools.length > 0) {
          // No success-marker gate here, unlike the direct tool paths above:
          // the wrap is detected by scanning the execute call's CODE, which
          // cannot see results. The wrapped tool's output rarely appears in
          // the execute tool's own output, so a marker gate would
          // false-negative real saves and stall the buffer. A guidance-only
          // remember wrapped in execute still drains; that false-positive
          // is accepted.
          for (const name of wrapped.tools) {
            if (name === "thatch_memory_remember") await toolMemoryRemember(sessionID, wrapped.overwrite);
            else if (name === "thatch_extraction_done") toolExtractionDone(sessionID, wrapped.sessionID);
            else if (name === "thatch_memory_forget" && childToParent.has(sessionID)) toolMemoryForget(sessionID);
            // Other thatch_* tools (recall, show, list, ...) carry no hook
            // semantics - doing nothing with them is the whole point.
          }
          return;
        }
      }
      extraction.push({
        tool: input.tool,
        sessionID: input.sessionID,
        args: (input.args as Record<string, unknown>) ?? {},
        title: output.title,
        output: typeof output.output === "string" ? output.output : "",
      });
      // The push site is the single classification of "this call was real
      // work" - meta tools and execute-wrapped thatch calls never reach it -
      // so it is also the done-alert signal. todowrite/question reach it
      // (the buffer wants them) but are no-work for alerts - see
      // isNoWorkTool in src/alerts.ts for why they must not move into
      // isMetaToolName.
      if (!isNoWorkTool(input.tool)) {
        alerts.sessionRealWork(sessionID);
      }
    },

    // 4. Per-message nudge - two priority tiers:
    //   a. Extraction nudge: prior tool interactions are queued for fact
    //      extraction (carries the JSON payload for thatch-fact-extractor).
    //   b. Recall + prediction + behavior nudge: when no extraction is pending, embed
    //      the user's prompt (shared embedding for all three) and:
    //        - search memories by cosine (recall nudge)
    //        - search matchers by cosine, score predictions (prediction fire)
    //        - search behavior matchers by cosine, score behaviors (behavior fire)
    //      All three fire independently; any subset may inject.
    //      The auto-fires reuse the embedding already computed for recall,
    //      adding only cosine scans against the matchers tables.
    //      No extra model calls.
    //
    // Skipped during compaction: the agent can't call tools while generating
    // a summary, so a nudge that says "use thatch_memory_recall" triggers a
    // blocked-tool error.
    // Wrap-up commands mark their session here; the actual trigger happens
    // on the session's next idle event, once the model's greenlight response
    // is complete.
    onCommandExecuteBefore: async (input) => {
      const wrapUp = WRAPUP_COMMANDS[input.command];
      if (wrapUp) {
        // Store a per-session copy: the greenlight callback later flips
        // `greenlit` on the map entry, and mutating the shared registry
        // object would leak the flag into every future arm.
        pendingWrapUp.set(input.sessionID, { ...wrapUp });
        // Journaled so a v2 plugin reload before the session's next idle
        // does not silently drop the armed wrap-up. Disposed check FIRST:
        // a command execute still in flight when the reload's cleanup runs
        // must not land a stale wrap-up row through the lazy reopen (the
        // reloaded instance owns the journal rows; same rule as the
        // extraction and watcher journal callbacks).
        if (disposed) return;
        db.runtimeStatePut("wrapup", input.sessionID, wrapUp, directory);
      }
    },

    onChatMessage: async (input, output) => {
      // Dormant watcher recovery: a resumed session's first message re-arms
      // its restarted watchers and hears about dead ones (see
      // scanDormantWatchers). Injected as synthetic parts - the same path
      // nudges take, so the model sees them on every call of the turn -
      // plus a best-effort toast for the human.
      const rearmNotices = !childToParent.has(input.sessionID) ? await scanDormantWatchers(input.sessionID) : [];
      // Death records and close-out wakes surface per prompt, not
      // once-per-process: a row persisted after this session's first
      // prompt must still reach it.
      const deathNotices = surfaceWatcherDeaths(input.sessionID);
      const leaveWakes = surfaceChatLeaveWakes(input.sessionID);
      if (rearmNotices.length + deathNotices.length + leaveWakes.length > 0) {
        for (const text of [...rearmNotices, ...deathNotices, ...leaveWakes]) {
          output.parts.push({
            id: `prt_thatch_watch_${Math.random().toString(36).slice(2)}`,
            sessionID: input.sessionID,
            messageID: input.messageID ?? output.message.id,
            type: "text",
            text,
            synthetic: true,
          });
        }
        try {
          await caps.showToast({ message: rearmNotices[0].split("\n")[0].replace("[thatch] ", "⏰ "), variant: "info", duration: 5000 });
        } catch {
          // TUI may not be connected. Best-effort.
        }
      }

      // Prompt-path registration: a brand-new session joins the chat
      // directory the moment its first real user message arrives - before
      // the model runs - so it is addressable within that first turn (the
      // first-idle path alone leaves a turn-long dark window). Local
      // SQLite, so it runs inline; on an already-registered session this
      // is a free mid-turn heartbeat touch. Sub-agent children are excluded
      // (they register only by mistake, and their deletion tombstones the
      // row), as are sessions with a surviving leave tombstone. The idle
      // path below stays as the backstop and converges the topic.
      //
      // Restore-rejoin: a restored session's first real user message clears
      // an exit/deleted tombstone (the wrap-up exit's "the host is about to
      // vanish" leave, or session.deleted bookkeeping - restoring the
      // session means the host is back). A deliberate "explicit" leave
      // (chat_unregister) survives and keeps suppressing; rejoining it is
      // chat_register's job. The clear is here and at the startup-resume
      // path ONLY - never inside register's tombstone gate, which is the
      // in-flight-race and deleted-zombie backstop.
      if (chatOn && chatAutoRegister(loadConfig(dbPath).config) && input.sessionID) {
        db.clearRejoinableTombstone(input.sessionID);
      }
      // A registered session re-registers idempotently on every prompt -
      // that call doubles as the free mid-turn heartbeat touch. Only an
      // UNREGISTERED session pays the durable parented consult: a host-db
      // point lookup that keeps Task-tool sub-agents (spawned with no chat
      // tool surface, unable to ever drain an inbox) out of the directory
      // even when the in-memory childToParent mapping was lost to a
      // restart or raced by the session's first prompt. The consult runs
      // once per prompt for exactly that population; a null consult
      // (unreadable host db) fails closed - skip registration this turn,
      // the next prompt retries.
      if (
        chatOn &&
        chatAutoRegister(loadConfig(dbPath).config) &&
        input.sessionID &&
        !childToParent.has(input.sessionID)
      ) {
        const alreadyRegistered = db.findChatSession(input.sessionID) != null;
        // Row exists -> the idempotent re-register below is the heartbeat
        // touch; no host-db consult, no other guards (a live row implies
        // tombstone-free: unregister deletes row + tombstone atomically).
        // Row absent -> keep the machinery-marker and tombstone guards
        // (the marker survives a restart that wipes the in-memory maps
        // and powers the idle path's corpse-row self-heal - the
        // restart-orphan defense for children whose host rows predate
        // this process) and gate on parentedness: Task-tool sub-agents
        // must never register, even
        // when the in-memory childToParent mapping was lost to a restart
        // or raced by the session's first prompt. The consult runs once
        // per prompt for exactly that unregistered population; a null
        // consult (unreadable host db) fails closed - skip registration
        // this turn, the next prompt retries.
        const parented = alreadyRegistered ? null : parentedSessionIds([input.sessionID]);
        if (
          alreadyRegistered ||
          (!db.isChatMachinery(input.sessionID) &&
            !db.hasChatLeaveTombstone(input.sessionID) &&
            parented !== null &&
            !parented.has(input.sessionID))
        ) {
          try {
            const res = db.registerChatSession(input.sessionID, repo, null, "opencode", null, detectWorktreeKind(worktree));
            // First registration - or a startup resume reclaiming its name,
            // announced here because the TUI was not connected at init - is
            // the one moment the user should notice: a quiet toast, not a
            // conversation message.
            if (res.ok && (res.created || chatStartupNames.has(input.sessionID))) {
              chatStartupNames.delete(input.sessionID);
              try {
                await caps.showToast({ message: res.created ? `registered in chat as ${res.name}` : `rejoined chat as ${res.name}`, variant: "info", duration: 4000 });
              } catch {
                // Headless or disconnected TUI - registration stands.
              }
            }
          } catch (err) {
            console.error(`[thatch] chat prompt-register failed for ${input.sessionID}: ${err}`);
          }
        }
      }

      if (compacting.has(input.sessionID)) {
        // The session is marked as compacting. If this message is the
        // compaction summary generation itself (has a compaction-type part),
        // suppress nudges - tools are blocked during summary generation and a
        // nudge would cause a blocked-tool error. If it is NOT a compaction
        // message, compaction has already failed (autocontinue never fired)
        // and the user is sending a new message. Clear the stale flag and
        // proceed normally - tools are available again.
        const isCompactionMsg = (output.parts as any[]).some((p) => p.type === "compaction");
        if (isCompactionMsg) return;
        compacting.delete(input.sessionID);
      }

      // Version warning: check if the on-disk package.json version differs
      // from the running version (user upgraded but didn't restart opencode),
      // or if the npm poller found a newer version. Best-effort: any failure
      // silently skips. Injected as a synthetic part so the LLM sees it and
      // can tell the user to restart.
      try {
        const onDisk = readOnDiskVersion();
        const checker = getVersionChecker();
        const npmUpdate = checker?.getUpdateWarning("opencode-plugin", "opencode") ?? null;
        const skewWarning = onDisk && compareSemver(runningVersion, onDisk) < 0
          ? skewWarningText(onDisk, runningVersion, "opencode")
          : null;
        const warning = skewWarning ?? npmUpdate;
        if (warning) {
          output.parts.push({
            id: `prt_thatch_ver_${Math.random().toString(36).slice(2)}`,
            sessionID: input.sessionID,
            messageID: input.messageID ?? output.message.id,
            type: "text",
            text: versionWarningNudge(warning),
            synthetic: true,
          });
          try {
            const short = skewWarning
              ? `⚠️ thatch upgraded to v${onDisk} (running v${runningVersion})`
              : `⚠️ thatch v${checker?.getLatestVersion()} is available`;
            await caps.showToast({
              message: short,
              variant: "warning",
              duration: 5000,
            });
          } catch {
            // TUI may not be connected. Best-effort.
          }
        }
      } catch {
        // Best-effort. Version check failure must not block nudges.
      }

      // Extraction is plugin-driven on opencode (triggerExtraction at
      // session idle) - there is deliberately NO model-facing extraction
      // nudge here. The old nudge-driven handshake (model dispatches a
      // sub-agent, parent acks with extraction_done, child fetches by
      // copied session id) raced its own state machine: acks landed before
      // fetches, no-claim completions wiped in-flight accepted sets, and
      // mis-targeted ids made every transition a silent no-op - the
      // buffered count then re-fired identically forever (the September
      // 2026 dispatch-loop report, defects 1 and 2). Accepted entries whose
      // completion signal never came (crashed extractor, a v2 dispatch
      // whose ack never named the parent) requeue at the idle site, the
      // only consumer of pending state now.
      // Nudges skip injected prompts. A background-task completion, chat
      // notification, or watcher notification arrives as a prompt whose
      // parts are all synthetic - it is not user input, and nudging on it
      // feeds the pipeline its own exhaust: an extractor sub-agent's
      // completion would otherwise re-trigger the nudge machinery for the
      // entries the handling turn itself queued (the circular-nudge
      // pattern). Real user messages carry at least one non-synthetic
      // part, and an empty-parts message keeps nudging (unchanged
      // behavior).
      if (output.parts.length > 0 && (output.parts as any[]).every((p) => p.synthetic)) return;
      // Task-dispatched sub-agent sessions may have restricted tool lists
      // that exclude the thatch tools, so recall/prediction/behavior
      // nudges there only burn "No tool named ..." error rounds or add
      // noise. Extraction children are excluded: they run with full tools
      // and are driven by extractionDirectPrompt.
      if (childToParent.has(input.sessionID) && !extractionChildren.has(input.sessionID)) return;

      // No extraction pending - try the prompt-aware recall nudge. Extract
      // the user's prompt text from the message parts, embed it with the
      // warm in-process model, and search for matches. Best-effort: any
      // failure (no text, model not loaded, empty store) silently skips.
      try {
        const promptText = (output.parts as any[])
          .filter((p) => p.type === "text" && !p.synthetic)
          .map((p) => p.text)
          .join(" ");
        if (promptText.length < MIN_PROMPT_LEN) return;

        const embedding = await model.queryEmbed(promptText);

        // Recall nudge: separate try/catch so a memory-search failure
        // does not block the prediction fire (they share only the embedding).
        try {
          const { rows, totalAbove } = db.searchWithTotal([repo, "global"], embedding, {
            limit: 5,
            minScore: RECALL_THRESHOLD,
          });
          const matches: NudgeMatch[] = rows
            .map((r) => ({ label: r.label, score: Math.round(r._score * 1000) / 1000 }));

          if (matches.length > 0) {
            output.parts.push({
              id: `prt_thatch_${Math.random().toString(36).slice(2)}`,
              sessionID: input.sessionID,
              messageID: input.messageID ?? output.message.id,
              type: "text",
              text: recallNudge(matches, totalAbove),
              synthetic: true,
            });
            try {
              await caps.showToast({
                // "N of M" only when the cap bit; a plain count otherwise -
                // "matched 3 of 3" would read as if 0 were dropped.
                message: totalAbove > matches.length
                  ? `💭 matched ${matches.length} of ${totalAbove} memories`
                  : `💭 matched ${matches.length} ${matches.length === 1 ? "memory" : "memories"}`,
                variant: "info",
                duration: 3000,
              });
            } catch {
              // TUI may not be connected. Best-effort.
            }
          }
        } catch (err) {
          console.error(`[thatch] recall nudge failed: ${err}`);
        }

        // Prediction fire: independent of recall; a failure here does
        // not affect the recall nudge that may have already been pushed.
        try {
          const { items: predItems, matchersFired, itemsTotal } = db.scorePredictionNudge([repo, "global"], embedding, PREDICTION_THRESHOLD);
          if (predItems.length > 0) {
            output.parts.push({
              id: `prt_thatch_${Math.random().toString(36).slice(2)}`,
              sessionID: input.sessionID,
              messageID: input.messageID ?? output.message.id,
              type: "text",
              text: predictionNudge(predItems, opencodeToolName, { matchersFired, itemsTotal }),
              synthetic: true,
            });
            try {
              await caps.showToast({
                message: itemsTotal > predItems.length
                  ? `💭 ${predItems.length} of ${itemsTotal} predictions surfaced`
                  : `💭 ${predItems.length} ${predItems.length === 1 ? "prediction" : "predictions"} surfaced`,
                variant: "info",
                duration: 3000,
              });
            } catch {
              // TUI may not be connected. Best-effort.
            }
          }
        } catch (err) {
          console.error(`[thatch] prediction nudge failed: ${err}`);
        }

        // Behavior fire: independent of recall and prediction. Same
        // embedding, one more cosine scan against behavior_matchers.
        try {
          const { items: behaviorItems, matchersFired, itemsTotal } = db.scoreBehaviorNudge([repo, "global"], embedding, BEHAVIOR_THRESHOLD);
          if (behaviorItems.length > 0) {
            output.parts.push({
              id: `prt_thatch_${Math.random().toString(36).slice(2)}`,
              sessionID: input.sessionID,
              messageID: input.messageID ?? output.message.id,
              type: "text",
              text: behaviorNudge(behaviorItems, opencodeToolName, { matchersFired, itemsTotal }),
              synthetic: true,
            });
            try {
              await caps.showToast({
                message: itemsTotal > behaviorItems.length
                  ? `💭 ${behaviorItems.length} of ${itemsTotal} behaviors surfaced`
                  : `💭 ${behaviorItems.length} ${behaviorItems.length === 1 ? "behavior" : "behaviors"} surfaced`,
                variant: "info",
                duration: 3000,
              });
            } catch {
              // TUI may not be connected. Best-effort.
            }
          }
        } catch (err) {
          console.error(`[thatch] behavior nudge failed: ${err}`);
        }

        // Locutus fire: the user's drafting-voice rules. Same embedding,
        // one more cosine scan - against locutus_matchers only, and
        // scanning just the global store (the drafting voice belongs to
        // the person, not the repo; locutus_update's write-dedup scan
        // matches this set). The toggle is read per message so a flip
        // takes effect on the next prompt without a restart.
        try {
          if (locutusEnabled(loadConfig().config)) {
            const { items: locutusItems, matchersFired, itemsTotal } = db.scoreLocutusNudge(["global"], embedding, LOCUTUS_THRESHOLD);
            if (locutusItems.length > 0) {
              output.parts.push({
                id: `prt_thatch_${Math.random().toString(36).slice(2)}`,
                sessionID: input.sessionID,
                messageID: input.messageID ?? output.message.id,
                type: "text",
                text: locutusNudge(locutusItems, opencodeToolName, { matchersFired, itemsTotal }, loadConfig().config.locutus?.profile),
                synthetic: true,
              });
              try {
                await caps.showToast({
                  message: itemsTotal > locutusItems.length
                    ? `💭 ${locutusItems.length} of ${itemsTotal} drafting-voice rules surfaced`
                    : `💭 ${locutusItems.length} ${locutusItems.length === 1 ? "drafting-voice rule" : "drafting-voice rules"} surfaced`,
                  variant: "info",
                  duration: 3000,
                });
              } catch {
                // TUI may not be connected. Best-effort.
              }
            }
          }
        } catch (err) {
          console.error(`[thatch] locutus nudge failed: ${err}`);
        }
      } catch (err) {
        console.error(`[thatch] nudge hook failed: ${err}`);
      }
    },

    // 5. Session-start reminder, carrying the hygiene heartbeat. Hygiene is
    //    best-effort: a failure there must not cost the reminder itself.
    //
    // Also tracks parent-child session relationships for cross-session buffer
    // drain. session.created with a parentID records the mapping AND
    // snapshots the parent's current buffer so the child's later
    // memory_remember drains only those snapshot entries, not the parent's
    // entire buffer (which may have grown from interleaved turns).
    //
    // Child lifecycle events: idle means the extractor finished; error or
    // deletion before completion means the facts were never extracted, so
    // entries go back to pending. Only extraction children (created by
    // triggerExtraction, tracked in extractionChildren) get the full cleanup
    // (buffer drain, session deletion, toast). Task-dispatched sub-agents
    // get claim-scoped completion only, so their sessions are not deleted
    // out from under the task tool.
    onEvent: async (event) => {
      // Pause alerts: the LLM blocked on a human decision. Both lines
      // publish these on the bus; v2's adapter translates them into the
      // same property names (requestID on all reply events).
      if (event.type === "question.asked") {
        await alerts.questionAsked(event.properties.sessionID, event.properties.id);
        return;
      }
      if (event.type === "question.replied" || event.type === "question.rejected") {
        alerts.questionResolved(event.properties.sessionID, replyRequestID(event.properties));
        return;
      }
      if (event.type === "permission.asked") {
        await alerts.permissionAsked(event.properties.sessionID, event.properties.id);
        return;
      }
      if (event.type === "permission.replied") {
        alerts.permissionResolved(event.properties.sessionID, replyRequestID(event.properties));
        return;
      }
      if (event.type === "session.moved") {
        // A session's project location changed (user session_move, strand
        // sweep self-heal, location-unavailable recovery dialog). The v2
        // bus routes this event to both the old and the new directory's
        // instances, so each instance reacts on its own membership: release
        // when it moved away, adopt when it moved here. See the
        // location-switch bookkeeping block for why the release is the
        // black hole's fix. Watchers follow the session the same way: the
        // destination adopts the journaled row (polling resumes here
        // immediately, no first message needed), the origin releases its
        // in-memory copy without journaling (the row belongs to the
        // adopter now - an empty-list write would delete it).
        const sessionID = event.properties.sessionID as string | undefined;
        const toDirectory = event.properties.directory as string | undefined;
        if (sessionID && toDirectory) {
          if (toDirectory === directory) {
            adoptSessionHosting(sessionID);
            adoptMovedWatchers(sessionID);
          } else releaseSessionHosting(sessionID, "session.moved to another directory");
        }
        return;
      }
      if (event.type === "session.created") {
        const info = event.properties.info;
        if (info.parentID) {
          childToParent.set(info.id, info.parentID);
          childKinds.set(info.id, extractionChildren.has(info.id) ? "extraction" : "task");
          parentSnapshots.set(info.id, [...extraction.peek(info.parentID)]);
          journalChild(info.id);
          // Child sessions don't need the session-start reminder - only
          // top-level sessions do. Returning here prevents extraction
          // children from receiving the hygiene report and tool overview.
          return;
        }
      }
      if (event.type === "session.error") {
        const childID = event.properties.sessionID;
        // Alert bookkeeping first: the error name decides abort-silence vs
        // the needs-attention alert when the session then goes idle (on v2
        // the adapter emits session.error + idle as a pair for terminal
        // failures and interrupts, so the verdict always follows). Children
        // are excluded - their failure requeues extraction here and the
        // parent turn continues; the child session itself never alerts.
        const errorObj = event.properties.error as { name?: string; type?: string } | undefined;
        if (!childToParent.has(childID ?? "")) {
          alerts.sessionError(childID ?? "", errorObj?.name ?? errorObj?.type ?? null);
        }
        const parentID = childID ? childToParent.get(childID) : undefined;
        if (parentID && childID) {
          // Requeue what THIS child actually held: its claimed delivery if
          // it fetched. ERROR is a terminal death signal, so a claim-less
          // child (died before fetching - boot failures land here) falls
          // back to whole-set requeue for immediate recovery, regardless
          // of kind: the worst case is a benign duplicate extraction, never
          // silent loss.
          if (!extraction.requeueClaimed(childID)) {
            extraction.requeueAccepted(parentID);
          }
          extracting.delete(parentID);
          childKinds.delete(childID);
          childToParent.delete(childID);
          parentSnapshots.delete(childID);
          childMetrics.delete(childID);
          extractionChildren.delete(childID);
          journalChild(childID);
        }
        return;
      }
      if (event.type === "session.tab_closed") {
        // The session-tab tool's TUI plugin confirmed a tab close (tool-
        // initiated only). CONFIRMED death: skip the delivery-persistence
        // heuristic entirely and run the death path now.
        const props = event.properties as { sessionID?: string; chatName?: string | null };
        if (props.sessionID) {
          // Roster demotion record: a confirmed close lets every reader
          // (roster render, broadcast targeting) distrust a residue tab
          // row for this session instantly, instead of waiting for
          // tabs.json to agree or the heartbeat to age out. Self-expiring
          // (CHAT_TAB_CLOSED_OVERRIDE_MS) and superseded by any later
          // heartbeat, so a session that regains a tab reads OPEN again.
          db.runtimeStatePut("chat_tab_closed", props.sessionID, { at: nowIso() }, directory);
          watchers.sessionDied(props.sessionID, { chatName: props.chatName ?? null });
        }
        return;
      }
      if (event.type === "session.status") {
        const sessionID = event.properties.sessionID;
        const statusType = event.properties.status?.type;
        // Record the latest status so the watcher registry can gate
        // proactive prompt delivery on idle sessions.
        if (sessionID && statusType) sessionStatus.set(sessionID, statusType);
        // Busy resets the round; a retry (v1 only) clears a recorded error
        // but preserves the real-work flag - the tool calls before the
        // retry happened.
        if (sessionID && statusType === "busy") alerts.sessionBusy(sessionID);
        else if (sessionID && statusType === "retry") alerts.sessionRetry(sessionID);
        if (statusType !== "idle") return;
        const parentID = sessionID ? childToParent.get(sessionID) : undefined;
        if (parentID && sessionID) {
          // A child session went idle. Two cases:
          // - Extraction child (created by triggerExtraction, tracked in
          //   extractionChildren): fire a toast with metrics, delete the
          //   child session, clean up all maps. Completion of the parent's
          //   accepted entries is claim-scoped inside.
          // - Task-dispatched sub-agent (code review specialist, any
          //   model-dispatched task): complete what THIS child claimed via
          //   its payload fetch, nothing more. Do NOT drain the buffer or
          //   delete the session - the task tool that dispatched the
          //   sub-agent needs to read its output.
          await finishExtractionChild(sessionID, parentID);
          return;
        }
        // Turn-end alert: fires only when the round did real work (the
        // classifier skips nudge/completion-driven bookkeeping rounds).
        // Runs before the wrap-up branches so a greenlit compact or exit
        // still ends with its completion alert.
        if (sessionID) await alerts.sessionIdle(sessionID);
        // Wrap-up command resolution: the model greenlights by calling the
        // arm kind's zero-arg tool (thatch_compact / thatch_exit), which
        // flips greenlit on the arm. Idles BEFORE that call leave the arm
        // alone - a mid-wrap-up wait (e.g. a background extractor running)
        // must not consume the arm and strand the host action. An
        // un-greenlit idle just falls through to the normal pipeline
        // (blockers are prose per the templates; there is no runtime
        // "blocked" concept to toast about). The next idle after greenlit
        // runs the host action below. The journal fallback covers the
        // location-switch case: a greenlit arm whose session re-homed to
        // THIS instance mid-checklist exists only as a journaled row here
        // (the arming instance holds the map copy but never sees this
        // session's events again), so without the fallback the closing idle
        // would pass with the session left open.
        const wrapUp = sessionID ? (pendingWrapUp.get(sessionID) ?? journaledWrapUpArm(sessionID)) : undefined;
        if (wrapUp?.greenlit) {
          // The wrap-up executor. Arm + journal row deleted FIRST: the v2
          // no-bridge strand (emit skipped with no TUI bridge) stays a
          // silent skip instead of an every-idle retry loop.
          pendingWrapUp.delete(sessionID);
          // Reload ownership rule (docs/dev/gotchas.md): after a v2 plugin
          // reload this instance's journal rows belong to the reloaded
          // instance - resolve nothing further once disposed. Safe today
          // because the only producer of this branch (the v2 pump) is
          // settled before dispose, but the guard makes that invariant
          // local instead of transitive.
          if (disposed) return;
          db.runtimeStateDelete("wrapup", sessionID);
          if (wrapUp.kind === "exit") {
            // An exit-greenlit session is closing out: leave the chat
            // directory too, so other sessions stop addressing mail to a
            // roster entry whose host is about to vanish. The unregister
            // tombstone also stops any straggler auto-register from
            // resurrecting the row during shutdown.
            // Watcher deaths run BEFORE the unregister: onSessionDeath
            // places the death row by the session's chat row, and the
            // unregister deletes that row. The v2 exit action's emit is
            // TUI-only (the pump never translates it into a second
            // death pass, which would erase the placed row), so this is
            // the exit's only death recording. The name is hoisted here
            // for both consumers - the unregister below deletes the row.
            let chatName: string | null = null;
            try {
              chatName = db.findChatSession(sessionID)?.name ?? null;
              watchers.sessionDied(sessionID, { chatName });
            } catch (err) {
              console.error(`[thatch] watcher death recording on exit failed: ${err}`);
            }
            // The close-out wake is gated on THIS unregister's return: a
            // subordinate that already unregistered explicitly (the
            // tool's own wake fired then) must not be woken twice - the
            // row is gone, so the call returns false here.
            let unregistered = false;
            try {
              unregistered = db.unregisterChatSession(sessionID, "exit");
            } catch (err) {
              console.error(`[thatch] chat unregister on exit failed: ${err}`);
            }
            // AWAITED, not fire-and-forget: exitHost below can dispose
            // the instance, and a raced disposed-check would lose the
            // wake entirely on the feature's most common path. Two host
            // round trips of exit delay is the cost. A helper throw must
            // never skip the exit, so it is caught here.
            if (unregistered) {
              try {
                await notifyCoordinatorOfChatLeave(sessionID, chatName, "exit");
              } catch (err) {
                console.error(`[thatch] close-out wake on exit failed: ${err}`);
              }
            }
            try {
              await caps.exitHost(sessionID);
            } catch (err) {
              console.error(`[thatch] wrap-up action failed: ${err}`);
            }
          } else {
            // v1 quirk (pre-existing, not a regression): compactSession
            // compacts whatever session the TUI has focused - it ignores
            // the sessionID this arm is keyed by. A stale greenlit arm on
            // session A could compact the user's focused session B on v1.
            // The v2 path is per-session and unaffected.
            try {
              await caps.compactSession(sessionID);
            } catch (err) {
              console.error(`[thatch] wrap-up action failed: ${err}`);
            }
          }
          // Skip extraction and pending deliveries: the checklist's flush
          // step already drained the buffer (compaction is starting, or the
          // process is exiting).
          return;
        }
        // Auto-registration: every top-level opencode session joins the
        // chat directory on its first idle event (unless the user turned
        // auto-registration off). The name is assigned, never chosen - a
        // pool draw plus a never-reused counter, kept short because it
        // appears in wake prompts and rosters. The live session title rides
        // the topic column instead (refreshed on every idle), so the name
        // and the description stay separate identities. Fire-and-forget: a
        // failed registration or title fetch must never block event
        // delivery. TOP-LEVEL ONLY: child sessions (extraction sub-agents,
        // task sub-agents) are machinery, not chat participants - without
        // this check every fact-extractor run registered a roster row
        // (the "thatch-extraction" corpse flood, September 2026). The
        // prompt-register path above has the same check. The childToParent
        // map alone is not enough: it is in-memory and lost to a plugin
        // reload or daemon restart, so the IIFE below also checks the
        // durable chat_machinery marker and the fetched title.
        if (
          chatOn &&
          chatAutoRegister(loadConfig(dbPath).config) &&
          sessionID &&
          !childToParent.has(sessionID) &&
          !db.hasChatLeaveTombstone(sessionID)
        ) {
          void (async () => {
            try {
              // Machinery marker check first: a plugin-created extraction
              // child whose in-memory mapping was lost (reload/restart
              // window) must not register - and a corpse row an earlier
              // race did register is deleted here (self-healing). The
              // tombstone this writes is "deleted" machinery bookkeeping;
              // the machinery marker keeps the session out regardless.
              if (db.isChatMachinery(sessionID)) {
                db.unregisterChatSession(sessionID, "deleted");
                return;
              }
              const data = await caps.sessionGet(sessionID);
              const title = data?.title ?? "";
              // Durable parented gate: a Task-tool sub-agent (host db
              // parent_id set) never registers - the childToParent map
              // above is in-memory and lost to a daemon restart, which is
              // how reviewer corpses entered the directory. Live-probed:
              // session.get's SessionInfo carries parentID (see the
              // capability type). Runs on the same fetch as the title, so
              // no extra host consult.
              if (data?.parentID) {
                // Corpse cleanup: a parented session that somehow carries
                // a chat row from an earlier leak is unregistered here.
                // Future-proofing only - existing corpses never idle
                // again, so the hourly sweep (pruneParentedChatAuto) does
                // the deleting that matters.
                if (db.findChatSession(sessionID)) db.unregisterChatSession(sessionID, "deleted");
                return;
              }
              // Placeholder titles never become topics (the real one
              // converges on a later idle via refreshChatTopic).
              // Machinery titles (the extraction child) never register at
              // all - the durable marker above is the primary guard; this
              // title check covers a marked session whose marker aged out
              // or was never written.
              if (isMachinerySessionTitle(title)) return;
              const topic = title && !isDefaultSessionTitle(title) ? title : null;
              const res = db.registerChatSession(sessionID, repo, topic, "opencode", null, detectWorktreeKind(worktree));
              // The topic converges as the auto-titler lands a real title:
              // registration is once-per-session, so later idles must
              // refresh it explicitly.
              if (res.ok && topic) db.refreshChatTopic(sessionID, topic);
              // First registration - or a startup resume reclaiming its
              // name, announced here because the TUI was not connected at
              // init - is the one moment the user should notice: a quiet
              // toast, not a conversation message.
              if (res.ok && (res.created || chatStartupNames.has(sessionID))) {
                chatStartupNames.delete(sessionID);
                try {
                  await caps.showToast({ message: res.created ? `registered in chat as ${res.name}` : `rejoined chat as ${res.name}`, variant: "info", duration: 4000 });
                } catch {
                  // Headless or disconnected TUI - registration stands.
                }
              }
            } catch (err) {
              console.error(`[thatch] chat auto-register failed for ${sessionID}: ${err}`);
            }
          })();
        }
        // Parent went idle - trigger direct extraction if there are pending
        // tool interactions and no extraction is already running. This is
        // the ONLY extraction trigger on opencode: no model-facing nudge
        // exists any more. Stale accepted entries (a crashed extractor,
        // a v2 dispatch whose ack never named the parent) requeue first so
        // this same idle re-extracts them instead of leaving them held
        // until the next idle.
        extraction.requeueStaleAccepted();
        if (
          sessionID &&
          !compacting.has(sessionID) &&
          !extracting.has(sessionID) &&
          extraction.pending(sessionID)
        ) {
          try {
            await triggerExtraction(sessionID);
          } catch (err) {
            console.error(`[thatch] direct extraction trigger failed: ${err}`);
            debug("extraction", `direct extraction trigger failed for ${sessionID}: ${err}`);
            extracting.delete(sessionID);
          }
        }
        // The session just became idle, so watcher events queued while it
        // was busy can be delivered now - the poll interval may otherwise
        // hold them for up to a full cycle. Best-effort; failures stay
        // pending and retry on the next poll.
        try {
          await watchers.deliverPending();
        } catch (err) {
          console.error(`[thatch] watcher delivery on idle failed: ${err}`);
        }
        // Same for chat messages: mail that arrived mid-turn lands now
        // instead of waiting for the next poll cycle.
        try {
          await chatPoller.deliverPending();
        } catch (err) {
          console.error(`[thatch] chat delivery on idle failed: ${err}`);
        }
        return;
      }
      if (event.type === "session.deleted") {
        const id = event.properties.info.id;
        // Drop the session's alert state first - it has no reason to outlive
        // the session.
        alerts.sessionDeleted(id);
        // Shrink the chat poller's hosted set FIRST: the rest of this
        // branch runs extraction calls that could throw on a transient DB
        // error, and a leaked status key would keep heartbeat-ing a dead
        // session as permanently fresh.
        sessionStatus.delete(id);
        // Tombstone the auto-registerer: an idle IIFE already in flight
        // (title fetch pending) would otherwise re-insert a directory row
        // for a session the user just deleted - a week-long roster zombie
        // whose host is gone. The unregister below tombstones (see
        // ChatStore.unregister), and the tombstone is cleared only by an
        // explicit chat_register rejoin, so a genuinely new session is
        // unaffected.
        // A child deleted before completing never processed its payload -
        // unless it was a task-kind child: task sub-agents finish and get
        // deleted ROUTINELY, and a finished task child's later deletion
        // must not requeue the parent's extraction state (it would yank an
        // in-flight extractor's accepted set back to pending for duplicate
        // extraction). Requeue what the child actually held: its claim, or
        // for a claim-less extraction child the whole accepted set.
        const parentID = childToParent.get(id);
        const childKind = childKinds.get(id) ?? "extraction";
        if (parentID) {
          if (!extraction.requeueClaimed(id) && childKind === "extraction") {
            extraction.requeueAccepted(parentID);
          }
          if (childKind === "extraction") extracting.delete(parentID);
        }
        extraction.dropClaim(id);
        childKinds.delete(id);
        childToParent.delete(id);
        // A deleted session's grace rehost ends immediately - the user
        // closed it deliberately; the roster must not keep it fresh. The
        // hosted-row journal is pruned too: the union never shrinks on its
        // own, and a deleted session must not re-host into the grace on
        // the next reload.
        rehostGrace.delete(id);
        const hostedRow = db
          .runtimeStateAll()
          .find((r) => r.kind === "hosted" && r.sessionID === directory);
        if (hostedRow && Array.isArray(hostedRow.value)) {
          db.runtimeStatePut(
            "hosted",
            directory,
            (hostedRow.value as string[]).filter((sid) => sid !== id),
            directory,
          );
        }
        parentSnapshots.delete(id);
        childMetrics.delete(id);
        extractionChildren.delete(id);
        journalChild(id);
        pendingWrapUp.delete(id);
        db.runtimeStateDelete("wrapup", id);
        // A deleted parent takes its accepted entries with it, and its
        // watchers die with it - the session that would receive their
        // notifications no longer exists.
        extraction.completeAccepted(id);
        // The pending buffer goes too: no future prompt can nudge a deleted
        // session, so leaving the journaled buffer row in place would strand
        // it until the owning directory's next process restart - forever,
        // if that directory is deleted first.
        extraction.consume(id);
        extraction.dropClaim(id);
        extracting.delete(id);
        watchers.cancelSession(id);
        // Leaving the chat directory is the graceful-exit fast path; a
        // crashed process never fires session.deleted, so the heartbeat
        // staleness in chat_list is the covering signal for that case. The
        // "deleted" tombstone reason keeps a deleted session out of the
        // roster's auto-register paths, while a resumed subordinate's
        // rejoin stays possible (the prompt path clears this reason).
        try {
          db.unregisterChatSession(id, "deleted");
        } catch (err) {
          console.error(`[thatch] chat unregister on delete failed: ${err}`);
        }
        return;
      }

      // session.compacted fires on successful compaction. Redundant with
      // experimental.compaction.autocontinue, but belt-and-suspenders: if
      // autocontinue didn't fire or wasn't installed, the event still clears
      // the compacting flag so nudges resume.
      if (event.type === "session.compacted") {
        compacting.delete(event.properties.sessionID);
        return;
      }

      if (event.type !== "session.created") return;
      const id = event.properties.info.id;

      // The reminder rides a noReply delivery (a resume:false synthetic -
      // no model turn replying to itself). The system prompt
      // (onSystemTransform) carries the essentials on every request too.
      // The gate precedes the hygiene scan so a non-chat host does not pay
      // a DB + repo scan for a skipped report.

      let hygiene: string | null = null;
      try {
        hygiene = await hygieneReport(db, repo, worktree, repoCache);
      } catch (err) {
        console.error(`[thatch] hygiene report failed: ${err}`);
      }

      try {
        await caps.promptSession(
          id,
          {
            noReply: true,
            parts: [{ type: "text", text: sessionStartReminder(repo, hygiene), synthetic: true }],
          },
        );
      } catch (err) {
        console.error(`[thatch] session-start reminder failed: ${err}`);
      }
    },

    dispose: async () => {
      disposed = true;
      stopVersionChecker();
      stopReleaseReportCheck();
      if (strandSweepTimer) clearInterval(strandSweepTimer);
      watchers.dispose();
      chatPoller.dispose();
      // With the knob on the resolvers hold no ONNX model - the daemon
      // owns release. With the knob off the wrapper's in-process model
      // holds sessions; the resolver's dispose releases them (safe across
      // reloads: an embed after dispose lazily re-loads).
      await model.dispose();
      // Note: the runtime_state journal is deliberately NOT cleared here.
      // Disposal happens before every v2 plugin reload, and the reloaded
      // setup() rehydrates from it; stale rows from dead processes are
      // pruned by the setup-time partition instead.
      db.close();
    },
  };
}
