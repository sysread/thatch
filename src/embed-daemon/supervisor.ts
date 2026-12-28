/**
 * The embed daemon's spawn logic: ensureDaemonRunning. Called by the
 * client resolver when the initial probe found no listener; a manual
 * `thatch embed-daemon` run fills the same role by hand, without this
 * spawn step.
 *
 * ONE spawn attempt per SOCKET PATH at a time, guarded by a per-socket
 * memo - the `activeChecker` singleton idiom from src/version-check.ts,
 * widened to a Map keyed by socket path: one serve process can host
 * resolvers for several (db path, model) pairs (D2/D7), each with its own
 * daemon, and a shared memo would serve the first caller's outcome to all
 * of them. Deterministic lifecycle is the point: per-embed spawn attempts
 * would stampede under race conditions (N sessions mass-starting on one
 * DB path), and a session that failed once should not retry in a loop
 * while the machine is busy. The resolver resets a socket's memo when it
 * arms a cooldown (D4), so the post-cooldown re-probe can spawn again;
 * the cooldown window itself makes no supervisor calls (its embeds fail
 * fast), so no double-spawn can occur inside one window.
 *
 * SPAWN COMMAND (D1): a VALIDATED bun on PATH (or ~/.bun/bin/bun) runs the
 * shipped TypeScript source from the package root; otherwise the caller's
 * own runtime runs the package-rooted entry (bun -> bin/thatch.ts, node ->
 * dist/thatch.js). The package root derives from THIS MODULE's location -
 * never process.argv[1], which in the opencode plugin regime is opencode's
 * entry, not thatch's.
 *
 * All inputs are injected for tests (the connect probe, the spawn command
 * builder, the bun probe/validation, the package root, the wait timeout);
 * _resetForTesting clears the memos between cases, because bun shares one
 * process across all test files.
 */
import { existsSync } from "node:fs";
import { accessSync, closeSync, constants, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn as nodeSpawn } from "node:child_process";
import { which, spawnSync as houseSpawnSync } from "../runtime-ops";
import { DaemonProtocolError, decodeResponse, encodeMessage } from "./protocol";
import type { HelloResponse } from "./protocol";
import { dialSocket } from "./socket";
import type { Socket } from "node:net";

export type ProbeResult = { ok: true; hello: HelloResponse } | { ok: false; reason: string };

export interface SupervisorDeps {
  socketPath: string;
  /** Builds the spawn command. Default: the D1 derivation - a validated
   *  bun running the shipped TS source from the package root, else the
   *  caller's own runtime with a package-rooted entry. */
  spawnCommand?: () => string[];
  /** Performs the spawn. Default: detached, env inherited; the daemon's
   *  own stdout+stderr land in a log file beside the socket (the second
   *  argument), or are ignored when the log file cannot be opened. */
  spawn?: (cmd: string[], logPath: string | null) => void;
  /** The connect probe (a hello handshake). Default: a real socket client. */
  probe?: () => Promise<ProbeResult>;
  /** How long to wait for the socket after spawning. */
  waitTimeoutMs?: number;
  pollIntervalMs?: number;
  /** Probes for a bun binary: PATH first (which()), then the fixed-path
   *  fallback ~/.bun/bin/bun - GUI-launched processes may not inherit the
   *  shell rc's PATH additions, and a cross-process anchor must not follow
   *  shell-variable env. Returns the absolute path or null. */
  findBun?: () => string | null;
  /** Validates a probed bun: `bun --version` must exit 0. Existence alone
   *  is not capability (the broken-bun-on-PATH field case). */
  validateBun?: (bunPath: string) => boolean;
  /** The thatch package root, derived module-relative. Default: walk up
   *  from this module at most three directories to the first package.json
   *  (src/embed-daemon -> 2 hops; the bundled dist -> 1 hop; an npm
   *  node_modules install -> 2 hops). */
  packageRoot?: () => string | null;
}

export type SupervisorOutcome = "running" | "failed";

/** The fixed-path bun fallback: the official installer's location, checked
 *  with the same existence + exec-bit test `which()` applies. */
const HOME_BUN = () => join(homedir(), ".bun", "bin", "bun");

function defaultFindBun(): string | null {
  const onPath = which("bun");
  if (onPath) return onPath;
  const home = HOME_BUN();
  try {
    accessSync(home, constants.X_OK);
    return home;
  } catch {
    return null;
  }
}

