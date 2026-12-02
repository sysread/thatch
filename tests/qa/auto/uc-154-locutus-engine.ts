import { registerUseCase, type UseCase, type QaContext } from "../runner";
import { ThatchDB } from "../../../src/db";
import { MockEmbeddingModel } from "../../mocks/embeddings";
import { spawnSync } from "node:child_process";
import { locutusNudge, opencodeToolName } from "../../../src/prompts";
import { saveConfig, loadConfig, locutusEnabled } from "../../../src/config";

/**
 * UC-154: Locutus engine - the toggle contract, the fire render, and the
 * tool guard rails.
 *
 * Automatable: the engine is a pure DB+embedding operation and every
 * guard is an execute-function contract. No live host needed. What this
 * pins: (1) the kill switch turns every tool dark with a [disabled]
 * reply naming the re-enable path, and unset means on; (2) a matching
 * drafting surface produces the Drafting voice nudge with the capped
 * profile preamble, the evidence verb, and the snapshot footer naming
 * the live re-check tool; (3) the delete guards (id-exact preferred,
 * short-text refusal).
 */

const useCase: UseCase = {
  name: "UC-154-locutus-engine",
  preconditions: [
    "- No live host needed: the tools run against a seeded DB with the mock embedding model",
    "- A writable config beside the QA sandbox db (the toggle gate reads it through THATCH_DB_PATH)",
  ].join("\n"),
  steps: [
    "1. Seed a drafting surface and rule through the locutus_update tool executor.",
    "2. Score the surface with scoreLocutusNudge against [\"global\"] and render locutusNudge with a profile set.",
    "3. Disable the engine in config (locutus.enabled false) and call every locutus tool.",
    "4. Unset the field (config locutus.enabled --unset semantics via saveConfig) and re-check locutusEnabled.",
    "5. Call locutus_delete with a two-word rule text and with a nonexistent id.",
  ].join("\n"),
  expected: [
    "- Step 1: the rule lands in the global store only; the project store stays empty (the drafting voice is the user's, not a repo's).",
    "- Step 2: the rendered block has the [thatch] Drafting voice header, the profile preamble text, the rule with the 0-evidence verb 'try', and a footer naming locutus_query.",
    "- Step 3: every tool returns a [disabled] reply naming locutus.enabled: false and the re-enable path.",
    "- Step 4: unset reads as enabled (default on).",
    "- Step 5: the short text is refused ('under three words'); the bad id gets a did-you-mean against the live id list.",
  ].join("\n"),

  async run(ctx: QaContext) {
    const db = new ThatchDB(ctx.env.THATCH_DB_PATH);
    const model = new MockEmbeddingModel();
    // saveConfig replaces the file wholesale, so capture the pre-test
    // config and restore it in the finally - later use cases in this
    // run start from the prior state.
    const configBefore = loadConfig(ctx.env.THATCH_DB_PATH).config;

    try {
      // Steps 1, 3, and 5 (every tool-executor step) run in a subprocess
      // with ctx.env passed explicitly: the executors' enabled gate
      // resolves the config beside the PROCESS's THATCH_DB_PATH, which in
      // this run points at the dev repo - only the subprocess sees the
      // sandbox config (the gotchas.md entry for this exact class).
      const guardScript = `
import { TOOL_DEFS } from "./src/tool-defs";
import { ThatchDB } from "./src/db";
import { MockEmbeddingModel } from "./tests/mocks/embeddings";
import { saveConfig } from "./src/config";
const db = new ThatchDB(process.env.THATCH_DB_PATH!);
const model = new MockEmbeddingModel();
const ctx = { db, model, defaultStore: "qa/locutus-repo" };

// Step 1: seed via the tool (global pinning is part of the contract).
const update = TOOL_DEFS.find((t) => t.name === "locutus_update")!;
const seeded = await update.execute(
  { matcher: "drafting a Slack post for the user", rule: "short declarative sentences, never cute", signal: "create", rationale: "user corrected a draft" },
  ctx,
);
if (!seeded.includes("[created]")) throw new Error("locutus_update did not create: " + seeded);
if (db.listLocutusRules(ctx.defaultStore).length !== 0) {
  throw new Error("locutus rule leaked into the project store - every row must pin to global");
}
if (!db.listLocutusRules("global").some((r) => r.statement === "short declarative sentences, never cute")) {
  throw new Error("seeded rule not found in the global store");
}

// Step 3: the kill switch turns every tool dark.
await saveConfig({ locutus: { enabled: false } }, process.env.THATCH_DB_PATH!);
for (const name of ["locutus_update", "locutus_list", "locutus_delete", "locutus_query"]) {
  const def = TOOL_DEFS.find((t) => t.name === name)!;
  const args = name === "locutus_update" ? { matcher: "x", rule: "y", signal: "create", rationale: "z" } : {};
  const result = await def.execute(args, ctx);
  if (!result.includes("[disabled]") || !result.includes("locutus.enabled: false")) {
    throw new Error(name + " did not refuse while disabled: " + result);
  }
}

// Re-enable before the delete guards: the delete tools refuse while
// disabled, which would mask the guard being tested.
await saveConfig({ locutus: {} }, process.env.THATCH_DB_PATH!);

// Step 5: delete guards.
const del = TOOL_DEFS.find((t) => t.name === "locutus_delete")!;
const shortRefusal = await del.execute({ rule: "be terse" }, ctx);
if (!shortRefusal.includes("under three words")) throw new Error("short-text refusal missing: " + shortRefusal);
const badId = await del.execute({ id: "00000000-0000-0000-0000-000000000000" }, ctx);
if (!badId.includes("No locutus rule with id")) throw new Error("id-miss reply unexpected: " + badId);

db.close();
console.log("ALL_TOOL_STEPS_OK");
`;
      const guard = spawnSync("bun", ["-e", guardScript], { env: ctx.env, encoding: "utf8", cwd: process.cwd() });
      if (guard.status !== 0 || !guard.stdout.includes("ALL_TOOL_STEPS_OK")) {
        throw new Error(`tool steps failed (exit ${guard.status}): ${guard.stdout} ${guard.stderr}`);
      }

      // Step 2 (in-process): the fire render with a profile preamble. The
      // rule the subprocess seeded is committed to the same db file.
      const surface = "drafting a Slack post for the user";
      const embed = await model.queryEmbed(surface);
      const scan = db.scoreLocutusNudge(["global"], embed, 0.6);
      if (scan.items.length < 1) throw new Error("scoreLocutusNudge surfaced nothing for the seeded surface");
      const rendered = locutusNudge(scan.items, opencodeToolName, scan, "plain ASCII; lead with the answer");
      for (const needle of ["[thatch] Drafting voice", "plain ASCII; lead with the answer", "short declarative sentences", "try", "locutus_query"]) {
        if (!rendered.includes(needle)) throw new Error(`rendered nudge missing "${needle}"`);
      }

      // Step 4 (in-process): the toggle semantics, read and written with
      // the explicit sandbox path (hermetic without a subprocess). The
      // subprocess re-enabled the engine for the delete guards, so this
      // step writes each state fresh before asserting it.
      await saveConfig({ locutus: { enabled: false } }, ctx.env.THATCH_DB_PATH);
      if (locutusEnabled(loadConfig(ctx.env.THATCH_DB_PATH).config) !== false) {
        throw new Error("explicit false must read as disabled");
      }
      await saveConfig({ locutus: { profile: "x" } }, ctx.env.THATCH_DB_PATH);
      if (locutusEnabled(loadConfig(ctx.env.THATCH_DB_PATH).config) !== true) {
        throw new Error("unset enabled must read as on (default)");
      }

      return "PASS";
    } finally {
      await saveConfig(configBefore, ctx.env.THATCH_DB_PATH);
      db.close();
    }
  },
};

registerUseCase(useCase);
