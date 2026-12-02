/**
 * The logic behind the `thatch config` subcommand: a validated key-value
 * surface over the whole config file. Key paths are dotted
 * (locutus.enabled, alerts.pause.mode); the key space and each field's
 * acceptable types derive from the section zod schemas in src/config.ts,
 * so the CLI cannot drift from what the file accepts (the failure mode
 * of a hand-maintained key list). Sets use the same field-level merge
 * and echo-back contract as the config_set tool, and inherit its
 * data-loss guard: a write is refused when the file failed to parse,
 * because saving would replace the broken file and silently discard
 * whatever the user hand-wrote. Pure logic - the Subcommand in
 * src/cli/commands/config-command.ts handles argv and exit codes, and
 * the tests drive this module directly against a temp config path.
 */
import { z } from "zod";
import {
  ALERT_EVENT_KINDS,
  CONFIG_SECTIONS,
  alertEventPrefsSchema,
  alertsPrefsSchema,
  chatPrefsSchema,
  embedDaemonPrefsSchema,
  loadConfig,
  locutusPrefsSchema,
  mergeAlertsPrefs,
  mergeChatPrefs,
  mergeEmbedDaemonPrefs,
  mergeLocutusPrefs,
  mergeNotificationPrefs,
  notificationPrefsSchema,
  renderAlertsSection,
  renderChatSection,
  renderEmbedDaemonSection,
  renderLocutusSection,
  renderNotificationSection,
  saveConfig,
  type AlertsPrefsPatch,
  type Config,
} from "./config";
import { didYouMeanLine } from "./fuzzy";
import { renderEnvKnobs } from "./env-knobs";

export interface ConfigCliOutcome {
  ok: boolean;
  output: string;
}

type FieldKind =
  | { kind: "boolean" }
  | { kind: "number" }
  | { kind: "string" }
  | { kind: "enum"; values: string[] };

/** Unwraps optional/nullable wrappers so the classifier sees the leaf. */
function kindOf(t: any): FieldKind {
  let core = t;
  while (core instanceof z.ZodOptional || core instanceof z.ZodNullable) {
    core = core.unwrap();
  }
  if (core instanceof z.ZodEnum) return { kind: "enum", values: [...core.options] as string[] };
  if (core instanceof z.ZodBoolean) return { kind: "boolean" };
  if (core instanceof z.ZodNumber) return { kind: "number" };
  return { kind: "string" };
}

function flatKinds(shape: z.ZodRawShape): Record<string, FieldKind> {
  const out: Record<string, FieldKind> = {};
  for (const field of Object.keys(shape)) out[field] = kindOf(shape[field]);
  return out;
}

const FLAT_SECTIONS: Record<string, {
  fields: Record<string, FieldKind>;
  render: (config: Config) => string;
  apply: (config: Config, patch: Record<string, unknown>) => void;
}> = {
  notifications: {
    fields: flatKinds(notificationPrefsSchema.shape),
    render: (c) => renderNotificationSection(c.notifications),
    apply: (c, patch) => {
      c.notifications = notificationPrefsSchema.parse(mergeNotificationPrefs(c.notifications, patch as never));
    },
  },
  chat: {
    fields: flatKinds(chatPrefsSchema.shape),
    render: (c) => renderChatSection(c.chat),
    apply: (c, patch) => {
      c.chat = chatPrefsSchema.parse(mergeChatPrefs(c.chat, patch as never));
    },
  },
  embedDaemon: {
    fields: flatKinds(embedDaemonPrefsSchema.shape),
    render: (c) => renderEmbedDaemonSection(c.embedDaemon),
    apply: (c, patch) => {
      c.embedDaemon = embedDaemonPrefsSchema.parse(mergeEmbedDaemonPrefs(c.embedDaemon, patch as never));
    },
  },
  locutus: {
    fields: flatKinds(locutusPrefsSchema.shape),
    render: (c) => renderLocutusSection(c.locutus),
    apply: (c, patch) => {
      c.locutus = locutusPrefsSchema.parse(mergeLocutusPrefs(c.locutus, patch as never));
    },
  },
};

/** alerts is the one nested section: per-event objects whose only field
 *  is mode. Handled explicitly rather than generically - one nested
 *  section does not earn a traversal engine. */
