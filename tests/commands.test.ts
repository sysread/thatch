import { describe, test, expect } from "bun:test";
import { mkdtempSync, existsSync, mkdirSync, writeFileSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installOpencodeCommands, removeWrapUpCommandFiles, claudeCommandDefs, COMMANDS_ARTIFACTS_DIR, opencodeCommandDefs } from "../src/commands";

// The artifacts/commands templates are the source of truth for command
// bodies. Two invariants keep them honest: every placeholder in every
// artifact resolves at load (the loader throws, but this test catches
// resolution failures as a named assertion), and the artifact set exactly
// covers the command set - a template with no command, or a command with no
// template, means the registry and the artifacts have drifted.
describe("command artifacts", () => {
  test("every command template's placeholders resolve", () => {
    for (const file of readdirSync(COMMANDS_ARTIFACTS_DIR)) {
      if (!file.endsWith(".md")) continue;
      const name = file.replace(/\.md$/, "");
      const raw = readFileSync(join(COMMANDS_ARTIFACTS_DIR, file), "utf8");
      const unresolved = raw.match(/\$\{(?!TOOL:|CORE:|COUCHING:|CHECKLIST)[A-Z_]*(?::[a-zA-Z_]+)?\}/);
      expect(unresolved, `${name}.md has an unresolvable placeholder`).toBeNull();
    }
  });

  test("artifact set matches the command set (wrap-ups aside)", () => {
    const artifacts = new Set(readdirSync(COMMANDS_ARTIFACTS_DIR).filter((f) => f.endsWith(".md")).map((f) => f.replace(/\.md$/, "")));
    const commands = new Set(opencodeCommandDefs().map((d) => d.name));
    for (const name of commands) {
      expect(artifacts.has(name), `command ${name} has no artifacts/commands/${name}.md`).toBe(true);
    }
    // The two wrap-up artifacts have no file-installed command def: the
    // wrap-ups register in code (CommandEditor), and their bodies load
    // through wrapUpCommandContent, not the install set.
    const wrapUps = new Set(["compact", "exit"]);
    for (const name of artifacts) {
      expect(
        commands.has(name) || wrapUps.has(name),
        `artifact ${name}.md has no command (stale template)`,
      ).toBe(true);
    }
  });
});


// The pre-drop -> post-drop upgrade path: pre-drop installs wrote wrap-up
// command FILES; the wrap-ups now register in code and only the action
// files install. The stale files must be removed (a file and a registered
// command with the same name collide), and the removal must tolerate a
// missing dir.

function fakeConfigHome(): string {
  const home = mkdtempSync(join(tmpdir(), "thatch-cmds-"));
  return home;
}

describe("removeWrapUpCommandFiles", () => {
  test("removes wrap-up files left by a pre-drop install, keeps action files", () => {
    const configHome = fakeConfigHome();
    installOpencodeCommands(configHome); // action files only
    const dir = join(configHome, "opencode", "command", "thatch");
    // Simulate the pre-drop leftovers: wrap-up files the current install
    // never writes but must clean (they collide with the registered
    // wrap-up commands).
    writeFileSync(join(dir, "compact.md"), "stale");
    writeFileSync(join(dir, "exit.md"), "stale");
    expect(existsSync(join(dir, "compact.md"))).toBe(true);
    expect(existsSync(join(dir, "exit.md"))).toBe(true);

    removeWrapUpCommandFiles(configHome);
    expect(existsSync(join(dir, "compact.md"))).toBe(false);
    expect(existsSync(join(dir, "exit.md"))).toBe(false);
    const remaining = opencodeCommandDefs().map((d) => existsSync(join(dir, `${d.name}.md`)));
    expect(remaining.length).toBeGreaterThan(0);
    expect(remaining.every(Boolean)).toBe(true);
  });

  test("is idempotent and tolerates a missing directory", () => {
    const configHome = fakeConfigHome();
    removeWrapUpCommandFiles(configHome);
    removeWrapUpCommandFiles(configHome);
    // A malformed entry (a directory where a file should be) must not throw.
    const dir = join(configHome, "opencode", "command", "thatch");
    mkdirSync(join(dir, "compact.md"), { recursive: true });
    expect(() => removeWrapUpCommandFiles(configHome)).not.toThrow();
  });

  test("the install set never contains the wrap-up names", () => {
    // Guard the invariant the removal exists to protect: registering
    // thatch/compact in code while compact.md is on disk is the collision.
    const names = opencodeCommandDefs().map((d) => d.name);
    expect(names).not.toContain("compact");
    expect(names).not.toContain("exit");
  });
});

