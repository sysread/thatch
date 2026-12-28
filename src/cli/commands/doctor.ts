/**
 * The doctor command: a namespace over src/doctor.ts's check engine and
 * report collector. `thatch doctor` (bare) runs the checks and renders the
 * findings; `thatch doctor report` prints the full fact sheet the
 * report-filing skills paste into an issue's ENVIRONMENT section. Output is
 * the command's product, so it goes to stdout - pipeable and greppable;
 * verdict tags take color only on a terminal without NO_COLOR (the chat
 * roster's rule). Exit code 1 only when a check failed (warnings do not
 * fail the run).
 */
import { homedir } from "node:os";
import { collectDoctorFindings, collectDoctorReport, doctorExitCode, type DoctorFinding, type DoctorReport, type DoctorSection } from "../../doctor";
import { projectDir } from "../context";
import { printCommandHelp } from "../help";
import type { Subcommand } from "../types";

const SECTION_ORDER: DoctorSection[] = ["common", "opencode", "claude", "cursor"];

/** The verdict tag, colored on a terminal; plain everywhere else. */
function renderVerdict(verdict: DoctorFinding["verdict"], colored: boolean): string {
  const plain = `[${verdict}]`;
  if (!colored) return plain;
  const code = verdict === "pass" ? "32" : verdict === "warn" ? "33" : verdict === "fail" ? "31" : "36";
  return `\x1b[${code}m${plain}\x1b[0m`;
}

/** Prints the findings grouped by section, then a one-line summary. */
export function printDoctorFindings(findings: DoctorFinding[]): void {
  const colored = process.stdout.isTTY === true && !process.env.NO_COLOR;
  for (const section of SECTION_ORDER) {
    const rows = findings.filter((f) => f.section === section);
    if (rows.length === 0) continue;
    console.log(section);
    for (const f of rows) {
      console.log(`  ${renderVerdict(f.verdict, colored)} ${f.check}: ${f.detail}`);
      if (f.fix) console.log(`      fix: ${f.fix}`);
    }
  }
  const fail = findings.filter((f) => f.verdict === "fail").length;
  const warn = findings.filter((f) => f.verdict === "warn").length;
  const pass = findings.filter((f) => f.verdict === "pass").length;
  const info = findings.filter((f) => f.verdict === "info").length;
  console.log(`summary: ${fail} fail, ${warn} warn, ${pass} pass, ${info} info`);
}

const indent = (text: string): string =>
  text
    .split("\n")
    .map((line) => (line ? `  ${line}` : line))
    .join("\n");

/** Prints the full report: findings first, then the environment fact sheet.
 *  The collector has already shortened the home directory; this renders as-is. */
export function printDoctorReport(report: DoctorReport): void {
  printDoctorFindings(report.findings);
  console.log("environment");
  console.log(`  thatch version: ${report.env.thatchVersion}`);
  console.log(`  os: ${report.env.os} (${report.env.arch})`);
  console.log(`  runtime: ${report.env.runtime}`);
  console.log(`  install shape: ${report.env.installShape}`);
  console.log(`  db: ${report.env.dbPath}`);
  console.log(`  project dir: ${report.env.projectDir}`);
  console.log(`  values reflect ${report.provenance}`);
  console.log("config (allowlisted sections)");
  console.log(indent(report.config));
  console.log("knobs (THATCH_* environment)");
  console.log(indent(report.knobs));
}

/** `thatch doctor report`: findings plus the environment fact sheet. The
 *  fact sheet is what the report-filing skills paste into an issue - the
 *  paste-target artifact, so every path arrives ~-shortened from the
 *  collector. */
const report: Subcommand = {
  name: "report",
  summary: "Print the full doctor report: findings plus the environment fact sheet",
  usage: () => ({
    synopsis: "thatch doctor report",
    flags: [],
    notes: [
      "Prints the check findings (same as bare thatch doctor) followed by the environment fact sheet: thatch version, OS and architecture, JS runtime, install shape, database path, the project directory the checks evaluated against, the notifications config section, and the THATCH_* environment knobs.",
      "The fact sheet is designed for pasting into a report: the user's home directory is shortened to ~ everywhere, and only allowlisted config sections appear. Nothing is posted anywhere by this command.",
      "Values reflect the process environment this command ran in; the thatch_doctor tool reports its host session's environment, and the difference can be the diagnosis (for example THATCH_NO_NOTIFY set in one and not the other).",
      "Always exits 0: the output is the product, and the exit-code gate (a check failed) belongs to the bare thatch doctor.",
    ],
  }),
  async run(_args, ctx) {
    const report = await collectDoctorReport({
      db: ctx.db,
      dbPath: ctx.dbPath,
      projectDir: projectDir(),
      home: process.env.HOME ?? homedir(),
      surface: "thatch CLI (shell environment)",
    });
    printDoctorReport(report);
  },
};

export const doctor: Subcommand = {
  name: "doctor",
  summary: "Check environment setup for every host; `report` prints the full fact sheet",
  usage: () => ({
    synopsis: "thatch doctor | thatch doctor report",
    flags: [],
    notes: [
      "Bare form: checks the database and thatch's version, the opencode plugin install (including its dev shim), the shared embedding daemon, the Claude Code install (the plugin regime or the hooks regime, whichever owns it), and Cursor's standalone-server install. Every finding prints a pass/warn/fail/info verdict, and warn/fail findings name the fix.",
      "The doctor is advice only: it never modifies your install or configuration. Repairs go through thatch setup.",
      "Exit code 0 when no check fails, 1 when any check fails (warnings do not affect it) - THE BARE FORM ONLY: `thatch doctor report` always exits 0 (its output is the product). Color only on a terminal; when output is piped, or NO_COLOR is set, text is plain.",
      "Any argument that is not `report` - including stray flags - prints this help page to stderr and exits 1: the namespace refuses arguments it does not know loudly instead of silently ignoring them. (The pre-namespace leaf doctor ignored stray flags; scripts relying on that must drop them.)",
      "`thatch doctor report` adds the environment fact sheet (see the report page): the paste-target version of the same data.",
    ],
  }),
  // First leaf-to-namespace conversion in the registry's history: the bare
  // form keeps running the classic check (the session/chat convention of
  // printing help would break every existing invocation), and an unmatched
  // child gets the standard full help page, exit 1.
  children: [report],
  async run(args, ctx) {
    const [sub, ...rest] = args;
    if (sub === undefined) {
      const findings = await collectDoctorFindings({
        db: ctx.db,
        dbPath: ctx.dbPath,
        projectDir: projectDir(),
        home: process.env.HOME ?? homedir(),
      });
      printDoctorFindings(findings);
      // exitCode, not exit(): the dispatcher's finally still closes the db.
      process.exitCode = doctorExitCode(findings);
      return;
    }
    const child = this.children?.find((c) => c.name === sub);
    if (!child) printCommandHelp(doctor);
    await child.run(rest, ctx);
  },
};
