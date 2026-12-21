/**
 * The memory subcommands: store inspection and writes. Each object was
 * a case of bin/thatch's switch before the registry replaced it; the
 * bodies are the same dispatch logic, with the shared DB and store
 * resolution arriving in CliContext instead of module scope.
 */
import { DEFAULT_EMBEDDING_MODEL, EmbeddingUnavailableError } from "../../embeddings";
import { resolveEmbeddingModel } from "../../embed-daemon/client";
import { MEMORY_DISPLAY_STAMP } from "../../extraction";
import { printCommandHelp } from "../help";
import { flagShaped, type Subcommand } from "../types";

export const stores: Subcommand = {
  name: "stores",
  summary: "List all memory stores",
  usage: () => ({ synopsis: "thatch stores", flags: [] }),
  async run(_args, ctx) {
    console.log(ctx.db.listStores().join("\n"));
  },
};

export const list: Subcommand = {
  name: "list",
  summary: "List saved memories by label in a store",
  usage: () => ({ synopsis: "thatch list [store]", flags: [] }),
  async run(args, ctx) {
    const store = args[0] ?? await ctx.defaultStore();
    const entries = ctx.db.listEntries(store);
    if (entries.length === 0) {
      console.log(`No memories in "${store}".`);
    } else {
      for (const e of entries) {
        const parts = [`[${store}]`, e.label];
        if (e.branch != null) parts.push(`(branch:${e.branch})`);
        if (e.confidence) parts.push(`(c:${e.confidence})`);
        parts.push(`(${e.updated_at})`);
        console.log(parts.join(" "));
      }
    }
  },
};

