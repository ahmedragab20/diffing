import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, "..", "..");
const FAKE_GH_SOURCE = join(HERE, "fake-gh.mjs");
export const VITE_ORIGIN = "http://127.0.0.1:4197";

export interface RecordedGhCall {
  timestamp: number;
  argv: string[];
  stdin: string;
  kind:
    | "version"
    | "auth"
    | "repo-view"
    | "pr-view"
    | "pr-diff"
    | "rest"
    | "graphql"
    | "other";
  method?: string;
  endpoint?: string;
  rawEndpoint?: string;
  headers?: string[];
  jq?: string;
  paginate?: boolean;
  slurp?: boolean;
  body?: unknown;
  graphqlOperation?: string;
  exitCode: number;
}

export interface GhFaults {
  conversationDelayMs?: number;
  syncCommentsDelayMs?: number;
  submitDelayMs?: number;
  commitDiffDelayMs?: number;
  failReviewsStatus?: number | null;
  failCommentsStatus?: number | null;
  failIssueCommentsStatus?: number | null;
  failTimelineStatus?: number | null;
  failPrDiff406?: boolean;
  failCommitDiffShas?: string[];
  graphqlReviewThreadsError?: string | null;
  submitHttpError?: { status: number; body: Record<string, unknown> } | null;
  /** 0-based indices of GraphQL addPullRequestReviewThread calls to fail. */
  failPendingAttachmentIndices?: number[];
}

export interface MockGhFileEntry {
  filename: string;
  previous_filename?: string;
  status: "added" | "removed" | "modified" | "renamed";
  additions: number;
  deletions: number;
  changes: number;
  patch: string | null;
}

export interface MockGhCommit {
  sha: string;
  commit: {
    message: string;
    author: { name: string; date: string };
  };
  author: { login: string };
  parents: Array<{ sha: string }>;
  patch: string;
}

export interface MockGhReview {
  id: number;
  node_id: string;
  user: { login: string; avatar_url?: string };
  body: string;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "PENDING" | "DISMISSED";
  submitted_at: string | null;
  html_url: string;
  commit_id: string;
}

export interface MockGhComment {
  id: number;
  user: { login: string; avatar_url?: string };
  body: string;
  path: string;
  line: number | null;
  original_line?: number | null;
  start_line?: number | null;
  side: "LEFT" | "RIGHT" | null;
  start_side?: "LEFT" | "RIGHT" | null;
  position?: number | null;
  original_position?: number | null;
  created_at: string;
  updated_at: string;
  pull_request_review_id: number | null;
  in_reply_to_id?: number;
  thread_id?: string;
  is_resolved?: boolean;
  viewer_can_resolve?: boolean;
  viewer_can_unresolve?: boolean;
  viewer_did_author?: boolean;
}

export interface MockGhIssueComment {
  id: number;
  user: { login: string; avatar_url?: string };
  body: string;
  created_at: string;
  updated_at: string;
  html_url: string;
}

export interface MockGhTimelineEvent {
  id: number;
  event: string;
  created_at: string;
  actor: { login: string; avatar_url?: string };
  label?: { name: string };
  requested_reviewer?: { login: string };
}

export interface MockGhPr {
  owner: string;
  repo: string;
  number: number;
  title: string;
  body: string;
  url: string;
  author: { login: string; avatarUrl?: string };
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  createdAt: string;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  mergeStateStatus: string;
  maintainerCanModify: boolean;
  baseRefName: string;
  headRefName: string;
  baseSha: string;
  mergeBaseSha: string;
  headSha: string;
  headOwner: string;
  headRepo: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  diff: string;
  files: MockGhFileEntry[];
  filesBySha: Record<string, Record<string, string>>;
  commits: MockGhCommit[];
  reviews: MockGhReview[];
  comments: MockGhComment[];
  issueComments: MockGhIssueComment[];
  timelineEvents: MockGhTimelineEvent[];
  checks: Array<{
    name: string;
    status: string;
    conclusion: string | null;
    html_url: string;
  }>;
}

export interface PrFixtures {
  pr42: {
    baseSha: string;
    commit1Sha: string;
    headSha: string;
    appPath: string;
    utilsPath: string;
    threadCommentId: number;
    suggestion1CommentId: number;
    suggestion2CommentId: number;
    outdatedCommentId: number;
    resolvedCommentId: number;
    resolvedThreadId: string;
    unresolvedUtilsCommentId: number;
    unresolvedUtilsThreadId: string;
    timelineCount: number;
  };
  pr99: {
    baseSha: string;
    headSha: string;
    secondPath: string;
  };
}

export const PR_FIXTURES: PrFixtures = {
  pr42: {
    baseSha: "1".repeat(40),
    commit1Sha: "2".repeat(40),
    headSha: "3".repeat(40),
    appPath: "src/app.ts",
    utilsPath: "src/utils.ts",
    threadCommentId: 101,
    suggestion1CommentId: 102,
    suggestion2CommentId: 103,
    outdatedCommentId: 104,
    resolvedCommentId: 105,
    resolvedThreadId: "PRRT_105",
    unresolvedUtilsCommentId: 106,
    unresolvedUtilsThreadId: "PRRT_106",
    timelineCount: 44,
  },
  pr99: {
    baseSha: "4".repeat(40),
    headSha: "5".repeat(40),
    secondPath: "src/second.ts",
  },
};

const APP_BASE = [
  "export function greet(name: string) {",
  '  const prefix = "hi";',
  '  const suffix = "!";',
  "  const trimmed = name.trim();",
  '  const label = trimmed || "world";',
  "  return `${prefix} ${label}${suffix}`;",
  "}",
  "",
].join("\n");

const APP_HEAD = [
  "export function greet(name: string) {",
  '  const prefix = "hello";',
  '  const suffix = "!";',
  "  const trimmed = name.trim();",
  '  const label = trimmed || "guest";',
  "  return `${prefix} ${label}${suffix}`;",
  "}",
  "",
].join("\n");

const UTILS_BASE = [
  "export function formatTitle(raw: string) {",
  "  return raw.trim();",
  "}",
  "",
].join("\n");

const UTILS_HEAD = [
  "export function formatTitle(raw: string) {",
  '  return raw.trim().replace(/\\s+/g, " ");',
  "}",
  "",
].join("\n");

const APP_DIFF = [
  "diff --git a/src/app.ts b/src/app.ts",
  "index 1111111..2222222 100644",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1,7 +1,7 @@",
  " export function greet(name: string) {",
  '-  const prefix = "hi";',
  '+  const prefix = "hello";',
  '   const suffix = "!";',
  "   const trimmed = name.trim();",
  '-  const label = trimmed || "world";',
  '+  const label = trimmed || "guest";',
  "   return `${prefix} ${label}${suffix}`;",
  " }",
  "",
].join("\n");

const UTILS_DIFF = [
  "diff --git a/src/utils.ts b/src/utils.ts",
  "index 3333333..4444444 100644",
  "--- a/src/utils.ts",
  "+++ b/src/utils.ts",
  "@@ -1,3 +1,3 @@",
  " export function formatTitle(raw: string) {",
  "-  return raw.trim();",
  '+  return raw.trim().replace(/\\s+/g, " ");',
  " }",
  "",
].join("\n");

const SECOND_DIFF = [
  "diff --git a/src/second.ts b/src/second.ts",
  "index 5555555..6666666 100644",
  "--- a/src/second.ts",
  "+++ b/src/second.ts",
  "@@ -1,3 +1,3 @@",
  " export const version = 1;",
  "-export const mode = 'old';",
  "+export const mode = 'new';",
  " export const ready = true;",
  "",
].join("\n");

function blobSha(content: string): string {
  return createHash("sha1").update(content, "utf-8").digest("hex");
}

