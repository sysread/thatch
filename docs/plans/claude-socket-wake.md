# Plan: Claude Code socket wake (Design A, minimal v1)

## Problem statement

Cross-session chat mail for a Claude Code session is delivered only by the
mod's 30-second poll (the mod calls `plugin_chat_wake` on its
`$.clock.every` beat and submits the returned nudge with `$.prompt.submit`).
Worst-case delivery latency is one poll beat. Claude Code v2.1.224+ binds a
per-session inbox socket (`CLAUDE_CODE_MESSAGING_SOCKET`) and a message
posted to it starts a new turn when the session is idle - the same wake
primitive the opencode poller gets from `promptAsync`. This plan wires that
socket into the chat delivery path.

## Live-verified pins (2026-12-28, v2.1.330, headless + interactive)

All three gates verified empirically on this machine; the test harness and
logs live outside the repo (session temp, `cc-wake-pin/`).

1. **The bundled MCP server subprocess inherits the messaging env.**
   `CLAUDE_CODE_MESSAGING_SOCKET`, `CLAUDE_CODE_MESSAGING_TOKEN`, and
   `CLAUDE_CODE_SESSION_ID` are all present in an MCP server's environ
   spawned by a live session. Consequence: the SERVER reads its own env and
   posts directly. The dispatch's `$.env.get` mod-forward is unnecessary;
   the mod changes only for provenance (below).
2. **`crossSessionInbound: "refuse"` kills socket delivery.** The socket
   accepts the bytes, then silently drops them - no delivery, no error to
   the poster. The own-child bypass applies only when no explicit
   `crossSessionInbound` value applies. Under the default (unset), the
   own-child post (server posts with its token) delivers, including to
   bypass-permission-mode sessions. `SendMessage`/`ListAgents` deny rules
   are send-side only; they do not touch socket inbound.
3. **A post to an idle session starts a new turn.** Verified live: a socket
   post to an idle interactive session produced a new turn within ~1s; the
   model read the message (wrapped by Claude Code's own peer-distrust
   framing) and replied.

Wire format (confirmed from the binary's embedded docs + live): optionally
one auth line `{"type":"auth","token":"<token>"}` (optional on macOS/Linux,
required on Windows), then one line
`{"type":"user","message":{"role":"user","content":"<text>"}}`. The socket
path is read from the env var only - never constructed (this install uses
`/tmp/cc-socks/<pid>.sock`).

## Design

### Reused patterns (the pattern lens's verified contracts)

- The UDS poster follows `sidebandRequest` (src/sideband.ts:277-342):
  error handler attached before connect, `setTimeout` bounding the
  exchange, resolve-null-on-failure, and its errno switch
  (:308-317) already classifies ECONNREFUSED/ENOENT vs transient errors.
  ONE divergence: the sideband's cleanup UNLINKS a dead socket file -
  Claude Code owns the messaging socket, so this poster never unlinks.
- The loop copies `WatcherRegistry.start/stop` (src/watchers.ts:1153-1170):
  null-guarded idempotent start, `setInterval(() => void this.poll(), ms)`,
  `unref?.()`, a `running` getter. That registry ALREADY runs inside the
  bundled server (src/mcp.ts:276-323) - a timer loop in this process has
  direct precedent. Teardown: `createMcpTeardown` (src/mcp.ts:651-690)
  gains one `clearInterval` for the loop (round-3 finding: without it the
  loop keeps firing during graceful teardown; the same function already
  stops the version checker's interval via `stopVersionChecker` at
  mcp.ts:679 -> version-check.ts:313-315 - the plan's earlier claim that
  teardown stops nothing timer-based was wrong, and its ":306" citation
  was the interval's creation site, round-11 line-drift). The
  unref'd timer also dies with process exit either way. The
  cycle body is RE-ENTRANCY-GUARDED (the same `#polling` flag shape the
  poller uses): a 5s post timeout against a 2s interval can overlap
  cycles, and overlapping swallow bookkeeping could double-count
  (round-6 nit). TWO divergences from the sideband pattern (round-6
  nit): never unlinks, and the errno split is FINER (the sideband lumps
  ECONNREFUSED/ENOENT/ENOTSOCK together; this poster separates hard from
  transient).
- The knob: src/env-knobs.ts's registry holds name/description/default
  STRINGS only (the drift test enforces names, not defaults); the
  parse+clamp lives beside the constant in the new module, following
  `envChatInt` (src/chat.ts:264-268) and CHAT_WAKE_SPREAD_MS's 0..30000
  clamp (:439).
- The lock is MODULE-SCOPED: the class-private `#delivering` flag pattern
  (src/chat.ts) cannot serialize a free function (`computePluginChatWake`,
  invoked through CoreContext at src/mcp.ts:356) against the timer loop.
  The gather-vs-stamp split in flush.ts carries the module-scoped mutex.
- The in-flight set mirrors `#sentIds` (per-recipient unconfirmed ids,
  cleared on dispose). Pattern reuse, not code reuse.
- The fake UDS server tests copy tests/sideband.test.ts's `node:net`
  listener idioms (connect-success, never-responds timeout, stale socket
  file cases - already invented; `node:net` under `bun:test`).
- The mod's `session.receive` handler registers through ModRegistrar's
  STRING overload (the typed union at mod.ts:99-113 does not name the
  event; no API surgery needed or wanted).

### Who posts: the bundled server, not the sender, not the mod

The bundled MCP server is a child of the session's Claude process. It is
the one thatch process that (a) knows the session's identity (the stage
call anchors `server ppid -> raw session id`), (b) holds the messaging env,
and (c) rides the own-child bypass. The opencode poller (the sender's
process) gets none of those. The mod has no Node APIs and cannot open a
socket. So the posting loop lives in the bundled server, in bundled mode
only.

Why not just lower the mod's `wakePollMs` (the simpler-looking design):
the option already exists (mod.ts, default 30_000) and a 2s poll would
match this plan's worst-case latency with no new machinery. It loses on
cost and on delivery semantics. Cost: each beat makes three MCP round
trips per session through the host's plugin runtime (one `$.session.id`
call plus two `$.mcp.call`s - round-7 nit: "three round trips"
overcounted the MCP part), forever; this plan's
beat is one in-process SQLite check on an unref'd timer. Delivery: the
poll delivers via `$.prompt.submit`, which carries the drop/refusal retry
machinery and user-interrupt holds, where the socket is the host's native
turn-start primitive (pin 3, live-verified). And a 2s `$.clock.every`
cadence is itself an unverified assumption about the mods runtime's timer
granularity and MCP-call rate tolerance - the fast-poll design would need
the same class of live pinning this plan already paid for.

