// The memory, prediction, and behavior tool execute functions, plus the
// formatAge prose helper they render.
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { TOOL_DEFS, formatAge, MEMORY_SAVED_MARKER, MEMORY_FORGOTTEN_MARKER } from "../src/tool-defs";
import { MEMORY_DISPLAY_STAMP } from "../src/extraction";
import { MEMORY_HELD_MARKER } from "../src/db";
import { compileTools } from "../src/mcp";
import { saveConfig } from "../src/config";
import { setupToolDefsHarness, ctx, db, model, dbPath, defaultStore } from "./mocks/tool-defs-harness";

setupToolDefsHarness();

describe("tool-defs execute functions", () => {
  test("memory_remember saves and returns confirmation", async () => {
    const def = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    const result = await def.execute({ label: "Test", content: "Content" }, ctx);
    expect(result).toContain("[saved]");
    expect(result).toContain("Test");
  });

  test("memory_remember derives label from leading heading when label omitted", async () => {
    const def = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    const result = await def.execute(
      { content: "# Derived heading\n\nBody text here." }, ctx,
    );
    expect(result).toContain("[saved]");
    expect(result).toContain("Derived heading");
    const show = TOOL_DEFS.find((t) => t.name === "memory_show")!;
    const entry = await show.execute({ label: "Derived heading" }, ctx);
    // The heading becomes the label header and is not duplicated in content.
    expect(entry).toContain("Body text here.");
    expect(entry).not.toContain("# Derived heading\n\n# Derived heading");
  });

  test("memory_remember derives label from first line without a heading", async () => {
    const def = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    const result = await def.execute(
      { content: "First line stands in as the label\n\nMore body." }, ctx,
    );
    expect(result).toContain("[saved]");
    expect(result).toContain("First line stands in as the label");
  });

  test("memory_remember heading-only content keeps the entry non-empty", async () => {
    const def = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    const result = await def.execute({ content: "# Solo heading" }, ctx);
    expect(result).toContain("[saved]");
    const show = TOOL_DEFS.find((t) => t.name === "memory_show")!;
    const entry = await show.execute({ label: "Solo heading" }, ctx);
    // The heading text doubles as the body so the entry is never empty:
    // stored content is the label header followed by the body text.
    expect(entry).toContain("# Solo heading\n\nSolo heading");
  });

  test("memory_remember truncates a derived label to 80 characters", async () => {
    const def = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    const longLine = "x".repeat(120);
    const result = await def.execute({ content: longLine }, ctx);
    expect(result).toContain("[saved]");
    expect(result).toContain("x".repeat(80));
    expect(result).not.toContain("x".repeat(81));
  });

  test("memory_remember overwrite on a derived label upserts instead of duplicating", async () => {
    const def = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    const content = "# Derived overwrite\n\nbody";
    await def.execute({ content }, ctx);
    const again = await def.execute({ content, overwrite: true }, ctx);
    expect(again).toContain("[saved]");
    const list = await TOOL_DEFS.find((t) => t.name === "memory_list")!.execute({}, ctx);
    expect(list.split("\n").filter((l) => l.includes("Derived overwrite")).length).toBe(1);
  });

  test("memory_remember without content returns guidance instead of throwing", async () => {
    const def = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    const result = await def.execute({ label: "Orphan" }, ctx);
    expect(result).toContain("content parameter");
  });

  test("memory_remember with an empty args object returns guidance and saves nothing", async () => {
    // Simulates the production failure class: a misnamed content key (e.g.
    // "text") is stripped by schema validation, so execute sees {}. The
    // schema-optional content lets this reach the teaching message instead
    // of dying at the host with "Missing key".
    const def = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    const result = await def.execute({}, ctx);
    expect(result).toContain("content parameter");
    expect(db.listEntries(defaultStore).length).toBe(0);
  });

  test("memory_remember success output is built from the shared save marker", async () => {
    // The runtime hook gates extraction draining on MEMORY_SAVED_MARKER.
    // Asserting via the constant (not a literal) catches someone editing
    // the output string away from the constant, which would silently
    // stall the buffer drain.
    const def = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    const result = await def.execute({ label: "Marker check", content: "body" }, ctx);
    expect(result.startsWith(MEMORY_SAVED_MARKER)).toBe(true);
  });

  test("memory_show without a label returns guidance instead of crashing", async () => {
    // Without the guard, an empty args object reaches db.slugify as an
    // undefined label and crashes on label.trim() - a TypeError, not a
    // teachable error.
    const def = TOOL_DEFS.find((t) => t.name === "memory_show")!;
    const result = await def.execute({}, ctx);
    expect(result).toContain("No label provided");
    expect(result).toContain("memory_list");
  });

  test("memory_forget without a label returns guidance instead of crashing", async () => {
    const def = TOOL_DEFS.find((t) => t.name === "memory_forget")!;
    const result = await def.execute({}, ctx);
    expect(result).toContain("No label provided");
    expect(result).toContain("memory_list");
  });

  test("empty or whitespace labels on show and forget return guidance", async () => {
    const show = TOOL_DEFS.find((t) => t.name === "memory_show")!;
    const forget = TOOL_DEFS.find((t) => t.name === "memory_forget")!;
    expect(await show.execute({ label: "   " }, ctx)).toContain("No label provided");
    expect(await forget.execute({ label: "" }, ctx)).toContain("No label provided");
  });

  test("memory_forget success output is built from the shared forgotten marker", async () => {
    await TOOL_DEFS.find((t) => t.name === "memory_remember")!
      .execute({ label: "Doomed", content: "body" }, ctx);
    const forget = TOOL_DEFS.find((t) => t.name === "memory_forget")!;
    const result = await forget.execute({ label: "Doomed" }, ctx);
    expect(result.startsWith(MEMORY_FORGOTTEN_MARKER)).toBe(true);
  });

  test("misnamed keys survive the passthrough validator and route to the teaching guards", async () => {
    // The production shape: the hosts' validators deep-passthrough, so
    // unknown keys reach execute, which answers a near-miss key with the
    // correction and a far-off key with the plain teaching text. The real
    // compiled MCP validator pins the wiring (no hand-rebuilt schema).
    const remember = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    const show = TOOL_DEFS.find((t) => t.name === "memory_show")!;
    const forget = TOOL_DEFS.find((t) => t.name === "memory_forget")!;
    const compiled = compileTools();
    const parsed = (name: string, args: Record<string, unknown>) => compiled.get(name)!.validator(args);
    // Far-off keys keep the generic teaching (no near miss to name).
    expect(await remember.execute(parsed("memory_remember", { text: "hello" }), ctx)).toContain("content parameter");
    expect(await show.execute(parsed("memory_show", { id: "some-label" }), ctx)).toContain("No label provided");
    expect(db.listEntries(defaultStore).length).toBe(0);
    // Near-miss keys get the correction named.
    const missShow = await show.execute(parsed("memory_show", { labels: "Some Label" }), ctx);
    expect(missShow).toContain("You passed 'labels'; did you mean 'label'?");
    const missForget = await forget.execute(parsed("memory_forget", { lable: "Some Label" }), ctx);
    expect(missForget).toContain("You passed 'lable'; did you mean 'label'?");
    const missRemember = await remember.execute(parsed("memory_remember", { cotnent: "hello" }), ctx);
    expect(missRemember).toContain("You passed 'cotnent'; did you mean 'content'?");
    // Teach-only: the misnamed key's value is never applied.
    expect(db.listEntries(defaultStore).length).toBe(0);
  });

  test("a misnamed label key on a successful save names the derived label and the recovery", async () => {
    // The dangerous case: { labels: "My Label", content: "body" } SAVES -
    // under a derived label - so the caller's intended label vanishes
    // without the note. The note teaches the exact recovery (forget the
    // derived label, retry with the right key).
    const remember = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    const compiled = compileTools();
    const parsed = compiled.get("memory_remember")!.validator({ labels: "My Label", content: "body" });
    const result = await remember.execute(parsed, ctx);
    expect(result).toContain("[saved]");
    expect(result).toContain("[note] you passed 'labels'; did you mean 'label'?");
    expect(result).toContain('The memory saved under the derived label "');
    expect(result).toContain('retry with label: "My Label"');
  });

  test("a stray non-label near-miss key is noted as not applied, and the save lands", async () => {
    const remember = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    const compiled = compileTools();
    const parsed = compiled.get("memory_remember")!.validator({ label: "Named", content: "body", sore: "x" });
    const result = await remember.execute(parsed, ctx);
    expect(result).toContain("[saved]");
    expect(result).toContain("[note] you passed 'sore'; did you mean 'store'? That value was not applied.");
  });

  test("memory_recall returns matches", async () => {
    const remember = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    const recall = TOOL_DEFS.find((t) => t.name === "memory_recall")!;
    await remember.execute({ label: "Alpha", content: "Alpha content" }, ctx);
    const result = await recall.execute({ query: "Alpha" }, ctx);
    expect(result).not.toBe("No matching memories found.");
  });

  test("memory_recall output carries the point-in-time caveat and age prose", async () => {
    // Wording-specific assertions are intentional: the caveat is a fixed
    // contract string (its lines are concatenated, so rewrapping the source
    // must not rewrap the rendered output these assertions pin).
    const remember = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    const recall = TOOL_DEFS.find((t) => t.name === "memory_recall")!;
    await remember.execute({ label: "Caveat Me", content: "Caveat content" }, ctx);
    const result = await recall.execute({ query: "Caveat" }, ctx);
    expect(result).toContain("point-in-time record");
    expect(result).toContain("not a source of truth");
    expect(result).toContain("memory_remember");
    expect(result).toContain("This memory was last updated");
  });

  test("memory_recall discloses a truncated scan and stays silent on a complete set", async () => {
    // The default limit is 10: past it, the tool says "top N of M scored
    // memories" (honest, since the path has no relevance floor); when the
    // caller's limit outruns the corpus, no line - a complete result set
    // must not advise narrowing.
    const remember = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    const recall = TOOL_DEFS.find((t) => t.name === "memory_recall")!;
    for (let i = 0; i < 12; i++) {
      await remember.execute({ label: `Bulk memory ${i}`, content: `Bulk content ${i}` }, ctx);
    }
    const truncated = await recall.execute({ query: "Bulk memory" }, ctx);
    expect(truncated).toContain("Showing the top 10 of 12 scored memories");
    expect(truncated).toContain("refine the query for sharper ranking");
    expect(truncated).toContain("pass a higher limit to see more");

    // A complete set (limit outruns the corpus) renders no line.
    const complete = await recall.execute({ query: "Bulk memory", limit: 20 }, ctx);
    expect(complete).not.toContain("scored memories");

    // At the schema cap the higher-limit lever is gone from the advice.
    for (let i = 12; i < 22; i++) {
      await remember.execute({ label: `Bulk memory ${i}`, content: `Bulk content ${i}` }, ctx);
    }
    const atCap = await recall.execute({ query: "Bulk memory", limit: 20 }, ctx);
    expect(atCap).toContain("Showing the top 20 of 22 scored memories");
    expect(atCap).toContain("refine the query for sharper ranking");
    expect(atCap).not.toContain("higher limit");
  });

  test("age prose keys on updated_at, not last_recalled_at", async () => {
    // Regression guard for the branch's core read-side claim: a memory
    // recalled moments ago but last written 47 days ago must render the
    // write-side age. Swapping the argument for last_recalled_at would
    // render "just now" and fail here.
    const remember = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    const show = TOOL_DEFS.find((t) => t.name === "memory_show")!;
    await remember.execute({ label: "Backdated", content: "Old claim" }, ctx);
    const raw = new Database(dbPath);
    raw.run("UPDATE entries SET updated_at = ? WHERE store = ? AND label = ?", [
      new Date(Date.now() - 47 * 86_400_000).toISOString(),
      defaultStore,
      "Backdated",
    ]);
    raw.close();
    const result = await show.execute({ label: "Backdated" }, ctx);
    expect(result).toContain("47 days ago");
    expect(result).not.toContain("just now");
  });

  test("memory_show output carries the caveat; memory_list does not", async () => {
    const remember = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    const show = TOOL_DEFS.find((t) => t.name === "memory_show")!;
    const list = TOOL_DEFS.find((t) => t.name === "memory_list")!;
    await remember.execute({ label: "Caveat Show", content: "Caveat content" }, ctx);
    const shown = await show.execute({ label: "Caveat Show" }, ctx);
    expect(shown).toContain("point-in-time record");
    expect(shown).toContain("This memory was last updated");
    const listed = await list.execute({}, ctx);
    expect(listed).not.toContain("point-in-time record");
  });

  test("memory_show and memory_recall outputs carry the display stamp as the first line", async () => {
    // The stamp is the buffer guard's recognition contract for these
    // displays: content-bearing memory tool outputs begin with the
    // [memory-display] marker line so any embedding of them (session
    // dumps, JSON serialization) stays recognizable. The fixture is
    // composed from the constant, per the self-collision discipline.
    const remember = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    const show = TOOL_DEFS.find((t) => t.name === "memory_show")!;
    const recall = TOOL_DEFS.find((t) => t.name === "memory_recall")!;
    await remember.execute({ label: "Stamped", content: "Stamped content" }, ctx);
    const shown = await show.execute({ label: "Stamped" }, ctx);
    expect(shown.split("\n")[0]).toBe(MEMORY_DISPLAY_STAMP);
    const recalled = await recall.execute({ query: "Stamped" }, ctx);
    expect(recalled.split("\n")[0]).toBe(MEMORY_DISPLAY_STAMP);
    // The empty-recall path bypasses withMemoryCaveat and stays unstamped.
    const empty = await recall.execute({ query: "no match at all", store: "empty-store" }, ctx);
    expect(empty).toBe("No matching memories found.");
  });

  test("a tombstone hold surfaces through memory_remember's failure string", async () => {
    // forget means "deleted, and guarded": re-saving the same content
    // through the single write path is held, the message names the guard
    // and the un-guard command, and the write did not happen. The [held]
    // text must contain no [saved] marker anywhere - the MCP queue's
    // drain gate is inclusion-based, so a stray token would drain a
    // queue on a write that never happened.
    const remember = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    const forget = TOOL_DEFS.find((t) => t.name === "memory_forget")!;
    const show = TOOL_DEFS.find((t) => t.name === "memory_show")!;
    await remember.execute({ label: "Held One", content: "held body" }, ctx);
    const forgotten = await forget.execute({ label: "Held One" }, ctx);
    expect(forgotten).toContain(MEMORY_FORGOTTEN_MARKER);

    const result = await remember.execute({ label: "Held One", content: "held body" }, ctx);
    expect(result.startsWith(MEMORY_HELD_MARKER)).toBe(true);
    expect(result).not.toContain(MEMORY_SAVED_MARKER);
    expect(result).toContain("deliberately deleted on");
    expect(result).toContain(`thatch tombstones --clear \"Held One\" ${defaultStore}`);
    // Nothing was saved: the label reads as absent again.
    expect(await show.execute({ label: "Held One" }, ctx)).toContain("No memory labeled");
  });

  test("the un-guard flow through the db layer: clear, then the remember saves", async () => {
    const remember = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    await remember.execute({ label: "Readmit", content: "readmit body" }, ctx);
    await TOOL_DEFS.find((t) => t.name === "memory_forget")!.execute({ label: "Readmit" }, ctx);
    const held = await remember.execute({ label: "Readmit", content: "readmit body" }, ctx);
    expect(held.startsWith(MEMORY_HELD_MARKER)).toBe(true);
    expect(db.clearMemoryTombstones(defaultStore, "Readmit")).toBe(1);
    const saved = await remember.execute({ label: "Readmit", content: "readmit body" }, ctx);
    expect(saved.startsWith(MEMORY_SAVED_MARKER)).toBe(true);
  });

  test("memory_recall without results carries no caveat", async () => {
    const recall = TOOL_DEFS.find((t) => t.name === "memory_recall")!;
    const result = await recall.execute(
      { query: "nothing matches here", store: "empty-store" }, ctx,
    );
    expect(result).toBe("No matching memories found.");
  });

  test("store_list includes global", async () => {
    const def = TOOL_DEFS.find((t) => t.name === "store_list")!;
    const result = await def.execute({}, ctx);
    expect(result).toContain("global");
  });

  test("find_duplicates returns no candidates for clean store", async () => {
    const def = TOOL_DEFS.find((t) => t.name === "find_duplicates")!;
    const result = await def.execute({ threshold: 0.9 }, ctx);
    expect(result).toContain("No duplicate candidates");
  });

  test("memory_remember returns error updating archived entry without archived param", async () => {
    const remember = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    await remember.execute({ label: "ArchTest", content: "Orig", archived: true }, ctx);
    const result = await remember.execute({
      label: "ArchTest", content: "Updated", overwrite: true,
    }, ctx);
    expect(result).toContain("archived");
  });

  test("memory_remember retains archived status when updating", async () => {
    const remember = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    await remember.execute({ label: "ArchTest", content: "Orig", archived: true }, ctx);
    await remember.execute({
      label: "ArchTest", content: "Updated", overwrite: true, archived: true,
    }, ctx);
    const show = TOOL_DEFS.find((t) => t.name === "memory_show")!;
    const entry = await show.execute({ label: "ArchTest" }, ctx);
    expect(entry).toContain("archived:true");
  });

  test("memory_recall excludes archived by default", async () => {
    const remember = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    const recall = TOOL_DEFS.find((t) => t.name === "memory_recall")!;
    await remember.execute({ label: "Active", content: "Active content" }, ctx);
    await remember.execute({ label: "Archived", content: "Archived content", archived: true }, ctx);
    const result = await recall.execute({ query: "content" }, ctx);
    expect(result).toContain("Active");
    expect(result).not.toContain("Archived");
  });

  test("memory_recall includeArchived surfaces archived", async () => {
    const remember = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    const recall = TOOL_DEFS.find((t) => t.name === "memory_recall")!;
    await remember.execute({ label: "Active", content: "Active content" }, ctx);
    await remember.execute({ label: "Archived", content: "Archived content", archived: true }, ctx);
    const result = await recall.execute({ query: "content", includeArchived: true }, ctx);
    expect(result).toContain("Archived");
  });

  test("memory_list shows archived status", async () => {
    const remember = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    const list = TOOL_DEFS.find((t) => t.name === "memory_list")!;
    await remember.execute({ label: "Normal", content: "Content" }, ctx);
    await remember.execute({ label: "Old", content: "Old", archived: true }, ctx);
    const result = await list.execute({}, ctx);
    expect(result).not.toContain("Normal (archived)");
    expect(result).toContain("Old (archived)");
  });

  test("memory_list renders the branch marker for an empty-string scope", async () => {
    // A legacy row can carry branch = '' (written before normalization).
    // The render must show the scoping that exists, not silently hide it:
    // invisibility is what let such rows sit untended in real stores.
    const remember = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    const list = TOOL_DEFS.find((t) => t.name === "memory_list")!;
    await remember.execute({ label: "Scoped", content: "Content", branch: "feature/x" }, ctx);
    const raw = new Database(dbPath);
    raw.run("UPDATE entries SET branch = '' WHERE label = 'Scoped'");
    raw.close();
    const result = await list.execute({}, ctx);
    expect(result).toContain("Scoped (branch:)");
  });
});

