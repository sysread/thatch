/**
 * The setup command: installs config, instructions, hooks, skills, and
 * commands for a host (Claude Code / Cursor) or an explicit directory.
 * Was a case of bin/thatch's switch before the registry replaced it.
 */
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { setupClaudeCode, setupClaudePluginRegime, setupCursor, setupSkillsOnly, registerClaudeMcpServer, thatchMcpServerEntry, claudeVersionSupportsMods, claudeVersionOutput, type OtherScopeSkills } from "../../setup";
import { writeRegimeMarker, readRegimeMarker, clearRegimeMarker } from "../../version-check";
import { installSkills, type InstallReport } from "../../skills";
import { installCommandsToDir, opencodeCommandDefs } from "../../commands";
import { maintainStableCliSymlink, stableCliPaths, offerCliPathLink, isRootOwned } from "../../cli-bin";
import { projectDir } from "../context";
import { which } from "../../runtime-ops";
import type { Subcommand } from "../types";

// The real interactive ask for the PATH-link offer: one readline interface
// over the setup process's own stdin/stdout, closed by the caller when the
// offer is done. The offer runs from the user's terminal, so the answers
// come from a real interactive session.
function askOverStdio(): { ask: (prompt: string) => Promise<string>; close: () => void } {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return { ask: (prompt) => rl.question(prompt), close: () => rl.close() };
}

// Verification runs the linked binary itself: a passing --version means the
// launcher found a capable runtime (node >= 22.13 or bun >= 1.4.2) on the
// user's PATH, which is the whole point of the link.
function verifyThatchVersion(linkPath: string): string | null {
  const res = spawnSync(linkPath, ["--version"], { encoding: "utf8", timeout: 30_000 });
  return res.status === 0 ? (res.stdout ?? "").trim() : null;
}

