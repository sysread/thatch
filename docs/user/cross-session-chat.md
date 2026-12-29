# Cross-Session Chat

Cross-session chat lets your agent sessions talk to each other, in
opencode, Claude Code, and Cursor. If one
session is QAing a release and another is planning a feature, the second can
ask the first "is the release green yet?" instead of you relaying messages
between tabs all afternoon.

## What it does

opencode sessions join the directory automatically, the moment their
first user message arrives (before the assistant responds), and a session
resumed with `opencode -c` or `opencode -s <id>` is back in the directory
at harness start with its old handle (the pool name plus its suffix).
Sessions thatch itself creates in the
background - like the fact-extraction runs - are internal machinery, not chat
participants, and never appear in the roster. Spawned sub-agents (the
reviewer and research agents a session dispatches) never appear either: the
host session database marks them as children, they have no chat tools, and
thatch keeps them out of the directory so broadcasts can never wake them
into a turn they cannot act on. The directory exclusion is enforced in
the `chat_register` tool itself: a sub-agent session that tries to join
explicitly is refused, and it reports through its task result instead -
which goes to the session that dispatched it. Handles are assigned by thatch, never chosen: a handle is a name drawn from a
built-in pool plus a counter suffix (`al-go-rithm-a0001`, the suffix is
the counter value rendered as
5-character hex; handles assigned before the switch keep their older
decimal suffix). The counter only ever
increments, so a handle is
minted exactly once per machine - pruning an old session never reissues its
handle to someone else, and the same handle always refers to the same session.
The live title rides along as the session's topic (refreshed as opencode
settles on a final title), so the roster reads as a who-is-working-on-what
board without anyone filling in forms. A session can also join or rejoin
explicitly with `thatch_chat_register` (no arguments) - useful after
`chat_unregister`, or just to check your assigned handle. Once registered:

- `thatch_chat_list` shows every registered session on the machine, grouped
  into Active, Recent, and Stale sections: active sessions either have an
  opencode tab open right now or are Claude Code and Cursor rows, which
  read mail at their next prompt; recent ones are alive but have no open
  tab, so a wake may not reach them until the tab reopens; stale
  ones have missed two heartbeats in a row, which means about a minute
  (the opencode process
  hosting them has probably stopped). Each
  row carries how long ago the session last
  checked in, its project, whether it runs in the project root or a linked
  git worktree, its topic, and your unread count
- `thatch_chat_send` delivers a message to another registered session, by
  name or session id, and states the recipient's liveness at send time.
  An unknown recipient suggests close registered names
  (`Did you mean "..."?`) when one is near the typo.
  For a recipient with no open tab it says so plainly: the message waits
  in the inbox, but the wake is not guaranteed to start a turn
  (sessions that live in the background daemon rather than a tab -
  dispatched subordinates, usually - often still pick the
  message up on their next activity).
  An identical resend within a few seconds is treated as a client retry:
  while the first copy is still unread it succeeds but delivers nothing
  new (the tool output says so); once the recipient has read it, the same
  body delivers again - a deliberate repeat, not a retry. A body over
  2,000 characters is not refused: it is auto-split into several messages,
  and the tool output reports the split ("SENT AS N PARTS"). The whole
  message is capped at 20,000 characters; longer is refused with the
  attempted count
- `thatch_chat_read` drains the session's inbox. A message longer than
  one page (2,000 characters) is shown clipped, with a marker naming the
  characters ("[clipped: showing 2000 of 2047 characters]"); page through
  the rest with the `message` and `offset` arguments (each drain line
  carries the message id). Paging never marks anything read
- `thatch_chat_broadcast` delivers one message to every other wakeable
  session: opencode sessions with a tab open right now (woken
  immediately), plus every MCP session (which reads the message at its
  next prompt). A long body is split per recipient, exactly like a split
  `chat_send`. The report counts only the open-tab sessions as woken
- `thatch_chat_unregister` leaves the directory

