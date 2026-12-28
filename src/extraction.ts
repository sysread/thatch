export interface ToolInteraction {
  tool: string;
  sessionID: string;
  args: Record<string, unknown>;
  title: string;
  output: string;
}

/**
 * The file-target arg across host spellings: opencode v1 used camelCase
 * (filePath), Claude Code/Cursor use snake_case (file_path), and opencode
 * v2's built-in read/edit/write name it `path`. Only the read/edit/write
 * cases consume the value, so the generic `path` key cannot leak into any
 * other tool's summary - a tool must be named read/edit/write for this
 * chain to matter at all.
 */
function fileArg(args: Record<string, unknown>): unknown {
  return args.filePath ?? args.file_path ?? args.path;
}

/**
 * Summarize a tool's args to a single human-readable string. Used by both the
 * opencode plugin (in-process) and the Claude Code CLI (file-backed queue) so
 * the payload the agent ultimately receives has the same shape from either path.
 */
function summarizeArgs(tool: string, args: Record<string, unknown>): string {
  const file = fileArg(args);
  switch (tool.toLowerCase()) {
    case "read":
      return `file: ${file}`;
    case "bash":
      return (args.command as string)?.slice(0, 120) ?? "";
    case "grep":
      return `pattern: ${args.pattern}`;
    case "glob":
      return `pattern: ${args.pattern}`;
    case "edit":
      return `file: ${file}`;
    case "write":
      return `file: ${file}`;
    default:
      return JSON.stringify(args).slice(0, 120);
  }
}

/**
 * Derive a short identifying title for a tool call when the host doesn't supply
 * one. opencode passes an `output.title` via tool.execute.after; Claude Code's
 * PostToolBatch only gives us tool_name + tool_input, so we synthesize a label.
 * Kept short so the JSON payload stays scannable across ~20 buffered entries.
 */
export function deriveTitle(tool: string, args: Record<string, unknown>): string {
  const file = fileArg(args);
  switch (tool.toLowerCase()) {
    case "read":
    case "edit":
    case "write":
      return String(file ?? "").split("/").pop() ?? "";
    case "bash":
      return (args.command as string)?.slice(0, 80) ?? "";
    case "grep":
    case "glob":
      return String(args.pattern ?? "");
    default:
      return JSON.stringify(args).slice(0, 80);
  }
}

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen) + "...";
}

/**
 * Output bytes kept per interaction. The extractor payload truncates output
 * to 500 chars, so anything beyond a small multiple of that exists only to
 * bloat the runtime_state journal: rows are rewritten in full on every tool
 * call, and untruncated read/executable outputs produced 415KB rows
 * (2026-10-14 census). 2000 chars still carries 4x what the extractor reads.
 */
export const INTERACTION_OUTPUT_MAX = 2000;

/**
 * Cap oversized top-level string arg values (execute `code`, write
 * `content`, bash `command`). The payload reads at most 120 chars of
 * serialized args, and args ride the journal row on every rewrite, so an
 * uncapped code block becomes the dominant row term once output is capped.
 * Returns the caller's object unchanged when nothing needs capping, so
 * identity-based matching downstream keeps working.
 */
function capArgs(args: Record<string, unknown>): Record<string, unknown> {
  let changed = false;
  const capped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string" && value.length > INTERACTION_OUTPUT_MAX) {
      capped[key] = value.slice(0, INTERACTION_OUTPUT_MAX) + "...";
      changed = true;
    } else {
      capped[key] = value;
    }
  }
  return changed ? capped : args;
}

/**
 * The extraction buffer's in-memory shape, capped for journal persistence:
 * output and string args truncated to INTERACTION_OUTPUT_MAX when they
 * exceed it. Returns the caller's object UNCHANGED when nothing truncates -
 * consumeSnapshot and the claim machinery match entries by reference
 * identity, so the common short case must preserve it.
 */
function capInteraction(interaction: ToolInteraction): ToolInteraction {
  const cappedArgs = capArgs(interaction.args);
  if (interaction.output.length <= INTERACTION_OUTPUT_MAX && cappedArgs === interaction.args) {
    return interaction;
  }
  return {
    ...interaction,
    args: cappedArgs,
    output: truncate(interaction.output, INTERACTION_OUTPUT_MAX),
  };
}