export const setup: Subcommand = {
  name: "setup",
  summary: "Install thatch into Claude Code or Cursor (config, instructions, hooks, skills)",
  usage: () => ({
    synopsis: "thatch setup --claude [--dev|--hooks] [--cursor] [--local|--global] [--skills-only [dir]]",
    flags: [
      { long: "--claude", short: null, description: "Set up Claude Code." },
      { long: "--cursor", short: null, description: "Set up Cursor." },
      { long: "--local", short: null, description: "Project-local scope; the default." },
      { long: "--global", short: null, description: "User-global scope." },
      { long: "--skills-only", short: null, description: "Refresh just the skill files. With an explicit directory, installs the skills into that directory (no host flag needed)." },
      { long: "--commands-only", short: null, description: "Install the command files into <dir>/thatch/ for any harness: complete command files, no host flag needed. --global is rejected; name a directory instead." },
      { long: "--mcp-json", short: null, description: "Print the MCP server config as JSON on stdout. Can be combined with other setup flags; when set, nothing is written to disk and stdout carries only the JSON." },
      { long: "--dev", short: null, description: "Force the plugin regime (thatch installed as a Claude Code plugin rather than hooks) for dev/QA: skips the installed-claude minimum-version check that a default run applies. Use it to test against an old claude, or none on PATH. Both modes record the generating checkout's paths. Requires --claude; cannot combine with --hooks, --skills-only, --mcp-json, or --commands-only." },
      { long: "--hooks", short: null, description: "Install the hooks regime (a standalone MCP server plus settings hooks) instead of the plugin: for Claude Code older than 2.1.287 or enterprise policies that disable mods (Claude Code's name for plugins). Requires --claude; cannot combine with --dev, --skills-only, --mcp-json, or --commands-only." },
    ],
    notes: [
      "`--plugin` is a deprecated alias for `--dev`: the same forced plugin-regime run, with a one-line notice printed on stderr. It will be removed in a future release.",
    ],
  }),
  async run(args, ctx) {
    const isGlobal = args.includes("--global");
    // --local is the default scope; accepted explicitly so the flag the
    // user types always matches what the command does.
    const isLocal = args.includes("--local");
    const isClaude = args.includes("--claude");
    const isCursor = args.includes("--cursor");
    // --skills-only narrows the run to the skill install: same host and
    // scope rules, but MCP config, instructions, hooks, and commands are
    // left untouched. With an explicit directory it instead installs into
    // that directory for any harness that reads a skills dir: host and
    // scope selection does not apply. A host flag (--claude, --cursor) or
    // --local only names a default skills location, and the directory
    // replaces it, so the flag is ignored with a note. --global claims a
    // scope the explicit directory cannot have, so it is refused.
    const skillsOnlyIdx = args.indexOf("--skills-only");
    const skillsOnlyEq = args.find((a) => a.startsWith("--skills-only="));
    const skillsOnly = skillsOnlyIdx !== -1 || skillsOnlyEq !== undefined;
    // The directory value is parsed by hand (not flagValue) because the
    // bare flag is meaningful, same as --stale. The --skills-only=<dir>
    // form is honored too; a token starting with -- is always a sibling
    // flag, never the directory.
    const eqValue = skillsOnlyEq?.slice("--skills-only=".length);
    const bareNext = skillsOnlyIdx !== -1 ? args[skillsOnlyIdx + 1] : undefined;
    const skillsTarget = eqValue || (bareNext && !bareNext.startsWith("--") ? bareNext : null);
    const customSkillsDir = skillsTarget ? resolve(process.cwd(), skillsTarget) : null;
    // --mcp-json prints the MCP server entry as JSON on stdout for hosts
    // thatch does not configure itself. It writes nothing and the entry
    // itself is host-agnostic, so it needs no host flag: it is valid
    // alone and can be combined with any other setup run.
    const mcpJson = args.includes("--mcp-json");
    // When --mcp-json is set, stdout carries only the JSON so scripts can
    // pipe it; human-readable output goes to stderr. Error paths keep
    // console.error in both modes: errors are never stdout data.
    const say = mcpJson ? console.error : console.log;

    if (isGlobal && isLocal) {
      console.error("Choose one scope: --local or --global.");
      process.exit(1);
    }
    if (customSkillsDir && isGlobal) {
      console.error("A directory passed to --skills-only cannot be combined with --global.");
      process.exit(1);
    }
    // --commands-only <dir>: install the command files into <dir>/thatch/ for
    // any harness that reads a commands dir (the steal-them path: the files
    // are complete, formal command documents). Directory form only - the
    // host setup paths already sync commands in their full runs.
    const commandsOnlyEq = args.find((a) => a.startsWith("--commands-only="));
    const commandsOnlyIdx = args.indexOf("--commands-only");
    const commandsTarget = commandsOnlyEq?.slice("--commands-only=".length) ?? (commandsOnlyIdx !== -1 && args[commandsOnlyIdx + 1] && !args[commandsOnlyIdx + 1].startsWith("--") ? args[commandsOnlyIdx + 1] : undefined);
    const commandsOnly = commandsOnlyIdx !== -1 || commandsOnlyEq !== undefined;
    if (commandsOnly && !commandsTarget) {
      console.error("--commands-only needs a directory: thatch setup --commands-only <dir>");
      process.exit(1);
    }
    if (commandsOnly && isGlobal) {
      console.error("A directory passed to --commands-only cannot be combined with --global.");
      process.exit(1);
    }
    const customCommandsDir = commandsTarget ? resolve(process.cwd(), commandsTarget) : null;
    if (skillsOnly && !customSkillsDir && !isClaude && !isCursor) {
      console.error("Specify at least one host: --claude and/or --cursor, or give --skills-only a directory.");
      console.error("Usage: thatch setup --claude [--cursor] [--local|--global] [--skills-only [dir]] [--mcp-json]");
      process.exit(1);
    }
    if (!skillsOnly && !mcpJson && !isClaude && !isCursor && !customCommandsDir) {
      console.error("Specify at least one host: --claude and/or --cursor.");
      console.error("Usage: thatch setup --claude [--cursor] [--local|--global] [--skills-only [dir]] [--mcp-json]");
      process.exit(1);
    }
    // THE REGIME FLAGS (the ship-gate default inversion): plain
    // `thatch setup --claude` installs the PLUGIN regime on current
    // Claude Code (2.1.287+, the mods floor - detected from the
    // installed claude); --hooks is the explicit opt-out (pre-mods
    // builds, enterprise policies that disable mods); --dev forces the
    // plugin regime with the version gate SKIPPED - the QA/dev path
    // where the installed claude must not decide (testing against an
    // old claude, or none on PATH). Pinning is identical under the
    // default and --dev: both record the generating checkout's paths.
    // Both flags are full-install regime selectors: they require
    // --claude and refuse the narrowing flags (--skills-only,
    // --mcp-json, --commands-only install no regime, so the DEFAULT
    // never fires under them either).
    const hooksFlag = args.includes("--hooks");
    // The deprecated --plugin alias maps to --dev before any check, so
    // every refusal and behavior carries over unchanged; the redirect
    // line keeps existing QA instructions and muscle memory working
    // while they migrate.
    const deprecatedPluginFlag = args.includes("--plugin") && !args.includes("--dev");
    if (deprecatedPluginFlag) {
      console.error("[thatch] --plugin is deprecated; use --dev (the same force-the-plugin-regime run). The alias will be removed in a future release.");
    }
    const devFlag = args.includes("--dev") || deprecatedPluginFlag;
    if (hooksFlag && devFlag) {
      console.error("Choose one regime: --dev or --hooks.");
      process.exit(1);
    }
    if (devFlag && !isClaude) {
      console.error("--dev requires --claude (the plugin regime is Claude Code-only; Cursor has no mods).");
      process.exit(1);
    }
    if (hooksFlag && !isClaude) {
      console.error("--hooks requires --claude (the hook regime is Claude Code's settings hooks; use plain `thatch setup --cursor` for Cursor).");
      process.exit(1);
    }
    if ((devFlag || hooksFlag) && (skillsOnly || mcpJson || customCommandsDir)) {
      console.error("--dev and --hooks are full-install regime selectors and cannot combine with --skills-only, --mcp-json, or --commands-only.");
      process.exit(1);
    }
    // The resolution - FULL installs only. An absent or unparseable
    // claude reads as current (the front door; thatch doctor and the
    // bundled server's staleness warning are the safety nets that name
    // --hooks).
    let pluginRegime = false;
    let oldClaudeDefaultedToHooks = false;
    if (!skillsOnly && !mcpJson && !customCommandsDir && isClaude) {
      if (devFlag) pluginRegime = true;
      else if (!hooksFlag) {
        pluginRegime = claudeVersionSupportsMods(claudeVersionOutput());
        if (!pluginRegime) oldClaudeDefaultedToHooks = true;
      }
    }

    // Resolve the thatch binary path for hooks and MCP config.
    // If `thatch` is on PATH (npm global install, opencode plugin install),
    // use the bare name - it survives updates and works across machines.
    // If not on PATH (local dev checkout), use the absolute path to this script.
    const thatchOnPath = which("thatch");
    const thatchBin = thatchOnPath ?? resolve(process.argv[1] ?? process.execPath);
    const dir = projectDir();
    // The PLUGIN regime pins the CHECKOUT'S OWN binary, never the PATH
    // resolution: the generated mod + instructions come from THIS tree, so
    // the server command must too - a global `thatch` symlink (the
    // PATH-first pick) usually points at a different checkout whose server
    // lacks the plugin-regime feature, and the regime runs mixed-source
    // (every pin dark behind the stage crossing). The fallback regime
    // keeps the PATH-first name: its feature set is the global install's,
    // and a bare name survives updates.

    // THE EAGER STABLE SYMLINK: setup runs the same maintenance a plugin
    // load does, so <configHome>/thatch/bin/thatch exists the moment setup
    // finishes instead of waiting for the first plugin load. Idempotent,
    // best effort like the load path; no cached candidate means nothing is
    // created. --mcp-json is excluded because its contract is that nothing
    // is written to disk.
    const configHome = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
    let stableLinkPath: string | null = null;
    if (!mcpJson) {
      try {
        stableLinkPath = maintainStableCliSymlink(configHome);
      } catch (err) {
        console.error(`[thatch] stable CLI symlink maintenance failed: ${err}`);
      }
    }
    // Full-install reports name the link; the narrowed modes
    // (--skills-only, --commands-only) maintain it silently.
    const printCliLink = () => {
      if (stableLinkPath) say(`  CLI link:      ${stableLinkPath}`);
    };

    // Shared reporting: where skills went and what the pass did, so an
    // idempotent re-run still tells the user something true. Closes over
    // `say`, so every setup path follows the --mcp-json stderr routing.
    const printSkills = (result: { skills: InstallReport; otherScopeSkills: OtherScopeSkills | null; global: boolean }) => {
      const { added, updated, removed, unchanged } = result.skills;
      say(`  Skills:        ${result.skills.dir}`);
      say(`                 ${added.length} added, ${updated.length} updated, ${removed.length} removed, ${unchanged.length} unchanged`);
      if (result.otherScopeSkills) {
        const { dir: otherDir, count } = result.otherScopeSkills;
        if (result.global) {
          say(`  Note: ${count} thatch skills exist in ${otherDir} (project scope); --global does not update them.`);
        } else {
          say(`  Note: ${count} thatch skills remain in ${otherDir} (user scope; not updated by this run). Run setup with --global to refresh them, or remove them if this repo now owns its skills.`);
        }
      }
    };

    // A host or scope flag names a default location; an explicit directory
    // replaces it. Keep the run going, but say the flag did nothing.
    if (customSkillsDir && (isClaude || isCursor || isLocal)) {
      say("  Note: host and scope flags have no effect with an explicit skills directory.");
    }
    // Same note when a scope flag names nothing that runs: with no
    // explicit directory and no host flag, the run has nothing to scope,
    // so --local/--global did nothing. A host flag makes the scope real
    // (the install below uses it), so no note in that case. `say` keeps
    // the note off stdout when --mcp-json is set.
    if (!customSkillsDir && !isClaude && !isCursor && mcpJson && (isGlobal || isLocal)) {
      say("  Note: scope flags have no effect with --mcp-json.");
    }

    if (customSkillsDir) {
      // Host-agnostic install: the explicit directory is the only input, so
      // there is no other-scope copy to probe and no host restart note.
      let skills: InstallReport;
      try {
        skills = installSkills(customSkillsDir);
      } catch (err) {
        // installSkills writes each skill file as it goes and does not roll
        // back, so the directory can hold a partial install when we get here.
        console.error(`Error: cannot install skills into ${customSkillsDir}: ${err instanceof Error ? err.message : err}`);
        console.error("Fix the path or permissions and run again; some skill files may already be written.");
        process.exit(1);
      }
      const result = { skills, otherScopeSkills: null, global: false };

      say(`Thatch skills installed to ${customSkillsDir}.`);
      say("");
      printSkills(result);
      say("");
      say(`Point your harness's skills directory at ${customSkillsDir} to pick up the skills.`);
    }

    if (customCommandsDir) {
      // Host-agnostic command install: complete, formal command files into
      // <dir>/thatch/ (the subdirectory preserves the /thatch/ invocation
      // namespace). No other-scope probing and no host restart note - the
      // harness picks the files up on its next command scan.
      let written: string[];
      try {
        written = installCommandsToDir(customCommandsDir);
      } catch (err) {
        console.error(`Error: cannot install commands into ${customCommandsDir}: ${err instanceof Error ? err.message : err}`);
        console.error("Fix the path or permissions and run again; some command files may already be written.");
        process.exit(1);
      }
      say(`Thatch commands installed to ${join(customCommandsDir, "thatch")}.`);
      say(`                 ${written.length} written (${written.length === opencodeCommandDefs().length ? "full set" : "partial"}, the rest were already current)`);
      say("");
      say(`Point your harness's commands directory at ${customCommandsDir} to pick up the commands.`);
    }

    if (isClaude && !customSkillsDir) {
      if (pluginRegime) {
        // The plugin regime's full install: generate the plugin,
        // deactivate the fallback delivery writers, stamp the regime
        // marker (checked by checkSetup and the standalone server), and
        // print the load instruction. Skills still install (Claude Code
        // discovers them from the config-dir skills path the same as
        // before). The checkout's OWN binary is passed, per the pinning
        // note above - never the PATH-resolved thatchBin.
        const result = await setupClaudePluginRegime(resolve(process.argv[1] ?? process.execPath), isGlobal, dir);
        writeRegimeMarker(ctx.dbPath, "plugin");

        say(`Thatch plugin regime installed for Claude Code (${isGlobal ? "global" : "project-local"}).`);
        say("");
        say(`  Plugin dir:    ${result.pluginDir}`);
        printCliLink();
        printSkills(setupSkillsOnly("claude", isGlobal, dir));
        say("");
        for (const d of result.deactivated) say(`  Deactivated:   ${d}`);
        say("");
        say("Load it once (QA):  claude --plugin-dir " + result.pluginDir);
        say("The plugin bundles the MCP server - no `claude mcp add` / .mcp.json entry is needed or wanted in this regime.");
        say("Re-run this command any time to refresh the generated plugin in place.");
      } else if (skillsOnly) {
        const result = setupSkillsOnly("claude", isGlobal, dir);

        say(`Thatch skills updated for Claude Code (${isGlobal ? "global" : "project-local"}).`);
        say("");
        printSkills(result);
        say("");
        say("Restart Claude Code for the changes to take effect.");
      } else {
        if (oldClaudeDefaultedToHooks) {
          say("  Note: the installed Claude Code is older than 2.1.287 (no mods), so the hook regime is installed; the plugin regime needs Claude Code 2.1.287 or newer.");
        }
        // The DOWNGRADE path: a hooks-regime setup under a stale
        // plugin-regime marker would leave contradictory state (the
        // marker says plugin, the fallback hooks just installed, the
        // standalone server says remove the entry setup wrote). Clear
        // the marker + tell the user to uninstall the plugin.
        if (readRegimeMarker(ctx.dbPath) === "plugin") {
          clearRegimeMarker(ctx.dbPath);
          say("  Note: the plugin-regime marker was present and is now cleared. Uninstall the thatch plugin (or stop loading it with --plugin-dir) - running both it and the hook regime delivers every prompt twice.");
        }
        const result = setupClaudeCode(thatchBin, isGlobal, dir);

        say(`Thatch setup complete for Claude Code (${isGlobal ? "global" : "project-local"}).`);
        say("");
        if (result.mcpConfig) {
          say(`  MCP config:    ${result.mcpConfig}`);
        }
        say(`  Instructions:  ${result.claudeMd}`);
        say(`  Hooks:         ${result.settings}`);
        printCliLink();
        printSkills(result);
        if (result.commands.length > 0) {
          say(`  Commands:      ${result.commands.length} written (${result.commands.map((p) => p.split("/").pop()).join(", ")})`);
        }
        say("");
        if (result.mcpAddCommand) {
          // Global setup cannot write ~/.claude.json directly, so run the
          // registration on the user's behalf. Idempotent: an existing
          // registration is left alone; a missing or failing claude CLI
          // falls back to printing the manual command.
          const reg = await registerClaudeMcpServer(thatchBin);
          if (reg.status === "registered") {
            say(`  MCP server:    ${reg.detail}`);
          } else if (reg.status === "already-registered") {
            say(`  MCP server:    already registered (claude mcp get thatch to inspect)`);
          } else {
            say("To register the MCP server globally, run:");
            say(`  ${result.mcpAddCommand}`);
            say(`  (${reg.detail})`);
          }
          say("");
        }
        say("Restart Claude Code for the changes to take effect.");
      }
    }

    if (isCursor && !customSkillsDir) {
      if (skillsOnly) {
        const result = setupSkillsOnly("cursor", isGlobal, dir);

        say("");
        say(`Thatch skills updated for Cursor (${isGlobal ? "global" : "project-local"}).`);
        say("");
        printSkills(result);
        say("");
        say("Restart Cursor for the changes to take effect.");
      } else {
        const result = setupCursor(thatchBin, isGlobal, dir);

        say("");
        say(`Thatch setup complete for Cursor (${isGlobal ? "global" : "project-local"}).`);
        say("");
        say(`  MCP config:    ${result.mcpConfig}`);
        say(`  Instructions:  ${result.agentsMd}`);
        say(`  Hooks:         ${result.hooks}`);
        printCliLink();
        printSkills(result);
        say("");
        say("Restart Cursor for the changes to take effect.");
      }
    }

    // THE PATH-LINK OFFER: after a full install, offer to link the stable
    // CLI onto the user's PATH. setup runs from the user's real terminal,
    // so the offer sees their actual shell PATH (not a stripped host env).
    // Both claude regimes and the cursor full install share this flow. The
    // opencode regime needs none of this: it self-syncs on load and has
    // the in-session /thatch/install-cli command. Without a terminal
    // (scripts, CI, piped runs) the offer is skipped with a one-line hint.
    if ((isClaude || isCursor) && !skillsOnly && !customSkillsDir && !customCommandsDir && !mcpJson) {
      const { linkPath } = stableCliPaths(configHome);
      if (process.stdin.isTTY) {
        const io = askOverStdio();
        try {
          await offerCliPathLink({
            stableLink: linkPath,
            pathEnv: process.env.PATH ?? "",
            home: homedir(),
            whichThatch: () => which("thatch"),
            rootOwned: isRootOwned,
            ask: io.ask,
            say,
            verify: verifyThatchVersion,
          });
        } catch (err) {
          console.error(`[thatch] CLI PATH-link offer failed: ${err instanceof Error ? err.message : err}`);
        } finally {
          io.close();
        }
      } else {
        say(`To put the CLI on your PATH, run /thatch/install-cli in a session, or link ${linkPath} onto your PATH manually.`);
      }
    }

    // The printed entry is deliberately unpinned: the user chooses where to
    // paste it, and one entry may serve many projects. A pinned
    // THATCH_PROJECT_DIR in a global config would force that one project
    // directory on every project sharing the config (see
    // thatchMcpServerEntry). The server instead resolves the project from
    // the project-directory env vars the host sets, or from its spawn cwd
    // (src/mcp.ts projectDir chain).
    // console.log, not say: `say` is the stderr detour, and this JSON is
    // the one output that must stay on stdout when --mcp-json is set.
    if (mcpJson) {
      console.log(JSON.stringify({ mcpServers: { thatch: thatchMcpServerEntry(thatchBin) } }, null, 2));
    }
  },
};
