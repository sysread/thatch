import { $ } from "bun";
import { registerUseCase, type UseCase, type QaContext } from "../runner";

/**
 * UC-171: Doctor report (`thatch doctor report`).
 *
 * Automatable: yes - the report is a read-only CLI over file state and the
 * DB, with the environment fact sheet layered over the same checks as
 * UC-145. Runs the real CLI in the fixture environment and asserts the
 * fact sheet's shape: findings first, then the environment facts, the
 * allowlisted config projection (notifications only, no file footer), and
 * the THATCH_* knobs - with the fixture home shortened to ~ everywhere it
 * appears. `spawnsOpencode: false` - no opencode binary is needed.
 */

const useCase: UseCase = {
  name: "UC-171-doctor-report",
  preconditions: [
    "- Bun on PATH (the test runs the repo binary directly)",
    "- A fixture environment (HOME, XDG_CONFIG_HOME, CLAUDE_CONFIG_DIR, THATCH_DB_PATH all fixture-scoped)",
  ].join("\n"),
  steps: [
    "1. Run `thatch doctor report` in a clean fixture: expect the findings block (verdict tags + summary) followed by the environment block (thatch version, os, runtime, install shape, db), the allowlisted config projection, and the knobs table.",
    "2. Assert privacy posture: the fixture home path appears nowhere in the output; the notifications section renders; no `file:` footer; no non-allowlisted config section (chat/alerts/locutus).",
    "3. Set THATCH_NO_NOTIFY=1 and THATCH_MODEL=x, re-run: expect the knobs table to show both call-time values (the knobs are read at call time).",
    "4. Run `thatch doctor bogus` (an unmatched child): expect the namespace convention - the full doctor help page to stderr, exit 1.",
    "5. Run bare `thatch doctor`: expect it unchanged (the classic check, exit 0, summary line) - the namespace conversion must not have disturbed it.",
  ].join("\n"),
  expected: [
    "- The report prints findings first (verdict tags, `summary:` line), then `environment` (thatch version, os, runtime, install shape, db, provenance), then `config (allowlisted sections)`, then `knobs (THATCH_* environment)`.",
    "- Privacy: no fixture-home absolute path anywhere; `notifications` present; no `file:` footer; no chat/alerts/locutus section text.",
    "- Call-time knobs: THATCH_NO_NOTIFY and THATCH_MODEL values reflect the run's environment.",
    "- Unknown child: help page to stderr, exit 1.",
    "- Bare `thatch doctor` unchanged: exit 0, verdict lines, summary line.",
  ].join("\n"),
  spawnsOpencode: false,

  async run(ctx: QaContext) {
    const bin = `${ctx.repoRoot}/bin/thatch.ts`;
    const run = (script: string[]) =>
      $`bun ${bin} ${script}`.env(ctx.env).cwd(ctx.dir).quiet().nothrow();

    // --- Step 1: the report's shape ---

    const r1 = await run(["doctor", "report"]);
    const out1 = r1.stdout.toString();
    if (r1.exitCode !== 0) {
      console.log(`  FAIL: doctor report exited ${r1.exitCode} (expected 0):\n${out1}\n${r1.stderr.toString()}`);
      return "FAIL";
    }
    for (const marker of ["summary: 0 fail", "environment", "thatch version:", "os:", "runtime:", "install shape:", "db:", "config (allowlisted sections)", "knobs (THATCH_* environment)"]) {
      if (!out1.includes(marker)) {
        console.log(`  FAIL: report output missing "${marker}":\n${out1}`);
        return "FAIL";
      }
    }

    // --- Step 2: the privacy posture ---

    const home = ctx.env.HOME!;
    if (out1.includes(home)) {
      console.log(`  FAIL: the fixture home path leaked into the report output`);
      return "FAIL";
    }
    if (!out1.includes("notifications")) {
      console.log(`  FAIL: the notifications projection is missing:\n${out1}`);
      return "FAIL";
    }
    if (/^file: /m.test(out1)) {
      console.log(`  FAIL: the config projection printed a file footer:\n${out1}`);
      return "FAIL";
    }
    for (const section of ["chat:", "alerts:", "locutus:"]) {
      if (out1.includes(section)) {
        console.log(`  FAIL: non-allowlisted section text "${section}" appeared:\n${out1}`);
        return "FAIL";
      }
    }

    // --- Step 3: knobs render call-time values ---

    const r2 = await $`bun ${bin} doctor report`.env({ ...ctx.env, THATCH_NO_NOTIFY: "1", THATCH_MODEL: "test-model-x" }).cwd(ctx.dir).quiet().nothrow();
    const out2 = r2.stdout.toString();
    if (r2.exitCode !== 0 || !out2.includes("THATCH_NO_NOTIFY") || !out2.includes("test-model-x")) {
      console.log(`  FAIL: the knobs table did not reflect call-time env:\n${out2}\n${r2.stderr.toString()}`);
      return "FAIL";
    }

    // --- Step 4: an unknown child gets the namespace help page ---

    const r3 = await run(["doctor", "bogus"]);
    if (r3.exitCode !== 1 || !r3.stderr.toString().includes("report")) {
      console.log(`  FAIL: 'doctor bogus' did not print the doctor help to stderr with exit 1 (exit ${r3.exitCode}):\n${r3.stderr.toString()}`);
      return "FAIL";
    }

    // --- Step 5: bare doctor is unchanged ---

    const r4 = await run(["doctor"]);
    const out4 = r4.stdout.toString();
    if (r4.exitCode !== 0 || !out4.includes("summary: 0 fail") || out4.includes("environment")) {
      console.log(`  FAIL: bare 'thatch doctor' changed (exit ${r4.exitCode}):\n${out4}`);
      return "FAIL";
    }

    return "PASS";
  },
};

registerUseCase(useCase);
