import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ThatchDB } from "../src/db";
import { TOOL_DEFS, type CoreContext } from "../src/tool-defs";
import { EmbeddingUnavailableError, FailingEmbeddingModel } from "../src/embeddings";

/**
 * The degraded-mode contract for the MCP tool surface (the hooks and
 * Cursor regimes, and the bundled mode's shared tool defs): when the
 * embedding model fails to load at runtime (THATCH_MODEL=fail, the
 * hermetic stand-in for node >= 24's onnxruntime-web blob:-URL failure),
 * memory_recall answers lexically with the one-line warning in the
 * result text, prediction_query and locutus_query return their calm
 * unavailable lines, and every embedding-dependent write fails with a
 * clean one-line error and saves nothing. Nothing may surface a raw
 * runtime stack.
 */

function def(name: string): (typeof TOOL_DEFS)[number] {
  const found = TOOL_DEFS.find((t) => t.name === name);
  if (!found) throw new Error(`tool def not found: ${name}`);
  return found;
}

describe("MCP embedding degrade", () => {
  let dir: string;
  let db: ThatchDB;
  let ctx: CoreContext;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "thatch-mcp-degrade-"));
    db = new ThatchDB(join(dir, "test.db"));
    ctx = { db, model: new FailingEmbeddingModel(), defaultStore: "test-store" };
    db.remember("test-store", "Review flow", "# Review flow\n\nHow pull request review works", new Float32Array(384), "test-model");
    db.remember("test-store", "Branch note", "# Branch note\n\nBranch-scoped design note", new Float32Array(384), "test-model", { branch: "feat" });
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("memory_recall degrades to lexical matches with the one-line warning", async () => {
    const result = await def("memory_recall").execute({ query: "review" }, ctx);
    expect(result).toContain("embedding model unavailable under this runtime; lexical search only");
    expect(result).toContain("[lexical] [test-store] Review flow");
  });

  test("degraded recall keeps the branch filter's semantics", async () => {
    // Unscoped row only: the branch-scoped note stays hidden, same as the
    // semantic recall's default.
    const plain = await def("memory_recall").execute({ query: "review" }, ctx);
    expect(plain).toContain("[lexical] [test-store] Review flow");
    expect(plain).not.toContain("Branch note");

    // Passing the branch widens to branch + unscoped (the semantic path's
    // contract), so the branch-scoped row surfaces.
    const branched = await def("memory_recall").execute({ query: "note", branch: "feat" }, ctx);
    expect(branched).toContain("Branch note");
  });

  test("degraded recall miss still answers, never throws", async () => {
    const result = await def("memory_recall").execute({ query: "zzz-not-there" }, ctx);
    expect(result).toContain("lexical search only");
    expect(result).toContain("No matching memories found.");
  });

  test("memory_remember fails with a clean one-line error and saves nothing", async () => {
    let thrown: unknown;
    try {
      await def("memory_remember").execute({ content: "some content", label: "L" }, ctx);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(EmbeddingUnavailableError);
    const message = (thrown as Error).message;
    expect(message).toContain("the memory was not saved");
    expect(message).not.toContain("\n");
    expect(db.listEntries("test-store").filter((e) => e.label === "L")).toHaveLength(0);
  });

  test("prediction_update fails cleanly; prediction_query answers with its calm line", async () => {
    let thrown: unknown;
    try {
      await def("prediction_update").execute(
        { matcher: "when deciding X", prediction: "prefer X", signal: "create", rationale: "test" },
        ctx,
      );
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(EmbeddingUnavailableError);
    expect((thrown as Error).message).toContain("the prediction was not saved");

    const query = await def("prediction_query").execute({ context: "when deciding X" }, ctx);
    expect(query).toContain("Prediction search is unavailable:");
  });

  test("locutus_query answers with its calm unavailable line", async () => {
    const query = await def("locutus_query").execute({ context: "drafting a PR description" }, ctx);
    expect(query).toContain("Locutus rule search is unavailable:");
  });

  test("behavior feedback and delete resolve by id with no model; semantic paths fail cleanly", async () => {
    const behaviorId = db.createBehavior(
      "test-store",
      "check the render path before blaming the theme",
      "degraded-mode pin",
      new Float32Array(384),
      "test-model",
    );

    // The id path resolves by primary key before any embed call, so both
    // tools work in degraded mode when the id is in hand.
    const confirmed = await def("behavior_feedback").execute(
      { behavior: behaviorId, relevant: true, context: "degraded id feedback" },
      ctx,
    );
    expect(confirmed).toContain("[confirm]");
    const deleted = await def("behavior_delete").execute({ statement: behaviorId }, ctx);
    expect(deleted).toContain("[deleted]");

    // The semantic fallthrough needs the model and fails with the clean
    // one-line error, naming the outcome.
    let thrown: unknown;
    try {
      await def("behavior_delete").execute(
        { statement: "a statement that only resolves semantically" },
        ctx,
      );
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(EmbeddingUnavailableError);
    expect((thrown as Error).message).toContain("the behavior was not deleted");
  });
});