describe("formatAge", () => {
  const now = new Date("2026-09-29T12:00:00Z");
  const ago = (days: number): string =>
    new Date(now.getTime() - days * 86_400_000).toISOString();

  test("renders boundary buckets in human-readable prose", () => {
    expect(formatAge(new Date(now.getTime() - 30_000).toISOString(), now)).toBe("just now");
    expect(formatAge(new Date(now.getTime() - 5 * 60_000).toISOString(), now)).toBe("5 minutes ago");
    expect(formatAge(new Date(now.getTime() - 3 * 3_600_000).toISOString(), now)).toBe("3 hours ago");
    expect(formatAge(new Date(now.getTime() - 47 * 86_400_000).toISOString(), now)).toBe("47 days ago");
    expect(formatAge(new Date(now.getTime() - 90 * 86_400_000).toISOString(), now)).toBe("3 months ago");
    expect(formatAge(ago(800), now)).toBe("2 years ago");
  });

  test("the month bucket covers the whole year gap - never '0 years ago'", () => {
    // months = floor(days/30) reaches 12 at day 360 while
    // years = floor(days/365) stays 0 until day 365; the month gate must
    // be keyed on days so the window renders as months, not zero years.
    expect(formatAge(ago(360), now)).toBe("12 months ago");
    expect(formatAge(ago(364), now)).toBe("12 months ago");
    expect(formatAge(ago(365), now)).toBe("1 year ago");
  });

  test("handles malformed input like the house sibling humanAge", () => {
    expect(formatAge("not-a-date", now)).toBe("unknown age");
  });

  test("uses singular for one unit", () => {
    expect(formatAge(new Date(now.getTime() - 60_000).toISOString(), now)).toBe("1 minute ago");
    expect(formatAge(ago(1), now)).toBe("1 day ago");
  });
});

