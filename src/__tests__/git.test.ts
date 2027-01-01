// @vitest-environment node
import { describe, it, expect, beforeEach, vi } from "vitest";

const mockExecFileSync = vi.fn();
const mockExecFile = vi.fn();
const mockReadFileSync = vi.fn();
const mockIsSafePath = vi.fn();
const mockParseEditorConfig = vi.fn();
const mockParseFromFilesSync = vi.fn();
const mockToSafeRelativePath = vi.fn((filePath) =>
  mockIsSafePath(filePath) ? filePath : null,
);

type BufferExecCallback = (
  error: Error | null,
  result?: { stdout: Buffer; stderr: Buffer },
) => void;

const mockNativeRead = vi.hoisted(() => vi.fn());
const mockNativeClose = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: mockExecFileSync, execFile: mockExecFile };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readFileSync: mockReadFileSync };
});

vi.mock("../lib/path.js", () => ({
  isSafePath: mockIsSafePath,
  toSafeRelativePath: mockToSafeRelativePath,
  toSafeLiteralRelativePath: mockToSafeRelativePath,
}));
// Keep real error semantics without starting a filesystem helper.
vi.mock("../lib/native-fs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/native-fs.js")>();
  return {
    ...actual,
    getNativeRepositoryFs: () => ({ read: mockNativeRead }),
    closeNativeRepositoryFs: mockNativeClose,
  };
});
vi.mock("editorconfig", () => ({
  parseSync: mockParseEditorConfig,
  parseFromFilesSync: mockParseFromFilesSync,
}));

