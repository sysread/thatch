import { describe, test, expect, beforeEach } from "bun:test";
import { tombstones } from "../src/cli/commands/memory";
import type { ThatchDB } from "../src/db";

/**
 * The --clear tail-join (2026-12-14): a multi-word label printed unquoted
 * by an older [held] message arrives space-split at the CLI, and the naive
 * parse read token 2 as the store - the suggested recovery command failed
 * as typed. When the final token names a known store, everything before it
 * is the label; a multi-token tail naming no store is the whole label with
 * the store defaulting.
 */

let calls: Array<{ store: string; label: string }>;

beforeEach(() => {
  calls = [];
});

function ctx(defaultStore = "test-store"): Parameters<typeof tombstones.run>[1] {
  const fakeDb = {
    listStores: () => ["global", "test-store"],
    clearMemoryTombstones: (store: string, label: string) => {
      calls.push({ store, label });
      return 1;
    },
  } as unknown as ThatchDB;
  return {
    db: fakeDb,
    dbPath: "/tmp/thatch-tombstones-args.db",
    defaultStore: async () => defaultStore,
  } as Parameters<typeof tombstones.run>[1];
}

async function run(args: string[], defaultStore?: string): Promise<void> {
  await tombstones.run(args, ctx(defaultStore));
}

describe("tombstones --clear argument joining", () => {
  test("a space-split multi-word label with a known store last joins correctly", async () => {
    await run(["--clear", "recall", "candidates", "worktree", "global"]);
    expect(calls).toEqual([{ store: "global", label: "recall candidates worktree" }]);
  });

  test("a quoted two-token form (label, store) parses identically", async () => {
    await run(["--clear", "my label", "test-store"]);
    expect(calls).toEqual([{ store: "test-store", label: "my label" }]);
  });

  test("a multi-word label with no store token joins and defaults the store", async () => {
    await run(["--clear", "multi", "word", "label"]);
    expect(calls).toEqual([{ store: "test-store", label: "multi word label" }]);
  });

  test("a single token stays a bare label with the default store", async () => {
    await run(["--clear", "Named"]);
    expect(calls).toEqual([{ store: "test-store", label: "Named" }]);
  });
});
