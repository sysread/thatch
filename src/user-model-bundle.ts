/**
 * The user-model bundle: export, inspect, and import the global-store user
 * model (memory entries, tombstones, dedup pairs, and the prediction,
 * behavior, and locutus engine families) as a portable sqlite file.
 *
 * The bundle is its OWN thin schema (um_* tables) in its own file, never a
 * copy of the live database's tables. Export copies rows verbatim - the
 * host never rewrites content. Import is mechanical and two-phase: every
 * embedding computation and merge-winner decision happens BEFORE the write
 * lock is taken, because the live db is shared by several concurrent
 * processes and the busy timeout is finite (db.ts SQLITE_BUSY history).
 *
 * This module owns its own connections rather than reaching through
 * ThatchDB's private handle - the chat subsystem already runs several
 * concurrent connections to the same file by design, and keeping the
 * bundle's SQL here keeps the feature self-contained instead of spreading
 * bundle-specific queries across the core class.
 */
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { realpathSync, renameSync } from "node:fs";
import { resolve } from "node:path";
import { Database } from "./sqlite-compat";
import { blobToVector, cosineSimilarity } from "./vector-math";
import { MEMORY_TOMBSTONE_THRESHOLD } from "./db";
import type { EmbeddingModel } from "./embeddings";

/** Bump only when a reader for the previous version no longer ships. */
export const BUNDLE_SCHEMA_VERSION = 1;

const STORE = "global";

export class ManifestError extends Error {}
export class BundleError extends Error {}

export interface ManifestEntry {
  label: string;
  store: string;
  why?: string;
}

export interface ManifestItemRef {
  id: string;
  why?: string;
}

export interface CurationManifest {
  manifest_version: number;
  entries: ManifestEntry[];
  predictions: ManifestItemRef[];
  behaviors: ManifestItemRef[];
  locutus: ManifestItemRef[];
  excluded_counts?: Record<string, number>;
}

/** The agent's manifest may come back malformed; this is its gate. */
export function parseManifest(text: string): CurationManifest {
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new ManifestError(`manifest is not valid JSON: ${err instanceof Error ? err.message : err}`);
  }
  if (raw?.manifest_version !== 1) {
    throw new ManifestError(`manifest_version must be 1, got ${JSON.stringify(raw?.manifest_version)}`);
  }
  for (const field of ["entries", "predictions", "behaviors", "locutus"] as const) {
    if (!Array.isArray(raw[field])) {
      throw new ManifestError(`manifest field "${field}" must be an array`);
    }
  }
  for (const e of raw.entries) {
    if (typeof e?.label !== "string" || typeof e?.store !== "string") {
      throw new ManifestError('manifest entries must be objects with string "label" and "store"');
    }
  }
  for (const field of ["predictions", "behaviors", "locutus"] as const) {
    for (const ref of raw[field]) {
      if (typeof ref?.id !== "string") {
        throw new ManifestError(`manifest ${field} entries must be objects with a string "id"`);
      }
    }
  }
  return raw as CurationManifest;
}

/**
 * The engine families share one table shape with per-family table names
 * and FK column names. One map owns the names so the SQL stays honest -
 * a new engine family is a new row here, and the column-set drift test
 * (tests/user-model-bundle.test.ts) fails loudly when a family's schema
 * diverges.
 */
interface FamilyTables {
  matchers: string;
  items: string;
  edges: string;
  provenance: string;
  dedup: string | null;
  /** The FK column on edges/provenance pointing at the family's item table. */
  itemFk: string;
}

type Family = "prediction" | "behavior" | "locutus";

const FAMILY_TABLES: Record<Family, FamilyTables> = {
  prediction: {
    matchers: "prediction_matchers",
    items: "predictions",
    edges: "prediction_edges",
    provenance: "prediction_provenance",
    dedup: "prediction_dedup_pairs",
    itemFk: "prediction_id",
  },
  behavior: {
    matchers: "behavior_matchers",
    items: "behaviors",
    edges: "behavior_edges",
    provenance: "behavior_provenance",
    dedup: null,
    itemFk: "behavior_id",
  },
  locutus: {
    matchers: "locutus_matchers",
    items: "locutus_rules",
    edges: "locutus_edges",
    provenance: "locutus_provenance",
    dedup: null,
    itemFk: "locutus_rule_id",
  },
};

const FAMILIES: Family[] = ["prediction", "behavior", "locutus"];

function emptyFamilyMap<T>(value: () => T): Record<Family, T> {
  return {
    prediction: value(),
    behavior: value(),
    locutus: value(),
  };
}

export interface ExportSummary {
  outFile: string;
  schemaVersion: number;
  embeddingModel: string | null;
  embeddingDim: number | null;
  unresolvable: number;
  counts: {
    entries: number;
    tombstones: number;
    dedupPairs: number;
    matchers: number;
    items: number;
    edges: number;
    provenance: number;
    engineDedup: number;
  };
}

export interface BundleInfo {
  schemaVersion: string | null;
  embeddingModel: string | null;
  embeddingDim: number | null;
  sourceMachine: string | null;
  createdAt: string | null;
  counts: Record<string, number>;
  familyCounts: Record<string, number>;
}

export interface EchoLine {
  outcome: "created" | "updated" | "unchanged" | "held";
  kind: string;
  name: string;
  detail?: string;
}

export interface ImportReport {
  echo: EchoLine[];
  heldCount: number;
  createdCount: number;
  updatedCount: number;
  unchangedCount: number;
  skipped: number;
  reembedded: number;
  prunedMatchers: number;
  /** Guards planted from the bundle's tombstones (deletes travel). */
  plantedTombstones: number;
  locutusDisabledLocally: boolean;
}

function contentHash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function vectorToBlob(v: Float32Array): Uint8Array {
  return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
}

function isBusyFamily(err: any): boolean {
  const text = String(err?.code ?? err?.message ?? err);
  return text.includes("SQLITE_BUSY") || text.includes("database is locked");
}

function canonicalPairKey(a: string, b: string): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

function newerUpdatedAt(incoming: any, local: any): boolean {
  return String(incoming.updated_at) > String(local.updated_at);
}

function olderCreatedAt(incoming: any, local: any): any {
  return String(incoming.created_at) < String(local.created_at) ? incoming.created_at : local.created_at;
}

