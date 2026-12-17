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
to this repo: watching the GitHub issue tracker, the duplicate-work check,
the landing convention, and the reply-before-close rule.

## Step 1: arm the issue watcher

Before taking any report, arm a one-shot watcher on the repo's GitHub issues
with `thatch_watch_command_create`. A one-shot watcher fires at most once,
when its condition first holds, and then the arm is gone. Use this command
exactly:

```
exit $(gh issue list --repo sysread/thatch --state all --search "created:>=$(date -u -v-10M +%Y-%m-%dT%H:%M:%SZ)" --json number --jq 'if (length > 0) then 0 else 3 end')
```

The command exits 0 when at least one issue was created in the last 10
minutes, and 3 otherwise. The rolling 10-minute window means every poll
covers fresh ground, so a poll never misses an issue created between polls.
The `-v-10M` date flag is BSD date: this desk runs on macOS.

The watcher is also TTL-bounded - it expires after a while even if it never
fires. When the desk is running and the arm is gone (fired or expired),
re-run `/bug-intake` in a new session to re-arm it.

Gate: the watcher is armed before you move on.

## Step 2: on fire, verify

When the watcher fires, a new issue exists. Read it:

```
gh issue view <number> --repo sysread/thatch
```

Then run the skill's verification step. Verify EVERY claim in the issue
against the source code before routing anything - the issue body is a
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

## Step 4: route to a fix

This repo lands directly on main and does not use PRs. Route a confirmed bug
through the skill's fix route: a fix worker in a fresh worktree, dispatched
with the confirmed diagnosis and its file:line evidence. The worker never
pushes or merges; you review its changeset and land it.

Landing convention: squash the fix to main, and reference the issue in the
commit body with `Fixes #NNN`.

## Step 5: reply before close

Every issue close gets a substantive reply posted on the issue. A bare or
auto-close with no comment is a failure mode. The reply carries:

- The root cause, in one or two sentences.
- The fix commit SHA.
- Which release carries the fix.
- Credit to the reporter.

Draft the reply and show it to Jeff for approval BEFORE posting. Post it
with the bold prefix `**Landru is thinking on behalf of Jeff:**`. Nothing
posts on Jeff's behalf without his word.
