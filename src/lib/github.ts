import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type {
  PrSession,
  PrExistingComment,
  PrExistingReview,
  PrAuthor,
  PrMergeable,
  PrState,
} from "./pr-session.js";
import { quoteGitPath } from "./git-path.js";
import type { ReviewComment } from "./types.js";

export { classifyPrComments } from "./pr-comments.js";

const execFileAsync = promisify(execFile);
const GH_REQUEST_TIMEOUT_MS = 45_000;
const GH_FILES_DIFF_TIMEOUT_MS = 120_000;
const GH_MAX_OUTPUT_BYTES = 20 * 1024 * 1024;

/** Format GitHub API `errors` arrays containing either strings or `{ message }` objects. */
export function formatGithubErrors(errors: unknown): string | undefined {
  if (!Array.isArray(errors)) return undefined;
  const parts = errors
    .map((item) => {
      if (typeof item === "string") return item.trim();
      if (
        item &&
        typeof item === "object" &&
        typeof (item as { message?: unknown }).message === "string"
      ) {
        return (item as { message: string }).message.trim();
      }
      return "";
    })
    .filter(Boolean);
  return parts.length > 0 ? parts.join("; ") : undefined;
}

/** True when a submit failure leaves it unknown whether GitHub persisted the review. */
export function isAmbiguousSubmitError(error: unknown): boolean {
  if (!error) return false;
  const e = error as {
    name?: string;
    code?: string | number;
    message?: string;
    stderr?: string;
  };
  const name = typeof e.name === "string" ? e.name : "";
  if (name === "AbortError" || name === "TimeoutError") return true;
  const code = typeof e.code === "string" ? e.code : "";
  if (
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "ETIMEDOUT" ||
    code === "UND_ERR_SOCKET"
  ) {
    return true;
  }
  const text = `${e.message ?? ""} ${e.stderr ?? ""}`;
  return /timed?\s*out|ECONNRESET|EPIPE|ETIMEDOUT|AbortError|TimeoutError|socket hang up|terminated by SIGTERM/i.test(
    text,
  );
}

function isRetryableGithubError(error: unknown): {
  retryable: boolean;
  delayMs?: number;
} {
  if (!error) return { retryable: false };
  const e = error as {
    status?: number;
    message?: string;
    stderr?: string;
    stdout?: string;
    headers?: { get?: (name: string) => string | null };
  };
  const status = typeof e.status === "number" ? e.status : undefined;
  const text = `${e.message ?? ""}\n${e.stderr ?? ""}\n${e.stdout ?? ""}`;
  const isTransient =
    status === 429 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    /\bHTTP\s+(?:429|502|503|504)\b/i.test(text) ||
    /secondary rate limit/i.test(text);
  if (!isTransient) return { retryable: false };

  const retryAfterHeader = e.headers?.get?.("retry-after") ?? undefined;
  const retryAfterMatch = /retry-after\s*[:=]\s*(\d+)/i.exec(text);
  const rawSeconds = retryAfterHeader ?? retryAfterMatch?.[1];
  if (rawSeconds != null) {
    const parsed = Number(rawSeconds);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return { retryable: true, delayMs: Math.min(5_000, parsed * 1_000) };
    }
  }
  return { retryable: true };
}

/** Bounded retry (up to 2 retries) on transient 429/502/503/504 errors for idempotent GETs. */
export async function withGithubRetry<T>(
  fn: () => Promise<T>,
  maxRetries = 2,
): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      const check = isRetryableGithubError(error);
      if (!check.retryable || attempt >= maxRetries) throw error;
      const delayMs = check.delayMs ?? Math.min(5_000, 250 * 2 ** attempt);
      attempt += 1;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

/**
 * Parse `gh api --paginate` output. Without `--slurp`, each page is a separate
 * JSON value concatenated on stdout. With `--slurp`, pages are wrapped in one
 * outer array. Either way this returns a flat list of items (or page objects).
 */
export function parseGhPaginatedDocuments(stdout: string): unknown[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  try {
    return [JSON.parse(trimmed)];
  } catch {
    // Concatenated JSON values from `gh api --paginate` without `--slurp`.
  }
  const values: unknown[] = [];
  let rest = trimmed;
  while (rest.length > 0) {
    try {
      values.push(JSON.parse(rest));
      break;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const match = /position (\d+)/i.exec(message);
      if (!match) throw error;
      const pos = Number(match[1]);
      values.push(JSON.parse(rest.slice(0, pos)));
      rest = rest.slice(pos).trim();
    }
  }
  return values;
}

export function flattenGhPages(docs: unknown[]): unknown[] {
  const out: unknown[] = [];
  for (const doc of docs) {
    if (!Array.isArray(doc)) continue;
    if (doc.length > 0 && doc.every((page) => Array.isArray(page))) {
      for (const page of doc) out.push(...page);
    } else {
      out.push(...doc);
    }
  }
  return out;
}

export function parseGhPaginatedJson(stdout: string): unknown[] {
  return flattenGhPages(parseGhPaginatedDocuments(stdout));
}

/** Execute a command with explicit stdin delivery, output limits, and timeout. */
export function execWithInput(
  command: string,
  args: string[],
  input: string,
  timeoutMs = GH_REQUEST_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (
      error?: Error & {
        stdout?: string;
        stderr?: string;
        code?: number | null;
      },
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      } else {
        resolve({ stdout, stderr });
      }
    };

    const append = (target: "stdout" | "stderr", chunk: Buffer | string) => {
      const text = chunk.toString();
      if (target === "stdout") stdout += text;
      else stderr += text;
      if (
        Buffer.byteLength(stdout) + Buffer.byteLength(stderr) >
        GH_MAX_OUTPUT_BYTES
      ) {
        child.kill("SIGTERM");
        finish(
          new Error("GitHub CLI response exceeded the 20 MB output limit"),
        );
      }
    };

    child.stdout.on("data", (chunk) => append("stdout", chunk));
    child.stderr.on("data", (chunk) => append("stderr", chunk));
    child.on("error", (error) => finish(error));
    child.on("close", (code, signal) => {
      if (settled) return;
      if (code === 0) return finish();
      const error = new Error(
        signal
          ? `GitHub CLI terminated by ${signal}`
          : `GitHub CLI exited with code ${code ?? "unknown"}`,
      ) as Error & { stdout?: string; stderr?: string; code?: number | null };
      error.code = code;
      finish(error);
    });

    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish(
        new Error(
          `GitHub CLI request timed out after ${Math.ceil(timeoutMs / 1000)} seconds`,
        ),
      );
    }, timeoutMs);

    child.stdin.on("error", () => {
      // The close/error event carries the actionable command failure.
    });
    child.stdin.end(input);
  });
}

export type AuthSource = "gh" | "token" | "none";

export interface GhCliInfo {
  available: boolean;
  authenticated: boolean;
  version?: string;
  user?: string;
}

/**
 * Probe the `gh` CLI: is it on `$PATH`, and is the user authenticated?
 * Never throws — returns a permissive `available: false` on any failure.
 */
export async function detectGhCli(host?: string): Promise<GhCliInfo> {
  try {
    const { stdout } = await execFileAsync("gh", ["--version"], {
      encoding: "utf-8",
      timeout: GH_REQUEST_TIMEOUT_MS,
    });
    const version = stdout.split("\n")[0]?.trim() || undefined;
    try {
      // `gh auth status` is inconsistent about which stream the "Logged in to
      // github.com as <user>" line lands on: older releases (and Windows
      // builds) emit it on stderr, newer ones on stdout. We don't care — we
      // search both, so the regex works regardless of where gh decided to
      // put the line.
      const authArgs = isGithubDotCom(host)
        ? ["auth", "status"]
        : ["auth", "status", "--hostname", host!];
      const result = await execFileAsync("gh", authArgs, {
        encoding: "utf-8",
        timeout: GH_REQUEST_TIMEOUT_MS,
      });
      const combined = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
      const userMatch = parseGhAuthStatusUser(combined);
      return {
        available: true,
        authenticated: true,
        version,
        user: userMatch,
      };
    } catch {
      return { available: true, authenticated: false, version };
    }
  } catch {
    return { available: false, authenticated: false };
  }
}

/**
 * Extract the GitHub username from `gh auth status` output. Exported for
 * unit tests — see `__tests__/github-auth.test.ts`.
 *
 * Real-world samples:
 *   `✓ Logged in to github.com account octocat (keyring)`        (gh 2.40+)
 *   `Logged in to github.com as octocat (oauth_token)`            (older gh)
 *   `  ✓ Logged in to github.com as octocat (~/.config/gh/hosts.yml)`
 */
