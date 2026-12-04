import { $ } from "bun";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registerUseCase, type UseCase, type QaContext } from "../runner";

/**
 * UC-005: Setup install (Claude Code and Cursor).
 *
 * Automatable: yes — file presence and shape assertions on `.mcp.json`,
 * `hooks.json`, `CLAUDE.md`/`AGENTS.md` blocks, and the skills directory.
 * `setup.test.ts` already covers the unit contract; this is the end-to-end
 * runbook version.
 */

const useCase: UseCase = {
  name: "UC-005-setup-install",
  preconditions: [
    "- Thatch installed and `bun` on PATH",
    "- Target config dirs writable (`$XDG_CONFIG_HOME`, `$CLAUDE_CONFIG_DIR`, `~/.cursor`)",
  ].join("\n"),
  steps: [
    "1. From a project root: `thatch setup --claude --local`",
    "2. From the same project root: `thatch setup --cursor --local`",
    "3. Repeat both commands (re-run idempotence and drift recovery)",
    "4. Add a non-thatch hook to `.claude/settings.json` and `.cursor/hooks.json`,",
    "   then re-run setup",
    "5. From elsewhere: `thatch setup --cursor --global`, then `thatch setup --claude --hooks --global`",
    "6. From the project root: plain `thatch setup --claude` (the plugin-regime default)",
    "7. `thatch setup --claude --dev`, then the deprecated `--plugin` alias, then the refusals (`--dev --hooks`, `--plugin --skills-only`)",
  ].join("\n"),
  expected: [
    '- `--claude` project-local writes `.mcp.json` (`mcpServers.thatch`, stdio + `["mcp"]`),',
    "  appends a thatch block to `CLAUDE.md` bracketed by start/end markers (replaced, not",
    "  duplicated, on re-run), writes `.claude/settings.json` hooks (`SessionStart` -> `thatch reminder`,",
    "  `PostToolBatch` -> `thatch buffer-batch`, `UserPromptSubmit` -> `thatch flush-tools`), and installs",
    "  `thatch flush-tools --json`; and installs 43 shared skills (the code-review coordinator included - it is SHARED) to the repo's `.claude/skills/` - the directory holds 44 entries, the shared set plus the repo's tracked `thatch-plugin-qa` skill.",
    "- `--cursor` project-local writes `.cursor/mcp.json`, appends to `AGENTS.md`, writes",
    "  `.cursor/hooks.json` in the **flat format** (`{version:1, hooks:{...}}`): `sessionStart` ->",
    "  `thatch reminder --json`, `postToolUse` -> `thatch buffer-tool`, `beforeSubmitPrompt` ->",
    "  `thatch flush-tools --json`; and installs 43 shared skills to the repo's `.cursor/skills/`.",
    "- Setup reports where skills were installed plus per-run counts",
    "  (added / updated / removed / unchanged). A fresh install prints `43 added`; a re-run",
    "  prints `43 unchanged` and identical file contents.",
    "- When the opposite scope holds thatch skills (e.g. user-scope copies left over from an",
    "  older setup), setup prints a note naming that directory and leaves the copies alone.",
    "- Re-run is idempotent: instructions are not duplicated, thatch hooks are replaced (not appended),",
    "  and non-thatch hooks are preserved. A legacy `thatch echo` hook is replaced with `flush-tools`.",
    "- `--global` (Claude) writes `~/.claude/CLAUDE.md` + `~/.claude/settings.json` + skills to",
    "  `$CLAUDE_CONFIG_DIR/skills/` but **no project `.mcp.json`** — it registers the MCP server",
    "  via `claude mcp add --scope user` itself (falling back to printing that command when the",
    "  claude CLI is missing or fails). `--global` (Cursor) writes `~/.cursor/mcp.json`,",
    "  `~/.cursor/AGENTS.md`, `~/.cursor/hooks.json`, `~/.cursor/skills/`.",
    "- Plain `thatch setup --claude` installs the PLUGIN regime (the default inversion) and",
    "  runs the deactivation sweep (no `.mcp.json` entry, no settings hooks survive).",
    "- `--dev` forces the plugin regime with the installed-claude version gate skipped (pinning",
    "  identical to the default); the deprecated `--plugin` alias runs the same path and prints a",
    "  one-line redirect on stderr. `--dev --hooks` and `--plugin --skills-only` both refuse with",
    "  the `--dev` naming.",
  ].join("\n"),

  async run(ctx: QaContext) {
    const bin = `${ctx.repoRoot}/bin/thatch`;
    const env = ctx.env;
    const dir = ctx.dir;
    const run = (args: string[]) => $`${bin} ${args}`.env(env).cwd(dir).quiet().nothrow();

    // --- Step 1: thatch setup --claude --local (project-local) ---

    const r1 = await run(["setup", "--claude", "--hooks", "--local"]);
    if (r1.exitCode !== 0) {
      console.log("  FAIL: `thatch setup --claude --local` exited non-zero");
      console.log(`  stderr: ${r1.stderr.toString()}`);
      return "FAIL";
    }

    // .mcp.json — mcpServers.thatch, type stdio, args ["mcp"]
    const mcpPath = join(dir, ".mcp.json");
    if (!existsSync(mcpPath)) {
      console.log("  FAIL: .mcp.json not written");
      return "FAIL";
    }
    const mcp = JSON.parse(readFileSync(mcpPath, "utf8"));
    if (!mcp.mcpServers?.thatch) {
      console.log("  FAIL: .mcp.json missing mcpServers.thatch");
      return "FAIL";
    }
    if (mcp.mcpServers.thatch.type !== "stdio") {
      console.log(`  FAIL: .mcp.json thatch type is "${mcp.mcpServers.thatch.type}", expected "stdio"`);
      return "FAIL";
    }
    if (!Array.isArray(mcp.mcpServers.thatch.args) || !mcp.mcpServers.thatch.args.includes("mcp")) {
      console.log('  FAIL: .mcp.json thatch args missing "mcp"');
      return "FAIL";
    }

    // CLAUDE.md — thatch instructions block
    const claudeMdPath = join(dir, "CLAUDE.md");
    if (!existsSync(claudeMdPath)) {
      console.log("  FAIL: CLAUDE.md not written");
      return "FAIL";
    }
    if (!readFileSync(claudeMdPath, "utf8").includes("# Persistence")) {
      console.log("  FAIL: CLAUDE.md missing thatch instructions block");
      return "FAIL";
    }

    // .claude/settings.json — SessionStart, PostToolBatch, UserPromptSubmit hooks
    const settingsPath = join(dir, ".claude", "settings.json");
    if (!existsSync(settingsPath)) {
      console.log("  FAIL: .claude/settings.json not written");
      return "FAIL";
    }
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    const hooks = settings.hooks ?? {};
    const findHook = (event: string, frag: string): boolean =>
      hooks[event]?.some((g: any) => g.hooks?.some((h: any) => h.command?.includes(frag)));
    if (!findHook("SessionStart", "thatch reminder")) {
      console.log("  FAIL: settings.json missing SessionStart -> thatch reminder");
      return "FAIL";
    }
    if (!findHook("PostToolBatch", "thatch buffer-batch")) {
      console.log("  FAIL: settings.json missing PostToolBatch -> thatch buffer-batch");
      return "FAIL";
    }
    if (!findHook("UserPromptSubmit", "thatch flush-tools")) {
      console.log("  FAIL: settings.json missing UserPromptSubmit -> thatch flush-tools");
      return "FAIL";
    }

    // Claude skills dir: 44 entries - the 43 shared skills (coordinator
    // included) plus the repo's tracked thatch-plugin-qa skill.
    const claudeSkillsDir = join(dir, ".claude", "skills");
    if (!existsSync(claudeSkillsDir)) {
      console.log("  FAIL: Claude skills dir not created in the repo");
      return "FAIL";
    }
    const claudeSkillNames = readdirSync(claudeSkillsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() || d.isSymbolicLink())
      .map((d) => d.name)
      .filter((n) => n.startsWith("thatch-"));
    if (claudeSkillNames.length !== 44) {
      console.log(`  FAIL: Claude skills count is ${claudeSkillNames.length}, expected 44`);
      return "FAIL";
    }
    if (!claudeSkillNames.includes("thatch-code-review")) {
      console.log("  FAIL: thatch-code-review coordinator should be installed for Claude (it is SHARED - flat dispatch works)");
      return "FAIL";
    }

    // Reporting: stdout names the skills dir and the install counts.
    const out1 = r1.stdout.toString();
    if (!out1.includes(claudeSkillsDir)) {
      console.log("  FAIL: setup stdout does not name the Claude skills dir");
      return "FAIL";
    }
    if (!out1.includes("43 added")) {
      console.log("  FAIL: setup stdout does not report '43 added' on fresh install");
      return "FAIL";
    }
    // A project-local run must not create user-scoped skills.
    if (existsSync(join(env.CLAUDE_CONFIG_DIR, "skills"))) {
      console.log("  FAIL: project-local run created $CLAUDE_CONFIG_DIR/skills");
      return "FAIL";
    }

    // --- Step 2: thatch setup --cursor --local (project-local) ---

    const r2 = await run(["setup", "--cursor", "--local"]);
    if (r2.exitCode !== 0) {
      console.log("  FAIL: `thatch setup --cursor --local` exited non-zero");
      console.log(`  stderr: ${r2.stderr.toString()}`);
      return "FAIL";
    }

    // .cursor/mcp.json
    const cursorMcpPath = join(dir, ".cursor", "mcp.json");
    if (!existsSync(cursorMcpPath)) {
      console.log("  FAIL: .cursor/mcp.json not written");
      return "FAIL";
    }
    if (!JSON.parse(readFileSync(cursorMcpPath, "utf8")).mcpServers?.thatch) {
      console.log("  FAIL: .cursor/mcp.json missing mcpServers.thatch");
      return "FAIL";
    }

    // AGENTS.md
    const agentsMdPath = join(dir, "AGENTS.md");
    if (!existsSync(agentsMdPath)) {
      console.log("  FAIL: AGENTS.md not written");
      return "FAIL";
    }
    if (!readFileSync(agentsMdPath, "utf8").includes("# Persistence")) {
      console.log("  FAIL: AGENTS.md missing thatch instructions block");
      return "FAIL";
    }

    // .cursor/hooks.json — flat format: {version:1, hooks:{...}}
    const cursorHooksPath = join(dir, ".cursor", "hooks.json");
    if (!existsSync(cursorHooksPath)) {
      console.log("  FAIL: .cursor/hooks.json not written");
      return "FAIL";
    }
    const cursorHooks = JSON.parse(readFileSync(cursorHooksPath, "utf8"));
    if (cursorHooks.version !== 1) {
      console.log(`  FAIL: hooks.json version is ${cursorHooks.version}, expected 1`);
      return "FAIL";
    }
    const findCursorHook = (event: string, frag: string): boolean =>
      cursorHooks.hooks?.[event]?.some((e: any) => e.command?.includes(frag));
    if (!findCursorHook("sessionStart", "thatch reminder --json")) {
      console.log("  FAIL: hooks.json missing sessionStart -> thatch reminder --json");
      return "FAIL";
    }
    if (!findCursorHook("postToolUse", "thatch buffer-tool")) {
      console.log("  FAIL: hooks.json missing postToolUse -> thatch buffer-tool");
      return "FAIL";
    }
    if (!findCursorHook("beforeSubmitPrompt", "thatch flush-tools --json")) {
      console.log("  FAIL: hooks.json missing beforeSubmitPrompt -> thatch flush-tools --json");
      return "FAIL";
    }

    // Cursor skills dir: 43 entries - the shared skills, coordinator included.
    const cursorSkillsDir = join(dir, ".cursor", "skills");
    if (!existsSync(cursorSkillsDir)) {
      console.log("  FAIL: Cursor skills dir not created in the repo");
      return "FAIL";
    }
    const cursorSkillNames = readdirSync(cursorSkillsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() || d.isSymbolicLink())
      .map((d) => d.name)
      .filter((n) => n.startsWith("thatch-"));
    if (cursorSkillNames.length !== 43) {
      console.log(`  FAIL: Cursor skills count is ${cursorSkillNames.length}, expected 43`);
      return "FAIL";
    }
    if (!cursorSkillNames.includes("thatch-code-review")) {
      console.log("  FAIL: thatch-code-review coordinator should be installed for Cursor (it is SHARED - flat dispatch works)");
      return "FAIL";
    }
    const out2 = r2.stdout.toString();
    if (!out2.includes(cursorSkillsDir)) {
      console.log("  FAIL: setup stdout does not name the Cursor skills dir");
      return "FAIL";
    }
    if (!out2.includes("43 added")) {
      console.log("  FAIL: setup stdout does not report '43 added' on fresh install");
      return "FAIL";
    }
    // A project-local run must not create user-scoped skills.
    if (existsSync(join(env.HOME, ".cursor", "skills"))) {
      console.log("  FAIL: project-local run created ~/.cursor/skills");
      return "FAIL";
    }

    // --- Step 3: Idempotence — re-run should produce identical files ---

    const claudeMdBefore = readFileSync(claudeMdPath, "utf8");
    const agentsMdBefore = readFileSync(agentsMdPath, "utf8");
    const settingsBefore = readFileSync(settingsPath, "utf8");
    const cursorHooksBefore = readFileSync(cursorHooksPath, "utf8");

    const r3c = await run(["setup", "--claude", "--hooks"]);
    const r3x = await run(["setup", "--cursor"]);

    if (readFileSync(claudeMdPath, "utf8") !== claudeMdBefore) {
      console.log("  FAIL: CLAUDE.md changed on re-run (not idempotent)");
      return "FAIL";
    }
    if (readFileSync(agentsMdPath, "utf8") !== agentsMdBefore) {
      console.log("  FAIL: AGENTS.md changed on re-run (not idempotent)");
      return "FAIL";
    }
    if (readFileSync(settingsPath, "utf8") !== settingsBefore) {
      console.log("  FAIL: .claude/settings.json changed on re-run (not idempotent)");
      return "FAIL";
    }
    if (readFileSync(cursorHooksPath, "utf8") !== cursorHooksBefore) {
      console.log("  FAIL: .cursor/hooks.json changed on re-run (not idempotent)");
      return "FAIL";
    }

    // Reporting: a no-op re-run reports every skill as unchanged.
    if (!r3c.stdout.toString().includes("43 unchanged")) {
      console.log("  FAIL: re-run stdout does not report '43 unchanged' for Claude (the report counts the install set; the repo-local QA skill is not in it)");
      return "FAIL";
    }
    if (!r3x.stdout.toString().includes("43 unchanged")) {
      console.log("  FAIL: re-run stdout does not report '43 unchanged' for Cursor");
      return "FAIL";
    }

    // --- Step 4: Non-thatch hooks preserved on re-run ---

    // Inject a non-thatch hook into Claude settings.json.
    // Use a name that does NOT contain the substring "thatch" — the hook
    // replacement filters by command.includes("thatch").
    const settingsParsed = JSON.parse(readFileSync(settingsPath, "utf8"));
    settingsParsed.hooks.SessionStart.push({
      hooks: [{ type: "command", command: "echo external-hook" }],
    });
    writeFileSync(settingsPath, JSON.stringify(settingsParsed, null, 2) + "\n");

    // Inject a non-thatch hook into Cursor hooks.json.
    const cursorHooksParsed = JSON.parse(readFileSync(cursorHooksPath, "utf8"));
    cursorHooksParsed.hooks.sessionStart.push({ command: "echo external-hook" });
    writeFileSync(cursorHooksPath, JSON.stringify(cursorHooksParsed, null, 2) + "\n");

    await run(["setup", "--claude", "--hooks"]);
    await run(["setup", "--cursor"]);

    // Non-thatch hooks should survive.
    const settingsAfter = JSON.parse(readFileSync(settingsPath, "utf8"));
    if (!settingsAfter.hooks.SessionStart?.some(
      (g: any) => g.hooks?.some((h: any) => h.command?.includes("external-hook")),
    )) {
      console.log("  FAIL: non-thatch hook not preserved in .claude/settings.json");
      return "FAIL";
    }
    const cursorHooksAfter = JSON.parse(readFileSync(cursorHooksPath, "utf8"));
    if (!cursorHooksAfter.hooks.sessionStart?.some(
      (e: any) => e.command?.includes("external-hook"),
    )) {
      console.log("  FAIL: non-thatch hook not preserved in .cursor/hooks.json");
      return "FAIL";
    }

    // Thatch hooks should still be present (replaced, not lost).
    if (!settingsAfter.hooks.SessionStart?.some(
      (g: any) => g.hooks?.some((h: any) => h.command?.includes("thatch reminder")),
    )) {
      console.log("  FAIL: thatch hook missing from .claude/settings.json after re-run with non-thatch hook");
      return "FAIL";
    }
    if (!cursorHooksAfter.hooks.sessionStart?.some(
      (e: any) => e.command?.includes("thatch reminder --json"),
    )) {
      console.log("  FAIL: thatch hook missing from .cursor/hooks.json after re-run with non-thatch hook");
      return "FAIL";
    }

    // --- Step 5: --global mode ---

    // Claude --global: writes to config dir, no project .mcp.json, prints mcp add command.
    const claudeGlobal = await run(["setup", "--claude", "--hooks", "--global"]);
    if (claudeGlobal.exitCode !== 0) {
      console.log("  FAIL: `thatch setup --claude --hooks --global` exited non-zero");
      return "FAIL";
    }
    if (!existsSync(join(env.CLAUDE_CONFIG_DIR, "CLAUDE.md"))) {
      console.log("  FAIL: global CLAUDE.md not written to config dir");
      return "FAIL";
    }
    if (!existsSync(join(env.CLAUDE_CONFIG_DIR, "settings.json"))) {
      console.log("  FAIL: global settings.json not written to config dir");
      return "FAIL";
    }
    // Global MCP registration: setup runs `claude mcp add --scope user` on
    // the user's behalf. When a claude CLI is on PATH it registers (or
    // reports an existing registration); otherwise it falls back to
    // printing the manual command. Either way the user learns the state.
    const globalOut = claudeGlobal.stdout.toString();
    if (!globalOut.includes("MCP server:") && !globalOut.includes("claude mcp add --scope user")) {
      console.log("  FAIL: --global (Claude) should register the MCP server or print the manual command");
      return "FAIL";
    }
    // Global skills land in the config dir, and the run reports them there.
    const claudeGlobalSkills = join(env.CLAUDE_CONFIG_DIR, "skills");
    if (!existsSync(claudeGlobalSkills)) {
      console.log("  FAIL: global run did not create $CLAUDE_CONFIG_DIR/skills");
      return "FAIL";
    }
    if (!claudeGlobal.stdout.toString().includes(claudeGlobalSkills)) {
      console.log("  FAIL: global (Claude) stdout does not name the config-dir skills path");
      return "FAIL";
    }

    // Cursor --global: writes everything to ~/.cursor/.
    const cursorGlobal = await run(["setup", "--cursor", "--global"]);
    if (cursorGlobal.exitCode !== 0) {
      console.log("  FAIL: `thatch setup --cursor --global` exited non-zero");
      return "FAIL";
    }
    for (const [label, path] of [
      ["mcp.json", join(env.HOME, ".cursor", "mcp.json")],
      ["AGENTS.md", join(env.HOME, ".cursor", "AGENTS.md")],
      ["hooks.json", join(env.HOME, ".cursor", "hooks.json")],
      ["skills/", join(env.HOME, ".cursor", "skills")],
    ] as const) {
      if (!existsSync(path)) {
        console.log(`  FAIL: global ~/.cursor/${label} not written`);
        return "FAIL";
      }
    }
    if (!cursorGlobal.stdout.toString().includes(join(env.HOME, ".cursor", "skills"))) {
      console.log("  FAIL: global (Cursor) stdout does not name the ~/.cursor/skills path");
      return "FAIL";
    }

    // --- Step 6: the default inversion (the ship-gate flip) ---
    // Plain `thatch setup --claude` now installs the PLUGIN regime when
    // the installed claude meets the mods floor (2.1.287+) or is absent
    // (the docker sandbox has no claude CLI, so the detection reads
    // absent - the front-door default). --hooks above is the explicit
    // opt-out; this step pins the default AND the deactivation sweep.

    const r6 = await run(["setup", "--claude"]);
    if (r6.exitCode !== 0) {
      console.log("  FAIL: plain `thatch setup --claude` (the plugin default) exited non-zero");
      console.log(`  stderr: ${r6.stderr.toString()}`);
      return "FAIL";
    }
    const out6 = r6.stdout.toString();
    if (!out6.includes("Thatch plugin regime installed")) {
      console.log("  FAIL: plain setup --claude did not install the plugin regime (the default inversion)");
      return "FAIL";
    }
    // The generated plugin: the local-scope plugin dir + manifest.
    if (!existsSync(join(dir, ".claude", "thatch-plugin", ".claude-plugin", "plugin.json"))) {
      console.log("  FAIL: the plugin default did not generate the plugin dir");
      return "FAIL";
    }
    // The deactivation sweep: the hooks regime's writers are REMOVED (the
    // opt-in-must-delete contract - surviving writers would deliver every
    // prompt twice).
    if (!out6.includes("Deactivated:")) {
      console.log("  FAIL: the plugin default's report does not name what it deactivated");
      return "FAIL";
    }
    const mcpAfterPlugin = existsSync(join(dir, ".mcp.json"))
      ? readFileSync(join(dir, ".mcp.json"), "utf8")
      : "";
    if (mcpAfterPlugin.includes("thatch")) {
      console.log("  FAIL: the plugin default left the thatch .mcp.json entry in place (deactivation failed)");
      return "FAIL";
    }
    const settingsAfterPlugin = existsSync(join(dir, ".claude", "settings.json"))
      ? JSON.parse(readFileSync(join(dir, ".claude", "settings.json"), "utf8"))
      : {};
    const thatchHooksLeft = Object.values(settingsAfterPlugin.hooks ?? {}).some(
      (groups: any) => groups?.some((g: any) => g.hooks?.some((h: any) => h.command?.includes("thatch"))),
    );
    if (thatchHooksLeft) {
      console.log("  FAIL: the plugin default left thatch hooks in settings.json (deactivation failed)");
      return "FAIL";
    }

    // --- Step 7: the --dev flag (the renamed --plugin) and its alias ---
    // --dev forces the plugin regime with the version gate skipped; the
    // deprecated --plugin alias maps to it with a stderr redirect. The
    // refusals carry over under the new name.

    const r7 = await run(["setup", "--claude", "--dev"]);
    if (r7.exitCode !== 0 || !r7.stdout.toString().includes("Thatch plugin regime installed")) {
      console.log(`  FAIL: setup --claude --dev did not install the plugin regime:\n${r7.stdout.toString()}\n${r7.stderr.toString()}`);
      return "FAIL";
    }
    const r8 = await run(["setup", "--claude", "--plugin"]);
    if (r8.exitCode !== 0 || !r8.stdout.toString().includes("Thatch plugin regime installed")) {
      console.log(`  FAIL: the deprecated --plugin alias did not run the --dev path:\n${r8.stdout.toString()}\n${r8.stderr.toString()}`);
      return "FAIL";
    }
    if (!r8.stderr.toString().includes("--plugin is deprecated; use --dev")) {
      console.log("  FAIL: the --plugin alias did not print the deprecation redirect on stderr");
      return "FAIL";
    }
    const r9 = await run(["setup", "--claude", "--dev", "--hooks"]);
    if (r9.exitCode === 0 || !r9.stderr.toString().includes("Choose one regime: --dev or --hooks.")) {
      console.log(`  FAIL: --dev + --hooks must refuse (exit 1) with the new flag name:\n${r9.stderr.toString()}`);
      return "FAIL";
    }
    const r10 = await run(["setup", "--claude", "--plugin", "--skills-only"]);
    if (r10.exitCode === 0 || !r10.stderr.toString().includes("--dev and --hooks are full-install regime selectors")) {
      console.log(`  FAIL: the alias must hit the narrowing-flags refusal (exit 1) under the new name:\n${r10.stderr.toString()}`);
      return "FAIL";
    }

    return "PASS";
  },
};

registerUseCase(useCase);