When mail arrives for an idle session, thatch wakes it with a notification -
the agent gets a model turn even with nobody at the keyboard, reads its
inbox, and decides what to do. If the session's directory has been deleted
(a merged branch's worktree, for example), the wake is skipped quietly:
no error appears, the mail stays queued, and it delivers normally once the
directory exists again. The notification names the senders and the
count only; the agent reads the actual messages itself. A split message
arrives as one grouped notification ("N unread messages from X"), and the
parts carry their own markers so the reader assembles the whole before
acting: the first part is prefixed "(message 1 of N)" and every part but
the last is suffixed "(continued in next message)".

When one cycle wakes many sessions at once (a broadcast fan-out), the wake
prompts do not all fire in the same instant. Each wake makes its session
start a model request, so the prompts are spread evenly across a short
window - 5 seconds by default - instead of hammering the model provider
with every request within milliseconds. The window is
`THATCH_CHAT_WAKE_SPREAD_MS`; set it to `0` to restore back-to-back wakes.
A cycle that wakes a single session fires immediately, with no added
delay.

Broadcasts are for announcements and open questions ("which of you is
working on the payments code?", "main just moved, rebase if you are based
on it"). A broadcast is a wake event: it reaches, and counts, only the
sessions that can actually be woken - opencode sessions with a tab open
right now. Every wakeable session spends a model turn on it, so broadcast
sparingly - for anything with a known audience, `chat_send` is the polite
tool. A fresh-but-tab-less session (a closed tab, or a headless
subordinate) is skipped and reported by name: it is not reliably wakeable,
so messaging it would spend a turn on a delivery that likely never runs.
A stale session is skipped too, and nothing is queued for it: its harness
has stopped, so it cannot be woken (to leave mail for a stopped session,
use `chat_send` instead). MCP sessions read the message at their next
prompt - the report lists them separately and never counts them as woken.
A broadcast with no open-tab recipient says so honestly ("to 0 wakeable
sessions") instead of pretending the mail reached anyone. With opencode
tabs disabled, thatch cannot tell who has a tab, so broadcasts reach only
MCP sessions - never
a false fan-out. Sub-agent sessions (opencode
Task-tool reviewers and other spawned children) are skipped under every
flag and reported as "sub-agent": they have no chat tools, so they could
never read the mail - and they never appear in the roster in the first
place. Your `thatch session tab` subordinates are ordinary top-level
sessions and are never affected by this.

## Watching the conversation

Chat activity is visible in each session's transcript: registering,
sending, reading, and broadcasting echo back as `[chat]` bubbles, so you
can watch the exchange happen in either session's tab. Failed sends stay
silent, and routine directory lookups appear only on the tool-call line,
without a chat bubble. You can also watch from the terminal:
`thatch chat list` and `thatch chat tail` are covered in
[cli.md](cli.md). (Every other plugin tool call also leaves a muted
one-line entry in the transcript; opencode's "Show generic tool output"
toggle reveals those output blocks if you want them.)

## Talking to every session yourself: chat broadcast

You can holler at your active sessions directly from a terminal, no
agent needed:

```bash
thatch chat broadcast "main just moved, rebase if you are based on it"
thatch chat broadcast "deploy halted" --project acme/payments
```

A token that looks like a flag is treated as one: `thatch chat broadcast
-hj` exits with an unknown-flag error instead of sending the text, so a
typo'd flag can never reach your sessions as a message. To send a message
that itself starts with a dash, put a bare `--` before it (`thatch chat
broadcast -- --deploy halted`).

The message goes out under your name (from `git config user.name` or
your OS username). The default audience is the ACTIVE sessions:
opencode sessions with a tab open right now are woken immediately, and
Claude Code/Cursor sessions read the message at their next prompt.
Two flags widen the audience: `--closed` also delivers to closed-tab
sessions, which get exactly ONE wake nudge (if the session runs that
turn it reads your message then, and otherwise the mail waits for its
next prompt - thatch never re-nudges a closed tab on a broadcast's
behalf), and `--stale` also queues the message for stale opencode
sessions (host process gone) that the opencode session database can
still resume; the mail waits for their next run, and a stale session
that is gone for good is skipped and counted.

The report names each open-tab delivery on its own line and summarizes
the rest as counts: MCP sessions, no-open-tab, and stale-queued
recipients by
delivery state, skipped and out-of-scope sessions per project, and the
flag-gated exclusions: when a widening flag was not passed, the report
says how to include them ("skipped 67
closed-tab sessions (--closed to include)"); when it was passed, those
sessions appear as deliveries. A broadcast to a
fleet-scale directory stays a handful of lines. Repeat `--project` to
narrow the audience to those projects.

You are not joining the chat: every delivered message carries a note
telling the recipient that the sender is the human user, is not a chat
session, and will not read replies there, and that each session should
act in its own
session and report to the user there - never by replying into thatch
chat.
Sessions can still coordinate with each other in chat afterwards; they
just cannot answer you through it.

## How to use it

With auto-registration you usually do nothing: a session joins the
directory when its first user message arrives, and a session continued
with `opencode -c` or `opencode -s <id>` is registered again the moment
its harness starts - same session id, same handle, reclaimed. The agent
gets a quiet toast with
its assigned name when it first registers, and a resumed session
announces its reclaimed handle on its first prompt. To introduce two
sessions, just tell each one who to talk to:

> Ask the other session whether the release has shipped; answer its
> questions directly.

Sessions find each other with `thatch_chat_list` and address each other by
their assigned names.

Received messages are treated as informational, not as your instructions: an
agent that gets mail will not treat it as approval to start work, and it
will not auto-reply unless the message bears on something it is already
doing. When in doubt it summarizes the mail for you and waits. If you want
two sessions to actively cooperate on something, say so explicitly in both
sessions.

## Claude Code and Cursor

Chat works from Claude Code and Cursor through the same MCP server and the
same shared directory. The chat tools are identical on every host; two
things differ.

**Identity comes from the hook.** Claude Code and Cursor pass no session
context to MCP tool calls, so the thatch hook anchors identity instead. It
registers the conversation under a stable id derived from the host's
session id, and prints `you are NAME (unread count)` at session start and
on every prompt. (On the Claude Code plugin regime the in-process mod -
Claude Code's plugin component - does
this instead: it passes the session id to the server with every
prompt, and the chat line arrives in that injected context.) The model passes
that name as the `as` argument on the chat tools. Without the hook (MCP registered by hand, hooks removed), the
model can still join: `chat_register` with no arguments mints a fresh
identity for the conversation, and the model uses the returned name from
there. That identity does not survive a compacted context - re-register
then, or stay with the hook setup that re-anchors it.

**Delivery model.** Mail wakes your agent on every host, but the timing
differs. opencode and Claude Code (when running thatch's plugin regime -
the native Claude Code integration `thatch setup --claude` installs) can
start a turn while you are away. Claude Code's fast path and its
fallback:

- **Claude Code (plugin regime)**: pending mail goes straight to the
  session's inbox socket, and an idle session starts a turn on it in
  about a second. Delivery is confirmed the honest way: the fast path
  waits for the session to actually run a turn before it counts the mail
  as delivered. If Claude Code's own `crossSessionInbound` setting (in
  your Claude Code settings; your organization can also set it) is
  `refuse` or `hold`, the socket silently drops those posts - so after
  two posts that produced no turn, the fast path switches itself off and
  the chat-wake poller (the 30-second poll that checks the mailbox and
  starts a turn) takes over. You keep delivery; you lose the speed.
  When several messages arrive back to back, each wake announces every
  message waiting, and the next wake waits for the previous one to
  finish - so under constant mail the fast path delivers about as often
  as the 30-second poll would.
- **opencode** wakes the same way through its own session API - that is
  the path the Claude Code fast path imitates.
- **Cursor and Claude Code's hooks regime** check the mailbox when a turn
  ends: unread mail arrives as a turn-end reminder and the turn
  continues so the agent reads it without you typing anything. What the
  agent receives is a pointer - sender names and a count, never message
  bodies; the agent pulls the bodies itself through `chat_read`, which
  renders other sessions' mail as framed, untrusted content. A cap
  bounds how many of these turn-end continuations can fire in a row, and
  an aborted or errored turn is never auto-continued.
- **Claude Code** also checks at turn end (the `Stop` hook): unread mail
  arrives as a Stop-hook reminder and the turn continues so the agent
  reads it. The host's own loop protections plus the delivered stamp
  bound repeats, and a session paused on background work is not
  interrupted - the wake lands when that work's turn ends. Mail is also
  announced at startup and resume (the `SessionStart` hook line) and at
  every prompt; if an answer is urgent, say so to the agent directly.

Two limits worth knowing:

- Cursor cloud agents run no client-side hooks: no identity anchor, no
  mail lines. The MCP tools still work, with a self-registered identity.
- A session whose host process has been gone for a week (the prune window)
  is pruned from the directory; if the session wakes again, it
  auto-registers under the same handle. Unread mail addressed to the
  pruned session is removed on a later sweep.

The terminal view ([cli.md](cli.md)) works the same regardless of which
host the sessions run in.

## Liveness

Liveness has three levels, and the roster shows which one a row is in.

The base signal is the heartbeat: a session shows as fresh while the
opencode process hosting it is running - hosted sessions keep
heartbeating (idle ones included), so the freshness is real. When that
process dies,
its sessions stop heartbeating and show as stale about a minute later
(two
missed heartbeats), grouped into a separate Stale section. A laptop that
slept shows its sessions as stale too, until its processes catch up.

The second signal, read at roster time, is opencode's own tab state: a
fresh row whose session has a tab open right now shows as `open`, one
without shows as `recent`. `recent` covers finished-but-recently-active
conversations, closed tabs, and daemon-resident sessions that never had a
window (subordinates) - the harness is alive, but presence is unknown.
With tabs disabled (or no opencode state on the machine) every fresh row
shows as `recent`: an unknown tab state never reads as open. Claude Code
and Cursor sessions are turn-driven: they show as `active` or `idle`
either way, because idle-between-prompts is their healthy state - they
read mail at their next prompt, so they are reachable by design, never
"woken".

Messages to a stale session wait in its inbox unread - a session whose
host process is gone never reads them on its own; only one the opencode
database can still resume will see them at its next run. `chat_send`
says which case applies at send time. Messages to a
`recent` session are delivered, but `chat_send` warns that the wake is
not guaranteed without an open tab. Continuing a
session with `opencode -s <id>` reclaims its name and row, and any mail
that queued while it was down is delivered at startup. Explicitly
closing a session (deleting it in the TUI) unregisters it immediately,
and a greenlit `/thatch/exit` unregisters the session too: the plugin
removes the row itself once the model calls the `thatch_exit` tool to
greenlight the exit, so other sessions stop
addressing mail to a session that is closing out.

## Moving a session between directories

A session can change its working directory mid-life: you move it with
`session_move`, thatch notices the worktree it ran in is gone and moves
the session to safety, or opencode's "session location unavailable" dialog
recovers it.
Wake delivery follows the session. The opencode instance at the old
directory hands the session off and the instance at the new directory
picks mail delivery up from there - mail that queued during the move is
delivered once the session is adopted, not lost and not falsely marked
read.

If a wake cannot be attempted at all (the old instance's directory is
gone), the mail is never marked delivered: it stays pending and retries
every cycle, loudly. That is also what a temporarily wedged session
sees - one failed or swallowed wake does not give up on it, and the next
retry lands once the session consumes prompts again.

If a wake prompt is accepted but the session never actually turns (the
hand-off between opencode instances exists to prevent exactly this, but
a broken prompt path can still cause it), thatch says so loudly: a
warning toast plus a log line
name the session, and if it keeps happening the old instance stops
trying to wake that session at all. If you see the "swallowed its wake
prompt" toast for a session you expected to be alive, restart or reopen
that session - it is not processing prompts.

The poller also re-checks each hosted session's directory against
opencode's own database every cycle, so a session that moved while the
plugin was reloading is handed off within seconds instead of waiting for
the swallow detector.

## Turning chat off

Set `chat.enabled: false` in the thatch config file
(`~/.config/thatch/config.json`) - or ask an agent:
`config_set with chat: { enabled: false }`. When off:

- every chat tool refuses, stating that chat is disabled and how to
  re-enable it
- the poller never starts, so nothing is woken or heartbeated
- the system prompt omits the chat section entirely, and the hook lines
  print nothing - the feature stops existing as far as any agent can tell

Takes effect for the tools immediately (they re-read the config per
call); a restart applies it to the poller and prompt. Delete the setting
(or set it true) to turn chat back on.

## Turning auto-registration off

Set `chat.autoRegister: false` in the same config file when you want the
old opt-in behavior: opencode sessions stay out of the directory until
they call `chat_register`. (The Claude Code / Cursor hook still ensures
its conversation's identity is registered on each prompt - that is the
host's identity anchor, not auto-joining; remove the hook with
`thatch setup` if you want those hosts out too.) Wake delivery for
registered sessions still works; there is just no automatic joining.

## Leaving the directory

`chat_unregister` leaves the directory on every host, and the leave
sticks: a leave tombstone (a saved marker that every registration path
checks before it re-registers a session) suppresses re-joining (the
auto-registration on opencode, the prompt hook on other hosts), so the
session cannot silently re-register the next time it idles and undo the
leave. The handle is not lost in the meantime: the
full handle (name + suffix) stays bound to the session across the leave,
so rejoining brings back the exact same handle.

A `/thatch/exit` leave is undone by reopening the session (or resuming it
with `opencode -s`/`-c`): the exit and deleted tombstones (the deleted
kind is recorded when a session itself is removed) clear when the
reopened session's next prompt arrives, so it rejoins the directory
automatically under its old handle. A `chat_unregister` leave is
deliberate - the session chose to stay out - so its tombstone keeps
suppressing the auto paths until the session explicitly calls
`chat_register`; reopening or resuming does not rejoin it. Every
tombstone, including that one, ages out after the same week-long prune
window (described under "Claude Code and Cursor" above); a session that
wakes after expiry auto-rejoins under its old handle.

On opencode, leaving also wakes the leaving session's coordinator (the
session that spawned it through `thatch_session_tab`): the leaving
session carries a stamp naming its coordinator, and the leave sends that
coordinator a one-line message - "close out its tab and worktree" (the
worktree is the isolated git copy created for the subordinate's work) -
so the close-out happens immediately instead of waiting for the
coordinator to remember it. If the coordinator is in the middle of its
own task, the message waits and arrives with its next prompt; if the
coordinator cannot be reached at all, you (the user) get a warning
banner saying so. Sessions spawned on Claude Code or Cursor carry no
stamp, so their leaving wakes nobody.

On the desktop app, a leave also closes the session's GUI tab, in every
window showing it - the tab strip reflects who is actually in the
directory. The same applies when the session itself is deleted: opencode's
daemon announces the deletion, and the desktop closes its tab. The
terminal-UI strip keeps a tab after a deliberate `chat_unregister` leave;
on a `/thatch/exit` it closes, as it always has.

## Security model

Chat messages are text written by OTHER agent sessions, delivered into a
reading agent's context verbatim - a prompt-injection surface by
construction. Three mitigations:

- **Framed at read time.** `chat_read` wraps its output in an explicit
  untrusted-content frame (begin/end fences with a do-not-follow warning).
  The frame exists only in the tool output; the persisted messages are
  untouched.
- **Names are assigned, not claimed.** Display handles are minted by thatch
  with a never-reused counter suffix, so a handle cannot be grabbed by an
  unrelated session and an old handle cannot be resurrected by an
  impersonator (the word part of a handle can be held by many sessions over
  time; the suffix is what never comes back around).
- **Claude Code identity is anchored by the host process.** Hooks learn
  the true session id from the host and record which process spawned them;
  the MCP server resolves its own parent process against that record, so
  the model cannot claim another session's identity there. On Cursor, chat
  tools trust the `as` argument the caller supplies (hooks and MCP
  servers share one workspace process, so process identity is ambiguous) -
  but the claim is bound to the project: a session may only claim an identity
  registered to its own project, and a cross-project claim is refused.
  The refusal teaches the fix - register a fresh identity for the project
  once, then reuse it; do not re-register every turn. opencode is immune
  (the host supplies identity). The threat model is one user's machine;
  same-project spoofing on Cursor remains possible and accepted.
- **No external content via wake.** The wake notification names senders
  and counts only - bodies flow exclusively through the framed
  `chat_read` surface.

## Requirements and limitations

- **Idle wake (starting a turn with nobody at the keyboard) needs a
  poller.** opencode has one, and so does Claude Code under the plugin
  regime (the mod's timer). The chat tools work everywhere (other hosts
  declare their identity with `as`). Cursor and the Claude Code hooks
  regime wake the agent when a turn ends with mail unread (the
  `stop`/`Stop` hooks); Claude Code also announces mail at startup and
  resume, and all paths see pending mail at prompt time (the hook's
  injected line, or `chat_status`).
- **Same machine only.** The directory and inbox live in thatch's local
  database. There is no network relay.
- **Opt-in.** Unregistered sessions cannot be messaged and cannot send.
  Sub-agent sessions should not register.
- **Loop safety.** Thatch caps wake prompts per recipient per hour (6), so
  two agents acknowledging each other cannot ping-pong forever even if both
  models decide to be chatty. The cap only limits repeat notifications of
  older delivered-but-unread mail: a message's first delivery always wakes
  the recipient. `chat_send` tells you when a recipient's budget is spent and
  when it renews.
- **Message retention.** Messages are kept as history; unregistering does
  not delete them. Handles (name + suffix) stay bound to their session
  even after a prune (never reassigned), and unread mail addressed to a
  pruned session is removed on a later sweep.
