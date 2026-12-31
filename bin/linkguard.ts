#!/usr/bin/env bun
// Linkguard: validates every INTERNAL link and anchor in the repo's
// markdown (README.md + docs/**/*.md). Read-only; exits 1 with a
// file:line report when a link is broken. Runs without network and
// without bun install (node stdlib only), so CI can run it as a bare
// step.
//
// Why: PR #38 (external contributor Aws-Abdulsattar) fixed five broken
// relative links in docs/dev/features/ - docs had cited ../../src/ paths
// that resolved to docs/src/. Nothing failed CI when a link broke; this
// guard makes that class a merge blocker. The idea is theirs.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

// Links whose target resolves outside the repo root point at other
// checkouts (the sibling opencode repo is the case the desk flagged) and
// are skipped, not checked. No such links exist in the tree today; the
// list documents the policy for future editors. Add a RegExp here only
// when a doc legitimately cites another repository by relative path.
const SKIP_TARGET_PATTERNS: RegExp[] = [];

export interface BrokenLink {
  file: string;
  line: number;
  target: string;
  reason: string;
}

export interface LinkReport {
  broken: BrokenLink[];
  filesChecked: number;
  linksChecked: number;
}

// GitHub slugger rules, pinned by tests/linkguard.test.ts: lowercase,
// spaces to hyphens, punctuation stripped, diacritics preserved (GitHub
// keeps "## Café" as #café - see github-slugger). Repeated headings get
// -1, -2 suffixes in document order.
export function githubSlug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\-_ ]/gu, "")
    .replace(/ /g, "-");
}

function headingSlugs(src: string): Set<string> {
  const counts = new Map<string, number>();
  const slugs = new Set<string>();
  for (const line of src.split("\n")) {
    const m = line.match(/^#{1,6}\s+(.+?)\s*#*\s*$/);
    if (!m) continue;
    const base = githubSlug(m[1]);
    if (base === "") continue;
    const n = counts.get(base) ?? 0;
    counts.set(base, n + 1);
    slugs.add(n === 0 ? base : `${base}-${n}`);
  }
  return slugs;
}

export interface ParsedLink {
  target: string;
  line: number;
}

// Extract link targets with their line numbers. Skips fenced code blocks
// (``` fences, 3+ backticks) and inline code spans so markdown examples
// are never checked. Handles inline links (including images) and
// reference-style uses plus their definitions.
export function parseLinks(src: string): ParsedLink[] {
  const links: ParsedLink[] = [];
  const definitions = new Map<string, string>();
  const uses: { text: string; label: string; line: number }[] = [];

  let inFence = false;
  src.split("\n").forEach((rawLine, i) => {
    const line = i + 1;
    if (/^\s*(```|~~~)/.test(rawLine)) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;
    // Inline code spans first: a backticked example is not a live link.
    const stripped = rawLine.replace(/`[^`]*`/g, "");

    // Reference-style definitions: [label]: target
    for (const m of stripped.matchAll(/^\s*!?\[([^\]]+)\]:\s*(\S+)\s*$/gm)) {
      definitions.set(m[1].toLowerCase(), m[2]);
    }

    // Inline links and images: [text](target) / ![alt](target). The
    // target may be angle-bracket-wrapped (allowed to contain spaces);
    // autolinks (<https://...>) never match this shape.
    for (const m of stripped.matchAll(
      /!?\[[^\]]*\]\((<[^>]*>|[^)\s]+)(?:\s+"[^"]*")?\)/g,
    )) {
      links.push({ target: m[1], line });
    }

    // Reference-style uses: [text][label]
    for (const m of stripped.matchAll(/!?\[([^\]]*)\]\[([^\]]+)\]/g)) {
      uses.push({ text: m[1], label: m[2].toLowerCase(), line });
    }
  });

  for (const use of uses) {
    const target = definitions.get(use.label);
    links.push({
      target: target ?? `\x00undef:${use.label || use.text}`,
      line: use.line,
    });
  }
  return links;
}

function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// Classify one link and return a reason string when it is broken, null
// when it is fine or out of scope (external, cross-repo).
export function checkLink(
  target: string,
  file: string,
  root: string,
  slugCache: Map<string, Set<string>>,
): string | null {
  if (target.startsWith("\x00undef:")) {
    return `no reference-style definition for "${target.slice(7)}"`;
  }
  if (/^(https?:|mailto:)/i.test(target)) return null;
  if (SKIP_TARGET_PATTERNS.some((p) => p.test(target))) return null;

  const unwrapped = /^<.*>$/.test(target) ? target.slice(1, -1) : target;
  const hash = unwrapped.indexOf("#");
  const rawPath = hash === -1 ? unwrapped : unwrapped.slice(0, hash);
  const rawAnchor = hash === -1 ? null : unwrapped.slice(hash + 1);
  const path = decode(rawPath);

  const abs = path === "" ? resolve(file) : resolve(dirname(file), path);
  if (!abs.startsWith(root + "/") && abs !== root) return null; // cross-repo: another checkout
  if (!existsSync(abs)) return `target not found: ${path || "(this file)"}`;

  if (rawAnchor !== null) {
    const slugs =
      slugCache.get(abs) ??
      (statSync(abs).isFile() && abs.endsWith(".md")
        ? headingSlugs(readFileSync(abs, "utf8"))
        : new Set<string>());
    slugCache.set(abs, slugs);
    const anchor = decode(rawAnchor);
    if (!slugs.has(anchor)) {
      return `anchor #${anchor} not found in ${relative(root, abs) || "this file"}`;
    }
  }
  return null;
}

// Walk README.md + docs/**/*.md under root and check every link.
export function checkTree(root: string): LinkReport {
  const files: string[] = [];
  const readme = join(root, "README.md");
  if (existsSync(readme)) files.push(readme);
  const docs = join(root, "docs");
  if (existsSync(docs)) {
    (function walk(dir: string) {
      for (const e of readdirSync(dir).sort()) {
        const p = join(dir, e);
        if (statSync(p).isDirectory()) walk(p);
        else if (e.endsWith(".md")) files.push(p);
      }
    })(docs);
  }

  const report: LinkReport = { broken: [], filesChecked: files.length, linksChecked: 0 };
  const slugCache = new Map<string, Set<string>>();
  for (const file of files) {
    for (const { target, line } of parseLinks(readFileSync(file, "utf8"))) {
      report.linksChecked++;
      const reason = checkLink(target, file, root, slugCache);
      if (reason !== null) {
        report.broken.push({ file: relative(root, file), line, target, reason });
      }
    }
  }
  return report;
}

function main() {
  const root = resolve(import.meta.dir, "..");
  const report = checkTree(root);
  for (const b of report.broken) {
    console.log(`${b.file}:${b.line}: [${b.target}] ${b.reason}`);
  }
  console.log(
    `linkguard: ${report.linksChecked} links in ${report.filesChecked} files, ` +
      `${report.broken.length} broken`,
  );
  process.exit(report.broken.length === 0 ? 0 : 1);
}

if (import.meta.main) main();
