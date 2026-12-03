import { $ } from "bun";
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registerUseCase, type UseCase, type QaContext } from "../runner";
import { ThatchDB } from "../../../src/db";
import { readOpenTabSessions } from "../../../src/tab-state";

/**
 * UC-157: Chat broadcast skips parented sub-agent corpses.
 *
 * Automatable: the parented gate is a pure CLI write over controlled DBs.
 * Seeds a registered Task-tool sub-agent corpse (opencode.db session_v2
 * marks its session parented) beside a top-level control with an open tab,
 * then runs the CLI broadcast. The corpse must get NO inbox row and be
 * reported under the new per-project "sub-agent" skip reason - a parented
 * session has no chat tool surface, so mail to it queues and re-nudges
 * forever, never read (the broadcast-wake-gap bug). The control receives
 * normally, pinning that the gate narrows the audience exactly to the
 * parented class. Also pins that the fixture-schema-version tolerance goes
 * the right way: the fixture's session_v2 carries the real parent_id
 * column, so the consult verifies instead of failing open.
 */

const useCase: UseCase = {
  name: "UC-157-broadcast-parented-skip",
  preconditions: [
    "- Bun on PATH (the test runs the repo binary directly)",
    "- A DB with a registered parented corpse and a top-level control",
  ].join("\n"),
  steps: [
    "1. Seed a DB: a top-level session with an open tab (the control) and a Task-tool sub-agent corpse (fresh heartbeat, no tab), plus a tabs.json fixture opening only the control's tab, and an opencode.db fixture whose session_v2 table marks the corpse's session parented (parent_id set) - the real schema shape, so the consult verifies.",
    "2. Run `thatch chat broadcast <msg>` and verify: the control receives (named open-tab line); the corpse gets NO inbox row and is skipped with the per-project 'sub-agent' line (not the closed-tab or stale buckets).",
    "3. Query the DB: the corpse has zero unread rows; the control has one unread broadcast row from the 'cli' sentinel.",
    "4. Run `thatch chat broadcast <msg> --closed` and verify the corpse is STILL skipped as sub-agent - the gate sits before the stale/fresh split, so widening the audience cannot re-admit a session that can never read.",
  ].join("\n"),
  expected: [
    "- The parented corpse receives no mail under any audience flag: the fan-out's parented consult (opencode.db parent_id) skips it before the stale/fresh split, with the reported reason 'sub-agent' rendered as a per-project count line.",
    "- The top-level control (no parent link) receives normally - the gate narrows exactly to the parented class; thatch_session_tab subordinates are top-level by construction and unaffected.",
    "- Delivered rows are sentinel-sent ('cli') with via_broadcast 1; the corpse's unread count stays zero after every broadcast.",
  ].join("\n"),

  async run(ctx: QaContext) {
    const bin = `${ctx.repoRoot}/bin/thatch.ts`;

    // Deterministic sender identity (same pattern as uc-128).
    const gitConfig = join(ctx.dir, "gitconfig");
    writeFileSync(gitConfig, "[user]\n\tname = Fence Holler\n");
    // The host session database fixture with the REAL schema shape: the
    // corpse's session_v2 row carries a parent_id (a Task-tool child); the
    // control's row has none. The column must exist for the consult to
    // verify - a fixture missing it would throw inside the consult, fail
    // open, and silently test nothing.
    const hostDb = join(ctx.dir, "opencode.db");
    const odb = new Database(hostDb);
    odb.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT NOT NULL, parent_id TEXT)");
    odb.run("INSERT INTO session_v2 (id, directory, parent_id) VALUES ('ses_control', '/sandbox/project', NULL)");
    odb.run(
      "INSERT INTO session_v2 (id, directory, parent_id) VALUES ('ses_lens_corpse', '/sandbox/project', 'ses_the_parent')",
    );
    odb.close();
    const env = { ...ctx.env, GIT_CONFIG_GLOBAL: gitConfig, OPENCODE_DB: hostDb };
    const run = (args: string[]) => $`bun ${bin} ${args}`.env(env).cwd(ctx.dir).quiet().nothrow();

    // Open-tab fixture: only the control has a tab (OPEN); the corpse has
    // none - and would read RECENT even in the hosted-corpse shape.
    const stateRoot = join(ctx.env.XDG_STATE_HOME, "opencode");
    mkdirSync(join(stateRoot, "latest", "tui"), { recursive: true });
    writeFileSync(
      join(stateRoot, "latest", "tui", "tabs.json"),
      JSON.stringify({
        global: { tabs: [], unread: {} },
        cwd: {
          "/sandbox/project": {
            tabs: [{ sessionID: "ses_control", title: "plan refinement" }],
            unread: {},
          },
        },
      }),
    );

    const seeded = new ThatchDB(ctx.env.THATCH_DB_PATH, {
      chatOpenTabs: () => readOpenTabSessions(stateRoot),
    });
    try {
      const control = seeded.registerChatSession("ses_control", "acme/alpha-proj", null, "opencode", "control");
      const corpse = seeded.registerChatSession("ses_lens_corpse", "acme/alpha-proj", null, "opencode", "lenscorpse");
      if (!control.ok || !corpse.ok) throw new Error(`seed failed: ${JSON.stringify({ control, corpse })}`);

      // Default audience: the control (open tab) receives; the corpse is
      // skipped as sub-agent - a per-project count line naming the reason.
      const first = await run(["chat", "broadcast", "intake desk note"]);
      if (first.exitCode !== 0) throw new Error(`broadcast failed (${first.exitCode}): ${first.stderr.toString()}`);
      const out1 = first.stdout.toString();
      if (!out1.includes("control-00001")) throw new Error(`control not delivered:\n${out1}`);
      if (!/sub-agent session/.test(out1)) throw new Error(`no sub-agent skip line:\n${out1}`);
      if (/lenscorpse-00001.*\n/.test(out1.split("recipients:")[1]?.split("\n")[0] ?? "")) {
        throw new Error(`corpse named as recipient:\n${out1}`);
      }
      if (seeded.unreadChatCount("ses_lens_corpse") !== 0) throw new Error("corpse received mail");
      const controlRows = new Database(ctx.env.THATCH_DB_PATH)
        .query("SELECT from_session, via_broadcast, read_at, delivered_at FROM chat_messages WHERE to_session = 'ses_control'")
        .all() as any[];
      if (controlRows.length !== 1) throw new Error(`control row count ${controlRows.length}`);
      if (controlRows[0].from_session !== "cli" || controlRows[0].via_broadcast !== 1) {
        throw new Error(`control row not sentinel broadcast: ${JSON.stringify(controlRows[0])}`);
      }

      // --closed widens the audience to closed fresh rows; the parented
      // gate sits BEFORE that split, so the corpse is still excluded and
      // still reported under its own reason.
      const second = await run(["chat", "broadcast", "second note", "--closed"]);
      if (second.exitCode !== 0) throw new Error(`broadcast --closed failed (${second.exitCode}): ${second.stderr.toString()}`);
      const out2 = second.stdout.toString();
      if (!/sub-agent session/.test(out2)) throw new Error(`no sub-agent skip line under --closed:\n${out2}`);
      if (seeded.unreadChatCount("ses_lens_corpse") !== 0) throw new Error("corpse received mail under --closed");
    } finally {
      seeded.close();
    }
    return "PASS";
  },
};

registerUseCase(useCase);
