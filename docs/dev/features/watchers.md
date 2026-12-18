# Watchers

Behavior is described in runtime terms; the host-surface registrations and the HostCapabilities mapping are in [opencode-plugin.md](opencode-plugin.md).

Watchers are the general mechanism for event-driven notifications from
external sources: the model registers a watch on something outside the
session, thatch polls it in the background, and the plugin prompts the
session when a watched event happens. Three sources ship: GitHub pull
requests (source `pr`), GitHub branches (source `branch`, for watching
CI and workflow runs on main), and local shell commands (source
`command`, for waiting on arbitrary conditions). The registry, poller,
and delivery are source-agnostic - a new source adds a fetch-and-diff
function pair and event types.

User-facing behavior is documented in [docs/user/watchers.md](../../user/watchers.md).

## What it does

- `thatch_watch_create` (PRs) / `thatch_watch_branch_create` (branches) /
  `thatch_watch_command_create` (commands) / `thatch_watch_list` /
  `thatch_watch_cancel` tools (opencode's plugin; the Claude Code plugin
  regime's bundled server serves them too, with the mod's timer as the
  poller)
- A background poller in the plugin process diffs each watcher's target
  against its last-seen state
- Delivery prompts the session with a synthetic part - the same
  mechanism opencode uses for background task completions
- Notifications carry pointer data plus machine status (author, URL,
  check names and conclusions, exit codes); external content is fetched
  on demand with `gh` or by re-running a watched command, never
  delivered

## The process-lifetime decision

The registry lives in plugin memory, never in SQLite. Three reasons:

1. **Ownership is structural.** opencode loads thatch in-process, so
   the plugin process that registered a watcher is the only process
   that can poll and deliver it. A shared registry would need
   claiming logic to answer "which process polls this?" - and
   version-skewed opencode instances sharing a DB have already caused
   corruption once.
2. **No orphans.** When the process exits, watcher state evaporates
   with it. There is no cleanup path to get wrong.
3. **Precedent.** The extraction pipeline's opencode path is also
   in-memory; the file-backed queue exists only for the MCP path's
   separate short-lived hook processes.

The cost used to be "a restart loses watches", accepted because the
session that created them loses its conversational context too - a
notification into a session that no longer knows why it is being
watched is worse than a lost watch. The dormant-recovery layer keeps
the best of both: the definition survives the restart (journaled),
nothing polls or delivers while its session is away, and resuming the
session re-arms the watches into a session that again knows why it is
being watched. See the `runtime_state` row in
`docs/dev/features/opencode-plugin.md` for the journal mechanics.

`session.deleted` also cancels the session's watchers and pending
events, and `dispose` stops the poller. These are cheap insurance;
process exit is the real lifetime boundary in both TUI and serve mode
(plugins load per-instance in the server process under
`opencode serve`, so watchers work there too).

## How it works

### Registration (`watch_create`)

`create()` immediately fetches the PR's state as a baseline via
`fetchPrState()` - six gh calls (the pull, issue comments, review
comments, review submissions, check runs on the head SHA, and one
GraphQL query for review-thread resolution state), five of them in
parallel. The
baseline doubles as validation: a missing PR, wrong repo, or broken
gh setup fails registration with a real error instead of producing a
watcher that never fires. Watch creation is also gated on a cached
`gh --version` availability check.

CI events (`pr_ci`, `branch_ci`) fire only on a running -> completed
check-run transition, so a watcher registered after a fast pipeline has
already finished holds completed runs in its baseline and can never
notify for that head. When every check run on the head is already
completed at registration, the tool response says so, with the
conclusion breakdown (`describeBaselineCheckRuns`), so the caller reads
the result instead of waiting on a notification that cannot come. The
rule for catching a push's CI: register the watcher before pushing.

### Polling

