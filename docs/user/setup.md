# Setup and Configuration

Thatch gives your AI coding agent a persistent memory that survives
across sessions. It works with three AI coding tools. Each has a different
integration mechanism, but all share the same core: memories live in a
local SQLite database, searched by an embedding model that runs on your
machine, and every host gets the same tool definitions.

## OpenCode

OpenCode is the primary integration. Thatch runs as a plugin and requires
opencode 2.1 or newer.

### Install

```jsonc
// opencode.jsonc or opencode.json
{
  "plugin": ["@jeffober/thatch"]
}
```

OpenCode installs the plugin and its dependencies automatically on
next start.

### The thatch CLI

The plugin does not put the `thatch` command-line tool on your PATH:
opencode loads the package from its own plugin cache and never links
the binary. The plugin alone is complete for day-to-day use. On every
load, the plugin reinstalls its skills and slash commands into your
opencode config, and re-points a stable symlink to the newest installed
copy at `<configHome>/thatch/bin/thatch` (that is
`$XDG_CONFIG_HOME/thatch/bin/thatch`, or `~/.config/thatch/bin/thatch`
when `XDG_CONFIG_HOME` is unset), so a link to it never goes stale.

Upgrade the plugin with `opencode plugin update`, then restart
opencode: opencode serves the cached install at startup and checks
for updates about once a day, but installing an update still takes
`opencode plugin update` plus a restart. No setup re-run is needed.
After the restart, the plugin re-points the stable symlink, so your
PATH link picks up the new version with no action.

