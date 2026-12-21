import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";

// BGE-small-en-v1.5 requires a query prefix for asymmetric search.
// Passage (memory content) gets no prefix - the model was trained
// to encode passages without instruction. Exported so the mock model's
// query derivation can apply the same prefix the real pipeline sees.
export const QUERY_PREFIX =
  "Represent this sentence for searching relevant passages: ";

/**
 * Writable directory for the downloaded model files.
 *
 * transformers.js defaults its filesystem cache to a `.cache` folder *inside*
 * its own package directory (`node_modules/@huggingface/transformers/.cache`).
 * That breaks any read-only install - a global `bun install -g`, and Nix store
 * paths in particular - and gets wiped on every reinstall. Anchor the cache in
 * the platform's per-user cache location instead so it survives upgrades and
 * works from an immutable store path.
 *
 *   THATCH_MODEL_CACHE  explicit override (highest priority)
 *   XDG_CACHE_HOME      explicit base dir -> $XDG_CACHE_HOME/thatch/models
 *   macOS              ~/Library/Caches/thatch/models
 *   Windows            %LOCALAPPDATA%\thatch\models
 *   Linux / other      ~/.cache/thatch/models
 *
 * `platform` and `home` are injectable for testing; they default to the real
 * runtime values.
 */
export function modelCacheDir(
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const env = process.env;
  if (env.THATCH_MODEL_CACHE) return env.THATCH_MODEL_CACHE;
  // Respect an explicit XDG override on any platform (some macOS users set it).
  if (env.XDG_CACHE_HOME) return join(env.XDG_CACHE_HOME, "thatch", "models");
  const base =
    platform === "darwin"
      ? join(home, "Library", "Caches")
      : platform === "win32"
        ? (env.LOCALAPPDATA ?? join(home, "AppData", "Local"))
        : join(home, ".cache");
  return join(base, "thatch", "models");
}

/**
 * Interface for an embedding model so tests can supply a mock.
 * `name` is the tag stored alongside each entry so a future reader can tell
 * which model produced a vector; recall discriminates spaces by dimension,
 * not by tag.
 */
export interface EmbeddingModel {
  readonly loaded: boolean;
  readonly name: string;
  load(): Promise<void>;
  queryEmbed(text: string): Promise<Float32Array>;
  passageEmbed(text: string): Promise<Float32Array>;
  dispose(): Promise<void>;
}

/**
 * Factory for creating a Hugging Face feature-extraction pipeline.
 * Injected into BgeEmbeddingModel for testability.
 */
export type PipelineFactory = (modelName: string) => Promise<any>;

const ORT_SYMBOL = Symbol.for("onnxruntime");

let backendConfigured: Promise<void> | null = null;

/**
 * Pins the ONNX runtime before transformers initializes. Memoized: the
 * choice is made once at transformers' module init and cannot be changed
 * afterwards. Exported for tests.
 *
 * Pins globalThis[Symbol.for("onnxruntime")] to onnxruntime-web so
 * transformers' node build creates sessions on its pure-JS/wasm runtime
 * instead of the onnxruntime-node NAPI addon (transformers imports that
 * addon unconditionally, but the pin makes it unreachable). A runtime
 * already chosen by the host (symbol present) is respected, never
 * clobbered. A failed onnxruntime-web import leaves the runtime choice to
 * transformers rather than blocking embedding.
 */
export async function configureBackend(): Promise<void> {
  backendConfigured ??= (async () => {
    if (ORT_SYMBOL in globalThis) return;
    try {
      const ort = await import("onnxruntime-web");
      (globalThis as Record<symbol, unknown>)[ORT_SYMBOL] = ort;
      // Single-threaded wasm: deterministic, and avoids worker_threads,
      // where Bun has known shutdown crashes. Latency at one thread is fine
      // for background embedding.
      ort.env.wasm.numThreads = 1;
    } catch {
      // onnxruntime-web unavailable - transformers selects the runtime itself.
    }
  })();
  return backendConfigured;
}

/**
 * Test hook: clears the configureBackend memo and unpins the onnxruntime
 * global, so a test can exercise the pinning path itself. Needed because the
 * test process is shared across files: initializing the plugin server seeds
 * behaviors, which embeds, which runs configureBackend and pins the symbol
 * as a side effect. Whether that happened before a given test file runs
 * depends on bun's file order, which differs between machines.
 */
export function resetBackendForTests(): void {
  backendConfigured = null;
  delete (globalThis as Record<symbol, unknown>)[ORT_SYMBOL];
}

