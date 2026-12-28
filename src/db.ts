import { Database } from "./sqlite-compat";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createHash } from "node:crypto";
import { blobToVector, cosineSimilarity } from "./vector-math";
import {
  PredictionEngine,
} from "./prediction";
import { BehaviorEngine } from "./behavior";
import { LocutusEngine } from "./locutus";
import { ChatStore, type ChatHostKind, type ChatWorktreeKind, type LeaveTombstoneReason } from "./chat";
import { parentedSessionIds } from "./session-db";
import { PREDICTION_K, PREDICTION_P0, PREDICTION_W_SOFT } from "./scoring-engine";
import type { RepoPathCache, RepoPathRow } from "./git";
import type { NotifyChannel, NotifyJournalEntry, NotifyJournalRow } from "./notify";

export { cosineSimilarity } from "./vector-math";
export type { PredictionNudgeItem, MatcherRow, PredictionRow, ScoredPrediction, PredictionDedupCandidate } from "./prediction";
export type { BehaviorNudgeItem, BehaviorRow, ScoredBehavior } from "./behavior";
export type { LocutusNudgeItem, LocutusRow, ScoredLocutus } from "./locutus";
export type { ChatSessionRow, ChatInboxItem, ChatNotificationRow, ChatWorktreeKind, LeaveTombstoneReason } from "./chat";

/**
 * The tombstone hold's output prefix, homed at the actual emitter: the hold
 * message is formatted inside remember() below, so the constant lives here
 * rather than in tool-defs with the [saved]/[forgotten] family (that home
 * would force db.ts to value-import the entire tool-defs tree). The runtime
 * hook's held-counter gate imports it from here over the existing ./db
 * edge. Like [saved] and [forgotten], both the emitter and the gate import
 * the same constant so a wording change moves the gate with it.
 *
 * The message must CONTAIN no [saved] marker anywhere, not merely avoid
 * starting with it: the MCP queue's drain gate is inclusion-based
 * (content-array responses stringify with markers inside the JSON), so a
 * wording tweak that let the token slip in would drain a queue on a write
 * that never happened.
 */
export const MEMORY_HELD_MARKER = "[held]";

/**
 * The cosine bar for the tombstone similarity path. Higher than the
 * write-time similar-entry warning (findSimilar, 0.85) because a hold is
 * heavier than a warning; the
 * asymmetry that justifies biasing toward matching: a false hold is
 * visible and one-step recoverable (the message names the un-guard),
 * while a false miss silently undoes a deliberate forget.
 */
export const MEMORY_TOMBSTONE_THRESHOLD = 0.9;
// Duplicate-candidate floor shared by findDuplicates (this file), the
// find_duplicates tool, and the hygiene heartbeat. 0.85 (the pre-2026-11
// default) let most drifted-wording duplicates through unflagged; 0.83
// roughly triples the candidate pool (measured on thog: 58 -> 188 pairs)
// without dragging in the 0.80-0.83 "related but distinct" band that would
// flood the review queue.
export const DEDUP_PAIR_THRESHOLD = 0.83;