// ---------------------------------------------------------------------------
// Prediction tool execute functions
// ---------------------------------------------------------------------------

describe("prediction tool execute functions", () => {
  const findTool = (name: string) => TOOL_DEFS.find((t) => t.name === name)!;

  test("prediction_update create seeds at p0 with 0 evidence", async () => {
    const result = await findTool("prediction_update").execute({
      matcher: "reviewing a PR with tech debt",
      prediction: "flag tech debt before reviewing the diff",
      signal: "create",
      rationale: "user asked to surface debt early",
    }, ctx);
    expect(result).toContain("[created]");
    expect(result).toContain("reviewing a PR with tech debt");

    // prediction_list should show it at p0 with 0 evidence
    const list = await findTool("prediction_list").execute({}, ctx);
    expect(list).toContain("[0.50 conf, 0 tests]");
  });

  test("prediction_update confirm applies signal immediately on new prediction", async () => {
    const result = await findTool("prediction_update").execute({
      matcher: "writing error handling",
      prediction: "handle errors before happy paths",
      signal: "confirm",
      rationale: "user confirmed this preference",
    }, ctx);
    expect(result).toContain("[created + confirm]");
    // confidence = (1 + 5*0.5) / (1 + 0 + 5) = 0.583
    const list = await findTool("prediction_list").execute({}, ctx);
    expect(list).toContain("[0.58 conf, 1 tests]");
  });

  test("prediction_update disconfirm on existing prediction lowers confidence", async () => {
    // Create + confirm first
    const created = await findTool("prediction_update").execute({
      matcher: "writing tests",
      prediction: "always write tests first",
      signal: "confirm",
      rationale: "user likes TDD",
    }, ctx);
    expect(created).toContain("(1/0)"); // 1 confirm, 0 disconfirm

    // Now disconfirm with same matcher text (dedup finds it)
    const result = await findTool("prediction_update").execute({
      matcher: "writing tests",
      prediction: "always write tests first",
      signal: "disconfirm",
      rationale: "user said not always",
    }, ctx);
    expect(result).toContain("[disconfirm]");
    expect(result).toContain("(1/1)"); // 1 confirm, 1 disconfirm
  });

  test("prediction_update create on existing prediction links without disconfirming", async () => {
    // Create a prediction with confirm
    const confirmed = await findTool("prediction_update").execute({
      matcher: "choosing variable names",
      prediction: "prefer descriptive names over short ones",
      signal: "confirm",
      rationale: "user prefers clarity",
    }, ctx);
    expect(confirmed).toContain("(1/0)"); // 1 confirm, 0 disconfirm

    // Call with signal=create and a DIFFERENT matcher that links to the same prediction
    const result = await findTool("prediction_update").execute({
      matcher: "choosing variable names in a function",
      prediction: "prefer descriptive names over short ones",
      signal: "create",
      rationale: "observed again in a new context",
    }, ctx);
    // Should link the new matcher, not disconfirm
    expect(result).toContain("[linked]");
    // Confidence should NOT have changed: still 1 confirm, 0 disconfirm
    expect(result).toContain("(1/0)");

    // prediction_list should show two matchers linked to the same prediction
    const list = await findTool("prediction_list").execute({}, ctx);
    expect(list).toContain("choosing variable names");
    expect(list).toContain("choosing variable names in a function");
    // Provenance should have confirm + create, NOT disconfirm
    expect(list).toContain("confirm:");
    expect(list).toContain("create:");
    expect(list).not.toContain("disconfirm:");
  });

  test("prediction_update cross-store duplicate reinforces in its home store", async () => {
    // The preference already lives in global (the right home for a
    // user-wide preference). A later call that defaults to the project
    // store must reinforce the global row, not create a second copy that
    // the auto-fire (which scans both stores) would surface twice.
    await findTool("prediction_update").execute({
      matcher: "choosing how to report tool activity",
      prediction: "prefer toast notifications over in-chat messages",
      signal: "create",
      rationale: "user praised the toast pattern",
      store: "global",
    }, ctx);

    const result = await findTool("prediction_update").execute({
      matcher: "choosing how to report tool activity",
      prediction: "prefer toast notifications over in-chat messages",
      signal: "create",
      rationale: "observed again, defaulting to the project store",
    }, ctx);

    expect(result).toContain("global");
    expect(result).not.toContain("[created]");

    // Exactly one copy across the stores the auto-fire scans.
    const list = await findTool("prediction_list").execute({}, ctx);
    const occurrences = list.split("prefer toast notifications over in-chat messages").length - 1;
    expect(occurrences).toBe(1);
  });

  test("prediction_update with unknown default store falls back to global", async () => {
    const unknownCtx = { ...ctx, defaultStore: "unknown" };
    const result = await findTool("prediction_update").execute({
      matcher: "choosing a commit style",
      prediction: "prefer terse commit titles",
      signal: "create",
      rationale: "user stated the preference",
    }, unknownCtx);

    // The row must not land in a store no auto-fire scan can see.
    expect(result).toContain("[created] global ::");
    const list = await findTool("prediction_list").execute({}, unknownCtx);
    expect(list).toContain("prefer terse commit titles");
  });

  test("prediction_query returns matching predictions with 0-evidence verb", async () => {
    await findTool("prediction_update").execute({
      matcher: "deciding on test coverage",
      prediction: "aim for 90 percent coverage",
      signal: "create",
      rationale: "user stated preference",
    }, ctx);

    // Query with the same matcher text (MockEmbeddingModel: identical text → cosine 1.0)
    const result = await findTool("prediction_query").execute({
      context: "deciding on test coverage",
    }, ctx);
    expect(result).toContain("you may prefer"); // 0-evidence verb
    expect(result).toContain("aim for 90 percent coverage");
  });

  test("prediction_query without context returns teaching, not an error", async () => {
    // The observed hallucinated shapes: {query: ...} (cross-wired from
    // memory_recall, which shares Promise.all blocks with this tool) and
    // {situation: ...} (cross-wired from prediction_update/codify). The
    // hosts' validators run passthrough, so those keys arrive intact and
    // none of them is "context"; the execute-level guard must teach the
    // key name instead of a bare missing-key rejection.
    for (const bad of [{}, { query: "deciding on test coverage" }, { situation: "deciding" }]) {
      const result = await findTool("prediction_query").execute(bad as Record<string, unknown>, ctx);
      expect(result).toContain("No context provided");
      expect(result).toContain("context, not query");
    }
    // Whitespace-only context is the same teaching path, and a retried
    // correct call still works on the same context object.
    const ws = await findTool("prediction_query").execute({ context: "   " }, ctx);
    expect(ws).toContain("No context provided");
  });

  test("prediction_query returns no predictions for unrelated context", async () => {
    await findTool("prediction_update").execute({
      matcher: "database indexing strategy",
      prediction: "use composite indexes",
      signal: "create",
      rationale: "user said",
    }, ctx);

    const result = await findTool("prediction_query").execute({
      context: "designing a UI layout",
    }, ctx);
    expect(result).toContain("No matching predictions");
  });

  test("prediction_delete removes a prediction", async () => {
    await findTool("prediction_update").execute({
      matcher: "choosing a framework",
      prediction: "prefer minimal dependencies",
      signal: "create",
      rationale: "user said",
    }, ctx);

    const result = await findTool("prediction_delete").execute({
      statement: "prefer minimal dependencies",
    }, ctx);
    expect(result).toContain("[deleted]");

    // prediction_list should be empty now
    const list = await findTool("prediction_list").execute({}, ctx);
    expect(list).toContain("No predictions");
  });

  test("prediction_delete returns not-found for unknown statement", async () => {
    const result = await findTool("prediction_delete").execute({
      statement: "this prediction does not exist at all",
    }, ctx);
    expect(result).toContain("No prediction matching");
  });

  test("prediction_mark_checked records a verdict and the pair stops surfacing", async () => {
    const text = "prefer minimal dependencies";
    const embed = await model.passageEmbed(text);
    const idA = db.createPrediction(defaultStore, text, "first wording", embed, model.name);
    const idB = db.createPrediction(defaultStore, "keep the dependency list small", "reworded later", embed, model.name);

    // Identical embeddings -> cosine 1.0 -> one candidate pair.
    expect(db.findPredictionDuplicates(defaultStore).length).toBe(1);

    // Reversed argument order: the pair row is canonical (sorted ids), so
    // this must still suppress the pair.
    const result = await findTool("prediction_mark_checked").execute({
      id_a: idB,
      id_b: idA,
      status: "distinct",
    }, ctx);
    expect(result).toContain("[marked distinct]");
    expect(db.findPredictionDuplicates(defaultStore)).toEqual([]);
  });

  test("prediction_delete by id removes exactly that row", async () => {
    await findTool("prediction_update").execute({
      matcher: "choosing a framework",
      prediction: "prefer minimal dependencies",
      signal: "create",
      rationale: "user said",
    }, ctx);
    await findTool("prediction_update").execute({
      matcher: "choosing test scope",
      prediction: "prefer integration tests over unit tests",
      signal: "create",
      rationale: "user said",
    }, ctx);
    const target = db.listPredictions(defaultStore).find((p) => p.statement === "prefer minimal dependencies")!;

    // No store argument: the id is a globally unique row address.
    const result = await findTool("prediction_delete").execute({ id: target.id }, ctx);
    expect(result).toContain("[deleted]");
    expect(result).toContain("prefer minimal dependencies");

    const remaining = db.listPredictions(defaultStore);
    expect(remaining.length).toBe(1);
    expect(remaining[0].statement).toBe("prefer integration tests over unit tests");
  });

  test("prediction_delete by unknown id returns not-found and deletes nothing", async () => {
    await findTool("prediction_update").execute({
      matcher: "choosing a framework",
      prediction: "prefer minimal dependencies",
      signal: "create",
      rationale: "user said",
    }, ctx);

    const result = await findTool("prediction_delete").execute({
      id: "00000000-0000-4000-8000-000000000000",
    }, ctx);
    expect(result).toContain("No prediction with id");
    expect(result).toContain("prediction_list");
    expect(db.listPredictions(defaultStore).length).toBe(1);
  });

  test("prediction_delete id takes precedence over statement", async () => {
    await findTool("prediction_update").execute({
      matcher: "choosing a framework",
      prediction: "prefer minimal dependencies",
      signal: "create",
      rationale: "user said",
    }, ctx);
    await findTool("prediction_update").execute({
      matcher: "choosing test scope",
      prediction: "prefer integration tests over unit tests",
      signal: "create",
      rationale: "user said",
    }, ctx);
    const byStatement = db.listPredictions(defaultStore).find((p) => p.statement === "prefer integration tests over unit tests")!;
    const byId = db.listPredictions(defaultStore).find((p) => p.statement === "prefer minimal dependencies")!;

    // A caller passing both must not get the statement's fuzzy match.
    const result = await findTool("prediction_delete").execute({
      id: byId.id,
      statement: "prefer integration tests over unit tests",
    }, ctx);
    expect(result).toContain("prefer minimal dependencies");

    const remaining = db.listPredictions(defaultStore);
    expect(remaining.length).toBe(1);
    expect(remaining[0].id).toBe(byStatement.id);
  });

  test("prediction_delete refuses short statements instead of fuzzy-matching", async () => {
    // The live-store incident: one-word "confirm"/"disconfirm" rows whose
    // embeddings could clear 0.85 against unrelated rows. Under three
    // words the semantic path refuses and points at the id path.
    await findTool("prediction_update").execute({
      matcher: "reviewing a PR with tech debt",
      prediction: "flag tech debt before reviewing the diff",
      signal: "create",
      rationale: "user said",
    }, ctx);

    for (const short of ["confirm", "prefer tabs"]) {
      const result = await findTool("prediction_delete").execute({ statement: short }, ctx);
      expect(result).toContain("under three words");
      expect(result).toContain("id");
      expect(db.listPredictions(defaultStore).length).toBe(1);
    }
  });

  test("prediction_delete with neither id nor statement returns teaching", async () => {
    const result = await findTool("prediction_delete").execute({}, ctx);
    expect(result).toContain("No target provided");
    expect(result).toContain("id");
  });

  test("behavior_codify refuses a feedback value as the rule", async () => {
    // The prediction engine's signal-value slip, mirrored: "ham"/"spam"
    // in the behavior field is never a rule. Nothing may be written.
    for (const bad of ["ham", "Spam"]) {
      const result = await findTool("behavior_codify").execute({
        situation: "a surfaced behavior fires during my turn",
        behavior: bad,
        rationale: "testing the guard",
      }, ctx);
      expect(result).toContain("not the feedback value");
      expect(result).toContain(`"${bad}"`);
      expect(db.listBehaviors(defaultStore)).toEqual([]);
      expect(db.listBehaviors("global")).toEqual([]);
    }
  });

  test("behavior_codify refuses a feedback value as the situation", async () => {
    const result = await findTool("behavior_codify").execute({
      situation: "spam",
      behavior: "close the file before replying",
      rationale: "testing the guard",
    }, ctx);
    expect(result).toContain("not the feedback value");
    expect(result).toContain("situation");
    expect(db.listBehaviors(defaultStore)).toEqual([]);
  });

  test("prediction_update refuses a signal value as the statement", async () => {
    // The exact slip that minted the live malformed rows: the signal
    // value lands in the prediction field. Nothing may be written.
    for (const bad of ["confirm", "Confirm"]) {
      const result = await findTool("prediction_update").execute({
        matcher: "the user corrected a prediction",
        prediction: bad,
        signal: "confirm",
        rationale: "user agreed",
      }, ctx);
      expect(result).toContain("not the signal value");
      expect(result).toContain(`"${bad}"`);
      expect(db.listPredictions(defaultStore)).toEqual([]);
      expect(db.listPredictions("global")).toEqual([]);
    }
  });

  test("prediction_update refuses a signal value as the matcher", async () => {
    const result = await findTool("prediction_update").execute({
      matcher: "disconfirm",
      prediction: "prefer minimal dependencies",
      signal: "create",
      rationale: "user said",
    }, ctx);
    expect(result).toContain("not the signal value");
    expect(result).toContain("matcher");
    expect(db.listPredictions(defaultStore)).toEqual([]);
    expect(db.listPredictions("global")).toEqual([]);
  });

  test("prediction_mark_checked refuses unknown ids and writes no verdict", async () => {
    const text = "prefer minimal dependencies";
    const embed = await model.passageEmbed(text);
    const idA = db.createPrediction(defaultStore, text, "first wording", embed, model.name);
    db.createPrediction(defaultStore, "keep the dependency list small", "reworded later", embed, model.name);
    expect(db.findPredictionDuplicates(defaultStore).length).toBe(1);

    // Fabricated id_b: refused, and the pair must still surface (no
    // verdict row was written).
    const result = await findTool("prediction_mark_checked").execute({
      id_a: idA,
      id_b: "33333333-3333-4333-8333-333333333333",
      status: "distinct",
    }, ctx);
    expect(result).toContain("No prediction with id");
    expect(result).toContain("Verdict not recorded");
    expect(db.findPredictionDuplicates(defaultStore).length).toBe(1);
  });

  test("prediction_mark_checked suggests a near-miss id via did-you-mean", async () => {
    const text = "prefer minimal dependencies";
    const embed = await model.passageEmbed(text);
    const idA = db.createPrediction(defaultStore, text, "first wording", embed, model.name);
    const idB = db.createPrediction(defaultStore, "keep the dependency list small", "reworded later", embed, model.name);
    expect(db.findPredictionDuplicates(defaultStore).length).toBe(1);

    // Two substituted characters in id_b: Damerau-Levenshtein cost 4,
    // under the 15 cutoff for a 36-char query, so the real id is
    // suggested.
    const typo = idB.slice(0, 10) + (idB[10] === "a" ? "b" : "a") + (idB[11] === "c" ? "d" : "c") + idB.slice(12);
    expect(typo).not.toBe(idB);
    const result = await findTool("prediction_mark_checked").execute({
      id_a: idA,
      id_b: typo,
      status: "distinct",
    }, ctx);
    expect(result).toContain("Did you mean");
    expect(result).toContain(idB);
    expect(db.findPredictionDuplicates(defaultStore).length).toBe(1);
  });

  test("prediction_mark_checked refuses ids from the wrong store", async () => {
    // The dominant live-garbage shape: real ids, wrong store column.
    const embed = await model.passageEmbed("prefer minimal dependencies");
    const a = db.createPrediction("global", "prefer minimal dependencies", "first wording", embed, model.name);
    const b = db.createPrediction("global", "keep the dependency list small", "reworded later", embed, model.name);

    // store omitted: resolves to the project store, but both ids live in
    // global. The refusal must name where they actually live.
    const result = await findTool("prediction_mark_checked").execute({
      id_a: a,
      id_b: b,
      status: "distinct",
    }, ctx);
    expect(result).toContain('"global"');
    expect(result).toContain("must live in the target store");
    expect(db.findPredictionDuplicates(defaultStore)).toEqual([]);

    // With the right store the same call succeeds.
    const ok = await findTool("prediction_mark_checked").execute({
      id_a: a,
      id_b: b,
      status: "distinct",
      store: "global",
    }, ctx);
    expect(ok).toContain("[marked distinct]");
    expect(db.findPredictionDuplicates("global")).toEqual([]);
  });

  test("prediction_list shows the row id", async () => {
    await findTool("prediction_update").execute({
      matcher: "choosing a framework",
      prediction: "prefer minimal dependencies",
      signal: "create",
      rationale: "user said",
    }, ctx);
    const id = db.listPredictions(defaultStore)[0].id;

    const list = await findTool("prediction_list").execute({}, ctx);
    expect(list).toContain(`(id: ${id})`);
  });

  test("prediction_find_duplicates renders the pending pairs with ids and statements", async () => {
    // The enumeration prediction_mark_checked's id args come from: a
    // count-only surface taught agents to fabricate ids.
    const text = "prefer minimal dependencies";
    const embed = await model.passageEmbed(text);
    const idA = db.createPrediction(defaultStore, text, "first wording", embed, model.name);
    const idB = db.createPrediction(defaultStore, "keep the dependency list small", "reworded later", embed, model.name);
    db.createPrediction(defaultStore, "prefer tabs for indentation", "unrelated", await model.passageEmbed("prefer tabs for indentation"), model.name);

    const result = await findTool("prediction_find_duplicates").execute({}, ctx);
    expect(result).toContain("Cluster of 2");
    expect(result).toContain(`"${text}" (id: ${idA})`);
    expect(result).toContain(`"keep the dependency list small" (id: ${idB})`);
    expect(result).toContain("[score:1]");
    expect(result).not.toContain("prefer tabs for indentation");
  });

  test("prediction_find_duplicates reports a clean store with an empty message", async () => {
    db.createPrediction(defaultStore, "prefer minimal dependencies", "only wording", await model.passageEmbed("prefer minimal dependencies"), model.name);

    const result = await findTool("prediction_find_duplicates").execute({}, ctx);
    expect(result).toContain("No prediction duplicate pairs found");
    expect(result).toContain(defaultStore);
  });

  test("prediction_find_duplicates scopes to the store argument", async () => {
    const embed = await model.passageEmbed("prefer minimal dependencies");
    const idA = db.createPrediction("global", "prefer minimal dependencies", "first wording", embed, model.name);
    const idB = db.createPrediction("global", "keep the dependency list small", "reworded later", embed, model.name);

    // The pair lives in global only: the default project-store scan sees
    // nothing, the explicit store argument finds it.
    const projectScan = await findTool("prediction_find_duplicates").execute({}, ctx);
    expect(projectScan).toContain("No prediction duplicate pairs found");
    expect(projectScan).toContain(defaultStore);

    const globalScan = await findTool("prediction_find_duplicates").execute({ store: "global" }, ctx);
    expect(globalScan).toContain(`(id: ${idA})`);
    expect(globalScan).toContain(`(id: ${idB})`);
  });

  test("prediction_find_duplicates output feeds prediction_mark_checked: the loop closes", async () => {
    // The bug this tool exists for: the nudge reported a count, no tool
    // named the pairs, and the pairs went unreviewed forever. Listing a
    // pair, verdicting it, and re-listing must empty the surface.
    const embed = await model.passageEmbed("prefer minimal dependencies");
    const idA = db.createPrediction(defaultStore, "prefer minimal dependencies", "first wording", embed, model.name);
    const idB = db.createPrediction(defaultStore, "keep the dependency list small", "reworded later", embed, model.name);

    const verdict = await findTool("prediction_mark_checked").execute({
      id_a: idA,
      id_b: idB,
      status: "distinct",
    }, ctx);
    expect(verdict).toContain("[marked distinct]");

    const after = await findTool("prediction_find_duplicates").execute({}, ctx);
    expect(after).toContain("No prediction duplicate pairs found");
    expect(db.findPredictionDuplicates(defaultStore)).toEqual([]);
  });

  test("prediction_list includes provenance entries", async () => {
    await findTool("prediction_update").execute({
      matcher: "reviewing code",
      prediction: "check for null references",
      signal: "confirm",
      rationale: "user emphasized null safety",
    }, ctx);

    const list = await findTool("prediction_list").execute({}, ctx);
    expect(list).toContain("provenance:");
    expect(list).toContain("confirm:");
    expect(list).toContain("null safety");
  });
});