/**
 * True for the one platform whose onnxruntime-node package ships no native
 * binding. onnxruntime-node installs on darwin/x64 (its package declares the
 * darwin os with no cpu restriction) but publishes bin/napi-v6/ binaries only
 * for darwin/arm64, linux/x64, linux/arm64, win32/x64, and win32/arm64, so the
 * first import of the package throws "Cannot find module
 * '../bin/napi-v6/darwin/x64/onnxruntime_binding.node'" there. Pure function
 * of its arguments so tests can exercise any platform from any host.
 */
export function needsOnnxNodeStub(platform: string, arch: string): boolean {
  return platform === "darwin" && arch === "x64";
}

/** Shape of the Bun plugin object the bun registrar hands to Bun.plugin. */
export interface OnnxNodeStubPlugin {
  name: string;
  setup: (build: {
    module: (
      specifier: string,
      factory: () => { exports: Record<string, never>; loader: string },
    ) => void;
  }) => void;
}

/**
 * The Bun runtime plugin: intercepts the "onnxruntime-node" specifier with an
 * empty module, so transformers' node build loads without the missing native
 * binding. The stub is behaviorally inert - configureBackend's symbol pin
 * makes transformers' native-addon fallback unreachable - it only prevents
 * the static import itself from throwing. The empty default export is enough:
 * transformers binds the namespace once and only reads it in the unpinned
 * fallback branch it can never reach under the pin.
 */
export function onnxNodeStubPlugin(): OnnxNodeStubPlugin {
  return {
    name: "onnxruntime-node-stub",
    setup: (build) => {
      build.module("onnxruntime-node", () => ({ exports: {}, loader: "object" }));
    },
  };
}

/**
 * Registers the stub with Bun's runtime module dispatcher. Caller injects
 * `register` in tests; the default is the real Bun.plugin. Only called after
 * the dispatcher picked the bun runtime, so no Bun-presence guard here.
 */
function bunPluginRegister(plugin: OnnxNodeStubPlugin): void {
  Bun.plugin(plugin as Parameters<typeof Bun.plugin>[0]);
}

async function nodeModuleRegister(specifier: string, parentURL: string): Promise<void> {
  const nodeModule = await import("node:module");
  nodeModule.register(specifier, parentURL);
}

export function registerOnnxNodeStubBun(
  register: (plugin: OnnxNodeStubPlugin) => void = bunPluginRegister,
): void {
  register(onnxNodeStubPlugin());
}

/**
 * The node-side resolve hook, as source for a data: URL. A short-circuit
 * resolve returning an empty ESM module keeps the missing .node file out of
 * resolution entirely. Registered from an inlined data: URL rather than a
 * file: the dist bundle inlines all first-party source into a single file, so
 * no separate hooks file exists at runtime.
 */
const NODE_HOOKS_MODULE_SOURCE = `
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "onnxruntime-node") {
    return { shortCircuit: true, url: "data:text/javascript,export default {}" };
  }
  return nextResolve(specifier, context);
}
`;

const NODE_HOOKS_MODULE_URL = `data:text/javascript,${encodeURIComponent(NODE_HOOKS_MODULE_SOURCE)}`;

/**
 * Registers the resolve hook with node's module customization hooks
 * (module.register). Caller injects `registerModule` in tests; the default
 * awaits the real node:module register. Hooks apply to imports made after
 * registration, which holds because the transformers import is dynamic and
 * happens later in the same factory. module.register() returns undefined at
 * runtime, so ordering rests on empirical verification (probed on node
 * 22.24.0 and 24.22.2), not a documented guarantee.
 */
export async function registerOnnxNodeStubNode(
  registerModule: (specifier: string, parentURL: string) => Promise<void> | void = nodeModuleRegister,
  parentURL: string = import.meta.url,
): Promise<void> {
  await registerModule(NODE_HOOKS_MODULE_URL, parentURL);
}

/**
 * Dispatches the platform-gated stub registration before transformers' first
 * import. On every platform except darwin/x64 this does nothing, which is the
 * impact contract: healthy platforms keep today's path exactly. Memoized once
 * per process like configureBackend (registration is process-global and
 * permanent, so a second call could only re-register the same stub); use
 * resetOnnxNodeStubForTests between test cases.
 *
 * `runtime` defaults from the global Bun object. It is a parameter because
 * Bun is non-configurable on globalThis - tests cannot unset it, so they pass
 * the runtime explicitly with fake registrars instead.
 */
let onnxNodeStubEnsured = false;