const ALERTS_FIELDS = flatKinds(alertEventPrefsSchema.shape);

function validSections(): string[] {
  return [...CONFIG_SECTIONS, "environment"];
}

function renderAllSections(config: Config): string {
  return [
    renderNotificationSection(config.notifications),
    renderChatSection(config.chat),
    renderAlertsSection(config.alerts),
    renderEmbedDaemonSection(config.embedDaemon),
    renderLocutusSection(config.locutus),
  ].join("\n");
}

/** Parses one raw argv string against the field's kind, with teaching
 *  errors: a bad enum lists the acceptable values, a bad boolean names
 *  the expected type. */
function parseValue(kind: FieldKind, raw: string): { value: unknown } | { error: string } {
  if (kind.kind === "boolean") {
    if (raw === "true" || raw === "false") return { value: raw === "true" };
    return { error: `expects true or false, got "${raw}"` };
  }
  if (kind.kind === "number") {
    const n = Number(raw);
    if (!Number.isFinite(n)) return { error: `expects a number, got "${raw}"` };
    return { value: n };
  }
  if (kind.kind === "enum") {
    if (kind.values.includes(raw)) return { value: raw };
    return { error: `expects one of ${kind.values.join(", ")}, got "${raw}"` };
  }
  return { value: raw };
}

/**
 * The command's entry point. argv forms:
 *   []                      -> list every section plus the environment
 *   [section]               -> print one section (environment = knobs)
 *   [section.field]         -> print one value
 *   [alerts.event.field]    -> print one nested value
 *   [key, value, ...]       -> set (value = joined argv remainder, so
 *                              shell quoting carries spaces)
 *   [key, "--unset"]        -> delete the field; the default applies
 */
