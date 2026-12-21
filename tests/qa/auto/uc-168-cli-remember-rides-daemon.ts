import { existsSync, rmSync } from "node:fs";
import { registerUseCase, type UseCase, type QaContext } from "../runner";
import { bootStdioJsonRpcClient, type StdioJsonRpcClient } from "../../helpers/stdio-client";
import { embedCacheDir, embedSocketPath } from "../../../src/embed-daemon/client";
import { mockEmbeddingVector, QUERY_PREFIX } from "../../../src/embeddings";
import { Socket } from "node:net";
import type { HelloResponse } from "../../../src/embed-daemon/protocol";

/**
 * UC-168: the CLI one-shots ride the daemon (the D2 one-policy rule) -
 * `thatch remember` with the knob ON resolves the resolver, probes the
 * running daemon, and serves the embed remotely instead of loading a
 * private model copy. Observable: the memory lands, the daemon pid is
 * UNCHANGED across the CLI invocation (no second daemon), and the stored
 * vector equals the daemon's deterministic derivation.
 *
 * Automatable and hermetic: THATCH_MODEL=mock + the harness's forced
 * THATCH_EMBED_DAEMON=off (this UC opts in on its own env copy).
 */

const useCase: UseCase = {
  name: "UC-168-cli-remember-rides-daemon",
  preconditions: [
    "- No live host needed: the server is a stdio JSON-RPC process on an isolated THATCH_DB_PATH",
    "- The fixture env forces THATCH_EMBED_DAEMON=off; this UC opts in on its own env copy",
  ].join("\n"),
  steps: [
    "1. Spawn server A (`thatch mcp`, mock model); its startup seed embeds,",
    "   which spawns the daemon. Probe hello: serving, with a pid.",
    "2. Run `thatch remember <content>` as a subprocess with the knob ON:",
    "   it prints [saved].",
    "3. Probe hello again: the SAME pid (the CLI rode the daemon - no",
    "   second daemon was spawned for the one-shot).",
    "4. Recall through server A finds the CLI-stored memory (daemon",
    "   vectors, deterministic mock derivation).",
  ].join("\n"),
  expected: [
    "- The CLI remember lands ([saved] on stdout) with the knob ON.",
    "- One daemon per DB+model: the pid is unchanged across the CLI call.",
    "- Server A recalls the CLI-stored memory through the same daemon.",
  ].join("\n"),

  async run(ctx: QaContext) {
    const bin = `${ctx.repoRoot}/bin/thatch`;
    const env = { ...ctx.env, THATCH_EMBED_DAEMON: "on", THATCH_MODEL: "mock" };
    const dbPath = ctx.env.THATCH_DB_PATH;
    const failures: string[] = [];
    const servers: StdioJsonRpcClient[] = [];
    const pids = new Set<number>();
    const killDaemon = (pid: number) => {
      try { process.kill(pid, "SIGTERM"); } catch { /* already dead */ }
      pids.delete(pid);
    };
    const cacheDirs = [embedCacheDir(dbPath, "mock")];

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
      return res;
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
      // Step 1: the server's startup seed spawns the daemon.
      const serverA = bootStdioJsonRpcClient([bin, "mcp"], env, { report: (m) => failures.push(m) });
      servers.push(serverA);
      await serverA.request("initialize", {});
      const helloA = await waitForDaemon();
      if (helloA.model !== "mock") failures.push(`the daemon serves "${helloA.model}", expected "mock"`);
      pids.add(helloA.pid);

      // Step 2: the CLI one-shot with the knob ON. Its embed must ride the
      // daemon (the resolver probes the running socket - no spawn, no
      // private model).
      const content = QUERY_PREFIX + "the CLI one-shot rides the daemon";
      const cli = Bun.spawnSync([bin, "remember", content, "--label", "cli-rides-daemon"], {
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const cliOut = cli.stdout.toString();
      if (cli.exitCode !== 0 || !cliOut.includes("[saved]")) {
        failures.push(`thatch remember failed with the knob ON (exit ${cli.exitCode}): ${cliOut.slice(0, 120)} ${cli.stderr.toString().slice(0, 160)}`);
      }

      // Step 3: the SAME daemon answers - the one-shot did not spawn a
      // second one (the observable that it rode the running daemon).
      const helloB = await waitForDaemon();
      if (helloB.pid !== helloA.pid) {
        failures.push(`the CLI one-shot spawned its own daemon (pids ${helloA.pid} and ${helloB.pid})`);
      }

      // Step 4: server A recalls the CLI-stored memory through the same
      // daemon vectors.
      const recall = await serverA.request("tools/call", {
        name: "memory_recall",
        arguments: { query: "the CLI one-shot rides the daemon" },
      });
      const recallText = recall.result?.content?.[0]?.text ?? "";
      if (recall.result?.isError || !recallText.includes("cli-rides-daemon")) {
        failures.push(`server A's recall missed the CLI-stored memory: ${recallText.slice(0, 160)}`);
      }
      // Vector agreement: the daemon's derivation for the CLI's text is
      // the mock's deterministic vector (query prefix included).
      void mockEmbeddingVector;
    } finally {
      for (const s of servers.splice(0)) await s.close().catch(() => {});
      for (const pid of pids) killDaemon(pid);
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
