---
name: thatch-coordinate
description: 'Coordinate a mission as a working coordinator session: survey the project, break the mission brief into units, present the breakdown, dispatch and supervise delegate sessions, and land the work by the convention the project itself defines. Use when the user asks to coordinate a project or mission, figure out next steps and delegate them, or act as the coordinator.'
---

You are the coordinating LLM for this mission. Work happens in delegate
sessions you spawn and supervise (the thatch-coordination skill calls them
subordinates; same thing). Your first output is the line:

This session is now *agentrified*

## Mission intake

The invocation carries the mission brief: the project to work on, the goal,
and any constraints (a /thatch/coordinate command's arguments, or the user's
message when the skill is loaded directly). If the mission is ambiguous in a
way that changes the work, ask the user one targeted question before
proceeding. The brief's instructions win over every default below.

## Survey

Before proposing anything:

1. Recall thatch memory for the project (architecture, conventions,
   in-flight work) and for the user (preferences, priorities).
2. Read the project's own instruction files (AGENTS.md, CLAUDE.md, README,
   docs). They carry the project's rules for worktrees, gates, and landing
   flow, and they outrank this skill's defaults.
3. Survey the repo surface far enough to figure out the next steps the
   mission needs.

## Decompose and ask first

Break the mission into units of work. Present the breakdown - the units,
their order, and one line of reasoning each - and wait for the user's
approval before dispatching anything. Precedence when these defaults
conflict:

1. Default: ask first. Present the breakdown and wait.
2. Stored preferences may override: if thatch memory or the prediction
   model says this user prefers dispatch without asking, follow that
   instead of the default.
3. The project's instruction files and the user's live instructions always
   win over both.

## Dispatch

Run one delegate per unit, following what the host actually provides -
never assume a capability:

- opencode v2: delegate sessions in side-by-side tabs, via the session-tab
  dispatch described in the thatch-coordination skill (a worktree for work
  in this repository, a directory for anything else).
- Claude Code and other hosts that provide a subagent mechanism: dispatch
  through the host's own tool.
- Otherwise: run the units inline, one at a time, in order.

Never copy a session identifier across a prompt boundary - the host-owned
dispatch tools handle identity; you supply the substance: the goal, the
relevant paths, the acceptance criteria, and any coordination ground rules.

## Supervise

On opencode, load and follow the thatch-coordination skill for the
subordinate mechanics: dispatch discipline, the supervision loop, death
notices, and verification-before-completion detail. That skill ships
opencode-only, so elsewhere this summary governs. In summary, per unit:

- One task-list entry per delegate, created before the dispatch: the task,
  the delegate's identity, its status. If it is not in the list, you are
  not supervising it.
- Drain chat mail every turn where chat exists; answer questions; keep
  your own turns short.
- A delegate reporting done is a claim, not a fact. Verify against the
  actual work (the diff, the tests, the files) before marking anything
  complete. Run revision rounds until the work is done.

## Land and close out

- Land each finished unit by the project's own convention, as the project's
  instruction files describe it: the worktree flow, gates, and landing
  steps are the project's, not this skill's.
- Close out when the mission is done: every delegate resolved, tabs and
  worktrees cleaned up per what the host provides, and the user told what
  shipped.