export function parseGhAuthStatusUser(output: string): string | undefined {
  // Prefer the newer "account <user>" phrasing; fall back to "as <user>".
  const account = /Logged in to [^\s]+ account\s+([^\s(]+)/.exec(output);
  if (account) return account[1];
  const as = /Logged in to [^\s]+ as\s+([^\s(]+)/.exec(output);
  return as?.[1];
}

/** Read the most-preferred GitHub token from the env. */
export function readGithubToken(): string | null {
  const env = process.env;
  return env.GH_TOKEN || env.GITHUB_TOKEN || env.GITHUB_API_TOKEN || null;
}

/** Detect which auth source we'd actually use for an HTTP call. */
export function detectAuthSource(): AuthSource {
  if (readGithubToken()) return "token";
  // We can't tell if `gh` is logged in without shelling out; the caller can
  // do a quick `detectGhCli` check first and override.
  return "none";
}

// ── PR metadata ─────────────────────────────────────────────────────────

export interface PrMetadata {
  number: number;
  title: string;
  url: string;
  author: PrAuthor | null;
  baseSha: string;
  headSha: string;
  /** PR head branch name (e.g. `feature/foo`). May be empty on old `gh`. */
  baseRefName: string;
  /** PR base branch name (e.g. `main`). May be empty on old `gh`. */
  headRefName: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  owner: string;
  repo: string;
  diff: string;
  existingComments: PrExistingComment[];
  existingReviews: PrExistingReview[];
  existingReviewsFetchFailed?: boolean;
  existingCommentsFetchFailed?: boolean;
  threadStateUnavailable?: boolean;
  warnings?: string[];
  /** Merge-base of baseSha...headSha; used for old-file expansion. */
  mergeBaseSha?: string;
  /** Files-API completeness when the unified diff was synthesized. */
  diffCompleteness?: {
    listedFiles: number;
    omittedPatches: number;
    truncatedFiles?: number;
  };
  body?: string;
  state?: PrState;
  isDraft?: boolean;
  createdAt?: string;
  mergeable?: PrMergeable;
  mergeStateStatus?: string;
  maintainerCanModify?: boolean;
  headOwner?: string;
  headRepo?: string;
}

/**
 * Parse a `gh pr <ref>` input into `{ owner, repo, pullNumber [, host] }`. Accepts:
 *   - `1234`                              → uses the cwd repo (github.com or GHES)
 *   - `https://github.com/o/r/pull/1234`  → extracts from the URL
 *   - `https://ghe.example.com/o/r/pull/1`→ GitHub Enterprise Server / GHE Cloud
 *   - `o/r#1234`                          → shorthand (host from cwd when present)
 * If `cwdRepo` is provided, bare numbers and `o/r#1234` resolve against it.
 */
export interface ResolvedPr {
  owner: string;
  repo: string;
  pullNumber: number;
  /** The original input, for diagnostic / persistence. */
  ref: string;
  /**
   * GitHub host. `github.com` (or omitted) for github.com; a GHES / GHE Cloud
   * hostname otherwise (e.g. `github.company.com`). Used to route `gh -R` /
   * `gh api --hostname` and token REST calls.
   */
  host?: string;
}

/** Repo identity derived from a git remote or `gh repo view`. */
export interface DetectedRepo {
  owner: string;
  repo: string;
  /** Hostname including optional port (e.g. `ghe.example.com` or `ghe.local:8443`). */
  host: string;
}

/** True when the host is github.com (or unspecified, which we treat the same). */
export function isGithubDotCom(host?: string | null): boolean {
  return !host || host.toLowerCase() === "github.com";
}

/**
 * `gh -R` selector: `OWNER/REPO` on github.com, `HOST/OWNER/REPO` on GHES.
 * See `gh help environment` / `--repo [HOST/]OWNER/REPO`.
 */
export function ghRepoSelector(
  resolved: Pick<ResolvedPr, "owner" | "repo" | "host">,
): string {
  if (isGithubDotCom(resolved.host)) {
    return `${resolved.owner}/${resolved.repo}`;
  }
  return `${resolved.host}/${resolved.owner}/${resolved.repo}`;
}

/** Extra argv for `gh api` / GraphQL when targeting a non-github.com host. */
export function ghHostnameArgs(
  resolved: Pick<ResolvedPr, "host"> | { host?: string },
): string[] {
  if (isGithubDotCom(resolved.host)) return [];
  return ["--hostname", resolved.host as string];
}

/** REST API origin for token-based fetch (GHES uses `/api/v3`). */
export function githubApiBase(host?: string): string {
  if (isGithubDotCom(host)) return "https://api.github.com";
  const withScheme = host!.includes("://") ? host! : `https://${host}`;
  return `${withScheme.replace(/\/$/, "")}/api/v3`;
}

/** GraphQL endpoint for token-based fetch (GHES uses `/api/graphql`). */
export function githubGraphqlUrl(host?: string): string {
  if (isGithubDotCom(host)) return "https://api.github.com/graphql";
  const withScheme = host!.includes("://") ? host! : `https://${host}`;
  return `${withScheme.replace(/\/$/, "")}/api/graphql`;
}

/** Build a ResolvedPr from a persisted PR session (host optional for legacy JSON). */
export function resolvedFromSession(session: {
  owner: string;
  repo: string;
  pullNumber: number;
  ref: string;
  host?: string;
}): ResolvedPr {
  return {
    owner: session.owner,
    repo: session.repo,
    pullNumber: session.pullNumber,
    ref: session.ref,
    host: session.host,
  };
}

/**
 * Fetch one repository file exactly as it existed at a PR base/head SHA.
 * The raw media type preserves binary files while `gh` supplies the user's
 * existing GitHub/GHES authentication. A missing path at that revision is a
 * normal result for added/deleted files and is returned as `null`.
 */
export async function fetchPrFileContentViaGh(
  resolved: Pick<ResolvedPr, "owner" | "repo" | "host">,
  path: string,
  sha: string,
): Promise<Buffer | null> {
  const normalizedPath = path.replace(/\\/g, "/");
  if (
    !normalizedPath ||
    normalizedPath.startsWith("/") ||
    normalizedPath.includes("\0") ||
    normalizedPath.split("/").some((segment) => segment === "..")
  ) {
    throw new Error("Invalid repository file path");
  }

  const encodedPath = normalizedPath
    .split("/")
    .map(encodeURIComponent)
    .join("/");
  const endpoint = `repos/${encodeURIComponent(resolved.owner)}/${encodeURIComponent(resolved.repo)}/contents/${encodedPath}?ref=${encodeURIComponent(sha)}`;
  try {
    const { stdout } = await withGithubRetry(() =>
      execFileAsync(
        "gh",
        [
          "api",
          ...ghHostnameArgs(resolved),
          endpoint,
          "-H",
          "Accept: application/vnd.github.raw+json",
        ],
        {
          encoding: "buffer",
          maxBuffer: GH_MAX_OUTPUT_BYTES,
          timeout: GH_REQUEST_TIMEOUT_MS,
        },
      ),
    );
    return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
  } catch (error) {
    const details = error as Error & {
      stderr?: string | Buffer;
      stdout?: string | Buffer;
    };
    const output = `${details.message}\n${details.stderr?.toString() ?? ""}\n${details.stdout?.toString() ?? ""}`;
    if (/\bHTTP\s+404\b/i.test(output) || /\bnot found\b/i.test(output))
      return null;
    throw error;
  }
}

/**
 * Parse a git remote URL into `{ host, owner, repo }`.
 * Supports scp-like SSH, `ssh://`, and `https://` for github.com and GHES.
 */
export function parseGitRemoteUrl(url: string): DetectedRepo | null {
  const trimmed = url.trim();
  if (!trimmed) return null;

  // scp-like: git@host:owner/repo.git  (also org-1234@github.com:owner/repo.git)
  // Reject URL schemes so we don't treat `https://…` as scp.
  if (!trimmed.includes("://")) {
    const scp =
      /^(?:[^@\s]+@)?([^:\s]+):([^/\s]+)\/([^/\s]+?)(?:\.git)?\s*$/.exec(
        trimmed,
      );
    if (scp) {
      return { host: scp[1], owner: scp[2], repo: scp[3] };
    }
  }

  // URL forms: https://host/owner/repo.git, ssh://git@host/owner/repo.git
  try {
    const normalized = trimmed.replace(/^git\+/, "");
    const u = new URL(normalized);
    // Prefer `.host` so GHES with a non-default port keeps it (hostname strips port).
    const host = u.host;
    const parts = u.pathname.replace(/^\/+/, "").split("/").filter(Boolean);
    if (host && parts.length >= 2) {
      const owner = parts[0];
      const repo = parts[1].replace(/\.git$/i, "");
      if (owner && repo) return { host, owner, repo };
    }
  } catch {
    // not a URL
  }
  return null;
}

export function parsePrRef(
  input: string,
  cwdRepo?: { owner: string; repo: string; host?: string },
): ResolvedPr {
  const trimmed = input.trim();
  // URL form — github.com *and* enterprise hosts
  const urlMatch = /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)/i.exec(
    trimmed,
  );
  if (urlMatch) {
    return {
      host: urlMatch[1],
      owner: urlMatch[2],
      repo: urlMatch[3],
      pullNumber: Number(urlMatch[4]),
      ref: trimmed,
    };
  }
  // `o/r#1234` shorthand (host inherited from cwd when available)
  const shorthand = /^([^/\s]+)\/([^#\s]+)#(\d+)$/.exec(trimmed);
  if (shorthand) {
    return {
      owner: shorthand[1],
      repo: shorthand[2],
      pullNumber: Number(shorthand[3]),
      ref: trimmed,
      host: cwdRepo?.host,
    };
  }
  // bare number — use cwd repo
  const bare = /^#?(\d+)$/.exec(trimmed);
  if (bare && cwdRepo) {
    return {
      owner: cwdRepo.owner,
      repo: cwdRepo.repo,
      pullNumber: Number(bare[1]),
      ref: trimmed,
      host: cwdRepo.host,
    };
  }
  if (bare) {
    throw new Error(
      `Cannot resolve bare PR number "${trimmed}" — run from inside the target repo, or pass a full URL or \`owner/repo#1234\`.`,
    );
  }
  throw new Error(`Unrecognised PR ref: ${trimmed}`);
}

/**
 * Best-effort: derive `{ host, owner, repo }` for the current working directory
 * from `git remote get-url origin`, then fall back to `gh repo view` (which
 * understands GHES remotes when `gh` is logged in to that host).
 */
export async function detectCwdRepo(): Promise<DetectedRepo | null> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["remote", "get-url", "origin"],
      { encoding: "utf-8", timeout: GH_REQUEST_TIMEOUT_MS },
    );
    const parsed = parseGitRemoteUrl(stdout.trim());
    if (parsed) return parsed;
  } catch {
    // fall through to gh
  }

  // `gh repo view` resolves the repo (and host) from the local git remote even
  // on GHES, provided the user is authenticated to that host.
  try {
    const { stdout } = await execFileAsync(
      "gh",
      ["repo", "view", "--json", "nameWithOwner,url"],
      { encoding: "utf-8", timeout: GH_REQUEST_TIMEOUT_MS },
    );
    const data = JSON.parse(stdout) as { nameWithOwner?: string; url?: string };
    if (data.url) {
      const fromUrl = parseGitRemoteUrl(data.url);
      if (fromUrl) return fromUrl;
    }
    if (data.nameWithOwner) {
      const [owner, repo] = data.nameWithOwner.split("/");
      if (owner && repo) {
        return { owner, repo, host: "github.com" };
      }
    }
  } catch {
    // fall through
  }
  return null;
}

