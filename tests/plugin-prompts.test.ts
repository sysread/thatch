// Prompt/nudge unit tests from plugin.test.ts: the pure string builders in
// src/prompts (session-start reminders, recall nudges, prediction
// formatting, extraction escalation tiers and direct prompt). No harness
// boot: these builders are pure functions with no runtime or env state.

import { describe, test, expect } from "bun:test";
import {
  sessionStartReminder,
  recallNudge,
  claudeRecallNudge,
  claudeSessionStartReminder,
  claudeWriteNudge,
  extractionNudge,
  extractionDirectPrompt,
  chatNotificationNudge,
  claudeInlineExtraction,
  predictionNudge,
  behaviorNudge,
  hygieneNudgeDirective,
  opencodeToolName,
  bareToolName,
  mcpToolName,
  type NudgeMatch,
} from "../src/prompts";

// ---------------------------------------------------------------------------
// sessionStartReminder
// ---------------------------------------------------------------------------

describe("sessionStartReminder", () => {
  test("includes store name and recall instructions", () => {
    const reminder = sessionStartReminder("test-owner/test-repo");

    expect(reminder).toContain("[thatch]");
    expect(reminder).toContain("test-owner/test-repo");
    expect(reminder).toContain("thatch_memory_recall");
    expect(reminder).toContain("user preferences and personality");
    expect(reminder).toContain("project architecture and conventions");
    expect(reminder).toContain("thatch_store_list");
    expect(reminder).toContain("thatch_memory_list");
  });
});

// ---------------------------------------------------------------------------
// recallNudge / claudeRecallNudge
// ---------------------------------------------------------------------------

describe("recallNudge (opencode)", () => {
  test("single match uses singular form", () => {
    const matches: NudgeMatch[] = [{ label: "Architecture", score: 0.72 }];
    const nudge = recallNudge(matches);
    expect(nudge).toContain("1 memory relates to this prompt");
    expect(nudge).toContain('"Architecture"');
    expect(nudge).toContain("thatch_memory_recall");
    // The nudge teaches the argument shape: a bare positional string is the
    // most common first-call mistake (opencode DB analysis, Sept 2026).
    expect(nudge).toContain('({ query: "..." })');
    expect(nudge).toContain("never a bare positional string");
  });

  test("multiple matches use plural and show up to 2 labels", () => {
    const matches: NudgeMatch[] = [
      { label: "Architecture", score: 0.8 },
      { label: "Module map", score: 0.7 },
      { label: "Conventions", score: 0.65 },
    ];
    const nudge = recallNudge(matches);
    expect(nudge).toContain("3 memories relate to this prompt");
    expect(nudge).toContain('"Architecture"');
    expect(nudge).toContain('"Module map"');
    expect(nudge).toContain("etc.");
    expect(nudge).not.toContain('"Conventions"');
  });

  test("a total larger than the shown list reads as Top N of M, not a bare count", () => {
    const matches: NudgeMatch[] = [
      { label: "Architecture", score: 0.8 },
      { label: "Module map", score: 0.7 },
    ];
    const nudge = recallNudge(matches, 43);
    expect(nudge).toContain("Top 2 of 43 memories relate to this prompt");
    // The truncated list must still name the way to see the rest.
    expect(nudge).toContain("thatch_memory_recall");
  });
});

describe("formatWhenLine prefix deduplication", () => {
  const { formatWhenLine, predictionVerb } = require("../src/prompts");

  test("does not double a matcher that already starts with When", () => {
    const line = formatWhenLine(0.56, 1, "When reviewing a tiny config PR", "prefer the existing pattern", "you tend to");
    expect(line).toContain("] When reviewing a tiny config PR:");
    expect(line).not.toContain("When When");
  });

  test("prepends When to a gerund matcher", () => {
    const line = formatWhenLine(0.56, 1, "Deciding how to show activity feedback", "prefer toast notifications", "you tend to");
    expect(line).toContain("] When Deciding how to show activity feedback: you tend to prefer toast notifications");
  });

  test("does not double a statement that already carries the evidence verb", () => {
    const line = formatWhenLine(0.56, 1, "Deciding how to show activity feedback", "you tend to prefer toast notifications", predictionVerb(1));
    expect(line).toContain(": you tend to prefer toast notifications");
    expect(line).not.toContain("you tend to you tend to");
  });

  test("0-evidence statements keep the hedged verb", () => {
    const line = formatWhenLine(0.5, 0, "Deciding how to show activity feedback", "prefer toast notifications", predictionVerb(0));
    expect(line).toContain("you may prefer");
  });
});

