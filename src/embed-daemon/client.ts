/**
 * The embed daemon's client side: the resolver policy and the
 * RemoteEmbeddingModel it returns. Every embedding caller (the MCP server,
 * the opencode plugin, the CLI one-shots) obtains its model through
 * resolveEmbeddingModel; the wrapper implements EmbeddingModel, so every
 * tool and the sideband see an ordinary model.
 *
 * REMOTE-ONLY policy (the daemon-rethink's core): with the knob on, no
 * caller ever constructs a real ONNX model - only the daemon does. When
 * the daemon cannot serve an embed, the resolver raises
 * EmbeddingUnavailableError and the EXISTING degrade paths do their job
 * (write boundary -> clean "not saved"; read paths -> lexical fallback /
 * unavailable line). The knob-off branch is the one exception: it
 * constructs in-process exactly as today, with the 10-minute idle release.
 *
 * The per-embed decision table and stored state live in
 * docs/plans/embedding-daemon-rethink.md (D4). Stored POLICY state is
 * three things: the knob read, one cooldown timestamp, one consecutive
 * failure counter (the one-time-note set is presentation state - it dedups
 * stderr notes and never selects a row). Two cooldown durations: 60s after
 * any failure, 30 minutes once three consecutive embeds failed against a
 * daemon whose probe stays healthy - the starvation rule that lets an
 * alive-but-broken daemon die (hello probes never re-arm its idle timer).
 * The daemon's own D8 self-exit covers the fast-death class.
 *
 * PROBE-FAILURE CLASSES: a probe failure carries what it proves. `refused`
 * (ENOENT/ECONNREFUSED - no listener) is the only class that proves the
 * daemon is gone, and it alone takes the spawn path. Every other failure
 * (a hello or connect timeout, an fd-pressure errno, a daemon error
 * response, a malformed hello) is `unanswered` - several of its members
 * prove the daemon is ALIVE - so the client re-probes for up to
 * `probeBusyWaitMs` before giving up without spawning: a spawn would
 * race a daemon that may still be alive and holding the lock.
 *
 * The client NEVER unlinks socket files. The sideband client's
 * unlink-on-ECONNREFUSED convention is deliberately not copied here: the
 * daemon owns the endpoint, and a client-side unlink can kill a live
 * daemon's socket (a stale socket is unlinked by the next daemon, under
 * the lock).
 */
import { Socket } from "node:net";
import { createHash } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EmbeddingModel } from "../embeddings";
import { createEmbeddingModel, DEFAULT_IDLE_TTL_MS, EmbeddingUnavailableError } from "../embeddings";
import pkg from "../../package.json";
import {
  DaemonProtocolError,
  decodeResponse,
  encodeMessage,
  type DaemonResponse,
  type EmbedRequest,
  type HelloResponse,
} from "./protocol";
import { dialSocket } from "./socket";

/**
 * The cache-dir base: /tmp/thatch-<uid> on unix (created 0700 by the
 * daemon before it binds), tmpdir() everywhere the anchor is unusable
 * (Windows, no uid, /tmp missing or unwritable).
 *
 * The base must NOT derive from tmpdir(): a direnv'd nix develop shell
 * gives every shell its own TMPDIR, and tmpdir() follows it. In
 * jowi-dev's field report (issue #26, 2026-11-19) that produced 18
 * daemons for one DB path, each holding its own lock - the single-owner
 * sqlite lock is only single-owner within one TMPDIR base. A
 * cross-process singleton anchors on something no shell can vary: /tmp
 * is shared by every shell, including the nix ones that override TMPDIR
 * but not /tmp, and <uid> scopes the dir per user on shared machines.
 *
 * Deliberate deviation: the sideband socket and the version file keep
 * tmpdir() because they are same-env by construction (hooks inherit
 * their server's env); the daemon is the only cross-session actor.
 */
function embedCacheBase(): string {
  const uid = process.platform === "win32" ? undefined : process.getuid?.();
  if (uid === undefined) return tmpdir();
  try {
    accessSync("/tmp", constants.W_OK);
  } catch {
    return tmpdir();
  }
  return `/tmp/thatch-${uid}`;
}

