import { registerUseCase, type UseCase } from "../../runner";

/**
 * UC-007: Prompt-aware recall nudge.
 *
 * Automatable: partial — the sideband embed + search round-trip and threshold
 * logic are unit-tested in `sideband.test.ts`; a live agent observing and
 * acting on the nudge is manual.
 */

const useCase: UseCase = {
  name: "UC-007-recall-nudge",
  userDoc: "docs/user/memory.md",  preconditions: [
    '- A store with a memorable fact, e.g. "staging DB at staging-db.internal:5432"',
    "- An opencode session AND (separately) a Claude Code / Cursor session with the MCP server",
    "  running and the sideband socket live",
  ].join("\n"),
  steps: [
    "**opencode path**",
    '1. Send a prompt matching the memory, e.g. "where does staging data live?"',
    "2. Send an unrelated prompt.",
    "3. Send a prompt shorter than 10 characters.",
    "",
    "**Claude Code / Cursor path**",
    "4. With the MCP server running and the sideband socket live, send a matching prompt (queue empty).",
    "5. Stop the MCP server; send a matching prompt.",
  ].join("\n"),
  expected: [
    "- opencode: the `chat.message` hook embeds the prompt text (skipped when shorter than 10 chars),",
    "  searches `db.searchWithTotal([repo, global])`; a match at or above 0.55 pushes a synthetic nudge part",
    '  with labels and scores ("Top N of M memories relate to this prompt" when the cap cut the set; singular',
    '  wording for one match; up to two labels plus "etc." for more). The nudge says to run the recall on',
    "  this turn and never add it to the task list or report it as remaining work.",
    "- No match above threshold produces no nudge.",
    "- The nudge uses `db.searchWithTotal`, not `db.recall`, so **no recall telemetry is stamped** — usage",
    "  tracking fires only on explicit `thatch_memory_recall` / CLI `search`, not on nudges.",
    "- Claude Code / Cursor: `flush-tools` asks the warm MCP server via the sideband socket; the",
    "  returned labels become a nudge using the bare `memory_recall` name. With the MCP server down,",
    "  the recall nudge is absent (UC-009 covers the write-nudge fallback).",
  ].join("\n"),
};

registerUseCase(useCase);
