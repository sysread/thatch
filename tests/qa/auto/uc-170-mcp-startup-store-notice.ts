import { mkdirSync } from "node:fs";
import { join, basename } from "node:path";
import { registerUseCase, type UseCase, type QaContext } from "../runner";
import { bootStdioJsonRpcClient } from "../../helpers/stdio-client";

/**
 * UC-170: MCP startup store-resolution notice.
 *
 * Automatable: yes - the notice is one stderr line at server boot, driven
 * entirely by fixture state (a git repo with and without an origin remote).
 * Two legs over the real server process: a remote-less project must print
 * the `[thatch]` notice naming the directory-derived store (the fallback is
 * silent everywhere else in the product), and a remote-resolved project must
 * print nothing (the healthy path stays quiet). Boots the source entry with
 * bun, the uc-145 precedent, rather than the shim; the notice text is
 * identical either way. The boot contract itself is pinned by
 * tests/mcp-boot.test.ts; this use case proves the notice at the QA level.
 */

const useCase: UseCase = {
  name: "UC-170-mcp-startup-store-notice",
  preconditions: [
    "- Bun on PATH (the test boots the repo binary as a subprocess)",
    "- git on PATH (the fixture projects are real repos)",
    "- A fixture environment (THATCH_DB_PATH, HOME, XDG_* all fixture-scoped)",
  ].join("\n"),
  steps: [
    "1. Create a git repo WITH no origin remote under the fixture; boot `thatch mcp --bundled` with CLAUDE_PROJECT_DIR pointed at it.",
    "2. Expect the stderr startup notice naming the directory-derived store (the basename), prefixed `[thatch]`, and a healthy initialize handshake.",
    "3. Create a git repo WITH an origin remote; boot the server the same way.",
    "4. Expect NO notice on stderr (the remote path is silent) and the same healthy handshake.",
  ].join("\n"),
  expected: [
    "- Remote-less project: stderr carries a `[thatch] could not read an owner/repo name from the origin remote; using the directory-derived store \"<basename>\"` line.",
    "- Remote project: stderr carries no notice text (no `directory-derived store`, no `using the global store`).",
    "- Both legs: the server answers `initialize` (the notice never blocks the JSON-RPC contract).",
  ].join("\n"),
  spawnsOpencode: false,

  async run(ctx: QaContext) {
    const bin = `${ctx.repoRoot}/bin/thatch.ts`;

    // --- Leg 1: remote-less project - the notice fires ---
    const noRemote = join(ctx.dir, "uc170-project");
    mkdirSync(noRemote, { recursive: true });
    const { $ } = await import("bun");
    await $`git init`.cwd(noRemote).quiet().nothrow();

    const server1 = bootStdioJsonRpcClient(
      ["bun", bin, "mcp", "--bundled"],
      { ...ctx.env, CLAUDE_PROJECT_DIR: noRemote, THATCH_MODEL: "mock" },
    );
    try {
      const init = await server1.request("initialize", {});
      if (init.result?.serverInfo?.name !== "thatch") {
        console.log(`  FAIL: the remote-less boot did not answer initialize: ${JSON.stringify(init)}`);
        return "FAIL";
      }
    } finally {
      await server1.close();
    }
    const stderr1 = await server1.stderrText();
    const expectedNotice = `could not read an owner/repo name from the origin remote; using the directory-derived store "${basename(noRemote)}"`;
    if (!stderr1.includes(`[thatch] ${expectedNotice}`)) {
      console.log(`  FAIL: no startup notice on the remote-less boot:\n${stderr1}`);
      return "FAIL";
    }

    // --- Leg 2: remote-resolved project - silence ---
    const withRemote = join(ctx.dir, "uc170-remote");
    mkdirSync(withRemote, { recursive: true });
    await $`git init`.cwd(withRemote).quiet().nothrow();
    await $`git remote add origin https://github.com/uc170-org/uc170-repo.git`.cwd(withRemote).quiet().nothrow();

    const server2 = bootStdioJsonRpcClient(
      ["bun", bin, "mcp", "--bundled"],
      { ...ctx.env, CLAUDE_PROJECT_DIR: withRemote, THATCH_MODEL: "mock" },
    );
    try {
      const init = await server2.request("initialize", {});
      if (init.result?.serverInfo?.name !== "thatch") {
        console.log(`  FAIL: the remote boot did not answer initialize: ${JSON.stringify(init)}`);
        return "FAIL";
      }
    } finally {
      await server2.close();
    }
    const stderr2 = await server2.stderrText();
    if (stderr2.includes("directory-derived store") || stderr2.includes("using the global store")) {
      console.log(`  FAIL: the remote-resolved boot printed a notice:\n${stderr2}`);
      return "FAIL";
    }

    return "PASS";
  },
};

registerUseCase(useCase);
