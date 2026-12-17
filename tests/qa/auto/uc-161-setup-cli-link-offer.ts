import { $ } from "bun";
import { copyFileSync, chmodSync, existsSync, mkdirSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registerUseCase, type UseCase, type QaContext } from "../runner";

/**
 * UC-161: the setup command's eager stable CLI symlink and PATH-link offer.
 *
 * Automatable: yes - the eager link and the non-TTY skip are verified by
 * running the real `thatch setup` against the fixture (pinned env, no
 * terminal). The interactive offer itself needs a TTY prompt; its decision
 * logic is the dependency-injected offerCliPathLink core, unit-pinned in
 * tests/cli-path-offer.test.ts.
 */
const useCase: UseCase = {
  name: "UC-161-setup-cli-link-offer",
  preconditions: [
    "- Thatch installed and `bun` on PATH",
    "- An isolated fixture with THATCH_DB_PATH, XDG_CONFIG_HOME, XDG_CACHE_HOME, and HOME set",
  ].join("\n"),
  steps: [
    "1. Fabricate a runnable thatch binary in the fixture's opencode plugin cache (the legacy packages layout), then run `thatch setup --claude --hooks --local` from a fixture project with the fixture env. Verify the run created <configHome>/thatch/bin/thatch as a symlink to the fabricated candidate (the eager maintenance a plugin load otherwise runs first) and that the report names it on the `CLI link:` line.",
    "2. Verify the non-TTY skip: the same run (no terminal on stdin) printed the one-line hint - run /thatch/install-cli in a session, or link the stable path manually - and created no PATH link on its own (no $HOME/bin entry).",
    "3. Verify --mcp-json still writes nothing: against a fresh XDG_CONFIG_HOME, `thatch setup --mcp-json` creates no <configHome>/thatch/bin directory and stdout carries only the JSON.",
  ].join("\n"),
  expected: [
    "- A full `thatch setup --claude`/`--cursor` run leaves <configHome>/thatch/bin/thatch in place the moment setup finishes, pointing at the newest runnable cached binary; the report's `CLI link:` line names it.",
    "- With no terminal on stdin, setup skips the PATH-link offer and prints one hint line naming /thatch/install-cli and the manual link path; nothing is linked without the user's answer.",
    "- `--mcp-json` runs write nothing to disk: no stable symlink maintenance, no bin directory.",
  ].join("\n"),

  async run(ctx: QaContext) {
    const bin = `${ctx.repoRoot}/bin/thatch`;
    const env = ctx.env;
    const dir = ctx.dir;
    const run = (args: string[], overrides: Record<string, string> = {}) =>
      $`${bin} ${args}`.env({ ...env, ...overrides }).cwd(dir).quiet().nothrow();

    // --- Step 1: the eager stable symlink -------------------------------

    // The candidate exists BEFORE the setup run, so the setup command's
    // own maintenance (not a plugin load) creates the stable symlink.
    const legacyBin = join(env.XDG_CACHE_HOME, "opencode", "packages", "@jeffober", "thatch@latest", "node_modules", "@jeffober", "thatch", "bin", "thatch");
    writeCandidate(legacyBin, ctx.repoRoot, "0.7.1");

    const r1 = await run(["setup", "--claude", "--hooks", "--local"]);
    if (r1.exitCode !== 0) {
      console.log(`  FAIL: \`thatch setup --claude --hooks --local\` exited non-zero\n  stderr: ${r1.stderr.toString()}`);
      return "FAIL";
    }

    const configHome = env.XDG_CONFIG_HOME;
    const linkPath = join(configHome, "thatch", "bin", "thatch");
    if (!existsSync(linkPath)) {
      console.log(`  FAIL: setup should create ${linkPath} (the eager stable symlink)`);
      return "FAIL";
    }
    if (readlinkSync(linkPath) !== legacyBin) {
      console.log(`  FAIL: stable symlink should point at the fabricated candidate (${legacyBin}), got ${readlinkSync(linkPath)}`);
      return "FAIL";
    }
    if ((statSync(legacyBin).mode & 0o111) === 0) {
      console.log("  FAIL: symlink target is not executable (the exec bit lives on the target)");
      return "FAIL";
    }
    if (!r1.stdout.toString().includes(`CLI link:      ${linkPath}`)) {
      console.log(`  FAIL: setup stdout does not name the stable link on a "CLI link:" line\n  stdout: ${r1.stdout.toString()}`);
      return "FAIL";
    }

    // --- Step 2: the non-TTY skip and its one-line hint -----------------

    const out1 = r1.stdout.toString();
    if (!out1.includes("/thatch/install-cli") || !out1.includes("manually")) {
      console.log("  FAIL: the non-TTY run did not print the install-cli / manual-link hint");
      return "FAIL";
    }
    if (existsSync(join(env.HOME, "bin", "thatch"))) {
      console.log("  FAIL: setup linked onto PATH without the user's answer (no terminal was attached)");
      return "FAIL";
    }

    // --- Step 3: --mcp-json still writes nothing ------------------------

    const freshConfig = join(dir, "fresh-config");
    mkdirSync(freshConfig, { recursive: true });
    const r3 = await run(["setup", "--mcp-json"], { XDG_CONFIG_HOME: freshConfig });
    if (r3.exitCode !== 0) {
      console.log(`  FAIL: \`thatch setup --mcp-json\` exited non-zero\n  stderr: ${r3.stderr.toString()}`);
      return "FAIL";
    }
    if (existsSync(join(freshConfig, "thatch", "bin"))) {
      console.log("  FAIL: --mcp-json ran the stable-symlink maintenance (it must write nothing to disk)");
      return "FAIL";
    }
    try {
      const parsed = JSON.parse(r3.stdout.toString());
      if (!parsed.mcpServers?.thatch) {
        console.log("  FAIL: --mcp-json stdout is not the mcpServers entry");
        return "FAIL";
      }
    } catch {
      console.log(`  FAIL: --mcp-json stdout is not pure JSON: ${r3.stdout.toString()}`);
      return "FAIL";
    }

    return "PASS";
  },
};

/**
 * Copies the repo's real launcher into a cache candidate layout (the
 * selection rule reads the package.json beside the bin dir for the version).
 */
function writeCandidate(binPath: string, repoRoot: string, version: string) {
  rmSync(join(binPath, "..", "..", ".."), { recursive: true, force: true });
  mkdirSync(join(binPath, ".."), { recursive: true });
  copyFileSync(join(repoRoot, "bin", "thatch"), binPath);
  chmodSync(binPath, 0o755);
  writeFileSync(join(binPath, "..", "..", "package.json"), JSON.stringify({ version }));
}

registerUseCase(useCase);
