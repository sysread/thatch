/**
 * The user-model namespace: export the global-store user model into a
 * portable bundle file, import a bundle into this install, inspect either
 * side. Export is the only step that involves an agent (the curation
 * skill's manifest); import and status are fully mechanical. The module
 * doing the work is src/user-model-bundle.ts - these commands only wire
 * up the arguments, the model, and the output.
 */
import { existsSync, readFileSync, rmSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_EMBEDDING_MODEL } from "../../embeddings";
import { resolveEmbeddingModel } from "../../embed-daemon/client";
import { loadConfig, locutusEnabled } from "../../config";
import { spawnSync, which } from "../../runtime-ops";
import {
  exportUserModelBundle,
  importUserModelBundle,
  inspectUserModelBundle,
  parseManifest,
  BundleError,
  ManifestError,
} from "../../user-model-bundle";
import { printCommandHelp } from "../help";
import { flagShaped, type Subcommand } from "../types";

/** The curation manifest path: next to the bundle, unique per export. */
function manifestPathFor(outFile: string): string {
  return `${outFile}.manifest.json`;
}

const CURATOR_PROMPT = (manifestPath: string) =>
  `Load the thatch-user-model-curator skill and follow its instructions to ` +
  `write the curation manifest to ${manifestPath}.`;

/**
 * The prime spawn pattern (src/cli/commands/misc.ts): detect the agent
 * binary by probe order, run the one-line prompt, inherit stdio. Unlike
 * prime, export CANNOT exit with the child's code - the bundle build
 * happens after the agent exits.
 * Returns the child's exit code.
 */
function runCuratorAgent(manifestPath: string): number {
  const prompt = CURATOR_PROMPT(manifestPath);
  const opencodeBin = which("opencode");
  const agentBin = which("agent");
  const claudeBin = which("claude");
  let proc;
  if (opencodeBin) {
    console.error("Curating the user model via opencode...");
    proc = spawnSync([opencodeBin, "run", prompt], { stdout: "inherit", stderr: "inherit" });
  } else if (agentBin) {
    console.error("Curating the user model via cursor agent...");
    proc = spawnSync([agentBin, "-p", prompt, "--approve-mcps"], { stdout: "inherit", stderr: "inherit" });
  } else if (claudeBin) {
    console.error("Curating the user model via claude...");
    proc = spawnSync([claudeBin, prompt], { stdout: "inherit", stderr: "inherit" });
  } else {
    console.error("Error: none of 'opencode', 'agent', or 'claude' found on PATH.");
    console.error("Install one of them (or use --skip-curation).");
    process.exit(1);
  }
  return proc.exitCode ?? 1;
}

function printSummary(outFile: string, summary: ReturnType<typeof exportUserModelBundle>): void {
  const c = summary.counts;
  console.log(`Bundle written to ${outFile}`);
  console.log(`  schema version: ${summary.schemaVersion}`);
  console.log(`  embedding model: ${summary.embeddingModel ?? "unknown"} (${summary.embeddingDim ?? "?"} dims)`);
  console.log(`  entries: ${c.entries}  tombstones: ${c.tombstones}  dedup pairs: ${c.dedupPairs}`);
  console.log(`  matchers: ${c.matchers}  items: ${c.items}  edges: ${c.edges}  provenance: ${c.provenance}  engine dedup: ${c.engineDedup}`);
  if (summary.unresolvable > 0) console.log(`  manifest rows skipped (unresolvable): ${summary.unresolvable}`);
}

