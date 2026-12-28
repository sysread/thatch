import { describe, test, expect } from "bun:test";
import { join } from "node:path";
import { RemoteEmbeddingModel, embedLockPath, embedSocketPath, type DaemonConnection, type Transport } from "../../src/embed-daemon/client";
import { EmbeddingUnavailableError } from "../../src/embeddings";
import type { DaemonResponse, HelloResponse } from "../../src/embed-daemon/protocol";
import type { EmbeddingModel } from "../../src/embeddings";
import pkg from "../../package.json";


// The client unit tier: an in-memory transport, every dependency injected
// - including the daemon knob's read (no process.env mutation anywhere in
// this file). The policy branches tested here are exactly the rows of
// docs/plans/embedding-daemon-rethink.md's D4 decision table.

let notes: string[];

/** A scripted in-memory connection: the test supplies the responses. */
class FakeConnection implements DaemonConnection {
  constructor(
    private daemon: FakeDaemon,
    public id: number,
  ) {}
  hello(): Promise<DaemonResponse> {
    return this.daemon.handle("hello");
  }
  embed(kind: "query" | "passage", _text: string): Promise<DaemonResponse> {
    return this.daemon.handle(`embed:${kind}`);
  }
  close(): void {
    this.daemon.closed += 1;
  }
}

/** The in-memory daemon behind the transport. Behavior knobs per test. */
class FakeDaemon {
  connections = 0;
  closed = 0;
  helloModel = "mock";
  // The daemon's reported version tracks package.json (the real daemon's
  // hello response reports the version of the release that shipped it,
  // and the client's skew detector compares it to pkg.version) - a
  // hardcoded constant here would fire the upgrade note on every version
  // bump.
  helloVersion = pkg.version;
  helloError: string | null = null;
  embedError: string | null = null;
  wedgeHello = false;
  wedgeEmbed = false;
  // Holds each hello open for this long before answering (real sleep):
  // simulates the busy-but-alive daemon the busy-wait exists for - alive,
  // but slow to answer hello. helloDelayOnlyFirst delays
  // only the FIRST hello (the later ones answer instantly - a burst that
  // subsided). wedgeHello never settles (the wedged-daemon shape).
  helloDelayMs = 0;
  helloDelayOnlyFirst = false;
  #helloDelaysDone = 0;
  // Holds each embed open for this long before answering (real sleep):
  // the cold-start timeout's probe.
  embedDelayMs = 0;
  // Mid-life death: the socket is GONE (connect fails, nothing answers).
  dead = false;
  vector: number[] = [1, 2, 3];
  #seq = 0;

