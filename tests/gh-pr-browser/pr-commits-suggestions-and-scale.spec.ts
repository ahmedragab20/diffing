import { expect, test } from "@playwright/test";
import { createPrHarness, PR_FIXTURES, type PrHarness } from "./harness";

let harness: PrHarness;
const perfMetrics = {
  initialLoadMs: 0,
  refreshMs: 0,
  ghCallsCount: 0,
};

test.beforeEach(async ({ page }) => {
  harness = await createPrHarness(42);
  await harness.activate();
  page.on("pageerror", (error) => {
    throw error;
  });
});

test.afterEach(async () => {
  perfMetrics.ghCallsCount += harness.ghState.recordedCalls.length;
  await harness.cleanup();
});

test.afterAll(() => {
  console.log(`PERF_METRICS_GH_PR=${JSON.stringify(perfMetrics)}`);
});

test("invalidates viewed file after force-push refresh without page reload (UI #8)", async ({
  page,
}) => {
  const loadStart = Date.now();
  await page.goto("/gh/pr");
  const appCard = page.locator(`[id="file-${PR_FIXTURES.pr42.appPath}"]`);
  await expect(appCard).toBeVisible();
  perfMetrics.initialLoadMs = Date.now() - loadStart;

  const markViewed = appCard.getByRole("checkbox", {
    name: "Mark as viewed",
    exact: true,
  });
  await markViewed.check();
  await expect(
    appCard.getByRole("checkbox", { name: "Mark as unviewed", exact: true }),
  ).toBeChecked();

  const newHeadSha = harness.ghState.advanceHead(42);
  const refreshStart = Date.now();
  const refreshResponse = page.waitForResponse(
    (res) =>
      res.url().includes("/api/gh/pr/refresh") &&
      res.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Refresh PR from GitHub" }).click();
  const refreshRes = await refreshResponse;
  expect(refreshRes.ok()).toBe(true);
  const refreshJson = (await refreshRes.json()) as { headSha: string };
  expect(refreshJson.headSha).toBe(newHeadSha);
  perfMetrics.refreshMs = Date.now() - refreshStart;

  await expect(
    appCard.getByRole("checkbox", { name: "Mark as viewed", exact: true }),
  ).not.toBeChecked();
});

test("guards slash-branch head moves, rejects outdated suggestions with 409, and applies 2 suggestions sequentially (P1-1, P1-2)", async () => {
  const initialSession = (await (
    await harness.api("/api/gh/session")
  ).json()) as { headSha: string; headRefName: string };
  expect(initialSession.headRefName).toBe("feat/review-revamp");

  // 1) Head moved on slash branch must reject (never bypass via %2F 404).
  const savedHeadSha = initialSession.headSha;
  const savedPr = harness.ghState.getPr(42);
  const savedCommits = [...savedPr.commits];
  const savedDiff = savedPr.diff;
  const movedSha = harness.ghState.advanceHead(42);
  expect(movedSha).not.toBe(savedHeadSha);

  harness.ghState.clearCalls();
  const headMovedRes = await harness.api(
    `/api/gh/existing-comments/${PR_FIXTURES.pr42.suggestion1CommentId}/apply-suggestion`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expectedHeadSha: savedHeadSha }),
    },
  );
  expect(headMovedRes.status).toBe(409);
  const headMovedJson = (await headMovedRes.json()) as { error?: string };
  expect(headMovedJson.error).toMatch(/moved|mismatch/i);

  const refCalls = harness.ghState.recordedCalls.filter((c) =>
    (c.rawEndpoint ?? "").includes("/git/ref/heads/"),
  );
  expect(refCalls.length).toBeGreaterThan(0);
  for (const call of refCalls) {
    expect(call.rawEndpoint).toContain("git/ref/heads/feat/review-revamp");
    expect(call.rawEndpoint).not.toMatch(/%2f/i);
  }

  // Restore mock GitHub head to match session before testing outdated & sequential apply.
  savedPr.headSha = savedHeadSha;
  savedPr.commits = savedCommits;
  savedPr.diff = savedDiff;

  // 2) Outdated suggestion comment must reject with 409.
  const outdatedRes = await harness.api(
    `/api/gh/existing-comments/${PR_FIXTURES.pr42.outdatedCommentId}/apply-suggestion`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expectedHeadSha: savedHeadSha }),
    },
  );
  expect(outdatedRes.status).toBe(409);

  // 3) Applying 2 valid suggestions sequentially updates session.headSha after the 1st.
  const firstApply = await harness.api(
    `/api/gh/existing-comments/${PR_FIXTURES.pr42.suggestion1CommentId}/apply-suggestion`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expectedHeadSha: savedHeadSha }),
    },
  );
  expect(firstApply.ok).toBe(true);
  const firstApplyJson = (await firstApply.json()) as { sha?: string };
  expect(firstApplyJson.sha).toBeTruthy();

  const midSession = (await (
    await harness.api("/api/gh/session")
  ).json()) as { headSha: string };
  expect(midSession.headSha).toBe(firstApplyJson.sha);

  const secondApply = await harness.api(
    `/api/gh/existing-comments/${PR_FIXTURES.pr42.suggestion2CommentId}/apply-suggestion`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expectedHeadSha: firstApplyJson.sha }),
    },
  );
  expect(secondApply.ok).toBe(true);
  const secondApplyJson = (await secondApply.json()) as { sha?: string };
  expect(secondApplyJson.sha).toBeTruthy();
  expect(secondApplyJson.sha).not.toBe(firstApplyJson.sha);
});

