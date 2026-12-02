# Gotchas

Non-obvious invariants and footguns. If something behaves strangely, check
here first. These are the things that have already cost time.

## Embeddings

- **Embedding spaces are discriminated by vector _dimension_, not model tag.**
  `recall` / `findDuplicates` skip entries whose vector length differs from the
  query. The `model` column is informational only. Switching `THATCH_MODEL`
  makes old memories _invisible_ to search (not corrupted, not deleted — just
  skipped) until re-saved. There is no automatic re-embedding.
- **Embedding serialization honors `byteOffset`/`byteLength`.** transformers.js
  can return a `Float32Array` that is a _view_ into a larger tensor buffer.
  Serializing the whole backing buffer corrupts vectors. Always serialize the
  view's own bytes, not the underlying buffer.
- **BGE asymmetric search**: queries get the prefix
  `"Represent this sentence for searching relevant passages: "`; passages get
  no prefix. `queryEmbed` vs `passageEmbed` — don't swap them.

## Search vs recall

- **`search` scores; `recall` scores _and_ stamps telemetry.** `search` records
  no usage. The prompt-aware recall nudge deliberately uses `db.searchWithTotal()` (not
  `recall`) so nudges don't inflate the "used recently" signal. Only explicit
  `thatch_memory_recall` / CLI `search` stamp `recall_count`/`last_recalled_at`.
- **`findSimilar` excludes the slug being written** (self-exclusion on
  overwrite), so overwriting a memory doesn't warn against itself.

## Writes

- **The write-time similarity warning never blocks the save.** `remember` always
  proceeds; the warning lists >= 0.85-similar entries and asks the agent to
  reconcile (merge or `dedup_mark_checked`). Don't add blocking logic here.
- **`overwrite: true` clears stale dedup verdicts** for that slug. Forgetting an
  entry clears all verdicts involving it. Both make a pair eligible for
  re-reporting by `find_duplicates`. This is intended.
- **Archived memories are excluded by default.** `search`, `findDuplicates`,
  `staleEntryCount`, and `branchesInStore` all filter `WHERE archived = 0`. To
  search archived
  memories, pass `includeArchived: true` to `thatch_memory_recall`. To archive
  a memory, write it with `archived: true`; to unarchive, `archived: false`.
- **`branch: ""` is not a scope.** An empty branch string passed the
  `IS NOT NULL` hygiene filters, so such rows inflated the orphaned-branch
  list, while every renderer's truthiness check hid the branch marker: the
  rows were counted but invisible to the memory tools. `remember` now
  coerces `""` to unscoped and an init migration repairs legacy rows; the
  renderers show any non-null scope. Git refnames are never empty, so `""`
  is never legitimate.
- **Updating an archived memory requires explicit `archived` param.** If the
  entry is already archived and a `remember` call omits the `archived` param,
  the tool returns an error (the archived guard in `remember`, `src/db.ts`).
  Pass `archived: true` to keep it
  archived or `archived: false` to unarchive. This guard prevents accidental
  unarchival via an unrelated content update.

## Hooks (opencode)

- **`tool.execute.after` is a plugin hook registration, NOT a bus event.** It
  must stay in the `tool.hook("execute.after")` registration. Moving it into
  the event pump (where `session.created` lives) silently never fires it —
  the event bus has no such event. This was dead for weeks because the
  failure was invisible.
- **Command markdown written by the plugin is invisible until the next server
  start.** opencode loads config (including command discovery) before
  plugins, so `installOpencodeCommands` self-heals on every load but a
  first-ever install only lands after a restart.
- **`tool.execute.after` excludes harness meta-tools** (`skill`, `task`,
  `agent`, `subagent`), not just `thatch_*`. Buffering them creates a
  feedback loop: the nudge triggers a dispatch or skill load, which gets
  buffered, which triggers another nudge on the next turn. The MCP-host
  queue (`src/extract-queue.ts`) matches the same class plus
  `SubagentHandback` and `ToolSearch` (Claude Code) - match the full set
  everywhere; dispatch-tool names are host- and version-dependent.
- **Hook failures are logged with a `[thatch]` prefix and never swallowed.** Two
  hooks were dead for weeks before failures were made visible. If you add a
  hook, log on failure.
- **There is no model-facing extraction nudge on opencode.** The old
  `chat.message` extraction nudge (and its `missedNudges` escalation) drove
  a model-driven handshake that raced its own state machine: parent acks
  landed before the child's payload fetch, no-claim completions wiped
  in-flight accepted sets, and mis-targeted session ids made every
  transition a silent no-op - so the same buffered count re-fired forever
  (the September 2026 dispatch-loop report). Extraction is now plugin-driven
  end-to-end: `triggerExtraction` at session idle creates the child; the
  child's payload fetch records the claim; completions are claim-scoped;
  the 15-minute stale reaper bounds crashed extractors. The nudge survives
  on MCP hosts only, where no plugin can create sessions and the
  file-backed queue is durable until the extractor completes.
- **Never make a model copy an opaque id a host can resolve.** The
  2026-11-13 corrupted-id report: a dispatch prompt taught an extractor
  child to copy the parent's session id, the model corrupted one character
  on every pass, and the fetch no-oped as an empty queue - masquerading as
  the legitimate purged-session case. The model cannot catch its own
  transcription corruption by re-reading the prompt (it misreads the same
  character every pass); only host-side resolution or an external ground
  truth breaks the loop. The rule: resolve the caller from the
  tool-call context (host context, an anchored map, `childToParent`) and
  treat a prompt-supplied id as a hint to verify, never as the key.
  Applied in the extraction tools (`extractionTargetResolver` in
  `CoreContext`): a supplied id that resolves nothing falls back to the
  host-owned resolution before an empty result is reported. The
  standalone MCP path is the documented exception - its tool calls carry
  no session identity, and on the dispatch contract the id's PRESENCE in
  the ack is the drain signal, so it stays.