/**
 * True only when a `gh pr diff` failure is GitHub's "diff too large" refusal
 * (HTTP 406). GitHub uses that status for both caps on the unified diff:
 * about 300 files (`PullRequest.diff too large`) and 20,000 lines
 * (`PullRequest.diff too_large`). Every other failure (auth, 404, network)
 * returns false so the caller's fail-hard semantics stay intact for them.
 */
export function isPrDiffTooLargeError(err: unknown): boolean {
  if (!err) return false;
  const e = err as { stderr?: string; message?: string };
  const text = `${e.stderr ?? ""} ${e.message ?? ""}`;
  return (
    /PullRequest\.diff too[_ ]large/i.test(text) ||
    /exceeded the maximum number of (?:files|lines)/i.test(text)
  );
}

/**
 * Build one `diff --git …` block from a GitHub "List pull request files"
 * item. Uses `quoteGitPath` so paths with spaces, quotes, or `" b/"` parse
 * cleanly. Pure renames (`status === "renamed"`, `patch == null`, `changes === 0`)
 * emit similarity + rename headers instead of a binary stub.
 */
export function assembleFileDiffBlock(file: any): string | null {
  if (!file || typeof file.filename !== "string") return null;
  const status = String(file.status ?? "modified");
  const filename = file.filename;
  const prev =
    typeof file.previous_filename === "string"
      ? file.previous_filename
      : filename;
  const patch = typeof file.patch === "string" ? file.patch : null;
  const oldHeader = quoteGitPath(`a/${prev}`);
  const newHeader = quoteGitPath(`b/${filename}`);
  const isPureRename =
    status === "renamed" && patch === null && Number(file.changes ?? 0) === 0;
  const lines: string[] = [`diff --git ${oldHeader} ${newHeader}`];
  if (status === "added") {
    lines.push("new file mode 100644");
  } else if (status === "removed") {
    lines.push("deleted file mode 100644");
  } else if (status === "renamed") {
    if (isPureRename) lines.push("similarity index 100%");
    lines.push(`rename from ${quoteGitPath(prev)}`);
    lines.push(`rename to ${quoteGitPath(filename)}`);
  }
  if (patch === null) {
    if (!isPureRename) {
      if (status === "added") {
        lines.push(`Binary files /dev/null and ${newHeader} differ`);
      } else if (status === "removed") {
        lines.push(`Binary files ${oldHeader} and /dev/null differ`);
      } else {
        lines.push(`Binary files ${oldHeader} and ${newHeader} differ`);
      }
    }
  } else {
    if (status === "added") {
      lines.push("--- /dev/null");
      lines.push(`+++ ${newHeader}`);
    } else if (status === "removed") {
      lines.push(`--- ${oldHeader}`);
      lines.push("+++ /dev/null");
    } else {
      lines.push(`--- ${oldHeader}`);
      lines.push(`+++ ${newHeader}`);
    }
    lines.push(patch);
  }
  return lines.join("\n");
}

/**
 * Fallback diff source when GitHub refuses the unified diff (about 300 files
 * or 20,000 lines): paginate the "List pull request files" REST endpoint via
 * `gh api --paginate` (the same transport `fetchExistingReviewsViaGh` /
 * `fetchExistingCommentsViaGh` use) and concatenate a unified diff from each
 * item's `patch`. Effective cap is ~30,000 files (100/page × 300 pages).
 * Throws on transport failure so the caller can surface it; a per-file
 * `patch == null` is not fatal.
 */
export async function fetchPrDiffViaFilesApi(resolved: ResolvedPr): Promise<{
  diff: string;
  listedFiles: number;
  omittedPatches: number;
}> {
  const endpoint = `repos/${resolved.owner}/${resolved.repo}/pulls/${resolved.pullNumber}/files?per_page=100`;
  let files: any[];
  try {
    const { stdout } = await withGithubRetry(() =>
      execFileAsync(
        "gh",
        ["api", ...ghHostnameArgs(resolved), endpoint, "--paginate", "--slurp"],
        // 100 MB: a 30k-file PR's per-file metadata can dwarf `gh pr diff`.
        {
          encoding: "utf-8",
          maxBuffer: 100 * 1024 * 1024,
          timeout: GH_FILES_DIFF_TIMEOUT_MS,
        },
      ),
    );
    files = parseGhPaginatedJson(stdout);
  } catch (err: any) {
    const stderr = err?.stderr || err?.message || "unknown error";
    throw new Error(`gh api files failed: ${stderr.trim()}`);
  }
  const blocks: string[] = [];
  let omittedPatches = 0;
  for (const file of files) {
    const isPureRename =
      file &&
      String(file.status ?? "") === "renamed" &&
      typeof file.patch !== "string" &&
      Number(file.changes ?? 0) === 0;
    if (
      file &&
      typeof file.filename === "string" &&
      typeof file.patch !== "string" &&
      !isPureRename
    ) {
      omittedPatches += 1;
    }
    const block = assembleFileDiffBlock(file);
    if (block) blocks.push(block);
  }
  return {
    diff: blocks.join("\n"),
    listedFiles: files.length,
    omittedPatches,
  };
}

/**
 * Fetch PR metadata + diff + existing review comments using `gh`.
 * Throws with a user-readable message on failure.
 */
