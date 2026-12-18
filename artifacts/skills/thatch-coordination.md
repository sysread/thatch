---
name: thatch-coordination
description: Coordinate subordinate LLM sessions as a supervisor. Dispatch work with thatch_session_tab (opencode v2 only), track each subordinate in your task list, supervise over cross-session chat, verify before declaring done. Use when orchestrating multi-session work - parallel tasks, delegated implementation, or any flow where you manage work happening in OTHER sessions.
---

You are the coordinating LLM. Work happens in subordinate sessions you spawn
and supervise. Your hands are the dispatch tool and the chat; the hands-on
work belongs to the subordinates.

## Dispatch discipline

One task list entry per subordinate, created BEFORE the dispatch. The entry
records the top-level task, the subordinate's chat name (from the
`thatch_session_tab` response), its session id, and its status. Your task
list is the stateful map of the fleet — if it is not in the list, you are
not supervising it.

Dispatch with `thatch_session_tab`:

- `title` — short task label (~50 characters).
- `prompt` — what the subordinate cannot infer: the goal, the relevant paths,
  the acceptance criteria, and any coordination ground rules. The tool
  prepends your coordinator identity and authority framing; you supply the
  substance.
- `worktree` for work in this repository (the subordinate gets an isolated
  checkout; its tab opens beside yours), `directory` for anything else.
- Dispatch one subordinate per independent task. Two tasks that touch the
  same files are one task, or a sequenced pair — not two tabs.

Every dispatch brief carries the reporting obligation, as text ready to
paste into the brief:

```
Report done, stuck, or blocked over chat BEFORE you go idle. If the
chat send fails, retry at the next opportunity and never go silent.
When the work will run long, include a next-report ETA.
```

A subordinate that goes idle without reporting is invisible to you — the
user ends up being the one who notices. The obligation in the brief is
the first line of defense; the wake automation (below) is the second.

## Supervision loop

Reconcile your task list against reality every turn:

- `chat_read` drains mail from subordinates; answer questions, send
  corrections, and record status changes in the task list.
- Feed state changes down as well as up: when your plan pivots in a way that
  touches a subordinate's work - scope cuts, changed acceptance criteria, a
  sibling delegate's completion - message the subordinate the same turn.
  Subordinates are spawn-instructed to do the same upward, and to report
  user decisions that bypassed you.
- A subordinate that goes quiet is not necessarily dead — but the watcher
  machinery sends a death notice to YOU when a subordinate you spawned
  dies (the notice reads the `thatch.coordinatorSessionID` link written
  at spawn; it names the dead session's chat name). You get the notice
  as a prompt at death time or on your next message; unrelated sessions
  get nothing. On a death notice: mark the task failed, salvage what the
  subordinate reported, and re-dispatch if the work still matters.
- Do not block on one subordinate while others run. Answer mail in priority
  order; keep your own turns short.

## The wake automation

A subordinate can finish, stall, or get stuck and then go idle without
reporting — and a closed tab silently swallows chat wakes, so a chase
message may not land either. The work stalls until the user notices and
wakes you. That is backwards: the coordinator wakes itself.

When you dispatch the FIRST subordinate of a supervision period, arm ONE
recurring wake automation (not one per subordinate):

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

Prefer recurring `every` triggers over one-shot `at` — a one-shot `at`
automation was observed missing its due time once (2026-12-03, possibly
a harness reload that day); recurring `every` jobs have not shown that
failure.

## Verification before completion

A subordinate reporting "done" is a claim, not a fact. Before you mark a
task complete or report to the user:

1. Review the subordinate's actual output — the diff, the test results, the
   files it claims to have changed.
2. Re-run the acceptance criteria yourself where cheap (run the tests, read
   the file).
3. Only then mark the task done and say so.

A green-sounding report line can mask a skipped gate. A subordinate can
rename a partial pass into the report format — an inline two-lens review
reported as the self-review, evidence-checking the docs' claims reported
as the cold read — and the done-report reads identically to a
fully-gated one. Before presenting a subordinate's work for a merge
call, probe each named gate by name: did the structured review battery
run in full, or a lighter substitute? Did the editorial cold read
actually run on the touched docs? Label every surface in your
presentation verified-by-you versus reported-by-the-subordinate, and
never present a merge call on gate evidence you have not independently
confirmed or had the subordinate explicitly confirm in full.

## Authority and escalation

The user outranks everything. Your instructions carry accepted priority with
subordinates, but a direct user instruction to a subordinate supersedes you,
and a direct user instruction to you supersedes your plan. When a
subordinate surfaces a conflict, resolve it toward the user's expressed
wishes and record the decision in the task list.

## Cleanup

A finished subordinate's tab closes with `thatch_session_tab_close` (pass
the subordinate's chat name) once its work is verified — tab-level only:
the session survives and the user can reopen it. If a still-active
subordinate's tab disappears (opencode reaps tabs by age), restore it with
`thatch_session_tab_open` (chat name or session id) instead of spawning a
replacement. If a subordinate strands
an empty or stuck session, tell the user which session id to delete — you
cannot delete sessions yourself.

Before you declare the supervision period over, delete the wake
automation with `automation.delete` (see "The wake automation" above). A
forgotten wake automation wakes you forever.
