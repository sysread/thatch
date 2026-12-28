import { describe, test, expect, beforeEach } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDaemonRunning, _resetForTesting, resetSpawnMemo, type ProbeResult, type SupervisorDeps } from "../../src/embed-daemon/supervisor";
import pkg from "../../package.json";

// The spawn unit tier: injected probe/spawn, _resetForTesting between
// cases (bun shares one process across all test files).

let spawnCalls: string[][];

function fakeDeps(over: Partial<Parameters<typeof ensureDaemonRunning>[0]> = {}) {
  const probes: ProbeResult[] = [];
  return {
    deps: {
      socketPath: "/tmp/fake-embed.sock",
      probe: async (): Promise<ProbeResult> => probes.length > 0 ? probes.shift()! : { ok: false, reason: "connect failed (ENOENT)" },
      spawn: (cmd: string[]) => {
        spawnCalls.push(cmd);
      },
      spawnCommand: () => ["fake-bin", "embed-daemon"],
      waitTimeoutMs: 200,
      pollIntervalMs: 10,
      ...over,
    },
    // setProbes scripts the subsequent probes: the probe function consumes
    // the list front-first (the initial probe, then one per poll).
    setProbes: (results: ProbeResult[]) => {
      probes.length = 0;
      probes.push(...results);
    },
  };
}

beforeEach(() => {
  spawnCalls = [];
  _resetForTesting();
});

describe("ensureDaemonRunning", () => {
  test("a probe hit skips the spawn", async () => {
    const { deps, setProbes } = fakeDeps();
    // The version value is inert here: ensureDaemonRunning's probe path
    // never compares it (only the connected client's skew detector does).
    setProbes([{ ok: true, hello: { ok: true, model: "mock", version: pkg.version, pid: 1 } }]);
    const outcome = await ensureDaemonRunning(deps);
    expect(outcome).toBe("running");
    expect(spawnCalls).toHaveLength(0);
  });

  test("one spawn attempt per process, however many callers", async () => {
    const { deps, setProbes } = fakeDeps();
    setProbes([{ ok: true, hello: { ok: true, model: "mock", version: pkg.version, pid: 1 } }]);
    await expect(ensureDaemonRunning(deps)).resolves.toBe("running");
    await expect(ensureDaemonRunning(deps)).resolves.toBe("running");
    await expect(ensureDaemonRunning(deps)).resolves.toBe("running");
    expect(spawnCalls).toHaveLength(0);
  });

  test("spawns when the first probe misses, then runs at socket speed", async () => {
    // The daemon comes up after three poll misses: the initial probe and
    // the first two polls miss, the third poll hits.
    const { deps, setProbes } = fakeDeps();
    setProbes([
      { ok: false, reason: "connect failed (ENOENT)" },
      { ok: false, reason: "connect failed (ENOENT)" },
      { ok: false, reason: "connect failed (ENOENT)" },
      { ok: true, hello: { ok: true, model: "mock", version: pkg.version, pid: 2 } },
    ]);
    const outcome = await ensureDaemonRunning(deps);
    expect(outcome).toBe("running");
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]).toEqual(["fake-bin", "embed-daemon"]);
  });

  test("the daemon never coming up fails the wait", async () => {
    const { deps } = fakeDeps();
    const outcome = await ensureDaemonRunning(deps);
    expect(outcome).toBe("failed");
    expect(spawnCalls).toHaveLength(1);
  });

  test("a throwing spawn rejects once and clears the memo for a later retry", async () => {
    // Bun.spawn can throw synchronously (EAGAIN/ENOMEM). The rejection
    // reaches the caller once; the memo must clear so a later caller
    // retries instead of rethrowing the poisoned promise forever.
    let spawnAttempts = 0;
    const { deps, setProbes } = fakeDeps({
      spawn: () => {
        spawnAttempts += 1;
        if (spawnAttempts === 1) throw new Error("spawn failed: EAGAIN");
      },
    });
    setProbes([
      { ok: false, reason: "connect failed (ENOENT)" },
      { ok: true, hello: { ok: true, model: "mock", version: pkg.version, pid: 3 } },
    ]);
    await expect(ensureDaemonRunning(deps)).rejects.toThrow("EAGAIN");
    expect(spawnAttempts).toBe(1);
    // The memo cleared: the next caller runs the policy again (its probe
    // hits, so no second spawn).
    await expect(ensureDaemonRunning(deps)).resolves.toBe("running");
    expect(spawnAttempts).toBe(1);
  });
});

