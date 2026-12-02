import { createHash } from "node:crypto";
import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, Socket, type Server } from "node:net";
import type { ThatchDB, PredictionNudgeItem, BehaviorNudgeItem, LocutusNudgeItem } from "./db";
import type { ScoredNudge } from "./scoring-engine";
import type { EmbeddingModel } from "./embeddings";

/**
 * Deterministic socket path from the DB path. Both the MCP server and hook
 * processes resolve the same DB path (from THATCH_DB_PATH or the default
 * under XDG_CONFIG_HOME), so they independently arrive at the same socket
 * path without any out-of-band coordination.
 */
export function sidebandSocketPath(dbPath: string): string {
  const hash = createHash("sha256").update(dbPath).digest("hex").slice(0, 16);
  return join(tmpdir(), `thatch-${hash}.sock`);
}

export interface SidebandMatch {
  label: string;
  score: number;
  store: string;
}

interface MatchRequest {
  method: "match" | "predictions" | "behaviors" | "locutus";
  text: string;
  stores: string[];
  threshold: number;
  limit: number;
}

interface MatchResponse {
  ok: boolean;
  matches?: SidebandMatch[];
  predictions?: PredictionNudgeItem[];
  behaviors?: BehaviorNudgeItem[];
  locutus?: LocutusNudgeItem[];
  // Truncation stats: totals across all matchers/items, comparable against
  // the arrays' own (capped) lengths. Old servers (version skew) omit
  // them; the client then substitutes the shown length, which suppresses
  // the renderer's disclosure line.
  matchersFired?: number;
  itemsTotal?: number;
  totalAbove?: number;
  error?: string;
}

/**
 * Serves embedding + semantic search requests over a Unix domain socket.
 * The MCP server (long-lived, warm model) runs this so that one-shot hook
 * processes can ask "does this prompt match any memories?" without loading
 * the ~34 MB model themselves.
 *
 * The protocol is newline-delimited JSON: one request per connection, one
 * response per connection. Requests are `{"method":"match|predictions|
 * behaviors","text":"...","stores":[...],"threshold":N,"limit":N}`.
 * The `match` method searches memories; `predictions` and `behaviors`
 * score prediction/behavior nudges. Responses are `{"ok":true,
 * "matches":[...],"totalAbove":N}` (or `"predictions":[...],
 * "matchersFired":N,"itemsTotal":N"` / the behaviors equivalent) or
 * `{"ok":false,"error":"..."}`.
 */
export class SidebandServer {
  #server: Server | null = null;
  #path: string;
  #model: EmbeddingModel;
  #db: ThatchDB;

  constructor(path: string, model: EmbeddingModel, db: ThatchDB) {
    this.#path = path;
    this.#model = model;
    this.#db = db;
  }

  /** Opens the socket. Cleans up any stale socket file from a crashed server. */
  start(): void {
    try {
      unlinkSync(this.#path);
    } catch {
      // No stale socket - expected on first run.
    }

    this.#server = createServer((socket) => {
      this.#handleConnection(socket);
    });

    this.#server.listen(this.#path);
  }

  /** Closes the socket and removes the socket file. */
  stop(): void {
    this.#server?.close();
    this.#server = null;
    try {
      unlinkSync(this.#path);
    } catch {
      // Already gone.
    }
  }

  get path(): string {
    return this.#path;
  }

  #handleConnection(socket: Socket): void {
    let buf = "";
    socket.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      const nl = buf.indexOf("\n");
      if (nl < 0) return;

      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      this.#handleRequest(line, socket);
    });
    socket.on("error", () => {
      // Client disconnected abruptly - nothing to do.
    });
  }

  async #handleRequest(line: string, socket: Socket): Promise<void> {
    let req: MatchRequest;
    try {
      req = JSON.parse(line);
    } catch {
      this.#respond(socket, { ok: false, error: "Invalid JSON" });
      return;
    }

    if (req.method !== "match" && req.method !== "predictions" && req.method !== "behaviors" && req.method !== "locutus") {
      this.#respond(socket, { ok: false, error: `Unknown method: ${req.method}` });
      return;
    }

    try {
      const embedding = await this.#model.queryEmbed(req.text);

      if (req.method === "predictions") {
        const { items: predictions, matchersFired, itemsTotal } = this.#db.scorePredictionNudge(
          req.stores, embedding, req.threshold, req.limit,
        );
        this.#respond(socket, { ok: true, predictions, matchersFired, itemsTotal });
        return;
      }

      if (req.method === "locutus") {
        // The caller decides the store set; locutus callers pass only
        // ["global"] (the drafting voice belongs to the person, not the
        // repo), and the server does not add stores on its own.
        const { items: locutus, matchersFired, itemsTotal } = this.#db.scoreLocutusNudge(
          req.stores,
          embedding,
          req.threshold,
          req.limit,
        );
        this.#respond(socket, { ok: true, locutus, matchersFired, itemsTotal });
        return;
      }
      if (req.method === "behaviors") {
        const { items: behaviors, matchersFired, itemsTotal } = this.#db.scoreBehaviorNudge(
          req.stores, embedding, req.threshold, req.limit,
        );
        this.#respond(socket, { ok: true, behaviors, matchersFired, itemsTotal });
        return;
      }

      const { rows, totalAbove } = this.#db.searchWithTotal(req.stores, embedding, {
        limit: req.limit,
        minScore: req.threshold,
      });
      const matches: SidebandMatch[] = rows.map((r) => ({
        label: r.label,
        score: Math.round(r._score * 1000) / 1000,
        store: r.store,
      }));
      this.#respond(socket, { ok: true, matches, totalAbove });
    } catch (err: any) {
      this.#respond(socket, { ok: false, error: String(err?.message ?? err) });
    }
  }

  #respond(socket: Socket, res: MatchResponse): void {
    if (!socket.destroyed) {
      socket.write(JSON.stringify(res) + "\n");
    }
  }
}