To also get the CLI - `thatch doctor` (environment diagnostics),
`thatch notifications` (the notification journal), the `thatch session`
commands (conversation search), the `thatch chat` commands
(cross-session chat from a terminal), and `thatch prime` (seeding a new
project's memory on demand) - run `/thatch/install-cli` in a session. The
agent checks for an existing `thatch` install first (and never clobbers
one - an npm -g install, nix, a dev checkout, or a hand-made link), asks
you where to put the link, refuses sudo and root-owned directories, links
`<configHome>/thatch/bin/thatch` into the directory you pick, and verifies
it. The CLI tracks the plugin install: a plugin update refreshes both
together on the next load.

Or install the package globally (a second copy alongside opencode's
cache):

```bash
npm install -g @jeffober/thatch
```

If both installs exist, PATH order decides which one `thatch` runs; the
install-cli command will not add a second link over an existing install.

Or run it without installing: `npx @jeffober/thatch`.

### Async extraction

Fact extraction turns your session's tool activity into saved memories
by running a child session in the background (see
[extraction.md](extraction.md)). To enable background child sessions:

```bash
export OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true
```

Without this env var, extraction still works, but the child session
runs synchronously and can briefly block your turn instead of running
in the background.
Put it in your shell rc, `mise.toml [env]`, or `.envrc`.

### Local development

Before publishing, use a file path:

```jsonc
{ "plugin": ["./path/to/thatch/src/index.ts"] }
```

The file's default export (`{ id, setup }`) is what the host loads. A
dev shim (a plugin file that loads the plugin's code directly from a
local checkout of this repo) follows that checkout: updating means
pulling the checkout and restarting opencode - the `opencode plugin
update` upgrade path does not apply (thatch's update reminder cannot
tell a shim from a cache install, so it names the plugin command for
both).

For session tabs (spawned sessions that appear as tabs in the opencode
terminal UI), the plugin must be a DIRECTORY shim - a directory rather
than a single file - so the terminal UI can load the `./tui`
entrypoint:

```text
~/.config/opencode/plugins/thatch/
  index.ts   export { default } from "<thatch-checkout>/src/index";
  tui.ts     export { default } from "<thatch-checkout>/src/opencode/tui-plugin";
```

If you previously installed the dev shim as a single `thatch.ts` file,
delete it in the same step - a file and a
directory shim coexisting stops plugin loading entirely (duplicate plugin
id, detected before any plugin code runs). The TUI plugin is what makes
spawned subordinate sessions appear as tabs; without it the tool still
works but no tab opens. A shim written for thatch 1.x that re-exports the
named `server` export must be replaced - that export no longer exists and
the shim fails to load.

Or place the thatch repo in `.opencode/plugins/` for auto-loading.

### Session tabs in the desktop app

In the opencode DESKTOP app, spawned subordinate sessions appear as tabs
automatically: the desktop picks the plugin up from the connected server,
and you install nothing extra. On first use (and again after upgrades
that change the plugin) the desktop shows its plugin trust prompt -
accept it, or the desktop's session tabs stay silent while the
terminal-UI tabs described above keep working.

## Claude Code

For Claude Code 2.1.287 or newer, the simplest install is the
marketplace install - no setup run and no global install; paste into a session:

```text
/plugin marketplace add sysread/thatch
/plugin install thatch
```

The marketplace lives in the thatch repository, and its plugin entry
clones a git branch of the same repository (`plugin-release`) instead of
fetching an npm package: CI regenerates that branch at every release tag
with the built plugin tree, so the git tag is the plugin release, with
one version and one update path (`claude plugin update thatch`, or
"Update now" in the `/plugin` panel - it re-clones the branch head). The
installed plugin is the same shape the plugin regime below generates:
the bundled MCP server (launched by the installed copy's `bin/mcp`
launcher script) plus the in-process mod. A mod is Claude Code's name
for a plugin component that runs inside the Claude Code process itself.
The server writes the CLAUDE.md instructions block at its first startup,
so even this path gets the instructions without a setup run. Requires
Claude Code 2.1.287 or newer (the release that introduced mods) and
enterprise policy permitting mods.

The CLI works the same here as on opencode: the plugin maintains the
stable symlink at `<configHome>/thatch/bin/thatch` on every load, and
`/thatch/install-cli` links it onto your PATH (see "The thatch CLI"
under OpenCode for the full flow). Updates ride
`claude plugin update thatch` plus a reload.

npm's only role here is the dependency install from the prerequisites
below - the plugin itself comes from the git clone, never from an npm
fetch. (Earlier releases installed from the npm package, which npm 12
could not fetch: npm 12 stopped allowing tarball-URL installs, and the
installer packs the resolved URL rather than the registry spec,
anthropics/claude-code#98362.)

Prerequisites:

1. git on PATH - the marketplace add and the plugin install both clone
   (`git --version` to check).
2. npm on PATH - the dependency install runs `npm ci` on the lockfile
   shipped with the plugin (`npm --version` to check).
3. A runtime on PATH: node >= 22.13 or bun >= 1.4.2. The plugin ships
   no runtime of its own - the launcher (the `bin/mcp` script that
   starts the server) picks the harness's preferred runtime at startup:
   bun for opencode, node for Claude Code and Cursor (checking for the
   `node:sqlite` module thatch needs), falling back to the other, and
   fails with the prerequisite
   list when neither is found.

If the dependency install did not complete, the `/plugin` Errors tab
says "The packages it lists are not installed" and the server fails to
connect - `claude plugin update thatch` re-runs it.

Thatch also installs as a Claude Code plugin via setup (see "The plugin
regime" below). Use the setup path on Claude Code older than 2.1.287,
under enterprise policies that block mods, or when you want the plugin
generated from a local checkout. `--hooks` installs the classic
integration instead - a standalone MCP server plus settings hooks:

```bash
thatch setup --claude                    # the plugin regime (the default)
thatch setup --claude --hooks            # the hooks regime, project-local (.mcp.json, CLAUDE.md, .claude/)
thatch setup --claude --hooks --global   # the hooks regime, user-scoped (~/.claude/)
```

Setup also readies the CLI for terminal use. Every run except
`--mcp-json` (which writes nothing to disk) re-points the stable
symlink, so the stable copy exists before you ever start a session:

```text
<configHome>/thatch/bin/thatch
```

Setup then offers to link that copy onto your PATH - interactive
terminals only. The offer asks which directory to link into: any
directory you type works, pressing Enter picks `$HOME/bin`, and
`$HOME/.local/bin` is the other suggestion (missing directories are
created). It checks the directory against the PATH setup itself runs
with - the PATH of the shell you launched setup from - and, when the
directory is missing from it, prints the `export PATH=...` line to add
to your shell rc yourself. An existing `thatch` anywhere on your PATH
(an npm -g install, nix, a dev checkout) skips the offer entirely -
setup never clobbers an install - and a root-owned directory or an
existing link in the chosen directory is refused; remove it or pick
another directory and re-run. The result is verified by running the
linked `thatch --version`.

When setup runs without a terminal (scripts, CI, piped output), the
offer is skipped and one hint line is printed instead: run
`/thatch/install-cli` in a session, or link the stable copy yourself
with `ln -s <configHome>/thatch/bin/thatch <dir>/thatch`.

Upgrading a hooks-regime install: update the package with
`npm update -g @jeffober/thatch` (or `npm update @jeffober/thatch` in the
project, for a project-local install), then re-run the setup command to
refresh skills, instructions, and hooks, and restart the host to load the
new server. Thatch's version nudge names this same command when it finds
an update.

Skills follow the install scope: project-local installs them to the
repo's `.claude/skills/` so they version with the project; `--global`
installs them to `~/.claude/skills/` (or `$CLAUDE_CONFIG_DIR/skills/`).

To refresh just the skill files without rewriting anything else, add
`--skills-only`:

```bash
thatch setup --claude --skills-only
```

This skips the MCP config, instructions, hooks, and commands, and
reports the same skills directory and install counts as a full run.

Commands install the same way for any harness that reads a commands
directory - complete command files (frontmatter description,
user-message section, body) that work without thatch managing them:

```bash
thatch setup --commands-only <dir>   # writes <dir>/thatch/<name>.md
```

The `thatch/` subdirectory preserves the `/thatch/` invocation
namespace. On Claude Code and Cursor, run a full `--claude`/`--cursor`
setup instead - it installs commands with the host's tool spelling.

### The plugin regime (the default for current Claude Code)

```bash
thatch setup --claude              # the plugin regime (the default)
thatch setup --claude --hooks      # the hooks regime (the explicit opt-out)
```

The plugin regime installs thatch as a Claude Code PLUGIN instead of
hooks: an in-process mod (it injects context at each prompt, raises
alerts, polls for cross-session chat mail so idle sessions wake, and
adds the wrap-up commands) plus the MCP server bundled in the plugin.
It generates the plugin directory (its server command points at the
checkout that ran setup), deactivates the hooks regime's delivery
paths (the settings hooks and the `.mcp.json` entry, so prompts are
never delivered twice), and makes sure the CLAUDE.md instructions
block exists (Claude Code's built-in security guard can block other
instruction channels; it never blocks that block). It prints the load
command (`claude --plugin-dir <dir>`). Re-running it refreshes the
plugin in place.

Plain `thatch setup --claude` installs this regime by default when the
installed Claude Code is 2.1.287 or newer - or when no claude is
installed yet (a fresh install gets a current one). Pass `--hooks` to
install the hooks regime instead: for Claude Code older than 2.1.287,
or enterprise policies that disable mods. `--dev` forces the
plugin regime with the version gate skipped - the dev/QA path (testing
against an old claude, or none installed, without the floor detection
deciding). Both the default and `--dev` record which checkout ran
setup, so re-running either from a checkout regenerates the plugin
directory from it. `--plugin`
still works as a deprecated alias for `--dev` and prints a redirect.

Setup runs under Node.js >= 22.13 or Bun >= 1.4.2 - the same runtime
pick the launchers use. One exception: when setup generates the plugin
regime's mod bundle it needs bun specifically (the bundling step has no
node equivalent); under a node-only PATH that step fails with a named
error saying so. Setup is idempotent. Re-running it updates drifted
content without clobbering unrelated config, and reports what it did:
the skills directory plus how many skills were added, updated
(replaced with a newer version), removed (this release retired them),
or already current.

If thatch skills exist in the scope you did not install to (for
example, `~/.claude/skills/` copies left over from before a repo moved
to project-local skills), setup prints a note naming that directory.
It never touches the other scope.

For a global install in the hooks regime, setup prints the
`claude mcp add --scope user` command to run instead of writing a
project `.mcp.json`. The plugin regime needs no MCP registration at
any scope - the server is bundled in the generated plugin.

## Cursor

```bash
thatch setup --cursor            # project-local (.cursor/mcp.json, AGENTS.md, .cursor/hooks.json)
thatch setup --cursor --global   # user-scoped (~/.cursor/)
```

Skills follow the install scope: project-local installs them to the
repo's `.cursor/skills/`; `--global` installs them to `~/.cursor/skills/`.

As with Claude Code, `--skills-only` refreshes just the skill files and
skips the MCP config, instructions, and hooks.

Setup creates the stable copy and offers the PATH link exactly as
described for Claude Code above.

Cursor uses a flat hooks format (`{version, hooks:{event:[{command}]}}`)
and `--json` output for hook commands. The recorded MCP command and hook
commands all point at the installed `bin/thatch` launcher, which picks
its runtime at each invocation: a node >= 22.13 that can load the
compiled `dist/thatch.js` the package ships, then bun (>= 1.4.2).

## Other harnesses

The MCP server and the skills are not tied to Claude Code or Cursor.
For any other MCP harness, print the server config, paste it into your
harness's config, and install the skills where that harness reads them.

Print the config:

```bash
thatch setup --mcp-json
```

The output is the `mcpServers` shape used by Claude Code, Cursor, Gemini
CLI, and many other MCP clients. Some harnesses use a different key or
format; check your harness's docs. (opencode uses a different shape; its
users get everything from the plugin instead.) The printed entry sets no
project directory. The project-local configs that setup writes for
Claude Code and Cursor add the project directory for you. If your
harness starts the server from the project root, the server finds the
project on its own; if it starts somewhere else, set `THATCH_PROJECT_DIR`
in the server's environment.

Install the skills into a directory of your choosing by passing the
directory to `--skills-only`. No host flag is needed:

```bash
thatch setup --skills-only ~/.my-harness/skills
```

A relative path is read from the directory you run the command from.
Both flags combine into one run, and stdout then carries only the JSON
so it can be piped. Passing `--claude`, `--cursor`, or `--local` (the
project-local flag used with `--claude`/`--cursor`) alongside an
explicit directory has no effect (setup prints a note).
`--global` with an explicit directory is an error.

## Environment variables

Only a subset of the knobs is listed here. `config_get`'s `environment`
section lists every knob, its default, and the value in your running
process; the registry itself is `src/env-knobs.ts`.

| Variable | Default | What it controls |
|----------|---------|-----------------|
| `THATCH_DB_PATH` | `~/.config/thatch/thatch.db` | SQLite database path |
| `THATCH_MODEL` | `Xenova/bge-small-en-v1.5` | Hugging Face model name for embeddings |
| `THATCH_MODEL_CACHE` | platform per-user cache dir | Where downloaded model files are stored |
| `THATCH_RECALL_THRESHOLD` | `0.55` | How similar your prompt must be to a stored memory before thatch reminds the agent to recall it |
| `THATCH_PREDICTION_THRESHOLD` | `0.60` | Similarity threshold for prediction auto-fire and the prediction_query tool floor |
| `THATCH_BEHAVIOR_THRESHOLD` | `0.60` | Similarity threshold for behavior auto-fire |
| `THATCH_NO_NOTIFY` | off | Set to `1` to silence all thatch desktop notifications (banners and voice), regardless of the config file |
| `OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS` | (unset) | Enables async extraction (opencode only) |

## Setup detection

When the MCP server starts (Claude Code or Cursor), it checks whether
`thatch setup` was run for the current host. If setup was never run,
or if the instruction markers are broken (e.g., the file was edited
externally), the server emits a warning the agent can see, and the
agent tells you to run setup.

`thatch doctor` runs the same checks on demand from a terminal, for
every host at once, plus the states the server cannot see (a stale
plugin regime, a dead dev shim, leftover delivery paths from the hooks
regime that would deliver prompts twice). See
[doctor.md](doctor.md).

The MCP server also auto-refreshes skills, instructions, and hooks on
every startup. This ensures the latest skill files and prompt
instructions are deployed without requiring you to manually re-run
`thatch setup` after updating thatch.

## Limitations

- No runtime ships with the package: the launchers need Node.js
  >= 22.13 or bun >= 1.4.2 on PATH, and fail loudly with the
  prerequisite list when neither exists. The node check runs
  `node -e 'require("node:sqlite")'` directly, so node
  22.5-22.12 - where the module exists but only behind an opt-in flag -
  is treated as absent rather than crashing the server. The marketplace
  install needs node/npm on PATH for the dependency install (`npm ci`).
  Thatch does not bundle a runtime in the repo itself (the Nix package
  bundles bun; see the README's Nix section).
- The embedding model (~34 MB) is downloaded once on first use and
  cached in the platform's per-user cache dir
  (`~/Library/Caches/thatch/models` on macOS (or
  `$XDG_CACHE_HOME/thatch/models` when `XDG_CACHE_HOME` is set),
  `$XDG_CACHE_HOME/thatch/models` elsewhere). Override with
  `THATCH_MODEL_CACHE`.
- On Intel Macs (darwin/x64), semantic memory works automatically: the
  embedding library's native (machine-code) add-on has no Intel Mac
  build (an upstream packaging gap), so thatch substitutes an empty
  stand-in for it at startup and the model runs on the WebAssembly
  (wasm) runtime instead - the same behavior as on other Macs.
- Semantic memory works on every runtime the launcher supports: the
  embedding engine runs on the WebAssembly (wasm) runtime under bun AND
  under node (thatch points the wasm loader at its installed runtime
  files, fixing node's blob:-URL limitation at the root). The CLI picks
  the runtime its harness prefers - bun for opencode, node (>= 22.13,
  with the installed package's bundled script) for Claude Code and Cursor
  - and falls back to the other when the preferred one is missing.
- There is no web UI or dashboard. All interaction is through the
  agent's tool calls and the `thatch` CLI.
- The MCP server holds no embedding model of its own: embeds are served
  by the shared daemon (one per database and model), which keeps the
  model warm and exits by itself after 30 idle minutes. Hook commands
  connect over a Unix domain socket rather than loading the model
  themselves.

See [memory.md](memory.md) for the memory system,
[skills.md](skills.md) for skills, and [extraction.md](extraction.md)
for the fact extraction pipeline.