export function runConfigCli(argv: string[], dbPath?: string): ConfigCliOutcome {
  if (argv.length === 0) {
    const loaded = loadConfig(dbPath);
    const lines: string[] = [];
    if (loaded.warning) lines.push(`[warning] ${loaded.warning}`, "");
    lines.push(renderAllSections(loaded.config), "", renderEnvKnobs(), "", `file: ${loaded.path}`);
    return { ok: true, output: lines.join("\n") };
  }

  const key = argv[0];
  const parts = key.split(".");

  // Section-level resolution: a bare section name (or "environment")
  // prints, never sets.
  if (parts.length === 1) {
    const name = parts[0];
    if (name === "environment") return { ok: true, output: renderEnvKnobs() };
    if (FLAT_SECTIONS[name]) {
      const loaded = loadConfig(dbPath);
      const lines: string[] = [];
      if (loaded.warning) lines.push(`[warning] ${loaded.warning}`, "");
      lines.push(FLAT_SECTIONS[name].render(loaded.config), "", `file: ${loaded.path}`);
      return { ok: true, output: lines.join("\n") };
    }
    if (name === "alerts") {
      const loaded = loadConfig(dbPath);
      const lines: string[] = [];
      if (loaded.warning) lines.push(`[warning] ${loaded.warning}`, "");
      lines.push(renderAlertsSection(loaded.config.alerts), "", `file: ${loaded.path}`);
      return { ok: true, output: lines.join("\n") };
    }
    return unknownSection(name);
  }
  if (parts.length === 2 && parts[0] === "alerts" && ALERT_EVENT_KINDS.includes(parts[1] as never)) {
    // alerts.<event> prints the event's modes - not settable as a unit.
    const loaded = loadConfig(dbPath);
    return { ok: true, output: renderAlertsSection(loaded.config.alerts) };
  }
  if (parts[0] === "environment" || parts[0] === "alerts" && parts.length === 2) {
    if (parts[0] === "environment") {
      return {
        ok: false,
        output: "The environment section is read-only: environment knobs are set per process; export them in your shell. `thatch config environment` lists them with their effective values.",
      };
    }
    return unknownField("alerts", parts[1], ALERT_EVENT_KINDS);
  }

  // Field-level resolution from here: exact field paths only.
  const isSet = argv.length >= 2;
  const isUnset = isSet && argv[1] === "--unset";
  if (isSet && !isUnset && argv.length < 2) {
    return { ok: false, output: "No value provided. Usage: thatch config <section.field> <value>, or --unset to delete the field." };
  }

  // Resolve the target: { section, field, kind, read, write }.
  let section: string;
  let kind: FieldKind;
  let read: (config: Config) => unknown;
  let write: (config: Config, value: unknown | null) => void;

  if (parts[0] === "alerts") {
    if (parts.length !== 3) {
      return { ok: false, output: `Alerts keys are three parts: alerts.<event>.<field> (events: ${ALERT_EVENT_KINDS.join(", ")}).` };
    }
    const [, event, fieldName] = parts;
    if (!ALERT_EVENT_KINDS.includes(event as never)) return unknownField("alerts", event, ALERT_EVENT_KINDS);
    if (!(fieldName in ALERTS_FIELDS)) return unknownField(`alerts.${event}`, fieldName, Object.keys(ALERTS_FIELDS));
    section = "alerts";
    kind = ALERTS_FIELDS[fieldName];
    read = (c) => c.alerts?.[event as "pause"]?.[fieldName as "mode"];
    write = (c, value) => {
      const patch = { [event]: value === null ? null : { [fieldName]: value } } as AlertsPrefsPatch;
      c.alerts = alertsPrefsSchema.parse(mergeAlertsPrefs(c.alerts, patch));
    };
  } else {
    const meta = FLAT_SECTIONS[parts[0]];
    if (!meta) return unknownSection(parts[0]);
    if (parts.length !== 2) {
      return { ok: false, output: `"${parts[0]}" keys are two parts: <section>.<field> (fields: ${Object.keys(meta.fields).join(", ")}).` };
    }
    const fieldName = parts[1];
    if (!(fieldName in meta.fields)) return unknownField(parts[0], fieldName, Object.keys(meta.fields));
    section = parts[0];
    kind = meta.fields[fieldName];
    read = (c) => (c as Record<string, Record<string, unknown>>)[parts[0]]?.[fieldName];
    write = (c, value) => meta.apply(c, { [fieldName]: value });
  }

  if (!isSet) {
    const loaded = loadConfig(dbPath);
    const value = read(loaded.config);
    return { ok: true, output: value === undefined || value === null ? "<unset>" : String(value) };
  }

  // The parse-refusal guard (the config_set data-loss contract): a write
  // on a file that failed to parse would replace it wholesale.
  const loaded = loadConfig(dbPath);
  if (loaded.warning) {
    return {
      ok: false,
      output: `Config file failed to parse - fix ${loaded.path} by hand before using thatch config (a write now would overwrite the whole file). Parse warning: ${loaded.warning}`,
    };
  }

  let value: unknown;
  if (isUnset) {
    value = null;
  } else {
    const raw = argv.slice(1).join(" ");
    const parsed = parseValue(kind, raw);
    if ("error" in parsed) {
      return { ok: false, output: `${key} ${parsed.error}. Pass --unset to delete the field instead.` };
    }
    value = parsed.value;
  }

  const config: Config = { ...loaded.config };
  try {
    write(config, value);
  } catch (err) {
    // The section schemas reject values the field kinds cannot express
    // (e.g. a non-positive idleExitMinutes); surface the message.
    return { ok: false, output: `Invalid value for ${key}: ${err instanceof Error ? err.message : String(err)}` };
  }
  const path = saveConfig(config, dbPath);
  const echo =
    section === "alerts"
      ? renderAlertsSection(config.alerts)
      : FLAT_SECTIONS[section].render(config);
  return { ok: true, output: `[${isUnset ? "unset" : "saved"}] ${path}\n${echo}` };
}

function unknownSection(name: string): ConfigCliOutcome {
  const line = didYouMeanLine(name, CONFIG_SECTIONS);
  return {
    ok: false,
    output: `Unknown config section "${name}".${line ? " " + line : ""} Valid sections: ${validSections().join(", ")}.`,
  };
}

function unknownField(section: string, field: string, fields: string[]): ConfigCliOutcome {
  const line = didYouMeanLine(field, fields);
  return {
    ok: false,
    output: `Unknown ${section} field "${field}".${line ? " " + line : ""} Valid fields: ${fields.join(", ")}.`,
  };
}
