# Cross-Session Chat

Behavior is described in runtime terms; the host-surface registrations and the HostCapabilities mapping are in [opencode-plugin.md](opencode-plugin.md).

Cross-session chat lets independent opencode sessions on one machine message
each other through thatch: sessions join a shared directory (automatically,
under assigned names), see each other in the list, and messages land in
inboxes. An idle recipient is woken with a prompt when mail arrives, so
coordination does not route through the human ("ask the other session
whether the release is green" instead of "Jeff, go ask").

User-facing behavior is documented in
[docs/user/cross-session-chat.md](../../user/cross-session-chat.md).

## What it does

- `thatch_chat_register` / `thatch_chat_list` / `thatch_chat_send` /
  `thatch_chat_read` / `thatch_chat_unregister` / `thatch_chat_broadcast`
  tools (shared across hosts; opencode injects identity, MCP hosts pass the
  name their thatch hook printed as the `as` argument)
- Automatic registration: the plugin inserts a top-level session's
  directory row on its first idle event, with an assigned never-reused
  name (`chat.autoRegister: false` opts out)
- A shared SQLite directory and inbox in thatch.db, writable by any opencode
  process on the machine
- A per-process poller that heartbeats hosted sessions and delivers wake
  prompts as waking synthetic inbox items (`session.synthetic`) - the same
  mechanism watchers use
- Anti-loop protection at two levels: prompt guidance (messages are
  informational, no reflexive auto-reply) and a hard per-recipient nudge
  rate cap

## The shared-state, local-delivery decision

Watchers keep their registry in plugin memory, never SQLite, because the
process that registered a watcher is the only one that can deliver its
events (see [watchers.md](watchers.md)). Chat cannot work that way: the
sender's process and the recipient's process are usually different, so the
state they coordinate through must be shared.

The split:

- **State is shared.** `chat_sessions` and `chat_messages` live in thatch.db.
  Every opencode process on the machine reads and writes the same tables.
  Concurrent access is the already-solved case - multiple sessions share the
  DB for memories today, under WAL plus a busy timeout.
- **Delivery is local.** Each process polls the inbox for messages addressed
  to sessions it hosts (those it has seen `session.status` events for,
  plus the `-s` startup session) and prompts them through its own SDK
  client. A sender never prompts a session
  in another process.

This preserves the watcher rationale's core property - no process prompts a
session it does not host - so each message has exactly one possible
deliverer. There is no claiming logic, no double-delivery race, and no
orphaned delivery state. The cost is the mirror of watchers': chat state
outlives a process, so liveness needs a signal beyond process lifetime.

## How it works

### Registration and identity

Sessions are auto-registered by the plugin: a top-level session's first
real user message inserts its directory row (the `chat.message` hook,
which fires before the model runs - so the session is addressable within
its very first turn), and the first `session.status` idle event remains a
backstop that also converges the topic once the auto-titler lands. A
session continued via `-s <id>` or `-c` registers at harness start
(below). All paths are skipped when `chat.autoRegister: false` or when the
session left explicitly (a leave tombstone, see below). Handles are assigned, never
chosen: a pool draw (`CHAT_NAME_POOL`, src/chat-names.ts) plus a
per-base counter row (`chat_name_counters`, src/db.ts) that only ever
increments - drawn atomically via INSERT ... ON CONFLICT ... RETURNING. The
counter renders as 5-char lowercase hex, and #bumpCounter seeds it
at 0xA0002, so every five-character suffix starts with a letter. Suffixes
from before the switch rendered as decimal digits, so a new suffix can
never equal a retired one - new registrations cannot reissue a retired
handle or take over its claim. Claim writes are plain INSERTs, never
upserts (#recordNameClaim): a name conflict leaves the standing claim
untouched instead of reassigning it, and the affected session's rejoin
falls through to a fresh counter draw. (The claim table keeps its
historical `chat_name_claims` name; a "name claim" and a "handle claim"
are the same row.)
Pool names are deliberately short: they appear in every wake prompt and
roster line, and the session's descriptive identity lives in the topic
column instead (the live session title, refreshed on every idle by
`refreshAutoTopic` - auto rows only; legacy rows keep their old model-set
topics; placeholder titles never become topics or names). A name is
minted exactly once per machine: pruning an auto-registered row (host
silent for CHAT_AUTO_TTL_DAYS = 7 days, swept hourly by the poller) can
never reissue its name, which is what makes the prune safe.
Registration also captures the checkout kind (`worktree` column):
`detectWorktreeKind` (src/git.ts) classifies the session's serving
directory once at registration - a `.git` file means a linked git
worktree, a `.git` directory means the project root, no `.git` reads as
undetected. The roster shows it as a `loc:` token so sessions coordinating
on a shared tree can tell who sits where.

### Machinery sessions never auto-register

Sessions the plugin itself creates as machinery are not chat
participants and never join the directory: the direct-extraction child
(`triggerExtraction`, titled `thatch-extraction`) is the current case.
The primary guard is durable, not in-memory: child creation writes a
`chat_machinery` row (src/db.ts), and both auto-register paths (prompt
and idle) refuse a marked session. This matters because the in-memory
`childToParent` mapping that normally keeps children out is lost to a
plugin reload or daemon restart - an instance that processes the child's
events without the mapping would otherwise register it, and since v2
cannot delete sessions (see docs/dev/features/opencode-plugin.md), the
row never cleans up. The poller heartbeats every registered row of the
project it serves, so a machinery corpse stayed fresh forever and the
stale-row reaper could not reap it (81 corpse rows by 2026-10-07). The
idle path deletes any corpse row it finds for a marked session
(self-healing) and additionally refuses a session whose fetched title is
the machinery title (`isMachinerySessionTitle`, src/chat.ts) - the title
is the one signal that survives even a lost marker. Markers age out with
the 7-day auto-row TTL; session ids are never reused, so an expired
marker cannot resurrect a row. Explicit `chat_register` is unaffected:
a model deliberately joining the directory is never machinery.

### Parented sessions never auto-register (the machinery-marker gap)

The machinery marker needs a plugin-side creation moment, so it covers
extraction children only. Task-tool sub-agents - opencode's explore-type
reviewers (plan-refinement lenses, QA reviewers) - are created by the
HOST, carry a real title, and have no chat tool surface: they can
receive mail but never drain it. Their durable signal is the host
session database's `parent_id` column (session_v2, with a v1 `session`
fallback): non-null marks a Task-tool child; every top-level session -
the user's sessions AND `thatch_session_tab` subordinates (the spawn
flow creates them with no parent link) - reads null. This is the same
signal the strand sweep already trusts for the same distinction
(`planStrandActions`, src/runtime.ts). Both auto-register paths consult
it:

- The prompt path consults only when the session has NO row yet (the
  idempotent re-register of a registered session is the free mid-turn
  heartbeat touch, and it must not pay a host-db consult per prompt).
  Parented -> no row, no toast. A null consult (unreadable host db)
  fails closed: registration skips that turn and retries on the next
  prompt. A missing host db verifies "nothing is parented" and
  registers as before.
- The idle backstop reads `parentID` off the `sessionGet` call it
  already makes for the title (no extra consult; live-probed that the
  v2 SessionInfo carries it). It also deletes a parented session's
  corpse row - future-proofing only, since a finished sub-agent never
  idles again.

The hourly sweep does the cleanup that matters: `pruneParentedChatAuto`
(the poller's ChatPollerStore seam) consults the parented signal over
the FULL auto-registered roster - not the TTL prune's stale-only
candidate set, which structurally cannot see corpse rows a hosted set
keeps heartbeated fresh - and deletes the parented rows, their name
claims recorded first, plus their unread mail, inside one transaction.
This replaced the manual SQL surgery the 2026-10-07 extraction-corpse
cleanup needed. Explicit `chat_register` is untouched: the gate covers
auto paths only, and no parented session has chat tools to register
with anyway.

### Startup registration and reclaim

A session continued via `opencode -s <id>` gets no event when it comes
back up (resume writes nothing session-scoped), so the plugin reads the
session id from the harness's command line at init and registers it then.
The plugin does not see the CLI flags in `process.argv`: opencode hosts
the server in a worker thread whose argv is just the worker script. The
thread shares the process pid, so the plugin reads the OS-level command
line for its own pid instead (`/proc/self/cmdline` on Linux, `ps -o
args=` on macOS) and parses `-s`/`--session` from that.
Registration is keyed by session id: the row already exists, so the name
is RECLAIMED (names are owned by the session id, minted once, never
renamed) and the row's heartbeat is refreshed - hosting is the
heartbeat, so the serving harness beats and delivers for the row again.
`-c/--continue` resolves no id on the command line, so the plugin
resolves the same target the harness does: `session.list({directory})`
(directory-scoped, the plugin's client carries the directory), sorted by
`time.updated` descending like the TUI does, first row without a
`parentID`. That registration is not synchronous at init (the list call
is a server round trip), but it lands within a beat of startup - the
heartbeat is live long before the first prompt. Asleep-mail: the
startup path kicks a delivery pass when it finishes, so the continued
session learns what it missed at startup instead of waiting out the
first poll cycle.

`chat_register` (no arguments) is the explicit path: idempotent ensure for
opencode (identity is the host session ID, which the model cannot know or
forge), a fresh identity per conversation on MCP hosts, or a reclaim of an
existing name via `as`. Re-registering keeps the name. Unregistered
sessions are invisible and unmessageable in both directions. Only
top-level sessions can register: a sub-agent child (the runtime's
`childToParent` link) is refused host-side in the tool itself - the same
link every auto-register path already checks - with an error naming the
rule (report through the task result instead). The refusal predates the
tombstone clear, so a refused rejoin mutates no directory state. MCP
hosts have no session-parentage signal, so there the rule remains
prompt-level (tool descriptions and system prompt).

### Leave tombstones

Every exit path - `chat_unregister`, `session.deleted`, and a greenlit
`/thatch/exit` (the plugin unregisters the exiting session before the
host close-out - the exit-tab-closed event closes the session's own
tab - so the roster stops advertising a host that is about to vanish)
- writes a
`chat_leave_tombstones` row (with a `reason` naming the path: `exit` for
the wrap-up unregister, `explicit` for `chat_unregister`, `deleted` for
session.deleted) in the same transaction that deletes the
directory row. The same transaction records the session's
`chat_name_claims` row (the reap paths' mechanism), so the handle stays
bound to the session across the leave. The tombstone is what makes a
leave stick: all
registration paths consult it (the plugin's idle and prompt auto-registerers are
suppressed outright; the MCP hook's ensure-register prints the leave line
instead of rejoining), so a leave cannot be silently undone by the next
idle moment. The gate lives in `ChatStore.register` via `#tombstoneGate`
(src/chat.ts), which also closes the in-flight race: an auto-register
IIFE whose session was deleted during its title-fetch await finds the
tombstone and stops instead of resurrecting a dead session. An explicit
`chat_register` clears the tombstone before re-registering, and the
registration reclaims the recorded handle claim (the exact old handle
comes back). Tombstones age out in the
hourly prune (7-day TTL); the name claim does not, so even a
post-expiry registration still reclaims.

The desktop GUI half mirrors a leave onto the tab strip: the explicit
`chat_unregister` emits the session-tab bridge's `chat-leave` rpc event,
and a deletion's native `session.deleted` event reaches the desktop the
same way, so in both cases the session's GUI tab closes in every window
showing it ([session-tabs.md](session-tabs.md), Jeff's 2026-12-21
order). A leave is not a death: the pump never translates `chat-leave`
into the confirmed-death path.

The coordinator wake is the leave's other side effect (opencode only, the
event-driven close-out, docs/plans/unregister-coordinator-wake.md): the
`explicit` and `exit` leave sites - the third leave reason, `deleted`, is
death bookkeeping and never wakes anyone - fire
`notifyCoordinatorOfChatLeave` after a successful unregister, and the
runtime pushes the stamped coordinator (`thatch.coordinatorSessionID`
spawn metadata) one waking close-out line. Delivery mirrors the
`watcher_death` template: durable `chat_leave_wake` row first; the wake
gate (`canPromptSession`) refusing a busy or compacting coordinator keeps
the row silently (the row waits for the coordinator-scoped pickup - the
coordinator's next prompt picks it up and deletes it); if the push
throws, the row stays AND the user gets a banner. A stampless leave -
every Claude Code / MCP session, and any opencode session not spawned by
`session_tab` - places no row and wakes nobody. The wake must not ride
the `chat-leave` rpc event: that event is TUI/GUI transport (the pump
deliberately never translates it), and the exit path never touches the
event bus.

Restoring an exited session undoes the leave when the leave was not
deliberate: the startup resume (`-s`/`-c`) and prompt auto-register
paths clear `exit` and `deleted` tombstones (the host is back; a resumed
subordinate's rejoin is desired) and re-register under the claimed
handle.
`explicit` tombstones - the `chat_unregister` tool's deliberate leave -
keep suppressing until an explicit `chat_register`. The clearing happens
at those two call sites only (`clearRejoinableTombstone`); the register
gate itself stays reason-blind because it is the in-flight-race and
deleted-zombie backstop.

Because names are system-minted and never recycled, the impersonation
surface shrinks to whatever the operator runs: every agent on this machine
is the operator's agent.

### Topics

The topic is the roster's "who is working on what" signal. For
auto-registered sessions it is the live session title, refreshed on every
idle event - the auto-titler usually lands a real title within a turn or
two, so the roster converges to the actual work with nobody filling in
forms. Legacy rows (from the claimed-names era) keep whatever topic was
set at their registration: free text, sanitized to one roster line
(whitespace runs collapse, 80-character cap, advisory - oversizing degrades
rather than errors). There is no tool path to set a topic anymore - topics
are title-derived for everything the current code mints. Broadcast senders
benefit most: `chat_broadcast` answers "which of you is working on X?"
with the roster already in hand.

### Messages

`chat_send` addresses a recipient by display name or session ID. Both
endpoints must be registered and distinct. An unknown recipient's error
carries a fuzzy suggestion line (`Did you mean "X"?`, max 3, same
git-weighted matcher as the memory misses via `src/fuzzy.ts`) when a
registered roster name is close to what was typed; a far-off name gets no
guess. `chat_read` drains the calling
session's inbox oldest-first and stamps rows read. Message history survives
unregistration: each row snapshots the sender's and recipient's roster
names at send time (`from_name`/`to_name`), so a departed sender renders
under the name it sent with, not "unknown". Names are never reused or
reassigned, so a name captured at send time cannot go stale the way a
cache would. Rendering prefers the snapshot. Rows without one (legacy
rows, sent before the columns existed) fall back to the live roster
join. Only a departed participant with no snapshot degrades to the
`unknown (id, departed)` convention. The endpoints are
deliberately not foreign keys - leaving the directory must not be blocked
by history.

Two consequences follow. A departed sender with a snapshot is
indistinguishable from a live one in `chat_read`, the tail, and wake
prompts; only chat_list still shows that the sender left. And a lost
name-claim race (a reclaim insert colliding with a taken name) mints a
fresh name, so one session's history can mix two names: rows sent before
the race carry the old name in their snapshot; rows sent after it carry
the new name. A legacy row sent after the race has no snapshot, so it
renders the live name. Both are correct under the immutability rule;
neither is a sync bug to fix.

Bodies over the part budget are not refused: `splitChatBody` (src/chat.ts)
auto-splits them into parts, and the first part is prefixed "(message 1 of
N)" while every part but the last is suffixed "(continued in next
message)", so a reader assembles the batch before acting on it. Cuts
prefer blank-line paragraph boundaries and back off a hard cut so a
surrogate pair never splits mid-character. The parts of one send are
inserted in ONE transaction - a crash cannot leave a partial batch - and
the tool output reports the split ("SENT AS N PARTS") so a caller cannot
mistake it for a single delivery.

Two budgets govern the split, and the docs state both honestly:

- The part budget is `CHAT_SPLIT_PART_LEN`, default 2000 UTF-16 units
  (`THATCH_CHAT_SPLIT_PART_LEN` to override, clamped to 500..9000). The
  DEFAULT is sized to the worst host we have observed: a version-skewed
  opencode install whose tool-result renderer clipped at exactly 2000
  characters with no saved-output pointer, cutting each part off before
  the model saw it. Current opencode v2 (pinned tag v2.0.24) passes
  50 KiB and 2000 lines per tool result (packages/core/src/tool-output.ts
  MAX_LINES/MAX_BYTES, host-configurable via
  `tool_output.max_lines/max_bytes`), so a host on a known-good version
  can safely raise the override.
- The whole body is capped by `CHAT_MAX_BODY_CHARS`, default 20,000
  characters (`THATCH_CHAT_MAX_BODY_CHARS`), checked up front at accept; the
  number of parts derives from it (ceil(total/partLen)). The refusal
  reports the attempted count so a caller can split deterministically.
  The grouped chat_read of a split batch renders as ONE tool result, so
  the ceiling keeps a worst-case batch read (at most ten 2000-char parts
  plus framing) comfortably inside the 50 KiB v2 envelope while still
  bounding the context bomb the old 10k refusal used to block.

Read-side clipping: the chat_read drain shows each message up to
`CHAT_READ_PAGE_LEN` (2000) characters; longer rows are shown clipped
with a per-message marker that names the unit - "[clipped: showing 2000
of 9050 characters" - and the deterministic recovery path. Every drain
line carries the message id, and `chat_read` accepts `message` (a row id)
and `offset` (a character offset) to page through one message a page at a
time without draining or marking anything read. This is the recovery for
both a drain clip and a HOST-side tool-result clip (the version-skew host
above): even when a marker or a whole message is cut, the frame note at
the top of the result teaches the paging call, and ids make it exact.

`chat_broadcast` posts one message to every other registered session at
once, one inbox row per recipient per part - the existing wake machinery
(grouping, gating, rate cap) treats each as ordinary mail. PARENTED
sessions (Task-tool sub-agents, detected by the host db's parent_id -
see the registration section) skip outright with reason "sub-agent":
they have no chat tool surface, so mail to them would queue and
re-nudge forever, never read. The consult runs once per broadcast over
every in-scope opencode-kind row - FRESH rows included, because a
corpse row inside a hosted set is heartbeated fresh forever - and sits
BEFORE the stale/fresh split, so no audience flag re-admits a session
that can never read. A null consult (unreadable host db) skips
nothing: verification only ever narrows the audience. Fresh opencode
rows are skipped and reported unless they are OPEN (fresh heartbeat AND a
tab open now, per the open-tab reader below): a fresh-but-tab-less
session's wake can be swallowed without running a turn, so messaging it
would spend a model turn on a delivery that likely never fires. STALE
opencode rows never receive on the agent path, and nothing is queued for
them - not even a resumable one. A broadcast IS a wake event (Jeff's
ruling, December 2026), so the audience is the wakeable set, and queued
mail for a session that may never run again is exactly the days-later
noise the filter removes. The resumability consult still runs on the CLI
path only (the `--stale` flag; see "The CLI broadcast"). MCP sessions
always receive (they read mail at their next prompt) and are stamped
kind "mcp" on the result's recipients, so the tool report counts the
wakeable (open-tab) rows and the mcp rows as two separate honest
numbers - mcp mail is never counted as woken. Every skip is listed by
name in the result's `skipped` field. The sender is excluded. It is a
separate tool rather than a
magic `chat_send` recipient because "send to all" changes the behavior
(fan-out, skip classes, no address resolution), and a function that
changes behavior drastically on a parameter value is two functions.

Retries are idempotent by READ STATE within a short window: a send (or
per-recipient broadcast batch) whose content matches an existing row on
sender, recipient, body, and delivery kind within `CHAT_DEDUPE_WINDOW_MS`
(10s) succeeds without a second insert - but ONLY while a matching row is
still UNREAD in the recipient's inbox. The mail is there; a retry adds
nothing. Once every matching row was read, the identical body DELIVERS
again: presumptively an intentional resend after the first was consumed
(a repeated "ok", a resend the reader asked for). The tool output says
why it suppressed ("still UNREAD in the recipient's inbox"). This exists
because a harness that times out a chat_send which actually committed
retries the call, and the identical body otherwise lands twice (observed
2026-10-07). The same body outside the window is always a new message.
For a split batch, ANY unread part suppresses the retry - idempotent even
while the recipient is mid-read (the poller keeps nudging the unread
parts), and only a fully read batch lets an intentional repeat through.

### Polling, heartbeat, staleness

A `setInterval` loop (default 30s) runs one cycle per process: heartbeat
the HOSTED sessions (those seen as events in this harness plus the `-s`
startup session - idle sessions keep beating, so a session stays fresh
while its harness lives), then deliver their mail. A crashed process
fires no `session.deleted`, so its rows would linger - staleness catches
them: a row that has missed two consecutive beats (`CHAT_STALE_MS`, 60s
at the default interval) is stale, meaning its harness stopped. Two beats
rather than one so a single late poll cycle does not flap the roster.
Heartbeat age is the only WRITTEN liveness signal, by design (the tab
reader below is read-only). A host process id
cannot serve: the same session is re-hosted by a new process on every
`-s` resume, so a pid stamped on the row lies as soon as a different
harness beats it (it says dead while the heartbeat proves alive). RESTART
grace: a new daemon re-hosts the dead one's hosted set under a bounded
window (`CHAT_REHOST_GRACE_MS`, 24h, `THATCH_CHAT_REHOST_GRACE_MINUTES`
to override) - open TUI tabs reconnect but emit no events until typed
into, so without the grace they would read stale while alive-idle and
mail to them would not wake the tab. Sessions that emit activity
graduate to permanent hosting; still-silent ones (closed tabs) age out
at the grace and go stale. The canonical "can this session be talked
to" model is `chatLiveness` (src/chat.ts): an opencode row is WAKEABLE
only at `open` (fresh heartbeat AND a tab open now), `recent` is alive
but not reliably wakeable, `stale` is presumed gone - and MCP rows read
mail at their next prompt BY DESIGN (`active`/`idle`; idle is their
healthy state, not death). `isStale`
(src/chat.ts) is the single staleness rule underneath it, and every
surface - the roster render, the `chat_send` note, the broadcast
fan-out's skip classes (which decompose the same two inputs for
per-bucket reasons), and the report buckets - goes through these
verdicts or their exact inputs, so they cannot disagree.

### The open-tab reader: OPEN vs RECENT

Heartbeat age alone conflates presence with recency: a finished
conversation stays fresh until its directory's instance stops beating it
(days), and a closed tab leaves a fresh row. The refinement is a READ-ONLY
second signal, `src/tab-state.ts`: at roster render, broadcast, and
poller delivery time,
glob `<XDG_STATE_HOME>/opencode/*/tui/tabs.json` (one file per release
channel - "latest" today, hence the glob), parse BOTH scope modes
(`global.tabs` and per-path `cwd.*.tabs`; the scope depends on opencode's
`tabs.scope` config), and build the set of sessionIDs carrying a tab.
Missing files, bad JSON, and absent state trees degrade to an empty set -
an unknown tab state never reads as OPEN. `chatLiveness` takes the set and
returns `open` (fresh + tab), `recent` (fresh + no tab), `stale`;
MCP rows keep `active`/`idle`. Callers compose the raw set with confirmed
tab closes via `effectiveOpenTabs` (`chatOpenTabs` is the wired provider):
the `session.tab_closed` bridge event (the session_tab tool's confirmed
close) writes a `chat_tab_closed` runtime_state marker, and a FRESH marker
(inside `CHAT_TAB_CLOSED_OVERRIDE_MS`, 2 staleness windows) subtracts the
session from the set - so a residue tabs.json row cannot read OPEN right
after a confirmed close. The marker self-expires (the death path stops the
heartbeat, so the row goes stale on heartbeat age regardless) and is
superseded by any later beat.

Known limits, accepted: a killed window leaves tab rows behind (the file
is restart persistence by design), so dead-window residue reads OPEN until
its heartbeat ages out; tabs disabled degrades everything to RECENT.

`chat_list`
groups the result into Active, Recent, and Stale sections - the Recent
and Stale sections' explainers say what those states mean, and each row
renders its verdict -
and `chat_send` states the recipient's
liveness at send time, so a sender mailing a ghost learns it immediately
instead of waiting on a wake that will never fire, and a sender mailing a
tab-less session is told the wake is not guaranteed. Both roster surfaces
order rows with `sortChatRoster` (also src/chat.ts) and split fresh
opencode rows along the same open/recent boundary (`splitChatRoster`
takes the open-tab set): project first,
alphabetical, with no-project rows last; most recently seen first within
a project. The CLI roster guards the Recent and Stale sections behind
flags, and the two guards hide differently: without `--recent` the
tab-less rows collapse into a muted hidden-count note (revealed by the
flag), while without `--stale` stale rows are dropped entirely; with
`--stale [N|all]` they show under a one-day display cap that collapses
older rows into a
hidden-count note. The tool
surface shows all three sections unbounded so an agent always sees the
full directory.
`session.deleted` is the graceful-exit fast path that unregisters immediately.

### Delivery, re-nudge, and the rate cap

A message needs a wake prompt when it is unread and either never delivered
or delivered more than the re-nudge window ago (default 15 minutes).
Delivery is gated by the same `canDeliver` predicate watchers use - the
recipient must be idle and not compacting - and the idle event handler
flushes pending mail directly so it lands promptly instead of waiting for
the next cycle. Failed deliveries stay pending and retry. Only registered
recipients are ever selected: unregistering stops wake prompts for
kept-but-unread mail, which is the `chat_unregister` tool's promise.
Delivery is at-least-once - a crash after the wake prompt but before the
delivered_at stamp re-nudges the same batch on the next cycle.

One wake prompt covers all of a recipient's pending messages: sender names
and a count, pointer-only like watcher notifications, with the model calling
`chat_read` for content. On success the poller stamps `delivered_at`
(re-stamping on re-nudges resets the re-nudge timer).

Wake spreading: when one poll cycle wakes several recipients (a broadcast
fan-out), the prompts fire at even gaps across `CHAT_WAKE_SPREAD_MS`
(default 5s, `THATCH_CHAT_WAKE_SPREAD_MS`; 0 disables) instead of all within
milliseconds. Every wake makes its recipient immediately start an LLM
completion, and a whole fleet's requests landing on the model API at once
gets throttled (observed live on Fireworks, Nov 2026). The first wake fires
immediately and each later one lands at (index/count) * window, so the
batch finishes inside the window and far inside the 30s poll cadence. The
delivery loop was already sequential per recipient - the spread is an added
gap, not a concurrency change - and the gap sleeps between the previous
recipient's `delivered_at` stamp and the next dispatch, so no statement or
transaction is open during a sleep and each recipient's stamp still reports
its own wake time. Single-recipient cycles (the common case) add no delay.

The sender-kind wake gate: a batch whose rows are ALL from the CLI
sentinel (the human user's terminal broadcast) wakes an open-tab
recipient normally (the poller's `openTabs` option, fed by the same
tab-state reader as the roster), and wakes a closed-tab recipient
exactly ONCE - the batch's first delivery, a single wake prompt (when
`--closed` put that row in the audience at all; the CLI's default
audience is active only - see "The CLI broadcast" below).
Re-nudges of that tab's already-delivered rows stay held until the tab
reopens, so the renudge machinery cannot loop on a tab that may never
run a turn. The once-nudge deliberately reverses half of the original
gate (d84ba52, the 2026-11-09 incident class: one terminal FYI woke
roughly fifty idle hosted sessions, one model turn each machine-wide):
waking only open tabs starved idle closed-tab sessions, whose "next
prompt" never came - the 2026-11-12 diagnosis put user broadcast
delivery at ~9% of the fleet for Nov 10-12. One prompt per recipient
per batch is the accepted cost; the re-nudge hold is what keeps it from
becoming the fleet wake again. Any agent-sent row in the batch lifts
the gate entirely - agent mail is a real message that justifies the
turn, and the CLI rows ride along in the same prompt, re-nudges
included. No provider means no tab signal, which reads as "not open"
(the roster's honesty rule): first deliveries still go out once, and
re-nudges stay held. Agent-sent mail is otherwise untouched: direct
`chat_send` keeps its wake semantics, and the agent `chat_broadcast`
fan-out delivers only open-tab rows (the wakeable set), so its wake
semantics and its count agree: dead rows are neither
woken nor counted.

The hard rate cap (default 6 per recipient per rolling hour) counts every
wake prompt in the shared `chat_wakes` table, written at send time so a
failed stamp cannot turn the cap into an uncounted re-delivery loop. The
cap binds only re-nudges: when the budget is spent, first deliveries of
never-delivered mail still deliver - the recipient's actual inbox is never
held behind the brake (a coordination hub receiving six report batches in
an hour once went silently mail-deaf under the old cap-everything rule).
A batch mixing new and re-nudge mail delivers the new rows and holds the
re-nudges; a one-line-per-hour `console.error` names the held count.
`chat_send` surfaces a spent budget to the sender.

Before any wake attempt runs, the delivery guard (`guardDelivery` in
`src/runtime.ts`) checks that the runtime instance's own directory - the
bound directory of every session it hosts - still exists. A deleted
worktree (merged branch) would otherwise error every attempt, and opencode
surfaces that error to the user as a toast. The guard skips the attempt
with a `runtime:delivery` debug line instead; the check is per attempt, so
a worktree recreated at the same path resumes delivery. The existence
check cannot say why a path is absent (deleted tree, broken symlink,
parent permission), so any miss classifies as gone - deliberate, because
surfacing non-ENOENT errors through the attempt would buy the toast back
for no recovery the pending-and-retry cycle does not already provide. The
guard wraps `promptSession` in `createRuntime`, which covers chat nudges,
watcher notifications and death notices, rehydrate pings, chat echoes, and
extraction dispatch at once; MCP hosts never build a runtime, so they are
unaffected.

The skip is a typed rejection (`DeliverySkippedError` in
`src/capabilities.ts`), never a silent success: a resolving skip made the
chat delivery loop stamp mail delivered with no prompt ever sent - the
wake-accepted-but-never-executed zombie (issue #25). Callers treat the
rejection as "nothing was sent": the chat delivery loop keeps the mail
pending and logs each failed cycle, and consecutive skips advance the
wake-swallow detector's watch to condemnation (which releases the
recipient's hosting - this closes the gap where the `session.moved` event
was missed, e.g. a plugin reload across the move re-hosting the moved
session at the old instance). The watcher registry's death scan is
404-gated, so skips never declare a session's watchers dead. A wedged -
not dead - recipient recovers through the same shape: the rejected wake
left the mail pending, and the next cycle's retry lands once the session
consumes prompts again.

### Location switches and the wake-swallow detector

A session moved mid-life between directories of one project (user
`session_move`, the stranded-session sweep, the recovery dialog) is
handed off: the old instance releases hosting on the `session.moved`
event, the new instance adopts it, and mail delivery resumes from there
(see [session-lifecycle.md](session-lifecycle.md), "session.moved"). The
hand-off is what prevents the zombie: without it, the old instance kept
stamp-delivering mail into a prompt path that no longer reached the
session. As a second layer, the poller re-verifies each hosted session's
current directory against `session_v2` in opencode.db (`reverifyDirectories`
on the poller, every `THATCH_CHAT_DIRECTORY_REVERIFY_CYCLES` cycles,
default 1) and releases move-aways the event path missed - a move across a
plugin reload - failing open to the detector below when the db is
unreadable; adoption stays event-driven.

The detector is the safety net for the whole "wake accepted, turn never
ran" class, whatever the cause. The poller arms a watch on every
successful wake (`CHAT_SWALLOW_WATCH_MS`, default 5 minutes) and then
reads the recipient's live activity time (`sessionGet`'s
`time.updated`). A turn after the wake stamp resolves the watch. Silence
counts one swallow: the first swallow logs and toasts loudly (the
watcher-death-notice family), and `CHAT_SWALLOW_DEAD_COUNT` (default 3)
consecutive silences condemn the recipient - the wiring site releases its
hosting, so the instance stops spending wake budget on a prompt path that
no longer consumes. An unreadable activity time (host unreachable,
unknown session) drops the watch fail-open: the detector only judges when
it can see. Watches survive un-hosting on purpose - after a location
switch, the old instance is the only observer left.

The rate cap is the anti-ping-pong loop guard: without it, two agents
politely acknowledging each other would wake each other forever, each
wake triggering a reply that wakes the other.

### Transcript echo

Plugin tools render in the opencode TUI as muted one-line generic entries,
with the output block behind a default-off toggle - so without help, a chat
exchange is invisible to the human watching the session. The plugin's
`tool.execute.after` hook builds a short echo for the conversational events
(`chatEchoText()` in `src/prompts.ts`: register, send, read, broadcast) and
delivers it as a turn-free `noReply` prompt: rendered as a visible bubble in
the transcript, no model turn started (the resume:false synthetic - the bubble
materializes at the session's next turn's inbox delivery). Failed calls never echo;
`chat_list` and `chat_unregister` stay on the muted tool line. Broadcasts
echo their fan-out count with the clipped body.

The trade-off: non-synthetic is what makes the TUI render the part, and it
also means later turns see the echo in context - a small duplication of the
tool call it mirrors, accepted for visibility. Echo bodies are clipped
(send: the body; read: the formatted inbox; broadcast: the body) so a
bubble stays cheap. Echo delivery is fire-and-forget: a failure must never
fail the tool call it follows. The echo cannot re-enter the nudge
machinery: it rides a `resume: false` synthetic, and the prompt hook never
fires for synthetic inbox items (live-probed 2026-11-05), so no model turn
and no nudge computation ever sees the echo as a prompt.

### The untrusted-content frame

Message bodies are other agents' text delivered verbatim into the reading
model's context - a prompt-injection surface by construction. The watcher
privacy model solves the same surface with pointer-only notifications, but
chat's payload IS the body, so `chat_read` frames the boundary instead:
`chatInboxFrame()` (src/prompts.ts) wraps the message lines in
begin/end fences with an explicit do-not-follow warning. The frame exists only in
the tool output - persisted rows are untouched - and pairs with the wake
nudge's anti-loop rule and the isChatEchoParts skip as the feature's three
injection-hygiene layers.

### CLI access

The user watches the conversation without an agent: `thatch chat list`
renders the roster as aligned columns under a header row (TTY-gated
color; `formatChatRoster()` in `bin/thatch`), and `thatch chat tail`
follows the message stream as JSONL: one event per line, `sent` and
`read` as separate events linked by message id, bodies verbatim.
`--pretty` opt-in renders the same events as email-style cards for
terminal reading (`createChatTailPretty()` in `src/chat.ts`; glow for
markdown bodies, TTY-gated color) - the JSONL log stays the default and
the pipe format.
The backlog prints only the
last `CHAT_TAIL_DEFAULT_LIMIT` (20) messages via `chatTailBacklog()`;
`filterChatTailRows()` narrows every feed snapshot (backlog and follow
polls alike) by body regexes, participant-name substrings, and a
half-open time window. The diff itself is `chatTailDiff()` (unit-tested
in `tests/chat-tail.test.ts`): sent events on first view, then new sends and
newly-read messages per poll, with the diff state seeded from the full
feed so neither the limit nor a mid-follow rename/unregister can
resurface old rows as sent events. `chat_messages.via_broadcast` marks
fan-out rows so each copy's `sent` event carries `broadcast: true`
alongside its real recipient.

Historically the CLI took no chat write actions at all (the wake
machinery owns those paths); that invariant was deliberately reversed
for one subcommand when `thatch chat broadcast` landed (Jeff's ask):
the CLI may now write user-voiced broadcast rows, and nothing else.
The exclusion still holds for every other surface, and the write
performs no wake and stamps no delivered_at itself - the ordinary
poller delivers exactly as for tool rows (below) - so the only other
writes the CLI can trigger are the schema migrations that run whenever
any thatch process opens the database.

### The CLI broadcast: the user over the fence

`thatch chat broadcast <msg> [--project P]...` voices the HUMAN USER in
every chat session, from a terminal. The sender is not a session: rows
carry the sentinel `from_session` "cli" (`CHAT_CLI_SENDER` - no
underscore, so it can never shadow a session ID; no counter suffix, so
the name pool can never issue it) and an explicit `from_name` derived
from `git config user.name` (falling back to `$USER`), stripped to
`NAME_CHARSET` by `sanitizeCliSenderName()` with a "cli user" fallback.
The sanitized name is refused if it case-insensitively matches a
registered session's name - a CLI broadcast must never be mistaken for
a directory member.

Every delivered body begins with `cliBroadcastFrame()`'s fence note:
the message is from the human user, who is not a chat session and will
not read replies here; receiving sessions must act in their own session
and report to their own user, and must NOT reply into thatch chat.
The note is part of the persisted row (unlike the read-time untrusted
frame), so it survives every render path; on an auto-split body it
rides in part 1 only, with each row still naming the sender through the
`from_name` snapshot.

Delivery is the store's `broadcastFromUser()` (both entry points share
the `#fanOut` core): the cap check, split, single transaction,
per-recipient dedupe, and name snapshots are byte-identical to the tool
path, but `requireOpen` is false and the audience is FLAG-GATED (Jeff's
2026-11-16 ruling: a Monday-morning broadcast delivered to 264 of 398
sessions, most of them closed-tab or stale). The DEFAULT audience is
ACTIVE only: open-tab opencode rows (the fan-out reads the same
tab-state provider the roster uses) plus mcp rows, which read their
mail at the next prompt - no wake, no API fire spent on them. The two
non-active classes ride behind boolean flags: `--closed`
(`includeClosed`) adds the closed-tab RECENT rows (single
first-delivery nudge, then read at next prompt), and `--stale`
(`includeStale`) adds the stale rows, which split on the fan-out's
resumability check - a session opencode.db still knows is resumable
and gets a queued row (no wake - the mail is there when its harness
returns), and a session opencode has forgotten is skipped and
reported. The resumability consult (a host-db read) runs ONLY when
`--stale` put the stale class in the audience. A stale MCP row still
receives: mcp rows are always in the audience. A repeatable
`--project` flag narrows the audience by exact whole-value match
against the registered project (the comparison `pendingByProject`
uses); non-matching rows, including NULL-project rows, land in the
report's out-of-scope bucket so the omission is visible.
`delivered_at` is never stamped by the CLI write: the wake/poll
machinery owns delivery stamping. The wake nudge, when a delivery gets
one, is user-voiced (`chatNotificationNudge`'s `fromUser` framing -
the agent-mail "not user input" rule would be a lie here). The tool's
`chat_broadcast` surface cannot name its sender, and its audience is
stricter than the CLI's default: it delivers only open-tab opencode
rows (the wakeable set - see the broadcast section above) plus mcp
rows, and never queues stale rows; its report counts only the open-tab
rows as woken and states the mcp deliveries separately.

The CLI report is summarized, not per-recipient
(`renderBroadcastReport()` in `src/chat.ts`): the open-tab recipients -
the sessions that matter and the ones woken immediately - are named one
line each in the historical `delivered: NAME (PROJECT) [open]` shape (a
consumer contract: jowi-dev/tskmstr's board parses delivered names off
that prefix), while no-tab (single nudge), mcp, and stale-queued
recipients, skips, and out-of-scope rows collapse into count lines by
delivery state and per project (`BroadcastDeliveryKind` is the bucket
union). The flag-gated exclusions ("closed tab", "stale (default)" in
`BroadcastSkip.reason`) are audience gating, not delivery failures, so
they render as aggregate lines naming the flag that includes each
bucket - "skipped 67 closed-tab sessions (--closed to include)" -
instead of per-project counts. The per-recipient report once rendered a
one-line terminal FYI as ~600 lines (94 delivered plus ~490 stale
skips, observed 2026-11-09); the counts keep the report fleet-scale-safe
in both directions.

## Interactions with other features

- Watchers ([watchers.md](watchers.md)): chat reuses the delivery gate
  (`canDeliver` over `sessionStatus` + `compacting`), the idle-flush
  pattern, and the synthetic-part + toast notification shape. The state
  model is the deliberate opposite - shared SQLite vs process memory - and
  each feature's doc explains why its side of the split is right for its
  problem.
- Session lifecycle ([session-lifecycle.md](session-lifecycle.md)):
  `session.status` feeds the delivery gate and the hosted-session set;
  `session.deleted` unregisters.
- Extraction pipeline ([extraction.md](extraction.md)): chat tool calls
  are `thatch_*` tools and excluded from buffering like all thatch tools;
  non-thatch tool calls made during a chat notification turn are buffered
  and extracted like any other turn's.
- Multi-host ([multi-host.md](multi-host.md)): the chat tools are shared -
  MCP hosts get their identity from the thatch hook, which ensure-registers
  the conversation's stable session ID (`mcp_<hash of host session id>`)
  and prints the assigned name plus unread count at session start and on
  every prompt (on the Claude Code plugin regime, the mod's per-prompt
  stage call anchors identity and the chat line rides the injected
  context instead); chat
  tools take that name as `as`. Wake-up delivery needs a poller:
  opencode's ChatPoller and the plugin regime's mod timer both start
  turns; the hooks-regime and Cursor servers cannot (mail surfaces at
  their hook points instead).

## Multi-host delivery tiers

Chat works on every host, and can be disabled entirely: `chat.enabled:
false` in the thatch config makes every chat tool refuse (a `[disabled]`
reply naming the re-enable path), stops the poller at init, omits the
system prompt's chat section, and silences the hook lines. The tools
re-read the config per call, so a toggle applies immediately; the poller
gate is read once at init and needs a restart. The hook lines gate on the
same config, so a disabled feature never advertises itself through any
surface.

Chat works on every host. Earlier designs for the MCP path - a JSONL
temp-file inbox, a socket or daemon - were rejected: the DB already is the
inbox, and MCP hosts cannot hold connections across turns, so both
degenerate to the turn-granularity polling the tools already provide. The
wake analog is the existing hook channel. (Since v2.1.224 Claude Code
also binds a per-session inbox socket; the plugin regime now uses it as a
WAKE channel, not an inbox - see the socket wake section below. The DB
stays the inbox; the socket only starts the turn.)

| Host        | Send/receive | New-mail signal                                        | Echo bubbles |
|-------------|--------------|--------------------------------------------------------|--------------|
| opencode    | yes          | synthetic wake (idle-gated)                          | yes          |
| claude code | yes          | socket wake (fast path) + mod poll; Stop-hook reminder at turn end (hooks regime) | no |
| cursor      | yes          | flush-tools hook line + chat-notify follow-up at turn end | no        |

## The Claude Code socket wake (plugin regime)

The mod's 30s poll is the Claude Code wake fallback; the FAST path is the
session's own inbox socket. The bundled MCP server is a child of the
session's Claude process, so it holds three things no other thatch
process has: the session's identity (the stage call anchors server ppid
-> session id), the messaging env
(`CLAUDE_CODE_MESSAGING_SOCKET`/`_TOKEN`, which the MCP subprocess
inherits - live-verified v2.1.330), and the host's own-child delivery
bypass. When pending mail exists, it posts the same wake nudge the poll
would submit straight to the socket; a post to an idle session starts a
new turn in about a second (live-verified).

The mechanism exists because the host ACCEPTS the post's bytes and then
silently drops them when `crossSessionInbound` is `refuse` (or an
explicit `hold`) - a poster cannot distinguish accepted-and-delivered
from accepted-and-dropped. So the loop never stamps mail delivered at
post time:

- Posted rows sit in-flight until ANY lifecycle forward arrives from the
  session (a live conversation the post reached); only then do they
  stamp. A received `session-end` forward cancels the batch without
  counting - a real end is not a channel failure.
- A confirm window (30s) that expires with no forward counts a swallow:
  a refuse/hold drop, a user interrupt, or a slow host - all
  indistinguishable from the poster's side. The SECOND swallow with no
  confirmed post in between disables the loop for the process lifetime
  (one stderr line); the mod's poll carries delivery from then on. A
  server restart re-arms.
- The wire format: an optional auth line
  (`{"type":"auth","token":"<token>"}`) then
  `{"type":"user","message":{"role":"user","content":"<text>"}}`. The
  token lives in the server's env only - never logged, never journaled.
  The journal row (`claude_socket` in runtime_state, keyed by the raw
  session id) records the socket path for other readers; it is
  best-effort by contract (the rehydration sweeps may delete it) and
  never gates behavior.

The wake budget (`chat_wakes`, the shared 6/hour cap with the
first-delivery exemption) is enforced on the Claude side by the SHARED
gather helper all three Claude-side wake channels call - the mod poll,
the socket loop, and the hooks regime's `chat-notify` Stop hook. Under a
spent budget a mixed batch delivers its fresh rows and holds the
re-nudges, exactly the opencode poller's split. Before this change the
Claude paths recorded no budget at all; re-nudges on them can now be
budget-held where they previously always flowed.

Cadence: `THATCH_CLAUDE_SOCKET_WAKE_MS` (default 2000, 0 disables,
clamped 500..30000). Under continuously arriving mail the one-in-flight
rule caps the fast channel at one batch per confirm window - steady-state
throughput equals the poll's; the fast path's win is the first mail after
a quiet stretch.

MCP identity is anchored by the host hook: `chatHookLine(sessionID)` in
`bin/thatch` ensure-registers `mcp_<sha256(host session id)[0:12]>` at
session start (the reminder reads the hook's stdin) and on every prompt,
and prints the assigned name plus unread count, so the
identity is stable across the ephemeral conversations those harnesses run
(and a conversation without the hook gets a fresh per-conversation
identity from `chat_register`). `chat_status` is the quiet check

**Anti-spoofing layer (Claude Code).** MCP tool calls carry no session
context, so without help the caller-claimed `as` would be the only
identity source. On Claude Code the hooks record `(parent pid -> session)`
into `chat_host_pids` from payloads the model cannot influence, and the
MCP server - a child of the same Claude Code process - resolves its own
parent pid against that table (`chatDerivedIdentity` on CoreContext,
freshness-capped at 600s to bound pid reuse). A second model-proof layer
is `CLAUDE_CODE_SESSION_ID`, which the host sets in the stdio server's
environment at spawn. `resolveChatIdentity` priority: opencode host
context > ppid mapping > env id > claimed `as`. The `as` fallback is also directory-bound: the
claimed identity must belong to the caller's project (the store slug
every registration writes as the row's project column) - a cross-project
or null-project claim is refused with a re-register escape hatch.
Cursor's hooks and MCP
servers share one workspace process (ambiguous ppid, no per-session env),
so Cursor keeps the claimed-`as` path, documented in the user doc's
security model.

**Server project resolution.** The MCP server resolves its own project
directory as `THATCH_PROJECT_DIR ?? CURSOR_PROJECT_DIR ??
CLAUDE_PROJECT_DIR ?? cwd` (a superset of detectRepo's chain), maps
`unknown` to `global` exactly like the hook, and project-local setups
pin `THATCH_PROJECT_DIR` into the written MCP config so the resolution
is cwd-independent. Global-scope registrations are never pinned - one
entry serves every project.

**Continuation adoption (Claude Code).** Claude Code forks the session id
on resume - and has been observed to fork spontaneously (agent-team
conversion, self-update, config reload) - which would strand the old
identity and mailbox. When a hook registers an UNKNOWN session id,
`resolveRegisteredPredecessor` reads the hook's `transcript_path` and
scans sibling transcripts' tails for a `continued-in` record naming the
new id (the chain walk adopts the nearest registered ancestor, bounded at
10 hops); `ChatStore.continueSession` then migrates the old row's key to
the new session id - name, mail (sender and recipient columns),
host-pid anchors, and leave tombstones all follow.

`chat_status` is the quiet check: a registered flag plus pending/total
counts, plus the newest read inbox message as `lastRead` (id, sender
name, read time). The read line lets a session reconcile a "pending
message" nudge against an inbox that reads empty. The flush-tools hook
line names the caller's identity and mailbox, and is absent entirely
when chat is disabled - absence is silent by construction.
Staleness semantics differ by kind: an opencode row's stale age means its
harness stopped beating, while an mcp row's age only means
"between turns" (broadcast always delivers). The fan-out's resumability
check decides a stale opencode row's fate: `resumableSessionIds` in
`src/session-db.ts` (the same `sessionDirectories` point lookup the
directory re-verification uses, one batched consult per broadcast)
returns the ids opencode.db still knows, wired into ChatStore through
the ThatchDB constructor's `chatResumableSessions` option. A resumable
row receives queued mail; a forgotten row is skipped. An unreadable,
missing, or v1-era host db yields an empty set, so an unverifiable row
is never queued - the conservative pre-check behavior. The CLI path
runs the consult only under `--stale` (the flag puts the stale class
in the audience at all; see "The CLI broadcast" above). Broadcast also
skips fresh opencode rows with no open tab on the tool path (see the
open-tab reader) - the skip classes are reported by name either way.

The `/thatch/whois` command (opencode-only action, src/commands.ts) is the
user-facing identity report: it relays `chat_status` for the invoking
session's handle, then joins the roster row for topic, project, and the
`loc:` worktree token - the topic being the live TUI session title, it is
how the operator maps a roster handle to a visible tab. An argument looks
up another session's row instead. It reports only; it never reads mail or
mutates anything.

## Defaults

Timing constants live in `src/chat.ts`: poll interval 30s, staleness
threshold two missed beats (60s), re-nudge window 15 minutes, nudge cap 6 per recipient
per hour, auto-row TTL 7 days, confirmed-close override window two
staleness windows (`CHAT_TAB_CLOSED_OVERRIDE_MS` in `src/tab-state.ts`).
Environment overrides: `THATCH_CHAT_SPLIT_PART_LEN`
(auto-split part budget, default 2000, clamped 500..9000),
`THATCH_CHAT_MAX_BODY_CHARS` (whole-body acceptance ceiling, default 20000),
`THATCH_CHAT_DIRECTORY_REVERIFY_CYCLES` (poll cycles between hosted
directory re-verifications, default 1, clamped 1..120),
`THATCH_CHAT_WAKE_SPREAD_MS` (window over which one cycle's wake prompts
to multiple recipients spread, default 5000, clamped 0..30000; 0 restores
back-to-back wakes), and `THATCH_OPENCODE_STATE_ROOT` (the open-tab
reader's state root, tests and QA sandboxes only);
the split constants are resolved once at module load and sanitized to positive integers
within their clamps - invalid values silently fall back to the default.

## Source files

- `src/chat.ts` - ChatStore (directory + inbox SQL, assigned-name draw:
  pool pick, slugify, counter bump, insert, prune, topic refresh, broadcast
  targeting), ChatPoller
  (heartbeat, directory re-verification cadence, gated delivery, wake
  spreading, re-nudge, rate cap, hourly prune sweep),
  staleness helper, chatLiveness (the open/recent/active/idle/stale
  verdicts)
- `src/tab-state.ts` - the read-only open-tab reader: per-channel
  tabs.json glob (global + cwd scopes), confirmed-close override window,
  the composed open-tabs provider
- `src/chat-names.ts` - the static display-name pool (nomenclater style),
  the base for every assigned name
- `src/db.ts` - the chat tables in schema init (including
  chat_name_counters and the auto column), the NOCASE collation migration
  and topic column migration, delegated methods
- `src/tool-defs.ts` - the chat tool definitions
- `src/runtime.ts` - poller construction (including the directory
  re-verification wiring: init check plus per-cycle callback), delivery
  closure, `-s` startup
  registration (`osProcessArgs`, `startupSessionId` from `src/os-args.ts`), idle
  auto-registration + topic refresh, idle flush,
  session.deleted unregister, dispose, transcript echo in
  tool.execute.after
- `src/session-db.ts` - the read-only opencode.db access the directory
  re-verification reads (`sessionDirectories`) and the broadcast
  fan-out's stale-row resumability check consults (`resumableSessionIds`)
- `src/debug.ts` - the `THATCH_DEBUG` diagnostic log; `chat:startup` is
  the chat consumer
- `src/prompts.ts` - `chatNotificationNudge()`, `chatEchoText()` /
  `isChatEchoParts()`, system prompt Cross-Session Chat section, MCP
  absent-tools note
- `tests/chat-store.test.ts`, `tests/chat-poller.test.ts`,
  `tests/chat-tail.test.ts`, `tests/chat-echo.test.ts` - store, pool,
  migration, echo-text, liveness, tail diff/backlog/pretty, and poller
  unit tests
  (temp-dir SQLite, injected delivery; shared fixtures in
  `tests/mocks/chat-harness.ts`)
- `tests/qa/auto/uc-097-chat.ts` - full lifecycle against a mocked poller
- `tests/qa/auto/uc-099-chat-cli.ts` - `chat list` roster and `chat tail`
  JSONL and `--pretty` contracts over a seeded DB
- `tests/qa/auto/uc-128-chat-cli-broadcast.ts` - the CLI broadcast:
  flag-gated default audience (active only; flag-hinted skip lines),
  full reach under --closed --stale, summarized report (open tabs
  named, the rest counted - stale-queued included, through an
  opencode.db fixture that keeps one stale row resumable), fence note,
  sentinel rows, dedupe, and failure paths over a seeded DB
- `tests/qa/auto/uc-116-chat-send-dedupe.ts` - a retried send is suppressed
- `tests/qa/auto/uc-119-chat-split-long-messages.ts` - an oversized body is
  auto-split into marker-decorated parts
- `tests/qa/live/uc-098-chat-cross-session.ts` - two real sessions exchange
  a message through the shared DB