- **A child's `thatch_memory_remember` completes only its claimed delivery**
  via the `childToParent` Map and the claim recorded by its payload fetch.
  A child that never fetched has no claim, and its memory write (or idle
  signal, or ack) consumes nothing - the entries stay held/pending for the
  real extractor. `thatch_extraction_done` is the explicit no-save
  completion: claim-scoped like everything else, so a mis-ordered or
  mis-targeted ack can never drop another extractor's in-flight delivery.
- **The no-save drain runs in the child-idle handler regardless of writes.**
  When the extraction child goes idle after a no-save run (nothing worth
  extracting), the parent's snapshot entries must still be drained from the
  buffer. Without this, entries linger in pending and the nudge fires as a
  synthetic (TUI-hidden) part on the next `chat.message`. The child-idle
  handler drains the snapshot only if it still exists (the child wrote no
  memories). If the child did write memories, `tool.execute.after` already
  consumed the snapshot — the idle handler skips the drain so interleaved-turn
  entries survive.
- **`client.tui.showToast` is best-effort.** The toast call is wrapped in a
  catch-and-ignore — if the TUI is not connected (headless mode), it silently
  does nothing. The toast is TUI-rendered (in-app), not an OS notification.

## Hooks (Claude Code / Cursor)

These apply to the hooks regime and Cursor. The Claude Code plugin regime
runs no settings hooks: the mod delivers in-process (the stage replaces
`flush-tools`, the buffer push replaces `buffer-batch`/`buffer-tool`).

- **`PostToolBatch`/`postToolUse` must be silent** (no stdout). The agent loop
  must not block on a payload that should be invisible until the next prompt.
  Only `flush-tools` prints.
- **The recall nudge arrives at the _start_ of the next turn** in Claude
  Code/Cursor, not the end of the current one like opencode's `chat.message`. A
  file-backed queue bridges calls that have no shared state.
- **Cursor uses `conversation_id`** where Claude Code uses `session_id`.
  `buffer-tool` normalizes the former to a safe filename and tries multiple
  field names for the tool response.
- **`--json` flips the output shape.** `reminder --json` and `flush-tools
  --json` emit `{ additional_context: "..." }` for Cursor; plain stdout for
  Claude Code. The flag is baked into the installed hook command.

## Sideband

- **Socket path = SHA-256 of the DB path**, under `os.tmpdir()`. The MCP server
  and hook processes compute it independently — no out-of-band coordination.
  Changing `THATCH_DB_PATH` moves the socket; a stale socket from a crash is
  cleaned up on connection error.
- **Sideband failure never blocks.** Server down, stale socket, or a >2 s
  timeout all return `null`, and `flush-tools` falls back to the static write
  nudge. Never hard-fail the agent over a recall nudge.

## Setup

- **Skills follow the setup scope.** Project-local installs write skills to
  the repo's `.claude/skills/` / `.cursor/skills/` (they version with the
  project); `--global` writes to `$CLAUDE_CONFIG_DIR/skills/` /
  `~/.cursor/skills/`. A run never touches the opposite scope: if thatch
  skills already exist there (e.g. user-scope copies from an older local
  setup), setup reports them in a note but leaves them alone, so they can
  drift stale until refreshed or deleted.
- **`appendBlock` leaves content alone if the markers don't parse.** If the
  start marker is found but the end marker isn't, the whole block is skipped
  rather than half-replaced. Fix the markers or delete the block manually.
