# Prediction Engine

Thatch learns your decision-making preferences over time. When you correct
the agent, answer its questions, or express a preference, thatch
records it as a prediction. On future sessions, if your prompt
semantically matches a learned context, thatch surfaces the prediction
as a nudge the agent can follow.

## How it works

Predictions are context-dependent. Each prediction has two parts:

- **Matcher**: a description of the situation ("when reviewing a PR
  with tech debt"). This is what gets embedded and matched against
  your prompt.
- **Prediction**: the preference statement ("flag tech debt before
  reviewing the diff"). This is what the agent reads and follows.

A matcher can link to multiple predictions (different preferences for the
same situation). A prediction can be linked from multiple matchers (the
same preference applies in different situations).

## Confidence

Each prediction has a confidence score from 0 to 1, based on a Bayesian
posterior:

- Starts at 0.5 (no evidence either way).
- Each confirm moves it up. Each disconfirm moves it down.
- A soft signal - the user partially disagreed - counts as 0.25 of a
  full disconfirm.
- No wall-clock decay. Confidence only moves when you provide feedback.

The agent follows strong predictions silently, surfaces ambiguous or
competing predictions to you, and updates the model when you respond.

## Auto-fire

When you send a prompt, thatch embeds it and searches for matching
matchers. If any match above the threshold (default 0.60), thatch injects
a `User decision model` block into the agent's context. The block looks
like:

```text
[thatch] User decision model
- [0.72 conf, 4 tests] When reviewing a PR with tech debt: you tend to
  flag tech debt before reviewing the diff
- [0.61 conf, 2 tests] When choosing test scope: you may prefer
  integration tests over unit tests
Top 5 of 31 matching predictions shown (12 matchers fired); use
thatch_prediction_query to see more.
Weigh these on this turn. Do not add them to your task list or report them
as remaining work.
Snapshot: these labels reflect the prediction store as of this message's
submission. Predictions updated after submission (including during this
turn) do not refresh it; re-check with thatch_prediction_query before
relying on them.
```

The "Top 5 of 31" line only appears when more predictions matched than the
block shows; with a small store you get just the prediction lines, the
handle-now line, and the snapshot footer. The handle-now line tells the
agent to weigh the predictions right away instead of saving them for later.

The agent reads this and decides whether to follow the prediction,
surface it to you, or ignore it. You never see the nudge directly. The
snapshot line matters when the agent corrects the model mid-conversation
(you say "no, that's wrong" and it disconfirms the prediction, or
deletes one that is wrong):
the block it saw at the start of the turn is a submission-time snapshot
and does not update. The agent should re-query with
`thatch_prediction_query` instead of trusting the block's labels. On
Claude Code and Cursor the tool name appears with its MCP spelling
(`mcp__thatch__prediction_query`).

## When your choice goes against a prediction

A choice that contradicts a well-evidenced prediction is the most useful
feedback the model gets. In that case the agent may ask you why, in a
single line folded into its response: "You usually prefer X; Y this
time - contextual, or should I update?" Your answer routes the update:

- "It depends on the context" means the situation description was too
  broad. The agent disconfirms the prediction here and can record a
  tighter situation for next time.
- "I changed my mind" means the prediction is outdated. The agent
  disconfirms it.
- "No, X was right" means the violation was a one-off. The agent
  confirms the prediction.

If your answer does not say why you chose as you did, the agent may ask
a follow-up before updating. It stays quiet when the reason is obvious
or the prediction has no evidence yet; asking is reserved for choices
where your rationale would change the model.

## Tools

| Tool | What it does |
|------|-------------|
| `thatch_prediction_query` | Query the model for predictions matching a context. Returns scored predictions with confidence and evidence count. |
| `thatch_prediction_update` | Create, reinforce, or weaken a prediction. Takes a matcher (situation), prediction (preference), signal (confirm/disconfirm/soft/create), and rationale. Refuses a call that puts a signal value where the situation or preference text belongs. |
| `thatch_prediction_list` | List all predictions with their ids, matchers, confidence, evidence count, and provenance history. |
| `thatch_prediction_delete` | Delete a prediction by exact id (preferred; the list shows ids) or by semantic match on the statement. Statements under three words are refused as too short to match safely; pass the id instead. |
| `thatch_prediction_find_duplicates` | List the pending prediction dedup pairs with both ids, statements, and similarity scores - the same pairs the session-start hygiene report counts; pairs already verdicted are skipped. |
| `thatch_prediction_mark_checked` | Record a verdict (duplicate/distinct) on a pair the hygiene nudge flagged, so it stops resurfacing. Both ids must be live predictions in the pair's store. |

## Configuration

- `THATCH_PREDICTION_THRESHOLD`: similarity score threshold for
  prediction auto-fire; also the minimum match score the
  `prediction_query` tool reports.
  Defaults to 0.60. Lower surfaces more predictions
  (noisier); higher surfaces fewer (stricter).

## Limitations

- The agent creates predictions based on your feedback. Thatch never
  creates predictions on its own. Nothing reminds the agent to record
  predictions as you talk: the system prompt instructs the agent
  to watch for preference signals, but the agent must decide to act on
  those instructions.
- 0-evidence predictions (confidence 0.5) still surface. The nudge
  uses "you may prefer" language for these, which hedges appropriately.
- Confidence never reaches 0 or 1. A disconfirmed prediction can still
  fire if its matcher matches strongly. Delete it with
  `thatch_prediction_delete` if it is wrong.
- Predictions are per-store. A preference learned in one project's
  store does not automatically apply to other projects. The global
  store is shared across projects.

## Keeping the model tidy

If the same preference gets recorded twice in different words, the hygiene
nudge reports `prediction duplicate pairs pending review` - naming the pair
ids inline when the count is small. `thatch_prediction_find_duplicates`
lists the pending pairs with both ids, statements, and similarity scores
either way. The agent then either merges them (moves the loser's matchers
onto the winner with `thatch_prediction_update`, records the verdict with
`thatch_prediction_mark_checked`, and only then deletes the loser with
`thatch_prediction_delete`; the verdict must be recorded while both
predictions still exist) or judges them distinct and records that. Either
way an adjudicated pair never nags again.

`thatch_prediction_mark_checked` refuses ids that are not live predictions
in the pair's store, so a mistyped or made-up id cannot leave junk behind.
Pair verdicts whose predictions were later deleted (the removed loser of
a merge) are cleaned up automatically on the next session start.

See [memory.md](memory.md) for the base memory system and
[behavior-engine.md](behavior-engine.md) for the self-discipline rules.
