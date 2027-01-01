import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, type Page } from "@playwright/test";

export const PROXY_ORIGIN = "http://127.0.0.1:4195";
const PKG_ROOT = resolve(import.meta.dirname, "..", "..");
const TSX_CLI = join(PKG_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const DIFFING_CLI = join(PKG_ROOT, "src", "cli.ts");

export interface FixtureSetupContext {
  rootDir: string;
  repoDir: string;
  worktreeDir: string | null;
  cwd: string;
  git: (...args: string[]) => string;
  gitIn: (dir: string, ...args: string[]) => string;
  writeFile: (relPath: string, content: string) => void;
  readFile: (relPath: string) => string;
}

export interface LocalDiffFixtureOptions {
  /** Launch the diffing backend from a subdirectory inside the repo (e.g. "packages/web"). */
  subdir?: string;
  /** Create and launch inside a linked git worktree instead of the main repo checkout. */
  worktree?: boolean;
  /** Initial branch name when creating a linked worktree. Defaults to "wt-initial". */
  worktreeBranch?: string;
  /** Extra CLI flags forwarded to src/cli.ts (e.g. ["--staged"], ["-w"]). */
  extraArgs?: string[];
  /** When true, omit --insecure-no-auth so real per-session token/cookie auth is enabled. */
  withAuth?: boolean;
  /** Optional repo initialization executed before the first server spawn. */
  setup?: (ctx: FixtureSetupContext) => void | Promise<void>;
}

export interface LocalDiffFixture {
  rootDir: string;
  repoDir: string;
  worktreeDir: string | null;
  cwd: string;
  storageDir: string;
  configDir: string;
  port: number;
  url: string;
  proxyUrl: string;
  authToken: string | null;
  activate: () => Promise<void>;
  restart: (overrides?: {
    newPort?: boolean;
    extraArgs?: string[];
    withAuth?: boolean;
    subdir?: string;
  }) => Promise<void>;
  stop: () => Promise<void>;
  git: (...args: string[]) => string;
  gitIn: (dir: string, ...args: string[]) => string;
  writeFile: (relPath: string, content: string) => void;
  readFile: (relPath: string) => string;
  api: (path: string, init?: RequestInit) => Promise<Response>;
  runCli: (
    args: string[],
  ) => Promise<{ stdout: string; stderr: string; code: number | null }>;
  cleanup: () => Promise<void>;
}

async function findFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Could not allocate free port")));
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) reject(err);
        else resolvePort(port);
      });
    });
  });
}

function ensureClientStub(launchCwd: string): void {
  // When running src/cli.ts via tsx, clientDir resolves relative to
  // process.cwd()/dist/client if src/client is absent. Vite serves the real UI.
  const stubDir = join(launchCwd, "dist", "client");
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(join(stubDir, "index.html"), "<!doctype html>\n<html><head></head><body></body></html>\n");
}

function waitForExit(child: ChildProcess, timeoutMs = 4000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolveExit) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveExit();
    };
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      done();
    }, timeoutMs);
    child.once("exit", done);
    child.kill("SIGTERM");
  });
}

async function waitForBackend(
  url: string,
  child: ChildProcess,
  getLogs: () => string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `diffing backend exited early (code=${child.exitCode}, signal=${child.signalCode}):\n${getLogs()}`,
      );
    }
    try {
      const res = await fetch(`${url}/`, { signal: AbortSignal.timeout(1000) });
      if (res.ok || res.status === 401) return;
    } catch {
      // keep polling until listening
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(
    `Timed out waiting for diffing backend at ${url}:\n${getLogs()}`,
  );
}

export function extractSessionTokenFromHtml(html: string): string | null {
  const match = html.match(/window\.__DIFFING_SESSION_TOKEN__="([^"]+)";/);
  return match ? match[1] : null;
}

