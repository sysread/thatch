# Setup System

Installs thatch into Claude Code and Cursor. opencode does not need setup --- it
auto-installs skills and injects the system prompt at plugin init. All setup
operations are idempotent: re-running updates drifted content without clobbering
unrelated config.

For the concrete artifact paths and hook event tables each host writes, see
[../setup-and-hooks.md](../setup-and-hooks.md). This doc covers the architecture:
how setup commands, the marker system, detection, auto-refresh, and binary
resolution fit together.

## What it does

- `thatch setup --claude` --- installs the plugin regime by default on
  current Claude Code (2.1.287+, the mods floor): generates the plugin
  directory (manifest + bundled MCP server + mod) and deactivates the
  fallback's delivery writers; `--hooks` opts out to the classic regime
  (MCP config, CLAUDE.md instructions, hooks); both install skills
- `thatch setup --cursor` --- installs MCP config, AGENTS.md instructions,
  hooks, and skills for Cursor
- `--global` flag --- installs to user-scoped config dirs instead of
  project-local
- `--skills-only` flag --- refreshes just the skill files (same host and
  scope rules), skipping MCP config, instructions, hooks, and commands;
  with an explicit directory, installs the skills into that directory for
  any harness, no host flag needed
- `--mcp-json` flag --- prints the `mcpServers` thatch entry as JSON on
  stdout (`thatchMcpServerEntry` in `src/setup.ts`) for harnesses setup
  does not configure itself
- **Marker system** --- idempotent replacement of the thatch instruction block
  in `CLAUDE.md` or `AGENTS.md` via start/end markers
- **`checkSetup`** --- detects installed, not-installed, or markers-broken at
  MCP server startup
- **Auto-refresh** --- MCP server re-runs setup on startup if installed,
  updating drifted content
- **Setup warning surfacing** --- first `tools/call` response prepends a
  warning if setup was not run
- **Binary resolution** --- uses bare `thatch` if on PATH (survives updates),
  else the absolute path to the running script
- **Eager stable CLI symlink** --- every setup run except `--mcp-json`
  re-points `<configHome>/thatch/bin/thatch` (the maintenance a plugin
  load runs), so the CLI link exists the moment setup finishes
- **PATH-link offer** --- after a full `--claude`/`--cursor` install, an
  interactive terminal is offered a PATH link to the stable copy (rules
  shared with `/thatch/install-cli`; skipped for a one-line hint when
  stdin is not a TTY)

## How it works

### Setup commands

A run needs a host flag (`--claude` and/or `--cursor`) unless it uses
only the host-agnostic modes: `--mcp-json`, `--skills-only <dir>`, or
both together. Both host flags can be passed together. `--global`
applies to whichever host or hosts are selected.

`--skills-only` narrows the run to the skill install (`setupSkillsOnly`
in `src/setup.ts`): it reuses the same path resolution and other-scope
probe as the full setup paths but only calls `installSkills`, so it is
safe to run in an already-set-up host when only the skill files need
refreshing.

`--skills-only <dir>` with an explicit directory is a second, separate
mode for harnesses thatch does not configure: the CLI resolves the dir
against the cwd and calls `installSkills` directly. No host resolution,
no scope, no other-scope probe. A host or scope flag prints a no-effect
note; `--global` exits 1. The `--mcp-json` flag prints
`thatchMcpServerEntry(thatchBin)` as JSON and writes nothing, so it is
valid alone and can be combined with any other setup run. The printed
entry intentionally sets no project directory, so one entry can serve
every project. When `--mcp-json` is set, stdout carries only the JSON
and the human-readable report goes to stderr.

### Claude Code setup (`setupClaudeCode` in `src/setup.ts`)

Four artifacts, all idempotent:

1. **MCP config** --- project-local writes `.mcp.json` with a stdio thatch
   MCP server entry. Global prints a `claude mcp add --scope user thatch --
   <bin> mcp` command for the user to run (does not write a file, because
   `~/.claude.json` is too complex to write directly).
2. **Instructions** --- appends `claudeInstructions()` to `CLAUDE.md` between
   start and end markers (`THATCH_MARKER` / `THATCH_END_MARKER`). Project-local:
   `<projectDir>/CLAUDE.md`. Global: `$CLAUDE_CONFIG_DIR/CLAUDE.md`.