describe("whois command", () => {
  test("opencode-only: in the opencode set, excluded from Claude Code's, description stays a quoted YAML scalar", () => {
    const opencode = opencodeCommandDefs().find((d) => d.name === "whois");
    expect(opencode).toBeDefined();
    // The description contains ": " - it must be rendered quoted or the
    // frontmatter is invalid YAML (the yamlQuote gotcha).
    expect(opencode!.content).toMatch(/^---\ndescription: "/);
    expect(opencode!.content).toContain("thatch_chat_status");
    expect(opencode!.content).toContain("thatch_chat_list");

    // Claude Code's set has no session identity for the self-report, so
    // whois must not leak into it (or into the MCP prompt surface).
    const claudeNames = claudeCommandDefs().map((d) => d.name);
    expect(claudeNames).not.toContain("whois");
  });
});

describe("coordinate command", () => {
  test("thin couch of the thatch-coordinate skill: skill named, no lifecycle sections, opener only in the fallback", () => {
    const opencode = opencodeCommandDefs().find((d) => d.name === "coordinate");
    expect(opencode).toBeDefined();
    expect(opencode!.content).toContain("$ARGUMENTS");
    expect(opencode!.content).toContain("thatch-coordinate");
    // The skill is the instruction-bearing layer; the command passes the
    // mission brief and degrades gracefully when the skill is unavailable.
    // The opener appears exactly once (in the fallback); the lifecycle
    // sections live in the skill, not here.
    expect(opencode!.content).toContain("This session is now *agentrified*");
    expect(opencode!.content.match(/\*agentrified\*/g)).toHaveLength(1);
    expect(opencode!.content).not.toContain("## Mission intake");
    expect(opencode!.content).not.toContain("## Decompose and ask first");
    expect(opencode!.content).toContain("user instructions win over the skill's defaults");
    // The command names no tools, so no host spelling can leak.
    expect(opencode!.content).not.toMatch(/thatch_[a-z_]+/);
  });

  test("shared across hosts: Claude Code carries it, with no MCP tool spellings to leak", async () => {
    const claude = claudeCommandDefs().find((d) => d.name === "coordinate");
    expect(claude).toBeDefined();
    expect(claude!.content).toContain("thatch-coordinate");
    expect(claude!.content).not.toMatch(/mcp__thatch__/);
    // The skill it couches is in the shared install set (it must stand
    // alone for user wrapper commands).
    const { SHARED_SKILLS } = await import("../src/skills");
    expect(SHARED_SKILLS.some((s) => s.name === "thatch-coordinate")).toBe(true);
  });

  test("MCP prompt surface carries it (Cursor)", async () => {
    const { compilePrompts } = await import("../src/mcp");
    expect([...compilePrompts().keys()]).toContain("coordinate");
  });
});

describe("install-cli command", () => {
  test("present in every host set (opencode files, Claude Code files, MCP prompts)", async () => {
    const { compilePrompts } = await import("../src/mcp");
    const opencode = opencodeCommandDefs().find((d) => d.name === "install-cli");
    expect(opencode).toBeDefined();
    expect(claudeCommandDefs().map((d) => d.name)).toContain("install-cli");
    expect([...compilePrompts().keys()]).toContain("install-cli");
  });

  test("body pins the safety rules: check first, never clobber, no sudo, ask the user", () => {
    const opencode = opencodeCommandDefs().find((d) => d.name === "install-cli")!;
    // Check first: an existing install stops the command cold.
    expect(opencode.content).toContain("command -v thatch");
    expect(opencode.content).toContain("NEVER clobbers");
    // The stable symlink is the source, verified before linking.
    expect(opencode.content).toContain("test -x");
    // The command exists to ask the human where to put it.
    expect(opencode.content).toContain("Ask the user which directory to link into");
    // Sudo/root-owned destinations are refused outright.
    expect(opencode.content).toContain("NEVER use sudo");
    // Link, then verify, then hand off.
    expect(opencode.content).toContain("ln -s");
    expect(opencode.content).toContain("--version");
    expect(opencode.content).toContain("fresh terminal");
    // The CLI tracks the plugin install (the symlink stays current).
    expect(opencode.content).toContain("symlink on every load");
    // No MCP tools are named, so no host spelling can leak.
    expect(opencode.content).not.toMatch(/thatch_[a-z_]+/);
  });
});

describe("review-mode commands (peer-review, self-review)", () => {
  test("shared across hosts: both sets carry them, couching the review pipeline with mode rules", () => {
    const opencode = opencodeCommandDefs();
    const peer = opencode.find((d) => d.name === "peer-review");
    const self = opencode.find((d) => d.name === "self-review");
    expect(peer).toBeDefined();
    expect(self).toBeDefined();

    // Both couch the same machinery: the coordinator skill when present,
    // the inline specialist procedure when not, and the target coming
    // from the user message or the MCP Focus: line.
    for (const def of [peer!, self!]) {
      expect(def.content).toContain("thatch-code-review");
      expect(def.content).toContain("thatch-review-synthesizer");
      expect(def.content).toContain("Focus: line");
      expect(def.content).toContain("mode rules");
    }

    // The two modes carry different policy: peer-review is org-velocity and
    // forbids future-change findings; self-review is reputation-weighted
    // and iterates rounds.
    expect(peer!.content).toContain("org velocity");
    expect(peer!.content).toContain("Never report findings of the form");
    expect(self!.content).toContain("reputation");
    expect(self!.content).toContain("drift guard at ten rounds");
    expect(self!.content).not.toContain("org velocity");

    // The post-synthesis adjudication is peer-mode only: self-review stays
    // an automatic chat loop with no user verdicts by default, so the
    // adjudicate skill must never leak into its command body.
    expect(peer!.content).toContain("thatch-review-adjudicate");
    expect(self!.content).not.toContain("thatch-review-adjudicate");

    // Claude Code's set carries both (they need no session identity), with
    // the memory-walk tool in MCP spelling and no opencode spelling.
    const claudePeer = claudeCommandDefs().find((d) => d.name === "peer-review")!;
    const claudeSelf = claudeCommandDefs().find((d) => d.name === "self-review")!;
    expect(claudePeer).toBeDefined();
    expect(claudeSelf).toBeDefined();
    expect(claudePeer.content).toContain("mcp__thatch__memory_recall");
    expect(claudePeer.content).not.toContain("thatch_memory_recall");
  });
});
