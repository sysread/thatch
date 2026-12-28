/**
 * Identity-drift detection and the upstream verification for it. The drift
 * LEDGER (which worktree directories changed their derived repo slug) lives
 * in the identity_drift table; this module owns the two things that are not
 * database mechanics: asking GitHub what a slug resolves to now, and
 * rendering the drift notice the session-start hygiene report shows.
 *
 * The resolver leans on GitHub's rename redirect: a renamed or transferred
 * repo answers `gh api repos/<old-slug>` with the CURRENT name (verified:
 * repos/docker/docker resolves to moby/moby). Git-level detection is a dead
 * end - the remote URL in .git/config never changes on a GitHub-side rename,
 * and over SSH there is no client-visible redirect at all - so the API is
 * the only automatic witness, and it only runs when the local ledger says a
 * slug actually changed.
 */
import { ghApiRunWithTimeout, ghAvailable, type GhRunner } from "./watchers";
import type { IdentityDriftRow } from "./db";


/** The upstream name a slug resolves to now. "renamed" is the only verdict
 *  that names a canonical replacement; "self" and "not-found" are
 *  definitive no-rename answers (the old repo still exists under its own
 *  name, or nothing answers for it - a non-GitHub host and a reclaimed name
 *  land here too, indistinguishably); "transport-failure" means the question
 *  went unanswered (no gh, no auth, timeout) and the row must stay
 *  retriable. */
export type UpstreamVerdict =
  | { kind: "renamed"; canonical: string }
  | { kind: "self" }
  | { kind: "not-found" }
  | { kind: "transport-failure" };

/** The default runner: gh over the house timeout wrapper, at the drift
 *  notice's latency budget (never the watcher poll's 15s default - this
 *  runs on the session-start path). NOTE: no `--jq` filter - the house
 *  runner JSON.parses stdout, and a jq-filtered response is a bare string,
 *  which is not valid JSON; the full repo body parses and the canonical
 *  name is read from it. */
const defaultGhRunner: GhRunner = (apiArgs: string[]) => ghApiRunWithTimeout(apiArgs, 2_000);

/**
 * Asks GitHub what the slug resolves to now. Only DEFINITIVE outcomes are
 * meant to be cached by callers; transport failures must leave the ledger
 * row unchecked so the next render retries. The 404 discrimination parses
 * gh's stderr, which is brittle across gh versions - so an unparseable
 * failure deliberately maps to transport-failure (retriable), never to a
 * definitive verdict: a misread auth failure must not freeze a row as
 * checked-and-unresolved forever. Both the runner and the availability
 * probe are injectable (tests stay hermetic; the default probe's
 * once-per-process cache bounds the MCP-host cost).
 */
export async function resolveUpstreamSlug(
  slug: string,
  deps?: { ghRun?: GhRunner; ghOk?: () => Promise<boolean> },
): Promise<UpstreamVerdict> {
  const ghOk = deps?.ghOk ?? ghAvailable;
  if (!(await ghOk())) return { kind: "transport-failure" };
  const ghRun = deps?.ghRun ?? defaultGhRunner;
  try {
    // gh api takes the path as ONE argument (the house runner's other
    // callers pass "/repos/o/r/pulls/7" the same way).
    const out = (await ghRun([`repos/${slug}`])) as { full_name?: string };
    const canonical = typeof out?.full_name === "string" ? out.full_name : null;
    if (!canonical) return { kind: "transport-failure" };
    return canonical === slug ? { kind: "self" } : { kind: "renamed", canonical };
  } catch (err: any) {
    const text = String(err?.message ?? err);
    if (/\b404\b|not found/i.test(text)) return { kind: "not-found" };
    return { kind: "transport-failure" };
  }
}

/**
 * The session-start drift notice, or null when the directory has no
 * un-dismissed drift row. Writes here are best-effort ledger maintenance
 * (verdict cache, deleted-path prune) riding the render pass; callers
 * already degrade a throwing report to a console error. One line, command
 * included, signal-only - nothing in this module ever runs the rename.
 */
/**
 * The identity-drift notice for this worktree, or null when the directory
 * has no un-dismissed drift row. One line, command included, signal-only -
 * nothing in this module ever runs the rename.
 */
export async function driftNotice(
  db: {
    getIdentityDriftByPaths(paths: string[]): DriftRow | null;
    setUpstreamVerdict(path: string, oldSlug: string, slug: string | null, checkedAt: number | null): void;
  },
  candidatePaths: string[],
  resolve: (slug: string) => Promise<UpstreamVerdict> = resolveUpstreamSlug,
): Promise<string | null> {
  const row = db.getIdentityDriftByPaths(candidatePaths);
  if (!row) return null;

  // One resolution per row, ever - and only definitive verdicts stick. The
  // old_slug passed to setUpstreamVerdict guards the write: a concurrent
  // different-pair detection that overwrote the row during the resolver's
  // await must not inherit this pair's verdict.
  if (row.upstream_checked_at == null) {
    const verdict = await resolve(row.old_slug);
    if (verdict.kind === "renamed") {
      db.setUpstreamVerdict(row.worktree_path, row.old_slug, verdict.canonical, Date.now());
      row.upstream_slug = verdict.canonical;
      row.upstream_checked_at = Date.now();
    } else if (verdict.kind === "self" || verdict.kind === "not-found") {
      db.setUpstreamVerdict(row.worktree_path, row.old_slug, null, Date.now());
      row.upstream_slug = null;
      row.upstream_checked_at = Date.now();
    }
    // transport-failure: the row stays unchecked; the next render retries.
  }

  if (row.upstream_slug && row.upstream_slug !== row.old_slug) {
    return `Project identity changed: ${row.old_slug} was renamed to ${row.upstream_slug} upstream. Run: thatch stores rename ${row.old_slug} ${row.upstream_slug}`;
  }
  return `Project identity changed from ${row.old_slug} to ${row.new_slug} for this directory. Run: thatch stores rename ${row.old_slug} ${row.new_slug} if the remote changed or was removed`;
}

/** Shape shared by the db accessors this module reads - structural, so
 *  tests can stub the whole surface. Aliased from the db layer's row type;
 *  kept as a local name so the signatures below read as the drift surface,
 *  not a db concern. */
export type DriftRow = IdentityDriftRow;

/** One line describing a row's upstream state - the shared vocabulary for
 *  the doctor's finding and the CLI's diagnosis mode (one owner for the
 *  three verdicts' wording; this module owns drift rendering). The stored
 *  encoding cannot distinguish "self" from "not-found" after the write
 *  (both are upstream_slug NULL + a checked stamp), so the third label
 *  says what IS true for both: the check found no upstream rename. */
export function upstreamStateLabel(row: Pick<DriftRow, "upstream_slug" | "upstream_checked_at">): string {
  if (row.upstream_checked_at == null) return "upstream unchecked";
  if (row.upstream_slug) return `upstream renamed to ${row.upstream_slug}`;
  return "upstream checked - no rename found";
}