function makeCommitSha(seed: string): string {
  return createHash("sha1").update(seed, "utf-8").digest("hex");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function createInitialPrs(): Map<number, MockGhPr> {
  const { pr42, pr99 } = PR_FIXTURES;
  const issueComments: MockGhIssueComment[] = [];
  for (let i = 1; i <= 42; i += 1) {
    const label = String(i).padStart(2, "0");
    issueComments.push({
      id: 2000 + i,
      user: { login: "octocat" },
      body: `Timeline item ${label}`,
      created_at: `2026-10-01T10:00:${label}Z`,
      updated_at: `2026-10-01T10:00:${label}Z`,
      html_url: `https://github.com/acme/diffing-demo/pull/42#issuecomment-${2000 + i}`,
    });
  }

  const timelineEvents: MockGhTimelineEvent[] = [
    {
      id: 3001,
      event: "labeled",
      created_at: "2026-10-01T11:00:01Z",
      actor: { login: "octocat" },
      label: { name: "reliability" },
    },
    {
      id: 3002,
      event: "review_requested",
      created_at: "2026-10-01T11:00:02Z",
      actor: { login: "octocat" },
      requested_reviewer: { login: "reviewer" },
    },
  ];

  const pr42Obj: MockGhPr = {
    owner: "acme",
    repo: "diffing-demo",
    number: 42,
    title: "Revamp PR review reliability",
    body: "## Summary\nDeterministic E2E pull request fixture for reliability testing.",
    url: "https://github.com/acme/diffing-demo/pull/42",
    author: { login: "octocat" },
    state: "OPEN",
    isDraft: false,
    createdAt: "2026-10-01T08:00:00Z",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    maintainerCanModify: true,
    baseRefName: "main",
    headRefName: "feat/review-revamp",
    baseSha: pr42.baseSha,
    mergeBaseSha: pr42.baseSha,
    headSha: pr42.headSha,
    headOwner: "acme",
    headRepo: "diffing-demo",
    additions: 3,
    deletions: 3,
    changedFiles: 2,
    diff: APP_DIFF + UTILS_DIFF,
    files: [
      {
        filename: pr42.appPath,
        status: "modified",
        additions: 2,
        deletions: 2,
        changes: 4,
        patch: APP_DIFF.split("\n").slice(4).join("\n"),
      },
      {
        filename: pr42.utilsPath,
        status: "modified",
        additions: 1,
        deletions: 1,
        changes: 2,
        patch: UTILS_DIFF.split("\n").slice(4).join("\n"),
      },
    ],
    filesBySha: {
      [pr42.baseSha]: {
        [pr42.appPath]: APP_BASE,
        [pr42.utilsPath]: UTILS_BASE,
      },
      [pr42.commit1Sha]: {
        [pr42.appPath]: APP_HEAD,
        [pr42.utilsPath]: UTILS_BASE,
      },
      [pr42.headSha]: {
        [pr42.appPath]: APP_HEAD,
        [pr42.utilsPath]: UTILS_HEAD,
      },
    },
    commits: [
      {
        sha: pr42.commit1Sha,
        commit: {
          message: "Update greeting helper\n\nAdjust prefix and fallback label.",
          author: { name: "octocat", date: "2026-10-01T08:15:00Z" },
        },
        author: { login: "octocat" },
        parents: [{ sha: pr42.baseSha }],
        patch: APP_DIFF,
      },
      {
        sha: pr42.headSha,
        commit: {
          message: "Normalize whitespace in formatTitle",
          author: { name: "octocat", date: "2026-10-01T08:30:00Z" },
        },
        author: { login: "octocat" },
        parents: [{ sha: pr42.commit1Sha }],
        patch: UTILS_DIFF,
      },
    ],
    reviews: [
      {
        id: 301,
        node_id: "PRR_301",
        user: { login: "reviewer" },
        body: "Initial review pass.",
        state: "COMMENTED",
        submitted_at: "2026-10-01T09:00:00Z",
        html_url: "https://github.com/acme/diffing-demo/pull/42#pullrequestreview-301",
        commit_id: pr42.headSha,
      },
    ],
    comments: [
      {
        id: pr42.threadCommentId,
        user: { login: "reviewer" },
        body: "Consider making prefix configurable.",
        path: pr42.appPath,
        line: 2,
        original_line: 2,
        side: "RIGHT",
        position: 2,
        original_position: 2,
        created_at: "2026-10-01T09:01:00Z",
        updated_at: "2026-10-01T09:01:00Z",
        pull_request_review_id: 301,
        thread_id: "PRRT_101",
        is_resolved: false,
        viewer_can_resolve: true,
        viewer_can_unresolve: true,
        viewer_did_author: true,
      },
      {
        id: pr42.suggestion1CommentId,
        user: { login: "reviewer" },
        body: 'Prefer welcome:\n```suggestion\n  const prefix = "welcome";\n```',
        path: pr42.appPath,
        line: 2,
        original_line: 2,
        side: "RIGHT",
        position: 2,
        original_position: 2,
        created_at: "2026-10-01T09:02:00Z",
        updated_at: "2026-10-01T09:02:00Z",
        pull_request_review_id: 301,
        thread_id: "PRRT_102",
        is_resolved: false,
        viewer_can_resolve: true,
        viewer_can_unresolve: true,
        viewer_did_author: true,
      },
      {
        id: pr42.suggestion2CommentId,
        user: { login: "reviewer" },
        body: 'Prefer friend fallback:\n```suggestion\n  const label = trimmed || "friend";\n```',
        path: pr42.appPath,
        line: 5,
        original_line: 5,
        side: "RIGHT",
        position: 5,
        original_position: 5,
        created_at: "2026-10-01T09:03:00Z",
        updated_at: "2026-10-01T09:03:00Z",
        pull_request_review_id: 301,
        thread_id: "PRRT_103",
        is_resolved: false,
        viewer_can_resolve: true,
        viewer_can_unresolve: true,
        viewer_did_author: true,
      },
      {
        id: pr42.outdatedCommentId,
        user: { login: "reviewer" },
        body: 'Outdated suggestion:\n```suggestion\n  const prefix = "stale";\n```',
        path: pr42.appPath,
        line: null,
        original_line: 2,
        side: "RIGHT",
        position: null,
        original_position: 1,
        created_at: "2026-10-01T09:04:00Z",
        updated_at: "2026-10-01T09:04:00Z",
        pull_request_review_id: 301,
        thread_id: "PRRT_104",
        is_resolved: false,
        viewer_can_resolve: true,
        viewer_can_unresolve: true,
        viewer_did_author: true,
      },
      {
        id: pr42.resolvedCommentId,
        user: { login: "reviewer" },
        body: "Whitespace normalization looks good.",
        path: pr42.utilsPath,
        line: 2,
        original_line: 2,
        side: "RIGHT",
        position: 2,
        original_position: 2,
        created_at: "2026-10-01T09:05:00Z",
        updated_at: "2026-10-01T09:05:00Z",
        pull_request_review_id: 301,
        thread_id: pr42.resolvedThreadId,
        is_resolved: true,
        viewer_can_resolve: true,
        viewer_can_unresolve: true,
        viewer_did_author: true,
      },
      {
        id: pr42.unresolvedUtilsCommentId,
        user: { login: "reviewer" },
        body: "Double-check empty string handling in formatTitle.",
        path: pr42.utilsPath,
        line: 2,
        original_line: 2,
        side: "RIGHT",
        position: 2,
        original_position: 2,
        created_at: "2026-10-01T09:06:00Z",
        updated_at: "2026-10-01T09:06:00Z",
        pull_request_review_id: 301,
        thread_id: pr42.unresolvedUtilsThreadId,
        is_resolved: false,
        viewer_can_resolve: true,
        viewer_can_unresolve: true,
        viewer_did_author: true,
      },
    ],
    issueComments,
    timelineEvents,
    checks: [
      {
        name: "unit-tests",
        status: "completed",
        conclusion: "success",
        html_url: "https://github.com/acme/diffing-demo/actions/runs/1",
      },
    ],
  };

  const pr99Obj: MockGhPr = {
    owner: "acme",
    repo: "diffing-demo",
    number: 99,
    title: "Second PR for switch testing",
    body: "Used to verify draft preservation when switching between PRs.",
    url: "https://github.com/acme/diffing-demo/pull/99",
    author: { login: "octocat" },
    state: "OPEN",
    isDraft: false,
    createdAt: "2026-10-02T08:00:00Z",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    maintainerCanModify: true,
    baseRefName: "main",
    headRefName: "feat/second-pr",
    baseSha: pr99.baseSha,
    mergeBaseSha: pr99.baseSha,
    headSha: pr99.headSha,
    headOwner: "acme",
    headRepo: "diffing-demo",
    additions: 1,
    deletions: 1,
    changedFiles: 1,
    diff: SECOND_DIFF,
    files: [
      {
        filename: pr99.secondPath,
        status: "modified",
        additions: 1,
        deletions: 1,
        changes: 2,
        patch: SECOND_DIFF.split("\n").slice(4).join("\n"),
      },
    ],
    filesBySha: {
      [pr99.baseSha]: {
        [pr99.secondPath]:
          "export const version = 1;\nexport const mode = 'old';\nexport const ready = true;\n",
      },
      [pr99.headSha]: {
        [pr99.secondPath]:
          "export const version = 1;\nexport const mode = 'new';\nexport const ready = true;\n",
      },
    },
    commits: [
      {
        sha: pr99.headSha,
        commit: {
          message: "Switch mode to new",
          author: { name: "octocat", date: "2026-10-02T08:10:00Z" },
        },
        author: { login: "octocat" },
        parents: [{ sha: pr99.baseSha }],
        patch: SECOND_DIFF,
      },
    ],
    reviews: [],
    comments: [],
    issueComments: [
      {
        id: 9901,
        user: { login: "octocat" },
        body: "Second PR conversation note.",
        created_at: "2026-10-02T08:12:00Z",
        updated_at: "2026-10-02T08:12:00Z",
        html_url: "https://github.com/acme/diffing-demo/pull/99#issuecomment-9901",
      },
    ],
    timelineEvents: [],
    checks: [],
  };

  return new Map<number, MockGhPr>([
    [42, pr42Obj],
    [99, pr99Obj],
  ]);
}

function paginate<T>(items: T[], pageSize = 100): T[][] {
  if (items.length === 0) return [[]];
  const pages: T[][] = [];
  for (let i = 0; i < items.length; i += pageSize) {
    pages.push(items.slice(i, i + pageSize));
  }
  return pages;
}

interface ParsedGhApi {
  method: string;
  rawEndpoint: string;
  pathname: string;
  searchParams: URLSearchParams;
  headers: string[];
  accept: string;
  paginate: boolean;
  slurp: boolean;
  inputDash: boolean;
  jq?: string;
}

function parseGhApiArgs(args: string[]): ParsedGhApi {
  let method = "GET";
  let rawEndpoint = "";
  const headers: string[] = [];
  let paginateFlag = false;
  let slurp = false;
  let inputDash = false;
  let jq: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--hostname" || arg === "-f" || arg === "-F") {
      i += 1;
      continue;
    }
    if (arg === "--method" || arg === "-X") {
      method = String(args[i + 1] ?? "GET").toUpperCase();
      i += 1;
      continue;
    }
    if (arg === "-H" || arg === "--header") {
      headers.push(String(args[i + 1] ?? ""));
      i += 1;
      continue;
    }
    if (arg === "--input") {
      inputDash = args[i + 1] === "-";
      i += 1;
      continue;
    }
    if (arg === "--jq" || arg === "-q") {
      jq = String(args[i + 1] ?? "");
      i += 1;
      continue;
    }
    if (arg === "--paginate") {
      paginateFlag = true;
      continue;
    }
    if (arg === "--slurp") {
      slurp = true;
      continue;
    }
    if (!arg.startsWith("-") && !rawEndpoint) {
      rawEndpoint = arg;
    }
  }

  const normalized = rawEndpoint.replace(/^\/+/, "");
  const qIndex = normalized.indexOf("?");
  const pathname = qIndex >= 0 ? normalized.slice(0, qIndex) : normalized;
  const searchParams = new URLSearchParams(
    qIndex >= 0 ? normalized.slice(qIndex + 1) : "",
  );
  const acceptHeader =
    headers.find((h) => /^accept:/i.test(h))?.replace(/^accept:\s*/i, "") ?? "";

  return {
    method,
    rawEndpoint: normalized,
    pathname,
    searchParams,
    headers,
    accept: acceptHeader.toLowerCase(),
    paginate: paginateFlag,
    slurp,
    inputDash,
    jq,
  };
}

