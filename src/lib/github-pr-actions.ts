/**
 * GitHub PR author/reviewer mutations and conversation fetchers that sit
 * beside the core review-submit transport in github.ts.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  execWithInput,
  formatGithubErrors,
  ghHostnameArgs,
  githubApiBase,
  githubGraphqlUrl,
  isAmbiguousSubmitError,
  parseGhPaginatedJson,
  readGithubToken,
  withGithubRetry,
  type GhReviewComment,
  type ResolvedPr,
} from "./github.js";
import { applySuggestionToContent } from "./apply-suggestion.js";
import {
  issueCommentFromGh,
  timelineEventFromGh,
} from "./pr-timeline.js";
import type {
  PrIssueComment,
  PrTimelineEvent,
} from "./pr-session.js";

const execFileAsync = promisify(execFile);
const GH_REQUEST_TIMEOUT_MS = 45_000;

export interface GhActionResult {
  ok: boolean;
  error?: string;
  htmlUrl?: string;
  sha?: string;
  ambiguousOutcome?: boolean;
}

export interface PendingReviewAttachResult {
  ok: boolean;
  attached: number;
  failed: number;
  attachedIndexes: number[];
  failedIndexes: number[];
  failedErrors: Array<{ index: number; error: string }>;
  error?: string;
  ambiguousOutcome?: boolean;
}

async function ghApiJson(
  resolved: ResolvedPr,
  method: string,
  endpoint: string,
  body?: unknown,
): Promise<
  | { ok: true; json: any; stdout: string }
  | { ok: false; error: string; ambiguousOutcome?: boolean }
> {
  const run = async () => {
    if (body !== undefined) {
      const { stdout } = await execWithInput(
        "gh",
        [
          "api",
          ...ghHostnameArgs(resolved),
          "--method",
          method,
          endpoint,
          "-H",
          "Accept: application/vnd.github+json",
          "--input",
          "-",
        ],
        JSON.stringify(body),
      );
      return {
        ok: true as const,
        json: stdout.trim() ? JSON.parse(stdout) : {},
        stdout,
      };
    }
    const { stdout } = await execFileAsync(
      "gh",
      [
        "api",
        ...ghHostnameArgs(resolved),
        "--method",
        method,
        endpoint,
        "-H",
        "Accept: application/vnd.github+json",
      ],
      {
        encoding: "utf-8",
        timeout: GH_REQUEST_TIMEOUT_MS,
        maxBuffer: 20 * 1024 * 1024,
      },
    );
    return {
      ok: true as const,
      json: stdout.trim() ? JSON.parse(stdout) : {},
      stdout,
    };
  };
  try {
    return method.toUpperCase() === "GET"
      ? await withGithubRetry(run)
      : await run();
  } catch (error: any) {
    return {
      ok: false,
      error: githubActionError(error),
      ...(isAmbiguousSubmitError(error) ? { ambiguousOutcome: true } : {}),
    };
  }
}

function githubActionError(error: any): string {
  const stdout = typeof error?.stdout === "string" ? error.stdout : "";
  try {
    const parsed = JSON.parse(stdout) as {
      message?: string;
      errors?: unknown;
    };
    const formatted = formatGithubErrors(parsed.errors);
    if (parsed.message && formatted) return `${parsed.message}: ${formatted}`;
    if (parsed.message) return parsed.message;
    if (formatted) return formatted;
  } catch {
    // fall through
  }
  return String(error?.stderr || error?.message || "GitHub request failed")
    .trim()
    .slice(0, 500);
}

export async function fetchIssueCommentsViaGh(
  resolved: ResolvedPr,
): Promise<PrIssueComment[]> {
  const endpoint = `repos/${resolved.owner}/${resolved.repo}/issues/${resolved.pullNumber}/comments?per_page=100`;
  const { stdout } = await withGithubRetry(() =>
    execFileAsync(
      "gh",
      [
        "api",
        ...ghHostnameArgs(resolved),
        endpoint,
        "--paginate",
        "--slurp",
        "-H",
        "Accept: application/vnd.github+json",
      ],
      {
        encoding: "utf-8",
        maxBuffer: 20 * 1024 * 1024,
        timeout: GH_REQUEST_TIMEOUT_MS,
      },
    ),
  );
  return parseGhPaginatedJson(stdout)
    .map(issueCommentFromGh)
    .filter((item): item is PrIssueComment => item != null);
}

export async function fetchPrTimelineEventsDetailedViaGh(
  resolved: ResolvedPr,
): Promise<{ events: PrTimelineEvent[]; truncated: boolean }> {
  const endpoint = `repos/${resolved.owner}/${resolved.repo}/issues/${resolved.pullNumber}/timeline?per_page=100`;
  const { stdout } = await withGithubRetry(() =>
    execFileAsync(
      "gh",
      [
        "api",
        ...ghHostnameArgs(resolved),
        endpoint,
        "--paginate",
        "--slurp",
        "-H",
        "Accept: application/vnd.github+json",
      ],
      {
        encoding: "utf-8",
        maxBuffer: 20 * 1024 * 1024,
        timeout: GH_REQUEST_TIMEOUT_MS,
      },
    ),
  );
  const allKept: PrTimelineEvent[] = [];
  for (const raw of parseGhPaginatedJson(stdout)) {
    const item = timelineEventFromGh(raw);
    if (item) allKept.push(item);
  }
  const truncated = allKept.length > 200;
  return {
    events: truncated ? allKept.slice(-200) : allKept,
    truncated,
  };
}

export async function fetchPrTimelineEventsViaGh(
  resolved: ResolvedPr,
): Promise<PrTimelineEvent[]> {
  const { events } = await fetchPrTimelineEventsDetailedViaGh(resolved);
  return events;
}

export async function fetchPrConversationViaGh(resolved: ResolvedPr): Promise<{
  issueComments?: PrIssueComment[];
  timelineEvents?: PrTimelineEvent[];
  timelineTruncated?: boolean;
  warnings?: string[];
}> {
  const [issueRes, timelineRes] = await Promise.allSettled([
    fetchIssueCommentsViaGh(resolved),
    fetchPrTimelineEventsDetailedViaGh(resolved),
  ]);
  const warnings: string[] = [];
  let issueComments: PrIssueComment[] | undefined;
  let timelineEvents: PrTimelineEvent[] | undefined;
  let timelineTruncated: boolean | undefined;

  if (issueRes.status === "fulfilled") {
    issueComments = issueRes.value;
  } else {
    warnings.push(
      `Issue comments fetch failed: ${issueRes.reason instanceof Error ? issueRes.reason.message : String(issueRes.reason)}`,
    );
  }
  if (timelineRes.status === "fulfilled") {
    timelineEvents = timelineRes.value.events;
    timelineTruncated = timelineRes.value.truncated;
  } else {
    warnings.push(
      `Timeline fetch failed: ${timelineRes.reason instanceof Error ? timelineRes.reason.message : String(timelineRes.reason)}`,
    );
  }
  return {
    issueComments,
    timelineEvents,
    timelineTruncated,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export function pendingReviewCommentPayload(
  comment: GhReviewComment,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    body: comment.body,
    path: comment.path,
    line: comment.line,
    side: comment.side,
  };
  if (comment.start_line != null) payload.start_line = comment.start_line;
  if (comment.start_side) payload.start_side = comment.start_side;
  return payload;
}

async function githubGraphqlRequest(
  resolved: ResolvedPr,
  query: string,
  variables: Record<string, unknown>,
  options?: { authSource?: "gh" | "token"; token?: string },
): Promise<
  | { ok: true; data: any }
  | { ok: false; error: string; ambiguousOutcome?: boolean }
> {
  const authSource = options?.authSource ?? "gh";
  if (authSource === "token") {
    const token = options?.token ?? readGithubToken();
    if (!token) {
      return { ok: false, error: "No GitHub token available for GraphQL request" };
    }
    try {
      const res = await fetch(githubGraphqlUrl(resolved.host), {
        method: "POST",
        signal: AbortSignal.timeout(GH_REQUEST_TIMEOUT_MS),
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json",
          "User-Agent": "diffing-cli",
        },
        body: JSON.stringify({ query, variables }),
      });
      const text = await res.text().catch(() => "");
      let parsed: any = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        // ignore
      }
      if (!res.ok) {
        const detail = [parsed?.message, formatGithubErrors(parsed?.errors)]
          .filter(Boolean)
          .join(": ");
        return {
          ok: false,
          error: detail || `HTTP ${res.status}: ${text.slice(0, 500)}`,
        };
      }
      if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
        return {
          ok: false,
          error:
            formatGithubErrors(parsed.errors) ||
            "GitHub GraphQL request returned errors",
        };
      }
      return { ok: true, data: parsed?.data };
    } catch (error: any) {
      return {
        ok: false,
        error: error?.message || "Network error",
        ...(isAmbiguousSubmitError(error) ? { ambiguousOutcome: true } : {}),
      };
    }
  }

  try {
    const { stdout } = await execWithInput(
      "gh",
      ["api", "graphql", ...ghHostnameArgs(resolved), "--input", "-"],
      JSON.stringify({ query, variables }),
    );
    const parsed = stdout.trim() ? (JSON.parse(stdout) as any) : {};
    if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
      return {
        ok: false,
        error:
          formatGithubErrors(parsed.errors) ||
          "GitHub GraphQL request returned errors",
      };
    }
    return { ok: true, data: parsed?.data };
  } catch (error: any) {
    return {
      ok: false,
      error: githubActionError(error),
      ...(isAmbiguousSubmitError(error) ? { ambiguousOutcome: true } : {}),
    };
  }
}

const ADD_PENDING_THREAD_MUTATION = `
  mutation AddPendingThread($pullRequestReviewId: ID!, $path: String!, $body: String!, $line: Int!, $side: DiffSide!, $startLine: Int, $startSide: DiffSide) {
    addPullRequestReviewThread(input: {
      pullRequestReviewId: $pullRequestReviewId
      path: $path
      body: $body
      line: $line
      side: $side
      startLine: $startLine
      startSide: $startSide
    }) { thread { id } }
  }
`;

export async function addCommentsToPendingReviewViaGraphql(
  resolved: ResolvedPr,
  reviewId: number,
  reviewNodeId: string | undefined,
  comments: GhReviewComment[],
  options?: { authSource?: "gh" | "token"; token?: string },
): Promise<PendingReviewAttachResult> {
  if (comments.length === 0) {
    return {
      ok: true,
      attached: 0,
      failed: 0,
      attachedIndexes: [],
      failedIndexes: [],
      failedErrors: [],
    };
  }
  const authSource = options?.authSource ?? "gh";
  let nodeId = reviewNodeId;
  if (!nodeId) {
    const endpoint = `repos/${resolved.owner}/${resolved.repo}/pulls/${resolved.pullNumber}/reviews/${reviewId}`;
    let reviewResult:
      | { ok: true; json: any }
      | { ok: false; error: string; ambiguousOutcome?: boolean };
    if (authSource === "token") {
      const token = options?.token ?? readGithubToken();
      if (!token) {
        const error = "No GitHub token available to load pending review";
        return {
          ok: false,
          attached: 0,
          failed: comments.length,
          attachedIndexes: [],
          failedIndexes: comments.map((_, i) => i),
          failedErrors: comments.map((_, index) => ({ index, error })),
          error,
        };
      }
      reviewResult = await githubRestJson(resolved, token, "GET", endpoint);
    } else {
      reviewResult = await ghApiJson(resolved, "GET", endpoint);
    }
    if (!reviewResult.ok) {
      return {
        ok: false,
        attached: 0,
        failed: comments.length,
        attachedIndexes: [],
        failedIndexes: comments.map((_, i) => i),
        failedErrors: comments.map((_, index) => ({
          index,
          error: reviewResult.error,
        })),
        error: reviewResult.error,
        ...(reviewResult.ambiguousOutcome ? { ambiguousOutcome: true } : {}),
      };
    }
    if (typeof reviewResult.json?.node_id !== "string" || !reviewResult.json.node_id) {
      const error = `Pending review #${reviewId} did not include a GraphQL node_id`;
      return {
        ok: false,
        attached: 0,
        failed: comments.length,
        attachedIndexes: [],
        failedIndexes: comments.map((_, i) => i),
        failedErrors: comments.map((_, index) => ({ index, error })),
        error,
      };
    }
    nodeId = reviewResult.json.node_id;
  }

  const attachedIndexes: number[] = [];
  const failedIndexes: number[] = [];
  const failedErrors: Array<{ index: number; error: string }> = [];
  let ambiguousOutcome = false;

  for (let index = 0; index < comments.length; index++) {
    const comment = comments[index];
    const variables: Record<string, unknown> = {
      pullRequestReviewId: nodeId,
      path: comment.path,
      body: comment.body,
      line: comment.line,
      side: comment.side,
    };
    if (comment.start_line != null) {
      variables.startLine = comment.start_line;
      variables.startSide = comment.start_side ?? comment.side;
    }
    const result = await githubGraphqlRequest(
      resolved,
      ADD_PENDING_THREAD_MUTATION,
      variables,
      options,
    );
    if (result.ok && result.data?.addPullRequestReviewThread?.thread?.id) {
      attachedIndexes.push(index);
    } else {
      const error = result.ok
        ? "GitHub GraphQL did not return a created thread id"
        : result.error;
      failedIndexes.push(index);
      failedErrors.push({ index, error });
      if (!result.ok && result.ambiguousOutcome) ambiguousOutcome = true;
    }
  }

  return {
    ok: failedIndexes.length === 0,
    attached: attachedIndexes.length,
    failed: failedIndexes.length,
    attachedIndexes,
    failedIndexes,
    failedErrors,
    error: failedErrors[0]?.error,
    ...(ambiguousOutcome ? { ambiguousOutcome: true } : {}),
  };
}

export async function addCommentsToPendingReviewViaGh(
  resolved: ResolvedPr,
  reviewId: number,
  comments: GhReviewComment[],
  options?: { reviewNodeId?: string; authSource?: "gh" | "token"; token?: string },
): Promise<PendingReviewAttachResult> {
  return addCommentsToPendingReviewViaGraphql(
    resolved,
    reviewId,
    options?.reviewNodeId,
    comments,
    options,
  );
}

export async function updatePendingReviewBodyViaGh(
  resolved: ResolvedPr,
  reviewId: number,
  body: string,
  options?: { authSource?: "gh" | "token"; token?: string },
): Promise<GhActionResult> {
  const endpoint = `repos/${resolved.owner}/${resolved.repo}/pulls/${resolved.pullNumber}/reviews/${reviewId}`;
  if (options?.authSource === "token") {
    const token = options.token ?? readGithubToken();
    if (!token) {
      return { ok: false, error: "No GitHub token available to update pending review" };
    }
    const result = await githubRestJson(resolved, token, "PUT", endpoint, {
      body,
    });
    if (!result.ok) return result;
    return {
      ok: true,
      htmlUrl:
        typeof result.json?.html_url === "string"
          ? result.json.html_url
          : undefined,
    };
  }
  const result = await ghApiJson(resolved, "PUT", endpoint, { body });
  if (!result.ok) return result;
  return {
    ok: true,
    htmlUrl:
      typeof result.json?.html_url === "string"
        ? result.json.html_url
        : undefined,
  };
}

export async function updatePrMetadataViaGh(
  resolved: ResolvedPr,
  fields: { title?: string; body?: string },
): Promise<GhActionResult> {
  const payload: Record<string, string> = {};
  if (typeof fields.title === "string") payload.title = fields.title;
  if (typeof fields.body === "string") payload.body = fields.body;
  if (Object.keys(payload).length === 0) {
    return { ok: false, error: "title or body is required" };
  }
  const result = await ghApiJson(
    resolved,
    "PATCH",
    `repos/${resolved.owner}/${resolved.repo}/pulls/${resolved.pullNumber}`,
    payload,
  );
  if (!result.ok) return result;
  return { ok: true, htmlUrl: result.json.html_url };
}

export async function setPrOpenStateViaGh(
  resolved: ResolvedPr,
  state: "open" | "closed",
): Promise<GhActionResult> {
  const result = await ghApiJson(
    resolved,
    "PATCH",
    `repos/${resolved.owner}/${resolved.repo}/pulls/${resolved.pullNumber}`,
    { state },
  );
  if (!result.ok) return result;
  return { ok: true, htmlUrl: result.json.html_url };
}

export async function mergePullRequestViaGh(
  resolved: ResolvedPr,
  input: {
    method: "merge" | "squash" | "rebase";
    expectedHeadSha: string;
    commitTitle?: string;
    commitMessage?: string;
  },
): Promise<GhActionResult> {
  const result = await ghApiJson(
    resolved,
    "PUT",
    `repos/${resolved.owner}/${resolved.repo}/pulls/${resolved.pullNumber}/merge`,
    {
      merge_method: input.method,
      sha: input.expectedHeadSha,
      ...(input.commitTitle ? { commit_title: input.commitTitle } : {}),
      ...(input.commitMessage ? { commit_message: input.commitMessage } : {}),
    },
  );
  if (!result.ok) return result;
  return {
    ok: true,
    sha: typeof result.json.sha === "string" ? result.json.sha : undefined,
  };
}

export async function fetchRefShaViaGh(
  resolved: Pick<ResolvedPr, "owner" | "repo" | "host">,
  refName: string,
): Promise<string | null> {
  const trimmed = refName.replace(/^refs\/heads\//, "");
  const encoded = trimmed.split("/").map(encodeURIComponent).join("/");
  const result = await ghApiJson(
    resolved as ResolvedPr,
    "GET",
    `repos/${resolved.owner}/${resolved.repo}/git/ref/heads/${encoded}`,
  );
  if (!result.ok) return null;
  const sha = result.json?.object?.sha;
  return typeof sha === "string" ? sha : null;
}

export async function applyPrSuggestionViaGh(input: {
  resolved: ResolvedPr;
  path: string;
  body: string;
  line: number;
  startLine?: number | null;
  side: "LEFT" | "RIGHT" | null;
  expectedHeadSha: string;
  headRefName: string;
  headOwner?: string;
  headRepo?: string;
  commitMessage?: string;
}): Promise<GhActionResult> {
  if (input.side === "LEFT") {
    return {
      ok: false,
      error: "Suggestions can only be applied to added or modified lines",
    };
  }
  const normalizedPath = input.path.replace(/\\/g, "/");
  if (
    !normalizedPath ||
    normalizedPath.startsWith("/") ||
    normalizedPath.includes("\0") ||
    normalizedPath.split("/").some((segment) => segment === "..")
  ) {
    return { ok: false, error: "Invalid file path for suggestion" };
  }
  const owner = input.headOwner || input.resolved.owner;
  const repo = input.headRepo || input.resolved.repo;
  const headResolved: ResolvedPr = {
    ...input.resolved,
    owner,
    repo,
  };
  const headSha = await fetchRefShaViaGh(headResolved, input.headRefName);
  if (!headSha) {
    return {
      ok: false,
      error: "Could not verify current PR head SHA before applying suggestion",
    };
  }
  if (headSha !== input.expectedHeadSha) {
    return {
      ok: false,
      error: `Head moved (expected ${input.expectedHeadSha.slice(0, 7)}, got ${headSha.slice(0, 7)})`,
    };
  }

  const encodedPath = normalizedPath
    .split("/")
    .map(encodeURIComponent)
    .join("/");
  const file = await ghApiJson(
    headResolved,
    "GET",
    `repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(input.expectedHeadSha)}`,
  );
  if (!file.ok) return file;
  const blobSha = file.json?.sha;
  const encoding = file.json?.encoding;
  const rawContent = file.json?.content;
  if (typeof blobSha !== "string" || typeof rawContent !== "string") {
    return { ok: false, error: "GitHub did not return file contents for that path" };
  }
  if (encoding !== "base64") {
    return {
      ok: false,
      error: `Unsupported file encoding from GitHub: ${String(encoding ?? "unknown")}`,
    };
  }
  const content = Buffer.from(rawContent.replace(/\n/g, ""), "base64").toString(
    "utf-8",
  );
  const applied = applySuggestionToContent({
    content,
    lineNumber: input.line,
    startLineNumber: input.startLine ?? undefined,
    body: input.body,
    side: "additions",
  });
  if (!applied.ok) return { ok: false, error: applied.error };

  const put = await ghApiJson(
    headResolved,
    "PUT",
    `repos/${owner}/${repo}/contents/${encodedPath}`,
    {
      message:
        input.commitMessage ??
        `Apply suggestion to ${input.path}`,
      content: Buffer.from(applied.content, "utf-8").toString("base64"),
      sha: blobSha,
      branch: input.headRefName,
    },
  );
  if (!put.ok) return put;
  const sha = put.json?.commit?.sha;
  return { ok: true, sha: typeof sha === "string" ? sha : undefined };
}

/** Token-path fallback used when `gh` is unavailable (same hosts as review submit). */
export async function githubRestJson(
  resolved: ResolvedPr,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<
  | { ok: true; json: any }
  | { ok: false; error: string; ambiguousOutcome?: boolean }
> {
  const url = `${githubApiBase(resolved.host)}${path.startsWith("/") ? path : `/${path}`}`;
  const isGet = method.toUpperCase() === "GET";
  const maxRetries = isGet ? 2 : 0;
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, {
        method,
        signal: AbortSignal.timeout(GH_REQUEST_TIMEOUT_MS),
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json",
          "User-Agent": "diffing-cli",
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      if (
        isGet &&
        attempt < maxRetries &&
        (res.status === 429 ||
          res.status === 502 ||
          res.status === 503 ||
          res.status === 504)
      ) {
        const retryAfter = Number(res.headers.get("retry-after"));
        const delayMs =
          Number.isFinite(retryAfter) && retryAfter >= 0
            ? Math.min(5_000, retryAfter * 1_000)
            : Math.min(5_000, 250 * 2 ** attempt);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      const text = await res.text();
      let json: any = {};
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        if (!res.ok) {
          return { ok: false, error: `HTTP ${res.status}: ${text.slice(0, 500)}` };
        }
        return { ok: false, error: "GitHub returned invalid JSON" };
      }
      if (!res.ok) {
        const detail = [
          typeof json.message === "string" ? json.message : undefined,
          formatGithubErrors(json.errors),
        ]
          .filter(Boolean)
          .join(": ");
        return {
          ok: false,
          error: detail || `HTTP ${res.status}: ${text.slice(0, 500)}`,
        };
      }
      return { ok: true, json };
    } catch (error: any) {
      return {
        ok: false,
        error: error?.message || "Network error",
        ...(isAmbiguousSubmitError(error) ? { ambiguousOutcome: true } : {}),
      };
    }
  }
}
