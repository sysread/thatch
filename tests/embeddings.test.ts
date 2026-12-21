import { describe, test, expect } from "bun:test";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { MockEmbeddingModel } from "./mocks/embeddings";
import {
  BgeEmbeddingModel,
  QUERY_PREFIX,
  configureBackend,
  createEmbeddingModel,
  ensureOnnxNodeStub,
  mockEmbeddingVector,
  modelCacheDir,
  needsOnnxNodeStub,
  nodeWasmDistDir,
  pinNodeWasmPaths,
  registerOnnxNodeStubBun,
  registerOnnxNodeStubNode,
  resetBackendForTests,
  resetOnnxNodeStubForTests,
  type OnnxNodeStubPlugin,
  type PipelineFactory,
} from "../src/embeddings";

describe("MockEmbeddingModel", () => {
  test("reports dims correctly", () => {
    const model = new MockEmbeddingModel();
    expect(model.dims).toBe(384);
  });

  test("reports loaded as true", () => {
    const model = new MockEmbeddingModel();
    expect(model.loaded).toBe(true);
  });

  test("load is a no-op", async () => {
    const model = new MockEmbeddingModel();
    await model.load(); // should not throw
  });

  test("queryEmbed returns deterministic non-zero vector", async () => {
    const model = new MockEmbeddingModel();
    const vec = await model.queryEmbed("hello");
    expect(vec.length).toBe(384);
    expect(vec[0]).not.toBe(0);
  });

  test("passageEmbed returns deterministic non-zero vector", async () => {
    const model = new MockEmbeddingModel();
    const vec = await model.passageEmbed("hello");
    expect(vec.length).toBe(384);
    expect(vec[0]).not.toBe(0);
  });

  test("same text produces same vector regardless of embed type", async () => {
    const model = new MockEmbeddingModel();
    const q = await model.queryEmbed("hello");
    const p = await model.passageEmbed("hello");
    expect(q).toEqual(p);
  });

  test("different texts produce different vectors", async () => {
    const model = new MockEmbeddingModel();
    const a = await model.passageEmbed("alpha");
    const b = await model.passageEmbed("beta");
    // Should differ in at least one position
    const differs = a.some((v, i) => v !== b[i]);
    expect(differs).toBe(true);
  });

  test("unrelated texts land near-orthogonal, like a real embedding space", async () => {
    const { cosineSimilarity } = await import("../src/db");
    const model = new MockEmbeddingModel();
    const a = await model.passageEmbed("the sqlite schema uses WAL mode");
    const b = await model.passageEmbed("cats enjoy sitting in cardboard boxes");
    // Sine-wave vectors used to score >0.85 for arbitrary text pairs, blowing
    // past the dedup threshold; hash-seeded vectors must not.
    expect(Math.abs(cosineSimilarity(a, b))).toBeLessThan(0.3);
  });

  test("exposes a model name for the stored tag", () => {
    const model = new MockEmbeddingModel();
    expect(model.name).toBe("mock");
  });

  test("dispose flips the disposed flag", async () => {
    const model = new MockEmbeddingModel();
    expect(model.disposed).toBe(false);
    await model.dispose();
    expect(model.disposed).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// modelCacheDir
// ---------------------------------------------------------------------------

describe("modelCacheDir", () => {
  const KEYS = ["THATCH_MODEL_CACHE", "XDG_CACHE_HOME", "LOCALAPPDATA"] as const;
  const saved: Record<string, string | undefined> = {};

  function isolate(fn: () => void) {
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    try {
      fn();
    } finally {
      for (const k of KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  }

  test("prefers THATCH_MODEL_CACHE when set", () => {
    isolate(() => {
      process.env.THATCH_MODEL_CACHE = "/tmp/custom-models";
      expect(modelCacheDir()).toBe("/tmp/custom-models");
    });
  });

  test("honors XDG_CACHE_HOME on any platform, even macOS", () => {
    isolate(() => {
      process.env.XDG_CACHE_HOME = "/tmp/xdg";
      expect(modelCacheDir("darwin", "/home/u")).toBe(
        join("/tmp/xdg", "thatch", "models"),
      );
    });
  });

  test("uses ~/Library/Caches on macOS", () => {
    isolate(() => {
      expect(modelCacheDir("darwin", "/Users/u")).toBe(
        join("/Users/u", "Library", "Caches", "thatch", "models"),
      );
    });
  });

  test("uses %LOCALAPPDATA% on Windows", () => {
    isolate(() => {
      process.env.LOCALAPPDATA = "C:\\Users\\u\\AppData\\Local";
      expect(modelCacheDir("win32", "C:\\Users\\u")).toBe(
        join("C:\\Users\\u\\AppData\\Local", "thatch", "models"),
      );
    });
  });

  test("falls back to ~/AppData/Local on Windows when LOCALAPPDATA is unset", () => {
    isolate(() => {
      expect(modelCacheDir("win32", "C:\\Users\\u")).toBe(
        join("C:\\Users\\u", "AppData", "Local", "thatch", "models"),
      );
    });
  });

  test("uses ~/.cache on Linux", () => {
    isolate(() => {
      expect(modelCacheDir("linux", "/home/u")).toBe(
        join("/home/u", ".cache", "thatch", "models"),
      );
    });
  });

  test("defaults to the real platform and home dir", () => {
    isolate(() => {
      expect(modelCacheDir()).toContain(homedir());
      expect(modelCacheDir()).toContain(join("thatch", "models"));
    });
  });

  test("never points inside the read-only node_modules tree", () => {
    isolate(() => {
      expect(modelCacheDir()).not.toContain("node_modules");
    });
  });
});

// ---------------------------------------------------------------------------
// BgeEmbeddingModel (with injected pipeline factory)
// ---------------------------------------------------------------------------

describe("BgeEmbeddingModel", () => {
  // Mock pipeline factory that returns a fake pipeline producing deterministic vectors
  function createMockPipelineFactory(dims = 384): {
    factory: PipelineFactory;
    callCount: () => number;
    disposeCount: () => number;
  } {
    let calls = 0;
    let disposals = 0;
    const factory: PipelineFactory = async (_modelName) => {
      calls++;
      const pipe = async (text: string, _opts: any) => {
        // The extracted helper: the vector algorithm must not drift
        // between this factory and MockEmbeddingModel.
        return { data: mockEmbeddingVector(text, dims) };
      };
      pipe.dispose = async () => {
        disposals++;
      };
      return pipe;
    };
    return { factory, callCount: () => calls, disposeCount: () => disposals };
  }

  test("reports loaded as false before load", () => {
    const { factory } = createMockPipelineFactory();
    const model = new BgeEmbeddingModel("test-model", factory);
    expect(model.loaded).toBe(false);
  });

  test("reports loaded as true after load", async () => {
    const { factory } = createMockPipelineFactory();
    const model = new BgeEmbeddingModel("test-model", factory);
    await model.load();
    expect(model.loaded).toBe(true);
  });

  test("lazy-loads on first embed call", async () => {
    const { factory, callCount } = createMockPipelineFactory();
    const model = new BgeEmbeddingModel("test-model", factory);

    expect(callCount()).toBe(0);
    await model.passageEmbed("hello");
    expect(callCount()).toBe(1);
  });

  test("memoizes load across concurrent calls", async () => {
    const { factory, callCount } = createMockPipelineFactory();
    const model = new BgeEmbeddingModel("test-model", factory);

    // Fire multiple embed calls concurrently
    await Promise.all([
      model.passageEmbed("one"),
      model.passageEmbed("two"),
      model.queryEmbed("three"),
    ]);

    // Pipeline factory should only be called once
    expect(callCount()).toBe(1);
  });

  test("retries load after failure", async () => {
    let attempts = 0;
    const failingFactory: PipelineFactory = async () => {
      attempts++;
      if (attempts === 1) throw new Error("Network error");
      return async () => ({ data: new Float32Array(384) });
    };

    const model = new BgeEmbeddingModel("test-model", failingFactory);

    // First call fails
    await expect(model.passageEmbed("hello")).rejects.toThrow("Network error");
    expect(attempts).toBe(1);
    expect(model.loaded).toBe(false);

    // Second call succeeds
    await model.passageEmbed("hello");
    expect(attempts).toBe(2);
    expect(model.loaded).toBe(true);
  });

  test("queryEmbed prefixes text for asymmetric search", async () => {
    let capturedText = "";
    const factory: PipelineFactory = async () => {
      return async (text: string, _opts: any) => {
        capturedText = text;
        return { data: new Float32Array(384) };
      };
    };

    const model = new BgeEmbeddingModel("test-model", factory);
    await model.queryEmbed("hello world");

    expect(capturedText).toContain("Represent this sentence for searching relevant passages:");
    expect(capturedText).toContain("hello world");
  });

  test("passageEmbed does not prefix text", async () => {
    let capturedText = "";
    const factory: PipelineFactory = async () => {
      return async (text: string, _opts: any) => {
        capturedText = text;
        return { data: new Float32Array(384) };
      };
    };

    const model = new BgeEmbeddingModel("test-model", factory);
    await model.passageEmbed("hello world");

    expect(capturedText).toBe("hello world");
    expect(capturedText).not.toContain("Represent this sentence");
  });

  test("exposes model name for the stored tag", () => {
    const { factory } = createMockPipelineFactory();
    const model = new BgeEmbeddingModel("custom-model-name", factory);
    expect(model.name).toBe("custom-model-name");
  });

  test("uses default model name when not specified", () => {
    const { factory } = createMockPipelineFactory();
    const model = new BgeEmbeddingModel(undefined, factory);
    expect(model.name).toBe("Xenova/bge-small-en-v1.5");
  });

  test("dispose before load is a no-op", async () => {
    const { factory, callCount } = createMockPipelineFactory();
    const model = new BgeEmbeddingModel("test-model", factory);

    await model.dispose();

    expect(model.loaded).toBe(false);
    expect(callCount()).toBe(0);
  });

  test("dispose releases the pipeline and clears loaded", async () => {
    const { factory, disposeCount } = createMockPipelineFactory();
    const model = new BgeEmbeddingModel("test-model", factory);
    await model.passageEmbed("hello");
    expect(model.loaded).toBe(true);

    await model.dispose();

    expect(model.loaded).toBe(false);
    expect(disposeCount()).toBe(1);
  });

  test("dispose is idempotent", async () => {
    const { factory, disposeCount } = createMockPipelineFactory();
    const model = new BgeEmbeddingModel("test-model", factory);
    await model.load();

    await model.dispose();
    await model.dispose();

    expect(disposeCount()).toBe(1);
  });

  test("dispose waits for an in-flight load", async () => {
    const { factory, callCount, disposeCount } = createMockPipelineFactory();
    const model = new BgeEmbeddingModel("test-model", factory);

    // Start the load without awaiting it, then dispose while it is suspended.
    const loading = model.load();
    await model.dispose();
    await loading;

    expect(callCount()).toBe(1);
    expect(disposeCount()).toBe(1);
    expect(model.loaded).toBe(false);
  });

  test("embed after dispose lazily re-loads", async () => {
    const { factory, callCount } = createMockPipelineFactory();
    const model = new BgeEmbeddingModel("test-model", factory);
    await model.passageEmbed("hello");
    await model.dispose();

    await model.passageEmbed("hello again");

    expect(model.loaded).toBe(true);
    expect(callCount()).toBe(2);
  });

  test("dispose swallows a failed load memo", async () => {
    let attempts = 0;
    const failingFactory: PipelineFactory = async () => {
      attempts++;
      throw new Error("Network error");
    };
    const model = new BgeEmbeddingModel("test-model", failingFactory);

    // Start the load without settling its rejection first, so dispose runs
    // while the memo still holds the rejecting promise. Its error must be
    // swallowed by dispose, not rethrown as dispose's own failure.
    const failed = model.passageEmbed("hello").catch(() => {});
    await expect(model.dispose()).resolves.toBeUndefined();
    await failed;
    expect(attempts).toBe(1);
  });

  test("idle timeout releases the pipeline and clears loaded", async () => {
    const { factory, disposeCount } = createMockPipelineFactory();
    const model = new BgeEmbeddingModel("test-model", factory, { idleTtlMs: 10 });
    await model.passageEmbed("hello");
    expect(model.loaded).toBe(true);

    await Bun.sleep(60);

    expect(model.loaded).toBe(false);
    expect(disposeCount()).toBe(1);
  });

  test("embed resets the idle timer", async () => {
    const { factory, disposeCount } = createMockPipelineFactory();
    const model = new BgeEmbeddingModel("test-model", factory, { idleTtlMs: 50 });
    await model.passageEmbed("first");
    await Bun.sleep(30);
    await model.passageEmbed("second");
    await Bun.sleep(30);
    // 60ms since the first embed, but only 30ms since the second reset.
    expect(model.loaded).toBe(true);
    expect(disposeCount()).toBe(0);

    await Bun.sleep(40);
    expect(model.loaded).toBe(false);
    expect(disposeCount()).toBe(1);
  });

  test("idle fire after dispose is a no-op", async () => {
    const { factory, disposeCount } = createMockPipelineFactory();
    const model = new BgeEmbeddingModel("test-model", factory, { idleTtlMs: 10 });
    await model.passageEmbed("hello");

    await model.dispose();
    await Bun.sleep(40);

    expect(disposeCount()).toBe(1);
    expect(model.loaded).toBe(false);
  });

  test("idleTtlMs 0 disables idle disposal", async () => {
    const { factory, disposeCount } = createMockPipelineFactory();
    const model = new BgeEmbeddingModel("test-model", factory, { idleTtlMs: 0 });
    await model.passageEmbed("hello");

    await Bun.sleep(40);

    expect(model.loaded).toBe(true);
    expect(disposeCount()).toBe(0);
  });

  test("embed after idle release lazily re-loads", async () => {
    const { factory, callCount } = createMockPipelineFactory();
    const model = new BgeEmbeddingModel("test-model", factory, { idleTtlMs: 10 });
    await model.passageEmbed("first");
    await Bun.sleep(60);
    expect(model.loaded).toBe(false);

    await model.passageEmbed("second");

    expect(model.loaded).toBe(true);
    expect(callCount()).toBe(2);
  });

  test("disposes the output tensor after copying data", async () => {
    const vec = new Float32Array(384).fill(0.5);
    let tensorDisposes = 0;
    const factory: PipelineFactory = async () => {
      const pipe = async (_text: string, _opts: any) => ({
        data: vec,
        dispose: async () => {
          tensorDisposes++;
        },
      });
      pipe.dispose = async () => {};
      return pipe;
    };
    // idleTtlMs 0 keeps the two disposal mechanisms independent: this only
    // exercises per-call tensor release, not session release.
    const model = new BgeEmbeddingModel("test-model", factory, { idleTtlMs: 0 });
    const out = await model.passageEmbed("hello");

    expect(tensorDisposes).toBe(1);
    expect(out[0]).toBe(0.5);
  });

  test("pipeline without a tensor dispose method still embeds", async () => {
    const factory: PipelineFactory = async () => {
      return async (_text: string, _opts: any) => ({ data: new Float32Array(384) });
    };
    const model = new BgeEmbeddingModel("test-model", factory, { idleTtlMs: 0 });
    const out = await model.passageEmbed("hello");

    expect(out.length).toBe(384);
  });
});

// ---------------------------------------------------------------------------
// Embedding backend selection (wasm-only)
// ---------------------------------------------------------------------------

describe("embedding backend", () => {
  test("configureBackend pins onnxruntime-web and single-threads wasm", async () => {
    // Other test files initialize the plugin server, whose behavior seeding
    // embeds and pins the backend symbol as a side effect. Reset that state
    // so this test exercises the pinning path itself, then restore whatever
    // was there for later files.
    const globals = globalThis as Record<symbol, any>;
    const savedOrt = globals[Symbol.for("onnxruntime")];
    resetBackendForTests();

    try {
      await configureBackend();

      const ort = globals[Symbol.for("onnxruntime")];
      expect(ort).toBeDefined();
      expect(ort.env.wasm.numThreads).toBe(1);
    } finally {
      resetBackendForTests();
      if (savedOrt !== undefined) {
        globals[Symbol.for("onnxruntime")] = savedOrt;
      }
    }
  });

  test("configureBackend respects a host-chosen onnxruntime global", async () => {
    const globals = globalThis as Record<symbol, any>;
    const savedOrt = globals[Symbol.for("onnxruntime")];
    resetBackendForTests();
    const host = { env: { wasm: {} } };
    globals[Symbol.for("onnxruntime")] = host;

    try {
      await configureBackend();
      expect(globals[Symbol.for("onnxruntime")]).toBe(host);
    } finally {
      resetBackendForTests();
      if (savedOrt !== undefined) {
        globals[Symbol.for("onnxruntime")] = savedOrt;
      }
    }
  });
});

describe("createEmbeddingModel", () => {
  test("the mock name yields the hermetic model: deterministic vectors, query prefix applied", async () => {
    const model = createEmbeddingModel("mock");
    expect(model.name).toBe("mock");
    expect(model.loaded).toBe(true);
    await model.load(); // no-op - no download, no ONNX

    const query = await model.queryEmbed("hello");
    const again = await model.queryEmbed("hello");
    expect(query.length).toBe(384);
    // Deterministic on the exact input text, prefix included.
    expect([...query]).toEqual([...again]);
    expect([...query]).toEqual([...mockEmbeddingVector(QUERY_PREFIX + "hello")]);

    const passage = await model.passageEmbed("hello");
    // The passage path hashes the raw text - the prefix is the query path's
    // asymmetry, mirroring the real pipeline's contract.
    expect([...passage]).toEqual([...mockEmbeddingVector("hello")]);
    expect([...passage]).not.toEqual([...query]);

    await model.dispose(); // nothing loaded - must not throw
  });

  test("any other name yields the BGE model", () => {
    const model = createEmbeddingModel("Xenova/bge-small-en-v1.5");
    expect(model.name).toBe("Xenova/bge-small-en-v1.5");
    expect(model.constructor).toBe(BgeEmbeddingModel);
  });

  test("options pass through to the BGE model (the knob-off branch's TTL opt-in)", () => {
    const model = createEmbeddingModel("Xenova/bge-small-en-v1.5", { idleTtlMs: 60_000 });
    expect(model.constructor).toBe(BgeEmbeddingModel);
    expect((model as BgeEmbeddingModel).idleTtlMs).toBe(60_000);
  });

  test("factory options leave the mock tier untouched", () => {
    const model = createEmbeddingModel("mock", { idleTtlMs: 60_000 });
    // src's own mock tier (tests/mocks carries a second class for the
    // in-process tier) - identity via name, not constructor.
    expect(model.name).toBe("mock");
  });
});

describe("idle TTL opt-in (the daemon-era default is no internal timer)", () => {
  function createFactory(): PipelineFactory {
    return async (_modelName) => {
      const pipe = async (_text: string, _opts: any) => ({
        data: mockEmbeddingVector(_text),
      });
      pipe.dispose = async () => {};
      return pipe;
    };
  }

  test("default constructs with NO idle release - the daemon owns release", () => {
    const model = new BgeEmbeddingModel("test-model", createFactory());
    expect(model.idleTtlMs).toBe(0);
  });

  test("explicit idleTtlMs opts in", () => {
    const model = new BgeEmbeddingModel("test-model", createFactory(), { idleTtlMs: 50 });
    expect(model.idleTtlMs).toBe(50);
  });
});

describe("node wasm glue path (the D1a node-runtime fix)", () => {
  test("nodeWasmDistDir resolves into the installed onnxruntime-web/dist", () => {
    const dir = nodeWasmDistDir();
    expect(existsSync(dir)).toBe(true);
    expect(dir).toContain(join("onnxruntime-web", "dist"));
  });

  test("pinNodeWasmPaths assigns under node, skips under bun", () => {
    const nodeEnv: { wasm?: { wasmPaths?: string } } = {};
    pinNodeWasmPaths(nodeEnv, "node");
    expect(nodeEnv.wasm?.wasmPaths).toBe(nodeWasmDistDir() + "/");

    const bunEnv: { wasm?: { wasmPaths?: string } } = { wasm: { wasmPaths: "untouched" } };
    pinNodeWasmPaths(bunEnv, "bun");
    expect(bunEnv.wasm?.wasmPaths).toBe("untouched");
  });
});

describe("onnx-node stub (darwin/x64 fallback)", () => {
  // The fake registrars fail loudly: any unexpected registration call in a
  // test is a bug, not an assertion gap.
  const failBun = () => {
    throw new Error("bun registrar called where none was expected");
  };
  const failNode = () => {
    throw new Error("node registrar called where none was expected");
  };

  test("needsOnnxNodeStub is true only for darwin/x64", () => {
    const cases: Array<[string, string, boolean]> = [
      ["darwin", "x64", true],
      ["darwin", "arm64", false],
      ["linux", "x64", false],
      ["linux", "arm64", false],
      ["win32", "x64", false],
      ["win32", "arm64", false],
    ];
    for (const [platform, arch, expected] of cases) {
      expect(needsOnnxNodeStub(platform, arch)).toBe(expected);
    }
  });

  test("bun registrar hands the stub plugin to the injected registrar", () => {
    let registered: OnnxNodeStubPlugin | undefined;
    registerOnnxNodeStubBun((plugin) => {
      registered = plugin;
    });
    expect(registered?.name).toBe("onnxruntime-node-stub");

    // The plugin's setup must intercept exactly the onnxruntime-node
    // specifier with an empty object module.
    let intercepted: string | undefined;
    registered!.setup({
      module: (specifier, factory) => {
        intercepted = specifier;
        const mod = factory();
        expect(mod.exports).toEqual({});
        expect(mod.loader).toBe("object");
      },
    });
    expect(intercepted).toBe("onnxruntime-node");
  });

  test("node registrar passes the data: URL hooks module and parent URL", async () => {
    const calls: Array<[string, string]> = [];
    await registerOnnxNodeStubNode(
      async (specifier, parentURL) => {
        calls.push([specifier, parentURL]);
      },
      "file:///parent/embeddings.ts",
    );
    expect(calls).toHaveLength(1);
    const [specifier, parentURL] = calls[0];
    expect(specifier).toMatch(/^data:text\/javascript,/);
    expect(parentURL).toBe("file:///parent/embeddings.ts");

    // The hooks source must short-circuit exactly the onnxruntime-node
    // specifier and delegate everything else.
    const source = decodeURIComponent(specifier.slice("data:text/javascript,".length));
    expect(source).toContain('"onnxruntime-node"');
    expect(source).toContain("shortCircuit");
    expect(source).toContain("nextResolve");
  });

  test("ensureOnnxNodeStub dispatches to the bun registrar on the broken platform", async () => {
    resetOnnxNodeStubForTests();
    const registered: OnnxNodeStubPlugin[] = [];
    await ensureOnnxNodeStub("darwin", "x64", "bun", (p) => registered.push(p), failNode);
    expect(registered).toHaveLength(1);
    expect(registered[0].name).toBe("onnxruntime-node-stub");
  });

  test("ensureOnnxNodeStub dispatches to the node registrar on the broken platform", async () => {
    resetOnnxNodeStubForTests();
    const calls: Array<[string, string]> = [];
    await ensureOnnxNodeStub("darwin", "x64", "node", failBun, async (specifier, parentURL) => {
      calls.push([specifier, parentURL]);
    });
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toMatch(/^data:text\/javascript,/);
  });

  test("ensureOnnxNodeStub registers nothing on healthy platforms", async () => {
    for (const [platform, arch] of [
      ["darwin", "arm64"],
      ["linux", "x64"],
      ["linux", "arm64"],
      ["win32", "x64"],
      ["win32", "arm64"],
    ]) {
      resetOnnxNodeStubForTests();
      await ensureOnnxNodeStub(platform, arch, "bun", failBun, failNode);
    }
  });

  test("ensureOnnxNodeStub is memoized once per process until reset", async () => {
    resetOnnxNodeStubForTests();
    let count = 0;
    const countBun = () => {
      count += 1;
    };
    await ensureOnnxNodeStub("darwin", "x64", "bun", countBun, failNode);
    await ensureOnnxNodeStub("darwin", "x64", "bun", countBun, failNode);
    expect(count).toBe(1);
    resetOnnxNodeStubForTests();
    await ensureOnnxNodeStub("darwin", "x64", "bun", countBun, failNode);
    expect(count).toBe(2);
  });
});
