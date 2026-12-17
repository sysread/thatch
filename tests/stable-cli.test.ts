import { describe, test, expect, afterEach } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cliBinarySearchRoots, findNewestThatchBinary, maintainStableCliSymlink, stableCliPaths, type CliBinarySearchRoots } from "../src/cli-bin";

// The stable CLI symlink maintenance never touches the user's real config:
// every test builds its host caches and config home inside a temp dir and
// passes them explicitly. The env passed to maintainStableCliSymlink pins
// XDG_CACHE_HOME and CLAUDE_CONFIG_DIR so the env-derived search roots land
// inside the same temp dir.

const LAUNCHER = "#!/bin/sh\n# thatch launcher\n";
const BUN_LAUNCHER = "#!/usr/bin/env bun\nconsole.log('pre-0.6');\n";

let root = "";

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

function newRoot(): string {
  root = mkdtempSync(join(tmpdir(), "thatch-cli-bin-"));
  return root;
}

function envFor(dir: string): Record<string, string | undefined> {
  return {
    HOME: undefined,
    XDG_CACHE_HOME: join(dir, "cache"),
    CLAUDE_CONFIG_DIR: join(dir, "claude-config"),
  };
}

function searchRoots(dir: string): CliBinarySearchRoots {
  return {
    opencodeCacheDir: join(dir, "cache", "opencode"),
    claudePluginCacheDir: join(dir, "claude-config", "plugins", "cache"),
  };
}

function writeLauncher(path: string, body = LAUNCHER) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function writePackageVersion(pkgDir: string, version: string) {
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ version }));
}

function npmCandidate(dir: string, generation: string): string {
  const pkg = join(searchRoots(dir).opencodeCacheDir, "npm", "@jeffober", "thatch@latest", generation, "node_modules", "@jeffober", "thatch");
  writeLauncher(join(pkg, "bin", "thatch"));
  writePackageVersion(pkg, "0.7.1");
  return join(pkg, "bin", "thatch");
}

function legacyCandidate(dir: string, version: string, body?: string): string {
  const pkg = join(searchRoots(dir).opencodeCacheDir, "packages", "@jeffober", "thatch@latest", "node_modules", "@jeffober", "thatch");
  writeLauncher(join(pkg, "bin", "thatch"), body);
  writePackageVersion(pkg, version);
  return join(pkg, "bin", "thatch");
}

function claudeCandidate(dir: string, version: string, withPackageJson = true): string {
  const pkgDir = join(searchRoots(dir).claudePluginCacheDir, "thatch", "thatch", version);
  writeLauncher(join(pkgDir, "bin", "thatch"));
  if (withPackageJson) writePackageVersion(pkgDir, version);
  return join(pkgDir, "bin", "thatch");
}

describe("cliBinarySearchRoots", () => {
  test("derives both host cache roots, honoring the XDG overrides", () => {
    const base = "/base";
    expect(cliBinarySearchRoots({ HOME: base, XDG_CACHE_HOME: "/xdg-cache", CLAUDE_CONFIG_DIR: "/claude-dir" })).toEqual({
      opencodeCacheDir: "/xdg-cache/opencode",
      claudePluginCacheDir: "/claude-dir/plugins/cache",
    });
    expect(cliBinarySearchRoots({ HOME: base })).toEqual({
      opencodeCacheDir: join(base, ".cache", "opencode"),
      claudePluginCacheDir: join(base, ".claude", "plugins", "cache"),
    });
  });
});