Distinguishing the recorded socket rejection: docs/dev/features/
cross-session-chat.md:781-783 rejects "a socket or daemon" for the MCP
mail path - a socket as the mail INBOX held by one-shot hook processes,
which degenerated to turn-granularity polling. That premise does not
govern this design: here the DB stays the inbox, and the socket is a WAKE
channel held by the long-lived bundled server (the exact process shape
the old rejection said could not hold a connection - the bundled server
can, and does, hold the MCP stdio transport for the session's life).

### New module: `src/claude-socket.ts`

- `postToInboxSocket(socketPath, token, text)`: open the UDS, optional auth
  line, user-message line, end. Bounded timeout (5s). No retries in the
  poster - the loop retries next cycle.
- `createSocketWakeLoop(deps)`: an unref'd interval timer (bundled mode
  only). Every timing constant is an injectable dep with the production
  default (confirm window 30s, two-swallow count, three-timeout count,
  busy decay 2 min) - the unit tests must not sleep real seconds; only
  the CADENCE is an env knob. Each cycle:
  1. Resolve the anchored raw session id (the same stage-call anchor
     `rawSessionByPid` the server already maintains, plus
     `CLAUDE_CODE_SESSION_ID` as fallback). No anchor - no-op cycle.
     Every mail query goes through `mcpSessionID(raw)` - the chat DB keys
     rows by the HASHED mcp identity (flush.ts:270 does this today); a
     raw-id query would return zero rows every cycle, silently degrading
     to the poll path.
  2. Socket known (env at spawn) - post path. Else no-op (the mod's 30s
     poll is the fallback path and is untouched).
  3. Busy gate: the activity map (below) must say IDLE - a busy or
     fresh-busy session skips this cycle and the poll fallback covers it.
     Then check pending chat mail for the session (the same
     `pendingChatNotifications` window the poll path uses), guarded by the
     SHARED in-process delivery lock with `computePluginChatWake` - the
     mod's poll is an MCP call into this same server process
     (`src/mcp.ts` wires `pluginChatWake` to `computePluginChatWake` in
     the bundled tool context), so one mutex serializes poll vs socket.
     ONE in-flight batch at a time: while an earlier batch sits
     unconfirmed, the loop posts nothing new (a 2s cadence against a
     30s confirm window would otherwise machine-gun the host's burst
     caps, and stacked unconfirmed batches could not be attributed to
     their own turn starts).
  4. Post the SAME nudge text `chatNotificationNudge` renders (identical
     sender naming and user/mixed batch flags as the poll path). The
     posted rows move to an in-process "in-flight" set: they are NOT
     stamped delivered yet (see Post-then-confirm). Budget: the loop
     CHECKS `chatWakeCount` against the hourly cap before posting
     (re-nudges only - the first-delivery exemption is preserved) and
     writes `recordChatWake` at POST time - the budget's deliberate
     send-time rule (a broken stamp path must never disarm the brake)
     applies to this channel unchanged. Fresh vs re-nudge on the new
     path (round-11 S4): the DB's own definition, identical to the
     opencode poller's classification (chat.ts:3254) - fresh =
     delivered_at IS NULL and not in this process's in-flight/sent
     markers; anything stamped is a re-nudge. The CHAT_RENUDGE_MINUTES
     window governs the QUERY, not freshness, so a fast-swallowed post's
     rows (never stamped) stay fresh and exempt - the refuse-mode
     crowding scenario weakens accordingly, which the arithmetic in
     Blast radius acknowledges. A batch MIXING fresh rows and
     budget-held re-nudges posts the fresh subset and leaves the
     re-nudges pending - exactly the opencode poller's split (round-5
     finding; the held rows retry when the rolling budget renews). The
     budget check-and-record lives in the SHARED GATHER HELPER (the
     gather-vs-stamp split in flush.ts), so ALL THREE Claude-side
     callers inherit it - the mod poll, this loop, and the fallback Stop
     hook's `chat-notify` (which gathers and stamps the same window in
     the CLI process with no lock of its own; without the shared check a
     mixed install routes re-nudges past the cap - round-7 finding).
     Today's `computePluginChatWake` neither checks nor records the
     budget, and the shared-cap claim is made true by this helper.
  5. Journal the socket row on the first CONFIRMED post (below).
  6. On post failure: see the failure classes in the state matrix. A
     TIMED-OUT post completed nothing - the rows stay pending, no
     in-flight batch is held, the 30s confirm window never arms (round-3
     finding; only a COMPLETED post enters the in-flight set).

