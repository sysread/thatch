import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import {
  versionFilePath,
  npmCachePath,
  writeVersionFile,
  readVersionFile,
  removeVersionFile,
  detectSkew,
  readNpmCacheForUpdate,
  readOnDiskVersion,
  readVersionBesideModule,
  startVersionChecker,
  stopVersionChecker,
  getVersionChecker,
  compareSemver,
  standaloneRegimeHost,
  MOD_LIVENESS_STALE_MS,
  _resetForTesting,
} from "../src/version-check";
import { skewWarningText, updateRemedyText, restartRemedyText, type UpdateInstall, type RestartHost } from "../src/prompts";
import pkg from "../package.json";

let dir: string;
let originalDbPath: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "thatch-ver-"));
  originalDbPath = process.env.THATCH_DB_PATH;
  process.env.THATCH_DB_PATH = join(dir, "test.db");
  _resetForTesting();
});

afterEach(() => {
  _resetForTesting();
  if (originalDbPath === undefined) {
    delete process.env.THATCH_DB_PATH;
  } else {
    process.env.THATCH_DB_PATH = originalDbPath;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("version file (Check B - skew detection)", () => {
  test("writeVersionFile creates a file with the running version", () => {
    const dbPath = join(dir, "test.db");
    writeVersionFile(dbPath);
    const path = versionFilePath(dbPath);
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf-8").trim()).toBe(pkg.version);
  });

  test("readVersionFile returns the version string", () => {
    const dbPath = join(dir, "test.db");
    writeVersionFile(dbPath);
    expect(readVersionFile(dbPath)).toBe(pkg.version);
  });

  test("readVersionFile returns null when file does not exist", () => {
    const dbPath = join(dir, "nonexistent.db");
    expect(readVersionFile(dbPath)).toBeNull();
  });

  test("removeVersionFile deletes the file", () => {
    const dbPath = join(dir, "test.db");
    writeVersionFile(dbPath);
    removeVersionFile(dbPath);
    expect(existsSync(versionFilePath(dbPath))).toBe(false);
  });

  test("removeVersionFile is safe when file does not exist", () => {
    const dbPath = join(dir, "nonexistent.db");
    expect(() => removeVersionFile(dbPath)).not.toThrow();
  });
});

describe("detectSkew", () => {
  test("returns null when no version file exists", () => {
    const dbPath = join(dir, "test.db");
    expect(detectSkew(dbPath)).toBeNull();
  });

  test("returns null when versions match", () => {
    const dbPath = join(dir, "test.db");
    writeVersionFile(dbPath);
    expect(detectSkew(dbPath)).toBeNull();
  });

  test("returns warning when server version differs from package version", () => {
    const dbPath = join(dir, "test.db");
    // Simulate an old server that stamped version 0.0.1.
    const path = versionFilePath(dbPath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "0.0.1", "utf-8");

    const warning = detectSkew(dbPath);
    expect(warning).not.toBeNull();
    expect(warning).toContain("0.0.1");
    expect(warning).toContain(pkg.version);
    expect(warning).toContain("Restart");
  });

  test("names the host in the restart remedy when given one", () => {
    const dbPath = join(dir, "test.db");
    const path = versionFilePath(dbPath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "0.0.1", "utf-8");
    expect(detectSkew(dbPath, "cursor")).toContain("Restart Cursor to apply the update.");
    expect(detectSkew(dbPath, null)).toContain("Restart your editor to apply the update.");
  });
});

describe("npm cache (Check A - update available)", () => {
  test("readNpmCacheForUpdate returns null when no cache file exists", () => {
    const dbPath = join(dir, "test.db");
    expect(readNpmCacheForUpdate(dbPath, "npm-unknown", null)).toBeNull();
  });

  test("readNpmCacheForUpdate returns null when cached version matches running", () => {
    const dbPath = join(dir, "test.db");
    const path = npmCachePath(dbPath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: pkg.version, checkedAt: Date.now() }), "utf-8");
    expect(readNpmCacheForUpdate(dbPath, "npm-unknown", null)).toBeNull();
  });

  test("readNpmCacheForUpdate renders the install-appropriate remedy", () => {
    const dbPath = join(dir, "test.db");
    const path = npmCachePath(dbPath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: "99.99.99", checkedAt: Date.now() }), "utf-8");

    // The flush-tools channel cannot tell global from local, so it passes
    // npm-unknown and gets the combined text naming both paths.
    const unknown = readNpmCacheForUpdate(dbPath, "npm-unknown", "claude");
    expect(unknown).toContain("99.99.99");
    expect(unknown).toContain("npm update -g @jeffober/thatch");
    expect(unknown).toContain("or `npm update @jeffober/thatch` for a project-local install");
    expect(unknown).toContain("restart Claude Code");

    // A caller that knows its shape gets the specific command.
    expect(readNpmCacheForUpdate(dbPath, "npm-global", "cursor")).toContain(
      "Run `npm update -g @jeffober/thatch` to update, then restart Cursor."
    );
    expect(readNpmCacheForUpdate(dbPath, "npm-local", null)).toContain(
      "Run `npm update @jeffober/thatch` to update, then restart your editor."
    );
    expect(readNpmCacheForUpdate(dbPath, "opencode-plugin", "opencode")).toContain(
      "Run `opencode plugin update` to update, then restart opencode."
    );
  });

  test("readNpmCacheForUpdate returns null on corrupt cache file", () => {
    const dbPath = join(dir, "test.db");
    const path = npmCachePath(dbPath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "not json", "utf-8");
    expect(readNpmCacheForUpdate(dbPath, "npm-unknown", null)).toBeNull();
  });
});