export async function createLocalDiffFixture(
  options: LocalDiffFixtureOptions = {},
): Promise<LocalDiffFixture> {
  const rootDir = mkdtempSync(join(tmpdir(), "diffing-local-e2e-"));
  const repoDir = join(rootDir, "repo");
  const storageDir = join(rootDir, "storage");
  const configDir = join(rootDir, "config");

  mkdirSync(repoDir, { recursive: true });
  mkdirSync(storageDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });

  const gitIn = (dir: string, ...args: string[]): string =>
    execFileSync(
      "git",
      ["-c", "user.email=e2e@diffing.test", "-c", "user.name=e2e", ...args],
      { cwd: dir, encoding: "utf8" },
    );

  // Initial commit with dist/ ignored so stub index.html never dirties diffs.
  writeFileSync(join(repoDir, "README.md"), "# local diff e2e fixture\n");
  writeFileSync(join(repoDir, ".gitignore"), "dist/\n");
  gitIn(repoDir, "init", "-q", "-b", "main");
  gitIn(repoDir, "add", ".");
  gitIn(repoDir, "commit", "-qm", "init");

  let worktreeDir: string | null = null;
  let activeBaseDir = repoDir;

  if (options.worktree) {
    worktreeDir = join(rootDir, "worktree");
    const wtBranch = options.worktreeBranch ?? "wt-initial";
    gitIn(repoDir, "worktree", "add", "-q", "-b", wtBranch, worktreeDir);
    activeBaseDir = worktreeDir;
  }

  let currentSubdir = options.subdir;
  let launchCwd = currentSubdir
    ? join(activeBaseDir, currentSubdir)
    : activeBaseDir;
  mkdirSync(launchCwd, { recursive: true });

  const git = (...args: string[]): string => gitIn(activeBaseDir, ...args);
  const writeFile = (relPath: string, content: string): void => {
    const full = join(activeBaseDir, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  };
  const readFile = (relPath: string): string =>
    readFileSync(join(activeBaseDir, relPath), "utf8");

  if (options.setup) {
    await options.setup({
      rootDir,
      repoDir,
      worktreeDir,
      cwd: activeBaseDir,
      git,
      gitIn,
      writeFile,
      readFile,
    });
  }

  let currentExtraArgs = options.extraArgs ?? [];
  let currentWithAuth = options.withAuth ?? false;
  let port = await findFreePort();
  let child: ChildProcess | null = null;
  let logs = "";
  let authToken: string | null = null;

  const baseEnv = (): NodeJS.ProcessEnv => ({
    ...process.env,
    DIFFING_STORAGE_ROOT: storageDir,
    DIFFING_CONFIG_DIR: configDir,
  });

  const startServer = async (): Promise<void> => {
    ensureClientStub(launchCwd);
    logs = "";
    const args = [
      TSX_CLI,
      DIFFING_CLI,
      "--web",
      "--no-open",
      "--new-session",
      "--skip-setup",
      ...(currentWithAuth ? [] : ["--insecure-no-auth"]),
      "--port",
      String(port),
      ...currentExtraArgs,
    ];
    const proc = spawn(process.execPath, args, {
      cwd: launchCwd,
      env: baseEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    child = proc;
    const append = (chunk: Buffer) => {
      logs += chunk.toString("utf8");
      if (logs.length > 16_000) logs = logs.slice(-16_000);
    };
    proc.stdout?.on("data", append);
    proc.stderr?.on("data", append);

    const url = `http://127.0.0.1:${port}`;
    await waitForBackend(url, proc, () => logs);

    if (currentWithAuth) {
      const htmlRes = await fetch(`${url}/`);
      const html = await htmlRes.text();
      authToken = extractSessionTokenFromHtml(html);
      if (!authToken) {
        throw new Error(
          `Expected window.__DIFFING_SESSION_TOKEN__ in HTML from ${url}/`,
        );
      }
    } else {
      authToken = null;
    }
  };

  const stop = async (): Promise<void> => {
    if (!child) return;
    const proc = child;
    child = null;
    await waitForExit(proc);
  };

  const activate = async (): Promise<void> => {
    const res = await fetch(`${PROXY_ORIGIN}/__e2e/target`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: `http://127.0.0.1:${port}` }),
    });
    if (!res.ok) {
      throw new Error(
        `Failed to activate proxy target: HTTP ${res.status} ${await res.text()}`,
      );
    }
  };

  const restart: LocalDiffFixture["restart"] = async (overrides = {}) => {
    await stop();
    if (overrides.subdir !== undefined) {
      currentSubdir = overrides.subdir;
      launchCwd = currentSubdir
        ? join(activeBaseDir, currentSubdir)
        : activeBaseDir;
      mkdirSync(launchCwd, { recursive: true });
    }
    if (overrides.extraArgs !== undefined) {
      currentExtraArgs = overrides.extraArgs;
    }
    if (overrides.withAuth !== undefined) {
      currentWithAuth = overrides.withAuth;
    }
    if (overrides.newPort) {
      port = await findFreePort();
    }
    await startServer();
    fixture.port = port;
    fixture.url = `http://127.0.0.1:${port}`;
    fixture.authToken = authToken;
    await activate();
  };

  const api = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(init.headers);
    if (authToken && !headers.has("x-diffing-token")) {
      headers.set("x-diffing-token", authToken);
    }
    return fetch(`${fixture.url}${path}`, { ...init, headers });
  };

  const runCli: LocalDiffFixture["runCli"] = (args) =>
    new Promise((resolveCli) => {
      const proc = spawn(process.execPath, [TSX_CLI, DIFFING_CLI, ...args], {
        cwd: launchCwd,
        env: baseEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      proc.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      proc.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      proc.once("close", (code) => {
        resolveCli({ stdout, stderr, code });
      });
    });

  const cleanup = async (): Promise<void> => {
    await stop();
    rmSync(rootDir, { recursive: true, force: true });
  };

  await startServer();

  const fixture: LocalDiffFixture = {
    rootDir,
    repoDir,
    worktreeDir,
    cwd: activeBaseDir,
    storageDir,
    configDir,
    port,
    url: `http://127.0.0.1:${port}`,
    proxyUrl: PROXY_ORIGIN,
    authToken,
    activate,
    restart,
    stop,
    git,
    gitIn,
    writeFile,
    readFile,
    api,
    runCli,
    cleanup,
  };

  return fixture;
}

export interface PageErrorCollector {
  consoleErrors: string[];
  pageErrors: string[];
  assertNone: () => void;
  detach: () => void;
}

export function attachPageErrors(page: Page): PageErrorCollector {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  const onConsole = (msg: { type: () => string; text: () => string }) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  };
  const onPageError = (err: Error) => {
    pageErrors.push(err.message || String(err));
  };

  page.on("console", onConsole);
  page.on("pageerror", onPageError);

  return {
    consoleErrors,
    pageErrors,
    assertNone: () => {
      expect(pageErrors, `Uncaught page errors: ${pageErrors.join("\n")}`).toEqual([]);
      expect(
        consoleErrors,
        `Console errors: ${consoleErrors.join("\n")}`,
      ).toEqual([]);
    },
    detach: () => {
      page.off("console", onConsole);
      page.off("pageerror", onPageError);
    },
  };
}