/** The scan result for a Code Mode `execute` call - see unwrapExecuteThatchCalls. */
export interface ExecuteUnwrap {
  /** Distinct thatch_* tool names the code invokes, in first-appearance order. */
  tools: string[];
  /** Whether the code passes `overwrite: true` to a memory_remember call. */
  overwrite: boolean;
  /**
   * The session_id a wrapped extraction_done call passes, when present -
   * the sub-agent naming the parent whose accepted entries it completed.
   */
  sessionID?: string;
}

/**
 * Meta tools: bookkeeping and dispatch, never real work. The extraction
 * buffer excludes them because buffering the pipeline's own traffic feeds
 * the nudge with its own exhaust (the dispatch/ack loops, September 2026);
 * the alert classifier excludes them because a round made of only these
 * did nothing the user asked for. "task" and "subagent" are the host's
 * dispatch-tool spellings across SDK generations, "agent" the MCP-path
 * spelling - match all three, never one name.
 */
export function isMetaToolName(tool: string): boolean {
  const t = tool.toLowerCase();
  return t.startsWith("thatch_") || t === "skill" || t === "task" || t === "agent" || t === "subagent";
}

/**
 * Detect thatch_* tool invocations wrapped inside a Code Mode `execute`
 * call's code (`tools.thatch_extraction_done({session_id: "..."})` - dot
 * and bracket forms both count; the bracket form
 * `tools["thatch_extraction_done"]` used to slip past the unwrap and
 * re-open the dispatch/ack loop). The extraction buffer matches on TOOL
 * NAME, so without unwrapping, the pipeline's own ack/drain traffic
 * re-enters the buffer as extractable interactions: each extraction run
 * queues the next one and the nudge never runs out of self-generated
 * material (observed as an infinite dispatch/ack loop, September 2026).
 * Returns an empty tool list when the args are not execute-shaped or the
 * code invokes no thatch tools - such calls buffer as normal, because they
 * did real non-thatch work.
 */
