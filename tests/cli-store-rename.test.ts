import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ThatchDB } from "../src/db";
import { stores, renameStore } from "../src/cli/commands/memory";
import { $ } from "bun";

/**
 * The `stores` namespace's CLI contract: the bare-and-stray-token cases
 * keep the old leaf's listing behavior byte-for-byte, the rename child
 * refuses per the outcome matrix with one-line messages, and the
 * diagnosis mode is read-only.
 */

let root: string;
let repo: string;
let dbDir: string;
let dbPath: string;
let db: ThatchDB;
let origCwd: string;
let logged: string[];
let errored: string[];



async function git(cmd: string): Promise<void> {
  const parts = cmd.split(" ");
  await $`${{ raw: parts[0] }} ${parts.slice(1)}`.cwd(repo).quiet();
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "thatch-cli-rename-test-"));
  repo = join(root, "checkout");
  mkdirSync(repo, { recursive: true });
  await $`git init`.cwd(repo).quiet();
  await $`git config user.email test@example.com`.cwd(repo).quiet();
  await $`git config user.name Test`.cwd(repo).quiet();
  writeFileSync(join(repo, ".gitkeep"), "");
  await $`git add .gitkeep`.cwd(repo).quiet();
  await $`git commit -m init`.cwd(repo).quiet();
  await $`git remote add origin https://github.com/acme/widget.git`.cwd(repo).quiet();

  dbDir = join(root, "db");
  dbPath = join(dbDir, "test.db");
  db = new ThatchDB(dbPath);
  origCwd = process.cwd();
  process.chdir(repo);

  logged = [];
  errored = [];
  resetExitCode();
  console.log = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  console.error = (...args: unknown[]) => { errored.push(args.map(String).join(" ")); };
  process.exit = ((code?: number) => { out.exitCode = code ?? 1; throw new Error("exit"); }) as typeof process.exit;
});


let out: { exitCode: number | null };

function resetExitCode(): void {
  // A fresh object per test: property access defeats TS's control-flow
  // narrowing (the process.exit stub assigns the field from inside a
  // closure the compiler does not track).
  out = { exitCode: null };
}

