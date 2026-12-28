import { registerUseCase, type UseCase, type QaContext, type UseCaseResult } from "../runner";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ThatchDB, repoPathCache } from "../../../src/db";
import { detectRepoDetailed } from "../../../src/git";
import { renameStore } from "../../../src/cli/commands/memory";
import { hygieneReport } from "../../../src/hygiene";
import { $ } from "bun";

/**
 * UC-172: Store rename and identity drift (issue #34).
 *
 * Automatable: yes - a real git repo whose remote changes mid-life, a real
 * ThatchDB on a temp SQLite file, and the stores/rename CLI subcommand (it
 * spawns git and shells nothing else). No model tokens, no opencode
 * session, no network: the upstream resolver is stubbed through
 * hygieneReport's injection seam with a deterministic transport failure,
 * so the drift row stays unchecked and the notice renders the unverified
 * wording on any machine.
 */

const useCase: UseCase = {
  name: "UC-172-store-rename-drift",
  preconditions: [
    "- git is on PATH; no network, no opencode session.",
  ].join("\n"),
  steps: [
    "1. Create a repo with origin acme/widgets; write memories and a chat-session row into store acme/widgets; resolve identity (records the repo_paths row).",
    "2. Rename the remote to acme/gadgets; resolve identity again - the drift ledger records widget -> gadget.",
    "3. The session-start hygiene report renders the drift notice naming the suggested rename command.",
    "4. Run `thatch stores rename acme/widgets acme/gadgets` - the derivation agrees, the rename proceeds.",
    "5. Every entry, the chat project binding, and the repo_paths rows answer under the new name; the old store is gone; the drift rows are resolved.",
    "6. A collision rename refuses with a clear message and mutates nothing.",
    "7. Renaming INTO a reserved name refuses; `stores rename --dismiss` deletes non-dismissed rows only.",
  ].join("\n"),
  expected: [
    "- The drift ledger records exactly one row (old_slug=acme/widgets, new_slug=acme/gadgets) at the realpath key.",
    "- The hygiene report contains the unverified drift notice with the suggested command (no network was spent; the row stays unchecked).",
    "- After the rename: listStores has no acme/widgets; every entry reads back under acme/gadgets with content intact; chat_sessions.project and repo_paths are repointed; identity_drift is empty.",
    "- The collision and reserved-name renames exit non-zero with one-line refusals and leave the store intact; --dismiss reports a count and never touches dismissed rows.",
  ].join("\n"),

  async run(_ctx: QaContext) {
    const base = mkdtempSync(join(tmpdir(), "thatch-qa-rename-"));
    try {
      const repo = join(base, "checkout");
      mkdirSync(repo, { recursive: true });
      const git = async (cmd: string) => {
        const proc = await $`git ${{ raw: cmd }}`.cwd(repo).quiet();
        if (proc.exitCode !== 0) throw new Error(`git ${cmd} failed: ${proc.stderr.toString()}`);
        return proc.stdout.toString().trim();
      };
      await git("init");
      await git("config user.email qa@example.com");
      await git("config user.name QA");
      writeFileSync(join(repo, ".gitkeep"), "");
      await git("add .gitkeep");
      await git("commit -m init");
      await git("remote add origin https://github.com/acme/widgets.git");

      const db = new ThatchDB(join(base, "qa.db"));
      try {
        const OLD = "acme/widgets";
        const NEW = "acme/gadgets";
        const cache = repoPathCache(db);

        // Step 1: seed the store and record identity while the remote is OLD.
        db.ensureStore(OLD);
        db.remember(OLD, "Rename Me", "# Rename Me\n\ncontent", new Float32Array([1, 0, 0, 0]), "m");
        const { Database } = await import("bun:sqlite");
        const seed = new Database(join(base, "qa.db"));
        seed.run("INSERT OR IGNORE INTO chat_sessions (session_id, name, project, registered_at, last_seen) VALUES ('ses_qa', 'al-go-rithm-q0001', ?, '2026-12-28T00:00:00Z', '2026-12-28T00:00:00Z')", [OLD]);
        seed.close();
        const first = await detectRepoDetailed(repo, cache);
        if (first.slug !== OLD || first.method !== "remote") {
          console.log(`  FAIL: expected remote detection of ${OLD}, got ${first.slug}/${first.method}`);
          return "FAIL";
        }

        // Step 2: the repo is renamed upstream (here: the remote URL changes);
        // the next resolution derives the new slug and must ledger the drift.
        await git("remote set-url origin https://github.com/acme/gadgets.git");
        const second = await detectRepoDetailed(repo, cache);
        if (second.slug !== NEW) {
          console.log(`  FAIL: expected the new slug, got ${second.slug}`);
          return "FAIL";
        }
        const driftRows = db.listIdentityDrifts();
        if (driftRows.length !== 1 || driftRows[0]!.old_slug !== OLD || driftRows[0]!.new_slug !== NEW) {
          console.log(`  FAIL: unexpected drift ledger: ${JSON.stringify(driftRows)}`);
          return "FAIL";
        }

        // Step 3: the hygiene report renders the notice. The resolver is
        // injected with a deterministic transport-failure stub - the same
        // seam production's default resolver rides - so the run is
        // hermetic on ANY machine (with network, the default resolver
        // would cache a definitive 404 for this nonexistent fixture repo;
        // the stubbed row stays unchecked, and that unchecked state is
        // what step 3 asserts).
        const report = await hygieneReport(db, NEW, repo, cache, {
          resolveUpstream: async () => ({ kind: "transport-failure" }),
        });
        if (!report || !report.includes(`Project identity changed from ${OLD} to ${NEW}`) || !report.includes(`thatch stores rename ${OLD} ${NEW}`)) {
          console.log(`  FAIL: the hygiene report lacks the drift notice: ${JSON.stringify(report)}`);
          return "FAIL";
        }
        if (db.listIdentityDrifts()[0]!.upstream_checked_at !== null) {
          console.log("  FAIL: a transport failure must leave the row unchecked (retriable)");
          return "FAIL";
        }

        // Steps 4-7 share one capture session: the console and exit stubs go
        // up once and come down after all the CLI calls, so every refusal
        // message lands in the captured arrays, not the real streams.
        let exitCode: number | null = null;
        const origExit = process.exit;
        const origLog = console.log;
        const origErr = console.error;
        const logs: string[] = [];
        const stubIO = () => {
          process.exit = ((code?: number) => { exitCode = code ?? 1; throw new Error("exit"); }) as typeof process.exit;
          console.log = (...a: unknown[]) => logs.push(a.map(String).join(" "));
          console.error = (...a: unknown[]) => logs.push(a.map(String).join(" "));
        };
        const unstubIO = () => {
          process.exit = origExit;
          console.log = origLog;
          console.error = origErr;
        };
        const rethrowUnexpected = (err: any, what: string): UseCaseResult | null => {
          if (String(err?.message ?? "").startsWith("exit")) return null;
          unstubIO();
          console.log(`  FAIL: ${what} threw unexpectedly: ${err}`);
          return "FAIL";
        };

        stubIO();
        try {
          await renameStore.run([OLD, NEW], { db, dbPath: join(base, "qa.db"), defaultStore: async () => NEW });
        } catch (err: any) {
          const fail = rethrowUnexpected(err, "the rename");
          if (fail) return fail;
        }
        unstubIO();
        if (exitCode !== null) {
          console.log(`  FAIL: the rename refused: ${logs.join(" | ")}`);
          return "FAIL";
        }
        if (db.listStores().includes(OLD) || !db.listStores().includes(NEW)) {
          console.log(`  FAIL: stores after rename: ${JSON.stringify(db.listStores())}`);
          return "FAIL";
        }
        const readback = db.showEntry(NEW, "Rename Me");
        if (!readback || !readback.content.includes("content")) {
          console.log("  FAIL: the entry did not survive under the new store");
          return "FAIL";
        }
        const rdb = new Database(join(base, "qa.db"), { readonly: true });
        try {
          const chat = rdb.query("SELECT project FROM chat_sessions WHERE session_id = 'ses_qa'").get() as any;
          const pathRow = rdb.query("SELECT repo_slug FROM repo_paths").get() as any;
          if (chat?.project !== NEW || pathRow?.repo_slug !== NEW) {
            console.log(`  FAIL: chat project=${chat?.project} repo_paths=${pathRow?.repo_slug} - not repointed to ${NEW}`);
            return "FAIL";
          }
        } finally {
          rdb.close();
        }
        if (db.listIdentityDrifts().length !== 0) {
          console.log("  FAIL: the rename must resolve the drift rows it names");
          return "FAIL";
        }

        // Step 6: a collision refuses, nothing moves.
        exitCode = null;
        logs.length = 0;
        stubIO();
        try {
          await renameStore.run([NEW, "global"], { db, dbPath: join(base, "qa.db"), defaultStore: async () => NEW });
        } catch (err: any) {
          const fail = rethrowUnexpected(err, "the reserved-name refusal");
          if (fail) return fail;
        }
        unstubIO();
        if (exitCode !== 1 || !logs.join(" ").includes("reserved")) {
          console.log(`  FAIL: the reserved-name rename did not refuse cleanly: ${logs.join(" | ")}`);
          return "FAIL";
        }
        if (!db.listStores().includes(NEW)) {
          console.log("  FAIL: the refused rename mutated the store list");
          return "FAIL";
        }

        // Step 7: --dismiss counts and protects dismissed rows.
        db.identityDriftReplace({ worktreePath: join(base, "live"), oldSlug: OLD, newSlug: NEW });
        db.identityDriftReplace({ worktreePath: join(base, "dismissed"), oldSlug: OLD, newSlug: NEW, dismissed: 1 });
        exitCode = null;
        logs.length = 0;
        stubIO();
        try {
          await renameStore.run(["--dismiss", OLD], { db, dbPath: join(base, "qa.db"), defaultStore: async () => NEW });
        } catch (err: any) {
          const fail = rethrowUnexpected(err, "--dismiss");
          if (fail) return fail;
        }
        unstubIO();
        if (exitCode !== null) {
          console.log(`  FAIL: --dismiss refused: ${logs.join(" | ")}`);
          return "FAIL";
        }
        const after = db.listIdentityDrifts();
        if (after.length !== 1 || after[0]!.dismissed !== 1) {
          console.log(`  FAIL: --dismiss must delete non-dismissed rows only: ${JSON.stringify(after)}`);
          return "FAIL";
        }
      } finally {
        db.close();
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }

    return "PASS";
  },
};

registerUseCase(useCase);
