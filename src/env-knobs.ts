// The registry of THATCH_* environment knobs. thatch's persistent config is
// the JSON file the config_get / config_set tools manage, but a second layer
// of tuning lives in environment variables read at process startup (some are
// read at call time; the config_get output is call-time either way). This
// module is the single source of truth for what those knobs are and what
// they do: config_get's "environment" section renders it, and the docs point
// here instead of restating the list. Values are read from process.env at
// call time, so the output reflects the running process's environment.
// KNOWN GAP: the drift test enforces the knob NAMES in both directions, not
// the default strings - a code-side default change does not fail the gate;
// update this registry in the same commit as the constant.

/** One THATCH_* environment knob. */
export interface EnvKnob {
  /** The environment variable name, verbatim. */
  name: string;
  /** What the knob does, in one sentence. */
  description: string;
  /** Human-readable default applied when the variable is unset. */
  default: string;
}

/**
 * Every THATCH_* knob that exists in code, in presentation order. Protocol
 * markers (THATCH_MARKER, THATCH_BEGIN, THATCH_END, THATCH_BEGIN_MARKER,
 * THATCH_END_MARKER) are not knobs
 * and are deliberately absent; the drift test's exclusion set must match
 * this list.
 */
export const ENV_KNOBS: EnvKnob[] = [
  {
    name: "THATCH_DB_PATH",
    description: "SQLite database location; the config file lives beside it.",
    default: "~/.config/thatch/thatch.db",
  },
  {
    name: "THATCH_DEBUG",
    description:
      "Diagnostic log filter: 1, all, or * logs every tag; otherwise a comma-separated list of feature:aspect tag filters.",
    default: "off",
  },
  {
    name: "THATCH_MODEL",
    description:
      "Embedding model id used by the plugin, MCP server, daemon, and CLI embed commands.",
    default: "Xenova/bge-small-en-v1.5",
  },
  {
    name: "THATCH_MODEL_CACHE",
    description: "Directory for the downloaded embedding model.",
    default: "<platform cache dir>/thatch/models",
  },
  {
    name: "THATCH_EMBED_DAEMON",
    description:
      "Embed-daemon policy: off forces every embedding model in-process (tests); otherwise every embedding caller (MCP servers, the opencode plugin, the CLI one-shots) shares one daemon per database path and model.",
    default: "on (the daemon is used)",
  },
  {
    name: "THATCH_EMBED_DAEMON_IDLE_MS",
    description:
      "Idle milliseconds before the shared embedding daemon exits; overrides the config file's embedDaemon.idleExitMinutes.",
    default: "1800000 (30 minutes)",
  },
  {
    name: "THATCH_EMBED_DAEMON_COOLDOWN_MS",
    description:
      "Milliseconds a session fail-fasts after a failed embed before re-probing the embed daemon (test-facing override; the internal default is 60000, escalating to a 30-minute fail-fast window after three consecutive failures so a broken daemon can idle out and be replaced).",
    default: "60000 (1 minute)",
  },
  {
    name: "THATCH_EMBED_DAEMON_BUSY_WAIT_MS",
    description:
      "Total milliseconds a session waits out a busy-but-alive embed daemon (one whose hello does not answer in time under concurrent load) before giving up and entering the short cooldown; the internal default is 6000 - roughly three probe windows - and a refusal (no listener) never waits. The deadline bounds when probes start; a probe in flight at the deadline runs to completion.",
    default: "6000 (6 seconds)",
  },
  {
    name: "THATCH_QUEUE_DIR",
    description: "Directory where pending extraction interactions are queued.",
    default: "~/.cache/thatch/queue",
  },
  {
    name: "THATCH_RECALL_THRESHOLD",
    description: "Cosine similarity above which a memory is surfaced in the recall nudge.",
    default: "0.55",
  },
  {
    name: "THATCH_PREDICTION_THRESHOLD",
    description: "Cosine similarity above which a prediction auto-fires; also the matcher floor of the prediction_query tool, so the two always agree.",
    default: "0.60",
  },
  {
    name: "THATCH_BEHAVIOR_THRESHOLD",
    description: "Cosine similarity above which a behavior auto-fires.",
    default: "0.60",
  },
  {
    name: "THATCH_LOCUTUS_THRESHOLD",
    description: "Cosine similarity above which a drafting-voice rule auto-fires; also the matcher floor of the locutus_query tool, so the two always agree.",
    default: "0.60",
  },
  {
    name: "THATCH_CHAT_SPLIT_PART_LEN",
    description: "Chat message bodies longer than this many characters are split into several parts (clamped to 500..9000).",
    default: "2000",
  },
  {
    name: "THATCH_CHAT_MAX_BODY_CHARS",
    description: "Chat message body acceptance ceiling in characters; larger bodies are refused (clamped to 1000..1000000).",
    default: "20000",
  },
  {
    name: "THATCH_CHAT_REHOST_GRACE_MINUTES",
    description:
      "Minutes a restarted daemon re-hosts the previous daemon's silent chat sessions; 0 means the 24-hour default.",
    default: "1440 (24 hours)",
  },
  {
    name: "THATCH_CHAT_DIRECTORY_REVERIFY_CYCLES",
    description:
      "Poll cycles between the chat poller's hosted directory re-verifications against opencode.db (clamped to 1..120).",
    default: "1 (every 30s cycle)",
  },
  {
    name: "THATCH_CHAT_WAKE_SPREAD_MS",
    description:
      "Window in milliseconds over which one chat poll cycle spreads its wake prompts when it wakes multiple recipients; 0 fires them back to back (clamped to 0..30000).",
    default: "5000",
  },
  {
    name: "THATCH_CLAUDE_SOCKET_WAKE_MS",
    description:
      "Cadence in milliseconds of the Claude Code plugin's socket wake loop (the bundled server's fast chat-wake channel); 0 disables the loop and the mod's 30s poll carries delivery alone (clamped to 500..30000).",
    default: "2000",
  },
  {
    name: "THATCH_CHILD_RECONCILE_MS",
    description: "How often the runtime reconciles background extraction child sessions, in milliseconds.",
    default: "10000",
  },
  {
    name: "THATCH_STRAND_SWEEP",
    description: "Strand-sweep kill switch: 0, false, or off disables the sweep of stranded sessions and its watcher-row reclaim pass.",
    default: "on",
  },
  {
    name: "THATCH_STRAND_SWEEP_MS",
    description: "Milliseconds between strand sweeps of opencode's session store.",
    default: "6 hours (21600000)",
  },
  {
    name: "THATCH_RUNTIME_STATE_TTL_MS",
    description: "Milliseconds a runtime state row (extraction claims and the like) stays fresh.",
    default: "7 days (604800000)",
  },
  {
    name: "THATCH_WATCH_COMMAND_TIMEOUT_SECONDS",
    description: "Per-run kill timeout for watched shell commands, in seconds.",
    default: "30",
  },
  {
    name: "THATCH_WATCH_DEATH_MINUTES",
    description: "Pending age in minutes after which a watched check is presumed dead and re-armed.",
    default: "120",
  },
  {
    name: "THATCH_WATCH_POLL_SECONDS",
    description: "Watch poll interval, in seconds.",
    default: "60",
  },
  {
    name: "THATCH_WATCH_TTL_MINUTES",
    description: "Minutes a watch stays armed before expiring.",
    default: "480",
  },
  {
    name: "THATCH_WATCH_MAX_PER_SESSION",
    description: "Maximum armed watches per session.",
    default: "5",
  },
  {
    name: "THATCH_PROJECT_DIR",
    description:
      "Project directory pin written into MCP configs by setup; resolves the project (and its database) instead of trusting the working directory.",
    default: "host project dir or cwd",
  },
  {
    name: "THATCH_NO_NOTIFY",
    description:
      "Kill switch for desktop notifications: set to 1 and every dispatch (banner and voice) becomes a no-op. Suppressed attempts still land in the notification journal (thatch notifications) with outcome suppressed. Test and QA runs set this; export it to silence thatch notifications entirely.",
    default: "off (notifications send)",
  },
  {
    name: "THATCH_OPENCODE_STATE_ROOT",
    description: "Overrides the opencode state root used to tell whether an opencode tab is still open (test and QA override).",
    default: "~/.local/state/opencode",
  },
];

/**
 * One knob's effective value in this process: the raw environment value, or
 * <unset> when the variable is not set.
 */
export function envKnobValue(name: string, env: Record<string, string | undefined> = process.env): string {
  return env[name] ?? "<unset>";
}

/** Renders the environment section: one line per knob, values from `env`. */
export function renderEnvKnobs(env: Record<string, string | undefined> = process.env): string {
  const lines = ["environment:"];
  for (const knob of ENV_KNOBS) {
    lines.push(`  ${knob.name}: ${envKnobValue(knob.name, env)} (default: ${knob.default}) - ${knob.description}`);
  }
  return lines.join("\n");
}