test("walks commits with inbox actions, retry diff feedback, and timeline pagination past item 20 (UI #10, #19, #27)", async ({
  page,
}) => {
  await page.goto("/gh/pr");
  await expect(
    page.getByRole("heading", { name: "Revamp PR review reliability" }),
  ).toBeVisible();

  await page.getByRole("button", { name: /^Comments & activity/ }).click();
  const timeline = page.getByRole("region", {
    name: "Pull request conversation",
  });
  await expect(timeline).toBeVisible();
  await expect(timeline).toContainText(`1 / ${PR_FIXTURES.pr42.timelineCount}`);
  await expect(timeline).toContainText("Timeline item 01");

  const olderBtn = timeline.getByRole("button", {
    name: "Older conversation item",
  });
  for (let i = 0; i < 20; i += 1) {
    await olderBtn.click();
  }
  await expect(timeline).toContainText(
    `21 / ${PR_FIXTURES.pr42.timelineCount}`,
  );
  await expect(timeline).toContainText("Timeline item 21");
  await expect(timeline).not.toContainText("Timeline item 40");

  // Single-commit view puts src/utils.ts threads into PrConversationInbox.
  await page
    .getByRole("combobox", { name: "Select commit to review" })
    .selectOption(PR_FIXTURES.pr42.commit1Sha);
  await expect(
    page.locator(`[id="file-${PR_FIXTURES.pr42.appPath}"]`),
  ).toBeVisible();

  const inbox = page.getByRole("region", {
    name: "Conversations on files no longer in this patch",
  });
  await expect(inbox).toBeVisible();
  await expect(
    inbox.getByRole("button", { name: "Reply on GitHub" }).first(),
  ).toBeVisible();
  await expect(
    inbox.getByRole("button", { name: "Resolve conversation" }).first(),
  ).toBeVisible();

  // Commit diff failure + delayed Retry diff feedback.
  const secondCommitDiffPattern = `**/api/gh/commits/${PR_FIXTURES.pr42.headSha}/diff?*`;
  await page.route(secondCommitDiffPattern, async (route) => {
    await route.fulfill({
      status: 502,
      contentType: "application/json",
      body: JSON.stringify({ error: "Upstream commit diff timeout" }),
    });
  });

  await page.getByRole("button", { name: "Next commit", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText(
    "Upstream commit diff timeout",
  );

  await page.unroute(secondCommitDiffPattern);
  await page.route(secondCommitDiffPattern, async (route) => {
    await new Promise((r) => setTimeout(r, 400));
    await route.continue();
  });

  const retryBtn = page.getByRole("button", {
    name: "Retry diff",
    exact: true,
  });
  await retryBtn.click();
  // Loading feedback should be visible while retry is in flight.
  await expect(
    page.getByText(/Retrying|Loading…|Loading commit diff…/).first(),
  ).toBeVisible();
  await expect(
    page.locator(`[id="file-${PR_FIXTURES.pr42.utilsPath}"]`),
  ).toBeVisible();
});

test("handles HTTP 406 /files fallback with pure rename, spaced filename, orphaned reply, and GraphQL thread-error resilience (P1-3, P1-4)", async () => {
  // Confirm thread PRRT_105 starts out resolved.
  const initialSession = (await (
    await harness.api("/api/gh/session")
  ).json()) as {
    existingComments: Array<{
      id: number;
      threadId?: string;
      isResolved?: boolean;
    }>;
  };
  const resolvedBefore = initialSession.existingComments.find(
    (c) => c.id === PR_FIXTURES.pr42.resolvedCommentId,
  );
  expect(resolvedBefore?.isResolved).toBe(true);

  harness.ghState.seedLargeFilesFallbackPr(42, 320);
  harness.ghState.seedOrphanedReply(42);
  harness.ghState.setFaults({
    failPrDiff406: true,
    graphqlReviewThreadsError: "GraphQL rate limit exceeded",
  });

  const refreshRes = await harness.api("/api/gh/pr/refresh", {
    method: "POST",
  });
  expect(refreshRes.ok).toBe(true);

  const diffRes = await harness.api("/api/diff");
  expect(diffRes.ok).toBe(true);
  const diffJson = (await diffRes.json()) as { patch: string };
  expect(diffJson.patch).toContain("src/with spaces.ts");

  const renameBlockStart = diffJson.patch.indexOf(
    "diff --git a/src/old target.ts b/src/renamed target.ts",
  );
  expect(renameBlockStart).toBeGreaterThanOrEqual(0);
  const nextBlockStart = diffJson.patch.indexOf(
    "\ndiff --git ",
    renameBlockStart + 1,
  );
  const renameBlock =
    nextBlockStart >= 0
      ? diffJson.patch.slice(renameBlockStart, nextBlockStart)
      : diffJson.patch.slice(renameBlockStart);
  expect(renameBlock).not.toMatch(/^Binary files /m);

  const summaryRes = await harness.api("/api/diff/summary");
  expect(summaryRes.ok).toBe(true);
  const summaryJson = (await summaryRes.json()) as { complete?: boolean };
  expect(summaryJson.complete).toBe(false);

  const afterSession = (await (
    await harness.api("/api/gh/session")
  ).json()) as {
    changedFiles: number;
    existingComments: Array<{
      id: number;
      body: string;
      threadId?: string;
      isResolved?: boolean;
      replies: Array<{ id: number; body: string }>;
    }>;
  };
  expect(afterSession.changedFiles).toBe(3200);

  const hasOrphan = afterSession.existingComments.some(
    (c) =>
      c.id === 9001 ||
      c.body.includes("Orphaned reply whose root comment was deleted") ||
      c.replies.some((r) => r.id === 9001),
  );
  expect(hasOrphan).toBe(true);

  const resolvedAfter = afterSession.existingComments.find(
    (c) => c.id === PR_FIXTURES.pr42.resolvedCommentId,
  );
  expect(resolvedAfter?.isResolved).toBe(true);
});
