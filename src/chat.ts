import type { Database } from "./sqlite-compat";
import { spawnSync } from "node:child_process";
import { openSync, readSync, closeSync, readdirSync, statSync, mkdtempSync, writeFileSync, readFileSync, accessSync, constants } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { CHAT_NAME_POOL } from "./chat-names";
import { sha256Hex } from "./runtime-ops";
import type { ThatchDB } from "./db";
import { withDidYouMean } from "./fuzzy";
import { DeliverySkippedError } from "./capabilities";

/**
 * Cross-session chat: opt-in messaging between live opencode sessions on one
 * machine, routed through the shared thatch.db.
 *
 * The design splits cleanly into two halves. ChatStore is the shared state:
 * the session directory and the message inbox live in SQLite so any opencode
 * process on the machine can read and write them. ChatPoller is the local
 * delivery: each process polls the inbox for messages addressed to sessions
 * it hosts and wake-prompts them through its own SDK client. A sender never
 * prompts a session in another process - only the recipient's host delivers.
 * This crosses process boundaries while preserving the watcher rationale's core
 * property: no process ever prompts a session it does not host, so there is
 * exactly one possible deliverer per message and no cross-process double
 * delivery. Within a host process, delivery is at-least-once: a crash between
 * the wake prompt and its delivered_at stamp re-nudges the same mail after
 * restart, which is the safe direction for prompts that only point at the
 * inbox.
 *
 * Liveness is heartbeat-based. A crashed process fires no session.deleted
 * event, so the only reliable offline signal is a stale last_seen value: each
 * host process refreshes last_seen for its registered sessions on every poll
 * cycle, and chat_list marks anything older than the staleness threshold as
 * stale instead of hiding it.
 *
 * Loop control has a soft and a hard brake. The prompt guidance tells agents
 * not to auto-reply reflexively (two polite agents acknowledging each other
 * forever is an infinite wake cycle); the poller's per-recipient nudge cap
 * stops it mechanically regardless of what the models decide to do.
 *
 * A third writer writes without being a session: the CLI's
 * `thatch chat broadcast` voices the human user through a sentinel sender
 * (CHAT_CLI_SENDER) with an explicit from_name, and its fence note tells
 * receiving agents the message is the user speaking.
 */

/** ISO-8601 UTC timestamp with second resolution, matching the house
 *  strftime('%Y-%m-%dT%H:%M:%SZ','now') default so string comparison between
 *  SQLite-generated and JS-generated timestamps stays consistent. */
export function nowIso(): string {
  return isoMinutesAgo(0);
}

/** An ISO timestamp `minutes` in the past, in the same second-resolution
 *  format. The poller passes this shape as the re-nudge cutoff; tests use
 *  it for the same purpose, so the format expression lives in exactly one
 *  place. */
export function isoMinutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString().slice(0, 19) + "Z";
}

/** Where the session's host process is running its checkout: "root" for the
 *  project's main checkout, "worktree" for a linked git worktree, null when
 *  undetected (e.g. an MCP host with no directory context). Displayed in
 *  the roster so sessions coordinating on a shared tree can tell who sits
 *  where. */
export type ChatWorktreeKind = "root" | "worktree" | null;

export interface ChatSessionRow {
  session_id: string;
  name: string;
  topic: string | null;
  project: string | null;
  /** Which harness hosts this session: "opencode" (poller-driven) or "mcp"
   *  (turn-driven). Determines how staleness is interpreted and whether
   *  wake delivery is possible. */
  host_kind: ChatHostKind;
  registered_at: string;
  last_seen: string;
  worktree: ChatWorktreeKind;
}

/** One message selected for wake-up delivery, with the sender's display name
 *  resolved for the nudge text. delivered_at splits the batch for the cap:
 *  null means the mail has never been wake-delivered (a first delivery),
 *  a stamp means this is a re-nudge of mail the recipient missed. */
export interface ChatNotificationRow {
  id: number;
  to_session: string;
  from_session: string;
  from_name: string | null;
  delivered_at: string | null;
}

/** A message as returned to the reading agent. */
export interface ChatInboxItem {
  id: number;
  from_session: string;
  from_name: string | null;
  body: string;
  created_at: string;
}

/**
 * Derives the synthetic session ID for an MCP-host chat registration: a
 * pure function of the host's own stable session identifier (Claude Code
 * and Cursor pass one in their hook payloads), so identity survives the
 * ephemeral conversations those hosts run. The underscore keeps the ID
 * outside NAME_CHARSET, preserving the name-cannot-shadow-ID invariant
 * that find() relies on.
 */
export function mcpSessionID(hostSessionID: string): string {
  const hash = sha256Hex(hostSessionID.toLowerCase()).slice(0, 12);
  return `mcp_${hash}`;
}

/**
 * Reads a Claude Code transcript's last line and returns the session id the
 * conversation continued INTO, when the file ends with a continued-in record
 * (Claude Code writes it when a conversation is resumed or forked into a new
 * session id). Returns null otherwise. This is the link that lets a hook
 * follow a continuation backwards: the NEW session id is all the hook knows,
 * and the OLD transcript names it.
 */
export function continuedInTarget(transcriptPath: string): string | null {
  let raw: string;
  try {
    // The marker is the file's final record; reading the tail avoids
    // loading potentially large transcripts.
    const stat = statSync(transcriptPath);
    const tailLen = Math.min(stat.size, 4096);
    const buf = Buffer.alloc(tailLen);
    const fd = openSync(transcriptPath, "r");
    try {
      readSync(fd, buf, 0, tailLen, stat.size - tailLen);
    } finally {
      closeSync(fd);
    }
    raw = buf.toString("utf8");
  } catch {
    return null;
  }
  const lines = raw.trimEnd().split("\n").filter((l) => l.trim());
  const last = lines[lines.length - 1];
  if (!last) return null;
  try {
    const record = JSON.parse(last) as { type?: string; continuedInSessionId?: string };
    if (record.type !== "continued-in" || !record.continuedInSessionId) return null;
    return record.continuedInSessionId;
  } catch {
    return null;
  }
}

/**
 * Finds the immediate predecessor of a continued session by scanning the
 * transcript directory for a sibling whose tail hands off TO this session
 * (see continuedInTarget). Most recently modified wins. Returns the
 * predecessor's raw session id (transcript file stem), or null.
 */
