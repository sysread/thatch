/**
 * Unit tests for tests/helpers/env.ts - the spawn-env shaping helpers.
 * The dropUndefinedEnv contract pins the undefined-env debris class: Bun
 * stringifies undefined env values to the literal "undefined" (Node drops
 * them), so any env object carrying a JS undefined value must be filtered
 * before a spawn (a child reading XDG_CONFIG_HOME="undefined" derives
 * relative junk paths from it).
 */
import { describe, expect, test } from "bun:test";
import { dropUndefinedEnv } from "./env";

describe("dropUndefinedEnv", () => {
  test("drops undefined-valued keys and keeps string values", () => {
    const out = dropUndefinedEnv({
      KEEP: "1",
      DROP_ME: undefined,
      KEEP_EMPTY: "",
      ALSO_KEEP: "undefined",
    });
    expect(Object.keys(out).sort()).toEqual(["ALSO_KEEP", "KEEP", "KEEP_EMPTY"]);
  });

  test("keeps an empty-string value (a legitimate env assignment, not an unset)", () => {
    const out = dropUndefinedEnv({ X: "" });
    expect(out).toEqual({ X: "" });
  });

  test("a spawned child never sees a stringified undefined through the filtered env", () => {
    const env = dropUndefinedEnv({ HOME: "/tmp", XDG_CONFIG_HOME: undefined });
    const proc = Bun.spawnSync([process.execPath, "-e", 'console.log(process.env.XDG_CONFIG_HOME === undefined)'], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.stdout.toString().trim()).toBe("true");
  });
});