/**
 * Connect to the sideband server and request semantic matches for a prompt.
 * Returns null on any failure (server not running, stale socket, timeout) -
 * callers must treat null as "skip the recall nudge" and fall back gracefully.
 */
export function sidebandMatch(
  socketPath: string,
  text: string,
  stores: string[],
  threshold: number,
  limit: number,
  timeoutMs = 2000,
): Promise<{ matches: SidebandMatch[]; totalAbove: number } | null> {
  return sidebandRequest("match", socketPath, text, stores, threshold, limit, timeoutMs)
    .then((res) => res?.matches
      ? { matches: res.matches, totalAbove: res.totalAbove ?? res.matches.length }
      : null);
}

/**
 * Unwraps a predictions/behaviors response into a ScoredNudge. This is the
 * single home of the version-skew fallback (stats absent -> shown length)
 * for both nudge kinds, so the contract cannot drift between them.
 */
function unwrapNudge<T>(
  res: MatchResponse | null,
  key: "predictions" | "behaviors" | "locutus",
): ScoredNudge<T> | null {
  if (!res) return null;
  const items = res[key] as T[] | undefined;
  if (!items) return null;
  return {
    items,
    matchersFired: res.matchersFired ?? items.length,
    itemsTotal: res.itemsTotal ?? items.length,
  };
}

/**
 * Connect to the sideband server and request scored predictions for a prompt.
 * Returns null on any failure; callers treat null as "skip the prediction nudge."
 */
export function sidebandPredictions(
  socketPath: string,
  text: string,
  stores: string[],
  threshold: number,
  limit: number,
  timeoutMs = 2000,
): Promise<ScoredNudge<PredictionNudgeItem> | null> {
  return sidebandRequest("predictions", socketPath, text, stores, threshold, limit, timeoutMs)
    .then((res) => unwrapNudge<PredictionNudgeItem>(res, "predictions"));
}

/**
 * Connect to the sideband server and request scored behaviors for a prompt.
 * Returns null on any failure; callers treat null as "skip the behavior nudge."
 */
export function sidebandBehaviors(
  socketPath: string,
  text: string,
  stores: string[],
  threshold: number,
  limit: number,
  timeoutMs = 2000,
): Promise<ScoredNudge<BehaviorNudgeItem> | null> {
  return sidebandRequest("behaviors", socketPath, text, stores, threshold, limit, timeoutMs)
    .then((res) => unwrapNudge<BehaviorNudgeItem>(res, "behaviors"));
}
/**
 * Connect to the sideband server and request scored locutus rules for a prompt.
 * Returns null on any failure; callers treat null as "skip the drafting-voice nudge."
 */
export function sidebandLocutus(
  socketPath: string,
  text: string,
  stores: string[],
  threshold: number,
  limit: number,
  timeoutMs = 2000,
): Promise<ScoredNudge<LocutusNudgeItem> | null> {
  return sidebandRequest("locutus", socketPath, text, stores, threshold, limit, timeoutMs)
    .then((res) => unwrapNudge<LocutusNudgeItem>(res, "locutus"));
}

function sidebandRequest(
  method: "match" | "predictions" | "behaviors" | "locutus",
  socketPath: string,
  text: string,
  stores: string[],
  threshold: number,
  limit: number,
  timeoutMs: number,
): Promise<MatchResponse | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (val: MatchResponse | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    // Socket-instance + listener-before-connect: bun's connect() factory
    // under parallel test files loses the connect error (it surfaces as
    // an unhandled error between tests instead of the socket's error
    // event). Attaching the handler BEFORE socket.connect() keeps the
    // "resolve null on any failure" contract intact everywhere.
    const socket = new Socket();
    const req = JSON.stringify({ method, text, stores, threshold, limit }) + "\n";
    let buf = "";

    const timer = setTimeout(() => {
      socket.destroy();
      done(null);
    }, timeoutMs);

    socket.on("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      // Remove the socket file only when nothing live is listening behind
      // it: a dead socket (ECONNREFUSED on linux), a clobbered path
      // (ENOTSOCK - macOS's errno when the path holds a regular file), or
      // a path that vanished (ENOENT). Other errors (timeout, server
      // error) should not delete a live server's socket.
      if (err.code === "ECONNREFUSED" || err.code === "ENOENT" || err.code === "ENOTSOCK") {
        try { unlinkSync(socketPath); } catch { /* already gone */ }
      }
      done(null);
    });

    socket.on("connect", () => {
      socket.write(req);
    });

    socket.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      const nl = buf.indexOf("\n");
      if (nl < 0) return;

      clearTimeout(timer);
      try {
        const res = JSON.parse(buf.slice(0, nl)) as MatchResponse;
        done(res);
      } catch {
        done(null);
      }
      socket.destroy();
    });

    socket.connect(socketPath);
  });
}