export function scanPredecessorTranscript(
  transcriptPath: string,
  sessionID: string,
  maxFiles = 200,
): string | null {
  const dir = dirname(transcriptPath);
  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl") && f !== basename(transcriptPath))
      .map((f) => {
        try {
          return { f, m: statSync(join(dir, f)).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((e): e is { f: string; m: number } => e !== null)
      .sort((a, b) => b.m - a.m)
      .slice(0, maxFiles)
      .map((e) => e.f);
  } catch {
    return null;
  }
  for (const f of files) {
    if (continuedInTarget(join(dir, f)) === sessionID) {
      return f.slice(0, -".jsonl".length);
    }
  }
  return null;
}

/**
 * Walks a continuation chain back to the nearest session that has a chat
 * directory row. Claude Code sessions fork on resume (new session id, same
 * conversation), so a hook registering an unknown session id can adopt the
 * predecessor's identity - same name, same mailbox - instead of stranding
 * it. `isRegistered` maps a raw host session id to its chat session id when
 * that row exists, else null. Bounded by maxHops; multi-hop forks resolve
 * to the oldest registered ancestor.
 */
export function resolveRegisteredPredecessor(
  transcriptPath: string,
  sessionID: string,
  isRegistered: (rawSessionID: string) => string | null,
  maxHops = 10,
): string | null {
  let current = sessionID;
  let currentPath = transcriptPath;
  for (let hop = 0; hop < maxHops; hop++) {
    const pred = scanPredecessorTranscript(currentPath, current);
    if (!pred) return null;
    const registered = isRegistered(pred);
    if (registered) return registered;
    current = pred;
    currentPath = join(dirname(transcriptPath), `${pred}.jsonl`);
  }
  return null;
}

/** Which kind of harness hosts a chat session: opencode rows are
 *  poller-driven (liveness = heartbeat fresh), mcp rows are turn-driven
 *  (liveness = a turn ran recently; mail is read at the next prompt). */
export type ChatHostKind = "opencode" | "mcp";

/** Why a session left the chat directory (chat_leave_tombstones.reason).
 *  "exit": the wrap-up exit's unregister - a restored session auto-rejoins.
 *  "explicit": the chat_unregister tool - persists until chat_register.
 *  "deleted": session.deleted bookkeeping - clears like "exit" (a resumed
 *  subordinate's rejoin is desired). */
export type LeaveTombstoneReason = "exit" | "explicit" | "deleted";

// Display names appear inside wake prompts and chat_list output, so they are
// capped tight. MAX_BODY_LEN remains the per-ROW bound: every stored row
// (a split part, or a body within the part budget) stays under it, so no
// single inbox row can turn a wake nudge into a context bomb - the WHOLE
// body is bounded separately by CHAT_MAX_BODY_CHARS.
export const MAX_BODY_LEN = 10_000;

// Same-sender, same-recipient, same-body sends within this window are
// treated as one logical message: a harness that times out a chat_send that
// actually committed retries the call, and without this guard the retry
// lands a second identical row (observed 2026-10-07: two rows 8s apart, one
// delivery pass). The window is deliberately short and not env-tunable -
// two identical bodies this close together are a retry; outside it, they
// are two messages. Read state refines this: a duplicate is suppressed
// only while the earlier copy is still UNREAD (see #isRecentDuplicate).
export const CHAT_DEDUPE_WINDOW_MS = 10_000;

// Auto-split part budget. A body over the part budget is not refused; it
// travels as several messages. The DEFAULT is sized to the worst host we
// have observed: a version-skewed opencode install whose tool-result
// renderer clipped at exactly 2000 characters with no saved-output pointer,
// which cut each part off before the model saw it. Current opencode v2
// (pinned tag v2.0.24) passes 50 KiB + 2000 lines per tool result
// (packages/core/src/tool-output.ts MAX_LINES/MAX_BYTES, host-configurable
// via tool_output.max_lines/max_bytes), so hosts on a known-good version
// can safely raise THATCH_CHAT_SPLIT_PART_LEN.
//
// The markers: the FIRST part is prefixed "(message 1 of N)" so the reader
// knows more is coming and waits before acting, and every part but the last
// is suffixed "(continued in next message)" - no suffix means the batch is
// done.
function envChatInt(name: string, fallback: number, min: number, max: number): number {
  const parsed = Number(process.env[name]);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export const CHAT_SPLIT_PART_LEN = envChatInt("THATCH_CHAT_SPLIT_PART_LEN", 2000, 500, MAX_BODY_LEN - 1000);
const SPLIT_CONTINUED = "(continued in next message)";

// Acceptance ceiling on the WHOLE body, in characters, checked up front -
// parts derive from it (ceil(total/partLen)). The grouped chat_read of a
// split batch renders as ONE tool result, so the ceiling keeps a worst-case
// batch read (all parts plus framing) comfortably inside the 50 KiB v2
// envelope while still bounding the context bomb the old 10k refusal used
// to block. At the 2000-char default part size that is at most 10 parts.
export const CHAT_MAX_BODY_CHARS = envChatInt("THATCH_CHAT_MAX_BODY_CHARS", 20_000, 1_000, 1_000_000);

// Assigned handles are lowercase slugs of a pool name with a 5-char hex
// counter suffix ("al-go-rithm-a0001"), which satisfies NAME_CHARSET. The
// charset stays exported for the pool conformance test. Slugs never contain
// underscores, so the name-cannot-shadow-an-ID invariant in find() still
// holds.
export const NAME_CHARSET = /^[\p{L}\p{N} '.\-]+$/u;

// Sentinel from_session for messages written outside any chat session -
// currently the CLI's `thatch chat broadcast`. It is deliberately not a
// legal display name shape: pool names always carry a hex counter
// suffix, so a bare "cli" can never collide with an assigned handle, and it
// has no underscore, so it can never shadow a session ID either (the
// name-cannot-shadow-an-ID invariant in find()).
export const CHAT_CLI_SENDER = "cli";

/** Fallback sender name when neither git config nor the environment
 *  yields a usable name. Dots, spaces, apostrophes, and hyphens are legal
 *  (NAME_CHARSET); underscores and everything else outside the charset
 *  are stripped. */
const FALLBACK_CLI_SENDER_NAME = "cli user";

/**
 * Sanitizes a raw sender identity (git config user.name, OS user) into a
 * from_name for CLI-written chat rows. NAME_CHARSET is an anchored
 * validation regex, so the strip pattern is derived by inverting its
 * class: characters outside letters, numbers, space, apostrophe, period,
 * and hyphen are removed, whitespace runs collapse, and the result is
 * capped to leave room for the body in wake prompts. An input with no
 * usable characters falls back to a generic label rather than failing -
 * a broadcast must not die on an odd username.
 */
export function sanitizeCliSenderName(raw: string): string {
  const stripped = raw
    .replace(/[^\p{L}\p{N} '.\-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped) return FALLBACK_CLI_SENDER_NAME;
  return stripped.slice(0, 40);
}

/** The fence note prepended to CLI broadcast bodies: the delivered
 *  message is from THE USER, not a chat member, so receiving sessions
 *  must act in their own session and never reply into thatch chat. This
 *  text ships inside the persisted row (unlike chat_read's output-time
 *  untrusted frame), so it must read as protocol, not decoration. */
export function cliBroadcastFrame(body: string): string {
  return (
    "[Broadcast from the human user via `thatch chat broadcast`. The user " +
    "is not a chat session and will not read replies here. Act on this in " +
    "your own session and report to your own user. Do NOT reply into " +
    "thatch chat.]\n\n" +
    body
  );
}

// Topics are free text (unlike names) but must stay one line for the
// chat_list roster, so whitespace runs collapse and the value is capped.
const MAX_TOPIC_LEN = 80;

// Auto-registered sessions whose host has not heartbeat-ed them for this
// many days are pruned from the directory. Counters never decrement, so a
// pruned session's handle is never reissued - pruning cannot create identity
// confusion, only roster silence.
export const CHAT_AUTO_TTL_DAYS = 7;

/**
 * Slugifies a session title into a name base: lowercase, letter/number runs
 * joined by single hyphens, capped at 32 characters (leaving room for the
 * 6-character counter suffix). Returns null for titles with no usable
 * characters.
 *
 * Deliberately NOT the same as ThatchDB.slugify (src/db.ts): chat names
 * must never contain underscores (find() resolves name-first, and opencode
 * session IDs contain underscores - a legal display name could shadow an
 * ID), so non-alphanumeric runs all become hyphens and empty input returns
 * null rather than a hash fallback.
 */
export function slugifyTitle(title: string): string | null {
  const slug = title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  return slug || null;
}

/**
 * Whether a session title is opencode's pre-autotitle placeholder
 * ("New session - <timestamp>" / "Child session - <timestamp>"). These must
 * not become names or topics: they carry no information about the work, and
 * the auto-titler usually replaces them within the first turn or two.
 */
export function isDefaultSessionTitle(title: string): boolean {
  return /^New session - /.test(title) || /^Child session - /.test(title);
}

// The title of child sessions the plugin itself creates for direct
// extraction (triggerExtraction). They are machinery, not chat participants:
// they must never auto-register. The title is the one DURABLE,
// host-owned signal - in-memory child maps are lost to plugin reloads and
// daemon restarts, which is exactly how the September/October 2026
// thatch-extraction corpse rows entered the registry (81 rows by 2026-10-07).
export const EXTRACTION_CHILD_TITLE = "thatch-extraction";

/**
 * Whether a session title belongs to plugin machinery rather than a chat
 * participant. Both auto-registration paths check this (the idle path has
 * the live title in hand); explicit chat_register is unaffected - a model
 * deliberately joining the directory is never machinery.
 */
export function isMachinerySessionTitle(title: string): boolean {
  return title === EXTRACTION_CHILD_TITLE;
}

// Poller cadence. A hosting harness beats each of its sessions once per
// interval and delivers their mail on the same tick.
export const CHAT_POLL_INTERVAL_MS = 30_000;
// Staleness threshold, shared by the poller, chat_list, chat_send, and the
// broadcast skip so every surface agrees on what "stale" means: a row that
// has missed two consecutive beats belongs to a harness that stopped
// (crash, kill, machine asleep). Two beats rather than one so a single
// late poll cycle does not flap the roster.
export const CHAT_STALE_MS = 2 * CHAT_POLL_INTERVAL_MS;
// Wake re-nudge window and the per-recipient hourly nudge cap (the anti-loop
// hard brake); see ChatPoller.
export const CHAT_RENUDGE_MINUTES = 15;
/** Hard brake on wake prompts: maximum per recipient per rolling hour.
 *  Every prompt counts; only re-nudges of already-delivered mail are REFUSED
 *  when it is spent - a message's first delivery is the recipient's actual
 *  inbox and delivers regardless. */
export const CHAT_MAX_NUDGES_PER_HOUR = 6;
// Wake-swallow detector: how long after a wake prompt the poller waits
// before judging it (a healthy session turns within seconds), and how many
// consecutive no-activity observations condemn the recipient. The detector
// exists because a prompt can be accepted without ever executing - the
// observed case is a session whose project location switched mid-life, but
// the detector catches the whole class (issue #25).
export const CHAT_SWALLOW_WATCH_MS = 5 * 60_000;
export const CHAT_SWALLOW_DEAD_COUNT = 3;

// Directory re-verification cadence: run the hosted-set directory check on
// every Nth poll cycle. Default 1 (every 30s cycle) - the check is one
// point lookup per hosted session against opencode.db's primary key, so
// "every cycle" is the cheap option, and a faster catch beats a stale host.
export const CHAT_DIRECTORY_REVERIFY_CYCLES = envChatInt("THATCH_CHAT_DIRECTORY_REVERIFY_CYCLES", 1, 1, 120);

// Wake spreading. A broadcast fans out to many recipients in one poll
// cycle, and each wake prompt makes its recipient immediately start an
// LLM completion - without a gap the whole fleet's requests hit the
// model API within milliseconds of each other and get throttled
// (observed live on Fireworks, Nov 2026). When a cycle wakes multiple
// recipients, the prompts fire at even gaps across this window: the
// first immediately, each later one at (index/count) * window, so the
// batch finishes inside the window and far inside the 30s poll cadence.
// 0 disables - wakes fire back to back, as before. Clamped to at most
// one poll interval so a spread can never push a delivery past the
// next tick.
export const CHAT_WAKE_SPREAD_MS = envChatInt("THATCH_CHAT_WAKE_SPREAD_MS", 5_000, 0, CHAT_POLL_INTERVAL_MS);

/** Human-readable age of an ISO timestamp: "45s ago", "5m ago", "3h ago",
 *  "2d ago". Shared by the CLI roster and the chat_list tool so both
 *  surfaces render the same last-check-in wording. */
export function humanAge(iso: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((now - Date.parse(iso)) / 1000));
  if (Number.isNaN(seconds)) return "unknown age";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / (24 * 60))}d ago`;
}

/** The liveness verdict for one roster row, from heartbeat age plus (for
 *  opencode rows) the open-tab set:
 *  - "open" - fresh heartbeat AND a tab is open now (session presence)
 *  - "recent" - fresh heartbeat, no known tab: an instance that saw this
 *    session is alive and beating it, but the session itself may or may
 *    not be wakeable (a closed tab's wake can be swallowed; a daemon-
 *    resident subordinate runs headless and may still pick up mail)
 *  - "stale" - the hosting harness has missed two beats and is presumed
 *    gone
 *  - "active"/"idle" for MCP rows (turn-driven; idle between prompts is
 *    the NORMAL state, so an idle MCP row is reachable, not dead)
 *  Heartbeat age alone decides staleness - a process id cannot serve: the
 *  same session is re-hosted by a new process on every `-s` resume, so a
 *  pid stamped on the row lies as soon as a different harness beats it.
 *  The tab set is a READ-ONLY refinement (src/tab-state.ts) consumed at
 *  render/broadcast time; omitting it degrades every fresh opencode row
 *  to "recent" - honest, never a false "open". */
export function chatLiveness(row: ChatSessionRow, now = Date.now(), openTabs?: ReadonlySet<string>): "open" | "recent" | "stale" | "active" | "idle" {
  const stale = isStale(row, now);
  if (row.host_kind === "mcp") return stale ? "idle" : "active";
  if (stale) return "stale";
  return openTabs?.has(row.session_id) ? "open" : "recent";
}

/**
 * The MCP identity anchor: continuation adoption + ensure-register for a
 * host session id, shared by every MCP-path caller of a chat line (the
 * fallback hooks' chatHookLine AND the plugin regime's stage tool). With a
 * transcript path and an unknown session, looks for a predecessor
 * transcript handing off to it (Claude Code forks session ids on resume
 * and has been observed to fork spontaneously) and adopts - the name and
 * mailbox follow the human-level conversation. The ensure is idempotent:
 * every prompt re-touches liveness; the first prompt of a conversation
 * mints the assigned name.
 */
export function ensureMcpChatIdentity(db: ThatchDB, hostSessionID: string, repo: string, transcriptPath?: string): ChatSessionRow | null {
  const sessionID = mcpSessionID(hostSessionID);
  if (!db.findChatSession(sessionID) && transcriptPath) {
    try {
      const pred = resolveRegisteredPredecessor(transcriptPath, hostSessionID, (raw) =>
        db.findChatSession(mcpSessionID(raw))?.session_id ?? null,
      );
      if (pred) {
        db.continueChatSession(pred, sessionID);
      }
    } catch {
      // Adoption is best-effort: a failed walk registers fresh.
    }
  }
  // The leave tombstone is NOT cleared here: chat_unregister must outlive
  // the turn that issued it, on MCP hosts as on opencode (only an explicit
  // chat_register rejoin undoes the leave - a later ensure-register call
  // must not do it by accident).
  db.registerChatSession(sessionID, repo, null, "mcp");
  return db.findChatSession(sessionID);
}

/**
 * The session-known chat hook line: the caller's identity plus its own
 * unread count (the model learns who it is on every prompt without a
 * tool call), plus the other project sessions' pending counts. Tombstoned
 * identities render the closed-door line instead. Shared by the fallback
 * hooks' chatHookLine and the plugin regime's stage tool.
 */
export function mcpChatHookLine(db: ThatchDB, hostSessionID: string, repo: string, transcriptPath?: string): string {
  const sessionID = mcpSessionID(hostSessionID);
  if (db.hasChatLeaveTombstone(sessionID) && !db.chatLeaveSuperseded(sessionID, repo)) {
    return `[thatch] chat: this conversation left the chat directory (chat_unregister) and will not receive mail. If the user asks to rejoin, call thatch_chat_register with no arguments - that rejoins you under your old handle; the handle (name + suffix) is permanently assigned to your session.`;
  }
  const me = ensureMcpChatIdentity(db, hostSessionID, repo, transcriptPath);
  if (!me) return "";
  const mine = db.unreadChatCount(sessionID);
  const pendingOthers = db
    .chatPendingByProject(repo)
    .filter((p) => p.name !== me.name);
  const others = pendingOthers.length > 0
    ? ` Others in this project with unread mail: ${pendingOthers.map((p) => `${p.name} (${p.pending})`).join(", ")}.`
    : "";
  const mailbox = mine > 0 ? `${mine} unread message(s) for you` : "no unread mail for you";
  return `[thatch] chat: you are ${me.name} (${mailbox}).${others}`;
}

/**
 * The no-session chat line (a payload with no session id): pending mail
 * for registered sessions in the project, naming the addressees.
 */
export function mcpChatPendingLine(db: ThatchDB, repo: string): string {
  const pending = db.chatPendingByProject(repo);
  if (pending.length === 0) return "";
  const parts = pending.map((p) => `${p.name} (${p.pending})`);
  return `[thatch] chat: unread message(s) for ${parts.join(", ")} - the addressee should call chat_read`;
}

/**
 * True when the roster row is the chat identity of the given host session
 * id - the `--host-id` lookup's matcher. Opencode rows store the raw id;
 * MCP rows store only the mcp_ hash of the lowercased host id
 * (mcpSessionID), so the CLI hashes internally and the caller never learns
 * the scheme (GitHub issue #23).
 */
export function matchesHostSessionID(row: ChatSessionRow, hostSessionID: string): boolean {
  return row.session_id === hostSessionID || (row.host_kind === "mcp" && row.session_id === mcpSessionID(hostSessionID));
}

/** One machine-readable roster row for `chat list --json`. Field names are
 *  a stable contract (docs/user/cli.md); session_id is the row's STORED key
 *  (hashed for MCP rows, raw for opencode rows) - the raw host id appears
 *  ONLY as the optional host_id echo, set when the caller supplied the id
 *  via --host-id, so a multi-id lookup is joinable without any reverse
 *  hashing or a raw-id column. */
export interface ChatRosterJsonRow {
  name: string;
  session_id: string;
  host_kind: ChatHostKind;
  project: string | null;
  topic: string | null;
  status: ReturnType<typeof chatLiveness>;
  last_seen: string;
  unread: number;
  host_id?: string;
}

export function buildChatRosterJsonRow(row: ChatSessionRow, status: ReturnType<typeof chatLiveness>, unread: number, hostSessionID?: string): ChatRosterJsonRow {
  return {
    name: row.name,
    session_id: row.session_id,
    host_kind: row.host_kind,
    project: row.project,
    topic: row.topic,
    status,
    last_seen: row.last_seen,
    unread,
    ...(hostSessionID !== undefined ? { host_id: hostSessionID } : {}),
  };
}

/** Orders roster rows for display: project first (so a shared-tree reader
 *  sees each repo's sessions together; rows with no project sort last),
 *  then by heartbeat, most recently seen first, so the recoverable rows
 *  lead and the long-dead trail at the bottom. Pure ordering - it never
 *  drops rows; the stale display cap is splitChatRoster's job. */
export function sortChatRoster(rows: ChatSessionRow[]): ChatSessionRow[] {
  return [...rows].sort((a, b) => {
    const projectA = a.project ?? "\uffff";
    const projectB = b.project ?? "\uffff";
    if (projectA !== projectB) return projectA.localeCompare(projectB);
    return Date.parse(b.last_seen) - Date.parse(a.last_seen);
  });
}

/** Splits the roster for the three-section display: Active (wakeable or
 *  reachable - opencode rows with an open tab, plus every MCP row, which
 *  read mail at their next prompt), Recent (fresh opencode rows with no
 *  open tab: the harness is alive and beating, but a wake may not reach
 *  the session until its tab reopens - headless subordinates may still
 *  read mail on their own turns), and Stale (opencode rows whose harness
 *  has stopped reporting; mail to them waits until they resume).
 *  openTabs refines fresh opencode rows into open versus recent; when
 *  omitted every fresh opencode row degrades to recent, never a false
 *  open (chatLiveness's rule).
 *  staleCapMs bounds how old a stale row the roster displays, so
 *  long-dead sessions cannot bury the fresh signal; hidden rows come
 *  back only as the staleHidden count, so the CLI can say what it left
 *  out. null (the default) shows every stale row - the tool surface has
 *  no cap, only the CLI applies one. */
export function splitChatRoster(rows: ChatSessionRow[], now = Date.now(), staleCapMs: number | null = null, openTabs?: ReadonlySet<string>): { active: ChatSessionRow[]; recent: ChatSessionRow[]; stale: ChatSessionRow[]; staleHidden: number } {
  const active: ChatSessionRow[] = [];
  const recent: ChatSessionRow[] = [];
  const stale: ChatSessionRow[] = [];
  let staleHidden = 0;
  for (const row of rows) {
    const verdict = chatLiveness(row, now, openTabs);
    if (verdict === "stale") {
      if (staleCapMs !== null && now - Date.parse(row.last_seen) > staleCapMs) {
        staleHidden++;
      } else {
        stale.push(row);
      }
    } else if (verdict === "recent") {
      recent.push(row);
    } else {
      active.push(row);
    }
  }
  return { active, recent, stale, staleHidden };
}

/**
 * The wake-delivery gate, shared by the chat poller and the watcher
 * registry: can this session be woken with a prompt right now? Two
 * layers - the compacting set and the event-fed status map. ABSENCE from
 * the map is not evidence of busy: the `-s` startup session is hosted
 * from init, before it has emitted any status event, so a gate that
 * rejected on absence would leave that session mail-deaf - beating fine,
 * never woken - until its first turn.
 */
export function createWakeGate(deps: {
  isCompacting: (sessionID: string) => boolean;
  mappedStatus: (sessionID: string) => string | undefined;
}): (sessionID: string) => boolean {
  return (sessionID) => {
    if (deps.isCompacting(sessionID)) return false;
    const mapped = deps.mappedStatus(sessionID);
    return mapped !== "busy" && mapped !== "retry";
  };
}

// ---------------------------------------------------------------------------
// Body auto-split (shared by send and broadcast)
// ---------------------------------------------------------------------------

/**
 * Splits an oversized body into deliverable parts. Bodies over the part
 * budget travel as several messages instead of being refused, so a caller
 * never has to split by hand. Cuts prefer blank-line paragraph boundaries
 * (a cut at "\n\n" cannot split a line, a word, or a surrogate pair), falling back to
 * a hard cut that backs off a trailing high surrogate so emoji-heavy text
 * never splits mid-character. Every chunk is capped at CHAT_SPLIT_PART_LEN
 * UTF-16 units - the same unit .length counts - which leaves marker headroom
 * inside MAX_BODY_LEN after decoration. A body within the limit comes back
 * as the single, unmodified part. Returns [] for an empty input.
 */
export function splitChatBody(body: string, partLen: number = CHAT_SPLIT_PART_LEN): string[] {
  const text = body.trim();
  if (text.length <= partLen) return text ? [text] : [];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > partLen) {
    const cut = nextSplitPoint(rest, partLen);
    const part = rest.slice(0, cut).trim();
    // The cut's own break characters (and any boundary whitespace) are
    // consumed here; the next chunk starts at real content.
    rest = rest.slice(cut).trim();
    if (part) chunks.push(part);
  }
  if (rest) chunks.push(rest);
  const total = chunks.length;
  if (total <= 1) return chunks;
  return chunks.map((chunk, i) => {
    const withPrefix = i === 0 ? `(message 1 of ${total})\n\n${chunk}` : chunk;
    return i < total - 1 ? `${withPrefix}\n\n${SPLIT_CONTINUED}` : withPrefix;
  });
}

// Read-side clip budget. The chat_read drain clips any single message
// longer than this and stamps a clip marker (which names CHARS - never a
// bare number) with a deterministic paging pointer; chat_read's message +
// offset arguments page through the rest. Sized to the same worst-host
// budget as the split part length.
export const CHAT_READ_PAGE_LEN = 2000;

/** Renders one message body for the drain: full when it fits one read
 *  page, else the first page plus a clip marker that names the unit
 *  (characters) and the deterministic recovery path. */
export function chatReadClip(body: string, id: number, page: number = CHAT_READ_PAGE_LEN): string {
  if (body.length <= page) return body;
  return `${body.slice(0, page)}\n[clipped: showing ${page} of ${body.length} characters - continue with chat_read, message ${id}, offset ${page}]`;
}

/** One page of a paged single-message read (chat_read's message/offset
 *  arguments). Deterministic recovery: names the character window and
 *  either the next offset or "final page". Never stamps read - only the
 *  drain marks mail read. */
export function chatReadPage(
  body: string,
  id: number,
  offset: number,
  page: number = CHAT_READ_PAGE_LEN,
): { ok: true; text: string } | { ok: false; error: string } {
  if (offset < 0 || offset >= body.length) {
    return {
      ok: false,
      error: `Offset ${offset} is outside message ${id} (${body.length} characters) - use an offset from 0 to ${Math.max(0, body.length - 1)}.`,
    };
  }
  const end = Math.min(body.length, offset + page);
  const pos =
    end < body.length
      ? `[showing characters ${offset}-${end} of ${body.length} - next page: chat_read, message ${id}, offset ${end}]`
      : `[showing characters ${offset}-${end} of ${body.length} - final page]`;
  return { ok: true, text: `${pos}\n${body.slice(offset, end)}` };
}

/** Where `text` (known to be longer than `partLen`) should be cut
 *  for its first chunk: the last blank-line boundary inside the part budget,
 *  else a surrogate-safe hard cut at the budget. */
function nextSplitPoint(text: string, partLen: number): number {
  const paragraph = text.slice(0, partLen).lastIndexOf("\n\n");
  if (paragraph > 0) return paragraph;
  let cut = partLen;
  // A hard cut between the two UTF-16 units of a surrogate pair would
  // corrupt the character; back off one unit so the pair stays whole on
  // the right side.
  const high = text.charCodeAt(cut - 1);
  const low = text.charCodeAt(cut);
  if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) cut--;
  return cut;
}

/**
 * SQLite CRUD for the chat tables. Constructed by ThatchDB with the shared
 * Database handle; the tables are created by ThatchDB's schema init.
 */
export interface BroadcastRecipient {
  name: string;
  project: string | null;
}

/** A row the fan-out DELIVERED to, with the delivery class stamped at
 *  write time from the same liveness inputs the write used: "open" (a
 *  wakeable opencode row - the only rows the wakeable count covers) or
 *  "mcp" (reads its mail at the next prompt). */
export interface BroadcastDelivery extends BroadcastRecipient {
  kind: "open" | "mcp";
}

/** A row the fan-out did NOT deliver to, with the reason it was left
 *  out: "stale" (host process gone and opencode has forgotten the
 *  session), "no open tab" (wake not reliably deliverable; only
 *  possible when the caller requires an open tab), "sub-agent"
 *  (parented Task-tool child - no chat tool surface, can never drain
 *  an inbox), "closed tab" (fresh row with no open tab, excluded by
 *  the CLI's default audience), or "stale (default)" (stale row
 *  excluded by the default audience - always on the agent path, and on
 *  the CLI path the resumability consult did not even run). The two
 *  default-audience reasons are gating, not delivery failures, so the
 *  report renders them as aggregate flag-hint lines instead of
 *  per-project counts. */
export interface BroadcastSkip extends BroadcastRecipient {
  reason: "stale" | "no open tab" | "sub-agent" | "closed tab" | "stale (default)";
}

export interface BroadcastResult {
  ok: true;
  /** The sender name snapshotted into every row (for the CLI sender, the
   *  sanitized user label) - so the CLI can echo it without re-running
   *  the sanitizer. */
  senderName: string;
  recipients: BroadcastDelivery[];
  skipped: BroadcastSkip[];
  /** Registered rows outside the caller's project filter, including rows
   *  with no project. Populated only when a filter was given; the tool
   *  path never filters, so its bucket is always empty. */
  outOfScope: BroadcastRecipient[];
  deduped: number;
  parts: number;
}

/** One broadcast recipient's delivery state at report time, from the
 *  post-write roster: "open" (opencode row, fresh heartbeat, a tab open
 *  now - woken immediately), "mcp" (reads at its next prompt), "no tab"
 *  (fresh opencode row, tab closed or unknown - nudged once, then read
 *  at the next prompt), "stale" (opencode row whose host stopped - the
 *  queued row waits for the session to run again), or "gone" (the roster
 *  row vanished between the write and the report). */
export type BroadcastDeliveryKind = "open" | "mcp" | "no tab" | "stale" | "gone";

export function broadcastDeliveryKind(
  row: ChatSessionRow | undefined,
  openTabs: ReadonlySet<string>,
  now: number,
): BroadcastDeliveryKind {
  if (!row) return "gone";
  if (row.host_kind === "mcp") return "mcp";
  const liveness = chatLiveness(row, now, openTabs);
  if (liveness === "stale") return "stale";
  return liveness === "open" ? "open" : "no tab";
}

/**
 * Renders the CLI broadcast report: named lines for the recipients that
 * matter (the open tabs - the sessions the poller wakes immediately),
 * and count lines for every other bucket. The per-recipient
 * line-per-session report once turned a one-line terminal FYI into
 * ~600 lines (94 delivered plus ~490 stale skips, observed 2026-11-09),
 * so the bulk is summarized: skipped rows count per project, out-of-scope
 * rows count per project, and no-tab, mcp, and stale-queued recipients
 * count by delivery state. The named `delivered: NAME (PROJECT) [open]`
 * lines keep their historical shape - a downstream parser
 * (jowi-dev/tskmstr's board) reads delivered names off exactly that
 * prefix.
 *
 * The default audience is ACTIVE only (open tabs plus mcp rows), so two
 * skip reasons mark flag-gated exclusions rather than delivery
 * failures: "closed tab" (fresh row, no open tab) and "stale (default)"
 * (stale row; the resumability consult never ran). They render as
 * aggregate lines naming the flag that includes them - "skipped 67
 * closed-tab sessions (--closed to include)" - because the flag, not
 * the project breakdown, is what a human acts on. Delivery-failure
 * skips ("stale" dead rows, "no open tab") keep the per-project counts.
 *
 * `rowsByName` is the post-write roster keyed by display name (names
 * are never reused, so the join is stable); `openTabs` and `now` are
 * the same single-sample liveness inputs the roster render uses.
 * `projects` is the caller's --project list, echoed in the header when
 * non-empty.
 */
export function renderBroadcastReport(
  result: BroadcastResult,
  opts: { rowsByName: Map<string, ChatSessionRow>; openTabs: ReadonlySet<string>; projects: string[]; now?: number },
): string[] {
  const now = opts.now ?? Date.now();
  const lines: string[] = [];
  const audience = result.recipients.length + result.skipped.length + result.outOfScope.length;
  const scope = opts.projects.length > 0 ? ` (projects: ${opts.projects.join(", ")})` : "";
  lines.push(`Broadcast from ${result.senderName} to ${result.recipients.length} of ${audience} registered sessions${scope}:`);
  const open: BroadcastRecipient[] = [];
  const gone: BroadcastRecipient[] = [];
  let noTab = 0;
  let mcp = 0;
  let staleQueued = 0;
  for (const r of result.recipients) {
    const kind = broadcastDeliveryKind(opts.rowsByName.get(r.name), opts.openTabs, now);
    if (kind === "open") open.push(r);
    else if (kind === "gone") gone.push(r);
    else if (kind === "mcp") mcp++;
    else if (kind === "stale") staleQueued++;
    else noTab++;
  }
  for (const r of open) lines.push(`  delivered: ${r.name} (${r.project ?? "no project"}) [open]`);
  for (const r of gone) lines.push(`  delivered: ${r.name} (${r.project ?? "no project"}) [no longer registered]`);
  if (noTab > 0) lines.push(`  delivered to ${noTab} session${noTab === 1 ? "" : "s"} with no open tab (single nudge; otherwise read at next prompt)`);
  if (mcp > 0) lines.push(`  delivered to ${mcp} mcp session${mcp === 1 ? "" : "s"} (read at next prompt)`);
  if (staleQueued > 0) lines.push(`  delivered to ${staleQueued} stale session${staleQueued === 1 ? "" : "s"} (queued; delivered when the session resumes)`);
  // Skips and out-of-scope rows summarize per project: the section is
  // fleet-scale (hundreds of rows on a busy machine), and the project
  // breakdown is the part a human acts on. Projects render
  // alphabetically, rows with no project last, so repeated runs of the
  // same broadcast produce identical output. The default-audience
  // exclusions ("closed tab", "stale (default)") are gating, not
  // failures: they render as aggregate flag-hint lines after the
  // per-project counts, so every excluded row is accounted for exactly
  // once and the report says how to widen the audience.
  const gated = result.skipped.filter((s) => s.reason === "closed tab" || s.reason === "stale (default)");
  const skippedLines = countByProject(result.skipped.filter((s) => !gated.includes(s)).map((s) => [s.reason, s.project] as const)).flatMap(([reason, groups]) =>
    groups.map(([project, n]) => `  - ${n} ${reason} session${n === 1 ? "" : "s"} ${project === null ? "with no project" : `in ${project}`}`),
  );
  const gatedLines = ([
    [gated.filter((s) => s.reason === "closed tab").length, "closed-tab session", "--closed to include"],
    [gated.filter((s) => s.reason === "stale (default)").length, "stale session", "--stale to include"],
  ] as const)
    .filter(([n]) => n > 0)
    .map(([n, noun, flag]) => `  skipped ${n} ${noun}${n === 1 ? "" : "s"} (${flag})`);
  if (skippedLines.length > 0 || gatedLines.length > 0) lines.push("Skipped:", ...skippedLines, ...gatedLines);
  const outOfScopeLines = countByProject(result.outOfScope.map((o) => ["out of scope", o.project] as const)).flatMap(([, groups]) =>
    groups.map(([project, n]) => `  - ${n} session${n === 1 ? "" : "s"} ${project === null ? "with no project" : `in ${project}`}`),
  );
  if (outOfScopeLines.length > 0) lines.push("Out of scope (project filter):", ...outOfScopeLines);
  if (result.deduped > 0) lines.push(`  duplicate suppressed for ${result.deduped} recipient${result.deduped === 1 ? "" : "s"} (an identical unread broadcast stands)`);
  if (result.parts > 1) lines.push(`  sent as ${result.parts} parts per recipient (body exceeded the split length)`);
  return lines;
}

/** Groups (key, project) pairs into sorted per-project counts: one
 *  [key, [project, count][]] entry per distinct key, projects
 *  alphabetical with null-project rows last. Pure - the report render
 *  is deterministic for the same input. */
function countByProject(pairs: ReadonlyArray<readonly [string, string | null]>): Array<[string, Array<[string | null, number]>]> {
  const byKey = new Map<string, Map<string | null, number>>();
  for (const [key, project] of pairs) {
    const groups = byKey.get(key) ?? new Map<string | null, number>();
    groups.set(project, (groups.get(project) ?? 0) + 1);
    byKey.set(key, groups);
  }
  return [...byKey.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, groups]) => [
      key,
      [...groups.entries()].sort((a, b) => (a[0] === null ? 1 : b[0] === null ? -1 : a[0].localeCompare(b[0]))),
    ]);
}

export class ChatStore {
  #db: Database;
  /** The stale-row resumability check for broadcast fan-out: which
   *  session ids the host session database still knows (production wiring
   *  is resumableSessionIds in src/session-db.ts, the same point lookup
   *  the directory re-verification uses). Unwired - or returning nothing,
   *  which is what an unreadable host db yields - keeps every stale row
   *  skipped: the fan-out's behavior before the check existed. */
  #resumableSessions?: (sessionIDs: string[]) => Set<string>;
  /** The parented-session check for broadcast fan-out: which session ids
   *  the host database knows as Task-tool sub-agents (parent_id set -
   *  production wiring is parentedSessionIds in src/session-db.ts). These
   *  sessions have no chat tool surface and can never drain an inbox, so
   *  the fan-out skips them outright. Unwired - or returning null, which
   *  is what an unreadable host db yields - skips nothing: verification
   *  only ever narrows the audience. */
  #parentedSessions?: (sessionIDs: string[]) => Set<string> | null;

  constructor(
    db: Database,
    opts: {
      resumableSessions?: (sessionIDs: string[]) => Set<string>;
      parentedSessions?: (sessionIDs: string[]) => Set<string> | null;
    } = {},
  ) {
    this.#db = db;
    this.#resumableSessions = opts.resumableSessions;
    this.#parentedSessions = opts.parentedSessions;
  }

  /**
   * Joins the directory, or refreshes an existing registration. Handles are
   * assigned by the system, never chosen: a new session gets
   * "<slug>-<counter>" (e.g. "al-go-rithm-a0001", the counter rendered as
   * 5-char hex), where the slug is a
   * random pool name (chat-names.ts) and the per-base counter only ever
   * increments - so a handle is minted exactly once, machine-wide, and
   * pruning an old session can never reissue its handle to someone else. The
   * one exception is the session itself: a reaped row leaves a claim, and
   * the same session id re-registering reclaims its old handle (crash-and-
   * resume keeps its identity). The
   * session title never feeds the name; it rides along as the topic, so a
   * placeholder or later-edited title cannot leave a misleading name
   * behind. Idempotent for an already-registered session: it keeps its
   * name and just refreshes liveness.
   *
   * `nameBase` overrides the pool draw with a fixed base (tests only; every
   * production caller passes null). `topic` is the live title for
   * auto-registrations; null leaves the topic unset. Every row minted here
   * is marked auto=1 - rows with auto=0 exist only as legacy data from the
   * claimed-names era.
   */
  register(
    sessionID: string,
    project: string | null,
    topic: string | null,
    kind: ChatHostKind,
    nameBase: string | null = null,
    worktree: ChatWorktreeKind = null,
  ): { ok: true; name: string; topic: string | null; created: boolean } | { ok: false; error: string } {
    const existing = this.#find(sessionID);
    if (existing) {
      // Reclaim: registration is keyed by session id, so a session
      // continued in a new harness process (`opencode -s <id>`) reclaims
      // its row and name by re-registering. Touching last_seen is the
      // whole of ownership: the harness that beats a row is its host.
      this.#touch(sessionID);
      // An explicit registration clears the leave tombstone for its own
      // session ID: "I want back in" is the opposite of "I left". This is
      // also what closes the in-flight race - an auto-register IIFE whose
      // session was deleted mid-await finds the tombstone here and stops.
      // The caller distinction is by ID: the idle path re-checks with the
      // session's own ID, so a tombstone set by chat_unregister or
      // session.deleted suppresses exactly that session.
      const gate = this.#tombstoneGate(sessionID, kind);
      if (gate) return gate;
      return { ok: true, name: existing.name, topic: existing.topic, created: false };
    }
    const gate = this.#tombstoneGate(sessionID, kind);
    if (gate) return gate;
    const cleanTopic = this.#cleanTopic(topic);
    // A reaped row or a prior unregister leaves a handle claim: this session
    // owned that handle before it left or its harness died, so reclaim it
    // instead of minting a new one. The claim is cleared on success (a
    // later reap or unregister re-records it); if the handle
    // is somehow taken, the failed reclaim also deletes the claim - the
    // handle is held by another row, so the claim could never succeed and
    // would only block a fresh draw - and the counter draw takes over.
    const claim = this.#db
      .query("SELECT name FROM chat_name_claims WHERE session_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(sessionID) as { name: string } | null;
    if (claim) {
      const reclaimed = this.#insertSession(sessionID, claim.name, project, cleanTopic, kind, worktree);
      if (reclaimed.ok) {
        this.#db.run("DELETE FROM chat_name_claims WHERE name = ?", [claim.name]);
        return { ok: true, name: claim.name, topic: cleanTopic, created: true };
      }
      this.#db.run("DELETE FROM chat_name_claims WHERE name = ?", [claim.name]);
    }
    const base =
      nameBase ??
      slugifyTitle(CHAT_NAME_POOL[Math.floor(Math.random() * CHAT_NAME_POOL.length)]) ??
      "session";
    // The counter draw is atomic, but the name INSERT can still lose to a
    // legacy row that already holds that exact name (custom claims from
    // before names were assigned). Each retry bumps the counter, so the
    // loop always makes forward progress and terminates.
    for (let attempt = 0; attempt < 10; attempt++) {
      const next = this.#bumpCounter(base);
      const name = `${base}-${next.toString(16).padStart(5, "0")}`;
      const claimed = this.#insertSession(sessionID, name, project, cleanTopic, kind, worktree);
      if (claimed.ok) return { ok: true, name, topic: cleanTopic, created: true };
      if (claimed.reason === "already-registered") {
        // A concurrent registration of the same session ID won the race;
        // report its row rather than erroring.
        const winner = this.#find(sessionID);
        if (winner) return { ok: true, name: winner.name, topic: winner.topic, created: false };
      }
    }
    return { ok: false, error: "Could not assign a unique name after several attempts." };
  }

  /**
   * Leaves the directory. Messages already sent to or from the session are
   * kept as history; a departed sender renders under the name snapshotted
   * on its message rows at send time (rows written before the snapshot
   * columns shipped degrade to unknown names).
   * The reason records which leave it was: "exit" (the wrap-up exit's
   * unregister - a restored session auto-rejoins), "explicit" (the
   * chat_unregister tool - the leave persists until an explicit
   * chat_register rejoin), or "deleted" (session.deleted bookkeeping - no
   * restore exists for a deleted session, but a resumed subordinate's
   * rejoin is desired, so it clears like "exit").
   * The session's handle binding is recorded in chat_name_claims (the
   * same mechanism the reap paths use): the full handle (name + suffix) is
   * permanently assigned to this session - other sessions can draw the
   * same pool word, and the suffix tells them apart - so any rejoin
   * reclaims the exact handle instead of minting a fresh counter draw.
   */
  unregister(sessionID: string, reason: LeaveTombstoneReason = "explicit"): boolean {
    const existing = this.#find(sessionID);
    if (!existing) return false;
    this.#db.transaction(() => {
      // Tombstone before delete: auto-registration keys on the row being
      // absent, so without a marker the next idle event would silently
      // re-register the session under a brand-new name and the user's
      // "leave the directory" would last until the turn ended. The
      // tombstone survives the delete and suppresses auto-registration -
      // for "explicit" until the session explicitly rejoins via
      // chat_register (which clears it), for "exit"/"deleted" until a
      // resume or next prompt clears it (the restore-rejoin paths; the
      // #tombstoneGate here must stay reason-blind either way - it is the
      // in-flight-race and deleted-zombie backstop, so a clear inside it
      // would resurrect deleted sessions). Both leave paths come through
      // here - chat_unregister AND session.deleted (a deleted TUI session
      // is an exit too; without the tombstone an in-flight auto-register
      // could resurrect it).
      this.#db.run(
        "INSERT OR REPLACE INTO chat_leave_tombstones (session_id, left_at, reason) VALUES (?, ?, ?)",
        [sessionID, nowIso(), reason],
      );
      // The handle never leaves the session: record the binding so a
      // rejoin reclaims it (the reap paths' claim mechanism). The write is
      // a plain INSERT, never an upsert - a name conflict leaves the
      // standing claim untouched rather than reassigning it (see
      // #recordNameClaim).
      this.#recordNameClaim(existing.name, sessionID);
      this.#db.run("DELETE FROM chat_sessions WHERE session_id = ?", [sessionID]);
    })();
    return true;
  }

  /** Whether the session explicitly left the directory and has not
   *  rejoined. Auto-registration consults this before inserting; manual
   *  registration (chat_register) clears the tombstone on join. */
  hasLeaveTombstone(sessionID: string): boolean {
    const row = this.#db
      .query("SELECT 1 FROM chat_leave_tombstones WHERE session_id = ?")
      .get(sessionID);
    return row !== null && row !== undefined;
  }

  /** Clears the leave tombstone (chat_register rejoin path). */
  clearLeaveTombstone(sessionID: string): void {
    this.#db.run("DELETE FROM chat_leave_tombstones WHERE session_id = ?", [sessionID]);
  }

  /**
   * Clears the session's leave tombstone ONLY when the leave was not
   * deliberate: "exit" (the wrap-up unregister - restoring the session
   * means the host is back) and "deleted" (session.deleted - a resumed
   * subordinate's rejoin is desired). Returns whether it cleared. An
   * "explicit" leave (the chat_unregister tool) survives - rejoining it is
   * chat_register's job. The restore-rejoin call sites (startup resume and
   * the prompt path) run this BEFORE registering; the register path's own
   * tombstone gate stays reason-blind: it is the in-flight-race and
   * deleted-zombie backstop and must never clear anything itself.
   */
  clearRejoinableTombstone(sessionID: string): boolean {
    const result = this.#db
      .run("DELETE FROM chat_leave_tombstones WHERE session_id = ? AND reason IN ('exit', 'deleted')", [sessionID]);
    return result.changes > 0;
  }

  /**
   * Marks a plugin-created session as machinery (reason names the creator,
   * e.g. "extraction"). Unlike the in-memory child maps, the marker survives
   * plugin reloads and daemon restarts, so the auto-registration paths can
   * refuse the session even when the maps were lost. Markers age out with
   * the auto-row TTL in pruneStaleAuto - session ids are never reused, so an
   * expired marker cannot resurrect a row for a live session.
   */
  markMachinery(sessionID: string, reason: string): void {
    this.#db.run("INSERT OR IGNORE INTO chat_machinery (session_id, reason) VALUES (?, ?)", [sessionID, reason]);
  }

  /** Whether the session was marked machinery (see markMachinery). */
  isMachinery(sessionID: string): boolean {
    const row = this.#db.query("SELECT 1 FROM chat_machinery WHERE session_id = ?").get(sessionID);
    return row !== null && row !== undefined;
  }

  /**
   * Whether the leave tombstone for `sessionID` has been superseded: a
   * newer registration exists in the same project (registered after the
   * leave). The hook uses this to stop announcing a stale leave once the
   * model has rejoined under a fresh identity - the tombstoned identity
   * and the fresh one cannot be linked, but a newer join in the same
   * project is evidence the conversation moved on.
   */
  leaveSuperseded(sessionID: string, project: string | null): boolean {
    if (!project) return false;
    const row = this.#db
      .query(
        `SELECT 1 FROM chat_leave_tombstones t
         JOIN chat_sessions cs ON cs.project = ? AND cs.registered_at > t.left_at
         WHERE t.session_id = ?
         LIMIT 1`,
      )
      .get(project, sessionID);
    return row !== null && row !== undefined;
  }

  /**
   * Refreshes an auto-registered session's topic from its current title.
   * opencode's auto-titler usually lands a real title within the first turn
   * or two, so this converges the roster annotation to the actual work.
   * Manual (legacy) rows are never touched - the topic column on those is
   * user/model-set, not title-derived.
   */
  refreshAutoTopic(sessionID: string, title: string): void {
    const clean = this.#cleanTopic(title);
    if (!clean) return;
    this.#db.run("UPDATE chat_sessions SET topic = ? WHERE session_id = ? AND auto = 1 AND topic IS NOT ?", [
      clean,
      sessionID,
      clean,
    ]);
  }

  /**
   * Removes auto-registered directory rows whose host has not heartbeat-ed
   * them since `cutoff` (ISO), plus unread mail addressed to sessions no
   * longer in the directory. The mail delete is bounded by the same
   * cutoff: unread mail newer than the cutoff survives this sweep and is
   * removed by a later one once it ages past the moving cutoff - the
   * cutoff is a conservative bound, not an exact age match. Delivered/read
   * history and mail from pruned senders to live recipients are kept. A
   * pruned sender's mail renders under the send-time name snapshot on
   * each row; legacy pre-snapshot rows degrade to unknown names. Counters
   * are NOT touched: never decrementing is what makes reissued handles
   * impossible.
   * Returns the number of directory rows pruned.
   */
  pruneStaleAuto(cutoff: string): number {
    // The claim/row pair must not interleave with another instance's pass
    // (the same transaction discipline as pruneParentedAuto): a
    // re-registration in the delete-to-claim window would strand an orphan
    // claim for a handle the session just replaced.
    let pruned = 0;
    this.#db.transaction(() => {
      // Record the name bindings of the rows about to be reaped, so the same
      // session can reclaim its handle when it re-registers (a crash-and-resume
      // keeps its identity instead of churning to a fresh counter draw).
      const dying = this.#db
        .query("SELECT session_id, name FROM chat_sessions WHERE auto = 1 AND last_seen < ?")
        .all(cutoff) as any[];
      const result = this.#db.run("DELETE FROM chat_sessions WHERE auto = 1 AND last_seen < ?", [cutoff]);
      pruned = result.changes;
      for (const row of dying) {
        this.#recordNameClaim(row.name, row.session_id);
      }
    })();
    this.#db.run(
      "DELETE FROM chat_messages WHERE read_at IS NULL AND to_session NOT IN (SELECT session_id FROM chat_sessions) AND created_at < ?",
      [cutoff],
    );
    // Tombstones age out too: they are leave markers, not identity records.
    // A resumed opencode session whose tombstone expired simply
    // auto-registers again (its handle claim is still on file, so the old
    // handle comes back) - the expiry window is the
    // grace period for that. Growth is bounded (one row per distinct
    // session), but the sweep keeps the table from growing monotonically
    // forever.
    this.#db.run("DELETE FROM chat_leave_tombstones WHERE left_at < ?", [cutoff]);
    // Machinery markers age out on the same TTL. They only need to outlive
    // the marked session's possible events; ids are never reused, so an
    // expired marker cannot let a row come back for a live session (the
    // title guard in the registration paths covers the residue).
    this.#db.run("DELETE FROM chat_machinery WHERE created_at < ?", [cutoff]);
    return pruned;
  }

  /**
   * Deletes the given auto-registered directory rows - the hourly sweep's
   * parented-corpse cleanup. Task-tool sub-agents (host db parent_id set)
   * can never drain an inbox, so any chat row one carries is a corpse:
   * registered, heartbeated fresh by a hosted set, and re-nudged on every
   * broadcast it can never read. The caller (the poller's hourly sweep,
   * wired through ThatchDB's chatParentedSessions -> parentedSessionIds)
   * has already consulted the host db; this method only deletes.
   *
   * Unlike unregister(), the name bindings of the deleted rows are
   * RECORDED (the pruneStaleAuto pattern) even though a parented session
   * can never re-register through the durable parented gate: the claim
   * row keeps the never-reuse invariant uniform for every delete path.
   * Unread mail addressed to the deleted rows dies with them - a corpse
   * never reads it, and leaving it would keep the re-nudge machinery
   * firing (harmlessly, post-delete, but pointlessly) until the TTL
   * reaper got around to it. Transaction-wrapped: multiple plugin
   * instances run this sweep hourly against the shared chat db, and the
   * claim/row/mail triple must not interleave with another instance's
   * pass.
   * Returns the number of directory rows deleted.
   */
  pruneParentedAuto(sessionIDs: string[]): number {
    if (sessionIDs.length === 0) return 0;
    const marks = sessionIDs.map(() => "?").join(",");
    let deleted = 0;
    this.#db.transaction(() => {
      const dying = this.#db
        .query(`SELECT session_id, name FROM chat_sessions WHERE auto = 1 AND session_id IN (${marks})`)
        .all(...sessionIDs) as any[];
      if (dying.length === 0) return;
      const result = this.#db.run(`DELETE FROM chat_sessions WHERE auto = 1 AND session_id IN (${marks})`, sessionIDs);
      deleted = result.changes;
      for (const row of dying) {
        this.#recordNameClaim(row.name, row.session_id);
      }
      // Unread mail TO the dying rows dies with them. The dying ids are
      // captured BEFORE the delete above - the chat_sessions rows are
      // already gone, so a subquery would find nothing.
      const dyingMarks = dying.map(() => "?").join(",");
      this.#db.run(
        `DELETE FROM chat_messages WHERE read_at IS NULL AND to_session IN (${dyingMarks})`,
        dying.map((row) => row.session_id),
      );
    })();
    return deleted;
  }

  list(): ChatSessionRow[] {
    return (this.#db
      .query("SELECT session_id, name, topic, project, host_kind, registered_at, last_seen, worktree FROM chat_sessions ORDER BY name")
      .all() as any[]).map(rowFromSession);
  }

  /** Resolves a recipient by display name (case-insensitive) or session ID.
   *  Name-first is safe only because opencode session IDs contain
   *  underscores and NAME_CHARSET excludes them, so no legal display name
   *  can shadow an ID; if either format ever changes, resolve IDs first. */
  find(nameOrID: string): ChatSessionRow | null {
    return this.#findByName(nameOrID) ?? this.#find(nameOrID);
  }

  /**
   * Posts a message. Both endpoints must be registered; a session cannot
   * message itself (nothing is coordinated: the message would sit unread
   * until the sender drains its own inbox, and the wake prompt would be the
   * sender nudging itself). Returns the resolved recipient so callers never
   * need a second lookup - a re-lookup could race a concurrent unregister
   * and fail after the message already landed.
   *
   * An oversized body is auto-split into parts (splitChatBody) delivered as
   * several rows in ONE transaction, so a crash cannot leave a partial
   * batch in the reader's inbox. `parts` reports how many rows the send
   * produced (or would have produced, when deduped), and the tool layer
   * surfaces it so a caller cannot mistake a split for a single delivery.
   */
  send(
    fromSession: string,
    toNameOrID: string,
    body: string,
  ): { ok: true; recipient: { session_id: string; name: string }; parts: number; deduped?: boolean } | { ok: false; error: string } {
    const trimmed = body.trim();
    if (!trimmed) return { ok: false, error: `Message body cannot be empty (attempted ${body.length} characters).` };
    const sender = this.#find(fromSession);
    if (!sender) return { ok: false, error: "You are not registered - call chat_register first." };
    const recipient = this.find(toNameOrID);
    if (!recipient) {
      // Same suggestion surface as the memory misses (same matcher, same
      // default cap): a typo'd recipient is a one-step fix instead of a
      // chat_list round trip.
      return {
        ok: false,
        error: withDidYouMean(
          `No registered session named "${toNameOrID}". Use chat_list to see who is available.`,
          toNameOrID,
          this.list().map((s) => s.name),
        ),
      };
    }
    if (recipient.session_id === fromSession) {
      return { ok: false, error: "You cannot message yourself." };
    }
    // Acceptance ceiling, checked before any split: the whole body is
    // capped in characters so a runaway sender cannot flood the inbox with
    // parts. The attempted count rides the error so a caller can split
    // deterministically instead of bisecting.
    if (trimmed.length > CHAT_MAX_BODY_CHARS) {
      return {
        ok: false,
        error: `Message too long: attempted ${trimmed.length} characters (max ${CHAT_MAX_BODY_CHARS}). Split the content across several messages.`,
      };
    }
    const parts = splitChatBody(trimmed);
    let deduped = false;
    // One transaction: the whole batch lands or none of it - a crash
    // mid-insert cannot deliver a partial message.
    this.#db.transaction(() => {
      // The batch's signature is its rows: the transactional insert makes
      // the parts all-or-nothing, and the dedupe condition is READ STATE -
      // any UNREAD part from a prior identical batch suppresses the retry
      // (idempotent even while the recipient is mid-read), while a fully
      // read batch lets an intentional repeat deliver. Checking parts
      // rather than only the first also keeps two identical chunks inside
      // one body from suppressing each other.
      if (this.#isRecentDuplicate(fromSession, recipient.session_id, parts, 0)) {
        deduped = true;
        return;
      }
      for (const part of parts) {
        // The name columns are load-bearing, not a convenience: they are
        // the row's permanent record of who sent what (handles are never
        // reissued, so a send-time snapshot is correct forever). Every
        // message-insert path must populate them - a path that omits them
        // mints legacy-style rows whose departed sender renders as
        // "unknown".
        this.#db.run(
          "INSERT INTO chat_messages (from_session, to_session, body, created_at, via_broadcast, from_name, to_name) VALUES (?, ?, ?, ?, 0, ?, ?)",
          [fromSession, recipient.session_id, part, nowIso(), sender.name, recipient.name],
        );
      }
    })();
    return {
      ok: true,
      recipient: { session_id: recipient.session_id, name: recipient.name },
      parts: parts.length,
      ...(deduped ? { deduped: true } : {}),
    };
  }

  /**
   * Posts a message to every other registered session at once. A
   * broadcast IS a wake event (Jeff's ruling, December 2026), so the
   * audience is the wakeable set: opencode rows deliver only when OPEN -
   * a fresh heartbeat AND a tab open right now - and the recipient count
   * covers only those rows. A RECENT row (fresh heartbeat, no open tab)
   * is not reliably wakeable - the wake can be swallowed without a tab
   * to receive it, so the fan-out would spend a model turn on a delivery
   * that likely never runs - and a STALE row's harness has stopped, so
   * nothing is queued for it either (not even a resumable one: queued
   * mail for a session that may never run again is exactly the
   * days-later noise this filter exists to prevent). MCP rows keep
   * their delivery - they read mail at their next prompt, so no wake is
   * swallowed - and are stamped kind "mcp" so the report can count them
   * separately from the wakeable set. Every skip is listed by name in
   * `skipped` so the caller can see who was left out and why. Each
   * recipient gets its own inbox row per part, so the existing wake
   * machinery (grouping, gating, rate cap) treats the broadcast as
   * ordinary per-recipient mail. An oversized body is auto-split
   * (splitChatBody) and every recipient gets every part inside the same
   * single transaction; `parts` reports how many rows each recipient
   * received.
   */
  broadcast(
    fromSession: string,
    body: string,
    openTabs?: ReadonlySet<string>,
    projects?: string[],
  ): BroadcastResult | { ok: false; error: string } {
    const sender = this.#find(fromSession);
    if (!sender) return { ok: false, error: "You are not registered - call chat_register first." };
    return this.#fanOut(
      { sessionID: fromSession, name: sender.name },
      body,
      { openTabs, requireOpen: true, ...(projects && projects.length > 0 ? { projects } : {}) },
    );
  }

  /**
   * Posts a message from OUTSIDE any chat session - the human user
   * speaking from a terminal (`thatch chat broadcast`). The sender is a
   * sentinel (CHAT_CLI_SENDER, never a registered row) carrying an
   * explicit from_name, so no registration exists to look up or spoof.
   * The write itself performs no wake and stamps no delivered_at: the
   * ordinary poller then delivers the rows (ChatPoller's sender-kind
   * wake gate: user-voiced batches wake open-tab sessions immediately,
   * and closed-tab sessions exactly once - the batch's first delivery),
   * and RECENT opencode rows (fresh heartbeat, tab closed) that miss
   * the single nudge and MCP rows read their mail at the next prompt.
   * requireOpen is false - the CLI has no tab signal, and a delivery
   * that waits for the next prompt needs none. The DEFAULT audience is
   * ACTIVE only (open-tab opencode rows plus mcp rows): closed-tab and
   * stale rows are excluded unless the caller's flags include them.
   * With includeStale, STALE rows split on the resumability check: a
   * row the host session database still knows is resumable and
   * receives a queued row for its next run, and a row opencode has
   * forgotten is skipped and reported - a dead host never reads the
   * mail.
   * `projects` (exact whole-value matches against the registered
   * project) narrows the fan-out; rows outside the filter - including
   * rows with no project at all - land in the `outOfScope` bucket so
   * the caller's report shows the omission instead of hiding it.
   * `includeClosed` and `includeStale` gate the two non-active
   * audience classes (the CLI's --closed / --stale flags): by default
   * the CLI audience is ACTIVE only - open-tab opencode rows and mcp
   * rows - and closed-tab and stale rows are skipped with the
   * flag-hinted reasons. The stale resumability consult only runs
   * when the stale class is actually in the audience. `openTabs` is
   * the caller's open-tab signal (production: the same
   * src/tab-state.ts reader the roster uses); without it every fresh
   * opencode row counts as closed-tab, so a no-signal caller's default
   * audience is mcp rows only.
   * `senderName` is sanitized (sanitizeCliSenderName) and then refused
   * if it case-insensitively matches a registered session's name: a CLI
   * message must never be mistaken for a member of the directory.
   */
  broadcastFromUser(
    body: string,
    opts: { projects?: string[]; senderName: string; includeClosed?: boolean; includeStale?: boolean; openTabs?: ReadonlySet<string> },
  ): BroadcastResult | { ok: false; error: string } {
    const senderName = sanitizeCliSenderName(opts.senderName);
    const clash = this.#findByName(senderName);
    if (clash) {
      return {
        ok: false,
        error: `Sender name "${senderName}" is already a registered chat session's name - refusing to broadcast as a directory member.`,
      };
    }
    return this.#fanOut(
      { sessionID: CHAT_CLI_SENDER, name: senderName },
      body,
      {
        projects: opts.projects,
        requireOpen: false,
        includeClosed: opts.includeClosed,
        includeStale: opts.includeStale,
        openTabs: opts.openTabs,
      },
    );
  }

  /**
   * The shared fan-out core behind broadcast() (registered senders,
   * wakeable-set audience) and broadcastFromUser() (sentinel sender,
   * flag-gated audience): one acceptance ceiling, one split, ONE
   * transaction, per-recipient dedupe, and the skip classes. The agent
   * path (requireOpen) delivers only OPEN opencode rows - a broadcast
   * IS a wake event (Jeff's ruling, December 2026), so RECENT rows
   * (wake not reliably deliverable) and STALE rows (harness stopped;
   * nothing queued, not even resumable ones) never receive, and the
   * wakeable count covers open rows only. Stale opencode rows split on
   * the constructor's resumability check ONLY on the CLI path
   * (includeStale, the --stale flag): a session the host session
   * database still knows is resumable and receives a queued row (no
   * wake - the mail is there when its harness returns), while a
   * session opencode has forgotten is dead and is skipped. The project
   * filter runs FIRST so out-of-scope rows never appear in `skipped` -
   * the caller asked to narrow the audience, not to hear about everyone
   * it excluded. Recipients/skips carry the row's project so a caller
   * can render per-project delivery lines.
   */
  #fanOut(
    sender: { sessionID: string; name: string },
    body: string,
    opts: { openTabs?: ReadonlySet<string>; requireOpen: boolean; projects?: string[]; includeClosed?: boolean; includeStale?: boolean },
  ): BroadcastResult | { ok: false; error: string } {
    const trimmed = body.trim();
    if (!trimmed) return { ok: false, error: `Message body cannot be empty (attempted ${body.length} characters).` };
    // Same acceptance ceiling as send() - a broadcast fans out to every
    // live session, so the cap matters even more here.
    if (trimmed.length > CHAT_MAX_BODY_CHARS) {
      return {
        ok: false,
        error: `Message too long: attempted ${trimmed.length} characters (max ${CHAT_MAX_BODY_CHARS}). Split the content across several messages.`,
      };
    }
    const parts = splitChatBody(trimmed);
    // No provider = no tab signal: every fresh opencode row degrades to
    // RECENT (honest - an unknown tab state never reads as open).
    const open = opts.openTabs ?? new Set<string>();
    const requireOpen = opts.requireOpen;
    // Audience gates for the two non-active classes. Both default to
    // false; the agent tool path passes includeStale: true explicitly
    // (its shipped audience always consulted and queued resumable
    // stale rows), while the CLI gates each class behind its flag.
    const includeClosed = opts.includeClosed ?? false;
    const includeStale = opts.includeStale ?? false;
    const projects = opts.projects;
    const recipients: BroadcastDelivery[] = [];
    const skipped: BroadcastSkip[] = [];
    const outOfScope: BroadcastRecipient[] = [];
    let deduped = 0;
    // One roster snapshot feeds both the resumability scan and the loop,
    // so the classification and the writes cannot disagree about who was
    // registered. The scan batches every in-scope stale opencode row into
    // ONE host-db consult (the CHAT_DIRECTORY_REVERIFY point lookup) -
    // a per-row consult would re-open opencode.db once per stale row, and
    // a fleet-scale broadcast hits hundreds of them.
    const rows = this.list();
    let resumable = new Set<string>();
    if (includeStale && this.#resumableSessions) {
      const staleInScope = rows.filter(
        (row) =>
          row.session_id !== sender.sessionID &&
          row.host_kind === "opencode" &&
          isStale(row) &&
          (!projects || (row.project !== null && projects.includes(row.project))),
      );
      if (staleInScope.length > 0) resumable = this.#resumableSessions(staleInScope.map((r) => r.session_id));
    }
    // Parented-Task-tool-child consult, ONE batched call per broadcast
    // over every in-scope opencode-kind row. Unlike the stale scan above,
    // this must cover FRESH rows too: sub-agent corpse rows kept in a
    // hosted set are heartbeated fresh forever, and they are exactly the
    // rows that must not receive mail. (Every row minted today carries
    // auto=1 - register() marks them all - so no separate auto filter
    // exists at this layer; the sweep's cleanup filters auto=1 in SQL.) A
    // null consult (unreadable host db) skips nothing - verification only
    // narrows.
    let parented = new Set<string>();
    if (this.#parentedSessions) {
      const candidates = rows.filter(
        (row) =>
          row.session_id !== sender.sessionID &&
          row.host_kind === "opencode" &&
          (!projects || (row.project !== null && projects.includes(row.project))),
      );
      if (candidates.length > 0) {
        const consult = this.#parentedSessions(candidates.map((r) => r.session_id));
        if (consult) parented = consult;
      }
    }
    // One transaction: a crash mid-loop rolls the whole fan-out back
    // instead of leaving a partial broadcast where some recipients got the
    // message and others silently did not.
    this.#db.transaction(() => {
      for (const row of rows) {
        if (row.session_id === sender.sessionID) continue;
        // Project filter before any skip classification: an
        // out-of-scope row (no project at all included) is an audience
        // narrowing, not a delivery failure, and must not be reported
        // as skipped.
        if (projects && !(row.project !== null && projects.includes(row.project))) {
          outOfScope.push({ name: row.name, project: row.project });
          continue;
        }
        // Skip classes for opencode rows. PARENTED rows (Task-tool
        // sub-agents) skip first - see the check below. The agent path
        // (requireOpen) delivers OPEN rows only: a broadcast IS a wake
        // event (Jeff's ruling, December 2026), so a fresh row without a
        // tab is skipped - the wake is not guaranteed to run a turn -
        // and a STALE row is skipped in every case (the CLI's default
        // audience and the agent path agree here; --stale is the one
        // door back in, and it is the CLI's). The gated exclusions carry
        // their own skip reasons so the report can name the flag that
        // includes each bucket. When the stale class IS included it
        // splits on the resumability scan - a session the host db still
        // knows receives a queued row (no wake; it reads the mail when
        // its harness returns), a session opencode has forgotten is dead
        // and never reads the mail. An mcp row between turns reads its
        // mail at the next prompt, so it always receives - even a stale
        // one, whose mail-check still fires at its next prompt.
        if (row.host_kind === "opencode") {
          // Parented sub-agent check BEFORE the stale/fresh split: a
          // Task-tool child has no chat tool surface, so it can never
          // drain an inbox - queued-or-not, fresh-or-stale, the wake
          // would be a wasted turn. This shifts a stale corpse from the
          // "stale (default)" bucket to the per-project "sub-agent" line
          // by design.
          if (parented.has(row.session_id)) {
            skipped.push({ name: row.name, project: row.project, reason: "sub-agent" });
            continue;
          }
          if (isStale(row)) {
            if (!includeStale) {
              skipped.push({ name: row.name, project: row.project, reason: "stale (default)" });
              continue;
            }
            if (!resumable.has(row.session_id)) {
              skipped.push({ name: row.name, project: row.project, reason: "stale" });
              continue;
            }
          } else if (!open.has(row.session_id)) {
            if (requireOpen) {
              skipped.push({ name: row.name, project: row.project, reason: "no open tab" });
              continue;
            }
            if (!includeClosed) {
              skipped.push({ name: row.name, project: row.project, reason: "closed tab" });
              continue;
            }
          }
        }
        // A retried broadcast counts as delivered (the original batch
        // stands) - the recipient list stays complete either way. Same
        // read-state rule as send(): any unread part from the prior batch
        // suppresses the retry for THIS recipient; a fully read batch
        // delivers again.
        if (this.#isRecentDuplicate(sender.sessionID, row.session_id, parts, 1)) {
          deduped++;
          recipients.push({ name: row.name, project: row.project, kind: row.host_kind === "mcp" ? "mcp" : "open" });
          continue;
        }
        for (const part of parts) {
          // Same name-snapshot contract as send() above: every
          // message-insert path populates from_name/to_name - the row's
          // permanent record of its participants. For the sentinel
          // sender the from_name is the CLI-derived user label, the
          // only identity a CLI row will ever have.
          this.#db.run(
            "INSERT INTO chat_messages (from_session, to_session, body, created_at, via_broadcast, from_name, to_name) VALUES (?, ?, ?, ?, 1, ?, ?)",
            [sender.sessionID, row.session_id, part, nowIso(), sender.name, row.name],
          );
        }
        recipients.push({ name: row.name, project: row.project, kind: row.host_kind === "mcp" ? "mcp" : "open" });
      }
    })();
    return { ok: true, senderName: sender.name, recipients, skipped, outOfScope, deduped, parts: parts.length };
  }

  /**
   * True when an UNREAD row from a prior send still exists inside the
   * dedupe window - the signature of a client-side retry of a send that
   * actually committed. The condition is READ STATE, not just recency:
   * identical content is a duplicate only while the recipient has not
   * consumed it (the mail is there; a retry adds nothing). Once every
   * matching row was read, the same body delivers again - presumptively an
   * intentional resend after the first was consumed ("ok" said twice on
   * purpose). For a split batch, `bodies` is every part and ANY unread
   * part suppresses the retry: idempotent even while the recipient is
   * mid-read (the poller keeps nudging the unread parts), and only a fully
   * read batch lets an identical repeat through. Timestamps are
   * second-resolution ISO (nowIso's format), so string comparison works.
   */
  #isRecentDuplicate(fromSession: string, toSession: string, bodies: string[], viaBroadcast: 0 | 1): boolean {
    const cutoff = new Date(Date.now() - CHAT_DEDUPE_WINDOW_MS).toISOString().replace(/\.\d{3}Z$/, "Z");
    const marks = bodies.map(() => "?").join(",");
    // The sqlite layer's .get() returns null (not undefined) when no row matches -
    // a truthiness check, not an identity check, or every send dedupes.
    return (
      this.#db
        .query(
          `SELECT 1 AS hit FROM chat_messages
           WHERE from_session = ? AND to_session = ? AND via_broadcast = ?
             AND body IN (${marks}) AND read_at IS NULL AND created_at >= ?
           LIMIT 1`,
        )
        .get(fromSession, toSession, viaBroadcast, ...bodies, cutoff) != null
    );
  }

  /**
   * Drains the calling session's inbox: returns unread messages oldest-first
   * and stamps exactly those rows read. The stamp is scoped to the selected
   * ids, not re-derived - a message arriving from another process between
   * the SELECT and the UPDATE must stay unread so the poller re-nudges it;
   * an unscoped stamp would swallow it silently.
   */
  read(sessionID: string): ChatInboxItem[] {
    const rows = this.#db
      .query(
        `SELECT m.id, m.from_session, COALESCE(m.from_name, s.name) AS from_name, m.body, m.created_at
         FROM chat_messages m
         LEFT JOIN chat_sessions s ON s.session_id = m.from_session
         WHERE m.to_session = ? AND m.read_at IS NULL
         ORDER BY m.id`,
      )
      .all(sessionID) as any[];
    if (rows.length === 0) return [];
    const marks = rows.map(() => "?").join(",");
    this.#db.run(`UPDATE chat_messages SET read_at = ? WHERE id IN (${marks})`, [
      nowIso(),
      ...rows.map((r) => r.id),
    ]);
    return rows.map((r) => ({
      id: r.id,
      from_session: r.from_session,
      from_name: r.from_name ?? null,
      body: r.body,
      created_at: r.created_at,
    }));
  }

  /** Unread message count for a session, for chat_list's self row. */
  unreadCount(sessionID: string): number {
    const row = this.#db
      .query("SELECT COUNT(*) AS n FROM chat_messages WHERE to_session = ? AND read_at IS NULL")
      .get(sessionID) as any;
    return row.n;
  }

  /**
   * One message from the caller's mailbox by row id - the paging path
   * behind chat_read's message/offset arguments. Scoped to the caller:
   * a session cannot page another session's mail. Deliberately NO read
   * stamp and no unread filter - paging works on read or unread rows and
   * is side-effect-free; only the drain marks mail read.
   */
  messageById(sessionID: string, id: number): ChatInboxItem | null {
    const r = this.#db
      .query(
        `SELECT m.id, m.from_session, COALESCE(m.from_name, s.name) AS from_name, m.body, m.created_at
         FROM chat_messages m
         LEFT JOIN chat_sessions s ON s.session_id = m.from_session
         WHERE m.id = ? AND m.to_session = ?`,
      )
      .get(id, sessionID) as any;
    return r
      ? {
          id: r.id,
          from_session: r.from_session,
          from_name: r.from_name ?? null,
          body: r.body,
          created_at: r.created_at,
        }
      : null;
  }

  /**
   * Records (or refreshes) the hook-parent-process -> session mapping: the
   * identity anchor that closes the caller-claimed `as` hole on Claude Code.
   * Hooks receive the true session id from the host and run as children of
   * the same Claude Code process that spawned the MCP server, so the server
   * can resolve its own parent pid against this mapping - a fact the model
   * cannot influence. Recorded only from payloads that carried Claude Code's
   * `session_id`; Cursor's hooks come from a shared extension host with
   * per-workspace MCP servers, so ppid is ambiguous there and `as` stays the
   * identity source.
   */
  recordHostPid(ppid: number, sessionID: string): void {
    this.#db.run(
      `INSERT INTO chat_host_pids (ppid, session_id, seen_at) VALUES (?, ?, ?)
       ON CONFLICT(ppid) DO UPDATE SET session_id = excluded.session_id, seen_at = excluded.seen_at`,
      [ppid, sessionID, nowIso()],
    );
  }

  /**
   * Resolves a host process id to a chat session id, when a hook recorded
   * the mapping recently and the session still exists in the directory.
   * Freshness bounds the pid-reuse hazard: a dead host's pid can be
   * reassigned by the OS, and a stale mapping must not hand the new
   * occupant the old conversation's identity.
   */
  findSessionByHostPid(ppid: number, maxAgeSeconds: number): string | null {
    const cutoff = isoMinutesAgo(Math.ceil(maxAgeSeconds / 60));
    const row = this.#db
      .query(
        `SELECT p.session_id FROM chat_host_pids p
         JOIN chat_sessions s ON s.session_id = p.session_id
         WHERE p.ppid = ? AND p.seen_at >= ?`,
      )
      .get(ppid, cutoff) as { session_id: string } | null;
    return row?.session_id ?? null;
  }

  /**
   * Migrates a chat identity onto a continued session id. Claude Code forks
   * the session id on resume/fork while the conversation (name, mailbox,
   * leave state) belongs to the human-level conversation, so the old row's
   * key moves forward and everything referencing the old key follows:
   * message sender/recipient columns (no foreign keys by design - the
   * departed-sender degradation must not apply to a continued conversation),
   * hook-recorded host-pid anchors, and leave tombstones. No-op when the
   * old row does not exist.
   */
  continueSession(oldSessionID: string, newSessionID: string): void {
    if (oldSessionID === newSessionID) return;
    const row = this.#db.query("SELECT session_id FROM chat_sessions WHERE session_id = ?").get(oldSessionID);
    if (!row) return;
    this.#db.run("UPDATE chat_sessions SET session_id = ? WHERE session_id = ?", [newSessionID, oldSessionID]);
    this.#db.run("UPDATE chat_messages SET from_session = ? WHERE from_session = ?", [newSessionID, oldSessionID]);
    this.#db.run("UPDATE chat_messages SET to_session = ? WHERE to_session = ?", [newSessionID, oldSessionID]);
    this.#db.run("UPDATE chat_host_pids SET session_id = ? WHERE session_id = ?", [newSessionID, oldSessionID]);
    this.#db.run("UPDATE chat_leave_tombstones SET session_id = ? WHERE session_id = ?", [newSessionID, oldSessionID]);
  }

  /**
   * The caller's mailbox summary for chat_status: whether a directory row
   * exists, pending/total counts, and the newest message the caller has
   * already read. Touches last_seen on use. An unregistered caller gets
   * registered: false - the explicit, quiet answer that replaces any nudge.
   */
  status(
    sessionID: string,
  ): { registered: true; name: string; pending: number; total: number; lastRead: { id: number; from_session: string; from_name: string | null; read_at: string } | null } | { registered: false } {
    const row = this.#find(sessionID);
    if (!row) return { registered: false };
    this.#touch(sessionID);
    const counts = this.#db
      .query(
        `SELECT COUNT(*) AS total, SUM(CASE WHEN read_at IS NULL THEN 1 ELSE 0 END) AS pending
         FROM chat_messages WHERE to_session = ?`,
      )
      .get(sessionID) as any;
    // Same name resolution as read(): the sender's send-time name snapshot,
    // falling back to the live roster row. from_session rides along so the
    // tool text can render the departed-sender fallback for a null name.
    const lastRead = this.#db
      .query(
        `SELECT m.id, m.from_session, COALESCE(m.from_name, s.name) AS from_name, m.read_at
         FROM chat_messages m
         LEFT JOIN chat_sessions s ON s.session_id = m.from_session
         WHERE m.to_session = ? AND m.read_at IS NOT NULL
         ORDER BY m.id DESC LIMIT 1`,
      )
      .get(sessionID) as any;
    return {
      registered: true,
      name: row.name,
      pending: counts.pending ?? 0,
      total: counts.total ?? 0,
      lastRead: lastRead
        ? { id: lastRead.id, from_session: lastRead.from_session, from_name: lastRead.from_name ?? null, read_at: lastRead.read_at }
        : null,
    };
  }

  /**
   * Pending-mail summary for the hook channel (flush-tools / reminder):
   * every registered session in the project with unread mail, with its
   * display name and unread count. The hook prints this only when
   * non-empty, and names the addressee - a session that never registered
   * never sees a chat line at all.
   */
  pendingByProject(project: string): Array<{ name: string; pending: number }> {
    return (
      this.#db
        .query(
          `SELECT cs.name AS name, COUNT(*) AS pending
           FROM chat_messages m
           JOIN chat_sessions cs ON cs.session_id = m.to_session
           WHERE m.read_at IS NULL AND cs.project = ?
           GROUP BY cs.name
           ORDER BY cs.name`,
        )
        .all(project) as any[]
    ).map((r) => ({ name: r.name, pending: r.pending }));
  }

  /** Refreshes last_seen for the given sessions - the heartbeat that keeps
   *  them out of the stale section. Sessions that never registered are absent from
   *  chat_sessions, so the UPDATE is a no-op for them - no filtering needed
   *  on the caller's side. */
  heartbeat(sessionIDs: string[]): void {
    if (sessionIDs.length === 0) return;
    const marks = sessionIDs.map(() => "?").join(",");
    this.#db.run(`UPDATE chat_sessions SET last_seen = ? WHERE session_id IN (${marks})`, [nowIso(), ...sessionIDs]);
  }
  /**
   * The full message feed for `thatch chat tail`: every row with sender and
   * recipient display names resolved, oldest first. Each rendered name is
   * the row's send-time name snapshot when it has one (immutable - names
   * are never reused). Rows written before the snapshot columns existed
   * have a NULL snapshot; rendering falls back to the live roster join for
   * them, and only a departed participant with no snapshot degrades to the
   * unknown-departed fallback. The CLI diffs consecutive feed snapshots to
   * emit sent and read events; the table is machine-scale, so a full scan
   * per poll is cheap.
   */
  messageFeed(): Array<{
    id: number;
    from: string | null;
    to: string | null;
    fromTopic: string | null;
    toTopic: string | null;
    viaBroadcast: boolean;
    body: string;
    created_at: string;
    read_at: string | null;
  }> {
    return (
      this.#db
        .query(
          `SELECT m.id, m.from_session, m.to_session, COALESCE(m.from_name, fs.name) AS from_name, COALESCE(m.to_name, ts.name) AS to_name, fs.topic AS from_topic, ts.topic AS to_topic, m.via_broadcast, m.body, m.created_at, m.read_at
           FROM chat_messages m
           LEFT JOIN chat_sessions fs ON fs.session_id = m.from_session
           LEFT JOIN chat_sessions ts ON ts.session_id = m.to_session
           ORDER BY m.id`,
        )
        .all() as any[]
    ).map((r) => ({
      id: r.id,
      from: renderChatParticipant(r.from_name, r.from_session),
      to: renderChatParticipant(r.to_name, r.to_session),
      fromTopic: r.from_topic ?? null,
      toTopic: r.to_topic ?? null,
      viaBroadcast: r.via_broadcast === 1,
      body: r.body,
      created_at: r.created_at,
      read_at: r.read_at ?? null,
    }));
  }

  /**
   * Messages that need a wake prompt for the given sessions: unread and
   * either never delivered, or delivered so long ago that a re-nudge is due.
   * Only registered recipients are selected - unregistering must stop wake
   * prompts for kept-but-unread mail, which is exactly what the
   * chat_unregister tool promises. The cutoff is passed by the poller (its
   * renudge window, as an ISO timestamp); delivered_at comparison is string
   * comparison, which works because every timestamp in these tables uses
   * the same second-resolution format.
   */
  pendingNotifications(sessionIDs: string[], renudgeCutoff: string): ChatNotificationRow[] {
    if (sessionIDs.length === 0) return [];
    const marks = sessionIDs.map(() => "?").join(",");
    return (
      this.#db
        .query(
          `SELECT m.id, m.to_session, m.from_session, COALESCE(m.from_name, s.name) AS from_name, m.delivered_at
           FROM chat_messages m
           LEFT JOIN chat_sessions s ON s.session_id = m.from_session
           WHERE m.read_at IS NULL
             AND m.to_session IN (${marks})
             AND (m.delivered_at IS NULL OR m.delivered_at <= ?)
             AND EXISTS (SELECT 1 FROM chat_sessions cs WHERE cs.session_id = m.to_session)
           ORDER BY m.id`,
        )
        .all(...sessionIDs, renudgeCutoff) as any[]
    ).map((r) => ({
      id: r.id,
      to_session: r.to_session,
      from_session: r.from_session,
      from_name: r.from_name ?? null,
      delivered_at: r.delivered_at ?? null,
    }));
  }

  /** Stamps delivered_at on the given messages. Called after a wake prompt
   *  was accepted; re-stamping on later nudges resets the re-nudge timer. */
  markDelivered(ids: number[]): void {
    if (ids.length === 0) return;
    const marks = ids.map(() => "?").join(",");
    this.#db.run(`UPDATE chat_messages SET delivered_at = ? WHERE id IN (${marks})`, [nowIso(), ...ids]);
  }

  // Wake-budget accounting. One chat_wakes row per wake PROMPT sent to a
  // recipient (never per message), written at send time in the poller so a
  // failed delivered_at stamp cannot turn the cap into an uncounted
  // re-delivery loop. The DB (not process memory) holds the budget so every
  // host process - including chat_send's MCP process - reads the same
  // number, and a plugin reload no longer resets it.

  /** Records one wake prompt sent to the recipient, at send time. */
  recordWake(toSession: string): void {
    this.#db.run("INSERT INTO chat_wakes (to_session, at) VALUES (?, ?)", [toSession, nowIso()]);
  }

  /** Wake prompts sent to the recipient within the rolling window ending at
   *  the cutoff (the poller passes one hour). */
  wakeCount(toSession: string, cutoff: string): number {
    const row = this.#db
      .query("SELECT COUNT(*) AS n FROM chat_wakes WHERE to_session = ? AND at > ?")
      .get(toSession, cutoff) as { n: number };
    return row.n;
  }

  /** Oldest wake prompt still inside the window, for the renewal-time note
   *  in chat_send. Null when the budget has no entries in the window. */
  wakeOldest(toSession: string, cutoff: string): string | null {
    const row = this.#db
      .query("SELECT MIN(at) AS oldest FROM chat_wakes WHERE to_session = ? AND at > ?")
      .get(toSession, cutoff) as { oldest: string | null };
    return row.oldest ?? null;
  }

  /** Drops wake rows fully outside the budget window; the hourly sweep
   *  calls this so the table stays a rolling hour, not a history. */
  pruneWakes(cutoff: string): void {
    this.#db.run("DELETE FROM chat_wakes WHERE at <= ?", [cutoff]);
  }

  #find(sessionID: string): ChatSessionRow | null {
    const row = this.#db
      .query("SELECT session_id, name, topic, project, host_kind, registered_at, last_seen, worktree FROM chat_sessions WHERE session_id = ?")
      .get(sessionID) as any;
    return row ? rowFromSession(row) : null;
  }

  #findByName(name: string): ChatSessionRow | null {
    const row = this.#db
      .query("SELECT session_id, name, topic, project, host_kind, registered_at, last_seen, worktree FROM chat_sessions WHERE name = ? COLLATE NOCASE")
      .get(name) as any;
    return row ? rowFromSession(row) : null;
  }

  #touch(sessionID: string): void {
    this.#db.run("UPDATE chat_sessions SET last_seen = ? WHERE session_id = ?", [nowIso(), sessionID]);
  }

  /** Collapses whitespace runs (topics must stay one roster line) and caps
   *  the length. The null/empty distinction is load-bearing: null means
   *  "omit on re-register, keep the existing topic", while empty or
   *  whitespace-only means "clear it" - so this never turns one into the
   *  other. Oversized topics are capped, never an error: a topic is
   *  advisory. */
  #cleanTopic(topic: string | null): string | null {
    if (topic === null) return null;
    return topic.replace(/\s+/g, " ").trim().slice(0, MAX_TOPIC_LEN);
  }

  /**
   * The leave-tombstone gate, applied on both register() paths (existing
   * row and fresh mint). Policy: an opencode registration is the plugin's
   * auto-registration, so a tombstone suppresses it outright - the in-
   * flight IIFE whose session was deleted mid-await lands here and stops
   * instead of resurrecting a dead session as a roster corpse. An MCP
   * registration over the hook-anchored ID is a genuine rejoin (the
   * derived session ID matches the tombstone), so the gate clears it and
   * lets the registration proceed. Defense in depth: no current
   * production caller reaches the MCP branch with a tombstoned ID (the
   * tool's rejoin clears at its own layer first); uc-102 pins the DB
   * contract. Reason-blind by design: the restore-rejoin paths clear
   * rejoinable tombstones at their call sites (clearRejoinableTombstone),
   * never here - this gate is the in-flight-race and deleted-zombie
   * backstop. Returns the failure result when the gate refuses, or null
   * to proceed.
   */
  #tombstoneGate(sessionID: string, kind: ChatHostKind): { ok: false; error: string } | null {
    if (!this.hasLeaveTombstone(sessionID)) return null;
    if (kind === "opencode") {
      return { ok: false, error: "leave tombstone active" };
    }
    this.clearLeaveTombstone(sessionID);
    return null;
  }

  /**
   * Atomically draws the next counter value for a name base: the INSERT
   * ... ON CONFLICT upsert seeds the counter at 0xA0002 on first draw,
   * clamps a legacy counter up to that floor, and increments it on every
   * later draw, returning the drawn value in one
   * statement - two processes racing the same base can never draw the same
   * number. Counters only ever move up (prune included), which is what
   * makes assigned handles immortal.
   *
   * The drawn value renders as 5-char lowercase hex. The stored seed is
   * 0xA0002 and the first drawn value is 0xA0001 (the stored value is one
   * ahead of the handed-out value), so every five-character suffix begins
   * with a letter. Suffixes from before the switch were decimal digits, so
   * a hex suffix
   * can never equal a retired decimal one - a new registration cannot
   * reissue a retired handle and silently take over its persisted name
   * claim. A base whose counter is still decimal jumps to the floor on
   * its first draw after the switch: the largest decimal counter was
   * about 100k, far below 0xA0002, so the draw needs no migration code
   * and never reads history.
   */
  #bumpCounter(base: string): number {
    const row = this.#db
      .query(
        "INSERT INTO chat_name_counters (base, next) VALUES (?, 0xA0002) ON CONFLICT(base) DO UPDATE SET next = max(next + 1, 0xA0002) RETURNING next - 1 AS drawn",
      )
      .get(base) as { drawn: number };
    return row.drawn;
  }

  /**
   * INSERTs a directory row as auto=1 (the only rows this class mints;
   * auto=0 rows are legacy data). Constraint violations are translated
   * into structured outcomes rather than raw SQLite errors: a UNIQUE hit
   * on name means the counter draw collided with a legacy row holding that
   * exact name (the caller bumps and retries), and a PK hit on session_id
   * means the session row already exists (a concurrent registration won
   * the race).
   */
  #insertSession(
    sessionID: string,
    name: string,
    project: string | null,
    topic: string | null,
    kind: ChatHostKind,
    worktree: ChatWorktreeKind,
  ): { ok: true; topic: string | null } | { ok: false; reason: "name-taken" | "already-registered" } {
    try {
      this.#db.run(
        "INSERT INTO chat_sessions (session_id, name, topic, project, host_kind, registered_at, last_seen, auto, worktree) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)",
        [sessionID, name, topic, project, kind, nowIso(), nowIso(), worktree ?? ""],
      );
      return { ok: true, topic };
    } catch (err) {
      if (!this.#isConstraintError(err)) throw err;
      const msg = String((err as any)?.message ?? err);
      return msg.includes("chat_sessions.name")
        ? { ok: false, reason: "name-taken" }
        : { ok: false, reason: "already-registered" };
    }
  }

  #isConstraintError(err: unknown): boolean {
    return String((err as any)?.code ?? err).includes("CONSTRAINT");
  }

  /**
   * Records a handle claim (name + suffix -> owning session id). A plain
   * INSERT, never an upsert: a name conflict means a claim row already
   * binds this exact handle to another session, and upserting would
   * silently reassign it. On conflict the standing claim is left untouched
   * and the caller's leave proceeds without a claim - the session's rejoin
   * then draws a fresh counter value, which the register path already
   * retries.
   * Defense in depth: the letter-initial floor makes a conflict between
   * two sessions nearly impossible. A conflict can still happen when the
   * same session re-records its own claim. In that case the row is already
   * correct, so leaving it is right.
   */
  #recordNameClaim(name: string, sessionID: string): void {
    try {
      this.#db.run("INSERT INTO chat_name_claims (name, session_id) VALUES (?, ?)", [name, sessionID]);
    } catch (err) {
      if (!this.#isConstraintError(err)) throw err;
    }
  }
}

