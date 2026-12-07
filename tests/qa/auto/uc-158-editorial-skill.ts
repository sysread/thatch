import { $ } from "bun";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { registerUseCase, type UseCase, type QaContext } from "../runner";
import { SHARED_SKILLS } from "../../../src/skills";
import { claudeInstructions, cursorInstructions, systemPrompt } from "../../../src/prompts";

/**
 * UC-158: the thatch-editorial skill is registered, installed, and carries
 * its load-bearing contract.
 *
 * Automatable: everything here is file and prompt-text assertion, no LLM.
 * The editorial skill's whole point is an empty-context reviewer, so its
 * contract lives in what the skill body and the dispatch instructions SAY:
 * the required audience profile, the conditional voice flag, the opencode
 * dispatch that pastes the rules (never a repo-relative path), the MCP-host
 * inline fallback with the memory-background instruction, the verdict
 * triple, the two worked examples, and the source reviewer for behavioral
 * claims (separate from the cold reviewer, runs after the cold read,
 * citation-shaped findings). Also pins the simpler-phrasing complaint
 * ground (audience- and abstraction-conditional). Also pins the no-trigger-steal boundary: the
 * description must not carry the diff-lens phrasing that
 * thatch-review-clarity and thatch-review-no-slop own.
 */

const useCase: UseCase = {
  name: "UC-158-editorial-skill",
  preconditions: [
    "- Bun on PATH (the test runs the repo binary directly)",
  ].join("\n"),
  steps: [
    "1. Run `thatch setup --claude --hooks` and `thatch setup --cursor` in the fixture and verify each host's skills dir contains a `thatch-editorial` directory whose SKILL.md matches the artifact source.",
    "2. Verify the roster: SHARED_SKILLS includes thatch-editorial, and all three host prompt surfaces (opencode systemPrompt, claudeInstructions, cursorInstructions) list it.",
    "3. Parse the frontmatter as strict YAML and assert: name matches, the description is single-quoted in the source, and the diff-lens trigger phrase ('post-implementation review of a branch') is absent.",
    "4. Assert the body carries the contract: the audience-profile gate, the voice-flag conditionality, the paste-the-rules dispatch rule (and the absence of a repo-relative rules path), the MCP-host inline fallback with the memory-background instruction, the verdict triple, both worked examples, the source-reviewer contract (separate from the cold reviewer, after the cold read, citation-shaped findings, unverifiable-is-a-finding), and the simpler-phrasing complaint ground (floor rules as grounds, audience- and abstraction-conditional, not a best-style mandate).",
  ].join("\n"),
  expected: [
    "- thatch-editorial is a shared skill: installed by setup on Claude Code and Cursor, present in SHARED_SKILLS, and listed by every host prompt variant.",
    "- The installed SKILL.md is byte-identical to the artifact source (install fidelity).",
    "- The frontmatter parses as strict YAML with a single-quoted description that does not steal the diff-lens triggers.",
    "- The body pins the empty-context contract: required audience profile, voice-flag-gated locutus, paste-not-path dispatch on opencode, honest inline fallback on MCP hosts, passage-tied complaints, the verdict triple, the chat-reply-scale plus doc-scale examples, the source reviewer for behavioral claims (separate from the cold reviewer, runs after it, findings carry a file:line or command citation, and unverifiable claims are findings), and the simpler-phrasing ground (a more precise but harder-to-cognize phrase flagged when a simpler phrasing serves this audience at the text's abstraction level).",
  ].join("\n"),

  async run(ctx: QaContext) {
    const bin = `${ctx.repoRoot}/bin/thatch`;
    const env = ctx.env;
    const dir = ctx.dir;
    const run = (args: string[]) => $`${bin} ${args}`.env(env).cwd(dir).quiet().nothrow();

    const artifactPath = join(ctx.repoRoot, "artifacts", "skills", "thatch-editorial.md");
    if (!existsSync(artifactPath)) {
      console.log("  FAIL: artifacts/skills/thatch-editorial.md does not exist");
      return "FAIL";
    }
    const artifact = readFileSync(artifactPath, "utf8");

    // Step 1: setup installs the skill on both MCP hosts, with content fidelity.
    for (const host of ["claude", "cursor"] as const) {
      const args = host === "claude" ? ["setup", "--claude", "--hooks"] : ["setup", "--cursor"];
      const r = await run(args);
      if (r.exitCode !== 0) {
        console.log(`  FAIL: \`thatch setup --${host}\` exited non-zero`);
        return "FAIL";
      }
      const skillsDir = join(dir, host === "claude" ? ".claude" : ".cursor", "skills");
      const installed = join(skillsDir, "thatch-editorial", "SKILL.md");
      if (!existsSync(installed)) {
        console.log(`  FAIL: thatch-editorial not installed for ${host}`);
        return "FAIL";
      }
      if (readFileSync(installed, "utf8") !== artifact) {
        console.log(`  FAIL: installed thatch-editorial SKILL.md differs from the artifact for ${host}`);
        return "FAIL";
      }
    }

    // Step 2: roster registration and host prompt listings.
    if (!SHARED_SKILLS.some((s) => s.name === "thatch-editorial")) {
      console.log("  FAIL: thatch-editorial is not in SHARED_SKILLS");
      return "FAIL";
    }
    const prompts: [string, string][] = [
      ["opencode systemPrompt", systemPrompt("sandbox/repo")],
      ["claudeInstructions", claudeInstructions()],
      ["cursorInstructions", cursorInstructions()],
    ];
    for (const [label, text] of prompts) {
      if (!text.includes("thatch-editorial")) {
        console.log(`  FAIL: ${label} does not list thatch-editorial`);
        return "FAIL";
      }
    }

    // Step 3: frontmatter - strict YAML, single-quoted description, no
    // trigger steal from the diff lenses.
    const fmMatch = artifact.match(/^---\n([\s\S]*?)\n---\n/);
    if (!fmMatch) {
      console.log("  FAIL: no frontmatter block found");
      return "FAIL";
    }
    const fmSource = fmMatch[1];
    const descLine = fmSource.split("\n").find((l) => l.startsWith("description:"));
    if (!descLine || !descLine.startsWith("description: '")) {
      console.log("  FAIL: description is not single-quoted (it contains ': ' and must be quoted for the strict-YAML gate)");
      return "FAIL";
    }
    const { parse: parseYaml } = await import("yaml");
    let fm: { name?: string; description?: string };
    try {
      fm = parseYaml(fmSource);
    } catch (e) {
      console.log(`  FAIL: frontmatter does not parse as strict YAML: ${e}`);
      return "FAIL";
    }
    if (fm.name !== "thatch-editorial") {
      console.log(`  FAIL: frontmatter name is ${fm.name}, expected thatch-editorial`);
      return "FAIL";
    }
    if (!fm.description || fm.description.length < 40) {
      console.log("  FAIL: frontmatter description missing or too short to trigger on");
      return "FAIL";
    }
    if (fm.description.includes("post-implementation review of a branch")) {
      console.log("  FAIL: description steals the diff-lens trigger phrase owned by thatch-review-clarity/-no-slop");
      return "FAIL";
    }

    // Step 4: the body's load-bearing contract.
    const body = artifact.slice(fmMatch[0].length);
    const pins: [string, string][] = [
      ["audience-profile gate", "audience profile - REQUIRED"],
      ["voice-flag conditionality", "ONLY when this flag is on"],
      ["dispatch paste rule", "Paste the clear-writing rules text"],
      ["no repo-relative rules path", "never a repo-relative file path"],
      ["MCP-host inline fallback", "Claude Code and Cursor (inline"],
      ["memory-background instruction", "background the audience does not have"],
      ["no memory tools inline", "do not call memory tools"],
      ["verdict triple", "clear, or usable with friction, or confusing"],
      ["audience reported", "The audience assumed"],
      ["chat-reply-scale example", "Chat-reply scale"],
      ["doc-scale example", "Doc scale"],
      ["scope boundary", "It is not a code-review lens"],
      ["source-reviewer trigger", "behavioral claims about a system"],
      ["separation invariant", "repo access must never leak into the cold read"],
      ["source reviewer after cold read", "AFTER the cold read reports"],
      ["citation requirement", "a file:line, a config key, or a command you ran"],
      ["unverifiable is a finding", "unverifiable is not verified"],
      ["source verdict line", "every behavioral claim verified"],
      ["skip condition", "Skip the source reviewer when the draft makes no behavioral claims"],
      ["simpler-phrasing ground", "complaint grounds too, not just literal reader stumbles"],
    ];
    for (const [label, phrase] of pins) {
      if (!body.includes(phrase)) {
        console.log(`  FAIL: skill body missing the ${label} pin ("${phrase}")`);
        return "FAIL";
      }
    }

    return "PASS";
  },
};

registerUseCase(useCase);
