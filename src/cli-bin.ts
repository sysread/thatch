import { mkdirSync, readFileSync, readlinkSync, readdirSync, renameSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { compareSemver } from "./version-check";

/**
 * The stable CLI symlink: <configHome>/thatch/bin/thatch, a plugin-owned
 * pointer to the newest runnable thatch binary across the host caches.
 *
 * The hosts install thatch into caches that never land on the user's PATH:
 * opencode's npm layout keeps one directory per timestamped generation
 * (~/.cache/opencode/npm/...), its legacy packages layout is a single
 * unversioned directory, and Claude Code keeps one directory per version
 * (~/.claude/plugins/cache/...). Only the plugin knows where the current
 * install lives. This module runs on every plugin load (the opencode
 * runtime and the MCP server startup) and re-points the stable symlink at
 * the best candidate, so a user link made by /thatch/install-cli never goes
 * stale: a plugin update refreshes the CLI together with the plugin on the
 * next load.
 *
 * The symlink's exec bit lives on its TARGET (chmod on a symlink is a no-op
 * on POSIX); candidates are required to carry the exec bit themselves. A
 * first-ever install lands on the next plugin load - config is loaded
 * before plugins during host startup, the same sequencing as the skill and
 * command installs.
 */

const OLD_BUN_SHEBANG = "#!/usr/bin/env bun";

export interface CliBinarySearchRoots {
  /** opencode's plugin cache root, e.g. ~/.cache/opencode. */
  opencodeCacheDir: string;
  /** Claude Code's plugin cache root, e.g. ~/.claude/plugins/cache. */
  claudePluginCacheDir: string;
}

interface Candidate {
  path: string;
  version: string;
  mtimeMs: number;
}

/** Default search roots from the environment (home/XDG). */
export function cliBinarySearchRoots(env: Record<string, string | undefined> = process.env): CliBinarySearchRoots {
  const home = env.HOME ?? "/tmp";
  return {
    opencodeCacheDir: join(env.XDG_CACHE_HOME ?? join(home, ".cache"), "opencode"),
    claudePluginCacheDir: join(env.CLAUDE_CONFIG_DIR ?? join(home, ".claude"), "plugins", "cache"),
  };
}

/**
 * A candidate is runnable when it exists as a regular file, carries an exec
 * bit, and is not the pre-0.6 launcher (whose `#!/usr/bin/env bun` shebang
 * fails on hosts without bun on PATH - the current bin/thatch is a POSIX sh
 * launcher that probes for a capable node or bun itself). Returns the stat
 * on success so callers need not stat again, or null when not runnable.
 */
function runnableStat(path: string): import("node:fs").Stats | null {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || (stat.mode & 0o111) === 0) return null;
    // The launcher is a small script, so reading it whole is cheap; the
    // shebang decision needs only its first line.
    const bytes = readFileSync(path);
    const firstLine = bytes.toString("utf8", 0, Math.min(bytes.length, 256)).split("\n", 1)[0].trimEnd();
    return firstLine === OLD_BUN_SHEBANG ? null : stat;
  } catch {
    return null;
  }
}

/**
 * Version of the package a candidate belongs to, read from the package.json
 * beside the bin directory (bin/thatch sits at <pkg>/bin/thatch). Falls back
 * to parsing a version out of the path (the Claude Code layout stores one as
 * a directory name) and finally to 0.0.0 so ranking stays total.
 */
function candidateVersion(path: string): string {
  const pkgRoot = join(path, "..", "..");
  try {
    const parsed = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8"));
    if (typeof parsed.version === "string") return parsed.version;
  } catch {
    // fall through to the path probe
  }
  const fromPath = path.match(/\/(\d+\.\d+\.\d+)\//);
  return fromPath ? fromPath[1] : "0.0.0";
}

function collectCandidates(roots: CliBinarySearchRoots): Candidate[] {
  const out: Candidate[] = [];
  const push = (path: string) => {
    const stat = runnableStat(path);
    if (!stat) return;
    out.push({ path, version: candidateVersion(path), mtimeMs: stat.mtimeMs });
  };

  // opencode npm layout: one directory per plugin generation under
  // @jeffober/thatch@latest; the newest generation wins.
  const npmLatest = join(roots.opencodeCacheDir, "npm", "@jeffober", "thatch@latest");
  for (const generation of listDir(npmLatest)) {
    push(join(npmLatest, generation, "node_modules", "@jeffober", "thatch", "bin", "thatch"));
  }

  // opencode legacy layout: a single checked-out package directory.
  push(join(roots.opencodeCacheDir, "packages", "@jeffober", "thatch@latest", "node_modules", "@jeffober", "thatch", "bin", "thatch"));

  // Claude Code plugin cache: one directory per installed version.
  const claudePlugin = join(roots.claudePluginCacheDir, "thatch", "thatch");
  for (const version of listDir(claudePlugin)) {
    push(join(claudePlugin, version, "bin", "thatch"));
  }
  return out;
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * The newest runnable thatch binary across the host caches, or null when no
 * cache holds a runnable install. Ranked by package version (semver), with
 * the file's mtime breaking ties - that is what makes the newest opencode
 * generation win when several generations carry the same version.
 */
export function findNewestThatchBinary(roots: CliBinarySearchRoots): string | null {
  const candidates = collectCandidates(roots).sort((a, b) => {
    const byVersion = compareSemver(b.version, a.version);
    if (byVersion !== 0) return byVersion;
    return b.mtimeMs - a.mtimeMs;
  });
  return candidates[0]?.path ?? null;
}

/** The plugin-owned bin directory and symlink path under configHome. */
export function stableCliPaths(configHome: string): { binDir: string; linkPath: string } {
  const binDir = join(configHome, "thatch", "bin");
  return { binDir, linkPath: join(binDir, "thatch") };
}

/**
 * Re-point the stable CLI symlink at the newest runnable cached binary.
 * Returns the symlink path, or null when no candidate exists (the symlink is
 * left absent rather than dangling). Throws on filesystem errors; callers
 * wrap it in the same best-effort try/catch as the neighboring installs.
 */
export function maintainStableCliSymlink(
  configHome: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const { binDir, linkPath } = stableCliPaths(configHome);
  const target = findNewestThatchBinary(cliBinarySearchRoots(env));
  if (!target) return null;

  try {
    if (readlinkSync(linkPath) === target) return linkPath;
  } catch {
    // ENOENT (first install) or an existing non-symlink: fall through and
    // (re)point. renameSync replaces a regular file too.
  }

  mkdirSync(binDir, { recursive: true });
  // Atomic re-point: build the new symlink beside the link, then rename over
  // the old one. The link path never dangles mid-update, and concurrent
  // loads converge on the same target instead of racing rm+ln. The staged
  // name carries the clock as well as the pid: if a load dies between
  // staging and the rename, the staged link survives, and a pid-only name
  // would make every later load in that process collide with the stale
  // staged file instead of completing.
  const staged = `${linkPath}.${process.pid}.${Date.now()}.tmp`;
  symlinkSync(target, staged);
  renameSync(staged, linkPath);
  return linkPath;
}
