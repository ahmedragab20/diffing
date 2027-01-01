import { test, expect } from "@playwright/test";
import {
  attachPageErrors,
  createLocalDiffFixture,
  extractSessionTokenFromHtml,
  type LocalDiffFixture,
} from "./harness";

let fixture: LocalDiffFixture | null = null;

test.afterEach(async () => {
  if (fixture) {
    await fixture.cleanup();
    fixture = null;
  }
});

test("real auth token bootstrap protects /api/diff and issues token via HTML/cookie", async () => {
  fixture = await createLocalDiffFixture({
    withAuth: true,
    setup: ({ writeFile }) => {
      writeFile("auth-check.ts", "export const secured = true;\n");
    },
  });

  // Unauthenticated API access must fail closed with 401.
  const unauthRes = await fetch(`${fixture.url}/api/diff`);
  expect(unauthRes.status).toBe(401);

  // Real backend HTML response injects window.__DIFFING_SESSION_TOKEN__ and sets HttpOnly cookie.
  const htmlRes = await fetch(`${fixture.url}/`);
  expect(htmlRes.status).toBe(200);
  const html = await htmlRes.text();
  const extractedToken = extractSessionTokenFromHtml(html);
  expect(extractedToken).toBeTruthy();

  const setCookie = htmlRes.headers.get("set-cookie") ?? "";
  expect(setCookie).toContain("diffing-token=");
  const cookiePair = setCookie.split(";")[0];

  // Header auth succeeds.
  const headerRes = await fetch(`${fixture.url}/api/diff`, {
    headers: { "x-diffing-token": extractedToken! },
  });
  expect(headerRes.status).toBe(200);
  const headerBody = (await headerRes.json()) as {
    patch: string;
    repoName: string;
  };
  expect(headerBody.patch).toContain("auth-check.ts");

  // Cookie auth succeeds.
  const cookieRes = await fetch(`${fixture.url}/api/diff`, {
    headers: { Cookie: cookiePair },
  });
  expect(cookieRes.status).toBe(200);

  // Query-param token is reserved for SSE /api/live and rejected on normal routes.
  const queryRes = await fetch(
    `${fixture.url}/api/diff?token=${encodeURIComponent(extractedToken!)}`,
  );
  expect(queryRes.status).toBe(401);
});

test("working tree, untracked, renamed, and literal %20 filename render with initial active-file highlight", async ({
  page,
}) => {
  fixture = await createLocalDiffFixture({
    setup: ({ git, writeFile }) => {
      writeFile("alpha.ts", "export const alpha = 1;\n");
      writeFile("old-name.ts", "export const moved = 1;\n");
      writeFile("docs/file%20name.md", "# literal percent twenty\n");
      git("add", ".");
      git("commit", "-qm", "seed tracked files");

      // Working tree modification, untracked file, staged rename, literal %20 edit.
      writeFile("alpha.ts", "export const alpha = 2;\n");
      writeFile("beta.ts", "export const beta = true;\n");
      git("mv", "old-name.ts", "new-name.ts");
      writeFile(
        "docs/file%20name.md",
        "# literal percent twenty\nupdated line\n",
      );
    },
  });
  await fixture.activate();

  // Verify /api/file-text preserves literal %20 (encoded once as %2520).
  const encodedPath = encodeURIComponent("docs/file%20name.md");
  const fileTextRes = await fixture.api(
    `/api/file-text?path=${encodedPath}&version=new`,
  );
  expect(fileTextRes.status).toBe(200);
  const fileText = (await fileTextRes.json()) as {
    content: string;
    missing: boolean;
  };
  expect(fileText.missing).toBe(false);
  expect(fileText.content).toContain("updated line");

  const errors = attachPageErrors(page);
  // Keep pointer away from diff cards to verify passive initial highlight (UI #15).
  await page.mouse.move(0, 0);
  await page.goto("/");

  await expect(page.locator(".toolbar-meta")).toContainText("4 files");
  await expect(
    page.locator('.file-diff-card[data-file-path="alpha.ts"]'),
  ).toBeVisible();
  await expect(
    page.locator('.file-diff-card[data-file-path="beta.ts"]'),
  ).toBeVisible();
  await expect(
    page.locator('.file-diff-card[data-file-path="new-name.ts"]'),
  ).toBeVisible();
  await expect(
    page.locator('.file-diff-card[data-file-path="docs/file%20name.md"]'),
  ).toBeVisible();

  // Scroll-driven active-file tracking must select a tree item on initial load without hover (UI #15).
  const selectedTreeItem = page.locator(
    '[role="treeitem"][aria-selected="true"]',
  );
  await expect(selectedTreeItem.first()).toBeVisible();

  errors.assertNone();
  errors.detach();
});

