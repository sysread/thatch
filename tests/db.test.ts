import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { ThatchDB, cosineSimilarity, MEMORY_HELD_MARKER } from "../src/db";

let dbPath: string;
let dbDir: string;
let db: ThatchDB;

beforeEach(() => {
  dbDir = mkdtempSync(join(tmpdir(), "thatch-test-"));
  dbPath = join(dbDir, "test.db");
  db = new ThatchDB(dbPath);
});

afterEach(() => {
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// constructor
// ---------------------------------------------------------------------------

describe("ThatchDB constructor", () => {
  test("creates the database's parent directory if it does not exist", () => {
    const root = mkdtempSync(join(tmpdir(), "thatch-fresh-"));
    // Nested, not-yet-created path — mirrors a fresh ~/.config/thatch install.
    const nestedPath = join(root, "config", "thatch", "thatch.db");
    // Construction must not throw with SQLITE_CANTOPEN; a fresh DB is usable
    // and seeded with the global store.
    const fresh = new ThatchDB(nestedPath);
    try {
      expect(fresh.listStores()).toContain("global");
    } finally {
      fresh.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// cosineSimilarity
// ---------------------------------------------------------------------------

describe("cosineSimilarity", () => {
  test("identical vectors score 1", () => {
    const a = new Float32Array([1, 2, 3]);
    const score = cosineSimilarity(a, a);
    expect(score).toBeCloseTo(1, 5);
  });

  test("orthogonal vectors score 0", () => {
    const a = new Float32Array([1, 0]);
    const b = new Float32Array([0, 1]);
    const score = cosineSimilarity(a, b);
    expect(score).toBeCloseTo(0, 5);
  });

  test("opposite vectors score -1", () => {
    const a = new Float32Array([1, 0]);
    const b = new Float32Array([-1, 0]);
    const score = cosineSimilarity(a, b);
    expect(score).toBeCloseTo(-1, 5);
  });

  test("zero vector returns 0", () => {
    const a = new Float32Array([0, 0]);
    const b = new Float32Array([1, 0]);
    const score = cosineSimilarity(a, b);
    expect(score).toBe(0);
  });

  test("normalized vectors within [0, 1]", () => {
    const a = new Float32Array([0.6, 0.8]);
    const b = new Float32Array([0.8, 0.6]);
    const score = cosineSimilarity(a, b);
    expect(score).toBeCloseTo(0.96, 2);
  });

  test("throws on dimension mismatch", () => {
    const a = new Float32Array([1, 0]);
    const b = new Float32Array([1, 0, 0]);
    expect(() => cosineSimilarity(a, b)).toThrow("dimension mismatch");
  });
});

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

describe("schema", () => {
  test("creates stores and entries tables", () => {
    const rows = db.listStores();
    // global is seeded automatically
    expect(rows).toContain("global");
    expect(rows.length).toBe(1);
  });

  test("global store exists at init", () => {
    const stores = db.listStores();
    expect(stores).toEqual(["global"]);
  });
});

// ---------------------------------------------------------------------------
// Stores
// ---------------------------------------------------------------------------

describe("stores", () => {
  test("listStores returns all stores", () => {
    db.ensureStore("foo");
    db.ensureStore("bar");
    const stores = db.listStores();
    expect(stores).toContain("global");
    expect(stores).toContain("foo");
    expect(stores).toContain("bar");
  });

  test("ensureStore is idempotent", () => {
    db.ensureStore("foo");
    db.ensureStore("foo");
    const stores = db.listStores();
    expect(stores.filter((s) => s === "foo").length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// slugify
// ---------------------------------------------------------------------------

describe("slugify", () => {
  test("lowercases and replaces spaces with hyphens", () => {
    expect(db.slugify("Hello World")).toBe("hello-world");
  });

  test("strips special characters", () => {
    expect(db.slugify("foo:bar!@#baz")).toBe("foobarbaz");
  });

  test("preserves hyphens and underscores", () => {
    expect(db.slugify("my_memory-name")).toBe("my_memory-name");
  });

  test("collapses multiple hyphens", () => {
    expect(db.slugify("a   b")).toBe("a-b");
  });

  test("trims whitespace", () => {
    expect(db.slugify("  hello  ")).toBe("hello");
  });

  test("preserves non-ASCII letters so distinct labels get distinct slugs", () => {
    const a = db.slugify("日本語のメモ");
    const b = db.slugify("Кириллица");
    expect(a).not.toBe("");
    expect(b).not.toBe("");
    expect(a).not.toBe(b);
  });

  test("all-symbol labels fall back to a non-empty hash slug", () => {
    const a = db.slugify("!!!");
    const b = db.slugify("???");
    expect(a).not.toBe("");
    expect(a).not.toBe(b);
  });
});

// ---------------------------------------------------------------------------
// remember
// ---------------------------------------------------------------------------

describe("remember", () => {
  const emb = new Float32Array(4).fill(0.1);

  test("writes a new entry and auto-creates the store", () => {
    const result = db.remember("my-project", "Test Label", "# Test Label\n\nSome content", emb, "test-model");
    expect(result.ok).toBe(true);

    const stores = db.listStores();
    expect(stores).toContain("my-project");
  });

  test("rejects duplicate label without overwrite", () => {
    db.remember("s", "label", "content", emb, "m");
    const result = db.remember("s", "label", "content 2", emb, "m");
    expect(result.ok).toBe(false);
    expect((result as any).error).toContain("already exists");
  });

  test("new entry defaults archived to false", () => {
    db.remember("s", "label", "content", emb, "m");
    const entry = db.showEntry("s", "label");
    expect(entry?.archived).toBe(false);
  });

  test("can create an entry with archived: true", () => {
    db.remember("s", "label", "content", emb, "m", { archived: true });
    const entry = db.showEntry("s", "label");
    expect(entry?.archived).toBe(true);
  });

  test("updating a non-archived entry preserves archived=false when omitted", () => {
    db.remember("s", "label", "original", emb, "m");
    db.remember("s", "label", "updated", emb, "m", { overwrite: true });
    const entry = db.showEntry("s", "label");
    expect(entry?.archived).toBe(false);
    expect(entry?.content).toBe("updated");
  });

  test("updating a non-archived entry can set archived: true", () => {
    db.remember("s", "label", "original", emb, "m");
    db.remember("s", "label", "updated", emb, "m", { overwrite: true, archived: true });
    const entry = db.showEntry("s", "label");
    expect(entry?.archived).toBe(true);
  });

  test("updating an archived entry requires archived param", () => {
    db.remember("s", "label", "original", emb, "m", { archived: true });
    const result = db.remember("s", "label", "updated", emb, "m", { overwrite: true });
    expect(result.ok).toBe(false);
    expect((result as any).error).toContain("archived");
  });

  test("updating an archived entry with archived: true keeps it archived", () => {
    db.remember("s", "label", "original", emb, "m", { archived: true });
    db.remember("s", "label", "updated", emb, "m", { overwrite: true, archived: true });
    const entry = db.showEntry("s", "label");
    expect(entry?.archived).toBe(true);
  });

  test("updating an archived entry with archived: false unarchives it", () => {
    db.remember("s", "label", "original", emb, "m", { archived: true });
    db.remember("s", "label", "updated", emb, "m", { overwrite: true, archived: false });
    const entry = db.showEntry("s", "label");
    expect(entry?.archived).toBe(false);
  });

  test("overwrites when overwrite: true", () => {
    db.remember("s", "label", "original", emb, "m");
    const result = db.remember("s", "label", "updated", emb, "m", { overwrite: true });
    expect(result.ok).toBe(true);

    const entry = db.showEntry("s", "label");
    expect(entry?.content).toBe("updated");
  });

  test("interleaved writes from two handles on one file leave one row (label maintenance under concurrency)", () => {
    // The November 2026 incident class: a session and its extraction
    // child both run memory maintenance on the same store. Whatever
    // order the calls land in, the (slug, store) primary key plus the
    // atomic upsert must leave exactly one row carrying the newest
    // content - never a near-duplicate pair.
    const db2 = new ThatchDB(dbPath);
    try {
      db.remember("s", "Shared Label", "content one", emb, "m");
      expect(db2.remember("s", "Shared Label", "content two", emb, "m", { overwrite: true }).ok).toBe(true);
      expect(db.remember("s", "Shared Label", "content three", emb, "m", { overwrite: true }).ok).toBe(true);
      expect(db2.remember("s", "Shared Label", "content four", emb, "m", { overwrite: true }).ok).toBe(true);
    } finally {
      db2.close();
    }

    const raw = new Database(dbPath);
    const rows = raw.query("SELECT content FROM entries WHERE store = ?").all("s") as { content: string }[];
    raw.close();
    expect(rows.length).toBe(1);
    expect(rows[0].content).toBe("content four");
  });

  test("stores branch and confidence metadata", () => {
    db.remember("s", "branch-test", "content", emb, "m", {
      branch: "feature/x",
      confidence: 7,
    });

    const entry = db.showEntry("s", "branch-test");
    expect(entry?.branch).toBe("feature/x");
    expect(entry?.confidence).toBe(7);
  });

  test("round-trips an embedding that is a view into a larger buffer", () => {
    // Simulates transformers.js returning a tensor view: the Float32Array
    // starts at a non-zero byteOffset inside a larger ArrayBuffer.
    const backing = new Float32Array([9, 9, 0.1, 0.2, 0.3, 0.4, 9, 9]);
    const view = backing.subarray(2, 6);
    db.remember("s", "view-test", "content", view, "m");

    const results = db.recall(["s"], new Float32Array([0.1, 0.2, 0.3, 0.4]));
    expect(results.length).toBe(1);
    expect(results[0]._score).toBeCloseTo(1, 5);
  });
});

// ---------------------------------------------------------------------------
// recall
// ---------------------------------------------------------------------------

describe("recall", () => {
  test("ranks results by cosine similarity", () => {
    // Seed entries with distinct embeddings
    const embA = new Float32Array([1, 0, 0, 0]);
    const embB = new Float32Array([0, 1, 0, 0]);
    const embC = new Float32Array([0.7071, 0.7071, 0, 0]);

    db.remember("store", "A", "first", embA, "m");
    db.remember("store", "B", "second", embB, "m");
    db.remember("store", "C", "third", embC, "m");

    // Query close to A
    const query = new Float32Array([1, 0, 0, 0]);
    const results = db.recall(["store"], query);

    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results[0].label).toBe("A");
  });

  test("searches across multiple stores", () => {
    const emb = new Float32Array(4).fill(0.25);
    db.remember("s1", "a", "content a", emb, "m");
    db.remember("s2", "b", "content b", emb, "m");

    const results = db.recall(["s1", "s2"], emb);
    expect(results.length).toBe(2);
    const stores = results.map((r) => r.store).sort();
    expect(stores).toEqual(["s1", "s2"]);
  });

  test("returns empty for unknown store", () => {
    const results = db.recall(["nonexistent"], new Float32Array(4));
    expect(results).toEqual([]);
  });

  test("returns empty for empty store list", () => {
    const results = db.recall([], new Float32Array(4));
    expect(results).toEqual([]);
  });

  test("skips entries embedded with a different dimensionality", () => {
    db.remember("s", "old-model", "content", new Float32Array([1, 0, 0, 0]), "old");
    db.remember("s", "new-model", "content", new Float32Array([1, 0, 0, 0, 0, 0, 0, 0]), "new");

    const results = db.recall(["s"], new Float32Array([1, 0, 0, 0]));
    expect(results.map((r) => r.label)).toEqual(["old-model"]);
    expect(results.every((r) => Number.isFinite(r._score))).toBe(true);
  });

  test("respects limit", () => {
    const emb = new Float32Array(4).fill(0.25);
    for (let i = 0; i < 5; i++) {
      db.remember("s", `entry-${i}`, `content ${i}`, emb, "m");
    }
    const results = db.recall(["s"], emb, { limit: 2 });
    expect(results.length).toBe(2);
  });

  test("branch filter includes project-wide and branch-specific", () => {
    const emb = new Float32Array(4).fill(0.25);
    db.remember("s", "global-entry", "global", emb, "m"); // branch = null
    db.remember("s", "branch-entry", "branch", emb, "m", { branch: "main" });
    db.remember("s", "other-entry", "other", emb, "m", { branch: "feature/x" });

    const results = db.recall(["s"], emb, { branch: "main" });
    const labels = results.map((r) => r.label).sort();
    expect(labels).toContain("global-entry");
    expect(labels).toContain("branch-entry");
    expect(labels).not.toContain("other-entry");
  });

  test("excludes archived memories by default", () => {
    const emb = new Float32Array(4).fill(0.25);
    db.remember("s", "active", "active", emb, "m");
    db.remember("s", "archived", "archived", emb, "m", { archived: true });

    const results = db.recall(["s"], emb);
    expect(results.map((r) => r.label)).toEqual(["active"]);
  });

  test("includeArchived: true surfaces archived memories", () => {
    const emb = new Float32Array(4).fill(0.25);
    db.remember("s", "active", "active", emb, "m");
    db.remember("s", "archived", "archived", emb, "m", { archived: true });

    const results = db.recall(["s"], emb, { includeArchived: true });
    expect(results.length).toBe(2);
    const labels = results.map((r) => r.label).sort();
    expect(labels).toEqual(["active", "archived"]);
  });
});

// ---------------------------------------------------------------------------
// listEntries
// ---------------------------------------------------------------------------

describe("listEntries", () => {
  test("returns metadata for all entries in a store", () => {
    const emb = new Float32Array(4);
    db.remember("s", "alpha", "content", emb, "m");
    db.remember("s", "beta", "content", emb, "m", { branch: "dev", confidence: 5 });

    const entries = db.listEntries("s");
    expect(entries.length).toBe(2);
    expect(entries[0].label).toBe("alpha");
    expect(entries[1].label).toBe("beta");
    expect(entries[1].branch).toBe("dev");
    expect(entries[1].confidence).toBe(5);
  });

  test("empty store returns empty array", () => {
    const entries = db.listEntries("nonexistent");
    expect(entries).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// showEntry
// ---------------------------------------------------------------------------

describe("showEntry", () => {
  test("returns full entry by label", () => {
    const emb = new Float32Array(4).fill(0.5);
    db.remember("s", "memory", "# memory\n\nThe content", emb, "m");

    const entry = db.showEntry("s", "memory");
    expect(entry).not.toBeNull();
    expect(entry!.label).toBe("memory");
    expect(entry!.content).toContain("The content");
    expect(entry!.created_at).toBeTruthy();
    expect(entry!.updated_at).toBeTruthy();
  });

  test("returns null for unknown label", () => {
    const entry = db.showEntry("s", "nope");
    expect(entry).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// forgetEntry
// ---------------------------------------------------------------------------

describe("forgetEntry", () => {
  test("deletes an existing entry", () => {
    const emb = new Float32Array(4);
    db.remember("s", "remove-me", "content", emb, "m");
    expect(db.entryExists("s", db.slugify("remove-me"))).toBe(true);

    const result = db.forgetEntry("s", "remove-me");
    expect(result).toBe(true);
    expect(db.entryExists("s", db.slugify("remove-me"))).toBe(false);
  });

  test("returns false for unknown label", () => {
    const result = db.forgetEntry("s", "nope");
    expect(result).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Tombstones (the forget guard ledger)
// ---------------------------------------------------------------------------

describe("memory tombstones", () => {
  // Hand-built vectors with margin around MEMORY_TOMBSTONE_THRESHOLD, per
  // the repo's fixed-vector fixture pattern - never 0.899/0.901 edges.
  // above and below are normalized so their cosines against `base` sit
  // comfortably on either side of the bar.
  const base = new Float32Array([1, 0, 0, 0]);
  const above = new Float32Array([0.995, 0.1, 0, 0]); // cosine ~0.995
  const below = new Float32Array([0.75, 0.66, 0, 0]); // cosine ~0.75

  test("forget writes a tombstone; listMemoryTombstones shows it", () => {
    db.remember("s", "Guarded", "guarded content", base, "m");
    expect(db.forgetEntry("s", "Guarded")).toBe(true);
    const guards = db.listMemoryTombstones("s");
    expect(guards.length).toBe(1);
    expect(guards[0].label).toBe("Guarded");
    expect(guards[0].slug).toBe(db.slugify("Guarded"));
    expect(guards[0].hashPrefix.length).toBe(12);
  });

  test("a byte-identical re-save is held via the hash path; nothing is saved", () => {
    db.remember("s", "Echoed", "the deleted body", base, "m");
    db.forgetEntry("s", "Echoed");
    const result = db.remember("s", "Echoed Again", "the deleted body", base, "m");
    expect(result.ok).toBe(false);
    const failure = result as { ok: false; error: string; held?: { label: string; forgottenAt: string } };
    expect(failure.error.startsWith(MEMORY_HELD_MARKER)).toBe(true);
    expect(failure.held?.label).toBe("Echoed");
    expect(db.entryExists("s", db.slugify("Echoed Again"))).toBe(false);
    expect(db.listMemoryTombstones("s").length).toBe(1);
  });

  test("the held message names the guard, the store, and the un-guard command, and contains no save marker", () => {
    db.remember("s", "Named", "named body", base, "m");
    db.forgetEntry("s", "Named");
    const result = db.remember("s", "Named 2", "named body", base, "m") as { ok: false; error: string };
    // The MCP queue's drain gate is inclusion-based: the [saved] token must
    // not appear ANYWHERE in the message, not merely at the start.
    expect(result.error).not.toContain("[saved]");
    expect(result.error).toContain('label "Named"');
    expect(result.error).toContain('store "s"');
    expect(result.error).toContain('thatch tombstones --clear "Named" s');
    expect(result.error).toContain("deliberately deleted on");
    expect(result.error).toContain("do not retry this write");
  });

  test("same content forgotten under two labels: the held message counts the guards, and one clear removes all of them", () => {
    // The failed-overwrite pattern: label drift saves the same content
    // twice, and forgetting both leaves two same-hash guards. Clearing
    // only the named one left the survivor holding the documented
    // clear-then-re-save recovery (reported live 2026-12-14, twice).
    db.remember("s", "Twin A", "twin body", base, "m");
    db.remember("s", "Twin B", "twin body", base, "m");
    db.forgetEntry("s", "Twin A");
    db.forgetEntry("s", "Twin B");
    const held = db.remember("s", "Twin C", "twin body", base, "m") as { ok: false; error: string };
    expect(held.error).toContain("held by 2 guards");
    expect(db.listMemoryTombstones("s").length).toBe(2);
    // Clearing by EITHER twin's label removes both same-content guards.
    expect(db.clearMemoryTombstones("s", "Twin A")).toBe(2);
    expect(db.listMemoryTombstones("s").length).toBe(0);
    const saved = db.remember("s", "Twin C", "twin body", base, "m");
    expect(saved.ok).toBe(true);
  });

  test("clearing one guard leaves a different-content guard in place", () => {
    db.remember("s", "Solo A", "solo body one", base, "m");
    db.remember("s", "Solo B", "solo body two", below, "m");
    db.forgetEntry("s", "Solo A");
    db.forgetEntry("s", "Solo B");
    expect(db.clearMemoryTombstones("s", "Solo A")).toBe(1);
    expect(db.listMemoryTombstones("s").length).toBe(1);
    // The survivor still holds ITS content.
    const heldB = db.remember("s", "Solo C", "solo body two", below, "m") as { ok: false; error: string };
    expect(heldB.error.startsWith(MEMORY_HELD_MARKER)).toBe(true);
  });

  test("a near-identical re-derivation (hash miss, cosine above the bar) is held", () => {
    // The incident shape: the extractor re-derives the memory, paraphrased
    // just enough that the bytes differ - the similarity path is the
    // backstop that catches it.
    db.remember("s", "Similar", "similar body", base, "m");
    db.forgetEntry("s", "Similar");
    const result = db.remember("s", "Similar Echo", "similar body, lightly reworded", above, "m");
    expect(result.ok).toBe(false);
    expect((result as { error: string }).error.startsWith(MEMORY_HELD_MARKER)).toBe(true);
  });

  test("a same-topic different-content write (cosine below the bar) saves normally", () => {
    db.remember("s", "Topic", "topic body one", base, "m");
    db.forgetEntry("s", "Topic");
    const result = db.remember("s", "Topic Two", "a genuinely different take on the topic", below, "m");
    expect(result.ok).toBe(true);
  });

  test("the tombstone sweep is store-scoped: another store's guard does not hold", () => {
    db.remember("storeA", "Scoped", "scoped body", base, "m");
    db.forgetEntry("storeA", "Scoped");
    const result = db.remember("storeB", "Scoped", "scoped body", base, "m");
    expect(result.ok).toBe(true);
  });

  test("an overwrite onto a live label bypasses the guard even when it carries the deleted body (the accepted cost)", () => {
    // The scope inversion (November 2026, three live reports): the guard
    // policed the whole write path, and on overwrites its only
    // observable effect was holding legitimate corrections of live
    // siblings while waving junk through. It now governs entry creation
    // only, so an explicit overwrite onto a live label SAVES even when
    // the new content is the deliberately deleted body - the accepted
    // cost of not holding corrections. The adjacent bare-save
    // assertion pins the guard's survival: the same body under a label
    // with no live entry is still held.
    db.remember("s", "Overwrite Guard", "overwrite body", base, "m");
    db.forgetEntry("s", "Overwrite Guard");
    db.remember("s", "Live Label", "unrelated live content", below, "m");
    const result = db.remember("s", "Live Label", "overwrite body", base, "m", { overwrite: true });
    expect(result.ok).toBe(true);
    expect(db.showEntry("s", "Live Label")?.content).toBe("overwrite body");
    // The create-path hold survives the bypass: same guarded body, no
    // live entry under the label - held, guard intact.
    const fresh = db.remember("s", "Fresh Label", "overwrite body", base, "m");
    expect(fresh.ok).toBe(false);
    expect((fresh as { error: string }).error.startsWith(MEMORY_HELD_MARKER)).toBe(true);
    expect(db.listMemoryTombstones("s").length).toBe(1);
  });

  test("duplicate-cleanup collateral: an overwrite of the live keeper passes the deleted duplicate's guard", () => {
    // The November 2026 live incidents: dedup cleanup deletes a
    // near-duplicate, and the tombstone it raises sits in the content
    // neighborhood the live sibling shares - so the sibling's next
    // update, corrections included, tripped it. The guard governs entry
    // creation only: an overwrite resolving to a live row is an update,
    // not a resurrection, and passes. The guard itself stays standing -
    // tombstones clear only through the CLI un-guard.
    db.remember("s", "Keeper", "keeper body", base, "m");
    db.remember("s", "Near Duplicate", "near duplicate body", above, "m");
    db.forgetEntry("s", "Near Duplicate");
    const result = db.remember("s", "Keeper", "keeper body, revised", base, "m", { overwrite: true });
    expect(result.ok).toBe(true);
    expect(db.showEntry("s", "Keeper")?.content).toBe("keeper body, revised");
    const guards = db.listMemoryTombstones("s");
    expect(guards.length).toBe(1);
    expect(guards[0].label).toBe("Near Duplicate");
  });

  test("sibling guards from the same cleanup never hold the live keeper's updates, and only the CLI clears them", () => {
    // The incident's full shape: three near-duplicates deleted, three
    // guards standing, the keeper's update held by each in turn. Under
    // the creation-only rule every keeper update passes regardless of
    // how many guards stand, and the guards remain clearable only via
    // the explicit un-guard.
    //
    // Fixture directions: each duplicate sits at cosine 0.92 against the
    // keeper's `base` (above the 0.9 tombstone bar with margin) while the
    // duplicates sit at 0.846 against EACH OTHER (below it) - so one
    // duplicate's guard never holds the next duplicate's save.
    const dupA = new Float32Array([0.92, 0.392, 0, 0]);
    const dupB = new Float32Array([0.92, 0, 0.392, 0]);
    const dupC = new Float32Array([0.92, 0, 0, 0.392]);
    db.remember("s", "Keeper Two", "keeper two body", base, "m");
    const dups: [string, Float32Array][] = [["Dup A", dupA], ["Dup B", dupB], ["Dup C", dupC]];
    for (const [name, emb] of dups) {
      db.remember("s", name, `${name.toLowerCase()} body`, emb, "m");
      db.forgetEntry("s", name);
    }
    expect(db.listMemoryTombstones("s").length).toBe(3);
    const result = db.remember("s", "Keeper Two", "keeper two body, revised", base, "m", { overwrite: true });
    expect(result.ok).toBe(true);
    expect(db.listMemoryTombstones("s").length).toBe(3);
    expect(db.clearMemoryTombstones("s", "Dup B")).toBe(1);
    expect(db.listMemoryTombstones("s").length).toBe(2);
  });

  test("the creation-only bypass covers the exact-hash trip: a byte-identical rewrite of the deleted body updates the keeper", () => {
    db.remember("s", "Keeper Three", "shared body", base, "m");
    db.remember("s", "Ghost", "shared body", above, "m");
    db.forgetEntry("s", "Ghost");
    // Hash trip (identical stored content) onto a live row: still an
    // update, not a creation - passes on the exact arm too, not just
    // the cosine sweep.
    const result = db.remember("s", "Keeper Three", "shared body", base, "m", { overwrite: true });
    expect(result.ok).toBe(true);
    expect(db.listMemoryTombstones("s").length).toBe(1);
  });

  test("an overwrite with no live target row is still held (the forget-then-resave recovery stays blocked)", () => {
    db.remember("s", "Gone", "gone body", base, "m");
    db.forgetEntry("s", "Gone");
    const result = db.remember("s", "Gone", "gone body, revised", above, "m", { overwrite: true });
    expect(result.ok).toBe(false);
    expect((result as { error: string }).error.startsWith(MEMORY_HELD_MARKER)).toBe(true);
    expect(db.listMemoryTombstones("s").length).toBe(1);
    expect(db.entryExists("s", db.slugify("Gone"))).toBe(false);
  });

  test("a held write has no side effects: no entry, no new store row", () => {
    db.remember("s", "NoSide", "noside body", base, "m");
    db.forgetEntry("s", "NoSide");
    const storesBefore = db.listStores();
    const result = db.remember("s", "NoSide Echo", "noside body", base, "m");
    expect(result.ok).toBe(false);
    expect(db.entryExists("s", db.slugify("NoSide Echo"))).toBe(false);
    expect(db.listStores()).toEqual(storesBefore);
  });

  test("dimension mismatch degrades to hash-only without throwing", () => {
    db.remember("s", "Dim", "dim body", base, "m");
    db.forgetEntry("s", "Dim");
    // 8-dim embedding vs the 4-dim tombstone: the sweep skips the
    // comparison (never scores nonsense), so different content saves and
    // identical content still holds via the hash.
    const wide = new Float32Array(8).fill(0.5);
    const saves = db.remember("s", "Dim Wide", "totally different body", wide, "m");
    expect(saves.ok).toBe(true);
    const held = db.remember("s", "Dim Wide Echo", "dim body", wide, "m");
    expect(held.ok).toBe(false);
  });

  test("a NULL-embedding tombstone is skipped by the sweep; its hash path still covers it", () => {
    // A never-embedded forgotten entry: raw-SQL the entry so embedding is
    // NULL, forget it, then probe both paths.
    db.remember("s", "NullEmb", "null-emb body", base, "m");
    const raw = new Database(dbPath);
    raw.run("UPDATE entries SET embedding = NULL WHERE store = ? AND label = ?", ["s", "NullEmb"]);
    raw.close();
    db.forgetEntry("s", "NullEmb");
    const guards = db.listMemoryTombstones("s");
    expect(guards.length).toBe(1);
    // Same content: held via hash. Different content with a matching
    // direction: not held (nothing to compare against).
    const held = db.remember("s", "NullEmb Echo", "null-emb body", above, "m");
    expect(held.ok).toBe(false);
    const free = db.remember("s", "NullEmb Other", "different body entirely", above, "m");
    expect(free.ok).toBe(true);
  });

  test("generations: re-forget of different content adds a second row; clear removes all", () => {
    db.remember("s", "Gen", "generation one body", base, "m");
    db.forgetEntry("s", "Gen");
    db.remember("s", "Gen", "generation two body", below, "m");
    db.forgetEntry("s", "Gen");
    expect(db.listMemoryTombstones("s").length).toBe(2);
    expect(db.clearMemoryTombstones("s", "Gen")).toBe(2);
    expect(db.listMemoryTombstones("s").length).toBe(0);
  });

  test("the upsert path: a standing same-hash tombstone plus a byte-identical live entry re-forgotten does not throw", () => {
    // The version-skew shape: an un-upgraded writer saved identical
    // content over a standing guard. Seeded via raw SQL (same-version
    // flows cannot reach it - the hash path holds them first).
    db.remember("s", "Skew", "skew body", base, "m");
    db.forgetEntry("s", "Skew");
    const raw = new Database(dbPath);
    const hash = raw.query("SELECT content_hash FROM memory_tombstones WHERE store = ? AND label = ?").get("s", "Skew") as { content_hash: string };
    raw.run(
      "INSERT INTO entries (slug, store, label, content, embedding, model, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, 'old', ?, ?)",
      [db.slugify("Skew"), "s", "Skew", "skew body", new Date().toISOString(), new Date().toISOString()],
    );
    raw.close();
    expect(hash.content_hash.length).toBe(64);
    // The re-forget targets the standing (store, slug, content_hash) PK:
    // INSERT OR REPLACE upserts instead of throwing.
    expect(db.forgetEntry("s", "Skew")).toBe(true);
    expect(db.listMemoryTombstones("s").length).toBe(1);
  });

  test("sequential double-forget is a clean no-op", () => {
    db.remember("s", "Once", "once body", base, "m");
    expect(db.forgetEntry("s", "Once")).toBe(true);
    expect(db.forgetEntry("s", "Once")).toBe(false);
    expect(db.listMemoryTombstones("s").length).toBe(1);
  });

  test("the un-guard flow: clear, then repeat the remember - it saves", () => {
    db.remember("s", "Readmited", "readmit body", base, "m");
    db.forgetEntry("s", "Readmited");
    const held = db.remember("s", "Readmited", "readmit body", base, "m");
    expect(held.ok).toBe(false);
    expect(db.clearMemoryTombstones("s", "Readmited")).toBe(1);
    const saved = db.remember("s", "Readmited", "readmit body", base, "m");
    expect(saved.ok).toBe(true);
    expect(db.entryExists("s", db.slugify("Readmited"))).toBe(true);
  });

  test("clear never touches entries: a live same-label entry survives the clear", () => {
    db.remember("s", "Coexist", "coexist v1", base, "m");
    db.forgetEntry("s", "Coexist");
    db.remember("s", "Coexist", "coexist v2", below, "m");
    expect(db.clearMemoryTombstones("s", "Coexist")).toBe(1);
    expect(db.showEntry("s", "Coexist")?.content).toBe("coexist v2");
  });

  test("clearMemoryTombstones returns 0 and reports nothing cleared for an unknown label", () => {
    expect(db.clearMemoryTombstones("s", "Never Existed")).toBe(0);
  });

  test("a busy store returns on the failure arm instead of throwing (fail-open drain safety)", () => {
    db.remember("busy-store", "Busy", "busy body", base, "m");
    // Hold the write lock on a second connection: remember's transaction
    // cannot upgrade to a write within busy_timeout (5000ms), and the
    // error must come back as the tool's failure string - a thrown error
    // would surface as a host tool error, and the runtime drain gate is
    // fail-open on unreadable output shapes, so a thrown remember could
    // drain the buffer on a write that did not happen.
    const lockHolder = new Database(dbPath);
    lockHolder.run("BEGIN IMMEDIATE");
    lockHolder.run(
      "INSERT INTO runtime_state (kind, session_id, value, pid) VALUES ('busy-test', 'x', 'lock', 0)",
    );
    const result = db.remember("busy-store", "Busy Two", "busy body two", base, "m");
    lockHolder.run("ROLLBACK");
    lockHolder.close();
    expect(result.ok).toBe(false);
    const failure = result as { ok: false; error: string };
    expect(failure.error).toContain("not saved");
    expect(failure.error).toContain("busy");
    expect(db.entryExists("busy-store", db.slugify("Busy Two"))).toBe(false);
  }, 20_000);
});

// ---------------------------------------------------------------------------
// deduplication
// ---------------------------------------------------------------------------

describe("dedup", () => {
  const embA = new Float32Array([1, 0, 0, 0]);
  const embB = new Float32Array([0.999, 0.04, 0, 0]);
  const embC = new Float32Array([0, 1, 0, 0]);

  test("findDuplicates surfaces similar pairs above threshold", () => {
    db.remember("s", "first", "content a", embA, "m");
    db.remember("s", "second", "content b", embB, "m");
    db.remember("s", "unrelated", "content c", embC, "m");

    const pairs = db.findDuplicates("s", 0.85);
    expect(pairs.length).toBe(1);
    const labels = [pairs[0].labelA, pairs[0].labelB].sort();
    expect(labels).toEqual(["first", "second"]);
  });

  test("checked pairs are not re-reported", () => {
    db.remember("s", "first", "content a", embA, "m");
    db.remember("s", "second", "content b", embB, "m");

    db.markPairChecked("s", db.slugify("first"), db.slugify("second"), "unrelated");
    expect(db.findDuplicates("s", 0.85)).toEqual([]);
  });

  test("overwriting an entry clears its checked-pair verdicts", () => {
    db.remember("s", "first", "content a", embA, "m");
    db.remember("s", "second", "content b", embB, "m");
    db.markPairChecked("s", db.slugify("first"), db.slugify("second"), "unrelated");

    db.remember("s", "first", "new content", embA, "m", { overwrite: true });
    expect(db.findDuplicates("s", 0.85).length).toBe(1);
  });

  test("pairs with mismatched embedding dimensions are skipped", () => {
    db.remember("s", "small", "content", new Float32Array([1, 0]), "m");
    db.remember("s", "large", "content", new Float32Array([1, 0, 0, 0]), "m");
    expect(db.findDuplicates("s", 0.1)).toEqual([]);
  });

  test("forgetting an entry clears its dedup pairs", () => {
    db.remember("s", "first", "content a", embA, "m");
    db.remember("s", "second", "content b", embB, "m");
    db.markPairChecked("s", db.slugify("first"), db.slugify("second"), "duplicate");

    db.forgetEntry("s", "second");
    // The re-created entry uses a fresh direction: re-using embB would be
    // held by the forget's tombstone (identical embedding, cosine 1.0) -
    // the guard working as designed. This direction stays a 0.85
    // duplicate of `first` while sitting below the tombstone bar against
    // the old `second`.
    const embB2 = new Float32Array([0.88, 0.475, 0, 0]);
    db.remember("s", "second", "content b again", embB2, "m");
    expect(db.findDuplicates("s", 0.85).length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// findSimilar (write-time collision check)
// ---------------------------------------------------------------------------

describe("findSimilar", () => {
  const embA = new Float32Array([1, 0, 0, 0]);
  const embNear = new Float32Array([0.999, 0.04, 0, 0]);
  const embFar = new Float32Array([0, 1, 0, 0]);

  test("returns entries above the threshold, ranked by score", () => {
    db.remember("s", "near", "content", embA, "m");
    db.remember("s", "far", "content", embFar, "m");

    const hits = db.findSimilar("s", embNear);
    expect(hits.length).toBe(1);
    expect(hits[0].label).toBe("near");
    expect(hits[0].score).toBeGreaterThanOrEqual(0.85);
  });

  test("excludes the given slug (the entry being overwritten)", () => {
    db.remember("s", "self", "content", embA, "m");
    const hits = db.findSimilar("s", embA, { excludeSlug: db.slugify("self") });
    expect(hits).toEqual([]);
  });

  test("skips dimension-mismatched entries", () => {
    db.remember("s", "other-space", "content", new Float32Array(8).fill(0.5), "m");
    expect(db.findSimilar("s", embA)).toEqual([]);
  });

  test("excludes archived entries from similarity check", () => {
    db.remember("s", "archived-near", "content", embA, "m", { archived: true });
    const hits = db.findSimilar("s", embNear);
    expect(hits).toEqual([]);
  });

  test("archived entries excluded from dedup", () => {
    db.remember("s", "first", "content a", embA, "m");
    db.remember("s", "near-first", "content near", embNear, "m", { archived: true });
    expect(db.findDuplicates("s", 0.85)).toEqual([]);
  });

  test("records no recall telemetry", () => {
    db.remember("s", "quiet", "content", embA, "m");
    db.findSimilar("s", embA);
    expect(db.showEntry("s", "quiet")?.recall_count).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// search — cosine scoring without telemetry stamping
// ---------------------------------------------------------------------------

describe("search", () => {
  const embA = new Float32Array([1, 0, 0, 0]);
  const embB = new Float32Array([0.9, 0.1, 0, 0]);
  const embC = new Float32Array([0, 0, 1, 0]);

  test("returns same results as recall but without stamping telemetry", () => {
    db.remember("s", "hit-1", "content", embA, "m");
    db.remember("s", "hit-2", "content", embB, "m");
    db.remember("s", "miss", "content", embC, "m");

    const results = db.search(["s"], embA, { limit: 2 });
    expect(results.length).toBe(2);
    expect(results[0].label).toBe("hit-1");
    expect(results[1].label).toBe("hit-2");

    // No telemetry stamped — search is a "does anything match?" check, not
    // an agent-initiated recall.
    expect(db.showEntry("s", "hit-1")?.recall_count).toBe(0);
    expect(db.showEntry("s", "hit-2")?.recall_count).toBe(0);
    expect(db.showEntry("s", "hit-1")?.last_recalled_at).toBeNull();
  });

  test("recall still stamps after search was called", () => {
    db.remember("s", "entry", "content", embA, "m");
    db.search(["s"], embA);
    expect(db.showEntry("s", "entry")?.recall_count).toBe(0);
    db.recall(["s"], embA);
    expect(db.showEntry("s", "entry")?.recall_count).toBe(1);
  });

  test("respects limit and branch filter", () => {
    db.remember("s", "a", "content", embA, "m", { branch: "feature" });
    db.remember("s", "b", "content", embB, "m", { branch: "other" });
    const results = db.search(["s"], embA, { branch: "feature", limit: 5 });
    expect(results.length).toBe(1);
    expect(results[0].label).toBe("a");
  });

  test("search excludes archived by default", () => {
    db.remember("s", "active", "content", embA, "m");
    db.remember("s", "archived", "content", embB, "m", { archived: true });

    const results = db.search(["s"], embA);
    expect(results.map((r) => r.label)).toEqual(["active"]);
  });

  test("search includeArchived: true surfaces archived", () => {
    db.remember("s", "active", "content", embA, "m");
    db.remember("s", "archived", "content", embB, "m", { archived: true });

    const results = db.search(["s"], embA, { includeArchived: true });
    expect(results.length).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// recall telemetry
// ---------------------------------------------------------------------------

describe("recall telemetry", () => {
  test("recall stamps returned rows and only returned rows", () => {
    const embA = new Float32Array([1, 0, 0, 0]);
    const embB = new Float32Array([0.9, 0.1, 0, 0]);
    const embC = new Float32Array([0, 0, 1, 0]);
    db.remember("s", "hit-1", "content", embA, "m");
    db.remember("s", "hit-2", "content", embB, "m");
    db.remember("s", "miss", "content", embC, "m");

    db.recall(["s"], embA, { limit: 2 });

    expect(db.showEntry("s", "hit-1")?.recall_count).toBe(1);
    expect(db.showEntry("s", "hit-2")?.recall_count).toBe(1);
    expect(db.showEntry("s", "hit-1")?.last_recalled_at).toBeTruthy();
    expect(db.showEntry("s", "miss")?.recall_count).toBe(0);
    expect(db.showEntry("s", "miss")?.last_recalled_at).toBeNull();

    db.recall(["s"], embA, { limit: 1 });
    expect(db.showEntry("s", "hit-1")?.recall_count).toBe(2);
    expect(db.showEntry("s", "hit-2")?.recall_count).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// hygiene queries
// ---------------------------------------------------------------------------

describe("hygiene", () => {
  const emb = new Float32Array([1, 0, 0, 0]);
  const future = new Date(Date.now() + 86_400_000).toISOString();
  const past = new Date(Date.now() - 86_400_000).toISOString();

  test("staleEntryCount counts entries neither updated nor recalled since cutoff", () => {
    db.remember("s", "old", "content", emb, "m");
    expect(db.staleEntryCount("s", future)).toBe(1);
    expect(db.staleEntryCount("s", past)).toBe(0);
  });

  test("a recall refreshes an otherwise-stale entry", () => {
    db.remember("s", "used", "content", emb, "m");

    // Backdate the write far past the cutoff, so only recall telemetry can
    // keep the entry out of the stale count.
    const raw = new Database(dbPath);
    raw.run("UPDATE entries SET updated_at = '2000-01-01T00:00:00Z' WHERE slug = 'used'");
    raw.close();

    expect(db.staleEntryCount("s", past)).toBe(1);
    db.recall(["s"], emb);
    expect(db.staleEntryCount("s", past)).toBe(0);
  });

  test("branchesInStore lists distinct scoped branches", () => {
    db.remember("s", "a", "content", emb, "m", { branch: "feature/x" });
    db.remember("s", "b", "content", emb, "m", { branch: "feature/x" });
    db.remember("s", "c", "content", emb, "m", { branch: "feature/y" });
    db.remember("s", "d", "content", emb, "m");
    expect(db.branchesInStore("s")).toEqual(["feature/x", "feature/y"]);
  });

  test("branchesInStore excludes archived entries", () => {
    db.remember("s", "a", "content", emb, "m", { branch: "feature/x" });
    db.remember("s", "b", "content", emb, "m", { branch: "feature/y", archived: true });
    expect(db.branchesInStore("s")).toEqual(["feature/x"]);
  });

  test("remember with an empty branch string stores unscoped", () => {
    // branch: "" is not a git refname; a detached HEAD yields "" from
    // git branch --show-current, so agents can pass it by accident.
    db.remember("s", "a", "content", emb, "m", { branch: "" });
    expect(db.listEntries("s")[0].branch).toBeNull();
    expect(db.branchesInStore("s")).toEqual([]);
  });

  test("entryCountForBranches counts scoped entries; empty branch list is zero", () => {
    db.remember("s", "a", "content", emb, "m", { branch: "feature/x" });
    db.remember("s", "b", "content", emb, "m", { branch: "feature/x" });
    db.remember("s", "c", "content", emb, "m", { branch: "feature/y" });
    expect(db.entryCountForBranches("s", ["feature/x"])).toBe(2);
    expect(db.entryCountForBranches("s", [])).toBe(0);
  });

  test("staleEntryCount excludes archived entries", () => {
    db.remember("s", "active", "content", emb, "m");
    db.remember("s", "archived", "content", emb, "m", { archived: true });
    expect(db.staleEntryCount("s", future)).toBe(1);
  });

  test("entryCountForBranches excludes archived entries", () => {
    db.remember("s", "a", "content", emb, "m", { branch: "feature/x" });
    db.remember("s", "b", "content", emb, "m", { branch: "feature/x", archived: true });
    expect(db.entryCountForBranches("s", ["feature/x"])).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// schema migration
// ---------------------------------------------------------------------------

describe("migration", () => {
  test("opening a pre-worktree chat_sessions table adds the column", () => {
    const oldPath = join(dbDir, "old-chat.db");
    const legacy = new Database(oldPath, { create: true });
    // The chat_sessions schema as it existed before checkout-kind tracking.
    legacy.run(`
      CREATE TABLE chat_sessions (
        session_id    TEXT PRIMARY KEY,
        name          TEXT NOT NULL UNIQUE COLLATE NOCASE,
        topic         TEXT,
        project       TEXT,
        host_kind     TEXT NOT NULL DEFAULT ('opencode'),
        registered_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        last_seen     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        auto          INTEGER NOT NULL DEFAULT 0
      )
    `);
    legacy.run("INSERT INTO chat_sessions (session_id, name) VALUES ('ses_old', 'old-00001')");
    legacy.close();

    const migrated = new ThatchDB(oldPath);
    const oldRow = migrated.listChatSessions().find((r) => r.session_id === "ses_old");
    expect(oldRow).toBeDefined();
    expect(oldRow!.worktree).toBeNull();
    migrated.registerChatSession("ses_new", "p", null, "opencode", null, "root");
    const newRow = migrated.listChatSessions().find((r) => r.session_id === "ses_new");
    expect(newRow!.worktree).toBe("root");
    migrated.close();
  });

  test("opening a database normalizes empty-string branch scopes", () => {
    const emb = new Float32Array([1, 0, 0, 0]);
    db.remember("s", "scoped", "content", emb, "m", { branch: "feature/x" });
    db.remember("s", "legacy", "content", emb, "m");
    db.close();
    // Simulate a row written before branch-scope normalization: branch = ''.
    // It passes the IS NOT NULL hygiene filters but renders no marker, so
    // it inflated the orphaned-branch list while being invisible to the
    // memory tools.
    const raw = new Database(dbPath);
    raw.run("UPDATE entries SET branch = '' WHERE slug = 'legacy'");
    raw.close();
    // Reopening runs the init migrations.
    db = new ThatchDB(dbPath);
    expect(db.branchesInStore("s")).toEqual(["feature/x"]);
    expect(db.listEntries("s").find((e) => e.label === "legacy")!.branch).toBeNull();
  });

  test("opening a database with the retired host_pid column drops it", () => {
    // A database whose chat_sessions carries a host_pid column (a dev-build
    // artifact) must converge on the released schema, and its rows must
    // survive the drop.
    const oldPath = join(dbDir, "pid-chat.db");
    const legacy = new Database(oldPath, { create: true });
    legacy.run(`
      CREATE TABLE chat_sessions (
        session_id    TEXT PRIMARY KEY,
        name          TEXT NOT NULL UNIQUE COLLATE NOCASE,
        topic         TEXT,
        project       TEXT,
        host_kind     TEXT NOT NULL DEFAULT ('opencode'),
        registered_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        last_seen     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
        auto          INTEGER NOT NULL DEFAULT 0,
        worktree      TEXT NOT NULL DEFAULT (''),
        host_pid      INTEGER
      )
    `);
    legacy.run("INSERT INTO chat_sessions (session_id, name, host_pid) VALUES ('ses_pid', 'pid-00001', 4242)");
    legacy.close();

    const migrated = new ThatchDB(oldPath);
    expect(migrated.listChatSessions().find((r) => r.session_id === "ses_pid")).toBeDefined();
    migrated.close();
    // Idempotent: a second open finds no column and must not error.
    new ThatchDB(oldPath).close();
    const check = new Database(oldPath);
    const cols = (check.query("PRAGMA table_info(chat_sessions)").all() as any[]).map((r) => r.name);
    expect(cols).not.toContain("host_pid");
    check.close();
  });

  test("opening a pre-reason tombstone database adds the reason column as explicit", () => {
    // A database whose chat_leave_tombstones predates the reason column (a
    // pre-restore-rejoin build) must gain the column, and its rows must
    // read as "explicit": the conservative default - the restore-rejoin
    // paths must not clear a leave they cannot identify.
    const oldPath = join(dbDir, "reason-tombstones.db");
    const legacy = new Database(oldPath, { create: true });
    legacy.run(`
      CREATE TABLE chat_leave_tombstones (
        session_id TEXT PRIMARY KEY,
        left_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
      )
    `);
    legacy.run("INSERT INTO chat_leave_tombstones (session_id) VALUES ('ses_legacy')");
    legacy.close();

    const migrated = new ThatchDB(oldPath);
    const row = new Database(oldPath)
      .query("SELECT session_id, reason FROM chat_leave_tombstones WHERE session_id = 'ses_legacy'")
      .get() as any;
    expect(row?.reason).toBe("explicit");
    expect(migrated.clearRejoinableTombstone("ses_legacy")).toBe(false);
    expect(migrated.hasChatLeaveTombstone("ses_legacy")).toBe(true);
    migrated.close();
    // Idempotent: a second open finds the column present and must not error.
    new ThatchDB(oldPath).close();
  });

  test("opening a pre-telemetry database adds the new columns", () => {
    const oldPath = join(dbDir, "old.db");
    const raw = new Database(oldPath, { create: true });
    raw.run(`
      CREATE TABLE entries (
        slug TEXT NOT NULL, store TEXT NOT NULL, label TEXT NOT NULL,
        content TEXT NOT NULL, embedding BLOB, model TEXT, branch TEXT,
        confidence INTEGER,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        PRIMARY KEY (slug, store)
      )
    `);
    raw.run("INSERT INTO entries (slug, store, label, content) VALUES ('a', 's', 'A', 'old content')");
    raw.close();

    const migrated = new ThatchDB(oldPath);
    const entry = migrated.showEntry("s", "A");
    expect(entry).not.toBeNull();
    expect(entry!.recall_count).toBe(0);
    expect(entry!.last_recalled_at).toBeNull();
    expect(entry!.archived).toBe(false);
    migrated.close();
  });
});

// ---------------------------------------------------------------------------
// lazy reopen (dispose race hardening)
// ---------------------------------------------------------------------------

describe("ThatchDB lazy reopen", () => {
  test("use after close() reopens and preserves data written before the close", () => {
    // The v2 plugin reload race: dispose() closes the db while a tool call
    // may still be in flight. The closed handle must reopen on the next
    // touch instead of throwing "Cannot use a closed database".
    db.runtimeStatePut("buffer", "ses_pre", [{ n: 1 }], "/test/dir");
    db.close();

    // Post-close read reopens and still sees the pre-close write (same
    // file; the reopen creates a fresh connection to it).
    const rows = db.runtimeStateAll();
    expect(rows.map((r) => r.sessionID)).toContain("ses_pre");

    // Post-close writes land on the reopened connection too.
    db.runtimeStatePut("wrapup", "ses_post", { token: "T" }, "/test/dir");
    const ids = db.runtimeStateAll().map((r) => r.sessionID);
    expect(ids).toContain("ses_pre");
    expect(ids).toContain("ses_post");
  });

  test("the engine facades are rebuilt against the reopened connection", () => {
    // ChatStore/PredictionEngine/BehaviorEngine hold the Database handle
    // they were constructed with; the reopen must rebind them, or chat
    // and prediction calls would use the stale closed handle.
    db.registerChatSession("ses_chat", "proj", null, "opencode", undefined, undefined);
    db.close();
    // Through the rebuilt ChatStore: the pre-close registration is intact.
    const roster = db.listChatSessions();
    expect(roster.some((r: any) => r.session_id === "ses_chat")).toBe(true);
    db.unregisterChatSession("ses_chat");
  });
});

// ---------------------------------------------------------------------------
// Concurrent opens of one database (issue #30)
// ---------------------------------------------------------------------------

describe("concurrent opens of one database", () => {
  test("eight processes opening the same fresh database at the same moment all succeed", async () => {
    // Issue #30: journal_mode = WAL ran before busy_timeout, so the WAL
    // switch - which needs a short exclusive lock - had no wait configured,
    // and a simultaneous open failed instantly with SQLITE_BUSY (observed
    // 1 of 6 and 2 of 8 in the wild, on a service that runs one agent
    // session per PR review against a shared store). The fix has two
    // parts, both verified by this test: busy_timeout moves first so every
    // later statement waits, and the WAL switch gains a bounded retry
    // because the busy handler alone does not cover that transition
    // (marker-synced children still failed there with the wait set). The
    // children synchronize on a marker file so their opens land in the
    // same instant: staggered opens never contend, and the test would
    // pass for the wrong reason.
    const dir = mkdtempSync(join(tmpdir(), "thatch-concurrent-"));
    const sharedPath = join(dir, "shared.db");
    const marker = join(dir, "start");
    const DB_MODULE = join(import.meta.dir, "..", "src", "db");
    const script = `
      const fs = require("fs");
      while (!fs.existsSync(${JSON.stringify(marker)})) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const { ThatchDB } = await import(${JSON.stringify(DB_MODULE)});
      const db = new ThatchDB(${JSON.stringify(sharedPath)});
      db.close();
    `;
    const procs = Array.from({ length: 8 }, () =>
      Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" }));
    await Bun.write(marker, "go");
    const results = await Promise.all(procs.map(async (p) => ({
      code: await p.exited,
      err: await new Response(p.stderr).text(),
    })));
    const failures = results.filter((r) => r.code !== 0);
    expect(failures.map((f) => f.err.slice(0, 200))).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  }, 30_000);
});