### Post-then-confirm stamping (the refuse-mode mail-loss guard)

Pin 2 proved the failure mode: with `crossSessionInbound: "refuse"`, the
socket accepts the bytes and silently drops them - and an explicit
`hold` holds them. A poster cannot distinguish accepted-and-delivered from
accepted-and-dropped. If the loop stamped `delivered_at` at post time, a
refuse-mode user's mail would be marked delivered and never shown by any
channel (the poll's `$.prompt.submit` path is not cross-session messaging
and is unaffected by the setting - but the stamp would hide the mail from
it too). That is silent mail loss, so v1 does NOT stamp at post time:

- The posted rows sit in the in-flight set. The poll path's gather skips
  in-flight ids (same process, shared lock).
- CONFIRMATION = any lifecycle forward from the session within 30s of the
  post (see the busy-gate section below for why it is ANY forward, not
  just a turn start). On confirmation the in-flight rows stamp delivered:
  a live conversation proves the post reached it, and the machinery on
  every turn surface (the wake turn, or the next turn's stage chat line)
  hands the still-pending mail to the model.
- When a forward CONFIRMS the batch, the in-flight set clears
  UNCONDITIONALLY - even if `markChatDelivered` throws (round-7
  finding): a persistent stamp failure must not wedge the loop's
  one-in-flight rule; the unstamped rows stay pending and the poll path
  re-delivers them (at-least-once). The confirmation's MEANING (a live
  conversation reached) does not depend on the stamp write's success.
- No lifecycle forward within 30s of the post is a swallow CANDIDATE
  (refuse/hold-mode signature): the rows leave the in-flight set and
  return to pending - nothing was stamped, so the poll path re-delivers -
  with a stderr log line naming it. ONE swallow does not disable: the
  loop's own per-type counters (3 transient / 2 swallow - the loop's
  design choice, NOT the opencode detector's CHAT_SWALLOW_DEAD_COUNT=3;
  only the PATTERN is borrowed) disable the channel at the second
  swallow with no confirming post in between. A quiet turn (one long
  completion, no tool calls) can produce
  one false swallow; the second post confirms or condemns. Single-swallow
  disable was the round-2 reviewer's finding: the first swallow may be a
  false positive, and a permanent disable off one false positive hands
  the whole channel's latency back to the poll for the session's life.
- At-least-once semantics: a server death between post and confirmation
  loses the in-flight set, so the mail re-delivers (a duplicate turn,
  bounded by the re-nudge window - the same trade the poll path documents).

### The busy gate and the confirmation signal (the pre-mortem's blocker fix)

Confirmation cannot be "a turn start within 30s": the plan's own delivery
model delivers posts into ACTIVE turns (read between tool calls), and
those turns emit no new turn.start - the success case would classify as a
swallow and disable the channel. So:

