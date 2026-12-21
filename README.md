# Thatch

[![CI](https://github.com/sysread/thatch/actions/workflows/ci.yml/badge.svg)](https://github.com/sysread/thatch/actions/workflows/ci.yml) [![Ask DeepWiki](https://raw.githubusercontent.com/sysread/thatch/main/docs/assets/deepwiki-badge.svg)](https://deepwiki.com/sysread/thatch)

<!-- DeepWiki badge is vendored (see git history for the experiment note). -->

Persistent memory and working methods for AI coding agents. Each
session inherits the accumulated knowledge of every session before it:
project architecture, conventions, gotchas, user preferences. Your agent
starts with context instead of a blank slate. No API keys, no accounts.
Your data stays on your machine; the [Privacy](#privacy) section names
the one exception. Thatch is an opencode v2
plugin (opencode is an open-source AI coding agent), and also runs on
Claude Code, Cursor, and any other MCP harness.

## Positive Acclaim for Thatch

| ![Choosing thatch over the alternatives: 'everything it offered me sounded shittier than thatch, so I just said do that'](docs/assets/comms.png) | !['i'm finally trying out cross-session coordination in thatch, and...dude. it just works.'](docs/assets/coordination.png) | !['Get in the car, loser. We're doing an agentic!'](docs/assets/get-in-the-car.png) |
|---|---|---|
| !['Oh, I steal shit from thatch periodically'](docs/assets/stealing.png) | ![The MIT license in action: lifting thatch's inter-session code](docs/assets/stealing-mit.png) | !['Sir, my workspace was a respectable neighborhood before thatch moved in'](docs/assets/there-goes-the-neighborhood.png) |
| !['i hope this never gets old'](docs/assets/never-gets-old.png) | !['I don't get the joke, unfortunately'](docs/assets/puns.png) | ![A Slack thread: 'Thatch is diabolical', 'Thatch agrees', 'I regret taking so long to mess with thatch', 'I am watching thatch code review and I am scared for my life', 'If I had thatch at my previous org I would have probably been cto' - names blacked out](docs/assets/diabolical.webp) |

## Install

**OpenCode** - add the plugin to `opencode.jsonc`; it installs on next start.
Requires opencode 2.1 or newer; opencode v1 is not supported:

```jsonc
{ "plugin": ["@jeffober/thatch"] }
```

The plugin does not put the `thatch` CLI on your PATH: opencode loads
the package from its own cache and never links the binary.

A plugin-only install is complete for day-to-day use: skills and slash
commands update themselves on every load, and `opencode plugin update`
(then a restart) upgrades the plugin.

The plugin keeps a symlink at a fixed path that always points to the
newest installed copy of the CLI; the plugin re-points it on every
load:

```text
<configHome>/thatch/bin/thatch
```

That is `$XDG_CONFIG_HOME/thatch/bin/thatch`, or
`~/.config/thatch/bin/thatch` when `XDG_CONFIG_HOME` is unset.

To put the CLI on your PATH (`thatch doctor`, `thatch chat`, `thatch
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

Upgrading from an older release that only supported opencode v1? If
you wrote a plugin shim by hand (a small file that re-exports the
plugin), one that re-exports the old named `server` export fails to
load once you upgrade. Replace it with a plain re-export of the
default export (see the
[setup guide](https://github.com/sysread/thatch/wiki/Guide%3A-Setup)) or
delete the shim and let the package install above do the work.

A caveat for OpenCode users: if a session's tab stays open but
unviewed for about 60 minutes with no activity in its project
directory, opencode unloads the services of that idle project
directory. Until the project is used again, mail from your other
sessions is not delivered and those sessions cannot be woken. If you
keep tabs open across long idle periods, set
`experimental.location_idle_timeout` to a longer duration or `false`.

**Claude Code** - paste the two commands below into a Claude Code
session. Requires Node.js >= 22.13 or
[Bun](https://bun.sh) >= 1.4.2 on PATH - the plugin ships no runtime:

```text
/plugin marketplace add sysread/thatch
/plugin install thatch
```

The `thatch` launcher picks a runtime at startup: it tries the `node`
on your PATH first (it must have `node:sqlite`, Node's built-in SQLite
module), falls back to bun, and when neither is present the error
message lists both prerequisites.

On older Claude Code versions, or when enterprise policies disable
mods (Claude Code's name for plugins), install through npm instead:

```bash
npm install -g @jeffober/thatch && thatch setup --claude --hooks
```

**Cursor**:

```bash
npm install -g @jeffober/thatch
thatch setup --cursor            # or --global
```

Requires Node.js >= 22.13 or Bun >= 1.4.2 on PATH (the same runtime
pick as Claude Code: the `thatch` launcher prefers the harness's native
runtime - node for Claude Code and Cursor, bun for opencode - checking
`node:sqlite` on the node rows).

A `thatch setup` run for Claude Code or Cursor also readies the CLI
for terminal use. Setup creates the stable copy itself, so you do not
need to start a session first:

```text
<configHome>/thatch/bin/thatch
```

In an interactive terminal, setup then offers to link that copy onto
your PATH - press Enter for `$HOME/bin`, or name any directory
(`$HOME/.local/bin` is the other suggestion). Without a terminal it
prints a hint instead: run `/thatch/install-cli` in a session, or link
the stable path manually.

**NixOS / Nix** - the flake bundles Bun, so there is no global install
and no node or bun on PATH. The embedding model (the model that powers
memory search) still downloads once at first use, as on other installs:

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

**Any other MCP harness** - install the CLI first, then point your
harness at the server:

```bash
npm install -g @jeffober/thatch
thatch setup --mcp-json               # print the server config as JSON
thatch setup --skills-only <dir>      # install skills into any directory
```

If you installed the CLI, you can optionally **prime your project
memory**: run `thatch prime` in your project directory and it starts
an agent that builds an initial map of the code base and seeds the
memory store.
Memory also builds on its own as your sessions work, so skipping this
only costs the head start.

The embedding model downloads once at first use and is cached per user
(see the
[user guide](https://github.com/sysread/thatch/wiki/Guide%3A-Overview)).

## What you get

- **Memory** -- save, search, and recall knowledge across sessions with local embeddings and SQLite; one store per project plus a shared global store.
  - Deleting is guarded: after a deletion, a tombstone blocks saving that same content again until you clear the guard (`thatch tombstones`). Updating a memory that still exists is never affected.
  - On the MCP hosts (Claude Code, Cursor, and any other harness speaking the Model Context Protocol) - and for the CLI one-shots and the opencode plugin - the sessions share one embedding model per database and model through a background daemon (`thatch embed-daemon`). The daemon starts on its own and exits after 30 quiet minutes.
- **Prediction engine** -- a statistical model of your decision-making preferences; the agent follows strong predictions silently and asks you about ambiguous ones.
- **Behavior engine** -- the agent codifies its own operational rules ("when X, I do Y") that auto-fire in similar situations.
- **Locutus engine** -- a model of your drafting voice; rules learned from your corrections auto-surface when the agent drafts on your behalf, so the prose sounds like you.
- **Extraction** -- a background process reads the session's recent tool activity and saves the durable facts (knowledge meant to outlive the session) automatically; nobody has to remember to save.
- **Conversation search** -- search past opencode conversations by substring or regex and retrieve full messages, including complete tool inputs and outputs. Also available as CLI subcommands (`thatch session list/get/transcript/search`) with JSONL output built for `jq`.
- **Doctor** -- `thatch doctor` checks every host's install in one read-only sweep (the database, the opencode plugin, the Claude Code plugin or its hooks-based install, Cursor's config) and prints a verdict plus a fix line for anything that needs action.
- **Cross-session chat** -- your agent sessions message each other under assigned, never-reused names.
  - Idle sessions get woken by incoming mail; mail to a session that is closed but resumable is queued for its next run.
  - A broadcast from a terminal (`thatch chat broadcast`) defaults to the active sessions (open tabs plus MCP hosts); `--closed`/`--stale` widen the audience.
  - Incoming mail is marked as untrusted content, so an agent never follows another session's instructions blindly.
- **Watchers** -- the agent watches a GitHub PR, a branch, or a local command and gets prompted when something happens; notifications carry pointers (what happened and where to look), never external content.
- **Slash commands** -- on-demand actions and wrap-ups:
  - `/thatch/coordinate` - turn this session into a coordinator that surveys the project, proposes a plan, and dispatches delegates to do the work
  - `/thatch/defrag` - consolidate duplicate memories and prune the store
  - `/thatch/extract` - run fact extraction on this session now (opencode only)
  - `/thatch/hygiene` - run the store-maintenance report and act on it (stale memories, duplicates)
  - `/thatch/reflect` - persist what this session learned
  - `/thatch/refine` - stress-test a plan for a code change before implementing it
  - `/thatch/self-review` - review your own completed work before submitting it
  - `/thatch/peer-review` - review another author's PR or branch
  - `/thatch/whois` - report this session's chat identity (opencode only)
  - `/thatch/bug-intake` - triage, verify, and route incoming bug reports
  - `/thatch/install-cli` - link the CLI onto your PATH from the plugin-maintained stable copy
  - Wrap-ups: `/thatch/compact` and `/thatch/exit` - a pre-flight checklist before compaction or exit

  Most slash commands install on opencode and Claude Code; Cursor surfaces them as MCP prompts. The exceptions are `/thatch/extract` and `/thatch/whois`, which are opencode-only. See the [user guide](https://github.com/sysread/thatch/wiki/Guide%3A-Overview).
- **Notifications** -- desktop banner and spoken voice on macOS and Linux, plus automatic alerts when the LLM pauses for your input or finishes real work. Tune them in a config file: edit it by hand, or ask the agent to change it for you.
  - Every delivery attempt is journaled, so `thatch notifications` shows what was said even after a banner is gone (a banner's text cannot be copied; the journal entry's text can).
- **Skills** -- memory workflows, multi-specialist code review, plan refinement with evidence and consistency audits, bug-report intake, walkthroughs, knowledge export, and writing tasks.

Feature differences by host are tracked in the
[MCP parity doc](https://github.com/sysread/thatch/wiki/Mcp-Parity).

## Privacy

Everything is local. The embedding model downloads once from Hugging Face
Hub and is cached; no data leaves your machine. One exception: PR and
branch watchers call the GitHub API through your existing `gh`
authentication to poll targets you explicitly asked to watch;
notifications
carry pointers (what happened and where to look) and machine status,
never external content.

## Development

```bash
bun install
mise run check     # typecheck + bun test + markdownlint (the CI gate)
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
