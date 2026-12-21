# Embedding daemon rethink: one engine, one resolver, no copies

Refinement status: deep mode (in progress - this is the working draft).
Origin: Jeff's 2026-12-21 dispatch. The Nov 19 plan
(`docs/plans/embedding-daemon.md`, graduated - git history keeps it) shipped
in v0.5.0 and closed issue #26. This plan is the RETHINK it earned: collapse
the embedding-management surfaces the daemon did not replace.

## Synopsis

The embed daemon exists and works (field-verified: per-session servers 38 MB
median, swap 43.6 -> 13.2 GB across the cutover, issue #26). But three
different embedding policies still run side by side, and the engine cannot
run under node at all as shipped - a gap with a proven one-line fix. This
plan adds that fix, makes the daemon runtime-aware (bun preferred, node
capable), routes every caller through one resolver, and deletes the
in-process machinery the daemon made redundant: the `SharedModelPool` and
the client's in-process fallback state machine. The model's internal
idle-release timer becomes opt-in (the knob-off branch keeps it), and the
darwin/x64 stub stays in both runtime shapes (the node-capable daemon needs
it). The end state is one process that ever loads ONNX per knob-on session
fleet, one resolution policy, a strictly smaller surface, and semantic
memory working on every runtime the launcher already supports.

## Current state: the inventory (verified 2026-12-21, worktree at d76c457)

Every surface that manages, loads, shares, degrades, or stubs the embedding
model today:

1. **The daemon** - `src/embed-daemon/` (1217 lines): `protocol.ts` (85),
   `socket.ts` (35), `supervisor.ts` (136), `client.ts` (503), `daemon.ts`
   (458). One daemon per DB path; sqlite-lock single ownership; bind before
   load; idle exit after 30 min (`daemon.ts:57`); hello+embed protocol.
2. **The client resolver** - `client.ts:501` `resolveEmbeddingModel`, used
   ONLY by the MCP server (`src/mcp.ts:217`). Policy states: unresolved ->
   remote or local-locked (terminal for the process); per-request fallback
   to a lazy in-process model; consecutive-timeout cooldown.
3. **The opencode plugin** - `src/runtime.ts:88` holds a process-wide
   `SharedModelPool`; `src/runtime.ts:372-373` acquires per db path. The plugin
   NEVER contacts the daemon: each opencode serve process loads and holds
   its own `BgeEmbeddingModel` copy (refcounted within the process only).
4. **The CLI one-shots** - `src/cli/commands/memory.ts:169` (search),
   `:249` (remember), and `src/cli/commands/user-model.ts:181` (user-model
   import, which re-embeds imported rows with its own degrade catch at
   `:207-212`) construct `createEmbeddingModel` directly, embed
   in-process, never resolve the daemon (recorded non-goal in the graduated
   plan; comment at `memory.ts:165-168`).
5. **The in-process engine** - `src/embeddings.ts` (599 lines):
   `BgeEmbeddingModel` (`:342`) with a 10-minute internal idle-release timer
   (`:275`); `SharedModelPool` (`:294`); `defaultPipelineFactory` (`:251`);
   the wasm backend pin (`configureBackend`, `:85`); the darwin/x64
   onnxruntime-node stub in BOTH runtime shapes (bun plugin `:148`, node
   module.register hooks `:184-209`, dispatch `:225`); the mock and failing
   hermetic models (`:518`, `:553`); the factory (`:595`);
   `EmbeddingUnavailableError` (`:583`).
6. **The degrade paths** - write boundary `embedOrFail`
   (`src/tool-defs.ts:102-108`); read-path lexical fallbacks (tool-defs
   recall, CLI search `memory.ts:171-189`); clean-error CLI write exit
   (`memory.ts:263-276`); MCP tools/call error rendering.
7. **The launcher** - `bin/thatch` prefers NODE (row 1: node >= 22.13 with
   working `node:sqlite` plus a shipped `dist/thatch.js`) over bun (row 2).
8. **The supervision** - `supervisor.ts:46` spawns the daemon with
   `process.execPath + process.argv[1]` - whatever runtime ran the caller.
9. **Sideband** - `src/sideband.ts` lets hook processes ask the warm MCP
   server to embed + search; the server side uses the session's model, so
   hooks ride the daemon transitively when it is healthy. Out of scope here.
10. **Observability/config** - doctor's four-branch embed-daemon check
    (`src/doctor.ts:180-230`); `embedDaemon.idleExitMinutes` config section;
    env knobs `THATCH_EMBED_DAEMON`, `THATCH_EMBED_DAEMON_IDLE_MS`,
    `THATCH_MODEL` (`src/env-knobs.ts`).
11. **Tests/QA** - `tests/embeddings.test.ts` (667), `tests/embed-daemon/`
    (1280), `tests/mocks/embeddings.ts`, `tests/clean-env.ts` (forces
    `THATCH_EMBED_DAEMON=off`), `tests/qa/auto/uc-151` (daemon share +
    fallback), `tests/qa/auto/uc-163` (mcp degrade), `tests/mcp-boot.test.ts`
    (off pins local path).

Terminology guard: "daemon" in `src/runtime.ts`, `src/chat.ts`,
`src/capabilities.ts` comments means OPENCODE's serve daemon, not the embed
daemon. This plan never touches the opencode daemon.

## Problems being solved

**P1 - Three embedding policies.** MCP sessions resolve the daemon;
opencode plugin sessions pool in-process; CLI one-shots construct directly.
Each policy carries its own lifecycle code, its own failure posture, and its
own tests. The daemon was built to replace per-process copies, and two of
the three copy-holders are still copy-holders.

**P2 - The engine cannot run under node as shipped, but the failure has a
proven one-line fix.** The supervisor re-execs the daemon under the caller's
runtime (`supervisor.ts:46`), and the launcher prefers node (`bin/thatch`
row 1). Under node, onnxruntime-web's wasm session cannot load as shipped:
its glue loads via a blob: URL, which node's ESM loader rejects
(ERR_UNSUPPORTED_ESM_URL_SCHEME; recorded in `embeddings.ts:549-551` from
probes of node 22.22.2 and 24.22.2, and re-confirmed live on this machine's
node v24.22.2 on 2026-12-21). A node-served install therefore has NO
semantic memory today - `docs/user/setup.md`'s Limitations section (from
c886e3f) documents exactly this. The fix is proven, not speculative: setting
`ort.env.wasm.wasmPaths` to the installed onnxruntime-web package's `dist/`
directory makes the engine load its glue from file: URLs, which node
accepts. Live probes on 2026-12-21 with the real model: node v22.22.2
EMBED_OK (384 dims, norm 1.0) and node v24.22.2 EMBED_OK (384 dims,
norm 1.0); as-shipped, both fail. The probe script and captured outputs are
committed with this plan as **Appendix A** (re-runnable evidence). The same
fix is what makes a runtime-aware daemon possible: the
engine works under bun (as shipped) AND under node (with the fix), so the
daemon can follow whatever capable runtime spawned it.