export async function ensureOnnxNodeStub(
  platform: string = process.platform,
  arch: string = process.arch,
  runtime: "bun" | "node" = typeof Bun !== "undefined" ? "bun" : "node",
  registerBun: (plugin: OnnxNodeStubPlugin) => void = bunPluginRegister,
  registerNode: (specifier: string, parentURL: string) => Promise<void> | void = nodeModuleRegister,
): Promise<void> {
  if (onnxNodeStubEnsured) return;
  onnxNodeStubEnsured = true;
  if (!needsOnnxNodeStub(platform, arch)) return;
  if (runtime === "bun") {
    registerBun(onnxNodeStubPlugin());
  } else {
    await registerNode(NODE_HOOKS_MODULE_URL, import.meta.url);
  }
}

/**
 * Test hook: clears the ensureOnnxNodeStub memo, mirroring
 * resetBackendForTests. Registration is process-global and permanent; the
 * shared test process must be able to reset the memo between cases.
 */
export function resetOnnxNodeStubForTests(): void {
  onnxNodeStubEnsured = false;
}

const defaultPipelineFactory: PipelineFactory = async (modelName) => {
  // On darwin/x64 transformers' static onnxruntime-node import would throw
  // before anything below runs; register the stub specifier first (no-op on
  // every other platform). Then pin the wasm runtime while transformers'
  // module init can still see it.
  await ensureOnnxNodeStub();
  await configureBackend();
  const { pipeline, env } = await import("@huggingface/transformers");
  // Redirect the model cache out of the (possibly read-only) package tree.
  env.cacheDir = modelCacheDir();
  // Under node, onnxruntime-web loads its wasm glue via blob: URLs, which
  // node's ESM loader rejects (ERR_UNSUPPORTED_ESM_URL_SCHEME). Pointing
  // wasmPaths at the installed package's dist loads the glue from file:
  // URLs instead - the recorded, probe-verified node fix. Bun's blob:
  // loading is proven in production and is left untouched.
  pinNodeWasmPaths(env, typeof Bun !== "undefined" ? "bun" : "node");
  // The ORT_SYMBOL override branch leaves transformers' device allowlist
  // empty, so any named device throws; "auto" bypasses the check and the
  // explicit execution provider does the real work.
  return pipeline("feature-extraction", modelName, {
    device: "auto",
    session_options: { executionProviders: ["wasm"] },
  });
};

/**
 * The directory holding onnxruntime-web's wasm glue (.mjs/.wasm), resolved
 * from the INSTALLED package - never the cwd - so it lands correctly in
 * every install shape (checkout, bundled dist, node_modules install).
 * Exported for tests; consumed by the node branch of pinNodeWasmPaths.
 */
export function nodeWasmDistDir(): string {
  const require = createRequire(import.meta.url);
  const pkgJson = require.resolve("onnxruntime-web/package.json");
  return join(dirname(pkgJson), "dist");
}

/**
 * The D1a engine fix, as its own unit: under node, point onnxruntime-web's
 * wasm loader at the installed package's dist (file: URLs - node's ESM
 * loader rejects the blob: URLs the loader uses by default). Under bun the
 * call is a no-op: bun's blob: loading is proven in production and is left
 * untouched. Exported so tests can pin both branches without loading
 * transformers (transformers' env type does not declare the wasm field;
 * the ort-web object it wraps does - hence the narrow cast inside).
 */
export function pinNodeWasmPaths(env: unknown, runtime: "bun" | "node"): void {
  if (runtime !== "node") return;
  const wasmEnv = env as unknown as { wasm: { wasmPaths?: string } };
  wasmEnv.wasm ??= {};
  wasmEnv.wasm.wasmPaths = nodeWasmDistDir() + "/";
}

/**
 * The idle-release window for an in-process model holder with no idle exit
 * of its own: the resolver's knob-off branch opts in with this constant.
 * The constructor default is 0 (no release) - the daemon is the only
 * knob-on holder and its idle exit owns release.
 */
export const DEFAULT_IDLE_TTL_MS = 10 * 60 * 1000;

export interface BgeEmbeddingModelOptions {
  /**
   * Idle milliseconds before the pipeline's sessions are released.
   * A later embed lazily re-loads. 0 disables idle release.
   */
  idleTtlMs?: number;
}

/**
 * The embedding model every surface uses when THATCH_MODEL is unset. Lives
 * here beside the factory: the daemon's hello handshake compares this name
 * ACROSS processes, so every construction site must read one constant - a
 * drifted hand-copied default would read as a model mismatch and silently
 * local-lock every session.
 */