function ghHttpError(status: number, body: Record<string, unknown>) {
  const message =
    typeof body.message === "string" ? body.message : `HTTP ${status}`;
  return {
    exitCode: 1,
    stdout: JSON.stringify(body),
    stderr: `gh: ${message} (HTTP ${status})\n`,
  };
}

function parseJsonOrNull(text: string): unknown {
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function pickFields(
  source: Record<string, unknown>,
  fieldsArg?: string,
): Record<string, unknown> {
  if (!fieldsArg) return source;
  const out: Record<string, unknown> = {};
  for (const field of fieldsArg
    .split(",")
    .map((f) => f.trim())
    .filter(Boolean)) {
    if (field in source) out[field] = source[field];
  }
  return out;
}

function makeUnifiedDiffForFile(
  path: string,
  oldContent: string,
  newContent: string,
): string {
  const oldLines = oldContent.replace(/\n$/, "").split("\n");
  const newLines = newContent.replace(/\n$/, "").split("\n");
  const bodyLines: string[] = [];
  const max = Math.max(oldLines.length, newLines.length);
  for (let i = 0; i < max; i += 1) {
    const o = oldLines[i];
    const n = newLines[i];
    if (o === n && o !== undefined) {
      bodyLines.push(` ${o}`);
    } else {
      if (o !== undefined) bodyLines.push(`-${o}`);
      if (n !== undefined) bodyLines.push(`+${n}`);
    }
  }
  return [
    `diff --git a/${path} b/${path}`,
    "index 1111111..9999999 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
    ...bodyLines,
    "",
  ].join("\n");
}

function buildPrDiffFromFiles(pr: MockGhPr): string {
  const baseFiles = pr.filesBySha[pr.baseSha] ?? {};
  const headFiles = pr.filesBySha[pr.headSha] ?? {};
  const paths = [...new Set([...Object.keys(baseFiles), ...Object.keys(headFiles)])];
  return paths
    .map((p) => {
      const o = baseFiles[p] ?? "";
      const n = headFiles[p] ?? "";
      return o === n ? "" : makeUnifiedDiffForFile(p, o, n);
    })
    .filter(Boolean)
    .join("");
}

function applyBasicJq(value: unknown, expr?: string): string {
  if (!expr) return JSON.stringify(value);
  const trimmed = expr.trim();
  if (trimmed === ".") return JSON.stringify(value);
  if (/^\.[A-Za-z0-9_]+$/.test(trimmed) && value && typeof value === "object") {
    const field = (value as Record<string, unknown>)[trimmed.slice(1)];
    return typeof field === "string" ? `${field}\n` : `${JSON.stringify(field)}\n`;
  }
  return JSON.stringify(value);
}

class GhMockState {
  prs = createInitialPrs();
  recordedCalls: RecordedGhCall[] = [];
  faults: GhFaults = {};
  private nextId = 8000;
  private pendingAttachmentCallIndex = 0;

  reset(): void {
    this.prs = createInitialPrs();
    this.recordedCalls = [];
    this.faults = {};
    this.nextId = 8000;
    this.pendingAttachmentCallIndex = 0;
  }

  clearCalls(): void {
    this.recordedCalls = [];
    this.pendingAttachmentCallIndex = 0;
  }

  setFaults(next: GhFaults): void {
    this.faults = { ...next };
    this.pendingAttachmentCallIndex = 0;
  }

  getPr(num: number): MockGhPr {
    const pr = this.prs.get(num);
    if (!pr) throw new Error(`Mock PR #${num} not found`);
    return pr;
  }

  seedPendingReview(
    prNum = 42,
    opts: { id?: number; nodeId?: string; body?: string } = {},
  ): MockGhReview {
    const pr = this.getPr(prNum);
    const review: MockGhReview = {
      id: opts.id ?? 5001,
      node_id: opts.nodeId ?? `PRR_pending_${prNum}`,
      user: { login: "octocat" },
      body: opts.body ?? "Pending review draft",
      state: "PENDING",
      submitted_at: null,
      html_url: `https://github.com/${pr.owner}/${pr.repo}/pull/${prNum}#pullrequestreview-${opts.id ?? 5001}`,
      commit_id: pr.headSha,
    };
    pr.reviews = [review, ...pr.reviews.filter((r) => r.id !== review.id)];
    return review;
  }

  seedOrphanedReply(prNum = 42): MockGhComment {
    const pr = this.getPr(prNum);
    const orphan: MockGhComment = {
      id: 9001,
      user: { login: "reviewer" },
      body: "Orphaned reply whose root comment was deleted",
      path: pr.files[0]?.filename ?? "src/app.ts",
      line: 2,
      original_line: 2,
      side: "RIGHT",
      position: 2,
      original_position: 2,
      created_at: "2026-10-01T12:00:00Z",
      updated_at: "2026-10-01T12:00:00Z",
      pull_request_review_id: 301,
      in_reply_to_id: 999999,
      viewer_did_author: false,
    };
    pr.comments = [...pr.comments.filter((c) => c.id !== orphan.id), orphan];
    return orphan;
  }

  seedLargeFilesFallbackPr(prNum = 42, fileCount = 320): void {
    const pr = this.getPr(prNum);
    const files: MockGhFileEntry[] = [
      {
        filename: "src/renamed target.ts",
        previous_filename: "src/old target.ts",
        status: "renamed",
        additions: 0,
        deletions: 0,
        changes: 0,
        patch: null,
      },
      {
        filename: "src/with spaces.ts",
        status: "modified",
        additions: 1,
        deletions: 1,
        changes: 2,
        patch:
          "@@ -1,3 +1,3 @@\n export const a = 1;\n-export const b = 2;\n+export const b = 3;\n export const c = 4;",
      },
    ];
    for (let i = 1; i <= Math.max(0, fileCount - 2); i += 1) {
      const idx = String(i).padStart(3, "0");
      files.push({
        filename: `src/generated/file-${idx}.ts`,
        status: "modified",
        additions: 1,
        deletions: 1,
        changes: 2,
        patch: `@@ -1,2 +1,2 @@\n-export const v${idx} = 0;\n+export const v${idx} = 1;`,
      });
    }
    pr.files = files;
    pr.changedFiles = 3200;
  }

  advanceHead(
    prNum = 42,
    opts: {
      newSha?: string;
      patch?: string;
      files?: Record<string, string>;
    } = {},
  ): string {
    const pr = this.getPr(prNum);
    const prevSha = pr.headSha;
    const newSha = opts.newSha ?? makeCommitSha(`head-${prNum}-${this.nextId++}`);
    const prevFiles = { ...(pr.filesBySha[prevSha] ?? {}) };
    const updatedFiles = opts.files
      ? { ...prevFiles, ...opts.files }
      : {
          ...prevFiles,
          "src/app.ts": (prevFiles["src/app.ts"] ?? APP_HEAD).replace(
            'const suffix = "!";',
            `const suffix = "!! (${newSha.slice(0, 6)})";`,
          ),
        };
    pr.filesBySha[newSha] = updatedFiles;
    pr.headSha = newSha;
    const diff = opts.patch ?? buildPrDiffFromFiles(pr);
    pr.diff = diff;
    pr.commits = [
      ...pr.commits,
      {
        sha: newSha,
        commit: {
          message: `Force-push update ${newSha.slice(0, 7)}`,
          author: { name: "octocat", date: new Date().toISOString() },
        },
        author: { login: "octocat" },
        parents: [{ sha: prevSha }],
        patch: diff,
      },
    ];
    return newSha;
  }

  private allocateId(): number {
    this.nextId += 1;
    return this.nextId;
  }

  async handle(
    argv: string[],
    stdin: string,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const record: RecordedGhCall = {
      timestamp: Date.now(),
      argv,
      stdin,
      kind: "other",
      exitCode: 0,
    };
    const finish = (res: { exitCode: number; stdout: string; stderr: string }) => {
      record.exitCode = res.exitCode;
      this.recordedCalls.push(record);
      return res;
    };

    if (argv[0] === "--version") {
      record.kind = "version";
      return finish({
        exitCode: 0,
        stdout: "gh version 2.65.0 (2026-01-01)\n",
        stderr: "",
      });
    }

    if (argv[0] === "auth" && argv[1] === "status") {
      record.kind = "auth";
      return finish({
        exitCode: 0,
        stdout: "✓ Logged in to github.com account octocat (keyring)\n",
        stderr: "",
      });
    }

    if (argv[0] === "auth" && argv[1] === "token") {
      record.kind = "auth";
      return finish({
        exitCode: 0,
        stdout: "fake-gh-token\n",
        stderr: "",
      });
    }

    if (argv[0] === "repo" && argv[1] === "view") {
      record.kind = "repo-view";
      return finish({
        exitCode: 0,
        stdout: JSON.stringify({
          nameWithOwner: "acme/diffing-demo",
          url: "https://github.com/acme/diffing-demo",
        }),
        stderr: "",
      });
    }

    if (argv[0] === "pr" && argv[1] === "view") {
      record.kind = "pr-view";
      const num = Number(argv[2]);
      const pr = this.prs.get(num);
      if (!pr) {
        return finish({
          exitCode: 1,
          stdout: "",
          stderr: `GraphQL: Could not resolve to a PullRequest with the number of ${num}.\n`,
        });
      }
      const jsonIdx = argv.indexOf("--json");
      const fieldsArg = jsonIdx >= 0 ? argv[jsonIdx + 1] : undefined;
      const fullPayload: Record<string, unknown> = {
        number: pr.number,
        title: pr.title,
        url: pr.url,
        author: pr.author,
        baseRefOid: pr.baseSha,
        headRefOid: pr.headSha,
        baseRefName: pr.baseRefName,
        headRefName: pr.headRefName,
        additions: pr.additions,
        deletions: pr.deletions,
        changedFiles: pr.changedFiles,
        headRepositoryOwner: { login: pr.headOwner },
        headRepository: { name: pr.headRepo },
        body: pr.body,
        state: pr.state,
        isDraft: pr.isDraft,
        createdAt: pr.createdAt,
        mergeable: pr.mergeable,
        mergeStateStatus: pr.mergeStateStatus,
        maintainerCanModify: pr.maintainerCanModify,
      };
      return finish({
        exitCode: 0,
        stdout: JSON.stringify(pickFields(fullPayload, fieldsArg)),
        stderr: "",
      });
    }

    if (argv[0] === "pr" && argv[1] === "diff") {
      record.kind = "pr-diff";
      const num = Number(argv[2]);
      const pr = this.prs.get(num);
      if (!pr) {
        return finish({
          exitCode: 1,
          stdout: "",
          stderr: `pull request #${num} not found\n`,
        });
      }
      if (this.faults.failPrDiff406) {
        return finish({
          exitCode: 1,
          stdout: "",
          stderr: "HTTP 406: PullRequest.diff too large\n",
        });
      }
      return finish({
        exitCode: 0,
        stdout: pr.diff,
        stderr: "",
      });
    }

    if (argv[0] === "api") {
      const api = parseGhApiArgs(argv.slice(1));
      record.method = api.method;
      record.rawEndpoint = api.rawEndpoint;
      record.endpoint = api.pathname;
      record.headers = api.headers;
      record.paginate = api.paginate;
      record.slurp = api.slurp;
      record.jq = api.jq;
      record.body = api.inputDash ? parseJsonOrNull(stdin) : undefined;

      if (api.pathname === "graphql") {
        record.kind = "graphql";
        return finish(await this.handleGraphql(record, record.body));
      }

      record.kind = "rest";
      return finish(await this.handleRest(api, record.body));
    }

    return finish({
      exitCode: 1,
      stdout: "",
      stderr: `fake-gh: unhandled invocation: ${JSON.stringify(argv)}\n`,
    });
  }

  private async handleGraphql(
    record: RecordedGhCall,
    rawBody: unknown,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const payload = (rawBody ?? {}) as {
      query?: string;
      variables?: Record<string, unknown>;
    };
    const query = typeof payload.query === "string" ? payload.query : "";
    const vars = payload.variables ?? {};

    if (query.includes("ReviewThreads")) {
      record.graphqlOperation = "ReviewThreads";
      if (this.faults.graphqlReviewThreadsError) {
        return {
          exitCode: 1,
          stdout: JSON.stringify({
            errors: [{ message: this.faults.graphqlReviewThreadsError }],
          }),
          stderr: `gh: ${this.faults.graphqlReviewThreadsError}\n`,
        };
      }
      const prNum = Number(vars.number ?? 42);
      const pr = this.prs.get(prNum);
      const threads = new Map<
        string,
        {
          id: string;
          isResolved: boolean;
          viewerCanResolve: boolean;
          viewerCanUnresolve: boolean;
          comments: Array<{ databaseId: number; viewerDidAuthor: boolean }>;
        }
      >();
      for (const c of pr?.comments ?? []) {
        if (!c.thread_id) continue;
        const existing = threads.get(c.thread_id) ?? {
          id: c.thread_id,
          isResolved: Boolean(c.is_resolved),
          viewerCanResolve: c.viewer_can_resolve ?? true,
          viewerCanUnresolve: c.viewer_can_unresolve ?? true,
          comments: [],
        };
        existing.comments.push({
          databaseId: c.id,
          viewerDidAuthor: c.viewer_did_author ?? true,
        });
        threads.set(c.thread_id, existing);
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [...threads.values()].map((t) => ({
                    id: t.id,
                    isResolved: t.isResolved,
                    viewerCanResolve: t.viewerCanResolve,
                    viewerCanUnresolve: t.viewerCanUnresolve,
                    comments: { nodes: t.comments },
                  })),
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        }),
        stderr: "",
      };
    }

    if (query.includes("addPullRequestReviewThread")) {
      record.graphqlOperation = "addPullRequestReviewThread";
      if (this.faults.submitDelayMs) {
        await sleep(this.faults.submitDelayMs);
      }
      const callIdx = this.pendingAttachmentCallIndex;
      this.pendingAttachmentCallIndex += 1;
      if (this.faults.failPendingAttachmentIndices?.includes(callIdx)) {
        const msg = "Line could not be resolved on pending review";
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            data: { addPullRequestReviewThread: null },
            errors: [{ message: msg }],
          }),
          stderr: "",
        };
      }
      const input = (vars.input ?? vars) as {
        pullRequestReviewId?: string;
        body?: string;
        path?: string;
        line?: number;
        startLine?: number;
        side?: "LEFT" | "RIGHT";
        startSide?: "LEFT" | "RIGHT";
      };
      const reviewIdMatch = [...this.prs.values()]
        .flatMap((p) => p.reviews.map((r) => ({ pr: p, review: r })))
        .find((entry) => entry.review.node_id === input.pullRequestReviewId);
      const pr = reviewIdMatch?.pr ?? this.getPr(42);
      const newId = this.allocateId();
      const threadId = `PRRT_${newId}`;
      const now = new Date().toISOString();
      pr.comments.push({
        id: newId,
        user: { login: "octocat" },
        body: String(input.body ?? ""),
        path: String(input.path ?? ""),
        line: typeof input.line === "number" ? input.line : null,
        original_line: typeof input.line === "number" ? input.line : null,
        start_line: typeof input.startLine === "number" ? input.startLine : null,
        side: input.side ?? "RIGHT",
        start_side: input.startSide ?? null,
        position: typeof input.line === "number" ? input.line : null,
        original_position: typeof input.line === "number" ? input.line : null,
        created_at: now,
        updated_at: now,
        pull_request_review_id: reviewIdMatch?.review.id ?? null,
        thread_id: threadId,
        is_resolved: false,
        viewer_can_resolve: true,
        viewer_can_unresolve: true,
        viewer_did_author: true,
      });
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          data: {
            addPullRequestReviewThread: {
              thread: {
                id: threadId,
                isResolved: false,
                comments: { nodes: [{ databaseId: newId }] },
              },
            },
          },
        }),
        stderr: "",
      };
    }

    if (
      query.includes("resolveReviewThread") ||
      query.includes("unresolveReviewThread")
    ) {
      const resolving = query.includes("resolveReviewThread") && !query.includes("unresolveReviewThread");
      record.graphqlOperation = resolving
        ? "resolveReviewThread"
        : "unresolveReviewThread";
      const threadId = String(vars.threadId ?? "");
      for (const pr of this.prs.values()) {
        for (const c of pr.comments) {
          if (c.thread_id === threadId) c.is_resolved = resolving;
        }
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          data: {
            [record.graphqlOperation]: {
              thread: { id: threadId, isResolved: resolving },
            },
          },
        }),
        stderr: "",
      };
    }

    return {
      exitCode: 1,
      stdout: JSON.stringify({
        errors: [{ message: `Unsupported GraphQL operation: ${query.slice(0, 120)}` }],
      }),
      stderr: "gh: Unsupported GraphQL operation\n",
    };
  }

  private async handleRest(
    api: ParsedGhApi,
    rawBody: unknown,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const body = (rawBody ?? {}) as Record<string, unknown>;
    const path = api.pathname;

    // GET repos/:o/:r/compare/:base...:head
    const compareMatch = /^repos\/[^/]+\/[^/]+\/compare\/([^.]+)\.\.\.(.+)$/.exec(
      path,
    );
    if (api.method === "GET" && compareMatch) {
      const headSha = decodeURIComponent(compareMatch[2]!);
      const pr =
        [...this.prs.values()].find((p) => p.headSha === headSha) ??
        this.getPr(42);
      return {
        exitCode: 0,
        stdout: applyBasicJq(
          { merge_base_commit: { sha: pr.mergeBaseSha } },
          api.jq,
        ),
        stderr: "",
      };
    }

    // GET repos/:o/:r/pulls/:n
    const prMetaMatch = /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/.exec(path);
    if (api.method === "GET" && prMetaMatch) {
      const pr = this.prs.get(Number(prMetaMatch[1]));
      if (!pr) return ghHttpError(404, { message: "Not Found" });
      return {
        exitCode: 0,
        stdout: applyBasicJq(
          {
            number: pr.number,
            state: pr.state.toLowerCase(),
            commits: pr.commits.length,
            head: { sha: pr.headSha, ref: pr.headRefName },
            base: { sha: pr.baseSha, ref: pr.baseRefName },
          },
          api.jq,
        ),
        stderr: "",
      };
    }

    // PATCH repos/:o/:r/pulls/:n
    if (api.method === "PATCH" && prMetaMatch) {
      const pr = this.prs.get(Number(prMetaMatch[1]));
      if (!pr) return ghHttpError(404, { message: "Not Found" });
      if (typeof body.title === "string") pr.title = body.title;
      if (typeof body.body === "string") pr.body = body.body;
      if (body.state === "open") pr.state = "OPEN";
      if (body.state === "closed") pr.state = "CLOSED";
      return {
        exitCode: 0,
        stdout: JSON.stringify({ html_url: pr.url, state: pr.state.toLowerCase() }),
        stderr: "",
      };
    }

    // PUT repos/:o/:r/pulls/:n/merge
    const mergeMatch = /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/merge$/.exec(path);
    if (api.method === "PUT" && mergeMatch) {
      const pr = this.prs.get(Number(mergeMatch[1]));
      if (!pr) return ghHttpError(404, { message: "Not Found" });
      if (body.sha && body.sha !== pr.headSha) {
        return ghHttpError(409, { message: "Head branch was modified" });
      }
      pr.state = "MERGED";
      return {
        exitCode: 0,
        stdout: JSON.stringify({ sha: makeCommitSha(`merge-${pr.number}-${this.nextId++}`) }),
        stderr: "",
      };
    }

    // GET repos/:o/:r/pulls/:n/commits
    const prCommitsMatch = /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/commits$/.exec(path);
    if (api.method === "GET" && prCommitsMatch) {
      const pr = this.prs.get(Number(prCommitsMatch[1]));
      if (!pr) return ghHttpError(404, { message: "Not Found" });
      const list = pr.commits.map(({ patch: _patch, ...rest }) => rest);
      const out = api.slurp ? paginate(list, 100) : list;
      return { exitCode: 0, stdout: JSON.stringify(out), stderr: "" };
    }

    // GET repos/:o/:r/commits/:sha (diff)
    const commitDiffMatch = /^repos\/[^/]+\/[^/]+\/commits\/([a-f0-9]+)$/i.exec(path);
    if (api.method === "GET" && commitDiffMatch) {
      const sha = commitDiffMatch[1]!;
      if (this.faults.commitDiffDelayMs) await sleep(this.faults.commitDiffDelayMs);
      if (this.faults.failCommitDiffShas?.includes(sha)) {
        return ghHttpError(502, { message: "Upstream commit diff error" });
      }
      for (const pr of this.prs.values()) {
        const found = pr.commits.find((c) => c.sha === sha);
        if (found) {
          if (api.accept.includes("application/vnd.github.diff")) {
            return { exitCode: 0, stdout: found.patch, stderr: "" };
          }
          return { exitCode: 0, stdout: JSON.stringify(found), stderr: "" };
        }
      }
      return ghHttpError(404, { message: "Commit not found" });
    }

    // GET repos/:o/:r/commits/:sha/check-runs
    const checksMatch = /^repos\/[^/]+\/[^/]+\/commits\/([a-f0-9]+)\/check-runs$/i.exec(path);
    if (api.method === "GET" && checksMatch) {
      const sha = checksMatch[1]!;
      const pr = [...this.prs.values()].find((p) => p.headSha === sha);
      const runs = pr?.checks ?? [];
      const out = api.slurp ? [{ check_runs: runs }] : { check_runs: runs };
      return { exitCode: 0, stdout: JSON.stringify(out), stderr: "" };
    }

    // GET repos/:o/:r/pulls/:n/files
    const filesMatch = /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/files$/.exec(path);
    if (api.method === "GET" && filesMatch) {
      const pr = this.prs.get(Number(filesMatch[1]));
      if (!pr) return ghHttpError(404, { message: "Not Found" });
      const out = api.slurp ? paginate(pr.files, 100) : pr.files;
      return { exitCode: 0, stdout: JSON.stringify(out), stderr: "" };
    }

    // GET repos/:o/:r/pulls/:n/reviews
    const reviewsMatch = /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/reviews$/.exec(path);
    if (api.method === "GET" && reviewsMatch) {
      if (this.faults.failReviewsStatus) {
        return ghHttpError(this.faults.failReviewsStatus, {
          message: `Injected reviews HTTP ${this.faults.failReviewsStatus}`,
        });
      }
      const pr = this.prs.get(Number(reviewsMatch[1]));
      if (!pr) return ghHttpError(404, { message: "Not Found" });
      const out = api.slurp ? paginate(pr.reviews, 100) : pr.reviews;
      return { exitCode: 0, stdout: JSON.stringify(out), stderr: "" };
    }

    // POST repos/:o/:r/pulls/:n/reviews
    if (api.method === "POST" && reviewsMatch) {
      const pr = this.prs.get(Number(reviewsMatch[1]));
      if (!pr) return ghHttpError(404, { message: "Not Found" });
      if (this.faults.submitDelayMs) await sleep(this.faults.submitDelayMs);
      if (this.faults.submitHttpError) {
        return ghHttpError(
          this.faults.submitHttpError.status,
          this.faults.submitHttpError.body,
        );
      }
      const id = this.allocateId();
      const event = typeof body.event === "string" ? body.event : null;
      const state: MockGhReview["state"] =
        event === "APPROVE"
          ? "APPROVED"
          : event === "REQUEST_CHANGES"
            ? "CHANGES_REQUESTED"
            : event === "COMMENT"
              ? "COMMENTED"
              : "PENDING";
      const now = new Date().toISOString();
      const review: MockGhReview = {
        id,
        node_id: `PRR_${id}`,
        user: { login: "octocat" },
        body: typeof body.body === "string" ? body.body : "",
        state,
        submitted_at: state === "PENDING" ? null : now,
        html_url: `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}#pullrequestreview-${id}`,
        commit_id:
          typeof body.commit_id === "string" ? body.commit_id : pr.headSha,
      };
      pr.reviews.unshift(review);
      const inline = Array.isArray(body.comments) ? body.comments : [];
      for (const item of inline as Array<Record<string, unknown>>) {
        const cid = this.allocateId();
        pr.comments.push({
          id: cid,
          user: { login: "octocat" },
          body: String(item.body ?? ""),
          path: String(item.path ?? ""),
          line: typeof item.line === "number" ? item.line : null,
          original_line: typeof item.line === "number" ? item.line : null,
          start_line: typeof item.start_line === "number" ? item.start_line : null,
          side: item.side === "LEFT" ? "LEFT" : "RIGHT",
          start_side:
            item.start_side === "LEFT" || item.start_side === "RIGHT"
              ? item.start_side
              : null,
          position: typeof item.line === "number" ? item.line : null,
          original_position: typeof item.line === "number" ? item.line : null,
          created_at: now,
          updated_at: now,
          pull_request_review_id: id,
          thread_id: `PRRT_${cid}`,
          is_resolved: false,
          viewer_can_resolve: true,
          viewer_can_unresolve: true,
          viewer_did_author: true,
        });
      }
      return { exitCode: 0, stdout: JSON.stringify(review), stderr: "" };
    }

    // POST repos/:o/:r/pulls/:n/reviews/:id/comments — ALWAYS 404 like real GitHub!
    const pendingReviewCommentMatch =
      /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/reviews\/(\d+)\/comments$/.exec(path);
    if (api.method === "POST" && pendingReviewCommentMatch) {
      return ghHttpError(404, {
        message: "Not Found",
        documentation_url:
          "https://docs.github.com/rest/pulls/reviews#create-a-review-for-a-pull-request",
      });
    }

    // POST repos/:o/:r/pulls/:n/reviews/:id/events
    const reviewEventMatch =
      /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/reviews\/(\d+)\/events$/.exec(path);
    if (api.method === "POST" && reviewEventMatch) {
      const pr = this.prs.get(Number(reviewEventMatch[1]));
      const reviewId = Number(reviewEventMatch[2]);
      const review = pr?.reviews.find((r) => r.id === reviewId);
      if (!pr || !review) return ghHttpError(404, { message: "Not Found" });
      if (this.faults.submitDelayMs) await sleep(this.faults.submitDelayMs);
      const event = String(body.event ?? "COMMENT");
      review.state =
        event === "APPROVE"
          ? "APPROVED"
          : event === "REQUEST_CHANGES"
            ? "CHANGES_REQUESTED"
            : "COMMENTED";
      if (typeof body.body === "string") review.body = body.body;
      review.submitted_at = new Date().toISOString();
      return { exitCode: 0, stdout: JSON.stringify(review), stderr: "" };
    }

    // GET/PUT/DELETE repos/:o/:r/pulls/:n/reviews/:id
    const reviewItemMatch =
      /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/reviews\/(\d+)$/.exec(path);
    if (api.method === "GET" && reviewItemMatch) {
      const pr = this.prs.get(Number(reviewItemMatch[1]));
      const reviewId = Number(reviewItemMatch[2]);
      const review = pr?.reviews.find((r) => r.id === reviewId);
      if (!review) return ghHttpError(404, { message: "Not Found" });
      return { exitCode: 0, stdout: JSON.stringify(review), stderr: "" };
    }
    if (api.method === "PUT" && reviewItemMatch) {
      const pr = this.prs.get(Number(reviewItemMatch[1]));
      const reviewId = Number(reviewItemMatch[2]);
      const review = pr?.reviews.find((r) => r.id === reviewId);
      if (!review) return ghHttpError(404, { message: "Not Found" });
      const body = (api.body ?? {}) as Record<string, unknown>;
      if (typeof body.body === "string") review.body = body.body;
      return { exitCode: 0, stdout: JSON.stringify(review), stderr: "" };
    }
    if (api.method === "DELETE" && reviewItemMatch) {
      const pr = this.prs.get(Number(reviewItemMatch[1]));
      const reviewId = Number(reviewItemMatch[2]);
      if (!pr) return ghHttpError(404, { message: "Not Found" });
      pr.reviews = pr.reviews.filter((r) => r.id !== reviewId);
      pr.comments = pr.comments.filter((c) => c.pull_request_review_id !== reviewId);
      return { exitCode: 0, stdout: "{}", stderr: "" };
    }

    // GET repos/:o/:r/pulls/:n/comments
    const commentsMatch = /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/comments$/.exec(path);
    if (api.method === "GET" && commentsMatch) {
      if (this.faults.syncCommentsDelayMs) {
        await sleep(this.faults.syncCommentsDelayMs);
      }
      if (this.faults.failCommentsStatus) {
        return ghHttpError(this.faults.failCommentsStatus, {
          message: `Injected comments HTTP ${this.faults.failCommentsStatus}`,
        });
      }
      const pr = this.prs.get(Number(commentsMatch[1]));
      if (!pr) return ghHttpError(404, { message: "Not Found" });
      const out = api.slurp ? paginate(pr.comments, 100) : pr.comments;
      return { exitCode: 0, stdout: JSON.stringify(out), stderr: "" };
    }

    // POST repos/:o/:r/pulls/:n/comments (reply)
    if (api.method === "POST" && commentsMatch) {
      const pr = this.prs.get(Number(commentsMatch[1]));
      if (!pr) return ghHttpError(404, { message: "Not Found" });
      const inReplyTo = Number(body.in_reply_to);
      const parent = pr.comments.find((c) => c.id === inReplyTo);
      if (!parent) return ghHttpError(404, { message: "Parent comment not found" });
      const id = this.allocateId();
      const now = new Date().toISOString();
      const reply: MockGhComment = {
        id,
        user: { login: "octocat" },
        body: String(body.body ?? ""),
        path: parent.path,
        line: parent.line,
        original_line: parent.original_line ?? parent.line,
        side: parent.side,
        position: parent.position,
        original_position: parent.original_position,
        created_at: now,
        updated_at: now,
        pull_request_review_id: parent.pull_request_review_id,
        in_reply_to_id: parent.in_reply_to_id ?? parent.id,
        thread_id: parent.thread_id,
        is_resolved: parent.is_resolved,
        viewer_did_author: true,
      };
      pr.comments.push(reply);
      return { exitCode: 0, stdout: JSON.stringify(reply), stderr: "" };
    }

    // PATCH / DELETE repos/:o/:r/pulls/comments/:id
    const singleCommentMatch =
      /^repos\/[^/]+\/[^/]+\/pulls\/comments\/(\d+)$/.exec(path);
    if (api.method === "PATCH" && singleCommentMatch) {
      const id = Number(singleCommentMatch[1]);
      for (const pr of this.prs.values()) {
        const target = pr.comments.find((c) => c.id === id);
        if (target) {
          if (typeof body.body === "string") target.body = body.body;
          target.updated_at = new Date().toISOString();
          return { exitCode: 0, stdout: JSON.stringify(target), stderr: "" };
        }
      }
      return ghHttpError(404, { message: "Not Found" });
    }
    if (api.method === "DELETE" && singleCommentMatch) {
      const id = Number(singleCommentMatch[1]);
      for (const pr of this.prs.values()) {
        const before = pr.comments.length;
        pr.comments = pr.comments.filter((c) => c.id !== id);
        if (pr.comments.length < before) {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
      }
      return ghHttpError(404, { message: "Not Found" });
    }

    // GET repos/:o/:r/issues/:n/comments
    const issueCommentsMatch =
      /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/.exec(path);
    if (api.method === "GET" && issueCommentsMatch) {
      if (this.faults.conversationDelayMs) {
        await sleep(this.faults.conversationDelayMs);
      }
      if (this.faults.failIssueCommentsStatus) {
        return ghHttpError(this.faults.failIssueCommentsStatus, {
          message: `Injected issue comments HTTP ${this.faults.failIssueCommentsStatus}`,
        });
      }
      const pr = this.prs.get(Number(issueCommentsMatch[1]));
      if (!pr) return ghHttpError(404, { message: "Not Found" });
      const out = api.slurp ? paginate(pr.issueComments, 100) : pr.issueComments;
      return { exitCode: 0, stdout: JSON.stringify(out), stderr: "" };
    }

    // GET repos/:o/:r/issues/:n/timeline
    const timelineMatch =
      /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/timeline$/.exec(path);
    if (api.method === "GET" && timelineMatch) {
      if (this.faults.conversationDelayMs) {
        await sleep(this.faults.conversationDelayMs);
      }
      if (this.faults.failTimelineStatus) {
        return ghHttpError(this.faults.failTimelineStatus, {
          message: `Injected timeline HTTP ${this.faults.failTimelineStatus}`,
        });
      }
      const pr = this.prs.get(Number(timelineMatch[1]));
      if (!pr) return ghHttpError(404, { message: "Not Found" });
      const out = api.slurp
        ? paginate(pr.timelineEvents, 100)
        : pr.timelineEvents;
      return { exitCode: 0, stdout: JSON.stringify(out), stderr: "" };
    }

    // GET repos/:o/:r/git/ref/heads/<rawRef> — reject %2F just like real GitHub!
    const gitRefMatch = /^repos\/[^/]+\/[^/]+\/git\/ref\/heads\/(.+)$/.exec(path);
    if (api.method === "GET" && gitRefMatch) {
      const rawRef = gitRefMatch[1]!;
      if (/%2f/i.test(rawRef)) {
        return ghHttpError(404, { message: "Not Found" });
      }
      const pr = [...this.prs.values()].find((p) => p.headRefName === rawRef);
      if (!pr) return ghHttpError(404, { message: "Not Found" });
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ref: `refs/heads/${pr.headRefName}`,
          object: { sha: pr.headSha, type: "commit" },
        }),
        stderr: "",
      };
    }

    // GET / PUT repos/:o/:r/contents/<encodedPath>
    const contentsMatch = /^repos\/[^/]+\/[^/]+\/contents\/(.+)$/.exec(path);
    if (contentsMatch && api.method === "GET") {
      const filePath = contentsMatch[1]!
        .split("/")
        .map(decodeURIComponent)
        .join("/");
      const refSha = api.searchParams.get("ref") ?? "";
      for (const pr of this.prs.values()) {
        const snapshot =
          (refSha && pr.filesBySha[refSha]) || pr.filesBySha[pr.headSha];
        if (snapshot && filePath in snapshot) {
          const text = snapshot[filePath]!;
          if (api.accept.includes("application/vnd.github.raw+json")) {
            return { exitCode: 0, stdout: text, stderr: "" };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              name: filePath.split("/").pop(),
              path: filePath,
              sha: blobSha(text),
              encoding: "base64",
              content: Buffer.from(text, "utf-8").toString("base64"),
            }),
            stderr: "",
          };
        }
      }
      return ghHttpError(404, { message: "Not Found" });
    }

    if (contentsMatch && api.method === "PUT") {
      const filePath = contentsMatch[1]!
        .split("/")
        .map(decodeURIComponent)
        .join("/");
      const branch = String(body.branch ?? "");
      const pr =
        [...this.prs.values()].find((p) => p.headRefName === branch) ??
        this.getPr(42);
      const currentFiles = { ...(pr.filesBySha[pr.headSha] ?? {}) };
      const currentText = currentFiles[filePath];
      if (currentText === undefined) {
        return ghHttpError(404, { message: "File not found on branch" });
      }
      if (typeof body.sha === "string" && body.sha !== blobSha(currentText)) {
        return ghHttpError(409, {
          message: `${filePath} does not match ${body.sha}`,
        });
      }
      const nextText = Buffer.from(String(body.content ?? ""), "base64").toString(
        "utf-8",
      );
      const prevSha = pr.headSha;
      const newSha = makeCommitSha(`suggestion-${filePath}-${this.nextId++}`);
      currentFiles[filePath] = nextText;
      pr.filesBySha[newSha] = currentFiles;
      pr.headSha = newSha;
      pr.diff = buildPrDiffFromFiles(pr);
      pr.commits.push({
        sha: newSha,
        commit: {
          message: String(body.message ?? `Apply suggestion to ${filePath}`),
          author: { name: "octocat", date: new Date().toISOString() },
        },
        author: { login: "octocat" },
        parents: [{ sha: prevSha }],
        patch: makeUnifiedDiffForFile(filePath, currentText, nextText),
      });
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          content: { path: filePath, sha: blobSha(nextText) },
          commit: { sha: newSha },
        }),
        stderr: "",
      };
    }

    return ghHttpError(404, {
      message: `fake-gh: unhandled REST ${api.method} ${api.rawEndpoint}`,
    });
  }
}