/**
 * The daemon socket path, from the DB path AND the model name. The
 * cache-dir derivation
 * (embedCacheBase()/thatch-<sha256(dbPath + model)[:16]>) is re-derived inline
 * rather than exported from src/version-check.ts, matching the sideband's
 * existing precedent (src/sideband.ts duplicates the same hash
 * derivation), so version-check.ts stays untouched. The socket sits in a
 * dir named thatch-<hash> like the sideband socket and the version file,
 * but under a TMPDIR-independent base (see embedCacheBase); distinct
 * filename, no collision.
 *
 * The model joins the hash because different THATCH_MODEL values are
 * different vector spaces that cannot share a daemon: without model
 * keying, a session whose model diverged from the daemon's would be
 * permanently locked out of embedding (there is no in-process escape under
 * the remote-only resolver). One daemon per (db path, model).
 */
export function embedCacheDir(dbPath: string, modelName: string): string {
  const hash = createHash("sha256")
    .update(dbPath)
    .update("\0")
    .update(modelName)
    .digest("hex")
    .slice(0, 16);
  return join(embedCacheBase(), `thatch-${hash}`);
}

export function embedSocketPath(dbPath: string, modelName: string): string {
  return join(embedCacheDir(dbPath, modelName), "embed.sock");
}

export function embedLockPath(dbPath: string, modelName: string): string {
  return join(embedCacheDir(dbPath, modelName), "embed.lock.db");
}

/** The daemon knob: `off` forces every embedding model in-process. */
export function daemonEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.THATCH_EMBED_DAEMON !== "off";
}

/**
 * One daemon connection: hello is the preamble, then AT MOST ONE embed,
 * then close. Every method races the client's per-request timeout; a
 * timeout destroys the connection (close() must be safe to call twice).
 * Either method may return the ErrorResponse shape (ok: false); the client
 * treats that as a failed request and falls back.
 */
export interface DaemonConnection {
  hello(): Promise<DaemonResponse>;
  embed(kind: "query" | "passage", text: string): Promise<DaemonResponse>;
  close(): void;
}

/**
 * Opens a daemon connection. Injected so tests supply an in-memory duplex
 * pair; the default transport speaks newline-delimited JSON over a Unix
 * socket.
 */
export type Transport = (socketPath: string) => Promise<DaemonConnection>;

/** The per-request timeout's error marker. */
export class EmbedTimeoutError extends Error {
  constructor(op: string) {
    super(`embed daemon ${op} timed out`);
  }
}

/** The mid-life model-mismatch signal from inside a round trip: the catch
 *  converts it to the mismatch contract (no counter increment, standard
 *  cooldown) via #mismatch. Carries the daemon's model for the note. */
export class EmbedHandshakeError extends Error {
  constructor(readonly daemonModel: string) {
    super(`model mismatch: ${daemonModel}`);
  }
}

/** The daemon answered with an error response (ok: false): the daemon is
 *  alive and spoke. Distinct from transport failures only so the fallback
 *  note can say which failure class happened (M: the old note blamed
 *  "unreachable" for every failure class). */
class DaemonErrorResponse extends Error {}

