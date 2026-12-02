import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ThatchDB } from "../src/db";

let dbPath: string;
let dbDir: string;
let db: ThatchDB;
const store = "test-store";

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

beforeEach(() => {
  dbDir = mkdtempSync(join(tmpdir(), "thatch-locutus-test-"));
  dbPath = join(dbDir, "test.db");
  db = new ThatchDB(dbPath);
});

afterEach(() => {
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});

describe("locutus engine schema", () => {
  test("tables exist after init", () => {
    const rules = db.listLocutusRules(store);
    expect(rules).toEqual([]);
  });
});

describe("locutus matcher creation and lookup", () => {
  test("createLocutusMatcher returns an id and findLocutusMatchers finds it", () => {
    const embed = makeEmbed(42);
    const id = db.createLocutusMatcher(store, "drafting a Slack post for the user", embed, "test-model");
    expect(id).toBeTruthy();

    const found = db.findLocutusMatchers([store], embed, { limit: 5 });
    expect(found.length).toBe(1);
    expect(found[0].id).toBe(id);
    expect(found[0].description).toBe("drafting a Slack post for the user");
    expect(found[0].score).toBeCloseTo(1, 3);
  });

  test("findNearestLocutusMatcher returns the closest above threshold", () => {
    const embed1 = makeEmbed(1);
    const embed2 = makeEmbed(2);
    db.createLocutusMatcher(store, "drafting surface A", embed1, "test-model");
    db.createLocutusMatcher(store, "drafting surface B", embed2, "test-model");

    const nearest = db.findNearestLocutusMatcher(store, embed1, 0.5);
    expect(nearest).not.toBeNull();
    expect(nearest!.description).toBe("drafting surface A");
  });

  test("findNearestLocutusMatcher returns null below threshold", () => {
    const embed1 = makeEmbed(1);
    const embed2 = makeEmbed(999);
    db.createLocutusMatcher(store, "drafting surface A", embed1, "test-model");

    const nearest = db.findNearestLocutusMatcher(store, embed2, 0.99);
    expect(nearest).toBeNull();
  });
});

describe("locutus rule creation and confidence", () => {
  test("createLocutusRule seeds confidence at p0", () => {
    const embed = makeEmbed(10);
    const id = db.createLocutusRule(store, "short declarative sentences", "reason", embed, "m");
    const rule = db.getLocutusRule(id);
    expect(rule).not.toBeNull();
    expect(rule!.confidence).toBeCloseTo(0.5, 5);
    expect(rule!.confirm_count).toBe(0);
    expect(rule!.disconfirm_count).toBe(0);
  });

  test("adjustLocutusConfidence confirm increases confidence (draft sent as written)", () => {
    const embed = makeEmbed(10);
    const id = db.createLocutusRule(store, "dry humor, never cute", "reason", embed, "m");
    db.adjustLocutusConfidence(id, "confirm");
    const rule = db.getLocutusRule(id);
    expect(rule!.confirm_count).toBe(1);
    expect(rule!.confidence).toBeGreaterThan(0.5);
  });

  test("adjustLocutusConfidence disconfirm decreases confidence (user rewrote the draft)", () => {
    const embed = makeEmbed(10);
    const id = db.createLocutusRule(store, "dry humor, never cute", "reason", embed, "m");
    db.adjustLocutusConfidence(id, "disconfirm");
    const rule = db.getLocutusRule(id);
    expect(rule!.disconfirm_count).toBe(1);
    expect(rule!.confidence).toBeLessThan(0.5);
  });

  test("adjustLocutusConfidence soft adds fractional disconfirm", () => {
    const embed = makeEmbed(10);
    const id = db.createLocutusRule(store, "lead with the answer", "reason", embed, "m");
    db.adjustLocutusConfidence(id, "soft");
    const rule = db.getLocutusRule(id);
    expect(rule!.disconfirm_count).toBeCloseTo(0.25, 5);
    expect(rule!.confidence).toBeLessThan(0.5);
  });

  test("multiple confirms push confidence toward 1", () => {
    const embed = makeEmbed(10);
    const id = db.createLocutusRule(store, "plain ASCII throughout", "reason", embed, "m");
    for (let i = 0; i < 25; i++) db.adjustLocutusConfidence(id, "confirm");
    const rule = db.getLocutusRule(id);
    expect(rule!.confirm_count).toBe(25);
    expect(rule!.confidence).toBeGreaterThan(0.9);
  });
});

