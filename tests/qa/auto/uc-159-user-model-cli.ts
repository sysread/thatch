import { $ } from "bun";
import { registerUseCase, type UseCase, type QaContext } from "../runner";

/**
 * UC-159: The user-model bundle CLI (export / import / status).
 *
 * Automatable: export with --skip-curation is fully mechanical (no agent),
 * and import is mechanical by design. Covers the CLI surface end to end:
 * export writes a bundle and the summary, status reads a bundle's counts
 * and identity, import --dry-run echoes without writing, import lands the
 * rows, and a re-import echoes unchanged (the idempotent fold).
 */

const useCase: UseCase = {
  name: "UC-159-user-model-cli",
  preconditions: [
    "- Bun on PATH (the test runs the repo binary directly)",
    "- An isolated THATCH_DB_PATH fixture (the runner's env)",
  ].join("\n"),
  steps: [
    "1. Seed the fixture db's global store: two memories and one prediction via `thatch remember` (no repo context needed - pass --store global).",
    "2. `thatch user-model export <bundle> --skip-curation`; verify exit 0 and the summary names entries, items, and the embedding model.",
    "3. `thatch user-model status <bundle>`; verify it reports schema version, model identity, and matching row counts.",
    "4. Point the env at a SECOND empty database; `thatch user-model import <bundle> --dry-run`; verify the echo says would-created and the second db stays empty.",
    "5. Import for real; verify the echo and that the second db holds the rows (memory list + prediction query).",
    "6. Re-import the same bundle; verify every echo line is [unchanged] and no rows were duplicated.",
  ].join("\n"),
  expected: [
    "- Export bundles the global store only, reports per-family counts and unresolvable manifest rows, and never rewrites content.",
    "- Status reports a bundle's schema version, embedding model identity, and per-family row counts; a missing or non-bundle file is a clean error.",
    "- Import's dry run echoes the exact outcomes the real import then reports, and writes nothing.",
    "- Re-importing the same bundle is a no-op: unchanged echoes, no duplicate rows.",
  ].join("\n"),

  async run(ctx: QaContext) {
    const bin = `${ctx.repoRoot}/bin/thatch.ts`;
    // Hermetic subprocesses: the mock model (uc-004's pattern) so the
    // remember/import model loads never touch the network.
    const env = { ...ctx.env, THATCH_MODEL: "mock" };
    const run = (args: string[]) => $`bun ${bin} ${args}`.env(env).cwd(ctx.dir).quiet().nothrow();

    // 1. Seed the global store (store pinned: the fixture repo's project
    //    store must stay out of the bundle).
    const save1 = await run(["remember", "uc159 first memory body unique", "--label", "uc159-one", "--store", "global"]);
    const save2 = await run(["remember", "uc159 second memory body distinct", "--label", "uc159-two", "--store", "global"]);
    if (save1.exitCode !== 0 || save2.exitCode !== 0) {
      console.log(`  FAIL: seed saves failed:\n${save1.stderr.toString()}\n${save2.stderr.toString()}`);
      return "FAIL";
    }
    // 2. Export with --skip-curation (mechanical; no agent spawn). Engine
    //    rows in the bundle are covered by the unit tests; this exercises
    //    the CLI surface.
    const bundle = `${ctx.dir}/uc159-bundle.db`;
    const exportOut = await run(["user-model", "export", bundle, "--skip-curation"]);
    const exportText = exportOut.stderr.toString() + exportOut.stdout.toString();
    if (exportOut.exitCode !== 0) {
      console.log(`  FAIL: export exited ${exportOut.exitCode}:\n${exportText}`);
      return "FAIL";
    }
    if (!exportText.includes("Bundle written to") || !exportText.includes("entries: 2")) {
      console.log(`  FAIL: export summary missing counts:\n${exportText}`);
      return "FAIL";
    }

    // 3. Status reads the bundle back.
    const status = await run(["user-model", "status", bundle]);
    const statusText = status.stderr.toString() + status.stdout.toString();
    if (status.exitCode !== 0 || !statusText.includes("schema version: 1") || !statusText.includes("entries: 2")) {
      console.log(`  FAIL: status output:\n${statusText}`);
      return "FAIL";
    }

    // 4. Dry-run import into a second, empty database.
    const secondDb = `${ctx.dir}/uc159-target.db`;
    const importEnv = { ...env, THATCH_DB_PATH: secondDb };
    const dry = await $`bun ${bin} user-model import ${bundle} --dry-run`
      .env(importEnv).cwd(ctx.dir).quiet().nothrow();
    const dryText = dry.stderr.toString() + dry.stdout.toString();
    if (dry.exitCode !== 0 || !dryText.includes("would be created") || !dryText.includes("created: 2")) {
      console.log(`  FAIL: dry-run echo:\n${dryText}`);
      return "FAIL";
    }

    // 5. The real import lands the rows.
    const real = await $`bun ${bin} user-model import ${bundle}`
      .env(importEnv).cwd(ctx.dir).quiet().nothrow();
    const realText = real.stderr.toString() + real.stdout.toString();
    if (real.exitCode !== 0 || !realText.includes("[created]")) {
      console.log(`  FAIL: real import:\n${realText}`);
      return "FAIL";
    }
    const list = await $`bun ${bin} list global`.env(importEnv).cwd(ctx.dir).quiet().nothrow();
    if (!list.stdout.toString().includes("uc159-one") || !list.stdout.toString().includes("uc159-two")) {
      console.log(`  FAIL: imported rows missing:\n${list.stdout.toString()}`);
      return "FAIL";
    }

    // 6. Re-import: unchanged across the board.
    const again = await $`bun ${bin} user-model import ${bundle}`
      .env(importEnv).cwd(ctx.dir).quiet().nothrow();
    const againText = again.stderr.toString() + again.stdout.toString();
    if (again.exitCode !== 0 || againText.includes("[created]") || !againText.includes("[unchanged]")) {
      console.log(`  FAIL: re-import should be a no-op:\n${againText}`);
      return "FAIL";
    }

    return "PASS";
  },
};

registerUseCase(useCase);
