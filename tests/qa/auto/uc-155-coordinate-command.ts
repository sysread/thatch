import { readFileSync } from "node:fs";
import { join } from "node:path";
import { registerUseCase, type UseCase, type QaContext } from "../runner";

/**
 * UC-155: Coordinate command + skill pair (/thatch/coordinate, the
 * thatch-coordinate skill).
 *
 * Automatable: yes - verifies the shipped pair is wired correctly with no
 * model tokens: the skill is registered in the shared install set and
 * parses as strict YAML, the command renders for opencode and Claude Code
 * as a thin couch of the skill (opener + fallback only, no lifecycle
 * sections), the MCP prompt parity holds, and the load-bearing content -
 * the verbatim opener, the precedence ladder, the host capability ladder,
 * and the thatch-coordination cross-reference - survives rendering. The
 * agent-facing quality of the coordination (does a model actually run a
 * clean mission?) needs a live session - not covered here.
 */
const useCase: UseCase = {
  name: "UC-155-coordinate-command",
  preconditions: [
    "- The repo checked out with artifacts/skills/, artifacts/commands/, and src/ present",
    "- No external services required",
  ].join("\n"),
  steps: [
    "1. Verify the thatch-coordinate skill artifact exists, its frontmatter has name and description (single-quoted, strict-YAML safe), and it carries the mission lifecycle (opener, intake, survey, decompose-and-ask, dispatch ladder, supervise, land, close out) plus the thatch-coordination cross-reference.",
    "2. Verify SHARED_SKILLS registers the skill (it must stand alone for user wrapper commands, so it ships to every host).",
    "3. Verify the coordinate action renders as an opencode command file with the user-message section ($ARGUMENTS), couches the skill, and carries the verbatim opener only in its inline fallback.",
    "4. Verify the Claude Code command set includes coordinate with no MCP tool spellings at all (the command names no tools).",
    "5. Verify host parity: MCP prompts include coordinate (same set as Claude Code).",
    "6. Verify the precedence ladder survives rendering in the skill: default ask, stored preferences may override, project instruction files and live user instructions always win.",
  ].join("\n"),
  expected: [
    "- The skill installs to every host, its frontmatter parses, and the lifecycle is complete.",
    "- /thatch/coordinate exists on opencode and Claude Code, and as an MCP prompt on Cursor.",
    "- The command is a thin couch: the skill carries the lifecycle; the command passes the mission brief and degrades gracefully.",
  ].join("\n"),
  run: async (_ctx: QaContext): Promise<"PASS" | "FAIL"> => {
    const fail = (detail: string): "FAIL" => {
      console.log(`  FAIL: ${detail}`);
      return "FAIL";
    };

    // Step 1: skill artifact exists with clean frontmatter and the
    // lifecycle. The artifact lives in the real repo, not the fixture
    // sandbox: resolve it relative to this file (tests/qa/auto/ is three
    // levels below root).
    const repoRoot = join(import.meta.dir, "..", "..", "..");
    const artifactPath = join(repoRoot, "artifacts", "skills", "thatch-coordinate.md");
    const artifact = readFileSync(artifactPath, "utf8");
    if (!artifact.match(/^---\nname: thatch-coordinate\ndescription: '/)) {
      return fail("skill artifact frontmatter missing or description not single-quoted");
    }
    for (const marker of [
      "This session is now *agentrified*",
      "## Mission intake",
      "## Survey",
      "## Decompose and ask first",
      "## Dispatch",
      "## Supervise",
      "## Land and close out",
      "thatch-coordination",
    ]) {
      if (!artifact.includes(marker)) {
        return fail(`skill artifact missing lifecycle content: ${marker}`);
      }
    }
    if (!artifact.match(/^description: '[^']*'$/m)) {
      return fail("skill description is not a single-quoted YAML scalar (strict-YAML convention)");
    }

    // Step 2: registered in SHARED_SKILLS (ships to every host - the skill
    // must stand alone for user wrapper commands).
    const { SHARED_SKILLS } = await import("../../../src/skills");
    const skill = SHARED_SKILLS.find((s) => s.name === "thatch-coordinate");
    if (!skill) {
      return fail("thatch-coordinate not registered in SHARED_SKILLS");
    }
    if (!skill.content.includes("This session is now *agentrified*")) {
      return fail("registered skill content does not match the artifact body");
    }

    // Step 3: opencode command rendering is a thin couch: the user-message
    // section ($ARGUMENTS), the skill named, the opener only in the
    // fallback, no lifecycle sections.
    const { opencodeCommandDefs, claudeCommandDefs } = await import("../../../src/commands");
    const opencode = opencodeCommandDefs().find((d) => d.name === "coordinate");
    if (!opencode) {
      return fail("coordinate missing from the opencode command set");
    }
    if (!opencode.content.includes("$ARGUMENTS")) {
      return fail("coordinate command lacks the user-message ($ARGUMENTS) section");
    }
    if (!opencode.content.includes("thatch-coordinate")) {
      return fail("coordinate command does not couch the thatch-coordinate skill");
    }
    if (opencode.content.match(/\*agentrified\*/g)?.length !== 1) {
      return fail("coordinate command should carry the verbatim opener exactly once (in the fallback)");
    }
    for (const section of ["## Mission intake", "## Decompose and ask first", "## Supervise"]) {
      if (opencode.content.includes(section)) {
        return fail(`coordinate command leaked the skill's lifecycle section: ${section}`);
      }
    }

    // Step 4: Claude Code set carries it, and the command names no tools -
    // no MCP spelling should appear anywhere in its rendering.
    const claude = claudeCommandDefs().find((d) => d.name === "coordinate");
    if (!claude) {
      return fail("coordinate missing from the Claude Code command set");
    }
    if (claude.content.includes("mcp__thatch__")) {
      return fail("coordinate command names no tools; its Claude rendering must not carry MCP spellings");
    }

    // Step 5: MCP prompt parity (Cursor gets it as a prompt).
    const { compilePrompts } = await import("../../../src/mcp");
    if (![...compilePrompts().keys()].includes("coordinate")) {
      return fail("coordinate missing from the MCP prompt surface");
    }

    // Step 6: the precedence ladder survives rendering in the skill.
    for (const marker of [
      "Default: ask first",
      "Stored preferences may override",
      "win over both",
    ]) {
      if (!artifact.includes(marker)) {
        return fail(`skill artifact missing precedence ladder marker: ${marker}`);
      }
    }

    return "PASS";
  },
};

registerUseCase(useCase);
