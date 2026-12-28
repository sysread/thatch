# Notifications

Thatch can notify you out-of-band when something happens worth leaving the
terminal for: a CI run finishing, a merge or deploy completing, a watched PR
receiving a comment, or your LLM finishing its work while you are in another
window. The notification is a desktop banner, a spoken voice announcement, or
both, depending on your preferences. Out of the box you get banner-only;
voice is opt-in.

Two mechanisms:

- **Agent-initiated** (`thatch_notify_user`): the LLM decides something is
  worth interrupting you for and calls the tool. Works on every host
  (opencode, Claude Code, Cursor) because it is plain child processes, not
  host plumbing.
- **Automatic alerts** (opencode and the Claude Code plugin regime): the
  host integration watches the session and
  notifies you when the LLM pauses for your input or finishes a round of real
  work (the Alerts section below defines what counts as a round) -- no tool
  call required.

## The tools

| Tool | What it does |
|------|-------------|
| `thatch_notify_user` | Send a banner and/or spoken notification. |
| `thatch_config_get` | Read the current config, with defaults annotated. Also lists the `THATCH_` environment knobs (read-only). |
| `thatch_config_set` | Update config fields; pass `null` as a field's value to unset it. Returns the resulting section. Unknown sections or fields are rejected with a `Did you mean ...?` suggestion, and nothing is written. |

### notify_user

```text
thatch_notify_user(message: "CI is green, clear for merge",
                   source: "PLAT-280")
```