describe("readOnDiskVersion", () => {
  test("returns the version from package.json on disk", () => {
    const version = readOnDiskVersion();
    expect(version).not.toBeNull();
    expect(version).toBe(pkg.version);
  });
});

describe("readVersionBesideModule", () => {
  test("resolves package.json through a path containing a space", () => {
    // URL.pathname percent-encodes spaces (%20), so this pins the
    // fileURLToPath conversion: the marker file sits one directory below
    // package.json, matching the helper's dirname(module)/../ contract.
    const spaced = mkdtempSync(join(tmpdir(), "that ch pkgver-"));
    try {
      writeFileSync(join(spaced, "package.json"), JSON.stringify({ version: "9.9.9" }));
      const pkgDir = join(spaced, "src");
      mkdirSync(pkgDir, { recursive: true });
      const marker = join(pkgDir, "version-check.js");
      writeFileSync(marker, "");
      expect(readVersionBesideModule(pathToFileURL(marker).href)).toBe("9.9.9");
    } finally {
      rmSync(spaced, { recursive: true, force: true });
    }
  });

  test("returns null when package.json is missing", () => {
    const bare = mkdtempSync(join(tmpdir(), "thatch pkgver-"));
    try {
      const marker = join(bare, "module.js");
      writeFileSync(marker, "");
      expect(readVersionBesideModule(pathToFileURL(marker).href)).toBeNull();
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });
});

describe("skewWarningText", () => {
  test("names both versions and the remedy", () => {
    const text = skewWarningText("1.2.0", "1.1.0", "opencode");
    expect(text).toContain("v1.2.0");
    expect(text).toContain("v1.1.0");
    expect(text).toContain("Restart opencode");
  });

  test("renders a host-named or generic restart remedy", () => {
    expect(skewWarningText("1.2.0", "1.1.0", "claude")).toContain("Restart Claude Code to apply the update.");
    expect(skewWarningText("1.2.0", "1.1.0", null)).toContain("Restart your editor to apply the update.");
  });
});

describe("updateRemedyText / restartRemedyText (install-context remedies)", () => {
  const cases: Array<[UpdateInstall, RestartHost, string]> = [
    ["opencode-plugin", "opencode", "Run `opencode plugin update` to update, then restart opencode."],
    ["npm-global", "claude", "Run `npm update -g @jeffober/thatch` to update, then restart Claude Code."],
    ["npm-local", "cursor", "Run `npm update @jeffober/thatch` to update, then restart Cursor."],
    [
      "npm-unknown",
      null,
      "Run `npm update -g @jeffober/thatch` " +
        "(or `npm update @jeffober/thatch` for a project-local install) to update, then restart your editor.",
    ],
  ];
  test.each(cases)("renders the %s remedy", (install, host, expected) => {
    expect(updateRemedyText(install, host)).toBe(expected);
  });

  test("restartRemedyText names the host or degrades to the editor", () => {
    expect(restartRemedyText("opencode")).toBe("Restart opencode to apply the update.");
    expect(restartRemedyText("claude")).toBe("Restart Claude Code to apply the update.");
    expect(restartRemedyText("cursor")).toBe("Restart Cursor to apply the update.");
    expect(restartRemedyText(null)).toBe("Restart your editor to apply the update.");
  });
});

describe("NpmVersionChecker lifecycle", () => {
  test("startVersionChecker creates and starts a checker", () => {
    const dbPath = join(dir, "test.db");
    const checker = startVersionChecker(dbPath);
    expect(checker).toBeDefined();
    expect(getVersionChecker()).toBe(checker);
  });

  test("startVersionChecker is idempotent (returns same checker)", () => {
    const dbPath = join(dir, "test.db");
    const first = startVersionChecker(dbPath);
    const second = startVersionChecker(dbPath);
    expect(first).toBe(second);
  });

  test("stopVersionChecker clears the module-level reference", () => {
    const dbPath = join(dir, "test.db");
    startVersionChecker(dbPath);
    stopVersionChecker();
    expect(getVersionChecker()).toBeNull();
  });

  test("checker loads cached npm version from file on construction", () => {
    const dbPath = join(dir, "test.db");
    // Write a cache file before starting the checker.
    const path = npmCachePath(dbPath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: "99.99.99", checkedAt: Date.now() }), "utf-8");

    const checker = startVersionChecker(dbPath);
    expect(checker.getLatestVersion()).toBe("99.99.99");
    expect(checker.isOutdated()).toBe(true);
    expect(checker.getUpdateWarning("npm-global", "claude")).not.toBeNull();
    expect(checker.getUpdateWarning("npm-global", "claude")).toContain("99.99.99");
    expect(checker.getUpdateWarning("npm-global", "claude")).toContain(
      "Run `npm update -g @jeffober/thatch` to update, then restart Claude Code."
    );
  });

  test("checker reports not outdated when no cache exists", () => {
    const dbPath = join(dir, "test.db");
    const checker = startVersionChecker(dbPath);
    expect(checker.getLatestVersion()).toBeNull();
    expect(checker.isOutdated()).toBe(false);
    expect(checker.getUpdateWarning("npm-global", "claude")).toBeNull();
  });

  test("checker reports not outdated when cache matches running version", () => {
    const dbPath = join(dir, "test.db");
    const path = npmCachePath(dbPath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: pkg.version, checkedAt: Date.now() }), "utf-8");

    const checker = startVersionChecker(dbPath);
    expect(checker.isOutdated()).toBe(false);
    expect(checker.getUpdateWarning("npm-global", "claude")).toBeNull();
  });
});

