import { $ } from "bun";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registerUseCase, type UseCase, type QaContext } from "../runner";

/**
 * UC-014: Skill install and drift recovery.
 *
 * Automatable: yes — file presence, content-diff-overwrite, and coordinator
 * host-gating are all file assertions (the unit tests already cover that
 * contract). The opencode leg is COPY FIDELITY: the fixture's skill set must
 * equal the live mirror's at run time (no count literal - see qa README).
 */

const useCase: UseCase = {
  name: "UC-014-skill-install-drift",
  preconditions: [
    "- Thatch installed; the host's skills directory empty",
    "- `bun` on PATH",
  ].join("\n"),
  steps: [
    "1. `thatch setup --claude` (and/or start an opencode session, and/or",
    "   `thatch setup --cursor`).",
    "2. List the skills directory.",
    "3. Edit one `SKILL.md` file locally to introduce drift.",
    "4. Re-run `setup` (or restart opencode).",
    "5. Check whether the `thatch-code-review` coordinator skill is present.",
  ].join("\n"),
  expected: [
    "- Cursor installs exactly **43 shared skills**; Claude Code 44 (the repo's",
    "  tracked `thatch-plugin-qa` QA skill is `.claude/`-side and repo-local, so it",
    "  rides along in the repo skills dirs - repo `.claude/skills/` and `.cursor/skills/`",
    "  for project-local setup) - the coordinator (`thatch-code-review`) is **present**",
    "  (it is SHARED - flat dispatch works; it no longer needs sub-agents, which",
    "  those hosts lack).",
    "- opencode installs **44** - the 43 shared plus the one opencode-only skill (the coordination skill).",
    "- The locally edited `SKILL.md` is **overwritten** with the canonical content",
    "  on the next `setup`/init (drift detection: a file is only rewritten when its",
    "  content differs from the definition). Unrelated skill files are untouched.",
    "- Skills install only into the scope's directory: the repo's host skills dir",
    "  for `--local`, the user config dirs (`~/.claude/skills`, `~/.cursor/skills`)",
    "  for `--global`, and `$XDG_CONFIG_HOME/opencode/skills` for the plugin.",
  ].join("\n"),

  async run(ctx: QaContext) {
    const bin = `${ctx.repoRoot}/bin/thatch`;
    const env = ctx.env;
    const dir = ctx.dir;
    const run = (args: string[]) => $`${bin} ${args}`.env(env).cwd(dir).quiet().nothrow();

    // --- Step 1: Setup for Claude and Cursor ---

    const r1 = await run(["setup", "--claude", "--hooks"]);
    if (r1.exitCode !== 0) {
      console.log("  FAIL: `thatch setup --claude` exited non-zero");
      return "FAIL";
    }
    const r2 = await run(["setup", "--cursor"]);
    if (r2.exitCode !== 0) {
      console.log("  FAIL: `thatch setup --cursor` exited non-zero");
      return "FAIL";
    }

    // --- Step 2: Skill counts (43 for Claude/Cursor, 44 for opencode) ---

    // Claude skills dir: 44 entries - the 43 shared skills (coordinator
    // included) plus the repo's tracked thatch-plugin-qa skill.
    const claudeSkillsDir = join(dir, ".claude", "skills");
    if (!existsSync(claudeSkillsDir)) {
      console.log("  FAIL: Claude skills dir not created in the repo");
      return "FAIL";
    }
    const claudeSkills = readdirSync(claudeSkillsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() || d.isSymbolicLink())
      .map((d) => d.name)
      .filter((n) => n.startsWith("thatch-"));
    if (claudeSkills.length !== 44) {
      console.log(`  FAIL: Claude skills count is ${claudeSkills.length}, expected 44`);
      return "FAIL";
    }
    if (!claudeSkills.includes("thatch-code-review")) {
      console.log("  FAIL: thatch-code-review coordinator should be installed for Claude (it is SHARED - flat dispatch works)");
      return "FAIL";
    }

    // Cursor skills dir: 43 entries - the shared skills, coordinator included.
    const cursorSkillsDir = join(dir, ".cursor", "skills");
    if (!existsSync(cursorSkillsDir)) {
      console.log("  FAIL: Cursor skills dir not created in the repo");
      return "FAIL";
    }
    const cursorSkills = readdirSync(cursorSkillsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() || d.isSymbolicLink())
      .map((d) => d.name)
      .filter((n) => n.startsWith("thatch-"));
    if (cursorSkills.length !== 43) {
      console.log(`  FAIL: Cursor skills count is ${cursorSkills.length}, expected 43`);
      return "FAIL";
    }
    if (!cursorSkills.includes("thatch-code-review")) {
      console.log("  FAIL: thatch-code-review coordinator should be installed for Cursor (it is SHARED - flat dispatch works)");
      return "FAIL";
    }

    // opencode: pre-populated by ensureMaster as a COPY of the real opencode
    // config's skills (the plugin installed them there outside QA; no
    // opencode session runs inside this use case to converge the fixture).
    // So the honest assertion is COPY FIDELITY against the real config -
    // not a hardcoded total: the real config can lag this checkout (a new
    // skill reaches it only when the user's plugin installs it), and a
    // hardcoded floor would silently depend on the developer's machine
    // having installed the newest skill. The repo-side install counts are
    // covered by setup.test.ts (unit contract) and uc-060. In CI (no
    // opencode installed) the fixture dir never exists - skip the leg.
    const opencodeSkillsDir = join(dir, "config", "opencode", "skills");
    if (existsSync(opencodeSkillsDir)) {
      const opencodeSkills = readdirSync(opencodeSkillsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() || d.isSymbolicLink())
        .map((d) => d.name)
        .filter((n) => n.startsWith("thatch-"));
      const realSkillsDir = join(process.env.HOME ?? "", ".config", "opencode", "skills");
      const realSkills = existsSync(realSkillsDir)
        ? readdirSync(realSkillsDir, { withFileTypes: true })
            .filter((d) => d.isDirectory() || d.isSymbolicLink())
            .map((d) => d.name)
            .filter((n) => n.startsWith("thatch-"))
        : [];
      if (opencodeSkills.length !== realSkills.length) {
        console.log(
          `  FAIL: opencode skills count is ${opencodeSkills.length}, but the real config the fixture was copied from holds ${realSkills.length}`,
        );
        return "FAIL";
      }
      if (realSkills.includes("thatch-code-review") && !opencodeSkills.includes("thatch-code-review")) {
        console.log("  FAIL: thatch-code-review present in the real config but missing from the fixture copy");
        return "FAIL";
      }
    }

    // --- Step 3: Introduce drift ---

    const driftSkillName = "thatch-fact-extractor";
    const driftSkillPath = join(claudeSkillsDir, driftSkillName, "SKILL.md");
    if (!existsSync(driftSkillPath)) {
      console.log(`  FAIL: ${driftSkillName}/SKILL.md not found`);
      return "FAIL";
    }
    const canonicalContent = readFileSync(driftSkillPath, "utf8");

    // Save an unrelated skill's content to verify it's untouched after re-run.
    const otherSkillPath = join(claudeSkillsDir, "thatch-dedup-classifier", "SKILL.md");
    const otherBefore = readFileSync(otherSkillPath, "utf8");

    const driftedContent = "# DRIFTED CONTENT\n\nThis file was edited to introduce drift.\n";
    writeFileSync(driftSkillPath, driftedContent);
    if (readFileSync(driftSkillPath, "utf8") !== driftedContent) {
      console.log("  FAIL: could not write drift to SKILL.md");
      return "FAIL";
    }

    // --- Step 4: Re-run setup (drift recovery) ---

    const r4 = await run(["setup", "--claude", "--hooks"]);

    // Drifted skill should be overwritten with canonical content.
    if (readFileSync(driftSkillPath, "utf8") !== canonicalContent) {
      console.log("  FAIL: drifted SKILL.md was not overwritten with canonical content");
      return "FAIL";
    }

    // The re-run reports the repair: 1 updated, the rest unchanged.
    if (!r4.stdout.toString().includes("1 updated")) {
      console.log("  FAIL: drift-recovery stdout does not report '1 updated'");
      return "FAIL";
    }

    // Unrelated skill file should be untouched.
    if (readFileSync(otherSkillPath, "utf8") !== otherBefore) {
      console.log("  FAIL: unrelated skill file was modified by re-run");
      return "FAIL";
    }

    // --- Step 5: Skills land only in the expected host dirs ---

    // No stray top-level skills/ dir in the worktree, and no user-scope dirs
    // created by the project-local runs.
    if (existsSync(join(dir, "skills"))) {
      console.log("  FAIL: stray skills/ dir found at the repo root");
      return "FAIL";
    }
    if (existsSync(join(env.CLAUDE_CONFIG_DIR, "skills"))) {
      console.log("  FAIL: project-local run created $CLAUDE_CONFIG_DIR/skills");
      return "FAIL";
    }
    if (existsSync(join(env.HOME, ".cursor", "skills"))) {
      console.log("  FAIL: project-local run created ~/.cursor/skills");
      return "FAIL";
    }

    return "PASS";
  },
};

registerUseCase(useCase);