describe("findNewestThatchBinary", () => {
  test("picks the newest npm generation over an older-versioned legacy install", () => {
    const dir = newRoot();
    const legacy = legacyCandidate(dir, "0.6.0");
    utimesSync(legacy, new Date(3_000), new Date(3_000));
    const olderGen = npmCandidate(dir, "20260101000000");
    utimesSync(olderGen, new Date(1_000), new Date(1_000));
    const newerGen = npmCandidate(dir, "20261201000000");
    utimesSync(newerGen, new Date(2_000), new Date(2_000));
    expect(findNewestThatchBinary(searchRoots(dir))).toBe(newerGen);
  });

  test("picks the highest version across hosts", () => {
    const dir = newRoot();
    legacyCandidate(dir, "0.6.0");
    const claude = claudeCandidate(dir, "0.7.2");
    expect(findNewestThatchBinary(searchRoots(dir))).toBe(claude);
  });

  test("excludes the pre-0.6 bun-shebang launcher even at the highest version", () => {
    const dir = newRoot();
    legacyCandidate(dir, "0.9.0", BUN_LAUNCHER);
    const runnable = claudeCandidate(dir, "0.5.0");
    expect(findNewestThatchBinary(searchRoots(dir))).toBe(runnable);
  });

  test("excludes non-executable candidates", () => {
    const dir = newRoot();
    const notExec = legacyCandidate(dir, "0.9.0");
    chmodSync(notExec, 0o644);
    const runnable = claudeCandidate(dir, "0.5.0");
    expect(findNewestThatchBinary(searchRoots(dir))).toBe(runnable);
  });

  test("returns null when no cache holds a runnable install", () => {
    newRoot();
    expect(findNewestThatchBinary(searchRoots(root))).toBeNull();
  });

  test("falls back to the version directory name when package.json is missing", () => {
    const dir = newRoot();
    legacyCandidate(dir, "0.6.0");
    const claude = claudeCandidate(dir, "0.8.1", false);
    expect(findNewestThatchBinary(searchRoots(dir))).toBe(claude);
  });
});

describe("maintainStableCliSymlink", () => {
  test("creates the stable symlink pointing at the chosen candidate", () => {
    const dir = newRoot();
    const candidate = legacyCandidate(dir, "0.7.1");
    const configHome = join(dir, "config");
    const { linkPath } = stableCliPaths(configHome);
    expect(maintainStableCliSymlink(configHome, envFor(dir))).toBe(linkPath);
    expect(readlinkSync(linkPath)).toBe(candidate);
  });

  test("is idempotent and re-points when a newer candidate appears", () => {
    const dir = newRoot();
    const configHome = join(dir, "config");
    const { linkPath } = stableCliPaths(configHome);

    const legacy = legacyCandidate(dir, "0.6.0");
    expect(maintainStableCliSymlink(configHome, envFor(dir))).toBe(linkPath);
    expect(readlinkSync(linkPath)).toBe(legacy);

    expect(maintainStableCliSymlink(configHome, envFor(dir))).toBe(linkPath);
    expect(readlinkSync(linkPath)).toBe(legacy);

    const newer = claudeCandidate(dir, "0.8.0");
    expect(maintainStableCliSymlink(configHome, envFor(dir))).toBe(linkPath);
    expect(readlinkSync(linkPath)).toBe(newer);
  });

  test("replaces a regular file left at the link path", () => {
    const dir = newRoot();
    const configHome = join(dir, "config");
    const { binDir, linkPath } = stableCliPaths(configHome);
    mkdirSync(binDir, { recursive: true });
    writeFileSync(linkPath, "a plain file, not a link");
    const candidate = legacyCandidate(dir, "0.7.1");
    expect(maintainStableCliSymlink(configHome, envFor(dir))).toBe(linkPath);
    expect(readlinkSync(linkPath)).toBe(candidate);
  });

  test("throws when a directory occupies the link path", () => {
    const dir = newRoot();
    const configHome = join(dir, "config");
    const { linkPath } = stableCliPaths(configHome);
    mkdirSync(linkPath, { recursive: true });
    legacyCandidate(dir, "0.7.1");
    expect(() => maintainStableCliSymlink(configHome, envFor(dir))).toThrow();
  });

  test("no candidate: no symlink and no directories created", () => {
    const dir = newRoot();
    const configHome = join(dir, "config");
    const { binDir, linkPath } = stableCliPaths(configHome);
    expect(maintainStableCliSymlink(configHome, envFor(dir))).toBeNull();
    expect(existsSync(binDir)).toBe(false);
    expect(existsSync(linkPath)).toBe(false);
  });
});
