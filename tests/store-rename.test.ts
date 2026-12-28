import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { ThatchDB, repoPathCache } from "../src/db";

/**
 * The rename transaction's contract (issue #34): every store-referencing
 * row moves in one transaction, refusals never mutate, the routing cache
 * and the chat project binding repoint with everything else, and --force's
 * pre-dismissed inverse drift rows survive the rename's own drift cleanup.
 */

let dbDir: string;
let dbPath: string;
let db: ThatchDB;

const OLD = "acme/widget";
const NEW = "acme/gadget";

function makeEmbed(seed: number, dim = 384): Float32Array {
  const vec = new Float32Array(dim);
  let h = seed;
  for (let i = 0; i < dim; i++) {
    h ^= h << 13;
    h ^= h >>> 17;
    h ^= h << 5;
    h |= 0;
    vec[i] = h / 0x80000000;
  }
  return vec;
}

/** Raw handle for seeding/verifying the tables that have no public write
 *  API (the plain store columns) and for the FK-cleanliness check. No
 *  options object: bun 1.4.x (the mise-pinned version) rejects a
 *  readonly-flag-less options shape that 1.4.5 accepts. */
function raw(): Database {
  return new Database(dbPath);
}

beforeEach(() => {
  dbDir = mkdtempSync(join(tmpdir(), "thatch-rename-test-"));
  dbPath = join(dbDir, "test.db");
  db = new ThatchDB(dbPath);
});

afterEach(() => {
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});

/** Seeds every rewrite target with at least one row under OLD. */
function seedAll(): { embedding: Float32Array; predictionId: string } {
  db.ensureStore(OLD);
  const emb = makeEmbed(7);
  db.remember(OLD, "Test Label", "# Test Label\n\ncontent", emb, "m");
  db.remember(OLD, "Second Label", "# Second Label\n\nmore", makeEmbed(8), "m");

  const rdb = raw();
  try {
    rdb.run("INSERT OR IGNORE INTO dedup_pairs (store, slug_a, slug_b, status, checked_at) VALUES (?, 'test-label', 'second-label', 'keep-both', '2026-12-28T00:00:00Z')", [OLD]);
    rdb.run("INSERT OR IGNORE INTO memory_tombstones (store, slug, label, content_hash) VALUES (?, 'gone', 'Gone', 'hash-1')", [OLD]);
    rdb.run("INSERT OR IGNORE INTO repo_paths (worktree_path, main_path, repo_slug, resolved_at) VALUES ('/tmp/wt-a', '/tmp/main-a', ?, 1)", [OLD]);
    rdb.run("INSERT OR IGNORE INTO repo_paths (worktree_path, main_path, repo_slug, resolved_at) VALUES ('/tmp/wt-b', '/tmp/main-b', ?, 1)", [OLD]);
    rdb.run("INSERT OR IGNORE INTO chat_sessions (session_id, name, project, registered_at, last_seen) VALUES ('ses_a', 'al-go-rithm-a0001', ?, '2026-12-28T00:00:00Z', '2026-12-28T00:00:00Z')", [OLD]);
  } finally {
    rdb.close();
  }

  const predictionId = db.createPrediction(OLD, "prefer minimal dependencies", "user said", makeEmbed(9), "m");
  // prediction_matchers has no create-path on ThatchDB (matchers are minted
  // by prediction_update), so seed the row raw.
  const bdb = raw();
  try {
    bdb.run("INSERT OR IGNORE INTO prediction_matchers (id, store, description) VALUES ('pm-1', ?, 'matcher for minimal dependencies')", [OLD]);
    bdb.run("INSERT OR IGNORE INTO prediction_dedup_pairs (store, id_a, id_b, status) VALUES (?, 'id-a', 'id-b', 'checked')", [OLD]);
    bdb.run("INSERT OR IGNORE INTO behaviors (id, store, statement) VALUES ('bh-1', ?, 'run the gate before committing')", [OLD]);
    bdb.run("INSERT OR IGNORE INTO behavior_matchers (id, store, description) VALUES ('bm-1', ?, 'matcher for gate behavior')", [OLD]);
    bdb.run("INSERT OR IGNORE INTO locutus_rules (id, store, statement) VALUES ('lr-1', ?, 'plain sentences, no em dashes')", [OLD]);
    bdb.run("INSERT OR IGNORE INTO locutus_matchers (id, store, description) VALUES ('lm-1', ?, 'matcher for drafting surface')", [OLD]);
  } finally {
    bdb.close();
  }
  return { embedding: emb, predictionId };
}

