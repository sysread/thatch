/**
 * One stdio JSON-RPC client for the spawned-MCP-server tests: boots
 * `bin/thatch mcp` as a subprocess and answers requests with a per-request
 * deadline. THE one copy - four files grew their own (two without the
 * deadline or cleanup a wedged spawned server needs) before this
 * extraction; new tests import this one.
 *
 * Failures surface through `report` when given (QA use cases accumulate
 * failures and keep going) or by throwing when not (unit tests).
 */
import { dirname } from "node:path";
import { dropUndefinedEnv } from "./env";

export interface StdioJsonRpcClient {
  proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  request: (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<Record<string, any>>;
  /** The server's stderr, collected from spawn until the pipe closes (the
   *  process is dead after `close()`), so tests can assert on startup
   *  diagnostics - the `[thatch]` notice channel - without touching the
   *  stdout JSON-RPC stream. */
  stderrText: () => Promise<string>;
  close: () => Promise<void>;
}

/** Prepends the RUNNER's own runtime directory to the child's PATH. The
 * spawned bin/thatch shim resolves `bun` by PATH name, so an ambient
 * shell personalization (a stale ~/.bun/bin first) would boot the server
 * under a bun without node:sqlite. The runner knows its own runtime -
 * the same capability hermeticity the product launcher owes (the
 * poisoned-PATH regression case in tests/mcp-boot.test.ts). */
function hermeticEnv(env: Record<string, string>): Record<string, string> {
  // dropUndefinedEnv first: an env object carrying a JS undefined value
  // (a spread of a partially-populated record) would reach Bun.spawn and
  // be stringified to the literal "undefined" - Node drops, Bun keeps.
  return dropUndefinedEnv({ ...env, PATH: `${dirname(process.execPath)}:${env.PATH ?? process.env.PATH ?? ""}` });
}

export function bootStdioJsonRpcClient(
  argv: string[],
  env: Record<string, string>,
  opts: { report?: (message: string) => void; requestTimeoutMs?: number } = {},
): StdioJsonRpcClient {
  const fail = (message: string): Record<string, any> => {
    if (opts.report) {
      opts.report(message);
      return {};
    }
    throw new Error(message);
  };
  const proc = Bun.spawn(argv, { env: hermeticEnv(env), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const reader = proc.stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let idSeq = 1;

  // Drain stderr from spawn so the pipe never fills and blocks the server;
  // stderrText() serves the collected text once the process is dead (the
  // pipe closes on exit, including the kill path - the same promise shape
  // tests/qa/runner.ts drives across SIGTERM/SIGKILL).
  const stderrTextPromise = new Response(proc.stderr).text();

  const request = async (method: string, params: Record<string, unknown> = {}, timeoutMs = opts.requestTimeoutMs ?? 20_000): Promise<Record<string, any>> => {
    const id = idSeq++;
    try {
      proc.stdin.write(new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"));
      proc.stdin.flush();
    } catch {
      // The server died before this request; the read loop below surfaces it
      // through the same fail() contract instead of an escaped EPIPE-style throw.
      return fail(`server closed before answering ${method} (id ${id})`);
    }
    const deadline = Date.now() + timeoutMs;
    const poll = async (): Promise<Record<string, any>> => {
      if (Date.now() > deadline) {
        reader.cancel().catch(() => {});
        return fail(`timeout waiting for ${method} (id ${id})`);
      }
      const { value, done } = await reader.read();
      if (done) return fail(`server closed before answering ${method} (id ${id})`);
      buf += dec.decode(value);
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === id) return msg;
        } catch {
          // not JSON - skip
        }
      }
      return poll();
    };
    return poll();
  };

  return {
    proc,
    request,
    stderrText: async () => {
      return await stderrTextPromise;
    },
    close: async () => {
      reader.cancel().catch(() => {});
      // Close stdin so a server that exits on stdin close can; then kill
      // whatever remains and wait for the exit code.
      try {
        proc.stdin.end();
      } catch {
        // already closed
      }
      proc.kill();
      await proc.exited;
    },
  };
}
