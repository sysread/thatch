import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, symlinkSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ThatchDB, repoPathCache } from "../src/db";
import { detectRepoDetailed, canonicalWorktreeKeys } from "../src/git";
import { resolveUpstreamSlug, driftNotice, type UpstreamVerdict, type DriftRow } from "../src/repo-drift";
import { hygieneReport } from "../src/hygiene";
import { $ } from "bun";

/**
 * The identity-drift pipeline end to end: detectRepo's slug change fires
 * noteDrift through the real adapter, the ledger feeds the notice, and the
 * notice's upstream resolution caches definitive verdicts only.
 */

let root: string;
let repo: string;
let dbDir: string;
let db: ThatchDB;

async function git(cmd: string): Promise<void> {
  const parts = cmd.split(" ");
  await $`${{ raw: parts[0] }} ${parts.slice(1)}`.cwd(repo).quiet();
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "thatch-drift-test-"));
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
  db = new ThatchDB(join(dbDir, "test.db"));
});

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

describe("drift detection through detectRepoDetailed + the real adapter", () => {
  test("a remote change records the drift pair; a matching resolution records nothing", async () => {
    const cache = repoPathCache(db);

    const first = await detectRepoDetailed(repo, cache);
    expect(first).toEqual({ slug: "acme/widget", method: "remote" });
    expect(db.listIdentityDrifts()).toEqual([]);

    await git("git remote set-url origin https://github.com/acme/gadget.git");
    const second = await detectRepoDetailed(repo, cache);
    expect(second).toEqual({ slug: "acme/gadget", method: "remote" });
    const rows = db.listIdentityDrifts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ old_slug: "acme/widget", new_slug: "acme/gadget", dismissed: 0 });
    // Keyed on the writer's realpath form - the notice's candidate set must
    // contain it (asserted via the same lookup the renderer uses).
    expect(db.getIdentityDriftByPaths(canonicalWorktreeKeys(repo))!.old_slug).toBe("acme/widget");
  });

  test("a deleted directory never records drift (the recovery path only reads)", async () => {
    const cache = repoPathCache(db);
    await detectRepoDetailed(repo, cache);
    rmSync(repo, { recursive: true, force: true });
    const detection = await detectRepoDetailed(join(root, "gone"), cache);
    // The deleted-directory lookup degrades to the cache or "unknown" -
    // either way nothing new was recorded for it.
    expect(["cache", "unknown"]).toContain(detection.method);
    expect(db.listIdentityDrifts()).toEqual([]);
  });
});

describe("canonicalWorktreeKeys", () => {
  test("a symlinked project-directory leaf yields the writer's realpath as a candidate", () => {
    const real = join(root, "real-project");
    const link = join(root, "linked-project");
    mkdirSync(real, { recursive: true });
    symlinkSync(real, link);
    const keys = canonicalWorktreeKeys(link);
    // macOS tmpdirs arrive /var-spelled and realpath to /private/var - the
    // expectations are built from realpath, which is the writer's keying.
    expect(keys).toContain(realpathSync(real));
    expect(keys).toContain(link);
  });

  test("a symlinked parent is resolved by the second candidate", () => {
    const realParent = join(root, "real-parent");
    const linkParent = join(root, "linked-parent");
    mkdirSync(join(realParent, "proj"), { recursive: true });
    symlinkSync(realParent, linkParent);
    const keys = canonicalWorktreeKeys(join(linkParent, "proj"));
    expect(keys).toContain(realpathSync(join(realParent, "proj")));
  });
});

describe("resolveUpstreamSlug", () => {
  const ghOk = async () => true;

  test("a redirecting repo resolves to the new canonical name", async () => {
    const verdict = await resolveUpstreamSlug("acme/widget", {
      ghOk,
      ghRun: async () => ({ full_name: "acme/gadget" }),
    });
    expect(verdict).toEqual({ kind: "renamed", canonical: "acme/gadget" });
  });

  test("a repo that still answers under its own name is self", async () => {
    const verdict = await resolveUpstreamSlug("acme/widget", {
      ghOk,
      ghRun: async () => ({ full_name: "acme/widget" }),
    });
    expect(verdict).toEqual({ kind: "self" });
  });

  test("a 404 is definitive not-found", async () => {
    const verdict = await resolveUpstreamSlug("acme/widget", {
      ghOk,
      ghRun: async () => { throw new Error("gh: Not Found (HTTP 404)"); },
    });
    expect(verdict).toEqual({ kind: "not-found" });
  });

  test("an unparseable failure stays transport-failure, never a definitive verdict", async () => {
    const verdict = await resolveUpstreamSlug("acme/widget", {
      ghOk,
      ghRun: async () => { throw new Error("gh: auth failed - run gh auth login"); },
    });
    expect(verdict).toEqual({ kind: "transport-failure" });
  });

  test("no gh is transport-failure without spending the runner", async () => {
    let ran = false;
    const verdict = await resolveUpstreamSlug("acme/widget", {
      ghOk: async () => false,
      ghRun: async () => { ran = true; return {}; },
    });
    expect(verdict).toEqual({ kind: "transport-failure" });
    expect(ran).toBe(false);
  });

  test("a malformed response body is transport-failure, not a verdict", async () => {
    const verdict = await resolveUpstreamSlug("acme/widget", {
      ghOk,
      ghRun: async () => ({ unexpected: "shape" }),
    });
    expect(verdict).toEqual({ kind: "transport-failure" });
  });
});

