import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Database as CompatDatabase } from "../src/sqlite-compat";
import { ThatchDB } from "../src/db";
import {
  applyPlan,
  BUNDLE_SCHEMA_VERSION,
  BundleError,
  exportUserModelBundle,
  importUserModelBundle,
  inspectUserModelBundle,
  parseManifest,
  planImport,
} from "../src/user-model-bundle";
import { MockEmbeddingModel } from "./mocks/embeddings";
import type { EmbeddingModel } from "../src/embeddings";
import type { CurationManifest } from "../src/user-model-bundle";

let dir: string;
let sourcePath: string;
let targetPath: string;
let sourceDb: ThatchDB;
let targetDb: ThatchDB;
let model: MockEmbeddingModel;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "thatch-umb-"));
  sourcePath = join(dir, "source.db");
  targetPath = join(dir, "target.db");
  sourceDb = new ThatchDB(sourcePath);
  targetDb = new ThatchDB(targetPath);
  model = new MockEmbeddingModel();
});

afterEach(() => {
  sourceDb.close();
  targetDb.close();
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Seed helpers
// ---------------------------------------------------------------------------

async function seedMemory(
  db: ThatchDB,
  label: string,
  content: string,
  opts?: { branch?: string; archived?: boolean },
): Promise<void> {
  const emb = await model.passageEmbed(content);
  const result = db.remember("global", label, content, emb, model.name, opts);
  if (!result.ok) throw new Error(`seed remember failed: ${result.error}`);
}

async function seedPrediction(
  db: ThatchDB,
  matcherText: string,
  statement: string,
): Promise<{ matcherId: string; id: string }> {
  const matcherId = db.createMatcher("global", matcherText, await model.passageEmbed(matcherText), model.name);
  const id = db.createPrediction("global", statement, "seed rationale", await model.passageEmbed(statement), model.name);
  db.createEdge(matcherId, id, 1.0);
  return { matcherId, id };
}

async function seedBehavior(
  db: ThatchDB,
  matcherText: string,
  statement: string,
): Promise<{ matcherId: string; id: string }> {
  const matcherId = db.createBehaviorMatcher("global", matcherText, await model.passageEmbed(matcherText), model.name);
  const id = db.createBehavior("global", statement, "seed rationale", await model.passageEmbed(statement), model.name);
  db.createBehaviorEdge(matcherId, id, 1.0);
  return { matcherId, id };
}

/** A mock model under a different NAME (same dims) - the re-embed trigger. */
function otherModel(): EmbeddingModel {
  const inner = new MockEmbeddingModel();
  return {
    get loaded() {
      return inner.loaded;
    },
    name: "other-model",
    load: () => inner.load(),
    dispose: () => inner.dispose(),
    queryEmbed: (t: string) => inner.queryEmbed(t),
    passageEmbed: (t: string) => inner.passageEmbed(t),
  };
}

function manifestWith(partial: Partial<CurationManifest>): CurationManifest {
  return {
    manifest_version: 1,
    entries: [],
    predictions: [],
    behaviors: [],
    locutus: [],
    ...partial,
  };
}

function exportFromSource(manifest: CurationManifest | null, outFile: string, opts: { includeBranch?: boolean } = {}) {
  return exportUserModelBundle(sourcePath, manifest, outFile, {
    slugify: (l) => sourceDb.slugify(l),
    ...opts,
  });
}

function importIntoTarget(bundlePath: string, opts: { dryRun?: boolean; model?: EmbeddingModel } = {}) {
  return importUserModelBundle(targetPath, bundlePath, {
    dryRun: opts.dryRun,
    model: opts.model ?? model,
    locutusEnabledLocally: true,
  });
}
/**

 * The db.test.ts fixture trick: a unit vector u orthogonal to `emb`, mixed
 * at epsilon 0.05, keeps cosine(emb, v2) at ~0.999 - far above the 0.9
 * tombstone bar, below 1.0 (different content, hash arm won't fire).
 */
async function nearDuplicateOf(emb: Float32Array): Promise<Float32Array> {
  const u = new Float32Array(emb.length);
  u[0] = 1;
  const dot = u[0] * emb[0];
  for (let i = 0; i < emb.length; i++) u[i] = u[i] - dot * emb[i];
  const mixed = new Float32Array(emb.length);
  for (let i = 0; i < emb.length; i++) mixed[i] = emb[i] + 0.05 * u[i];
  const norm = Math.sqrt(mixed.reduce((s, x) => s + x * x, 0));
  for (let i = 0; i < emb.length; i++) mixed[i] /= norm;
  return mixed;
}

/** Inserts a tombstone with a hand-set embedding directly into a live db. */
function seedTombstoneVector(db: ThatchDB, slug: string, label: string, content: string, emb: Float32Array): void {
  // ThatchDB has no public insert-tombstone; write through a raw handle on
  // the SAME path (WAL + busy timeout make the second connection safe -
  // the chat subsystem runs several by design).
  const handle = new Database(dbPathOf(db));
  try {
    handle.run(
      "INSERT INTO memory_tombstones (store, slug, label, content_hash, embedding, forgotten_at) VALUES (?, ?, ?, ?, ?, ?)",
      ["global", slug, label, createHash("sha256").update(content).digest("hex"), new Uint8Array(emb.buffer, emb.byteOffset, emb.byteLength), new Date().toISOString()],
    );
  } finally {
    handle.close();
  }
}

function dbPathOf(db: ThatchDB): string {
  return db === sourceDb ? sourcePath : targetPath;
}

// ---------------------------------------------------------------------------
// parseManifest
// ---------------------------------------------------------------------------

describe("export over the live database (H1)", () => {
  test("export refuses an output path that resolves to the live db", () => {
    // The bundle path IS the live db path: writeBundleFile renames its tmp
    // file over it, which would destroy the live store.
    const bundlePath = sourcePath; // the live source db itself
    expect(() => exportFromSource(null, bundlePath)).toThrow(/live database/);
    // The live db survives.
    expect(sourceDb.listStores()).toContain("global");
  });
});

describe("parseManifest", () => {
  test("accepts a well-formed manifest", () => {
    const m = parseManifest(JSON.stringify({
      manifest_version: 1,
      entries: [{ label: "Jeff's personality", store: "global" }],
      predictions: [{ id: "abc" }],
      behaviors: [],
      locutus: [],
    }));
    expect(m.entries).toHaveLength(1);
    expect(m.predictions[0].id).toBe("abc");
  });

  test("rejects wrong version, missing arrays, and bad elements", () => {
    expect(() => parseManifest("not json")).toThrow(/not valid JSON/);
    expect(() => parseManifest(JSON.stringify({ manifest_version: 2, entries: [], predictions: [], behaviors: [], locutus: [] })))
      .toThrow(/manifest_version/);
    expect(() => parseManifest(JSON.stringify({ manifest_version: 1 }))).toThrow(/"entries"/);
    expect(() => parseManifest(JSON.stringify({ manifest_version: 1, entries: [{ store: "global" }], predictions: [], behaviors: [], locutus: [] })))
      .toThrow(/"label"/);
    expect(() => parseManifest(JSON.stringify({ manifest_version: 1, entries: [], predictions: [{}], behaviors: [], locutus: [] })))
      .toThrow(/string "id"/);
  });
});

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

describe("export builder", () => {
  test("manifest round trip: addressed rows travel verbatim", async () => {
    await seedMemory(sourceDb, "Jeff's personality", "Jeff is blunt and direct.");
    await seedMemory(sourceDb, "Project architecture", "The dispatcher owns the db handle.");
    const prediction = await seedPrediction(sourceDb, "Deciding store scope", "prefers global-only bundles");
    const bundlePath = join(dir, "bundle.db");

    const summary = exportFromSource(manifestWith({
      entries: [{ label: "Jeff's personality", store: "global" }],
      predictions: [{ id: prediction.id }],
      behaviors: [],
      locutus: [],
    }), bundlePath);

    expect(summary.counts.entries).toBe(1);
    expect(summary.unresolvable).toBe(0);
    const info = inspectUserModelBundle(bundlePath);
    expect(info.schemaVersion).toBe(String(BUNDLE_SCHEMA_VERSION));
    expect(info.counts.entries).toBe(1);
    expect(info.embeddingModel).toBe(model.name);

    // Verbatim fidelity: the host never rewrites content.
    const raw = new Database(bundlePath, { readonly: true });
    try {
      const row = raw.query("SELECT content FROM um_entries").get() as any;
      expect(row.content).toBe("Jeff is blunt and direct.");
    } finally {
      raw.close();
    }
  });

  test("unresolvable manifest rows are skipped and counted", async () => {
    await seedMemory(sourceDb, "Real memory", "Real content here.");
    const bundlePath = join(dir, "bundle.db");

    const summary = exportFromSource(manifestWith({
      entries: [
        { label: "Real memory", store: "global" },
        { label: "No such memory", store: "global" },
        { label: "Real memory", store: "project-store" },
      ],
      predictions: [{ id: "00000000-0000-0000-0000-000000000000" }],
      behaviors: [],
      locutus: [],
    }), bundlePath);

    expect(summary.unresolvable).toBe(3);
    expect(summary.counts.entries).toBe(1);
  });

  test("branch-scoped entries are excluded by default, included with the flag", async () => {
    await seedMemory(sourceDb, "Durable fact", "Lives forever.");
    await seedMemory(sourceDb, "WIP note", "Branch work in progress.", { branch: "feature-x" });
    const bundlePath = join(dir, "bundle.db");

    const excluded = exportFromSource(null, bundlePath);
    expect(excluded.counts.entries).toBe(1);

    const included = exportFromSource(null, bundlePath, { includeBranch: true });
    expect(included.counts.entries).toBe(2);
  });

  test("memory dedup pairs travel only when both sides travel", async () => {
    await seedMemory(sourceDb, "Memory one", "First body of the pair.");
    await seedMemory(sourceDb, "Memory two", "Second body of the pair.");
    await seedMemory(sourceDb, "Lone memory", "Third, unrelated body.");
    sourceDb.markPairChecked("global", sourceDb.slugify("Memory one"), sourceDb.slugify("Memory two"), "distinct");
    sourceDb.markPairChecked("global", sourceDb.slugify("Memory one"), sourceDb.slugify("Lone memory"), "distinct");

    const bothIncluded = exportFromSource(manifestWith({
      entries: [
        { label: "Memory one", store: "global" },
        { label: "Memory two", store: "global" },
        { label: "Lone memory", store: "global" },
      ],
    }), join(dir, "both.db"));
    expect(bothIncluded.counts.dedupPairs).toBe(2);

    const oneExcluded = exportFromSource(manifestWith({
      entries: [
        { label: "Memory one", store: "global" },
        { label: "Lone memory", store: "global" },
      ],
    }), join(dir, "one.db"));
    // The (one,two) pair drops (counterpart excluded); (one,lone) survives.
    expect(oneExcluded.counts.dedupPairs).toBe(1);
  });

  test("one-directional closure: an excluded sibling item does not re-enter", async () => {
    const matcherId = sourceDb.createMatcher("global", "Deciding merge order", await model.passageEmbed("Deciding merge order"), model.name);
    const included = sourceDb.createPrediction("global", "prefers rebasing first", "r", await model.passageEmbed("prefers rebasing first"), model.name);
    const excluded = sourceDb.createPrediction("global", "prefers squashing first", "r", await model.passageEmbed("prefers squashing first"), model.name);
    sourceDb.createEdge(matcherId, included, 1.0);
    sourceDb.createEdge(matcherId, excluded, 1.0);

    const summary = exportFromSource(manifestWith({ predictions: [{ id: included }] }), join(dir, "bundle.db"));
    expect(summary.counts.items).toBe(1);
    expect(summary.counts.matchers).toBe(1);
    expect(summary.counts.edges).toBe(1);
  });

  test("the three engine families' column sets still match (shared um_ shape)", () => {
    // The shared um_ tables presume the live families are column-identical
    // (modulo the per-family FK column name). When an engine adds a column,
    // this fails loudly and the um_ schema must be revisited.
    const raw = new Database(sourcePath, { readonly: true });
    try {
      const cols = (t: string) => (raw.query(`PRAGMA table_info(${t})`).all() as any[]).map((r) => r.name as string).sort();
      expect(cols("behavior_matchers")).toEqual(cols("prediction_matchers"));
      expect(cols("locutus_matchers")).toEqual(cols("prediction_matchers"));
      expect(cols("behaviors")).toEqual(cols("predictions"));
      expect(cols("locutus_rules")).toEqual(cols("predictions"));
      const stripItemFk = (names: string[], fk: string) => names.filter((n) => n !== fk).sort();
      expect(stripItemFk(cols("behavior_edges"), "behavior_id")).toEqual(stripItemFk(cols("prediction_edges"), "prediction_id"));
      expect(stripItemFk(cols("locutus_edges"), "locutus_rule_id")).toEqual(stripItemFk(cols("prediction_edges"), "prediction_id"));
      expect(stripItemFk(cols("behavior_provenance"), "behavior_id")).toEqual(stripItemFk(cols("prediction_provenance"), "prediction_id"));
      expect(stripItemFk(cols("locutus_provenance"), "locutus_rule_id")).toEqual(stripItemFk(cols("prediction_provenance"), "prediction_id"));
    } finally {
      raw.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Import: tombstone holds
// ---------------------------------------------------------------------------

describe("import tombstone holds", () => {
  test("a local tombstone holds an incoming entry via the hash arm", async () => {
    await seedMemory(targetDb, "Other memory", "Unrelated target content.");
    targetDb.forgetEntry("global", "Other memory");
    // The bundle carries a memory whose content is byte-identical to the
    // target's forgotten one - a fresh label, same body.
    await seedMemory(sourceDb, "Other memory", "Unrelated target content.");

    const bundlePath = join(dir, "bundle.db");
    exportFromSource(manifestWith({ entries: [{ label: "Other memory", store: "global" }] }), bundlePath);
    const report = await importIntoTarget(bundlePath);

    expect(report.heldCount).toBe(1);
    expect(report.echo[0].outcome).toBe("held");
    expect(report.echo[0].detail).toMatch(/forgotten/);
    expect(targetDb.listEntries("global").map((e) => e.slug)).not.toContain("other-memory");
  });

  test("a local tombstone holds an incoming entry via the cosine arm", async () => {
    // The target's tombstone carries a hand-set vector at cosine ~0.999 to
    // the incoming row's embedding (different content, so the hash arm
    // stays silent).
    const incomingEmb = await model.passageEmbed("The user prefers terse commit titles.");
    seedTombstoneVector(targetDb, "tomb-slug", "Forgotten guard", "some other forgotten text", await nearDuplicateOf(incomingEmb));
    await seedMemory(sourceDb, "Reworded", "The user prefers terse commit titles.");

    const bundlePath = join(dir, "bundle.db");
    exportFromSource(manifestWith({ entries: [{ label: "Reworded", store: "global" }] }), bundlePath);
    const report = await importIntoTarget(bundlePath);

    expect(report.heldCount).toBe(1);
    expect(targetDb.listEntries("global").map((e) => e.slug)).not.toContain("reworded");
  });

  test("a bundle-carried tombstone plus the target's own guards hold re-imports", async () => {
    await seedMemory(sourceDb, "Ephemeral", "Temporary content to be forgotten.");
    sourceDb.forgetEntry("global", "Ephemeral");
    await seedMemory(sourceDb, "Survivor", "Content that survives the trip.");

    const bundlePath = join(dir, "bundle.db");
    exportFromSource(null, bundlePath);

    const first = await importIntoTarget(bundlePath);
    // M4: the summary reports the guards the bundle planted.
    expect(first.plantedTombstones).toBe(1);
    await importIntoTarget(bundlePath);
    // The target then forgets what it imported; the bundle (still carrying
    // the live row) re-imports - the local tombstone must win.
    targetDb.forgetEntry("global", "Survivor");

    const report2 = await importIntoTarget(bundlePath);
    expect(report2.heldCount).toBe(1);
    expect(targetDb.listEntries("global").map((e) => e.slug)).not.toContain("survivor");
  });

  test("a held engine item prunes its exclusive matcher", async () => {
    const incomingEmb = await model.passageEmbed("prefers rebasing first in every situation");
    seedTombstoneVector(targetDb, "tomb-slug", "Guard", "some other forgotten text", await nearDuplicateOf(incomingEmb));
    const seeded = await seedPrediction(sourceDb, "Deciding merge strategy", "prefers rebasing first in every situation");

    const bundlePath = join(dir, "bundle.db");
    exportFromSource(manifestWith({ predictions: [{ id: seeded.id }] }), bundlePath);
    const report = await importIntoTarget(bundlePath);

    expect(report.heldCount).toBe(1);
    expect(report.prunedMatchers).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Import: re-embed on model mismatch
// ---------------------------------------------------------------------------

describe("import re-embeds on model mismatch", () => {
  test("rows re-embed under the local model and search finds them", async () => {
    await seedMemory(sourceDb, "Portable memory", "The user prefers terse commit titles.");
    const bundlePath = join(dir, "bundle.db");
    exportFromSource(null, bundlePath);

    const otherModelInstance = otherModel();
    const report = await importIntoTarget(bundlePath, { model: otherModelInstance });

    expect(report.reembedded).toBeGreaterThan(0);
    const imported = targetDb.listEntries("global");
    expect(imported).toHaveLength(1);

    // The db.ts:1218 silent-invisibility failure is not reproduced: a
    // query embedded under the TARGET's model must find the row.
    const queryEmb = await otherModelInstance.queryEmbed("terse commit titles");
    const hits = targetDb.recall(["global"], queryEmb, { limit: 5 });
    expect(hits.map((h) => h.slug)).toContain("portable-memory");
  });

  test("bundle tombstones always land with embedding NULL", async () => {
    await seedMemory(sourceDb, "Forgotten on source", "This content was forgotten at the source.");
    sourceDb.forgetEntry("global", "Forgotten on source");
    const bundlePath = join(dir, "bundle.db");
    exportFromSource(null, bundlePath);

    // Vectors never ship: the bundle strips them at build time.
    const raw = new Database(bundlePath, { readonly: true });
    try {
      const row = raw.query("SELECT embedding FROM um_tombstones").get() as any;
      expect(row.embedding).toBeNull();
    } finally {
      raw.close();
    }

    await importIntoTarget(bundlePath);
    const rawTarget = new Database(targetPath, { readonly: true });
    try {
      const row = rawTarget.query("SELECT embedding FROM memory_tombstones WHERE store = 'global'").get() as any;
      expect(row.embedding).toBeNull();
    } finally {
      rawTarget.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Import: merge semantics
// ---------------------------------------------------------------------------

describe("import merge semantics", () => {
  test("counters take max, text takes the newer updated_at", async () => {
    const seeded = await seedPrediction(sourceDb, "Deciding test depth", "prefers unit tests before code");
    const bundlePath = join(dir, "bundle.db");
    exportFromSource(manifestWith({ predictions: [{ id: seeded.id }] }), bundlePath);

    // Machine B imports the bundle first (its copy is then OLDER).
    await importIntoTarget(bundlePath);
    const targetId = seeded.id; // ids travel: both machines name the same row
    // Target confirms twice -> confirm_count 2.
    targetDb.adjustConfidence(targetId, "confirm");
    targetDb.adjustConfidence(targetId, "confirm");
    // Source confirms three times, then its updated_at is pinned forward so
    // the source side deterministically wins (clock collisions at
    // millisecond precision would otherwise make this test flaky).
    sourceDb.adjustConfidence(seeded.id, "confirm");
    sourceDb.adjustConfidence(seeded.id, "confirm");
    sourceDb.adjustConfidence(seeded.id, "confirm");
    {
      const rawS = new Database(sourcePath);
      try {
        rawS.run("UPDATE predictions SET updated_at = '2027-01-01T00:00:00.000Z' WHERE id = ?", [seeded.id]);
      } finally { rawS.close(); }
    }

    // Re-export from the source and fold into the target.
    exportFromSource(manifestWith({ predictions: [{ id: seeded.id }] }), bundlePath);
    const report = await importIntoTarget(bundlePath);

    expect(report.updatedCount).toBe(1);
    const merged = targetDb.getPrediction(targetId)!;
    expect(merged.statement).toBe("prefers unit tests before code");
    expect(merged.confirm_count).toBe(3);
  });

  test("an equal updated_at keeps the local row (deterministic tie)", async () => {
    const prediction = await seedPrediction(sourceDb, "Tie matcher", "tie-break statement");
    const bundlePath = join(dir, "bundle.db");
    exportFromSource(manifestWith({ predictions: [{ id: prediction.id }] }), bundlePath);

    // Both machines hold the same row at the same updated_at.
    await importIntoTarget(bundlePath);
    {
      const stamp = "2026-01-01T00:00:00.000Z";
      const rawS = new Database(sourcePath);
      try {
        rawS.run("UPDATE predictions SET updated_at = ?, statement = ? WHERE id = ?", [stamp, "source-side statement", prediction.id]);
        rawS.run("UPDATE prediction_matchers SET updated_at = ? WHERE id = ?", [stamp, prediction.matcherId]);
      } finally { rawS.close(); }
      const rawT = new Database(targetPath);
      try {
        rawT.run("UPDATE predictions SET updated_at = ?, statement = ? WHERE id = ?", [stamp, "target-side statement", prediction.id]);
        rawT.run("UPDATE prediction_matchers SET updated_at = ? WHERE id = ?", [stamp, prediction.matcherId]);
      } finally { rawT.close(); }
    }

    exportFromSource(manifestWith({ predictions: [{ id: prediction.id }] }), bundlePath);
    const report = await importIntoTarget(bundlePath);

    expect(report.unchangedCount).toBe(2);
    expect(targetDb.getPrediction(prediction.id)!.statement).toBe("target-side statement");
  });

  test("re-importing the same bundle is a no-op (unchanged, no duplicate rows)", async () => {
    const prediction = await seedPrediction(sourceDb, "Deciding deploy order", "prefers staging canaries");
    const behavior = await seedBehavior(sourceDb, "Writing commit messages", "keep titles as terse fragments");
    const bundlePath = join(dir, "bundle.db");
    exportFromSource(manifestWith({
      predictions: [{ id: prediction.id }],
      behaviors: [{ id: behavior.id }],
    }), bundlePath);

    await importIntoTarget(bundlePath);
    const second = await importIntoTarget(bundlePath);

    expect(second.createdCount).toBe(0);
    expect(second.updatedCount).toBe(0);
    expect(second.unchangedCount).toBeGreaterThan(0);
    expect(second.echo.filter((l) => l.kind === "provenance")).toHaveLength(0);
    expect(second.echo.filter((l) => l.kind.endsWith("matcher") && l.outcome !== "unchanged")).toHaveLength(0);
  });

  test("a (b,a) dedup pair in the bundle is the same row as a local (a,b)", async () => {
    await seedMemory(sourceDb, "Alpha memory", "Alpha content body.");
    await seedMemory(sourceDb, "Beta memory", "Beta content body.");
    sourceDb.markPairChecked("global", sourceDb.slugify("Alpha memory"), sourceDb.slugify("Beta memory"), "distinct");
    const bundlePath = join(dir, "bundle.db");
    exportFromSource(null, bundlePath);

    // The target already recorded the pair in the OTHER order.
    targetDb.markPairChecked("global", targetDb.slugify("Beta memory"), targetDb.slugify("Alpha memory"), "distinct");
    await importIntoTarget(bundlePath);

    const raw = new Database(targetPath, { readonly: true });
    try {
      const count = (raw.query("SELECT COUNT(*) AS n FROM dedup_pairs WHERE store = 'global'").get() as any).n;
      expect(count).toBe(1);
    } finally {
      raw.close();
    }
  });

  test("M1 freshness re-check: a forget between the phases demotes the created row to held", async () => {
    await seedMemory(sourceDb, "Raced memory", "Content raced against a concurrent forget.");
    const bundlePath = join(dir, "bundle.db");
    exportFromSource(null, bundlePath);

    // Phase A runs, deciding the entry is a clean creation...
    const bundle = new CompatDatabase(bundlePath, { readonly: true });
    let plan: Awaited<ReturnType<typeof planImport>>;
    try {
      plan = await planImport(bundle, targetPath, { model, locutusEnabledLocally: true });
    } finally {
      bundle.close();
    }
    expect(plan.entryDecisions.get("raced-memory")?.outcome).toBe("created");

    // ...and THEN a concurrent forget lands (the race the re-check exists
    // for): a tombstone for the raced content is planted directly - the
    // same content hash the created row would carry. Phase B must demote
    // the creation to held - no resurrection.
    const racedEmb = await model.passageEmbed("Content raced against a concurrent forget.");
    seedTombstoneVector(targetDb, "raced-memory", "Raced guard", "Content raced against a concurrent forget.", racedEmb);

    const live = new CompatDatabase(targetPath);
    try {
      live.run("PRAGMA foreign_keys = ON");
      live.run("BEGIN IMMEDIATE");
      applyPlan(live, plan);
      live.run("COMMIT");
    } finally {
      live.close();
    }
    expect(plan.entryDecisions.get("raced-memory")?.outcome).toBe("held");
    expect(targetDb.listEntries("global").map((e) => e.slug)).not.toContain("raced-memory");
  });

  test("M2 freshness re-check: a concurrent save between the phases is not clobbered", async () => {
    const prediction = await seedPrediction(sourceDb, "Raced matcher", "raced-side statement");
    const bundlePath = join(dir, "bundle.db");
    exportFromSource(manifestWith({ predictions: [{ id: prediction.id }] }), bundlePath);

    // Phase A decides the incoming side is newer (fresh local update wins
    // nothing yet - the target has no row)... for the UPDATE race we need
    // both sides present: import once, then update the SOURCE, re-export,
    // run Phase A, then bump the TARGET's updated_at past the incoming
    // side before Phase B applies.
    await importIntoTarget(bundlePath);
    sourceDb.adjustConfidence(prediction.id, "confirm");
    exportFromSource(manifestWith({ predictions: [{ id: prediction.id }] }), bundlePath);

    const { Database } = await import("bun:sqlite");
    const bundle = new CompatDatabase(bundlePath, { readonly: true });
    let plan: Awaited<ReturnType<typeof planImport>>;
    try {
      plan = await planImport(bundle, targetPath, { model, locutusEnabledLocally: true });
    } finally {
      bundle.close();
    }
    expect(plan.itemDecisions.prediction.get(prediction.id)?.outcome).toBe("updated");

    // The concurrent save: the target's row moves past the incoming side.
    {
      const rawT = new Database(targetPath);
      try {
        rawT.run("UPDATE predictions SET updated_at = '2028-01-01T00:00:00.000Z', statement = 'target raced ahead' WHERE id = ?", [prediction.id]);
      } finally { rawT.close(); }
    }

    const live = new CompatDatabase(targetPath);
    try {
      live.run("PRAGMA foreign_keys = ON");
      live.run("BEGIN IMMEDIATE");
      applyPlan(live, plan);
      live.run("COMMIT");
    } finally {
      live.close();
    }
    expect(plan.itemDecisions.prediction.get(prediction.id)?.outcome).toBe("unchanged");
    expect(targetDb.getPrediction(prediction.id)!.statement).toBe("target raced ahead");
  });

  test("rollback: a mid-merge failure undoes everything that landed before it", async () => {
    await seedMemory(sourceDb, "Rollback one", "First rollback body.");
    await seedMemory(sourceDb, "Rollback two", "Second rollback body.");
    const bundlePath = join(dir, "bundle.db");
    exportFromSource(null, bundlePath);

    // Tamper the PLAN (the same power a bug would have): the second
    // entry's store names no known store, violating entries' FK at insert
    // time - after the first entry already landed inside the transaction.
    const bundle = new CompatDatabase(bundlePath, { readonly: true });
    let plan: Awaited<ReturnType<typeof planImport>>;
    try {
      plan = await planImport(bundle, targetPath, { model, locutusEnabledLocally: true });
    } finally {
      bundle.close();
    }
    const tampered = plan.entryDecisions.get("rollback-two")!;
    tampered.row = { ...tampered.row, store: "no-such-store" };

    const live = new CompatDatabase(targetPath);
    try {
      live.run("PRAGMA foreign_keys = ON");
      live.run("BEGIN IMMEDIATE");
      try {
        applyPlan(live, plan);
        live.run("COMMIT");
        throw new Error("the mid-merge failure did not fire");
      } catch {
        live.run("ROLLBACK");
      }
    } finally {
      live.close();
    }
    expect(targetDb.listEntries("global")).toHaveLength(0);
  });

  test("import under lock contention: nothing lands, nothing echoes", async () => {
    await seedMemory(sourceDb, "Atomic one", "First content body for atomicity.");
    await seedMemory(sourceDb, "Atomic two", "Second content body for atomicity.");
    const bundlePath = join(dir, "bundle.db");
    exportFromSource(null, bundlePath);

    // A concurrent process holds the write lock (BEGIN EXCLUSIVE on a raw
    // second connection - the chat subsystem's multi-connection pattern
    // run to its locking conclusion). Phase B's BEGIN IMMEDIATE times out
    // on busy_timeout, the busy arm converts it to a clean error, and the
    // merge applies nothing.
    const { Database } = await import("bun:sqlite");
    const holder = new Database(targetPath);
    holder.run("BEGIN EXCLUSIVE");
    try {
      await expect(importIntoTarget(bundlePath)).rejects.toThrow(/holds the write lock/);
      expect(targetDb.listEntries("global")).toHaveLength(0);
      const rawTarget = new Database(targetPath, { readonly: true });
      try {
        const tombCount = (rawTarget.query("SELECT COUNT(*) AS n FROM memory_tombstones").get() as any).n;
        expect(tombCount).toBe(0);
      } finally {
        rawTarget.close();
      }
    } finally {
      try {
        holder.run("ROLLBACK");
      } catch {
        /* the holder's transaction may already be unwound */
      }
      holder.close();
    }
  }, 20000);
});

// ---------------------------------------------------------------------------
// Schema gate
// ---------------------------------------------------------------------------

describe("import schema gate", () => {
  test("an unknown bundle version is refused with the re-export hint", async () => {
    await seedMemory(sourceDb, "Versioned memory", "Content inside a future bundle.");
    const bundlePath = join(dir, "bundle.db");
    exportFromSource(null, bundlePath);

    const raw = new Database(bundlePath);
    try {
      raw.run("UPDATE um_meta SET value = '99' WHERE key = 'schema_version'");
    } finally {
      raw.close();
    }

    await expect(importIntoTarget(bundlePath)).rejects.toThrow(/re-export/);
  });

  test("a corrupt (non-sqlite) bundle file is a clean BundleError", async () => {
    const badPath = join(dir, "garbage.db");
    await Bun.write(badPath, "this is not a database");
    try {
      await importIntoTarget(badPath);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(BundleError);
      expect((err as Error).message).toMatch(/not a readable user-model bundle/);
    }
  });

  test("a vector whose length disagrees with um_meta.embedding_dim refuses the bundle", async () => {
    await seedMemory(sourceDb, "Dim memory", "Content with a normal vector.");
    const bundlePath = join(dir, "bundle.db");
    exportFromSource(null, bundlePath);

    const raw = new Database(bundlePath);
    try {
      raw.run("UPDATE um_meta SET value = '7' WHERE key = 'embedding_dim'");
    } finally {
      raw.close();
    }

    await expect(importIntoTarget(bundlePath)).rejects.toThrow(/declares 7/);
  });

  test("a NULL-embedding row passes the dim gate (nothing to compare)", async () => {
    await seedMemory(sourceDb, "Null vector memory", "Content with no vector at all.");
    const raw = new Database(sourcePath);
    try {
      raw.run("UPDATE entries SET embedding = NULL, model = NULL");
    } finally {
      raw.close();
    }
    const bundlePath = join(dir, "bundle.db");
    exportFromSource(null, bundlePath);

    // Stays verbatim-NULL through import (never upgraded).
    const report = await importIntoTarget(bundlePath);
    expect(report.createdCount).toBe(1);
    const rawTarget = new Database(targetPath, { readonly: true });
    try {
      const row = rawTarget.query("SELECT embedding, model FROM entries").get() as any;
      expect(row.embedding).toBeNull();
      expect(row.model).toBeNull();
    } finally {
      rawTarget.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Export selection rules
// ---------------------------------------------------------------------------

describe("export selection rules", () => {
  test("--skip-curation selects every global row of every family", async () => {
    await seedMemory(sourceDb, "Skip memory", "Skipped-curation memory body.");
    await seedPrediction(sourceDb, "Skip matcher", "prefers skip-curation bundles");
    await seedBehavior(sourceDb, "Skip behavior matcher", "keep skip-curation tested");
    const summary = exportFromSource(null, join(dir, "bundle.db"));

    expect(summary.counts.entries).toBe(1);
    expect(summary.counts.items).toBe(2);
    expect(summary.counts.matchers).toBe(2);
    expect(summary.unresolvable).toBe(0);
    expect(summary.embeddingModel).toBe(model.name);
  });
});

// ---------------------------------------------------------------------------
// --dry-run
// ---------------------------------------------------------------------------

describe("import --dry-run", () => {
  test("reports the real outcomes without writing", async () => {
    await seedMemory(sourceDb, "Dry run memory", "Dry-run content body.");
    const bundlePath = join(dir, "bundle.db");
    exportFromSource(null, bundlePath);

    const report = await importIntoTarget(bundlePath, { dryRun: true });
    expect(report.createdCount).toBe(1);
    // Nothing landed.
    expect(targetDb.listEntries("global")).toHaveLength(0);

    // The dry-run echo matches what a real import then reports (the
    // tombstone set is simulated in memory).
    const real = await importIntoTarget(bundlePath);
    expect(real.echo.map((l) => `${l.outcome}:${l.name}`)).toEqual(
      report.echo.map((l) => `${l.outcome}:${l.name}`),
    );
  });
});

// ---------------------------------------------------------------------------
// BundleError contract
// ---------------------------------------------------------------------------

describe("bundle error contract", () => {
  test("schema-gate refusals are BundleError, not raw sqlite errors", async () => {
    await seedMemory(sourceDb, "Gate memory", "Gate content body.");
    const bundlePath = join(dir, "bundle.db");
    exportFromSource(null, bundlePath);
    const raw = new Database(bundlePath);
    try {
      raw.run("UPDATE um_meta SET value = '99' WHERE key = 'schema_version'");
    } finally {
      raw.close();
    }
    try {
      await importIntoTarget(bundlePath);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(BundleError);
    }
  });
});