function rowFromSession(r: any): ChatSessionRow {
  return {
    session_id: r.session_id,
    name: r.name,
    // An empty-string topic (explicit clear) reads back as no topic, so the
    // API never leaks the sentinel.
    topic: r.topic || null,
    host_kind: r.host_kind === "mcp" ? "mcp" : "opencode",
    project: r.project,
    registered_at: r.registered_at,
    last_seen: r.last_seen,
    // Pre-migration rows carry the empty-string default; read back as
    // undetected so the roster omits the token instead of printing a blank.
    worktree: r.worktree === "root" || r.worktree === "worktree" ? r.worktree : null,
  };
}

/**
 * Renders a chat participant for user-visible surfaces (wake prompts, the
 * tail feed, chat_read). Callers pass a name they already resolved: the
 * message row's send-time snapshot, else the live roster name. When no
 * name resolves (a departed sender on a legacy pre-snapshot row), this
 * renders the shared unknown-departed string:
 * "unknown (ses_xxxxxxxxxxxx, departed)". One helper because
 * the exact string is a cross-surface convention - a reword here
 * must reach every surface or the reader sees two names for the same
 * condition.
 */
export function renderChatParticipant(name: string | null, sessionID: string | null | undefined): string {
  if (name) return name;
  return `unknown (${String(sessionID ?? "").slice(0, 12)}, departed)`;
}

