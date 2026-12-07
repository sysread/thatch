import { describe, test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Pin for the concurrent-run fixture wipe (reproduced 2026-11-05 by
 * overlapping two `bin/qa-run` invocations): the runner used to share
 * /tmp/thatch-qa and $TMPDIR/thatch-qa-master across processes, so the
 * second run's master setup (rmSync of both roots) deleted the first
 * run's LIVE fixtures mid-test. That surfaced as "SQLiteError: disk I/O
 * error" in UC-100's serve, exit-1 saves in UC-131, and empty CLI output
 * in UC-132/130 - the week's qa-auto flake family. The runner now scopes
 * its roots per process (RUN_ID).
 *
 * Both phases run in real subprocesses because the isolation contract is
 * BETWEEN processes: two fresh runner imports must get disjoint roots,
 * and one run's ensureMaster must not delete another run's fixtures.
 *
 * The victim does not guess how long the attacker needs: the attacker
 * touches a marker when its master setup is done, and the victim holds
 * its fixture live until the marker appears. The fixture therefore covers
 * the attacker's ENTIRE setup window, and the test's wall time is the
 * master-build time rather than a fixed sleep plus that time.
 *
 * The timeout is generous on purpose. The master build (git archive plus
 * tar of the whole repo, twice, concurrently) runs while the rest of the
 * suite is also spawning subprocesses: observed ~5s per build idle and
 * ~50s under a loaded parallel run (the 2026-12-04 and 2026-12-07
 * timeouts at 60s were the builds, not the wait). CI has never failed
 * this test; the loaded-machine case is the one the budget must cover.
 */

const RUNNER = join(import.meta.dir, "qa", "runner.ts");

const VICTIM_SCRIPT = `
const marker = process.env.ATTACKER_MARKER;
const r = await import(${JSON.stringify(RUNNER)});
const fs = require("fs");
await r.ensureMaster();
const { qaRoot } = r.qaPaths();
const ctx = await r.createFixture("pin-isolation-victim");
const sentinel = require("path").join(ctx.dir, "victim-sentinel.txt");
await Bun.write(sentinel, "live");
// Synchronous write to fd 1: process.stdout pipes lose buffered data when
// the process exits (process.exit races the flush).
fs.writeSync(1, JSON.stringify({ qaRoot }) + "\\n");
// Hold the fixture live until the attacker's master setup has finished,
// then verify this run's fixture still exists.
const deadline = Date.now() + 150_000;
while (!fs.existsSync(marker)) {
  if (Date.now() > deadline) {
    fs.writeSync(2, "ATTACKER MARKER NEVER APPEARED: the concurrent run never finished its master setup\\n");
    process.exit(2);
  }
  await new Promise((res) => setTimeout(res, 250));
}
if (!fs.existsSync(sentinel)) {
  fs.writeSync(2, "VICTIM FIXTURE WIPED by the concurrent run's master setup\\n");
  process.exitCode = 1;
} else {
  process.exitCode = 0;
}
`;

const ATTACKER_SCRIPT = `
const r = await import(${JSON.stringify(RUNNER)});
await r.ensureMaster();
require("fs").writeSync(1, JSON.stringify(r.qaPaths()) + "\\n");
// Signal the victim: from this point my master setup is over and can no
// longer touch another run's fixtures.
require("fs").writeFileSync(process.env.ATTACKER_MARKER, "done");
process.exitCode = 0;
`;

async function runScript(
  script: string,
  env: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  // The runner's own runtime, never a PATH-resolved bun (an ambient
  // ~/.bun/bin can shadow mise's pinned one).
  const proc = Bun.spawn([process.execPath, "-e", script], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, stdout, stderr };
}

describe("qa runner concurrent-run isolation", () => {
  // Budget: two concurrent master builds under full-suite load (~50s
  // observed, ~5s idle each) plus process boot; the marker handshake
  // removed the old fixed 10s sleep, so build time is the whole cost.
  // 180s covers the loaded case with margin.
  test("two concurrent runner processes get disjoint roots and one run's setup never deletes the other's fixtures", async () => {
    const started = Date.now();
    const markerDir = mkdtempSync(join(tmpdir(), "thatch-isolation-"));
    const marker = join(markerDir, "attacker-done");
    try {
      const [victim, attacker] = await Promise.all([
        runScript(VICTIM_SCRIPT, { ATTACKER_MARKER: marker }),
        runScript(ATTACKER_SCRIPT, { ATTACKER_MARKER: marker }),
      ]);

      if (victim.code !== 0 || attacker.code !== 0) {
        writeFileSync(
          "/tmp/thatch-pin-debug.log",
          `elapsed=${Date.now() - started}ms\nVICTIM code=${victim.code}\nVICTIM OUT: ${victim.stdout}\nVICTIM ERR: ${victim.stderr}\nATTACKER code=${attacker.code}\nATTACKER OUT: ${attacker.stdout}\nATTACKER ERR: ${attacker.stderr}`,
        );
      }

      const victimRoots = (() => {
        try {
          return JSON.parse(victim.stdout.trim().split("\n").filter((l) => l.startsWith("{")).pop() ?? "{}");
        } catch {
          return {};
        }
      })();
      const attackerRoots = (() => {
        try {
          return JSON.parse(attacker.stdout.trim().split("\n").filter((l) => l.startsWith("{")).pop() ?? "{}");
        } catch {
          return {};
        }
      })();

      // Both subprocesses must have completed their runner setup.
      expect(victimRoots.qaRoot).toBeTruthy();
      expect(attackerRoots.qaRoot).toBeTruthy();

      // The core isolation contract: disjoint run roots.
      expect(victimRoots.qaRoot).not.toBe(attackerRoots.qaRoot);
      expect(victimRoots.masterRoot).not.toBe(attackerRoots.masterRoot);

      // And the victim's fixture survived the attacker's master setup.
      expect(victim.code).toBe(0);
      if (victim.code !== 0) {
        console.log(`victim stderr: ${victim.stderr.slice(0, 500)}`);
        console.log(`attacker stderr: ${attacker.stderr.slice(0, 500)}`);
      }
    } finally {
      rmSync(markerDir, { recursive: true, force: true });
    }
  }, 180_000);
});