describe("renameStore", () => {
  test("happy path repoints every rewrite target and preserves content", () => {
    const { embedding, predictionId } = seedAll();
    const result = db.renameStore(OLD, NEW);
    expect(result.ok).toBe(true);

    const rdb = raw();
    try {
      // Store rows: NEW exists, OLD gone.
      const stores = rdb.query("SELECT name FROM stores ORDER BY name").all() as any[];
      expect(stores.map((s) => s.name).sort()).toEqual([NEW, "global"]);
      // Entries moved with embeddings intact (the BLOB comes back as bytes;
      // view them at 4-byte stride to compare float elements).
      const entry = rdb.query("SELECT label, embedding, store FROM entries WHERE label = 'Test Label'").get() as any;
      expect(entry.store).toBe(NEW);
      const bytes = new Uint8Array(entry.embedding);
      expect(new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)).toEqual(embedding);
      // Plain store columns moved (old name has no stragglers anywhere).
      for (const table of ["dedup_pairs", "memory_tombstones", "prediction_matchers", "predictions", "prediction_dedup_pairs", "behaviors", "behavior_matchers", "locutus_rules", "locutus_matchers"]) {
        const n = (rdb.query(`SELECT COUNT(*) AS n FROM ${table} WHERE store = ?`).get(NEW) as any).n;
        expect(n).toBeGreaterThan(0);
        const stale = (rdb.query(`SELECT COUNT(*) AS n FROM ${table} WHERE store = ?`).get(OLD) as any).n;
        expect(stale).toBe(0);
      }
      // The prediction's id is unchanged (id-keyed edges/provenance stay intact).
      const pred = rdb.query("SELECT id FROM predictions WHERE store = ?").get(NEW) as any;
      expect(pred.id).toBe(predictionId);
      // chat project binding repointed.
      const chat = rdb.query("SELECT project FROM chat_sessions WHERE session_id = 'ses_a'").get() as any;
      expect(chat.project).toBe(NEW);
      // Routing cache repointed (UPDATE, not DELETE - recovery survives).
      const paths = rdb.query("SELECT worktree_path, repo_slug FROM repo_paths ORDER BY worktree_path").all() as any[];
      expect(paths).toEqual([
        { worktree_path: "/tmp/wt-a", repo_slug: NEW },
        { worktree_path: "/tmp/wt-b", repo_slug: NEW },
      ]);
      // FK cleanliness after the rename (fresh DBs have no orphans).
      const fk = rdb.query("PRAGMA foreign_key_check").all();
      expect(fk).toEqual([]);
    } finally {
      rdb.close();
    }
  });

  test("a collision refuses and leaves the old store fully intact", () => {
    seedAll();
    db.ensureStore(NEW);
    const result = db.renameStore(OLD, NEW);
    expect(result.ok).toBe(false);
    expect((result as any).error).toContain("already exists");
    const rdb = raw();
    try {
      const stores = rdb.query("SELECT name FROM stores").all() as any[];
      expect(stores.map((s) => s.name).sort()).toEqual([NEW, OLD, "global"]);
      const n = (rdb.query("SELECT COUNT(*) AS n FROM entries WHERE store = ?").get(OLD) as any).n;
      expect(n).toBe(2);
    } finally {
      rdb.close();
    }
  });

  test("a missing store refuses", () => {
    const result = db.renameStore("nope/nowhere", NEW);
    expect(result.ok).toBe(false);
    expect((result as any).error).toContain('no store named "nope/nowhere"');
  });

  test("a same-name rename refuses as a no-op", () => {
    seedAll();
    const result = db.renameStore(OLD, OLD);
    expect(result.ok).toBe(false);
    expect((result as any).error).toContain("already has that name");
  });

  test("reserved names refuse in both directions", () => {
    seedAll();
    for (const [from, to] of [["global", NEW], [OLD, "global"], ["unknown", NEW], [OLD, "unknown"]] as const) {
      if (from !== OLD && from !== "global" && from !== "unknown") continue;
      const result = db.renameStore(from, to);
      expect(result.ok).toBe(false);
      expect((result as any).error).toContain("reserved");
    }
    // The failed global->NEW attempt must have left OLD untouched.
    expect(db.listStores()).toContain(OLD);
  });

  test("a busy write lock refuses with a retry message, no mutation", () => {
    seedAll();
    const holder = new Database(dbPath);
    try {
      holder.exec("BEGIN IMMEDIATE");
      holder.run("INSERT OR IGNORE INTO stores (name) VALUES ('lock-probe')");
      const result = db.renameStore(OLD, NEW);
      expect(result.ok).toBe(false);
      expect((result as any).error).toContain("busy");
    } finally {
      try { holder.exec("ROLLBACK"); } catch { /* already closed */ }
      holder.close();
    }
    // After the lock clears, the rename works.
    const result = db.renameStore(OLD, NEW);
    expect(result.ok).toBe(true);
  }, 20_000);

  test("a rename resolves every drift row naming the old store, dismissed or not", () => {
    seedAll();
    db.identityDriftReplace({ worktreePath: "/tmp/wt-a", oldSlug: OLD, newSlug: "somewhere/else" });
    db.identityDriftReplace({ worktreePath: "/tmp/wt-b", oldSlug: "other/repo", newSlug: OLD, dismissed: 1 });
    db.renameStore(OLD, NEW);
    const rows = db.listIdentityDrifts();
    // The OLD-naming row is resolved; the row for other/repo survives
    // (its old_slug is "other/repo"), still dismissed.
    expect(rows).toHaveLength(1);
    expect(rows[0]!.old_slug).toBe("other/repo");
  });

  test("--force's inverseDismissPaths pre-writes dismissed inverse rows; the cleanup DELETE spares them", () => {
    seedAll();
    const result = db.renameStore(OLD, NEW, { inverseDismissPaths: ["/tmp/wt-a", "/tmp/wt-b"] });
    expect(result.ok).toBe(true);
    const rows = db.listIdentityDrifts();
    // The inverse rows (old_slug = NEW) survive the rename's own cleanup,
    // which deletes only old_slug = OLD.
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r).toMatchObject({ old_slug: NEW, new_slug: OLD, dismissed: 1 });
    }
  });
});