export const show: Subcommand = {
  name: "show",
  summary: "Display a memory by label",
  usage: () => ({ synopsis: "thatch show <label> [store]", flags: [] }),
  async run(args, ctx) {
    if (!args[0]) printCommandHelp(show);
    const label = args[0];
    const store = args[1] ?? await ctx.defaultStore();
    const entry = ctx.db.showEntry(store, label);
    if (!entry) {
      console.log(`No memory labeled "${label}" in "${store}".`);
    } else {
      // Display stamp: the first stdout line marks this output as stored
      // memory content so the extraction buffer sites withhold it (an
      // unstamped display fed the extractor its own store back and undid
      // a deliberate forget, November 2026). stdout, not stderr: the
      // buffer sites capture tool stdout on every host; stderr capture
      // in bash tool results is host-dependent.
      console.log(MEMORY_DISPLAY_STAMP);
      console.log(`[${store}] ${entry.label}`);
      if (entry.branch != null) console.log(`branch: ${entry.branch}`);
      if (entry.confidence) console.log(`confidence: ${entry.confidence}`);
      console.log(`created: ${entry.created_at}  updated: ${entry.updated_at}`);
      console.log();
      // Strip the "# Label\n\n" heading that remember() prepends.
      const body = entry.content.replace(/^# .+\n\n/, "");
      console.log(body);
    }
  },
};

export const forget: Subcommand = {
  name: "forget",
  summary: "Remove a memory by label (leaves a tombstone guard; see thatch tombstones)",
  usage: () => ({ synopsis: "thatch forget <label> [store]", flags: [] }),
  async run(args, ctx) {
    if (!args[0]) printCommandHelp(forget);
    const label = args[0];
    const store = args[1] ?? await ctx.defaultStore();
    const ok = ctx.db.forgetEntry(store, label);
    console.log(ok ? `[forgotten] ${store} :: ${label}` : `No memory labeled "${label}" in "${store}".`);
  },
};

export const tombstones: Subcommand = {
  name: "tombstones",
  summary: "List deleted-memory guards, or clear one with --clear",
  usage: () => ({
    synopsis: "thatch tombstones [store] | thatch tombstones --clear <label> [store]",
    flags: [
      { long: "--clear", short: null, description: "Remove every guard saved under <label>. No memory is restored or deleted; the deleted content stays gone until you remember it again." },
    ],
    notes: [
      "Every forget leaves a guard: remembering the same content again is refused, and the remember prints [held] and names the guard. Updating a live memory is never refused.",
      "To save the deleted content again on purpose, clear the guard first, then run thatch remember again.",
    ],
  }),
  async run(args, ctx) {
    const clearIdx = args.indexOf("--clear");
    if (clearIdx >= 0) {
      const tokens = args.slice(clearIdx + 1);
      if (tokens.length === 0 || flagShaped(tokens[0]!)) {
        printCommandHelp(tombstones);
        process.exit(1);
      }
      // Tail-join: a multi-word label printed unquoted by an older held
      // message arrives space-split, and the naive parse read token 2 as
      // the store (reported live 2026-12-14: the clear command failed as
      // typed). When the LAST token names a known store, everything before
      // it is the label; a multi-token tail naming no store is the whole
      // label with the store defaulting.
      const knownStores = new Set(ctx.db.listStores());
      let label: string;
      let store: string | undefined;
      if (tokens.length >= 2 && knownStores.has(tokens[tokens.length - 1]!)) {
        label = tokens.slice(0, -1).join(" ");
        store = tokens[tokens.length - 1]!;
      } else if (tokens.length >= 2) {
        label = tokens.join(" ");
      } else {
        label = tokens[0]!;
      }
      const resolved = store ?? await ctx.defaultStore();
      const n = ctx.db.clearMemoryTombstones(resolved, label);
      console.log(
        n > 0
          ? `[tombstone-cleared] ${resolved} :: ${label} (${n} guard${n === 1 ? "" : "s"} removed; entries untouched)`
          : `No tombstone for "${label}" in "${resolved}".`,
      );
      return;
    }
    const store = args[0] ?? await ctx.defaultStore();
    const rows = ctx.db.listMemoryTombstones(store);
    if (rows.length === 0) {
      console.log(`No deleted-memory guards in "${store}".`);
    } else {
      for (const r of rows) {
        console.log(`[${store}] ${r.label} (forgotten ${r.forgottenAt.slice(0, 10)}) ${r.hashPrefix}`);
      }
    }
  },
};

export const search: Subcommand = {
  name: "search",
  summary: "Search saved memories by meaning (cosine similarity)",
  usage: () => ({ synopsis: "thatch search <query> [store]", flags: [] }),
  async run(args, ctx) {
    if (!args[0]) printCommandHelp(search);
    if (args.length > 2) {
      console.error(`error: too many arguments - quote multi-word queries: thatch search "${args.join(" ")}"`);
      process.exit(1);
    }
    const query = args[0];
    const store = args[1] ?? await ctx.defaultStore();
    if (args[1] && store !== "all" && !ctx.db.listStores().includes(store)) {
      console.error(`error: no store named "${store}" (did you mean to quote the query?)`);
      console.error(`stores: ${ctx.db.listStores().join(", ")}`);
      process.exit(1);
    }
    const storesToSearch = store === "all" ? [await ctx.defaultStore(), "global"] : [store];

    console.error("Loading embedding model...");
    // Through the resolver (the daemon-rethink's one-policy rule): an
    // already-running daemon serves the embed remotely; a daemon-less
    // machine spawns one. THATCH_MODEL=mock (the hermetic test tier)
    // reaches the resolver too.
    const model = resolveEmbeddingModel(ctx.dbPath, process.env.THATCH_MODEL ?? DEFAULT_EMBEDDING_MODEL, "standalone");
    let queryEmb: Float32Array;
    try {
      queryEmb = await model.queryEmbed(query);
    } catch (err) {
      // Degraded mode, not a crash: the daemon is unreachable (or the knob
      // is off and the engine failed). The query is still answerable
      // lexically. One stderr line names the degraded mode; results keep a
      // parseable shape.
      console.error("embedding model unavailable under this runtime; lexical search only");
      const rows = ctx.db.lexicalSearch(storesToSearch, query, { limit: 10 });
      if (rows.length === 0) {
        console.log(`No matches for "${query}" in [${storesToSearch.join(", ")}].`);
        return;
      }
      for (const r of rows) {
        const branch = r.branch != null ? ` branch:${r.branch}` : "";
        const conf = r.confidence ? ` c:${r.confidence}` : "";
        console.log(`[lexical] [${r.store}${branch}${conf}] ${r.label}`);
      }
      return;
    }
    const { rows: results, totalAbove } = ctx.db.recallWithTotal(storesToSearch, queryEmb, { limit: 10 });

    if (results.length === 0) {
      console.log(`No matches for "${query}" in [${storesToSearch.join(", ")}].`);
    } else {
      // Same cap discipline as the memory_recall tool: say when the top-10
      // slice cut the corpus. No relevance floor on this path (unlike the
      // nudge), so the total counts every scored row - hence "scored".
      if (totalAbove > results.length) {
        console.error(`Showing the top ${results.length} of ${totalAbove} scored memories.`);
      }
      for (const r of results) {
        const score = r._score.toFixed(3);
        const branch = r.branch != null ? ` branch:${r.branch}` : "";
        const conf = r.confidence ? ` c:${r.confidence}` : "";
        console.log(`[score:${score}] [${r.store}${branch}${conf}] ${r.label}`);
      }
    }
  },
};

export const remember: Subcommand = {
  name: "remember",
  summary: "Save a memory from the terminal (same write path as the agent's memory_remember tool)",
  usage: () => ({
    synopsis: "thatch remember <content> [--label L] [--store S] [--branch B] [--confidence N] [--overwrite]",
    flags: [
      { long: "--label", short: null, description: "Short descriptive title; it identifies the memory within its store, so saving a second memory with the same label needs --overwrite. Omit to derive it from the content's first heading or line." },
      { long: "--store", short: null, description: "Store to write to. Defaults to the project store of the git repo you run the command in." },
      { long: "--branch", short: null, description: "Git branch the memory is scoped to; omit for project-wide memories." },
      { long: "--confidence", short: null, description: "How well-established the memory is: 1 (a hunch) to 10 (verified)." },
      { long: "--overwrite", short: null, description: "Replace an existing memory with the same label." },
    ],
    notes: ["Content comes from the arguments, or from stdin when input is piped."],
  }),
  async run(args, ctx) {
    // The CLI write path. The memory_remember tool's execute() is the
    // single implementation - store resolution, label derivation, the
    // dedup cross-check, and the overwrite rules - so the CLI can never
    // silently differ from the tool. Arg/stdin parsing is
    // parseRememberInput (src/memory-write.ts); this run body is only
    // the dispatcher, same split as flush-tools.
    const { parseRememberInput } = await import("../../memory-write");
    const parsed = await parseRememberInput(args, process.stdin.isTTY ? null : process.stdin);
    if (!parsed.ok) {
      console.error(`error: ${parsed.error}`);
      process.exit(1);
    }
    // Without --store, resolveStore falls back to ctx.defaultStore: the
    // same repo detection and unknown-to-global mapping every other
    // memory subcommand uses.
    const projectStore = await ctx.defaultStore();
    const { TOOL_DEFS, MEMORY_SAVED_MARKER } = await import("../../tool-defs");
    const def = TOOL_DEFS.find((t) => t.name === "memory_remember")!;
    console.error("Loading embedding model...");
    // Through the resolver (the one-policy rule, same as search): an
    // already-running daemon serves the embed remotely; THATCH_MODEL=mock
    // reaches the resolver too, so a mock-seeded db round-trips mock
    // vectors end to end.
    const model = resolveEmbeddingModel(ctx.dbPath, process.env.THATCH_MODEL ?? DEFAULT_EMBEDDING_MODEL, "standalone");
    let result: string;
    try {
      result = await def.execute(
        {
          content: parsed.request.content,
          label: parsed.request.label,
          store: parsed.request.store,
          branch: parsed.request.branch,
          confidence: parsed.request.confidence,
          overwrite: parsed.request.overwrite,
        },
        { db: ctx.db, model, defaultStore: projectStore },
      );
    } catch (err) {
      if (err instanceof EmbeddingUnavailableError) {
        // The tool-defs write boundary already rendered the full sentence
        // ("the memory was not saved (...)"); pass it through unwrapped.
        console.error(`error: ${err.message}`);
        process.exit(1);
      }
      // A failed embed surfaces here as a throw from the write path. There
      // is no degraded mode for a write - a memory stored without its
      // vector can never be recalled semantically - so: clean one-line
      // error, nothing saved, exit non-zero.
      const message = (err instanceof Error ? err.message : String(err)).split("\n")[0];
      console.error(`error: the memory was not saved (${message})`);
      process.exit(1);
    }
    // A save prints the tool's confirmation ([saved] store :: label) to
    // stdout so scripts can parse it; the semantic-similarity warning,
    // when present, rides after it. Anything else (duplicate label,
    // archived guard, no content) is a failure: stderr, exit 1.
    if (result.startsWith(MEMORY_SAVED_MARKER)) {
      console.log(result);
      return;
    }
    console.error(result);
    process.exit(1);
  },
};