test("launching from repo subdirectory supports untracked diff, file-text, save-file staging, and revert-hunk", async ({
  page,
}) => {
  fixture = await createLocalDiffFixture({
    subdir: "packages/web",
    setup: ({ git, writeFile }) => {
      writeFile("packages/web/index.ts", "export const page = 'v1';\n");
      writeFile("root-only.ts", "export const root = true;\n");
      git("add", ".");
      git("commit", "-qm", "seed subdir");

      writeFile("packages/web/index.ts", "export const page = 'v2';\n");
      writeFile("packages/web/extra.ts", "export const extra = 1;\n");
    },
  });
  await fixture.activate();

  // Untracked file inside subdir is visible in /api/diff (Backend #3).
  const diffRes = await fixture.api("/api/diff");
  expect(diffRes.status).toBe(200);
  const diffData = (await diffRes.json()) as {
    patch: string;
    untrackedFiles: string[];
  };
  expect(diffData.untrackedFiles).toContain("packages/web/extra.ts");
  expect(diffData.patch).toContain("packages/web/extra.ts");
  expect(diffData.patch).toContain("packages/web/index.ts");

  // /api/file-text resolves repo-relative paths from subdir launch (Backend #3).
  const textRes = await fixture.api(
    `/api/file-text?path=${encodeURIComponent("packages/web/extra.ts")}&version=new`,
  );
  expect(textRes.status).toBe(200);
  const textData = (await textRes.json()) as {
    content: string;
    missing: boolean;
  };
  expect(textData.missing).toBe(false);
  expect(textData.content).toBe("export const extra = 1;\n");

  // POST /api/save-file with gitAdd: true stages the file cleanly (Backend #6).
  const saveRes = await fixture.api("/api/save-file", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filePath: "packages/web/extra.ts",
      content: "export const extra = 2;\n",
      gitAdd: true,
    }),
  });
  expect(saveRes.status).toBe(200);
  const saveJson = (await saveRes.json()) as {
    ok: boolean;
    gitAddError?: string;
  };
  expect(saveJson.ok).toBe(true);
  expect(saveJson.gitAddError).toBeUndefined();
  expect(fixture.git("diff", "--cached", "--name-only")).toContain(
    "packages/web/extra.ts",
  );

  // POST /api/revert-hunk reverts the unstaged hunk in packages/web/index.ts (Backend #6).
  const revertRes = await fixture.api("/api/revert-hunk", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filePath: "packages/web/index.ts",
      hunkIndex: 0,
    }),
  });
  expect(revertRes.status).toBe(200);
  expect(fixture.readFile("packages/web/index.ts")).toBe(
    "export const page = 'v1';\n",
  );

  const errors = attachPageErrors(page);
  await page.goto("/");
  await expect(
    page.locator('.file-diff-card[data-file-path="packages/web/extra.ts"]'),
  ).toBeVisible();
  errors.assertNone();
  errors.detach();
});