// ---------------------------------------------------------------------------
// Tail events (pure logic behind `thatch chat tail`)
// ---------------------------------------------------------------------------

/**
 * One line of the `thatch chat tail` event log. Sending a message and
 * reading it are two events, each on its own line, linked by `id` (the
 * message row id). Broadcast fan-out is one message row per recipient, so
 * a broadcast to N sessions is N sent events with `broadcast: true`, each
 * naming its real recipient and tracking its own read. Timestamps are the
 * database's ISO-8601 UTC strings, untouched.
 */
export type ChatTailEvent =
  | {
      event: "sent";
      at: string;
      id: number;
      from: string;
      from_topic: string | null;
      to: string;
      to_topic: string | null;
      broadcast: boolean;
      body: string;
    }
  | { event: "read"; at: string; id: number; reader: string; reader_topic: string | null; from: string; from_topic: string | null };

/** One message row as the tail diff consumes it. */
export interface ChatTailRow {
  id: number;
  from: string | null;
  to: string | null;
  fromTopic: string | null;
  toTopic: string | null;
  viaBroadcast: boolean;
  body: string;
  created_at: string;
  read_at: string | null;
}

/**
 * Diffs one feed snapshot against the previous one, emitting sent events
 * for rows the poller has not seen and read events for rows whose read_at
 * appeared since the last poll. Pure: the caller owns the state map (start
 * empty for a fresh tail) and updates it from the returned state. A message
 * inserted and read between two polls emits only its sent line - the sent
 * event is the primary record, and the read of a message nobody saw as sent
 * adds nothing.
 */