- **The binary path is baked into installed hook commands.** `thatch setup`
  resolves `<bin>` from PATH (or the script's absolute path) and writes it into
  every hook command, so hooks survive after the setup session ends.
- **Tool-arg optionality cannot be per-host at the schema level.** The zod
  arg shape in `TOOL_DEFS` is shared by the opencode plugin and the MCP
  server, so making an arg optional (e.g. `get_extraction_payload`'s
  `session_id`) makes it optional everywhere. Per-host enforcement has to
  happen in the tool's `execute`: resolve the host-owned target
  (`extractionTargetResolver`, then `HostToolContext.sessionID`) on hosts
  that know the caller, return a "pass the parent's session_id" error on
  standalone MCP hosts, which have no session context. See
  [features/commands.md](features/commands.md).

## Tests

- **DB tests use real SQLite files in `mkdtempSync`, not `:memory:`.** WAL
  behavior differs in-memory and would mask bugs. Temp dirs are removed in
  `afterEach`.
- **`BgeEmbeddingModel`'s real `PipelineFactory` is untested** — downloading the
  model violates the no-network rule. Lazy-load and retry logic are tested with
  an injected mock factory. The real model is exercised only by real use.
- **`bun test` does not typecheck**, and `tsconfig.json` excludes `tests`. Test
  type errors are editor-only noise unless you run `tsc` on the test files
  directly. Keep test files type-clean anyway so the editor stays quiet.
- **`mise run test` (bare `bun test`) also executes the QA barrels**
  (`tests/qa/*/index.test.ts`), which spawn REAL opencode sessions and spend
  model tokens, one use case at a time - a full run can hang for many minutes.
  The unit gate is `mise run check` (`bun test tests/*.test.ts`); QA runs
  belong to the `mise run qa-auto` / `qa-live` tasks, which select a UC
  subset by name.
- **QA use-case `console.log` output is swallowed by the concurrent runner.**
  `registerLeg` runs every use case under `test.concurrent`, and bun captures
  concurrent-test stdout. A failing use case prints only its name plus an
  `Error` whose message is the use-case name and the result string, built in
  `registerLeg` (`tests/qa/runner.ts`) when the result is FAIL or PARTIAL.
  The `console.log("  FAIL: ...")` detail lines never appear, even with `-t`
  filtering.
- **Debug a failing use case by writing to a file beside the fixture.** Use
  `appendFileSync` for step-by-step results. If you restructure the run body
  to throw instead, the runner reports the same bare `FAIL`. (2026-10-15,
  uc-124 custom-dir skills)
- **Restoring a captured env var must be guarded, never a bare
  `process.env.X = prev`.** Both runtimes stringify the assignment: when
  the capture was `undefined` (the var was unset in the suite's
  environment), the restore writes the literal string `"undefined"`, and
  the next in-process adapter boot reads it as a config root -
  `createRuntime` installed skills to the relative `undefined/opencode/
  skills` at the suite cwd (the untracked debris tree a full bare
  `bun test` left in fresh worktrees). Use the `if (prev === undefined)
  delete ... else assign` idiom (see `tests/qa/auto/uc-120` or
  `state-persistence.test.ts`). The same asymmetry exists at spawn time:
  Bun stringifies `undefined` env VALUES where Node drops them, so env
  objects built by spreading partial records go through
  `dropUndefinedEnv` (`tests/helpers/env.ts`) before `Bun.spawn` - the
  qa runner's `spawnWatched` and `tests/helpers/stdio-client.ts`
  `hermeticEnv` already do. And a boot that reads the AMBIENT
  `XDG_CONFIG_HOME` rather than its fixture's value is a bug twice over:
  with the pollution it writes the debris tree; without it, it writes
  skills into the developer's real `~/.config/opencode/skills`.
  (2026-12-02, uc-141 session-tab-open)

## Config and notifications

- **Tests touching the config must set `THATCH_DB_PATH`.** The config tools
  derive the config file path from the environment (`THATCH_DB_PATH`, then the
  XDG default), not from a test's tempdir `ThatchDB`. A config test that
  skips this reads and writes the developer's real
  `~/.config/thatch/config.json`. See `tests/notify.test.ts` for the
  save-and-restore pattern. The same rule is sharper for tests that boot
  the adapter directly: without `THATCH_DB_PATH` + `XDG_CONFIG_HOME` isolation
  the boot rehydrates from, and its boot sweeps mutate, the developer's real
  `thatch.db` - the strand sweep deletes sessions through the host and the
  journal sweep deletes `runtime_state` rows. Backstop: the
  `tests/clean-env.ts` preload defaults unset `THATCH_DB_PATH`,
  `XDG_CONFIG_HOME`, and `XDG_DATA_HOME` into a per-process sandbox dir, so
  an un-isolated boot lands in a throwaway db. That covers omission, not
  removal - a test that actively DELETES the vars at runtime undoes the
  default (env is read at call time). Every harness helper
  (`tests/mocks/opencode-v2-harness.ts`'s setupTestEnv, the `startServer`
  helpers in `state-persistence.test.ts`) sets and restores both; copy one
  rather than hand-rolling a boot.
- **A re-homed session leaves its instance-scoped state behind.** One
  opencode serve hosts one thatch plugin instance per location directory;
  a session whose worktree is merged and deleted under it re-homes to
  another directory mid-life, and every later tool call, prompt hook, and
  idle event resolves through the NEW location's instance. In-memory maps
  and `runtime_state` rows stamped with the old directory never reach it
  again - the old instance holds stale copies that no event wakes, and the
  rows wait for an instance that will never boot (a deleted worktree).
  Anything a session owns must therefore be readable through the journal
  pid-scoped (the wrap-up arm fallback in `src/runtime.ts` is the pattern)
  or ride the dead-directory journal sweep. Symptom signature: a tool
  answers "nothing armed/pending" while the journal row plainly exists -
  check the row's `directory` against the session's current one in
  opencode.db (`session_v2.directory`) before suspecting the writer.
- **A journaled state kind needs an adoption path, not just a restore
  path.** The 2026-11-13 watcher-vanishing report looked like the journal
  was being deleted (watches gone well before TTL across a day of
  reloads); the rows were intact the whole time. The restore partition
  rehydrates same-pid same-directory rows and treats same-pid
  foreign-directory rows as live siblings - so a session that re-homes
  (worktree re-created, session_move, merged-worktree self-heal) has its
  row skipped by every boot, and NOTHING POLLS IT between the move and
  the session's next watch-tool call. Silent-drop signature: the journal
  row exists, watch_list shows the watch, but no notification ever
  arrives (the 2026-11-13 force-push CI cycle went wholly unwatched this
  way). Any journaled kind a session owns needs a pid-scoped,
  directory-blind adoption trigger (session.moved plus the session's
  first message, for watchers) and a release on the origin that does NOT
  journal an empty list (an empty-list write DELETES the row the adopter
  needs - `WatcherRegistry.release` vs `cancelSession` is the pair).
  Reclaim must judge by session liveness, never by the row's directory
  stamp alone: a dead stamp on a live session's row is the normal state
  between a move and adoption.
- **The plugin-reload banner lists kinds, not guarantees.** A re-attach
  notice saying "persisted state restored (...watchers...)" printed even
  when zero watchers rehydrated - the parenthetical was static text, and
  the 2026-11-13 triage read it as survival evidence. It now lists the
  kinds actually restored with counts (`watchers=2, buffer=1`). Never
  infer a specific kind survived from a reload banner; read the
  `runtime_state` row (or the kind's tool output) instead.
- **osascript exits 0 even when macOS drops the banner.** Focus/Do Not Disturb
  or missing notification permission silently swallow it. `notify_user` result
  text therefore reports command success only; never interpret exit 0 as
  delivery.
- **New QA use cases must be imported into the directory's barrel file**
  (`tests/qa/auto/index.test.ts` or the live one). The `.ts` files are not
  discovered by bun on their own. UC-095 sat out of the suite for a release
  cycle and rotted (asserted 3 watch tools when 4 existed) because nobody
  noticed it never ran.

## Instruction-block markers must be sentinels, not prose

The thatch instructions block in `CLAUDE.md` / `AGENTS.md` is delimited by
`<!-- thatch:begin -->` / `<!-- thatch:end -->` (src/setup.ts). Before
September 2026 the delimiters were prose sentences from the instructions
themselves - and agents edit those files. An editing agent normalized
punctuation (hyphens to em dashes) in both of Jeff's instruction files, the
prose end marker stopped matching, and setup could never update the block
again while `checkSetup` reported `markers-broken` on every session. Rule:
never use file content as its own delimiter; agents will reword it. The
legacy-prose detection constants exist only to migrate old installs.

## The extraction buffer matches on tool NAME, so Code Mode execute calls re-queue pipeline traffic

The non-bufferable filter in `onToolExecuteAfter` (`src/runtime.ts`) matches
`input.tool`, but a Code Mode `execute` call that wraps
`tools.thatch_extraction_done` / `tools.thatch_memory_remember` inside its
code string arrives as tool name `execute`. Unfixed, every execute-wrapped
ack landed back in the buffer as an extractable interaction: each
extraction run's payload contained only the previous run's dispatch and ack,
the nudge always found pending interactions, and a session could loop
forever on dispatch → ack → nudge (observed live in an oink session,
September 2026 - the looped agent answered every turn with "Extractor
dispatched and acknowledged. Stopping per the nudge" and never resumed the
user's work; only a human message broke the cycle). The fix unwraps execute
calls (`unwrapExecuteThatchCalls` in `src/extraction.ts`) and runs the
wrapped tool's hook semantics instead of buffering. Lesson for sibling
hooks: when a filter reasons about tool identity, an aggregator tool
(arbitrary code execution over other tools) defeats name-based matching -
unwrap the aggregation before classifying.

## LLMs guess tool-call shapes on the first call, so teach the shape at the mention site

A September 2026 audit of every thatch tool-call error in the opencode
session database (~19k calls, both v1 and v2 storage) found the failures
cluster on the model's FIRST thatch call - usually the startup recall round -
and fall into a short list of avoidable mistakes:

- **Bare positional string instead of an object argument** (the largest
  bucket): `thatch_memory_recall({ query: "..." })` called as
  `thatch_memory_recall("...")`. Root cause: the opencode system prompt's
  startup section and the recall nudge both used positional-style examples
  (`thatch_memory_recall "query"`), and Code Mode models mimic that shape
  inside `execute`. Both now teach the object form.
- **Required discriminator params omitted**: `memory_remember` without
  `label` (models pass `title`/`id`/`statement` instead, or nothing),
  `prediction_update` without `signal`, `behavior_codify` without
  `situation`. Fixes: `label` is optional and derived from content;
  tool descriptions state the all-args-required contract;
  `prediction_query`'s `context` is optional with a runtime teaching
  message (added Oct 23 2026 after 35 failed calls in 30 days - models
  cross-wire `query` from `memory_recall` and `situation` from
  `prediction_update`), and the prompt shape lines now cover the
  prediction and behavior tools.
- **Nudges leak into tool-less agent contexts**: task-dispatched sub-agents
  (explore/general and friends) have restricted tool lists that exclude the
  thatch tools, but `chat.message` nudges fired for them anyway, producing
  guaranteed "No tool named ..." error rounds. The chat.message hook now
  skips nudges for child sessions that are not extraction children.

The general lesson: any surface that names a tool to an LLM (system prompt,
nudge, skill text) is a usage-shape prior. Give the argument shape at the
mention site, because the model's first call happens before it has seen a
working example. Also note Code Mode `execute` validation failures are only
persisted in the v2 `session_message` store - they are invisible in the v1
`part` table, so error-rate analysis on old data undercounts them.

A second wave of the same audit (October 2026: 522 failed memory-tool
calls in 30 days across all failure classes, of which ~402 were the
missing-or-misnamed-key class) found the follow-on pattern: once the
object shape is taught, models misname or drop KEYS (`text` instead of
`content` on `memory_remember`, no `label` on `memory_show`/
`memory_forget`). The fix generalizes into a rule that outlives the
memory tools:

- **A key left in the schema's required array is unteachable at runtime.**
  On the opencode v2 host the plugin's zod schema is compiled to JSON Schema
  and the HOST validates (src/opencode/v2.ts); plugin code never runs on a
  rejected call. Execute-level teaching messages are dead code for any key
  that validation rejects first. Making the key schema-optional ("required in
  practice", guarded in execute) is the only signal that survives the JSON
  Schema hop - an error-map or z.preprocess fix never fires on v2 because
  the plugin's zod is not the validator there.
- **Success markers shared between tool output and hook gates must be
  constants, not literals.** A `[saved]` output drains the extraction
  buffer, completes claims, and bumps child metrics; a `[forgotten]` output
  only bumps the deletion metric. Both the opencode hook (src/runtime.ts)
  and the MCP-host queue (src/extract-queue.ts) import
  `MEMORY_SAVED_MARKER`/`MEMORY_FORGOTTEN_MARKER` from src/tool-defs.ts so a
  wording change on one side cannot silently stall the drain on the other.
  There are now THREE marker homes, each at its actual emitter: the
  `[saved]`/`[forgotten]` family in src/tool-defs.ts (the tool-execute
  emitter), `[held]` in src/db.ts (`db.remember` formats the tombstone
  hold message; a tool-defs home would drag the heavy tool-defs tree into
  every db.ts consumer), and `[memory-display]` in src/extraction.ts (the
  recognizer side - extraction.ts is a zero-import leaf the light MCP
  paths depend on). When adding a marker, home it at the module that
  emits it and check the import direction before placing it.
- **Any new surface that displays stored memory content must stamp its
  output with the display marker** (MEMORY_DISPLAY_STAMP from
  src/extraction.ts, first line) so the extraction buffer sites withhold
  it - an unstamped display fed the extractor its own store back and
  once silently undid a deliberate forget (November 2026). Labels-only
  listings owe no stamp. Surfaces that cannot stamp (session JSON
  commands, chat bodies, export files) are named residuals in
  docs/dev/features/extraction.md. Related discipline: never place the
  marker token at the start of a line in source, tests, or docs, and
  never write its anchor sequences (colon-quote-token,
  colon-space-quote-token, backslash-n-token) literally - compose
  fixtures from the constant; a file that violates this gets its own
  reads withheld from extraction.
- **"Guard" and "held" each carry multiple senses in this codebase.**
  Guard: the Layer 1 display guard (the buffer-site stamp check in
  src/extraction.ts) vs the Layer 2 tombstone guard (the write-path
  check in src/db.ts) - two mechanisms, one word. Held: the tombstone
  hold (a refused memory write), the extraction buffer's accepted-held
  entries (src/extraction.ts), and chat's budget-split message clipping.
  The comments at each site name which sense they mean; keep it that way
  when touching any of them.
- **Residual classes, accepted**: bare positional strings, wrong-type
  values (`content: 123`, `label: 42`), and misnamed keys on tools whose
  required params are semantically unavoidable (`memory_recall`'s `query`,
  `prediction_update`'s `signal`) still hard-fail at validation by design -
  there is no meaningful behavior to fall back to. Prompt shape lines are
  their only mitigation. `prediction_query` left this list on Oct 23 2026:
  its misnames were frequent enough (35/30d, all in code-review sessions
  running recall + query in one Promise.all) to earn the accept-then-teach
  guard instead.

## ThatchDB lazy reopen: new accessors must go through the private getters, and journal writes stay guarded at call sites

`ThatchDB` reopens its SQLite connection on first use after `close()`
(`src/db.ts`, the `#db`/`#predictions`/`#behaviors`/`#chat` private getters), so
an in-flight tool call that races a v2 plugin reload's `dispose()` completes
instead of throwing "Cannot use a closed database". Two rules keep this intact:

- **New facade methods need no extra wiring, but new state-holding members
  do.** The engine facades (`ChatStore`, `PredictionEngine`, `BehaviorEngine`)
  capture the `Database` handle at construction; the reopen rebuilds them. A
  new member that captures the Database directly must get its own private
  getter that ensures the handle is open first - a plain field keeps serving
  the stale closed handle and the reopen silently never fires for it (this
  exact bug is pinned by the "engine facades are rebuilt" test in
  tests/db.test.ts).
- **Post-dispose journal writes are no-ops at their call sites, not in
  db.ts.** After a reload, the RELOADED instance owns the `runtime_state`
  rows, so delayed writers in `src/runtime.ts` check the `disposed` flag
  BEFORE touching the db - the lazy reopen would otherwise hand a stale
  writer a fresh connection. All three journal callbacks are guarded (the
  extraction pipeline's finalization, the WatcherRegistry journal - a poll
  cycle suspended at an await can outlive `watchers.dispose()` - and the
  wrap-up arming write, whose command executes are not drained by the v2
  cleanup). Do not "fix" the guard away by moving it into db.ts: the
  accessor cannot tell a legitimate in-flight caller from a stale writer.

## ExtractionPipeline entries are matched by reference identity

- **Never clone an interaction inside the pipeline's mutation methods.**
  `consumeSnapshot` and the claim machinery identify entries by reference
  (`new Set(snapshot)`, `filter((ix) => !claimed.has(ix))`), and the
  rehydrated-child path feeds journaled snapshots back through that
  identity chain. A "harmless" spread that normalizes the stored shape
  makes every identity match silently miss - `consumeSnapshot` then drains
  nothing and the entries get re-extracted. The failure signal is
  confusing: deep-equal assertions pass and only `.toBe(x)` reference
  assertions fail with "serializes to the same string". If a stored shape
  must change, clone only when the value actually differs (see the
  truncation guard in `push`).

## Adapter test fixtures must model the host's real tool shapes

- **A fixture that spells a host's args like a different host pins a
  fiction.** The extraction summarizer (`summarizeArgs`/`deriveTitle` in
  src/extraction.ts) shipped broken for opencode v2: every v2 adapter test
  buffered a `Read` call with a `file_path` arg (Claude Code's spelling),
  while real v2 built-ins are lowercase `read`/`edit`/`write` declaring the
  arg `path` (packages/core/src/tool/plugin/{edit,read,write}.ts in the
  opencode repo). The suite stayed green while every live v2
  read/edit/write payload entry summarized as "file: undefined" with an
  empty title. When a test simulates a host hook, take the tool name and
  arg keys from that host's source, not from another host's familiar
  shape; `fileArg` in src/extraction.ts lists the known spellings.

## Command frontmatter descriptions must be quoted YAML scalars

- **A plain-scalar frontmatter value containing a colon followed by a space
  is invalid YAML, and not every host path rescues it.** `/thatch/hygiene`'s
  description ("Tend the memory store: stale entries, ...") shipped unquoted;
  the first parse throws
  and only opencode's fallback sanitizer recovers it — and a long-lived
  server was observed dropping the description entirely while a fresh server
  parsed it fine, which made the bug look like a TUI rendering issue. The
  renderer quotes every description (`yamlQuote` in src/commands.ts) and a
  unit test pins the quoted form. Keep it that way for any new frontmatter
  field whose value is free-form prose.

## In-memory maps gate nothing durable: reloads and restarts wipe them

- **Any guard whose correctness depends on a runtime.ts Map silently
  disappears for sessions whose events arrive after a plugin reload or a
  daemon restart.** The chat auto-registration child check learned this the
  hard way: `childToParent` kept extraction children out of the roster, but
  an instance that lost the map to a reload registered every event-bearing
  child, and v2 cannot delete sessions (sessionDelete is a no-op), so the
  poller heartbeat those corpse rows forever and the stale-row reaper never
  reaped them (81 `thatch-extraction` rows by 2026-10-07). The fix pattern:
  the plugin writes a DURABLE marker at creation time
  (`chat_machinery`, src/db.ts), and every registration path checks the
  marker plus a stable title (`isMachinerySessionTitle`) instead of
  trusting in-memory state alone. If you add a new plugin-created session
  kind, mark it in the same table and route its events through the same
  guards - do not rely on Maps surviving a reload.

## A running TUI never adopts a NEW ./tui plugin entrypoint - restart the TUI

- **The TUI discovers its CLI plugins at process startup only.** The
  server side hot-reloads plugin code (the digest watcher), and the TUI
  hot-reloads the SOURCE of plugins it already loaded - but a plugin that
  GAINS a `./tui` entrypoint (or a fresh install of one) is a discovery-
  level change: a TUI process started before the entrypoint existed never
  loads it. Symptom (2026-10-08, the thog TUI): `thatch_session_tab` ran
  fine server-side (the session, the chat registration, the response all
  real) but the tab never appeared in the strip - the TUI had no
  `ui.tabs` consumer loaded, so the rpc event landed nowhere. The
  persisted `tabs.json` (in `$XDG_STATE_HOME/opencode/<channel>/tui/`)
  proved the registration logic was correct the whole time: a FRESH TUI
  (the docker sandbox attach) showed the tab immediately.
- **Fix**: convert the install to the directory shim (docs/user/setup.md),
  deleting the old file shim in the same step (a file `thatch.ts` and a
  directory `thatch/` coexisting dies on duplicate plugin ids before any
  plugin code runs), THEN restart the TUI. A restart ALONE fixes nothing
  when the install is a FILE shim - the file shape never loads a `./tui`
  entrypoint, whatever the process age. First diagnostic:
  `ls ~/.config/opencode/plugins/` - a FILE (`thatch.ts`) means no TUI
  consumer has ever loaded there, restart or not; the directory form
  (`thatch/index.ts` + `tui.ts`) is required. (2026-10-08, the thog TUI:
  the restart-and-respawn test DISPROVED the stale-process theory and
  pointed here - the conversion was the missing install step.)
- **Fix**: restart the TUI window once after adopting (or changing the
  shape of) a `./tui` entrypoint. DIAGNOSTIC WARNING: `tabs.json` cannot
  discriminate here - it is SHARED across windows and written by ANY tab
  open, manual (a picker navigation) or event-driven - an entry for the
  session proves only that SOMETHING opened it, not that the spawn-time
  event worked. The discriminating test: restart the TUI and re-spawn; a
  tab appearing post-restart confirms the stale-process diagnosis; a tab
  still absent is a real bug worth a report.

## A promptSession wrapper must stay synchronous or fire-and-forget delivery assertions misfire

- **Symptom**: tests that assert on wake delivery immediately after a hook
  invocation see zero calls; deliveries land one microtask late.
- **Cause**: the delivery guard (`guardDelivery`, src/runtime.ts) sits on
  every wake path, and its directory-existence check was first written as
  `await stat(...)`. Fire-and-forget callers (`void caps.promptSession(...)`)
  and the repo's mock contract (calls recorded "synchronously inside the
  mock", asserted with no intervening await) observe the wrapped call
  before an extra microtask resolves.
- **Fix**: the existence check is synchronous (`existsSync`), so the guard
  adds no microtask between the gate and the wrapped call. If you ever
  replace it with an async check, the callers' fire-and-forget timing -
  and the tests that pin it - break again. (2026-10-12, wake-delivery-guard)

## TUI-process console.error never reaches opencode.log

- **Symptom**: a code path in `src/opencode/tui-plugin.ts` (or anything
  else running in the TUI process) logs `console.error("[thatch] ...")`,
  you grep the daemon log for it, find nothing, and conclude the path
  never ran. It may have run fine.
- **Cause**: the TUI process forwards its LOG SINK (`useLog` -> the
  `log:` callback in the CLI's TUI handler) to opencode.log, but
  `console.error` writes straight to the process stderr - which is the
  alt-screen terminal, i.e. invisible and unrecoverable. The daemon's
  `console.error` DOES land in the log, so the two halves of the same
  feature have different observability.
- **Fix**: to trace the TUI plugin, append to a file directly (the plugin
  has fs access): `appendFileSync("/tmp/diag.log", ...)` in a try/catch,
  and revert it when done - every fed event appends a line (busy windows
  produce thousands per minute). Log-sink messages (`useLog`) are the
  clean channel but only exist inside components, not in the plugin
  entrypoint's event listener. (2026-10-20, session-tab guard investigation)

## A TUI started during a daemon replacement can bind a dead plugin listener

- **Symptom**: one TUI window acts on rpc.thatch-tabs.* events while
  another (same binary, same shim) silently never does - no tabs, no
  toasts, no error anywhere. Survives spawns, daemon restarts, and the
  plugin reconcile cycle.
- **Cause**: on a version-mismatch restart (brew upgrade mid-session),
  the TUI connects to the old daemon, discovers the mismatch, replaces
  it, and reconnects. The plugin generation's first reconcile (and so
  the `data.listen` subscription in tui-plugin.ts) can run BETWEEN
  "event stream connecting" and "event stream connected" - bound to the
  pre-replacement event source. Later reconciles no-op unchanged
  generations, so the dead listener is never re-created. (Observed live
  2026-10-20: the coordinator TUI started at 14:44:13 during the
  2.0.32 -> 2.1.1 upgrade; its tab consumer stayed dead until a source
  edit hot-reloaded the plugin at 15:54; the probe right after worked.)
- **Fix/workaround**: any plugin-source change hot-reloads the TUI
  plugin and re-runs setup with a fresh listener (edit a comment in the
  checkout the shim re-exports from); a TUI restart also works. The real
  hardening belongs upstream: re-run plugin setups on `server.connected`.
  Diagnose with the file-append trick above - the daemon log cannot see
  this layer. (2026-10-20, session-tab guard investigation)

## A resolved deliver() is not a delivered wake: the guard skip stamps delivered

- **Symptom**: chat mail stamped `delivered_at` in `chat_messages`, wake
  rows in `chat_wakes`, and ZERO session_message rows for the wake - the
  recipient never turned and never will (a zombie session: alive in the
  roster, dead in practice).
- **Cause**: `guardDelivery` (src/runtime.ts) skips the prompt when the
  runtime instance's own directory no longer exists, and it resolves
  successfully when it skips. The chat poller's `deliverPending` treats
  any resolved `deliver()` as sent: `recordChatWake` +
  `markChatDelivered` both run. The mail is now stamped delivered and
  never retried - the prompt never left the process. Observed live
  2026-11-05: a session moved between worktrees of one project kept
  being "delivered" by its old instance, whose directory had been
  deleted; four wake stamps, no prompt, no turn (issue #25).
- **Diagnosis recipe**: stamped mail + no session_message rows + a
  recipient whose last real activity predates the stamps = a swallowed
  wake. Check whether the poller's instance directory still exists
  (guard skip) and whether the recipient's session row has a different
  `location.directory` than the instance that hosted it.
- **Fix shape**: release hosting when a hosted session moves
  (`session.moved` event, strand-sweep move), so the old instance stops
  delivering for it; the wake-swallow detector surfaces the residual
  class loudly. The guard's skip is now a typed rejection
  (`DeliverySkippedError`, src/capabilities.ts): the chat delivery loop
  keeps the mail pending and logs each failed cycle, and consecutive
  skips advance the detector's watch to condemnation (which releases the
  hosting - closing the reload-across-a-move gap where the
  `session.moved` event was missed). A wedged-not-dead recipient recovers
  through the same shape: pending mail retries and lands on the cycle
  after the session consumes prompts again. (2026-11-05, location-switch
  fix)

## bun's db.transaction() begins DEFERRED - read-then-write paths need explicit BEGIN IMMEDIATE

- **Symptom**: under two thatch processes sharing one database (a session
  plus its extraction child, both doing memory maintenance), write-path
  calls fail with `SQLITE_BUSY`/snapshot errors even though
  `busy_timeout` is set, and the failures arrive as spurious
  "store was busy" retry prompts rather than serialization.
- **Cause**: `db.transaction(fn)` wraps fn in `BEGIN` - deferred mode.
  The transaction's SELECTs take only a read snapshot; the first write
  statement then upgrades to the write lock. If another process
  committed in between, SQLite returns a snapshot conflict immediately -
  `busy_timeout` retries plain lock waits but never snapshot conflicts,
  because waiting cannot make a stale snapshot fresh.
- **Fix**: any transaction that reads then writes must take the write
  lock first: explicit `this.#db.exec("BEGIN IMMEDIATE")` before the
  reads, with COMMIT/ROLLBACK in a try/catch (the pattern in
  `forgetEntry` and `remember` in src/db.ts). Concurrent writers then
  queue on `busy_timeout` and the loser re-reads fresh state under the
  lock instead of failing. (2026-11-13, memory-write-race: the two-process
  maintenance incident)

## An extensionless shim re-export target fails a naive existsSync

- **Symptom**: a doctor (or any file-checking tool) reports a dev shim's
  re-export target as deleted while opencode loads the plugin fine.
- **Cause**: the documented shim form writes
  `export { default } from "<checkout>/src/index"` - extensionless,
  because bun resolves module specifiers by trying `.ts`/`.js` suffixes.
  An `existsSync` on the literal path (`src/index`, no suffix) returns
  false, so the check reads a healthy shim as dead. The same trap bites
  any tooling that validates shim paths against the filesystem.
- **Fix**: existence checks must try the suffix chain bun tries, or at
  least the literal path plus `.ts` and `.js` (the pattern in
  src/doctor.ts's shim check, which hit this exact false-fail first run).
  (2026-11-11, doctor build)

## An id-taking tool with no id-showing surface teaches agents to fabricate ids

- **Symptom**: `prediction_mark_checked` verdict rows whose ids match no
  prediction pair - fabricated UUIDs written by compliant agents that had
  no way to learn the real ones (248 such rows were live in November
  2026).
- **Cause**: the hygiene nudge reported only a COUNT of pending pairs,
  `prediction_list` printed statements without ids, and
  `findPredictionDuplicates` output never reached the agent. The prompt
  instructed agents to call `prediction_mark_checked(id_a, id_b, ...)`,
  and the tool accepted any string, so a compliant agent had to invent
  ids. The pair table has no FK, so nothing rejected the write.
- **Fix shape**: every tool that takes a row id needs a surface that shows
  that id (`prediction_list` now prints ids; `prediction_find_duplicates`
  lists the pending pairs with both ids, and the hygiene nudge names the
  pair ids inline when the count is small), and every id-taking write
  validates its ids before writing (mark_checked refuses unknown and
  wrong-store ids). The init sweep (`#sweepPhantomPredictionPairs`,
  src/db.ts) collects the residue class. (2026-11-11, prediction tool
  guards; pair enumeration closed 2026-11-13, prediction_find_duplicates)

## Prediction pair surfaces render ids in scan order, not creation order

- **Symptom**: a test asserting the hygiene line's or
  `prediction_find_duplicates` output as `(idA, idB)` in creation order
  fails about half the runs (first seen in UC-148, November 2026).
- **Cause**: `findPredictionDuplicates` reads rows with `ORDER BY id`, so
  the first row of a pair is the lexicographically smaller id. The pair
  renders as `(min, max)` - a coin flip against creation order, since
  ids are random UUIDs.
- **Fix shape**: assert pairs order-agnostically - `[idA, idB].sort().join(", ")`
  for tuple lines, or per-statement-with-own-id `toContain` assertions for
  the listing (statement and id always come from the same row, so the
  binding is stable even when the pair order is not). (2026-11-13,
  prediction_find_duplicates)

## bun delivers server listen callbacks late and connect errors early

- **Symptom**: in a bun test, a real `net.Server` over a Unix socket shows
  two failure shapes a standalone script never does: the test hangs, or it
  dies with an unhandled `error` event. Two shapes in the code: the
  `listen(path, cb)` callback
  fires seconds late (after the whole test body - while the socket file
  already exists and ACCEPTS connections), and a connect to a nonexistent
  path emits `error` before a listener attached after `connect()` is
  registered, surfacing as an unhandled `error` event that fails the
  running test.
- **Cause**: bun's event-delivery ordering for node:net differs from Node's
  in both directions: the listen callback is deferred past later I/O (bun
  1.3.14, observed in the embed-daemon suite), and a synchronous connect
  failure can beat a handler registered on the next line.
- **Fix shape**: never gate readiness or exit-promise resolution on the
  listen callback - create the exit/readiness promise first, call
  `listen()` fire-and-forget, and measure readiness by probing the socket
  (the supervisor's `helloProbe`). On the client side, always create the
  socket with `new Socket()`, attach the `error`/`connect` handlers, THEN
  call `socket.connect(path)`. Every connect site in `src/embed-daemon/`
  follows this. (2026-11-19, embed daemon)

## A readonly open of a closed WAL db fails with SQLITE_CANTOPEN

- **Symptom**: a test (or any tool) opens a thatch db
  `{ readonly: true }` after the writer process has exited, and the first
  query dies with `SQLiteError: unable to open database file` (errno 14,
  `SQLITE_CANTOPEN`) - even though the file exists and a read-write open
  of the same path works. Burned three debugging sessions as an
  "in-suite-only" mystery before a standalone repro landed (UC-102/104,
  December 2026).
- **Cause**: `ThatchDB` sets `PRAGMA journal_mode = WAL` (src/db.ts).
  The writer's clean close checkpoints the WAL and DELETES the
  `-wal`/`-shm` sidecar files, but the file header keeps the WAL format.
  A `SQLITE_OPEN_READONLY` connection cannot create the `-shm` a WAL
  database needs, so opening a sidecar-less WAL db readonly fails at
  first prepare. The in-suite-only illusion came from probes that
  happened to keep a live writer connection (sidecars present) or were
  rebuilt with one.
- **Fix shape**: open the fixture db read-write - the standard remedy in
  this repo's tests (UC-100's poller, b7cedae, for the related
  readonly-IOERR race; UC-102/104 for this CANTOPEN shape). Readonly is
  only safe while some live connection holds the sidecars open.
  (2026-12-02, qa hook-identity use cases)

## bun build turns __dirname into the build machine's path

- **Symptom**: the shipped node dist crashes or silently degrades on
  machines that are not the build machine. One shipped release's dist
  looked for `artifacts/` on the CI runner and died at startup.
- **Cause**: bun build replaces `__dirname` and `__filename` with string
  literals of the BUILD machine's paths, so any module-relative path
  built from them only works where the bundle was built. The sibling
  failure mode: `new URL(import.meta.url).pathname` percent-encodes
  (a space becomes `%20`), so the read fails on install paths with
  special characters - `readOnDiskVersion` swallowed the error and
  version-skew detection silently degraded (fixed December 2026).
- **Rule**: source code resolves module-relative files from
  `import.meta.url` via `fileURLToPath`, never `__dirname`/`__filename`
  or `URL.pathname`. The guard: `bundleNodeDist` (src/packaging.ts)
  refuses to ship bundled output that embeds the build root as a quoted
  string - quoted only, because bun's `// path/to/source.ts` build
  comments can legitimately carry the root. See
  [features/memory-store.md](features/memory-store.md).
  (2026-12-02, external PR #29)

## In-process tool calls in QA use cases read the DEV config, not the sandbox

A QA use case's `ctx.env` sandbox values (THATCH_DB_PATH, XDG dirs) are
handed to the use case, not installed into `process.env` - the runner
runs use cases concurrently in one process, so mutating the process env
would race. Any tool whose execute calls `loadConfig()` with no argument
(the locutus enabled-gate, anything else reading the config through
configFilePath()) therefore resolves the file beside the PROCESS's
THATCH_DB_PATH - under `mise`, the dev repo's thatch.db - and reads the
developer's real config while the use case's own saveConfig writes went
to the sandbox path beside `ctx.env.THATCH_DB_PATH`. Symptom (uc-154,
2026-12-02): a tool executed with the sandbox db sailed past a
`locutus.enabled: false` written one line earlier. Fix: run the
env-sensitive tool assertions in a subprocess with `ctx.env` passed
explicitly (`spawnSync("bun", ["-e", script], { env: ctx.env })`, the
runner's own host-leg pattern). Unit tests see the same split and set
`process.env.THATCH_DB_PATH` per test instead (notify.test.ts's config
round-trip pattern) - safe there because unit files run sequentially.