function defaultValidateBun(bunPath: string): boolean {
  try {
    const res = houseSpawnSync([bunPath, "--version"], { stdout: "ignore", stderr: "ignore" });
    return res.exitCode === 0;
  } catch {
    return false;
  }
}

function defaultPackageRoot(): string | null {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let hops = 0; hops < 3; hops++) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * The D1 spawn command: a VALIDATED bun runs the shipped TypeScript source
 * from the package root (the source ships in every install shape and bun
 * executes it directly - the one spawn target that works everywhere bun
 * does); otherwise the caller's own runtime runs the package-rooted entry
 * (bun -> bin/thatch.ts, node -> dist/thatch.js). Never process.argv[1]:
 * in the opencode plugin regime that is opencode's entry, and an
 * argv[1]-based root walk would target a spawn file that does not exist.
 */
function deriveSpawnCommand(deps: SupervisorDeps): string[] {
  const root = (deps.packageRoot ?? defaultPackageRoot)();
  const bunPath = (deps.findBun ?? defaultFindBun)();
  if (bunPath && root && (deps.validateBun ?? defaultValidateBun)(bunPath)) {
    return [bunPath, join(root, "bin", "thatch.ts"), "embed-daemon"];
  }
  // The caller's own runtime: it runs this checkout right now, so it can
  // run the daemon. The entry follows the runtime (bun executes TS source;
  // node executes the packaged dist bundle).
  const entry = typeof Bun !== "undefined" ? join("bin", "thatch.ts") : join("dist", "thatch.js");
  if (root) return [process.execPath, join(root, entry), "embed-daemon"];
  // The module always lives inside the package; this is a should-never-
  // happen fallback for the CLI/MCP regimes only.
  return [process.execPath, process.argv[1] ?? "", "embed-daemon"];
}

function defaultSpawn(cmd: string[], logPath: string | null): void {
  // The daemon's own stdout+stderr (bind failures, model-load errors) land
  // in a log file beside the socket, truncated at every spawn: stdio
  // 'ignore' made a daemon that died at startup undiagnosable. The dir may
  // not exist yet on a first-ever spawn (the daemon creates it only before
  // binding), so the supervisor creates it too. An fs failure degrades to
  // 'ignore' instead of blocking the spawn - the log is diagnostics, never
  // a precondition.
  let out: number | "ignore" = "ignore";
  if (logPath) {
    try {
      mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
      out = openSync(logPath, "w");
    } catch {
      out = "ignore";
    }
  }
  const proc = nodeSpawn(cmd[0]!, cmd.slice(1), {
    detached: true,
    stdio: ["ignore", out, out],
  });
  if (typeof out === "number") closeSync(out);
  proc.unref();
}

/**
 * The real connect probe: one hello handshake against the socket. Read-only
 * by contract - unlike the sideband client, NO unlink on failure (the
 * daemon owns the endpoint; the next daemon unlinks a stale socket under
 * the lock).
 */