describe("version file and npm cache paths are deterministic from dbPath", () => {
  test("same dbPath produces same version file path", () => {
    const dbPath = join(dir, "test.db");
    expect(versionFilePath(dbPath)).toBe(versionFilePath(dbPath));
  });

  test("different dbPaths produce different version file paths", () => {
    const a = join(dir, "a.db");
    const b = join(dir, "b.db");
    expect(versionFilePath(a)).not.toBe(versionFilePath(b));
  });

  test("version file and npm cache share the same directory", () => {
    const dbPath = join(dir, "test.db");
    const vf = versionFilePath(dbPath);
    const nc = npmCachePath(dbPath);
    expect(dirname(vf)).toBe(dirname(nc));
  });
});

describe("compareSemver", () => {
  test("equal versions return 0", () => {
    expect(compareSemver("0.1.30", "0.1.30")).toBe(0);
    expect(compareSemver("1.0.0", "1.0.0")).toBe(0);
  });

  test("older version is negative", () => {
    expect(compareSemver("0.1.30", "0.1.31")).toBeLessThan(0);
    expect(compareSemver("0.0.9", "0.1.0")).toBeLessThan(0);
    expect(compareSemver("0.9.9", "1.0.0")).toBeLessThan(0);
  });

  test("newer version is positive", () => {
    expect(compareSemver("0.1.31", "0.1.30")).toBeGreaterThan(0);
    expect(compareSemver("1.0.0", "0.9.9")).toBeGreaterThan(0);
  });

  test("handles different segment counts", () => {
    expect(compareSemver("1.0", "1.0.0")).toBe(0);
    expect(compareSemver("1.0.0.1", "1.0.0")).toBeGreaterThan(0);
  });
});

