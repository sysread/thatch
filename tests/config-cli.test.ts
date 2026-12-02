import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { runConfigCli } from "../src/config-cli";
import { loadConfig, saveConfig } from "../src/config";

let dbDir: string;
let dbPath: string;

function setEnv(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  dbDir = mkdtempSync(join(tmpdir(), "thatch-config-cli-"));
  dbPath = join(dbDir, "thatch.db");
  // A clean config: the CLI must not depend on the developer's real one.
  setEnv("THATCH_DB_PATH", dbPath);
  setEnv("XDG_CONFIG_HOME", join(dbDir, "xdg"));
});

afterEach(() => {
  rmSync(dbDir, { recursive: true, force: true });
});

describe("config CLI list and get", () => {
  test("no args lists every section plus the environment and the file path", () => {
    const out = runConfigCli([]);
    expect(out.ok).toBe(true);
    expect(out.output).toContain("notifications:");
    expect(out.output).toContain("chat:");
    expect(out.output).toContain("alerts:");
    expect(out.output).toContain("embedDaemon:");
    expect(out.output).toContain("locutus:");
    expect(out.output).toContain("environment:");
    expect(out.output).toContain(`file: ${dirname(dbPath)}/config.json`);
  });

  test("bare section name prints that section", () => {
    const out = runConfigCli(["locutus"]);
    expect(out.ok).toBe(true);
    expect(out.output).toContain("locutus:");
    expect(out.output).toContain("enabled:");
    expect(out.output).toContain("profile:");
    expect(out.output).not.toContain("notifications:");
  });

  test("section.field prints one value", () => {
    saveConfig({ chat: { enabled: false } }, dbPath);
    const out = runConfigCli(["chat.enabled"]);
    expect(out.ok).toBe(true);
    expect(out.output).toBe("false");
  });

  test("unset field prints <unset>", () => {
    const out = runConfigCli(["locutus.profile"]);
    expect(out.ok).toBe(true);
    expect(out.output).toBe("<unset>");
  });

  test("nested alerts key prints the event mode", () => {
    saveConfig({ alerts: { pause: { mode: "voice" } } }, dbPath);
    const out = runConfigCli(["alerts.pause.mode"]);
    expect(out.ok).toBe(true);
    expect(out.output).toBe("voice");
  });

  test("environment alone lists the env knobs", () => {
    const out = runConfigCli(["environment"]);
    expect(out.ok).toBe(true);
    expect(out.output).toContain("THATCH_DB_PATH");
    expect(out.output).toContain("THATCH_LOCUTUS_THRESHOLD");
  });
});

describe("config CLI validation errors teach", () => {
  test("unknown section gets did-you-mean against the section list", () => {
    const out = runConfigCli(["locutus2.enabled", "true"]);
    expect(out.ok).toBe(false);
    expect(out.output).toContain('Unknown config section "locutus2"');
    expect(out.output).toContain('"locutus"');
    expect(out.output).toContain("notifications, chat, alerts, embedDaemon, locutus, environment");
  });

  test("unknown field gets did-you-mean against the field list", () => {
    const out = runConfigCli(["locutus.enabled2", "true"]);
    expect(out.ok).toBe(false);
    expect(out.output).toContain('Unknown locutus field "enabled2"');
    expect(out.output).toContain('"enabled"');
    expect(out.output).toContain("enabled, profile");
  });

  test("boolean field names its expected type", () => {
    const out = runConfigCli(["locutus.enabled", "yes"]);
    expect(out.ok).toBe(false);
    expect(out.output).toContain("expects true or false");
  });

  test("enum miss lists the acceptable values", () => {
    const out = runConfigCli(["alerts.pause.mode", "loudly"]);
    expect(out.ok).toBe(false);
    expect(out.output).toContain("expects one of both, banner, voice, none");
    expect(out.output).toContain('"loudly"');
  });

  test("number field names its expected type", () => {
    const out = runConfigCli(["embedDaemon.idleExitMinutes", "soon"]);
    expect(out.ok).toBe(false);
    expect(out.output).toContain("expects a number");
  });

  test("unknown alerts event lists the events", () => {
    const out = runConfigCli(["alerts.snooze.mode", "banner"]);
    expect(out.ok).toBe(false);
    expect(out.output).toContain('Unknown alerts field "snooze"');
    expect(out.output).toContain("pause, done, error");
  });

  test("environment is refused on set with a pointer to the shell", () => {
    const out = runConfigCli(["environment.THATCH_MODEL", "x"]);
    expect(out.ok).toBe(false);
    expect(out.output).toContain("environment section is read-only");
    expect(out.output).toContain("export them in your shell");
  });
});

