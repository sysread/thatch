import { registerUseCase, type UseCase, type QaContext } from "../runner";
import { runConfigCli } from "../../../src/config-cli";
import { loadConfig, saveConfig } from "../../../src/config";
import { spawnSync } from "node:child_process";

/**
 * UC-156: The `thatch config` subcommand - a validated key-value surface
 * over the whole config file.
 *
 * Automatable: the logic module is pure (runConfigCli against the QA
 * sandbox db path), and one step drives the real dispatcher (bin/thatch.ts)
 * so the registry wiring is exercised, not just the module. What this
 * pins: teaching errors (unknown key did-you-mean, enum values listed,
 * boolean type named), the field-level merge contract, --unset, the
 * nested alerts path, and the read-only environment refusal.
 */

const useCase: UseCase = {
  name: "UC-156-config-cli",
  preconditions: [
    "- No live host needed: the module runs against the QA sandbox db path",
    "- bun on PATH for the one real-dispatcher step",
  ].join("\n"),
  steps: [
    "1. Set locutus.enabled false through runConfigCli and read it back.",
    "2. Set notifications.mode to a non-enum value and read the teaching error.",
    "3. Set chat.enabled to a non-boolean and read the type error.",
    "4. Query an unknown key (locutus.enabled2) and read the did-you-mean.",
    "5. Set alerts.done.mode voice through the nested three-part key.",
    "6. --unset locutus.enabled and confirm the default applies again.",
    "7. Set on the environment section and read the read-only refusal.",
    "8. Drive the real dispatcher: bun bin/thatch.ts config locutus.enabled false against the sandbox db.",
  ].join("\n"),
  expected: [
    "- Step 1: [saved] echo with the rendered section; the read returns false.",
    "- Step 2: the error lists both, banner, voice, none.",
    "- Step 3: the error names true or false.",
    "- Step 4: the error suggests \"enabled\" and lists the valid fields.",
    "- Step 5: the alerts section renders done: voice.",
    "- Step 6: [unset] echo; the read returns <unset>.",
    "- Step 7: the refusal points at the shell.",
    "- Step 8: exit 0 and the same [saved] shape as the module.",
  ].join("\n"),

  async run(ctx: QaContext) {
    const dbPath = ctx.env.THATCH_DB_PATH;
    const before = loadConfig(dbPath).config;

    try {
      const set = runConfigCli(["locutus.enabled", "false"], dbPath);
      if (!set.ok || !set.output.includes("[saved]") || !set.output.includes("locutus:")) {
        throw new Error(`set failed: ${set.output}`);
      }
      const got = runConfigCli(["locutus.enabled"], dbPath);
      if (!got.ok || got.output !== "false") throw new Error(`read-back failed: ${got.output}`);

      const enumMiss = runConfigCli(["notifications.mode", "loudly"], dbPath);
      if (enumMiss.ok || !enumMiss.output.includes("both, banner, voice, none")) {
        throw new Error(`enum teaching missing: ${enumMiss.output}`);
      }

      const boolMiss = runConfigCli(["chat.enabled", "yes"], dbPath);
      if (boolMiss.ok || !boolMiss.output.includes("true or false")) {
        throw new Error(`boolean teaching missing: ${boolMiss.output}`);
      }

      const unknownKey = runConfigCli(["locutus.enabled2", "true"], dbPath);
      if (unknownKey.ok || !unknownKey.output.includes('"enabled"') || !unknownKey.output.includes("Did you mean")) {
        throw new Error(`did-you-mean missing: ${unknownKey.output}`);
      }

      const nested = runConfigCli(["alerts.done.mode", "voice"], dbPath);
      if (!nested.ok || !nested.output.includes("done.mode: voice")) {
        throw new Error(`nested alerts path failed: ${nested.output}`);
      }

      const unset = runConfigCli(["locutus.enabled", "--unset"], dbPath);
      if (!unset.ok || !unset.output.includes("[unset]")) throw new Error(`unset failed: ${unset.output}`);
      const after = runConfigCli(["locutus.enabled"], dbPath);
      if (!after.ok || after.output !== "<unset>") throw new Error(`unset did not restore the default: ${after.output}`);

      const envSet = runConfigCli(["environment.THATCH_MODEL", "x"], dbPath);
      if (envSet.ok || !envSet.output.includes("read-only") || !envSet.output.includes("shell")) {
        throw new Error(`environment refusal missing: ${envSet.output}`);
      }

      // Step 8: the real dispatcher (registry wiring, not just the module).
      const proc = spawnSync(
        "bun",
        ["bin/thatch.ts", "config", "locutus.enabled", "false"],
        { env: { ...process.env, THATCH_DB_PATH: dbPath }, encoding: "utf8" },
      );
      if (proc.status !== 0 || !proc.stdout.includes("[saved]")) {
        throw new Error(`dispatcher step failed (exit ${proc.status}): ${proc.stdout} ${proc.stderr}`);
      }
    } finally {
      // saveConfig replaces wholesale; restore the pre-test config so
      // later use cases in this run start from the prior state.
      await saveConfig(before, dbPath);
    }
    // The PASS return lives OUTSIDE the finally: a return inside finally
    // would swallow any thrown assertion, and the use case could never
    // report FAIL - the success-without-running class.
    return "PASS";
  },
};

registerUseCase(useCase);
