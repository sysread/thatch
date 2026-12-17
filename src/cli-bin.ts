import { existsSync, mkdirSync, readFileSync, readlinkSync, readdirSync, renameSync, statSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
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

/**
 * True when dir is an entry of a colon-split PATH - by exact entry or by
 * resolved path, so a PATH carrying `/home/u/bin` matches both that string
 * and `~/bin`-style spellings of the same directory. Empty entries (a bare
 * `::` segment, meaning "the current directory") never match: a relative
 * directory is not a sensible link target.
 */
export function isDirOnPath(dir: string, pathEnv: string): boolean {
  const want = resolve(dir);
  return pathEnv.split(":").some((entry) => entry.length > 0 && (entry === dir || resolve(entry) === want));
}

/**
 * True when the path exists and is owned by root. A missing directory reads
 * as not root-owned because the offer creates it as the running user (plain
 * mkdir, never sudo), which makes it user-owned by construction.
 */
export function isRootOwned(path: string): boolean {
  try {
    return statSync(path).uid === 0;
  } catch {
    return false;
  }
}

export type CliPathOfferResult = "existing" | "no-stable" | "declined" | "refused" | "linked" | "verify-failed";

/**
 * Everything the PATH-link offer touches, injected so the flow runs in
 * tests without a terminal. The setup command passes the real versions:
 * a readline question over its own stdin/stdout, `which` for the
 * already-on-PATH probe, and a spawnSync `--version` runner.
 */
export interface CliPathOfferDeps {
  /** The stable symlink to link from (<configHome>/thatch/bin/thatch). */
  stableLink: string;
  /** The user's PATH, colon-joined. */
  pathEnv: string;
  /** The user's home directory (where the suggested defaults live). */
  home: string;
  /** Resolves a bare `thatch` on PATH; null when nothing resolves. */
  whichThatch: () => string | null;
  /** True when the path exists and is root-owned (see isRootOwned). */
  rootOwned: (path: string) => boolean;
  /** One interactive question; resolves with the user's typed line. */
  ask: (prompt: string) => Promise<string>;
  /** Report lines (stdout, or the --mcp-json stderr detour). */
  say: (line: string) => void;
  /** Runs `<linkPath> --version`; returns the version, or null when it fails. */
  verify: (linkPath: string) => string | null;
}

/**
 * The interactive PATH-link offer `thatch setup --claude`/`--cursor` makes
 * after a full install: ask whether to link the CLI, ask where, then link
 * the stable symlink into the chosen directory and verify it. The safety
 * rules are the /thatch/install-cli command's rules
 * (artifacts/commands/install-cli.md) in code, so the offer and the command
 * share one source of truth:
 *
 * - an existing `thatch` anywhere on PATH (npm -g, nix, a dev checkout) is
 *   never clobbered - the offer is skipped with a note instead
 * - an existing <dir>/thatch entry is never overwritten
 * - root-owned directories are refused; a missing directory is created as
 *   the running user (never with sudo)
 * - a directory missing from PATH still links, with the export line shown
 *   for the user to add to their shell rc themselves
 *
 * The suggested defaults are $HOME/bin first, then $HOME/.local/bin; an
 * empty answer takes the first.
 */
export async function offerCliPathLink(deps: CliPathOfferDeps): Promise<CliPathOfferResult> {
  const existing = deps.whichThatch();
  if (existing) {
    deps.say(`thatch is already on PATH at ${existing} - an existing install is never clobbered, so the CLI link offer is skipped.`);
    return "existing";
  }
  // runnableStat follows the symlink to the cached binary, so this checks
  // the stable link's target: file, exec bit, not the pre-0.6 launcher.
  if (!runnableStat(deps.stableLink)) {
    deps.say(`No cached thatch install to link yet; the plugin creates ${deps.stableLink} on its first load after an install.`);
    return "no-stable";
  }
  const yesNo = (await deps.ask("Put the thatch CLI on your PATH? [Y/n] ")).trim().toLowerCase();
  if (yesNo === "n" || yesNo === "no") return "declined";

  const firstDefault = join(deps.home, "bin");
  const secondDefault = join(deps.home, ".local", "bin");
  const typed = (await deps.ask(`Directory to link into (${firstDefault} is the default; ${secondDefault} works too): `)).trim();
  const dir = expandTilde(typed.length > 0 ? typed : firstDefault, deps.home);

  if (deps.rootOwned(dir)) {
    deps.say(`Refusing to link into ${dir}: it is root-owned. Pick a directory you own.`);
    return "refused";
  }
  const linkPath = join(dir, "thatch");
  if (existsSync(linkPath)) {
    deps.say(`Refusing to overwrite the existing ${linkPath}. Remove it yourself if it is stale, then re-run setup.`);
    return "refused";
  }
  mkdirSync(dir, { recursive: true });

  if (!isDirOnPath(dir, deps.pathEnv)) {
    deps.say(`${dir} is not on your PATH - thatch will not work in a terminal until it is.`);
    deps.say("Add this line to your shell rc yourself (setup never edits it):");
    deps.say(`  export PATH="${dir}:$PATH"`);
  }

  symlinkSync(deps.stableLink, linkPath);

  const version = deps.verify(linkPath);
  if (version === null) {
    deps.say(`Linked ${deps.stableLink} to ${linkPath}, but ${linkPath} --version failed - check that node >= 22.13 or bun >= 1.4.2 is on PATH.`);
    return "verify-failed";
  }
  deps.say(`Linked ${deps.stableLink} to ${linkPath} (thatch ${version}).`);
  deps.say("The link tracks the plugin install: a plugin update refreshes the CLI together with the plugin on the next load.");
  return "linked";
}

/** `$HOME`-relative spellings (`~`, `~/bin`) resolve against the user's home. */
function expandTilde(dir: string, home: string): string {
  if (dir === "~") return home;
  if (dir.startsWith("~/")) return join(home, dir.slice(2));
  return dir;
}