- **macOS**: banner via Notification Center (with an alert sound) and voice
  via the built-in `say` command. When
  [terminal-notifier](https://github.com/julienXX/terminal-notifier) is
  installed and on your PATH, banners go through it instead: clicking a
  banner copies its text to your clipboard. An ordinary Notification Center
  banner cannot be selected or copied, and clicking one opens a Script
  Editor file dialog -- terminal-notifier is the escape hatch for both.

  Install the cask, not the formula:

  ```sh
  brew install --cask terminal-notifier
  ```

  The formula (`brew install terminal-notifier`, no `--cask`) builds an
  unsigned app that macOS refuses to grant notification permission to. Its
  banners always fail with "Could not request notification permission", and
  the app never appears in System Settings > Notifications. If you already
  installed the formula, replace it with the cask -- no other change is
  needed, since both link the same binary name.

  The first banner shows a macOS permission dialog; allow it and the banner
  delivers. That grant is also what makes the app appear in
  System Settings > Notifications, where you can adjust its style later.
- **Linux**: banner via `notify-send` (libnotify) and voice via
  `spd-say`/`espeak` when installed. Missing tools are reported, never fatal.
- **Windows**: not supported. The tool reports this instead of guessing.

The agent includes a `source` label (a ticket number or feature name) so you
know which of your concurrent sessions is speaking. Voice text spells out
letter sequences ("C I green", not "CI green") so text-to-speech pronounces
them.

Keep the message to a few words ("C I is green for P L A T 2 8 0", "found a
problem with the plan"). A long spoken line takes a while to finish and the
MacinTalk voice gets monotone and unclear on long sentences, so the tool
hard-caps the spoken line at 140 characters. The banner text is not capped.
The full report belongs in the chat response, not the notification.

Pass `tone: "positive"` for good news or `tone: "negative"` for bad news and
the tool starts the banner and the spoken line with the announcement prefix
("Amaze! Amaze!" or "Sad sad sad", Rocky from Project Hail Mary style). The
tool owns the prefixes: the agent must not compose them into the message
text itself, and a message that already carries the prefix is left alone
rather than doubled. Omitting `tone` prepends nothing.

The tool result reports command success only. macOS focus modes can silently
swallow banners; if you are not seeing them, check Focus settings and that
your terminal app has notification permission.

## The notification journal

Every delivery attempt -- the `notify_user` tool, the automatic alerts, the
release loop's "your report shipped" notices, and attempts silenced by
`THATCH_NO_NOTIFY` -- is recorded in a journal inside
thatch's database. The journal exists because a desktop banner is write-only:
its text cannot be selected or copied, and it disappears. The journal's text
stays.

Read it from any terminal:

```bash
thatch notifications             # the 10 most recent attempts, newest last
thatch notifications --limit 50  # up to 100
```

One line per attempt: time, source, delivery channel (banner or voice),
and message. An attempt that
did not dispatch cleanly says so at the end of its line: `[failed]`
(every requested channel errored),
`[suppressed]` (silenced by the `THATCH_NO_NOTIFY` kill switch), or
`[unsupported]` (the platform does not support notifications; Windows).

Two honesty notes:

- An unmarked row means the delivery command succeeded, not that you saw
  the banner. Focus modes can swallow a banner silently, and the journal
  cannot know.
- With `THATCH_NO_NOTIFY=1` exported, every attempt is journaled as
  `[suppressed]`. If you keep the kill switch on permanently, suppressed
  rows accumulate; that is the record working, not notifications leaking.

## Configuring notifications

You have two options, and they edit the same file:

1. **Ask your agent.** "Set notifications to banner only" -- the agent reads
   current values with `config_get`, changes what you asked for with
   `config_set`, and shows you the result.
2. **Edit the file yourself.** The config lives at
   `~/.config/thatch/config.json` (next to `thatch.db`, or under
   `$XDG_CONFIG_HOME`).

Voice is opt-in. To get spoken announcements on top of the banner, set
`mode` to `both` (or `voice` for spoken only):

```json
{
  "notifications": {
    "mode": "both",
    "voice": "Zarvox",
    "sound": "Submarine"
  }
}
```

| Field | Values | Default | Applies to |
|-------|--------|---------|------------|
| `mode` | `both`, `banner`, `voice`, `none` | `banner` | Which channels `notify_user` uses. `none` disables notifications entirely; the agent gets a message saying notifications are disabled. |
| `voice` | any installed voice name | `Zarvox` (macOS) | Spoken announcements. List macOS voices with `/usr/bin/say -v '?'`. |
| `sound` | any system sound name | `Submarine` (macOS) | Banner alert sound. Sounds live in `/System/Library/Sounds`. |

Fields you leave out fall back to the defaults. When the file is read,
unknown sections or fields are skipped, and a file that cannot be parsed
is ignored with a warning -- a broken hand edit never crashes the agent;
the config just falls back to defaults for every section.

### The embedDaemon section

This section has nothing to do with notifications; it appears here only
because it lives in the same config file. One daemon per database path
and model holds the embedding model and serves every embedding caller's
requests - MCP sessions, the opencode plugin, and the CLI one-shots (see
[cli.md](cli.md#infrastructure-commands) for
`thatch embed-daemon`). The section has one field:

| Field | Values | Default | Applies to |
|-------|--------|---------|------------|
| `idleExitMinutes` | any positive number | `30` | How long the shared embedding daemon waits with no embed request before exiting. The `THATCH_EMBED_DAEMON_IDLE_MS` environment variable overrides this per process. |

```json
{
  "embedDaemon": {
    "idleExitMinutes": 60
  }
}
```

Precedence: built-in default (30 minutes), then this section, then the
environment variable.

The agent can manage the whole file for you through `config_get` /
`config_set`; edits merge at the field level, so the agent changing your
voice cannot wipe your mode.

### Unsetting a field

A field you set sticks even if a later release changes the default. To go
back to the default, unset the field: the agent passes `null` as the field's
value and the key is deleted from the file.

```text
thatch_config_set(notifications: { voice: null })
```

After the unset, `config_get` shows the field as `<unset>` and the default
applies again. Unsetting works on every leaf field (`mode`, `voice`,
`sound`, `enabled`, `autoRegister`, and each alert event's `mode`). A `null`
for a whole section is refused -- null unsets fields, not sections.

One hand-edit rule: delete the line, never write `null` into the file by
hand. The stored schema has no null (the tool deletes the key instead of
storing it), and a null in the file makes the whole config fail to parse -
every section reverts to its default until the line is removed.

## Environment knobs

Thatch also has a second layer of tuning: `THATCH_` environment variables
(read at process startup, set in your shell -- `THATCH_DB_PATH`,
`THATCH_DEBUG`, `THATCH_RECALL_THRESHOLD`, the `THATCH_WATCH_*` knobs, and
more). They are not part of the config file and the agent cannot change
them.

To see what exists and what your current process is running with, ask the
agent to read the environment section:

```text
thatch_config_get(section: "environment")
```

It renders one line per knob: the name, the effective value in the running
process, the default, and a one-sentence description. `config_set` refuses
the section -- environment knobs are per-process; export them in your
shell. The full registry lives in `src/env-knobs.ts` in the thatch repo.

One knob worth knowing: `THATCH_NO_NOTIFY=1` silences every thatch
notification -- banners and voice alike -- at the dispatcher, regardless of
the config file. Export it in your shell when you want quiet without editing
your config. Thatch's own test and QA runs set it, so running the test suite
never fires notifications on your machine. Suppressed attempts still land in
the notification journal, so `thatch notifications` shows what would have
fired.

## Alerts: notifications without a tool call

On opencode, the plugin watches your session and alerts you automatically:

| Alert | Fires when | Default |
|-------|-----------|---------|
| `pause` | The LLM asks you an interactive question, or requests a permission it needs approved. | banner |
| `done` | A round of real work finishes -- meaning the turn started from a prompt you typed AND ran at least one tool that did real work (bookkeeping calls do not count: thatch's own tool calls, to-do writes, and interactive questions are excluded). | banner |
| `error` | The session fails with no automatic retry left, or opencode's inactivity sweeper kills a still-running session (a project directory quiet for 60 minutes gets its executions interrupted). Failures opencode retries through are silent, and so are turns you aborted yourself. | banner |

Rounds that stay silent even when they ran real tools: anything triggered by
async agent activity rather than a prompt you typed -- thatch's own
reminders (nudges),
background-task completions, and watcher wake-ups. On opencode v2 those
wakes are invisible by design: the injected message is hidden from the TUI,
and plugin toasts are unavailable. So a watcher-driven round produces no
visible feedback at all - that is why the silence rule exists. The escape
hatch is that the LLM sees the watcher event in its context and can
call `thatch_notify_user` when the outcome is worth interrupting you for.
A round delegated entirely to subagents stays silent too: starting a
subagent is itself bookkeeping, and the child sessions never alert.

Banners carry the session title, so when you juggle concurrent sessions you
know which one spoke. Voice is opt-in per alert: set the mode to `voice` or
`both` on the events you want spoken.

Voice alerts speak in your configured voice: the `notifications.voice` and
`notifications.sound` preferences apply to automatic alerts exactly as they
do to `notify_user`. Fields you left unset fall back to the platform
defaults.

```json
{
  "alerts": {
    "pause": { "mode": "both" },
    "done": { "mode": "banner" },
    "error": { "mode": "both" }
  }
}
```

Each event's `mode` takes the same values as `notifications.mode`. Configure
them the same two ways -- ask your agent, or edit `config.json` directly.

The automatic alerts fire on fixed events, so they cannot decide that
something unusual is worth interrupting you for. When you want the LLM
itself to make that call, that is what `thatch_notify_user` is for --
the automatic alerts and the tool are independent channels.

## Limitations

- Banners are best-effort by nature of the OS. The agent can only report
  whether the command ran, not whether you saw the banner.
- Speech is awaited: the tool call returns only after the spoken sentence
  finishes. Notifications
  are short by design.
- There is no debounce. If an agent polls a status in a tight loop, it should
  notify once at the end, not per poll.
- Alerts need an event stream. opencode's plugin and the Claude Code plugin
  regime's mod have one; the Claude Code hooks regime (the `--hooks`
  install, which has no plugin) and Cursor do not -
  there the agent can only notify through
  `thatch_notify_user`.
- Alerts cannot tell whether your terminal is focused. A `done` banner can
  land while you are looking at the TUI; set the event's mode to `none` if
  that bothers you more than an occasional redundant banner.
- A plugin reload or restart mid-round (a v2 plugin upgrade, or a save
  to a dev shim checkout - a plugin loaded directly from a local copy
  of this repo) loses that round's in-memory state and stays silent. The next
  round alerts normally.