export const DEFAULT_EMBEDDING_MODEL = "Xenova/bge-small-en-v1.5";

/**
 * Lazy-loads an embedding model via @huggingface/transformers.
 * Model files (~34 MB for the default) are downloaded once and cached by HF Hub.
 */
export class BgeEmbeddingModel implements EmbeddingModel {
  #modelName: string;
  #pipelineFactory: PipelineFactory;
  #idleTtlMs: number;
  #pipe: any = null;
  #loading: Promise<void> | null = null;
  #idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    modelName: string = DEFAULT_EMBEDDING_MODEL,
    pipelineFactory?: PipelineFactory,
    options: BgeEmbeddingModelOptions = {},
  ) {
    this.#modelName = modelName;
    this.#pipelineFactory = pipelineFactory ?? defaultPipelineFactory;
    // Default 0 = no idle release. The daemon constructs with the default
    // (its idle exit owns release); long-lived in-process holders (the
    // resolver's knob-off branch) opt in explicitly.
    this.#idleTtlMs = options.idleTtlMs ?? 0;
  }

  get loaded(): boolean {
    return this.#pipe !== null;
  }

  get name(): string {
    return this.#modelName;
  }

  /** The configured idle-release window (0 = none). Test/introspection. */
  get idleTtlMs(): number {
    return this.#idleTtlMs;
  }

  // Memoizes the in-flight load so concurrent embed calls share one model
  // initialization. A failed load clears the memo so a later call can retry.
  async load(): Promise<void> {
    if (this.#pipe) return;
    this.#loading ??= (async () => {
      this.#pipe = await this.#pipelineFactory(this.#modelName);
    })().catch((err) => {
      this.#loading = null;
      throw err;
    });
    await this.#loading;
  }

  async queryEmbed(text: string): Promise<Float32Array> {
    return this.#embed(QUERY_PREFIX + text);
  }

  async passageEmbed(text: string): Promise<Float32Array> {
    return this.#embed(text);
  }

  async #embed(text: string): Promise<Float32Array> {
    // Clear any pending idle timer before touching the pipeline. The timer
    // must never fire while an embed is in flight - its callback releases
    // the pipeline this call is about to use.
    this.#clearIdleTimer();
    try {
      await this.load();
      const pipe = this.#pipe;
      const output = await pipe(text, {
        pooling: "mean",
        normalize: true,
      });
      // Copy the vector before releasing the tensor: the real Tensor's data
      // getter exposes memory the disposer frees.
      const data = new Float32Array(output.data);
      if (typeof output?.dispose === "function") {
        try {
          await output.dispose();
        } catch {
          // Tensor release is best-effort; the copied data is already valid.
        }
      }
      return data;
    } finally {
      this.#armIdleTimer();
    }
  }

  /**
   * Releases the pipeline's ONNX sessions. The host calls this during
   * graceful shutdown. The NAPI wrap finalizers whose survival panicked
   * Bun at teardown (oven-sh/bun#34664) belonged to the removed native
   * backend; the dispose call stays as interface contract - every
   * EmbeddingModel is await-disposed before its process exits - and as
   * native-memory hygiene for the wasm runtime.
   *
   * The idle timer releases on the same principle during normal operation:
   * the plugin's dispose hook is best-effort because opencode can exit
   * without running it, so sessions are also freed after a quiet period.
   *
   * Best-effort by design: dispose never throws, and a failed release is
   * indistinguishable from never loading. An embed call after dispose just
   * lazily re-loads the model.
   */
  async dispose(): Promise<void> {
    this.#clearIdleTimer();
    // An in-flight load memoizes a rejecting promise on failure. Await it
    // defensively so its error neither escapes dispose nor kills the teardown.
    if (this.#loading) {
      try {
        await this.#loading;
      } catch {
        // Load failed - nothing was loaded, so nothing to release.
      }
    }
    await this.#release();
  }

  async #release(): Promise<void> {
    const pipe = this.#pipe;
    this.#pipe = null;
    this.#loading = null;
    if (!pipe) return;
    try {
      await pipe.dispose();
    } catch {
      // Best-effort - see dispose's doc comment.
    }
  }

  #armIdleTimer(): void {
    if (this.#idleTtlMs <= 0) return;
    this.#clearIdleTimer();
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null;
      this.#release().catch(() => {
        // Idle release is best-effort; a failed release retries on dispose.
      });
    }, this.#idleTtlMs);
    // Never hold the host process open for an idle timer.
    this.#idleTimer.unref?.();
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }
  }
}

