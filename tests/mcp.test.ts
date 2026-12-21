import { describe, test, expect } from "bun:test";
import { compileTools, compilePrompts, createMcpTeardown } from "../src/mcp";
import { TOOL_DEFS } from "../src/tool-defs";
import { actionDefs, claudeCommandDefs, mcpSpelling, opencodeCommandDefs } from "../src/commands";
import { captureConsoleError } from "./mocks/console-error";

describe("MCP teardown", () => {
  const makeDeps = () => {
    const calls: string[] = [];
    return {
      calls,
      deps: {
        sideband: { stop: () => void calls.push("sideband.stop") },
        model: { dispose: async (): Promise<void> => void calls.push("model.dispose") },
        db: { close: () => void calls.push("db.close") },
        dbPath: "/tmp/fake-thatch.db",
        stopVersionChecker: () => void calls.push("stopVersionChecker"),
        removeVersionFile: (dbPath: string) => void calls.push(`removeVersionFile(${dbPath})`),
      },
    };
  };

  test("runs every step once, in the safe order, even when called twice", async () => {
    const { deps, calls } = makeDeps();
    const teardown = createMcpTeardown(deps);
    await teardown("SIGINT");
    await teardown("stdin-end"); // second call is a no-op
    expect(calls).toEqual([
      "sideband.stop",
      "stopVersionChecker",
      "removeVersionFile(/tmp/fake-thatch.db)",
      "model.dispose",
      "db.close",
    ]);
  });

  test("a second call while the first teardown is in flight awaits the same work", async () => {
    // L6: returning a fresh resolve() let an early process.exit(0) cut the
    // model disposal and the db close short - the second call must await
    // the IN-FLIGHT promise, and the steps must run exactly once.
    const { deps, calls } = makeDeps();
    let releaseDispose: (() => void) | undefined;
    deps.model.dispose = () => new Promise<void>((resolve) => {
      calls.push("model.dispose");
      releaseDispose = () => resolve();
    });
    const teardown = createMcpTeardown(deps);
    const first = teardown("SIGINT");
    const second = teardown("stdin-end"); // concurrent re-entry
    expect(second).toBe(first);
    releaseDispose?.();
    await Promise.all([first, second]);
    expect(calls).toEqual([
      "sideband.stop",
      "stopVersionChecker",
      "removeVersionFile(/tmp/fake-thatch.db)",
      "model.dispose",
      "db.close",
    ]);
  });

  test("a model-disposal failure still closes the db", async () => {
    const { deps, calls } = makeDeps();
    deps.model.dispose = async () => {
      calls.push("model.dispose");
      throw new Error("ORT session stuck");
    };
    const teardown = createMcpTeardown(deps);
    // The disposal failure is expected (and logged); capture it so the
    // test output stays clean, and pin that the log names the failure.
    const { lines } = await captureConsoleError(() => teardown("SIGTERM"));
    expect(lines.join("\n")).toContain("[thatch] MCP model disposal failed: Error: ORT session stuck");
    expect(calls[calls.length - 1]).toBe("db.close");
  });

  test("the db close runs last even when the sideband itself throws", async () => {
    const { deps, calls } = makeDeps();
    deps.sideband.stop = () => {
      calls.push("sideband.stop");
      throw new Error("socket already unlinked");
    };
    const teardown = createMcpTeardown(deps);
    const { lines } = await captureConsoleError(() => teardown("SIGHUP"));
    expect(lines.join("\n")).toContain("[thatch] MCP sideband stop failed: Error: socket already unlinked");
    expect(calls).toContain("db.close");
    expect(calls[calls.length - 1]).toBe("db.close");
  });
});