describe("claudeRecallNudge (Claude Code / Cursor)", () => {
  test("uses bare tool name without thatch_ prefix", () => {
    const matches: NudgeMatch[] = [{ label: "Architecture", score: 0.72 }];
    const nudge = claudeRecallNudge(matches);
    expect(nudge).toContain("memory_recall");
    expect(nudge).not.toContain("thatch_memory_recall");
    expect(nudge).toContain('({ query: "..." })');
  });
});

// ---------------------------------------------------------------------------
// claudeSessionStartReminder / claudeWriteNudge
// ---------------------------------------------------------------------------

describe("claudeSessionStartReminder", () => {
  test("includes repo name and bare tool names (no thatch_ prefix)", () => {
    const reminder = claudeSessionStartReminder("owner/repo");
    expect(reminder).toContain("[thatch]");
    expect(reminder).toContain("owner/repo");
    expect(reminder).toContain("store_list");
    expect(reminder).toContain("memory_list");
    expect(reminder).toContain("memory_recall");
    expect(reminder).not.toContain("thatch_store_list");
    expect(reminder).not.toContain("thatch_memory_list");
    expect(reminder).not.toContain("thatch_memory_recall");
  });

  test("without hygiene returns just the base text", () => {
    const reminder = claudeSessionStartReminder("owner/repo");
    expect(reminder).not.toContain("[thatch hygiene]");
  });

  test("with null hygiene returns just the base text", () => {
    const reminder = claudeSessionStartReminder("owner/repo", null);
    expect(reminder).not.toContain("[thatch hygiene]");
  });

  test("with hygiene appends the hygiene block with bare tool names", () => {
    const reminder = claudeSessionStartReminder("owner/repo", "Store x: 2 duplicate-candidate pairs");
    expect(reminder).toContain("[thatch hygiene]");
    expect(reminder).toContain("Store x: 2 duplicate-candidate pairs");
    expect(reminder).toContain("find_duplicates");
    expect(reminder).toContain("memory_show");
    expect(reminder).not.toContain("thatch_find_duplicates");
    expect(reminder).not.toContain("thatch_memory_show");
  });
});

describe("claudeWriteNudge", () => {
  test("returns the after-responding check prompt", () => {
    const nudge = claudeWriteNudge();
    expect(nudge).toContain("[thatch]");
    expect(nudge).toContain("After responding");
    expect(nudge).toContain("save to thatch");
  });
});

describe("chatNotificationNudge sender-kind framing", () => {
  test("agent mail keeps the anti-loop framing", () => {
    const nudge = chatNotificationNudge(["alice-00001"], 1);
    expect(nudge).toContain("not user input");
    expect(nudge).toContain("another agent session");
    expect(nudge).not.toContain("IS user input");
  });

  test("a user-voiced batch says the user is speaking and answers go to their own session", () => {
    const nudge = chatNotificationNudge(["Jeff Ober"], 2, { fromUser: true });
    expect(nudge).not.toContain("not user input");
    expect(nudge).toContain("IS user input");
    expect(nudge).toContain("thatch chat broadcast");
    expect(nudge).toContain("do NOT reply into thatch chat");
    // A pure user batch carries no agent-mail mixed line.
    expect(nudge).not.toContain("other agent sessions");
  });

  test("a mixed batch keeps both framings honest", () => {
    const nudge = chatNotificationNudge(["Jeff Ober", "alice-00001"], 3, { fromUser: true, mixed: true });
    expect(nudge).toContain("IS user input");
    expect(nudge).toContain("other agent sessions");
    expect(nudge).toContain("not approval to act");
  });
});

