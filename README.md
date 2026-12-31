# Thatch

[![CI](https://github.com/sysread/thatch/actions/workflows/ci.yml/badge.svg)](https://github.com/sysread/thatch/actions/workflows/ci.yml) [![Ask DeepWiki](https://raw.githubusercontent.com/sysread/thatch/main/docs/assets/deepwiki-badge.svg)](https://deepwiki.com/sysread/thatch)

<!-- DeepWiki badge is vendored (see git history for the experiment note). -->

Persistent memory and working methods for AI coding agents, built for the
experienced engineer. Thatch tunes itself to how you work: your architecture,
your standards, your writing style, the things you keep correcting. Each
session inherits what every session before it learned, so your agent starts
with context instead of a blank slate. [Local by default](#privacy): no API
keys, no accounts, and your data stays on your machine. Thatch is an opencode
v2 plugin (opencode is an open-source AI coding agent), and also runs on Claude
Code, Cursor, and any other MCP harness (any agent host that supports the Model
Context Protocol).

> Most AI coding tools are built to keep you out of the loop.

_Thatch assumes you never leave the loop - and is built on that
assumption: your corrections stick, your preferences carry over, and
every session starts further along than the last._

> Most AI coding tools optimize for people who don't read the code.

_Thatch is for people who do - it learns your architecture and your
conventions, then applies them without being asked twice._

> Most AI coding tools repeat the same junior level mistakes over and over
> again.

_Thatch ensures your architecture, your standards, even your writing
preferences, are constantly modeled and tuned to reduce the overhead of
cussing at a glorified autocomplete._

## Positive Acclaim for Thatch

| ![Choosing thatch over the alternatives: 'everything it offered me sounded shittier than thatch, so I just said do that'](docs/assets/comms.png) | !['i'm finally trying out cross-session coordination in thatch, and...dude. it just works.'](docs/assets/coordination.png) | !['Get in the car, loser. We're doing an agentic!'](docs/assets/get-in-the-car.png) |
|---|---|---|
| !['Oh, I steal shit from thatch periodically'](docs/assets/stealing.png) | ![The MIT license in action: lifting thatch's inter-session code](docs/assets/stealing-mit.png) | !['Sir, my workspace was a respectable neighborhood before thatch moved in'](docs/assets/there-goes-the-neighborhood.png) |
| !['i hope this never gets old'](docs/assets/never-gets-old.png) | !['I don't get the joke, unfortunately'](docs/assets/puns.png) | ![A Slack thread: 'Thatch is diabolical', 'Thatch agrees', 'I regret taking so long to mess with thatch', 'I am watching thatch code review and I am scared for my life', 'If I had thatch at my previous org I would have probably been cto' - names blacked out](docs/assets/diabolical.webp) |

## Install

### OpenCode

Add the plugin to `opencode.jsonc`; it installs on next start. Requires
opencode 2.1 or newer; opencode v1 is not supported:

```jsonc
{ "plugin": ["@jeffober/thatch"] }
```

- The plugin does not put the `thatch` CLI on your PATH: opencode loads
  the package from its own cache and never links the binary.
- A plugin-only install is complete for day-to-day use: the bundled
  skills (agent workflows) and slash commands update on every load, and
  `opencode plugin update` (then a restart) upgrades the plugin.
- The plugin keeps a symlink at a fixed path that always points to the
  newest installed copy of the CLI, and re-points it on every load:
  `$XDG_CONFIG_HOME/thatch/bin/thatch`, or `~/.config/thatch/bin/thatch`
  when `XDG_CONFIG_HOME` is unset. That path gives other tools a stable
  way to reach the CLI; the directory it lives in is still not on your
  PATH.
- To put the CLI on your PATH (`thatch doctor`, `thatch chat`, `thatch
  notifications`, the `thatch session` search commands, and `thatch
  prime`), run this in a chat session with your agent:

  ```text
  /thatch/install-cli
  ```

  The agent checks for an existing install first, asks you where to put
  the link, and verifies the result. Or install the package globally - a
  second copy alongside opencode's cache - or run it without installing:

  ```bash
  npm install -g @jeffober/thatch   # or: npx @jeffober/thatch
  ```

- Upgrading from an older release that only supported opencode v1? If you
  wrote a plugin shim by hand (a small file that re-exports the plugin),
  note that a shim re-exporting the old named `server` export fails to
  load once you upgrade. Replace it with a plain re-export of the default
  export (see the
  [setup guide](https://github.com/sysread/thatch/wiki/Guide%3A-Setup))
  or delete the shim and let the package install above do the work.
- If a session's tab stays open but unviewed for about 60 minutes with no
  activity in its project directory, opencode unloads that idle project
  directory's services, including this plugin. Until the project is used
  again, messages from your other sessions are not delivered and those
  sessions cannot be woken. If
  you keep tabs open across long idle periods, set
  `experimental.location_idle_timeout` to a longer duration or `false`.

### Claude Code

Paste the two commands below into a Claude Code session:

```text
/plugin marketplace add sysread/thatch
/plugin install thatch
```

- Requires Node.js >= 22.13 or [Bun](https://bun.sh) >= 1.4.2 on PATH -
  the plugin ships no runtime.
- The `thatch` launcher picks a runtime at startup: it tries the `node`
  on your PATH first (it must have `node:sqlite`, Node's built-in SQLite
  module), falls back to bun, and when neither is present the error
  message lists both prerequisites.
- On older Claude Code versions, or when enterprise policies disable mods
  (Claude Code's name for plugins), install through npm instead:

  ```bash
  npm install -g @jeffober/thatch && thatch setup --claude --hooks
  ```

### Cursor

```bash
npm install -g @jeffober/thatch
thatch setup --cursor            # or --global
```

- Requires Node.js >= 22.13 or Bun >= 1.4.2 on PATH (the same runtime
  pick as Claude Code: the `thatch` launcher prefers the harness's native
  runtime - node for Claude Code and Cursor, bun for opencode - and
  requires the `node:sqlite` module when it picks node).
- A `thatch setup` run for Claude Code or Cursor also readies the CLI for
  terminal use. Setup creates the same stable CLI copy the opencode
  plugin maintains (`$XDG_CONFIG_HOME/thatch/bin/thatch`, or
  `~/.config/thatch/bin/thatch` when `XDG_CONFIG_HOME` is unset), so you
  do not need to start a session first.
- In an interactive terminal, setup then offers to link that copy onto
  your PATH - press Enter for `$HOME/bin`, or name any directory
  (`$HOME/.local/bin` is the other suggestion). Without a terminal it
  prints a hint instead: run `/thatch/install-cli` in a session, or link
  the stable path manually.

### NixOS / Nix

The flake bundles Bun, so there is no global install and no node or bun
on PATH:

```bash
nix run github:sysread/thatch -- --version   # try it
```

Then one of the following:

- Import `inputs.thatch.nixosModules.default` and set
  `programs.thatch.enable = true`.
- Add the overlay and `pkgs.thatch`.
- Add `inputs.thatch.packages.${system}.default` to your packages.

Point your editor or agent harness at that install with the setup
commands in the host sections above.

### Any other MCP harness

Install the CLI first, then point your harness at the server:

```bash
npm install -g @jeffober/thatch
thatch setup --mcp-json               # print the server config as JSON
thatch setup --skills-only <dir>      # install skills into any directory
```

### After install

- If you installed the CLI, you can optionally **prime your project
  memory**: run `thatch prime` in your project directory and it starts an
  agent that builds an initial map of the code base and seeds the memory
  store. Memory also builds on its own as your sessions work, so skipping
  this only costs the head start.
- The embedding model downloads once at first use and is cached per user
  (see the
  [user guide](https://github.com/sysread/thatch/wiki/Guide%3A-Overview)).

## What you get

**Memory that persists.** Every session recalls the accumulated knowledge
of the ones before it: project architecture, conventions, gotchas, your
preferences. A background extraction process reads each session's recent
tool activity and saves the durable facts - knowledge meant to outlive
the session - automatically; nobody has to
remember to save. Memories live in one store per project plus a shared
global store - and when a repo is renamed or moved, one command
(`thatch stores rename`) migrates the store's contents to the new
identity. Embeddings are computed locally and stored in SQLite.
Deleting is guarded on purpose: after you delete a memory, a tombstone
stops anything - including the automatic extractor - from saving that
identical content again until you clear it (`thatch tombstones`);
updating a memory that still exists is never
affected. You or your agent can search past conversations by
substring or regex, including full tool inputs and outputs - from a
session on opencode, or from the terminal (`thatch session
list/get/transcript/search`, JSONL output built for `jq`).

**Models of how you work.** Three models tune the agent to you:

- **Decisions** - a statistical model of your decision-making
  preferences. The agent follows strong predictions silently and asks you
  about ambiguous ones.
- **Discipline** - the agent codifies its own operating rules ("when X, I
  do Y") that auto-fire in similar situations.
- **Prose** - a model of your drafting voice, learned from your
  corrections, that surfaces when the agent drafts on your behalf, so
  drafts match how you write.

**Coordination between sessions.** Your agent sessions message each other
under assigned, never-reused names. An idle session wakes when a message
arrives. If you close a session's tab, messages sent to it wait until
that session runs again. Incoming messages are marked as untrusted
content, so an agent never follows another session's instructions
blindly. Watchers prompt the agent when something happens on a GitHub PR
or a branch, or when a watched command exits; notifications carry
pointers (what happened and where to look), never quoted content.
Notifications arrive as a desktop banner or a spoken announcement on
macOS and Linux, plus automatic alerts when the agent pauses for your
input or finishes a piece of work. Tune them in a config file: edit it
by hand, or ask the agent to change it for you. Every delivery attempt is
journaled, so `thatch notifications` shows what was said even after a
banner is gone.

**Across harnesses.** Runs as an opencode v2 plugin and as an MCP server
for Claude Code, Cursor, and anything else speaking the Model Context
Protocol - the same memory, skills, and slash commands on every host
(small per-host differences are listed in the
[MCP parity doc](https://github.com/sysread/thatch/wiki/Mcp-Parity)).
Skills cover memory workflows, code review that runs several specialist
reviewers and merges their findings, plan refinement that audits a plan's
evidence and internal consistency, bug-report intake (triage, source
verification, routing), filing bug reports and feature requests about
thatch itself (privacy-allowlisted, consent-gated, with a local
notification when a release ships your report), walkthroughs of features
and changes, knowledge export (everything the system knows about a topic,
compiled into one file for handoff), and drafting tasks. Slash commands
handle on-demand actions: coordinating other sessions, cleaning up the
memory store, reviewing your own or another author's work, and pre-exit
or pre-compaction checklists. Most slash commands install on opencode and
Claude Code; Cursor surfaces them as MCP prompts (`/thatch/extract` and
`/thatch/whois` are opencode-only). `thatch doctor` checks every host's
install in one read-only sweep and prints a verdict plus a fix line for
anything that needs action; `thatch doctor report` adds the environment
fact sheet a report needs.

## Privacy

Everything is local. Your memories and session data never leave your
machine; the embedding model downloads once from Hugging Face
Hub and is cached. One exception: PR and
branch watchers call the GitHub API through your existing `gh`
authentication to poll targets you explicitly asked to watch. Those polls
read only the targets you named. Each notification is a short machine
summary - what happened, where to look, a status word - never the content
itself: no PR comment text, no logs.

## Development

```bash
bun install
mise run check     # typecheck + bun test + markdownlint + linkguard (the CI gate)
```

On Nix, `nix develop` drops you into a shell with bun, mise, and node
already on PATH. Tests never reach outside the sandbox: temp-directory
SQLite files, mock embeddings, no network.

## Docs

- [Setup guide](https://github.com/sysread/thatch/wiki/Guide%3A-Setup) -- install details for every host
- [User guide](https://github.com/sysread/thatch/wiki/Guide%3A-Overview) -- tools, configuration, CLI
- [Development](https://github.com/sysread/thatch/wiki/Developer-Guide) -- architecture, module responsibilities
- [MCP parity](https://github.com/sysread/thatch/wiki/Mcp-Parity) -- feature differences by host
- [QA tests](https://github.com/sysread/thatch/tree/main/tests/qa) -- executable use cases (an automated suite plus live tests)
- [Design docs](https://github.com/sysread/thatch/tree/main/docs/plans) -- design-decision snapshots and in-progress plans

## License

[MIT](LICENSE)
