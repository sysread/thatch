# Doctor

`thatch doctor` checks your environment setup and reports what it finds:
the database, the opencode plugin install, the Claude Code install (one
of two install modes, called regimes: the plugin regime or the hooks
regime - see [setup.md](setup.md)), and
Cursor's config. It is the command to run when thatch seems silent,
half-installed, or delivered twice (two installs each injecting context
into the same session).

```bash
thatch doctor
```

## Reading the output

Each check prints one line with a verdict tag and, when something needs
action, an indented fix line naming the repair:

```text
opencode
  [pass]  plugin: @jeffober/thatch in ~/.config/opencode/opencode.json
  [warn]  shim: no tui.ts beside index.ts - session tabs will not open (the core plugin still works)
      fix: add ~/.config/opencode/plugins/thatch/tui.ts re-exporting the checkout's src/opencode/tui-plugin (docs/user/setup.md)
claude
  [fail]  regime: the regime marker says the plugin regime owns this install, but no plugin directory exists
      fix: thatch setup --claude regenerates the plugin, or thatch setup --claude --hooks returns to the hooks regime
```

- `[pass]` - the check found the expected state.
- `[warn]` - degraded or stale, with an innocent reading named in the
  detail. Act on it only if it surprises you.
- `[fail]` - broken; the fix line names the repair.
- `[info]` - a neutral observation (a host not installed, no npm check
  yet). Absent hosts are information, never failures.

The exit code is 0 when no check failed and 1 when any check failed
(warnings do not affect it), so scripts can gate on real breakage.

## The report: `thatch doctor report`

```bash
thatch doctor report
```

The same checks, plus the environment fact sheet: thatch version, OS and
architecture, the JS runtime, the install shape (npm global or local,
opencode plugin cache, Claude plugin cache, nix, a dev checkout, or
unknown), the database
path, the notifications config section, and every `THATCH_*` environment
knob with its call-time value.

The fact sheet is built for pasting into a report about thatch - the
report-filing skills put it in a filed issue's ENVIRONMENT section:

- Your home directory is shortened to `~` in every path the report
  prints, findings included.
- Only allowlisted config sections render (notifications; the knob
  table). Nothing else from your config can appear.
- A provenance line says which process environment the values reflect.
  For THIS command the answer is always your shell; the distinction
  matters when an agent builds the sheet with the `thatch_doctor` tool
  instead - the tool sees the host session's environment, and the
  difference can be the diagnosis (a knob set in one and not the other).

The report is read-only like the doctor, and it posts nothing anywhere
by itself. The `thatch_doctor` tool gives agent sessions the same data
as JSON on every host - including hosts where the `thatch` CLI is not
on your PATH.

## What it checks

**Common**: the database answers a query; the installed thatch version
against the latest npm release (every thatch long-running process polls
npm hourly and records what it saw); identity drift - a check that
lists each worktree directory whose derived repo slug changed (a
renamed, moved, or re-hosted repo), with the rename command as the fix
and the upstream state per row (unchecked, renamed to the canonical
name GitHub reports, or answering under the old name); the shared embedding daemon's
health - serving (the daemon answers hello AND a real embed probe, with
its model, version, and pid), not running (the designed steady state when
no MCP session needs it), a held lock with no live socket (a daemon
started but is not answering - it should exit on its own idle timer),
serving-but-cannot-embed (a warn: hello answers but an embed probe
failed - the daemon may still be loading its model, so the finding says
to wait before considering a kill), or disabled
(`THATCH_EMBED_DAEMON=off`: every session computes its own embeddings
instead of using the daemon). A
corrupt lock database is the one failing outcome - it matches the held
lock above - and the fix names the file to delete.

**OpenCode**: the opencode binary and its version against the 2.1 plugin
floor (the minimum opencode version the plugin supports); the plugin
install surfaces (the `@jeffober/thatch` entry in
`opencode.json`/`opencode.jsonc`, a `.opencode/plugins/` auto-load dir,
or the dev shim in `~/.config/opencode/plugins/`); the shim's health
(a file and directory shim coexisting stops ALL plugin loading, a dead
re-export target fails to load, a missing `tui.ts` only loses session
tabs, and a shim whose checkout is at a different version than the
installed package is reported); and daemon evidence - the cross-session
chat heartbeat (each session periodically checks in to the chat roster):
a fresh heartbeat from an opencode session means a daemon with the
plugin is live. No heartbeat is not proof the plugin is unloaded: a
daemon whose sessions never registered in chat leaves no trace.

**Claude Code**: the claude binary and its version against the 2.1.287
mods floor (the release that introduced mods - Claude Code's name for
plugins; see [setup.md](setup.md)); then the regime check - under the
plugin regime, the plugin
directory, the manifest's source consistency (the bundled server's
checkout must match the checkout the mod came from), the built mod
bundle, the mod's ping freshness, and the hooks-regime delivery paths
that must not survive
(no settings hooks, no `.mcp.json` entry, no user-scope MCP registration
- each survivor delivers every prompt twice); under the hooks regime,
the instructions markers and the settings hooks, and their agreement;
always, the old `~/CLAUDE.md` block in your home directory (early
setups wrote a thatch instructions block there, and sessions running
under your home directory still load it with stale tool spellings;
setup's migration removes it, and the doctor reports survivors).

A stale mod ping reads as a `[warn]`, not a `[fail]`: the detail names the
innocent readings (claude is not running; the plugin was regenerated and
not loaded yet) and the real one (the mod's hooks are disabled while its
server lives, or the plugin was never loaded).

**Cursor**: the standalone-server config entry, the AGENTS.md
instructions markers, and the hooks. Cursor has no plugin regime, so
there is nothing deeper to check - the Cursor checks stop at the
standalone server plus hooks integration.

## The doctor never changes anything

The doctor is advice only. It never writes, deletes, or reconfigures -
not your configs, not the plugin directory, not the regime marker.
Repairs go through `thatch setup`. This is deliberate: a diagnostic that
mutates state cannot be run safely to figure out what is wrong.

See [setup.md](setup.md) for the install paths the doctor inspects and
[cli.md](cli.md) for the CLI's other commands.
