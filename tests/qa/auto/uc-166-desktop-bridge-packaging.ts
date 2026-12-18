import { readFileSync } from "node:fs";
import { join } from "node:path";
import { registerUseCase, type UseCase, type QaContext } from "../runner";

/**
 * UC-166: the desktop tab bridge's packaging (docs/plans/desktop-tab-bridge.md).
 *
 * Automatable: pure file reads over the repo. The desktop GUI half ships
 * as a Psychoscript plugin (gui/thatch-tabs/) reached through the package's
 * ./gui-experimental export - the desktop's Package-tier fetch reads the
 * SLIMMED manifest the tarball ships, so the pins that make the
 * distribution chain work are: the export exists and points at a real
 * plugin.toml, the files array ships gui/, the manifest pins a contract
 * with the Tabs service, the nested package.json pins CommonJS for bun,
 * and every gui .js file is CommonJS (the desktop runtime accepts only
 * .js/.jsx/.tsx/.ts - a .cjs escape hatch would be dropped).
 */

const useCase: UseCase = {
  name: "UC-166-desktop-bridge-packaging",
  preconditions: "- The repo checkout (no install, no model, no network)",
  steps: [
    "1. Read package.json; verify exports['./gui-experimental'] points at gui/thatch-tabs/plugin.toml and the files array ships gui/.",
    "2. Read gui/thatch-tabs/plugin.toml; verify the flat manifest parses with id 'thatch-tabs', entry 'init.js', and contract >= 1.14 (the first carrying the desktop Tabs service).",
    "3. Read gui/thatch-tabs/package.json; verify it pins {\"type\": \"commonjs\"} so bun imports the module.exports shape correctly inside the type-module package.",
    "4. Scan gui/thatch-tabs/*.js; verify no ESM import/export statements (the desktop's is_script drops .cjs, so CommonJS-by-shape is load-bearing).",
  ].join("\n"),
  expected: [
    "- The ./gui-experimental export resolves to an on-disk plugin.toml.",
    "- The manifest declares the bridge (id, entry, contract >= 1.14).",
    "- The nested package.json pins CommonJS.",
    "- The gui sources are CommonJS-only, shippable through the files array.",
  ].join("\n"),

  async run(ctx: QaContext) {
    const repo = ctx.repoRoot;
    const guiDir = join(repo, "gui", "thatch-tabs");

    const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as Record<string, any>;
    if (pkg.exports?.["./gui-experimental"] !== "./gui/thatch-tabs/plugin.toml") {
      console.log(`  FAIL: exports['./gui-experimental'] = ${JSON.stringify(pkg.exports?.["./gui-experimental"])}`);
      return "FAIL";
    }
    if (!pkg.files?.includes("gui")) {
      console.log(`  FAIL: files does not ship gui/: ${JSON.stringify(pkg.files)}`);
      return "FAIL";
    }

    const manifest: Record<string, string> = {};
    for (const line of readFileSync(join(guiDir, "plugin.toml"), "utf8").split("\n")) {
      const match = /^([a-z_]+)\s*=\s*"(.*)"$/.exec(line.trim());
      if (match) manifest[match[1]] = match[2];
    }
    if (manifest.id !== "thatch-tabs" || manifest.entry !== "init.js") {
      console.log(`  FAIL: plugin.toml shape: ${JSON.stringify(manifest)}`);
      return "FAIL";
    }
    const minor = Number(manifest.contract?.split(".")[1]);
    if (!Number.isFinite(minor) || minor < 14) {
      console.log(`  FAIL: contract must be >= 1.14 (Tabs service), got ${manifest.contract}`);
      return "FAIL";
    }
    if (manifest.version !== pkg.version) {
      console.log(`  FAIL: plugin.toml version ${manifest.version} does not follow package.json ${pkg.version}`);
      return "FAIL";
    }

    const nested = JSON.parse(readFileSync(join(guiDir, "package.json"), "utf8")) as Record<string, unknown>;
    if (nested.type !== "commonjs") {
      console.log(`  FAIL: nested package.json must pin commonjs, got ${JSON.stringify(nested)}`);
      return "FAIL";
    }

    for (const name of ["init.js", "routing.js"]) {
      const text = readFileSync(join(guiDir, name), "utf8");
      const esm = text.split("\n").filter((l) => l.trimStart().startsWith("import ") || l.trimStart().startsWith("export "));
      if (esm.length > 0) {
        console.log(`  FAIL: ${name} carries ESM statements: ${esm[0].trim()}`);
        return "FAIL";
      }
      if (!text.includes("module.exports")) {
        console.log(`  FAIL: ${name} does not export via module.exports`);
        return "FAIL";
      }
    }

    return "PASS";
  },
};

registerUseCase(useCase);