test("linked git worktree tracks branch switches and emits SSE change events", async ({
  page,
}) => {
  fixture = await createLocalDiffFixture({
    worktree: true,
    worktreeBranch: "wt-initial",
    setup: ({ writeFile }) => {
      writeFile("wt-seed.ts", "export const wt = 1;\n");
    },
  });
  await fixture.activate();

  const errors = attachPageErrors(page);
  await page.goto("/");
  await expect(page.locator(".toolbar-branch-inline")).toContainText(
    "wt-initial",
  );

  // Switch branch inside the linked worktree and confirm /api/diff reflects it (Backend #7).
  fixture.git("checkout", "-q", "-b", "wt-switched");
  const diffRes = await fixture.api("/api/diff");
  expect(diffRes.status).toBe(200);
  const diffData = (await diffRes.json()) as { branch: string };
  expect(diffData.branch).toBe("wt-switched");

  // Listen for a real SSE `change` event before editing and staging in the worktree (Backend #7).
  const changePromise = page.evaluate(
    () =>
      new Promise<string>((resolveChange, rejectChange) => {
        const es = new EventSource("/api/live");
        const timer = setTimeout(() => {
          es.close();
          rejectChange(new Error("Timed out waiting for SSE change event"));
        }, 8000);
        es.addEventListener("change", (ev) => {
          clearTimeout(timer);
          es.close();
          resolveChange(String((ev as MessageEvent).data));
        });
        es.onerror = () => {
          // Keep retrying until timeout unless closed.
        };
      }),
  );

  // Wait briefly for EventSource handshake before mutating the worktree.
  await page.waitForTimeout(300);
  fixture.writeFile("wt-change.ts", "export const changed = true;\n");
  fixture.git("add", "wt-change.ts");

  const payload = await changePromise;
  expect(payload.length).toBeGreaterThan(0);

  errors.assertNone();
  errors.detach();
});

test("--staged scope isolates unstaged changes and Ignore whitespace updates rendered diff", async ({
  page,
}) => {
  fixture = await createLocalDiffFixture({
    extraArgs: ["--staged"],
    setup: ({ git, writeFile }) => {
      writeFile("staged-only.ts", "export const staged = 1;\n");
      writeFile("unstaged-only.ts", "export const unstaged = 1;\n");
      writeFile("ws-only.ts", "const a = 1;\n");
      git("add", ".");
      git("commit", "-qm", "seed staged scope");

      writeFile("staged-only.ts", "export const staged = 2;\n");
      writeFile("ws-only.ts", "const   a   =   1;\n");
      git("add", "staged-only.ts", "ws-only.ts");

      // Leave unstaged-only.ts modified in working tree only.
      writeFile("unstaged-only.ts", "export const unstaged = 2;\n");
    },
  });
  await fixture.activate();

  // Without explicit query params, server must honor startup --staged scope (Backend #4).
  const diffRes = await fixture.api("/api/diff");
  expect(diffRes.status).toBe(200);
  const diffData = (await diffRes.json()) as { patch: string };
  expect(diffData.patch).toContain("staged-only.ts");
  expect(diffData.patch).toContain("ws-only.ts");
  expect(diffData.patch).not.toContain("unstaged-only.ts");

  const errors = attachPageErrors(page);
  await page.goto("/");
  await expect(
    page.locator('.file-diff-card[data-file-path="staged-only.ts"]'),
  ).toBeVisible();
  await expect(
    page.locator('.file-diff-card[data-file-path="ws-only.ts"]'),
  ).toBeVisible();

  // Toggle "Ignore all space (-w)" in Settings and verify diff refreshes (Backend #5).
  await page.getByRole("button", { name: "Settings" }).click();
  const diffRefresh = page.waitForResponse(
    (res) =>
      res.url().includes("/api/diff") &&
      res.request().method() === "GET" &&
      res.status() === 200,
  );
  await page.getByLabel("Ignore all space (-w)").check();
  await diffRefresh;

  await expect(
    page.locator('.file-diff-card[data-file-path="ws-only.ts"]'),
  ).toHaveCount(0);
  await expect(
    page.locator('.file-diff-card[data-file-path="staged-only.ts"]'),
  ).toBeVisible();

  errors.assertNone();
  errors.detach();
});