  async handle(op: string): Promise<DaemonResponse> {
    this.connections += 1;
    if (op === "hello") {
      if (this.wedgeHello) return new Promise(() => {});
      if (this.helloDelayMs && !(this.helloDelayOnlyFirst && this.#helloDelaysDone > 0)) {
        this.#helloDelaysDone += 1;
        await new Promise((r) => setTimeout(r, this.helloDelayMs));
      }
      if (this.helloError) return Promise.resolve({ ok: false, error: this.helloError });
      const res: HelloResponse = { ok: true, model: this.helloModel, version: this.helloVersion, pid: 4242 };
      return Promise.resolve(res);
    }
    if (this.embedDelayMs) await new Promise((r) => setTimeout(r, this.embedDelayMs));
    if (this.wedgeEmbed) return new Promise(() => {});
    if (this.embedError) return Promise.resolve({ ok: false, error: this.embedError });
    return Promise.resolve({ ok: true, vector: this.vector, model: this.helloModel, version: this.helloVersion, pid: 4242 });
  }

  transport(): Transport {
    return async () => {
      if (this.dead) throw refused("connect failed (ENOENT)");
      return new FakeConnection(this, this.#seq++);
    };
  }
}

/** A no-listener connect failure carrying the errno the real dial chain
 *  produces: the node dial rejects with the errno error and the real
 *  transport re-wraps it preserving `.code` - the probe classifier's
 *  `refused` shape. */
function refused(message: string): Error {
  const err = new Error(message) as Error & { code?: string };
  err.code = "ENOENT";
  return err;
}

/** The knob-off model's spy: distinct vectors, construction/load/dispose
 *  counters, and the options the resolver handed the factory. */
class OffModel implements EmbeddingModel {
  loads = 0;
  disposed = 0;
  loaded = false;
  name = "mock";
  offOptions: { idleTtlMs: number } | null = null;
  async load(): Promise<void> {
    this.loads += 1;
    this.loaded = true;
  }
  async queryEmbed(_text: string): Promise<Float32Array> {
    await this.load();
    return Float32Array.from([7, 7, 7]);
  }
  async passageEmbed(_text: string): Promise<Float32Array> {
    await this.load();
    return Float32Array.from([8, 8, 8]);
  }
  async dispose(): Promise<void> {
    this.disposed += 1;
  }
}

interface BuildOpts {
  daemon?: FakeDaemon;
  transport?: Transport;
  ensureDaemonRunning?: () => Promise<"running" | "failed">;
  requestTimeoutMs?: number;
  coldStartTimeoutMs?: number;
  failureThreshold?: number;
  cooldownMs?: number;
  probeBusyWaitMs?: number;
  daemonEnabled?: () => boolean;
  offModel?: OffModel;
  note?: (msg: string) => void;
  /** Caller-owned clock: share it with a test transport so the transport
   *  can advance it per failed hello (the busy-wait budget is measured on
   *  the injected clock, and a static clock would make the retry loop
   *  never terminate). */
  now?: { value: number };
}

function build(opts: BuildOpts = {}) {
  notes = [];
  const daemon = opts.daemon ?? new FakeDaemon();
  const offModel = opts.offModel ?? new OffModel();
  const offFactoryCalls: Array<[string, { idleTtlMs: number }]> = [];
  const now = opts.now ?? { value: 1_000_000 };
  const model = new RemoteEmbeddingModel({
    dbPath: "/tmp/fake-thatch.db",
    modelName: "mock",
    mode: "standalone",
    transport: opts.transport ?? daemon.transport(),
    ensureDaemonRunning: opts.ensureDaemonRunning ?? (async () => "failed" as const),
    requestTimeoutMs: opts.requestTimeoutMs,
    coldStartTimeoutMs: opts.coldStartTimeoutMs,
    failureThreshold: opts.failureThreshold,
    cooldownMs: opts.cooldownMs,
    probeBusyWaitMs: opts.probeBusyWaitMs,
    daemonEnabled: opts.daemonEnabled ?? (() => true),
    note: opts.note ?? ((msg) => notes.push(msg)),
    offModelFactory: (name, offOpts) => {
      offFactoryCalls.push([name, offOpts]);
      offModel.offOptions = offOpts;
      return offModel;
    },
    now: () => now.value,
  });
  return { model, daemon, offModel, now, notes, offFactoryCalls: () => offFactoryCalls };
}

// No env mutation in this file: the daemon knob is read through the
// injected daemonEnabled seam (build defaults it to on; the knob-off test
// passes () => false), so bun's shared test process never sees a mutated
// THATCH_EMBED_DAEMON.

describe("RemoteEmbeddingModel", () => {
  test("row 3 happy path: probe, embed, and the vector comes back", async () => {
    const daemon = new FakeDaemon();
    const { model } = build({ daemon });
    const vec = await model.queryEmbed("hello");
    expect([...vec]).toEqual([1, 2, 3]);
    expect(model.state).toBe("ready");
    // The daemon served the embed; nothing was constructed in-process.
    expect(daemon.connections).toBeGreaterThan(0);
  });

  test("row 1: knob off constructs in-process WITHOUT touching the socket", async () => {
    const daemon = new FakeDaemon();
    const { model, offModel, offFactoryCalls } = build({ daemon, daemonEnabled: () => false });
    const vec = await model.passageEmbed("hello");
    expect([...vec]).toEqual([8, 8, 8]);
    expect(model.state).toBe("off");
    expect(daemon.connections).toBe(0);
    // Constructed once (later embeds reuse it) WITH the 10-minute idle
    // TTL: the escape hatch keeps today's release semantics - the
    // resolver-level contract the model-level option tests do not pin.
    expect(offFactoryCalls()).toHaveLength(1);
    expect(offFactoryCalls()[0]![0]).toBe("mock");
    expect(offFactoryCalls()[0]![1].idleTtlMs).toBe(10 * 60 * 1000);
    await model.passageEmbed("again");
    expect(offFactoryCalls()).toHaveLength(1);
    expect(offModel.loads).toBe(2);
  });

  test("row 4: model mismatch at hello arms the cooldown WITHOUT spawning", async () => {
    const daemon = new FakeDaemon();
    daemon.helloModel = "other-model";
    let spawns = 0;
    const { model } = build({
      daemon,
      ensureDaemonRunning: async () => {
        spawns += 1;
        return "running" as const;
      },
    });
    await expect(model.queryEmbed("hello")).rejects.toThrow(EmbeddingUnavailableError);
    expect(model.state).toBe("cooldown");
    expect(spawns).toBe(0);
    expect(notes.join("\n")).toContain('serves "other-model", not "mock"');
    // Row 2: inside the cooldown, fail fast with NO socket contact.
    const connsAtArm = daemon.connections;
    await expect(model.queryEmbed("during")).rejects.toThrow(EmbeddingUnavailableError);
    expect(daemon.connections).toBe(connsAtArm);
  });

  test("row 5: spawn failure arms the cooldown; row 2 holds until it expires; row 5 re-spawns after", async () => {
    // No listener ever: the transport itself fails to connect.
    const failing: Transport = async () => {
      throw refused("connect failed (ENOENT)");
    };
    let spawns = 0;
    const { model, now } = build({
      transport: failing,
      ensureDaemonRunning: async () => {
        spawns += 1;
        return "failed" as const;
      },
    });
    await expect(model.queryEmbed("a")).rejects.toThrow(EmbeddingUnavailableError);
    expect(model.state).toBe("cooldown");
    expect(notes.join("\n")).toContain("could not be started");
    expect(spawns).toBe(1);
    // Row 2 inside the window: fail fast, no spawn attempt, and the
    // error names the original failure (the swallowed-cause dead end).
    await expect(model.queryEmbed("b")).rejects.toThrow(
      "the embed daemon is in cooldown after a failed embed (connect failed (ENOENT))",
    );
    expect(spawns).toBe(1);
    // Expiry: row 5 re-probes and re-spawns (the memo was reset at arm time).
    now.value += 61_000;
    await expect(model.queryEmbed("c")).rejects.toThrow(EmbeddingUnavailableError);
    expect(spawns).toBe(2);
  });

  test("busy-alive: a hello that answers after the probe timeout is waited out, never spawned on", async () => {
    // Busy-but-alive: the daemon is alive and computing, so its first
    // hello lands past the probe timeout. The busy-wait must ride it out
    // and serve the embed - NO spawn attempt, NO cooldown.
    const clock = { value: 1_000_000 };
    const daemon = new FakeDaemon();
    daemon.helloDelayMs = 30; // past the 20ms request timeout
    daemon.helloDelayOnlyFirst = true; // the burst subsides after one hello
    let spawns = 0;
    const transport: Transport = async (p) => {
      // Each dial's timed-out hello consumes real budget (2s+ in
      // production); advancing the injected clock per dial is how the
      // test simulates that elapsing.
      clock.value += 2_500;
      return daemon.transport()(p);
    };
    const { model } = build({
      daemon,
      requestTimeoutMs: 20,
      now: clock,
      transport,
      ensureDaemonRunning: async () => {
        spawns += 1;
        return "running" as const;
      },
    });
    expect([...await model.queryEmbed("a")]).toEqual([1, 2, 3]);
    expect(model.state).toBe("ready");
    expect(spawns).toBe(0);
    expect(notes.join("\n")).not.toContain("did not answer its probe");
  });

  test("busy-exhaustion: a daemon that never answers hello arms the standard cooldown WITHOUT spawning", async () => {
    const clock = { value: 1_000_000 };
    const daemon = new FakeDaemon();
    daemon.wedgeHello = true;
    let spawns = 0;
    const transport: Transport = async (p) => {
      clock.value += 2_500;
      return daemon.transport()(p);
    };
    const { model, now } = build({
      daemon,
      transport,
      requestTimeoutMs: 20,
      probeBusyWaitMs: 5_000,
      now: clock,
      ensureDaemonRunning: async () => {
        spawns += 1;
        return "failed" as const;
      },
    });
    await expect(model.queryEmbed("a")).rejects.toThrow(EmbeddingUnavailableError);
    expect(model.state).toBe("cooldown");
    expect(spawns).toBe(0);
    expect(notes.join("\n")).toContain("did not answer its probe");
    // Row 2 holds until expiry; a healed daemon then serves normally.
    daemon.wedgeHello = false;
    now.value += 61_000;
    expect([...await model.queryEmbed("b")]).toEqual([1, 2, 3]);
  });

  test("refused goes straight to the spawn path - no busy-wait delay", async () => {
    // A static clock (never advanced): had the refusal entered the
    // busy-wait, the retry loop would never terminate and the test would
    // time out. One dial and one spawn is the fast path pinned.
    let dials = 0;
    const failing: Transport = async () => {
      dials += 1;
      throw refused("connect failed (ENOENT)");
    };
    let spawns = 0;
    const { model } = build({
      transport: failing,
      ensureDaemonRunning: async () => {
        spawns += 1;
        return "failed" as const;
      },
    });
    await expect(model.queryEmbed("a")).rejects.toThrow(EmbeddingUnavailableError);
    expect(spawns).toBe(1);
    expect(dials).toBe(1);
  });

  test("a daemon that dies mid-busy-wait reaches the spawn path", async () => {
    // The retry loop re-classifies each attempt: attempt 1 times out
    // (busy), attempt 2 refuses (the daemon died) - the refusal breaks to
    // the spawn path, whose failure arms the cooldown.
    const clock = { value: 1_000_000 };
    const daemon = new FakeDaemon();
    daemon.wedgeHello = true;
    let dials = 0;
    const transport: Transport = async (p) => {
      dials += 1;
      clock.value += 2_500;
      if (dials >= 2) daemon.dead = true;
      return daemon.transport()(p);
    };
    const { model } = build({
      daemon,
      transport,
      requestTimeoutMs: 20,
      probeBusyWaitMs: 5_000,
      now: clock,
      ensureDaemonRunning: async () => "failed" as const,
    });
    await expect(model.queryEmbed("a")).rejects.toThrow(EmbeddingUnavailableError);
    expect(dials).toBe(2);
    expect(notes.join("\n")).toContain("could not be started");
  });

  test("busy-exhaustion never increments the embed failure counter", async () => {
    // The escalation threshold is 2. If the exhaustion incremented the
    // counter, the NEXT embed-stage failure would reach it and arm the
    // 30-minute starvation window; without the increment it stays a short
    // cooldown. A busy-alive daemon must never be starved for being busy.
    const clock = { value: 1_000_000 };
    const daemon = new FakeDaemon();
    daemon.wedgeHello = true;
    const transport: Transport = async (p) => {
      clock.value += 2_500;
      return daemon.transport()(p);
    };
    const { model, now } = build({
      daemon,
      transport,
      requestTimeoutMs: 20,
      probeBusyWaitMs: 5_000,
      failureThreshold: 2,
      now: clock,
    });
    await expect(model.queryEmbed("a")).rejects.toThrow(EmbeddingUnavailableError);
    expect(model.state).toBe("cooldown");
    daemon.wedgeHello = false;
    daemon.embedError = "boom";
    now.value += 61_000;
    await expect(model.queryEmbed("b")).rejects.toThrow(EmbeddingUnavailableError);
    expect(notes.join("\n")).not.toContain("30 minutes");
    expect(notes.join("\n")).toContain("did not answer its probe");
  });

  test("row 5 cold start: the spawning embed runs the extended timeout", async () => {
    const daemon = new FakeDaemon();
    // The fresh daemon's model load holds each embed for 100ms - longer
    // than the normal 20ms timeout, well under the 5s cold-start window.
    // The daemon is ABSENT at probe time (the spawn brings it up): that is
    // the row-5 path the extension exists for.
    daemon.embedDelayMs = 100;
    daemon.dead = true;
    const { model } = build({
      daemon,
      requestTimeoutMs: 20,
      coldStartTimeoutMs: 5_000,
      ensureDaemonRunning: async () => {
        // The spawn "brought the daemon up": it answers after this call.
        daemon.dead = false;
        return "running" as const;
      },
    });
    // The FIRST embed survives the load (the extended window).
    expect([...await model.queryEmbed("a")]).toEqual([1, 2, 3]);
    // A later embed at the normal timeout times out: the extension applied
    // to the spawning embed only.
    daemon.embedDelayMs = 100;
    await expect(model.queryEmbed("b")).rejects.toThrow(EmbeddingUnavailableError);
  });

  test("row 6: an embed-stage failure arms the cooldown and raises the degrade", async () => {
    const daemon = new FakeDaemon();
    const { model, now } = build({ daemon });
    expect([...await model.queryEmbed("a")]).toEqual([1, 2, 3]);
    daemon.embedError = "model exploded";
    await expect(model.queryEmbed("b")).rejects.toThrow(EmbeddingUnavailableError);
    expect(model.state).toBe("cooldown");
    expect(notes.join("\n")).toContain("the embed daemon answered with an error");
    // Row 2 inside the window; row 3 after it (the daemon "healed").
    await expect(model.queryEmbed("c")).rejects.toThrow(EmbeddingUnavailableError);
    daemon.embedError = null;
    now.value += 61_000;
    expect([...await model.queryEmbed("d")]).toEqual([1, 2, 3]);
  });

  test("row 2's cooldown error carries the original failure's first line", async () => {
    const daemon = new FakeDaemon();
    const { model, now } = build({ daemon });
    expect([...await model.queryEmbed("a")]).toEqual([1, 2, 3]);
    // A multi-line daemon error: only its first line may ride the
    // cooldown fail-fast.
    daemon.embedError = "boom: model exploded\nsecond line of the body";
    await expect(model.queryEmbed("b")).rejects.toThrow("boom: model exploded");
    expect(model.state).toBe("cooldown");
    await expect(model.queryEmbed("c")).rejects.toThrow(
      "the embed daemon is in cooldown after a failed embed (boom: model exploded)",
    );
    // The error body's second line is suppressed, not replayed.
    const caught = await model.queryEmbed("d").catch((err) => err);
    expect(caught).toBeInstanceOf(EmbeddingUnavailableError);
    expect((caught as Error).message).not.toContain("second line");
    // A healed daemon clears the posture (the stale cause never resurfaces).
    daemon.embedError = null;
    now.value += 61_000;
    expect([...await model.queryEmbed("e")]).toEqual([1, 2, 3]);
  });

  test("row 6 escalation: three failures across cooldown cycles arm the 30-minute starvation window", async () => {
    const daemon = new FakeDaemon();
    daemon.embedError = "model exploded";
    const { model, now } = build({ daemon, failureThreshold: 3 });
    // One embed-stage failure per cooldown window (row 2 fail-fasts inside
    // a window): the counter reaches the threshold on the third cycle.
    for (let i = 0; i < 3; i++) {
      await expect(model.queryEmbed(`t${i}`)).rejects.toThrow(EmbeddingUnavailableError);
      now.value += 61_000;
    }
    expect(model.state).toBe("cooldown");
    expect(notes.join("\n")).toContain("failing fast for 30 minutes");
    // At +61s the SHORT cooldown would have expired - the starvation window
    // has not: still fail-fast, no socket contact.
    now.value += 61_000;
    const connsAtEscalation = daemon.connections;
    await expect(model.queryEmbed("during")).rejects.toThrow(EmbeddingUnavailableError);
    expect(daemon.connections).toBe(connsAtEscalation);
    // At +30 min the daemon (healed) serves again.
    daemon.embedError = null;
    now.value += 31 * 60_000;
    expect([...await model.queryEmbed("after")]).toEqual([1, 2, 3]);
  });

  test("a served embed resets the failure counter: isolated failures never escalate", async () => {
    const daemon = new FakeDaemon();
    const { model, now } = build({ daemon, failureThreshold: 3 });
    // Two failures, one success (counter resets), two more failures: the
    // cooldown stays SHORT - recovery at +61s, not the starvation window.
    daemon.embedError = "boom";
    await expect(model.queryEmbed("a")).rejects.toThrow(EmbeddingUnavailableError);
    now.value += 61_000;
    await expect(model.queryEmbed("b")).rejects.toThrow(EmbeddingUnavailableError);
    now.value += 61_000;
    daemon.embedError = null;
    expect([...await model.queryEmbed("c")]).toEqual([1, 2, 3]);
    daemon.embedError = "boom";
    await expect(model.queryEmbed("d")).rejects.toThrow(EmbeddingUnavailableError);
    now.value += 61_000;
    await expect(model.queryEmbed("e")).rejects.toThrow(EmbeddingUnavailableError);
    // Short window: healed daemon serves at +61s.
    daemon.embedError = null;
    now.value += 61_000;
    expect([...await model.queryEmbed("f")]).toEqual([1, 2, 3]);
  });

  test("mid-life death takes the spawn path on the next embed, then recovers", async () => {
    // The stale-socket death shape: the daemon is GONE, the connect itself
    // fails. The spawn attempt runs (memo reset at the previous arm), fails
    // while the daemon is dead, and a healed daemon serves after expiry.
    const daemon = new FakeDaemon();
    let spawns = 0;
    const { model, now } = build({
      daemon,
      ensureDaemonRunning: async () => {
        spawns += 1;
        return daemon.dead ? ("failed" as const) : ("running" as const);
      },
    });
    expect([...await model.queryEmbed("a")]).toEqual([1, 2, 3]);
    daemon.dead = true;
    await expect(model.queryEmbed("b")).rejects.toThrow(EmbeddingUnavailableError);
    expect(spawns).toBe(1);
    expect(notes.join("\n")).toContain("could not be started");
    // Healed + expiry: row 5's re-probe hits, the daemon serves again.
    daemon.dead = false;
    now.value += 61_000;
    expect([...await model.queryEmbed("c")]).toEqual([1, 2, 3]);
  });

  test("mid-life model mismatch arms the cooldown with only the mismatch note", async () => {
    const daemon = new FakeDaemon();
    const { model } = build({ daemon });
    expect([...await model.queryEmbed("a")]).toEqual([1, 2, 3]);
    daemon.helloModel = "other-model";
    await expect(model.queryEmbed("b")).rejects.toThrow(EmbeddingUnavailableError);
    expect(model.state).toBe("cooldown");
    expect(notes[0]).toContain("model mismatch");
    expect(notes).toHaveLength(1);
  });

  test("a version-skewed daemon notes the upgrade once and stays ready", async () => {
    // Raw embeds are version-agnostic: a daemon serving an older thatch
    // version is still a working daemon. The skew is noted ONCE (the
    // noteOnce key carries the skewed version), the state stays ready,
    // and the note names both sides of the skew - the session's version
    // and the daemon's.
    const daemon = new FakeDaemon();
    daemon.helloVersion = "0.0.1";
    const { model, notes } = build({ daemon });
    expect([...await model.queryEmbed("a")]).toEqual([1, 2, 3]);
    expect(model.state).toBe("ready");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(`thatch was upgraded to v${pkg.version}`);
    expect(notes[0]).toContain("v0.0.1");
    expect(notes[0]).toContain("it will be replaced once its traffic pauses");
    // The note is once-per skewed version: a second embed adds nothing.
    await model.queryEmbed("b");
    expect(notes).toHaveLength(1);
  });

  test("a connect-stage timeout closes the connection when the dial completes late", async () => {
    // The transport resolves AFTER the connect timeout fired. The late
    // connection must be destroyed on arrival - one leaked fd per
    // connect timeout, repeating, is exactly the leak this pins shut.
    // Each late dial gets its own idempotent close latch (the real
    // contract: the losing side of each race calls close(), and the
    // socket is destroyed once). The dial timeout is
    // `unanswered`, so the busy-wait re-dials within the budget: at
    // +2500 simulated ms per dial and a 5000ms budget, two dials total,
    // every one of them must close, none may leak. The contract is
    // pinned as "every dial closed", not as a hardcoded count, so tuning
    // the budget or the retry sleep cannot make this test fail for a
    // reason unrelated to the leak.
    let lateCloses = 0;
    let dials = 0;
    const mkLate = () => {
      const c = new FakeConnection(new FakeDaemon(), 0);
      let closed = false;
      c.close = () => {
        if (closed) return;
        closed = true;
        lateCloses += 1;
      };
      return c;
    };
    const clock = { value: 1_000_000 };
    const slowTransport: Transport = () => {
      dials += 1;
      clock.value += 2_500;
      return new Promise<DaemonConnection>((resolve) => {
        setTimeout(() => resolve(mkLate()), 80);
      });
    };
    const { model } = build({ transport: slowTransport, requestTimeoutMs: 20, probeBusyWaitMs: 5_000, now: clock });
    await expect(model.queryEmbed("hello")).rejects.toThrow(EmbeddingUnavailableError);
    await new Promise((r) => setTimeout(r, 300));
    expect(dials).toBeGreaterThan(0);
    expect(lateCloses).toBe(dials);
  });

  test("a wedged-but-live daemon times out and raises the degrade, never hangs", async () => {
    const daemon = new FakeDaemon();
    daemon.wedgeEmbed = true;
    const { model } = build({ daemon, requestTimeoutMs: 20 });
    const started = Date.now();
    await expect(model.queryEmbed("hello")).rejects.toThrow(EmbeddingUnavailableError);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("a throwing spawn arms the cooldown with the note; the retry re-attempts", async () => {
    // No listener anywhere, and the spawn itself throws (EAGAIN/ENOMEM
    // under resource pressure). The rejection is the clean degrade - NOT
    // a poisoned memo: the cooldown expiry re-runs the spawn.
    const failing: Transport = async () => {
      throw refused("connect failed (ENOENT)");
    };
    let spawnAttempts = 0;
    const { model, now } = build({
      transport: failing,
      ensureDaemonRunning: async () => {
        spawnAttempts += 1;
        throw new Error("spawn failed: EAGAIN");
      },
    });
    await expect(model.queryEmbed("a")).rejects.toThrow(EmbeddingUnavailableError);
    expect(model.state).toBe("cooldown");
    expect(spawnAttempts).toBe(1);
    expect(notes.join("\n")).toContain("could not be started");
    expect(notes.join("\n")).toContain("EAGAIN");
    now.value += 61_000;
    await expect(model.queryEmbed("b")).rejects.toThrow(EmbeddingUnavailableError);
    expect(spawnAttempts).toBe(2);
  });

  test("a throwing note sink does not wedge the resolver", async () => {
    // The note sink is diagnostics, not control flow: a throwing note must
    // not convert a degrade into a wedged resolver.
    const failing: Transport = async () => {
      throw refused("connect failed (ENOENT)");
    };
    const { model, now } = build({
      transport: failing,
      note: () => {
        throw new Error("note sink blew up");
      },
    });
    await expect(model.queryEmbed("a")).rejects.toThrow(EmbeddingUnavailableError);
    now.value += 61_000;
    await expect(model.queryEmbed("b")).rejects.toThrow(EmbeddingUnavailableError);
  });

  test("dispose releases the knob-off model when one was built", async () => {
    const { model, offModel } = build({ daemonEnabled: () => false });
    await model.queryEmbed("hello");
    await model.dispose();
    expect(offModel.disposed).toBe(1);
  });
});

describe("embedCacheDir path policy", () => {
  test("two different TMPDIR values resolve the SAME socket and lock paths", () => {
    // Regression for issue #26 (jowi-dev's field report): the old
    // tmpdir()-based derivation followed each shell's TMPDIR, so
    // direnv'd nix develop shells each spawned their own daemon (18 on
    // one DB, each holding its own lock). The base is now the
    // TMPDIR-independent /tmp/thatch-<uid>, so processes that disagree
    // on TMPDIR must agree on the socket and lock paths. Each
    // resolution runs in a fresh subprocess with its own env copy -
    // process.env itself is never mutated (the file's house rule).
    const dbPath = "/tmp/embed-daemon-tmpdir-regression.db";
    const modulePath = join(import.meta.dir, "..", "..", "src", "embed-daemon", "client.ts");
    const script = `import { embedSocketPath, embedLockPath } from ${JSON.stringify(modulePath)};
const db = ${JSON.stringify(dbPath)};
const model = "Xenova/bge-small-en-v1.5";
console.log(embedSocketPath(db, model));
console.log(embedLockPath(db, model));`;
    const resolveUnder = (tmpDirValue: string): string[] =>
      Bun.spawnSync([process.execPath, "-e", script], {
        env: { ...process.env, TMPDIR: tmpDirValue } as Record<string, string>,
        stdout: "pipe",
        stderr: "pipe",
      })
        .stdout.toString()
        .trim()
        .split("\n");

    const viaA = resolveUnder("/tmp/regression-tmpdir-a");
    const viaB = resolveUnder("/tmp/regression-tmpdir-b");
    // Both envs land on the same paths, and on THIS process's resolution
    // too: every process agrees on one socket per DB path.
    expect(viaA).toEqual([embedSocketPath(dbPath, "Xenova/bge-small-en-v1.5"), embedLockPath(dbPath, "Xenova/bge-small-en-v1.5")]);
    expect(viaB).toEqual(viaA);
    // The anchor itself: /tmp/thatch-<uid>, not any TMPDIR-derived base.
    expect(viaA[0]).toMatch(/^\/tmp\/thatch-\d+\//);
  });
});