describe("extractionNudge escalation (MCP hosts only)", () => {  const sessionID = "sess-abc";

  test("tier 0 (missedCount 0-1): leads with sub-agent dispatch wording", () => {
    const nudge = extractionNudge(3, 0, sessionID);
    expect(nudge).toContain("Spawn a background sub-agent");
    expect(nudge).not.toContain("background: true");
    expect(nudge).not.toContain("subagent_type");
    expect(nudge).toContain("mcp__thatch__extraction_done");
    expect(nudge).toContain("not user input");
    expect(nudge).toContain("continue waiting");
    expect(nudge).not.toContain("YOU HAVE NOT");
    expect(nudge).not.toContain("IGNORING");
  });

  test("tier 0 includes session ID and fetch tool name, not payload", () => {
    const nudge = extractionNudge(3, 0, sessionID);
    expect(nudge).toContain(sessionID);
    expect(nudge).toContain("mcp__thatch__get_extraction_payload");
    expect(nudge).not.toContain('"interactions"');
    expect(nudge).not.toContain('"projectStore"');
  });

  test("tier 1 (missedCount 2): directive prefix, no shouting", () => {
    const nudge = extractionNudge(3, 2, sessionID);
    expect(nudge).toContain("YOU HAVE NOT PROCESSED");
    expect(nudge).not.toContain("IGNORING");
  });

  test("tier 2 (missedCount 3+): all caps, harsh", () => {
    const nudge = extractionNudge(3, 3, sessionID);
    expect(nudge).toContain("IGNORING EXTRACTION INSTRUCTIONS");
    expect(nudge).toContain("INSTALLED THIS PLUGIN FOR A REASON");
  });

  test("tier 2 escalates further with higher counts", () => {
    const nudge = extractionNudge(5, 10, sessionID);
    expect(nudge).toContain("IGNORING");
  });

  test("all tiers include the session ID VERBATIM (identifiers survive shouting)", () => {
    // The shouted tier uppercases only the tone frame: an uppercased
    // session id misses the parent's queue (the extractor's fetch finds
    // nothing and the loop never drains), so the id must arrive
    // case-exact at every tier.
    for (const missed of [0, 2, 3]) {
      const nudge = extractionNudge(1, missed, sessionID);
      expect(nudge).toContain(sessionID);
    }
  });

  test("no tier includes the raw JSON payload", () => {
    for (const missed of [0, 2, 3]) {
      const nudge = extractionNudge(1, missed, sessionID);
      expect(nudge).not.toContain('"interactions"');
      expect(nudge).not.toContain('"projectStore"');
      expect(nudge).not.toContain('"globalStore"');
    }
  });
});

describe("extractionDirectPrompt", () => {
  test("tells the model to run the skill directly, no task dispatch", () => {
    const prompt = extractionDirectPrompt(3);
    expect(prompt).toContain("thatch-fact-extractor");
    expect(prompt).toContain("thatch_memory_remember");
    expect(prompt).toContain("thatch_extraction_done");
    expect(prompt).not.toContain("Dispatch a task");
    expect(prompt).not.toContain("background: true");
  });

  test("carries no session id - the host resolves the child's link", () => {
    // The 2026-11-13 corrupted-id fix: the prompt must not teach an id to
    // copy. A model hand-copying an opaque id corrupts it without any way
    // to notice, and the corrupted id reads as an empty queue.
    const prompt = extractionDirectPrompt(1);
    expect(prompt).toContain("thatch_get_extraction_payload");
    expect(prompt).toContain("no session_id needed");
    expect(prompt).not.toContain("session_id \"");
    expect(prompt).not.toMatch(/ses_[a-z0-9]+/i);
  });

  test("does not include the raw JSON payload", () => {
    const prompt = extractionDirectPrompt(1);
    expect(prompt).not.toContain('"interactions"');
    expect(prompt).not.toContain('"projectStore"');
  });

  test("singular form for one interaction", () => {
    const prompt = extractionDirectPrompt(1);
    expect(prompt).toContain("1 queued tool interaction.");
    expect(prompt).not.toContain("1 queued tool interactions");
  });

  test("plural form for multiple interactions", () => {
    const prompt = extractionDirectPrompt(5);
    expect(prompt).toContain("5 queued tool interactions");
  });
});

