import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectDoctorReport,
  detectInstallShape,
  shortenHome,
  type DoctorDb,
  type DoctorReportDeps,
} from "../src/doctor";

const SAVED_ENV_KEYS = ["HOME", "XDG_CONFIG_HOME", "CLAUDE_CONFIG_DIR", "THATCH_DB_PATH", "THATCH_NO_NOTIFY"] as const;
const saved: Record<string, string | undefined> = {};

let base: string;
let home: string;
let dbPath: string;

const stubDb: DoctorDb = {
  listStores: () => ["global", "acme/payments"],
  listChatSessions: () => [],
  listIdentityDrifts: () => [],
};

function deps(overrides: Partial<DoctorReportDeps> = {}) {
  return {
    db: stubDb,
    dbPath,
    projectDir: join(base, "proj"),
    home,
    now: Date.now(),
    claudeVersionOutput: () => null,
    claudeMcpGetThatch: async () => ({ exitCode: 1 }),
    opencodeVersion: () => "opencode 2.2.5",
    ...overrides,
  };
}

beforeEach(() => {
  for (const key of SAVED_ENV_KEYS) saved[key] = process.env[key];
  base = mkdtempSync(join(tmpdir(), "thatch-doctor-report-"));
  home = join(base, "home");
  dbPath = join(base, "thatch.db");
  mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = join(base, "config");
  process.env.CLAUDE_CONFIG_DIR = join(base, "claude-config");
  process.env.THATCH_DB_PATH = dbPath;
});