export async function fetchPrMetadataViaGh(
  resolved: ResolvedPr,
): Promise<PrMetadata> {
  // `gh pr view <ref> -R [HOST/]OWNER/REPO --json ...` for the metadata.
  // `gh pr diff <ref> -R [HOST/]OWNER/REPO` for the unified diff.
  // `gh api --hostname HOST ...` for the existing comments (paginated).
  const args = ["-R", ghRepoSelector(resolved)];
  const warnings: string[] = [];

  const fetchMetaAndDiff = async (): Promise<{
    metaJson: any;
    diff: string;
    diffCompleteness: PrMetadata["diffCompleteness"];
  }> => {
    let metaJson: any;
    try {
      const { stdout } = await execFileAsync(
        "gh",
        [
          "pr",
          "view",
          String(resolved.pullNumber),
          ...args,
          "--json",
          "number,title,url,author,baseRefOid,headRefOid,baseRefName,headRefName,additions,deletions,changedFiles,headRepositoryOwner,headRepository",
        ],
        {
          encoding: "utf-8",
          maxBuffer: 20 * 1024 * 1024,
          timeout: GH_REQUEST_TIMEOUT_MS,
        },
      );
      metaJson = JSON.parse(stdout);
      try {
        const extra = await execFileAsync(
          "gh",
          [
            "pr",
            "view",
            String(resolved.pullNumber),
            ...args,
            "--json",
            "body,state,isDraft,createdAt,mergeable,mergeStateStatus,maintainerCanModify",
          ],
          {
            encoding: "utf-8",
            maxBuffer: 5 * 1024 * 1024,
            timeout: GH_REQUEST_TIMEOUT_MS,
          },
        );
        Object.assign(metaJson, JSON.parse(extra.stdout));
      } catch {
        // Older gh builds omit some fields; description/mergeability stay optional.
      }
    } catch (err: any) {
      const stderr = err?.stderr || err?.message || "unknown error";
      throw new Error(`gh pr view failed: ${stderr.trim()}`);
    }

    let diff = "";
    let diffCompleteness: PrMetadata["diffCompleteness"];
    try {
      const { stdout } = await execFileAsync(
        "gh",
        ["pr", "diff", String(resolved.pullNumber), ...args],
        {
          encoding: "utf-8",
          maxBuffer: 50 * 1024 * 1024,
          timeout: GH_REQUEST_TIMEOUT_MS,
        },
      );
      diff = stdout;
    } catch (err: any) {
      if (isPrDiffTooLargeError(err)) {
        const synthesized = await fetchPrDiffViaFilesApi(resolved);
        diff = synthesized.diff;
        const truncatedFiles = Math.max(
          0,
          Number(metaJson.changedFiles ?? 0) - synthesized.listedFiles,
        );
        diffCompleteness = {
          listedFiles: synthesized.listedFiles,
          omittedPatches: synthesized.omittedPatches,
          ...(truncatedFiles > 0 ? { truncatedFiles } : {}),
        };
      } else {
        const stderr = err?.stderr || err?.message || "unknown error";
        throw new Error(`gh pr diff failed: ${stderr.trim()}`);
      }
    }
    return { metaJson, diff, diffCompleteness };
  };

  let { metaJson, diff, diffCompleteness } = await fetchMetaAndDiff();
  try {
    const check = await execFileAsync(
      "gh",
      [
        "pr",
        "view",
        String(resolved.pullNumber),
        ...args,
        "--json",
        "headRefOid",
      ],
      {
        encoding: "utf-8",
        maxBuffer: 1 * 1024 * 1024,
        timeout: GH_REQUEST_TIMEOUT_MS,
      },
    );
    const verified = JSON.parse(check.stdout) as { headRefOid?: string };
    if (
      typeof verified.headRefOid === "string" &&
      verified.headRefOid &&
      verified.headRefOid !== metaJson.headRefOid
    ) {
      warnings.push(
        `PR head moved from ${String(metaJson.headRefOid).slice(0, 7)} to ${verified.headRefOid.slice(0, 7)} during fetch; retried once.`,
      );
      ;({ metaJson, diff, diffCompleteness } = await fetchMetaAndDiff());
    }
  } catch {
    // Non-fatal: keep the fetched snapshot when head re-verification fails transiently.
  }

  // Reviews / comments / submit always target the *base* repository (where
  // the PR lives). Using headRepositoryOwner here broke fork PRs — submit
  // would POST to the fork owner and get 404. Keep `resolved.owner/repo`.
  const author = metaJson.author
    ? { login: metaJson.author.login, avatarUrl: metaJson.author.avatarUrl }
    : null;

  // Existing review events and their line-comment threads.
  // Track fetch failures explicitly so `refreshPrSession` keeps last-known-good
  // cached data while initial `buildPrSession` still opens with empty arrays.
  let existingReviews: PrExistingReview[] = [];
  let existingReviewsFetchFailed = false;
  try {
    existingReviews = await fetchExistingReviewsViaGh(resolved);
  } catch (err) {
    existingReviewsFetchFailed = true;
    existingReviews = [];
    warnings.push(
      `Reviews fetch failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let existingComments: PrExistingComment[] = [];
  let existingCommentsFetchFailed = false;
  let threadStateUnavailable = false;
  try {
    const detailed = await fetchExistingCommentsViaGhDetailed(
      resolved,
      existingReviews,
    );
    existingComments = detailed.comments;
    threadStateUnavailable = detailed.threadStateUnavailable;
    if (threadStateUnavailable) {
      warnings.push("GraphQL review thread resolution state is unavailable.");
    }
  } catch (err) {
    existingCommentsFetchFailed = true;
    existingComments = [];
    warnings.push(
      `Comments fetch failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const mergeBaseSha = await fetchMergeBaseSha(
    resolved,
    metaJson.baseRefOid,
    metaJson.headRefOid,
  );

  return {
    number: metaJson.number,
    title: metaJson.title,
    url: metaJson.url,
    author,
    baseSha: metaJson.baseRefOid,
    headSha: metaJson.headRefOid,
    baseRefName:
      typeof metaJson.baseRefName === "string" ? metaJson.baseRefName : "",
    headRefName:
      typeof metaJson.headRefName === "string" ? metaJson.headRefName : "",
    additions: metaJson.additions,
    deletions: metaJson.deletions,
    changedFiles: metaJson.changedFiles,
    owner: resolved.owner,
    repo: resolved.repo,
    diff,
    existingComments,
    existingReviews,
    ...(existingReviewsFetchFailed ? { existingReviewsFetchFailed: true } : {}),
    ...(existingCommentsFetchFailed ? { existingCommentsFetchFailed: true } : {}),
    ...(threadStateUnavailable ? { threadStateUnavailable: true } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    mergeBaseSha,
    diffCompleteness,
    body: typeof metaJson.body === "string" ? metaJson.body : "",
    state: normalizePrState(metaJson.state, metaJson.closed, metaJson.mergedAt),
    isDraft: Boolean(metaJson.isDraft),
    createdAt: typeof metaJson.createdAt === "string" ? metaJson.createdAt : undefined,
    mergeable: normalizeMergeable(metaJson.mergeable),
    mergeStateStatus:
      typeof metaJson.mergeStateStatus === "string"
        ? metaJson.mergeStateStatus
        : undefined,
    maintainerCanModify:
      typeof metaJson.maintainerCanModify === "boolean"
        ? metaJson.maintainerCanModify
        : undefined,
    headOwner:
      typeof metaJson.headRepositoryOwner?.login === "string"
        ? metaJson.headRepositoryOwner.login
        : undefined,
    headRepo:
      typeof metaJson.headRepository?.name === "string"
        ? metaJson.headRepository.name
        : undefined,
  };
}

function normalizePrState(
  state: unknown,
  closed: unknown,
  mergedAt: unknown,
): PrState | undefined {
  const raw = typeof state === "string" ? state.toUpperCase() : "";
  if (raw === "MERGED" || mergedAt) return "merged";
  if (raw === "CLOSED" || closed === true) return "closed";
  if (raw === "OPEN") return "open";
  return undefined;
}

function normalizeMergeable(value: unknown): PrMergeable | undefined {
  if (value === true || value === "MERGEABLE") return "MERGEABLE";
  if (value === false || value === "CONFLICTING") return "CONFLICTING";
  if (value === "UNKNOWN") return "UNKNOWN";
  return undefined;
}

async function fetchMergeBaseSha(
  resolved: ResolvedPr,
  baseSha: string | undefined,
  headSha: string | undefined,
): Promise<string | undefined> {
  if (!baseSha || !headSha) return undefined;
  try {
    const { stdout } = await withGithubRetry(() =>
      execFileAsync(
        "gh",
        [
          "api",
          ...ghHostnameArgs(resolved),
          `repos/${resolved.owner}/${resolved.repo}/compare/${baseSha}...${headSha}?per_page=1`,
          "--jq",
          ".merge_base_commit.sha",
        ],
        {
          encoding: "utf-8",
          maxBuffer: 1 * 1024 * 1024,
          timeout: GH_REQUEST_TIMEOUT_MS,
        },
      ),
    );
    const sha = stdout.trim();
    return sha && sha !== "null" ? sha : undefined;
  } catch {
    return undefined;
  }
}

export async function fetchExistingReviewsViaGh(
  resolved: ResolvedPr,
): Promise<PrExistingReview[]> {
  const reviewsEndpoint = `repos/${resolved.owner}/${resolved.repo}/pulls/${resolved.pullNumber}/reviews?per_page=100`;
  try {
    const { stdout } = await withGithubRetry(() =>
      execFileAsync(
        "gh",
        [
          "api",
          ...ghHostnameArgs(resolved),
          reviewsEndpoint,
          "--paginate",
          "--slurp",
        ],
        {
          encoding: "utf-8",
          maxBuffer: 20 * 1024 * 1024,
          timeout: GH_REQUEST_TIMEOUT_MS,
        },
      ),
    );
    return parseGhPaginatedJson(stdout)
      .map((review: any): PrExistingReview | null => {
        const state = String(review.state ?? "").toUpperCase();
        if (
          ![
            "APPROVED",
            "CHANGES_REQUESTED",
            "COMMENTED",
            "PENDING",
            "DISMISSED",
          ].includes(state)
        )
          return null;
        return {
          id: review.id,
          nodeId:
            typeof review.node_id === "string" ? review.node_id : undefined,
          author: review.user?.login
            ? { login: review.user.login, avatarUrl: review.user.avatar_url }
            : null,
          body: review.body ?? "",
          state: state as PrExistingReview["state"],
          submittedAt: review.submitted_at ?? null,
          htmlUrl: review.html_url,
          commitId: review.commit_id,
        };
      })
      .filter((review): review is PrExistingReview => review != null)
      .sort((a, b) => {
        const ta = a.submittedAt || null;
        const tb = b.submittedAt || null;
        if (ta === tb) return 0;
        if (ta === null) return 1;
        if (tb === null) return -1;
        return ta < tb ? 1 : -1;
      });
  } catch (error: any) {
    throw new Error(
      `Failed to fetch pull request reviews: ${String(error?.stderr || error?.message || error).trim()}`,
    );
  }
}

export async function submitPendingReviewViaGh(
  resolved: ResolvedPr,
  reviewId: number,
  event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT",
  body?: string,
  options?: { authSource?: AuthSource; token?: string },
): Promise<{
  ok: boolean;
  error?: string;
  htmlUrl?: string;
  ambiguousOutcome?: boolean;
}> {
  const endpoint = `repos/${resolved.owner}/${resolved.repo}/pulls/${resolved.pullNumber}/reviews/${reviewId}/events`;
  const payload = { event, ...(body ? { body } : {}) };
  if (options?.authSource === "token") {
    const token = options.token ?? readGithubToken();
    if (!token) {
      return { ok: false, error: "No GitHub token available to submit pending review" };
    }
    const url = `${githubApiBase(resolved.host)}/${endpoint}`;
    try {
      const res = await fetch(url, {
        method: "POST",
        signal: AbortSignal.timeout(GH_REQUEST_TIMEOUT_MS),
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json",
          "User-Agent": "diffing-cli",
        },
        body: JSON.stringify(payload),
      });
      const text = await res.text().catch(() => "");
      if (!res.ok) {
        let parsed: any = null;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          // ignore
        }
        const detail = [parsed?.message, formatGithubErrors(parsed?.errors)]
          .filter(Boolean)
          .join(": ");
        return { ok: false, error: detail || `HTTP ${res.status}: ${text.slice(0, 500)}` };
      }
      const result = (text ? JSON.parse(text) : {}) as { html_url?: string };
      return { ok: true, htmlUrl: result.html_url };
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
      [
        "api",
        ...ghHostnameArgs(resolved),
        "--method",
        "POST",
        endpoint,
        "-H",
        "Accept: application/vnd.github+json",
        "--input",
        "-",
      ],
      JSON.stringify(payload),
    );
    const result = JSON.parse(stdout) as { html_url?: string };
    return { ok: true, htmlUrl: result.html_url };
  } catch (error: any) {
    return {
      ok: false,
      error: githubCommandError(error, "Failed to submit pending review"),
      ...(isAmbiguousSubmitError(error) ? { ambiguousOutcome: true } : {}),
    };
  }
}

export async function deletePendingReviewViaGh(
  resolved: ResolvedPr,
  reviewId: number,
): Promise<{ ok: boolean; error?: string }> {
  const endpoint = `repos/${resolved.owner}/${resolved.repo}/pulls/${resolved.pullNumber}/reviews/${reviewId}`;
  try {
    await execFileAsync(
      "gh",
      [
        "api",
        ...ghHostnameArgs(resolved),
        "--method",
        "DELETE",
        endpoint,
        "-H",
        "Accept: application/vnd.github+json",
      ],
      { encoding: "utf-8", timeout: GH_REQUEST_TIMEOUT_MS },
    );
    return { ok: true };
  } catch (error: any) {
    return {
      ok: false,
      error: String(error?.stderr || error?.message || error).trim(),
    };
  }
}

export async function fetchExistingCommentsViaGhDetailed(
  resolved: ResolvedPr,
  existingReviews?: PrExistingReview[],
): Promise<{ comments: PrExistingComment[]; threadStateUnavailable: boolean }> {
  const endpoint = `repos/${resolved.owner}/${resolved.repo}/pulls/${resolved.pullNumber}/comments`;
  const recentReviews =
    existingReviews ?? (await fetchExistingReviewsViaGh(resolved));
  const reviewStateById = new Map<number, string>();
  for (const r of recentReviews) reviewStateById.set(r.id, r.state);

  // Comments: paginate through.
  let commentsRaw: any[] = [];
  try {
    const { stdout } = await withGithubRetry(() =>
      execFileAsync(
        "gh",
        [
          "api",
          ...ghHostnameArgs(resolved),
          `${endpoint}?per_page=100`,
          "--paginate",
          "--slurp",
        ],
        {
          encoding: "utf-8",
          maxBuffer: 20 * 1024 * 1024,
          timeout: GH_REQUEST_TIMEOUT_MS,
        },
      ),
    );
    commentsRaw = parseGhPaginatedJson(stdout);
  } catch (error: any) {
    throw new Error(
      `Failed to fetch pull request comments: ${String(error?.stderr || error?.message || error).trim()}`,
    );
  }

  const { byCommentId: threadByCommentId, unavailable: threadStateUnavailable } =
    await fetchReviewThreadStateViaGh(resolved);

  // Group comments into threads: walk `in_reply_to_id` chains all the way to
  // the root ancestor (with cycle protection) and promote orphaned replies
  // whose parent was deleted so no surviving comment is dropped.
  const byId = new Map<number, any>();
  for (const c of commentsRaw) byId.set(c.id, c);

  const findRootId = (comment: any): number | null => {
    if (typeof comment.in_reply_to_id !== "number") return null;
    const chain: number[] = [comment.id];
    const indexById = new Map<number, number>([[comment.id, 0]]);
    let parentId: unknown = comment.in_reply_to_id;
    let lastValidParent: number | null = null;
    while (typeof parentId === "number") {
      const cycleStart = indexById.get(parentId);
      if (cycleStart !== undefined) {
        const cycle = chain.slice(cycleStart);
        const canonical = Math.min(...cycle);
        return canonical === comment.id ? null : canonical;
      }
      const parent = byId.get(parentId);
      if (!parent) return lastValidParent;
      lastValidParent = parent.id;
      indexById.set(parent.id, chain.length);
      chain.push(parent.id);
      parentId = parent.in_reply_to_id;
    }
    return lastValidParent;
  };

  const replyByRoot = new Map<number, any[]>();
  const topRaws: any[] = [];
  for (const c of commentsRaw) {
    const rootId = findRootId(c);
    if (rootId === null) {
      topRaws.push(c);
    } else {
      const list = replyByRoot.get(rootId) ?? [];
      list.push(c);
      replyByRoot.set(rootId, list);
    }
  }

  const tops: PrExistingComment[] = [];
  for (const c of topRaws) {
    const state = c.pull_request_review_id
      ? (reviewStateById.get(c.pull_request_review_id) ?? null)
      : null;
    const thread = threadByCommentId.get(c.id);
    tops.push({
      id: c.id,
      author: c.user
        ? { login: c.user.login, avatarUrl: c.user.avatar_url }
        : null,
      body: c.body ?? "",
      path: c.path,
      line: typeof c.line === "number" ? c.line : null,
      startLine: typeof c.start_line === "number" ? c.start_line : null,
      originalLine: typeof c.original_line === "number" ? c.original_line : null,
      originalStartLine:
        typeof c.original_start_line === "number"
          ? c.original_start_line
          : null,
      side: c.side === "LEFT" || c.side === "RIGHT" ? c.side : null,
      startSide:
        c.start_side === "LEFT" || c.start_side === "RIGHT"
          ? c.start_side
          : null,
      createdAt: c.created_at,
      updatedAt: c.updated_at,
      state: state as PrExistingComment["state"],
      replies: (replyByRoot.get(c.id) ?? []).map((r) => ({
        id: r.id,
        author: r.user
          ? { login: r.user.login, avatarUrl: r.user.avatar_url }
          : null,
        body: r.body ?? "",
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        viewerDidAuthor: threadByCommentId.get(r.id)?.viewerDidAuthor,
      })),
      // Outdated when GraphQL says so, when the current line is gone but an
      // original anchor remains, or when GitHub's deprecated `position` is null.
      isOutdated: Boolean(
        thread?.isOutdated ||
          (c.line == null && c.original_line != null) ||
          (c.position === null && c.original_position != null),
      ),
      threadId: thread?.id,
      isResolved: thread?.isResolved,
      viewerCanResolve: thread?.viewerCanResolve,
      viewerCanUnresolve: thread?.viewerCanUnresolve,
      viewerDidAuthor: thread?.viewerDidAuthor,
    });
  }

  // Sort: by file path, then by line.
  tops.sort((a, b) => {
    if (a.path !== b.path) return a.path.localeCompare(b.path);
    return (a.line ?? 0) - (b.line ?? 0);
  });
  return { comments: tops, threadStateUnavailable };
}

export async function fetchExistingCommentsViaGh(
  resolved: ResolvedPr,
  existingReviews?: PrExistingReview[],
): Promise<PrExistingComment[]> {
  const { comments } = await fetchExistingCommentsViaGhDetailed(
    resolved,
    existingReviews,
  );
  return comments;
}

interface GhReviewThreadState {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  viewerCanResolve: boolean;
  viewerCanUnresolve: boolean;
  viewerDidAuthor?: boolean;
}

/** Fetch thread-only state unavailable from the REST review-comments API. */
async function fetchReviewThreadStateViaGh(
  resolved: ResolvedPr,
): Promise<{
  byCommentId: Map<number, GhReviewThreadState>;
  unavailable: boolean;
}> {
  const query = `
    query ReviewThreads($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $number) {
          reviewThreads(first: 100, after: $cursor) {
            nodes {
              id
              isResolved
              isOutdated
              viewerCanResolve
              viewerCanUnresolve
              comments(first: 100) {
                nodes { databaseId viewerDidAuthor }
                pageInfo { hasNextPage endCursor }
              }
            }
            pageInfo { hasNextPage endCursor }
          }
        }
      }
    }
  `;
  const threadCommentsQuery = `
    query ReviewThreadComments($threadId: ID!, $cursor: String) {
      node(id: $threadId) {
        ... on PullRequestReviewThread {
          comments(first: 100, after: $cursor) {
            nodes { databaseId viewerDidAuthor }
            pageInfo { hasNextPage endCursor }
          }
        }
      }
    }
  `;
  const byCommentId = new Map<number, GhReviewThreadState>();
  let unavailable = false;
  let cursor: string | null = null;
  try {
    do {
      const { stdout } = await withGithubRetry(() =>
        execWithInput(
          "gh",
          ["api", "graphql", ...ghHostnameArgs(resolved), "--input", "-"],
          JSON.stringify({
            query,
            variables: {
              owner: resolved.owner,
              repo: resolved.repo,
              number: resolved.pullNumber,
              cursor,
            },
          }),
        ),
      );
      const parsed = JSON.parse(stdout) as any;
      if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
        unavailable = true;
        break;
      }
      const connection = parsed?.data?.repository?.pullRequest?.reviewThreads;
      if (!connection) {
        unavailable = true;
        break;
      }
      for (const node of connection.nodes ?? []) {
        const state: GhReviewThreadState = {
          id: node.id,
          isResolved: Boolean(node.isResolved),
          isOutdated: Boolean(node.isOutdated),
          viewerCanResolve: Boolean(node.viewerCanResolve),
          viewerCanUnresolve: Boolean(node.viewerCanUnresolve),
        };
        for (const comment of node.comments?.nodes ?? []) {
          if (typeof comment.databaseId === "number") {
            byCommentId.set(comment.databaseId, {
              ...state,
              viewerDidAuthor: Boolean(comment.viewerDidAuthor),
            });
          }
        }
        let commentCursor: string | null = node.comments?.pageInfo?.hasNextPage
          ? (node.comments.pageInfo.endCursor ?? null)
          : null;
        while (commentCursor && node.id) {
          const pageRes = await withGithubRetry(() =>
            execWithInput(
              "gh",
              ["api", "graphql", ...ghHostnameArgs(resolved), "--input", "-"],
              JSON.stringify({
                query: threadCommentsQuery,
                variables: { threadId: node.id, cursor: commentCursor },
              }),
            ),
          );
          const pageParsed = JSON.parse(pageRes.stdout) as any;
          if (
            Array.isArray(pageParsed?.errors) &&
            pageParsed.errors.length > 0
          ) {
            unavailable = true;
            break;
          }
          const pageComments = pageParsed?.data?.node?.comments;
          for (const comment of pageComments?.nodes ?? []) {
            if (typeof comment.databaseId === "number") {
              byCommentId.set(comment.databaseId, {
                ...state,
                viewerDidAuthor: Boolean(comment.viewerDidAuthor),
              });
            }
          }
          commentCursor = pageComments?.pageInfo?.hasNextPage
            ? (pageComments.pageInfo.endCursor ?? null)
            : null;
        }
      }
      cursor = connection.pageInfo?.hasNextPage
        ? (connection.pageInfo.endCursor ?? null)
        : null;
    } while (cursor);
  } catch {
    unavailable = true;
  }
  return { byCommentId, unavailable };
}