export function chatTailDiff(
  prev: Map<number, string | null>,
  rows: Array<ChatTailRow>,
): { events: ChatTailEvent[]; state: Map<number, string | null> } {
  const events: ChatTailEvent[] = [];
  for (const r of rows) {
    const isNew = !prev.has(r.id);
    if (isNew) {
      events.push({
        event: "sent",
        at: r.created_at,
        id: r.id,
        from: r.from ?? "unknown",
        from_topic: r.fromTopic,
        to: r.to ?? "unknown",
        to_topic: r.toTopic,
        broadcast: r.viaBroadcast,
        body: r.body,
      });
    } else {
      const prevRead = prev.get(r.id) ?? null;
      if (r.read_at !== null && prevRead === null) {
        events.push({
          event: "read",
          at: r.read_at,
          id: r.id,
          reader: r.to ?? "unknown",
          reader_topic: r.toTopic,
          from: r.from ?? "unknown",
          from_topic: r.fromTopic,
        });
      }
    }
    prev.set(r.id, r.read_at);
  }
  return { events, state: prev };
}

/**
 * The default number of backlog messages `thatch chat tail` prints before
 * follow mode takes over. The message table is machine-scale but the
 * history still grows forever, so an unbounded default would dump the
 * entire database on every run.
 */
export const CHAT_TAIL_DEFAULT_LIMIT = 20;