async function defaultTransport(socketPath: string): Promise<DaemonConnection> {
  let socket: Socket;
  try {
    socket = await dialSocket(socketPath);
  } catch (err) {
    // Surface the connect failure with its errno (ENOENT, ECONNREFUSED)
    // so the resolver can classify it.
    const wrapped = new Error(`embed daemon connect failed: ${err instanceof Error ? err.message : err}`);
    (wrapped as NodeJS.ErrnoException).code = (err as NodeJS.ErrnoException | undefined)?.code;
    throw wrapped;
  }

  let buf = "";
  // A request in flight when close() destroys the socket must still
  // settle: destroy emits no 'error' event, so close rejects them here.
  const orphans = new Set<(err: Error) => void>();

  function request(msg: EmbedRequest | { method: "hello" }): Promise<DaemonResponse> {
    return new Promise((resolveRequest, rejectRequest) => {
      function onError(err: Error): void {
        cleanup();
        rejectRequest(err);
      }
      function ondata(chunk: Buffer): void {
        buf += chunk.toString();
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        cleanup();
        try {
          resolveRequest(decodeResponse(line));
        } catch (err) {
          rejectRequest(err);
        }
      }
      function cleanup(): void {
        socket.off("data", ondata);
        socket.off("error", onError);
        orphans.delete(rejectOrphan);
      }
      function rejectOrphan(err: Error): void {
        rejectRequest(err);
      }
      orphans.add(rejectOrphan);
      socket.on("data", ondata);
      socket.once("error", onError);
      socket.write(encodeMessage(msg));
    });
  }

  return {
    hello: () => request({ method: "hello" }),
    embed: (kind, text) => request({ method: "embed", kind, text } satisfies EmbedRequest),
    close: () => {
      for (const reject of orphans) reject(new Error("the embed daemon connection closed"));
      orphans.clear();
      socket.destroy();
    },
  };
}

export interface RemoteEmbeddingModelOptions {
  dbPath: string;
  modelName: string;
  mode: "standalone" | "bundled";
  transport?: Transport;
  /** The supervisor's spawn attempt for this socket (default: the real
   *  one - a per-socket memoized attempt; see resetSpawnMemo). */
  ensureDaemonRunning?: () => Promise<"running" | "failed">;
  /** The per-request timeout for a daemon-served embed. */
  requestTimeoutMs?: number;
  /** The extended timeout for the embed that triggered a successful spawn -
   *  bind-before-load means the fresh daemon answers hello instantly while
   *  its ONNX load is still running, so this embed waits for the load
   *  instead of failing at the normal timeout. */
  coldStartTimeoutMs?: number;
  /** Consecutive embed-stage failures before the cooldown escalates to the
   *  starvation window. */
  failureThreshold?: number;
  /** The short cooldown (60s default; THATCH_EMBED_DAEMON_COOLDOWN_MS
   *  overrides - the test-facing knob, mirroring
   *  THATCH_EMBED_DAEMON_IDLE_MS). */
  cooldownMs?: number;
  /** The busy-wait budget for an `unanswered` probe (default 6000ms;
   *  THATCH_EMBED_DAEMON_BUSY_WAIT_MS overrides, mirroring the cooldown
   *  knob). The window runs from before the first probe, first probe
   *  included; the deadline bounds when probes START - a probe that
   *  starts inside the budget runs to completion. */
  probeBusyWaitMs?: number;
  /** The daemon knob's read (default: the THATCH_EMBED_DAEMON env read).
   *  The one knob input with a seam, so tests never mutate process.env. */
  daemonEnabled?: () => boolean;
  /** Builds the knob-off branch's in-process model. Default:
   *  createEmbeddingModel with the 10-minute idle TTL (DEFAULT_IDLE_TTL_MS)
   *  - the escape hatch keeps today's release semantics, since an
   *  in-process model has no idle exit to rely on. Injectable so tests can
   *  pin the TTL contract and keep the hermetic tier hermetic. */
  offModelFactory?: (modelName: string, opts: { idleTtlMs: number }) => EmbeddingModel;
  /** One-time stderr notes (degrades, cooldowns, skew). */
  note?: (msg: string) => void;
  now?: () => number;
}

/** The starvation window: the daemon's default idle exit (30 min). A daemon
 *  that answers hello but fails every embed must be starved of embed
 *  traffic for its whole idle window to die (hellos never re-arm its idle
 *  timer); after it exits, the next re-probe takes the spawn path. */
const STARVATION_COOLDOWN_MS = 30 * 60 * 1000;

/**
 * A probe failure, tagged with the class the failure proves: `refused`
 * (ENOENT/ECONNREFUSED - the no-listener signature, the only class that
 * may spawn) or `unanswered` (everything else - several members prove the
 * daemon is alive).
 */