// ---------------------------------------------------------------------------
// Behavior tool execute functions
// ---------------------------------------------------------------------------

describe("behavior tool execute functions", () => {
  const findTool = (name: string) => TOOL_DEFS.find((t) => t.name === name)!;

  test("behavior_codify seeds at p0 with 0 evidence", async () => {
    const result = await findTool("behavior_codify").execute({
      situation: "about to commit changes to the thatch repo",
      behavior: "run mise run check before committing",
      rationale: "never commit code that fails the quality gate",
    }, ctx);
    expect(result).toContain("[codified]");
    expect(result).toContain("run mise run check before committing");

    const list = await findTool("behavior_list").execute({}, ctx);
    expect(list).toContain("[0.50 conf, 0 tests]");
  });

  test("behavior_codify links to existing behavior without duplicate", async () => {
    // Codify first
    const first = await findTool("behavior_codify").execute({
      situation: "investigating a new codebase",
      behavior: "use sub-agents to explore in parallel",
      rationale: "saves context window space",
    }, ctx);
    expect(first).toContain("[codified]");

    // Codify with a different situation that links to the same behavior
    const result = await findTool("behavior_codify").execute({
      situation: "starting a new ticket in an unfamiliar area",
      behavior: "use sub-agents to explore in parallel",
      rationale: "same discipline, new context",
    }, ctx);
    expect(result).toContain("[linked]");
    expect(result).toContain("(0/0)"); // confidence unchanged

    // behavior_list should show two matchers linked to the same behavior
    // (full matcher detail lives behind verbose in the compact default).
    const list = await findTool("behavior_list").execute({}, ctx);
    expect(list).toContain("investigating a new codebase");
    const verbose = await findTool("behavior_list").execute({ verbose: true }, ctx);
    expect(verbose).toContain("investigating a new codebase");
    expect(verbose).toContain("starting a new ticket in an unfamiliar area");
  });

  test("behavior_codify cross-store duplicate reinforces in its home store", async () => {
    await findTool("behavior_codify").execute({
      situation: "about to run a destructive shell command",
      behavior: "re-read the command for flags before pressing enter",
      rationale: "typo'd flags are how directories vanish",
      store: "global",
    }, ctx);

    const result = await findTool("behavior_codify").execute({
      situation: "about to run a destructive shell command",
      behavior: "re-read the command for flags before pressing enter",
      rationale: "same rule, defaulting to the project store",
    }, ctx);

    expect(result).toContain("global");
    expect(result).not.toContain("[codified] ");

    const list = await findTool("behavior_list").execute({}, ctx);
    const occurrences = list.split("re-read the command for flags before pressing enter").length - 1;
    expect(occurrences).toBe(1);
  });

  test("behavior_codify with unknown default store falls back to global", async () => {
    const unknownCtx = { ...ctx, defaultStore: "unknown" };
    const result = await findTool("behavior_codify").execute({
      situation: "about to run a destructive shell command",
      behavior: "re-read the command for flags before pressing enter",
      rationale: "user-agnostic discipline",
    }, unknownCtx);

    expect(result).toContain("[codified] global ::");
    const list = await findTool("behavior_list").execute({}, unknownCtx);
    expect(list).toContain("re-read the command for flags before pressing enter");
  });

  test("behavior_feedback ham confirms a behavior", async () => {
    await findTool("behavior_codify").execute({
      situation: "writing code comments",
      behavior: "write comments for a future coder who knows the stack",
      rationale: "narrate intent, not implementation",
    }, ctx);

    const result = await findTool("behavior_feedback").execute({
      behavior: "write comments for a future coder who knows the stack",
      relevant: true,
      context: "reviewing comment quality",
    }, ctx);
    expect(result).toContain("[confirm]");
    expect(result).toContain("(1/0)"); // 1 confirm, 0 disconfirm
  });

  test("behavior_feedback spam disconfirms a behavior", async () => {
    await findTool("behavior_codify").execute({
      situation: "choosing variable names",
      behavior: "prefer descriptive names over short ones",
      rationale: "clarity wins",
    }, ctx);

    const result = await findTool("behavior_feedback").execute({
      behavior: "prefer descriptive names over short ones",
      relevant: false,
      context: "rule fired but was not relevant here",
    }, ctx);
    expect(result).toContain("[disconfirm]");
    expect(result).toContain("(0/1)"); // 0 confirm, 1 disconfirm
  });

  test("behavior_delete removes a behavior", async () => {
    await findTool("behavior_codify").execute({
      situation: "choosing a testing strategy",
      behavior: "prefer integration tests over unit tests",
      rationale: "user said",
    }, ctx);

    const result = await findTool("behavior_delete").execute({
      statement: "prefer integration tests over unit tests",
    }, ctx);
    expect(result).toContain("[deleted]");

    const list = await findTool("behavior_list").execute({}, ctx);
    expect(list).toContain("No behaviors");
  });

  test("behavior_delete accepts the behavior's id", async () => {
    await findTool("behavior_codify").execute({
      situation: "choosing a testing strategy",
      behavior: "prefer integration tests over unit tests",
      rationale: "user said",
    }, ctx);
    const list = await findTool("behavior_list").execute({}, ctx);
    const id = list.match(/\(id: ([^)]+)\)/)![1];

    const result = await findTool("behavior_delete").execute({
      statement: id,
    }, ctx);
    expect(result).toContain("[deleted]");
    expect(result).toContain(defaultStore);

    const after = await findTool("behavior_list").execute({}, ctx);
    expect(after).toContain("No behaviors");
  });

  test("behavior_delete by id works when the embedding model is unavailable", async () => {
    await findTool("behavior_codify").execute({
      situation: "choosing a testing strategy",
      behavior: "prefer integration tests over unit tests",
      rationale: "user said",
    }, ctx);
    const list = await findTool("behavior_list").execute({}, ctx);
    const id = list.match(/\(id: ([^)]+)\)/)![1];

    // The id path must resolve before any embed call, so a model whose
    // passageEmbed always rejects cannot break delete-by-id. Delegating
    // through Object.create keeps the rest of the mock intact.
    const failingModel = Object.create(model) as typeof model;
    failingModel.passageEmbed = () => Promise.reject(new Error("embedding model unavailable"));
    const result = await findTool("behavior_delete").execute(
      { statement: id },
      { ...ctx, model: failingModel },
    );
    expect(result).toContain("[deleted]");
  });

  test("behavior_delete returns not-found for unknown statement", async () => {
    const result = await findTool("behavior_delete").execute({
      statement: "this behavior does not exist at all",
    }, ctx);
    expect(result).toContain("No behavior with id or text matching");
  });

  test("behavior_list includes provenance entries", async () => {
    await findTool("behavior_codify").execute({
      situation: "reviewing code for separation of concerns",
      behavior: "check for god modules before reviewing the diff",
      rationale: "SoC is the prime directive",
    }, ctx);

    const list = await findTool("behavior_list").execute({ verbose: true }, ctx);
    expect(list).toContain("provenance:");
    expect(list).toContain("codify:");
    expect(list).toContain("separation of concerns");
  });

  test("behavior_list compact rows pin: id, statement preview, matcher preview, no provenance", async () => {
    const situation = "reviewing a changeset for log noise";
    await findTool("behavior_codify").execute({
      situation,
      behavior: "audit log levels against the message contract before committing",
      rationale: "log noise trains users to ignore alerts",
    }, ctx);

    const list = await findTool("behavior_list").execute({}, ctx);
    expect(list).toContain("(id: ");
    expect(list).toContain("[0.50 conf, 0 tests]");
    expect(list).toContain("audit log levels against the message contract before committing");
    expect(list).toContain(`| when: "${situation}"`);
    expect(list).not.toContain("provenance:");
    expect(list).not.toContain("rationale:");
  });

  test("behavior_feedback resolves a behavior by id", async () => {
    await findTool("behavior_codify").execute({
      situation: "handling filesystem paths from user input",
      behavior: "resolve symlinks before writing files",
      rationale: "a symlinked path can escape the target directory",
    }, ctx);
    const list = await findTool("behavior_list").execute({}, ctx);
    const id = list.match(/\(id: ([^)]+)\)/)![1];

    const result = await findTool("behavior_feedback").execute({
      behavior: id,
      relevant: true,
      context: "path came from a config file",
    }, ctx);
    expect(result).toContain("[confirm]");
    expect(result).toContain("resolve symlinks before writing files");
    expect(result).toContain("(1/0)");
  });

  test("behavior_feedback id wins over matcher text", async () => {
    // Two behaviors, distinct situations. Passing the FIRST behavior's id
    // must land the feedback on that row even though the other behavior's
    // situation text is also in the scan set - the id is exact, text
    // matching is fuzzy.
    await findTool("behavior_codify").execute({
      situation: "deleting rows from a shared database",
      behavior: "wrap destructive SQL in a transaction",
      rationale: "a mistyped WHERE clause is unrecoverable",
    }, ctx);
    await findTool("behavior_codify").execute({
      situation: "editing a schema migration under an open PR",
      behavior: "check the migration number for collisions",
      rationale: "merged migrations win the numbers first",
    }, ctx);
    const list = await findTool("behavior_list").execute({}, ctx);
    const firstId = list.split("\n").find((l) => l.includes("wrap destructive SQL"))!.match(/\(id: ([^)]+)\)/)![1];

    const result = await findTool("behavior_feedback").execute({
      behavior: firstId,
      relevant: true,
      context: "cleaning up test rows",
    }, ctx);
    expect(result).toContain("wrap destructive SQL in a transaction");
    expect(result).not.toContain("check the migration number for collisions");
  });

  test("behavior_feedback resolves a situation-line prefix that fails cosine matching", async () => {
    // Distinct texts land near-orthogonal in the mock embedding space, so
    // a verbatim-but-shortened situation line falls below the cosine
    // threshold - the live-store failure this fallback exists for.
    const situation = "onboarding a new contributor to a large unfamiliar monorepo";
    await findTool("behavior_codify").execute({
      situation,
      behavior: "map the package boundaries before proposing changes",
      rationale: "package structure is invisible from a single file",
    }, ctx);

    const result = await findTool("behavior_feedback").execute({
      behavior: situation.slice(0, 30),
      relevant: true,
      context: "rule fired during onboarding work",
    }, ctx);
    expect(result).toContain("[confirm]");
    expect(result).toContain("map the package boundaries before proposing changes");
  });
});
describe("locutus tool execute functions", () => {
  const findTool = (name: string) => TOOL_DEFS.find((t) => t.name === name)!;

  // The enabled gate resolves the config beside THATCH_DB_PATH; pin it to
  // the harness tempdir for the whole block so no test reads the
  // developer's real config (disabling locutus is this feature's own
  // advertised try-it move - these tests must survive it).
  let prevDbPath: string | undefined;
  beforeEach(() => {
    prevDbPath = process.env.THATCH_DB_PATH;
    process.env.THATCH_DB_PATH = dbPath;
  });
  afterEach(() => {
    if (prevDbPath === undefined) delete process.env.THATCH_DB_PATH;
    else process.env.THATCH_DB_PATH = prevDbPath;
  });

  test("locutus_update creates a rule pinned to the global store", async () => {
    const result = await findTool("locutus_update").execute({
      matcher: "drafting a PR description",
      rule: "short declarative sentences",
      signal: "create",
      rationale: "user corrected a draft",
    }, ctx);
    expect(result).toContain("[created]");
    expect(result).toContain("global");
    // Global pinning: the rule lives in global, never the project store.
    expect(db.listLocutusRules(defaultStore)).toEqual([]);
    expect(db.listLocutusRules("global").some((r) => r.statement === "short declarative sentences")).toBe(true);
  });

  test("locutus_update refuses a signal value as the rule", async () => {
    const result = await findTool("locutus_update").execute({
      matcher: "drafting a Slack post",
      rule: "confirm",
      signal: "create",
      rationale: "guard test",
    }, ctx);
    expect(result).toContain("not the signal value");
    expect(result).toContain('"confirm"');
  });

  test("locutus_update confirm on an existing rule adjusts confidence", async () => {
    await findTool("locutus_update").execute({
      matcher: "drafting a ticket description",
      rule: "lead with the answer",
      signal: "create",
      rationale: "seed",
    }, ctx);
    const result = await findTool("locutus_update").execute({
      matcher: "drafting a ticket description",
      rule: "lead with the answer",
      signal: "confirm",
      rationale: "draft accepted as written",
    }, ctx);
    expect(result).toContain("[confirm]");
    const rule = db.listLocutusRules("global").find((r) => r.statement === "lead with the answer")!;
    expect(rule.confidence).toBeGreaterThan(0.5);
  });

  test("locutus_query without context teaches the key", async () => {
    const result = await findTool("locutus_query").execute({}, ctx);
    expect(result).toContain("No context provided");
    expect(result).toContain("context, not query");
  });

  test("locutus_query with a matching surface returns rules", async () => {
    await findTool("locutus_update").execute({
      matcher: "drafting an email for the user",
      rule: "no exclamation marks",
      signal: "create",
      rationale: "seed",
    }, ctx);
    const result = await findTool("locutus_query").execute({ context: "drafting an email for the user" }, ctx);
    expect(result).toContain("no exclamation marks");
  });

  test("locutus_list shows ids", async () => {
    await findTool("locutus_update").execute({
      matcher: "drafting release notes",
      rule: "name the user-visible changes",
      signal: "create",
      rationale: "seed",
    }, ctx);
    const result = await findTool("locutus_list").execute({}, ctx);
    expect(result).toContain("name the user-visible changes");
    expect(result).toContain("(id:");
  });

  test("locutus_delete by id removes exactly one rule", async () => {
    await findTool("locutus_update").execute({
      matcher: "drafting a changelog",
      rule: "group changes by subsystem not by file",
      signal: "create",
      rationale: "seed",
    }, ctx);
    const id = db.listLocutusRules("global").find((r) => r.statement === "group changes by subsystem not by file")!.id;
    const result = await findTool("locutus_delete").execute({ id }, ctx);
    expect(result).toContain("[deleted]");
    expect(db.getLocutusRule(id)).toBeNull();
  });

  test("locutus_delete refuses short rule text", async () => {
    const result = await findTool("locutus_delete").execute({ rule: "be terse" }, ctx);
    expect(result).toContain("under three words");
  });

  test("every locutus tool refuses when the engine is disabled", async () => {
    // THATCH_DB_PATH is pinned to the harness tempdir for this block
    // (the beforeEach above), so the write lands in the sandbox.
    await saveConfig({ locutus: { enabled: false } }, dbPath);
    for (const name of ["locutus_update", "locutus_list", "locutus_delete", "locutus_query"]) {
      const args = name === "locutus_update"
        ? { matcher: "x", rule: "y", signal: "create" as const, rationale: "z" }
        : {};
      const result = await findTool(name).execute(args, ctx);
      expect(result).toContain("[disabled]");
      expect(result).toContain("locutus.enabled: false");
    }
  });
});