/** NULL-last_recalled_at-aware max. */
function newerTimestamp(a: any, b: any): any {
  if (a == null) return b;
  if (b == null) return a;
  return String(a) > String(b) ? a : b;
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

/**
 * Builds the bundle file from the live db at dbPath. With a manifest, only
 * manifest-resolved rows (plus their mechanical family closure) travel;
 * with manifest null, everything the default boundary allows travels
 * (--skip-curation). `includeBranch` pulls branch-scoped entries in;
 * `locutusAll` is the disabled-feature carve-out (all locutus rows
 * regardless of the manifest). `slugify` is the caller's ThatchDB method -
 * slug derivation stays single-source.
 */
export function exportUserModelBundle(
  dbPath: string,
  manifest: CurationManifest | null,
  outFile: string,
  opts: {
    slugify: (label: string) => string;
    includeBranch?: boolean;
    locutusAll?: boolean;
  },
): ExportSummary {
  // H1 footgun guard: export writes <outFile>.tmp and renames it over
  // <outFile> - pointing <outFile> at the live database would destroy it.
  // Resolve both paths (the bundle may not exist yet, so the db side is
  // the only one guaranteed resolvable) and refuse the collision.
  const resolveForGuard = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  if (resolveForGuard(dbPath) === resolveForGuard(outFile)) {
    throw new BundleError(
      `refusing to write the bundle over the live database (${dbPath}). Pick a different output path.`,
    );
  }

  const live = new Database(dbPath, { readonly: true });
  live.run("PRAGMA busy_timeout = 5000");
  try {
    const selection = selectForExport(live, manifest, opts);

    // One dominant tally over every traveling row's model tag and vector
    // dimension; NULLs skip the tally. Ties break lexicographically (over
    // the string form) so `status` output is deterministic.
    const modelTally = new Map<string, number>();
    const dimTally = new Map<number, number>();
    const tally = (model: any, embedding: any) => {
      if (typeof model === "string") modelTally.set(model, (modelTally.get(model) ?? 0) + 1);
      if (embedding != null) {
        const dim = Math.floor((embedding as Uint8Array).byteLength / 4);
        dimTally.set(dim, (dimTally.get(dim) ?? 0) + 1);
      }
    };
    for (const e of selection.entries) tally(e.model, e.embedding);
    for (const f of FAMILIES) {
      for (const m of selection.matchers[f]) tally(m.model, m.embedding);
      for (const i of selection.items[f]) tally(i.model, i.embedding);
    }
    const dominant = (tally: Map<any, number>): any => {
      let bestKey: any = null;
      let bestCount = -1;
      for (const [key, count] of tally) {
        if (count > bestCount || (count === bestCount && String(key) < String(bestKey))) {
          bestKey = key;
          bestCount = count;
        }
      }
      return bestCount > 0 ? bestKey : null;
    };
    const embeddingModel = dominant(modelTally);
    const embeddingDim = dominant(dimTally);

    writeBundleFile(outFile, selection, {
      embeddingModel: embeddingModel != null ? String(embeddingModel) : null,
      embeddingDim: embeddingDim != null ? Number(embeddingDim) : null,
    });

    return {
      outFile,
      schemaVersion: BUNDLE_SCHEMA_VERSION,
      embeddingModel: embeddingModel != null ? String(embeddingModel) : null,
      embeddingDim: embeddingDim != null ? Number(embeddingDim) : null,
      unresolvable: selection.unresolvable,
      counts: {
        entries: selection.entries.length,
        tombstones: selection.tombstones.length,
        dedupPairs: selection.dedupPairs.length,
        matchers: FAMILIES.reduce((n, f) => n + selection.matchers[f].length, 0),
        items: FAMILIES.reduce((n, f) => n + selection.items[f].length, 0),
        edges: FAMILIES.reduce((n, f) => n + selection.edges[f].length, 0),
        provenance: FAMILIES.reduce((n, f) => n + selection.provenance[f].length, 0),
        engineDedup: FAMILIES.reduce((n, f) => n + selection.engineDedup[f].length, 0),
      },
    };
  } finally {
    live.close();
  }
}

interface Selection {
  entries: any[];
  tombstones: any[];
  dedupPairs: any[];
  matchers: Record<Family, any[]>;
  items: Record<Family, any[]>;
  edges: Record<Family, any[]>;
  provenance: Record<Family, any[]>;
  engineDedup: Record<Family, any[]>;
  /** Manifest rows that named nothing live (or named a non-global store). */
  unresolvable: number;
}

function selectForExport(
  live: Database,
  manifest: CurationManifest | null,
  opts: {
    slugify: (label: string) => string;
    includeBranch?: boolean;
    locutusAll?: boolean;
  },
): Selection {
  let unresolvable = 0;

  // --- entries -----------------------------------------------------------
  const entrySlugs = new Set<string>();
  if (manifest === null) {
    const rows = live.query("SELECT slug FROM entries WHERE store = ?").all(STORE) as any[];
    for (const r of rows) entrySlugs.add(r.slug as string);
  } else {
    for (const ref of manifest.entries) {
      if (ref.store !== STORE) {
        // The boundary is fixed; the manifest does not widen it.
        unresolvable++;
        continue;
      }
      const slug = opts.slugify(ref.label);
      const row = live
        .query("SELECT slug FROM entries WHERE slug = ? AND store = ?")
        .get(slug, STORE);
      if (!row) {
        unresolvable++;
        continue;
      }
      entrySlugs.add(slug);
    }
  }

  const entryPlaceholders = [...entrySlugs].map(() => "?").join(", ");
  let entries = entrySlugs.size === 0 ? [] : (live
    .query(
      `SELECT slug, store, label, content, embedding, model, branch, confidence,
              archived, created_at, updated_at, recall_count, last_recalled_at
       FROM entries WHERE store = ? AND slug IN (${entryPlaceholders})`,
    )
    .all(STORE, ...[...entrySlugs]) as any[]);
  // Branch-scoped entries never travel by default: they fail the
  // durability test the memory docs apply (feature design, PR status,
  // workarounds). The --include-branch flag is the only way in.
  if (!opts.includeBranch) entries = entries.filter((e) => e.branch == null);

  // --- tombstones: the global store's guards in full ------------------------
  // A delete must stay deleted even when the live entry was excluded from
  // the manifest. Vectors are stripped at BUILD time: no future importer
  // could re-embed them (no content text ships), and a stale-model vector
  // in the target's cosine sweep would false-hold same-dimension
  // different-model lookalikes.
  const tombstones = (live
    .query("SELECT store, slug, label, content_hash, forgotten_at FROM memory_tombstones WHERE store = ?")
    .all(STORE) as any[]).map((t) => ({ ...t, embedding: null }));

  // --- memory dedup pairs: both sides must travel ----------------------------
  const dedupPairs = ((live
    .query("SELECT store, slug_a, slug_b, status, checked_at FROM dedup_pairs WHERE store = ?")
    .all(STORE) as any[]).filter(
    (p) => entrySlugs.has(p.slug_a as string) && entrySlugs.has(p.slug_b as string),
  ));

  // --- engine families ---------------------------------------------------------
  const matchers = emptyFamilyMap<any[]>(() => []);
  const items = emptyFamilyMap<any[]>(() => []);
  const edges = emptyFamilyMap<any[]>(() => []);
  const provenance = emptyFamilyMap<any[]>(() => []);
  const engineDedup = emptyFamilyMap<any[]>(() => []);

  for (const family of FAMILIES) {
    const tables = FAMILY_TABLES[family];
    const wantedIds = new Set<string>();
    if (manifest === null || (family === "locutus" && opts.locutusAll)) {
      const rows = live
        .query(`SELECT id FROM ${tables.items} WHERE store = ?`)
        .all(STORE) as any[];
      for (const r of rows) wantedIds.add(r.id as string);
    } else {
      const refs = family === "prediction" ? manifest.predictions
        : family === "behavior" ? manifest.behaviors
        : manifest.locutus;
      for (const ref of refs) {
        const row = live
          .query(`SELECT id FROM ${tables.items} WHERE id = ? AND store = ?`)
          .get(ref.id, STORE);
        if (row) wantedIds.add(ref.id);
        else unresolvable++;
      }
    }
    if (wantedIds.size === 0) continue;

    const idPlaceholders = [...wantedIds].map(() => "?").join(", ");
    items[family] = (live
      .query(
        `SELECT id, store, statement, rationale, embedding, model, confidence,
                confirm_count, disconfirm_count, created_at, updated_at
         FROM ${tables.items} WHERE id IN (${idPlaceholders})`,
      )
      .all(...[...wantedIds]) as any[]);

    // One-directional closure: items pull their matchers; matchers never
    // pull items. Edges travel only when BOTH endpoints travel - an edge
    // whose item was excluded by curation is dropped, because a mechanical
    // closure rule that re-imports an agent-excluded item would silently
    // override the curation judgment the whole feature rests on.
    const edgesForItems = (live
      .query(
        `SELECT matcher_id, ${tables.itemFk} AS item_id, weight, created_at
         FROM ${tables.edges} WHERE ${tables.itemFk} IN (${idPlaceholders})`,
      )
      .all(...[...wantedIds]) as any[]);
    const matcherIds = new Set(edgesForItems.map((e) => e.matcher_id as string));
    if (matcherIds.size === 0) continue;

    const matcherPlaceholders = [...matcherIds].map(() => "?").join(", ");
    matchers[family] = (live
      .query(
        `SELECT id, store, description, embedding, model, created_at, updated_at
         FROM ${tables.matchers} WHERE id IN (${matcherPlaceholders})`,
      )
      .all(...[...matcherIds]) as any[]);

    const allMatcherEdges = (live
      .query(
        `SELECT matcher_id, ${tables.itemFk} AS item_id, weight, created_at
         FROM ${tables.edges} WHERE matcher_id IN (${matcherPlaceholders})`,
      )
      .all(...[...matcherIds]) as any[]);
    edges[family] = allMatcherEdges.filter((e) => wantedIds.has(e.item_id as string));

    provenance[family] = (live
      .query(
        `SELECT id, ${tables.itemFk} AS item_id, signal, detail, created_at
         FROM ${tables.provenance} WHERE ${tables.itemFk} IN (${idPlaceholders})`,
      )
      .all(...[...wantedIds]) as any[]);

    if (tables.dedup) {
      engineDedup[family] = ((live
        .query(`SELECT store, id_a, id_b, status, checked_at FROM ${tables.dedup} WHERE store = ?`)
        .all(STORE) as any[]).filter(
        (p) => wantedIds.has(p.id_a as string) && wantedIds.has(p.id_b as string),
      ));
    }
  }

  return { entries, tombstones, dedupPairs, matchers, items, edges, provenance, engineDedup, unresolvable };
}

function writeBundleFile(
  outFile: string,
  selection: Selection,
  meta: { embeddingModel: string | null; embeddingDim: number | null },
): void {
  const tmp = `${outFile}.tmp`;
  const bundle = new Database(tmp);
  bundle.run("PRAGMA foreign_keys = ON");
  try {
    createBundleSchema(bundle);

    bundle.run("INSERT INTO um_meta (key, value) VALUES ('schema_version', ?)", [String(BUNDLE_SCHEMA_VERSION)]);
    bundle.run("INSERT INTO um_meta (key, value) VALUES ('embedding_model', ?)", [meta.embeddingModel]);
    bundle.run("INSERT INTO um_meta (key, value) VALUES ('embedding_dim', ?)", [meta.embeddingDim == null ? null : String(meta.embeddingDim)]);
    bundle.run("INSERT INTO um_meta (key, value) VALUES ('source_machine', ?)", [hostname()]);
    bundle.run("INSERT INTO um_meta (key, value) VALUES ('created_at', ?)", [new Date().toISOString()]);

    for (const e of selection.entries) {
      bundle.run(
        `INSERT INTO um_entries (slug, store, label, content, embedding, model, branch, confidence,
                                 archived, created_at, updated_at, recall_count, last_recalled_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [e.slug, e.store, e.label, e.content, e.embedding, e.model, e.branch, e.confidence,
         e.archived, e.created_at, e.updated_at, e.recall_count, e.last_recalled_at],
      );
    }
    for (const t of selection.tombstones) {
      bundle.run(
        "INSERT INTO um_tombstones (store, slug, label, content_hash, embedding, forgotten_at) VALUES (?, ?, ?, ?, ?, ?)",
        [t.store, t.slug, t.label, t.content_hash, null, t.forgotten_at],
      );
    }
    for (const p of selection.dedupPairs) {
      bundle.run(
        "INSERT INTO um_dedup_pairs (store, slug_a, slug_b, status, checked_at) VALUES (?, ?, ?, ?, ?)",
        [p.store, p.slug_a, p.slug_b, p.status, p.checked_at],
      );
    }
    for (const family of FAMILIES) {
      for (const m of selection.matchers[family]) {
        bundle.run(
          "INSERT INTO um_matchers (um_family, id, store, description, embedding, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          [family, m.id, m.store, m.description, m.embedding, m.model, m.created_at, m.updated_at],
        );
      }
      for (const i of selection.items[family]) {
        bundle.run(
          "INSERT INTO um_items (um_family, id, store, statement, rationale, embedding, model, confidence, confirm_count, disconfirm_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [family, i.id, i.store, i.statement, i.rationale, i.embedding, i.model, i.confidence, i.confirm_count, i.disconfirm_count, i.created_at, i.updated_at],
        );
      }
      for (const e of selection.edges[family]) {
        bundle.run(
          "INSERT INTO um_edges (um_family, matcher_id, item_id, weight, created_at) VALUES (?, ?, ?, ?, ?)",
          [family, e.matcher_id, e.item_id, e.weight, e.created_at],
        );
      }
      for (const p of selection.provenance[family]) {
        bundle.run(
          "INSERT INTO um_provenance (um_family, id, item_id, signal, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          [family, p.id, p.item_id, p.signal, p.detail, p.created_at],
        );
      }
      for (const p of selection.engineDedup[family]) {
        bundle.run(
          "INSERT INTO um_engine_dedup (um_family, store, id_a, id_b, status, checked_at) VALUES (?, ?, ?, ?, ?, ?)",
          [family, p.store, p.id_a, p.id_b, p.status, p.checked_at],
        );
      }
    }
  } finally {
    bundle.close();
  }
  // A failed build leaves no partial file: the rename only happens after a
  // clean close of the tmp database.
  renameSync(tmp, outFile);
}

function createBundleSchema(bundle: Database): void {
  bundle.run(`CREATE TABLE um_meta (key TEXT PRIMARY KEY, value TEXT)`);
  bundle.run(`CREATE TABLE um_entries (
    slug TEXT NOT NULL, store TEXT NOT NULL, label TEXT NOT NULL, content TEXT NOT NULL,
    embedding BLOB, model TEXT, branch TEXT, confidence INTEGER,
    archived INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    recall_count INTEGER NOT NULL DEFAULT 0, last_recalled_at TEXT)`);
  bundle.run(`CREATE TABLE um_dedup_pairs (
    store TEXT NOT NULL, slug_a TEXT NOT NULL, slug_b TEXT NOT NULL,
    status TEXT NOT NULL, checked_at TEXT NOT NULL)`);
  bundle.run(`CREATE TABLE um_tombstones (
    store TEXT NOT NULL, slug TEXT NOT NULL, label TEXT NOT NULL,
    content_hash TEXT NOT NULL, embedding BLOB, forgotten_at TEXT NOT NULL)`);
  bundle.run(`CREATE TABLE um_matchers (
    um_family TEXT NOT NULL, id TEXT NOT NULL, store TEXT NOT NULL, description TEXT NOT NULL,
    embedding BLOB, model TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  bundle.run(`CREATE TABLE um_items (
    um_family TEXT NOT NULL, id TEXT NOT NULL, store TEXT NOT NULL, statement TEXT NOT NULL,
    rationale TEXT, embedding BLOB, model TEXT, confidence REAL NOT NULL DEFAULT 0.5,
    confirm_count REAL NOT NULL DEFAULT 0, disconfirm_count REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  bundle.run(`CREATE TABLE um_edges (
    um_family TEXT NOT NULL, matcher_id TEXT NOT NULL, item_id TEXT NOT NULL,
    weight REAL NOT NULL DEFAULT 1.0, created_at TEXT NOT NULL)`);
  bundle.run(`CREATE TABLE um_provenance (
    um_family TEXT NOT NULL, id TEXT NOT NULL, item_id TEXT NOT NULL,
    signal TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL)`);
  bundle.run(`CREATE TABLE um_engine_dedup (
    um_family TEXT NOT NULL, store TEXT NOT NULL, id_a TEXT NOT NULL, id_b TEXT NOT NULL,
    status TEXT NOT NULL, checked_at TEXT NOT NULL)`);
}

// ---------------------------------------------------------------------------
// Inspect
// ---------------------------------------------------------------------------

export function inspectUserModelBundle(bundlePath: string): BundleInfo {
  const bundle = new Database(bundlePath, { readonly: true });
  try {
    const metaRows = bundle.query("SELECT key, value FROM um_meta").all() as any[];
    const meta = new Map(metaRows.map((r) => [r.key as string, r.value as string | null]));
    const tableCount = (table: string): number => {
      const row = bundle.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as any;
      return row.n as number;
    };
    const familyCounts: Record<string, number> = {};
    for (const table of ["um_matchers", "um_items", "um_edges", "um_provenance", "um_engine_dedup"]) {
      const rows = bundle.query(`SELECT um_family, COUNT(*) AS n FROM ${table} GROUP BY um_family`).all() as any[];
      for (const r of rows) familyCounts[`${table}.${r.um_family}`] = r.n as number;
    }
    return {
      schemaVersion: meta.get("schema_version") ?? null,
      embeddingModel: meta.get("embedding_model") ?? null,
      embeddingDim: meta.get("embedding_dim") == null ? null : Number(meta.get("embedding_dim")),
      sourceMachine: meta.get("source_machine") ?? null,
      createdAt: meta.get("created_at") ?? null,
      counts: {
        entries: tableCount("um_entries"),
        tombstones: tableCount("um_tombstones"),
        dedupPairs: tableCount("um_dedup_pairs"),
        matchers: tableCount("um_matchers"),
        items: tableCount("um_items"),
        edges: tableCount("um_edges"),
        provenance: tableCount("um_provenance"),
        engineDedup: tableCount("um_engine_dedup"),
      },
      familyCounts,
    };
  } finally {
    bundle.close();
  }
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

/**
 * Merges the bundle into the live db. Two-phase: Phase A (no lock) reads
 * the bundle, reads the local rows, computes the merge winners, runs the
 * tombstone guards, and computes every re-embed; Phase B (BEGIN IMMEDIATE)
 * applies the plan in one transaction. `model` is the caller's loaded
 * local embedding model; its name is the per-row re-embed comparison key.
 * `locutusEnabledLocally` only feeds the summary note (import stores
 * locutus rows either way).
 */
export async function importUserModelBundle(
  dbPath: string,
  bundlePath: string,
  opts: {
    dryRun?: boolean;
    model: EmbeddingModel;
    locutusEnabledLocally: boolean;
  },
): Promise<ImportReport> {
  const bundle = new Database(bundlePath, { readonly: true });
  let plan: ImportPlan;
  try {
    plan = await planImport(bundle, dbPath, opts);
  } catch (err) {
    if (err instanceof BundleError) throw err;
    // A file that is not sqlite (or not a bundle) dies on the first um_
    // query - a clean message, not a stack trace (the status command's
    // treatment).
    throw new BundleError(`${bundlePath} is not a readable user-model bundle (${err instanceof Error ? err.message : err})`);
  } finally {
    bundle.close();
  }

  if (opts.dryRun) return buildReport(plan);

  // --- Phase B: apply under the write lock --------------------------------
  // The lock is also the freshness barrier: the tombstone set and every
  // merge target are re-read INSIDE the transaction, so a concurrent
  // forget or save that landed between Phase A and the lock cannot be
  // overridden by stale Phase A decisions.
  const live = new Database(dbPath);
  live.run("PRAGMA busy_timeout = 5000");
  try {
    live.run("PRAGMA foreign_keys = ON");
    live.run("BEGIN IMMEDIATE");
    try {
      applyPlan(live, plan);
      live.run("COMMIT");
    } catch (err) {
      try {
        live.run("ROLLBACK");
      } catch {
        /* the transaction already failed closed */
      }
      throw err;
    }
  } catch (err) {
    if (isBusyFamily(err)) {
      throw new BundleError(
        "another thatch process holds the write lock; import made no changes - retry when it finishes",
      );
    }
    throw err;
  } finally {
    live.close();
  }
  return buildReport(plan);
}

function buildReport(plan: ImportPlan): ImportReport {
  // The echo is built from the FINAL decisions - Phase B's freshness
  // re-checks can demote created/updated rows to held or unchanged, and
  // the report must show what actually happened.
  plan.echo = buildEcho(plan);
  return {
    echo: plan.echo,
    heldCount: plan.echo.filter((l) => l.outcome === "held").length,
    createdCount: plan.echo.filter((l) => l.outcome === "created").length,
    updatedCount: plan.echo.filter((l) => l.outcome === "updated").length,
    unchangedCount: plan.echo.filter((l) => l.outcome === "unchanged").length,
    skipped: plan.skipped,
    reembedded: plan.reembedded,
    prunedMatchers: plan.prunedMatchers,
    plantedTombstones: plan.tombstones.length,
    locutusDisabledLocally: plan.locutusDisabledLocally,
  };
}

/**
 * The decision record for one incoming row. `row` (on created/updated) is
 * the complete Phase-B write - every field already resolved, vectors
 * already re-embedded or carried verbatim. Updated decisions carry the
 * Phase A inputs (`incoming`, `winnerEmb`, `winnerModel`,
 * `localUpdatedAt`) so Phase B can recompute against the freshest local
 * row; created decisions carry the guard inputs for the same reason.
 * `note` rides the row for echo annotations (row deleted during import).
 */
interface MergeDecision {
  outcome: "created" | "updated" | "unchanged" | "held";
  row?: any;
  incoming?: any;
  winnerEmb?: Float32Array | null;
  winnerModel?: any;
  localUpdatedAt?: any;
  guardText?: string;
  guardEmb?: Float32Array | null;
  heldLabel?: string;
  heldAt?: string;
}

/**
 * Everything Phase B writes, decided in Phase A. Phase B applies exactly
 * what is in here, minus decisions its freshness re-checks demote - no
 * other deciding happens under the lock.
 */
interface ImportPlan {
  tombstones: any[];
  entryDecisions: Map<string, MergeDecision>;
  matcherDecisions: Record<Family, Map<string, MergeDecision>>;
  itemDecisions: Record<Family, Map<string, MergeDecision>>;
  edges: Record<Family, any[]>;
  provenance: Record<Family, any[]>;
  engineDedup: Record<Family, any[]>;
  dedupPairs: any[];
  prunedMatchers: number;
  skipped: number;
  reembedded: number;
  locutusDisabledLocally: boolean;
  echo: EchoLine[];
}

/**
 * Phase A of the import: decide everything, embed everything, touch
 * nothing. Exported for tests - the Phase B freshness re-checks
 * (demoteNewlyHeld / demoteMovedUpdates) need a seam between the plan and
 * its application that public inputs cannot inject deterministically.
 * @internal
 */
export async function planImport(
  bundle: Database,
  dbPath: string,
  opts: { dryRun?: boolean; model: EmbeddingModel; locutusEnabledLocally: boolean },
): Promise<ImportPlan> {
  let skipped = 0;
  let reembedded = 0;

  // --- schema + dim gate -----------------------------------------------------
  // The not-a-bundle wrap covers ONLY the meta query: a genuine bug later
  // in the planner must surface as itself, not as a corrupted-file lie.
  let metaRows: any[];
  try {
    metaRows = bundle.query("SELECT key, value FROM um_meta").all() as any[];
  } catch (err) {
    throw new BundleError(`not a readable user-model bundle (${err instanceof Error ? err.message : err})`);
  }
  const meta = new Map(metaRows.map((r) => [r.key as string, r.value as string | null]));
  const version = meta.get("schema_version");
  if (version !== String(BUNDLE_SCHEMA_VERSION)) {
    throw new BundleError(
      `bundle schema version ${version ?? "(missing)"} is not one this binary reads (it reads ${BUNDLE_SCHEMA_VERSION}); upgrade this thatch install to a binary that reads version ${version ?? "(missing)"}, or re-export a compatible bundle from the source machine`,
    );
  }
  const dim = meta.get("embedding_dim") == null ? null : Number(meta.get("embedding_dim"));

  const readBundle = (sql: string): any[] => bundle.query(sql).all() as any[];

  // The store filter is defensive: the builder writes global only, and a
  // hand-tampered bundle must not sneak a project-store row past the
  // boundary.
  const bundleEntries = readBundle(
    "SELECT slug, store, label, content, embedding, model, branch, confidence, archived, created_at, updated_at, recall_count, last_recalled_at FROM um_entries WHERE store = 'global'",
  );
  const bundleTombstones = readBundle("SELECT store, slug, label, content_hash, forgotten_at FROM um_tombstones WHERE store = 'global'");
  const bundleDedup = readBundle("SELECT store, slug_a, slug_b, status, checked_at FROM um_dedup_pairs WHERE store = 'global'");
  const bundleMatchers = emptyFamilyMap<any[]>(() => []);
  const bundleItems = emptyFamilyMap<any[]>(() => []);
  const bundleEdges = emptyFamilyMap<any[]>(() => []);
  const bundleProvenance = emptyFamilyMap<any[]>(() => []);
  const bundleEngineDedup = emptyFamilyMap<any[]>(() => []);
  for (const family of FAMILIES) {
    bundleMatchers[family] = readBundle(`SELECT id, store, description, embedding, model, created_at, updated_at FROM um_matchers WHERE um_family = '${family}' AND store = 'global'`);
    bundleItems[family] = readBundle(`SELECT id, store, statement, rationale, embedding, model, confidence, confirm_count, disconfirm_count, created_at, updated_at FROM um_items WHERE um_family = '${family}' AND store = 'global'`);
    bundleEdges[family] = readBundle(`SELECT matcher_id, item_id, weight, created_at FROM um_edges WHERE um_family = '${family}'`);
    bundleProvenance[family] = readBundle(`SELECT id, item_id, signal, detail, created_at FROM um_provenance WHERE um_family = '${family}'`);
    bundleEngineDedup[family] = readBundle(`SELECT store, id_a, id_b, status, checked_at FROM um_engine_dedup WHERE um_family = '${family}'`);
  }

  // The honest-bundle gate: every non-NULL vector must match the declared
  // dimension. A hand-tampered or truncated file refuses before its rows
  // land. NULL-vector rows pass (nothing to compare).
  if (dim != null) {
    const check = (rows: any[], nameOf: (r: any) => string) => {
      for (const r of rows) {
        if (r.embedding != null && Math.floor((r.embedding as Uint8Array).byteLength / 4) !== dim) {
          throw new BundleError(
            `bundle row ${nameOf(r)} has a ${Math.floor((r.embedding as Uint8Array).byteLength / 4)}-dim vector but the bundle declares ${dim}; the file may be corrupt or hand-tampered`,
          );
        }
      }
    };
    check(bundleEntries, (r) => r.slug);
    for (const family of FAMILIES) {
      check(bundleMatchers[family], (r) => r.id);
      check(bundleItems[family], (r) => r.id);
    }
  }

  // --- local reads (a plain read connection; deciding needs no lock) --------
  const local = new Database(dbPath, { readonly: true });
  local.run("PRAGMA busy_timeout = 5000");
  let localTombstones: any[];
  let localEntries: Map<string, any>;
  const localMatchers = emptyFamilyMap<Map<string, any>>(() => new Map());
  const localItems = emptyFamilyMap<Map<string, any>>(() => new Map());
  const localEdgeKeys = emptyFamilyMap<Set<string>>(() => new Set());
  const localProvenanceIds = emptyFamilyMap<Set<string>>(() => new Set());
  const localEngineDedupKeys = emptyFamilyMap<Set<string>>(() => new Set());
  let localDedupKeys: Set<string>;
  try {
    localTombstones = local
      .query("SELECT store, slug, label, content_hash, embedding, forgotten_at FROM memory_tombstones WHERE store = ?")
      .all(STORE) as any[];
    localEntries = new Map(
      (local
        .query("SELECT slug, store, label, content, embedding, model, branch, confidence, archived, created_at, updated_at, recall_count, last_recalled_at FROM entries WHERE store = ?")
        .all(STORE) as any[]).map((r) => [r.slug as string, r]),
    );
    for (const family of FAMILIES) {
      const tables = FAMILY_TABLES[family];
      localMatchers[family] = new Map(
        (local
          .query(`SELECT id, store, description, embedding, model, created_at, updated_at FROM ${tables.matchers} WHERE store = ?`)
          .all(STORE) as any[]).map((r) => [r.id as string, r]),
      );
      localItems[family] = new Map(
        (local
          .query(`SELECT id, store, statement, rationale, embedding, model, confidence, confirm_count, disconfirm_count, created_at, updated_at FROM ${tables.items} WHERE store = ?`)
          .all(STORE) as any[]).map((r) => [r.id as string, r]),
      );
      localEdgeKeys[family] = new Set(
        (local.query(`SELECT matcher_id, ${tables.itemFk} AS item_id FROM ${tables.edges}`).all() as any[])
          .map((r) => `${r.matcher_id}:${r.item_id}`),
      );
      localProvenanceIds[family] = new Set(
        (local.query(`SELECT id FROM ${tables.provenance}`).all() as any[]).map((r) => r.id as string),
      );
      if (tables.dedup) {
        for (const p of local.query(`SELECT id_a, id_b FROM ${tables.dedup} WHERE store = ?`).all(STORE) as any[]) {
          localEngineDedupKeys[family].add(canonicalPairKey(p.id_a as string, p.id_b as string));
        }
      }
    }
    localDedupKeys = new Set(
      (local.query("SELECT slug_a, slug_b FROM dedup_pairs WHERE store = ?").all(STORE) as any[])
        .map((p) => canonicalPairKey(p.slug_a as string, p.slug_b as string)),
    );
  } finally {
    local.close();
  }

  // --- the merged tombstone set, for guards ----------------------------------
  // The guard's Phase A pass runs against this in-memory union; Phase B
  // re-runs it against the live table (which by then also holds the
  // bundle's tombstones and anything a concurrent forget added).
  const localTombstoneKeys = new Set(localTombstones.map((t) => `${t.slug}:${t.content_hash}`));
  const tombstonePlan = bundleTombstones.filter((t) => !localTombstoneKeys.has(`${t.slug}:${t.content_hash}`));
  const mergedTombstones = [...localTombstones, ...tombstonePlan];

  /**
   * The #findTombstoneMatch semantics (db.ts:1395) against a tombstone
   * list: exact hash first - free, exact, dimension-independent - then the
   * dimension-guarded cosine sweep. A NULL guard embedding (a
   * never-embedded incoming row) gets the hash arm only. Engine items'
   * statements are hashed here too, though the hash arm can never fire for
   * them: memory tombstones carry entry-content hashes, never statement
   * hashes. That is fine - the sweep is the live arm for engine items, and
   * no separate hash input is invented.
   */
  const tombstoneGuard = (
    tombstones: any[],
    text: string,
    emb: Float32Array | null,
  ): { label: string; forgotten_at: string } | null => {
    const hash = contentHash(text);
    for (const t of tombstones) {
      if (t.content_hash === hash) return { label: t.label, forgotten_at: t.forgotten_at };
    }
    if (emb == null) return null;
    for (const t of tombstones) {
      if (t.embedding == null) continue;
      const tVec = blobToVector(t.embedding as Uint8Array);
      if (tVec.length !== emb.length) continue;
      if (cosineSimilarity(emb, tVec) >= MEMORY_TOMBSTONE_THRESHOLD) {
        return { label: t.label, forgotten_at: t.forgotten_at };
      }
    }
    return null;
  };

  // --- per-row vector resolution + re-embeds (Phase A compute) ---------------
  // embedding+model travel as a unit. An incoming row whose own model
  // differs from the local model is re-embedded from its verbatim text;
  // per-row, because a source db can hold mixed-model rows.
  const resolveVector = async (row: any, text: string): Promise<{ vec: Float32Array | null; model: any }> => {
    if (row.embedding == null) return { vec: null, model: row.model };
    if (row.model !== opts.model.name) {
      reembedded++;
      return { vec: await opts.model.passageEmbed(text), model: opts.model.name };
    }
    return { vec: blobToVector(row.embedding as Uint8Array), model: row.model };
  };

  // The winner-vector rule, shared by entries, matchers, and items (the
  // three merge shapes): local wins on tie or staleness; a newer incoming
  // side carries its own embedding+model; a newer NULL-vector side over a
  // live local vector re-embeds from the winning text.
  const resolveWinnerVector = async (
    incoming: any,
    text: string,
    localRow: any | null,
  ): Promise<{ emb: Float32Array | null; model: any }> => {
    if (localRow == null) {
      const r = await resolveVector(incoming, text);
      return { emb: r.vec, model: r.model };
    }
    if (!newerUpdatedAt(incoming, localRow)) {
      return { emb: localRow.embedding == null ? null : blobToVector(localRow.embedding as Uint8Array), model: localRow.model };
    }
    const resolved = await resolveVector(incoming, text);
    if (resolved.vec == null && localRow.embedding != null) {
      reembedded++;
      return { emb: await opts.model.passageEmbed(text), model: opts.model.name };
    }
    return { emb: resolved.vec, model: resolved.model };
  };

  // --- entries -----------------------------------------------------------------
  const entryDecisions = new Map<string, MergeDecision>();
  for (const b of bundleEntries) {
    const slug = b.slug as string;
    const localRow = localEntries.get(slug);
    if (!localRow) {
      const { vec, model } = await resolveVector(b, b.content as string);
      // Creation-shaped: the tombstone guard applies (guard governs
      // creations, not updates - the remember rule, db.ts:1033-1041).
      const guard = tombstoneGuard(mergedTombstones, b.content as string, vec);
      if (guard) {
        entryDecisions.set(slug, { outcome: "held", heldLabel: guard.label, heldAt: guard.forgotten_at });
      } else {
        entryDecisions.set(slug, {
          outcome: "created",
          row: { ...b, embedding: vec == null ? null : vectorToBlob(vec), model },
          guardText: b.content as string,
          guardEmb: vec,
        });
      }
      continue;
    }
    const incomingWins = newerUpdatedAt(b, localRow);
    const { emb: winnerEmb, model: winnerModel } = await resolveWinnerVector(b, b.content as string, localRow);
    entryDecisions.set(slug, {
      outcome: incomingWins ? "updated" : "unchanged",
      row: {
        ...localRow,
        label: incomingWins ? b.label : localRow.label,
        content: incomingWins ? b.content : localRow.content,
        branch: incomingWins ? b.branch : localRow.branch,
        archived: incomingWins ? b.archived : localRow.archived,
        confidence: incomingWins ? b.confidence : localRow.confidence,
        embedding: winnerEmb == null ? null : vectorToBlob(winnerEmb),
        model: winnerModel,
        created_at: olderCreatedAt(b, localRow),
        updated_at: incomingWins ? b.updated_at : localRow.updated_at,
        recall_count: Math.max(Number(localRow.recall_count) || 0, Number(b.recall_count) || 0),
        last_recalled_at: incomingWins ? newerTimestamp(b.last_recalled_at, localRow.last_recalled_at) : localRow.last_recalled_at,
      },
      incoming: b,
      winnerEmb,
      winnerModel,
      localUpdatedAt: localRow.updated_at,
    });
  }

  // --- engine families: matchers (no guard), then items (guarded) -----------
  // Decisions live in per-family maps - ids are unique per family table,
  // not globally.
  const matcherDecisions = emptyFamilyMap<Map<string, MergeDecision>>(() => new Map());
  const itemDecisions = emptyFamilyMap<Map<string, MergeDecision>>(() => new Map());
  for (const family of FAMILIES) {
    for (const m of bundleMatchers[family]) {
      const localRow = localMatchers[family].get(m.id as string);
      const { emb: winnerEmb, model: winnerModel } = await resolveWinnerVector(m, m.description as string, localRow);
      if (!localRow) {
        matcherDecisions[family].set(m.id as string, {
          outcome: "created",
          row: { ...m, embedding: winnerEmb == null ? null : vectorToBlob(winnerEmb), model: winnerModel },
        });
        continue;
      }
      const incomingWins = newerUpdatedAt(m, localRow);
      matcherDecisions[family].set(m.id as string, {
        outcome: incomingWins ? "updated" : "unchanged",
        row: {
          ...localRow,
          description: incomingWins ? m.description : localRow.description,
          embedding: winnerEmb == null ? null : vectorToBlob(winnerEmb),
          model: winnerModel,
          created_at: olderCreatedAt(m, localRow),
          updated_at: incomingWins ? m.updated_at : localRow.updated_at,
        },
        incoming: m,
        winnerEmb,
        winnerModel,
        localUpdatedAt: localRow.updated_at,
      });
    }
    for (const i of bundleItems[family]) {
      const localRow = localItems[family].get(i.id as string);
      if (!localRow) {
        const { vec, model } = await resolveVector(i, i.statement as string);
        const guard = tombstoneGuard(mergedTombstones, i.statement as string, vec);
        if (guard) {
          itemDecisions[family].set(i.id as string, { outcome: "held", heldLabel: guard.label, heldAt: guard.forgotten_at });
        } else {
          itemDecisions[family].set(i.id as string, {
            outcome: "created",
            row: { ...i, embedding: vec == null ? null : vectorToBlob(vec), model },
            guardText: i.statement as string,
            guardEmb: vec,
          });
        }
        continue;
      }
      const incomingWins = newerUpdatedAt(i, localRow);
      const { emb: winnerEmb, model: winnerModel } = await resolveWinnerVector(i, i.statement as string, localRow);
      itemDecisions[family].set(i.id as string, {
        outcome: incomingWins ? "updated" : "unchanged",
        row: {
          ...localRow,
          statement: incomingWins ? i.statement : localRow.statement,
          rationale: incomingWins ? i.rationale : localRow.rationale,
          confidence: incomingWins ? i.confidence : localRow.confidence,
          embedding: winnerEmb == null ? null : vectorToBlob(winnerEmb),
          model: winnerModel,
          created_at: olderCreatedAt(i, localRow),
          updated_at: incomingWins ? i.updated_at : localRow.updated_at,
          confirm_count: Math.max(Number(localRow.confirm_count) || 0, Number(i.confirm_count) || 0),
          disconfirm_count: Math.max(Number(localRow.disconfirm_count) || 0, Number(i.disconfirm_count) || 0),
        },
        incoming: i,
        winnerEmb,
        winnerModel,
        localUpdatedAt: localRow.updated_at,
      });
    }
  }

  // --- orphan-matcher prune ---------------------------------------------------
  // A matcher created only for items that all got held is junk: it would
  // fire against drafts and find nothing. Guards ran above, so a matcher
  // with no surviving (created-or-local) item is pruned - dropped from the
  // writes and counted in the summary. Matchers that exist locally stay
  // (their merge decision is independent of the held item).
  let prunedMatchers = 0;
  const existsItem = (family: Family, id: string): boolean =>
    localItems[family].has(id) || itemDecisions[family].get(id)?.outcome === "created";
  const existsMatcher = (family: Family, id: string): boolean =>
    localMatchers[family].has(id) || matcherDecisions[family].get(id)?.outcome === "created";
  for (const family of FAMILIES) {
    for (const [matcherId, d] of matcherDecisions[family]) {
      if (d.outcome !== "created") continue;
      const hasSurvivingItem = bundleEdges[family].some(
        (e) => e.matcher_id === matcherId && existsItem(family, e.item_id as string),
      );
      if (!hasSurvivingItem) {
        matcherDecisions[family].delete(matcherId);
        prunedMatchers++;
      }
    }
  }

  // --- append-only rows: insert-if-absent, both endpoints must exist ---------
  const edgePlan = emptyFamilyMap<any[]>(() => []);
  const provenancePlan = emptyFamilyMap<any[]>(() => []);
  const engineDedupPlan = emptyFamilyMap<any[]>(() => []);
  for (const family of FAMILIES) {
    for (const e of bundleEdges[family]) {
      const key = `${e.matcher_id}:${e.item_id}`;
      if (localEdgeKeys[family].has(key)) continue;
      if (!existsMatcher(family, e.matcher_id as string) || !existsItem(family, e.item_id as string)) {
        skipped++;
        continue;
      }
      edgePlan[family].push(e);
    }
    for (const p of bundleProvenance[family]) {
      if (localProvenanceIds[family].has(p.id as string)) continue;
      if (!existsItem(family, p.item_id as string)) {
        skipped++;
        continue;
      }
      provenancePlan[family].push(p);
    }
    for (const p of bundleEngineDedup[family]) {
      const key = canonicalPairKey(p.id_a as string, p.id_b as string);
      if (localEngineDedupKeys[family].has(key)) continue;
      if (!existsItem(family, p.id_a as string) || !existsItem(family, p.id_b as string)) {
        skipped++;
        continue;
      }
      engineDedupPlan[family].push(p);
    }
  }
  const dedupPlan: any[] = [];
  for (const p of bundleDedup) {
    const key = canonicalPairKey(p.slug_a as string, p.slug_b as string);
    if (localDedupKeys.has(key)) continue;
    const aOk = localEntries.has(p.slug_a as string) || entryDecisions.get(p.slug_a as string)?.outcome === "created";
    const bOk = localEntries.has(p.slug_b as string) || entryDecisions.get(p.slug_b as string)?.outcome === "created";
    if (!aOk || !bOk) {
      // DEFENSIVE: the builder's both-sides rule should make this
      // unreachable, but the check costs one lookup and protects against a
      // future builder relaxing that rule.
      skipped++;
      continue;
    }
    dedupPlan.push(p);
  }

  return {
    tombstones: tombstonePlan,
    entryDecisions,
    matcherDecisions,
    itemDecisions,
    edges: edgePlan,
    provenance: provenancePlan,
    engineDedup: engineDedupPlan,
    dedupPairs: dedupPlan,
    prunedMatchers,
    skipped,
    reembedded,
    locutusDisabledLocally: !opts.locutusEnabledLocally,
    echo: [],
  };
}

function buildEcho(plan: ImportPlan): EchoLine[] {
  const echo: EchoLine[] = [];
  for (const [slug, d] of plan.entryDecisions) echo.push(echoFor(d, "memory", slug));
  for (const family of FAMILIES) {
    for (const [id, d] of plan.matcherDecisions[family]) echo.push(echoFor(d, `${family} matcher`, id));
    for (const [id, d] of plan.itemDecisions[family]) echo.push(echoFor(d, family, id));
  }
  return echo;
}

function echoFor(d: MergeDecision, kind: string, name: string): EchoLine {
  if (d.outcome === "held") {
    return { outcome: "held", kind, name, detail: `${d.heldLabel} (forgotten ${d.heldAt})` };
  }
  return { outcome: d.outcome, kind, name, detail: d.row?.note };
}

/**
 * Phase B of the import: apply the plan under an open transaction. The
 * caller owns BEGIN/COMMIT/ROLLBACK. Exported for tests (same seam as
 * planImport) - @internal
 */
export function applyPlan(live: Database, plan: ImportPlan): void {
  // Guards first: the bundle's tombstones land, then the freshness
  // re-checks run against the live table - the tombstone set now includes
  // the bundle's rows AND anything a concurrent forget added since Phase
  // A. A created row that newly matches is demoted to held (never
  // resurrected); an update target whose updated_at moved is re-merged
  // against the fresh row (never clobbered back to stale).
  for (const t of plan.tombstones) {
    live.run(
      "INSERT OR IGNORE INTO memory_tombstones (store, slug, label, content_hash, embedding, forgotten_at) VALUES (?, ?, ?, ?, ?, ?)",
      [t.store, t.slug, t.label, t.content_hash, null, t.forgotten_at],
    );
  }
  const freshTombstones = live
    .query("SELECT store, slug, label, content_hash, embedding, forgotten_at FROM memory_tombstones WHERE store = ?")
    .all(STORE) as any[];

  demoteNewlyHeld(plan.entryDecisions, freshTombstones);
  demoteMovedUpdates(live, plan.entryDecisions, "entries", "slug", ["recall_count"]);
  for (const family of FAMILIES) {
    const tables = FAMILY_TABLES[family];
    demoteNewlyHeld(plan.itemDecisions[family], freshTombstones);
    demoteMovedUpdates(live, plan.matcherDecisions[family], tables.matchers, "id", []);
    demoteMovedUpdates(live, plan.itemDecisions[family], tables.items, "id", ["confirm_count", "disconfirm_count"]);
  }

  // Parents precede children so the FK pragma holds.
  for (const [slug, d] of plan.entryDecisions) {
    if (d.outcome === "held" || d.outcome === "unchanged") continue;
    const r = d.row!;
    if (d.outcome === "created") {
      live.run(
        `INSERT INTO entries (slug, store, label, content, embedding, model, branch, confidence,
                              archived, created_at, updated_at, recall_count, last_recalled_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [r.slug, r.store, r.label, r.content, r.embedding, r.model, r.branch, r.confidence,
         r.archived, r.created_at, r.updated_at, r.recall_count, r.last_recalled_at],
      );
    } else {
      live.run(
        `UPDATE entries SET label = ?, content = ?, embedding = ?, model = ?, branch = ?,
                            confidence = ?, archived = ?, created_at = ?, updated_at = ?,
                            recall_count = ?, last_recalled_at = ?
         WHERE slug = ? AND store = ?`,
        [r.label, r.content, r.embedding, r.model, r.branch, r.confidence, r.archived,
         r.created_at, r.updated_at, r.recall_count, r.last_recalled_at, slug, r.store],
      );
    }
  }
  for (const family of FAMILIES) {
    const tables = FAMILY_TABLES[family];
    for (const [id, d] of plan.matcherDecisions[family]) {
      if (d.outcome !== "created" && d.outcome !== "updated") continue;
      const r = d.row!;
      if (d.outcome === "created") {
        live.run(
          `INSERT INTO ${tables.matchers} (id, store, description, embedding, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [r.id, r.store, r.description, r.embedding, r.model, r.created_at, r.updated_at],
        );
      } else {
        live.run(
          `UPDATE ${tables.matchers} SET description = ?, embedding = ?, model = ?, created_at = ?, updated_at = ? WHERE id = ?`,
          [r.description, r.embedding, r.model, r.created_at, r.updated_at, id],
        );
      }
    }
    for (const [id, d] of plan.itemDecisions[family]) {
      if (d.outcome !== "created" && d.outcome !== "updated") continue;
      const r = d.row!;
      if (d.outcome === "created") {
        live.run(
          `INSERT INTO ${tables.items} (id, store, statement, rationale, embedding, model, confidence, confirm_count, disconfirm_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [r.id, r.store, r.statement, r.rationale, r.embedding, r.model, r.confidence, r.confirm_count, r.disconfirm_count, r.created_at, r.updated_at],
        );
      } else {
        live.run(
          `UPDATE ${tables.items} SET statement = ?, rationale = ?, embedding = ?, model = ?, confidence = ?, confirm_count = ?, disconfirm_count = ?, created_at = ?, updated_at = ? WHERE id = ?`,
          [r.statement, r.rationale, r.embedding, r.model, r.confidence, r.confirm_count, r.disconfirm_count, r.created_at, r.updated_at, id],
        );
      }
    }
    for (const e of plan.edges[family]) {
      live.run(
        `INSERT OR IGNORE INTO ${tables.edges} (matcher_id, ${tables.itemFk}, weight, created_at) VALUES (?, ?, ?, ?)`,
        [e.matcher_id, e.item_id, e.weight, e.created_at],
      );
    }
    for (const p of plan.provenance[family]) {
      live.run(
        `INSERT OR IGNORE INTO ${tables.provenance} (id, ${tables.itemFk}, signal, detail, created_at) VALUES (?, ?, ?, ?, ?)`,
        [p.id, p.item_id, p.signal, p.detail, p.created_at],
      );
    }
    if (tables.dedup) {
      for (const p of plan.engineDedup[family]) {
        live.run(
          `INSERT OR IGNORE INTO ${tables.dedup} (store, id_a, id_b, status, checked_at) VALUES (?, ?, ?, ?, ?)`,
          [p.store, p.id_a, p.id_b, p.status, p.checked_at],
        );
      }
    }
  }
  for (const p of plan.dedupPairs) {
    live.run(
      "INSERT OR IGNORE INTO dedup_pairs (store, slug_a, slug_b, status, checked_at) VALUES (?, ?, ?, ?, ?)",
      [p.store, p.slug_a, p.slug_b, p.status, p.checked_at],
    );
  }
}

/**
 * M1: re-runs the tombstone guard for every CREATED decision against the
 * live (post-insert) tombstone set. A concurrent forget between Phase A
 * and the lock must not resurrect its content: the row is demoted to held
 * and the echo notes the deletion.
 */
function demoteNewlyHeld(decisions: Map<string, MergeDecision>, freshTombstones: any[]): void {
  for (const [key, d] of decisions) {
    if (d.outcome !== "created" || d.guardText == null) continue;
    const guard = tombstoneGuardList(freshTombstones, d.guardText, d.guardEmb ?? null);
    if (guard) {
      decisions.set(key, { outcome: "held", heldLabel: guard.label, heldAt: guard.forgotten_at });
    }
  }
}

function tombstoneGuardList(tombstones: any[], text: string, emb: Float32Array | null): { label: string; forgotten_at: string } | null {
  const hash = contentHash(text);
  for (const t of tombstones) {
    if (t.content_hash === hash) return { label: t.label, forgotten_at: t.forgotten_at };
  }
  if (emb == null) return null;
  for (const t of tombstones) {
    if (t.embedding == null) continue;
    const tVec = blobToVector(t.embedding as Uint8Array);
    if (tVec.length !== emb.length) continue;
    if (cosineSimilarity(emb, tVec) >= MEMORY_TOMBSTONE_THRESHOLD) {
      return { label: t.label, forgotten_at: t.forgotten_at };
    }
  }
  return null;
}

/**
 * M2: re-reads every UPDATE target under the lock. A target touched since
 * Phase A must not be clobbered back to the stale merge:
 * - target deleted concurrently: skip the write (never resurrect);
 * - target now as new as or newer than the incoming side: demote to
 *   unchanged (the local row is current);
 * - otherwise: refresh the merged row's base to the fresh row and take
 *   max() on the counters, so the concurrent write's signal survives. The
 *   Phase A winner vector is reused, never recomputed under the lock; the
 *   NULL-winner edge is demoted to unchanged instead (refreshing it needs
 *   an embed, and a stale vector under new content is the rot this design
 *   exists to prevent).
 */
function demoteMovedUpdates(
  live: Database,
  decisions: Map<string, MergeDecision>,
  table: string,
  keyColumn: string,
  counterColumns: string[],
): void {
  for (const [key, d] of decisions) {
    if (d.outcome !== "updated" || d.incoming == null) continue;
    const fresh = live
      .query(`SELECT updated_at${counterColumns.map((c) => `, ${c}`).join("")}, embedding FROM ${table} WHERE ${keyColumn} = ?`)
      .get(key) as any;
    if (!fresh) {
      // The row was deleted while we decided - its forget's guard now
      // polices it; writing would resurrect. Leave it deleted.
      d.outcome = "unchanged";
      d.row!.note = "row was deleted during import; left deleted";
      continue;
    }
    if (fresh.updated_at === d.localUpdatedAt) continue; // untouched since Phase A
    if (String(fresh.updated_at) >= String(d.incoming.updated_at)) {
      // The concurrent write is as new as or newer than our bundle side.
      d.outcome = "unchanged";
      continue;
    }
    if (d.winnerEmb == null && fresh.embedding != null) {
      d.outcome = "unchanged";
      continue;
    }
    for (const c of counterColumns) {
      d.row![c] = Math.max(Number(fresh[c]) || 0, Number(d.incoming[c]) || 0);
    }
  }
}
