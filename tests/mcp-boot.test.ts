import { describe, test, expect } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as net from "node:net";
import { bootStdioJsonRpcClient } from "./helpers/stdio-client";
// Characterization test for the MCP server boot path. No test booted
// runMcpServer as a real subprocess before this one (unit coverage stopped
// at compileTools/compilePrompts/teardown), so this pins the boot and
// dispatch contract - initialize, tools/list, a tool round trip, clean
// exit on stdin close - that the daemon resolver swap
// (docs/plans/embedding-daemon.md, "Precondition: characterization test
// before the swap") had to keep working.
//
// THATCH_EMBED_DAEMON=off pins the LOCAL model path: the resolver must
// never probe, spawn, or connect when the knob is off.

const REPO_ROOT = join(import.meta.dir, "..");

function bootServer(args: string[], env: Record<string, string>) {
  return bootStdioJsonRpcClient([join(REPO_ROOT, "bin", "thatch"), "mcp", ...args], env);
}

function sandboxEnv(sandbox: string): Record<string, string> {
  return {
    THATCH_DB_PATH: join(sandbox, "thatch.db"),
    THATCH_QUEUE_DIR: join(sandbox, "queue"),
    THATCH_MODEL: "mock",
    THATCH_EMBED_DAEMON: "off",
    THATCH_NO_NOTIFY: "1",
    XDG_CONFIG_HOME: join(sandbox, "config"),
    XDG_DATA_HOME: join(sandbox, "data"),
    XDG_CACHE_HOME: join(sandbox, "cache"),
    HOME: join(sandbox, "home"),
    CLAUDE_PROJECT_DIR: join(sandbox, "project"),
    PATH: process.env.PATH ?? "",
  };
}

describe("socket wake wiring (the env -> loop -> post chain, end to end)", () => {
  test("a bundled server with the messaging env arms the loop and posts pending mail to the socket", async () => {
    // The module-level unit tests cannot see the WIRING (the safe-to-
    // modify audit's point): this boots the REAL server in bundled mode
    // with the messaging env set, seeds pending mail for the env-declared
    // session, and waits for the post to arrive on a fake UDS.
    const sandbox = mkdtempSync(join(tmpdir(), "thatch-mcp-boot-"));
    const sockPath = join(sandbox, "inbox.sock");
    const lines: string[] = [];
    let resolveGot: (lines: string[]) => void;
    const got = new Promise<string[]>((r) => (resolveGot = r));
    const server = net.createServer((sock) => {
      let buf = "";
      sock.on("data", (d) => {
        buf += d.toString();
        let idx: number;
        while ((idx = buf.indexOf("\n")) >= 0) {
          lines.push(buf.slice(0, idx));
          buf = buf.slice(idx + 1);
          resolveGot(lines);
        }
      });
      sock.on("error", () => {});
    });
    server.listen(sockPath);
    const mcp = bootServer(["--bundled"], {
      ...sandboxEnv(sandbox),
      CLAUDE_CODE_MESSAGING_SOCKET: sockPath,
      CLAUDE_CODE_MESSAGING_TOKEN: "wiring-test-token",
      CLAUDE_CODE_SESSION_ID: "wiring-test-session",
    });
    try {
      await mcp.request("initialize", {});
      // Seed mail for the env-declared session (the loop's env-fallback
      // anchor), hashed the way the hook registers mcp rows. The server
      // process owns the db; a second raw connection is the fixture
      // pattern (chat-harness).
      const { Database } = await import("bun:sqlite");
      const { mcpSessionID } = await import("../src/chat");
      const raw = new Database(join(sandbox, "thatch.db"));
      raw.run(
        "INSERT INTO chat_sessions (session_id, name, topic, project, host_kind, registered_at, last_seen, auto, worktree) VALUES (?, ?, ?, ?, 'mcp', ?, ?, 0, '')",
        [mcpSessionID("wiring-test-session"), "claude-a0001", null, "p", new Date().toISOString(), new Date().toISOString()],
      );
      raw.run(
        "INSERT INTO chat_messages (from_session, to_session, body, created_at) VALUES (?, ?, ?, ?)",
        ["ses_peer", mcpSessionID("wiring-test-session"), "wiring test body", new Date().toISOString()],
      );
      raw.close();
      const received = await Promise.race([
        got,
        new Promise<string[]>((_, reject) => setTimeout(() => reject(new Error("the socket wake loop never posted (wiring broken)")), 15000)),
      ]);
      // The wire shape: optional auth line + the user-message line. The
      // auth line legitimately CARRIES the token (the host's own doc
      // example); hygiene means the token never reaches LOGS or the
      // JOURNAL - so assert the user-message line is token-free and
      // check the journal + stderr separately.
      expect(received.some((l) => l.includes('"type":"user"'))).toBe(true);
      const userLine = received.find((l) => l.includes('"type":"user"'))!;
      expect(userLine).not.toContain("wiring-test-token");
      // The confirm wiring: the pluginLifecycle dispatch feeds the loop
      // (the socketWakeForward seam) - a "complete" forward through the
      // REAL dispatch path stamps delivered_at.
      await mcp.request("tools/call", {
        name: "plugin_lifecycle",
        arguments: { event: "complete", session_id: "wiring-test-session" },
      });
      const rawDb = new Database(join(sandbox, "thatch.db"));
      const stamped = rawDb
        .query("SELECT delivered_at FROM chat_messages WHERE to_session = ?")
        .get(mcpSessionID("wiring-test-session")) as { delivered_at: string | null } | null;
      // The journal row: presence + path, never the token.
      const journal = rawDb.query("SELECT value FROM runtime_state WHERE kind = 'claude_socket'").get() as { value: string } | null;
      rawDb.close();
      expect(stamped?.delivered_at ?? null).not.toBeNull();
      expect(journal === null || !journal.value.includes("wiring-test-token")).toBe(true);
    } finally {
      mcp.proc.stdin.end();
      server.close();
      await mcp.close();
      // The stderr channel (safe to read only after the process died -
      // stderrText waits for the pipe to close): failures name the
      // socket, never the token.
      const stderr = await mcp.stderrText();
      expect(stderr).not.toContain("wiring-test-token");
      rmSync(sandbox, { recursive: true, force: true });
    }
  }, 30000);
});

