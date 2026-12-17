---
description: "Put the thatch CLI on your PATH from the plugin-maintained stable symlink"
---
# User Message

$ARGUMENTS

(That section carries the text typed after the command. When it is empty, treat the user message as n/a - the command was run bare.)

# Install the thatch CLI

Set up a `thatch` command for the user by linking the plugin-maintained
stable symlink onto their PATH. Work through the steps in order and stop
when any step says to stop.

## Step 1: check for an existing install

Run `command -v thatch`. If it finds an executable (confirm with `test -x`
on the resolved path), report and stop:

- Report `thatch --version` and where the command resolves (follow the
  symlink chain with `ls -l` on the path and each of its targets).
- Compare that version against the stable symlink's version:
  `<stable>/thatch --version`, where `<stable>` is
  `$XDG_CONFIG_HOME/thatch/bin`, or `$HOME/.config/thatch/bin` when
  `XDG_CONFIG_HOME` is unset. If the stable symlink does not exist yet,
  skip the comparison - step 2 covers that case.
- Tell the user an install already exists and this command NEVER clobbers
  one - not an npm -g install, not nix, not a dev checkout, not a hand-made
  link. Replacing an existing install is the user's own manual job (usually
  removing the old link or command themselves, then re-running this
  command).

## Step 2: verify the stable symlink

The plugin keeps a stable, always-current copy of the CLI at
`<stable>/thatch`. Run `test -x <stable>/thatch`.

If it is missing, the plugin has not loaded since install. Tell the user to
restart their host (opencode, Claude Code, or Cursor - whichever runs the
thatch server) and re-run `/thatch/install-cli` afterward. Stop.

## Step 3: ask the user where to put it

Ask the user which directory to link into. Any directory they name works.
If they want a suggestion, offer `$HOME/bin` first, then `$HOME/.local/bin`.

Check whether the chosen directory is on their PATH: split the output of
`echo $PATH` on colons. If it is NOT on PATH, tell the user the directory
must be on their PATH for `thatch` to work in a terminal, and SHOW them the
export line for their shell rc (derive the rc file from `$SHELL`: zsh uses
`$HOME/.zshrc`, bash uses `$HOME/.bashrc`, or the equivalent for their
shell), with the chosen directory in place of `$HOME/bin`:

```
export PATH="$HOME/bin:$PATH"
```

Let the user add the line to their rc themselves - do not edit the rc
file.

NEVER use sudo and never write into a root-owned directory. If `ls -ld <dir>`
shows the directory is root-owned, refuse and suggest a user-owned
directory instead. Create the directory with plain `mkdir -p` when it does
not exist.

## Step 4: link it

If `<dir>/thatch` already exists (as a file or a link), report it and stop -
the clobber rule from step 1 applies to this path too. Otherwise:

```
ln -s <stable>/thatch <dir>/thatch
```

## Step 5: verify and hand off

Run `<dir>/thatch --version` and report the result. Then tell the user:

- Open a fresh terminal (or re-source the rc file) so a PATH change takes
  effect.
- The CLI tracks the plugin install: the plugin re-points the stable
  symlink on every load, so this link never goes stale, and a plugin update
  refreshes the CLI together with the plugin.