async function findFreePort(): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Could not determine free port")));
        return;
      }
      server.close(() => resolvePromise(addr.port));
    });
  });
}

async function startMockGhServer(state: GhMockState): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(async (req, res) => {
    const pathname = (req.url ?? "/").split("?")[0];
    if (req.method === "POST" && pathname === "/__gh") {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
          argv: string[];
          stdin: string;
        };
        const result = await state.handle(payload.argv ?? [], payload.stdin ?? "");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result));
      } catch (error) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            exitCode: 1,
            stdout: "",
            stderr: `mock-gh error: ${error instanceof Error ? error.message : String(error)}\n`,
          }),
        );
      }
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Mock GitHub server failed to bind");
  }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise());
      }),
  };
}

function createTempRepo(root: string): {
  repo: string;
  storage: string;
  config: string;
  binDir: string;
} {
  const repo = join(root, "repo");
  const storage = join(root, "storage");
  const config = join(root, "config");
  const binDir = join(root, "bin");
  for (const dir of [repo, storage, config, binDir]) {
    mkdirSync(dir, { recursive: true });
  }
  // Backend expects a client directory stub; Vite serves the real UI on :4197.
  mkdirSync(join(repo, "dist", "client"), { recursive: true });
  writeFileSync(join(repo, "dist", "client", "index.html"), "<!doctype html>\n");
  writeFileSync(join(repo, ".gitignore"), "dist/\n");
  writeFileSync(join(repo, "README.md"), "# diffing gh-pr e2e fixture\n");

  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/acme/diffing-demo.git");
  git("-c", "user.email=e2e@diffing.test", "-c", "user.name=e2e", "add", ".");
  git("-c", "user.email=e2e@diffing.test", "-c", "user.name=e2e", "commit", "-qm", "init");

  const ghBin = join(binDir, "gh");
  copyFileSync(FAKE_GH_SOURCE, ghBin);
  chmodSync(ghBin, 0o755);

  return { repo, storage, config, binDir };
}