// ── Submitting reviews ─────────────────────────────────────────────────

export interface SubmitInput {
  resolved: ResolvedPr;
  decision: "approve" | "comment" | "request-changes" | "draft";
  body: string;
  comments: ReviewComment[];
  /** Reviewed head SHA. Bound into the GitHub review so a later push cannot steal the verdict. */
  commitId?: string;
  /** When set, attach comments onto this PENDING review instead of creating a new one. */
  pendingReviewId?: number;
  /** GraphQL node_id of `pendingReviewId`, when already cached on the session. */
  pendingReviewNodeId?: string;
  /** Existing body of `pendingReviewId`, preserved when attaching file-level drafts with an empty note. */
  pendingReviewBody?: string;
}

export interface SubmitOutput {
  ok: boolean;
  reviewId?: number;
  reviewUrl?: string;
  /** Number of inline comments that failed to land (anchors to deleted lines, etc.). */
  failedComments?: number;
  /** Exact local comment ids that were successfully attached/submitted. */
  submittedCommentIds?: string[];
  /** Exact local comment ids that failed to attach. */
  failedCommentIds?: string[];
  /** Per-comment errors from GraphQL pending review attachment. */
  failedErrors?: Array<{ index: number; error: string }>;
  /** True when a transport timeout/reset leaves the GitHub outcome unknown. */
  ambiguousOutcome?: boolean;
  /** Which auth path we used. */
  authSource: AuthSource;
  /** First error message (if any), for the UI to show. */
  error?: string;
}