3. **Hooks** --- writes to `.claude/settings.json` (project) or
   `$CLAUDE_CONFIG_DIR/settings.json` (global). Three hooks: `SessionStart`
   → `thatch reminder`, `PostToolBatch` → `thatch buffer-batch`,
   `UserPromptSubmit` → `thatch flush-tools`. Nested format:
   `{hooks:{Event:{hooks:[{type,command}]}}}`.
4. **Skills** --- installs to the scope's skills dir: the repo's
   `.claude/skills/` for project-local, `$CLAUDE_CONFIG_DIR/skills/` for
   `--global`. `SHARED_SKILLS` - the code-review coordinator moved to
   shared: it dispatches sub-agents FLAT from the session that loaded it
   (depth 1), which every sub-agent-capable host supports; the old "Claude
   Code does not support sub-agent dispatch" claim was stale (the Agent
   tool, renamed from Task in v2.1.63, allows three layers of nesting).
   `thatch-coordination` stays opencode-v2-only (it drives the
   session-tab rpc bridge - a named documented gap on other hosts).

### The plugin regime (the default; `--hooks` opts out)

Plain `thatch setup --claude` installs the IN-PROCESS plugin
regime - the DEFAULT since the ship-gate flip: current Claude Code
(2.1.287+, the mods floor, read from the installed claude -
`CLAUDE_MODS_FLOOR` / `claudeVersionSupportsMods` / `claudeVersionOutput`
in src/setup.ts; an absent or unparseable claude reads as current, the
front door) resolves to the plugin. `--hooks` opts out for pre-mods
builds and enterprise policies; `--dev` forces the plugin with the
version gate SKIPPED (the dev/QA path: the installed claude must not
decide - testing against an old claude or none on PATH). Pinning is
identical under the default and `--dev` - both record the generating
checkout's paths; `--plugin` remains as a deprecated alias that maps to
`--dev` with a stderr redirect. Both flags are full-install regime selectors:
they require --claude and refuse the narrowing flags. It
generates the plugin directory (`$CLAUDE_CONFIG_DIR/thatch-plugin/` for
global, `<projectDir>/.claude/thatch-plugin/` for local) - the manifest
bundling the MCP server as `thatch mcp --bundled` (pinned to the
GENERATING checkout's binary - a global `thatch` from another tree is the
mixed-source bug, and setup REFUSES a bin whose tree lacks
`src/claude-plugin`), the hooks module shim, the rendered one-template
instructions, and the bundled mod logic - and DEACTIVATES the fallback
DELIVERY writers (the settings hooks, the `.mcp.json` server entry; the
global `claude mcp add` registration prints as a manual removal step).
The CLAUDE.md instructions block is the inverse: ENSURED with the plugin
variant's tool spelling, because it is the only instructions channel that
survives the built-in guard (the guard passes over user mods'
`prompt.compose` hooks on managed settings and Team/Enterprise logins).

The regime marker (beside the DB in the config dir - DURABLE, not the tmp
cache: a reboot must not erase the regime story) makes `checkSetup`
report the plugin install and makes a leftover STANDALONE server warn
instead of auto-refresh. The mod stamps a liveness file per prompt; a
stale stamp prepends a one-time plugin-not-delivering warning to the
bundled server's first tools/call (the disabled-mod hole: `disableAllHooks`
and managed `allowManagedModsOnly` silence the mod but leave its server).