describe("default spawn command derivation (D1)", () => {
  // The seams the plan's safe-to-modify audit required: bun probe,
  // validation, and package root are injectable so the derivation is
  // pinned from any host.
  function derivationDeps(over: {
    findBun?: () => string | null;
    validateBun?: (p: string) => boolean;
    packageRoot?: () => string | null;
  } = {}): SupervisorDeps {
    return {
      socketPath: "/tmp/fake-embed.sock",
      probe: async () => ({ ok: false, reason: "connect failed (ENOENT)" }),
      spawn: (cmd: string[]) => {
        spawnCalls.push(cmd);
      },
      waitTimeoutMs: 50,
      pollIntervalMs: 5,
      ...over,
    };
  }

  test("a validated bun wins: it runs the shipped TS source from the package root", async () => {
    const deps = derivationDeps({
      findBun: () => "/usr/local/bin/bun",
      validateBun: () => true,
      packageRoot: () => "/opt/thatch",
    });
    await ensureDaemonRunning(deps);
    expect(spawnCalls[0]).toEqual(["/usr/local/bin/bun", "/opt/thatch/bin/thatch.ts", "embed-daemon"]);
  });

  test("a bun that fails --version falls through to the caller's own runtime", async () => {
    // The broken-bun-on-PATH field case (mcp-boot's poisoned PATH): a bun
    // that exists but cannot run must not starve a capable caller runtime.
    const deps = derivationDeps({
      findBun: () => "/broken/path/bun",
      validateBun: () => false,
      packageRoot: () => "/opt/thatch",
    });
    await ensureDaemonRunning(deps);
    expect(spawnCalls[0][0]).toBe(process.execPath);
    expect(spawnCalls[0][2]).toBe("embed-daemon");
  });

  test("the caller-runtime entry follows the runtime: bun runs TS, node runs dist", async () => {
    const deps = derivationDeps({
      findBun: () => null,
      packageRoot: () => "/opt/thatch",
    });
    await ensureDaemonRunning(deps);
    // This test process runs under bun, so the entry is the TS source.
    expect(spawnCalls[0]).toEqual([process.execPath, "/opt/thatch/bin/thatch.ts", "embed-daemon"]);
  });

  test("the module-relative package root lands on the repo root", () => {
    // No injected packageRoot: the real walk-up must find this checkout's
    // package.json from src/embed-daemon (the plugin-regime-safe
    // derivation).
    const deps = derivationDeps({ findBun: () => null });
    return ensureDaemonRunning(deps).then(() => {
      const entry = spawnCalls[0]![1]!;
      // The entry must live inside THIS checkout: it ends with the shipped
      // source entry and starts at the package root.
      expect(entry.endsWith(join("bin", "thatch.ts"))).toBe(true);
    });
  });

  test("the derivation never consults argv[1] (the serve-process shape)", async () => {
    // In the serve-hosted plugin regime argv[1] is opencode's server
    // entry, not thatch's bin; the derivation must ignore it and walk up
    // from this module instead.
    const original = process.argv[1];
    process.argv[1] = "/opencode/serve/entry.ts";
    try {
      const deps = derivationDeps({ findBun: () => null });
      await ensureDaemonRunning(deps);
    } finally {
      process.argv[1] = original;
    }
    expect(spawnCalls[0]![1]!.endsWith(join("bin", "thatch.ts"))).toBe(true);
  });
});