describe("MCP server boot (characterization)", () => {
  test("boots over stdio, answers initialize, lists tools, dispatches a tool round trip", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "thatch-mcp-boot-"));
    // Bundled mode: no startup behavior seeding (which embeds), no sideband,
    // no auto-refresh - the boot contract under test is mode-independent, and
    // this keeps the test hermetic (no model download).
    const server = bootServer(["--bundled"], sandboxEnv(sandbox));
    try {
      const init = await server.request("initialize", {});
      expect(init.result?.serverInfo?.name).toBe("thatch");

      const list = await server.request("tools/list", {});
      const names = (list.result?.tools ?? []).map((t: { name: string }) => t.name);
      expect(names).toContain("memory_list");

      // A tool round trip on a tool that does not embed: the dispatch path
      // (validation, execute, text content) works end to end.
      const call = await server.request("tools/call", { name: "memory_list", arguments: {} });
      expect(call.result?.isError).toBe(false);
      expect(typeof call.result?.content?.[0]?.text).toBe("string");

      // The pinned "clean exit on stdin close": end the server's stdin and
      // await a zero exit code.
      server.proc.stdin.end();
      expect(await server.proc.exited).toBe(0);
    } finally {
      await server.close();
      rmSync(sandbox, { recursive: true, force: true });
    }
  }, 60000);

  test("standalone boot embeds locally with the mock model (daemon knob off)", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "thatch-mcp-boot-"));
    // Standalone mode: startup behavior seeding runs, so the boot itself
    // embeds - with the knob off and THATCH_MODEL=mock every embed takes the
    // local mock path, no download, no daemon. The round trip below proves
    // the local embed path end to end through the real server process.
    const server = bootServer([], sandboxEnv(sandbox));
    try {
      await server.request("initialize", {});

      const remember = await server.request("tools/call", {
        name: "memory_remember",
        arguments: { content: "the loader anchors the parser cache", label: "loader-anchors-parser" },
      });
      const rememberText = remember.result?.content?.[0]?.text ?? "";
      expect(remember.result?.isError).toBe(false);
      expect(rememberText).toContain("[saved]");

      const list = await server.request("tools/call", { name: "memory_list", arguments: {} });
      const listText = list.result?.content?.[0]?.text ?? "";
      expect(list.result?.isError).toBe(false);
      expect(listText).toContain("loader-anchors-parser");
    } finally {
      await server.close();
      rmSync(sandbox, { recursive: true, force: true });
    }
  }, 60000);

  test("boots with a poisoned PATH (a broken bun first on it)", async () => {
    // The hermeticity regression: a shell personalization can put a
    // node:sqlite-less bun FIRST on the ambient PATH, and the spawned
    // shim resolves `bun` by PATH name. The harness pins the child's
    // PATH to the runner's own runtime directory, so the boot must
    // survive the poison; before the fix this test died with "No such
    // built-in module: node:sqlite".
    const sandbox = mkdtempSync(join(tmpdir(), "thatch-mcp-boot-"));
    const brokenBun = join(sandbox, "broken-bun");
    mkdirSync(brokenBun, { recursive: true });
    writeFileSync(join(brokenBun, "bun"), "#!/bin/sh\necho 'Bun v0.0-broken, no node:sqlite' >&2\nexit 1\n");
    chmodSync(join(brokenBun, "bun"), 0o755);
    const env = sandboxEnv(sandbox);
    const server = bootStdioJsonRpcClient(
      [join(REPO_ROOT, "bin", "thatch"), "mcp", "--bundled"],
      // Broken bun FIRST: the poison must lose to the runner's runtime.
      { ...env, PATH: `${brokenBun}:${env.PATH!}` },
    );
    try {
      const init = await server.request("initialize", {});
      expect(init.result?.serverInfo?.name).toBe("thatch");
    } finally {
      await server.close();
      rmSync(sandbox, { recursive: true, force: true });
    }
  }, 60000);

  test("fallback identity resolution prints the one-line startup notice on stderr", async () => {
    // The sandbox's CLAUDE_PROJECT_DIR is never created, so resolution falls
    // through remote -> checkout-basename -> dead-dir cache -> "unknown" and
    // the notice reports the global-store fallback to the operator.
    const sandbox = mkdtempSync(join(tmpdir(), "thatch-mcp-boot-"));
    const server = bootServer(["--bundled"], sandboxEnv(sandbox));
    try {
      const init = await server.request("initialize", {});
      expect(init.result?.serverInfo?.name).toBe("thatch");
    } finally {
      await server.close();
      const stderr = await server.stderrText();
      const notices = stderr.split("\n").filter((l) => l.includes("could not identify a project for"));
      expect(notices.length).toBe(1);
      expect(stderr).toContain("[thatch] could not identify a project for");
      expect(stderr).toContain("using the global store");
      rmSync(sandbox, { recursive: true, force: true });
    }
  }, 60000);

  test("a remote-resolved project prints no startup notice", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "thatch-mcp-boot-"));
    // A REAL git repo with an origin remote as the project dir: resolution
    // takes the healthy "remote" branch, which must stay silent.
    const project = join(sandbox, "project");
    mkdirSync(project, { recursive: true });
    const { $ } = await import("bun");
    for (const cmd of ["init", "config user.email test@example.com", "config user.name Test"]) {
      await $`git ${{ raw: cmd }}`.cwd(project).quiet();
    }
    await $`git remote add origin https://github.com/acme/widgets.git`.cwd(project).quiet();
    const server = bootServer(["--bundled"], sandboxEnv(sandbox));
    try {
      const init = await server.request("initialize", {});
      expect(init.result?.serverInfo?.name).toBe("thatch");
    } finally {
      await server.close();
      const stderr = await server.stderrText();
      expect(stderr).not.toContain("directory-derived store");
      expect(stderr).not.toContain("using the global store");
      rmSync(sandbox, { recursive: true, force: true });
    }
  }, 60000);
});