/** Hover a diff line in @pierre/diffs shadow DOM and open its inline composer. */
export async function openLineCommentComposer(
  page: Page,
  filePath: string,
  lineNumber: number,
): Promise<void> {
  const card = page.locator(`.file-diff-card[data-file-path="${filePath}"]`);
  await expect(card).toBeVisible();
  await card.scrollIntoViewIfNeeded();
  const row = card.locator(`diffs-container [data-line="${lineNumber}"]`).last();
  const gutter = card
    .locator(`diffs-container [data-column-number="${lineNumber}"]`)
    .last();
  await expect(async () => {
    await row.scrollIntoViewIfNeeded({ timeout: 2_000 });
    await gutter.scrollIntoViewIfNeeded({ timeout: 2_000 });
  }).toPass({ timeout: 10_000 });
  const gutterBox = await gutter.boundingBox();
  const utilityBtn = card
    .locator("diffs-container [data-utility-button]")
    .first();
  if (gutterBox) {
    await page.mouse.move(
      gutterBox.x + gutterBox.width / 2,
      gutterBox.y + gutterBox.height / 2,
    );
  } else {
    await gutter.hover();
  }
  await expect(utilityBtn).toBeVisible();
  if (gutterBox) {
    await expect
      .poll(
        async () => {
          const ub = await utilityBtn.boundingBox();
          if (!ub) return 999;
          return Math.abs(
            ub.y + ub.height / 2 - (gutterBox.y + gutterBox.height / 2),
          );
        },
        { timeout: 3000 },
      )
      .toBeLessThan(18)
      .catch(async () => {
        await row.hover();
      });
  }
  await utilityBtn.click();
  await expect(
    card.locator(`[data-pending-comment="additions:${lineNumber}"]`),
  ).toBeVisible();
  await expect(
    card
      .locator(`[data-pending-comment="additions:${lineNumber}"]`)
      .getByRole("form", { name: "Comment form" }),
  ).toBeVisible();
}

/** Fetch snapshotId + fileIndex for a file from /api/diff/files (paginates if needed). */
export async function lookupFileAnchor(
  fixture: LocalDiffFixture,
  filePath: string,
): Promise<{ snapshotId: string; fileIndex: number }> {
  let continuation: string | null = null;
  for (let pageNum = 0; pageNum < 20; pageNum++) {
    const query = continuation
      ? `?continuation=${encodeURIComponent(continuation)}`
      : `?limit=100`;
    const res = await fixture.api(`/api/diff/files${query}`);
    if (!res.ok) {
      throw new Error(`/api/diff/files failed: HTTP ${res.status}`);
    }
    const body = (await res.json()) as {
      snapshotId: string;
      nextContinuation: string | null;
      files: Array<{ index: number; newPath: string | null; oldPath: string | null }>;
    };
    const match = body.files.find(
      (f) => f.newPath === filePath || f.oldPath === filePath,
    );
    if (match) {
      return { snapshotId: body.snapshotId, fileIndex: match.index };
    }
    if (!body.nextContinuation) break;
    continuation = body.nextContinuation;
  }
  throw new Error(`Could not find ${filePath} in /api/diff/files`);
}