/**
 * POST the review to GitHub. Prefers `gh api` (uses the user's existing
 * `gh auth`); falls back to a direct HTTP call with `$GITHUB_TOKEN` when
 * `gh` is unavailable.
 *
 * Local `/api/attachments/…` image URLs are rewritten to repo-scoped raw
 * blob URLs before the payload is built (see `github-attachments.ts`).
 */
export async function submitReview(input: SubmitInput): Promise<SubmitOutput> {
  const prepared = await prepareSubmitInputWithAttachments(input);
  if ("error" in prepared) {
    return {
      ok: false,
      authSource: "none",
      error: prepared.error,
    };
  }
  const ready = prepared.input;
  const gh = await detectGhCli(ready.resolved.host);
  if (gh.available && gh.authenticated) {
    return submitViaGh(ready);
  }
  const token = readGithubToken();
  if (token) {
    return submitViaToken(ready, token);
  }
  return {
    ok: false,
    authSource: "none",
    error:
      "Cannot submit: no `gh` CLI on $PATH (or not authenticated) and no $GITHUB_TOKEN env var. Run `gh auth login` or set $GITHUB_TOKEN.",
  };
}

/** Rewrite local attachment URLs in review body + comment bodies (one batch). */
async function prepareSubmitInputWithAttachments(
  input: SubmitInput,
): Promise<{ input: SubmitInput } | { error: string }> {
  const comments = input.comments ?? [];
  const formattedBodies = comments.map((c) => formatDraftCommentBody(c));
  const bodies = [input.body ?? "", ...formattedBodies];
  const { rewriteLocalAttachmentsInBodies } = await import(
    "./github-attachments.js"
  );
  const result = await rewriteLocalAttachmentsInBodies(input.resolved, bodies);
  if (result.error) return { error: result.error };
  if (result.uploaded === 0 && Object.keys(result.urlMap).length === 0) {
    return { input };
  }
  const [body, ...commentBodies] = result.bodies;
  return {
    input: {
      ...input,
      body: body ?? "",
      comments: comments.map((c, i) => ({
        ...c,
        replies: [],
        body: commentBodies[i] ?? formattedBodies[i],
      })),
    },
  };
}

/**
 * Map our `PrDecision` to the GitHub REST event string. Exported so the
 * test suite can pin the mapping (including the `rejected → REQUEST_CHANGES`
 * quirk, which exists because GitHub has no REJECT event).
 *
 * Returns `null` for `draft` — GitHub creates a PENDING review when `event`
 * is omitted from the payload.
 */
export function decisionToEvent(
  decision: "approve" | "comment" | "request-changes" | "draft",
): "APPROVE" | "REQUEST_CHANGES" | "COMMENT" | null {
  if (decision === "draft") return null;
  if (decision === "approve") return "APPROVE";
  if (decision === "request-changes") return "REQUEST_CHANGES";
  return "COMMENT";
}

/** GitHub REST pull-request review comment shape (multi-line aware). */
export interface GhReviewComment {
  path: string;
  body: string;
  line: number;
  side: "LEFT" | "RIGHT";
  start_line?: number;
  start_side?: "LEFT" | "RIGHT";
}

/**
 * Map open line-anchored `ReviewComment`s to GitHub multi-line review comments.
 * - `deletions` → LEFT, `additions` → RIGHT
 * - Ranges use `start_line`/`line` (no N-part explosion)
 * - File-level comments (`lineNumber === 0`) are excluded; callers fold them
 *   into the review body via {@link buildReviewPayload}.
 */

export function formatDraftCommentBody(comment: ReviewComment): string {
  const replies = (comment.replies ?? []).filter(
    (reply) => reply.body.trim().length > 0,
  );
  if (replies.length === 0) return comment.body;
  const formatted = replies.map((reply) => {
    const label =
      reply.role === "agent"
        ? `**agent${reply.model ? ` (${reply.model})` : ""}:** `
        : "";
    return `> ${label}${reply.body.trim().replace(/\n/g, "\n> ")}`;
  });
  return `${comment.body}\n\n${formatted.join("\n\n")}`;
}

export function expandMultiLineCommentsWithIds(
  comments: ReviewComment[],
): Array<{ commentId: string; payload: GhReviewComment }> {
  const flat: Array<{ commentId: string; payload: GhReviewComment }> = [];
  for (const c of comments) {
    if (c.status !== "open") continue;
    if (c.lineNumber === 0) continue;
    const path = canonicalReviewPath(c.filePath);
    const side: "LEFT" | "RIGHT" = c.side === "deletions" ? "LEFT" : "RIGHT";
    const rawStart = c.startLineNumber;
    const hasRange =
      rawStart != null && rawStart > 0 && rawStart !== c.lineNumber;
    const start = hasRange ? Math.min(rawStart, c.lineNumber) : undefined;
    const end = hasRange ? Math.max(rawStart, c.lineNumber) : c.lineNumber;
    const entry: GhReviewComment = {
      path,
      line: end,
      side,
      body: formatDraftCommentBody(c),
    };
    if (start !== undefined) {
      entry.start_line = start;
      entry.start_side = side;
    }
    flat.push({ commentId: c.id, payload: entry });
  }
  return flat;
}

export function expandMultiLineComments(
  comments: ReviewComment[],
): GhReviewComment[] {
  return expandMultiLineCommentsWithIds(comments).map((item) => item.payload);
}

export function buildReviewPayload(
  input: Pick<SubmitInput, "decision"> &
    Partial<Pick<SubmitInput, "body" | "comments" | "commitId">>,
): {
  body: string | undefined;
  /** Omitted for draft/pending reviews. */
  event?: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
  comments: GhReviewComment[];
  commit_id?: string;
} {
  const comments = input.comments ?? [];
  const inline = expandMultiLineComments(comments);
  const fileLevel = comments.filter(
    (c) => c.status === "open" && c.lineNumber === 0,
  );
  let body = typeof input.body === "string" ? input.body.trim() : "";
  if (fileLevel.length > 0) {
    const sections = fileLevel.map((c) => {
      const path = canonicalReviewPath(c.filePath);
      return `**\`${path}\`:** ${formatDraftCommentBody(c)}`;
    });
    const block = ["### File comments", ...sections].join("\n\n");
    body = body ? `${body}\n\n${block}` : block;
  }
  const event = decisionToEvent(input.decision ?? "comment");
  const commit_id = input.commitId || undefined;
  // GitHub: omit `event` entirely to create a PENDING (draft) review.
  if (event === null) {
    return {
      body: body || undefined,
      comments: inline,
      ...(commit_id ? { commit_id } : {}),
    };
  }
  return {
    body: body || undefined,
    event,
    comments: inline,
    ...(commit_id ? { commit_id } : {}),
  };
}

/** Comment paths are already canonical repository paths from the diff parser. */
export function canonicalReviewPath(path: string): string {
  return path.replace(/\\/g, "/");
}

async function submitViaGh(input: SubmitInput): Promise<SubmitOutput> {
  if (input.pendingReviewId != null) {
    return submitOntoPendingReview(input, "gh");
  }
  const payload = buildReviewPayload(input);
  const endpoint = `repos/${input.resolved.owner}/${input.resolved.repo}/pulls/${input.resolved.pullNumber}/reviews`;
  // `gh api` accepts a JSON body via `--input -` + stdin. Pass it via env to
  // avoid argv length limits on huge reviews.
  const args = [
    "api",
    ...ghHostnameArgs(input.resolved),
    "--method",
    "POST",
    endpoint,
    "-H",
    "Accept: application/vnd.github+json",
    "--input",
    "-",
  ];
  try {
    const { stdout } = await execWithInput("gh", args, JSON.stringify(payload));
    const result = JSON.parse(stdout);
    return {
      ok: true,
      authSource: "gh",
      reviewId: result.id,
      reviewUrl: result.html_url,
    };
  } catch (err: any) {
    // `gh api` surfaces GitHub's error JSON in stdout when the response is 4xx.
    const stdout = err?.stdout || "";
    const stderr = err?.stderr || err?.message || "unknown error";
    let parsed: any = null;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      // not JSON
    }
    const ghMessage =
      [parsed?.message, formatGithubErrors(parsed?.errors)]
        .filter(Boolean)
        .join(": ") || stderr.trim();
    return {
      ok: false,
      authSource: "gh",
      error: ghMessage,
      ...(isAmbiguousSubmitError(err) ? { ambiguousOutcome: true } : {}),
    };
  }
}