/** SHA-256 hex of stored-form content - the tombstone's exact-match key. */
function contentHash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * SQLite busy-family errors: lock contention or a WAL snapshot conflict
 * (a concurrent commit invalidated this transaction's read snapshot).
 * busy_timeout retries plain lock waits but never snapshot conflicts, so
 * both reach callers of transactional writes as thrown errors.
 */
function isBusyError(err: any): boolean {
  const text = String(err?.code ?? err?.message ?? err);
  return text.includes("SQLITE_BUSY") || text.includes("database is locked");
}

/** First line of an unexpected error's message - CLI refusals and failures
 *  are one-line outputs, never multi-line runtime stacks. */
function firstLine(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split("\n")[0];
}

/**
 * The surfaced hold message, formatted once here (the db layer has the
 * tombstone's label and date) and emitted verbatim by the tool execute
 * and the CLI. Contains no [saved] marker anywhere - see
 * MEMORY_HELD_MARKER for why "anywhere" is the operative word. The
 * un-guard instruction names the store explicitly because the CLI
 * resolves it positionally and defaults to the project store: a
 * global-store guard cleared without the store argument clears nothing.
 */
function shellQuoteLabel(label: string): string {
  // Double quotes with embedded double quotes escaped: copy-paste safe for
  // multi-word labels (the [held] message's clear command previously
  // printed them bare, and the CLI space-split the label - reported live
  // 2026-12-14: the command failed as typed and read token 2 as the store).
  return `"${label.replace(/"/g, '\\"')}"`;
}

function heldMessage(
  store: string,
  label: string,
  guard: { label: string; forgotten_at: string; held_count?: number },
): string {
  const date = guard.forgotten_at.slice(0, 10);
  const siblings = (guard.held_count ?? 1) > 1
    ? ` (this content is held by ${guard.held_count} guards from earlier deletes; the clear below removes all of them)`
    : "";
  return (
    `${MEMORY_HELD_MARKER} ${store} :: ${label} - nothing was saved: this content matches a memory ` +
    `deliberately deleted on ${date} (label "${guard.label}", store "${store}").${siblings}\n` +
    `If the deletion was right, no action is needed - do not retry this write.\n` +
    `To deliberately re-admit this knowledge: clear the guard first with ` +
    `\`thatch tombstones --clear ${shellQuoteLabel(guard.label)} ${store}\` (omit the store argument for the ` +
    `project store; a live memory sharing the label, if any, is untouched), then repeat this remember.`
  );
}

export interface MemoryRow {
  slug: string;
  store: string;
  label: string;
  content: string;
  embedding: Uint8Array | null;
  model: string | null;
  branch: string | null;
  confidence: number | null;
  archived: boolean;
  created_at: string;
  updated_at: string;
  recall_count: number;
  last_recalled_at: string | null;
}

/** A semantically-similar existing entry, surfaced at write time. */
export interface SimilarEntry {
  slug: string;
  label: string;
  score: number;
}

export interface DedupCandidate {
  store: string;
  slugA: string;
  labelA: string;
  contentA: string;
  slugB: string;
  labelB: string;
  contentB: string;
  score: number;
}

/** One identity_drift ledger row. The upstream columns carry the render-time
 *  GitHub resolution (src/repo-drift.ts): upstream_slug is set only for a
 *  definitive RENAMED verdict - `self` and `not-found` stay NULL with
 *  upstream_checked_at stamped, which still means "checked, do not re-resolve"
 *  - and both stay NULL while the row is unchecked (transport failure,
 *  retriable). dismissed = 1 exists solely for `stores rename --force`'s
 *  pre-written inverse pair; user-initiated dismissal deletes rows. */
export interface IdentityDriftRow {
  worktree_path: string;
  old_slug: string;
  new_slug: string;
  detected_at: number;
  upstream_slug: string | null;
  upstream_checked_at: number | null;
  dismissed: number;
}

/**
 * SQLite-backed store for thatch. All stores live in a single database
 * partitioned by a `store` column. Embeddings are raw Float32Array bytes
 * stored as BLOBs. Similarity search is brute-force cosine in JS.
 */
export class ThatchDB {
  #path: string;
  #handle: Database | null = null;
  #predictionsStore!: PredictionEngine;
  #behaviorsStore!: BehaviorEngine;
  #locutusStore!: LocutusEngine;
  #chatStore!: ChatStore;
  // The open-tab provider for broadcast targeting (roster OPEN-vs-RECENT).
  // Optional: unwired (tests, callers with no tab reader) means no tab
  // signal, so every fresh opencode row degrades to RECENT - honest, never
  // a false OPEN. Production callers wire chatOpenTabs(src/tab-state.ts).
  #chatOpenTabs?: () => ReadonlySet<string>;
  // The stale-row resumability provider for broadcast fan-out (which
  // session ids the host session database still knows - see
  // resumableSessionIds in src/session-db.ts). Optional: unwired means
  // every stale row stays skipped, the fan-out's conservative default.
  #chatResumableSessions?: (sessionIDs: string[]) => Set<string>;
  /** Test/QA override for the parented-Task-tool-child consult (production:
   *  parentedSessionIds in src/session-db.ts). Null-returning overrides keep
   *  the fan-out's fail-open direction (skip nothing). */
  #chatParentedSessions?: (sessionIDs: string[]) => Set<string> | null;

  constructor(
    path: string,
    opts: {
      chatOpenTabs?: () => ReadonlySet<string>;
      chatResumableSessions?: (sessionIDs: string[]) => Set<string>;
      chatParentedSessions?: (sessionIDs: string[]) => Set<string> | null;
    } = {},
  ) {
    this.#path = path;
    this.#chatOpenTabs = opts.chatOpenTabs;
    this.#chatResumableSessions = opts.chatResumableSessions;
    this.#chatParentedSessions = opts.chatParentedSessions;
    this.#open();
  }

  /**
   * Connection accessor. Every read goes through here, so a handle closed by
   * dispose() (a v2 plugin reload tears down the old activation while tool
   * calls may still be in flight) transparently reopens on the next touch
   * instead of surfacing the closed-connection error. WAL
   * journaling plus busy_timeout make the extra connection safe - the chat
   * subsystem already runs as several concurrent connections by design.
   *
   * OWNERSHIP RULE: reopen serves READS and in-flight callers only. After a
   * reload, the RELOADED instance owns the runtime_state journal rows, so
   * post-dispose journal writes must no-op - they are guarded by the
   * disposed flag at their call sites in src/runtime.ts, checked BEFORE any
   * db access reaches this accessor. Do not move that guard in here: this
   * method cannot distinguish a legitimate in-flight caller from a stale
   * writer.
   *
   * Reopen caveat: a `:memory:` database has no file behind it, so a
   * close-then-use cycle on one yields a brand-new EMPTY database. No
   * production path does that (:memory: is test-only and tests never use the
   * instance after close), but keep it that way - use a tmp-file db if a
   * test needs close-then-use.
   */
  get #db(): Database {
    if (this.#handle === null) this.#open();
    return this.#handle!;
  }

  // The engine facades get the same treatment as #db: every accessor
  // ensures an open connection first, so delegation routes through the
  // facade REBUILT by the reopen rather than the stale one. Without this,
  // a post-close chat call would reach the old ChatStore's captured handle
  // and throw "Cannot use a closed database" even though ThatchDB itself
  // reopened.
  get #predictions(): PredictionEngine {
    if (this.#handle === null) this.#open();
    return this.#predictionsStore;
  }

  get #behaviors(): BehaviorEngine {
    if (this.#handle === null) this.#open();
    return this.#behaviorsStore;
  }

  get #locutus(): LocutusEngine {
    if (this.#handle === null) this.#open();
    return this.#locutusStore;
  }

  get #chat(): ChatStore {
    if (this.#handle === null) this.#open();
    return this.#chatStore;
  }

  #open(): void {
    const path = this.#path;
    // SQLite creates the file but not its parent directory. On a fresh
    // machine the default path (~/.config/thatch/thatch.db) has no dir yet, so
    // create it here - otherwise every command fails with SQLITE_CANTOPEN.
    // `:memory:` and other special paths have no meaningful parent to create.
    if (path !== ":memory:" && !path.startsWith("file:")) {
      mkdirSync(dirname(path), { recursive: true });
    }
    const db = new Database(path, { create: true });
    // busy_timeout FIRST, before any other statement: everything that
    // follows (the WAL switch, schema creation) then waits for a lock
    // instead of failing at once. With no wait configured, a concurrent
    // open of the same database failed instantly with SQLITE_BUSY (issue
    // #30: observed 1 of 6 and 2 of 8 parallel opens failing this way on a
    // service that shares one store across agent sessions).
    db.run("PRAGMA busy_timeout = 5000");
    // The WAL switch itself also needs a bounded retry: it takes a short
    // exclusive lock, and the busy handler does not reliably cover that
    // transition - marker-synchronized opens of a fresh database still
    // threw instant SQLITE_BUSY here with busy_timeout already set
    // (verified while fixing issue #30). The switch is idempotent, so a
    // retry that lands after another process finished the switch is
    // harmless.
    for (let attempt = 0; ; attempt++) {
      try {
        db.run("PRAGMA journal_mode = WAL");
        break;
      } catch (err) {
        if (attempt >= 50 || !isBusyError(err)) throw err;
        Bun.sleepSync(10);
      }
    }
    // Enforce FK constraints per connection. The prediction tables use
    // ON DELETE CASCADE for edges and provenance; enabling this pragma
    // ensures those cascades fire. Also enforces the entries table's
    // existing FK to stores(name), which was declarative but unenforced
    // before this branch.
    db.run("PRAGMA foreign_keys = ON");
    this.#handle = db;
    // The engine facades hold the Database handle they were constructed
    // with, so a reopened connection rebuilds them. They are stateless
    // views over SQLite - all durable state lives in the tables - so
    // reconstruction is lossless.
    this.#predictionsStore = new PredictionEngine(db);
    this.#behaviorsStore = new BehaviorEngine(db);
    this.#locutusStore = new LocutusEngine(db);
    this.#chatStore = new ChatStore(db, {
      resumableSessions: this.#chatResumableSessions,
      parentedSessions: this.#chatParentedSessions ?? parentedSessionIds,
    });
    this.#initSchema();
  }

  // ---------------------------------------------------------------------------
  // Schema
  // ---------------------------------------------------------------------------

  #initSchema(): void {
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS stores (
        name TEXT PRIMARY KEY
      )
    `);

    // Cache mapping worktree directories to their main checkout and repo
    // identity, recorded by detectRepo while the directory is alive. When the
    // worktree is deleted (merged and cleaned up), identity recovery and the
    // watcher cwd fallback read this instead of failing. Never delete the
    // table on upgrade - the whole point is surviving restarts.
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS repo_paths (
        worktree_path TEXT PRIMARY KEY,
        main_path     TEXT NOT NULL,
        repo_slug     TEXT NOT NULL,
        resolved_at   INTEGER NOT NULL
      )
    `);

    this.#db.run(`
      CREATE TABLE IF NOT EXISTS entries (
        slug      TEXT NOT NULL,
        store     TEXT NOT NULL REFERENCES stores(name),
        label     TEXT NOT NULL,
        content   TEXT NOT NULL,
        embedding BLOB,
        model     TEXT,
        branch    TEXT,
        confidence INTEGER,
        archived  INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        recall_count INTEGER NOT NULL DEFAULT 0,
        last_recalled_at TEXT,
        PRIMARY KEY (slug, store)
      )
    `);

    this.#db.run(`
      CREATE TABLE IF NOT EXISTS dedup_pairs (
        store     TEXT NOT NULL,
        slug_a    TEXT NOT NULL,
        slug_b    TEXT NOT NULL,
        status    TEXT NOT NULL,
        checked_at TEXT NOT NULL,
        PRIMARY KEY (store, slug_a, slug_b)
      )
    `);

    this.#db.run(`
      CREATE TABLE IF NOT EXISTS prediction_matchers (
        id          TEXT PRIMARY KEY,
        store       TEXT NOT NULL REFERENCES stores(name),
        description TEXT NOT NULL,
        embedding   BLOB,
        model       TEXT,
        created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
      )
    `);

    this.#db.run(`
      CREATE TABLE IF NOT EXISTS predictions (
        id              TEXT PRIMARY KEY,
        store           TEXT NOT NULL REFERENCES stores(name),
        statement       TEXT NOT NULL,
        rationale       TEXT,
        embedding       BLOB,
        model           TEXT,
        confidence      REAL NOT NULL DEFAULT 0.5,
        confirm_count   REAL NOT NULL DEFAULT 0,
        disconfirm_count REAL NOT NULL DEFAULT 0,
        created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
      )
    `);

    this.#db.run(`
      CREATE TABLE IF NOT EXISTS prediction_edges (
        matcher_id    TEXT NOT NULL,
        prediction_id TEXT NOT NULL,
        weight        REAL NOT NULL DEFAULT 1.0,
        created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        PRIMARY KEY (matcher_id, prediction_id),
        FOREIGN KEY (matcher_id) REFERENCES prediction_matchers(id) ON DELETE CASCADE,
        FOREIGN KEY (prediction_id) REFERENCES predictions(id) ON DELETE CASCADE
      )
    `);

    this.#db.run(`
      CREATE TABLE IF NOT EXISTS prediction_provenance (
        id            TEXT PRIMARY KEY,
        prediction_id TEXT NOT NULL,
        signal        TEXT NOT NULL,
        detail        TEXT,
        created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        FOREIGN KEY (prediction_id) REFERENCES predictions(id) ON DELETE CASCADE
      )
    `);

    // Pairwise dedup verdicts for predictions (the prediction-side analog of
    // dedup_pairs). findPredictionDuplicates skips pairs recorded here;
    // prediction_mark_checked writes them. The id pair is stored in canonical
    // sorted order so (A,B) and (B,A) are the same row - readers must sort
    // identically.
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS prediction_dedup_pairs (
        store      TEXT NOT NULL,
        id_a       TEXT NOT NULL,
        id_b       TEXT NOT NULL,
        status     TEXT NOT NULL,
        checked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        PRIMARY KEY (store, id_a, id_b)
      )
    `);

    // Behavior engine: the LLM's codified self-discipline rules. Same
    // shape as the prediction engine (matchers, behaviors, edges,
    // provenance) but separate tables because the semantics differ.
    // Predictions model what the USER wants; behaviors model what the
    // LLM should do. The LLM grades its own behaviors (ham/spam), while
    // the user is the ground truth for predictions.
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS behavior_matchers (
        id          TEXT PRIMARY KEY,
        store       TEXT NOT NULL REFERENCES stores(name),
        description TEXT NOT NULL,
        embedding   BLOB,
        model       TEXT,
        created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
      )
    `);

    this.#db.run(`
      CREATE TABLE IF NOT EXISTS behaviors (
        id              TEXT PRIMARY KEY,
        store           TEXT NOT NULL REFERENCES stores(name),
        statement       TEXT NOT NULL,
        rationale       TEXT,
        embedding       BLOB,
        model           TEXT,
        confidence      REAL NOT NULL DEFAULT 0.5,
        confirm_count   REAL NOT NULL DEFAULT 0,
        disconfirm_count REAL NOT NULL DEFAULT 0,
        created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
      )
    `);

    this.#db.run(`
      CREATE TABLE IF NOT EXISTS behavior_edges (
        matcher_id   TEXT NOT NULL,
        behavior_id  TEXT NOT NULL,
        weight       REAL NOT NULL DEFAULT 1.0,
        created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        PRIMARY KEY (matcher_id, behavior_id),
        FOREIGN KEY (matcher_id) REFERENCES behavior_matchers(id) ON DELETE CASCADE,
        FOREIGN KEY (behavior_id) REFERENCES behaviors(id) ON DELETE CASCADE
      )
    `);

    this.#db.run(`
      CREATE TABLE IF NOT EXISTS behavior_provenance (
        id           TEXT PRIMARY KEY,
        behavior_id  TEXT NOT NULL,
        signal       TEXT NOT NULL,
        detail       TEXT,
        created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        FOREIGN KEY (behavior_id) REFERENCES behaviors(id) ON DELETE CASCADE
      )
    `);

    // Locutus engine: the user's drafting-voice rules. Same shape as the
    // prediction and behavior engines (matchers, rules, edges,
    // provenance) but separate tables because the semantics differ:
    // locutus rows describe how the user writes so prose drafted on
    // their behalf can match their voice. Every row is pinned to the
    // global store at the call sites - the drafting voice belongs to
    // the person, not the repo.
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS locutus_matchers (
        id          TEXT PRIMARY KEY,
        store       TEXT NOT NULL REFERENCES stores(name),
        description TEXT NOT NULL,
        embedding   BLOB,
        model       TEXT,
        created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
      )
    `);

    this.#db.run(`
      CREATE TABLE IF NOT EXISTS locutus_rules (
        id              TEXT PRIMARY KEY,
        store           TEXT NOT NULL REFERENCES stores(name),
        statement       TEXT NOT NULL,
        rationale       TEXT,
        embedding       BLOB,
        model           TEXT,
        confidence      REAL NOT NULL DEFAULT 0.5,
        confirm_count   REAL NOT NULL DEFAULT 0,
        disconfirm_count REAL NOT NULL DEFAULT 0,
        created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
      )
    `);

    this.#db.run(`
      CREATE TABLE IF NOT EXISTS locutus_edges (
        matcher_id    TEXT NOT NULL,
        locutus_rule_id TEXT NOT NULL,
        weight        REAL NOT NULL DEFAULT 1.0,
        created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        PRIMARY KEY (matcher_id, locutus_rule_id),
        FOREIGN KEY (matcher_id) REFERENCES locutus_matchers(id) ON DELETE CASCADE,
        FOREIGN KEY (locutus_rule_id) REFERENCES locutus_rules(id) ON DELETE CASCADE
      )
    `);

    this.#db.run(`
      CREATE TABLE IF NOT EXISTS locutus_provenance (
        id            TEXT PRIMARY KEY,
        locutus_rule_id TEXT NOT NULL,
        signal        TEXT NOT NULL,
        detail        TEXT,
        created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        FOREIGN KEY (locutus_rule_id) REFERENCES locutus_rules(id) ON DELETE CASCADE
      )
    `);

    // Cross-session chat: the machine-wide session directory and message
    // inbox, shared by every opencode process (delivery itself stays local
    // to each host process - see src/chat.ts). Display-name uniqueness is
    // case-insensitive ("Landru" and "landru" are one name), so two visually
    // identical identities cannot coexist. Message endpoints are plain
    // columns, not foreign keys, on purpose: unregistering a session must
    // not be blocked by message history, and a departed sender still
    // renders under the name snapshotted on its message rows (legacy rows
    // without a snapshot degrade to an unknown name) rather than vanishing.
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS chat_sessions (
        session_id    TEXT PRIMARY KEY,
        name          TEXT NOT NULL UNIQUE COLLATE NOCASE,
        topic         TEXT,
        project       TEXT,
        host_kind     TEXT NOT NULL DEFAULT ('opencode'),
        registered_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        last_seen     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        auto          INTEGER NOT NULL DEFAULT 0,
        worktree      TEXT NOT NULL DEFAULT ('')
      )
    `);

    // delivered_at is the last wake-prompt stamp: set when the recipient's
    // host accepts a nudge, restamped on re-nudges (which resets the
    // re-nudge timer). read_at is set when the recipient drains its inbox.
    // via_broadcast marks rows a chat_broadcast fan-out created, so the
    // tail feed can render one broadcast line instead of N direct sends.
    // from_name/to_name snapshot each participant's roster name at send
    // time: names are never reused, so the snapshot cannot go stale the
    // way a cache would, and it survives the participant leaving the
    // directory.
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS chat_messages (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        from_session  TEXT NOT NULL,
        to_session    TEXT NOT NULL,
        body          TEXT NOT NULL,
        created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        delivered_at  TEXT,
        read_at       TEXT,
        via_broadcast INTEGER NOT NULL DEFAULT 0,
        from_name     TEXT,
        to_name       TEXT
      )
    `);

    this.#db.run("INSERT OR IGNORE INTO stores (name) VALUES ('global')");

    // Wake-budget accounting: one row per wake PROMPT sent to a recipient,
    // written at send time (before the delivered_at stamp), so a failed
    // stamp cannot turn the nudge cap into an uncounted re-delivery loop.
    // Shared state on purpose: the poller enforces the cap here, and
    // chat_send in any other process reads the same budget. Rows outside
    // the rolling one-hour window are pruned by the poller's hourly sweep.
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS chat_wakes (
        to_session TEXT NOT NULL,
        at         TEXT NOT NULL
      )
    `);
    this.#db.run("CREATE INDEX IF NOT EXISTS idx_chat_wakes_window ON chat_wakes (to_session, at)");

    // Per-base name counters for assigned chat names. A row only ever
    // increments (never on prune), so a name is minted exactly once.
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS chat_name_counters (
        base TEXT PRIMARY KEY,
        next INTEGER NOT NULL DEFAULT 1
      )
    `);

    // Reaped auto-registered rows leave their name-to-session binding here,
    // so the SAME session can reclaim its name when it re-registers (a
    // crash-and-resume must not churn the identity). Names are still never
    // reissued to a DIFFERENT session: a claim only ever resolves for the
    // session id it was recorded with.
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS chat_name_claims (
        name       TEXT PRIMARY KEY,
        session_id TEXT NOT NULL
      )
    `);

    // Leave tombstones. Written on every path that removes a directory row
    // while the session stays alive; suppresses auto-registration so the
    // next idle event cannot silently re-register the session. reason
    // distinguishes the leaves a RESUME may undo from the leaves that
    // persist: 'exit' (the wrap-up exit's unregister - the host vanished,
    // so restoring the session rejoins it) clears at the startup-resume and
    // prompt paths; 'explicit' (the chat_unregister tool - a deliberate
    // leave) persists until the session explicitly rejoins via
    // chat_register; 'deleted' (session.deleted bookkeeping - there is no
    // restore path for a deleted session, and a resumed subordinate's
    // rejoin is desired). Survives the directory-row delete, which is the
    // point.
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS chat_leave_tombstones (
        session_id TEXT PRIMARY KEY,
        left_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        reason     TEXT NOT NULL DEFAULT 'explicit'
      )
    `);

    // Sessions the plugin itself created as machinery (direct-extraction
    // children). The in-memory child maps that keep these sessions out of
    // the chat directory are lost on plugin reloads and daemon restarts;
    // a marker here is durable, so the auto-registration paths refuse the
    // session even when the maps were lost. Markers age out with the
    // auto-row TTL (session ids are never reused).
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS chat_machinery (
        session_id TEXT PRIMARY KEY,
        reason     TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
      )
    `);

    // Hook-parent-process -> session mapping (Claude Code identity anchor):
    // hooks learn the true session id from the host's hook payload and run
    // as children of the same process that spawned the MCP server, so the
    // server resolves its own parent pid against this table - an identity
    // the model cannot claim. Rows are timestamped; stale rows are ignored
    // (pid reuse) rather than deleted.
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS chat_host_pids (
        ppid       INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL,
        seen_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
      )
    `);

    // Volatile plugin-runtime state, persisted so a v2 plugin reload (the
    // host rebuilds the location graph and re-runs setup) or a process
    // restart can rehydrate instead of silently dropping it. The writer's
    // pid is the discriminator: a row written by the CURRENT process means
    // "reload - keep and rehydrate"; a row from another (dead) pid means
    // "restart - prune unless the session was resumed".
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS runtime_state (
        kind       TEXT NOT NULL,
        session_id TEXT NOT NULL,
        directory  TEXT NOT NULL DEFAULT '',
        value      TEXT NOT NULL,
        pid        INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        PRIMARY KEY (kind, session_id)
      )
    `);

    // The forget promise's guard ledger: every deliberate forget writes a
    // row here, and every remember checks it before writing. "Deleted, and
    // guarded" - a display of deleted content reaching the extractor
    // re-minted a forgotten memory once (November 2026), and this table is
    // the backstop that makes the re-mint a held, surfaced write instead.
    // The chat_leave_tombstones precedent ages out; these do NOT - chat
    // rows are leave markers for never-reused session ids, while this
    // table guards re-mintable content, which is the whole point. PK
    // allows one row per content generation per label; INSERT OR REPLACE
    // upserts (a version-skew byte-identical re-save, later forgotten
    // again, targets the standing row - a plain INSERT would throw).
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS memory_tombstones (
        store        TEXT NOT NULL,
        slug         TEXT NOT NULL,
        label        TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        embedding    BLOB,
        forgotten_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        PRIMARY KEY (store, slug, content_hash)
      )
    `);

    // Identity-drift ledger: one row per worktree directory whose derived
    // repo slug changed between resolutions (a renamed/moved/re-hosted repo).
    // Written by the repoPathCache adapter's noteDrift when recordRepoPath
    // detects the change; read by the session-start hygiene notice, the
    // doctor, and the `stores rename` diagnosis mode. The dismissed flag
    // exists solely for `thatch stores rename --force`'s pre-written
    // inverse pair (a dismissed notice must not resurrect on re-detection
    // of the same pair); user-initiated dismissal deletes rows instead. A
    // rename resolves (deletes) every row whose old_slug matches, across
    // all paths.
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS identity_drift (
        worktree_path       TEXT PRIMARY KEY,
        old_slug            TEXT NOT NULL,
        new_slug            TEXT NOT NULL,
        detected_at         INTEGER NOT NULL,
        upstream_slug       TEXT,
        upstream_checked_at INTEGER,
        dismissed           INTEGER NOT NULL DEFAULT 0
      )
    `);

    // The notification journal: one row per sendNotification delivery
    // attempt (src/notify.ts records it; outcome is delivered / failed /
    // suppressed / unsupported). Desktop banners are write-only - an
    // osascript banner's text cannot be selected or copied, and clicking
    // one opens a Script Editor file dialog - so this table is the
    // durable, readable record of what was said, read back by
    // `thatch notifications`. Append-only and never pruned: a row is
    // tiny and a machine emits a handful per day.
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS notify_journal (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        channel    TEXT NOT NULL,
        source     TEXT NOT NULL DEFAULT '',
        title      TEXT NOT NULL DEFAULT '',
        message    TEXT NOT NULL,
        outcome    TEXT NOT NULL
      )
    `);

    // The filed-report registry: one row per issue the user's agent filed
    // through the report-filing skills (number/url/title are the tracker's
    // PUBLIC fields - the registry never stores anything private, and it
    // never leaves the machine). The release-check loop matches new
    // releases against these rows. Upsert-ignored on number: a re-file or
    // a retry after a partial run records nothing twice.
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS filed_reports (
        number    INTEGER PRIMARY KEY,
        url       TEXT NOT NULL,
        title     TEXT NOT NULL,
        filed_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
      )
    `);

    // The release check's cursor (single row, id pinned to 1): the daily
    // cap timestamp, the last release id seen, and the filed issues the
    // user has already been notified about. Deliberately NOT runtime_state
    // (the plugin's rehydration sweep deletes unknown-kind rows from dead
    // pids, and the cursor must survive restarts) and NOT the tmp cache
    // (reapers and divergent TMPDIR - the regime-marker comment's rule:
    // durable state lives beside the DB).
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS release_check_state (
        id                    INTEGER PRIMARY KEY CHECK (id = 1),
        checked_at            INTEGER NOT NULL DEFAULT 0,
        last_seen_release_id  INTEGER NOT NULL DEFAULT 0,
        notified_issue_ids    TEXT NOT NULL DEFAULT '[]'
      )
    `);

    this.#migrateColumns();
    this.#migrateEmptyBranchScope();
    this.#migrateChatNameCollation();
    this.#migrateChatTopic();
    this.#migrateChatHostKind();
    this.#migrateChatBroadcastFlag();
    this.#migrateChatMessageNameSnapshot();
    this.#migrateChatAuto();
    this.#migrateChatWorktree();
    this.#migrateChatHostPid();
    this.#migrateRuntimeStateDirectory();
    this.#migrateChatLeaveReason();
    this.#sweepPhantomPredictionPairs();
  }

  // A prediction pair verdict is garbage by construction when either id is
  // not a live prediction in the pair's own store: prediction_dedup_pairs
  // has no FK, its only reader (PredictionEngine.#checkedPairs) joins
  // nothing, so such a row suppresses nothing. Prediction ids are UUIDs no
  // write path ever reuses, so a missing id can never become live again.
  // Three sources produce these rows: fabricated ids (prediction_mark_checked
  // accepted anything before validation), the merge flow (record 'duplicate',
  // then delete the loser), and wrong-store ids (real predictions that live
  // in a different store's rows). The memory side's dedup_pairs does NOT
  // qualify for a sweep: slugs are derived from content and a forgotten slug
  // can legitimately be re-created, so a stale-looking verdict there can
  // become meaningful again. Runs on every open; idempotent, and the
  // correlated NOT EXISTS probes are PK lookups on small tables.
  #sweepPhantomPredictionPairs(): void {
    this.#db.run(`
      DELETE FROM prediction_dedup_pairs
      WHERE NOT EXISTS (
              SELECT 1 FROM predictions
              WHERE predictions.id = prediction_dedup_pairs.id_a
                AND predictions.store = prediction_dedup_pairs.store
            )
         OR NOT EXISTS (
              SELECT 1 FROM predictions
              WHERE predictions.id = prediction_dedup_pairs.id_b
                AND predictions.store = prediction_dedup_pairs.store
            )
    `);
  }

  // chat_leave_tombstones tables created before the reason column lack it;
  // the ALTER adds it, and existing rows read as explicit (which they were
  // - every tombstone writer predating the column was a leave that should
  // persist until an explicit rejoin).
  #migrateChatLeaveReason(): void {
    const cols = (this.#db.query("PRAGMA table_info(chat_leave_tombstones)").all() as any[]).map((r) => r.name);
    if (cols.length > 0 && !cols.includes("reason")) {
      this.#db.run("ALTER TABLE chat_leave_tombstones ADD COLUMN reason TEXT NOT NULL DEFAULT 'explicit'");
    }
  }

  #migrateRuntimeStateDirectory(): void {
    const cols = (this.#db.query("PRAGMA table_info(runtime_state)").all() as any[]).map((r) => r.name);
    if (cols.length > 0 && !cols.includes("directory")) {
      this.#db.run("ALTER TABLE runtime_state ADD COLUMN directory TEXT NOT NULL DEFAULT ''");
    }
  }

  // chat_sessions tables created before the auto column lack it; the ALTER
  // adds it, and existing rows read as manual (which they were - auto is
  // only set by the assigned-name registration path).
  #migrateChatAuto(): void {
    const cols = (this.#db.query("PRAGMA table_info(chat_sessions)").all() as any[]).map((r) => r.name);
    if (cols.length > 0 && !cols.includes("auto")) {
      this.#db.run("ALTER TABLE chat_sessions ADD COLUMN auto INTEGER NOT NULL DEFAULT 0");
    }
  }

  // chat_sessions tables created before the host_kind column lack it; the
  // ALTER adds it, and existing rows read as opencode (which they were).
  #migrateChatHostKind(): void {
    const cols = (this.#db.query("PRAGMA table_info(chat_sessions)").all() as any[]).map((r) => r.name);
    if (cols.length > 0 && !cols.includes("host_kind")) {
      this.#db.run("ALTER TABLE chat_sessions ADD COLUMN host_kind TEXT NOT NULL DEFAULT 'opencode'");
    }
  }

  // chat_sessions tables created before the worktree column lack it; the
  // ALTER adds it, and existing rows read as undetected (rendered as no
  // loc token in chat_list) - they registered before the capture existed.
  #migrateChatWorktree(): void {
    const cols = (this.#db.query("PRAGMA table_info(chat_sessions)").all() as any[]).map((r) => r.name);
    if (cols.length > 0 && !cols.includes("worktree")) {
      this.#db.run("ALTER TABLE chat_sessions ADD COLUMN worktree TEXT NOT NULL DEFAULT ''");
    }
  }

  // The released schema has no host_pid column (liveness is heartbeat age;
  // see chatLiveness). A development database may carry one; drop it so
  // every database matches a fresh install.
  #migrateChatHostPid(): void {
    const cols = (this.#db.query("PRAGMA table_info(chat_sessions)").all() as any[]).map((r) => r.name);
    if (cols.includes("host_pid")) {
      this.#db.run("ALTER TABLE chat_sessions DROP COLUMN host_pid");
    }
  }

  // chat_messages tables created before the via_broadcast column lack it;
  // the ALTER adds it, and existing rows read as direct sends (which they
  // were).
  #migrateChatBroadcastFlag(): void {
    const cols = (this.#db.query("PRAGMA table_info(chat_messages)").all() as any[]).map((r) => r.name);
    if (cols.length > 0 && !cols.includes("via_broadcast")) {
      this.#db.run("ALTER TABLE chat_messages ADD COLUMN via_broadcast INTEGER NOT NULL DEFAULT 0");
    }
  }

  // chat_messages tables created before the name snapshot columns lack
  // them; the ALTER adds both. Rows written before the migration keep NULL
  // names: no snapshot was captured at their send. Rendering falls back to
  // the live roster join for those rows, and to the unknown-departed
  // fallback when the sender has also left.
  #migrateChatMessageNameSnapshot(): void {
    const cols = (this.#db.query("PRAGMA table_info(chat_messages)").all() as any[]).map((r) => r.name);
    if (cols.length > 0) {
      if (!cols.includes("from_name")) {
        this.#db.run("ALTER TABLE chat_messages ADD COLUMN from_name TEXT");
      }
      if (!cols.includes("to_name")) {
        this.#db.run("ALTER TABLE chat_messages ADD COLUMN to_name TEXT");
      }
    }
  }

  // chat_sessions tables created before the topic column lack it; the
  // ALTER adds it, and rows degrade to a NULL topic (rendered as no topic
  // in chat_list).
  #migrateChatTopic(): void {
    const cols = (this.#db.query("PRAGMA table_info(chat_sessions)").all() as any[]).map((r) => r.name);
    if (cols.length > 0 && !cols.includes("topic")) {
      this.#db.run("ALTER TABLE chat_sessions ADD COLUMN topic TEXT");
    }
  }

  // Databases created before recall telemetry lack these columns; the CREATE
  // above only covers fresh files.
  #migrateColumns(): void {
    const existing = new Set(
      (this.#db.query("PRAGMA table_info(entries)").all() as any[]).map((r) => r.name),
    );
    const wanted: [string, string][] = [
      ["recall_count", "INTEGER NOT NULL DEFAULT 0"],
      ["last_recalled_at", "TEXT"],
      ["archived", "INTEGER NOT NULL DEFAULT 0"],
    ];
    for (const [col, decl] of wanted) {
      if (!existing.has(col)) {
        this.#db.run(`ALTER TABLE entries ADD COLUMN ${col} ${decl}`);
      }
    }
  }

  // Rows written before branch-scope normalization can carry branch = ''
  // (an agent passed an empty string - a detached HEAD yields "" from
  // git branch --show-current). An empty string passes the IS NOT NULL
  // filters, so such rows inflated hygiene's orphaned-branch list while
  // memory_list rendered no branch marker for them. Git refnames cannot be
  // empty, so '' is never a legitimate scope; normalize to unscoped.
  // Idempotent: a second open matches zero rows.
  #migrateEmptyBranchScope(): void {
    this.#db.run("UPDATE entries SET branch = NULL WHERE branch = ''");
  }

  // A chat_sessions table created before the NOCASE uniqueness change has a
  // case-SENSITIVE unique constraint, which let "Landru" and "landru"
  // coexist as distinct identities. SQLite cannot ALTER a column
  // constraint, so the repair is a table rebuild. Detection reads the
  // stored CREATE statement from sqlite_master: the NOCASE schema text
  // contains COLLATE NOCASE, the older one does not. Colliding rows
  // collapse via INSERT OR IGNORE (one row wins per case group; scan order
  // decides which). chat_messages has no foreign key into this table, so
  // message history survives untouched.
  //
  // ORDERING TRAP: the rebuild's CREATE and SELECT are pinned to the
  // columns the OLDEST chat_sessions schema had, because a legacy table
  // only has those columns - a SELECT naming a newer column would throw.
  // This migration must run BEFORE any ALTER-based chat_sessions migration
  // (which add newer columns afterward); when adding a column to
  // chat_sessions, extend the ALTER-based migrations, not this SELECT.
  #migrateChatNameCollation(): void {
    const row = this.#db
      .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'chat_sessions'")
      .get() as any;
    if (!row?.sql || /COLLATE\s+NOCASE/i.test(row.sql)) return;
    this.transaction(() => {
      this.#db.run(`
        CREATE TABLE chat_sessions_migrated (
          session_id    TEXT PRIMARY KEY,
          name          TEXT NOT NULL UNIQUE COLLATE NOCASE,
          project       TEXT,
          registered_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
          last_seen     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
        )
      `);
      this.#db.run("INSERT OR IGNORE INTO chat_sessions_migrated SELECT session_id, name, project, registered_at, last_seen FROM chat_sessions");
      this.#db.run("DROP TABLE chat_sessions");
      this.#db.run("ALTER TABLE chat_sessions_migrated RENAME TO chat_sessions");
    });
  }

  // ---------------------------------------------------------------------------
  // Stores
  // ---------------------------------------------------------------------------

  /** Lists all store names in the database. */
  listStores(): string[] {
    return this.#db
      .query("SELECT name FROM stores ORDER BY name")
      .all()
      .map((r: any) => r.name);
  }

  /** Ensures a store exists, creating it if it doesn't. Idempotent. */
  ensureStore(name: string): void {
    this.#db.run("INSERT OR IGNORE INTO stores (name) VALUES (?)", [name]);
  }

  // ---------------------------------------------------------------------------
  // Store rename + identity drift
  // ---------------------------------------------------------------------------

  /**
   * Renames a store atomically: every referencing row moves with it. All
   * refusal checks run INSIDE the transaction - a pre-transaction check is
   * a TOCTOU window (a concurrent ensureStore auto-create can mint newName
   * in the gap and turn the friendly refusal into a raw PK conflict; the
   * same lock-ordering lesson the remember write teaches). FK enforcement
   * (PRAGMA foreign_keys = ON) dictates the body order: the new store row
   * must exist before children are repointed, and the old row is deleted
   * last. `chat_sessions.project` and `repo_paths.repo_slug` carry the same
   * slug without being `store` columns, so they are repointed too - the
   * chat repoint is load-bearing (register() on an existing row never
   * updates project) and the repo_paths UPDATE preserves deleted-worktree
   * identity recovery under the new name.
   *
   * `inverseDismissPaths` is the --force escape hatch's ledger: paths that
   * will keep deriving oldName from an unchanged remote. Each gets a
   * pre-dismissed drift row for the inverse pair (old_slug=newName), so
   * noteDrift's same-pair rule keeps the notice those paths would otherwise
   * raise silent - the user chose this stranding knowingly.
   */
  renameStore(
    oldName: string,
    newName: string,
    opts?: { inverseDismissPaths?: string[] },
  ): { ok: true; repointed: Record<string, number> } | { ok: false; error: string } {
    const repointed: Record<string, number> = {};
    // Refusals are collected, not returned from inside the try: a return
    // would skip the COMMIT and leave the transaction open (the next use
    // of the connection then dies on "cannot start a transaction within a
    // transaction"). The remember write commits its refusal the same way.
    let refusal: string | null = null;
    try {
      this.#db.exec("BEGIN IMMEDIATE");
      try {
        // Reserved names refuse before everything: renaming FROM global or
        // unknown fights every hard-coded consumer (the global re-seed, the
        // hygiene scan, locutus, the user-model bundle), and renaming INTO
        // unknown or global strands the store - both spellings degrade to
        // "global" at the tool layer and CLI context, so the renamed store
        // would be unreachable by name.
        if (oldName === "global" || oldName === "unknown" || newName === "global" || newName === "unknown") {
          refusal = `store rename: "global" and "unknown" are reserved store names`;
        } else if (oldName === newName) {
          refusal = `store rename: "${oldName}" already has that name`;
        } else if (!this.listStores().includes(oldName)) {
          refusal = `store rename: no store named "${oldName}"`;
        } else if (this.listStores().includes(newName)) {
          refusal = `store rename: a store named "${newName}" already exists - refusing to merge`;
        }

        if (!refusal) {
          // MAINTENANCE: a new table with a `store` column must join this
          // list, or `stores rename` strands its rows under the old name.
          this.ensureStore(newName);
          const changes = (): number => (this.#db.query("SELECT changes() AS n").get() as any).n;
          const count = (table: string): number => {
            this.#db.run(`UPDATE ${table} SET store = ? WHERE store = ?`, [newName, oldName]);
            return changes();
          };
          for (const table of [
            "entries",
            "dedup_pairs",
            "memory_tombstones",
            "predictions",
            "prediction_matchers",
            "prediction_dedup_pairs",
            "behaviors",
            "behavior_matchers",
            "locutus_rules",
            "locutus_matchers",
          ]) {
            repointed[table] = count(table);
          }
          this.#db.run("UPDATE chat_sessions SET project = ? WHERE project = ?", [newName, oldName]);
          repointed["chat_sessions.project"] = changes();

          if (opts?.inverseDismissPaths?.length) {
            const now = Date.now();
            for (const p of opts.inverseDismissPaths) {
              this.#db.run(
                `INSERT INTO identity_drift (worktree_path, old_slug, new_slug, detected_at, upstream_slug, upstream_checked_at, dismissed)
                 VALUES (?, ?, ?, ?, NULL, ?, 1)
                 ON CONFLICT(worktree_path) DO UPDATE SET
                   old_slug = excluded.old_slug,
                   new_slug = excluded.new_slug,
                   detected_at = excluded.detected_at,
                   upstream_slug = NULL,
                   upstream_checked_at = excluded.upstream_checked_at,
                   dismissed = 1`,
                [p, newName, oldName, now, now],
              );
            }
          }

          this.#db.run("UPDATE repo_paths SET repo_slug = ? WHERE repo_slug = ?", [newName, oldName]);
          repointed["repo_paths"] = changes();

          // The rename resolves every drift row that named the old store as
          // its BEFORE side, on every path. The --force inverse rows written
          // above carry old_slug = newName and survive this delete.
          this.#db.run("DELETE FROM identity_drift WHERE old_slug = ?", [oldName]);

          this.#db.run("DELETE FROM stores WHERE name = ?", [oldName]);
        }
        this.#db.exec("COMMIT");
        if (refusal) return { ok: false, error: refusal };
        return { ok: true, repointed };
      } catch (err: any) {
        try {
          this.#db.exec("ROLLBACK");
        } catch {
          /* the transaction already failed closed */
        }
        throw err;
      }
    } catch (err: any) {
      if (isBusyError(err)) {
        return {
          ok: false,
          error: `store rename: the database was busy (another thatch process was writing) - the store was not renamed. Retry.`,
        };
      }
      return { ok: false, error: firstLine(err) };
    }
  }

  /** The worktree paths whose routing row points at a slug - the paths
   *  that will keep live-resolving against it (used by the rename's
   *  --force inverse pre-dismissal). */
  repoPathPathsBySlug(slug: string): string[] {
    return this.#db
      .query("SELECT worktree_path FROM repo_paths WHERE repo_slug = ?")
      .all(slug)
      .map((r: any) => r.worktree_path);
  }

  /** One identity_drift row, by canonical worktree path. */
  identityDriftGet(worktreePath: string): IdentityDriftRow | null {
    return (this.#db.query("SELECT * FROM identity_drift WHERE worktree_path = ?").get(worktreePath) as any) ?? null;
  }

  /** Wholesale drift write for a NEW detection (different pair than any
   *  existing row): the caller applies the same-pair rule first. */
  identityDriftReplace(row: {
    worktreePath: string;
    oldSlug: string;
    newSlug: string;
    dismissed?: number;
  }): void {
    this.#db.run(
      `INSERT INTO identity_drift (worktree_path, old_slug, new_slug, detected_at, dismissed)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(worktree_path) DO UPDATE SET
         old_slug = excluded.old_slug,
         new_slug = excluded.new_slug,
         detected_at = excluded.detected_at,
         upstream_slug = NULL,
         upstream_checked_at = NULL,
         dismissed = excluded.dismissed`,
      [row.worktreePath, row.oldSlug, row.newSlug, Date.now(), row.dismissed ?? 0],
    );
  }

  /** Same-pair re-detection: the verdict (if any) still belongs to this
   *  pair, so only the detection time moves. */
  identityDriftTouchDetectedAt(worktreePath: string): void {
    this.#db.run("UPDATE identity_drift SET detected_at = ? WHERE worktree_path = ?", [
      Date.now(),
      worktreePath,
    ]);
  }

  /** All drift rows (doctor and the `stores rename` diagnosis). */
  listIdentityDrifts(): IdentityDriftRow[] {
    return this.#db.query("SELECT * FROM identity_drift ORDER BY detected_at").all() as IdentityDriftRow[];
  }

  /** The drift row for a worktree, tried against the caller's canonical
   *  candidate keys (raw path first, then realpath forms), non-dismissed
   *  rows only - the notice renders per live path, not per ledger row. */
  getIdentityDriftByPaths(candidatePaths: string[]): IdentityDriftRow | null {
    for (const p of candidatePaths) {
      const row = this.identityDriftGet(p);
      if (row && !row.dismissed) return row;
    }
    return null;
  }

  /** UPDATE-only verdict cache: a render-time resolution that loses a race
   *  with a concurrent rename (whose delete won) must not resurrect the
   *  row, so this never upserts. The oldSlug guard keeps a verdict earned
   *  for one pair from being stamped onto a row that a concurrent
   *  different-pair detection overwrote during the resolver's await.
   *  Pass upstreamSlug=null for the definitive self/not-found verdicts;
   *  leave checkedAt=null to leave the row unchecked (the
   *  transport-failure retry path). */
  setUpstreamVerdict(worktreePath: string, oldSlug: string, upstreamSlug: string | null, checkedAt: number | null): void {
    this.#db.run(
      "UPDATE identity_drift SET upstream_slug = ?, upstream_checked_at = ? WHERE worktree_path = ? AND old_slug = ?",
      [upstreamSlug, checkedAt, worktreePath, oldSlug],
    );
  }

  /** The --dismiss path: non-dismissed rows only - a --force pre-written
   *  inverse row is already silent and must not lose that protection.
   *  Returns the deleted-row count for the command's output. (The RENAME
   *  path's delete is inlined in renameStore's transaction, where the
   *  lock is already held.) */
  dismissIdentityDriftByOldSlug(oldSlug: string): number {
    this.#db.run("DELETE FROM identity_drift WHERE old_slug = ? AND dismissed = 0", [oldSlug]);
    return (this.#db.query("SELECT changes() AS n").get() as any).n;
  }

  /** Row removal for the render-time prune (worktree path no longer
   *  exists). */
  identityDriftDelete(worktreePath: string): void {
    this.#db.run("DELETE FROM identity_drift WHERE worktree_path = ?", [worktreePath]);
  }

  // ---------------------------------------------------------------------------
  // Entries
  // ---------------------------------------------------------------------------

  /**
   * Slugs are the primary key half derived from labels. Unicode letters and
   * digits are preserved so non-English labels don't collapse onto each other;
   * all-symbol labels fall back to a hash so no label ever maps to "".
   * ASCII labels produce the same slugs as earlier releases.
   */
  slugify(label: string): string {
    const slug = label
      .trim()
      .toLowerCase()
      .replace(/\s+/g, "-")
      .replace(/[^\p{L}\p{N}_-]/gu, "")
      .replace(/-+/g, "-");
    if (slug) return slug;

    let h = 0;
    for (const ch of label) {
      h = ((h << 5) - h + ch.codePointAt(0)!) | 0;
    }
    return "x" + (h >>> 0).toString(36);
  }

  entryExists(store: string, slug: string): boolean {
    const row = this.#db
      .query("SELECT 1 FROM entries WHERE slug = ? AND store = ?")
      .get(slug, store);
    return row !== null;
  }

  /**
   * Upserts a memory entry. Returns { ok: false } if a memory with the same
   * label already exists and `overwrite` is not set, or if the content
   * matches a tombstone (a memory deliberately deleted from this store -
   * the write is held, not saved, and the error field carries the full
   * surfaced message; `held` is metadata for tests and introspection, never
   * a formatting source).
   *
   * The tombstone guard governs ENTRY CREATION ONLY. A write carrying
   * overwrite: true that resolves to a live row at (slug, store) is an
   * update, not a creation - it skips the guard entirely, because
   * updating a live record cannot resurrect a deleted one and the
   * deleted sibling stays deleted. Bare saves and overwrites onto
   * absent labels are creations and keep the full guard, so the
   * recursion-loop threat (forgotten content silently re-minted under a
   * fresh label) stays blocked.
   *
   * The tombstone check runs BEFORE the label checks and before
   * ensureStore: a held write creates nothing, not even a store row, and a
   * label complaint would invite a retry that "fixes" the wrong thing.
   *
   * The whole check-and-insert sequence is write-lock-first (BEGIN
   * IMMEDIATE, forgetEntry's pattern): the lock is taken before the
   * tombstone read, so two thatch processes doing label maintenance on
   * one store serialize here - one commits, the other re-reads fresh
   * state under the lock and upserts - instead of racing a deferred
   * read snapshot into a busy failure the agent must retry its way out
   * of. A busy error from that wrapping is CAUGHT and returned on the
   * failure arm rather than thrown: a thrown remember would surface as
   * a host tool error instead of this tool's failure string, and the
   * runtime drain gate is fail-open on unreadable output shapes - a
   * failed write draining the buffer is the silent-loss class the
   * [saved] gate exists to prevent.
   */
  remember(
    store: string,
    label: string,
    content: string,
    embedding: Float32Array,
    model: string,
    opts?: { branch?: string; confidence?: number; overwrite?: boolean; archived?: boolean },
  ): { ok: true } | { ok: false; error: string; held?: { label: string; forgottenAt: string } } {
    const slug = this.slugify(label);
    type RememberResult = { ok: true } | { ok: false; error: string; held?: { label: string; forgottenAt: string } };

    // Write-lock-first: BEGIN IMMEDIATE takes the write lock at
    // transaction start, BEFORE any read (bun's transaction() wrapper
    // begins deferred, which would snapshot the tombstone and entry
    // reads before contending for the write lock - the failure mode the
    // lock ordering here exists to rule out). Inside the try on
    // purpose: a busy BEGIN (another process holds the write lock past
    // busy_timeout) must land on the failure arm like any other busy
    // error, and the rollback catch tolerates there being no
    // transaction to roll back.
    let out: RememberResult;
    try {
      this.#db.exec("BEGIN IMMEDIATE");
      // Creation vs update decides the guard: a near-duplicate's
      // tombstone polices the whole content neighborhood its live
      // sibling shares, so holding UPDATES there blocked legitimate
      // corrections of live siblings (November 2026 incidents - the
      // held corrections included polarity-negating ones, whose
      // embeddings sit close to the content they negate). Updates of
      // live rows pass; creations of any shape are guarded.
      const updatesLiveRow = opts?.overwrite === true && this.entryExists(store, slug);
      const guard = updatesLiveRow ? null : this.#findTombstoneMatch(store, content, embedding);
      if (guard) {
        out = {
          ok: false,
          error: heldMessage(store, label, guard),
          held: { label: guard.label, forgottenAt: guard.forgotten_at },
        };
      } else {
        this.ensureStore(store);
        out = this.#writeEntry(store, slug, label, content, embedding, model, opts);
      }
      this.#db.exec("COMMIT");
    } catch (err: any) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        /* the transaction already failed closed */
      }
      if (isBusyError(err)) {
        return {
          ok: false,
          error: `The memory was not saved - the store was busy (another thatch process was writing). Retry the write.`,
        };
      }
      throw err;
    }
    return out;
  }

  #writeEntry(
    store: string,
    slug: string,
    label: string,
    content: string,
    embedding: Float32Array,
    model: string,
    opts?: { branch?: string; confidence?: number; overwrite?: boolean; archived?: boolean },
  ): { ok: true } | { ok: false; error: string } {
    const blob = new Uint8Array(embedding.buffer, embedding.byteOffset, embedding.byteLength);
    // branch: "" is not a scope - git refnames cannot be empty, and a
    // detached HEAD yields "" from git branch --show-current, so an agent
    // reading it can pass the empty string by accident. Store unscoped.
    const branch = opts?.branch || null;
    const confidence = opts?.confidence ?? null;
    const archived = opts?.archived === true ? 1 : (opts?.archived === false ? 0 : null);
    const now = new Date().toISOString();

    if (!opts?.overwrite) {
      try {
        this.#db.run(
          `INSERT INTO entries (slug, store, label, content, embedding, model, branch, confidence, archived, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [slug, store, label, content, blob, model, branch, confidence, archived ?? 0, now, now] as any,
        );
        return { ok: true };
      } catch (err: any) {
        if (String(err?.code ?? err).includes("CONSTRAINT")) {
          return {
            ok: false,
            error: `A memory with label "${label}" already exists in store "${store}". ` +
              `Pass overwrite: true to replace it.`,
          };
        }
        throw err;
      }
    }

    const existing = this.#db
      .query("SELECT archived FROM entries WHERE slug = ? AND store = ?")
      .get(slug, store) as { archived: number } | null;

    if (existing && existing.archived && opts?.archived === undefined) {
      return {
        ok: false,
        error: `"${label}" is archived. Pass archived: true to keep it archived, or archived: false to unarchive it.`,
      };
    }

    // archived column for upsert: the INSERT VALUES always needs a non-null
    // value (NOT NULL constraint), so use archived ?? 0. To preserve the
    // existing value when the caller doesn't specify archived, the UPDATE
    // clause accepts a nullable extra param: NULL means "keep existing."
    this.#db.run(
      `
      INSERT INTO entries (slug, store, label, content, embedding, model, branch, confidence, archived, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(slug, store) DO UPDATE SET
        label = excluded.label,
        content = excluded.content,
        embedding = excluded.embedding,
        model = excluded.model,
        branch = COALESCE(excluded.branch, entries.branch),
        confidence = COALESCE(excluded.confidence, entries.confidence),
        archived = COALESCE(?, entries.archived),
        updated_at = excluded.updated_at
      `,
      [slug, store, label, content, blob, model, branch, confidence, archived ?? 0, now, now, archived] as any,
    );

    this.#db.run(
      "DELETE FROM dedup_pairs WHERE store = ? AND (slug_a = ? OR slug_b = ?)",
      [store, slug, slug],
    );

    return { ok: true };
  }

  /**
   * Brute-force cosine similarity search across the given stores.
   * When branch is specified, includes project-wide (branch IS NULL) plus
   * branch-specific entries. Does NOT stamp recall telemetry - telemetry
   * is stamped by recall()/recallWithTotal (the agent hasn't actually read
   * the memories yet when a nudge scan checks for relevance; the scan
   * itself uses searchWithTotal, which this method delegates to).
   */
  search(
    stores: string[],
    queryEmbedding: Float32Array,
    opts?: { branch?: string; limit?: number; includeArchived?: boolean },
  ): (MemoryRow & { _score: number })[] {
    return this.searchWithTotal(stores, queryEmbedding, opts).rows;
  }

  /**
   * Case-insensitive substring search over label and content - the
   * degraded path the CLI search and the memory_recall tool fall back to
   * when no embedding model is available (a runtime where the wasm
   * backend cannot load). No scoring and no recall telemetry: these rows
   * were found by text, not meaning. Newest-updated first, limit applied
   * after the scan. The branch and archived filters mirror the semantic
   * recall's semantics so a degraded answer never widens what the caller
   * asked to search.
   */
  lexicalSearch(
    stores: string[],
    query: string,
    opts?: { limit?: number; branch?: string; includeArchived?: boolean },
  ): MemoryRow[] {
    if (stores.length === 0) return [];
    const placeholders = stores.map(() => "?").join(", ");
    const filters = [`store IN (${placeholders})`];
    if (!opts?.includeArchived) filters.push("archived = 0");
    const params: string[] = [...stores];
    if (opts?.branch != null) {
      filters.push("(branch IS NULL OR branch = ?)");
      params.push(opts.branch);
    }
    const rows = this.#db
      .query(
        `SELECT slug, store, label, content, NULL AS embedding, model, branch, confidence, archived, created_at, updated_at, recall_count, last_recalled_at
         FROM entries
         WHERE ${filters.join(" AND ")}`,
      )
      .all(...params) as MemoryRow[];
    const needle = query.toLowerCase();
    return rows
      .filter((r) => r.label.toLowerCase().includes(needle) || r.content.toLowerCase().includes(needle))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .slice(0, opts?.limit ?? 10);
  }

  /**
   * Like search, but also counts every scored row at or above opts.minScore
   * BEFORE the limit slice. The recall nudge uses that count to say "top N
   * of M" instead of implying the capped list is the whole match set.
   * minScore additionally filters the returned rows before the slice, so
   * the limit caps output only - relevance stays the threshold's job.
   * Passing no minScore makes totalAbove count ALL scored rows (every row
   * is "above" nothing), so callers wanting a meaningful total pass one.
   */
  searchWithTotal(
    stores: string[],
    queryEmbedding: Float32Array,
    opts?: { branch?: string; limit?: number; minScore?: number; includeArchived?: boolean },
  ): { rows: (MemoryRow & { _score: number })[]; totalAbove: number } {
    if (stores.length === 0) return { rows: [], totalAbove: 0 };

    const limit = opts?.limit ?? 10;
    const minScore = opts?.minScore;
    const branch = opts?.branch;
    const includeArchived = opts?.includeArchived ?? false;

    const placeholders = stores.map(() => "?").join(", ");

    interface SqlParams { sql: string; params: any[] }

    const { sql, params }: SqlParams = (() => {
      const clauses = ["store IN (" + placeholders + ")", "embedding IS NOT NULL"];
      if (!includeArchived) clauses.push("archived = 0");
      const base = `
        SELECT slug, store, label, content, embedding, model, branch, confidence, archived, created_at, updated_at, recall_count, last_recalled_at
        FROM entries
        WHERE ${clauses.join(" AND ")}
      `;

      if (branch) {
        return {
          sql: base + " AND (branch IS NULL OR branch = ?)",
          params: [...stores, branch],
        };
      }
      return { sql: base, params: stores };
    })();

    const rows = this.#db.query(sql).all(...(params as [any, ...any[]])) as unknown as MemoryRow[];

    if (rows.length === 0) return { rows: [], totalAbove: 0 };

    // Entries embedded by a different model live in a different vector space;
    // comparing them would produce NaN or nonsense scores, so they're skipped
    // rather than ranked. Dimension is the discriminator - model tags are
    // informational only.
    const scored = rows.flatMap((row) => {
      row.archived = !!row.archived;
      const emb = blobToVector(row.embedding!);
      if (emb.length !== queryEmbedding.length) return [];
      return [{ ...row, embedding: row.embedding, _score: cosineSimilarity(queryEmbedding, emb) }];
    });

    scored.sort((a, b) => b._score - a._score);
    const relevant = minScore === undefined ? scored : scored.filter((r) => r._score >= minScore);
    return { rows: relevant.slice(0, limit), totalAbove: relevant.length };
  }

  /**
   * Semantic recall for agent-initiated searches. Delegates to
   * recallWithTotal() (searchWithTotal for cosine scoring, then the
   * telemetry stamp) - retrieval is the "used
   * recently" signal hygiene reporting keys on.
   */
  recall(
    stores: string[],
    queryEmbedding: Float32Array,
    opts?: { branch?: string; limit?: number; includeArchived?: boolean },
  ): (MemoryRow & { _score: number })[] {
    return this.recallWithTotal(stores, queryEmbedding, opts).rows;
  }

  /**
   * Like recall, but also returns the corpus-wide count behind the result.
   * The memory_recall tool uses it to say "top N of M scored memories" -
   * no relevance floor exists on this path, so M is every scored row, and
   * the phrasing at the tool says "scored", not "matching". Stamps the
   * same telemetry as recall(): retrieval is the "used recently" signal
   * hygiene reporting keys on.
   */
  recallWithTotal(
    stores: string[],
    queryEmbedding: Float32Array,
    opts?: { branch?: string; limit?: number; includeArchived?: boolean },
  ): { rows: (MemoryRow & { _score: number })[]; totalAbove: number } {
    const { rows: top, totalAbove } = this.searchWithTotal(stores, queryEmbedding, opts);

    if (top.length > 0) {
      const now = new Date().toISOString();
      const rowKeys = top.map(() => "(?, ?)").join(", ");
      this.#db.run(
        `UPDATE entries SET recall_count = recall_count + 1, last_recalled_at = ?
         WHERE (store, slug) IN (VALUES ${rowKeys})`,
        [now, ...top.flatMap((r) => [r.store, r.slug])] as any,
      );
    }

    return { rows: top, totalAbove };
  }

  /**
   * Entries in a store semantically close to the given embedding - the
   * write-time collision check. Unlike recall(), this records no telemetry:
   * it's the plugin looking, not the agent using.
   */
  findSimilar(
    store: string,
    embedding: Float32Array,
    opts?: { threshold?: number; limit?: number; excludeSlug?: string },
  ): SimilarEntry[] {
    const threshold = opts?.threshold ?? 0.85;
    const limit = opts?.limit ?? 3;

    const rows = this.#db
      .query("SELECT slug, label, embedding FROM entries WHERE store = ? AND archived = 0 AND embedding IS NOT NULL")
      .all(store) as any[];

    const hits: SimilarEntry[] = [];
    for (const r of rows) {
      if (r.slug === opts?.excludeSlug) continue;
      const emb = blobToVector(r.embedding);
      if (emb.length !== embedding.length) continue;
      const score = cosineSimilarity(embedding, emb);
      if (score >= threshold) {
        hits.push({ slug: r.slug, label: r.label, score: Math.round(score * 1000) / 1000 });
      }
    }

    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit);
  }

  /** Lists all entries in a store, returning metadata without content. */
  listEntries(store: string): { slug: string; label: string; branch: string | null; confidence: number | null; archived: boolean; updated_at: string }[] {
    return this.#db
      .query(
        "SELECT slug, label, branch, confidence, archived, updated_at FROM entries WHERE store = ? ORDER BY label",
      )
      .all(store)
      .map((r: any) => ({
        slug: r.slug,
        label: r.label,
        branch: r.branch,
        confidence: r.confidence,
        archived: !!r.archived,
        updated_at: r.updated_at,
      }));
  }

  /** Full content of a single entry by label. */
  showEntry(store: string, label: string): MemoryRow | null {
    const slug = this.slugify(label);
    const row = this.#db
      .query(
        "SELECT slug, store, label, content, embedding, model, branch, confidence, archived, created_at, updated_at, recall_count, last_recalled_at FROM entries WHERE slug = ? AND store = ?",
      )
      .get(slug, store) as Record<string, unknown> | null;
    if (!row) return null;
    row.archived = !!row.archived;
    return row as unknown as MemoryRow;
  }

  /**
   * Removes a memory by label and writes the deletion guard. The write is
   * transactional and WRITE-LOCK-FIRST (an explicit BEGIN IMMEDIATE): the
   * lock is taken before the row read, so no read-then-write snapshot
   * hazard and no stale-read window (a concurrent overwrite cannot commit
   * between the read and the tombstone insert). Tombstone before delete,
   * the chat subsystem's ordering for the same hazard class (an in-flight
   * write resurrecting a just-deleted thing).
   *
   * A failed lock acquisition throws (a host tool error, naturally
   * retried) rather than returning a false miss - telling the agent the
   * label was wrong would send it did-you-mean hunting for a memory that
   * exists. The insert is INSERT OR REPLACE: the reachable collision path
   * is version skew (an un-upgraded writer saved byte-identical content
   * over a standing tombstone; forgetting that entry re-inserts the
   * standing (store, slug, content_hash) row). Concurrent double-forget
   * cannot collide under the lock-first shape - the second forget's
   * under-lock read finds no row and does nothing.
   */
  forgetEntry(store: string, label: string): boolean {
    const slug = this.slugify(label);
    let deleted = false;
    // Write-lock-first: BEGIN IMMEDIATE takes the write lock at transaction
    // start, BEFORE the row read (bun's transaction() flag form works at
    // runtime but is not in its type definitions, and the explicit BEGIN
    // states the lock ordering better than a boolean argument anyway).
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.#db
        .query("SELECT content, embedding FROM entries WHERE slug = ? AND store = ?")
        .get(slug, store) as { content: string; embedding: Uint8Array | null } | null;
      if (row) {
        this.#db.run(
          "INSERT OR REPLACE INTO memory_tombstones (store, slug, label, content_hash, embedding, forgotten_at) VALUES (?, ?, ?, ?, ?, ?)",
          [store, slug, label, contentHash(row.content), row.embedding ?? null, new Date().toISOString()],
        );
        this.#db.run("DELETE FROM entries WHERE slug = ? AND store = ?", [slug, store]);
        this.#db.run("DELETE FROM dedup_pairs WHERE store = ? AND (slug_a = ? OR slug_b = ?)", [store, slug, slug]);
        deleted = true;
      }
      this.#db.exec("COMMIT");
    } catch (err) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        /* the transaction already failed closed */
      }
      throw err;
    }
    return deleted;
  }

  // ---------------------------------------------------------------------------
  // Tombstones (the forget guard ledger)
  // ---------------------------------------------------------------------------

  /**
   * The write-time tombstone check, scoped to one store (matching the
   * data model's store-scoped symmetry). Exact hash first - free, exact,
   * and dimension-independent - then the dimension-guarded cosine sweep
   * over the store's embedded tombstones. NULL-embedding rows (a
   * never-embedded forgotten entry) are skipped like dimension
   * mismatches; their hash path still covers them.
   */
  #findTombstoneMatch(
    store: string,
    content: string,
    embedding: Float32Array,
  ): { label: string; forgotten_at: string; held_count?: number } | null {
    // held_count (exact path only): how many tombstone rows share this
    // content hash. The same content forgotten under two labels - the
    // failed-overwrite pattern (label drift saves a second entry, then
    // both get forgotten) - leaves two guards, and a label-keyed clear
    // removed only one, so the documented clear-then-re-save recovery
    // failed (reported live 2026-12-14, twice). The count rides the held
    // message; clearMemoryTombstones removes the siblings.
    const exact = this.#db
      .query("SELECT label, forgotten_at, (SELECT COUNT(*) FROM memory_tombstones t2 WHERE t2.store = memory_tombstones.store AND t2.content_hash = memory_tombstones.content_hash) AS held_count FROM memory_tombstones WHERE store = ? AND content_hash = ?")
      .get(store, contentHash(content)) as { label: string; forgotten_at: string; held_count: number } | undefined;
    if (exact) return exact;

    const rows = this.#db
      .query("SELECT label, forgotten_at, embedding FROM memory_tombstones WHERE store = ? AND embedding IS NOT NULL")
      .all(store) as any[];
    for (const r of rows) {
      const emb = blobToVector(r.embedding);
      if (emb.length !== embedding.length) continue;
      if (cosineSimilarity(embedding, emb) >= MEMORY_TOMBSTONE_THRESHOLD) {
        return { label: r.label, forgotten_at: r.forgotten_at };
      }
    }
    return null;
  }

  /** Lists a store's standing guards: label, date, hash prefix. */
  listMemoryTombstones(store: string): { slug: string; label: string; forgottenAt: string; hashPrefix: string }[] {
    return (this.#db
      .query("SELECT slug, label, forgotten_at, content_hash FROM memory_tombstones WHERE store = ? ORDER BY forgotten_at DESC")
      .all(store) as any[]).map((r) => ({
        slug: r.slug,
        label: r.label,
        forgottenAt: r.forgotten_at,
        hashPrefix: String(r.content_hash).slice(0, 12),
      }));
  }

  /**
   * The explicit un-guard: removes all tombstone rows for the (store,
   * slug) - every content generation under the label - and touches
   * nothing else. Never touches entries: in the coexist state (a live
   * entry plus a same-label tombstone from an earlier generation) the
   * live entry survives the clear. Takes the label, the tool/CLI
   * currency, and resolves it through the same slugify the forget keyed
   * on.
   */
  clearMemoryTombstones(store: string, label: string): number {
    const slug = this.slugify(label);
    // Same-content siblings go with the named guard: the same content
    // forgotten under two labels leaves two rows (PRIMARY KEY is store,
    // slug, content_hash), and clearing only the named one left the
    // documented clear-then-re-save recovery failing on the survivor
    // (reported live 2026-12-14, twice). Rows with genuinely different
    // content are untouched even when they share the label.
    const hashes = (this.#db
      .query("SELECT DISTINCT content_hash FROM memory_tombstones WHERE store = ? AND slug = ?")
      .all(store, slug) as Array<{ content_hash: string }>).map((r) => r.content_hash);
    if (hashes.length === 0) return 0;
    const placeholders = hashes.map(() => "?").join(",");
    this.#db.run(
      `DELETE FROM memory_tombstones WHERE store = ? AND (slug = ? OR content_hash IN (${placeholders}))`,
      [store, slug, ...hashes],
    );
    const changed = this.#db.query("SELECT changes() AS n").get() as { n: number };
    return changed.n;
  }

  // ---------------------------------------------------------------------------
  // Notification journal
  // ---------------------------------------------------------------------------

  /**
   * Appends one delivery-attempt row. The stamp is the database's (the
   * same strftime default every other table uses); the caller passes
   * everything else, including the outcome. Called through the
   * NotifyJournalWriter seam (src/notify.ts), which never lets a failure
   * here reach the notification dispatch.
   */
  recordNotifyJournal(entry: NotifyJournalEntry): void {
    this.#db.run(
      "INSERT INTO notify_journal (channel, source, title, message, outcome) VALUES (?, ?, ?, ?, ?)",
      [entry.channel, entry.source, entry.title, entry.message, entry.outcome],
    );
  }

  /**
   * The most recent `limit` journal rows, returned oldest-first: display
   * order for `thatch notifications`, which prints newest last. The id
   * (autoincrement) is the ordering key - rows written in the same second
   * keep their insert order.
   */
  listNotifyJournal(limit: number): NotifyJournalRow[] {
    return (this.#db
      .query("SELECT id, created_at, channel, source, title, message, outcome FROM notify_journal ORDER BY id DESC LIMIT ?")
      .all(limit) as any[]).reverse().map((r) => ({
      id: r.id as number,
      created_at: r.created_at as string,
      channel: r.channel as NotifyChannel,
      source: r.source as string,
      title: r.title as string,
      message: r.message as string,
      outcome: r.outcome as NotifyJournalRow["outcome"],
    }));
  }

  // ---------------------------------------------------------------------------
  // Filed-report registry (the report-filing skills' local record)
  // ---------------------------------------------------------------------------

  /**
   * Records a filed report. INSERT OR IGNORE on the issue number: a
   * re-file or a retry after a partial run is a no-op, not an error.
   * `filed_at` is the database's stamp, not the caller's.
   */
  recordFiledReport(report: { number: number; url: string; title: string }): void {
    this.#db.run(
      "INSERT OR IGNORE INTO filed_reports (number, url, title) VALUES (?, ?, ?)",
      [report.number, report.url, report.title],
    );
  }

  /** Every registered report, oldest first - the release check's match set. */
  listFiledReports(): { number: number; url: string; title: string; filed_at: string }[] {
    return (this.#db
      .query("SELECT number, url, title, filed_at FROM filed_reports ORDER BY number ASC")
      .all() as any[]).map((r) => ({
      number: r.number as number,
      url: r.url as string,
      title: r.title as string,
      filed_at: r.filed_at as string,
    }));
  }

  /** The release check's cursor, or null before the first check runs.
   *  ALSO returns null when the row's notified list is corrupt JSON - the
   *  claim path then re-seeds from an empty list, so the one possible
   *  failure mode is a single re-notification, never a wedged loop (the
   *  upsert rewrites the row valid on the same call). Only
   *  saveReleaseCheckState writes this row; corruption means an external
   *  actor touched the DB. */
  getReleaseCheckState(): { checkedAt: number; lastSeenReleaseId: number; notifiedIssueIds: number[] } | null {
    const row = this.#db
      .query("SELECT checked_at, last_seen_release_id, notified_issue_ids FROM release_check_state WHERE id = 1")
      .get() as any;
    if (!row) return null;
    try {
      return {
        checkedAt: row.checked_at as number,
        lastSeenReleaseId: row.last_seen_release_id as number,
        notifiedIssueIds: JSON.parse(row.notified_issue_ids as string) as number[],
      };
    } catch {
      return null;
    }
  }

  /**
   * The release check's one atomic operation: advance the cursor and claim
   * the given issues' notifications in a single transaction. Returns the
   * issues that were NOT already notified - the caller's fresh claims.
   * Calling it with an empty issueIds list just advances the cursor
   * (the seed and no-match paths) while preserving the ledger.
   *
   * Write-lock-first: BEGIN IMMEDIATE takes the write lock BEFORE the
   * cursor read (the rememberEntry rule - bun's transaction() wrapper
   * begins deferred, which would let a second racing process snapshot the
   * read and then die on a snapshot conflict at write time, instead of
   * reaching the clean claimed-elsewhere outcome). The opencode plugin and
   * the standalone server run this against one DB; the rollback catch
   * tolerates there being no transaction to roll back.
   */
  claimReleaseNotifications(update: { checkedAt: number; lastSeenReleaseId: number; issueIds: number[] }): number[] {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.#db
        .query("SELECT last_seen_release_id, notified_issue_ids FROM release_check_state WHERE id = 1")
        .get() as any;
      let notified: number[] = [];
      if (row) {
        try {
          notified = JSON.parse(row.notified_issue_ids as string) as number[];
        } catch {
          notified = []; // corrupt row: degrade to empty (see getReleaseCheckState)
        }
      }
      const notifiedSet = new Set(notified);
      const fresh = update.issueIds.filter((n) => !notifiedSet.has(n));
      for (const n of fresh) notifiedSet.add(n);
      this.#db.run(
        `INSERT INTO release_check_state (id, checked_at, last_seen_release_id, notified_issue_ids)
         VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET checked_at = excluded.checked_at, last_seen_release_id = excluded.last_seen_release_id, notified_issue_ids = excluded.notified_issue_ids`,
        [update.checkedAt, Math.max(update.lastSeenReleaseId, row ? (row.last_seen_release_id as number) : 0), JSON.stringify([...notifiedSet])],
      );
      this.#db.exec("COMMIT");
      return fresh;
    } catch (err) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        // No transaction to roll back - the BEGIN itself was the casualty.
      }
      throw err;
    }
  }

  /** Overwrites the cursor outright. The release check's own paths go
   *  through claimReleaseNotifications (the transactional merge); this
   *  direct setter exists for fixtures and repairs. The single-row
   *  constraint (id = 1) makes every write an upsert. */
  saveReleaseCheckState(state: { checkedAt: number; lastSeenReleaseId: number; notifiedIssueIds: number[] }): void {
    this.#db.run(
      `INSERT INTO release_check_state (id, checked_at, last_seen_release_id, notified_issue_ids)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET checked_at = excluded.checked_at, last_seen_release_id = excluded.last_seen_release_id, notified_issue_ids = excluded.notified_issue_ids`,
      [state.checkedAt, state.lastSeenReleaseId, JSON.stringify(state.notifiedIssueIds)],
    );
  }

  // ---------------------------------------------------------------------------
  // Deduplication
  // ---------------------------------------------------------------------------

  /** Finds pairs of entries with cosine similarity above the threshold. */
  findDuplicates(store: string, threshold = DEDUP_PAIR_THRESHOLD): DedupCandidate[] {
    const rows = this.#db
      .query(
        "SELECT slug, label, content, embedding FROM entries WHERE store = ? AND archived = 0 AND embedding IS NOT NULL ORDER BY slug",
      )
      .all(store) as any[];

    if (rows.length < 2) return [];

    const entries = rows.map((r: any) => ({
      slug: r.slug,
      label: r.label,
      content: r.content,
      embedding: blobToVector(r.embedding),
    }));

    const candidates: DedupCandidate[] = [];
    const checked = this.#checkedPairs(store);

    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        const key = [entries[i].slug, entries[j].slug].sort().join("|");
        if (checked.has(key)) continue;
        if (entries[i].embedding.length !== entries[j].embedding.length) continue;

        const score = cosineSimilarity(entries[i].embedding, entries[j].embedding);
        if (score >= threshold) {
          candidates.push({
            store,
            slugA: entries[i].slug,
            labelA: entries[i].label,
            contentA: entries[i].content,
            slugB: entries[j].slug,
            labelB: entries[j].label,
            contentB: entries[j].content,
            score: Math.round(score * 1000) / 1000,
          });
        }
      }
    }

    candidates.sort((a, b) => b.score - a.score);
    return candidates;
  }

  #checkedPairs(store: string): Set<string> {
    const rows = this.#db
      .query("SELECT slug_a, slug_b FROM dedup_pairs WHERE store = ?")
      .all(store) as any[];
    return new Set(rows.map((r: any) => [r.slug_a, r.slug_b].sort().join("|")));
  }

  // ---------------------------------------------------------------------------
  // Prediction engine: delegates to PredictionEngine
  // ---------------------------------------------------------------------------

  static readonly PREDICTION_K = PREDICTION_K;
  static readonly PREDICTION_P0 = PREDICTION_P0;
  static readonly PREDICTION_W_SOFT = PREDICTION_W_SOFT;

  findMatchers(stores: string[], queryEmbedding: Float32Array, opts?: { limit?: number; threshold?: number }) {
    return this.#predictions.findMatchers(stores, queryEmbedding, opts);
  }

  scorePredictions(matchers: { id: string; description: string; score: number }[]) {
    return this.#predictions.scorePredictions(matchers);
  }

  scorePredictionNudge(stores: string[], embedding: Float32Array, threshold: number, limit = 5) {
    return this.#predictions.scorePredictionNudge(stores, embedding, threshold, limit);
  }

  findPredictionDuplicates(store: string, threshold = 0.70) {
    return this.#predictions.findPredictionDuplicates(store, threshold);
  }

  markPredictionPairChecked(store: string, idA: string, idB: string, status: string): void {
    this.#predictions.markPairChecked(store, idA, idB, status);
  }

  findNearestMatcher(store: string, embedding: Float32Array, threshold: number) {
    return this.#predictions.findNearestMatcher(store, embedding, threshold);
  }

  createMatcher(store: string, description: string, embedding: Float32Array, model: string) {
    return this.#predictions.createMatcher(store, description, embedding, model);
  }

  findNearestPrediction(store: string | string[], embedding: Float32Array, threshold: number) {
    return this.#predictions.findNearestPrediction(store, embedding, threshold);
  }

  createPrediction(store: string, statement: string, rationale: string, embedding: Float32Array, model: string) {
    return this.#predictions.createPrediction(store, statement, rationale, embedding, model);
  }

  createEdge(matcherId: string, predictionId: string, weight: number) {
    return this.#predictions.createEdge(matcherId, predictionId, weight);
  }

  adjustConfidence(predictionId: string, signal: "confirm" | "disconfirm" | "soft") {
    return this.#predictions.adjustConfidence(predictionId, signal);
  }

  getPrediction(predictionId: string) {
    return this.#predictions.getPrediction(predictionId);
  }

  addProvenance(predictionId: string, signal: string, detail: string) {
    return this.#predictions.addProvenance(predictionId, signal, detail);
  }

  getProvenance(predictionId: string) {
    return this.#predictions.getProvenance(predictionId);
  }

  deletePrediction(predictionId: string) {
    return this.#predictions.deletePrediction(predictionId);
  }

  listPredictions(store: string) {
    return this.#predictions.listPredictions(store);
  }

  // ---------------------------------------------------------------------------
  // Behavior engine: delegates to BehaviorEngine
  // ---------------------------------------------------------------------------

  findBehaviorMatchers(stores: string[], queryEmbedding: Float32Array, opts?: { limit?: number; threshold?: number }) {
    return this.#behaviors.findBehaviorMatchers(stores, queryEmbedding, opts);
  }

  scoreBehaviors(matchers: { id: string; description: string; score: number }[]) {
    return this.#behaviors.scoreBehaviors(matchers);
  }

  scoreBehaviorNudge(stores: string[], embedding: Float32Array, threshold: number, limit = 5) {
    return this.#behaviors.scoreBehaviorNudge(stores, embedding, threshold, limit);
  }

  findNearestBehaviorMatcher(store: string, embedding: Float32Array, threshold: number) {
    return this.#behaviors.findNearestBehaviorMatcher(store, embedding, threshold);
  }

  createBehaviorMatcher(store: string, description: string, embedding: Float32Array, model: string) {
    return this.#behaviors.createBehaviorMatcher(store, description, embedding, model);
  }

  findNearestBehavior(store: string | string[], embedding: Float32Array, threshold: number) {
    return this.#behaviors.findNearestBehavior(store, embedding, threshold);
  }

  createBehavior(store: string, statement: string, rationale: string, embedding: Float32Array, model: string) {
    return this.#behaviors.createBehavior(store, statement, rationale, embedding, model);
  }

  createBehaviorEdge(matcherId: string, behaviorId: string, weight: number) {
    return this.#behaviors.createBehaviorEdge(matcherId, behaviorId, weight);
  }

  adjustBehaviorConfidence(behaviorId: string, signal: "confirm" | "disconfirm" | "soft") {
    return this.#behaviors.adjustBehaviorConfidence(behaviorId, signal);
  }

  getBehavior(behaviorId: string) {
    return this.#behaviors.getBehavior(behaviorId);
  }

  addBehaviorProvenance(behaviorId: string, signal: string, detail: string) {
    return this.#behaviors.addBehaviorProvenance(behaviorId, signal, detail);
  }

  getBehaviorProvenance(behaviorId: string) {
    return this.#behaviors.getBehaviorProvenance(behaviorId);
  }

  deleteBehavior(behaviorId: string) {
    return this.#behaviors.deleteBehavior(behaviorId);
  }

  listBehaviors(store: string) {
    return this.#behaviors.listBehaviors(store);
  }

  // ---------------------------------------------------------------------------
  // Locutus engine: delegates to LocutusEngine
  // ---------------------------------------------------------------------------

  findLocutusMatchers(stores: string[], queryEmbedding: Float32Array, opts?: { limit?: number; threshold?: number }) {
    return this.#locutus.findLocutusMatchers(stores, queryEmbedding, opts);
  }

  scoreLocutusRules(matchers: { id: string; description: string; score: number }[]) {
    return this.#locutus.scoreLocutusRules(matchers);
  }

  scoreLocutusNudge(stores: string[], embedding: Float32Array, threshold: number, limit = 5) {
    return this.#locutus.scoreLocutusNudge(stores, embedding, threshold, limit);
  }

  findNearestLocutusMatcher(store: string, embedding: Float32Array, threshold: number) {
    return this.#locutus.findNearestLocutusMatcher(store, embedding, threshold);
  }

  createLocutusMatcher(store: string, description: string, embedding: Float32Array, model: string) {
    return this.#locutus.createLocutusMatcher(store, description, embedding, model);
  }

  findNearestLocutusRule(store: string | string[], embedding: Float32Array, threshold: number) {
    return this.#locutus.findNearestLocutusRule(store, embedding, threshold);
  }

  createLocutusRule(store: string, statement: string, rationale: string, embedding: Float32Array, model: string) {
    return this.#locutus.createLocutusRule(store, statement, rationale, embedding, model);
  }

  createLocutusEdge(matcherId: string, ruleId: string, weight: number) {
    return this.#locutus.createLocutusEdge(matcherId, ruleId, weight);
  }

  adjustLocutusConfidence(ruleId: string, signal: "confirm" | "disconfirm" | "soft") {
    return this.#locutus.adjustLocutusConfidence(ruleId, signal);
  }

  getLocutusRule(ruleId: string) {
    return this.#locutus.getLocutusRule(ruleId);
  }

  addLocutusProvenance(ruleId: string, signal: string, detail: string) {
    return this.#locutus.addLocutusProvenance(ruleId, signal, detail);
  }

  getLocutusProvenance(ruleId: string) {
    return this.#locutus.getLocutusProvenance(ruleId);
  }

  deleteLocutusRule(ruleId: string) {
    return this.#locutus.deleteLocutusRule(ruleId);
  }

  listLocutusRules(store: string) {
    return this.#locutus.listLocutusRules(store);
  }

  // ---------------------------------------------------------------------------
  // Cross-session chat: delegates to ChatStore
  // ---------------------------------------------------------------------------

  registerChatSession(sessionID: string, project: string | null, topic: string | null, kind: ChatHostKind, nameBase: string | null = null, worktree: ChatWorktreeKind = null) {
    return this.#chat.register(sessionID, project, topic, kind, nameBase, worktree);
  }

  refreshChatTopic(sessionID: string, title: string) {
    return this.#chat.refreshAutoTopic(sessionID, title);
  }

  pruneStaleChatAuto(cutoff: string) {
    return this.#chat.pruneStaleAuto(cutoff);
  }

  pruneParentedChatAuto(): number {
    // Consult the host db over the FULL auto-registered roster - the TTL
    // prune's stale-only candidate set structurally cannot see corpse rows
    // a hosted set keeps heartbeated fresh. Null (unreadable host db)
    // deletes nothing: verification only ever narrows.
    const consult = this.#chatParentedSessions ?? parentedSessionIds;
    const roster = this.#chat.list().filter((row) => row.host_kind === "opencode").map((row) => row.session_id);
    if (roster.length === 0) return 0;
    const parented = consult(roster);
    if (!parented || parented.size === 0) return 0;
    return this.#chat.pruneParentedAuto([...parented]);
  }

  hasChatLeaveTombstone(sessionID: string) {
    return this.#chat.hasLeaveTombstone(sessionID);
  }

  clearChatLeaveTombstone(sessionID: string) {
    return this.#chat.clearLeaveTombstone(sessionID);
  }

  /** Clears the session's tombstone only when the leave was rejoinable
   *  ("exit"/"deleted"); an "explicit" leave persists. Returns whether it
   *  cleared. Used by the restore-rejoin call sites (startup resume +
   *  prompt path), never by the register gate. */
  clearRejoinableTombstone(sessionID: string) {
    return this.#chat.clearRejoinableTombstone(sessionID);
  }

  markChatMachinery(sessionID: string, reason: string) {
    return this.#chat.markMachinery(sessionID, reason);
  }

  isChatMachinery(sessionID: string) {
    return this.#chat.isMachinery(sessionID);
  }

  chatLeaveSuperseded(sessionID: string, project: string | null) {
    return this.#chat.leaveSuperseded(sessionID, project);
  }

  broadcastChatMessage(fromSession: string, body: string, projects?: string[]) {
    return this.#chat.broadcast(fromSession, body, this.#chatOpenTabs?.(), projects);
  }

  /** The CLI's user-voiced broadcast: sentinel sender, optional project
   *  filter, flag-gated audience (includeClosed/includeStale are the
   *  --closed/--stale flags). Routed through the tab provider: the
   *  default audience is ACTIVE rows, and an open tab is what makes an
   *  opencode row active (the report reads the same signal CLI-side).
   *  Degrades to an empty set - a no-tab-signal caller sees every fresh
   *  row as closed-tab, excluded by default. */
  broadcastChatMessageFromUser(body: string, opts: { projects?: string[]; senderName: string; includeClosed?: boolean; includeStale?: boolean }) {
    return this.#chat.broadcastFromUser(body, { ...opts, openTabs: this.#chatOpenTabs?.() });
  }

  /**
   * Confirmed tab closes recorded by the roster (the session_tab tool's
   * bridge event). Readers subtract the fresh ones from the open-tab set
   * (effectiveOpenTabs) so a residue tabs.json row cannot read OPEN right
   * after a confirmed close.
   */
  chatTabClosures(): { sessionID: string; at: string }[] {
    return this.runtimeStateAll()
      .filter((r) => r.kind === "chat_tab_closed")
      .flatMap((r) => {
        const at = (r.value as { at?: string } | null)?.at;
        return typeof at === "string" ? [{ sessionID: r.sessionID, at }] : [];
      });
  }

  chatMessageStatus(sessionID: string) {
    return this.#chat.status(sessionID);
  }

  chatPendingByProject(project: string) {
    return this.#chat.pendingByProject(project);
  }

  chatMessageFeed() {
    return this.#chat.messageFeed();
  }

  unregisterChatSession(sessionID: string, reason: LeaveTombstoneReason = "explicit") {
    return this.#chat.unregister(sessionID, reason);
  }

  /**
   * Persist one runtime-state record (upsert by kind+session). `directory`
   * is the writing instance's location: one v2 serve hosts one plugin
   * instance per directory sharing this db, and rehydration must be
   * instance-scoped, not process-scoped.
   */
  runtimeStatePut(kind: string, sessionId: string, value: unknown, directory: string, pid: number = process.pid) {
    this.#db
      .query(
        `INSERT INTO runtime_state (kind, session_id, directory, value, pid) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (kind, session_id) DO UPDATE SET directory = excluded.directory, value = excluded.value, pid = excluded.pid, created_at = excluded.created_at`,
      )
      .run(kind, sessionId ?? "", directory ?? "", JSON.stringify(value), pid);
  }

  /** Drop one runtime-state record. */
  runtimeStateDelete(kind: string, sessionId: string) {
    this.#db.query(`DELETE FROM runtime_state WHERE kind = ? AND session_id = ?`).run(kind, sessionId);
  }

  /**
   * One runtime-state record by its (kind, session) primary key, or null.
   * An indexed point read, unlike runtimeStateAll's full scan - callers on
   * per-event paths (the wrap-up arm fallback) use this one.
   */
  runtimeStateGet(kind: string, sessionId: string): { kind: string; sessionID: string; directory: string; value: unknown; pid: number } | null {
    const row = this.#db
      .query(`SELECT kind, session_id, directory, value, pid FROM runtime_state WHERE kind = ? AND session_id = ?`)
      .get(kind, sessionId ?? "") as
      | { kind: string; session_id: string; directory: string | null; value: string; pid: number }
      | null;
    if (!row) return null;
    let value: unknown;
    try {
      value = JSON.parse(row.value);
    } catch {
      value = null;
    }
    return {
      kind: row.kind as string,
      sessionID: row.session_id as string,
      directory: (row.directory ?? "") as string,
      value,
      pid: row.pid as number,
    };
  }

  /** Every runtime-state record, oldest first (rehydration source). */
  runtimeStateAll(): { kind: string; sessionID: string; directory: string; value: unknown; pid: number }[] {
    return this.#db
      .query(`SELECT kind, session_id, directory, value, pid FROM runtime_state ORDER BY created_at, session_id`)
      .all()
      .map((row: any) => {
        let value: unknown;
        try {
          value = JSON.parse(row.value);
        } catch {
          value = null;
        }
        return {
          kind: row.kind as string,
          sessionID: row.session_id as string,
          directory: (row.directory ?? "") as string,
          value,
          pid: row.pid as number,
        };
      });
  }

  /**
   * Extraction-journal rows (given kinds) with their age fields, for the
   * staleness sweep. Unlike runtimeStateAll this skips JSON parsing - the
   * values can be large and the sweep only needs identity + age.
   */
  runtimeStateJournalRows(kinds: readonly string[]): { kind: string; sessionID: string; directory: string; createdAt: string }[] {
    const placeholders = kinds.map(() => "?").join(", ");
    return this.#db
      .query(
        `SELECT kind, session_id, directory, created_at FROM runtime_state WHERE kind IN (${placeholders})`,
      )
      .all(...kinds)
      .map((row: any) => ({
        kind: row.kind as string,
        sessionID: row.session_id as string,
        directory: (row.directory ?? "") as string,
        createdAt: row.created_at as string,
      }));
  }

  listChatSessions() {
    return this.#chat.list();
  }

  findChatSession(nameOrID: string) {
    // Facade surface: production resolves recipients inside send()/find();
    // this delegation exists so callers (and tests) can resolve a session
    // by name or ID without reaching past the ThatchDB API.
    return this.#chat.find(nameOrID);
  }

  sendChatMessage(fromSession: string, toNameOrID: string, body: string) {
    return this.#chat.send(fromSession, toNameOrID, body);
  }

  readChatMessages(sessionID: string) {
    return this.#chat.read(sessionID);
  }

  chatMessageById(sessionID: string, id: number) {
    return this.#chat.messageById(sessionID, id);
  }

  unreadChatCount(sessionID: string) {
    return this.#chat.unreadCount(sessionID);
  }

  recordChatHostPid(ppid: number, sessionID: string) {
    return this.#chat.recordHostPid(ppid, sessionID);
  }

  findChatSessionByHostPid(ppid: number, maxAgeSeconds: number): string | null {
    return this.#chat.findSessionByHostPid(ppid, maxAgeSeconds);
  }

  continueChatSession(oldSessionID: string, newSessionID: string) {
    return this.#chat.continueSession(oldSessionID, newSessionID);
  }

  heartbeatChatSessions(sessionIDs: string[]) {
    return this.#chat.heartbeat(sessionIDs);
  }

  pendingChatNotifications(sessionIDs: string[], renudgeCutoff: string) {
    return this.#chat.pendingNotifications(sessionIDs, renudgeCutoff);
  }

  markChatDelivered(ids: number[]) {
    return this.#chat.markDelivered(ids);
  }

  recordChatWake(toSession: string) {
    return this.#chat.recordWake(toSession);
  }

  chatWakeCount(toSession: string, cutoff: string) {
    return this.#chat.wakeCount(toSession, cutoff);
  }

  /** Oldest wake row inside the budget window, for the renewal-time note in
   *  chat_send. Null when the window holds no wakes for the recipient. */
  chatWakeOldest(toSession: string, cutoff: string) {
    return this.#chat.wakeOldest(toSession, cutoff);
  }

  pruneChatWakes(cutoff: string) {
    return this.#chat.pruneWakes(cutoff);
  }

  // ---------------------------------------------------------------------------
  // Repo path cache - worktree dir to main checkout + identity, written by
  // detectRepo while the directory is alive and read after it is deleted.
  // ---------------------------------------------------------------------------

  repoPathGet(worktreePath: string): RepoPathRow | null {
    const row = this.#db
      .query("SELECT worktree_path, main_path, repo_slug FROM repo_paths WHERE worktree_path = ?")
      .get(worktreePath) as any;
    if (!row) return null;
    return { worktreePath: row.worktree_path, mainPath: row.main_path, repoSlug: row.repo_slug };
  }

  repoPathPut(row: RepoPathRow): void {
    this.#db.run(
      `INSERT INTO repo_paths (worktree_path, main_path, repo_slug, resolved_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(worktree_path) DO UPDATE SET
         main_path = excluded.main_path,
         repo_slug = excluded.repo_slug,
         resolved_at = excluded.resolved_at`,
      [row.worktreePath, row.mainPath, row.repoSlug, Date.now()],
    );
  }

  repoPathEvict(worktreePath: string): void {
    this.#db.run("DELETE FROM repo_paths WHERE worktree_path = ?", [worktreePath]);
  }

  // ---------------------------------------------------------------------------
  // Hygiene - signals for the session-start heartbeat. Staleness means
  // neither written nor recalled since the cutoff; recall telemetry keeps
  // actively-used old memories out of the count.
  // ---------------------------------------------------------------------------

  /** Entries neither updated nor recalled since the cutoff (ISO timestamp). */
  staleEntryCount(store: string, cutoffIso: string): number {
    const row = this.#db
      .query(
        `SELECT COUNT(*) AS n FROM entries
         WHERE store = ? AND archived = 0 AND max(updated_at, COALESCE(last_recalled_at, updated_at)) < ?`,
      )
      .get(store, cutoffIso) as any;
    return row?.n ?? 0;
  }

  /** Distinct branches with at least one non-archived entry. Fully-archived
   * branches are excluded so hygiene's orphaned list agrees with
   * entryCountForBranches, which also skips archived entries. */
  branchesInStore(store: string): string[] {
    return this.#db
      .query("SELECT DISTINCT branch FROM entries WHERE store = ? AND archived = 0 AND branch IS NOT NULL ORDER BY branch")
      .all(store)
      .map((r: any) => r.branch);
  }

  /** Number of entries scoped to any of the given branches. */
  entryCountForBranches(store: string, branches: string[]): number {
    if (branches.length === 0) return 0;
    const placeholders = branches.map(() => "?").join(", ");
    const row = this.#db
      .query(`SELECT COUNT(*) AS n FROM entries WHERE store = ? AND archived = 0 AND branch IN (${placeholders})`)
      .get(store, ...branches) as any;
    return row?.n ?? 0;
  }

  /** Records a pair as reviewed with its classification. */
  markPairChecked(store: string, slugA: string, slugB: string, status: string): void {
    const [a, b] = [slugA, slugB].sort();
    const now = new Date().toISOString();
    this.#db.run(
      "INSERT OR REPLACE INTO dedup_pairs (store, slug_a, slug_b, status, checked_at) VALUES (?, ?, ?, ?, ?)",
      [store, a, b, status, now],
    );
  }

  /** Runs fn inside a SQLite transaction (BEGIN/COMMIT/ROLLBACK). */
  transaction<T>(fn: () => T): T {
    const t = this.#db.transaction(fn);
    return t();
  }

  close(): void {
    // Drops the current handle only. A later use reopens (see the #db
    // accessor) - the MCP server and CLI call this on process shutdown,
    // where nothing follows; the opencode plugin's dispose calls it on
    // reload, where straggler in-flight tool calls must survive.
    this.#handle?.close();
    this.#handle = null;
  }
}

/**
 * Adapts ThatchDB to the RepoPathCache interface src/git.ts consumes, so
 * git.ts never imports the database. Callers pass this into detectRepo /
 * resolveSpawnCwd / listBranches.
 */
export function repoPathCache(db: ThatchDB): RepoPathCache {
  return {
    get: (p) => db.repoPathGet(p),
    put: (row) => db.repoPathPut(row),
    evict: (p) => db.repoPathEvict(p),
    noteDrift: (p, oldSlug, newSlug) => {
      const existing = db.identityDriftGet(p);
      if (existing && existing.old_slug === oldSlug && existing.new_slug === newSlug) {
        // Same pair re-detected: the row's verdict (if any) still belongs to
        // this pair, so dismissal and any cached upstream verdict survive -
        // only the detection time moves.
        db.identityDriftTouchDetectedAt(p);
        return;
      }
      db.identityDriftReplace({ worktreePath: p, oldSlug, newSlug });
    },
  };
}
