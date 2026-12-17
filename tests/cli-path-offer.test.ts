import { describe, test, expect, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDirOnPath, isRootOwned, offerCliPathLink, type CliPathOfferDeps, type CliPathOfferResult } from "../src/cli-bin";

// The PATH-link offer core is fully dependency-injected (ask/say/verify/
// whichThatch/rootOwned, plus pathEnv and home as plain parameters), so
// every test runs without a terminal and never touches the real config:
// the "stable link", the suggested default roots, and the PATH string all
// live inside a temp dir.

let root = "";

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

function newRoot(): string {
  root = mkdtempSync(join(tmpdir(), "thatch-cli-offer-"));
  return root;
}

/** An executable launcher standing in for the stable symlink's target. */
function makeStable(dir: string): string {
  const stable = join(dir, "config", "thatch", "bin", "thatch");
  mkdirSync(join(stable, ".."), { recursive: true });
  writeFileSync(stable, "#!/bin/sh\n# thatch launcher\n");
  chmodSync(stable, 0o755);
  return stable;
}

interface OfferRun {
  result: CliPathOfferResult;
  lines: string[];
  asked: string[];
  verified: string[];
}

/**
 * Builds the offer's deps against the temp dir: `answers` are consumed in
 * order by the ask recorder, say lines and verified paths are recorded,
 * and whichThatch is scriptable. rootOwned stays the real isRootOwned -
 * every fixture path is user-owned, so the refusal tests inject a stub
 * through deps directly.
 */
function makeOffer(dir: string, answers: string[], opts: { which?: string | null } = {}) {
  const stable = makeStable(dir);
  const home = join(dir, "home");
  const lines: string[] = [];
  const asked: string[] = [];
  const verified: string[] = [];
  const queue = [...answers];
  const deps: CliPathOfferDeps = {
    stableLink: stable,
    pathEnv: "/usr/bin:/bin",
    home,
    whichThatch: () => (opts.which === undefined ? null : opts.which),
    rootOwned: isRootOwned,
    ask: async (prompt) => {
      asked.push(prompt);
      return queue.shift() ?? "";
    },
    say: (line) => lines.push(line),
    verify: (linkPath) => {
      verified.push(linkPath);
      return "1.2.3";
    },
  };
  return {
    deps,
    stable,
    home,
    lines,
    asked,
    verified,
    run: async (): Promise<OfferRun> => ({
      result: await offerCliPathLink(deps),
      lines,
      asked,
      verified,
    }),
  };
}

describe("isDirOnPath", () => {
  test("matches an exact entry and a resolved-equivalent entry", () => {
    expect(isDirOnPath("/usr/bin", "/usr/bin:/bin")).toBe(true);
    expect(isDirOnPath("/usr/bin/", "/usr/bin:/bin")).toBe(true);
    expect(isDirOnPath("/usr/./bin", "/usr/bin:/bin")).toBe(true);
  });

  test("does not match a missing entry or an empty segment", () => {
    expect(isDirOnPath("/usr/local/bin", "/usr/bin:/bin")).toBe(false);
    expect(isDirOnPath("bin", "/usr/bin::/bin")).toBe(false);
  });
});

describe("isRootOwned", () => {
  test("a missing directory and a user-owned directory are not root-owned", () => {
    const dir = newRoot();
    const missing = join(dir, "nope");
    expect(isRootOwned(missing)).toBe(false);
    mkdirSync(missing, { recursive: true });
    expect(isRootOwned(missing)).toBe(false);
  });
});