/**
 * Parses a tail time-bound value into epoch milliseconds, interpreted in
 * the terminal's local timezone (event timestamps print in UTC; the bounds
 * are typed by a human at a terminal, so they read as local time).
 * Accepted: "YYYY-MM-DD" (midnight) or "YYYY-MM-DD HH:MM", with either a
 * space or a T between the date and the time. The component round-trip
 * rejects impossible calendar values like 2026-09-31 and 25:99, which
 * JavaScript's Date would otherwise silently normalize.
 */
export function parseChatTimeBound(value: string, flag: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/.exec(value.trim());
  if (!m) {
    throw new Error(`${flag} expects "YYYY-MM-DD" or "YYYY-MM-DD HH:MM", got "${value}"`);
  }
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = Number(m[4] ?? 0);
  const mi = Number(m[5] ?? 0);
  const date = new Date(y, mo - 1, d, h, mi);
  // Date normalizes out-of-range components (month 13, hour 25); the
  // round-trip is the check that the value was real.
  if (!roundTrip(date, y, mo, d, h, mi)) {
    throw new Error(`${flag} is not a real date or time: "${value}"`);
  }
  return date.getTime();
}

function roundTrip(date: Date, y: number, mo: number, d: number, h: number, mi: number): boolean {
  return (
    date.getFullYear() === y &&
    date.getMonth() === mo - 1 &&
    date.getDate() === d &&
    date.getHours() === h &&
    date.getMinutes() === mi
  );
}

/**
 * Everything the tail can narrow a feed by, all ANDed together. `matches`
 * test the message body; `fromSubstr`/`toSubstr` are case-insensitive
 * substrings of the rendered participant names. A row's rendered name is
 * its send-time snapshot when it has one (rows written since the snapshot
 * columns shipped), so `--from <name>` matches a departed sender by the
 * name it sent under; only legacy rows without a snapshot can match as
 * "unknown (...)".
 * Broadcast fan-out rows carry their real recipient in `to`, so `--to
 * <name>` matches them like any direct message. `sinceMs`/`untilMs`
 * bound created_at in a since-inclusive, until-exclusive window. An empty
 * field is no constraint.
 *
 * Name inputs are stable across polls for snapshot rows: the name is
 * frozen on the row at send time, so an unregister or a later re-register
 * under a different name cannot flip which rows match. Only legacy rows (no
 * snapshot) still resolve through the live directory, and only those can
 * flip mid-follow. chatTailBacklog's full-feed state seeding is what
 * keeps such flips from resurfacing old rows as sent events; reads of
 * rows whose name stopped matching simply go quiet.
 */
export interface ChatTailFilter {
  matches: RegExp[];
  fromSubstr: string[];
  toSubstr: string[];
  sinceMs: number | null;
  untilMs: number | null;
}

/** Filters a feed snapshot down to the rows the tail should consider. */
export function filterChatTailRows(rows: Array<ChatTailRow>, filter: ChatTailFilter): Array<ChatTailRow> {
  const froms = filter.fromSubstr.map((s) => s.toLowerCase());
  const tos = filter.toSubstr.map((s) => s.toLowerCase());
  return rows.filter((r) => {
    const t = Date.parse(r.created_at);
    if (filter.sinceMs !== null && t < filter.sinceMs) return false;
    if (filter.untilMs !== null && t >= filter.untilMs) return false;
    if (!filter.matches.every((re) => re.test(r.body))) return false;
    if (froms.some((s) => !(r.from ?? "").toLowerCase().includes(s))) return false;
    if (tos.some((s) => !(r.to ?? "").toLowerCase().includes(s))) return false;
    return true;
  });
}

/**
 * Prepares the tail's first render. The diff state seeds from EVERY row in
 * the feed - filtered or not, rendered or not - for two reasons. First,
 * the limit hides messages, not history: a state seeded only from the
 * printed slice would re-emit the elided history as new sent events on
 * the first follow poll. Second, a row's rendered name is not part of the
 * diff state, so a name change can never make the tail re-emit it. Rendered
 * names can still change for legacy rows (no snapshot): a peer unregisters
 * and its history starts rendering as "unknown (... departed)", or it
 * re-registers under a new name. Seeding everything means an old row can
 * never resurface as a sent event no matter how its rendered name changes.
 * The last `limit` filtered rows (null = all) shape into sent events, plus a read
 * event for each row already read, via chatTailDiff, so event shaping
 * keeps a single source. `shown` and `elided` count MESSAGES (not
 * events: a shown message contributes one or two lines) for the CLI's
 * summary line.
 *
 * The caller must re-apply the same filter to every follow poll's feed
 * BEFORE the diff (filterChatTailRows, then chatTailDiff with the state
 * returned here). Skipping the poll filter resurrects non-matching
 * history; mutating the state between polls corrupts the read diff.
 */
export function chatTailBacklog(
  rows: Array<ChatTailRow>,
  filter: ChatTailFilter,
  limit: number | null,
): { events: ChatTailEvent[]; state: Map<number, string | null>; shown: number; elided: number } {
  const state = new Map(rows.map((r) => [r.id, r.read_at]));
  const filtered = filterChatTailRows(rows, filter);
  const shown = limit === null ? filtered : filtered.slice(-limit);
  // A snapshot has the full history of each shown message: its send, and
  // its read if read_at is set. Emit both, in time order, so `--once`
  // prints the same event log a follow would have accumulated. Reads of
  // messages the limit hid stay hidden with them.
  const events: ChatTailEvent[] = [];
  for (const r of shown) {
    events.push(...chatTailDiff(new Map(), [r]).events);
    if (r.read_at !== null) events.push(...chatTailDiff(new Map([[r.id, null]]), [r]).events);
  }
  events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || (a.event === b.event ? 0 : a.event === "sent" ? -1 : 1));
  return { events, state, shown: shown.length, elided: filtered.length - shown.length };
}

/**
 * Renders one tail event as a JSON line. Plain JSON.stringify of the event
 * object: no ANSI, no markdown rendering, no local-time conversion. The
 * tail is a log, and a log is for grep and jq; a terminal reader who wants
 * color pipes through their own tool.
 */
export function formatChatTailJsonl(event: ChatTailEvent): string {
  return JSON.stringify(event);
}

// ---------------------------------------------------------------------------
// Tail pretty rendering (--pretty): the human-facing mode of the same
// event stream. The JSONL log above stays the default and the pipe format;
// --pretty is opt-in for terminal eyes.
// ---------------------------------------------------------------------------

/**
 * Renders one message body into terminal lines. The CLI injects the
 * glow-backed markdown renderer (glowBodyLines); the plain word wrap is
 * both the default (so unit tests need no subprocess) and glow's fallback.
 */
export type ChatTailBodyRenderer = (body: string, width: number, color: boolean) => string[];

/** The --pretty render options. `color` is the caller's decision (TTY and
 *  NO_COLOR, the same rule as the chat roster); `width` bounds all wrapping
 *  and the separator rule. */
export interface ChatTailPrettyOptions {
  width: number;
  color: boolean;
  renderBody?: ChatTailBodyRenderer;
}

/**
 * Builds the stateful pretty renderer behind `thatch chat tail --pretty`.
 * Each render() call consumes one tail event and returns the card's lines
 * (the caller prints them, one console.log per line). The look is pine's
 * message reader: right-aligned header fields (To / From / Subject / Date)
 * over the body, a full-width rule separating cards, broadcasts marked
 * with a bullhorn in To:, and read receipts as one-line status notes
 * citing the message they acknowledge. The Subject is the sender's topic
 * (falling back to the recipient's), the join key to the TUI tab titles.
 *
 * State spans events: the rule prints only between cards (never before
 * the first), and a receipt cites its message's subject and body head,
 * so the renderer remembers every sent event it has seen. Receipts for
 * messages outside the render window just omit the citation.
 */
export function createChatTailPretty(options: ChatTailPrettyOptions) {
  const { width, color } = options;
  const renderBody = options.renderBody ?? wrapChatBody;
  const reset = color ? "\x1b[0m" : "";
  // Inverted-color header labels: solid bright-green background, black text.
  const lbl = color ? "\x1b[102;30m" : "";
  // Field values: bright green.
  const val = color ? "\x1b[92m" : "";
  // Read-receipt lines: bright black italic, names stay green inside.
  const stat = color ? "\x1b[90;3m" : "";
  // The separator: a continuous rule spanning the full terminal width.
  // Box-drawing U+2500 reads as a line in both color and plain mode, where
  // ASCII dashes read as dashes; it is East-Asian-Ambiguous width, narrow
  // (1 cell) in Western terminals, which is the assumption chatVwidth
  // makes everywhere else too.
  const hr = val + "\u2500".repeat(Math.max(width, 1)) + reset;
  const bullhorn = "\u{1F4E3}"; // broadcast marker, 2 terminal cells wide

  let shownAny = false;
  const sentSeen = new Map<number, { subject: string; head: string }>();

  // One right-aligned header row: padded label in an inverted-color block,
  // then the value. "Subject" is the longest label and sets the column.
  const headerField = (label: string, value: string): string =>
    " ".repeat(7 - label.length) + `${lbl}${label}:${reset} ${value}`;

  function render(event: ChatTailEvent): string[] {
    if (event.event === "read") return renderRead(event);
    return renderSent(event);
  }

  function renderSent(event: Extract<ChatTailEvent, { event: "sent" }>): string[] {
    const lines: string[] = [];
    lines.push(...separator());
    const dt = tailLocalTime(event.at);
    const from = event.from ?? "(unknown)";
    // The subject is the sender's topic when set, else the recipient's;
    // both can be null (a session registered without a title).
    const topicSrc = event.from_topic ? event.from_topic : (event.to_topic ?? "");
    const topic = clipTopic(topicSrc, width - 10);
    const to = event.broadcast ? val + bullhorn + reset : val + (event.to ?? "(unknown)") + reset;
    const subject = val + (topic !== "" ? topic : "(no subject)") + reset;
    lines.push(
      headerField("To", to),
      headerField("From", val + from + reset),
      headerField("Subject", subject),
      headerField("Date", val + dt + reset),
      "",
    );
    lines.push(...renderBody(event.body ?? "", width, color), "");
    // Remember the message so a later read receipt can cite it.
    if (event.id !== undefined) {
      sentSeen.set(event.id, { subject: topic !== "" ? topic : "(no subject)", head: bodyHead(event.body ?? "") });
    }
    return lines;
  }

  // A one-line italic status card: who read whose message, citing its
  // subject and the head of its body (both carried by the earlier sent
  // event; receipts for messages outside the render window just omit
  // the citation). Names stay green inside the bright-black line.
  function renderRead(event: Extract<ChatTailEvent, { event: "read" }>): string[] {
    const lines: string[] = [];
    lines.push(...separator());
    const dt = tailLocalTime(event.at);
    const reader = event.reader ?? "(unknown)";
    const from = event.from ?? "(unknown)";
    let line = color
      ? `${stat}${dt} ${reset}${val}${reader}${reset}${stat} read ${reset}${val}${from}${reset}${stat}'s message`
      : `${dt} ${reader} read ${from}'s message`;
    const info = event.id !== undefined ? sentSeen.get(event.id) : undefined;
    if (info) {
      const base = `${dt} ${reader} read ${from}'s message`;
      const avail = width - chatVwidth(base) - 3;
      const subj = clipTopic(info.subject, 24);
      const headBudget = avail - 3 - chatVwidth(subj) - 2; // "re " + ": "
      if (headBudget >= 10) {
        line += `${stat} (re ${subj}: ${clipTopic(info.head, headBudget)})${reset}`;
      } else if (3 + chatVwidth(subj) <= avail) {
        line += `${stat} (re ${subj})${reset}`;
      }
    }
    lines.push(line + reset, "");
    return lines;
  }

  // The rule prints before every card except the first.
  function separator(): string[] {
    const first = !shownAny;
    shownAny = true;
    return first ? [] : [hr, ""];
  }

  return { render };
}