async function spawnBackend(opts: {
  repo: string;
  storage: string;
  config: string;
  binDir: string;
  mockGhUrl: string;
  prNumber: number;
}): Promise<{ child: ChildProcess; url: string }> {
  const port = await findFreePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DIFFING_STORAGE_ROOT: opts.storage,
    DIFFING_CONFIG_DIR: opts.config,
    FAKE_GH_URL: opts.mockGhUrl,
    PATH: `${opts.binDir}:${process.env.PATH ?? ""}`,
  };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  delete env.GITHUB_API_TOKEN;

  const child = spawn(
    process.execPath,
    [
      join(PKG_ROOT, "node_modules/tsx/dist/cli.mjs"),
      join(PKG_ROOT, "src/cli.ts"),
      "--web",
      "--no-open",
      "--new-session",
      "--insecure-no-auth",
      "--skip-setup",
      "--port",
      String(port),
      "--gh-pr",
      String(opts.prNumber),
    ],
    {
      cwd: opts.repo,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  const url = `http://127.0.0.1:${port}`;
  let stdout = "";
  let stderr = "";

  await new Promise<void>((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(
        new Error(
          `Timed out waiting for DIFFING_READY on ${url}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        ),
      );
    }, 25_000);

    const onError = (err: Error) => {
      clearTimeout(timer);
      reject(err);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      reject(
        new Error(
          `diffing backend exited early (code=${code}, signal=${signal})\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        ),
      );
    };

    child.once("error", onError);
    child.once("exit", onExit);

    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
      if (stderr.includes("DIFFING_READY")) {
        clearTimeout(timer);
        child.off("error", onError);
        child.off("exit", onExit);
        resolvePromise();
      }
    });
  });

  return { child, url };
}

