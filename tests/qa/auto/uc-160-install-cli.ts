import { existsSync, copyFileSync, chmodSync, mkdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registerUseCase, type UseCase, type QaContext } from "../runner";

// The transformers mock the adapter's runtime needs (no model download in
// QA) is registered by the shared harness module below, at import time.
import { setup as setupV2 } from "../../../src/opencode/v2";
import { makeV2Harness } from "../../mocks/v2-harness";
import { maintainStableCliSymlink } from "../../../src/cli-bin";

/**
 * UC-160: The stable CLI symlink and /thatch/install-cli.
 *
 * Automatable: yes - the plugin-load half is machine-verified end to end
 * (a fabricated cache candidate in the fixture, a real v2 adapter load, the
 * symlink asserted in the fixture's config home), and the command half is a
 * model-run prompt whose safety rules are pinned from the INSTALLED command
 * file. The interactive parts (the model actually asking the user, checking
 * PATH) need a live session - not covered here.
 */
const useCase: UseCase = {
  name: "UC-160-install-cli",
  preconditions: [
    "- The opencode plugin installed (src/index.ts default-export entry)",
    "- An isolated fixture with THATCH_DB_PATH, XDG_CONFIG_HOME, and XDG_CACHE_HOME set",
  ].join("\n"),
  steps: [
    "1. Fabricate a runnable thatch binary in the fixture's opencode plugin cache (the legacy packages layout), then load the v2 adapter with the fixture's config/db/cache env pinned. Verify the load created <configHome>/thatch/bin/thatch as a symlink to the fabricated candidate, and that the link's target is executable (the exec bit lives on the target, not the link).",
    "2. Fabricate a newer candidate (the npm generations layout, higher package version), then re-run the maintenance the load path calls. Verify the symlink re-points to the newer candidate.",
    "3. Verify the installed /thatch/install-cli command file (synced into the fixture config home by the same load) carries the safety rules: check for an existing install first and never clobber one, verify the stable symlink before linking, ask the user where to put it, refuse sudo and root-owned directories, link with ln -s, verify with --version, and tell the user the CLI tracks the plugin install.",
    "4. Verify no candidate means no symlink: against an empty cache, the maintenance returns null and creates no bin directory (no dangling link, no stray dirs).",
  ].join("\n"),
  expected: [
    "- A plugin load creates <configHome>/thatch/bin/thatch pointing at the newest runnable cached binary; the pre-0.6 bun-shebang launcher is never chosen (unit-pinned in tests/stable-cli.test.ts).",
    "- A newer install in any host cache re-points the symlink on the next load; the user link never goes stale.",
    "- The /thatch/install-cli command teaches the model the clobber rule, the sudo refusal, and the ask-the-user flow; it names no MCP tools.",
    "- With no runnable candidate, the plugin creates nothing: no bin dir, no dangling symlink.",
  ].join("\n"),

  async run(ctx: QaContext) {
    // Same env-pinning window as UC-106: the adapter reads config/db at
    // init, and the symlink maintenance derives the host cache roots from
    // XDG_CACHE_HOME / CLAUDE_CONFIG_DIR. Redirect all of them into the
    // fixture for the init window and restore immediately.
    const prev: Record<string, string | undefined> = {
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
      HOME: process.env.HOME,
      THATCH_DB_PATH: process.env.THATCH_DB_PATH,
    };

    // Step 1: the candidate exists BEFORE the load, so the plugin load path
    // itself (not a direct call) creates the stable symlink.
    const legacyBin = join(ctx.env.XDG_CACHE_HOME, "opencode", "packages", "@jeffober", "thatch@latest", "node_modules", "@jeffober", "thatch", "bin", "thatch");
    writeCandidate(legacyBin, ctx.repoRoot, "0.7.1");

    process.env.XDG_CONFIG_HOME = ctx.env.XDG_CONFIG_HOME;
    process.env.XDG_CACHE_HOME = ctx.env.XDG_CACHE_HOME;
    process.env.CLAUDE_CONFIG_DIR = ctx.env.CLAUDE_CONFIG_DIR;
    process.env.HOME = ctx.env.HOME;
    process.env.THATCH_DB_PATH = ctx.env.THATCH_DB_PATH;
    let dispose: (() => Promise<void>) | undefined;
    try {
      const harness = makeV2Harness(ctx.dir, { childID: "qa-160-child" });
      dispose = (await setupV2(harness.context as any)) as () => Promise<void>;
    } finally {
      restore(prev);
    }

    try {
      const configHome = ctx.env.XDG_CONFIG_HOME;
      const linkPath = join(configHome, "thatch", "bin", "thatch");

      if (readlinkSafe(linkPath) !== legacyBin) {
        console.log(`  FAIL: the plugin load should create <configHome>/thatch/bin/thatch -> ${legacyBin}, got ${readlinkSafe(linkPath)}`);
        return "FAIL";
      }
      if ((statSync(legacyBin).mode & 0o111) === 0) {
        console.log("  FAIL: symlink target is not executable (the exec bit lives on the target)");
        return "FAIL";
      }

      // Step 2: a newer candidate re-points the link. This calls the same
      // maintenance the next plugin load runs, with the fixture cache roots
      // passed explicitly (no process.env mutation - the load-path wiring
      // was proven in step 1).
      const newerBin = join(ctx.env.XDG_CACHE_HOME, "opencode", "npm", "@jeffober", "thatch@latest", "20261217000000", "node_modules", "@jeffober", "thatch", "bin", "thatch");
      writeCandidate(newerBin, ctx.repoRoot, "9.9.9");
      const repointed = maintainStableCliSymlink(configHome, {
        XDG_CACHE_HOME: ctx.env.XDG_CACHE_HOME,
        CLAUDE_CONFIG_DIR: ctx.env.CLAUDE_CONFIG_DIR,
      });
      if (repointed !== linkPath || readlinkSafe(linkPath) !== newerBin) {
        console.log(`  FAIL: symlink should re-point to the newer candidate (${newerBin}), got ${readlinkSafe(linkPath)}`);
        return "FAIL";
      }

      // Step 3: the installed command file carries the safety rules.
      const commandPath = join(configHome, "opencode", "command", "thatch", "install-cli.md");
      if (!existsSync(commandPath)) {
        console.log("  FAIL: install-cli.md was not installed into the fixture config home");
        return "FAIL";
      }
      const body = readFileSync(commandPath, "utf8");
      for (const [needle, what] of [
        ["command -v thatch", "check-for-existing-install step"],
        ["NEVER clobbers", "clobber rule"],
        ["test -x", "stable-symlink verification step"],
        ["Ask the user which directory to link into", "ask-the-user step"],
        ["NEVER use sudo", "sudo refusal"],
        ["root-owned", "root-owned refusal"],
        ["ln -s", "link step"],
        ["--version", "verify step"],
        ["fresh terminal", "PATH pickup note"],
        ["symlink on every load", "CLI-tracks-plugin note"],
      ] as const) {
        if (!body.includes(needle)) {
          console.log(`  FAIL: install-cli.md is missing the ${what} ("${needle}")`);
          return "FAIL";
        }
      }
      if (/thatch_[a-z_]+/.test(body)) {
        console.log("  FAIL: install-cli.md names MCP tools (no host spelling can leak)");
        return "FAIL";
      }

      // Step 4: no candidate means no symlink and no directories. Point the
      // cache root at a fresh empty directory so no candidate exists.
      const emptyCache = join(ctx.dir, "empty-cache");
      const emptyConfig = join(ctx.dir, "config-empty");
      mkdirSync(emptyCache, { recursive: true });
      mkdirSync(emptyConfig, { recursive: true });
      const none = maintainStableCliSymlink(emptyConfig, {
        XDG_CACHE_HOME: emptyCache,
        CLAUDE_CONFIG_DIR: emptyCache,
      });
      if (none !== null) {
        console.log(`  FAIL: maintenance with no candidates should return null, got ${none}`);
        return "FAIL";
      }
      if (existsSync(join(emptyConfig, "thatch", "bin"))) {
        console.log("  FAIL: maintenance with no candidates created the bin directory");
        return "FAIL";
      }

      return "PASS";
    } finally {
      if (dispose) await dispose();
    }
  },
};

function restore(prev: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(prev)) {
    if (value === undefined) delete (process.env as any)[key];
    else process.env[key] = value;
  }
}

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

function readlinkSafe(path: string): string | null {
  try {
    return readlinkSync(path);
  } catch {
    return null;
  }
}

registerUseCase(useCase);
