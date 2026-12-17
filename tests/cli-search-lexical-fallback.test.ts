import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ThatchDB } from "../src/db";
import { search, remember } from "../src/cli/commands/memory";

/**
 * The degraded-mode contract for the CLI's embedding-backed commands: when
 * the embedding model fails to load (THATCH_MODEL=fail, the hermetic stand-in
 * for node >= 24's onnxruntime-web blob:-URL failure), `thatch search` warns
 * once on stderr and answers lexically, and `thatch remember` fails with a
 * clean one-line error instead of a raw stack. Nothing may crash.
 */

function captureStdout(fn: () => Promise<void>): Promise<{ lines: string[] }> {
  return (async () => {
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      await fn();
      return { lines };
    } finally {
      console.log = original;
    }
  })();
}

describe("CLI search lexical fallback", () => {
  let dir: string;
  let dbPath: string;
  let db: ThatchDB;
  let originalModel: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "thatch-cli-lexical-"));
    dbPath = join(dir, "test.db");
    db = new ThatchDB(dbPath);
    originalModel = process.env.THATCH_MODEL;
    process.env.THATCH_MODEL = "fail";
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
    if (originalModel === undefined) delete process.env.THATCH_MODEL;
    else process.env.THATCH_MODEL = originalModel;
  });

  function ctx(): Parameters<typeof search.run>[1] {
    return {
      db,
      dbPath,
      defaultStore: async () => "test-store",
    };
  }

  test("falls back to lexical matches with the one-line warning", async () => {
    db.remember("test-store", "Review flow", "# Review flow\n\nHow pull request review works", new Float32Array(384), "test-model");
    db.remember("test-store", "Unrelated", "# Unrelated\n\nSomething else", new Float32Array(384), "test-model");

    let warn: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      warn.push(args.map(String).join(" "));
    };
    let out: string[];
    try {
      const capture = await captureStdout(() => search.run(["review"], ctx()));
      out = capture.lines;
    } finally {
      console.error = originalError;
    }
    expect(warn.some((l) => l.includes("embedding model unavailable under this runtime; lexical search only"))).toBe(true);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain("[lexical] [test-store] Review flow");
  });

  test("lexical miss reports no matches plainly, exit-free", async () => {
    db.remember("test-store", "Unrelated", "# Unrelated\n\nSomething else", new Float32Array(384), "test-model");
    let warn: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      warn.push(args.map(String).join(" "));
    };
    try {
      await captureStdout(() => search.run(["zzz-not-there"], ctx()));
    } finally {
      console.error = originalError;
    }
    expect(warn.some((l) => l.includes("lexical search only"))).toBe(true);
  });

  test("remember fails with a clean one-line error and saves nothing", async () => {
    const errors: string[] = [];
    const originalError = console.error;
    const originalExit = process.exit;
    let exitCode: number | undefined;
    process.exit = ((code?: number) => {
      exitCode = code;
      throw new Error(`process exit ${code}`);
    }) as typeof process.exit;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    };
    try {
      await remember.run(["some content", "--label", "L"], {
        ...ctx(),
        // The write path imports tool-defs lazily; defaultStore is the only
        // context member it needs beyond db.
      } as Parameters<typeof remember.run>[1]);
    } catch {
      // the stubbed exit throws to stop the flow
    } finally {
      console.error = originalError;
      process.exit = originalExit;
    }
    expect(exitCode).toBe(1);
    // stderr carries "Loading embedding model..." then the one-line error.
    expect(errors).toHaveLength(2);
    expect(errors[1]).toContain("error: the memory was not saved");
    expect(errors[1]).not.toContain("\n");
    expect(db.listEntries("test-store")).toHaveLength(0);
  });
});
