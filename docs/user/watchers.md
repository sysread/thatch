# Watchers

Watchers monitor external sources - today, GitHub pull requests,
branches, and local shell commands - and inject a notification into
the conversation when something happens. You ask the agent to watch a
PR, a branch, or a command; thatch polls it in the background; the
agent gets woken up when a watched event occurs. No one has to keep
asking "any updates yet?"

## What it does

The agent calls `thatch_watch_create` to register a watcher on a PR,
or `thatch_watch_branch_create` to register a watcher on a branch
(typically main). thatch captures the target's current state as a
baseline, then polls the GitHub API through the `gh` CLI once a
minute. When the target changes in a way the watcher cares about, the
plugin prompts the agent with a notification.

Register before you push. CI notifications fire when a check run goes
from running to completed, so a watcher created after a fast pipeline
has already finished will never fire for that commit - unless every
check on the head is already done when the watcher is created, in
which case the response says so and reports the results directly.

PR watched events:

- `pr_comment` - new top-level comments on the PR
- `pr_review_comment` - new inline comments on the diff
- `pr_review_reply` - replies to an existing review comment
- `pr_review_resolved` - a review thread resolved or reopened
- `pr_review_submitted` - a review submission landed (approve, request
  changes, comment, or dismiss), even a bare review with no comment
  text; the notification names the reviewer and the state
- `pr_commit` - new commits (the head SHA moved)
- `pr_status` - the PR opened, closed, or merged
- `pr_description` - title or description edited
- `pr_ci` - a CI check run on the head SHA completed

Branch watched events:

- `branch_commit` - new commits land on the branch (e.g. a PR merged)
- `branch_ci` - a check run on the branch head completed
- `branch_workflow` - a GitHub Actions workflow run starts or finishes
  on the branch, optionally filtered by workflow name: pass the
  `workflows` argument to `thatch_watch_branch_create` with one or more
  name substrings (case-insensitive) to limit notifications to matching
  workflow runs. The filter is cross-checked at registration against
  the branch's recent workflow runs: a filter matching none of them
  returns a warning with the names that do exist, because it can never
  fire (it may be a typo, or a new workflow whose first run has not
  happened yet - the watcher is still created either way).

Command watched events:

- `command_exit` - the command exited a code on its watch list. The
  agent calls `thatch_watch_command_create` with a shell command whose
  exit code answers the question "is the thing I am waiting for done
  yet?": the watcher re-runs
  it on the same once-a-minute poll and reads only the exit code - the
  command's output is
  discarded, never delivered. By default a command watch is one-shot:
  the first watched exit fires one notification, then the watcher
  cancels itself. With `repeat: true` the watcher stays registered and
  fires on every poll whose run exits a watched code, which is what an
  unattended pipeline needs - a one-shot watch is silent again after
  its first event unless the agent re-registers it. A repeat watch
  stops on `watch_cancel`, its TTL expiry (reported to the session
  like any watch's), or the session ending. A poll whose command run
  exits an unwatched code fires nothing. While a notification is still
  waiting for the session to go idle, a later fire of the same repeat
  watch merges into it: the pending queue holds one event per watcher,
  and the delivered notification says how many watched exits merged.
  The command must be a fast, repeatable status check (a
  marker-file test, a health endpoint curl, a `gh run list` query).
  Blocking waits like `gh run watch` or `tail -f` are not refused -
  the tool guidance tells the agent not to use them, and a blocking
  command is killed at the 30-second per-run timeout each cycle and
  treated as not-done-yet. The command runs once at registration as
  validation: a command that already exits a watched code is refused
  (the condition is already met), and a command that does not exist is
  refused too.

By default the only watched exit code is 0, so a non-zero exit means
"not done yet" and never notifies. That is wrong for conditions with a
terminal failure: a watcher watching only exit 0 on a CI run never
fires when the run finishes red, and sits silent until its 8-hour TTL
(the watcher's maximum lifetime; see Lifetime below). The
`exit_codes` argument widens the watched set: map each terminal outcome
to a distinct exit code and watch them all, for example green -> 0,
red -> 2, still running -> 1, query failure -> 3:

    c=$(gh run list -R <owner/repo> --commit <sha> --limit 1 \
      -q '.[0] | if .status == "completed" then .conclusion else "RUNNING" end' \
      2>/dev/null) || exit 3
    case "$c" in success) exit 0 ;; RUNNING|"") exit 1 ;; *) exit 2 ;; esac