describe("the daemon's spawn log (stderr capture)", () => {
  test("the spawn receives the log path beside the socket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "thatch-spawn-log-"));
    const seen: Array<string | null> = [];
    const { deps } = fakeDeps({
      socketPath: join(dir, "cache", "embed.sock"),
      spawn: (_cmd: string[], logPath: string | null) => {
        seen.push(logPath);
      },
    });
    await ensureDaemonRunning(deps);
    expect(seen[0]).toBe(join(dir, "cache", "embed-daemon.log"));
    rmSync(dir, { recursive: true, force: true });
  });

  test("the default spawn captures the daemon's stderr in the log, creating the cache dir", async () => {
    // The log path's dir is absent on purpose: a first-ever spawn cannot
    // rely on the daemon having created it (the daemon mkdirs only before
    // binding, after the spawn).
    const dir = mkdtempSync(join(tmpdir(), "thatch-spawn-log-"));
    const socketPath = join(dir, "cache", "embed.sock");
    const logPath = join(dir, "cache", "embed-daemon.log");
    // No injected spawn: the DEFAULT spawn's fs wiring is the subject.
    const deps: SupervisorDeps = {
      socketPath,
      probe: async () => ({ ok: false, reason: "connect failed (ENOENT)" }),
      spawnCommand: () => ["/bin/sh", "-c", "echo daemon-stdout; echo daemon-boom >&2"],
      waitTimeoutMs: 50,
      pollIntervalMs: 5,
    };
    await ensureDaemonRunning(deps);
    // The detached child owns no exit signal; poll for its output.
    let content = "";
    for (let i = 0; i < 100; i++) {
      content = readFileSync(logPath, "utf8");
      if (content.includes("daemon-boom")) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(content).toContain("daemon-boom");
    expect(content).toContain("daemon-stdout");
    rmSync(dir, { recursive: true, force: true });
  });

  test("the log is truncated at every spawn attempt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "thatch-spawn-log-"));
    const logPath = join(dir, "embed-daemon.log");
    writeFileSync(logPath, "stale content from a previous spawn\n");
    // No injected spawn: the DEFAULT spawn's truncation is the subject.
    const deps: SupervisorDeps = {
      socketPath: join(dir, "embed.sock"),
      probe: async () => ({ ok: false, reason: "connect failed (ENOENT)" }),
      spawnCommand: () => ["/bin/sh", "-c", "echo fresh-run"],
      waitTimeoutMs: 50,
      pollIntervalMs: 5,
    };
    await ensureDaemonRunning(deps);
    let content = "";
    for (let i = 0; i < 100; i++) {
      content = readFileSync(logPath, "utf8");
      if (content.includes("fresh-run")) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(content).toContain("fresh-run");
    expect(content).not.toContain("stale content");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("per-socket spawn memo (D2/D4)", () => {
  test("two sockets memo independently: a second (db, model) resolver spawns its own daemon", async () => {
    const depsA = fakeDeps().deps;
    const depsB = fakeDeps().deps;
    depsB.socketPath = "/tmp/fake-embed-B.sock";
    // A's first attempt fails-and-memoizes; B's first attempt must NOT
    // inherit it - B gets its own spawn attempt.
    await expect(ensureDaemonRunning(depsA)).resolves.toBe("failed");
    await expect(ensureDaemonRunning(depsB)).resolves.toBe("failed");
    expect(spawnCalls).toHaveLength(2);
  });

  test("resetSpawnMemo clears exactly its socket", async () => {
    const depsA = fakeDeps().deps;
    const depsB = fakeDeps().deps;
    depsB.socketPath = "/tmp/fake-embed-B.sock";
    await expect(ensureDaemonRunning(depsA)).resolves.toBe("failed");
    await expect(ensureDaemonRunning(depsB)).resolves.toBe("failed");
    const spawnCallsBefore = spawnCalls.length;
    resetSpawnMemo(depsA.socketPath);
    // A re-spawns (its memo is gone); B's memo survives (no second spawn).
    await expect(ensureDaemonRunning(depsA)).resolves.toBe("failed");
    await expect(ensureDaemonRunning(depsB)).resolves.toBe("failed");
    expect(spawnCalls.length).toBe(spawnCallsBefore + 1);
  });

  test("a reset during an in-flight spawn neither cancels it nor blocks later attempts", async () => {
    let spawnAttempts = 0;
    const { deps, setProbes } = fakeDeps({
      spawn: () => {
        spawnAttempts += 1;
      },
    });
    // The spawn's wait never succeeds: every poll misses.
    setProbes([{ ok: false, reason: "connect failed (ENOENT)" }]);
    const first = ensureDaemonRunning(deps);
    // The resolver resets at cooldown-ARM time. A reset racing an in-flight
    // attempt discards the memo but must NOT cancel the in-flight work:
    // its outcome still settles normally.
    resetSpawnMemo(deps.socketPath);
    await expect(first).resolves.toBe("failed");
    expect(spawnAttempts).toBe(1);
    // And a later caller starts a fresh attempt (the memo is gone). At the
    // resolver tier no such call happens during one cooldown window (row 2
    // fail-fasts without contacting the supervisor), so the real flow
    // cannot double-spawn; a racing caller here would at worst lose the
    // daemon's sqlite-lock election and exit quietly.
    await expect(ensureDaemonRunning(deps)).resolves.toBe("failed");
    expect(spawnAttempts).toBe(2);
  });
});