async function submitOntoPendingReview(
  input: SubmitInput,
  authSource: "gh" | "token",
  token?: string,
): Promise<SubmitOutput> {
  const reviewId = input.pendingReviewId;
  if (reviewId == null) {
    return { ok: false, authSource, error: "pendingReviewId is required" };
  }
  const comments = input.comments ?? [];
  const inlineEntries = expandMultiLineCommentsWithIds(comments);
  const fileLevelIds = comments
    .filter((c) => c.status === "open" && c.lineNumber === 0)
    .map((c) => c.id);
  const payload =
    !(input.body ?? "").trim() && fileLevelIds.length > 0 && input.pendingReviewBody
      ? buildReviewPayload({ ...input, body: input.pendingReviewBody })
      : buildReviewPayload(input);
  let submittedCommentIds: string[] = [];
  let failedCommentIds: string[] = [];

  if (inlineEntries.length > 0) {
    const { addCommentsToPendingReviewViaGraphql } = await import(
      "./github-pr-actions.js"
    );
    const attached = await addCommentsToPendingReviewViaGraphql(
      input.resolved,
      reviewId,
      input.pendingReviewNodeId,
      inlineEntries.map((entry) => entry.payload),
      { authSource, token },
    );
    submittedCommentIds = attached.attachedIndexes
      .map((index) => inlineEntries[index]?.commentId)
      .filter((id): id is string => Boolean(id));
    failedCommentIds = attached.failedIndexes
      .map((index) => inlineEntries[index]?.commentId)
      .filter((id): id is string => Boolean(id));
    if (!attached.ok) {
      return {
        ok: false,
        authSource,
        reviewId,
        failedComments: attached.failed,
        submittedCommentIds,
        failedCommentIds,
        failedErrors: attached.failedErrors,
        error: attached.error,
        ...(attached.ambiguousOutcome ? { ambiguousOutcome: true } : {}),
      };
    }
  }
  if (input.decision === "draft") {
    if (payload.body) {
      const { updatePendingReviewBodyViaGh } = await import(
        "./github-pr-actions.js"
      );
      const updated = await updatePendingReviewBodyViaGh(
        input.resolved,
        reviewId,
        payload.body,
        { authSource, token },
      );
      if (!updated.ok) {
        return {
          ok: false,
          authSource,
          reviewId,
          submittedCommentIds,
          failedCommentIds,
          failedComments: failedCommentIds.length,
          error: updated.error,
          ...(updated.ambiguousOutcome ? { ambiguousOutcome: true } : {}),
        };
      }
      submittedCommentIds = [...submittedCommentIds, ...fileLevelIds];
    }
    return {
      ok: true,
      authSource,
      reviewId,
      submittedCommentIds,
      failedCommentIds,
      failedComments: 0,
    };
  }
  const event = decisionToEvent(input.decision);
  if (!event) {
    return { ok: false, authSource, error: "Invalid pending review event" };
  }
  const submitted = await submitPendingReviewViaGh(
    input.resolved,
    reviewId,
    event,
    payload.body,
    { authSource, token },
  );
  if (!submitted.ok) {
    return {
      ok: false,
      authSource,
      reviewId,
      submittedCommentIds,
      failedCommentIds,
      failedComments: failedCommentIds.length,
      error: submitted.error,
      ...(submitted.ambiguousOutcome ? { ambiguousOutcome: true } : {}),
    };
  }
  return {
    ok: true,
    authSource,
    reviewId,
    reviewUrl: submitted.htmlUrl,
    submittedCommentIds: [...submittedCommentIds, ...fileLevelIds],
    failedCommentIds,
    failedComments: 0,
  };
}

async function submitViaToken(
  input: SubmitInput,
  token: string,
): Promise<SubmitOutput> {
  if (input.pendingReviewId != null) {
    return submitOntoPendingReview(input, "token", token);
  }
  const payload = buildReviewPayload(input);
  const url = `${githubApiBase(input.resolved.host)}/repos/${input.resolved.owner}/${input.resolved.repo}/pulls/${input.resolved.pullNumber}/reviews`;
  try {
    const res = await fetch(url, {
      method: "POST",
      signal: AbortSignal.timeout(GH_REQUEST_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
        "User-Agent": "diffing-cli",
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      let parsed: any = null;
      try {
        parsed = errBody ? JSON.parse(errBody) : null;
      } catch {
        // not JSON
      }
      const detail = [parsed?.message, formatGithubErrors(parsed?.errors)]
        .filter(Boolean)
        .join(": ");
      return {
        ok: false,
        authSource: "token",
        error: detail
          ? `HTTP ${res.status}: ${detail}`
          : `HTTP ${res.status}: ${errBody.slice(0, 500)}`,
      };
    }
    const result = (await res.json()) as { id: number; html_url: string };
    return {
      ok: true,
      authSource: "token",
      reviewId: result.id,
      reviewUrl: result.html_url,
    };
  } catch (err: any) {
    return {
      ok: false,
      authSource: "token",
      error: err?.message || "Network error",
      ...(isAmbiguousSubmitError(err) ? { ambiguousOutcome: true } : {}),
    };
  }
}

// ── PR checks (CI status) ──────────────────────────────────────────────

export interface PrCheck {
  name: string;
  state:
    | "success"
    | "failure"
    | "pending"
    | "neutral"
    | "error"
    | "skipped"
    | "cancelled"
    | "timed_out"
    | "action_required"
    | "unknown";
  conclusion?: string | null;
  detailsUrl?: string | null;
}

/**
 * Fetch check runs + combined status for a PR head via `gh api`.
 * Best-effort: returns [] on any failure so the UI can degrade gracefully.
 */
function collectCheckRuns(stdout: string): Array<{
  name: string;
  status: string;
  conclusion: string | null;
  html_url?: string;
}> {
  const runs: Array<{
    name: string;
    status: string;
    conclusion: string | null;
    html_url?: string;
  }> = [];
  const visit = (value: unknown) => {
    if (!value) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (
      typeof value === "object" &&
      Array.isArray((value as { check_runs?: unknown }).check_runs)
    ) {
      runs.push(...(value as { check_runs: typeof runs }).check_runs);
    }
  };
  for (const doc of parseGhPaginatedDocuments(stdout)) visit(doc);
  return runs;
}

export async function fetchPrChecks(
  resolved: ResolvedPr,
  headSha: string,
): Promise<PrCheck[]> {
  const checks: PrCheck[] = [];
  const checkRunsEndpoint = `repos/${resolved.owner}/${resolved.repo}/commits/${headSha}/check-runs?per_page=100`;
  const statusEndpoint = `repos/${resolved.owner}/${resolved.repo}/commits/${headSha}/status?per_page=100`;
  const [runsSettled, statusSettled] = await Promise.allSettled([
    withGithubRetry(() =>
      execFileAsync(
        "gh",
        [
          "api",
          ...ghHostnameArgs(resolved),
          checkRunsEndpoint,
          "--paginate",
          "--slurp",
          "-H",
          "Accept: application/vnd.github+json",
        ],
        {
          encoding: "utf-8",
          maxBuffer: 10 * 1024 * 1024,
          timeout: GH_REQUEST_TIMEOUT_MS,
        },
      ),
    ),
    withGithubRetry(() =>
      execFileAsync(
        "gh",
        [
          "api",
          ...ghHostnameArgs(resolved),
          statusEndpoint,
          "-H",
          "Accept: application/vnd.github+json",
        ],
        {
          encoding: "utf-8",
          maxBuffer: 10 * 1024 * 1024,
          timeout: GH_REQUEST_TIMEOUT_MS,
        },
      ),
    ),
  ]);
  if (runsSettled.status === "rejected" && statusSettled.status === "rejected") {
    throw runsSettled.reason;
  }
  if (runsSettled.status === "fulfilled") {
    for (const run of collectCheckRuns(runsSettled.value.stdout)) {
      let state: PrCheck["state"] = "unknown";
      if (run.status === "completed") {
        const c = (run.conclusion ?? "").toLowerCase();
        if (c === "success") state = "success";
        else if (c === "failure" || c === "startup_failure") state = "failure";
        else if (c === "neutral") state = "neutral";
        else if (c === "cancelled") state = "cancelled";
        else if (c === "timed_out") state = "timed_out";
        else if (c === "skipped") state = "skipped";
        else if (c === "action_required") state = "action_required";
        else state = "error";
      } else {
        state = "pending";
      }
      checks.push({
        name: run.name,
        state,
        conclusion: run.conclusion,
        detailsUrl: run.html_url ?? null,
      });
    }
  }
  if (statusSettled.status === "fulfilled") {
    const statusParsed = statusSettled.value.stdout.trim()
      ? (JSON.parse(statusSettled.value.stdout) as {
          statuses?: Array<{
            context?: string;
            state?: string;
            description?: string | null;
            target_url?: string | null;
          }>;
        })
      : {};
    for (const s of statusParsed.statuses ?? []) {
      const rawState = (s.state ?? "").toLowerCase();
      let state: PrCheck["state"] = "unknown";
      if (rawState === "success") state = "success";
      else if (rawState === "failure") state = "failure";
      else if (rawState === "error") state = "error";
      else if (rawState === "pending") state = "pending";
      checks.push({
        name: s.context ?? "status",
        state,
        conclusion: s.description ?? null,
        detailsUrl: s.target_url ?? null,
      });
    }
  }
  return checks;
}

/**
 * Reply to an existing GitHub review comment (thread).
 * POST /repos/{owner}/{repo}/pulls/{pull_number}/comments with in_reply_to.
 */
export async function replyToPrComment(input: {
  resolved: ResolvedPr;
  inReplyTo: number;
  body: string;
}): Promise<{
  ok: boolean;
  id?: number;
  reply?: {
    id: number;
    author: PrAuthor | null;
    body: string;
    createdAt: string;
    updatedAt: string;
  };
  error?: string;
}> {
  const { rewriteLocalAttachmentsInBodies } = await import(
    "./github-attachments.js"
  );
  const rewritten = await rewriteLocalAttachmentsInBodies(input.resolved, [
    input.body,
  ]);
  if (rewritten.error) return { ok: false, error: rewritten.error };
  const body = rewritten.bodies[0] ?? input.body;

  const endpoint = `repos/${input.resolved.owner}/${input.resolved.repo}/pulls/${input.resolved.pullNumber}/comments`;
  const payload = JSON.stringify({
    body,
    in_reply_to: input.inReplyTo,
  });
  try {
    const { stdout } = await execWithInput(
      "gh",
      [
        "api",
        ...ghHostnameArgs(input.resolved),
        "--method",
        "POST",
        endpoint,
        "-H",
        "Accept: application/vnd.github+json",
        "--input",
        "-",
      ],
      payload,
    );
    const result = JSON.parse(stdout) as {
      id?: number;
      body?: string;
      user?: { login?: string; avatar_url?: string };
      created_at?: string;
      updated_at?: string;
    };
    if (typeof result.id !== "number") {
      return {
        ok: false,
        error: "GitHub reply response did not include a comment id",
      };
    }
    const now = new Date().toISOString();
    return {
      ok: true,
      id: result.id,
      reply: {
        id: result.id,
        author: result.user?.login
          ? { login: result.user.login, avatarUrl: result.user.avatar_url }
          : null,
        body: result.body ?? body,
        createdAt: result.created_at ?? now,
        updatedAt: result.updated_at ?? result.created_at ?? now,
      },
    };
  } catch (err: any) {
    const msg = err?.stderr || err?.stdout || err?.message || "reply failed";
    return { ok: false, error: String(msg).slice(0, 500) };
  }
}

export async function updatePrReviewComment(input: {
  resolved: ResolvedPr;
  commentId: number;
  body: string;
}): Promise<{ ok: boolean; error?: string }> {
  const { rewriteLocalAttachmentsInBodies } = await import(
    "./github-attachments.js"
  );
  const rewritten = await rewriteLocalAttachmentsInBodies(input.resolved, [
    input.body,
  ]);
  if (rewritten.error) return { ok: false, error: rewritten.error };
  const body = rewritten.bodies[0] ?? input.body;

  const endpoint = `repos/${input.resolved.owner}/${input.resolved.repo}/pulls/comments/${input.commentId}`;
  try {
    await execWithInput(
      "gh",
      [
        "api",
        ...ghHostnameArgs(input.resolved),
        "--method",
        "PATCH",
        endpoint,
        "-H",
        "Accept: application/vnd.github+json",
        "--input",
        "-",
      ],
      JSON.stringify({ body }),
    );
    return { ok: true };
  } catch (error: any) {
    return {
      ok: false,
      error: githubCommandError(error, "Failed to edit GitHub comment"),
    };
  }
}

export async function deletePrReviewComment(input: {
  resolved: ResolvedPr;
  commentId: number;
}): Promise<{ ok: boolean; error?: string }> {
  const endpoint = `repos/${input.resolved.owner}/${input.resolved.repo}/pulls/comments/${input.commentId}`;
  try {
    await execFileAsync(
      "gh",
      [
        "api",
        ...ghHostnameArgs(input.resolved),
        "--method",
        "DELETE",
        endpoint,
        "-H",
        "Accept: application/vnd.github+json",
      ],
      {
        encoding: "utf-8",
        timeout: GH_REQUEST_TIMEOUT_MS,
        maxBuffer: 5 * 1024 * 1024,
      },
    );
    return { ok: true };
  } catch (error: any) {
    return {
      ok: false,
      error: githubCommandError(error, "Failed to delete GitHub comment"),
    };
  }
}

export async function setPrReviewThreadResolved(input: {
  threadId: string;
  resolved: boolean;
  /** GHES host when the PR is not on github.com. */
  host?: string;
}): Promise<{ ok: boolean; error?: string }> {
  const mutationName = input.resolved
    ? "resolveReviewThread"
    : "unresolveReviewThread";
  const query = `
    mutation UpdateReviewThread($threadId: ID!) {
      ${mutationName}(input: { threadId: $threadId }) {
        thread { id isResolved }
      }
    }
  `;
  try {
    const { stdout } = await execWithInput(
      "gh",
      [
        "api",
        "graphql",
        ...ghHostnameArgs({ host: input.host }),
        "--input",
        "-",
      ],
      JSON.stringify({ query, variables: { threadId: input.threadId } }),
    );
    const parsed = JSON.parse(stdout) as {
      errors?: unknown;
    };
    if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
      return {
        ok: false,
        error:
          formatGithubErrors(parsed.errors) ||
          "GitHub rejected the thread update",
      };
    }
    return { ok: true };
  } catch (error: any) {
    return {
      ok: false,
      error: githubCommandError(error, "Failed to update GitHub thread"),
    };
  }
}

function githubCommandError(error: any, fallback: string): string {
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
    // Fall through to stderr/message.
  }
  return (
    String(error?.stderr || error?.message || fallback)
      .trim()
      .slice(0, 500) || fallback
  );
}