describe("offerCliPathLink", () => {
  test("skips with a note when thatch is already on PATH (never clobbers an install)", async () => {
    const dir = newRoot();
    const offer = makeOffer(dir, [], { which: "/usr/local/bin/thatch" });
    const { result, lines, asked } = await offer.run();
    expect(result).toBe("existing");
    expect(asked).toEqual([]);
    expect(lines.join("\n")).toContain("/usr/local/bin/thatch");
  });

  test("skips with a note when no stable link exists yet", async () => {
    const dir = newRoot();
    const offer = makeOffer(dir, ["y"]);
    offer.deps.stableLink = join(dir, "missing", "thatch");
    const { result, lines, asked } = await offer.run();
    expect(result).toBe("no-stable");
    expect(asked).toEqual([]);
    expect(lines.join("\n")).toContain("first load");
  });

  test("a declined offer does nothing", async () => {
    const dir = newRoot();
    const offer = makeOffer(dir, ["n"]);
    const { result, verified } = await offer.run();
    expect(result).toBe("declined");
    expect(verified).toEqual([]);
    expect(existsSync(join(offer.home, "bin"))).toBe(false);
  });

  test("empty answers take the yes and the $HOME/bin default, created on demand", async () => {
    const dir = newRoot();
    const offer = makeOffer(dir, ["", ""]);
    const { result, lines, verified } = await offer.run();
    const linkPath = join(offer.home, "bin", "thatch");
    expect(result).toBe("linked");
    expect(existsSync(join(offer.home, "bin"))).toBe(true);
    expect(readlinkSync(linkPath)).toBe(offer.stable);
    expect(verified).toEqual([linkPath]);
    expect(lines.join("\n")).toContain("thatch 1.2.3");
  });

  test("a ~-spelled second default links into $HOME/.local/bin", async () => {
    const dir = newRoot();
    const offer = makeOffer(dir, ["y", "~/.local/bin"]);
    const { result } = await offer.run();
    const linkPath = join(offer.home, ".local", "bin", "thatch");
    expect(result).toBe("linked");
    expect(readlinkSync(linkPath)).toBe(offer.stable);
  });

  test("a directory missing from PATH still links, with the export line shown", async () => {
    const dir = newRoot();
    const offer = makeOffer(dir, ["y", join(dir, "chosen")]);
    const { result, lines } = await offer.run();
    expect(result).toBe("linked");
    expect(lines.join("\n")).toContain(`${join(dir, "chosen")} is not on your PATH`);
    expect(lines.join("\n")).toContain(`export PATH="${join(dir, "chosen")}:$PATH"`);
  });

  test("a directory already on PATH skips the export guidance", async () => {
    const dir = newRoot();
    const chosen = join(dir, "chosen");
    const offer = makeOffer(dir, ["y", chosen]);
    offer.deps.pathEnv = `/usr/bin:${chosen}`;
    const { result, lines } = await offer.run();
    expect(result).toBe("linked");
    expect(lines.join("\n")).not.toContain("not on your PATH");
  });

  test("refuses to overwrite an existing <dir>/thatch entry", async () => {
    const dir = newRoot();
    const chosen = join(dir, "chosen");
    mkdirSync(chosen, { recursive: true });
    writeFileSync(join(chosen, "thatch"), "an existing entry");
    const offer = makeOffer(dir, ["y", chosen]);
    const { result, verified } = await offer.run();
    expect(result).toBe("refused");
    expect(verified).toEqual([]);
  });

  test("refuses a root-owned directory", async () => {
    const dir = newRoot();
    const offer = makeOffer(dir, ["y", join(dir, "rooty")]);
    offer.deps.rootOwned = (path) => path === join(dir, "rooty");
    const { result, verified } = await offer.run();
    expect(result).toBe("refused");
    expect(verified).toEqual([]);
    expect(existsSync(join(dir, "rooty"))).toBe(false);
  });

  test("a failed --version reports the warning and the runtime prerequisites", async () => {
    const dir = newRoot();
    const offer = makeOffer(dir, ["y", ""]);
    offer.deps.verify = () => null;
    const { result, lines } = await offer.run();
    expect(result).toBe("verify-failed");
    expect(lines.join("\n")).toContain("--version failed");
    expect(lines.join("\n")).toContain("node >= 22.13");
  });
});