describe("config CLI set and unset", () => {
  test("set writes one field and echoes the section", () => {
    const out = runConfigCli(["locutus.enabled", "false"]);
    expect(out.ok).toBe(true);
    expect(out.output).toContain("[saved]");
    expect(out.output).toContain("locutus:");
    expect(out.output).toContain("enabled: false");

    const loaded = loadConfig(dbPath);
    expect(loaded.config.locutus?.enabled).toBe(false);
  });

  test("field-level merge: setting one field preserves siblings", () => {
    saveConfig({ notifications: { mode: "banner", voice: "Fred" } }, dbPath);
    const out = runConfigCli(["notifications.sound", "Basso"]);
    expect(out.ok).toBe(true);

    const loaded = loadConfig(dbPath);
    expect(loaded.config.notifications?.mode).toBe("banner");
    expect(loaded.config.notifications?.voice).toBe("Fred");
    expect(loaded.config.notifications?.sound).toBe("Basso");
  });

  test("free-text values keep their spaces via joined argv", () => {
    const out = runConfigCli(["locutus.profile", "plain", "ASCII;", "no", "em", "dashes"]);
    expect(out.ok).toBe(true);

    const loaded = loadConfig(dbPath);
    expect(loaded.config.locutus?.profile).toBe("plain ASCII; no em dashes");
  });

  test("nested alerts set writes the event mode", () => {
    const out = runConfigCli(["alerts.done.mode", "voice"]);
    expect(out.ok).toBe(true);

    const loaded = loadConfig(dbPath);
    expect(loaded.config.alerts?.done?.mode).toBe("voice");
  });

  test("--unset deletes the field so the default applies again", () => {
    saveConfig({ locutus: { enabled: false, profile: "x" } }, dbPath);
    const out = runConfigCli(["locutus.enabled", "--unset"]);
    expect(out.ok).toBe(true);
    expect(out.output).toContain("[unset]");

    const loaded = loadConfig(dbPath);
    expect(loaded.config.locutus?.enabled).toBeUndefined();
    // Sibling untouched.
    expect(loaded.config.locutus?.profile).toBe("x");
  });

  test("schema-level rejects surface with the message (positive number)", () => {
    const out = runConfigCli(["embedDaemon.idleExitMinutes", "-5"]);
    expect(out.ok).toBe(false);
    expect(out.output).toContain("Invalid value for embedDaemon.idleExitMinutes");
  });
});

describe("config CLI data-loss guard", () => {
  test("a write on an unparseable file is refused, not overwritten", () => {
    mkdirSync(dirname(dbPath), { recursive: true });
    writeFileSync(join(dirname(dbPath), "config.json"), "{ not json ", "utf8");

    const out = runConfigCli(["locutus.enabled", "false"]);
    expect(out.ok).toBe(false);
    expect(out.output).toContain("Config file failed to parse");
    expect(out.output).toContain("overwrite the whole file");
    // The broken file is intact.
    expect(loadConfig(dbPath).warning).not.toBeNull();
  });

  test("reads on an unparseable file degrade with a warning, not an error", () => {
    mkdirSync(dirname(dbPath), { recursive: true });
    writeFileSync(join(dirname(dbPath), "config.json"), "{ not json ", "utf8");

    const listed = runConfigCli([]);
    expect(listed.ok).toBe(true);
    expect(listed.output).toContain("[warning]");
  });
});