A `setInterval` loop (unref'd - it never keeps the process alive)
runs `poll()` every 60 seconds (configurable). Each cycle:
fetch the current state, run `diffPrState()` against the watcher's
last-seen state, filter events to the watched types, queue them, and
attempt delivery. When the fetched snapshot differs from the last-seen
state, the cycle also rewrites the session's journal row: registry
rebuilds (v2 reload rehydration, the watch tools' journal reconcile)
hydrate the journaled state verbatim, so a journal that lags the
poller would make the next diff re-fire already-delivered events -
observed live in October 2026 as a watch re-delivering the same CI
completion on every reload. Poll errors are per-watcher; one bad PR
never blocks the others. The diff is a pure function, so it is
unit-tested without any network access.

The interval is surfaced to the model through the registry's
`pollSeconds` getter: watch-creation output states when the first
poll lands, and notifications carry a cadence line, so a model
choosing between a watcher and an in-turn poll compares real numbers
even when `THATCH_WATCH_POLL_SECONDS` overrides the default.

Event detection:

- comments by id monotonicity (fetch is sorted descending)
- commits by head SHA change
- status/merged by field change
- description by SHA-256 of the body text (the body itself is never
  stored)
- CI by check-run transitions into a completed status
- review-thread resolution by symmetric difference of the sorted
  resolved-thread-id lists (thread `isResolved` state exists only in
  the GraphQL API, so the fetch is a `gh api graphql -f query=...`
  call; the `GhRunner` interface carries an args array to fit both
  transports)

A diff emits at most 10 events per watcher per cycle, so comment
floods collapse into one batch.

### One-shot watches

`watch_create` and `watch_branch_create` accept `once: true`. The
watcher cancels itself when its first matching event is detected, not
when it is delivered - the event still queues and delivers through the
normal pending path, so a session busy at fire time does not lose the
notification. Cancellation at detection time is what keeps a "tell me
when this run finishes" request from leaving a standing watch polling
a target nobody is waiting on. `watch_list` marks one-shot watchers
with a `[once]` tag, and the registration output states the mode.

### Command watchers: one-shot and repeat

`watch_command_create` is one-shot by default. The `repeat` argument
flips it to a standing watch: the stored definition is the same
`once` bit every watcher already carries (`repeat: true` stores
`once: false` - there is no separate flag to keep in sync across
journal hydration, which restores definitions verbatim). A repeat
command watcher is never cancelled by firing; it stops on
`watch_cancel`, TTL expiry, session deletion, or registry dispose, and
it persists across plugin reloads through the same journal/hydrate
path as a one-shot. `watch_list` tags a repeat command watcher
`[repeat]` and a one-shot `[once]`.

Two interactions are worth knowing:

- **Pending coalescing.** The pending queue holds at most one event
  per watcher (the dedup invariant from the 44d1981 double-fire fix,
  which keys on `watcherId` because command summaries embed the run
  duration). For a repeat watcher, a fire whose `watcherId` is already
  queued therefore refreshes the queued event in place - latest
  summary plus a `coalescedFires` count - instead of adding a second
  event. The delivered notification names how many watched exits
  merged; nothing is silently dropped, but individual fires inside one
  busy window are not individually delivered either. That is the
  condition-variable contract: consecutive watched exits between
  deliveries are one fact with a count.
- **Stall nudge eligibility.** The 30-minute never-fires nudge covers
  every one-shot watcher and every repeat command watcher that has
  never fired (`CommandState.lastFireAt`, stamped on fire, journaled
  with the state). The wording says "repeating watch" for repeat
  mode. A repeat watcher that fired and then went quiet is nudged
  never - the nudge is a registration-time sanity check, not a
  liveness monitor; the TTL expiry report is the backstop.

### Expiry

A watch whose TTL passes is dropped at the next poll cycle, and the
owning session is told: a `watch_expired` event queues through the
normal pending path, naming the target and the watch's lifetime in
minutes. The nudge framing for an all-expiry delivery states that the
watched condition never occurred - deliberately without the
greenlit-gating carve-out, because "the watch ran out of clock" must
never read as "the wait is over". Watches that expire while a session
is away are a separate path: they are not re-armed, and the re-arm
notice reports the expired count.

### Death detection (closed v2 tabs)

A closed opencode v2 tab fires no `session.deleted`, so its watchers
would poll until the TTL with deliveries queued forever. The registry
declares death when ALL of: the session's pending queue has been
non-empty longer than the threshold (`THATCH_WATCH_DEATH_MINUTES`,
default 120), its delivery attempts have THROWN consecutively (a skip -
busy or compacting - resets the chain; skips are never death evidence),
the throw is 404-class (verified live 2026-10-07: prompt_async to a
closed v2 tab returns 404 while the session row persists; a 5xx loop is
a wedged server, never death), and the session is hosted by this
process (sibling opencode processes and MCP sessions are never touched).
MCP-owner watches keep TTL-only death: their turn-driven heartbeat
cannot distinguish a closed Cursor tab from a parked one. On death:
watchers and pending drop, and the notice is CARE-ROUTED - delivered
only to parties that care about it, never an arbitrary same-project
peer (the observed misroute this fixed: the first live peer in the
project used to get the notice regardless of caring). The user gets a
source-labeled toast banner naming the watched targets and the dead
session ("watcher died: sysread/thatch#16 - session
grep-goblin-00004 (ses_...)"); the dead subordinate's COORDINATOR -
read from the session's `thatch.coordinatorSessionID` spawn metadata,
written by the
session_tab tool - gets one prompt push at death time, falling back to
a durable `watcher_death` runtime_state row when the coordinator is
busy or the push fails: the coordinator's own next message picks the
row up (matched by session ID alone - no directory or project filter,
because the subordinate's runtime journaled the row under the
worktree's directory) and deletes it. A death with no linkable
coordinator is banner-only, and the row is deleted after the attempt.
The notice (`watcherDeathNotice`) says the watches were CANCELLED and
points at `watch_create` - the re-arm-on-resume promise belongs only
to the restart-dormant path, where the definitions survive and
resuming the session re-arms them (that path banners the user rather
than prompting anyone). Surviving stamped rows are bounded: the
journal sweep's global age-only pass drops them past the runtime-state
TTL (7-day default, `THATCH_RUNTIME_STATE_TTL_MS`).

### Command watches

The command source stretches the fetch/diff recipe in two ways:

1. **The fetch has side effects.** `runWatchedCommand()` executes the
   watched command via `bash -c` in the project directory each cycle.
   This is the point - the command IS the condition - but it means
   command watchers must not block: the tool description and system
   prompt state the contract (fast, idempotent status check; never
   `gh run watch` or `tail -f`), and a per-run kill timeout
   (default 30s, `THATCH_WATCH_COMMAND_TIMEOUT_SECONDS`) bounds a
   hung command's cost to one partial poll cycle - other watchers
   wait out the kill rather than stalling, but a blocking command
   still burns its timeout slice every cycle. A timed-out run means
   "not done yet": the last-seen exit is left untouched and the watch
   keeps polling.
2. **The diff is a trivial exit-code check.** The command is a
   condition variable, not a data pipe: stdout is drained (a full
   pipe buffer would deadlock the child) but discarded, and stderr is
   kept only for registration-time error messages. The notification
   carries the exit code and duration; command output can be external
   content, so it never rides a notification. This is the strictest
   application of the notification content rule. The pipe drains are also
   raced against a hard deadline, because a
   command that backgrounds a long-lived child leaves a grandchild
   holding the pipe write-ends past the kill - without the race, the
   drains never resolve and the shared poll cycle stalls forever.

The spawn cwd is resolved per poll by the plugin's command runner
(`withCwdFallback`): the watcher's directory when it still exists, else
the cached main checkout (see [repo-identity.md](repo-identity.md)), so a
watcher whose worktree is deleted mid-watch recovers instead of spinning
ENOENT errors until the TTL. `watch_command_create` also accepts a `cd`
override for conditions that must be checked somewhere other than the
project directory; it is validated by the registration-time baseline run.

`createCommand()` runs the command once at registration as baseline
validation, like `createPr()`'s baseline fetch: an exit that is already
in the watched set means the condition is already met (refused, so the
caller proceeds now), exit 127 means the command does not exist
(refused with the stderr tail, even when 127 itself is watched - the
more specific error teaches more), and a spawn failure fails
registration with a real error. A baseline run that times out records
the 124 sentinel as the last-seen exit - the killed process may have
exited 0 while dying, and the watcher's first real watched exit must
fire, so a timed-out baseline is never treated as already-met.
Registered command watchers carry `once: true` inherently - "run until
the command returns a watched exit code, then notify, then stop" is
the whole concept. The `CommandRunner` is injectable like `GhRunner`,
so tests never spawn processes.

### Watched exit codes

The watched set defaults to `[0]`: the command is a condition variable,
and a non-zero exit means "not done yet". `watch_command_create`
accepts `exit_codes` (registry: `createCommand`'s `opts.exitCodes`) to
widen the set, which is the only way a terminal failure (a
finished-but-red CI run, a failed test suite) can ever notify - without
it such a watcher sits silent until its TTL. `#pollOne` fires
`command_exit` on the first observed exit in the set; the summary
carries the actual exit code, so the notification distinguishes the
outcomes the caller mapped to distinct codes. Watched codes must be
integers 0-255 (a code outside a process's exit range can never be
observed, and registration refuses it rather than arming a
silently-unwatchable watch). Hydrated definitions
from before the field existed (journal rehydration is verbatim) are
treated as `DEFAULT_COMMAND_EXIT_CODES` (`[0]`) inside `#pollOne`. The
command branch also never
filters on the `events` array: command watchers carry one fixed event
type, and a stale journaled `events` value must not silently kill a
re-armed watch.

### Delivery

Events queue in an in-memory pending map keyed by session. Delivery
is gated by a `canDeliver` predicate the plugin supplies: the session
must be idle (tracked from `session.status` events) and not
compacting. Proactive prompts are never injected into a running turn.
The queue is visible to the session itself: `watch_list` appends an
"N events detected, waiting for idle to deliver" line with a
per-target breakdown while events sit undelivered, so a busy session
with queued events is distinguishable from a watcher that fired
nothing.

When the gate is open, the plugin delivers a waking synthetic inbox item (`session.synthetic`)
on the session with a synthetic text part built by
`watcherNotificationNudge()`. This triggers a full model turn - the
model reads the notification and decides whether to act. The
notification text borrows the background-task-completion framing
(system event, not user input, not approval to advance other work)
with one carve-out: a watch registered to gate work the user already
greenlit (for example "wait for CI, then merge") makes the
notification the continuation signal for exactly that work. The
carve-out lives in the nudge itself, not only the system prompt,
because the nudge is what the model reads at the act-or-wait decision
point. The wrapper also states that check-run and workflow
conclusions are already in the event summaries, so gh fetches are
needed only for logs and bodies.

Failed or gated deliveries stay pending and retry on the next poll
cycle or when the session next goes idle (the event hook calls
`deliverPending()` there).

### Persistence: reloads, restarts, and re-homes

Watcher definitions are journaled to `runtime_state` (kind `watchers`,
keyed by session, stamped with the writing process's pid and location
directory; the pending-events queue rides a separate `watcher_pending`
row). A watch with live TTL must survive every lifecycle boundary its
hosting session can cross:

- **Same-pid plugin reload** (v2 re-runs setup after a file change): rows
  with this process's pid AND this instance's directory rehydrate into
  the rebuilt registry at setup, verbatim - baselines included, so no
  event replays. A watch REGISTRATION caught mid-baseline by a reload
  (its gh fetch or command baseline run outliving the 5s in-flight tool
  drain) cannot persist: the runtime's journal hook drops post-dispose
  writes and the db is closed. That create fails with an explicit
  retry-hint error instead of returning ok for a watcher that would
  answer "no such watcher" after the reload (the 2026-12-18 nak loss);
  retrying on the reloaded instance registers and journals normally.
- **Process restart / version upgrade** (foreign pid): the row survives
  boot as DORMANT - no polling, no delivery - and the resumed session's
  first message re-arms it through `rearm()`, which REVALIDATES PR and
  branch baselines (a deleted branch or closed PR must not re-arm into
  silent poll failure; a fetch failure drops the definition and counts
  as failed in the re-arm notice). The boot partition also deletes rows
  whose every definition outlived the watcher TTL plus the dormant grace
  (24h) - corpses of sessions that will never return.
- **Worktree re-home** (session_move, a merged-and-deleted worktree's
  self-heal, the location-unavailable recovery dialog): the journal row
  keeps the OLD location's stamp, and the boot partition deliberately
  skips same-pid foreign-directory rows (hydrating a live sibling's
  watchers would double-poll). Adoption is pid-scoped and
  directory-blind, on two triggers: the `session.moved` event at the
  destination instance (immediate - polling resumes before any message)
  and the session's first message through the dormant scan (the
  backstop for a move that happened while no destination instance was
  up). Adoption hydrates verbatim - the baselines are this process's own
  - and re-stamps the row to the destination; the session's undelivered
  pending events ride along (delete-then-hydrate, so they deliver from
  the destination instead of waiting for its next reload). The origin
  instance releases its in-memory copy through `WatcherRegistry.release()`,
  which touches no journal row: an empty-list journal write would delete
  the row the adopter just claimed. Residual window: an origin instance
  that never sees the move keeps polling its stale copy until its next
  reload; the re-stamped row keeps newer instances from ever hydrating
  it, so the exposure is bounded by that instance's lifetime.
- **Watch tool reads**: every watch tool call first reconciles the
  session's journal row into the live registry (pid-scoped, any
  directory), so `watch_list` converges even when no adoption trigger
  has fired yet.

The reload re-attach notice ("plugin reloaded - persisted state
restored") lists the kinds ACTUALLY restored with counts; the old static
parenthetical claimed watchers even when zero rehydrated, which misled
the 2026-11-13 triage.

### Watcher-row reclaim (the strand sweep)

Watcher rows are reclaimed by the STRAND sweep, not the extraction
journal sweep: the judgment needs opencode.db's session enumeration,
because a dead directory stamp alone does not doom a row - a re-homed
session's live watch keeps one until adoption re-stamps it. The planner
(`planWatcherRowActions`, pure and unit-tested) deletes a row when its
session is gone from the host db (deleted with its worktree, or a corpse
the strand plan is removing) or when every definition is past TTL plus
the dormant grace - the immortal-orphan case: a same-pid
foreign-directory row is invisible to the boot partition's stale check
and to the dormant scan, and before this sweep nothing ever reclaimed
it. A row whose session lives elsewhere is re-stamped to the session's
current directory, so the next boot there hydrates it. `watcher_pending`
rows follow the same session-gone rule. The pass rides the strand
sweep's `THATCH_STRAND_SWEEP` gate (it reads opencode.db) and runs at
boot and on the 6h interval.

### Event vocabulary

`pr_comment`, `pr_review_comment`, `pr_review_reply`,
`pr_review_resolved`, `pr_review_submitted`, `pr_commit`, `pr_status`,
`pr_description`, `pr_ci`. The tool's `events` argument selects a
subset; the default is all nine. Branch watchers add `branch_commit`,
`branch_ci`, and `branch_workflow`; command watchers register the
single
`command_exit` type (fired on the first exit in the watched exit-code
set; see "Watched exit codes" above). The registry itself emits one
lifecycle type
across all sources, `watch_expired`, which is not selectable via the
`events` argument (the full vocabulary is `WATCHER_EVENT_TYPES` in
src/watchers.ts, test-enforced).

## Interactions with other features

- Extraction pipeline ([extraction.md](extraction.md)): the
  notification turn's tool calls are buffered and extracted like any
  other turn. Watch tools themselves are `thatch_*`-prefixed and
  excluded from buffering.
- Session lifecycle ([session-lifecycle.md](session-lifecycle.md)):
  `session.status` feeds the delivery gate; `session.deleted`
  cancels watchers.
- Multi-host ([multi-host.md](multi-host.md)): opencode and the Claude Code
  plugin regime. The hooks regime and Cursor
  have no poller, no event bus, and no channel to start a turn
  proactively. A future CLI daemon could close that gap.

## Configuration

- `THATCH_WATCH_POLL_SECONDS` - poll interval (default 60)
- `THATCH_WATCH_TTL_MINUTES` - watcher time-to-live (default 480)
- `THATCH_WATCH_MAX_PER_SESSION` - active watchers per session
  (default 5; all sources share the budget)
- `THATCH_WATCH_DEATH_MINUTES` - pending-age threshold before a dead
  session's watchers are cancelled and announced (default 120)
- `THATCH_WATCH_COMMAND_TIMEOUT_SECONDS` - per-run kill timeout for
  watched commands (default 30)

## Source files

- `src/watchers.ts` - registry, poller, gh CLI runner, command runner,
  diff functions
- `src/tool-defs.ts` - the watch tool definitions (see `TOOL_DEFS`)
- `src/runtime.ts` - registry construction, delivery closure,
  session.status tracking, session.deleted cleanup, dispose
- `src/prompts.ts` - `watcherNotificationNudge()`, system prompt
  Watchers section
- `tests/watchers-registry.test.ts` - registry, poll, and death-detection unit tests
- `tests/watchers-git-state.test.ts` - PR/branch diff and check-run description unit tests
- `tests/watchers-commands.test.ts` - command watcher and poll-resilience unit tests
  (mocked gh and command runners, no network)
- `tests/tool-defs-watch-chat.test.ts` - watch tool execute-function tests
- `tests/qa/auto/uc-095-watchers.ts` - end-to-end lifecycle against a
  mocked gh runner
- `tests/qa/auto/uc-101-command-watchers.ts` - command-watch lifecycle
  against a mocked command runner
- `tests/qa/auto/uc-114-watcher-expiry-replay.ts` - expiry notification
  and the no-replay guarantee across journal rehydration
- `tests/qa/auto/uc-118-watcher-death-detection.ts` - closed-tab death
  detection (404-class delivery persistence) and the once-only notice
- `tests/qa/auto/uc-115-watch-list-pending-events.ts` - pending-event
  visibility in watch_list while the session is busy
- `tests/qa/auto/uc-150-watcher-persistence-matrix.ts` - the full
  persistence matrix: reload, restart resume, worktree re-home, and the
  strand sweep's session-liveness reclaim
- `tests/state-persistence.test.ts` - the continuity matrix at the
  setup() level (reload rehydration, same-pid adoption at first message
  and on session.moved, release-without-journaling, the sweep planner
  end-to-end)

## Adding a new source type

The registry is a discriminated union over sources: `PrWatcher`,
`BranchWatcher`, and `CommandWatcher` implement the same lifecycle
(id, session, events, expiry, snapshot), and `poll()` dispatches to
the source's fetch/diff pair. Adding a new source means: new event
types, a fetch function and diff (or a trivial inline diff like the
command source's), a new arm of the `Watcher` union, a `#pollOne`
branch, and the tool surface for registering it. Keep the
notification content rule: external content enters the context on
explicit fetch, never via notification. Machine status fields (names,
conclusions, counts, exit codes) come from the API rather than
user-written text and belong in event summaries.

Two caveats from the command source, worth carrying to future
sources:

- If the source's fetch does anything beyond reading an API, inject a
  runner (like `GhRunner`/`CommandRunner`) so tests never spawn real
  work, and bound it with a timeout so a hung fetch cannot stall the
  shared sequential poll cycle.
- If the source has no natural URL (a local command has none), emit
  an empty `url` in the event; `watcherNotificationNudge()` omits
  empty URLs rather than rendering a dangling space.
