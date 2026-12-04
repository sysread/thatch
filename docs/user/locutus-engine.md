# Locutus: your drafting voice

Locutus is a model of how *you* write. When your agent drafts a message
on your behalf - a Slack post, a PR or ticket description, a review
comment, an email - locutus surfaces your style rules for that surface
so the draft sounds like you instead of like a generic assistant.

It also shapes how the agent explains things *to* you: rules minted from
"explaining a concept to the user" surfaces keep explanations in the
register you actually parse best.

The name is a Star Trek reference; it has nothing to do with the
`voice` setting that controls spoken notifications (see
[notifications.md](notifications.md)).

## What it does

- You correct a draft, state a style preference, or the agent notices a
  pattern in your phrasing. It saves that as a **rule** attached to a
  **drafting surface** ("drafting a Slack post", "writing a PR
  description").
- When you next ask for a draft on a matching surface, the rules
  auto-surface to the agent as context. Rules you keep confirming rise
  in confidence; rules you keep rewriting fall.
- A **profile** (one config field) holds the universal facts that apply
  everywhere - sentence length, punctuation habits, formatting
  preferences. It rides along whenever rules fire.

## Turning it off

Some people would rather not have their voice modeled at all. The
feature defaults to on and is inert until a rule exists, but you can
turn it off completely:

```sh
thatch config locutus.enabled false
```

Off means: every locutus tool refuses, the drafting-voice context never
appears on any host, and the prompt section that teaches the agent the
tools disappears at the next startup. Turn it back on with
`thatch config locutus.enabled true` (or unset it with `--unset` to
return to the default).

## Setting your profile

The profile is free text in the config, editable by hand or by command:

```sh
thatch config locutus.profile "plain ASCII, no em dashes; short declarative sentences; lead with the answer"
```

Your agent can also update it through its `config_set` tool when you
state a universal preference. When the agent surfaces the profile in a
nudge it is truncated to 2000 characters; the config file always holds
the full text.

## What the agent does

Four tools, all agent-facing:

- `locutus_update` - mint or reinforce a rule from your corrections and
  preferences.
- `locutus_query` - look up your rules for a surface before drafting
  (the agent is instructed to do this on its own initiative too).
- `locutus_list` - inspect the rule set.
- `locutus_delete` - remove a bad rule.

## Limitations and things to know

- **Rules are global.** A rule minted from a correction in one project
  applies in every project on this machine. That is deliberate - your
  voice is yours, not a repo's - but a rule minted from confidential
  work context will surface in personal projects too.
- **A profile with no rules does nothing.** The profile rides the rule
  nudge; with no rules minted there is nothing to ride. If you set a
  profile and see no effect, that is why.
- **No corpus capture.** Thatch never reads your message history on its
  own. Rules are formed by the agent from your explicit corrections and
  from patterns in your phrasing during sessions. An exemplar corpus is
  a possible future addition.
- **Mixed versions share one config file.** Every thatch process on the
  machine reads the same config. If an older thatch (say, an npm-global
  install behind your opencode plugin) reads a config containing any
  `locutus` key (even just the profile field), it ignores the *whole*
  file - including chat and
  notification settings - until the section is removed. Keep your
  thatch installs at the same version, or remove the locutus section
  before running an old one.
- **The nudge threshold** (how well your current drafting surface must
  match a rule before it surfaces) is `THATCH_LOCUTUS_THRESHOLD`
  (default 0.60).
  It is read by each thatch process from its own environment, so an
  exported value reaches the opencode plugin but may not reach an
  MCP-spawned server.
- **MCP hosts** (Claude Code, Cursor) see the new tools after their
  thatch server process restarts.

## Related

- [Locutus internals](../dev/features/locutus-engine.md) - architecture,
  tables, and the three delivery paths.
- [The config file](setup.md) - where the config lives and what else it
  holds.
- [The prediction engine](prediction-engine.md) - the sibling model of
  your *decisions*; locutus models your *voice*.
