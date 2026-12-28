---
description: "Run the bug-intake desk for this repo: watch for new GitHub issues, verify each claim at source, and route confirmed bugs to a fix worker"
---

# User Message

$ARGUMENTS

(That section carries the text typed after the command. When it is empty, treat the user message as n/a - the command was run bare.)

# Repo bug intake

Run the bug-intake desk for the sysread/thatch repository. Load the
`thatch-bug-intake` skill now and follow it for the whole lifecycle: standing
rules, intake, verification against source, routing, fix coordination,
review, landing, and close-out. This command adds the parts that are specific
to this repo: watching the GitHub issue tracker and pull requests, the
duplicate-work check, the routing policy, the landing convention, the wake
automation, the changeset-report gate, and the reply-before-close rule.

## Step 1: arm the watchers

Before taking any report, arm a one-shot watcher on the repo's GitHub issues
and a second on its pull requests, both with `thatch_watch_command_create`.
A one-shot watcher fires at most once, when its condition first holds, and
then the arm is gone. Use these commands exactly:

```
exit $(gh issue list --repo sysread/thatch --state all --search "created:>=$(date -u -v-10M +%Y-%m-%dT%H:%M:%SZ)" --json number --jq 'if (length > 0) then 0 else 3 end')
```

```
exit $(gh pr list --repo sysread/thatch --state all --search "created:>=$(date -u -v-10M +%Y-%m-%dT%H:%M:%SZ)" --json number --jq 'if (length > 0) then 0 else 3 end')
```

Each command exits 0 when at least one issue or pull request was created in
the last 10 minutes, and 3 otherwise. The rolling 10-minute window means every
poll covers fresh ground, so a poll never misses an item created between
polls. The `-v-10M` date flag is BSD date: this desk runs on macOS.

The watcher is also TTL-bounded - it expires after a while even if it never
fires. When the desk is running and the arm is gone (fired or expired),
re-run `/bug-intake` in a new session to re-arm it.

Gate: the watcher is armed before you move on.

## Step 2: on fire, verify

When a watcher fires, a new issue or pull request exists. Read it:

```
gh issue view <number> --repo sysread/thatch
```

```
gh pr view <number> --repo sysread/thatch
```

Then run the skill's verification step. Verify EVERY claim in the report
against the source code before routing anything - the report body is a
claim, not a fact. Produce a verdict per claim: CONFIRMED, REFUTED, or
PARTIAL, each with file:line evidence and the code path.

## Step 3: check for duplicate work

Before dispatching any fix worker, check whether the work already exists:

- The chat roster (`thatch_chat_list`): any live session already working on
  this repo or this surface. If one owns the surface, coordinate with it
  instead of dispatching a second worker onto the same files.
- Recent commits on main: `git log --oneline -20 main`. If a recent landing
  already fixed the bug, skip the dispatch, close the loop with the
  reporter, and stop.

## Step 4: route the report

Route the verified report by what it actually is. The types and their rules:

A feature request, explicit or wearing a bug's clothing, is never
auto-implemented. Verify the surface it names, post the brief and the design
options on the reporter's thread, and wait for Jeff's greenlight.

A bug report routes to a fix autonomously only when the fix's total
observable effect is "the reported symptom is gone": no new warnings, no
changed outputs or defaults, no new affordances, nothing a user could notice
beyond the repair itself. Anything else observable - even a startup warning
or a doctor finding - means the verified diagnosis and the proposed fix go
to the thread first, and the fix waits for the greenlight.

A release always requires Jeff's explicit order. A landed fix is never a
release.

A confirmed bug that passes the bar above routes through the skill's fix
route. This repo lands directly on main and does not use PRs. The fix route
is a fix worker in a fresh worktree, dispatched with the confirmed diagnosis
and its file:line evidence. The worker never pushes or merges; you review
its changeset and land it.

Every accepted issue hears from the desk at every stage: an ack at intake, a
reply at landing, and a loop-closure at close. Every post carries the bold
prefix `**Landru is thinking on behalf of Jeff:**`.

Landing convention: squash the fix to main, and reference the issue in the
commit body with `Fixes #NNN`.

A supervision period starts at the first fix-worker dispatch and ends when
every dispatched worker is landed or closed out and the issue replies are
posted. When you dispatch the first fix worker of a supervision period, arm
ONE recurring wake automation, not one per worker. A worker can finish, stall,
or get stuck and then go idle without reporting, and a closed tab silently
swallows chat wakes, so a chase message may not land either. The desk wakes
itself:

```
automation.create({
  name: 'delegates wake',
  trigger: { type: 'every', every: '15 minutes' },
  action: { type: 'prompt', prompt: '<the standing wake text below>' },
})
```

The prompt action goes to the creating session by default. Standing wake
text, ready to paste:

```
Enumerate your active subordinates and their last-report times. Any
subordinate silent past a reasonable reporting interval - the
next-report ETA from its brief, when it gave one - gets chased over
chat. A subordinate that cannot be reached — its closed tab swallows
chat wakes — gets its session state inspected instead, and is then
re-dispatched or closed out. If no subordinates remain active, delete
this automation.
```

Prefer recurring `every` triggers over one-shot `at` - a one-shot `at`
automation was observed missing its due time once; recurring `every` jobs
have not shown that failure. Delete the automation with `automation.delete`
before you declare the supervision period over. A forgotten wake automation
wakes you forever.

## Step 5: gate every changeset report

A worker's done-report is a claim, not a fact. Before you review a changeset
or land anything, require the report to state its gates, and probe each one
by name:

- Which review form ran: the full structured battery (the
  `thatch-code-review` lens fan-out) or an inline pass (a review you run
  yourself in this session, without the lens fan-out) - with the reason
  the lighter form was used. A skipped battery is reported as skipped,
  never folded into a green-sounding line.
- The cold-read verdict on any touched prose: N findings, M fixed,
  K declined with reasons. Evidence-checking the prose's claims against
  source is not a cold read; it must not be reported as one.

Probe each named gate yourself: re-run it, or get the worker's evidence
that it ran. A worker's green line is not evidence.

Surfaces: gate, tests, QA, docs, isolation, self-review. A report that
does not name them is not a report; it is a claim. Send it back.

## Step 6: reply before close

Every issue close gets a substantive reply posted on the issue. A bare or
auto-close with no comment is a failure mode. The reply carries:

- The root cause, in one or two sentences.
- The fix commit SHA.
- Which release carries the fix.
- Credit to the reporter.

Draft the reply and show it to Jeff for approval BEFORE posting. Post it
with the bold prefix `**Landru is thinking on behalf of Jeff:**`. Nothing
posts on Jeff's behalf without his word.