- The server tracks the session's activity from the lifecycle forwards it
  already receives. Map effect per forward kind (all nine, lifecycle.ts:71
  - round-5's enumeration gap): busy, realwork, ask, arm, greenlight ->
  BUSY (stamp refreshed; arm/greenlight fire mid-turn); complete,
  resolved, error -> IDLE immediately (a turn finished, an ask resolved,
  a round failed into idle - waiting out a decay here would put the most
  common wake, mail right after a turn, behind a dead zone; round-4
  finding); session-end -> neither: it never confirms, because the
  conversation the post reached has ENDED or been REPLACED, not because
  the process dies (round-8 correction: session.end also fires on
  /clear, /resume, /branch where the server survives - and the mod's
  reason-filter SKIPS the forward entirely for those reasons,
  mod.ts:466-470, so the loop sees nothing and the confirm window
  expires). The distinction that matters (round-10, C1): a RECEIVED
  session-end forward is distinguishable from silence - it cancels the
  in-flight batch (rows return to pending) WITHOUT counting a swallow,
  because a real end is not a channel failure; a boundary with NO
  forward (interrupt, skipped forward, refuse drop) is
  indistinguishable from a refuse drop, so its expiry counts the
  swallow like any silence. A BUSY stamp older than 2 minutes decays to IDLE (a live turn
  emits forwards constantly; a wedged one ages out - the decay backstop
  is for turns that die without their complete event). An empty map
  (fresh server, no forwards yet) reads as IDLE. This is the SAME SHAPE
  as the opencode wake gate - an event-fed map, fail-open on absence
  (createWakeGate, src/chat.ts:650-659) - plus the decay: the opencode
  gate has no staleness problem to solve because opencode emits
  session.status events directly from the host.
- The loop posts only when the map says IDLE (decayed or genuinely
  idle). A busy session skips this cycle; its turn completes soon, flips
  the map to idle, and the next cycle posts. A post into a genuinely
  busy session can still happen (a race between map and reality) - it is
  safe (mid-turn delivery) and it CONFIRMS (below).
- CONFIRMATION = any lifecycle forward from the session within 30s of the
  post. Any forward proves a live conversation the post reached: an
  idle-wake post confirms via the new turn's busy; a mid-turn post
  confirms via that turn's own realwork/complete stream. Silence within
  30s (no forward at all) is the swallow signature - the session stayed
  idle AND nothing was delivered (refuse/hold drop, or a dead-but-
  still-listening socket) - and disables the channel.
- Residual: an unrelated forward (the user typing during the window) can
  confirm a post the host actually dropped; the mail is surfaced by that
  turn's stage line regardless, because the stamp lands only after the
  forward and the stage gathers pending mail - at-least-once, bounded by
  the re-nudge window. Documented, accepted. Mid-turn posts themselves
  rest on the docs' "read between tool calls" statement, verified for
  DEFAULT-mode sessions by pin 3's interactive run only in the idle
  direction; the MID-TURN x REFUSE interaction is a QA pin (round-10,
  S1): the design's failure direction there is latency, never mail loss
  (the stamp requires a forward, which a dropped post never produces).

### Journal (durable, best-effort by contract)

`runtimeStatePut("claude_socket", <raw session id>, { socket, at },
projectDir)` - presence + path only. NEVER the token. Written on the first
CONFIRMED post, refreshed on each confirmation, deleted on a stale-socket
failure. Journal delete trigger: the ARMED -> DISABLED transition,
whatever caused it (unifying the prose with the matrix - round-2 finding
C-3). The runtime_state contract for NEW row kinds (recorded at
src/db.ts:684-700 and src/runtime.ts:1146-1153): unknown-kind rows from
foreign pids are DELETED by the rehydration sweeps - with one recorded
exception (a startup-resumed session skips the prune at
src/runtime.ts:1101 via `!samePid && !isStartup`; db.ts:689's comment
says "prune unless the session was resumed") - and no liveness check
runs otherwise
- a kind belongs there only when losing it is acceptable. This row is
BEST-EFFORT by declaration: it has zero code readers (other processes
cannot post with it - the token is excluded), the opencode daemon's
restart sweep may delete it at any time (the startup-resume exception
aside: a startup-resumed session skips the prune, src/runtime.ts:1101 -
round-11's line-drift correction), and the loop rebuilds it from
its own env at the next confirmation. It survives what the dispatch's
constraint names - a PLUGIN reload (same server process, same pid: the
row is untouched and the loop's rebuild-from-env discipline means nothing
is lost regardless) - and its loss at a daemon restart costs nothing.
The env var is the only source the loop trusts.

### Mod change: provenance from `session.receive`

The mod registers a `session.receive` handler. Two intent notes from the
archaeology: the holistic plan (Mandate 2 item 3) already named
`session.receive` as the push channel for HOST-NATIVE mail (the poll
exists because cross-host DB mail had no push surface - this plan is that
surface arriving, not a redesign of the poll's reason); and the
`wakeInFlight` comment's "replacing it needs a submission token echoed by
the host" names a stricter mechanism (per-submission correlation) that
this plan does NOT implement - the handler is host-observed delivery
evidence, QA-gated and defensively matched, which matches the recorded
upgrade PATH (a host signal replacing the best-effort flag) without
claiming the token mechanism. The poll path's flag stays for its own
path.

The handler's behavior: when the received delivery's text contains the
stable nudge prefix (`[thatch] Chat:`), it sets the same flag the poll
path sets today (`wakeInFlight`), which the existing `turn.start` forward
consumes (`{ wake: true }` - the alert machine's synthetic-trigger
provenance). Two scope notes from the cold read:

- The handler is NOT load-bearing for delivery. The socket path's
  delivery confirmation is the post-then-confirm ANY-lifecycle-forward
  wait (server-side; NOT a turn-start wait - a mid-turn post emits no
  turn start, the round-2 B1 correction); the poll path's flag predates
  this change. A missed prefix match costs one misclassified alert
  round (a wake's turn alerts once), never lost mail.
- The exact payload shape of `session.receive` on a socket-posted message
  - AND whether the event fires at all on one (the event's existence
  rests on the recorded mods docs, not on code; round-4's pin) - is a QA
  pin: verified against a live session during QA, with the handler
  matching defensively (substring over the delivery's text fields)
  until pinned.

The handler never consumes the message (returning `{ consumed }` would
withhold the wake from the model). The poll-submit path may also surface
through `session.receive` (origin `scheduled-trigger`) - if QA confirms
that, one handler covers both; if not, the poll path keeps its existing
flag and the socket path gets the event-driven one.

No other mod change. No new MCP tools, no new skills - count-assertion
tests are untouched.

### Constraints honored

- The opencode wake path is untouched: the loop exists only in bundled
  (Claude Code) mode, keyed on host kind + socket env presence.
- Token hygiene: the token lives in the server process env only; never
  logged, never journaled, never forwarded. Logs state presence, not value.
- Honest degradation: `refuse` and explicit `hold` users keep the 30s
  poll path as their delivery channel (the setting does not affect
  `$.prompt.submit`); their socket posts swallow, which the post-then-
  confirm design converts into a channel disable with a visible log
  line, mail left pending for the poll path. The poll channel itself is
  unchanged as a CHANNEL - but it gains the shared budget
  check-and-record (see Blast radius), for all users including these.
  Transient latency note (round-5 nit): a refuse/hold user's first mail
  or two arrives LATER than today (the post's wasted confirm window
  pushes first delivery to ~60s) until the two-swallow rule disables the
  channel; after that, delivery timing is today's. A stale socket falls
  back the same way, with a cleared journal row.

## Blast radius and consumers

- `computePluginChatWake` (flush.ts) gains a split: gather-text (no stamp)
  vs stamp, so the socket loop and the poll share rendering while stamping
  stays post-success. The mod's poll contract (returns text, stamps) is
  unchanged from the mod's view.
- The lifecycle forward stream gains one consumer: the socket loop's
  activity map and confirmation waiter (every forward kind feeds it -
  deliberately including realwork, because the mod's busy forward gates
  on main-conversation turns only, so a subagent-heavy turn's activity
  arrives through realwork). The wiring point is the pluginLifecycle
  dispatch in src/mcp.ts (:355) - lifecycle.ts itself may not need
  changes. The alerts machine is untouched.
- `createMcpTeardown` (src/mcp.ts:651-690) gains one `clearInterval`
  stopping the loop (round-3 finding: without it the loop keeps firing
  during graceful teardown).
- The wake budget (`chat_wakes`) becomes SHARED and ENFORCED on this
  host: today's Claude poll path neither checks nor records it
  (verified - flush.ts has no budget call); this plan puts the
  check-and-record in the shared gather helper, which the mod poll, the
  socket loop, and the Stop-hook `chat-notify` path all call, with the
  first-delivery exemption (the opencode-proven semantics: only
  re-nudges bind the cap). This is a poll-path and hook-path behavior
  change (re-nudges can now be budget-held where they previously always
  flowed), justified by the same wake-loop incidents that produced the
  cap on opencode, and covered by tests on all three callers. A
  swallowed post costs a budget unit and then re-delivers through the
  poll (a second unit) - bounded by the two-swallow disable. On a
  refuse/hold user, those double units CROWD the shared cap (four of the
  six hourly units for one logical delivery, post + poll re-delivery x2
  swallows) - a heavy mail day can hold re-nudges longer than today;
  the first-delivery exemption keeps actual mail flowing (round-9
  finding, acknowledged).
- The docs' delivery-model sections (see Docs) gain the socket path;
  Cursor unchanged (no socket surface).

## Migration and rollback

Purely additive server-internal behavior + one mod handler. Rollback =
revert; no schema changes (runtime_state is generic), no config changes.
A degraded loop (no socket env, failed post) is behaviorally identical to
today's poll-only path.

## Intent breadcrumbs (comments the implementation will write)

- Why the loop lives in the server (own-child bypass + env inheritance +
  identity anchor), not the mod or the sender.
- Why confirmation is ANY lifecycle forward, not a turn start (a mid-turn
  post emits no turn start; the B1 regression).
- Why the busy map is event-fed and fails open (the same shape as the
  opencode gate - createWakeGate, chat.ts:650-659 - whose own live
  status check died with the v1 host), with `complete` -> idle
  immediately and the 2-minute decay only as the wedged-turn backstop.
- Why the delivery lock is shared with the poll path (one server process
  owns both pull channels).
- Why the token is never journaled (the journal is machine-readable state).
- The env-knobs drift test enforces NAMES, not defaults - the knob's
  default and clamp live beside the constant and are pinned by the unit
  test, not by the drift test.

## Reviewer orientation

The feature adds a second, faster wake channel for Claude Code chat mail.
The first channel (the mod's 30s poll -> `$.prompt.submit`) stays exactly
as it is and remains the fallback. All new code is: one poster function, a
timer loop in the bundled server, a journal row kind, and a mod event
handler for provenance. Start reading at `src/claude-socket.ts` (new),
then the wiring in `src/mcp.ts` (bundled mode block + the teardown
clearInterval), then the mod handler in `src/claude-plugin/mod.ts`.

## State and transition matrix (the wake loop, per server process)

| State | Entered when | Behavior each cycle |
| --- | --- | --- |
| DORMANT | server start (no anchored session id yet) | no-op; the mod's 30s poll carries delivery |
| ARMED | anchor established (stage call ppid anchor, or `CLAUDE_CODE_SESSION_ID` fallback) AND socket env present | if the activity map says BUSY, skip the cycle; else check pending mail under the shared lock and post the budget-permitted rows (fresh subset when re-nudges are budget-held) -> in-flight; confirm in-flight rows on any lifecycle forward EXCEPT session-end within the window (a received session-end cancels the batch WITHOUT a swallow; an expiring window with no forward counts one); journal the row on first confirmation |
| DISABLED | the path holds a dead or wrong listener (ECONNREFUSED or ENOTSOCK), or 3 transient failures (timeouts, EACCES, or post-grace ENOENT) with no confirming post in between, or 2 swallows with no confirming post in between | loop stops attempting for the process lifetime; one stderr log line; in-flight rows return to pending; the mod's 30s poll carries delivery |

Transitions: DORMANT -> ARMED on an anchor AND socket env present (the ARMED row's two conditions); ARMED -> DISABLED on any of the three triggers above. DISABLED is terminal for the process lifetime BY DESIGN CHOICE: the env is fixed at spawn, so a dead socket does not heal in-process; a swallow's cause (refuse/hold setting) CAN change mid-session - a hold the host later releases is a real event - but the loop does not detect setting changes in v1, so a disabled channel keeps the poll path as delivery until a server restart re-arms (the bounded-staleness trade; the poll is the correct channel for every state the loop cannot see). A server restart is a new process and starts DORMANT. Precedence: no transition competes - the anchor is idempotent and the failure transition is one-way.

Failure classes (finding 5 of the cold read; round-4 revision): a HARD failure is ECONNREFUSED or ENOTSOCK - the path holds a dead or wrong listener (ENOTSOCK is what macOS reports when a regular file sits at the path; the sideband lumps it with dead sockets and this loop follows it - round-10, S2; assumption, noted: the host does not rebind a different listener at the same path, and EACCES counts as TRANSIENT since a momentary state can produce it). ENOENT is TRANSIENT with a STARTUP GRACE (round-7 finding: the lazy-bind justification and a bare 3-transient threshold are in tension - at the 2s cadence, 3 transients is ~6 seconds of grace, and a later lazy bind would kill the channel before the socket exists): an ENOENT within the first 60 seconds of the loop's life never counts toward the transient counter; after that, ENOENT counts like a timeout. Three transients (timeouts or post-grace ENOENTs) with no confirming post in between disable the channel (the wake-swallow detector's PATTERN; the loop's own per-type counter constants: 3 transient / 2 swallow, no knob). A dead session's socket is usually REMOVED, and the loop's own process dies with the session anyway, so the grace costs nothing at death. The two failure counters are PER-TYPE and scoped to "no CONFIRMED post in between" (round-6 finding - two independent counters that only a confirmation resets cannot interleave into never disabling): the transient counter disables at 3 without an intervening confirmation; the swallow counter disables at 2 without one. The counts are constants (3, 2), no knobs.

Journal row (`claude_socket`) lifecycle: absent -> written on the first CONFIRMED post (the session showed life after the post); refreshed on each confirmation; deleted on the ARMED -> DISABLED transition. Best-effort by contract (see the Journal section): the sweeps may delete it, the loop rebuilds it, no behavior gates on it.

- A user interrupt or session boundary (Esc, /clear, /resume) inside a
  confirm window produces NO forward, so the expiry classifies a
  swallow: ordinary user behavior, not a host refusal. Two such windows
  without a confirmed wake between them disable the channel (degradation
  is latency-only; a later server restart re-arms). The socket has no
  drop signal to distinguish these from refuse-mode drops - QA PINS
  whether the host accepts socket posts while input is held (round-8
  finding); if pinned swallow-prone, the documented behavior stands.

Known windows (documented, accepted):
- Fork/resume changes the session id without respawning the server: until the next stage call re-anchors (every prompt does), the loop serves the OLD anchor's mail to the same conversation - which is the continuation that inherited the identity, and the hook-level adoption machinery re-homes the chat row. Harmless at-least-once; the orphaned journal row is cleaned by the sweeps.
- A mixed plugin+hooks install (a named degraded state already): the
  fallback Stop hook's `chat-notify` (src/setup.ts:379,
  src/cli/commands/hook-commands.ts:269 - NOT "flush-chat-notify"; that
  name was a conflation, round-2 finding E-1) gathers and stamps the
  same pending window in another process with no lock, and can stamp
  in-flight rows mid-window - a false swallow signal, but note the
  stamped rows are stamped for real (no channel re-delivers them; the
  loop's "return to pending" does not apply to externally stamped rows).
  With the two-swallow rule a single such stamp no longer disables;
  still no additional machinery in v1 - the mixed install already
  carries its own double-delivery warnings.
- A fallback-regime (hooks-only) session has NO mod and therefore no
  lifecycle forwards: if it somehow arms (env present, anchor from
  CLAUDE_CODE_SESSION_ID), its posts confirm on nothing, swallow twice,
  and disable - bounded, honest, and the poll/Stop-hook path carries
  delivery as it does today.
- A `hold`-mode user can see a message twice: a hold the HOST later
  releases (a settings change) lands on top of the poll's re-delivery.
  Bounded by the re-nudge window only when the release lands inside it
  (round-5 nit); documented, accepted.

## Deltas from the template (opencode ChatPoller wake path)

| Delta | opencode ChatPoller | Claude socket loop |
| --- | --- | --- |
| Transport | SDK client `promptAsync`, per recipient | UDS post to the server's OWN session |
| Hosting | one plugin process hosts many sessions | each bundled server hosts exactly its own session |
| Busy gate | event-fed status map, fail-open on absence (`createWakeGate`, src/chat.ts:650-659; a live status check used to back it and died with the v1 host) | same shape - an event-fed map, fail-open on absence - plus: `complete`/`resolved`/`error` mark IDLE immediately and a BUSY stamp decays after 2 min (the lifecycle forwards have no host-side idle event between turns, so a wedged turn needs the backstop) |
| Budget | `chat_wakes` at send time, first-delivery exempt | same table, same enforced semantics - this plan ADDS the check-and-record to the Claude poll path, which today has neither (shared cap across both channels; a sender's budget note counts the recipient's socket wakes too - the note's wording widens meaning, cosmetic) |
| Re-nudge window | `pendingChatNotifications` cutoff | same query, same cutoff |
| Swallow detection | cross-process wake-swallow watch, condemnation | inline, post-then-confirm: a 30s any-lifecycle-forward wait per in-flight batch; a swallow disables the loop (the poll path's own watch is untouched) |
| Durable state | `hosted` journal rows | `claude_socket` journal row |
| Death notices | care-based, via spawn metadata | stderr log only (the care-based path needs the opencode spawn metadata; a named gap on this host) |

## Tests

Coverage-first obligations (the safe-to-modify audit's refactor-first
verdicts - these land BEFORE the change they protect):

- Characterization tests for `computePluginChatWake` as it stands today
  (pending-window filter, stamp-before-return, user/mixed flags, empty
  returns) in `tests/flush.test.ts` - the function currently has zero
  direct coverage and the split must not silently change the poll
  contract. THEN the split, keeping those tests green (the stamp-moving
  caller adjusts them deliberately).
- One boot-level wiring assertion in `tests/mcp-boot.test.ts`: a bundled
  server with the socket env present actually starts the loop (the
  module-level unit tests alone cannot see the wiring).
- One lifecycle test in `tests/claude-plugin-lifecycle.test.ts`: a
  lifecycle forward fires the loop's activity/confirmation waiter dep
  (every forward kind feeds it - not only busy), or the confirm-path
  loop test drives through `lifecycle.handle`.

Unit (new `tests/claude-socket.test.ts`, fake UDS server via `node:net`
under `bun:test` - tests/sideband.test.ts's idioms):
- post success + confirm: fake UDS accepts; the chat_wakes budget row
  exists from post time (a send counts); any-forward confirmation stamps
  delivered_at; before confirmation delivered_at is untouched.
- swallow path: post accepted, no lifecycle forward within the window ->
  the in-flight rows return to pending (delivered_at untouched; the
  post-time budget row stands - a swallowed send still counts as a send),
  a log line; the SECOND swallow without an intervening confirmation
  disables the loop (per-type counters, confirm-reset - the interleaving
  regression test: swallow, timeout, swallow must disable). A user
  interrupt or a /clear-class boundary inside the window is one such
  swallow (no forward fires - the reason-filter skips it, or input is
  held).
- confirm-always-clears: a forward confirms the batch even when
  markChatDelivered throws; the in-flight set clears unconditionally and
  the unstamped rows stay pending for the poll (the wedge regression
  test).
- session-end: an end forward NEVER confirms (the in-flight rows return
  to pending; no swallow counted).
- transient failures: two timeouts (or ENOENTs) then success recovers;
  three transients with no confirming post in between disable the
  channel (the interleaving test covers timeout/swallow/timeout/swallow
  disabling at the second swallow).
- cycle re-entrancy: an overlapping cycle (slow post against a fast
  interval) neither double-posts nor double-counts.
- hard failure (ECONNREFUSED - the file exists, the listener is dead):
  loop disabled immediately, rows pending.
- busy gate: a fresh busy stamp skips the cycle (no post); a `complete`
  forward marks IDLE immediately (the post-turn dead-zone regression
  test); a BUSY stamp older than 2 minutes decays to idle and posts;
  forwards refresh the stamp.
- mid-turn confirm: a post made while a turn runs confirms on that
  turn's realwork/complete forwards (the B1 regression test).
- early ENOENT: a socket file that appears late (lazy bind) recovers
  under the transient rule; ECONNREFUSED disables immediately.
- startup grace: an ENOENT inside the first 60 seconds never counts
  toward the transient counter; a post-grace ENOENT counts like a
  timeout.
- mixed budget batch: a batch with fresh rows and held re-nudges posts
  the fresh subset (the opencode poller's split).
- budget: the loop checks the cap before posting (re-nudges bind,
  first-delivery exempt) and the poll path's computePluginChatWake gains
  the same check-and-record (the G-1 regression test - today it has
  neither).
- shared lock: a poll (`computePluginChatWake`) concurrent with the loop
  does not double-deliver; the poll skips in-flight ids.
- one in-flight batch: pending mail during an in-flight batch does not
  post until the batch confirms or the loop disables - so the second
  message's latency during a 30s window rises to the batch's resolution
  (bounded; steady-state cadence under continuously arriving mail
  equals the poll's, worth saying in the user doc).
- token hygiene: the journal row value and the log lines contain no token
  substring.
- loop gating: no socket env -> no post attempts; no anchor -> no-ops.
- reload survival: a new loop instance (fresh process) adopts the session
  via the anchor (through the mcpSessionID hash) and refreshes the
  journal row (the row is best-effort; the loop's state rebuilds from env).
- provenance: mod `session.receive` handler sets the wake flag for a
  `[thatch] Chat:`-prefixed delivery and never consumes the message.
- knob: disable + clamp behavior of the cadence knob.
- journal delete: the ARMED -> DISABLED transition (any trigger) deletes
  the journal row (the round-11 nice-to-have; write/refresh paths are
  pinned by the reload-survival test).

QA: a new auto UC exercising the loop against a fake UDS with seeded mail
(user-visible delivery path), imported into the suite barrel.

## Docs

- `src/cli/commands/hook-commands.ts`: the chat-notify hook has its OWN
  gather+stamp copy (hook-commands.ts:331-346, never calls
  `computePluginChatWake`) - the shared-cap claim requires refactoring
  it onto the shared gather helper so the third caller exists (round-11
  S1; the blast-radius "all three callers" was hollow without this).
- `src/env-knobs.ts` + `tests/env-knobs.test.ts`: the knob registry row
  (round-5's blast-radius omission).
- The docs' delivery-model sections (docs/dev/features/cross-session-chat.md's
  host table row for Claude Code; docs/user/cross-session-chat.md's
  "Delivery model" paragraph, :227-229 - the plan's bare
  "cross-session-chat.md:228" was ambiguous between the tiers, round-3
  nit): gain the socket wake (fast path) with the poll as fallback, the
  refuse/hold degradation, and the journal row kind. NOTE (round-2
  finding E-3): there is no literal "wake is opencode-only" line to
  delete - the user doc already states the plugin regime's poll wake;
  the edit is an ADDITION of the socket path against the actual current
  text, not a limitation's death. AND (round-11 S3) the dev doc's socket
  REJECTION paragraph (cross-session-chat.md:780-784) must be edited in
  the same changeset - it rejects "a socket or daemon" as the mail
  inbox; shipped as-is it would contradict the shipped feature. The
  reconciliation carries the distinction: the DB stays the inbox, the
  socket is a wake channel held by the long-lived bundled server. The
  user doc's delivery-model paragraph ALSO gains (round-12 nits): the
  budget-holding behavior change (re-nudges on the Claude poll path and
  the chat-notify hook can now be budget-held where they previously
  always flowed), the one-in-flight latency note (steady-state cadence
  under continuously arriving mail equals the poll's), and the disable
  behavior (a channel disabled by swallows or failures stays on the
  poll until the session restarts).
- `docs/user/cli.md` + `docs/dev/features/cli.md`: the
  `THATCH_CLAUDE_SOCKET_WAKE_MS` knob table row.
- Cold read on the user-facing prose before ship.

## Knob

`THATCH_CLAUDE_SOCKET_WAKE_MS` (env-knobs.ts registration + drift test):
default 2000, 0 disables, clamped to 500..30000. The 0 check runs BEFORE
the clamp (an explicit zero-check, then Math.max(500, ...)): under the
envChatInt pattern a bare clamp would turn 0 into 500 and silently un-
disable the loop (round-2 finding C-1). A 2s local SQLite check is cheap;
the clamp keeps a mistuned value from spinning or stalling.