afterEach(() => {
  process.exit = origExit;
  console.log = origLog;
  console.error = origErr;
  process.chdir(origCwd);
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const origLog = console.log;
const origErr = console.error;
const origExit = process.exit;

function ctx() {
  return { db, dbPath, defaultStore: async () => "acme/widget" } as Parameters<typeof stores.run>[1];
}

async function run(args: string[]): Promise<void> {
  // Rename tests dispatch through renameStore.run - the SAME seam the CLI
  // dispatcher uses (bin/thatch.ts resolveEntry descends into the rename
  // child; stores.run never sees it). The failure wrapper catches the
  // process.exit stub's throw, which is the expected refusal path.
  const [sub, ...rest] = args;
  if (sub === "rename") {
    try {
      await renameStore.run(rest, ctx());
    } catch (err: any) {
      if (!err?.message?.startsWith("exit")) throw err;
    }
    return;
  }
  try {
    await stores.run(args, ctx());
  } catch (err: any) {
    if (!err?.message?.startsWith("exit")) throw err;
  }
}

describe("the stores namespace", () => {
  test("bare stores, stray positionals, and unknown flag tokens all list stores (legacy behavior)", async () => {
    db.ensureStore("acme/widget");
    db.ensureStore("global");
    await run([]);
    // The legacy leaf logged ONE call with the newline-joined list; the
    // namespace preserves that shape byte-for-byte.
    expect(logged).toEqual(["acme/widget\nglobal"]);

    logged = [];
    await run(["--foo", "-x", "stray", "tokens"]);
    expect(logged).toEqual(["acme/widget\nglobal"]);
  });

  test("stores list lists stores (not memories)", async () => {
    db.ensureStore("acme/widget");
    await run(["list"]);
    expect(logged).toEqual(["acme/widget\nglobal"]);
  });
});

describe("stores rename", () => {
  test("a happy rename prints what moved, with no guard warning", async () => {
    db.ensureStore("acme/widget");
    db.remember("acme/widget", "L", "# L\n\nc", new Float32Array([1, 0, 0]), "m");
    await git("git remote set-url origin https://github.com/acme/gadget.git");
    await run(["rename", "acme/widget", "acme/gadget"]);
    expect(logged[0]).toBe('renamed store "acme/widget" -> "acme/gadget"');
    expect(logged.join("\n")).toContain("entries: 1 row moved");
    expect(errored.join("\n")).not.toContain("WARNING");
    expect(db.listStores()).toEqual(["acme/gadget", "global"]);
  });

  test("a derivation fight refuses with the fix named, exit 1", async () => {
    db.ensureStore("acme/widget");
    await run(["rename", "acme/widget", "acme/gadget"]);
    expect(out.exitCode).toBe(1);
    expect(errored.join(" ")).toContain("still derives");
    expect(errored.join(" ")).toContain("--force");
    expect(db.listStores()).toContain("acme/widget");
  });

  test("--force renames through the derivation fight, warns, and pre-dismisses the inverse notice", async () => {
    db.ensureStore("acme/widget");
    await run(["rename", "acme/widget", "acme/gadget", "--force"]);
    expect(out.exitCode).toBeNull();
    expect(db.listStores()).toEqual(["acme/gadget", "global"]);
    expect(errored.join(" ")).toContain("WARNING");
    // The pre-dismissed inverse row covers this directory's canonical path.
    const rows = db.listIdentityDrifts();
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows.every((r) => r.old_slug === "acme/gadget" && r.new_slug === "acme/widget" && r.dismissed === 1)).toBe(true);
    expect(logged.concat(errored).join(" ")).toContain("dismissed");
  });

  test("reserved names refuse in both directions", async () => {
    db.ensureStore("acme/widget");
    await run(["rename", "global", "acme/other"]);
    expect(out.exitCode).toBe(1);
    expect(errored.join(" ")).toContain("reserved");
    resetExitCode();
    await run(["rename", "acme/widget", "unknown"]);
    expect(out.exitCode).toBe(1);
    expect(errored.join(" ")).toContain("reserved");
    expect(db.listStores()).toEqual(["acme/widget", "global"]);
  });

  test("collision and missing-store refusals name the problem, exit 1", async () => {
    db.ensureStore("acme/widget");
    db.ensureStore("acme/gadget");
    // Re-point the remote first: the guard would otherwise fire first (this
    // directory still derives the old name), and the collision is the
    // refusal under test.
    await git("git remote set-url origin https://github.com/acme/gadget.git");
    await run(["rename", "acme/widget", "acme/gadget"]);
    expect(out.exitCode).toBe(1);
    expect(errored.join(" ")).toContain("already exists");
    resetExitCode();
    await run(["rename", "nope/nowhere", "acme/other"]);
    expect(out.exitCode).toBe(1);
    expect(errored.join(" ")).toContain('no store named "nope/nowhere"');
  });

  test("the diagnosis mode is read-only and suggests the command", async () => {
    db.ensureStore("acme/widget");
    // Seed drift for this directory via the real detection path: the
    // remote points at widget; a row claiming widget -> gadget makes the
    // diagnosis report it.
    const cache = (await import("../src/db")).repoPathCache(db);
    const { detectRepoDetailed } = await import("../src/git");
    await detectRepoDetailed(repo, cache);
    await git("git remote set-url origin https://github.com/acme/gadget.git");
    await detectRepoDetailed(repo, cache);

    await run(["rename"]);
    expect(out.exitCode).toBeNull();
    expect(logged.join("\n")).toContain("derived identity for this directory: acme/gadget");
    expect(logged.join("\n")).toContain("drift: acme/widget -> acme/gadget");
    expect(logged.join("\n")).toContain("suggested: thatch stores rename acme/widget acme/gadget");
    // Read-only: the drift row survived the diagnosis.
    expect(db.listIdentityDrifts()).toHaveLength(1);
  });

  test("--dismiss deletes non-dismissed rows and reports the count", async () => {
    db.identityDriftReplace({ worktreePath: join(root, "a"), oldSlug: "acme/widget", newSlug: "acme/gadget" });
    db.identityDriftReplace({ worktreePath: join(root, "b"), oldSlug: "acme/widget", newSlug: "acme/gadget", dismissed: 1 });
    await run(["rename", "--dismiss", "acme/widget"]);
    expect(out.exitCode).toBeNull();
    expect(logged.join(" ")).toContain('dismissed 1 drift notice for "acme/widget"');
    const rows = db.listIdentityDrifts();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.dismissed).toBe(1);
  });

  test("--dismiss without a slug is a usage error", async () => {
    await run(["rename", "--dismiss"]);
    expect(out.exitCode).toBe(1);
    expect(errored.join(" ")).toContain("exactly one store slug");
  });

  test("rename with one operand is a usage error", async () => {
    await run(["rename", "acme/widget"]);
    expect(out.exitCode).toBe(1);
    expect(errored.join(" ")).toContain("exactly <old> <new>");
  });
});