The skills install is unchanged in this regime (Claude Code discovers the
scope's skills dir the same way); skills are NOT bundled in the generated
plugin directory.

### The marketplace front door (the repo is the marketplace AND the plugin source)

The repo itself is a Claude Code plugin marketplace:
`.claude-plugin/marketplace.json` lists one plugin, `thatch`, whose
source is a GIT branch of this repo - `plugin-release`, pinned by ref in
the entry (`{source: "github", repo: "sysread/thatch", ref:
"plugin-release"}`). An install clones that branch instead of fetching
an npm package, which sidesteps npm 12's refusal of the installer's
tarball-URL pack (`code EALLOWREMOTE`, anthropics/claude-code#98362) and
its `npm_config_allow_remote` workaround. The publish workflow's
`plugin-branch` job regenerates the branch at every tag: it runs
`scripts/prepack.ts` and commits the generated tree (`.claude-plugin/
plugin.json`, `hooks/`, slimmed `package.json` + `npm-shrinkwrap.json`,
with the repo's `bun.lock` removed) with a force-push - CI is the
branch's only writer. The branch carries no bun.lock on purpose: the
dependency-install picker prefers bun.lock and would demand bun on the
user's machine; with only the shrinkwrap present the install runs
`npm ci` and needs nothing but npm. The entry declares no
version and no component fields, so the branch's generated
`.claude-plugin/plugin.json` is the manifest and its `version` decides
what `claude plugin update` displays; the update re-clones the branch
head and records the commit. The empty component surface is deliberate:
an entry's component fields merge into the installed plugin.json at
install (and on a git source an entry declaring components while the
branch's manifest declares them trips the strict-conflict rule), so the
Discover view's "Component summary not available for remote plugin" line
is the honest cost of a minimal entry. `scripts/prepack.ts` fails the
release build if the entry ever declares a component field.

The package ships a loadable plugin, generated at pack time:
`scripts/prepack.ts` (npm's prepack lifecycle - runs on `npm pack`, on
the publish workflow's `npm publish`, and in the plugin-branch job)
calls the SAME generator as setup
(`writePluginTree` in `src/setup.ts`) with a package-world server entry -
`${CLAUDE_PLUGIN_ROOT}/bin/mcp mcp --bundled`, the installed copy's
launcher script (it delegates to bin/thatch, which probes node for the
bundled dist and falls back to a bun on PATH), never a PATH `thatch` or a
pack-time project pin. The bundled dist itself and the artifacts-resolution
convention it depends on are described in
[memory-store.md](memory-store.md). `scripts/postpack.ts` removes the generated
files from the checkout after the tarball is built; the committed
`marketplace.json` survives every pack.

The package also ships a slimmed dependency view (src/packaging.ts):
Claude Code installs EVERY package a shipped lockfile lists, so the full
bun.lock would land ~1 GB of node_modules (devDependency trees included)
in the plugin cache and push the install past its 60-second budget on
ordinary connections. Prepack rewrites package.json (no devDependencies,
no scripts; dependencies pinned to the exact versions bun.lock resolves;
no runtime shipped - the launchers need node >= 22.13 or bun >= 1.4.2
on PATH) and
generates npm-shrinkwrap.json from that manifest with `npm install
--package-lock-only`, saving the original to `.pack-orig/` for postpack
to restore. The npm shrinkwrap ships instead of bun.lock because Claude
Code's installer prefers bun.lock and refuses the dependency install
when bun is not on the user's machine (its bun.lock command is `bun
install --frozen-lockfile --ignore-scripts`) - with the shrinkwrap the
install is `npm ci --ignore-scripts`, which needs only npm. Manifest and
lockfile agree by construction, which keeps Claude Code from skipping
the install as a package/lockfile mismatch.

### Cursor setup (`setupCursor` in `src/setup.ts`)

Four artifacts, same idempotent pattern:

1. **MCP config** --- writes `.cursor/mcp.json` (project) or
   `$CURSOR_CONFIG_DIR/mcp.json` (global). Same JSON shape as Claude Code.
   No `claude mcp add` equivalent needed --- Cursor reads the config file
   directly.
2. **Instructions** --- appends `cursorInstructions()` to `AGENTS.md` between
   markers (`CURSOR_MARKER` / `CURSOR_END_MARKER`). Project-local:
   `<projectDir>/AGENTS.md`. Global: `$CURSOR_CONFIG_DIR/AGENTS.md`.
3. **Hooks** --- writes to `.cursor/hooks.json` (project) or
   `$CURSOR_CONFIG_DIR/hooks.json` (global). Flat format:
   `{version:1, hooks:{event:[{command}]}}`. Three hooks: `sessionStart`
   → `thatch reminder --json`, `postToolUse` → `thatch buffer-tool`,
   `beforeSubmitPrompt` → `thatch flush-tools --json`.
4. **Skills** --- installs to the scope's skills dir: the repo's
   `.cursor/skills/` for project-local, `$CURSOR_CONFIG_DIR/skills/` for
   `--global` (shared only).

### Marker system (`appendBlock`)

`appendBlock(path, instructions, startMarker, endMarker)` handles three cases:

1. **Both markers found** --- replace content between them. Preserve text
   before the start marker and after the end marker. This is the normal
   update path: re-running setup replaces the thatch block without touching
   user-written content elsewhere in the file.
2. **Start marker found but end missing** --- heal when the tail is
   recognizably the instructions, otherwise leave the file alone. A missing
   end marker means someone edited the file and corrupted the block. The
   heal replaces from the start marker to EOF, but only when the file tail
   matches the instructions' last line, so content after the block is never
   clobbered. `checkSetup` reports an unhealed file as `markers-broken`.
3. **No markers** --- append instructions to the end of the file (with a
   separator). Create the file if it does not exist.

Start markers differ by host (the text says "Claude Code" or "Cursor"). The end
marker is shared.

### `checkSetup` (`src/setup.ts`)

Detects the host from environment variables set by the host process:

- `CURSOR_PROJECT_DIR` set → Cursor
- `CLAUDE_PROJECT_DIR` set (and Cursor not) → Claude Code
- Neither set → returns `null` (manual `thatch mcp` invocation, no check)
- An explicit `host` argument (the third parameter) skips the env
  detection entirely - the doctor's use, examining every host from a
  terminal where no host env vars are set

Cursor takes priority because Cursor also sets `CLAUDE_PROJECT_DIR` as an
alias. Without the priority check, Cursor sessions would be misidentified as
Claude Code.

Separately, the project directory for store/chat identity resolution
follows `THATCH_PROJECT_DIR ?? CURSOR_PROJECT_DIR ?? CLAUDE_PROJECT_DIR
?? cwd` in the MCP server; project-local setups pin `THATCH_PROJECT_DIR`
into the written MCP config.

`checkSetup` looks for start and end markers in the host's instructions file
--- `CLAUDE.md` for Claude Code, `AGENTS.md` for Cursor. It checks local first,
then global. Local takes priority.

| Outcome | Condition | Action |
|---------|-----------|--------|
| **installed** | Both markers found (local or global) | No warning |
| **not-installed** | No instructions file with markers | Warning surfaced on first `tools/call` |
| **markers-broken** | Start marker found, end marker missing | Warning with file path and fix instructions |

### Auto-refresh at MCP startup

If `checkSetup` returns `installed`, the MCP server re-runs `setupClaudeCode`
or `setupCursor` with the same scope. This updates skills, instructions, and
hooks that drifted since the last `thatch setup`. All operations are
idempotent --- they only write when content differs. Failure is best-effort
and logged to stderr.

This is how installations stay current without the user manually re-running
setup after upgrading thatch. The next MCP session picks up new skill content,
updated instructions, and any hook changes automatically.

### Setup warning surfacing

On the first `tools/call` response, if a setup warning exists, the server
prepends `[thatch] {warning}` to the tool's text output. The agent sees it
and can tell the user to run `thatch setup`. The warning is cleared after one
surfacing so it does not repeat on every tool call.

### Binary resolution

Setup resolves the thatch binary via the runtime-ops `which` (a PATH
scan). If `thatch` is on
`PATH` (npm global install, opencode plugin install), it uses the bare name.
This survives updates --- the resolved path points to whatever `thatch` is
current at hook execution time, not a stale absolute path.

If `thatch` is not on `PATH`, setup falls back to the absolute path of the
running script. This handles one-off invocations (e.g., `bun bin/thatch.ts
setup --claude`).

The resolved binary is baked into every installed hook command. Hooks are
short-lived processes spawned by the host after the setup session ends, so
they cannot rely on the original process's environment. The baked-in path
ensures hooks keep working across sessions.

### The eager stable CLI symlink and the PATH-link offer

Setup runs the stable-symlink maintenance itself
(`maintainStableCliSymlink` in `src/cli-bin.ts` - the same call the
plugin load (`src/runtime.ts`) and the MCP server startup (`src/mcp.ts`)
make) for every run except `--mcp-json`, whose contract is that nothing
is written to disk. Idempotent and best effort like the load path: no
cached candidate creates nothing. Full-install reports carry a
`CLI link:` line naming the stable path.

After a full `--claude`/`--cursor` install, the command then offers to
link the stable copy onto the user's PATH (`offerCliPathLink` in
`src/cli-bin.ts`). The offer's I/O is injected (a readline ask over the
setup process's stdin/stdout, `which`, the root-owned probe, a
spawnSync `--version` runner), so the decision flow runs in tests
without a terminal; `tests/cli-path-offer.test.ts` pins it. The safety
rules are the `/thatch/install-cli` command's rules
(`artifacts/commands/install-cli.md`) in code: an existing `thatch`
anywhere on PATH skips the offer entirely (never clobber - npm -g, nix,
a dev checkout), an existing `<dir>/thatch` entry is refused, root-owned
directories are refused, a missing directory is created as the running
user, and a directory missing from the user's PATH still links with the
`export PATH=...` line shown for the shell rc the user edits themselves.
Without a terminal on stdin the offer is skipped for a one-line hint
(run `/thatch/install-cli` in a session, or link the stable path
manually). opencode needs none of this: its plugin regime self-syncs on
load and has the in-session command.

### Hook replacement

`replaceThatchHooks` / `replaceCursorThatchHooks` filter out any existing hook
group whose `command` contains the string `thatch`, then add the current
ones. Non-thatch hooks are preserved. This handles legacy hooks --- for
example, an older `thatch echo` hook is replaced with the current
`flush-tools` hook without touching hooks from other tools.

## Interactions with other features

- [Multi-host](multi-host.md) --- setup is the installation mechanism for
  Claude Code and Cursor. opencode auto-installs at plugin init.
- [Skills](../skills.md) --- setup installs skills as part of the install.
  Skill content is plugin-owned and overwritten on drift.
- [Nudge pipeline](nudge-pipeline.md) --- setup installs the hooks that drive
  the nudge pipeline for MCP hosts.
- [Extraction](extraction.md) --- setup installs the `buffer-batch` /
  `buffer-tool` hooks that feed the file-backed extraction queue.
- [Sideband](sideband.md) --- setup installs `flush-tools`, which connects to
  the sideband socket for warm-model access during nudge evaluation.

## Source files

| File | Role |
|------|------|
| `src/setup.ts` | `setupClaudeCode`, `setupCursor`, `checkSetup`, `appendBlock`, marker definitions, hook replacement |
| `src/cli/commands/setup.ts` | the `setup` Subcommand: flag parsing, mode selection, regime detection, the eager CLI-link maintenance, and the PATH-link offer |
| `src/cli-bin.ts` | `maintainStableCliSymlink` and `offerCliPathLink` (see [cli.md](cli.md#the-stable-cli-symlink)) |
| `src/prompts.ts` | `claudeInstructions`, `cursorInstructions` --- the instruction text appended to `CLAUDE.md` / `AGENTS.md` |

## Key invariants

1. **All operations are idempotent.** Re-running setup updates drifted content
   without clobbering. Instructions use markers, hooks filter by `thatch`
   string, MCP config preserves existing servers, skills diff before writing.
2. **Skills follow the setup scope.** Project-local installs write skills to
   the repo's `.claude/skills/` / `.cursor/skills/` (Claude Code and Cursor
   both discover project skills there); `--global` writes to the user config
   dirs. Setup reports the directory plus added/updated/removed/unchanged
   counts, and notes (without touching) any thatch skills found in the
   opposite scope.
3. **`appendBlock` heals a broken block only when the tail matches.** A start
   marker without an end marker means the file was edited externally. The
   heal replaces the block through EOF only when the tail test (the
   instructions' last line) passes, so content after the block is never
   clobbered.
4. **Binary path is baked into hook commands.** Hooks are short-lived
   processes that outlive the setup session. The resolved path ensures they
   keep working.
5. **Non-thatch hooks are preserved during hook replacement.** Only hooks
   whose `command` contains `thatch` are filtered out.
6. **Auto-refresh keeps installations current.** The MCP server re-runs
   setup on startup if markers are present, picking up new skills and
   updated instructions without manual intervention.