type ProbeFailure =
  | { ok: false; reason: string; kind: "refused" }
  | { ok: false; reason: string; kind: "unanswered" };

function defaultCooldownMs(): number {
  const raw = process.env.THATCH_EMBED_DAEMON_COOLDOWN_MS;
  if (raw !== undefined && raw !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 60_000;
}

/** The busy-wait budget: three probe-windows deep by default (the first
 *  2s attempt plus two retries, inter-retry sleeps included); the deadline
 *  bounds when probes start, so a probe in flight at the deadline runs to
 *  completion. The knob exists because the right value depends on hello
 *  latency under load, which nobody has measured. */
function defaultProbeBusyWaitMs(): number {
  const raw = process.env.THATCH_EMBED_DAEMON_BUSY_WAIT_MS;
  if (raw !== undefined && raw !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 6_000;
}

/**
 * RemoteEmbeddingModel: the resolver wrapper. Synchronously constructed
 * without probing; the policy runs per embed from three pieces of stored
 * state (the knob read, the cooldown timestamp, the failure counter).
 */
export class RemoteEmbeddingModel implements EmbeddingModel {
  readonly name: string;
  #mode: "standalone" | "bundled";
  #socketPath: string;
  #transport: Transport;
  #ensureDaemonRunning: () => Promise<"running" | "failed">;
  #requestTimeoutMs: number;
  #coldStartTimeoutMs: number;
  #failureThreshold: number;
  #cooldownMs: number;
  #probeBusyWaitMs: number;
  #daemonEnabled: () => boolean;
  #offModelFactory: (modelName: string, opts: { idleTtlMs: number }) => EmbeddingModel;
  #note: (msg: string) => void;
  #now: () => number;

  // Stored POLICY state: the cooldown timestamp and the consecutive
  // failure counter. The one-time-note set below is presentation state.
  #cooldownUntil = 0;
  /** The original failure's first line, set when the cooldown arms and
   *  replayed by the row-2 fail-fast: a bare "in cooldown" error with the
   *  cause swallowed is a diagnostic dead end. */
  #cooldownCause: string | null = null;
  #failures = 0;
  #notedReasons = new Set<string>();
  // The knob-off branch's in-process model, constructed once.
  #offModel: EmbeddingModel | null = null;

  constructor(opts: RemoteEmbeddingModelOptions) {
    this.name = opts.modelName;
    this.#mode = opts.mode;
    // The socket is keyed per (db path, model): different models are
    // different vector spaces and get different daemons.
    this.#socketPath = embedSocketPath(opts.dbPath, opts.modelName);
    this.#transport = opts.transport ?? defaultTransport;
    this.#ensureDaemonRunning = opts.ensureDaemonRunning ?? (() => import("./supervisor").then((m) => m.ensureDaemonRunning({ socketPath: this.#socketPath })));
    this.#requestTimeoutMs = opts.requestTimeoutMs ?? 2_000;
    this.#coldStartTimeoutMs = opts.coldStartTimeoutMs ?? 30_000;
    this.#failureThreshold = opts.failureThreshold ?? 3;
    this.#cooldownMs = opts.cooldownMs ?? defaultCooldownMs();
    this.#probeBusyWaitMs = opts.probeBusyWaitMs ?? defaultProbeBusyWaitMs();
    this.#daemonEnabled = opts.daemonEnabled ?? daemonEnabled;
    this.#offModelFactory = opts.offModelFactory ?? ((modelName, offOpts) => createEmbeddingModel(modelName, offOpts));
    this.#note = opts.note ?? ((msg) => console.error(`[thatch] ${msg}`));
    this.#now = opts.now ?? Date.now;
  }

  get loaded(): boolean {
    return this.#offModel?.loaded ?? false;
  }

  /** The resolver's current state, for tests and diagnostics: "off" (the
   *  knob disabled - in-process model), "cooldown" (fail-fast window), or
   *  "ready" (knob on, daemon contact allowed). */
  get state(): "off" | "cooldown" | "ready" {
    if (!this.#daemonEnabled()) return "off";
    return this.#now() < this.#cooldownUntil ? "cooldown" : "ready";
  }

  async load(): Promise<void> {
    // The daemon path needs no load (each embed is a full remote round
    // trip); the knob-off model loads itself on first embed. A direct
    // load() only warms an already-constructed knob-off model.
    await this.#offModel?.load();
  }

  async queryEmbed(text: string): Promise<Float32Array> {
    return this.#embed("query", text);
  }

  async passageEmbed(text: string): Promise<Float32Array> {
    return this.#embed("passage", text);
  }

  async dispose(): Promise<void> {
    // Only the knob-off model holds ONNX sessions; the daemon releases its
    // own. Awaiting keeps the dispose-before-exit contract.
    await this.#offModel?.dispose();
  }

  /** Row 1: the knob-off in-process model, constructed once, with today's
   *  10-minute idle release (it has no idle exit to rely on). */
  #offBranch(): EmbeddingModel {
    this.#offModel ??= this.#offModelFactory(this.name, { idleTtlMs: DEFAULT_IDLE_TTL_MS });
    return this.#offModel;
  }

  /** Arms a cooldown for `ms` and resets the supervisor's spawn memo for
   *  this socket - the post-cooldown re-probe must be able to spawn again,
   *  and nothing contacts the supervisor inside the window. Each row picks
   *  its own duration: rows 4 and 5 always the short window; row 6
   *  escalates to the starvation window once the failure threshold is
   *  reached. The cause string is the original failure; only its first
   *  line is carried (multi-line error bodies do not belong in a one-line
   *  degrade message). */
  async #armCooldown(ms: number, cause: string): Promise<void> {
    this.#cooldownUntil = this.#now() + ms;
    this.#cooldownCause = cause.split("\n", 1)[0]!;
    try {
      const supervisor = await import("./supervisor");
      supervisor.resetSpawnMemo(this.#socketPath);
    } catch {
      // The supervisor module failed to load - the cooldown still holds;
      // the next successful expiry re-imports and re-probes.
    }
  }

  /** Row 4's handler (fresh or mid-life model mismatch): the daemon serves
   *  a different vector space, so the embed fails through the standard
   *  cooldown - no counter increment (the counter counts embed-stage
   *  failures, D8's domain). */
  async #mismatch(daemonModel: string): Promise<EmbeddingUnavailableError> {
    const detail = `the embed daemon serves "${daemonModel}", not "${this.name}" (model mismatch)`;
    this.#noteOnce(
      `mismatch-${daemonModel}`,
      `the embed daemon serves "${daemonModel}", not "${this.name}" (model mismatch); failing fast until it changes back`,
    );
    await this.#armCooldown(this.#cooldownMs, detail);
    return new EmbeddingUnavailableError(detail);
  }

  async #embed(kind: "query" | "passage", text: string): Promise<Float32Array> {
    // Row 1: the knob off beats everything - no socket is ever contacted.
    if (!this.#daemonEnabled()) {
      const model = this.#offBranch();
      return kind === "query" ? model.queryEmbed(text) : model.passageEmbed(text);
    }
    // Row 2: inside a cooldown, fail fast - no socket contact, so a
    // starved daemon receives no embed requests and can idle out.
    if (this.#now() < this.#cooldownUntil) {
      const cause = this.#cooldownCause;
      throw new EmbeddingUnavailableError(
        cause
          ? `the embed daemon is in cooldown after a failed embed (${cause})`
          : "the embed daemon is in cooldown after a failed embed",
      );
    }

    // Row 5 probe: connect + hello. An `unanswered` failure (busy or
    // wedged - never proof of absence) re-probes within the busy-wait
    // budget before any spawn decision; only a refusal proves no listener.
    const probeStart = this.#now();
    let probed = await this.#probe();
    if (!probed.ok && probed.kind === "unanswered") {
      probed = await this.#busyWait(probed, probeStart);
    }
    if (probed.ok && probed.hello.model !== this.name) {
      // Row 4: model mismatch - a different vector space, unusable. Standard
      // cooldown (no counter: the counter counts embed-stage failures, D8's
      // domain); at most one connect+hello per cooldown expiry, and
      // recovery after the daemon's model changes back waits out the
      // armed window.
      throw await this.#mismatch(probed.hello.model);
    }
    if (!probed.ok) {
      // Row 5, unanswered-exhaustion: the budget elapsed with no answer
      // and nothing proved the daemon gone. An unanswered failure is
      // consistent with a daemon that is still alive and holding the
      // lock, so spawning would race it and lose quietly. Fail over on
      // the standard cooldown WITHOUT a spawn. No counter increment
      // either: the counter counts embed-stage failures (D8's domain),
      // and a busy-alive daemon must never reach the 30-minute starvation
      // window merely for being busy.
      if (probed.kind === "unanswered") {
        this.#noteOnce(
          "probe-timeout",
          `the embed daemon did not answer its probe (${probed.reason}); failing fast before the next re-probe`,
        );
        await this.#armCooldown(this.#cooldownMs, probed.reason);
        throw new EmbeddingUnavailableError(`the embed daemon is not answering its probe (${probed.reason})`);
      }
      // Row 5, refused: no listener - the designed first-session case, or
      // a daemon that died mid-busy-wait. One spawn
      // attempt (the supervisor memo dedups concurrent callers); the spawn
      // wait runs at process-start speed (bind-before-load).
      let spawned: "running" | "failed";
      let reProbeReason: string | undefined;
      try {
        spawned = await this.#ensureDaemonRunning();
      } catch (err) {
        // A spawn-stage failure: standard cooldown, no counter increment
        // (the counter counts embed-stage failures - D8's domain - and the
        // escalation targets a probe-healthy daemon, which a spawn failure
        // never reached).
        const message = err instanceof Error ? err.message : String(err);
        this.#noteOnce(
          "spawn-failed",
          `the embed daemon could not be started (${message}); failing fast before the next re-probe`,
        );
        await this.#armCooldown(this.#cooldownMs, message);
        throw new EmbeddingUnavailableError(`the embed daemon could not be started (${message})`);
      }
      if (spawned === "running") {
        const reProbe = await this.#probe();
        if (reProbe.ok && reProbe.hello.model !== this.name) {
          throw await this.#mismatch(reProbe.hello.model);
        }
        if (reProbe.ok) {
          // The embed that triggered the spawn runs with the extended
          // timeout: the fresh daemon is loading its model right now. It
          // rides the SAME row-6 machinery as any embed (counter, cooldown,
          // error contract) - a failed cold-start embed is a row-6 event.
          this.#noteSkew(reProbe.hello);
          return this.#embedRoundTrip(kind, text, this.#coldStartTimeoutMs);
        }
        // The spawn "succeeded" but the socket never answered: the note
        // names the RE-probe's reason, not the original probe's.
        reProbeReason = reProbe.reason;
      }
      // The spawn failed or never came up within the wait window.
      this.#noteOnce(
        "spawn-failed",
        `the embed daemon could not be started (${reProbeReason ?? probed.reason}); failing fast before the next re-probe`,
      );
      await this.#armCooldown(this.#cooldownMs, reProbeReason ?? probed.reason);
      throw new EmbeddingUnavailableError(`the embed daemon could not be started (${reProbeReason ?? probed.reason})`);
    }

    // Row 3: probe ok, model match - the embed round trip at the normal
    // timeout.
    this.#noteSkew(probed.hello);
    return this.#embedRoundTrip(kind, text, this.#requestTimeoutMs);
  }

  /** Rows 3 and 6 share one round trip: a served embed resets the failure
   *  counter; any failure (timeout, error response, transport drop, the
   *  mid-life mismatch signal) is a row-6 event - counter, cooldown arm,
   *  and the clean degrade. The timeout argument is the cold-start
   *  extension for the spawning embed, the normal window otherwise. */
  async #embedRoundTrip(
    kind: "query" | "passage",
    text: string,
    timeoutMs: number,
  ): Promise<Float32Array> {
    try {
      const vector = await this.#remoteEmbed(kind, text, timeoutMs);
      this.#failures = 0;
      return vector;
    } catch (err) {
      // A mid-life mismatch is handshake-integrity defense: the mismatch
      // contract (no counter increment, standard cooldown), then the same
      // clean degrade.
      if (err instanceof EmbedHandshakeError) {
        throw await this.#mismatch(err.daemonModel);
      }
      // Row 6: an embed-stage failure (a timeout while embedding, an error
      // response, a transport drop). The daemon may answer hello fine while
      // failing embeds - that is D8's counting domain server-side; here the
      // failure counter drives the starvation escalation.
      this.#failures += 1;
      const message = err instanceof Error ? err.message : String(err);
      const isDaemonError = err instanceof DaemonErrorResponse || err instanceof DaemonProtocolError;
      const cause = isDaemonError ? "the embed daemon answered with an error" : "the embed daemon is unreachable";
      this.#noteOnce(
        "embed-failed",
        `the embed failed (${cause}: ${message}); failing fast before the next re-probe`,
      );
      // Row 6 is the only escalation site: the starvation window arms when
      // the failure threshold is reached against a probe-healthy daemon.
      const escalated = this.#failures >= this.#failureThreshold;
      if (escalated) {
        this.#noteOnce(
          "starvation",
          `the embed daemon kept failing (${this.#failureThreshold} consecutive failures); failing fast for ${Math.round(STARVATION_COOLDOWN_MS / 60_000)} minutes so it can idle out and be replaced`,
        );
      }
      await this.#armCooldown(escalated ? STARVATION_COOLDOWN_MS : this.#cooldownMs, message);
      throw new EmbeddingUnavailableError(`the embed failed (${cause}: ${message})`);
    }
  }

  #noteOnce(key: string, msg: string): void {
    if (this.#notedReasons.has(key)) return;
    this.#notedReasons.add(key);
    try {
      this.#note(`${msg} [${this.#mode}]`);
    } catch {
      // The note sink is diagnostics, never control flow: a throwing sink
      // must not convert a clean degrade into a wedged resolver.
    }
  }

  /** The upgrade note: a daemon serving an older thatch version is still a
   *  working daemon (raw embeds are version-agnostic), so the skew is a
   *  once-per-version note, never a state change. */
  #noteSkew(hello: HelloResponse): void {
    if (hello.version === pkg.version) return;
    this.#noteOnce(
      `skew-${hello.version}`,
      `thatch was upgraded to v${pkg.version} but the embed daemon is running v${hello.version} (pid ${hello.pid}); it will be replaced once its traffic pauses`,
    );
  }

  /**
   * The connect+hello probe. A failure carries the class the failure
   * proves: `refused` (ENOENT/ECONNREFUSED) is the no-listener signature -
   * the only class that may spawn; every other failure is `unanswered`
   * (several of its members prove the daemon is alive) and re-probes
   * within the busy-wait budget instead. Classification happens here, on
   * the errno code and the error type - never by string-matching the
   * reason.
   */
  async #probe(): Promise<{ ok: true; hello: HelloResponse } | ProbeFailure> {
    let conn: DaemonConnection | null = null;
    try {
      conn = await this.#dial();
      const res = await this.#withTimeout(conn.hello(), "hello", this.#requestTimeoutMs);
      if (!res.ok) return { ok: false, reason: res.error, kind: "unanswered" };
      return { ok: true, hello: res };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (err instanceof EmbedTimeoutError) return { ok: false, reason, kind: "unanswered" };
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ECONNREFUSED") return { ok: false, reason, kind: "refused" };
      return { ok: false, reason, kind: "unanswered" };
    } finally {
      conn?.close();
    }
  }

  /**
   * The busy-wait for an `unanswered` probe: re-probe until the budget
   * (measured on the injected clock from before the first probe started -
   * the first probe and inter-retry sleeps are inside the window; the
   * deadline bounds when probes start, so a probe in flight at the
   * deadline runs to completion) is spent. Each attempt is re-classified:
   * an answer proceeds to the embed; a refusal ends the wait and takes
   * the spawn path, because a refusal proves the listener is gone. When
   * the budget runs out without an answer or a refusal, the last failure
   * is returned and the caller fails over without spawning; when the
   * budget is already spent before the first retry, the original failure
   * is returned verbatim. Retries back off (capped at 500ms) so a
   * fast-failing `unanswered` mode - an error response, a malformed
   * hello, a non-refusal errno - cannot hammer the socket at the fixed
   * cadence a timeout-paced retry would naturally get.
   */
  async #busyWait(
    first: ProbeFailure & { kind: "unanswered" },
    start: number,
  ): Promise<{ ok: true; hello: HelloResponse } | ProbeFailure> {
    let last: ProbeFailure = first;
    let retrySleepMs = 100;
    while (this.#now() - start < this.#probeBusyWaitMs) {
      // A concurrent caller may have armed a cooldown while this wait ran
      // (row 2 is an entry-only check): stop waiting and let the
      // exhaustion branch fail over - embedding against a daemon the
      // policy just condemned would defeat the cooldown.
      if (this.#now() < this.#cooldownUntil) return last;
      await new Promise((r) => setTimeout(r, retrySleepMs));
      retrySleepMs = Math.min(retrySleepMs * 2, 500);
      const next = await this.#probe();
      if (next.ok) return next;
      last = next;
      if (next.kind === "refused") break;
    }
    return last;
  }

  async #remoteEmbed(kind: "query" | "passage", text: string, timeoutMs: number): Promise<Float32Array> {
    const conn = await this.#dial();
    try {
      const hello = await this.#withTimeout(conn.hello(), "hello", timeoutMs);
      if (!hello.ok) throw new DaemonErrorResponse(hello.error);
      if (hello.model !== this.name) {
        // Mid-life model change on the daemon: same unusable-space logic as
        // resolve time.
        throw new EmbedHandshakeError(hello.model);
      }
      const res = await this.#withTimeout(conn.embed(kind, text), "embed", timeoutMs);
      if (!res.ok) throw new DaemonErrorResponse(res.error);
      if (!("vector" in res)) throw new Error("the embed response carried no vector");
      return Float32Array.from(res.vector);
    } finally {
      conn.close();
    }
  }

  /**
   * Opens a connection under the connect timeout. A timed-out dial is
   * destroyed when (or before) it finishes connecting, so a connect-stage
   * timeout never leaks the socket fd - the module doc's "a timeout
   * destroys the connection" holds for connect too, not just hello/embed.
   */
  async #dial(): Promise<DaemonConnection> {
    const dialing = Promise.resolve(this.#transport(this.#socketPath));
    // Whoever loses the race (a timeout firing, a transport failure after
    // one) closes the connection when - or if - the dial completes.
    const closeOnArrival = () => {
      void dialing.then(
        (c) => c.close(),
        () => {},
      );
    };
    try {
      return await this.#withTimeout(dialing, "connect", this.#requestTimeoutMs, closeOnArrival);
    } catch (err) {
      closeOnArrival();
      throw err;
    }
  }

  #withTimeout<T>(p: Promise<T>, op: string, timeoutMs: number, onTimeout?: () => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        onTimeout?.();
        reject(new EmbedTimeoutError(op));
      }, timeoutMs);
      p.then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }
}

/**
 * The one resolver constructor every embedding caller learns. Returns the
 * wrapper synchronously - no probe, no spawn; the policy runs PER EMBED
 * from stored state (the D4 decision table), so the wrapper holds no ONNX
 * model with the knob on. Instances are lightweight: the plugin regime
 * memoizes them per (db path, model) in src/runtime.ts's resolverMemo.
 * The daemon has single-owner semantics (the sqlite lock), so unlike the
 * sideband and the version file there is no collision to skip.
 */
export function resolveEmbeddingModel(dbPath: string, modelName: string, mode: "standalone" | "bundled"): EmbeddingModel {
  return new RemoteEmbeddingModel({ dbPath, modelName, mode });
}