describe("MCP compileTools", () => {
  test("exposes every shared tool under its bare name", () => {
    const tools = compileTools();
    for (const def of TOOL_DEFS.filter((d) => !d.opencodeOnly && !d.bundledOnly)) {
      expect(tools.has(def.name), `missing ${def.name}`).toBe(true);
    }
  });

  test("bundledOnly tools surface only on the plugin regime's bundled server", () => {
    const standalone = compileTools();
    const bundled = compileTools({ bundled: true });
    expect(standalone.has("plugin_stage")).toBe(false);
    expect(bundled.has("plugin_stage")).toBe(true);
    // The opencodeDbOnly trio: NEVER on any Claude Code server - the
    // bundled one included (wrong corpus: they read opencode.db).
    for (const def of TOOL_DEFS.filter((d) => d.opencodeDbOnly)) {
      expect(standalone.has(def.name)).toBe(false);
      expect(bundled.has(def.name)).toBe(false);
    }
    // The WATCH tools: the bundled server un-fences them (its registry is
    // wired) while the standalone stays fenced.
    for (const def of TOOL_DEFS.filter((d) => d.name.startsWith("watch_"))) {
      expect(standalone.has(def.name)).toBe(false);
      expect(bundled.has(def.name)).toBe(true);
    }
    // The opencode HOST-ACTION pair: exit/compact need opencode's
    // wrapUpGreenlight state - fenced on every MCP server, bundled
    // included (the mod registers its OWN greenlight surface).
    expect(bundled.has("exit")).toBe(false);
    expect(bundled.has("compact")).toBe(false);
  });

  test("filters out opencode-only tools", () => {
    const tools = compileTools();
    for (const def of TOOL_DEFS.filter((d) => d.opencodeOnly)) {
      expect(tools.has(def.name), `${def.name} must not be exposed over MCP`).toBe(false);
    }
  });

  test("exposes 34 shared tools (session_tab is opencode-only)", () => {
    expect(compileTools().size).toBe(34);
  });

  test("accept-then-teach keys drop out of the compiled required array", () => {
    // Optionality must survive z.toJSONSchema: opencode v2 validates against
    // this JSON Schema in-host, so a key still listed in required would die
    // at validation and never reach the execute-level teaching message.
    const tools = compileTools();
    const requiredFor = (name: string): string[] => {
      const tool = tools.get(name)!;
      const schema = tool.inputSchema as { required?: string[] };
      return schema.required ?? [];
    };
    expect(requiredFor("memory_remember")).not.toContain("content");
    expect(requiredFor("memory_show")).not.toContain("label");
    expect(requiredFor("memory_forget")).not.toContain("label");
  });

  test("the declared inputSchema stays strict while the validator deep-passthroughs", () => {
    // Two deliberate halves (see compileTools): tools/list advertises
    // additionalProperties: false at EVERY level - byte-identical to the
    // plain z.object shape - while the validator clone lets unknown keys
    // survive at every level, so a typo'd key reaches the accept-then-teach
    // guards and gets named.
    const tools = compileTools();
    const schema = tools.get("memory_show")!.inputSchema as { additionalProperties?: unknown };
    expect(schema.additionalProperties).toBe(false);
    const parsed = tools.get("memory_show")!.validator({ labels: "Some Label" });
    expect(parsed).toEqual({ labels: "Some Label" });
  });

  test("config_set field typos survive the validator for execute to teach", () => {
    // The section schemas are z.strictObject; without the validator's
    // deep-passthrough, a typo'd FIELD dies here as a generic
    // "Unrecognized key" error and the execute-level did-you-mean check is
    // unreachable on MCP hosts.
    const validator = compileTools().get("config_set")!.validator;
    const parsed = validator({ chat: { enabld: true } }) as Record<string, any>;
    expect(Object.keys(parsed.chat)).toContain("enabld");
  });
});

describe("MCP compilePrompts", () => {
  test("exposes the shared actions, spelled with MCP tool names", () => {
    const prompts = compilePrompts();
    const expected = actionDefs().filter((a) => !a.opencodeOnly);
    expect([...prompts.keys()].sort()).toEqual(expected.map((a) => a.name).sort());
    for (const action of expected) {
      const prompt = prompts.get(action.name)!;
      expect(prompt.body).toBe(mcpSpelling(action.body));
    }
    // Tool-name spelling follows the host: the defrag prompt (which names
    // memory tools) must use the MCP spelling. The hygiene prompt drives
    // the thatch CLI and names no tools, so it is exempt.
    expect(prompts.get("defrag")!.body).toMatch(/mcp__thatch__/);
    expect(prompts.get("defrag")!.body).not.toContain("thatch_find_duplicates");
  });

  test("prompts match Claude Code's command set one-to-one (parity guard)", () => {
    const promptNames = [...compilePrompts().keys()].sort();
    const claudeNames = claudeCommandDefs().map((d) => d.name).sort();
    expect(promptNames).toEqual(claudeNames);
    // And opencode is strictly a superset: shared actions + the
    // opencode-only actions. The wrap-ups register in code and never
    // appear in any file-installed set.
    const opencodeNames = opencodeCommandDefs().map((d) => d.name).sort();
    expect(opencodeNames).toEqual([...promptNames, "extract", "whois"].sort());
  });
});