describe("git", () => {
  it.each(["rev-list", "log"])("propagates show %s failure instead of presenting an empty review", async (stage) => {
    mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: unknown, cb: any) => {
      if (args[0] === stage) cb(new Error("source read failed"));
      else cb(null, { stdout: "1111111111111111111111111111111111111111\n", stderr: "" });
    });
    const { getShowDiff } = await import("../lib/git.js");
    try {
      await expect(getShowDiff(["HEAD"])).rejects.toThrow("source read failed");
    } finally { mockExecFile.mockReset(); }
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    mockExecFileSync.mockReset();
    mockExecFile.mockReset();
    mockReadFileSync.mockReset();
    mockNativeRead.mockReset();
    const { _resetRepoRootCache } = await import("../lib/git.js");
    _resetRepoRootCache();
  });

  describe("isImageFile", () => {
    it("returns true for common image extensions", async () => {
      const { isImageFile } = await import("../lib/git.js");
      for (const ext of [
        "png",
        "jpg",
        "jpeg",
        "gif",
        "webp",
        "svg",
        "ico",
        "bmp",
        "avif",
      ]) {
        expect(isImageFile(`file.${ext}`)).toBe(true);
      }
    });

    it("handles uppercase extensions", async () => {
      const { isImageFile } = await import("../lib/git.js");
      expect(isImageFile("photo.PNG")).toBe(true);
      expect(isImageFile("photo.JPG")).toBe(true);
    });

    it("returns false for non-image extensions", async () => {
      const { isImageFile } = await import("../lib/git.js");
      for (const ext of ["ts", "jsx", "css", "md", "txt", "json"]) {
        expect(isImageFile(`file.${ext}`)).toBe(false);
      }
    });

    it("returns false for files without extension", async () => {
      const { isImageFile } = await import("../lib/git.js");
      expect(isImageFile("Makefile")).toBe(false);
    });
  });

  describe("isGitRepo", () => {
    it("returns true when execFileSync succeeds", async () => {
      mockExecFileSync.mockReturnValue(Buffer.from(""));
      const { isGitRepo } = await import("../lib/git.js");
      expect(isGitRepo()).toBe(true);
    });

    it("returns false when execFileSync throws", async () => {
      mockExecFileSync.mockImplementation(() => {
        throw new Error("not a repo");
      });
      const { isGitRepo } = await import("../lib/git.js");
      expect(isGitRepo()).toBe(false);
    });
  });

  describe("getRepoRoot", () => {
    it("returns trimmed root path", async () => {
      mockExecFileSync.mockReturnValue("/home/user/project\n");
      const { getRepoRoot } = await import("../lib/git.js");
      expect(getRepoRoot()).toBe("/home/user/project");
    });
  });

  describe("getRepoName", () => {
    it("returns basename", async () => {
      mockExecFileSync.mockReturnValue("/home/user/my-project\n");
      const { getRepoName } = await import("../lib/git.js");
      expect(getRepoName()).toBe("my-project");
    });
  });

  describe("getBranchName", () => {
    it("returns branch on success", async () => {
      mockExecFileSync.mockReturnValue("main\n");
      const { getBranchName } = await import("../lib/git.js");
      expect(getBranchName()).toBe("main");
    });

    it("returns empty string on error", async () => {
      mockReadFileSync.mockImplementation(() => {
        throw new Error("no head");
      });
      mockExecFileSync.mockImplementation((_cmd, args) => {
        if (args?.[0] === "rev-parse" && args?.[1] === "--show-toplevel") {
          return "/home/user/project\n";
        }
        throw new Error("error");
      });
      const { getBranchName } = await import("../lib/git.js");
      expect(getBranchName()).toBe("");
    });
  });

  describe("getCustomGitDiff", () => {
    it("forwards args with DIFF_FLAGS and repo cwd", async () => {
      mockExecFileSync.mockImplementation((_cmd, args) => {
        if (args?.[0] === "rev-parse" && args?.[1] === "--show-toplevel") {
          return "/repo\n";
        }
        return "output";
      });
      const { getCustomGitDiff } = await import("../lib/git.js");
      const result = getCustomGitDiff(["HEAD~3", "--", "*.ts"]);
      expect(result).toBe("output");
      expect(mockExecFileSync).toHaveBeenCalledWith(
        "git",
        [
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--no-color",
          "HEAD~3",
          "--",
          "*.ts",
        ],
        { cwd: "/repo", encoding: "utf-8", maxBuffer: 50 * 1024 * 1024 },
      );
    });
  });

  describe("getGitDiff", () => {
    it("returns unstaged + staged when both enabled", async () => {
      mockExecFileSync.mockImplementation((_cmd, args) => {
        if (args?.[0] === "rev-parse" && args?.[1] === "--show-toplevel") {
          return "/repo\n";
        }
        if (args?.includes("--staged")) return "staged\n";
        return "unstaged\n";
      });
      const { getGitDiff } = await import("../lib/git.js");
      expect(getGitDiff({ staged: true, untracked: false })).toBe(
        "unstaged\n\nstaged\n",
      );
    });

    it("skips empty staged section", async () => {
      mockExecFileSync.mockImplementation((_cmd, args) => {
        if (args?.[0] === "rev-parse" && args?.[1] === "--show-toplevel") {
          return "/repo\n";
        }
        if (args?.includes("--staged")) return "";
        return "unstaged\n";
      });
      const { getGitDiff } = await import("../lib/git.js");
      expect(getGitDiff({ staged: true, untracked: false })).toBe("unstaged\n");
    });

    it("returns only unstaged with no options", async () => {
      mockExecFileSync.mockImplementation((_cmd, args) => {
        if (args?.[0] === "rev-parse" && args?.[1] === "--show-toplevel") {
          return "/repo\n";
        }
        return "unstaged diff";
      });
      const { getGitDiff } = await import("../lib/git.js");
      expect(getGitDiff()).toBe("unstaged diff");
    });

    it("skips unstaged diff when unstaged is false and forwards modifierArgs", async () => {
      mockExecFileSync.mockImplementation((_cmd, args) => {
        if (args?.[0] === "rev-parse" && args?.[1] === "--show-toplevel") {
          return "/repo\n";
        }
        return "staged-only\n";
      });
      const { getGitDiff } = await import("../lib/git.js");
      expect(
        getGitDiff({
          unstaged: false,
          staged: true,
          modifierArgs: ["--ignore-all-space", "--unified=5"],
        }),
      ).toBe("staged-only\n");
      const diffCalls = mockExecFileSync.mock.calls.filter(
        (call) => call[1]?.[0] === "diff",
      );
      expect(diffCalls).toHaveLength(1);
      expect(diffCalls[0][1]).toEqual([
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--staged",
        "--ignore-all-space",
        "--unified=5",
      ]);
      expect(diffCalls[0][2]).toMatchObject({ cwd: "/repo" });
    });
  });

  describe("getGitDir and linked worktree metadata", () => {
    it("resolves --absolute-git-dir with repo cwd and invalidates metadata on loose ref change", async () => {
      mockExecFileSync.mockImplementation((_cmd, args) => {
        if (args?.[0] === "rev-parse" && args?.[1] === "--show-toplevel") {
          return "/worktree\n";
        }
        if (args?.[0] === "rev-parse" && args?.[1] === "--absolute-git-dir") {
          return "/main/.git/worktrees/wt1\n";
        }
        if (args?.[0] === "rev-parse" && args?.[1] === "--abbrev-ref") {
          return "feature/wt\n";
        }
        return "";
      });
      let refCommit = "aaa";
      mockReadFileSync.mockImplementation((p: string) => {
        if (p === "/main/.git/worktrees/wt1/HEAD") return "ref: refs/heads/feature/wt\n";
        if (p === "/main/.git/worktrees/wt1/refs/heads/feature/wt") return `${refCommit}\n`;
        throw new Error(`unexpected read: ${p}`);
      });
      const { getGitDir, getRepoMetadata, _resetRepoRootCache } = await import("../lib/git.js");
      expect(getGitDir()).toBe("/main/.git/worktrees/wt1");
      expect(getRepoMetadata()).toEqual({ repoName: "worktree", branch: "feature/wt" });
      expect(getRepoMetadata()).toEqual({ repoName: "worktree", branch: "feature/wt" });
      const abbrevCalls = () =>
        mockExecFileSync.mock.calls.filter((call) => call[1]?.[1] === "--abbrev-ref").length;
      expect(abbrevCalls()).toBe(1);
      // Updating the loose ref invalidates cachedRepoMetadata.
      refCommit = "bbb";
      getRepoMetadata();
      expect(abbrevCalls()).toBe(2);
      _resetRepoRootCache();
    });

    it("skips metadata caching when git dir lookup fails", async () => {
      let branch = "branch-a";
      mockExecFileSync.mockImplementation((_cmd, args) => {
        if (args?.[0] === "rev-parse" && args?.[1] === "--show-toplevel") {
          return "/repo\n";
        }
        if (args?.[0] === "rev-parse" && args?.[1] === "--absolute-git-dir") {
          throw new Error("no git dir");
        }
        if (args?.[0] === "rev-parse" && args?.[1] === "--abbrev-ref") {
          return `${branch}\n`;
        }
        return "";
      });
      const { getRepoMetadata } = await import("../lib/git.js");
      expect(getRepoMetadata().branch).toBe("branch-a");
      branch = "branch-b";
      expect(getRepoMetadata().branch).toBe("branch-b");
    });

    it("reads MERGE_HEAD from getGitDir() for linked worktrees", async () => {
      mockExecFileSync.mockImplementation((_cmd, args) => {
        if (args?.[0] === "rev-parse" && args?.[1] === "--show-toplevel") {
          return "/worktree\n";
        }
        if (args?.[0] === "rev-parse" && args?.[1] === "--absolute-git-dir") {
          return "/main/.git/worktrees/wt1\n";
        }
        return "";
      });
      mockReadFileSync.mockImplementation((p: string) => {
        if (p === "/main/.git/worktrees/wt1/MERGE_HEAD") return "deadbeef\n";
        throw new Error("missing");
      });
      const { getMergeStatus } = await import("../lib/git.js");
      expect(getMergeStatus()).toEqual({ inMerge: true, conflicts: [] });
    });
  });

  describe("getTabSizeForFiles", () => {
    it("does not walk EditorConfig through Node fs", async () => {
      const { getTabSizeForFiles } = await import("../lib/git.js");
      expect(getTabSizeForFiles(["src/index.ts"])).toEqual({});
      expect(mockParseEditorConfig).not.toHaveBeenCalled();
    });
  });

  describe("getTabSizeForFilesAsync", () => {
    it("parses EditorConfig from capability-read bytes", async () => {
      mockExecFileSync.mockReturnValue("/repo\n");
      mockIsSafePath.mockReturnValue(true);
      mockNativeRead.mockResolvedValue({
        bytes: Buffer.from("[*]\ntab_width = 2\n"),
        sha256: "a".repeat(64),
      });
      mockParseFromFilesSync.mockReturnValue({ tab_width: 2 });
      const { getTabSizeForFilesAsync } = await import("../lib/git.js");
      expect(await getTabSizeForFilesAsync(["src/index.ts"])).toEqual({
        "src/index.ts": 2,
      });
      expect(mockNativeRead).toHaveBeenCalled();
      expect(mockParseFromFilesSync).toHaveBeenCalled();
    });

    it("falls back to indent_size", async () => {
      mockExecFileSync.mockReturnValue("/repo\n");
      mockIsSafePath.mockReturnValue(true);
      mockNativeRead.mockResolvedValue({
        bytes: Buffer.from("[*]\nindent_size = 4\n"),
        sha256: "a".repeat(64),
      });
      mockParseFromFilesSync.mockReturnValue({ indent_size: 4 });
      const { getTabSizeForFilesAsync } = await import("../lib/git.js");
      expect(await getTabSizeForFilesAsync(["src/index.ts"])).toEqual({
        "src/index.ts": 4,
      });
    });

    it("skips files when EditorConfig parse throws", async () => {
      mockExecFileSync.mockReturnValue("/repo\n");
      mockIsSafePath.mockReturnValue(true);
      mockNativeRead.mockResolvedValue({
        bytes: Buffer.from("[*]\ntab_width = 2\n"),
        sha256: "a".repeat(64),
      });
      mockParseFromFilesSync.mockImplementation(() => {
        throw new Error("fail");
      });
      const { getTabSizeForFilesAsync } = await import("../lib/git.js");
      expect(await getTabSizeForFilesAsync(["src/index.ts"])).toEqual({});
    });

    it("does not cache transient NativeFsError failures and supports clearTabSizeCache", async () => {
      mockExecFileSync.mockReturnValue("/repo\n");
      mockIsSafePath.mockReturnValue(true);
      const { NativeFsError } = await import("../lib/native-fs.js");
      mockNativeRead.mockRejectedValueOnce(new NativeFsError("unavailable"));
      const { getTabSizeForFilesAsync, clearTabSizeCache } = await import("../lib/git.js");
      expect(await getTabSizeForFilesAsync(["src/index.ts"])).toEqual({});

      mockNativeRead.mockResolvedValue({
        bytes: Buffer.from("[*]\ntab_width = 2\n"),
        sha256: "a".repeat(64),
      });
      mockParseFromFilesSync.mockReturnValue({ tab_width: 2 });
      expect(await getTabSizeForFilesAsync(["src/index.ts"])).toEqual({
        "src/index.ts": 2,
      });

      mockParseFromFilesSync.mockReturnValue({ tab_width: 4 });
      expect(await getTabSizeForFilesAsync(["src/index.ts"])).toEqual({
        "src/index.ts": 2,
      });
      clearTabSizeCache();
      expect(await getTabSizeForFilesAsync(["src/index.ts"])).toEqual({
        "src/index.ts": 4,
      });
    });
  });

  describe("getUntrackedFilePaths", () => {
    it("splits output on NUL, not newline", async () => {
      mockExecFileSync.mockReturnValue("a.ts\0b.ts\0");
      const { getUntrackedFilePaths } = await import("../lib/git.js");
      expect(getUntrackedFilePaths()).toEqual(["a.ts", "b.ts"]);
    });

    it("preserves newlines inside a filename", async () => {
      mockExecFileSync.mockReturnValue("foo\nbar.ts\0");
      const { getUntrackedFilePaths } = await import("../lib/git.js");
      expect(getUntrackedFilePaths()).toEqual(["foo\nbar.ts"]);
    });

    it("returns empty array for empty output", async () => {
      mockExecFileSync.mockReturnValue("");
      const { getUntrackedFilePaths } = await import("../lib/git.js");
      expect(getUntrackedFilePaths()).toEqual([]);
    });
  });

  describe("getGitDiffAsync", () => {
    function installGitExec(options: {
      diff?: string;
      staged?: string;
      lsFilesZ?: string;
      failDiff?: boolean;
      failLsFiles?: boolean;
    }) {
      mockExecFile.mockImplementation(
        (_cmd: string, args: string[] | undefined, _opts: unknown, cb: any) => {
          const a = args ?? [];
          if (options.failDiff && a[0] === "diff" && !a.includes("--staged")) {
            cb(new Error("diff failed"));
            return;
          }
          if (options.failLsFiles && a[0] === "ls-files") {
            cb(new Error("ls-files failed"));
            return;
          }
          let stdout = "";
          if (a[0] === "diff" && a.includes("--staged")) {
            stdout = options.staged ?? "";
          } else if (a[0] === "diff") {
            stdout = options.diff ?? "";
          } else if (a[0] === "ls-files") {
            stdout = options.lsFilesZ ?? "";
          }
          cb(null, { stdout, stderr: "" });
        },
      );
    }

    it("keeps tracked diffs when a symlink untracked file is denied", async () => {
      mockExecFileSync.mockReturnValue("/repo\n");
      mockIsSafePath.mockReturnValue(true);
      installGitExec({
        diff: "unstaged-diff\n",
        lsFilesZ: "ok.ts\0link.ts\0",
      });
      const { NativeFsError } = await import("../lib/native-fs.js");
      mockNativeRead.mockImplementation(async (rel: string) => {
        if (rel === "link.ts") throw new NativeFsError("denied");
        return { bytes: Buffer.from("ok\n"), sha256: "a".repeat(64) };
      });
      const { getGitDiffAsync } = await import("../lib/git.js");
      const result = await getGitDiffAsync({ untracked: true });
      expect(result.patch).toContain("unstaged-diff");
      expect(result.patch).toContain("diff --git a/ok.ts b/ok.ts");
      expect(result.patch).not.toContain("link.ts");
      expect(result.omittedUntracked).toEqual(["link.ts"]);
      expect(mockReadFileSync).not.toHaveBeenCalled();
    });

    it("omits remaining untracked files when the helper is unavailable", async () => {
      mockExecFileSync.mockReturnValue("/repo\n");
      mockIsSafePath.mockReturnValue(true);
      installGitExec({
        diff: "unstaged-diff\n",
        lsFilesZ: "a.ts\0b.ts\0",
      });
      const { NativeFsError } = await import("../lib/native-fs.js");
      mockNativeRead.mockRejectedValue(new NativeFsError("unavailable"));
      const { getGitDiffAsync } = await import("../lib/git.js");
      const result = await getGitDiffAsync({ untracked: true });
      expect(result.patch).toBe("unstaged-diff\n");
      expect(result.omittedUntracked).toEqual(["a.ts", "b.ts"]);
      expect(mockNativeRead).toHaveBeenCalledTimes(1);
    });

    it("marks listing failure without dropping tracked diffs", async () => {
      mockExecFileSync.mockReturnValue("/repo\n");
      installGitExec({ diff: "unstaged-diff\n", failLsFiles: true });
      const { getGitDiffAsync } = await import("../lib/git.js");
      const result = await getGitDiffAsync({ untracked: true });
      expect(result.patch).toBe("unstaged-diff\n");
      expect(result.omittedUntracked).toEqual([]);
      expect(result.untrackedListingFailed).toBe(true);
    });

    it("synthesizes untracked files whose names contain a newline", async () => {
      mockExecFileSync.mockReturnValue("/repo\n");
      mockIsSafePath.mockReturnValue(true);
      installGitExec({
        diff: "",
        lsFilesZ: "foo\nbar.ts\0",
      });
      mockNativeRead.mockResolvedValue({
        bytes: Buffer.from("x\n"),
        sha256: "a".repeat(64),
      });
      const { getGitDiffAsync } = await import("../lib/git.js");
      const result = await getGitDiffAsync({ untracked: true });
      expect(result.omittedUntracked).toEqual([]);
      const { buildAgentDiffIndex } = await import("../lib/agent-diff-index.js");
      const index = buildAgentDiffIndex(result.patch);
      expect(index.files.map((file) => file.newPath)).toEqual(["foo\nbar.ts"]);
      expect(index.files[0].additions).toBe(1);
      expect(mockNativeRead).toHaveBeenCalledWith("foo\nbar.ts");
    });

    it.each([
      ["", 0, false], ["one\n", 1, false], ["one", 1, true], ["one\r\ntwo\r\n", 2, false],
    ])("preserves untracked line counts and final-newline state for %j", async (content, lines, noNewline) => {
      mockExecFileSync.mockReturnValue("/repo\n");
      mockIsSafePath.mockReturnValue(true);
      installGitExec({ lsFilesZ: "new.ts\0" });
      mockNativeRead.mockResolvedValue({ bytes: Buffer.from(content), sha256: "a".repeat(64) });
      const { getGitDiffAsync } = await import("../lib/git.js");
      const { buildAgentDiffIndex } = await import("../lib/agent-diff-index.js");
      const result = await getGitDiffAsync({ untracked: true });
      const index = buildAgentDiffIndex(result.patch);
      expect(index.files[0].additions).toBe(lines);
      expect(index.files[0].rows.some((row) => row.type === "noNewline")).toBe(noNewline);
      if (content.includes("\r\n")) expect(result.patch).toContain("+one\r\n+two\r\n");
    });

    it("reads a literal percent path without URL-decoding", async () => {
      mockExecFileSync.mockReturnValue("/repo\n");
      mockIsSafePath.mockReturnValue(true);
      installGitExec({
        diff: "",
        lsFilesZ: "weird%2fname.ts\0",
      });
      mockNativeRead.mockResolvedValue({
        bytes: Buffer.from("x\n"),
        sha256: "a".repeat(64),
      });
      const { getGitDiffAsync } = await import("../lib/git.js");
      const result = await getGitDiffAsync({ untracked: true });
      expect(result.omittedUntracked).toEqual([]);
      expect(mockNativeRead).toHaveBeenCalledWith("weird%2fname.ts");
    });

    it("distinguishes untracked binary bytes without inventing a Git blob identity", async () => {
      mockExecFileSync.mockReturnValue("/repo\n");
      mockIsSafePath.mockReturnValue(true);
      installGitExec({ diff: "", lsFilesZ: "raw.bin\0" });
      const { getGitDiffAsync } = await import("../lib/git.js");
      const { buildAgentDiffIndex } = await import("../lib/agent-diff-index.js");
      const files = [];
      for (const bytes of [Buffer.from([0, 1]), Buffer.from([0, 2]), Buffer.from([0xff, 0xfe])]) {
        mockNativeRead.mockResolvedValue({ bytes, sha256: "a".repeat(64) });
        const { patch } = await getGitDiffAsync({ untracked: true });
        files.push(buildAgentDiffIndex(patch).files[0]);
      }
      expect(new Set(files.map((file) => file.metadata.sourceBytesSha256)).size).toBe(3);
      expect(new Set(files.map((file) => file.metadata.patchDigest)).size).toBe(3);
      for (const file of files) {
        expect(file.isBinary).toBe(true);
        expect(file.metadata).toMatchObject({ synthetic: true, oldBlob: null, newBlob: null, oldMode: null, newMode: null });
        expect(file.metadata.sourceBytesSha256).toMatch(/^[a-f0-9]{64}$/);
      }
    });

    it("propagates tracked git-diff failures instead of an empty patch", async () => {
      installGitExec({ failDiff: true });
      const { getGitDiffAsync } = await import("../lib/git.js");
      await expect(getGitDiffAsync()).rejects.toThrow("diff failed");
    });

    it("supports unstaged: false and forwards modifierArgs to staged diff", async () => {
      mockExecFileSync.mockReturnValue("/repo\n");
      installGitExec({ diff: "should-not-run\n", staged: "staged-patch\n" });
      const { getGitDiffAsync } = await import("../lib/git.js");
      const result = await getGitDiffAsync({
        unstaged: false,
        staged: true,
        untracked: false,
        modifierArgs: ["-w", "--unified=8"],
      });
      expect(result.patch).toBe("staged-patch\n");
      expect(result.layers).toEqual([{ kind: "staged", patch: "staged-patch\n" }]);
      expect(mockExecFile).toHaveBeenCalledTimes(1);
      expect(mockExecFile.mock.calls[0][1]).toEqual([
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--staged",
        "-w",
        "--unified=8",
      ]);
      expect(mockExecFile.mock.calls[0][2]).toMatchObject({ cwd: "/repo" });
    });
  });

  describe("listRepoFiles", () => {
    it("splits tracked and untracked paths on NUL", async () => {
      mockExecFileSync.mockImplementation((_cmd, args) => {
        if (args?.[0] === "rev-parse" && args?.[1] === "--show-toplevel") {
          return "/repo\n";
        }
        if (args?.includes("--others")) return "new.ts\0";
        return "a.ts\0foo\nbar.ts\0";
      });
      const { listRepoFiles } = await import("../lib/git.js");
      expect(listRepoFiles()).toEqual(["a.ts", "foo\nbar.ts", "new.ts"]);
    });
  });

  describe("getFileContent", () => {
    it("rejects with invalid-path code for unsafe path", async () => {
      mockIsSafePath.mockReturnValue(false);
      mockExecFileSync.mockReturnValue("/repo\n");
      const { getFileContent } = await import("../lib/git.js");
      await expect(
        getFileContent("../etc/passwd", "new"),
      ).rejects.toMatchObject({ code: "invalid-path" });
    });

    it("reads new content through the capability-backed native fs", async () => {
      mockIsSafePath.mockReturnValue(true);
      mockExecFileSync.mockReturnValue("/repo\n");
      mockNativeRead.mockResolvedValue({
        bytes: Buffer.from("file"),
        sha256:
          "3b9c358f36f0a31b6ad3e14f309c7cf198ac9246e8316f9ce543d5b19ac02b80",
      });
      const { getFileContent } = await import("../lib/git.js");
      expect(await getFileContent("src/index.ts", "new")).toEqual(
        Buffer.from("file"),
      );
      expect(mockNativeRead).toHaveBeenCalledWith("src/index.ts");
      expect(mockReadFileSync).not.toHaveBeenCalled();
    });

    it("returns null when native read reports not-found", async () => {
      mockIsSafePath.mockReturnValue(true);
      mockExecFileSync.mockReturnValue("/repo\n");
      const { NativeFsError } = await import("../lib/native-fs.js");
      mockNativeRead.mockRejectedValue(new NativeFsError("not-found"));
      const { getFileContent } = await import("../lib/git.js");
      expect(await getFileContent("src/index.ts", "new")).toBeNull();
    });

    it("propagates native read denial instead of returning null", async () => {
      mockIsSafePath.mockReturnValue(true);
      mockExecFileSync.mockReturnValue("/repo\n");
      const { NativeFsError } = await import("../lib/native-fs.js");
      mockNativeRead.mockRejectedValue(new NativeFsError("denied"));
      const { getFileContent } = await import("../lib/git.js");
      await expect(getFileContent("src/index.ts", "new")).rejects.toMatchObject(
        { code: "denied", status: 403 },
      );
    });

    it("propagates native unavailability instead of returning null", async () => {
      mockIsSafePath.mockReturnValue(true);
      mockExecFileSync.mockReturnValue("/repo\n");
      const { NativeFsError } = await import("../lib/native-fs.js");
      mockNativeRead.mockRejectedValue(new NativeFsError("unavailable"));
      const { getFileContent } = await import("../lib/git.js");
      await expect(getFileContent("src/index.ts", "new")).rejects.toMatchObject(
        { code: "unavailable", status: 503 },
      );
    });

    it("reads old content from git via promisified execFile", async () => {
      mockIsSafePath.mockReturnValue(true);
      mockExecFileSync.mockReturnValue("/repo\n");
      // The generic promisify mock resolves a single callback result.
      mockExecFile.mockImplementationOnce(
        (
          _cmd: string,
          _args: string[] | undefined,
          _opts: unknown,
          cb: BufferExecCallback,
        ) => {
          cb(null, {
            stdout: Buffer.from("old content"),
            stderr: Buffer.alloc(0),
          });
        },
      );
      const { getFileContent } = await import("../lib/git.js");
      expect(await getFileContent("src/index.ts", "old")).toEqual(
        Buffer.from("old content"),
      );
      // Avoid printing exec options, which contain the inherited environment.
      expect(mockExecFile.mock.calls[0][0]).toBe("git");
      expect(mockExecFile.mock.calls[0][1]).toEqual([
        "show",
        "--no-textconv",
        ":src/index.ts",
      ]);
    });

    it("reads staged old content from HEAD", async () => {
      mockIsSafePath.mockReturnValue(true);
      mockExecFileSync.mockReturnValue("/repo\n");
      mockExecFile.mockImplementationOnce(
        (
          _cmd: string,
          _args: string[] | undefined,
          _opts: unknown,
          cb: BufferExecCallback,
        ) => {
          cb(null, {
            stdout: Buffer.from("staged-old"),
            stderr: Buffer.alloc(0),
          });
        },
      );
      const { getFileContent } = await import("../lib/git.js");
      expect(
        await getFileContent("src/index.ts", "old", { staged: true }),
      ).toEqual(Buffer.from("staged-old"));
      expect(mockExecFile.mock.calls[0][1]).toEqual([
        "show",
        "--no-textconv",
        "HEAD:src/index.ts",
      ]);
    });

    it("returns null when the old file lookup errors", async () => {
      mockIsSafePath.mockReturnValue(true);
      mockExecFileSync.mockReturnValue("/repo\n");
      mockExecFile.mockImplementationOnce(
        (
          _cmd: string,
          _args: string[] | undefined,
          _opts: unknown,
          cb: BufferExecCallback,
        ) => {
          cb(new Error("fatal: path does not exist"));
        },
      );
      const { getFileContent } = await import("../lib/git.js");
      expect(await getFileContent("newfile.ts", "old")).toBeNull();
    });

    it("resolves git merge-base for three-dot ranges on old version", async () => {
      mockIsSafePath.mockReturnValue(true);
      mockExecFileSync.mockReturnValue("/repo\n");
      const baseSha = "abcdef0123456789abcdef0123456789abcdef01";
      mockExecFile
        .mockImplementationOnce((_cmd, _args, _opts, cb: any) => {
          cb(null, { stdout: `${baseSha}\n`, stderr: "" });
        })
        .mockImplementationOnce((_cmd, _args, _opts, cb: BufferExecCallback) => {
          cb(null, { stdout: Buffer.from("base-content"), stderr: Buffer.alloc(0) });
        });
      const { getFileContent } = await import("../lib/git.js");
      expect(
        await getFileContent("src/a.ts", "old", { revisions: ["main...feature"] }),
      ).toEqual(Buffer.from("base-content"));
      expect(mockExecFile.mock.calls[0][1]).toEqual(["merge-base", "main", "feature"]);
      expect(mockExecFile.mock.calls[1][1]).toEqual([
        "show",
        "--no-textconv",
        `${baseSha}:src/a.ts`,
      ]);
    });

    it("uses scope.revision for per-commit showMode lookups", async () => {
      mockIsSafePath.mockReturnValue(true);
      mockExecFileSync.mockReturnValue("/repo\n");
      mockExecFile
        .mockImplementationOnce((_cmd, _args, _opts, cb: BufferExecCallback) => {
          cb(null, { stdout: Buffer.from("before"), stderr: Buffer.alloc(0) });
        })
        .mockImplementationOnce((_cmd, _args, _opts, cb: BufferExecCallback) => {
          cb(null, { stdout: Buffer.from("after"), stderr: Buffer.alloc(0) });
        });
      const { getFileContent } = await import("../lib/git.js");
      const scope = { showMode: true, showRevspecs: ["main..HEAD"], revision: "deadbeef" };
      expect(await getFileContent("src/a.ts", "old", scope)).toEqual(Buffer.from("before"));
      expect(await getFileContent("src/a.ts", "new", scope)).toEqual(Buffer.from("after"));
      expect(mockExecFile.mock.calls[0][1]).toEqual(["show", "--no-textconv", "deadbeef^:src/a.ts"]);
      expect(mockExecFile.mock.calls[1][1]).toEqual(["show", "--no-textconv", "deadbeef:src/a.ts"]);
    });

    it("rejects flag-like scope.revision values before invoking git show", async () => {
      mockIsSafePath.mockReturnValue(true);
      mockExecFileSync.mockReturnValue("/repo\n");
      const { getFileContent } = await import("../lib/git.js");
      await expect(
        getFileContent("src/a.ts", "new", {
          showMode: true,
          revision: "--output=/tmp/pwn",
        }),
      ).rejects.toMatchObject({ code: "invalid-request" });
      await expect(
        getFileContent("src/a.ts", "new", {
          showMode: true,
          revision: "--format=INJECTED",
        }),
      ).rejects.toMatchObject({ code: "invalid-request" });
      expect(mockExecFile).not.toHaveBeenCalled();
    });
  });

  describe("getProjectStorageDir", () => {
    it("shares the native storage override without changing repository identity", async () => {
      const { getProjectStorageDir } = await import("../lib/git.js");
      const previous = process.env.DIFFING_STORAGE_ROOT;
      try {
        delete process.env.DIFFING_STORAGE_ROOT;
        const original = getProjectStorageDir("/custom/path/some-repo");
        process.env.DIFFING_STORAGE_ROOT = "/isolated/reviews";
        expect(getProjectStorageDir("/custom/path/some-repo")).toBe(`/isolated/reviews/${original.split("/").at(-1)}`);
      } finally {
        if (previous === undefined) delete process.env.DIFFING_STORAGE_ROOT;
        else process.env.DIFFING_STORAGE_ROOT = previous;
      }
    });
    it("returns correct path format under homedir", async () => {
      mockExecFileSync.mockReturnValue("/Users/user/projects/my-repo\n");
      const { getProjectStorageDir } = await import("../lib/git.js");
      const dir = getProjectStorageDir();
      expect(dir).toContain(".diffing");
      expect(dir).toContain("my-repo-");
    });

    it("respects customRepoRoot when provided", async () => {
      const { getProjectStorageDir } = await import("../lib/git.js");
      const dir = getProjectStorageDir("/custom/path/some-repo");
      expect(dir).toContain(".diffing");
      expect(dir).toContain("some-repo-");
    });
  });

  describe("getFilePatch — source-byte line handling", () => {
    function mockUntrackedFile(file: string) {
      mockExecFileSync.mockImplementation((_cmd, args) => {
        if (args?.[0] === "rev-parse" && args?.[1] === "--show-toplevel") {
          return "/repo\n";
        }
        if (args?.[0] === "diff") return "";
        if (args?.[0] === "ls-files" && args?.includes("--others")) {
          return `${file}\0`;
        }
        return "";
      });
    }

    it("preserves CRLF bytes in the added payload", async () => {
      mockIsSafePath.mockReturnValue(true);
      mockUntrackedFile("new-windows-file.ts");
      mockNativeRead.mockResolvedValue({
        bytes: Buffer.from("line one\r\nline two\r\nline three\r\n"),
        sha256: "a".repeat(64),
      });
      const { getFilePatch } = await import("../lib/git.js");
      const patch = await getFilePatch("new-windows-file.ts");

      expect(patch).toContain("@@ -0,0 +1,3 @@");
      expect(patch).toContain("+line one\r\n+line two\r\n+line three\r\n");
      expect(patch).not.toContain("+\n");
    });

    it("handles plain LF file unchanged", async () => {
      mockIsSafePath.mockReturnValue(true);
      mockUntrackedFile("posix-file.ts");
      mockNativeRead.mockResolvedValue({
        bytes: Buffer.from("a\nb\nc\n"),
        sha256: "a".repeat(64),
      });
      const { getFilePatch } = await import("../lib/git.js");
      const patch = await getFilePatch("posix-file.ts");

      expect(patch).toContain("@@ -0,0 +1,3 @@");
      expect(patch).toContain("+a\n+b\n+c\n");
      expect(patch).not.toContain("+\n");
    });

    it("handles legacy CR-only line endings", async () => {
      mockIsSafePath.mockReturnValue(true);
      mockUntrackedFile("classic-mac.txt");
      mockNativeRead.mockResolvedValue({
        bytes: Buffer.from("foo\rbar\rbaz"),
        sha256: "a".repeat(64),
      });
      const { getFilePatch } = await import("../lib/git.js");
      const patch = await getFilePatch("classic-mac.txt");

      expect(patch).toContain("@@ -0,0 +1,1 @@");
      expect(patch).toContain("+foo\rbar\rbaz\n");
      expect(patch).toContain("\\ No newline at end of file");
    });

    it("handles mixed CRLF/LF in one file", async () => {
      mockIsSafePath.mockReturnValue(true);
      mockUntrackedFile("mixed.txt");
      mockNativeRead.mockResolvedValue({
        bytes: Buffer.from("win\r\nposix\nmac\r\n"),
        sha256: "a".repeat(64),
      });
      const { getFilePatch } = await import("../lib/git.js");
      const patch = await getFilePatch("mixed.txt");

      expect(patch).toContain("@@ -0,0 +1,3 @@");
      expect(patch).toContain("+win\r\n+posix\n+mac\r\n");
      expect(patch).not.toContain("+\n");
    });

    it("does not synthesize an untracked patch for a tracked/staged file", async () => {
      mockIsSafePath.mockReturnValue(true);
      mockExecFileSync.mockImplementation((_cmd, args) => {
        if (args?.[0] === "rev-parse" && args?.[1] === "--show-toplevel") {
          return "/repo\n";
        }
        return "";
      });
      const { getFilePatch } = await import("../lib/git.js");
      expect(await getFilePatch("staged.ts")).toBe("");
      expect(mockNativeRead).not.toHaveBeenCalled();
    });
  });

  describe("revertHunk", () => {
    it("strips diffing-content-sha256 header lines before git apply --reverse", async () => {
      mockIsSafePath.mockReturnValue(true);
      const patchWithFingerprint = [
        "diff --git a/new.ts b/new.ts",
        "new file mode 100644",
        `diffing-content-sha256 ${"a".repeat(64)}`,
        "--- /dev/null",
        "+++ b/new.ts",
        "@@ -0,0 +1,1 @@",
        "+hello",
      ].join("\n");
      mockExecFileSync.mockImplementation((_cmd, args) => {
        if (args?.[0] === "rev-parse" && args?.[1] === "--show-toplevel") {
          return "/repo\n";
        }
        if (args?.[0] === "diff") return patchWithFingerprint;
        return "";
      });
      const { revertHunk } = await import("../lib/git.js");
      await revertHunk("new.ts", 0);
      const applyCall = mockExecFileSync.mock.calls.find(
        (call) => call[1]?.[0] === "apply",
      );
      expect(applyCall).toBeDefined();
      expect(applyCall![1]).toEqual(["apply", "--reverse", "-"]);
      expect(applyCall![2].cwd).toBe("/repo");
      expect(applyCall![2].input).not.toContain("diffing-content-sha256");
      expect(applyCall![2].input).toContain("@@ -0,0 +1,1 @@");
    });
  });

  describe("getHunkHistory", () => {
    it("parses porcelain blame (including repeated commits) and NUL-delimited log with pipes", async () => {
      mockIsSafePath.mockReturnValue(true);
      const sha = "1".repeat(40);
      mockExecFileSync.mockImplementation((_cmd, args) => {
        if (args?.[0] === "rev-parse" && args?.[1] === "--show-toplevel") {
          return "/repo\n";
        }
        if (args?.[0] === "blame") {
          return [
            `${sha} 1 1 2`,
            "author Alice Dev",
            "author-time 1700000000",
            "author-tz +0000",
            "summary fix | edge case",
            "filename renamed.ts",
            "\tline one",
            `${sha} 2 2`,
            "\tline two",
          ].join("\n");
        }
        if (args?.[0] === "log") {
          return "abc1234\u0000Alice Dev\u00002023-11-14\u0000feat | pipe in subject\n";
        }
        return "";
      });
      const { getHunkHistory } = await import("../lib/git.js");
      const history = getHunkHistory("src/file.ts", 1, 2, "abc123");
      expect(history.blame).toEqual([
        {
          commit: sha,
          author: "Alice Dev",
          date: "2023-11-14",
          line: 1,
          content: "line one",
          summary: "fix | edge case",
        },
        {
          commit: sha,
          author: "Alice Dev",
          date: "2023-11-14",
          line: 2,
          content: "line two",
          summary: "fix | edge case",
        },
      ]);
      expect(history.recentCommits).toEqual([
        {
          hash: "abc1234",
          author: "Alice Dev",
          date: "2023-11-14",
          summary: "feat | pipe in subject",
        },
      ]);
      const blameCall = mockExecFileSync.mock.calls.find((c) => c[1]?.[0] === "blame");
      const logCall = mockExecFileSync.mock.calls.find((c) => c[1]?.[0] === "log");
      expect(blameCall![1]).toContain("--porcelain");
      expect(blameCall![2]).toMatchObject({ cwd: "/repo" });
      expect(logCall![1]).toEqual([
        "log",
        "-n",
        "5",
        "--date=format:%Y-%m-%d",
        "--format=%h%x00%an%x00%ad%x00%s",
        "abc123",
        "--",
        "src/file.ts",
      ]);
      expect(logCall![2]).toMatchObject({ cwd: "/repo" });
    });
  });

  describe("getShowDiff merge flags", () => {
    it("passes -m --first-parent to git log", async () => {
      mockExecFileSync.mockReturnValue("/repo\n");
      mockExecFile
        .mockImplementationOnce((_cmd, _args, _opts, cb: any) => {
          cb(null, { stdout: `${"1".repeat(40)}\n`, stderr: "" });
        })
        .mockImplementationOnce((_cmd, _args, _opts, cb: any) => {
          cb(null, { stdout: "", stderr: "" });
        });
      const { getShowDiff } = await import("../lib/git.js");
      await getShowDiff(["HEAD"]);
      expect(mockExecFile.mock.calls[1][1]).toContain("-m");
      expect(mockExecFile.mock.calls[1][1]).toContain("--first-parent");
      expect(mockExecFile.mock.calls[1][2]).toMatchObject({ cwd: "/repo" });
    });
  });

  describe("getCommitSeriesSummary", () => {
    // The async helper goes through `execFile` (callback-style) which
    // `promisify` wraps. Mock the underlying callback to keep the test
    // path identical to the real one.
    function queueExecFile(stdout: string, stderr = "") {
      // Node's `util.promisify(execFile)` installs a custom callback shim that
      // wraps the `(stdout, stderr)` pair into a single `{ stdout, stderr }`
      // object before resolving. Our mock would otherwise pass three args to
      // the callback, which `promisify` would turn into the *array*
      // `[stdout, stderr]` — and `const { stdout } = await …` destructures
      // that to `undefined`, making every subsequent `.split()` throw.
      // Passing a single object argument keeps the resolved value in the
      // shape the production code expects.
      mockExecFile.mockImplementationOnce(
        (
          _cmd: string,
          _args: string[] | undefined,
          _opts: unknown,
          cb: any,
        ) => {
          cb(null, { stdout, stderr });
        },
      );
    }

    it("returns an empty summary when called with no revspecs", async () => {
      const { getCommitSeriesSummary } = await import("../lib/git.js");
      const result = await getCommitSeriesSummary([]);
      expect(result).toEqual({
        commitCount: 0,
        truncated: 0,
        subjects: [],
        authors: [],
      });
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it("summarises a single SHA revspec", async () => {
      // First `git rev-list` returns just the one commit, then the
      // metadata fetch returns subject/author/date NUL-separated.
      queueExecFile("1111111111111111111111111111111111111111\n");
      queueExecFile("first commit\u0000Alice\u00002026-01-02T10:00:00+00:00\n");

      const { getCommitSeriesSummary } = await import("../lib/git.js");
      const result = await getCommitSeriesSummary(["HEAD"]);

      expect(result.commitCount).toBe(1);
      expect(result.truncated).toBe(0);
      expect(result.subjects).toEqual(["first commit"]);
      expect(result.authors).toEqual(["Alice"]);
      expect(result.fromDate).toBe("2026-01-02T10:00:00+00:00");
      expect(result.toDate).toBe("2026-01-02T10:00:00+00:00");

      // First call: `rev-list --no-walk --reverse HEAD` (no pathspec → no `--`).
      expect(mockExecFile.mock.calls[0][0]).toBe("git");
      expect(mockExecFile.mock.calls[0][1]).toEqual([
        "rev-list",
        "--no-walk",
        "--reverse",
        "HEAD",
      ]);
    });

    it("summarises a range revspec and passes pathspecs through", async () => {
      queueExecFile("aaa\naaa\n");
      queueExecFile(
        "one\u0000Alice\u00002026-01-01T00:00:00+00:00\n" +
          "two\u0000Bob\u00002026-02-01T00:00:00+00:00\n",
      );

      const { getCommitSeriesSummary } = await import("../lib/git.js");
      const result = await getCommitSeriesSummary(["main..feature"], ["src/"]);

      expect(result.commitCount).toBe(2);
      expect(result.subjects).toEqual(["one", "two"]);
      expect(result.authors).toEqual(["Alice", "Bob"]);
      expect(result.fromDate).toBe("2026-01-01T00:00:00+00:00");
      expect(result.toDate).toBe("2026-02-01T00:00:00+00:00");

      // rev-list call: range + pathspec via `--`.
      expect(mockExecFile.mock.calls[0][1]).toEqual([
        "rev-list",
        "--no-walk",
        "--reverse",
        "main..feature",
        "--",
        "src/",
      ]);
      // metadata call: includes the standardised DIFF_FLAGS so we never
      // re-invoke the user's diff.external / textconv drivers.
      expect(mockExecFile.mock.calls[1][1]).toEqual([
        "log",
        "--no-walk",
        "--reverse",
        "--pretty=%s%x00%an%x00%aI",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "aaa",
        "aaa",
        "--",
        "src/",
      ]);
    });

    it("reports truncated when the range resolves to more than MAX_SHOW_COMMITS", async () => {
      // 105 SHAs returned by rev-list; only 100 (MAX_SHOW_COMMITS) should
      // be passed to the metadata fetch.
      const shas =
        Array.from({ length: 105 }, (_, i) => `sha-${i}`).join("\n") + "\n";
      queueExecFile(shas);
      // The metadata call gets the trimmed 100 SHAs.
      const trimmedShas =
        Array.from({ length: 100 }, (_, i) => `sha-${i}`).join("\n") + "\n";
      queueExecFile(trimmedShas);

      const { getCommitSeriesSummary, MAX_SHOW_COMMITS } = await import(
        "../lib/git.js"
      );
      const result = await getCommitSeriesSummary(["main..HEAD"]);

      expect(result.commitCount).toBe(105);
      expect(result.truncated).toBe(5);
      expect(result.subjects.length).toBe(MAX_SHOW_COMMITS);
    });

    it("returns an empty summary when rev-list yields nothing", async () => {
      queueExecFile("");
      const { getCommitSeriesSummary } = await import("../lib/git.js");
      const result = await getCommitSeriesSummary(["nonexistent..HEAD"]);

      expect(result).toEqual({
        commitCount: 0,
        truncated: 0,
        subjects: [],
        authors: [],
      });
    });

    it("returns an empty summary when rev-list throws (bad revspec)", async () => {
      mockExecFile.mockImplementationOnce(
        (_cmd: string, _args: unknown, _opts: unknown, cb: any) => {
          cb(new Error("unknown revision"), "", "");
        },
      );
      const { getCommitSeriesSummary } = await import("../lib/git.js");
      const result = await getCommitSeriesSummary(["nope..also-nope"]);
      expect(result.commitCount).toBe(0);
    });

    it("returns an empty subjects list (but accurate totals) when the metadata fetch fails", async () => {
      // rev-list succeeds with 3 SHAs …
      queueExecFile("a\nb\nc\n");
      // … but the log call throws.
      mockExecFile.mockImplementationOnce(
        (_cmd: string, _args: unknown, _opts: unknown, cb: any) => {
          cb(new Error("boom"), "", "");
        },
      );
      const { getCommitSeriesSummary } = await import("../lib/git.js");
      const result = await getCommitSeriesSummary(["main..HEAD"]);

      expect(result.commitCount).toBe(3);
      expect(result.subjects).toEqual([]);
      expect(result.authors).toEqual([]);
    });
  });
});
