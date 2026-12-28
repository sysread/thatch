import type { ThatchDB } from "./db";
import { canonicalWorktreeKeys, listBranches, type RepoPathCache } from "./git";
import { existsSync } from "node:fs";
import { driftNotice } from "./repo-drift";

// A memory nothing recalls for two months should be consolidated or
// forgotten: the recall nudge renders at most 5 memories, so a stale
// corpus crowds fresh matches out of that list.
const STALE_DAYS = 60;

// How many pending prediction pairs the hygiene line names by id before
// falling back to a bare count. Past this the ids would crowd out the
// line; prediction_find_duplicates carries the full list either way.
const PREDICTION_PAIR_IDS_CAP = 5;

/**
 * Counts that give the agent standing cause to tend the store. Only non-zero
 * signals are reported; a healthy store stays silent. Shared by the opencode
 * plugin's session-start hook and the CLI's `thatch reminder` subcommand.
 * The optional cache lets listBranches fall back to the cached main checkout
 * when the worktree was deleted (refs are shared, so the branch list is
 * identical from either).
 */
export async function hygieneReport(
  db: ThatchDB,
  repo: string,
  worktree: string,
  repoCache?: RepoPathCache,
  drift?: { resolveUpstream?: (slug: string) => Promise<import("./repo-drift").UpstreamVerdict> },
): Promise<string | null> {
  // Every project session scans [repo, "global"] for nudges, so the
  // global store's debt is reported here too; the project-store check
  // alone would never see it. When repo detection itself fell back to
  // "global", the two are the same store; report it once. allSettled
  // keeps one store's failure from dropping the other's report (the
  // hygiene line is best-effort, like the tiers).
  const stores = repo === "global" ? ["global"] : [repo, "global"];
  const reports = await Promise.allSettled(
    stores.map((store) => storeReport(db, store, worktree, repoCache)),
  );
  // Identity drift is worktree-scoped, not store-scoped: one row per
  // directory whose derived repo slug changed. Its notice rides the same
  // session-start report, behind its own try/catch (a failed drift check
  // must not drop the store lines).
  let driftLine: string | null = null;
  try {
    driftLine = await driftReportLine(db, worktree, drift?.resolveUpstream);
  } catch (err) {
    console.error(`[thatch] identity-drift check failed: ${err}`);
  }
  // Silence reads as a clean scan, so the code must log a failed store
  // report: otherwise the failing store's debt goes unreported and the
  // remaining line looks healthy (the tiers' never-swallowed-failure
  // rule, applied per store).
  reports.forEach((r, i) => {
    if (r.status === "rejected") {
      console.error(`[thatch] hygiene report for ${stores[i]} failed: ${r.reason}`);
    }
  });
  const lines = reports
    .filter((r): r is PromiseFulfilledResult<string> => r.status === "fulfilled" && r.value !== null)
    .map((r) => r.value);
  if (driftLine) lines.push(driftLine);
  return lines.join("\n") || null;
}

/**
 * The identity-drift notice for this worktree, plus the ledger maintenance
 * that rides the render pass: rows for directories that no longer exist are
 * pruned (detection only fires on live resolution, so a row for a deleted
 * worktree would otherwise nag forever - any surviving checkout re-detects
 * its own row), and the current row's upstream verdict is resolved once and
 * cached (definitive verdicts only; transport failures stay retriable). A
 * surviving checkout whose cache row already carries the new slug
 * (detection fired before the prune) re-detects nothing - its row was
 * pruned while it was gone and no notice was due. This makes hygieneReport
 * a WRITER - both reminder call sites already
 * degrade a throwing report, and `thatch hygiene` wraps its render for the
 * same reason.
 */
async function driftReportLine(
  db: ThatchDB,
  worktree: string,
  resolveUpstream?: (slug: string) => Promise<import("./repo-drift").UpstreamVerdict>,
): Promise<string | null> {
  for (const row of db.listIdentityDrifts()) {
    if (!existsSync(row.worktree_path)) {
      db.identityDriftDelete(row.worktree_path);
    }
  }
  return driftNotice(db, canonicalWorktreeKeys(worktree), resolveUpstream);
}

async function storeReport(
  db: ThatchDB,
  store: string,
  worktree: string,
  repoCache: RepoPathCache | undefined,
): Promise<string | null> {
  const parts: string[] = [];

  const dupes = db.findDuplicates(store).length;
  if (dupes > 0) {
    parts.push(`${dupes} duplicate-candidate pair${dupes === 1 ? "" : "s"} pending review`);
  }

  const predDupes = db.findPredictionDuplicates(store);
  if (predDupes.length > 0) {
    const n = predDupes.length;
    let line = `${n} prediction duplicate pair${n === 1 ? "" : "s"} pending review`;
    // Naming the pair ids inline lets the verdict loop close without a
    // listing call (prediction_mark_checked takes these ids directly).
    if (n <= PREDICTION_PAIR_IDS_CAP) {
      line += `: ${predDupes.map((d) => `(${d.predictionA}, ${d.predictionB})`).join(", ")}`;
    }
    parts.push(line);
  }

  const cutoff = new Date(Date.now() - STALE_DAYS * 86_400_000).toISOString();
  const stale = db.staleEntryCount(store, cutoff);
  if (stale > 0) {
    parts.push(`${stale} memor${stale === 1 ? "y" : "ies"} neither updated nor recalled in ${STALE_DAYS}+ days`);
  }

  // Branch-scoped orphans are a per-repo concept - the global store has no
  // branch scoping to go stale against a checkout.
  if (store !== "global") {
    // listBranches returns [] outside a git repo, which would make every
    // branch-scoped memory look orphaned - skip the check in that case.
    const scoped = db.branchesInStore(store);
    if (scoped.length > 0) {
      const live = await listBranches(worktree, repoCache);
      if (live.length > 0) {
        const orphaned = scoped.filter((b) => !live.includes(b));
        const n = db.entryCountForBranches(store, orphaned);
        if (n > 0) {
          parts.push(`${n} memor${n === 1 ? "y" : "ies"} scoped to deleted branches (${orphaned.join(", ")})`);
        }
      }
    }
  }

  return parts.length > 0 ? `Store "${store}": ${parts.join("; ")}.` : null;
}