export function helloProbe(socketPath: string, timeoutMs = 500): () => Promise<ProbeResult> {
  return async () => {
    let socket: Socket;
    try {
      socket = await dialSocket(socketPath, timeoutMs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      return { ok: false, reason: `connect failed (${code ?? (err instanceof Error ? err.message : String(err))})` };
    }
    return await new Promise<ProbeResult>((resolve) => {
      let buf = "";
      const done = (result: ProbeResult) => {
        clearTimeout(timer);
        socket.destroy();
        resolve(result);
      };
      const timer = setTimeout(() => done({ ok: false, reason: "hello timed out" }), timeoutMs);
      socket.once("error", (err: NodeJS.ErrnoException) => {
        done({ ok: false, reason: `connect failed (${err.code ?? err.message})` });
      });
      socket.on("data", (chunk: Buffer) => {
        buf += chunk.toString();
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        try {
          const res = decodeResponse(buf.slice(0, nl));
          if (res.ok) done({ ok: true, hello: res });
          else done({ ok: false, reason: res.error });
        } catch (err) {
          done({ ok: false, reason: err instanceof DaemonProtocolError ? err.message : "malformed hello" });
        }
      });
      socket.write(encodeMessage({ method: "hello" }));
    });
  };
}

/** The embed-level probe (the doctor's alive-but-cannot-embed branch): one
 *  hello-preamble connection, then a real embed - the same wire contract a
 *  client uses. Returns null when the daemon served a vector, else the
 *  error text. SIDE EFFECT (owned by the finding's wording): a cold daemon
 *  loads its model on this embed - possibly a first-ever download. */
export function embedProbe(
  socketPath: string,
  text: string,
  timeoutMs = 5000,
): () => Promise<{ ok: boolean; reason?: string }> {
  return async () => {
    let socket: Socket;
    try {
      socket = await dialSocket(socketPath, timeoutMs);
    } catch (err) {
      return { ok: false, reason: `connect failed (${(err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err))})` };
    }
    return await new Promise<{ ok: boolean; reason?: string }>((resolve) => {
      let buf = "";
      let sawHello = false;
      const done = (result: { ok: boolean; reason?: string }) => {
        clearTimeout(timer);
        socket.destroy();
        resolve(result);
      };
      const timer = setTimeout(() => done({ ok: false, reason: "the embed probe timed out" }), timeoutMs);
      socket.once("error", (err: NodeJS.ErrnoException) => {
        done({ ok: false, reason: `connect failed (${err.code ?? err.message})` });
      });
      socket.on("data", (chunk: Buffer) => {
        buf += chunk.toString();
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        try {
          const res = decodeResponse(buf.slice(0, nl));
          if (!sawHello) {
            if (!res.ok) return done({ ok: false, reason: res.error });
            sawHello = true;
            socket.write(encodeMessage({ method: "embed", kind: "query", text }));
            return;
          }
          if (res.ok) return done({ ok: true });
          return done({ ok: false, reason: res.error });
        } catch (err) {
          return done({ ok: false, reason: err instanceof DaemonProtocolError ? err.message : "malformed response" });
        }
      });
      socket.write(encodeMessage({ method: "hello" }));
    });
  };
}

async function runOnce(deps: SupervisorDeps): Promise<SupervisorOutcome> {
  const probe = deps.probe ?? helloProbe(deps.socketPath);
  // A daemon another session spawned may already be up between the
  // resolver's probe and this one - probe first, spawn only on a miss.
  if ((await probe()).ok) return "running";

  const cmd = (deps.spawnCommand ?? (() => deriveSpawnCommand(deps)))();
  // The daemon's log lives beside the socket (the daemon's cache dir);
  // the default spawn truncates it on every attempt.
  (deps.spawn ?? defaultSpawn)(cmd, join(dirname(deps.socketPath), "embed-daemon.log"));

  const waitTimeoutMs = deps.waitTimeoutMs ?? 2000;
  const pollIntervalMs = deps.pollIntervalMs ?? 50;
  const deadline = Date.now() + waitTimeoutMs;
  for (;;) {
    if (Date.now() >= deadline) return "failed";
    await new Promise((r) => setTimeout(r, pollIntervalMs));
    // Bind-before-load: the daemon answers hello before its model loads, so
    // this wait runs at process-start speed, never model-load speed.
    if ((await probe()).ok) return "running";
  }
}

/** One spawn-attempt memo PER SOCKET PATH: one serve process hosts
 *  resolvers for several (db path, model) pairs, and a shared memo would
 *  serve the first caller's outcome to all of them. */
const active = new Map<string, Promise<SupervisorOutcome>>();

export function ensureDaemonRunning(deps: SupervisorDeps): Promise<SupervisorOutcome> {
  const memo = active.get(deps.socketPath);
  if (memo) return memo;
  const attempt = runOnce(deps).catch((err) => {
    // A rejected attempt clears the memo so a later caller can retry (the
    // same memo-clearing BgeEmbeddingModel.load does) - a memoized
    // rejection would poison every embed for the process lifetime.
    active.delete(deps.socketPath);
    throw err;
  });
  active.set(deps.socketPath, attempt);
  return attempt;
}

/** Clears one socket's spawn memo (D4: the resolver calls this when it
 *  arms a cooldown, so the post-cooldown re-probe can spawn again). An
 *  in-flight attempt is not cancelled - its outcome still settles; the
 *  NEXT caller starts a fresh attempt. A spawn racing the reset is bounded
 *  by the daemon's own sqlite lock (the loser exits quietly). */
export function resetSpawnMemo(socketPath: string): void {
  active.delete(socketPath);
}

export function _resetForTesting(): void {
  active.clear();
}