// ---------------------------------------------------------------------------
// Handle-now directive: every task-like nudge says to handle it on the turn
// it arrives and never to park it in the task list or report it as
// remaining work (sessions were doing exactly that, 2026-12-01).
// ---------------------------------------------------------------------------

describe("nudges say handle now, never park in the task list", () => {
  const hygiene = 'Store "x": 2 duplicate-candidate pairs pending review.';
  const item = { confidence: 0.6, evidence_count: 2, matcher_description: "When committing", statement: "run the gate" };

  function expectHandleNow(text: string, timing = "this turn"): void {
    expect(text).toContain(timing);
    expect(text).toContain("task list");
    expect(text).toContain("remaining work");
  }

  test("both session-start reminders carry the one shared hygiene directive", () => {
    const opencode = sessionStartReminder("o/r", hygiene);
    const claude = claudeSessionStartReminder("o/r", hygiene);
    expect(opencode).toContain(hygieneNudgeDirective(opencodeToolName));
    expect(claude).toContain(hygieneNudgeDirective(bareToolName));
    for (const text of [opencode, claude]) {
      expectHandleNow(text, "right after you address the user's request");
      expect(text).toContain("sub-agent");
      expect(text).toContain("in the background if your host supports it");
      expect(text).toContain("pass it this hygiene report");
      expect(text).toContain("when unsure, keep it");
      expect(text).not.toContain("When convenient");
    }
    expect(opencode).toContain("thatch_prediction_find_duplicates");
    expect(claude).toContain("prediction_find_duplicates");
    expect(claude).not.toContain("thatch_prediction_find_duplicates");
  });

  test("dispatched extraction nudge: every tier, and tier 0 still ends on the stop-and-wait rule", () => {
    for (const missed of [0, 2, 3]) {
      expectHandleNow(extractionNudge(3, missed, "sess-1"));
    }
    const tier0 = extractionNudge(3, 0, "sess-1");
    expect(tier0.endsWith("continue waiting.")).toBe(true);
    expect(tier0.indexOf("task list")).toBeLessThan(tier0.indexOf("This is a system nudge"));
  });

  test("inline extraction nudge: every tier and the over-cap form, ahead of the save-first sentence", () => {
    for (const level of [0, 1, 2] as const) {
      for (const payload of ["{\"x\":1}", null]) {
        const text = claudeInlineExtraction(2, "sess-1", payload, "/tmp/q.jsonl", level);
        expectHandleNow(text);
        expect(text).toContain("save first, then verify");
        expect(text.indexOf("task list")).toBeLessThan(text.indexOf("Save durable facts"));
        expect(text).not.toContain("Spawn a background sub-agent");
        if (payload === null) expect(text).toContain("Read that file first");
      }
    }
    const tier0 = claudeInlineExtraction(2, "sess-1", "PAYLOAD", "/tmp/q.jsonl", 0);
    expect(tier0.endsWith("continue waiting.\n\nPAYLOAD")).toBe(true);
  });

  test("recall nudge on both hosts", () => {
    const matches: NudgeMatch[] = [{ label: "Architecture", score: 0.7 }];
    expectHandleNow(recallNudge(matches));
    expectHandleNow(claudeRecallNudge(matches));
  });

  test("prediction and behavior nudges carry the line before the snapshot footer", () => {
    for (const tool of [opencodeToolName, mcpToolName]) {
      for (const text of [predictionNudge([item], tool), behaviorNudge([item], tool)]) {
        expectHandleNow(text);
        const lines = text.split("\n");
        expect(lines.at(-1)?.startsWith("Snapshot:")).toBe(true);
        expect(lines.at(-2)).toContain("task list");
      }
    }
    expect(predictionNudge([item])).toContain("Weigh these on this turn");
    expect(behaviorNudge([item])).toContain("send feedback now");
  });
});