**P3 - Dead weight the daemon made redundant.** `SharedModelPool` exists to
share one model across plugin instances INSIDE one process - pointless when
the model lives in another process. The client's lazy local fallback
(`client.ts` localFactory/localEmbed/local-locked) re-creates per-process
copies, the exact thing issue #26 removed, on every daemon hiccup. The
model's internal 10-min idle timer duplicates the daemon's idle exit as a
second release mechanism inside the one process that no longer needs it.
(The darwin/x64 stub is NOT dead weight: with a node-capable daemon it stays
load-bearing - see D6.)

## Design

### D1: The engine gets a proven node fix; the daemon becomes runtime-aware

**D1a - The engine fix (wasmPaths).** `defaultPipelineFactory`
(`embeddings.ts:251`) sets `ort.env.wasm.wasmPaths` to the installed
onnxruntime-web package's `dist/` directory (resolved from the package
itself via createRequire/import.meta.resolve - never cwd), GATED to node
(`typeof Bun === "undefined"`): bun's blob: loading is proven in production
every day and is left untouched; node's blob: rejection is the recorded and
live-probed failure (P2). This is a root-cause fix for the node-side wasm
gap (#31's underlying failure), not a workaround: live probes 2026-12-21,
real model - node v22.22.2 EMBED_OK (384 dims, norm 1.0), node v24.22.2
EMBED_OK (384 dims, norm 1.0); as-shipped, both fail. Consequence: an
in-process model works under node too, which upgrades the knob-off escape
hatch on node-served installs from always-degrade to functional (darwin/x64
still needs the stub's import protection - D6 keeps both stub shapes).

**D1b - Runtime-aware spawn.** The supervisor's spawn command becomes:
probe bun on PATH with the existing `which()` helper
(`src/runtime-ops.ts:53-67` - a tested, exec-bit-verifying PATH scan; do NOT
hand-roll a new one), plus one fixed-path fallback (`~/.bun/bin/bun`,
existence + exec bit) for GUI-launched processes whose inherited PATH
dropped the shell's rc additions - a deliberate application of the
cross-process-anchor precedent (`client.ts:50-62`: what no shell can vary).
A probe hit from EITHER source is then VALIDATED before it wins
(`bun --version` exits 0):
existence alone is not capability, and a broken bun first on PATH - the
exact field case `mcp-boot.test.ts:98-116` documents - must fall through to
the caller's proven runtime rather than starve it of a daemon. If no probe
hit validates, spawn under the CALLER's own runtime
(`process.execPath` with a package-rooted entry): under a bun caller
that is the proven bun engine; under a node caller it is the engine D1a
just fixed (any node that ran the caller through bin/thatch already passed
its node:sqlite + dist probe; a direct `node dist/thatch.js` invocation
bypasses the launcher's probe - that entry shape is outside the plan's
supported surface, and D8 remains the backstop if such a caller's runtime
cannot embed). Residual risk, accepted: `--version` validation
is weaker than bin/thatch's probe - an old-but-alive bun passes it and the
daemon may fail at embed time; the failure is bounded (D8 self-exit plus
the client cooldown re-spawn path), and no population regresses (a
node-caller had no semantic memory today anyway - that is exactly who D1a
uplifts).

**D1c - The package root derives from the supervisor MODULE, never
argv[1].** `process.argv[1]` is thatch's own entry in the CLI and MCP
regimes, but after D2 the resolver also runs inside opencode's serve
process, where `argv[1]` is OPENCODE's entry - an argv[1]-based walk-up
would find opencode's package root and target a spawn file that does not
exist, breaking every plugin-regime spawn (the primary D2 consumer). The
root therefore derives from the supervisor module's own location
(`import.meta.url`), which sits inside the thatch package in every regime
(`src/embed-daemon/` in source and dev-shim checkouts, `dist/` in the
bundled shape, `node_modules/thatch/` in npm installs): walk up at most
three directories to the first package.json. The entry file follows the
runtime: `bin/thatch.ts` under bun (TypeScript source ships in every
install shape - package.json "files", verified 2026-12-21), `dist/thatch.js`
under node (the packaged bundle). `argv[1]` keeps its current role only
where it is verifiably thatch's entry (the CLI/MCP self-runtime fallback
when the module-relative walk somehow fails).

The spawn command is already an injectable `SupervisorDeps` seam
(`supervisor.ts:27-41`); D1b lands as a new `deriveSpawnCommand (wrapped as the deps default)` body with
`defaultSpawn` unchanged.

The bar this meets (the desk's, 2026-12-21): NO population that has
semantic memory today may lose it. Bun-path users keep the bun daemon;
node-served users - who have NO semantic today (P2, setup.md's Limitations)
- gain it. Nobody regresses.

### D2: One resolver for every caller

`resolveEmbeddingModel(dbPath, modelName, mode)` becomes the only way any
caller obtains a model:

- **MCP server** - unchanged (already resolves; `mcp.ts:217`).
- **opencode plugin** - `runtime.ts` replaces the `SharedModelPool` acquire
  with the resolver, held at the SAME scope the pool had: the pool was a
  process-wide MAP keyed by db path (`runtime.ts:88`), so the replacement
  is a resolver memo keyed by (db path, model) - one resolver per (serve
  process, db path, model), NOT one flat resolver per serve process. One
  v2 serve process can host plugin instances for multiple locations
  (different db paths, each with its own socket under D7), and a flat
  resolver bound to the first instance's db path would silently mis-route
  every other location in that process; per-INSTANCE resolvers would
  instead probe independently and multiply the stderr notes. The serve
  process stops holding any ONNX
  model; its dispose path drops the pool-release hook. Rationale for the
  change: the pool shares a model across plugin instances within ONE
  process, but the process itself is one of N model copies on the machine;
  the daemon is the sharing boundary that actually counts (the original #26
  asymmetry, finally closed on the opencode side). The graduated plan
  excluded the plugin explicitly ("SharedModelPool stays exactly as is",
  rationale: the pool already gives every session one model "for free");
  this plan is the follow-up that record pointed at - the free model is
  still one of N copies on the machine.
- **CLI one-shots** - search and remember resolve through the same resolver.
  The graduated plan's non-goal (one-shots never spawn the daemon) is
  dropped deliberately: one policy beats two, and a one-shot that benefits
  from an already-running daemon pays only a probe. A one-shot on a daemon-
  less machine spawns one, which then serves later one-shots and sessions
  for 30 idle minutes - better on balance than every one-shot loading its own
  34 MB model copy.

Knob semantics preserved: `THATCH_EMBED_DAEMON=off` short-circuits the
resolver and constructs the in-process model directly - exactly as today,
WITH the 10-minute idle release (the factory signature gains an options
pass-through so the off-branch can carry D5's opt-in; a bare
`createEmbeddingModel(modelName)` call would after D5 construct with the
new no-TTL default and silently lose the off-branch's release). The
hermetic tiers (tests/clean-env.ts, QA runner, uc-163)
keep working unchanged, and the field escape hatch keeps its meaning.

### D3: Remote-only wrapper; the fallback is deletion, not a copy

`RemoteEmbeddingModel` loses the lazy local model entirely: no
`localFactory`, no `localEmbed`, no local-locked state. When the daemon
cannot serve an embed, the resolver raises `EmbeddingUnavailableError` and
the EXISTING degrade paths do their job (write boundary -> clean "not
saved"; read paths -> lexical fallback / unavailable line). With the knob
ON, no caller ever constructs a real ONNX model again - only the daemon
does. The knob-off branch (D2) is the one deliberate exception: it
constructs in-process exactly as today.

Failure posture (the mission's "degrade how? respawn? both?"): both, with
one cooldown mechanism.

### D4: Resolver policy - a per-embed decision table, not a stored machine

The five-state machine of the first draft overstated what persists. The
client already dials, handshakes, and embeds on a fresh connection for every
request (`client.ts:424-442`), the supervisor already dedups spawns per
process (`supervisor.ts:121-132`), and mid-life model mismatch is caught by
the per-embed hello - so the resolver's entire STORED state is three things:
the knob read, one cooldown timestamp, one consecutive-failure counter
(today's `#cooldownUntil`/`#consecutiveTimeouts` fields, reused in place -
the pattern lens verified this machinery exists and fits).

Per-embed decision table (every row is a journey a caller can take; the
stored state only selects among rows):

| # | Stored state at embed | What happens | Result |
|---|---|---|---|
| 1 | knob off | in-process model (today's semantics, with its 10-min idle release - see D5) | vector, or that model's own degrade |
| 2 | knob on, cooldown active (60s or 30min window) | fail fast, no socket contact | `EmbeddingUnavailableError` |
| 3 | knob on, probe ok, model match | embed round trip | vector |
| 4 | knob on, probe ok, model MISMATCH | fail; one-time note naming both models | `EmbeddingUnavailableError` |
| 5 | knob on, probe fail | one spawn attempt (D1b), wait up to ~2s, re-probe | vector, or row 7 |
| 6 | knob on, probe ok, embed fails (timeout, error response, transport) | fail; failure counter += 1 | `EmbeddingUnavailableError` |
| 7 | after a failed attempt | cooldown armed: 60s normally; 30 MINUTES once the counter reaches 3 | next embed takes row 2 |

Cold-start protection (row 5's extension): the embed that TRIGGERED a spawn
runs with an EXTENDED per-request timeout (internal constant, on the order
of 30s instead of 2s) instead of failing at 2s while the fresh daemon loads
its model - bind-before-load means the daemon answers hello instantly while
the ONNX load is still running, so without this extension the first embed
after every spawn would time out and render a "not saved" write for a daemon
that becomes healthy seconds later. Today's silent in-process fallback
covered this window; D3 deletes the fallback, so the extended timeout is
what preserves first-touch writes. A minutes-long FIRST-EVER model download
(still no HF cache) can outlast even the extended window: retries at the
normal 2s timeout count as consecutive failures, so a download outlasting
~two cooldown cycles (~2.5 min) lands the client in the 30-minute
starvation window - embeds recover at its expiry, once the download has
finished. Named in the migration deltas, where today's alternative was the
session blocking silently for minutes. (Declined alternative: extending
the cold-start timeout to timeout-class retries would slow the fast-fail
contract for the hang class - three consecutive hangs would cost 90s of
waiting per client instead of 6s - adding failure-class-conditional
timeout machinery to polish a one-download-per-machine edge.)

The 30-minute escalation owns the HANG class specifically - a daemon that
accepts the embed and never answers cannot count its own failures (D8
cannot see it), and its idle timer re-arms at embed RECEIPT
(`daemon.ts:373-376`), so at a 60s retry cadence it would stay alive
forever; starving it of embeds for 30 idle minutes lets its idle exit fire.
The ERROR class is D8's: a daemon that answers with errors self-exits after
three, typically before any client escalates - and if a client's counter
has already armed the 30-minute window when the daemon dies, the client
simply fails fast through an already-healthy-again window (a bounded,
self-limiting cost). The escalation is thus the backstop for exactly the
failures the daemon cannot self-report. Per-request timeouts stay: a wedged
daemon must fail an embed fast (the cold-start extension applies only to
the spawning embed, once).

Two requirements the table implies and the changeset must carry:

- **Arming a cooldown resets the supervisor's spawn memo REGARDLESS of the
  memoized outcome (cleared at arm time).**
  `ensureDaemonRunning` memoizes the first outcome,
  whatever it is - a resolved `"failed"` AND a resolved `"running"` -
  clearing only on a thrown rejection (`supervisor.ts:121-132`), and the
  memo is a single module-level promise capturing the FIRST caller's deps.
  After D2/D7 one serve process hosts resolvers for several (db path,
  model) pairs, each with its own socket and daemon, so the memo becomes a
  Map keyed by socket path: the second resolver's spawn call must not
  inherit the first resolver's memoized outcome for a different socket
  (today that mismatch self-recovers but burns a spurious 60s cooldown and
  undercuts AC6's second-location behavior in that window; today's pool
  serves a second db path immediately). `resetSpawnMemo()` takes the socket
  path. The stale
  `"running"` memo is the more common trap: every boot-spawning session
  holds one, and without the reset its post-cooldown row 5 would return
  the memo instantly and never re-spawn. The MECHANISM is the per-socket
  `resetSpawnMemo(socketPath)` export (clearing that socket's `active`
  entry), called by the resolver when it arms a cooldown - the one
  cross-module seam, tested from both sides (supervisor.test.ts's
  memo cases, including the second-(db, model)-in-one-process case;
  client.test.ts's cooldown cases, plus a case that a reset
  racing an in-flight spawn is safe: a second concurrent
  `ensureDaemonRunning` call is bounded by the daemon's own sqlite lock
  arbitration, so the worst case is one loser exiting quietly - but the
  test pins that the reset does not double-spawn within one cooldown
  window). The supervisor module
  doc's "ONE spawn attempt per process" is rewritten per-socket in the
  same changeset.
- **A success resets the failure counter** (today's client already does
  this on timeouts; it extends to every failure class).

Row-boundary note: the word "probe" carries two meanings in this plan -
the client's resolve-time `#probe` and the per-embed connect+hello
exchange. In the table it always means the per-embed exchange: row 5's
"probe fail" covers connect- and hello-stage failures (the spawn path);
row 6's failures are post-hello embed-stage outcomes (a timeout while
embedding, an error response to the embed, a transport drop mid-embed).
Row 4 (mismatch) arms the STANDARD 60s cooldown - uniform with row 6 - but
does not increment the failure counter (the counter counts embed-stage
failures, matching D8's counting domain). Steady-state cost of a standing
mismatch: at most one connect+hello per cooldown expiry (rows 2 and 4
alternate); recovery after the daemon's model changes back waits out the
armed window, then row 3 succeeds on the next embed.

Worst-case automatic recovery: one 60s cooldown for a dead daemon; one
30-minute starvation cycle for an alive-but-broken one. No process restart
in either case.

### D5: The daemon owns idle release; the model's timer becomes opt-in

Recorded context first: the graduated plan explicitly chose the opposite
for the daemon ("The model inside the daemon keeps BgeEmbeddingModel's
existing 10-minute idle release, so a daemon past a burst holds runtime
baseline only until exit"). That rationale loses under this plan's
constraints and the reversal is deliberate: the daemon is now the ONLY
knob-on holder, its idle EXIT releases the whole process, and an inner
timer releasing sessions while the daemon lives converts every burst gap
> 10 min into a cold reload - the exact warmth the daemon exists to
provide. The knob-off branch has no idle exit to rely on, so it keeps the
timer.

Provenance note (Jeff's 2026-12-21 answers, verified at source): the
10-minute TTL was born at that value in fbf2594 (2026-09-10, no commit
body) - two months BEFORE the daemon existed, and it has never been 30.
The 30-minute value is the original DAEMON-era release design - the
daemon's own idle exit (`DEFAULT_IDLE_EXIT_MS`, c0164d0,
`embedDaemon.idleExitMinutes` default 30), which D5 keeps as the one
release mechanism. The reversal therefore restores the daemon-era design
value rather than overturning it; what becomes opt-in is the pre-daemon
inherited timer.

`BgeEmbeddingModel`'s 10-minute internal idle TTL (`embeddings.ts:275`,
`#armIdleTimer`/`#clearIdleTimer`, the `idleTtlMs` option) stops being the
default and becomes an opt-in constructor option (default 0 = no idle
release). The daemon constructs its model WITHOUT the timer; the resolver's
knob-off branch constructs WITH the timer at today's 10 minutes - an
in-process model in a long-lived caller process has no idle exit to release
it, and losing that release would reintroduce the per-session residency
problem issue #26 measured (the escape hatch must not resurrect it). The
dispose-before-exit contract is untouched (the daemon's shutdown already
awaits in-flight embeds and disposes). The `EmbeddingModel` interface keeps
`dispose()`; the mock/fail models keep their no-op disposables.

### D6: The stub stays in both runtime shapes; the engine fix slots beside it

The first draft deleted the node-shape stub; the runtime-aware daemon (D1b)
reverses that. A node-spawned daemon on darwin/x64 hits transformers'
unconditional static `onnxruntime-node` import, which throws there (no
shipped binding - the intel-mac plan's verified root cause), so the node
module-register hooks (`embeddings.ts:166-209`) remain load-bearing. What
changes beside them: `defaultPipelineFactory` adds the D1a wasmPaths fix
(node-gated), and the `FailingEmbeddingModel` doc comment
(`embeddings.ts:549-551`) - whose "under node the real failure is the blob:
URL rejection" rationale the fix retires - is rewritten in the same
changeset (its hermetic-tier role survives; only the stale runtime claim
goes). Both stub shapes, the platform gate, and the `configureBackend` pin
are kept as shipped.

### D7: Multi-db-path AND multi-model addressing

The socket addressing gains the model name: per-(db-path, model) sharing
moves from the pool's map key to the socket path
(`/tmp/thatch-<uid>/thatch-<sha256(dbPath + "\0" + modelName)[:16]>/embed.sock`).
One daemon per db path PER MODEL - sessions using different `THATCH_MODEL`
values get different daemons instead of a permanent mismatch lockout.

Why the model enters the address: today a session whose `THATCH_MODEL`
differs from the daemon's mismatchs at hello and degrades to its own
in-process model - it works. Under D3 there is no in-process escape, so
without model keying a direnv'd session with a local `THATCH_MODEL` would
lose embedding for the daemon's whole lifetime whenever another session
spawned the daemon first (the pre-mortem's S1 capability regression). With
keying, that session spawns and uses its own daemon; the hello mismatch
check stays as handshake-integrity defense but should never fire in
practice. The cost is honest: two models in active use on one db path means
two daemons - which is correct, since different models are different vector
spaces that cannot share work anyway (the model-switch memories record the
orphaned-rows implications of that same fact). The doctor probes the socket
the local configuration would use (env's `THATCH_MODEL` or the default).

Signature ripple, enumerated (the shared helpers force it): `embedSocketPath`
AND `embedLockPath` both become model-keyed through the shared
`embedCacheDir`, which means the daemon's default socket/lock derivation
(`daemon.ts:127-128`), the doctor's lock probe (`doctor.ts:207`) as well as
its socket probe, and every test/QA call site that passes a db path gain the
model parameter. Callers that only know the db path (the doctor's
config-less probes) pass the effective model the local configuration
resolves to.

Two db paths on one machine = one daemon each (per model); no new code
beyond the hash input; the pool's keying role is deleted with the pool.

### D8: A daemon that cannot embed dies fast

The daemon counts consecutive FAILED EMBED-STAGE attempts (a model-load
failure under node, a corrupted model cache - errors thrown while
producing a vector) and shuts itself down after three in a row. Protocol
refusals that also return `ok:false` ("hello required before embed", "one
embed per connection") do NOT count: a buggy client must not be able to
kill the daemon. A daemon that cannot embed is worthless, and today it
stays
alive: its idle timer re-arms at embed REQUEST receipt (`daemon.ts:373-376`),
so retrying clients keep it alive indefinitely while it serves nothing but
errors. Self-exit releases the sqlite lock at process death, so the next
spawn attempt immediately takes over. This is server-side behavior only -
no protocol change (the wire format already carries everything needed; the
version field in hello is what the existing skew note reads).

The client-side starvation rule (D4) covers the failure class D8 cannot
see: a daemon that HANGS on embeds cannot count its own failures. The two
mechanisms own disjoint classes - fast deaths self-exit in seconds; hangs
starve into an idle exit within one 30-minute cycle.

## The cleanup map

| Surface | Verdict | Notes |
|---|---|---|
| `SharedModelPool` class + runtime.ts pool wiring | DELETE | ~50 lines + tests; replaced by the resolver |
| Client local fallback (localFactory, localEmbed, local-locked, handshake-fallback branch) | DELETE | ~150 lines + tests; replaced by EmbeddingUnavailableError + existing degrade paths |
| Client consecutive-timeout counter + cooldown | ABSORB | collapsed into the single D4 cooldown (two durations, one counter) |
| `BgeEmbeddingModel` idle TTL machinery | MODIFY | becomes opt-in (default off): daemon runs without it, knob-off callers keep it (D5) |
| Node-shape stub (hooks source, register, runtime dispatch) | KEEP | the node-capable daemon needs it on darwin/x64 (D6); D1a slots the wasmPaths fix beside it |
| Bun-shape stub + `configureBackend` pin | KEEP | the daemon's engine needs both |
| `BgeEmbeddingModel`, factory, mock/fail models, `EmbeddingUnavailableError` | KEEP | the daemon's engine + hermetic tiers |
| Daemon body, protocol, socket | KEEP | daemon gains the D8 self-exit counter; protocol untouched |
| Supervisor | MODIFY | bun-preferred spawn (D1); re-attempt via cooldown expiry (D4) |
| Resolver policy | MODIFY | remote-only (D3/D4); knob off still returns in-process |
| MCP resolution site | KEEP | already the resolver |
| CLI one-shot sites | MODIFY | swap `createEmbeddingModel` for the resolver (3 sites: memory.ts search and remember, user-model.ts import) |
| Degrade paths (embedOrFail, lexical fallbacks, MCP error rendering) | KEEP | unchanged - they become the ONLY failure story |
| Sideband | KEEP | out of scope (serves db-backed search; rides the daemon transitively) |
| Doctor embed-daemon check | MODIFY | small: add an alive-but-cannot-embed branch (hello answers, embed probe times out) reported SOFTLY - a cold daemon may still be loading the model (bind-before-load), so the finding's fix line says "if this persists across minutes, kill the pid hello reported", never an unconditional kill. Named side effect: an embed probe against a cold daemon INDUCES the daemon's lazy model load (possibly a first-ever HF download) on machines where nothing would otherwise have embedded - the probe runs only in the manual diagnostic and its wording owns the cost |
| Config section, env knobs | KEEP | names and semantics unchanged; one addition in the established override pattern: `THATCH_EMBED_DAEMON_COOLDOWN_MS` (the test-facing override, mirroring the existing `THATCH_EMBED_DAEMON_IDLE_MS`) so QA and integration tests can shrink the cooldown without real 60s waits |

Estimated net: roughly 200-300 lines deleted across src/ plus their tests
(the idle-TTL machinery survives in opt-in form and the node stub stays,
which shrinks the raw deletion against the first draft; additions are the
D1 engine fix, the runtime-aware spawn, the D8 counter, and the model-keyed
socket hash), and the model-construction sites drop from six (mcp local
fallback, plugin pool, three CLI sites, daemon factory) to two (the
daemon's factory, the resolver's off-branch). Estimates are for sizing
only, not promises - the diff is the measure.

## Migration story

**User state:** nothing to migrate. The HF model cache location
(`modelCacheDir()`, platform cache dirs) is shared by every construction
path today and unchanged. Socket paths gain the model-name component (D7),
so a daemon running from the previous version serves on the OLD socket
name; new sessions will not find it there and spawn a fresh daemon on the
new name - the old daemon receives no embeds, its idle exit fires within 30
minutes, done. The upgrade window is handled by mechanisms that need no
protocol change: the hello version-skew note (hello already carries
`version`; `client.ts:387-395`), the D4 starvation rule for an
alive-but-broken daemon the new code cannot repair remotely (an OLD daemon
predates D8 and cannot self-exit - starvation or the doctor's soft kill
guidance is its exit path), and D8 for every daemon spawned AFTER this
change (a post-upgrade daemon that cannot embed dies on its third failed
embed, and the next spawn replaces it).

**Running sessions:** no forced restart. Old sessions keep their shipped
behavior until their host restarts them; new sessions pick up the new
resolver on restart. Cross-version daemon sharing is transient and
pairing-scoped (old-old and new-new; see the socket-name note above) - it
resolves as sessions restart. An old session CANNOT reach a post-change
daemon (its socket name predates D7); the old-client-uses-newer-daemon
behavior applies only within the pre-change population sharing the old
socket name, until every session has restarted.

**Behavioral deltas a user can notice:**

- opencode serve processes no longer hold their own model copy when
  embedding (issue #26 measured an embedded MCP server's physical footprint
  at ~940 MB via vmmap; the plugin's serve process is the same shape); that
  memory lives in the one daemon.
- `thatch search` / `thatch remember` reuse a running daemon instead of
  loading a private ~34 MB model copy each time (the 34 MB figure is the
  default model's on-disk size, per issue #26 and the `embeddings.ts:340`
  comment). The first one-shot on a quiescent machine pays the same model
  load it pays today - inside the daemon it just spawned - plus spawn
  overhead; the benefit accrues from the second caller onward. The
  residency profile changes for CLI-only machines: a lone one-shot today
  exits and releases everything; after this change it leaves a daemon
  resident (field-measured ~684 MB footprint, issue #26) for the daemon's
  configured idle window on a machine that may never see a second embed -
  named here so the memory change is a known delta, not a field surprise.
- Node-served installs GAIN semantic memory (the D1a engine fix; today
  setup.md's Limitations documents embedding as unavailable under node -
  that bullet is deleted in the same changeset).
- Daemon blips become visible: today a session rides out a daemon hiccup by
  silently embedding in-process; after D3 the hiccup's embeds fail cleanly
  ("not saved" / lexical fallback) until recovery. Recovery timing depends
  on the client: a boot-spawning session (memoized spawn outcome) waits
  out the 60s cooldown; a fresh-memo client recovers in-request via the
  spawn path (D4 row 5) with no failed embed at all; worst case is one
  30-minute starvation cycle for an alive-but-broken daemon. Note also:
  the daemon itself becomes healthy mid-load long before clients recover -
  the cooldown, not the daemon, is the recovery budget.
  `THATCH_EMBED_DAEMON=off` is the
  documented escape hatch for users who prefer blips to ride through
  silently - positioned as such beside the knob's documented row
  (`docs/user/cli.md:406`; setup.md's env table does not carry the knob).
- Daemon-side residency lengthens for MCP/plugin machines: today the
  in-process model releases ONNX sessions after 10 idle minutes; after D5
  the daemon holds its model for its whole idle window (issue #26's
  idle-release measurement puts that difference at ~400 MB between bursts)
  - the trade D5 makes deliberately for warmth, named here.
- Hook-initiated nudges (flush-tools matching, behavior/locutus nudges via
  the sideband) skip silently during a daemon outage window, where today
  the MCP server's local fallback served them; the plugin's own recall
  nudge and behavior codification are daemon-availability-dependent the
  same way. Recovery is automatic with the daemon. Related cold-start
  variant: a fresh client probing a daemon another session spawned seconds
  ago takes the NORMAL 2s timeout (the cold-start extension covers only
  the spawning embed) and can fail during that daemon's model load - same
  clean posture, bounded by the same recovery.
- A minutes-long FIRST-EVER model download (empty HF cache) fails writes
  cleanly instead of blocking the session silently for minutes, and if the
  download outlasts ~two cooldown cycles the client sits in the 30-minute
  starvation window until it expires - after which the daemon (still
  downloading or now warm) serves normally. The daemon continues the
  download in the background throughout.
- `thatch user-model import` re-embeds imported rows through the daemon -
  one connect/hello/embed/close cycle per row over a unix socket (the
  protocol allows one embed per connection). Cheap per row, but a large
  import pays it per row where today it reuses one in-process model;
  named here so the perf change is a known delta, not a field surprise.
- `THATCH_EMBED_DAEMON=off` keeps its meaning (in-process, with today's
  10-minute idle release preserved by D5's opt-in - and, after D1a, it now
  WORKS under node instead of always degrading) and its escape-hatch role.

## Test surface

Preconditions the safe-to-modify audit requires BEFORE the swaps they
protect (coverage comes before the change):

- `tests/embed-daemon/supervisor.test.ts` - D1's default spawn command has
  ZERO coverage today (every case injects `spawnCommand`); add the injectable
  bun-probe and package-root seams and pin the derivation (bun preferred,
  node-fallback entry, module-relative root across the three regimes -
  source, bundled dist, node_modules install) BEFORE swapping the default.
- `tests/embed-daemon/daemon.test.ts` - the failed-embed -> error-response
  branch has no test today; add it (injected failing `modelFactory`) before
  building the D8 counter on top. When D8 lands, audit the existing daemon
  tests and uc-151 steps for incidental 3+ consecutive failing-embed
  sequences that would now self-exit the daemon mid-case.

Changes:

- `tests/embed-daemon/client.test.ts` - rewrite the fallback-policy cases
  into D4 decision-table cases: resolve paths (including fresh mismatch),
  both cooldown durations, the escalation trigger (a new injectable
  failure-count threshold seam beside today's `timeoutThreshold`), the
  cold-start extended timeout on the spawning embed, off-branch identity
  (including that the off-branch constructs WITH the 10-minute TTL - a
  resolver-level contract the model-level option tests do not pin), AND the
  load-bearing D3 case: with the knob ON and the daemon unreachable
  (`ensureDaemonRunning` injected to fail - the seam is a constructor
  option here, `client.ts:205`), no local model is ever constructed. This
  is the case's only workable home: `tests/mcp-boot.test.ts` boots
  `bin/thatch` as a subprocess and cannot inject into the child, and no env
  hook for the seam exists. KEEP
  the surviving non-fallback regression nets: version-skew note,
  connect-timeout fd-leak pin, memo-clearing, TMPDIR path policy.
- `tests/embed-daemon/supervisor.test.ts` - the D1 cases above, plus the
  cooldown-expiry spawn-memo reset (D4's requirement).
- `tests/embed-daemon/daemon.test.ts` - the D8 counter: three consecutive
  failed embeds shut the daemon down; a success resets the count.
- `tests/embed-daemon/integration.test.ts` - MISSED by the first draft: it
  pins "daemon death -> remember still succeeds via the local fallback"
  (`:118`, `:156-170`), the exact behavior D3 deletes; rewrite to the
  fail-cleanly-then-recover shape (uses the new cooldown env override, not
  a real 60s wait).
- `tests/state-persistence.test.ts` - MISSED by the first draft: it imports
  `SharedModelPool` (`:9`, describe at `:205` - the ONLY pool test file);
  the pool deletion breaks its compile until the import and block go. The
  first draft's claim that pool cases live in `tests/embeddings.test.ts`
  was wrong.
- `tests/embeddings.test.ts` - nothing pool-related changes here (the file
  has zero pool references today; the pool's only test home is
  state-persistence.test.ts, above); keep pin, both stub shapes,
  factory, mock/fail, platform-gate cases; new cases for the opt-in idle
  TTL (default off, on when requested) and the D1a wasmPaths assignment
  (node-gated, resolved from the installed package).
- `tests/mcp-boot.test.ts` - off-path unchanged (including its idle
  release). The knob-on/unreachable-daemon case lives in client.test.ts
  (see above) - this file's subprocess harness cannot inject the resolver
  seam, so nothing new lands here; the file itself stays as-is (its
  poisoned-PATH trick guards the launcher, which this plan does not touch).
- `tests/doctor.test.ts` - the alive-but-cannot-embed branch (new embed-
  probe dep beside `embedDaemonProbe`, soft wording asserted).
- `tests/cli-search-lexical-fallback.test.ts` and the uc-131/159/162/143/144
  CLI UCs - keep passing unchanged (they run knob-off = the resolver's
  off-branch, which is the same wiring minus daemon contact).
- The plugin swap (runtime.ts) - the off-branch boot net is
  tests/state-persistence.test.ts's boot cases plus the strand-sweep and
  delivery-guard boot tests (all under clean-env's forced `off`); it is
  SMOKE coverage, not behavioral (seed failures are swallowed at
  `seed-behaviors.ts:335`). No automatable harness boots the plugin with
  the daemon ON; that gap is an accepted risk, stated here like AC4's.
- `tests/qa/auto/uc-151` - step 3 changes, with the client attribution the
  D4 table dictates: server A (the boot-spawner, holding a memoized spawn
  outcome) is the fail-cleanly case - its post-death remember FAILS the
  clean not-saved sentence, then SUCCEEDS after the cooldown resets the
  memo and row 5 re-spawns; server B (a pure prober, fresh memo) is the
  in-request recovery case - its first post-death remember spawns
  in-request (row 5) and SUCCEEDS immediately, bringing the new daemon up.
  Assert both, plus server A's post-expiry heal (no fresh session needed -
  the in-request recovery's daemon serves it). The UC passes
  `THATCH_EMBED_DAEMON_COOLDOWN_MS` in its own env copy - no real 60s
  wait. uc-163 unchanged. A NEW CLI-side UC (uc-168) asserts the one-shot
  resolver swap end to end: `thatch remember` with the knob ON rides the
  daemon (same vectors as the MCP path, one daemon per db+model) - today
  every named CLI net is knob-off, so this closes the only unnamed wiring
  path.
- `tests/clean-env.ts`, QA runner env - unchanged (`off`).
- Count assertions (uc-005/014/060/112/124 style) re-checked after the
  surface changes; no hardcoded counts in this plan.

No e2e gate is added for the node-daemon engine path: the D1a fix is
verified by the live probes recorded in P2 (node 22.22.2 and 24.22.2, real
model) and unit-tested at the assignment level; a hermetic CI fixture would
need a real model download. Accepted risk, stated here and in AC4.

## Docs surfaces

- `docs/dev/features/memory-store.md` - daemon section gains the
  runtime-aware engine rule (bun preferred, node capable via the D1a fix,
  module-relative spawn root), the D4 decision table, and loses the
  pool/fallback description.
- `docs/dev/features/multi-host.md` - same sweep wherever it describes the
  fallback or the pool, AND the per-db wording becomes per-db-per-model
  (the "one embedding model per DB path through the daemon" / "one daemon
  serves every stdio client ... from one DB path" passages at ~151-157).
- `docs/user/setup.md` - TWO named targets: (a) the Limitations bullet
  stating embedding is unavailable under node-served installs is DELETED
  (D1a makes it false); (b) the MCP-server bullet describing the pre-daemon
  world ("keeps the embedding model loaded... releases it after 10 idle
  minutes... Hook commands connect over a Unix domain socket") is rewritten
  for the daemon era (under knob-on the server holds no model; the 10-minute
  release survives only in the knob-off branch). setup.md's env table does
  NOT carry `THATCH_EMBED_DAEMON` (verified: zero matches in the file) - the
  knob lives at `docs/user/cli.md:406`, so the escape-hatch positioning
  (blips ride through silently) is added THERE, beside the knob's existing
  row.
- `docs/user/memory.md` - the "When the embedding model cannot load" intro
  (~lines 48-56) states the node-runtime limitation D1a retires, and its
  degrade framing ("once the model loads again") shifts meaning under D3
  (the failure class becomes daemon-unreachable, not model-unloadable);
  rewrite both in the changeset.
- `docs/dev/features/cli.md:26` - the `embed-daemon` subcommand row says
  "one per DB path" and "MCP servers spawn it automatically"; both become
  false under D2/D7 (per-db-per-model; plugin and CLI callers spawn too) -
  rewritten in the changeset.
- `docs/user/notifications.md:156-157` - "One daemon per database path
  holds the embedding model and serves every MCP session's embed requests"
  becomes per-db-per-model (D7) and every-session becomes every resolver
  caller (D2: plugin and CLI too) - rewritten in the changeset.
- `docs/user/doctor.md:44-52` - says the embed-daemon check has "one of
  four outcomes"; the alive-but-cannot-embed branch makes it five (count
  the code's actual paths precisely when rewriting - the corrupt-lock fail
  is described separately from the four probe outcomes today).
- `docs/dev/features/qa-system.md:76` - the UC-151 row ("daemon death falls
  back to local") is rewritten to the new step-3 behavior.
- `docs/dev/README.md:151` - describes the in-process fallback and "one
  daemon per DB path"; rewrite for the resolver and per-db-per-model.
- `docs/dev/features/doctor.md:58` - "four verdicts" becomes five with the
  alive-but-cannot-embed branch.
- `docs/user/cli.md:384` - "one daemon per db path" becomes
  per-db-per-model.
- `docs/plans/shared-storage-drivers.md:696` - still describes the
  SharedModelPool's db-path keying (and the neighboring line cites the pool
  at `src/embeddings.ts:170-203`, already stale - the pool is at `:294`);
  both become false when the pool deletes - update in the same changeset.
- `src/packaging.ts:137-139` - documents the daemon re-exec as
  `process.argv[1] + "embed-daemon"`; D1c changes the spawn contract -
  rewrite the comment with the code.
- `src/embeddings.ts:549-551` - the FailingEmbeddingModel doc comment's
  node-wasm rationale is retired by D1a (see D6).
- `docs/user/cli.md` - the search/remember section (~lines 41-50) carries
  the same node-limitation example ("a Node install where the component
  that runs the model is unavailable") and "when the embedding model
  cannot load" framing that D1a/D3 retire - same rewrite memory.md gets.
  The knob row gains the escape-hatch positioning
  (blips ride through silently; setup.md's env table does not carry the
  knob), AND the daemon paragraph's "MCP servers spawn it on demand"
  becomes incomplete when the plugin and CLI one-shots also spawn - widen
  it, and the "one daemon per db path" wording becomes per-db-per-model.
  The env table also gains the `THATCH_EMBED_DAEMON_COOLDOWN_MS` row
  (beside the `THATCH_EMBED_DAEMON_IDLE_MS` row at cli.md:407), matching
  the env-knobs addition.
- `src/embed-daemon/daemon.ts:11` - the module doc still says
  "local-locked sessions," a term D3 retires; update the comment with the
  code.
- Upgrade-window note for the migration story: old-socket-name and
  new-socket-name daemons can coexist briefly on one machine (separate
  lock files), doubling model residency until the last old session
  restarts - named so the transient footprint is expected.
- `src/env-knobs.ts` - add the `THATCH_EMBED_DAEMON_COOLDOWN_MS` knob
  entry; verify `THATCH_EMBED_DAEMON`'s text ("off forces in-process")
  stays accurate.
- Root README - check the feature list for daemon/pool mentions; update only
  what the change makes false.
- `bin/thatch` - D9's pick order and the harness-preference rationale in the
  launcher comments; `tests/mcp-launcher.test.ts` - the decision matrix
  gains the harness-detection rows.
- `mise run lint-md` before commit (doc-tier gate).

## Scope discipline (what this plan deliberately does NOT do)

- No sideband changes (hooks keep riding the MCP server; a direct
  hook-to-daemon path is a separate idea with a db-backed-search problem).
- No DB access in the daemon (issue #26's open question stays answered:
  embeddings only).
- No protocol changes (hello + embed stay; no batch, no streaming). The
  socket ADDRESS changes (D7 adds the model component) - the wire format
  does not.
- No new config knobs; the one env addition (`THATCH_EMBED_DAEMON_COOLDOWN_MS`)
  mirrors the existing `THATCH_EMBED_DAEMON_IDLE_MS` test-facing override
  pattern rather than introducing a new kind of surface. The cooldown and
  failure-threshold constants stay internal otherwise.
- ~~No launcher changes~~ SUPERSEDED by Jeff's 2026-12-21 blessing ruling:
  the launcher pick order becomes harness-preferred (D9) - the ruling
  explicitly orders the change, so the launcher is in scope.
- No whole-repo cleanup; only the surfaces the daemon replaces or absorbs.

### D9: The launcher picks the harness's preferred runtime (Jeff's ruling)

The node-first ordering is orphaned (no recorded rationale; Jeff does not
remember making it - see Unresolved history) and is dropped. The new pick
order defaults to the HARNESS's preferred runtime, detected from the
environment the host leaves in its children:

- **opencode** (markers: `OPENCODE` / `OPENCODE_SESSION_ID`) prefers bun -
  opencode's native runtime. Order: bun on PATH (validated) -> node + dist
  -> fail.
- **Claude Code / Cursor** (markers: `CLAUDE_PROJECT_DIR`,
  `CURSOR_PROJECT_DIR`, `CLAUDECODE`) are node-native - their MCP children
  inherit that world. Order: node + dist (the current row 1) -> bun -> fail.
- **No harness marker** (plain shell, cron, unknown host): the incumbent
  node-first order, unchanged.

The pick order is low-risk by D1a: with the wasmPaths fix and the stub,
either runtime runs the engine everywhere, so the choice is about harness
affinity (runtime-native children, shared warmup), not capability. The
harness-preference rationale is documented IN the launcher comments so the
decision stops being orphaned.

## Unresolved history (Jeff's 2026-12-21 answers)

Four provenance questions surfaced during refinement; Jeff's answers and
the source-verified facts:

- **Why `bin/thatch` prefers node over bun**: Jeff does not remember; no
  recorded rationale exists (the referenced milestone plan was never
  committed). LEADING ORIGIN HYPOTHESIS (desk archaeology, 2026-12-21,
  not canon): the September 2026 Bun NAPI exit panic (opencode ctrl-c:
  "panic: NAPI FATAL ERROR: napi_create_error", open Bun issue #34664) -
  thatch's transformers/onnxruntime imports add NAPI surface, and a
  node-first pick plausibly dodged the panic for CLI/daemon processes
  (a bun daemon's idle-exit would hit the panic path). The mitigations
  that actually fixed the crash surface were the wasm pin and the
  dispose/idle-release work (both in `src/embeddings.ts`, shipped
  v0.1.39+) - so the harness-preferred order is safe BECAUSE the real fix
  was the pin, not the runtime pick. SUPERSEDED 2026-12-21: Jeff ruled the orphaned ordering
  dropped - the launcher now picks the harness's preferred runtime (D9),
  with the rationale documented in the launcher so the decision stops
  being orphaned.
- **The idle-TTL value's origin**: resolved by source verification (see
  D5's provenance note) - the 10-minute model TTL dates to pre-daemon
  fbf2594; the 30-minute value is the daemon's own idle exit, the original
  daemon-era release design.
- **Was the daemon-under-node failure accepted or unnoticed at c886e3f**:
  Jeff: no clue. Recorded as unknown history - the docs from that commit
  covered CLI-under-node and plugin-under-bun runtimes but never the
  spawned daemon's runtime.
- **The 3-failure / 60s constants**: Jeff does not remember beyond the
  recorded wedge-cost arithmetic (three slow embeds per minute instead of
  +2s on every embed); the plan keeps them internal.
- **Origin confirmation from the #26 thread**: Joe's Claude Code footprint
  complaint (84 per-session servers, ~1.6 GB warm) drove the daemon, and
  his field testing (the 18-daemon TMPDIR finding) hardened it.

## Acceptance criteria

1. With the knob on, the only process that ever constructs the real ONNX
   pipeline is the daemon (mechanically: the client resolver has no
   local-construction path left to call; the knob-off branch is the one
   exception, by design).
2. The resolver's every user journey is exactly a row of the D4 decision
   table; the only stored POLICY state is the knob read, one cooldown
   timestamp, and one failure counter. (The one-time-note memo set is
   presentation state - it dedups stderr notes and never selects a table
   row - so it lives outside the policy enumeration but must be named in
   the implementation.)
3. Daemon down => embeds fail as clean one-line degrade sentences through
   the existing boundaries. Daemon back => automatic recovery, scoped by
   client: a boot-spawning session waits one 60s cooldown; a fresh-memo
   session recovers in-request via the spawn path; worst case one
   starvation cycle for an alive-but-broken daemon (D4 escalation) - the
   daemon's configured idle window (30 min default, user-settable via
   embedDaemon.idleExitMinutes), or seconds via D8 for a daemon that can
   count its own failures. No process restart in any case.
4. Runtime-aware spawn, verified by unit test: bun preferred (injected
   probe), node fallback entry, module-relative package root across source,
   bundled, and node_modules shapes, and the cold-start extended timeout on
   the spawning embed. The D1a engine fix is verified by the P2 live probes
   (node 22.22.2, node 24.22.2 - real model, 384 dims, norm 1.0) and unit
   pinning of the node-gated assignment; no hermetic e2e under node ships
   (accepted risk, stated in the Test surface).
5. A daemon that cannot embed exits on its own after three consecutive
   failures (D8), verified by unit test.
6. No capability regressions at the population level: every caller that
   embeds today embeds after this change WHENEVER a capable daemon can
   serve it - including the knob-off branch, the plugin regime (the D1c
   module-relative root), and divergent `THATCH_MODEL` sessions (D7's
   model-keyed sockets). The named exception stays the daemon-blip window
   (the migration's delta list): embeds that today survive a hiccup via
   silent in-process fallback fail cleanly during the outage window.
7. `mise run check` and `mise run qa-auto` green, including the updated
   uc-151 and all count assertions.
8. Docs two-tier updated in the same changeset; `lint-md` green.

## Appendix A: re-runnable probe evidence (D1a)

Run from a checkout with dependencies installed (`bun install`); the model
must be in the HF cache (any machine that has embedded once has it). Each
script pins the exact factory sequence (configureBackend's symbol pin,
numThreads = 1, the executionProviders: ["wasm"] session option); the only
variable between the two runs is the `wasmPaths` line and the runtime.

As-shipped under node (expected: EMBED_FAIL):

```js
// probe.mjs - run: node probe.mjs
const ort = await import("onnxruntime-web");
globalThis[Symbol.for("onnxruntime")] = ort;
ort.env.wasm.numThreads = 1;
const { pipeline, env } = await import("@huggingface/transformers");
env.cacheDir = process.env.HOME + "/Library/Caches/thatch/models";
try {
  const pipe = await pipeline("feature-extraction", "Xenova/bge-small-en-v1.5",
    { device: "auto", session_options: { executionProviders: ["wasm"] } });
  const out = await pipe("hello world", { pooling: "mean", normalize: true });
  console.log("EMBED_OK dims=" + out.data.length +
    " norm=" + Math.hypot(...out.data).toFixed(4));
} catch (err) {
  console.log("EMBED_FAIL " + (err instanceof Error ? err.message : String(err)).split("\n")[0]);
}
```

Captured 2026-12-21, node v24.22.2 (macOS, arm64) - the script's literal
single-line output:

```
EMBED_FAIL no available backend found. ERR: [wasm] Error [ERR_UNSUPPORTED_ESM_URL_SCHEME]: Only URLs with a scheme in: file, data, and node are supported by the default ESM loader. Received protocol 'blob:'
```

Fixed under node - the same script with a three-line edit (the wasmPaths
assignment plus the two imports it needs):

```js
ort.env.wasm.wasmPaths =
  join(dirname(fileURLToPath(import.meta.url)), "node_modules",
       "onnxruntime-web", "dist") + "/";
```

(join/dirname/fileURLToPath from node:path and node:url; add
`import { join, dirname } from "node:path"` and
`import { fileURLToPath } from "node:url"` at the top. The cache path is
macOS's modelCacheDir default - Linux re-runners substitute
`~/.cache/thatch/models` (a `THATCH_MODEL_CACHE` set in the runner's env
does not affect the script, which reads HOME directly). On darwin/x64 the
as-shipped probe fails earlier than the captured blob: error (the missing
onnxruntime-node binding throws at import); the captured runs are arm64.)

Captured 2026-12-21 - the script's literal output:

- node v22.22.2: `EMBED_OK dims=384 norm=1.0000`
- node v24.22.2: `EMBED_OK dims=384 norm=1.0000`

The production fix (D1a) resolves the dist directory from the installed
package via createRequire/import.meta.resolve rather than the script's own
location, and gates on node - the appendix scripts are the minimal repro,
not the implementation.
