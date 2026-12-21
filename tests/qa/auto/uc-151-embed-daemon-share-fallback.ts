import { Socket } from "node:net";
import { existsSync, rmSync } from "node:fs";
import { registerUseCase, type UseCase, type QaContext } from "../runner";
import { bootStdioJsonRpcClient, type StdioJsonRpcClient } from "../../helpers/stdio-client";
import { embedCacheDir, embedSocketPath } from "../../../src/embed-daemon/client";
import { mockEmbeddingVector, QUERY_PREFIX } from "../../../src/embeddings";
import type { HelloResponse } from "../../../src/embed-daemon/protocol";

/**
 * UC-151: the shared embed daemon - one daemon per (DB path, model), every
 * embedding caller a client, clean degrade on death with cooldown expiry
 * recovery (docs/plans/embedding-daemon-rethink.md, D4).
 *
 * Automatable and hermetic: THATCH_MODEL=mock gives every tier
 * deterministic vectors offline. The harness forces THATCH_EMBED_DAEMON=off
 * in the fixture env; this use case opts in on its own env copy passed to
 * subprocesses - the shared fixture env and the test process never change.
 * THATCH_EMBED_DAEMON_COOLDOWN_MS shrinks the recovery window to 3s (no
 * real 60s wait).
 */

const useCase: UseCase = {
  name: "UC-151-embed-daemon-share-fallback",
  preconditions: [
    "- No live host needed: the servers are stdio JSON-RPC processes on an isolated THATCH_DB_PATH",
    "- The fixture env forces THATCH_EMBED_DAEMON=off; this UC opts in on its own env copy",
    "- THATCH_EMBED_DAEMON_COOLDOWN_MS=3000 in this UC's env copy shrinks the cooldown",
  ].join("\n"),
  steps: [
    "1. Spawn server A (`thatch mcp`, mock model); its startup seed embeds,",
    "   which spawns the daemon. Probe the socket with a hello handshake:",
    "   serving, with a pid.",
    "2. Spawn server B on the SAME db; remember a memory. Probe hello again:",
    "   the SAME pid (one daemon per DB+model). Recall from server A finds",
    "   what server B stored (both ride the same daemon vectors).",
    "3. SIGTERM the daemon. Server A (the boot-spawner, holding a memoized",
    "   spawn outcome) FAILS cleanly: the not-saved sentence, no crash.",
    "   Server B (a pure prober, fresh memo) recovers IN-REQUEST: its",
    "   remember spawns a new daemon and succeeds.",
    "4. Server A's cooldown expires: its next remember re-probes (row 5)",
    "   and rides the respawned daemon.",
  ].join("\n"),
  expected: [
    "- One daemon per DB+model: hello pids agree across servers A and B.",
    "- Cross-session vector agreement: memory_recall on server A surfaces",
    "  the memory server B stored (deterministic mock vectors, same daemon).",
    "- Daemon death degrades cleanly: the boot-spawner's remember fails",
    "  with the one-line not-saved sentence during the cooldown window.",
    "- A fresh-memo client recovers in-request: its remember spawns a new",
    "  daemon and lands.",
    "- Cooldown expiry heals the boot-spawner without a process restart.",
  ].join("\n"),

  async run(ctx: QaContext) {
    const bin = `${ctx.repoRoot}/bin/thatch`;
    // Opt IN to the daemon on this UC's env copy; the harness default is off.
    // The cooldown override keeps the recovery window at 3s.
    const env = { ...ctx.env, THATCH_EMBED_DAEMON: "on", THATCH_MODEL: "mock", THATCH_EMBED_DAEMON_COOLDOWN_MS: "3000" };
    const dbPath = ctx.env.THATCH_DB_PATH;
    const failures: string[] = [];
    // Every spawned server is reaped in the finally (a mid-test throw - a
    // waitForDaemon timeout included - must not orphan one), along with
    // every daemon pid seen and the daemon's cache dir.
    const servers: StdioJsonRpcClient[] = [];
    const pids = new Set<number>();
    const killDaemon = (pid: number) => {
      try { process.kill(pid, "SIGTERM"); } catch { /* already dead */ }
      pids.delete(pid);
    };
    // The daemon's cache dir resolves identically in every process (the
    // TMPDIR-independent embedCacheBase), so one path - and its cleanup
    // sits outside the runner's stale-root GC families.
    const cacheDirs = [embedCacheDir(dbPath, "mock")];

    /** Hello handshake against the daemon socket. The found socket path
     *  is remembered for the embed-level probe. */
    let socketPath: string | null = null;
    const helloAny = async (timeoutMs = 300): Promise<HelloResponse | null> => {
      const sockPath = embedSocketPath(dbPath, "mock");
      if (!existsSync(sockPath)) return null;
      const res = await new Promise<HelloResponse | null>((resolve) => {
        const socket = new Socket();
        let buf = "";
        const timer = setTimeout(() => { socket.destroy(); resolve(null); }, timeoutMs);
        socket.once("error", () => { clearTimeout(timer); resolve(null); });
        socket.on("data", (chunk: Buffer) => {
          buf += chunk.toString();
          const nl = buf.indexOf("\n");
          if (nl < 0) return;
          clearTimeout(timer);
          try {
            const parsed = JSON.parse(buf.slice(0, nl));
            resolve(parsed.ok ? parsed : null);
          } catch {
            resolve(null);
          } finally {
            socket.destroy();
          }
        });
        socket.once("connect", () => socket.write(Buffer.from(JSON.stringify({ method: "hello" }) + "\n")));
        socket.connect(sockPath);
      });
      if (res) socketPath = sockPath;
      return res;
    };

    /** One embed over a fresh daemon connection: hello, ack, embed. Every
     *  failure carries its reason - a timeout, a connect miss, a malformed
     *  line, and a daemon-answered error are different symptoms, and the
     *  failure message must say which happened. */
    type DaemonEmbedResult = { ok: true; vector: number[] } | { ok: false; reason: string };
    const daemonEmbed = (path: string | null, kind: "query" | "passage", text: string): Promise<DaemonEmbedResult> => {
      if (!path) return Promise.resolve({ ok: false, reason: "no daemon socket was found" });
      return new Promise((resolve) => {
        const socket = new Socket();
        let buf = "";
        let sawHello = false;
        const timer = setTimeout(() => { socket.destroy(); resolve({ ok: false, reason: "timed out" }); }, 2000);
        socket.once("error", (err) => { clearTimeout(timer); resolve({ ok: false, reason: `connect failed: ${err.message}` }); });
        socket.on("data", (chunk: Buffer) => {
          buf += chunk.toString();
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            if (!sawHello) {
              sawHello = true;
              socket.write(Buffer.from(JSON.stringify({ method: "embed", kind, text }) + "\n"));
              continue;
            }
            clearTimeout(timer);
            try {
              const parsed = JSON.parse(line);
              resolve(parsed.ok ? { ok: true, vector: parsed.vector } : { ok: false, reason: `the daemon answered with an error: ${parsed.error}` });
            } catch {
              resolve({ ok: false, reason: "malformed embed response" });
            } finally {
              socket.destroy();
            }
            return;
          }
        });
        socket.once("connect", () => socket.write(Buffer.from(JSON.stringify({ method: "hello" }) + "\n")));
        socket.connect(path);
      });
    };

    const waitForDaemon = async (timeoutMs = 20000): Promise<HelloResponse> => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const res = await helloAny(300);
        if (res) return res;
        if (Date.now() > deadline) throw new Error("the embed daemon never answered hello");
        await new Promise((r) => setTimeout(r, 100));
      }
    };

    try {
      // Step 1: server A's startup seed spawns the daemon.
      const serverA = bootStdioJsonRpcClient([bin, "mcp"], env, { report: (m) => failures.push(m) });
      servers.push(serverA);
      await serverA.request("initialize", {});
      const helloA = await waitForDaemon();
      if (helloA.model !== "mock") failures.push(`the daemon serves "${helloA.model}", expected "mock"`);
      pids.add(helloA.pid);

      // Step 2: server B shares the SAME daemon; its remember rides the
      // daemon's vectors.
      const serverB = bootStdioJsonRpcClient([bin, "mcp"], env, { report: (m) => failures.push(m) });
      servers.push(serverB);
      await serverB.request("initialize", {});
      const remember = await serverB.request("tools/call", {
        name: "memory_remember",
        arguments: { content: QUERY_PREFIX + "the daemon shares its vectors", label: "shared-daemon-memory" },
      });
      const rememberText = remember.result?.content?.[0]?.text ?? "";
      if (remember.result?.isError || !rememberText.includes("[saved]")) {
        failures.push(`memory_remember failed through the daemon: ${rememberText.slice(0, 160)}`);
      }
      const helloB = await waitForDaemon();
      if (helloB.pid !== helloA.pid) {
        failures.push(`two daemons for one DB path (pids ${helloA.pid} and ${helloB.pid})`);
      }
      // Exact-vector agreement across processes: an embed over the daemon
      // socket must equal the mock's deterministic derivation for the same
      // text (query prefix included) - the hermetic vector contract itself.
      const daemonVector = await daemonEmbed(socketPath, "query", "the daemon shares its vectors");
      const expected = mockEmbeddingVector(QUERY_PREFIX + "the daemon shares its vectors");
      if (!daemonVector.ok || [...daemonVector.vector].join() !== [...expected].join()) {
        failures.push(`the daemon's embed probe failed (${daemonVector.ok ? "vector mismatch" : daemonVector.reason})`);
      }
      // Recall keeps working end to end: server A's recall surfaces what
      // server B stored through the same daemon.
      const recall = await serverA.request("tools/call", {
        name: "memory_recall",
        arguments: { query: "the daemon shares its vectors" },
      });
      const recallText = recall.result?.content?.[0]?.text ?? "";
      if (recall.result?.isError || !recallText.includes("shared-daemon-memory")) {
        failures.push(`server A's recall missed server B's daemon-stored memory: ${recallText.slice(0, 160)}`);
      }

      // Step 3: daemon death. Server A (the boot-spawner, memoized spawn
      // outcome) FAILS CLEANLY: the not-saved sentence, no crash. Server B
      // (a pure prober, fresh memo) recovers IN-REQUEST: its remember
      // spawns a new daemon and lands.
      killDaemon(helloA.pid);
      const deadDeadline = Date.now() + 10000;
      for (;;) {
        const res = await helloAny(200);
        if (!res) break;
        if (Date.now() > deadDeadline) { failures.push("the daemon socket never stopped answering"); break; }
        await new Promise((r) => setTimeout(r, 100));
      }
      const degradeRemember = await serverA.request("tools/call", {
        name: "memory_remember",
        arguments: { content: QUERY_PREFIX + "the degrade keeps the session clean", label: "degrade-memory" },
      });
      const degradeText = degradeRemember.result?.content?.[0]?.text ?? "";
      if (!degradeRemember.result?.isError || !degradeText.includes("not saved")) {
        failures.push(`the boot-spawner's remember did not degrade cleanly: ${degradeText.slice(0, 160)}`);
      }
      const recoveryRemember = await serverB.request("tools/call", {
        name: "memory_remember",
        arguments: { content: QUERY_PREFIX + "the in-request recovery spawns", label: "recovery-memory" },
      });
      const recoveryText = recoveryRemember.result?.content?.[0]?.text ?? "";
      if (recoveryRemember.result?.isError || !recoveryText.includes("[saved]")) {
        failures.push(`the fresh-memo client did not recover in-request: ${recoveryText.slice(0, 160)}`);
      }
      const helloB2 = await waitForDaemon(20000);
      if (helloB2.pid === helloA.pid) failures.push("the recovered daemon has the dead daemon's pid");
      pids.add(helloB2.pid);

      // Step 4: server A's cooldown expires - its next remember re-probes
      // (row 5) and rides the respawned daemon. No process restart.
      await new Promise((r) => setTimeout(r, 3500));
      const healedRemember = await serverA.request("tools/call", {
        name: "memory_remember",
        arguments: { content: QUERY_PREFIX + "the cooldown expiry heals", label: "healed-memory" },
      });
      const healedText = healedRemember.result?.content?.[0]?.text ?? "";
      if (healedRemember.result?.isError || !healedText.includes("[saved]")) {
        failures.push(`the boot-spawner did not heal after the cooldown: ${healedText.slice(0, 160)}`);
      }
      pids.delete(helloA.pid);
      pids.add(helloB2.pid);
    } finally {
      for (const s of servers.splice(0)) await s.close().catch(() => {});
      // No orphaned daemon leaves this use case.
      for (const pid of pids) killDaemon(pid);
      // The daemon's cache dir sits outside the runner's stale-root GC
      // families; this is its cleanup.
      for (const dir of cacheDirs) {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
      }
    }

    if (failures.length > 0) {
      for (const f of failures) console.log(`  FAIL: ${f}`);
      return "FAIL";
    }
    return "PASS";
  },
};

registerUseCase(useCase);