const exportCmd: Subcommand = {
  name: "export",
  summary: "Export the user model to a portable bundle file (spawns an agent to curate)",
  usage: () => ({
    synopsis: "thatch user-model export <file>",
    flags: [
      { long: "--include-branch", short: null, description: "Include branch-scoped entries (feature design, PR status - WIP-ish by the memory durability rules)." },
      { long: "--skip-curation", short: null, description: "Bundle everything eligible without an agent: all global rows of every family. Branch-scoped entries still need --include-branch." },
    ],
    notes: [
      "The bundle carries the global store only: memories, tombstones, dedup pairs, and the prediction, behavior, and locutus engine families. Project stores stay local.",
      "Without --skip-curation, a headless agent reviews every row and writes a curation manifest; the bundle is built from it verbatim. Under-curation self-corrects on the receiving system.",
    ],
  }),
  async run(args, ctx) {
    const outFile = args.find((a) => !flagShaped(a));
    if (!outFile) printCommandHelp(exportCmd);
    const includeBranch = args.includes("--include-branch");
    const skipCuration = args.includes("--skip-curation");

    const manifestPath = manifestPathFor(outFile!);
    // H1 footgun guard: export writes <file>.tmp and renames it over
    // <file> - pointing <file> at the live database would destroy it.
    const resolveExisting = (p: string): string => {
      try {
        return realpathSync(p);
      } catch {
        return resolve(p); // not on disk yet: the resolved path is the truth
      }
    };
    if (resolveExisting(outFile!) === resolveExisting(ctx.dbPath)) {
      console.error(`error: refusing to write the bundle over the live database (${ctx.dbPath}). Pick a different output path.`);
      process.exit(1);
    }
    let manifest = null;
    if (skipCuration) {
      console.error("Skipping curation: bundling every eligible row.");
    } else {
      // Pre-clear the manifest path: a stale manifest from a previous run
      // must never be mistaken for this run's output.
      rmSync(manifestPath, { force: true });
      const code = runCuratorAgent(manifestPath);
      if (code !== 0) {
        console.error(`error: the curation agent exited ${code}; no bundle written.`);
        process.exit(code);
      }
      if (!existsSync(manifestPath)) {
        console.error(`error: the curation agent wrote no manifest at ${manifestPath}.`);
        process.exit(1);
      }
      try {
        manifest = parseManifest(readFileSync(manifestPath, "utf8"));
      } catch (err) {
        if (err instanceof ManifestError) {
          console.error(`error: ${err.message}`);
          process.exit(1);
        }
        throw err;
      }
    }

    try {
      const summary = exportUserModelBundle(ctx.dbPath, manifest, outFile!, {
        slugify: (l) => ctx.db.slugify(l),
        includeBranch,
        // The disabled-feature carve-out: the agent cannot review rows it
        // cannot list, so they travel wholesale.
        locutusAll: !locutusEnabled(loadConfig().config),
      });
      printSummary(outFile!, summary);
      if (manifest) {
        const total = summary.counts.entries + summary.counts.items + summary.counts.matchers;
        if (total === 0) {
          console.error("warning: the curation manifest selected nothing - the bundle is empty. If that is unexpected, inspect the manifest saved beside the bundle.");
        }
      }
    } catch (err) {
      console.error(`error: ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    }
  },
};

const importCmd: Subcommand = {
  name: "import",
  summary: "Merge a user-model bundle into this install (mechanical; no agent)",
  usage: () => ({
    synopsis: "thatch user-model import <file> [--dry-run]",
    flags: [
      { long: "--dry-run", short: null, description: "Report what would happen (created/updated/unchanged/held per row) without writing anything." },
    ],
    notes: [
      "Per-row outcomes: created (new here), updated (bundle side was newer), unchanged (local already current), held (a tombstone guard - a deliberate delete - matches the content). Held rows are never dropped silently.",
      "Merges never replace rows wholesale: text takes the newer updated_at side, evidence counters take the higher count, and rows that exist only locally are untouched. Import never deletes anything.",
      "Rows from a different embedding model are re-embedded from their stored text, so they stay searchable.",
    ],
  }),
  async run(args, ctx) {
    const bundlePath = args.find((a) => !flagShaped(a));
    if (!bundlePath) printCommandHelp(importCmd);
    const dryRun = args.includes("--dry-run");
    if (!existsSync(bundlePath!)) {
      console.error(`error: no bundle file at ${bundlePath}`);
      process.exit(1);
    }

    console.error("Loading embedding model...");
    // Through the resolver (the one-policy rule): a running daemon serves
    // the re-embeds remotely - one connect/hello/embed/close cycle per row
    // over a unix socket.
    const model = resolveEmbeddingModel(ctx.dbPath, process.env.THATCH_MODEL ?? DEFAULT_EMBEDDING_MODEL, "standalone");
    try {
      const report = await importUserModelBundle(ctx.dbPath, bundlePath!, {
        dryRun,
        model,
        locutusEnabledLocally: locutusEnabled(loadConfig().config),
      });
      const wouldBe = dryRun ? "would be " : "";
      for (const line of report.echo) {
        const name = line.kind === "memory" ? line.name : `${line.name} (${line.kind})`;
        const detail = line.detail ? ` - ${line.detail}` : "";
        console.log(`[${wouldBe}${line.outcome}] ${name}${detail}`);
      }
      console.log(`\n${dryRun ? "Dry run: " : ""}created: ${report.createdCount}  updated: ${report.updatedCount}  unchanged: ${report.unchangedCount}  held: ${report.heldCount}`);
      if (report.plantedTombstones > 0) console.log(`tombstones planted: ${wouldBe}${report.plantedTombstones}`);
      if (report.prunedMatchers > 0) console.log(`matchers left out (every row they point at was held): ${wouldBe}${report.prunedMatchers}`);
      if (report.skipped > 0) console.log(`linked rows left out (their other half was missing on both sides): ${wouldBe}${report.skipped}`);
      if (report.reembedded > 0) console.log(`rows re-embedded under the local model: ${wouldBe}${report.reembedded}`);
      if (report.locutusDisabledLocally) {
        console.log("note: the drafting-voice feature (locutus) is off here - its rules were imported and saved, but they stay invisible until the feature is enabled in your config.");
      }
    } catch (err) {
      if (err instanceof BundleError) {
        console.error(`error: ${err.message}`);
        process.exit(1);
      }
      // A failed embed surfaces here as a throw from the re-embedding
      // path. Clean one-line error, not a raw stack (a degrade, never a
      // crash).
      const message = (err instanceof Error ? err.message : String(err)).split("\n")[0];
      console.error(`error: user-model import failed (${message})`);
      process.exit(1);
    }
  },
};

const statusCmd: Subcommand = {
  name: "status",
  summary: "Inspect a bundle file (or, with no file, this install's global store)",
  usage: () => ({ synopsis: "thatch user-model status [file]", flags: [] }),
  async run(args, ctx) {
    const bundlePath = args.find((a) => !flagShaped(a));
    if (!bundlePath) {
      await statusLocal(ctx);
      return;
    }
    if (!existsSync(bundlePath)) {
      console.error(`error: no bundle file at ${bundlePath}`);
      process.exit(1);
    }
    try {
      const info = inspectUserModelBundle(bundlePath);
      console.log(`Bundle: ${bundlePath}`);
      console.log(`  schema version: ${info.schemaVersion ?? "unknown"}`);
      console.log(`  embedding model: ${info.embeddingModel ?? "unknown"} (${info.embeddingDim ?? "?"} dims)`);
      console.log(`  source machine: ${info.sourceMachine ?? "unknown"}  created: ${info.createdAt ?? "unknown"}`);
      printCounts(info.counts, info.familyCounts);
    } catch (err) {
      console.error(`error: ${bundlePath} is not a readable user-model bundle (${err instanceof Error ? err.message : err}).`);
      process.exit(1);
    }
  },
};

async function statusLocal(ctx: Parameters<Subcommand["run"]>[1]): Promise<void> {
  // The local side uses the live db's own connection through its public
  // list surfaces (no second connection needed).
  const entries = ctx.db.listEntries("global");
  const tombstones = ctx.db.listMemoryTombstones("global");
  const predictions = ctx.db.listPredictions("global");
  const behaviors = ctx.db.listBehaviors("global");
  const rules = ctx.db.listLocutusRules("global");
  console.log("Local user model (the global store):");
  console.log(`  entries: ${entries.length} (branch-scoped: ${entries.filter((e) => e.branch != null).length})  tombstones: ${tombstones.length}`);
  console.log(`  predictions: ${predictions.length}  behaviors: ${behaviors.length}  locutus rules: ${rules.length}`);
  console.log(`  embedding model: ${process.env.THATCH_MODEL ?? DEFAULT_EMBEDDING_MODEL}`);
  console.log("Global is a convention, not a guarantee: an agent can save project-flavored rows here. Counts above are how you notice.");
}

function printCounts(counts: Record<string, number>, familyCounts: Record<string, number>): void {
  console.log(`  entries: ${counts.entries}  tombstones: ${counts.tombstones}  dedup pairs: ${counts.dedupPairs}`);
  console.log(`  matchers: ${counts.matchers}  items: ${counts.items}  edges: ${counts.edges}  provenance: ${counts.provenance}  engine dedup: ${counts.engineDedup}`);
  const familyLines = Object.entries(familyCounts).map(([k, v]) => `    ${k}: ${v}`);
  if (familyLines.length > 0) {
    console.log("  per family:");
    for (const line of familyLines) console.log(line);
  }
}

const CHILDREN: Subcommand[] = [exportCmd, importCmd, statusCmd];

export const userModel: Subcommand = {
  name: "user-model",
  summary: "Export, import, or inspect the portable user-model bundle",
  usage: () => ({ synopsis: "thatch user-model <sub>", flags: [] }),
  children: CHILDREN,
  async run(args, ctx) {
    const [sub, ...rest] = args;
    const child = sub && !flagShaped(sub) ? CHILDREN.find((c) => c.name === sub) : undefined;
    if (!child) printCommandHelp(userModel);
    await child.run(rest, ctx);
  },
};