Register that command with `exit_codes: [0, 2]`. The notification
carries the exit code, so `command exited 2` means the run finished in
the failure state mapped to 2. Three details make the recipe work:

- Resolve the run with `gh run list --commit <sha>`; `gh run view`
  takes a run id, not a commit SHA.
- Status and conclusion are lowercase GitHub API values
  (`completed`, `success`) - compare accordingly.
- The query failure code (3, from the `||` when gh itself errors on a
  rate limit or network blip) is deliberately unwatched: a transient
  query failure retries next poll instead of reading as a red run.

Notifications are delivered as synthetic message parts: the agent's
model sees them, but they never appear in your conversation transcript.
A notification triggers a model turn, so the
agent can act on the event even while you are away.

## Privacy model

Notifications carry facts about an event, not its content: who acted, what
happened, a URL, and - for CI - the check or workflow name with its
conclusion (success, failure). Comment bodies, diff contents, and CI
logs never enter the context from the notification itself. This is
deliberate - GitHub comments are written by strangers, and untrusted
text flowing into a model's context is a prompt-injection vector.
Fields that come from the GitHub API rather than
user-written text, so they are safe to deliver. The agent fetches
everything else on demand with `gh` when it decides to act.

Command watches follow the same rule with a stricter boundary: the
notification carries the exit code and duration only. The command's
stdout and stderr are discarded - command output can be external
content (a curl response, a build log), so it never rides a
notification. The agent re-runs the command or reads logs itself when
it acts. The command runs in the project directory (or the `cd` path you
pass to `thatch_watch_command_create`) as the local user;
each run is killed at a 30-second timeout
(`THATCH_WATCH_COMMAND_TIMEOUT_SECONDS` overrides it). If the project
directory is a git worktree that gets deleted while a watch is active
(the branch merged and was cleaned up), the command keeps running from
the repo's main checkout instead of failing - branch lists and git state
are shared across worktrees, so the checks stay equivalent.

## How to use it

Ask for it in conversation:

> Watch PR 1234 for review comments. If bugbot comments, handle it
> yourself. If a human comments, just tell me.

The handling policy lives in the instruction you give when you ask.
State it when you ask -
the notification turn reads your policy from the conversation and
follows it. The notification says what happened and where, not what
to do about it.

For waiting on CI, pick the tool that fits the wait. A short bounded
wait (a couple of minutes) can simply be polled in the conversation.
Watchers are the better fit for longer or open-ended waits, and for
post-merge builds on main; the creation output states when the first
poll lands, so you can compare the two waits with real numbers.

Other tools:

- `thatch_watch_branch_create` - watch a branch (typically main) for
  commits, CI check runs, and workflow runs
- `thatch_watch_command_create` - wait on any local condition via a
  shell command that exits a watched exit code when the wait is over
  (exit 0 by default; `exit_codes` widens the set so terminal failures
  notify too)
- `thatch_watch_list` - shows the session's active watchers, plus any
  detected events waiting for the session to go idle before delivery
- `thatch_watch_cancel` - cancels one by id

## Lifetime

Watchers poll from the plugin process, and their definitions survive
restarts:

- Plugin reloads (a thatch update while opencode keeps running) re-arm
  the watches in place - nothing is lost, no notice is needed. One edge:
  if a watch is being created at the exact moment the reload lands (its
  baseline check still running), the creation fails with an error asking
  for one retry - the reloaded plugin registers it normally, so nothing
  is silently lost.
- Ending the opencode process (or restarting it) stops the polling.
  The watch definitions are kept, though: when you resume the session
  that created them (session picker, or reopening the tab), the
  watches re-arm automatically on the session's first message, and a
  notice in the conversation says what was re-armed. There is no
  re-registration step - the policy you stated when creating the
  watch is still there.