describe("locutus edges and scoring", () => {
  test("createLocutusEdge links matcher to rule and scoreLocutusRules returns scored", () => {
    const matcherEmbed = makeEmbed(1);
    const ruleEmbed = makeEmbed(2);
    const matcherId = db.createLocutusMatcher(store, "drafting a PR description", matcherEmbed, "m");
    const ruleId = db.createLocutusRule(store, "short declarative sentences", "user correction", ruleEmbed, "m");
    db.createLocutusEdge(matcherId, ruleId, 1.0);

    const matchers = [{ id: matcherId, description: "drafting a PR description", score: 0.9 }];
    const scored = db.scoreLocutusRules(matchers);
    expect(scored.length).toBe(1);
    expect(scored[0].locutus_rule_id).toBe(ruleId);
    expect(scored[0].statement).toBe("short declarative sentences");
    expect(scored[0].score).toBeCloseTo(0.9 * 1.0 * 0.5, 2);
  });

  test("scoreLocutusRules returns empty for no matchers", () => {
    expect(db.scoreLocutusRules([])).toEqual([]);
  });

  test("multiple matchers reaching the same rule are deduped by rule id", () => {
    const m1 = db.createLocutusMatcher(store, "drafting a PR description", makeEmbed(1), "m");
    const m2 = db.createLocutusMatcher(store, "drafting a review comment", makeEmbed(2), "m");
    const ruleId = db.createLocutusRule(store, "short declarative sentences", "reason", makeEmbed(3), "m");
    db.createLocutusEdge(m1, ruleId, 1.0);
    db.createLocutusEdge(m2, ruleId, 0.8);

    const matchers = [
      { id: m1, description: "drafting a PR description", score: 0.9 },
      { id: m2, description: "drafting a review comment", score: 0.8 },
    ];
    const scored = db.scoreLocutusRules(matchers);
    expect(scored.length).toBe(1);
    expect(scored[0].locutus_rule_id).toBe(ruleId);
    expect(scored[0].matcher_id).toBe(m1);
  });

  test("createLocutusEdge does not overwrite existing edge weight", () => {
    const m1 = db.createLocutusMatcher(store, "drafting", makeEmbed(1), "m");
    const ruleId = db.createLocutusRule(store, "short sentences", "reason", makeEmbed(2), "m");
    db.createLocutusEdge(m1, ruleId, 0.7);

    db.createLocutusEdge(m1, ruleId, 1.0);

    const matchers = [{ id: m1, description: "drafting", score: 0.9 }];
    const scored = db.scoreLocutusRules(matchers);
    expect(scored.length).toBe(1);
    expect(scored[0].score).toBeCloseTo(0.9 * 0.7 * 0.5, 2);
  });
});

describe("findNearestLocutusRule", () => {
  test("finds rule in store above threshold", () => {
    const matcherId = db.createLocutusMatcher(store, "ctx", makeEmbed(1), "m");
    const ruleId = db.createLocutusRule(store, "never use emoji", "reason", makeEmbed(42), "m");
    db.createLocutusEdge(matcherId, ruleId, 1.0);

    const found = db.findNearestLocutusRule(store, makeEmbed(42), 0.5);
    expect(found).not.toBeNull();
    expect(found!.id).toBe(ruleId);
  });

  test("returns null when no rule is above threshold", () => {
    db.createLocutusRule(store, "never use emoji", "reason", makeEmbed(42), "m");
    const found = db.findNearestLocutusRule(store, makeEmbed(999), 0.99);
    expect(found).toBeNull();
  });
});