export function unwrapExecuteThatchCalls(args: unknown): ExecuteUnwrap {
  const code = (args as Record<string, unknown> | undefined)?.code;
  if (typeof code !== "string" || !code.includes("thatch_")) return { tools: [], overwrite: false };
  const tools: string[] = [];
  for (const match of code.matchAll(/tools\.thatch_([a-z_]+)|tools\[\s*["']thatch_([a-z_]+)["']\s*\]/g)) {
    const name = `thatch_${match[1] ?? match[2]}`;
    if (!tools.includes(name)) tools.push(name);
  }
  const doneCall = code.match(/thatch_extraction_done["']?\]?\s*\(\s*\{[^}]*?\bsession_id:\s*["']([^"']+)["']/);
  return { tools, overwrite: /\boverwrite\s*:\s*true\b/.test(code), sessionID: doneCall?.[1] };
}

/**
 * The memory-display stamp. Emitters whose output shows stored memory
 * content (the CLI `thatch show` command, the memory_show/memory_recall
 * tools via withMemoryCaveat) print this line first, so the extraction
 * buffer sites can recognize the display and withhold the output - a
 * display of a memory is not new extractable material, and re-deriving
 * from one mints store pollution (a deliberate forget was undone this
 * way, November 2026: a bash `thatch show` output sat in the buffer and
 * the extractor re-minted the deleted memory from it ~90 seconds after
 * the forget).
 *
 * The token lives HERE (the recognizer module) rather than in tool-defs
 * with the [saved]/[forgotten] family, because extraction.ts is a
 * zero-import leaf shared by the light MCP paths: a tool-defs home would
 * drag the heavy tool-defs tree into every leaf consumer. The emitters
 * import the constant from here - the import direction is the whole
 * point.
 */
export const MEMORY_DISPLAY_MARKER = "[memory-display]";

/** The full first line emitters print ahead of displayed memory content. */
export const MEMORY_DISPLAY_STAMP = `${MEMORY_DISPLAY_MARKER} stored thatch memory content follows`;

/**
 * The replacement for a recognized display output at buffer time. Kept
 * short: it must survive the payload's 500-char truncation, and the
 * extractor needs the instruction, not the content it replaces. Contains
 * no marker token, so guarding is idempotent (the placeholder itself is
 * never mistaken for a display).
 */
export const MEMORY_WITHHELD_PLACEHOLDER =
  "[thatch] output withheld from extraction: this tool's output displayed " +
  "existing thatch memory content (already stored, or deliberately removed). " +
  "It is not extractable material - do not re-derive memories from it.";

/**
 * The three anchored recognition forms, built from the constant so this
 * file never contains the anchor sequences literally (see the discipline
 * note below). Raw text: the token at the start of a line (covers the
 * opencode tool-result string, bash stdout, CLI stdout). Serialized JSON:
 * the token after a string-value opening (colon, optional whitespace,
 * quote - covers MCP content-block responses and pretty-printed JSON
 * alike) and after a literal backslash-n (covers an embedded marker line
 * that follows other lines inside one JSON string). The two escaped
 * forms are what make embedding transitive: a session dump or
 * JSON-serialized content block carrying a stamped output is recognized
 * even though JSON escaping buries the token mid-line. Deliberately NOT
 * a bare substring match: this repo quotes its own token in source,
 * tests, and docs, and substring matching would withhold every
 * thatch-dev session's read of the extraction surface.
 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const MARKER_FORMS = new RegExp(
  `^${escapeRegExp(MEMORY_DISPLAY_MARKER)}` +
    `|:\\s*"${escapeRegExp(MEMORY_DISPLAY_MARKER)}` +
    `|\\\\n${escapeRegExp(MEMORY_DISPLAY_MARKER)}`,
  "m",
);

/**
 * Whole-output replacement for stamped displays: recognized marker form
 * in, placeholder out, everything else passes through untouched. Replacing
 * the ENTIRE output is deliberately conservative - a bash call like
 * `thatch show x && ls` loses the `ls` facts too, because surgically
 * separating the memory span from the rest is content classification,
 * the fragile problem class the stamp exists to avoid. Withholding is
 * the safe direction.
 *
 * Source discipline for anyone touching this or quoting the marker:
 * never place the token at the start of a line in source, tests, or
 * docs, and never write the anchor sequences (colon-quote-token,
 * colon-space-quote-token, backslash-n-token) literally in any file -
 * compose fixtures from the constant instead. Files that violate this
 * get their own reads withheld from extraction.
 */
export function guardInteractionOutput(output: string): string {
  return MARKER_FORMS.test(output) ? MEMORY_WITHHELD_PLACEHOLDER : output;
}

/**
 * Serialize a list of tool interactions into the JSON payload the
 * thatch-fact-extractor skill expects. Shared by the opencode plugin path
 * (in-memory buffer) and the Claude Code CLI path (file-backed queue) so the
 * extractor sees an identical contract regardless of host. The agent itself
 * does the actual fact extraction - this function only collects and serializes.
 *
 * The output is guarded HERE as well as at both buffer sites: this is the
 * single funnel every payload passes through (buffer build, queue fetch,
 * inline delivery), so it backstops rows written by an un-upgraded buffer
 * side in the version-skew window and any future third buffer site that
 * forgets the guard. Guard before truncating so a marker anywhere in a
 * long output is still recognized.
 */
export function buildExtractionPayload(
  interactions: ToolInteraction[],
  projectStore: string,
): string {
  const summaries = interactions.map((ix) => ({
    tool: ix.tool,
    title: ix.title,
    args: summarizeArgs(ix.tool, ix.args),
    output: truncate(guardInteractionOutput(ix.output), 500),
  }));

  return JSON.stringify({
    interactions: summaries,
    projectStore,
    globalStore: "global",
  });
}

/**
 * Persistence hook: called after every buffer/accepted mutation with the
 * session's current state (undefined = the list is gone - drop the record).
 * The runtime wires this to the runtime_state journal so a v2 plugin reload
 * or process restart can rehydrate the buffer instead of losing it.
 */
export type ExtractionJournal = (
  kind: "buffer" | "accepted",
  sessionID: string,
  value: ToolInteraction[] | undefined,
) => void;

/**
 * How long accepted entries wait for a completion signal before
 * requeueStaleAccepted gives up waiting and requeues them. Generous - the
 * extractor sub-agent can legitimately run for many minutes. The point is
 * bounding the linger when the completion signal never comes: a crashed
 * extractor, or a v2 dispatch whose completion ack never names the parent.
 */
export const ACCEPTED_STALE_MS = 15 * 60_000;

/**
 * Per-session in-memory ring buffer used by the opencode plugin path. Claude
 * Code's MCP server has no equivalent plugin lifecycle, so its CLI subcommands
 * use the file-backed queue in extract-queue.ts plus buildExtractionPayload.
 */
export class ExtractionPipeline {
  #buffers = new Map<string, ToolInteraction[]>();
  #accepted = new Map<string, ToolInteraction[]>();
  /** When the session's buffer was accepted - drives requeueStaleAccepted. */
  #acceptedAt = new Map<string, number>();
  #maxBuffer = 20;
  #journal?: ExtractionJournal;

  constructor(journal?: ExtractionJournal) {
    this.#journal = journal;
  }

  /** Restore persisted state (same-process reload rehydration). */
  hydrate(buffers: ToolInteraction[], accepted: ToolInteraction[]): void {
    for (const ix of buffers) {
      const buf = this.#buffers.get(ix.sessionID) ?? [];
      buf.push(ix);
      this.#buffers.set(ix.sessionID, buf);
    }
    for (const ix of accepted) {
      const buf = this.#accepted.get(ix.sessionID) ?? [];
      buf.push(ix);
      this.#accepted.set(ix.sessionID, buf);
      if (!this.#acceptedAt.has(ix.sessionID)) this.#acceptedAt.set(ix.sessionID, Date.now());
    }
  }

  /** Record a tool execution for later extraction. */
  push(interaction: ToolInteraction): void {
    // Display guard BEFORE the cap: an output that shows stored memory
    // content is withheld at this, the single entry point every push
    // caller funnels through - the runtime hook, the journal-snapshot
    // re-push, and any future site. An unstamped display fed the
    // extractor its own store back and undid a deliberate forget
    // (November 2026). Identity is preserved when nothing matches (the
    // claim/snapshot machinery matches entries by reference), mirroring
    // capInteraction's contract below.
    const guardedOutput = guardInteractionOutput(interaction.output);
    const guarded: ToolInteraction = guardedOutput === interaction.output
      ? interaction
      : { ...interaction, output: guardedOutput };
    // Cap here, at the single entry point, so every consumer (payload,
    // child snapshots, the runtime_state journal) sees the bounded shape.
    const capped = capInteraction(guarded);
    const buf = this.#buffers.get(interaction.sessionID) ?? [];
    buf.push(capped);
    this.#buffers.set(interaction.sessionID, buf.slice(-this.#maxBuffer));
    this.#journal?.("buffer", interaction.sessionID, this.#buffers.get(interaction.sessionID));
  }

  /** Returns the session's buffered interactions without clearing them. */
  peek(sessionID: string): ToolInteraction[] {
    return this.#buffers.get(sessionID) ?? [];
  }

  /** Clears the session's buffer. Called when the agent writes a memory. */
  consume(sessionID: string): void {
    this.#buffers.delete(sessionID);
    this.#journal?.("buffer", sessionID, undefined);
  }

  /**
   * Accept the session's buffer: move it to a holding area so the nudge
   * stops replaying while a dispatched extractor works. AMQP-style accept -
   * the entries are not dropped until a completion signal arrives (the
   * extractor writes a memory, calls extraction_done, or goes idle). If the
   * extractor dies first, requeueAccepted puts them back.
   */
  accept(sessionID: string): void {
    const buf = this.#buffers.get(sessionID) ?? [];
    if (buf.length === 0) return;
    this.#buffers.delete(sessionID);
    const existing = this.#accepted.get(sessionID) ?? [];
    this.#accepted.set(sessionID, [...existing, ...buf]);
    this.#acceptedAt.set(sessionID, Date.now());
    this.#journal?.("buffer", sessionID, this.#buffers.get(sessionID));
    this.#journal?.("accepted", sessionID, this.#accepted.get(sessionID));
  }

  /** Drop accepted entries: the extractor finished (save or no-save). */
  completeAccepted(sessionID: string): void {
    this.#accepted.delete(sessionID);
    this.#acceptedAt.delete(sessionID);
    this.#journal?.("accepted", sessionID, undefined);
  }

  #claims = new Map<string, { target: string; entries: ToolInteraction[] }>();

  /**
   * Claim the session's pending + previously-accepted entries for a fetcher
   * (the extractor sub-agent fetching its payload). The entries stay in the
   * accepted holding area; the claim records WHICH fetcher they were
   * delivered to, so that fetcher's completion signal consumes only its own
   * delivery. Without this, any child's completion dropped the whole
   * accepted set - a sibling sub-agent going idle at the wrong moment
   * silently discarded another extractor's in-flight payload (the
   * accept-then-racing-completion loss, observed September 2026).
   *
   * Entries are claimed by reference identity: later accepts append new
   * arrays, so a stale claim never reaches entries claimed after it.
   */
  claim(sessionID: string, fetcherID: string): ToolInteraction[] {
    this.accept(sessionID);
    const accepted = this.#accepted.get(sessionID) ?? [];
    this.#claims.set(fetcherID, { target: sessionID, entries: accepted });
    return accepted;
  }

  /**
   * Consume only the fetcher's claimed entries. Returns false when the
   * fetcher holds no claim - a sibling that never fetched, or a fetch that
   * never happened. Callers must NOT fall back to whole-set completion on
   * the idle path: a fetcher that never fetched processed nothing, and
   * dropping the set would lose another extractor's claimed payload.
   */
  completeClaimed(fetcherID: string): boolean {
    const claim = this.#claims.get(fetcherID);
    if (!claim) return false;
    this.#claims.delete(fetcherID);
    const accepted = this.#accepted.get(claim.target);
    if (accepted) {
      const claimed = new Set(claim.entries);
      const rest = accepted.filter((ix) => !claimed.has(ix));
      if (rest.length > 0) {
        this.#accepted.set(claim.target, rest);
        this.#journal?.("accepted", claim.target, rest);
      } else {
        this.#accepted.delete(claim.target);
        this.#acceptedAt.delete(claim.target);
        this.#journal?.("accepted", claim.target, undefined);
      }
    }
    return true;
  }

  /** Forget a fetcher's claim (its session was deleted or cleaned up). */
  dropClaim(fetcherID: string): void {
    this.#claims.delete(fetcherID);
  }

  /**
   * Requeue only the fetcher's claimed entries back to pending: its session
   * errored, so the delivery was never processed. Returns false when the
   * fetcher holds no claim - a task-kind child that never fetched processed
   * nothing, and requeueing the whole accepted set here would yank another
   * extractor's in-flight claim back to pending for duplicate extraction.
   * Callers decide whether a claim-less error falls back to whole-set
   * requeue (extraction children: yes - the error is a strong immediate
   * death signal; task children: no).
   */
  requeueClaimed(fetcherID: string): boolean {
    const claim = this.#claims.get(fetcherID);
    if (!claim) return false;
    this.#claims.delete(fetcherID);
    const accepted = this.#accepted.get(claim.target);
    if (accepted) {
      const claimed = new Set(claim.entries);
      const rest = accepted.filter((ix) => !claimed.has(ix));
      if (rest.length > 0) {
        this.#accepted.set(claim.target, rest);
        this.#journal?.("accepted", claim.target, rest);
      } else {
        this.#accepted.delete(claim.target);
        this.#acceptedAt.delete(claim.target);
        this.#journal?.("accepted", claim.target, undefined);
      }
    }
    const buf = this.#buffers.get(claim.target) ?? [];
    this.#buffers.set(claim.target, [...claim.entries, ...buf]);
    this.#journal?.("buffer", claim.target, this.#buffers.get(claim.target));
    return true;
  }

  /**
   * Move accepted entries back to pending: the extractor errored or its
   * session was deleted before completing, so the facts were never
   * processed. Prepended so they replay in original order. Not capped at
   * maxBuffer - a silent drop here would defeat the point of requeueing;
   * the next push trims back to the cap.
   */
  requeueAccepted(sessionID: string): void {
    const accepted = this.#accepted.get(sessionID);
    if (!accepted || accepted.length === 0) return;
    this.#accepted.delete(sessionID);
    this.#acceptedAt.delete(sessionID);
    const buf = this.#buffers.get(sessionID) ?? [];
    this.#buffers.set(sessionID, [...accepted, ...buf]);
    this.#journal?.("buffer", sessionID, this.#buffers.get(sessionID));
    this.#journal?.("accepted", sessionID, undefined);
  }

  /**
   * Requeues accepted entries that have waited longer than maxAgeMs for a
   * completion signal that never came: the extractor sub-agent crashed
   * without acking, or the completion ack was lost. Without this, accepted
   * entries linger unprocessed with nothing to re-extract them - silent
   * loss. Returns the session ids that had entries requeued; on opencode
   * the idle trigger re-extracts them, on MCP hosts the next flush-tools
   * nudge picks them up.
   */
  requeueStaleAccepted(maxAgeMs = ACCEPTED_STALE_MS): string[] {
    const stale = [...this.#acceptedAt.entries()]
      .filter(([, acceptedAt]) => Date.now() - acceptedAt > maxAgeMs)
      .map(([sessionID]) => sessionID);
    for (const sessionID of stale) this.requeueAccepted(sessionID);
    return stale;
  }

  /** Returns the session's accepted (held) interactions. Test/introspection. */
  peekAccepted(sessionID: string): ToolInteraction[] {
    return this.#accepted.get(sessionID) ?? [];
  }

  /**
   * Remove entries that were in the snapshot (by reference identity), keeping
   * any that arrived after the snapshot was taken. Used by the child-parent
   * drain: when a sub-agent writes a memory, only the entries present at
   * dispatch time should be drained - not the entire buffer, which may now
   * contain interleaved-turn entries the parent accumulated while the
   * sub-agent was running.
   */
  consumeSnapshot(sessionID: string, snapshot: ToolInteraction[]): void {
    const buf = this.#buffers.get(sessionID);
    if (!buf) return;
    const old = new Set(snapshot);
    const remaining = buf.filter((ix) => !old.has(ix));
    if (remaining.length === 0) {
      this.#buffers.delete(sessionID);
      this.#journal?.("buffer", sessionID, undefined);
    } else {
      this.#buffers.set(sessionID, remaining);
      this.#journal?.("buffer", sessionID, remaining);
    }
  }

  pending(sessionID: string): boolean {
    return (this.#buffers.get(sessionID)?.length ?? 0) > 0;
  }

  /** Build the extraction prompt payload from buffered interactions. */
  buildPayload(interactions: ToolInteraction[], projectStore: string): string {
    return buildExtractionPayload(interactions, projectStore);
  }
}

/** Identity fields of one runtime_state journal row, for the prune planner. */
export interface JournalRowRef {
  kind: string;
  sessionID: string;
  directory: string;
  createdAt: string;
}

/**
 * The journal kinds this module owns. These are the rows that can strand:
 * a buffer/accepted row is written per session per directory, and its only
 * deletion paths are the pipeline's own consume/complete calls - which never
 * run again once the owning session ends or its worktree is deleted.
 */
export const EXTRACTION_JOURNAL_KINDS = ["buffer", "accepted"] as const;

/** Age at which an untouched journal row counts as a corpse. Matches the
 * chat table TTLs: a live session rewrites its row on every tool call, so
 * a week of silence means nobody is coming back for it. */
export const RUNTIME_STATE_TTL_MS = 7 * 86_400_000;

/**
 * Decide which journal rows the sweep should drop. A row is doomed when its
 * directory no longer exists (a merged + deleted worktree - no instance can
 * ever boot there to rehydrate or consume the row, and the rehydration
 * partition only finalizes child rows for dead directories) or when it has
 * not been rewritten for ttlMs (the owning session went quiet). Rows with an
 * empty directory (pre-directory-column legacy writes) are exempt from the
 * path check; only age can doom them. Watcher death and chat-leave wake
 * rows are exempt from the path check entirely: their consumer (the dead
 * or departed subordinate's coordinator) runs in the MAIN checkout, so a
 * merged-and-deleted worktree must not eat a pickup row before the
 * coordinator's next prompt
 * - age is their only doom criterion (the global age-out for stamped
 * rows). The startup-resumed session's rows are
 * always kept when keepSessionID names one: the rehydration partition
 * deliberately inherited them for crash recovery, and the sweep must not
 * contradict that decision for a row that is old only because the session
 * sat idle before it was resumed.
 */
export function planJournalPrune(
  rows: JournalRowRef[],
  opts: { nowMs: number; ttlMs: number; pathExists: (p: string) => boolean; keepSessionID?: string },
): JournalRowRef[] {
  return rows.filter((row) => {
    if (opts.keepSessionID !== undefined && row.sessionID === opts.keepSessionID) return false;
    if (row.kind === "watcher_death" || row.kind === "chat_leave_wake") return opts.nowMs - Date.parse(row.createdAt) > opts.ttlMs;
    if (row.directory && !opts.pathExists(row.directory)) return true;
    return opts.nowMs - Date.parse(row.createdAt) > opts.ttlMs;
  });
}