async function stopChild(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolvePromise) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
      resolvePromise();
    }, 3_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolvePromise();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolvePromise();
    }
  });
}

export interface PrHarness {
  readonly serverUrl: string;
  readonly ghState: GhMockState;
  readonly storageDir: string;
  readonly configDir: string;
  activate(): Promise<void>;
  api(path: string, init?: RequestInit): Promise<Response>;
  restart(prNumber?: number): Promise<void>;
  cleanup(): Promise<void>;
}

export async function createPrHarness(initialPr = 42): Promise<PrHarness> {
  const root = mkdtempSync(join(tmpdir(), "diffing-gh-pr-e2e-"));
  const dirs = createTempRepo(root);
  const ghState = new GhMockState();
  const mockGh = await startMockGhServer(ghState);
  let active = await spawnBackend({
    ...dirs,
    mockGhUrl: mockGh.url,
    prNumber: initialPr,
  });

  const activate = async () => {
    const response = await fetch(`${VITE_ORIGIN}/__e2e/target`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: active.url }),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(
        `Failed to register E2E backend target (${response.status}): ${body}`,
      );
    }
  };

  return {
    get serverUrl() {
      return active.url;
    },
    ghState,
    storageDir: dirs.storage,
    configDir: dirs.config,
    activate,
    api(path: string, init?: RequestInit) {
      const target = `${active.url}${path.startsWith("/") ? path : `/${path}`}`;
      return fetch(target, init);
    },
    async restart(prNumber = initialPr) {
      await stopChild(active.child);
      active = await spawnBackend({
        ...dirs,
        mockGhUrl: mockGh.url,
        prNumber,
      });
      await activate();
    },
    async cleanup() {
      await stopChild(active.child);
      await mockGh.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
