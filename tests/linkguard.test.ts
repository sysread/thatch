import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkLink, checkTree, githubSlug, parseLinks } from "../bin/linkguard";

// Fixture trees live in temp dirs (build-workflow: tests never reach
// outside their sandbox). Each test builds its own tree and hands the
// root to checkTree, which takes root as a parameter for exactly this.

function makeTree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "linkguard-test-"));
  for (const [path, content] of Object.entries(files)) {
    const abs = join(root, path);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

function brokenPairs(root: string): Array<[string, string]> {
  return checkTree(root).broken.map((b) => [b.file, b.reason] as [string, string]);
}

describe("githubSlug", () => {
  test("lowercases and hyphenates", () => {
    expect(githubSlug("Local Development")).toBe("local-development");
  });
  test("strips punctuation, keeps hyphens", () => {
    expect(githubSlug("CI gate: typecheck + tests!")).toBe("ci-gate-typecheck--tests");
  });
  test("preserves diacritics (github-slugger behavior)", () => {
    expect(githubSlug("Café")).toBe("café");
  });
});

describe("parseLinks", () => {
  test("skips fenced code blocks and inline code spans", () => {
    const src = [
      "`[x](./missing.md)`",
      "",
      "```md",
      "[fenced](./missing.md)",
      "```",
      "",
      "[real](./real.md)",
    ].join("\n");
    expect(parseLinks(src)).toEqual([{ target: "./real.md", line: 7 }]);
  });
  test("matches image links", () => {
    expect(parseLinks("![alt](./img.png)")).toEqual([
      { target: "./img.png", line: 1 },
    ]);
  });
  test("never matches angle-bracket autolinks", () => {
    expect(parseLinks("<https://example.com> <mailto:a@b.c>")).toEqual([]);
  });
  test("unwraps angle-bracket targets with spaces", () => {
    expect(parseLinks("[t](<my file.md>)")).toEqual([
      { target: "<my file.md>", line: 1 },
    ]);
  });
});

describe("checkTree", () => {
  test("valid relative link and anchor", () => {
    const root = makeTree({
      "README.md": "[dev](docs/dev/features/cicd.md#release)",
      "docs/dev/features/cicd.md": "## Release\n",
    });
    expect(checkTree(root).broken).toEqual([]);
  });
  test("missing file reported with reason", () => {
    const root = makeTree({ "README.md": "[x](./nope.md)" });
    const broken = brokenPairs(root);
    expect(broken).toHaveLength(1);
    expect(broken[0][1]).toContain("target not found");
  });
  test("missing anchor reported", () => {
    const root = makeTree({
      "README.md": "[x](./b.md#nope)",
      "b.md": "## Real\n",
    });
    const broken = brokenPairs(root);
    expect(broken).toHaveLength(1);
    expect(broken[0][1]).toContain("anchor #nope not found");
  });
  test("duplicate headings produce -1 suffixed slugs", () => {
    const root = makeTree({
      "README.md": "[first](./b.md#surfaces-touched) [second](./b.md#surfaces-touched-1)",
      "b.md": "## Surfaces touched\n\n## Surfaces touched\n",
    });
    expect(checkTree(root).broken).toEqual([]);
  });
  test("anchor-only link checked against the current file", () => {
    const root = makeTree({ "README.md": "[x](#real)\n\n## Real\n" });
    expect(checkTree(root).broken).toEqual([]);
  });
  test("http, https, and mailto skipped", () => {
    const root = makeTree({
      "README.md":
        "[a](https://example.com) [b](http://example.com) [c](mailto:a@b.c)",
    });
    expect(checkTree(root).broken).toEqual([]);
  });
  test("cross-repo target (outside root) skipped", () => {
    const root = makeTree({ "docs/x.md": "[sib](../../outside-repo/doc.md)" });
    // The fixture's outside-root link resolves into the temp tree's
    // parent - still inside the OS temp dir but outside `root`.
    expect(checkTree(root).broken).toEqual([]);
  });
  test("reference-style link: defined and used", () => {
    const root = makeTree({
      "README.md": "[x][b]\n\n[b]: ./b.md",
      "b.md": "## Real\n",
    });
    expect(checkTree(root).broken).toEqual([]);
  });
  test("reference-style use without definition is broken", () => {
    const root = makeTree({ "README.md": "[x][ghost]" });
    const broken = brokenPairs(root);
    expect(broken).toHaveLength(1);
    expect(broken[0][1]).toContain("ghost");
  });
  test("URL-encoded target resolves after decode", () => {
    const root = makeTree({
      "README.md": "[x](./my%20file.md)",
      "my file.md": "hi",
    });
    expect(checkTree(root).broken).toEqual([]);
  });
  test("angle-bracket target with space resolves", () => {
    const root = makeTree({
      "README.md": "[x](<my file.md>)",
      "my file.md": "hi",
    });
    expect(checkTree(root).broken).toEqual([]);
  });
  test("image link checked like any link", () => {
    const root = makeTree({ "README.md": "![alt](./nope.png)" });
    expect(brokenPairs(root)).toHaveLength(1);
  });
  test("report counts files and links", () => {
    const root = makeTree({
      "README.md": "[a](./docs/b.md)",
      "docs/b.md": "[b](../README.md)",
    });
    const report = checkTree(root);
    expect(report.filesChecked).toBe(2);
    expect(report.linksChecked).toBe(2);
    expect(report.broken).toEqual([]);
  });
});

describe("checkLink", () => {
  test("target with unescaped parens stays a documented limitation", () => {
    // path_(section) is captured whole by the inline regex; the file does
    // not exist, so it reports broken rather than silently passing.
    const root = mkdtempSync(join(tmpdir(), "linkguard-test-"));
    const file = join(root, "README.md");
    expect(
      checkLink("./a_(b).md", file, root, new Map()),
    ).toContain("target not found");
    rmSync(root, { recursive: true, force: true });
  });
});