describe("locutus provenance", () => {
  test("addLocutusProvenance records entries and getLocutusProvenance reads them back", () => {
    const ruleId = db.createLocutusRule(store, "short declarative sentences", "reason", makeEmbed(1), "m");
    db.addLocutusProvenance(ruleId, "confirm", "draft sent unchanged");
    db.addLocutusProvenance(ruleId, "disconfirm", "user rewrote the opening line");

    const provenance = db.getLocutusProvenance(ruleId);
    expect(provenance.length).toBe(2);
    expect(provenance[0].signal).toBe("disconfirm");
    expect(provenance[0].detail).toBe("user rewrote the opening line");
    expect(provenance[1].signal).toBe("confirm");
    expect(provenance[1].detail).toBe("draft sent unchanged");
  });

  test("deleteLocutusRule cascades to edges and provenance", () => {
    const matcherId = db.createLocutusMatcher(store, "ctx", makeEmbed(1), "m");
    const ruleId = db.createLocutusRule(store, "short declarative sentences", "reason", makeEmbed(2), "m");
    db.createLocutusEdge(matcherId, ruleId, 1.0);
    db.addLocutusProvenance(ruleId, "confirm", "sent unchanged");

    const deleted = db.deleteLocutusRule(ruleId);
    expect(deleted).toBe(true);

    expect(db.getLocutusRule(ruleId)).toBeNull();
    expect(db.getLocutusProvenance(ruleId)).toEqual([]);
    const matchers = [{ id: matcherId, description: "ctx", score: 0.9 }];
    expect(db.scoreLocutusRules(matchers)).toEqual([]);
  });

  test("deleteLocutusRule returns false for non-existent id", () => {
    expect(db.deleteLocutusRule("nonexistent-id")).toBe(false);
  });
});

describe("listLocutusRules", () => {
  test("lists rules with their matchers sorted by confidence", () => {
    const m1 = db.createLocutusMatcher(store, "drafting a PR description", makeEmbed(1), "m");
    const r1 = db.createLocutusRule(store, "short declarative sentences", "reason", makeEmbed(2), "m");
    db.createLocutusEdge(m1, r1, 1.0);
    db.adjustLocutusConfidence(r1, "confirm");
    db.adjustLocutusConfidence(r1, "confirm");

    const r2 = db.createLocutusRule(store, "lead with the answer", "reason2", makeEmbed(3), "m");
    db.createLocutusEdge(m1, r2, 1.0);

    const list = db.listLocutusRules(store);
    expect(list.length).toBe(2);
    expect(list[0].confidence).toBeGreaterThan(list[1].confidence);
    expect(list[0].statement).toBe("short declarative sentences");
    expect(list[0].matchers.length).toBe(1);
    expect(list[0].matchers[0].description).toBe("drafting a PR description");
  });

  test("empty store returns empty list", () => {
    expect(db.listLocutusRules(store)).toEqual([]);
  });
});

describe("scoreLocutusNudge", () => {
  test("returns ScoredNudge with threshold filtering", () => {
    const matcherEmbed = makeEmbed(1);
    const ruleEmbed = makeEmbed(2);
    const matcherId = db.createLocutusMatcher(store, "drafting a PR description", matcherEmbed, "m");
    const ruleId = db.createLocutusRule(store, "short declarative sentences", "reason", ruleEmbed, "m");
    db.createLocutusEdge(matcherId, ruleId, 1.0);

    const highThreshold = db.scoreLocutusNudge([store], matcherEmbed, 1.01);
    expect(highThreshold.items).toEqual([]);

    const { items } = db.scoreLocutusNudge([store], matcherEmbed, 0.0, 5);
    expect(items.length).toBe(1);
    expect(items[0].statement).toBe("short declarative sentences");
    expect(items[0].confidence).toBeCloseTo(0.5, 2);
    expect(items[0].evidence_count).toBe(0);
  });

  test("deduplicates by rule id when multiple matchers link to same rule", () => {
    const m1 = db.createLocutusMatcher(store, "drafting a PR description", makeEmbed(1), "m");
    const m2 = db.createLocutusMatcher(store, "drafting a review comment", makeEmbed(2), "m");
    const ruleId = db.createLocutusRule(store, "short declarative sentences", "reason", makeEmbed(3), "m");
    db.createLocutusEdge(m1, ruleId, 1.0);
    db.createLocutusEdge(m2, ruleId, 1.0);

    const { items } = db.scoreLocutusNudge([store], makeEmbed(1), 0.0, 5);
    expect(items.length).toBe(1);
  });
});

describe("locutus facade reopen", () => {
  // The facade-rebuild reopen test in db.test.ts only exercises the
  // ChatStore path after close; a wrong #open rebuild of #locutusStore
  // would pass every existing test. This closes the gap for locutus.
  test("close-then-use reopens and rebuilds the locutus facade", () => {
    const id = db.createLocutusRule(store, "short declarative sentences", "seed", makeEmbed(1), "m");
    db.close();

    const list = db.listLocutusRules(store);
    expect(list.length).toBe(1);
    expect(list[0].id).toBe(id);
  });
});