describe("npm cache with stale (older) cached version", () => {
  test("readNpmCacheForUpdate returns null when cached version is older than running", () => {
    const dbPath = join(dir, "test.db");
    const path = npmCachePath(dbPath);
    mkdirSync(dirname(path), { recursive: true });
    // Simulate a stale cache from before the current version was published.
    const older = pkg.version.split(".").map(Number);
    older[2] = (older[2] ?? 0) - 1;
    const olderStr = older.join(".");
    writeFileSync(path, JSON.stringify({ version: olderStr, checkedAt: Date.now() }), "utf-8");
    expect(readNpmCacheForUpdate(dbPath, "npm-unknown", null)).toBeNull();
  });

  test("checker reports not outdated when cached version is older than running", () => {
    const dbPath = join(dir, "test.db");
    const path = npmCachePath(dbPath);
    mkdirSync(dirname(path), { recursive: true });
    const older = pkg.version.split(".").map(Number);
    older[2] = (older[2] ?? 0) - 1;
    const olderStr = older.join(".");
    writeFileSync(path, JSON.stringify({ version: olderStr, checkedAt: Date.now() }), "utf-8");

    const checker = startVersionChecker(dbPath);
    expect(checker.getLatestVersion()).toBe(olderStr);
    expect(checker.isOutdated()).toBe(false);
    expect(checker.getUpdateWarning("npm-global", "claude")).toBeNull();
  });
});

describe("standaloneRegimeHost (spawn-env evidence, the mixed-host fix)", () => {
  // The regime marker is claude-scoped state; a standalone server spawned
  // by a NON-claude host (opencode manual MCP config, gemini cli, any
  // stdio client) must resolve no host, so claude's marker never leaks
  // into that session as warnings or dead auto-refresh gates. This was
  // the class of the dispatch-path warning bug: mixed-host machines saw
  // claude alarms from host-agnostic surfaces.
  test("cursor env wins (CURSOR_PROJECT_DIR set)", () => {
    expect(standaloneRegimeHost({ CURSOR_PROJECT_DIR: "/p", CLAUDE_CODE_SESSION_ID: "s" })).toBe("cursor");
  });

  test("claude session id alone resolves claude", () => {
    expect(standaloneRegimeHost({ CLAUDE_CODE_SESSION_ID: "sess-1" })).toBe("claude");
  });

  test("CLAUDE_PROJECT_DIR alone resolves claude (the hook-env signal)", () => {
    expect(standaloneRegimeHost({ CLAUDE_PROJECT_DIR: "/p" })).toBe("claude");
  });

  test("a foreign host's env (no claude or cursor vars) resolves null", () => {
    expect(standaloneRegimeHost({ THATCH_PROJECT_DIR: "/p", USER: "x" })).toBeNull();
    expect(standaloneRegimeHost({})).toBeNull();
  });

  test("the stale window is 30 minutes and shared (the bundled server and the doctor agree)", () => {
    expect(MOD_LIVENESS_STALE_MS).toBe(30 * 60 * 1000);
  });
});
