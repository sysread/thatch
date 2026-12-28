import { describe, test, expect } from "bun:test";
import { parseGitUrl, storeResolutionNotice, type RepoDetection } from "../src/git";

describe("parseGitUrl", () => {
  test("SSH shorthand: git@github.com:owner/repo.git", () => {
    expect(parseGitUrl("git@github.com:anomalyco/thatch.git")).toBe("anomalyco/thatch");
  });

  test("SSH shorthand without .git suffix", () => {
    expect(parseGitUrl("git@github.com:anomalyco/thatch")).toBe("anomalyco/thatch");
  });

  test("HTTPS URL", () => {
    expect(parseGitUrl("https://github.com/anomalyco/thatch.git")).toBe("anomalyco/thatch");
  });

  test("HTTPS URL without .git", () => {
    expect(parseGitUrl("https://github.com/anomalyco/thatch")).toBe("anomalyco/thatch");
  });

  test("HTTP URL", () => {
    expect(parseGitUrl("http://github.com/anomalyco/thatch.git")).toBe("anomalyco/thatch");
  });

  test("SSH full URL: ssh://git@github.com/owner/repo.git", () => {
    expect(parseGitUrl("ssh://git@github.com/anomalyco/thatch.git")).toBe("anomalyco/thatch");
  });

  test("Git protocol: git://github.com/owner/repo.git", () => {
    expect(parseGitUrl("git://github.com/anomalyco/thatch.git")).toBe("anomalyco/thatch");
  });

  test("GitLab HTTPS", () => {
    expect(parseGitUrl("https://gitlab.com/anomalyco/thatch.git")).toBe("anomalyco/thatch");
  });

  test("self-hosted GitLab", () => {
    expect(parseGitUrl("git@gitlab.internal:team/project.git")).toBe("team/project");
  });

  test("returns null for unknown format", () => {
    expect(parseGitUrl("not-a-url")).toBeNull();
  });

  test("returns null for empty string", () => {
    expect(parseGitUrl("")).toBeNull();
  });

  test("handles repo names with hyphens and dots", () => {
    expect(parseGitUrl("git@github.com:my-org/my-repo.name.git")).toBe("my-org/my-repo.name");
  });

  test("handles trailing whitespace", () => {
    expect(parseGitUrl("  git@github.com:owner/repo.git  ")).toBe("owner/repo");
  });
});

describe("storeResolutionNotice", () => {
  const dir = "/some/project";

  test("remote resolves to null - the healthy path produces no notice", () => {
    expect(storeResolutionNotice({ slug: "acme/widgets", method: "remote" }, dir)).toBeNull();
  });

  test("checkout-basename names the origin remote, not the directory", () => {
    const notice = storeResolutionNotice({ slug: "widgets", method: "checkout-basename" }, dir) as string;
    expect(notice).toBe(`could not read an owner/repo name from the origin remote; using the directory-derived store "widgets"`);
    expect(notice).not.toContain("[thatch]");
  });

  test("directory-basename stays neutral about the cause (git may be missing, not just absent)", () => {
    const notice = storeResolutionNotice({ slug: "project", method: "directory-basename" }, dir) as string;
    expect(notice).toBe(`could not derive a project name from git for ${dir}; using the directory-derived store "project"`);
    expect(notice).not.toContain("not a git repo");
  });

  test("cache names the recovery source and the dead directory", () => {
    expect(storeResolutionNotice({ slug: "acme/widgets", method: "cache" }, dir)).toBe(
      `project directory ${dir} no longer exists; store "acme/widgets" recovered from the repo_paths cache`,
    );
  });

  test("unknown owns the global-store mapping in its wording", () => {
    const d: RepoDetection = { slug: "unknown", method: "unknown" };
    expect(storeResolutionNotice(d, dir)).toBe(`could not identify a project for ${dir}; using the global store`);
  });
});
