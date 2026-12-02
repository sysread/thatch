import { join } from "node:path";
import { $ } from "bun";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { registerUseCase, type UseCase, type QaContext } from "../runner";
import pkg from "../../../package.json";

/**
 * UC-153: flush-tools version-warning remedies are install-appropriate.
 *
 * Automatable: the version warning is a file-read plus string render inside
 * a deterministic CLI contract - no LLM, no network. The regression this
 * pins: the update remedy used to tell EVERY user to run a bare
 * `npm update @jeffober/thatch`, which npm never sees for an opencode
 * plugin-cache install and which misses `-g` for a global npm install; and
 * the skew remedy named no host even though the flush payload identifies
 * one. The flush path cannot tell global from local, so its update text is
 * the honest combined form; the skew text names the host from the payload.
 *
 * Subprocess-boundary trap (see uc-142): the spawned `flush-tools` gets
 * ctx.env (no TMPDIR, so os.tmpdir() resolves /tmp) while this test process
 * resolves /var/folders/... - stamp BOTH candidate cache-dir bases.
 */

function cacheDirsFor(dbPath: string): string[] {
  const hash = createHash("sha256").update(dbPath).digest("hex").slice(0, 16);
  return [tmpdir(), "/tmp"].map((base) => join(base, `thatch-${hash}`));
}

const useCase: UseCase = {
  name: "UC-153-flush-version-remedies",
  preconditions: [
    "- No live host needed: `thatch flush-tools` runs the real binary against seeded cache files",
  ].join("\n"),
  steps: [
    "1. Seed the npm-latest cache with version 99.99.99, then run `thatch flush-tools` with a Claude Code payload (session_id).",
    "2. Seed the version file with 0.0.1 (skew) alongside the update cache, then flush again.",
    "3. Flush with a payload carrying neither session_id nor conversation_id (unknown host).",
  ].join("\n"),
  expected: [
    "- Step 1: the output names the update (99.99.99) and the COMBINED npm remedy: `npm update -g @jeffober/thatch` plus the project-local alternative, and the host-named restart (restart Claude Code).",
    "- Step 2: skew outranks the update nudge - the output says Restart Claude Code to apply the update and names no npm command.",
    "- Step 3: with no host evidence the restart degrades to 'your editor' rather than guessing a host.",
  ].join("\n"),

  async run(ctx: QaContext) {
    const bin = `${ctx.repoRoot}/bin/thatch`;
    const env = { ...ctx.env, THATCH_MODEL: "mock" };
    const dbPath = ctx.env.THATCH_DB_PATH;
    const failures: string[] = [];
    const cacheDirs = cacheDirsFor(dbPath);
    const seeded: string[] = [];
    const seed = (name: string, content: string) => {
      for (const dir of cacheDirs) {
        mkdirSync(dir, { recursive: true });
        const path = join(dir, name);
        writeFileSync(path, content, "utf-8");
        seeded.push(path);
      }
    };

    try {
      // Step 1: update-available (npm cache newer than the running binary).
      // The flush path passes npm-unknown, so the remedy names both paths.
      seed("npm-latest", JSON.stringify({ version: "99.99.99", checkedAt: Date.now() }));
      const updateInput = JSON.stringify({ session_id: "uc153-update", prompt: "What is the meaning of life?" });
      const updateResult = await $`echo ${updateInput} | ${bin} flush-tools`.env(env).quiet().nothrow();
      const updateOut = updateResult.stdout.toString();
      if (!updateOut.includes("99.99.99")) failures.push(`update nudge missing the version: ${updateOut.slice(0, 200)}`);
      if (!updateOut.includes("npm update -g @jeffober/thatch")) failures.push("update remedy missing the -g command");
      if (!updateOut.includes("or `npm update @jeffober/thatch` for a project-local install")) {
        failures.push("update remedy missing the combined npm-unknown text");
      }
      if (!updateOut.includes("restart Claude Code")) failures.push("update remedy did not name the host from the payload");

      // Step 2: skew outranks the update nudge (skew ?? update in the
      // dispatcher), and the skew remedy names the host.
      seed("version", "0.0.1");
      const skewInput = JSON.stringify({ session_id: "uc153-skew", prompt: "What is the meaning of life?" });
      const skewResult = await $`echo ${skewInput} | ${bin} flush-tools`.env(env).quiet().nothrow();
      const skewOut = skewResult.stdout.toString();
      if (!skewOut.includes(`upgraded to v${pkg.version}`)) failures.push(`skew nudge missing the new version: ${skewOut.slice(0, 200)}`);
      if (!skewOut.includes("Restart Claude Code to apply the update.")) failures.push("skew remedy did not name the host");
      if (skewOut.includes("npm update")) failures.push("skew nudge must not carry an npm command (skew outranks update)");

      // Step 3: no host evidence degrades to "your editor".
      const bareInput = JSON.stringify({ prompt: "What is the meaning of life?" });
      const bareResult = await $`echo ${bareInput} | ${bin} flush-tools`.env(env).quiet().nothrow();
      const bareOut = bareResult.stdout.toString();
      if (!bareOut.includes("Restart your editor to apply the update.")) {
        failures.push(`unknown-host remedy did not degrade to the editor: ${bareOut.slice(0, 200)}`);
      }
    } finally {
      for (const path of seeded) rmSync(path, { force: true });
      for (const dir of cacheDirs) {
        if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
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
