/**
 * The config subcommand: a validated key-value surface over the whole
 * config file (every section, known keys, acceptable types and values
 * checked at the boundary). The logic lives in src/config-cli.ts so it
 * is unit-testable - bin/thatch is outside the test surface. Reads work
 * on any config state; writes inherit the config_set tool's data-loss
 * guard (a file that failed to parse is never overwritten wholesale).
 */
import type { Subcommand } from "../types";
import { runConfigCli } from "../../config-cli";

export const config: Subcommand = {
  name: "config",
  summary: "Read and set thatch config values (invalid keys and values are rejected)",
  usage: () => ({
    synopsis: "thatch config [<section>[.<field>[.<field>]]] [<value>] [--unset]",
    flags: [
      {
        long: "--unset",
        short: null,
        description: "Delete the named field so its default applies again.",
      },
    ],
    notes: [
      "With no arguments, lists every section plus the read-only environment variables (the THATCH_* knobs). A bare section name prints that section; a dotted key prints one value (alerts keys are three parts, e.g. alerts.pause.mode).",
      "A value sets one field; other fields keep their values, and the updated section prints. Free-text values (for example locutus.profile, your agent's drafting-voice profile) may contain spaces: quote them in the shell.",
      "The environment section is read-only (export the variables in your shell). The config file lives beside thatch.db (default ~/.config/thatch/) and is also hand-editable; the thatch config_get/config_set tools reach the same file.",
    ],
  }),
  async run(args, ctx) {
    const outcome = runConfigCli(args, ctx.dbPath);
    if (outcome.ok) {
      console.log(outcome.output);
      return;
    }
    console.error(outcome.output);
    process.exit(1);
  },
};
