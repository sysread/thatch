import type { Database } from "./sqlite-compat";
import { ScoringEngine, type ScoredNudge } from "./scoring-engine";

export interface LocutusRow {
  id: string;
  store: string;
  statement: string;
  rationale: string | null;
  confidence: number;
  confirm_count: number;
  disconfirm_count: number;
  created_at: string;
  updated_at: string;
}

export interface LocutusNudgeItem {
  confidence: number;
  evidence_count: number;
  matcher_description: string;
  statement: string;
}

export interface ScoredLocutus {
  matcher_id: string;
  matcher_description: string;
  locutus_rule_id: string;
  statement: string;
  confidence: number;
  evidence_count: number;
  score: number;
  rationale: string | null;
}

const config = {
  matchersTable: "locutus_matchers",
  itemsTable: "locutus_rules",
  edgesTable: "locutus_edges",
  provenanceTable: "locutus_provenance",
  itemForeignKey: "locutus_rule_id",
};

/**
 * Locutus engine: the user's drafting-voice rules. Same four-table
 * shape as the prediction and behavior engines but separate tables
 * because the semantics differ. Predictions model what the USER wants
 * decided; behaviors model what the LLM should do; locutus models HOW
 * the user writes, so prose drafted on their behalf can match their
 * voice. Every row is pinned to the "global" store - the drafting
 * voice belongs to the person, not the repo - so every call site
 * passes "global" and the write-dedup scan equals the fire scan.
 * Delegates to ScoringEngine for all SQL and scoring logic.
 */
export class LocutusEngine {
  #engine: ScoringEngine;

  constructor(db: Database) {
    this.#engine = new ScoringEngine(db, config);
  }

  findLocutusMatchers(stores: string[], queryEmbedding: Float32Array, opts?: { limit?: number; threshold?: number }) {
    return this.#engine.findMatchers(stores, queryEmbedding, opts);
  }

  scoreLocutusRules(matchers: { id: string; description: string; score: number }[]): ScoredLocutus[] {
    return this.#engine.scoreItems(matchers).map((s) => ({
      matcher_id: s.matcher_id,
      matcher_description: s.matcher_description,
      locutus_rule_id: s.item_id,
      statement: s.statement,
      confidence: s.confidence,
      evidence_count: s.evidence_count,
      score: s.score,
      rationale: s.rationale,
    }));
  }

  scoreLocutusNudge(stores: string[], embedding: Float32Array, threshold: number, limit = 5): ScoredNudge {
    return this.#engine.scoreNudge(stores, embedding, threshold, limit);
  }

  findNearestLocutusMatcher(store: string, embedding: Float32Array, threshold: number): { id: string; description: string } | null {
    return this.#engine.findNearestMatcher(store, embedding, threshold);
  }

  createLocutusMatcher(store: string, description: string, embedding: Float32Array, model: string): string {
    return this.#engine.createMatcher(store, description, embedding, model);
  }

  findNearestLocutusRule(store: string | string[], embedding: Float32Array, threshold: number): LocutusRow | null {
    return this.#engine.findNearestItem(store, embedding, threshold) as LocutusRow | null;
  }

  createLocutusRule(store: string, statement: string, rationale: string, embedding: Float32Array, model: string): string {
    return this.#engine.createItem(store, statement, rationale, embedding, model);
  }

  createLocutusEdge(matcherId: string, ruleId: string, weight: number): void {
    return this.#engine.createEdge(matcherId, ruleId, weight);
  }

  adjustLocutusConfidence(ruleId: string, signal: "confirm" | "disconfirm" | "soft"): void {
    return this.#engine.adjustConfidence(ruleId, signal);
  }

  getLocutusRule(ruleId: string): LocutusRow | null {
    return this.#engine.getItem(ruleId) as LocutusRow | null;
  }

  addLocutusProvenance(ruleId: string, signal: string, detail: string): void {
    return this.#engine.addProvenance(ruleId, signal, detail);
  }

  getLocutusProvenance(ruleId: string): { signal: string; detail: string | null; created_at: string }[] {
    return this.#engine.getProvenance(ruleId);
  }

  deleteLocutusRule(ruleId: string): boolean {
    return this.#engine.deleteItem(ruleId);
  }

  listLocutusRules(store: string) {
    return this.#engine.listItems(store);
  }
}
