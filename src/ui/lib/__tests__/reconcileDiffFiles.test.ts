import { describe, expect, it } from "vitest";
import { parsePatchFiles } from "@pierre/diffs";
import { reconcileDiffFiles } from "../reconcileDiffFiles";

const patch = (text: string) =>
  parsePatchFiles(
    `diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-const n = 0\n+${text}\n`,
  )[0].files[0];

describe("reconcileDiffFiles", () => {
  it("reuses identical parsed files and their cache key", () => {
    const [first] = reconcileDiffFiles([], [patch("const n = 1")]);
    const second = patch("const n = 1");
    const [result] = reconcileDiffFiles([first], [second]);
    expect(result).toBe(first);
    expect(result.cacheKey).toBe(first.cacheKey);
  });

  it("replaces same-count files when text changes", () => {
    const [previous] = reconcileDiffFiles([], [patch("const n = 1")]);
    const incoming = patch("const n = 2");
    const [result] = reconcileDiffFiles([previous], [incoming]);
    expect(result).not.toBe(previous);
    expect(result).toBe(incoming);
    expect(result.cacheKey).not.toBe(previous.cacheKey);
    expect(JSON.stringify(result)).toContain("const n = 2");
  });

  it("replaces a file when prevName changes", () => {
    const previous = patch("const n = 1");
    const incoming = patch("const n = 1");
    previous.prevName = "old.ts";
    incoming.prevName = "new.ts";
    const [result] = reconcileDiffFiles([previous], [incoming]);
    expect(result).not.toBe(previous);
    expect(result.cacheKey).not.toBe(previous.cacheKey);
  });

  it("omits removed files", () => {
    const kept = patch("const n = 1");
    expect(reconcileDiffFiles([kept], [])).toEqual([]);
  });

  it("reuses identical files even when cacheKey differs and detects hunk metadata changes", () => {
    const [first] = reconcileDiffFiles([], [patch("const n = 1")]);
    const incoming = patch("const n = 1");
    incoming.cacheKey = "different-key";
    expect(reconcileDiffFiles([first], [incoming])[0]).toBe(first);

    const changedHunk = patch("const n = 1");
    changedHunk.hunks[0].hunkContext = "function foo()";
    const [replaced] = reconcileDiffFiles([first], [changedHunk]);
    expect(replaced).not.toBe(first);
    expect(replaced).toBe(changedHunk);
    expect(replaced.cacheKey).not.toBe(first.cacheKey);
  });

  it("detects type, isPartial, and unifiedDiff changes", () => {
    const [first] = reconcileDiffFiles([], [patch("const n = 1")]);

    const partial = patch("const n = 1");
    partial.isPartial = !first.isPartial;
    expect(reconcileDiffFiles([first], [partial])[0]).not.toBe(first);

    const changedType = patch("const n = 1");
    changedType.type = "new";
    expect(reconcileDiffFiles([first], [changedType])[0]).not.toBe(first);

    const withUnified = Object.assign(patch("const n = 1"), { unifiedDiff: "a" });
    expect(reconcileDiffFiles([first], [withUnified])[0]).not.toBe(first);
  });
});