/**
 * Derives one deterministic embedding vector from the exact input text
 * (xorshift over the character codes). Shared by the mock model class here
 * and the in-process test mock in tests/mocks/embeddings.ts, so the vector
 * algorithm cannot drift between the in-process and subprocess tiers.
 */
export function mockEmbeddingVector(text: string, dims = 384): Float32Array {
  let h = 0;
  for (let i = 0; i < text.length; i++) {
    h = ((h << 5) - h) + text.charCodeAt(i);
    h |= 0;
  }
  h ^= 0x9e3779b9; // avoid the degenerate all-zero state for empty input

  const vec = new Float32Array(dims);
  for (let i = 0; i < dims; i++) {
    h ^= h << 13;
    h ^= h >>> 17;
    h ^= h << 5;
    h |= 0;
    vec[i] = h / 0x80000000;
  }
  return vec;
}

/** The model name the embedding factory maps to MockEmbeddingModel. */
export const MOCK_MODEL_NAME = "mock";

/**
 * The hermetic model behind THATCH_MODEL=mock. Deterministic vectors from
 * the exact input text - the query path applies the same QUERY_PREFIX the
 * real pipeline applies - with no network, no download, and no ONNX
 * runtime. Supported in production source on purpose: the spawned tiers
 * (MCP server, embed daemon, hook one-shots) need embeds that succeed and
 * reproduce bit-for-bit across processes, which is what makes the
 * integration tests and the QA use cases hermetic. Without this branch,
 * THATCH_MODEL=mock in the QA suites had no effect: every embed failed.
 */
export class MockEmbeddingModel implements EmbeddingModel {
  readonly loaded = true;
  readonly name = MOCK_MODEL_NAME;

  async load(): Promise<void> {}

  // Nothing was loaded, so there is nothing to release; the await keeps the
  // dispose-before-exit contract callers rely on.
  async dispose(): Promise<void> {}

  async queryEmbed(text: string): Promise<Float32Array> {
    return mockEmbeddingVector(QUERY_PREFIX + text);
  }

  async passageEmbed(text: string): Promise<Float32Array> {
    return mockEmbeddingVector(text);
  }
}

/**
 * The model name the embedding factory maps to FailingEmbeddingModel.
 */
export const FAILING_MODEL_NAME = "fail";

/**
 * The hermetic failure model behind THATCH_MODEL=fail: load() always
 * throws, deterministically, with no network and no ONNX runtime. Test
 * tier, like MockEmbeddingModel: it lets the degraded paths (the CLI's
 * lexical-search fallback, clean-error exits) be exercised end to end
 * without simulating a real runtime failure. It also pins the posture
 * every embed caller must keep: a load failure is a clean one-line
 * degrade, never a stack dump.
 */
export class FailingEmbeddingModel implements EmbeddingModel {
  readonly loaded = false;
  readonly name = FAILING_MODEL_NAME;

  async load(): Promise<void> {
    throw new Error("no available backend found (simulated model failure)");
  }

  async queryEmbed(_text: string): Promise<Float32Array> {
    await this.load();
    return new Float32Array(0);
  }

  async passageEmbed(_text: string): Promise<Float32Array> {
    await this.load();
    return new Float32Array(0);
  }

  // Nothing was loaded, so there is nothing to release; the sync no-op
  // body satisfies the dispose-before-exit contract callers rely on.
  async dispose(): Promise<void> {}
}

/**
 * Thrown when an embedding call fails on a tool write path - any cause,
 * not just the known node wasm failure. The write boundaries in
 * tool-defs.ts wrap it around the clean one-line "not saved" sentence;
 * the CLI's catch treats it as already-rendered (no re-wrapping) and the
 * MCP server's tools/call catch renders its message as the tool error.
 */
export class EmbeddingUnavailableError extends Error {}

/**
 * The embedding factory: one name, one model implementation. Every
 * construction site that honors THATCH_MODEL builds through this - the
 * plugin, the MCP server, the daemon, and the CLI embed commands - so the
 * mock branch is reachable from every tier at once. Options pass through
 * to the BGE model (the resolver's knob-off branch uses them to opt back
 * into the 10-minute idle release); the mock/fail tiers ignore them.
 */
export function createEmbeddingModel(
  modelName: string,
  options: { idleTtlMs?: number } = {},
): EmbeddingModel {
  if (modelName === MOCK_MODEL_NAME) return new MockEmbeddingModel();
  if (modelName === FAILING_MODEL_NAME) return new FailingEmbeddingModel();
  return new BgeEmbeddingModel(modelName, undefined, options);
}
