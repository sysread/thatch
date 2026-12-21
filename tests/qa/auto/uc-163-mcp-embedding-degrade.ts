import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootStdioJsonRpcClient } from "../../helpers/stdio-client";
import { ThatchDB } from "../../../src/db";
import { registerUseCase, type UseCase, type QaContext } from "../runner";

/**
 * UC-163: Degraded MCP embedding tools when the engine cannot embed.
 *
 * The standalone MCP server (the hooks regime and Cursor installs) runs
 * under whatever runtime the launcher picked. THATCH_MODEL=fail is the
 * hermetic stand-in for any engine failure (an unreachable daemon, a
 * failed model load - the node blob:-URL limitation that once caused this
 * is fixed by the wasmPaths engine fix). The CLI already degrades cleanly
 * (UC-162); the MCP tool surface must split along the same boundary:
 * memory_recall answers lexically with the one-line warning in the result
 * text, and write tools fail with a clean one-line error instead of a raw
 * stack.
 */

const useCase: UseCase = {
  name: "UC-163-mcp-embedding-degrade",
  preconditions: [
    "- Bun on PATH; thatch installed",
    "- THATCH_MODEL=fail drives the hermetic FailingEmbeddingModel",
  ].join("\n"),
  steps: [
    "1. Seed a memory into a sandbox store with the mock model, then boot the standalone MCP server (`thatch mcp`) with THATCH_MODEL=fail in a sandboxed env.",
    "2. Call memory_recall with a query matching the seeded label; verify the result carries the one-line degraded-mode warning and the [lexical] row.",
    "3. Call memory_remember; verify the result is an error whose text is ONE clean line naming the memory was not saved (no stack, no second line).",
    "4. Call prediction_query; verify the calm 'Prediction search is unavailable:' line.",
    "5. Close stdin and verify the server exits 0.",
  ].join("\n"),
  expected: [
    "- memory_recall degrades to lexical search with the warning riding in the result text.",
    "- memory_remember fails with a clean one-line error and saves nothing.",
    "- prediction_query returns its calm unavailable line.",
    "- The server exits cleanly on stdin close.",
  ].join("\n"),

  async run(ctx: QaContext) {
    const sandbox = mkdtempSync(join(tmpdir(), "thatch-qa-uc163-"));
    const dbPath = join(sandbox, "thatch.db");

    // Seed the store BEFORE the server boots: the fail model cannot write,
    // so the degraded recall needs a row planted with the mock model. The
    // sandbox project dir is not a git repo, so the server's default store
    // resolves to "global" - seed there, the store recall always searches.
    const seedDb = new ThatchDB(dbPath);
    seedDb.remember(
      "global",
      "Review flow",
      "# Review flow\n\nHow pull request review works",
      new Float32Array(384),
      "test-model",
    );
    seedDb.close();

    const server = bootStdioJsonRpcClient([join(ctx.repoRoot, "bin", "thatch"), "mcp"], {
      ...ctx.env,
      THATCH_DB_PATH: dbPath,
      THATCH_QUEUE_DIR: join(sandbox, "queue"),
      THATCH_MODEL: "fail",
      THATCH_EMBED_DAEMON: "off",
      THATCH_NO_NOTIFY: "1",
      XDG_CONFIG_HOME: join(sandbox, "config"),
      XDG_DATA_HOME: join(sandbox, "data"),
      XDG_CACHE_HOME: join(sandbox, "cache"),
      HOME: join(sandbox, "home"),
      CLAUDE_PROJECT_DIR: join(sandbox, "project"),
    });

    try {
      const init = await server.request("initialize", {});
      if (init.result?.serverInfo?.name !== "thatch") {
        console.log(`  FAIL: server did not answer initialize: ${JSON.stringify(init).slice(0, 300)}`);
        return "FAIL";
      }

      // 2. Degraded recall: warning line + lexical row in the result text.
      const recall = await server.request("tools/call", {
        name: "memory_recall",
        arguments: { query: "review" },
      });
      const recallText = recall.result?.content?.[0]?.text ?? "";
      if (recall.result?.isError !== false) {
        console.log(`  FAIL: degraded recall should succeed: ${JSON.stringify(recall).slice(0, 300)}`);
        return "FAIL";
      }
      if (!recallText.includes("embedding model unavailable under this runtime; lexical search only")) {
        console.log(`  FAIL: recall result missing the degraded-mode warning: ${recallText.slice(0, 300)}`);
        return "FAIL";
      }
      if (!recallText.includes("[lexical]") || !recallText.includes("Review flow")) {
        console.log(`  FAIL: recall result missing the lexical row: ${recallText.slice(0, 300)}`);
        return "FAIL";
      }

      // 3. Degraded write: one clean error line, nothing saved.
      const remember = await server.request("tools/call", {
        name: "memory_remember",
        arguments: { content: "degraded write attempt", label: "Should not land" },
      });
      const rememberText = remember.result?.content?.[0]?.text ?? "";
      if (remember.result?.isError !== true) {
        console.log(`  FAIL: degraded write should error: ${JSON.stringify(remember).slice(0, 300)}`);
        return "FAIL";
      }
      if (!rememberText.includes("the memory was not saved") || rememberText.includes("\n")) {
        console.log(`  FAIL: write error must be one clean line: ${JSON.stringify(rememberText)}`);
        return "FAIL";
      }
      const checkDb = new ThatchDB(dbPath);
      const saved = checkDb.listEntries("global").filter((e) => e.label === "Should not land");
      checkDb.close();
      if (saved.length !== 0) {
        console.log("  FAIL: the degraded write landed a row anyway");
        return "FAIL";
      }

      // 4. Read with no lexical surface: the calm unavailable line.
      const prediction = await server.request("tools/call", {
        name: "prediction_query",
        arguments: { context: "deciding whether to ship" },
      });
      const predictionText = prediction.result?.content?.[0]?.text ?? "";
      if (!predictionText.startsWith("Prediction search is unavailable:")) {
        console.log(`  FAIL: prediction_query should return the calm unavailable line: ${JSON.stringify(predictionText).slice(0, 300)}`);
        return "FAIL";
      }

      // 5. Clean exit on stdin close.
      server.proc.stdin.end();
      const exitCode = await server.proc.exited;
      if (exitCode !== 0) {
        console.log(`  FAIL: server exited ${exitCode}`);
        return "FAIL";
      }
      return "PASS";
    } finally {
      await server.close();
      rmSync(sandbox, { recursive: true, force: true });
    }
  },
};

registerUseCase(useCase);