afterEach(() => {
  for (const key of SAVED_ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(base, { recursive: true, force: true });
});

describe("shortenHome", () => {
  test("shortens home-prefixed paths to ~", () => {
    expect(shortenHome(`${home}/dev/app`, home)).toBe("~/dev/app");
    expect(shortenHome(`see ${home}/notes and ${home}/more`, home)).toBe("see ~/notes and ~/more");
  });

  test("shortens a bare home and leaves other paths alone", () => {
    expect(shortenHome(home, home)).toBe("~");
    expect(shortenHome("/opt/etc/bin", home)).toBe("/opt/etc/bin");
  });

  test("a sibling directory sharing the home prefix is not shortened", () => {
    expect(shortenHome(`${home}2/app`, home)).toBe(`${home}2/app`);
    expect(shortenHome(`/${home}/x`, home)).toBe("/~/x");
  });

  test("a missing or root home leaves text alone", () => {
    expect(shortenHome("/usr/bin/x", "")).toBe("/usr/bin/x");
    expect(shortenHome("/usr/bin/x", "/")).toBe("/usr/bin/x");
  });
});

describe("detectInstallShape", () => {
  test("classifies every documented layout", () => {
    expect(detectInstallShape("/nix/store/abc-thatch/dist/doctor.js")).toBe("nix");
    expect(detectInstallShape(`${home}/.cache/opencode/npm/@jeffober/thatch@latest/1/node_modules/@jeffober/thatch/dist/doctor.js`)).toBe("opencode-plugin");
    expect(detectInstallShape(`${home}/.cache/opencode/packages/@jeffober/thatch@latest/node_modules/@jeffober/thatch/dist/doctor.js`)).toBe("opencode-plugin");
    expect(detectInstallShape(`${base}/claude-config/plugins/cache/thatch/thatch/0.7.6/dist/doctor.js`)).toBe("claude-plugin");
    expect(detectInstallShape("/usr/local/lib/node_modules/@jeffober/thatch/dist/doctor.js")).toBe("npm-global");
    expect(detectInstallShape("/srv/app/node_modules/@jeffober/thatch/dist/doctor.js")).toBe("npm-local");
    expect(detectInstallShape("/srv/thatch/src/doctor.ts")).toBe("dev-checkout");
    expect(detectInstallShape("/srv/thatch/src/doctor.ts")).toBe("dev-checkout");
    expect(detectInstallShape("/somewhere/else/doctor.js")).toBe("npm-unknown");
  });

  test("the claude cache marker honors CLAUDE_CONFIG_DIR", () => {
    expect(
      detectInstallShape("/custom/claude/plugins/cache/thatch/thatch/0.7.6/dist/doctor.js", { CLAUDE_CONFIG_DIR: "/custom/claude", HOME: home }),
    ).toBe("claude-plugin");
  });

  test("a file:// URL converts before matching", () => {
    expect(detectInstallShape(`file:///nix/store/abc/dist/doctor.js`)).toBe("nix");
  });
});

describe("collectDoctorReport", () => {
  test("reports the environment facts", async () => {
    const report = await collectDoctorReport(deps({ env: {}, installShape: "npm-global", runtime: "bun 1.4.2" }));
    expect(report.env.os).toBe(process.platform);
    expect(report.env.arch).toBe(process.arch);
    expect(report.env.runtime).toBe("bun 1.4.2");
    expect(report.env.installShape).toBe("npm-global");
    expect(report.env.thatchVersion).toBeTruthy();
    expect(report.env.dbPath).toBe(dbPath);
  });

  test("shortens the home directory in the db path, the findings, and the rendered sections", async () => {
    // THATCH_NO_NOTIFY=1 renders a knob line whose default text does not
    // mention home; the DB check's detail names the dbPath, which sits
    // under the fixture home - the report must arrive shortened.
    const report = await collectDoctorReport(deps({ env: { THATCH_NO_NOTIFY: "1" } }));
    expect(report.env.dbPath.startsWith(home)).toBe(false);
    expect(report.env.dbPath).toBe(dbPath);
    for (const f of report.findings) {
      expect(f.detail.includes(home)).toBe(false);
      if (f.fix) expect(f.fix.includes(home)).toBe(false);
    }
    expect(report.knobs.includes(home)).toBe(false);
    expect(report.config.includes(home)).toBe(false);
  });

  test("the config projection renders only allowlisted sections, never the file footer", async () => {
    // The config file lives beside the DB (configFilePath), not under XDG.
    writeFileSync(
      join(base, "config.json"),
      JSON.stringify({ notifications: { mode: "voice", voice: "Zarvox" } }),
    );
    const report = await collectDoctorReport(deps({ env: {} }));
    expect(report.config).toContain("notifications");
    expect(report.config).toContain("voice");
    expect(report.config).not.toMatch(/file: /);
    expect(report.config).not.toContain("chat");
    expect(report.config).not.toContain("locutus");
    expect(report.knobs).toContain("THATCH_NO_NOTIFY");
  });

  test("a corrupt config file warns instead of crashing, and still renders the projection", async () => {
    writeFileSync(join(base, "config.json"), "{not json");
    const report = await collectDoctorReport(deps({ env: {} }));
    expect(report.config).toContain("[warning]");
    expect(report.config).toContain("notifications");
  });

  test("provenance defaults to the CLI surface and overrides per surface", async () => {
    const report = await collectDoctorReport(deps({ env: {} }));
    expect(report.provenance).toBe("thatch CLI (shell environment)");
    const tool = await collectDoctorReport(deps({ env: {}, surface: "thatch_doctor tool (host session environment)" }));
    expect(tool.provenance).toBe("thatch_doctor tool (host session environment)");
  });
});

describe("the doctor tool", () => {
  test("execute returns the report as JSON for the pinned environment", async () => {
    // Isolation: the tool resolves its db path from the env, so the env is
    // pinned to the fixture before execute runs (the QA runner pins the
    // same knob for its live runs).
    const doctorDef = (await import("../src/tool-defs")).TOOL_DEFS.find((t) => t.name === "doctor")!;
    expect(doctorDef).toBeTruthy();
    const out = await doctorDef.execute(
      {},
      { db: stubDb, model: {} as any, defaultStore: "test-owner/test-repo" } as any,
    );
    const parsed = JSON.parse(out as string);
    expect(parsed.env.dbPath).toBe(dbPath);
    expect(Array.isArray(parsed.findings)).toBe(true);
    expect(parsed.config).toContain("notifications");
  });
});

describe("the doctor namespace", () => {
  test("bare invocation runs the classic check; report runs the fact sheet; an unknown child prints help", async () => {
    const { doctor } = await import("../src/cli/commands/doctor");
    const ctx = { db: stubDb, dbPath, defaultStore: async () => "global" } as any;

    const seen: string[] = [];
    const origLog = console.log;
    console.log = (...parts: unknown[]) => seen.push(parts.join(" "));
    try {
      await doctor.run([], ctx);
      expect(seen.some((l) => l.startsWith("summary: "))).toBe(true);
      expect(seen.some((l) => l.startsWith("environment"))).toBe(false);

      seen.length = 0;
      await doctor.run(["report"], ctx);
      expect(seen.some((l) => l.startsWith("environment"))).toBe(true);
      expect(seen.some((l) => l.includes("install shape:"))).toBe(true);

      seen.length = 0;
      // printCommandHelp renders the page to STDERR and exits 1
      // (help.ts:118-121) - spy the error stream and the exit together.
      let exited = false;
      const origError = console.error;
      const origExit = process.exit;
      console.error = (...parts: unknown[]) => seen.push(parts.join(" "));
      (process as any).exit = (code?: number) => {
        exited = true;
        throw new Error(`exit ${code}`);
      };
      try {
        await doctor.run(["bogus"], ctx);
      } catch {
        // the throw IS the printCommandHelp exit
      } finally {
        console.error = origError;
        process.exit = origExit;
      }
      expect(exited).toBe(true);
      expect(seen.length).toBeGreaterThan(0);
    } finally {
      console.log = origLog;
    }
  });
});