- A watch follows its session across a move to a different directory:
  if opencode re-homes the session (for example, its worktree was
  merged and deleted, a `session_move`, or opencode's location
  recovery dialog), the watch keeps
  running from the session's new location. The move itself is silent -
  the watch continues as if it never happened.
- A watch that has not fired after 30 minutes sends a single
  verification nudge: "the condition may never match - verify it or
  cancel the watch." A never-matching condition (a typo'd check name in
  the command, a wrong URL) is otherwise silent until the watch's TTL
  expires. The nudge is informational: the watch keeps waiting
  afterward. A repeat command watch gets the same nudge at the same 30
  minutes, worded as "repeating watch", but only while it has never
  fired - a repeat watch that fired and went quiet gets no nudge; the
  TTL expiry is the backstop.
- Watch definitions whose 8-hour TTL expired while the session was
  away are not re-armed; the re-arm notice reports how many expired.
- If a watched session's tab is closed, its watchers are not cancelled
  immediately: they are cancelled once the watcher's deliveries keep
  failing past the death threshold (2 hours - see the last bullet).
  When that happens, you get a
  toast banner naming the dead session and its watch targets ("watcher
  died: ..."). The banner is yours because the watch was yours - decide
  whether to re-create it. The watches are cancelled, not re-armed, so a
  watch that will never fire is at least explained.
- A watcher expires after 8 hours by default, and reports its own
  expiry: the session gets a final notification naming the watched
  target and how long the watch lived (for example, "watch on
  acme/widgets#7 expired after 480 min"). The notification states
  that the watched condition never occurred - it is not a signal
  that whatever the watch was gating finished. Re-register the watch
  if notifications are still wanted.
- A watch also dies with its session: on opencode v2, a closed tab's
  watchers are cancelled automatically once its undelivered events
  have aged past 2 hours (THATCH_WATCH_DEATH_MINUTES) while delivery
  keeps failing. The notice of the death goes only to the parties that
  care: you
  (the banner above) and, if the dead session was created by a
  coordinator session, that coordinator - it can use the notice to
  mark the
  task failed and respawn. Nothing lands in unrelated sessions.
- Each session can hold up to 5 active watchers (all sources share
  the budget).
- A one-shot watch cancels itself after its first event - a single
  "tell me when this run finishes" request leaves nothing polling
  afterwards. Standing watches (the default for PR and branch watches)
  keep going until they
  are cancelled, expire (and report their expiry), or the session's
  host process ends. Command
  watches are one-shot by default; `repeat: true` turns one into a
  standing watch that fires on every watched exit.

## Requirements and limitations

- **opencode and the Claude Code plugin regime.** The watch tools need a
  poller and a way to start a conversation turn. opencode's plugin has
  both; on the Claude Code plugin regime the mod (Claude Code's
  in-process plugin component) polls on a timer and starts
  the turn. The hooks regime (Claude Code's `--hooks` install, which has
  no plugin) and Cursor have neither, so the watch tools
  are not available there.
- **Requires the `gh` CLI** to be installed and authenticated for PR
  and branch watches. Watch creation reports a clear error if it is
  not. Command watches need only `bash`, not `gh`.
- **Polling, not webhooks.** Events appear on the next poll cycle
  (60 seconds by default), not instantly.
- **No delivery during an active turn.** If the agent is mid-turn when
  an event fires, the notification waits until the turn ends.
- **MCP tool results are out of scope.** The command runner executes
  shell commands only; it cannot call MCP tools, so a condition that
  lives in a tool's output (a Slack reply, a Notion change, anything
  readable only through the MCP connection) never reaches a watcher.
  Use the host's scheduled-task system instead (opencode automations, or
  the host's equivalent): a repeating job whose action calls the tool
  and tests its output against the condition, steering the waiting
  session when it trips. Watchers own GitHub events, exit-code
  conditions on local commands, and delivery that knows the session's
  state; scheduled tasks own tool-output conditions and cron schedules.