/** First line of a body, whitespace-collapsed, for citation in receipts. */
function bodyHead(body: string): string {
  return (body.split("\n")[0] ?? "").replace(/\s+/g, " ");
}

/** Word-truncate a session topic to max display cells with an ellipsis.
 *  Operates on code points, so astral characters (emoji in titles) cut
 *  cleanly. */
function clipTopic(t: string | null | undefined, max: number): string {
  if (t === undefined || t === null || t === "") return "";
  if (chatVwidth(t) > max) {
    const cut = Array.from(t)
      .slice(0, max + 1)
      .join("")
      .replace(/\s+\S*$/, ""); // drop the partial word the cut landed in
    return cut + "\u2026";
  }
  return t;
}

/** Display-cell width of a string (wide east-asian and emoji code points
 *  count as 2). The renderer puts only the bullhorn in a prefix, but
 *  session topics and bodies come from other sessions and can hold
 *  anything. */
function chatVwidth(s: string): number {
  let w = 0;
  for (const ch of s) w += (ch.codePointAt(0) ?? 0) >= 0x1f000 ? 2 : 1;
  return w;
}

/** UTC ISO timestamp -> local "Fri Oct 16 11:40" for the Date field. */
function tailLocalTime(at: string | undefined): string {
  const m = at !== undefined ? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(at) : null;
  if (m) {
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])));
    if (!Number.isNaN(d.getTime())) {
      const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()];
      const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getMonth()];
      const pad = (n: number) => String(n).padStart(2, "0");
      return `${day} ${month} ${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
  }
  return "(unknown time)";
}

/** Greedy word wrap: the last step of the markdown chain (after glow and
 *  gum). Each body line wraps independently; a line that fits passes
 *  through. */
export function wrapChatBody(text: string, w: number, color = false): string[] {
  const ital = color ? "\x1b[3m" : "";
  const reset = color ? "\x1b[0m" : "";
  const out: string[] = [];
  for (const para of text.split("\n")) {
    if (chatVwidth(para) <= w) {
      out.push(para);
      continue;
    }
    let line = "";
    for (const word of para.split(/\s+/)) {
      if (line !== "" && chatVwidth(line) + 1 + chatVwidth(word) > w) {
        out.push(line);
        line = word;
      } else {
        line = line === "" ? word : `${line} ${word}`;
      }
    }
    if (line !== "") out.push(line);
  }
  return color ? out.map((l) => `${ital}${l}${reset}`) : out;
}

// --- markdown rendering for --pretty bodies ---

/**
 * Renders one message body into terminal lines through the best
 * markdown renderer available. Bodies are chat text that often IS
 * markdown (other sessions' prose), so the pretty mode renders it rather
 * than displaying the markup. The fallback chain: glow (wraps to the
 * card width), then gum format (same glamour engine, but no width flag -
 * long lines do not wrap), then the plain word wrap. Every step degrades
 * silently; a missing tool or a failed render just means the next step.
 * Tests pin the chain order through createMarkdownBodyRenderer, which
 * takes the resolved tool paths; this entry scans PATH.
 */
export function markdownBodyLines(body: string, width: number, color: boolean): string[] {
  return createMarkdownBodyRenderer({ glow: findOnPath("glow"), gum: findOnPath("gum") })(body, width, color);
}

/** Builds the body renderer with explicit tool locations (null = not
 *  installed), so tests can pin the fallback order without PATH games. */
export function createMarkdownBodyRenderer(tools: { glow: string | null; gum: string | null }): ChatTailBodyRenderer {
  return (body, width, color) => {
    if (tools.glow !== null) {
      try {
        const lines = runGlow(tools.glow, body, width, color);
        if (lines.length > 0) return lines;
      } catch {
        // Fall through to gum.
      }
    }
    if (tools.gum !== null) {
      try {
        const lines = runGum(tools.gum, body, color);
        if (lines.length > 0) return lines;
      } catch {
        // Fall through to the plain wrap.
      }
    }
    return wrapChatBody(body, width, color);
  };
}

// One temp dir per process holds the style files and the per-render body
// and output files. Files are rewritten in place per render; the dir is
// left for the OS tmp cleaner (no exit hook from a library module).
let renderTempDir: string | null = null;
let glowStylePaths: { styled: string; plain: string } | null = null;
let glowBodyFile: string | null = null;
let renderOutFile: string | null = null;

function ensureRenderTemp(): void {
  if (renderTempDir !== null) return;
  renderTempDir = mkdtempSync(join(tmpdir(), "thatch-chat-tail-"));
  glowStylePaths = {
    styled: join(renderTempDir, "style-styled.json"),
    plain: join(renderTempDir, "style-plain.json"),
  };
  writeFileSync(glowStylePaths.styled, JSON.stringify(glowStyleObject(false)));
  writeFileSync(glowStylePaths.plain, JSON.stringify(glowStyleObject(true)));
  glowBodyFile = join(renderTempDir, "body.md");
  renderOutFile = join(renderTempDir, "rendered.txt");
}

function runGlow(glow: string, body: string, width: number, color: boolean): string[] {
  ensureRenderTemp();
  writeFileSync(glowBodyFile!, body, "utf8");
  const out = openSync(renderOutFile!, "w");
  try {
    const res = spawnSync(glow, ["-s", color ? glowStylePaths!.styled : glowStylePaths!.plain, "-w", String(width), glowBodyFile!], {
      env: { ...process.env, TERM: "dumb" },
      stdio: ["ignore", out, "ignore"],
    });
    if (res.error || res.status !== 0) throw new Error(`glow exited ${res.status ?? "with error"}`);
  } finally {
    closeSync(out);
  }
  return cleanRenderedLines(readFileSync(renderOutFile!, "utf8"));
}

/**
 * The gum fallback: `gum format` speaks the same glamour markdown. It has
 * no width flag, so long lines pass through unwrapped - the trade for
 * keeping markdown semantics when glow is absent. Styling cannot be
 * forced through a pipe by a flag; CLICOLOR_FORCE=1 (termenv) is what
 * makes color survive the non-TTY stdout, and with color off the pipe
 * detection strips styling on its own. The `notty` theme is NOT the plain
 * mode here: it passes markup through raw instead of rendering structure.
 * The body rides in on stdin; stdout is captured through a file fd so a
 * controlling terminal cannot be probed.
 */
function runGum(gum: string, body: string, color: boolean): string[] {
  ensureRenderTemp();
  const out = openSync(renderOutFile!, "w");
  try {
    const res = spawnSync(gum, ["format"], {
      input: body,
      env: color ? { ...process.env, CLICOLOR_FORCE: "1" } : process.env,
      stdio: ["pipe", out, "ignore"],
    });
    if (res.error || res.status !== 0) throw new Error(`gum exited ${res.status ?? "with error"}`);
  } finally {
    closeSync(out);
  }
  return cleanRenderedLines(readFileSync(renderOutFile!, "utf8"));
}

/** Shared renderer post-processing: strip terminal queries (background
 *  color and cursor-position probes; SGR styling and OSC-8 hyperlinks are
 *  kept), the renderer's styled-space line padding, and the surrounding
 *  blank lines. */
function cleanRenderedLines(rendered: string): string[] {
  const stripped = rendered.replace(/\x1b\]1[01];[^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[6n/g, "");
  const lines = stripped.split("\n").map((l) => l.replace(/(?:\x1b\[[0-9;]*m \x1b\[m)+\s*$/, "").replace(/\s+$/, ""));
  while (lines.length > 0 && lines[0].trim() === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  return lines;
}

/** Scans PATH for an executable tool by name. */
function findOnPath(name: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (dir === "") continue;
    const p = join(dir, name);
    try {
      accessSync(p, constants.X_OK);
      return p;
    } catch {
      // Keep scanning.
    }
  }
  return null;
}

/** The glamour style driving glow: a calm terminal palette for color mode,
 *  and a style with every attribute dropped for plain mode - the same
 *  wrapping and structure, no escape codes. */
function glowStyleObject(plain: boolean): Record<string, unknown> {
  const base = plain ? {} : { color: "252", italic: true };
  const head = plain ? {} : { bold: true, color: "39", italic: false };
  const code = plain ? {} : { color: "203", background_color: "236" };
  return {
    document: { ...base, block_prefix: "", block_suffix: "", margin: 0 },
    paragraph: { ...base },
    strong: plain ? {} : { bold: true, color: "15" },
    emph: { ...base },
    code: { ...code },
    code_block: plain ? {} : { color: "245", italic: false },
    h1: { ...head },
    h2: { ...head },
    h3: plain ? {} : { bold: true, color: "75", italic: false },
    h4: { ...head },
    h5: plain ? {} : { bold: true, color: "117", italic: false },
    h6: { ...head },
    item: plain ? { block_prefix: "- " } : { block_prefix: "\u2022 " },
    enumeration: plain ? {} : { color: "75" },
    link: plain ? {} : { color: "75", underline: true },
    link_text: plain ? {} : { bold: true, color: "75" },
    blockquote: { indent: 2, indent_token: "| " },
  };
}

// ---------------------------------------------------------------------------
// Poller
// ---------------------------------------------------------------------------

/** The poller's narrow view of the store: the three chat methods it needs.
 *  ThatchDB satisfies this structurally through its delegated chat methods.
 *  The interface pins the poller to exactly these dependencies and removes
 *  chat.ts's need to import db.ts at all - db.ts already value-imports
 *  ChatStore, so a reverse import would form a runtime module cycle. A
 *  test that wants a fake store can pass a plain object, though the suite
 *  currently uses real temp-dir databases. */
export interface ChatPollerStore {
  heartbeatChatSessions(sessionIDs: string[]): void;
  pendingChatNotifications(sessionIDs: string[], renudgeCutoff: string): ChatNotificationRow[];
  markChatDelivered(ids: number[]): void;
  /** Records one wake prompt sent to the recipient, at send time. The
   *  budget lives in the shared DB, not process memory, so a plugin reload
   *  cannot reset it and chat_send can read it from another process. */
  recordChatWake(toSession: string): void;
  /** Wake prompts recorded for the recipient after the cutoff. */
  chatWakeCount(toSession: string, cutoff: string): number;
  /** Hourly TTL prune of auto-registered directory rows (and the mail that
   *  can no longer reach a reader). Optional so test fakes stay minimal. */
  pruneStaleChatAuto?(cutoff: string): number;
  /** Deletes parented auto rows (Task-tool sub-agent corpses: parent_id
   *  set in the host db, so no chat tool surface, never drainable) plus
   *  their unread mail. Consults the host db internally over the FULL
   *  auto roster - the TTL prune's candidate set cannot see fresh-forever
   *  corpses - and deletes nothing when the host db is unreadable.
   *  Optional so test fakes stay minimal. */
  pruneParentedChatAuto?(): number;
  /** Drops wake rows fully outside the budget window; the hourly sweep
   *  calls this. Optional so test fakes stay minimal. */
  pruneChatWakes?(cutoff: string): void;
}

export interface ChatPollerOptions {
  store: ChatPollerStore;
  /** Session IDs this process hosts: those it has seen events for plus the
   *  `-s` startup session. Only sessions hosted by this process can be
   *  delivered to - the recipient's host is the single deliverer, by
   *  design. */
  hostedSessions: () => string[];
  /** Delivers a wake prompt for a recipient. Injected so tests never spawn.
   *  `fromUser`/`mixed` classify the batch's senders: rows from the CLI
   *  sentinel (CHAT_CLI_SENDER) are the human user's own words and get the
   *  user-voiced nudge, not the anti-loop agent-mail framing. */
  deliver: (
    sessionID: string,
    senders: string[],
    count: number,
    batch: { fromUser: boolean; mixed: boolean },
  ) => Promise<void>;
  /** Gate for delivery: true only when the session can accept a proactive
   *  prompt right now (idle, not compacting). May be async - the plugin's
   *  gate verifies against the server's live status, because the event-fed
   *  map can be stale and a wake injected into a running turn is mid-turn
   *  context injection. Undeliverable messages stay pending and retry on
   *  later cycles. */
  canDeliver: (sessionID: string) => boolean | Promise<boolean>;
  /** Open-tab session ids at delivery time (the tab-state reader,
   *  src/tab-state.ts). A batch whose rows are ALL from the CLI sentinel
   *  (the human user's terminal broadcast) wakes an open-tab recipient
   *  normally; a closed-tab recipient gets the batch's FIRST delivery
   *  only - a single wake prompt - and the re-nudges of its
   *  already-delivered rows wait for the tab to reopen. Omitted means no
   *  tab signal, which by the roster's honesty rule reads as "not
   *  open": first deliveries still go out once, re-nudges stay held. */
  openTabs?: () => ReadonlySet<string>;
  /** Poll interval. Default 30s - frequent enough that wake prompts feel
   *  prompt, cheap enough that the shared DB sees only a couple of light
   *  statements per cycle per process. */
  pollIntervalMs?: number;
  /** A delivered-but-unread message re-queues a nudge after this long.
   *  Default 15 minutes. */
  renudgeMinutes?: number;
  /** Hard brake on wake cycles: maximum wake prompts per recipient per
   *  rolling hour. Default 6. Every prompt counts; when the budget is
   *  spent, only first deliveries of never-delivered mail still deliver -
   *  re-nudges of already-delivered mail wait. The counter lives in the
   *  shared DB (chat_wakes), so it survives reloads and is visible to
   *  other processes. */
  maxNudgesPerHour?: number;
  /** Epoch ms of the recipient's last turn activity (its session info's
   *  time.updated), or null when the host cannot say. Arms the wake-swallow
   *  detector: a wake that produces no turn is a swallowed prompt - the
   *  observed cause is a session whose project location switched mid-life,
   *  but the detector catches the whole class. Omit to disable the
   *  detector (test fakes without a session surface). */
  sessionActivity?: (sessionID: string) => Promise<number | null>;
  /** Loud surfacing for a detected swallow (console + toast at the wiring
   *  site). Fires once per watch, before the condemned count is reached. */
  onSwallow?: (sessionID: string, detail: { wakeAt: number }) => Promise<void>;
  /** The recipient is condemned: M consecutive swallows. The wiring site
   *  un-hosts it (drops it from this instance's hosted sets) so a moved
   *  session's old instance stops spending wake budget on undeliverable
   *  prompts. */
  onSwallowDead?: (sessionID: string) => void;
  /** How long after a wake the detector waits before its first judgment.
   *  Default CHAT_SWALLOW_WATCH_MS (5 minutes). */
  swallowWatchMs?: number;
  /** Consecutive no-activity observations that condemn the recipient.
   *  Default CHAT_SWALLOW_DEAD_COUNT (3). */
  swallowDeadCount?: number;
  /** Periodic directory re-verification, run on poll cycles before
   *  delivery. The wiring site reads each hosted session's current
   *  directory from opencode.db and releases the ones that moved away -
   *  the event-free cleanup for a move the `session.moved` handler never
   *  saw (a move across a plugin reload). The callback fails open
   *  internally (an unreadable host db verifies nothing), so the poller
   *  just invokes it unguarded. */
  reverifyDirectories?: () => void;
  /** Run reverifyDirectories on every Nth poll cycle. Default
   *  CHAT_DIRECTORY_REVERIFY_CYCLES (1 - the check is one point lookup per
   *  hosted session, cheap enough for every cycle). */
  reverifyEveryCycles?: number;
  /** Window over which one cycle's wake prompts to multiple recipients
   *  spread (see CHAT_WAKE_SPREAD_MS). The first wake fires immediately;
   *  each later one lands at (index/count) * window, so a fan-out never
   *  hits the model API with every completion request at once. 0 restores
   *  back-to-back wakes. */
  wakeSpreadMs?: number;
  /** Sleeps between spread wake prompts. Injected so tests assert the
   *  spacing without waiting; the default is a real unref'd timer. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Background poller: heartbeats hosted sessions, delivers wake prompts for
 * pending chat messages. Mirrors the watcher registry's lifecycle shape
 * (start/stop/dispose, re-entrant guards, pending-retry semantics) but its
 * pending state lives in SQLite rather than memory, because the sender may
 * be a different process than the deliverer. (The watcher registry now
 * journals its DEFINITIONS to runtime_state; its live poll/delivery state
 * remains in-memory.)
 */
/**
 * Computes the chat poller's hosted set - the sessions this plugin instance
 * may heartbeat and deliver mail to.
 *
 * - Event-fed sessions (status keys): always hosted by the instance that
 *   saw them.
 * - Startup-resumed sessions (-s/-c): hosted by their own instance before
 *   any event arrives.
 * - Re-hosted sessions (a reload rehydration): the instance's own journaled
 *   hosted set, restored so the poller can wake a session the reload left
 *   asleep instead of waiting for the user to type.
 *
 * Child sessions are never hosted (heartbeating one fresh-forever burns
 * nudge budget on undeliverable wake prompts).
 */
export function hostedSessionIds(options: {
  statusKeys: Iterable<string>;
  resumedSessions: Iterable<string>;
  rehostedSessions: Iterable<string>;
  /** Sessions that moved INTO this instance's directory (session.moved
   *  adoption). Hosted so the destination instance picks up mail delivery
   *  immediately instead of waiting for the session's first turn. */
  movedInSessions?: Iterable<string>;
  exclude: Iterable<string>;
}): string[] {
  const hosted = [
    ...options.statusKeys,
    ...options.resumedSessions,
    ...options.rehostedSessions,
    ...(options.movedInSessions ?? []),
  ];
  const excluded = new Set(options.exclude);
  return [...new Set(hosted)].filter((id) => !excluded.has(id));
}

/**
 * Grace-rehost ids still inside their rehost window, pruning expired
 * entries as a side effect (the map is the runtime's live restart-grace
 * state - see CHAT_REHOST_GRACE_MS in runtime.ts). A restart re-hosts the
 * dead daemon's hosted set under this grace: open TUI tabs reconnect but
 * emit no events until the user types, so without it they go falsely
 * stale while alive-idle.
 */
export function unexpiredGraceRehosts(grace: Map<string, number>, now: number): string[] {
  const live: string[] = [];
  for (const [id, deadline] of grace) {
    if (now >= deadline) grace.delete(id);
    else live.push(id);
  }
  return live;
}

/** Default inter-wake sleep: resolves after `ms`, with the timer unref'd
 *  so the tail of a wake spread never keeps the host process alive -
 *  the poller's own interval does the same. */
const sleepFor = (ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

export class ChatPoller {
  #opts: ChatPollerOptions & Required<Pick<ChatPollerOptions, "pollIntervalMs" | "renudgeMinutes" | "maxNudgesPerHour" | "swallowWatchMs" | "swallowDeadCount" | "reverifyEveryCycles" | "wakeSpreadMs" | "sleep">>;
  #timer: ReturnType<typeof setInterval> | null = null;
  #polling = false;
  #delivering = false;
  /** Poll cycle counter, for the every-Nth-cycle directory re-verification. */
  #cycles = 0;
  /** Per-recipient ids this process wake-prompted whose delivered_at stamp
   *  did not land. Their retries are budget-bound re-nudges, not exempt
   *  first deliveries. Cleared by dispose; the DB stamp takes over for
   *  everything that actually landed. */
  #sentIds = new Map<string, Set<number>>();
  /** Per-recipient epoch ms of the last budget-exhaustion log line, so the
   *  diagnostic fires once per hour instead of once per cycle. */
  #budgetLogged = new Map<string, number>();
  /** Last TTL prune epoch ms. Auto-registered rows are pruned hourly, not
   *  every cycle - the prune is a maintenance sweep, not delivery. */
  #lastPrune = 0;
  /** Wake-swallow watches, per recipient this process wake-prompted:
   *  epoch ms of the last wake, consecutive failed-to-wake observations,
   *  and whether the loud warning has fired (also tracked separately in
   *  #swallowWarned so it survives condemnation). `fromSkip` marks a watch
   *  armed by a DeliverySkippedError (nothing was sent): the skip is
   *  definitive evidence for that cycle, so the activity-time judgment in
   *  #checkSwallows only applies to watches armed by a successful wake.
   *  A watch survives un-hosting deliberately: after a location-switch
   *  hand-off this instance is the only observer left, and the detector is
   *  what surfaces the black hole. */
  #wakeWatch = new Map<string, { wakeAt: number; swallows: number; warned: boolean; fromSkip: boolean }>();
  /** Recipients whose swallow warning already fired this process lifetime
   *  - the once-per-recipient rule outlives the watch (a condemned and
   *  later re-armed recipient must not re-toast every three cycles). */
  #swallowWarned = new Set<string>();

  constructor(opts: ChatPollerOptions) {
    this.#opts = {
      pollIntervalMs: CHAT_POLL_INTERVAL_MS,
      renudgeMinutes: CHAT_RENUDGE_MINUTES,
      maxNudgesPerHour: CHAT_MAX_NUDGES_PER_HOUR,
      swallowWatchMs: CHAT_SWALLOW_WATCH_MS,
      swallowDeadCount: CHAT_SWALLOW_DEAD_COUNT,
      reverifyEveryCycles: CHAT_DIRECTORY_REVERIFY_CYCLES,
      wakeSpreadMs: CHAT_WAKE_SPREAD_MS,
      sleep: sleepFor,
      ...opts,
    };
  }

  /** True while the poller timer is armed. */
  get running(): boolean {
    return this.#timer !== null;
  }

  start(): void {
    if (this.#timer !== null) return;
    this.#timer = setInterval(() => void this.poll(), this.#opts.pollIntervalMs);
    // Never keep the host process alive just for the poller - matches the
    // watcher registry's timer.
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#timer === null) return;
    clearInterval(this.#timer);
    this.#timer = null;
  }

  /** Stops polling and drops the in-memory delivery markers. The wake
   *  budget and the inbox itself are shared SQLite state and outlive this
   *  process by design. */
  dispose(): void {
    this.stop();
    this.#sentIds.clear();
    this.#budgetLogged.clear();
    this.#wakeWatch.clear();
    this.#swallowWarned.clear();
  }

  /**
   * One poll cycle: heartbeat hosted sessions, then deliver whatever is
   * pending for sessions that can accept a prompt. Re-entrant calls are
   * dropped, matching the watcher registry - a slow cycle overlapping the
   * next would double-deliver the same messages. Store failures are caught
   * here, not just deliver failures: the timer discards the returned
   * promise, so an escaping SQLite error would surface as an unhandled
   * rejection in the plugin host process. A failed cycle logs and retries
   * on the next tick.
   */
  async poll(): Promise<void> {
    if (this.#polling) return;
    this.#polling = true;
    try {
      const hosted = this.#opts.hostedSessions();
      this.#opts.store.heartbeatChatSessions(hosted);
      this.#cycles += 1;
      // Directory re-verification runs BEFORE delivery: a hosted session
      // whose project directory moved away is released first, so this same
      // cycle cannot spend a wake prompt on a session this instance can no
      // longer reach. One check per N cycles (default every cycle).
      if (this.#opts.reverifyDirectories && this.#cycles % this.#opts.reverifyEveryCycles === 0) {
        this.#opts.reverifyDirectories();
      }
      await this.deliverPending();
      // Hourly sweep: drop auto-registered rows whose host died more than
      // CHAT_AUTO_TTL_DAYS ago, plus the unread mail addressed to sessions
      // no longer in the directory. Automatic registration makes one-shots
      // and crashed sessions routine, so without this the roster fills
      // with corpses; counters never decrement, so pruning cannot reissue
      // a name. The stamp lands before the call, so a throwing prune
      // retries on the next hourly sweep, not the next cycle.
      const now = Date.now();
      if (now - this.#lastPrune > 3_600_000 && this.#opts.store.pruneStaleChatAuto) {
        this.#lastPrune = now;
        this.#opts.store.pruneStaleChatAuto(isoMinutesAgo(CHAT_AUTO_TTL_DAYS * 24 * 60));
        // Same sweep drops wake rows outside the rolling budget window, so
        // chat_wakes stays an hour of accounting rather than a history.
        this.#opts.store.pruneChatWakes?.(isoMinutesAgo(60));
        // Same sweep deletes parented auto rows (Task-tool sub-agent
        // corpses): registered, heartbeated fresh by a hosted set, never
        // drainable. The candidate set is the FULL auto roster - the TTL
        // filter above structurally cannot see fresh-forever corpses. The
        // implementation consults the injected host-db lookup and deletes
        // nothing on a null result (unreadable host db). Replaces the
        // manual SQL surgery the 2026-10-07 extraction-corpse cleanup
        // needed.
        this.#opts.store.pruneParentedChatAuto?.();
      }
      await this.#checkSwallows();
    } catch (err) {
      console.error(`[thatch] chat poll failed: ${err}`);
    } finally {
      this.#polling = false;
    }
  }

  /**
   * Wake-swallow detector (issue #25). A wake prompt can be accepted
   * without ever executing - the observed cause is a session whose project
   * location switched mid-life, leaving the old instance prompting into a
   * pipeline that no longer consumes. For every armed watch past the
   * window, one live read of the session's activity time decides: a turn
   * after the wake stamp resolves the watch; silence counts one swallow.
   * The first silence surfaces loudly; M consecutive silences condemn the
   * recipient (un-hosted by the wiring site). An unreadable activity time
   * (host unreachable, unknown session) drops the watch fail-open: the
   * detector only judges when it can see. Watches armed by a guard skip
   * (fromSkip) are not judged here - the skip itself was the cycle's
   * evidence.
   */
  async #checkSwallows(): Promise<void> {
    if (!this.#opts.sessionActivity || !this.#opts.onSwallow) return;
    for (const [recipient, watch] of this.#wakeWatch) {
      if (watch.fromSkip) continue;
      if (Date.now() - watch.wakeAt < this.#opts.swallowWatchMs) continue;
      const activity = await this.#opts.sessionActivity(recipient).catch(() => null);
      if (activity === null) {
        this.#wakeWatch.delete(recipient);
        continue;
      }
      if (activity >= watch.wakeAt) {
        // Healthy: the wake produced a turn.
        this.#wakeWatch.delete(recipient);
        continue;
      }
      this.#recordSwallow(recipient, watch.wakeAt, false);
    }
  }

  /**
   * Counts one failed-to-wake observation against the recipient's watch:
   * a guard skip (fromSkip - nothing was sent) or a silent window after a
   * successful wake. Warns once per recipient per process lifetime; at
   * swallowDeadCount consecutive failures the watch is consumed and the
   * recipient condemned (the wiring site releases its hosting). A later
   * successful wake resets the count - the wedged-session case: the mail
   * retried, the session woke, nobody was condemned.
   */
  #recordSwallow(recipient: string, wakeAt: number, fromSkip: boolean): void {
    if (!this.#opts.onSwallow) return;
    const prev = this.#wakeWatch.get(recipient);
    const watch = {
      wakeAt,
      swallows: fromSkip ? (prev?.fromSkip ? prev.swallows + 1 : 1) : (prev?.swallows ?? 0) + 1,
      warned: prev?.warned ?? false,
      fromSkip,
    };
    if (!this.#swallowWarned.has(recipient)) {
      this.#swallowWarned.add(recipient);
      watch.warned = true;
      this.#opts.onSwallow(recipient, { wakeAt: watch.wakeAt }).catch(() => {
        // Surfacing is best-effort; the condemnation path still runs.
      });
    }
    if (watch.swallows >= this.#opts.swallowDeadCount) {
      this.#wakeWatch.delete(recipient);
      try {
        this.#opts.onSwallowDead?.(recipient);
      } catch (err) {
        console.error(`[thatch] swallow condemnation failed for ${recipient}: ${err}`);
      }
    } else {
      this.#wakeWatch.set(recipient, watch);
    }
  }

  /**
   * Delivers pending messages for every hosted session that can accept a
   * prompt. Sessions that are busy keep their messages pending; the idle
   * event handler calls this directly so mail lands promptly instead of
   * waiting for the next cycle. Failures stay pending and retry. Delivery
   * is at-least-once: a crash after the wake prompt but before
   * markChatDelivered re-nudges the same batch on the next cycle.
   *
   * The per-recipient cap counts every wake prompt in the rolling hour,
   * but binds only RE-NUDGES of already-delivered mail - the ping-pong the
   * brake exists to stop. A message's first delivery is the recipient's
   * actual inbox and delivers whether or not the budget is spent, so a
   * busy coordination hub receiving many legitimate report batches never
   * goes silently mail-deaf (observed live 2026-10-20: six review-report
   * wakes exhausted the cap and every later batch sat undelivered for 37
   * minutes with no log line). A batch mixing new and re-nudge mail
   * delivers the new rows and holds the re-nudges.
   */
  async deliverPending(): Promise<void> {
    if (this.#delivering) return;
    this.#delivering = true;
    try {
      const hosted = this.#opts.hostedSessions();
      const cutoff = isoMinutesAgo(this.#opts.renudgeMinutes);
      const pending = this.#opts.store.pendingChatNotifications(hosted, cutoff);
      if (pending.length === 0) return;

      const byRecipient = new Map<string, ChatNotificationRow[]>();
      for (const msg of pending) {
        const queue = byRecipient.get(msg.to_session) ?? [];
        queue.push(msg);
        byRecipient.set(msg.to_session, queue);
      }

      // Open-tab snapshot for the user-broadcast wake gate, resolved at
      // most once per pass and only when a user-only batch appears.
      let openTabs: ReadonlySet<string> | null = null;
      const userWakeTabs = () => (openTabs ??= this.#opts.openTabs?.() ?? new Set<string>());

      // Wake spreading: one cycle waking several recipients fires the
      // prompts at even gaps across the window instead of all at once
      // (every wake starts an LLM completion, and a whole fleet's
      // requests landing together gets throttled by the model API). The
      // denominator is the batch's recipient count, so a cycle where
      // every recipient delivers lands wake i at ~(i/count)*window and
      // finishes inside the window; a gated-out recipient only shrinks
      // the actual span. Single-recipient cycles (the common case) and a
      // zero window add no delay at all.
      const spreadStepMs =
        this.#opts.wakeSpreadMs > 0 && byRecipient.size > 1
          ? this.#opts.wakeSpreadMs / byRecipient.size
          : 0;
      let wakes = 0;

      for (const [recipient, messages] of byRecipient) {
        if (!(await this.#opts.canDeliver(recipient))) continue;
        // Split the batch: a row is a re-nudge when it was already
        // wake-delivered (delivered_at stamp) or when this process sent it
        // and the stamp write failed (sentIds - the at-least-once retry
        // must not masquerade as exempt first delivery). Everything else is
        // first delivery.
        const sent = this.#sentIds.get(recipient);
        const fresh = messages.filter((m) => m.delivered_at === null && !(sent?.has(m.id) ?? false));
        const held = messages.length - fresh.length;
        // Sender-kind wake gate: a batch that is entirely the human
        // user's CLI broadcast wakes a closed-tab recipient exactly once
        // - its never-delivered rows go out as a single first-delivery
        // prompt, and re-nudges of its already-delivered rows stay held
        // until the tab reopens, so the renudge machinery cannot loop on
        // a tab that may never run the turn. Without the once-nudge an
        // idle closed-tab session never reads user broadcasts at all:
        // "the next prompt" never comes for it (diagnosed 2026-11-12 -
        // the Nov 10-12 delivery collapse, user broadcasts reaching
        // ~9% of the fleet). Any agent-sent row in the batch lifts the
        // gate: agent mail is a real message that justifies the turn,
        // and the CLI rows ride along in the same prompt. No provider
        // means no tab signal, which reads as "not open" (the roster's
        // honesty rule) - the gate holds re-nudges only, so it fails
        // toward one prompt per batch, never a fleet wake loop.
        const userBatchHeld = messages.every((m) => m.from_session === CHAT_CLI_SENDER) && !userWakeTabs().has(recipient);
        let deliverRows = messages;
        if (userBatchHeld && held > 0) {
          deliverRows = fresh;
          if (deliverRows.length === 0) continue;
        }
        const budget = this.#opts.maxNudgesPerHour - this.#opts.store.chatWakeCount(recipient, isoMinutesAgo(60));
        // The cap still binds re-nudges (CLI batches included, once the
        // gate is not already the holder): the log names the cap as the
        // holder, so it stays silent when the gate is what holds them.
        if (held > 0 && budget <= 0 && !userBatchHeld) {
          deliverRows = fresh;
          this.#logBudgetExhausted(recipient, held);
          if (deliverRows.length === 0) continue;
        }
        let prompted = false;
        try {
          // renderChatParticipant keeps wake prompts and chat_read on one
          // naming convention: the send-time snapshot when the row has
          // one, and "unknown (id, departed)" only for a legacy row whose
          // sender's directory row is gone. The nudge reflects only the
          // rows actually delivered this cycle.
          const senders = [...new Set(deliverRows.map((m) => renderChatParticipant(m.from_name, m.from_session)))];
          // Sender-kind classification for the nudge: the CLI sentinel is
          // the user speaking - the agent-mail anti-loop framing would
          // contradict the fence note on exactly the rows that matter.
          const userRows = deliverRows.filter((m) => m.from_session === CHAT_CLI_SENDER);
          const batch = { fromUser: userRows.length > 0, mixed: userRows.length > 0 && userRows.length < deliverRows.length };
          // The gap sleeps between the previous recipient's stamps and
          // this dispatch: no DB statement or transaction is open during
          // it, and every recipient's delivered_at still lands right
          // after its OWN wake, so the stamp keeps reporting real wake
          // times.
          if (wakes > 0 && spreadStepMs > 0) {
            await this.#opts.sleep(spreadStepMs);
          }
          await this.#opts.deliver(recipient, senders, deliverRows.length, batch);
          prompted = true;
          wakes++;
          // Every prompt counts, fresh or re-nudge: the cap bounds prompts
          // actually sent, not stamp writes, so a failing stamp cannot turn
          // the exempt path into an uncounted re-delivery loop. The
          // sentIds marker classifies a stamp-failure retry as a re-nudge,
          // keeping the loop bounded by the same budget.
          this.#opts.store.recordChatWake(recipient);
          this.#opts.store.markChatDelivered(deliverRows.map((m) => m.id));
          // Arm (or re-arm) the wake-swallow watch: the next poll cycles
          // check that this wake actually produced a turn. A successful
          // prompt is a new regime - the consecutive-failure count resets
          // (the warning flag stays, once per recipient per process).
          const prev = this.#wakeWatch.get(recipient);
          this.#wakeWatch.set(recipient, { wakeAt: Date.now(), swallows: 0, warned: prev?.warned ?? false, fromSkip: false });
        } catch (err) {
          // The prompt went out but a later write failed: mark the ids as
          // sent so the next cycle counts the retry against the cap
          // instead of treating it as exempt first delivery. A failed
          // prompt (nothing went out) keeps retrying as first delivery,
          // loud each cycle - today's semantics for a dead endpoint.
          if (prompted) {
            const marked = this.#sentIds.get(recipient) ?? new Set<number>();
            for (const m of deliverRows) marked.add(m.id);
            this.#sentIds.set(recipient, marked);
          }
          // A guard skip (DeliverySkippedError) sent nothing, so the mail
          // above stays pending AND the skip advances the swallow watch:
          // consecutive skips condemn the recipient and release its
          // hosting, closing the gap where the session.moved event was
          // missed (a plugin reload across the move re-hosts the moved
          // session at the old instance, whose directory may be gone).
          if (err instanceof DeliverySkippedError) this.#recordSwallow(recipient, Date.now(), true);
          console.error(`[thatch] chat delivery to ${recipient} failed: ${err}`);
        }
      }
    } finally {
      this.#delivering = false;
    }
  }

  /** One-line-per-hour diagnostic when the cap holds a recipient's
   *  re-nudges. The skip itself stays silent by design; without this log
   *  the only observable symptom is mail that never lands. */
  #logBudgetExhausted(recipient: string, held: number): void {
    const now = Date.now();
    const last = this.#budgetLogged.get(recipient) ?? 0;
    if (now - last < 3_600_000) return;
    this.#budgetLogged.set(recipient, now);
    console.error(
      `[thatch] chat wake budget exhausted for ${recipient}: holding ${held} re-nudge message(s) ` +
        `past the ${this.#opts.maxNudgesPerHour}/hour cap; never-delivered mail still delivers`,
    );
  }
}

/** True when a session row has missed two heartbeats (see CHAT_STALE_MS).
 *  The one staleness rule: chat_list, chat_send's stale note, and the
 *  broadcast skip all go through here so they can never disagree. */
export function isStale(row: ChatSessionRow, now = Date.now()): boolean {
  return now - Date.parse(row.last_seen) > CHAT_STALE_MS;
}