describe("driftNotice", () => {
  let resolutions: number;

  function noticeDb(seed?: DriftRow): {
    getIdentityDriftByPaths(paths: string[]): DriftRow | null;
    setUpstreamVerdict(path: string, oldSlug: string, slug: string | null, checkedAt: number | null): void;
  } {
    const rows: DriftRow[] = seed ? [seed] : [];
    return {
      getIdentityDriftByPaths: (paths) => rows.find((r) => !r.dismissed && paths.includes(r.worktree_path)) ?? null,
      setUpstreamVerdict: (path, oldSlug, slug, checkedAt) => {
        const r = rows.find((x) => x.worktree_path === path && x.old_slug === oldSlug);
        if (r) { r.upstream_slug = slug; r.upstream_checked_at = checkedAt; }
      },
    };
  }

  const resolver = (verdict: UpstreamVerdict) => async () => { resolutions++; return verdict; };

  beforeEach(() => { resolutions = 0; });

  test("a renamed verdict renders the verified line and caches it", async () => {
    const storage = noticeDb({ worktree_path: "/wt", old_slug: "a/w", new_slug: "b/w", detected_at: 1, upstream_slug: null, upstream_checked_at: null, dismissed: 0 });
    const line = await driftNotice(storage, ["/wt"], resolver({ kind: "renamed", canonical: "c/x" }));
    expect(line).toContain("a/w was renamed to c/x upstream");
    expect(line).toContain("thatch stores rename a/w c/x");
    expect(resolutions).toBe(1);
    // The cached verdict survives: a second render does not re-resolve.
    const again = await driftNotice(storage, ["/wt"], resolver({ kind: "renamed", canonical: "c/x" }));
    expect(again).toContain("a/w was renamed to c/x upstream");
    expect(resolutions).toBe(1);
  });

  test("self and not-found render the unverified line but still cache the check", async () => {
    for (const verdict of [{ kind: "self" }, { kind: "not-found" }] as const) {
      resolutions = 0;
      const storage = noticeDb({ worktree_path: "/wt", old_slug: "a/w", new_slug: "b/w", detected_at: 1, upstream_slug: null, upstream_checked_at: null, dismissed: 0 });
      const line = await driftNotice(storage, ["/wt"], resolver(verdict as UpstreamVerdict));
      expect(line).toContain("Project identity changed from a/w to b/w");
      expect(resolutions).toBe(1);
      await driftNotice(storage, ["/wt"], resolver(verdict as UpstreamVerdict));
      expect(resolutions).toBe(1);
    }
  });

  test("a transport failure leaves the row retriable and renders unverified", async () => {
    const row: DriftRow = { worktree_path: "/wt", old_slug: "a/w", new_slug: "b/w", detected_at: 1, upstream_slug: null, upstream_checked_at: null, dismissed: 0 };
    const storage = noticeDb(row);
    const line = await driftNotice(storage, ["/wt"], resolver({ kind: "transport-failure" }));
    expect(line).toContain("Project identity changed from a/w to b/w");
    expect(row.upstream_checked_at).toBeNull();
    await driftNotice(storage, ["/wt"], resolver({ kind: "transport-failure" }));
    expect(resolutions).toBe(2);
  });

  test("dismissed rows never render; a deleted worktree's row is pruned by the hygiene render", async () => {
    const dismissed = noticeDb({ worktree_path: "/wt", old_slug: "a/w", new_slug: "b/w", detected_at: 1, upstream_slug: null, upstream_checked_at: null, dismissed: 1 });
    expect(await driftNotice(dismissed, ["/wt"], resolver({ kind: "renamed", canonical: "c/x" }))).toBeNull();

    // The prune rides hygieneReport's render pass: a row whose worktree
    // path no longer exists is deleted even when the current directory has
    // no drift of its own. (An unmounted worktree is the same code path -
    // its drift re-detects when it returns.)
    const vanished = join(root, "vanished");
    db.identityDriftReplace({ worktreePath: vanished, oldSlug: "a/w", newSlug: "b/w" });
    const notice = await hygieneReport(db, "acme/widget", repo, repoPathCache(db));
    expect(db.listIdentityDrifts()).toHaveLength(0);
    // The current worktree renders no drift line (no row for it).
    expect(notice ?? "").not.toContain("Project identity changed");
  });

  test("no drift row means no notice", async () => {
    expect(await driftNotice(noticeDb(), canonicalWorktreeKeys(repo), resolver({ kind: "self" }))).toBeNull();
  });
});