// ── Building a PrSession ───────────────────────────────────────────────

export async function buildPrSession(ref: string): Promise<PrSession> {
  const cwdRepo = await detectCwdRepo();
  const resolved = parsePrRef(ref, cwdRepo ?? undefined);
  const meta = await fetchPrMetadataViaGh(resolved);
  // Prefer host from the resolved ref; fall back to parsing the PR html_url
  // (gh returns the enterprise URL) so later API calls keep the right host.
  const host =
    resolved.host ?? parseGitRemoteUrl(meta.url)?.host ?? cwdRepo?.host;
  const session: PrSession = {
    ref,
    owner: meta.owner,
    repo: meta.repo,
    pullNumber: meta.number,
    host: isGithubDotCom(host) ? undefined : host,
    baseSha: meta.baseSha,
    headSha: meta.headSha,
    baseRefName: meta.baseRefName,
    headRefName: meta.headRefName,
    title: meta.title,
    url: meta.url,
    author: meta.author,
    additions: meta.additions,
    deletions: meta.deletions,
    changedFiles: meta.changedFiles,
    diff: meta.diff,
    comments: [],
    existingComments: meta.existingComments,
    existingReviews: meta.existingReviews,
    ...(meta.threadStateUnavailable ? { threadStateUnavailable: true } : {}),
    mergeBaseSha: meta.mergeBaseSha,
    diffCompleteness: meta.diffCompleteness,
    body: meta.body,
    state: meta.state,
    isDraft: meta.isDraft,
    createdAt: meta.createdAt,
    mergeable: meta.mergeable,
    mergeStateStatus: meta.mergeStateStatus,
    maintainerCanModify: meta.maintainerCanModify,
    headOwner: meta.headOwner,
    headRepo: meta.headRepo,
  };
  return attachPrConversation(resolved, session);
}

/** Refresh `diff` + `existingComments` + head SHA in an existing session. */
export async function refreshPrSession(session: PrSession): Promise<PrSession> {
  const resolved = resolvedFromSession(session);
  const meta = await fetchPrMetadataViaGh(resolved);
  const next: PrSession = {
    ...session,
    baseSha: meta.baseSha,
    headSha: meta.headSha,
    baseRefName: meta.baseRefName,
    headRefName: meta.headRefName,
    title: meta.title,
    url: meta.url,
    author: meta.author,
    additions: meta.additions,
    deletions: meta.deletions,
    changedFiles: meta.changedFiles,
    diff: meta.diff,
    existingComments: meta.existingCommentsFetchFailed
      ? session.existingComments
      : meta.existingComments,
    existingReviews: meta.existingReviewsFetchFailed
      ? session.existingReviews
      : meta.existingReviews,
    threadStateUnavailable: meta.existingCommentsFetchFailed
      ? session.threadStateUnavailable
      : meta.threadStateUnavailable,
    mergeBaseSha: meta.mergeBaseSha,
    diffCompleteness: meta.diffCompleteness,
    body: meta.body,
    state: meta.state,
    isDraft: meta.isDraft,
    createdAt: meta.createdAt,
    mergeable: meta.mergeable,
    mergeStateStatus: meta.mergeStateStatus,
    maintainerCanModify: meta.maintainerCanModify,
    headOwner: meta.headOwner,
    headRepo: meta.headRepo,
  };
  return attachPrConversation(resolved, next);
}

async function attachPrConversation(
  resolved: ResolvedPr,
  session: PrSession,
): Promise<PrSession> {
  try {
    const { fetchPrConversationViaGh } = await import("./github-pr-actions.js");
    const convo = await fetchPrConversationViaGh(resolved);
    return {
      ...session,
      issueComments: convo.issueComments ?? session.issueComments ?? [],
      timelineEvents: convo.timelineEvents ?? session.timelineEvents ?? [],
      ...(convo.timelineTruncated !== undefined
        ? { timelineTruncated: convo.timelineTruncated }
        : session.timelineTruncated !== undefined
          ? { timelineTruncated: session.timelineTruncated }
          : {}),
      syncedAt: Date.now(),
    };
  } catch {
    return { ...session, syncedAt: Date.now() };
  }
}