describe("identity_drift accessors and the repoPathCache adapter", () => {
  test("noteDrift records a new pair; same-pair re-detection preserves dismissal and verdict; different-pair overwrites wholesale", () => {
    const cache = repoPathCache(db);

    cache.noteDrift!("/wt", "old/repo", "new/repo");
    let row = db.identityDriftGet("/wt");
    expect(row).toMatchObject({ old_slug: "old/repo", new_slug: "new/repo", dismissed: 0 });

    // Dismiss + cache a definitive verdict, then re-detect the SAME pair:
    // dismissal and the verdict must both survive.
    db.identityDriftReplace({ worktreePath: "/wt", oldSlug: "old/repo", newSlug: "new/repo", dismissed: 1 });
    db.setUpstreamVerdict("/wt", "old/repo", "upstream/repo", Date.now());
    cache.noteDrift!("/wt", "old/repo", "new/repo");
    row = db.identityDriftGet("/wt");
    expect(row!.dismissed).toBe(1);
    expect(row!.upstream_slug).toBe("upstream/repo");

    // A DIFFERENT pair overwrites wholesale: un-dismissed, verdict cleared.
    cache.noteDrift!("/wt", "new/repo", "newer/repo");
    row = db.identityDriftGet("/wt");
    expect(row).toMatchObject({ old_slug: "new/repo", new_slug: "newer/repo", dismissed: 0, upstream_slug: null, upstream_checked_at: null });
  });
});
