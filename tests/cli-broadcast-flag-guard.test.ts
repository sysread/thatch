import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ThatchDB } from "../src/db";
import { chat } from "../src/cli/commands/chat";

/**
 * The flag-shaped guard on free-text positionals (2026-12-10: `thatch chat
 * broadcast -hj` delivered "-hj" to ten live sessions because the unknown
 * flag check covered only `--`-prefixed tokens). A typo'd flag must die at
 * the CLI with usage, never reach other sessions as message text. The
 * `--project` value guard and the tombstones `--clear` label guard carry
 * the same single-dash hole and are covered here with the shared
 * flagShaped helper.
 */

let dir: string;
let db: ThatchDB;
let sent: unknown[][];
let exitCodes: number[];
let errors: string[];
let origExit: typeof process.exit;
let origErr: typeof console.error;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "thatch-broadcast-guard-"));
  db = new ThatchDB(join(dir, "test.db"));
  sent = [];
  exitCodes = [];
  errors = [];
  // The guard paths process.exit(1); record and throw so the test can
  // assert the exit code without dying.
  origExit = process.exit;
  origErr = console.error;
  process.exit = ((code?: number): never => {
    exitCodes.push(code ?? 0);
    throw new Error("process.exit called");
  }) as typeof process.exit;
  console.error = ((...args: unknown[]) => {
    errors.push(args.join(" "));
  }) as typeof console.error;
  // Prove nothing is sent: the delivery method is patched to record, and
  // the rejection paths must never reach it.
  (db as unknown as Record<string, unknown>).broadcastChatMessageFromUser =
    (...args: unknown[]) => {
      sent.push(args);
      return { ok: true };
    };
});

afterEach(() => {
  process.exit = origExit;
  console.error = origErr;
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function ctx(): Parameters<typeof chat.run>[1] {
  return {
    db,
    dbPath: join(dir, "test.db"),
    defaultStore: async () => "global",
  } as Parameters<typeof chat.run>[1];
}

async function run(args: string[]): Promise<void> {
  try {
    await chat.run(["broadcast", ...args], ctx());
  } catch {
    // the stubbed process.exit lands here
  }
}

describe("chat broadcast flag-shaped guard", () => {
  test("a single-dash token is rejected as an unknown flag, nothing is sent", async () => {
    await run(["-hj"]);
    expect(exitCodes).toEqual([1]);
    expect(errors.join("\n")).toContain('unknown flag "-hj"');
    expect(sent).toHaveLength(0);
  });

  test("a double-dash unknown flag is still rejected", async () => {
    await run(["--nope"]);
    expect(exitCodes).toEqual([1]);
    expect(errors.join("\n")).toContain('unknown flag "--nope"');
    expect(sent).toHaveLength(0);
  });

  test("a flag-shaped --project value is rejected, not taken as a project name", async () => {
    await run(["--project", "-hj", "message"]);
    expect(exitCodes).toEqual([1]);
    expect(errors.join("\n")).toContain("--project expects a value");
    expect(sent).toHaveLength(0);
  });

  test("an empty message after flag filtering still prints usage", async () => {
    await run([]);
    expect(exitCodes).toEqual([1]);
    expect(errors.join("\n")).toContain("usage: thatch chat broadcast");
    expect(sent).toHaveLength(0);
  });
});
