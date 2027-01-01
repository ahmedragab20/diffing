import { expect, test } from "@playwright/test";
import { createPrHarness, PR_FIXTURES, type PrHarness } from "./harness";

let harness: PrHarness;

test.beforeEach(async ({ page }) => {
  harness = await createPrHarness(42);
  await harness.activate();
  page.on("pageerror", (error) => {
    throw error;
  });
});

test.afterEach(async () => {
  await harness.cleanup();
});

test("redirects / to /gh/pr, restores on reload, and avoids toolbar redirect loop (UI #7)", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/gh\/pr$/);
  await expect(
    page.getByRole("heading", { name: "Revamp PR review reliability" }),
  ).toBeVisible();

  await page.reload();
  await expect(page).toHaveURL(/\/gh\/pr$/);
  await expect(
    page.getByRole("heading", { name: "Revamp PR review reliability" }),
  ).toBeVisible();

  const seenUrls: string[] = [];
  const onNavigate = (frame: import("@playwright/test").Frame) => {
    if (frame === page.mainFrame()) {
      seenUrls.push(new URL(frame.url()).pathname);
    }
  };
  page.on("framenavigated", onNavigate);

  await page.getByRole("button", { name: "Back to local review" }).click();
  await page.waitForTimeout(1_500);
  page.off("framenavigated", onNavigate);

  // Must not oscillate back and forth between / and /gh/pr.
  const backAndForthBounces = seenUrls.filter((path, idx) => {
    if (idx === 0) return false;
    return (
      (seenUrls[idx - 1] === "/" && path === "/gh/pr") ||
      (seenUrls[idx - 1] === "/gh/pr" && path === "/")
    );
  });
  expect(backAndForthBounces.length).toBeLessThanOrEqual(1);
  expect(new URL(page.url()).pathname).not.toBe("/gh/pr");
});

test("preserves draft body on 500 failure and persists blocking severity on retry (UI #2)", async ({
  page,
}) => {
  await page.goto("/gh/pr");
  await expect(
    page.getByRole("heading", { name: "Revamp PR review reliability" }),
  ).toBeVisible();

  const fileCard = page.locator(`[id="file-${PR_FIXTURES.pr42.appPath}"]`);
  await expect(fileCard).toBeVisible();
  await fileCard.getByRole("button", { name: "Add file comment" }).click();

  const draftText = "Blocking draft text that must survive failure";
  const bodyInput = fileCard.getByRole("textbox", { name: "Comment body" });
  await bodyInput.fill(draftText);

  await fileCard.getByLabel("Comment severity").click();
  await page.getByRole("option", { name: /Blocking/ }).click();

  await page.route("**/api/gh/pr-session/comments", async (route) => {
    if (route.request().method() === "POST") {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "Database write failed" }),
      });
      return;
    }
    await route.continue();
  });

  const failedPost = page.waitForResponse(
    (res) =>
      res.url().includes("/api/gh/pr-session/comments") &&
      res.request().method() === "POST",
  );
  await fileCard.getByRole("button", { name: "Comment", exact: true }).click();
  expect((await failedPost).status()).toBe(500);

  await expect(bodyInput).toBeVisible();
  await expect(bodyInput).toHaveValue(draftText);
  await expect(fileCard.getByRole("alert")).toContainText(
    "Database write failed",
  );

  await page.unroute("**/api/gh/pr-session/comments");

  const okPost = page.waitForResponse(
    (res) =>
      res.url().includes("/api/gh/pr-session/comments") &&
      res.request().method() === "POST",
  );
  await fileCard.getByRole("button", { name: "Comment", exact: true }).click();
  expect((await okPost).status()).toBe(201);

  const commentsRes = await harness.api("/api/gh/pr-session/comments");
  expect(commentsRes.ok).toBe(true);
  const comments = (await commentsRes.json()) as Array<{
    body: string;
    severity?: string;
  }>;
  const saved = comments.find((c) => c.body === draftText);
  expect(saved).toBeDefined();
  expect(saved?.severity).toBe("blocking");
});

test("preserves draft comments and review body across PR switches (P0-5, P1-13)", async () => {
  const createRes = await harness.api("/api/gh/pr-session/comments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filePath: PR_FIXTURES.pr42.appPath,
      side: "additions",
      lineNumber: 2,
      lineContent: '  const prefix = "hello";',
      body: "Keep this draft when switching PRs",
      severity: "blocking",
    }),
  });
  expect(createRes.status).toBe(201);

  const draftRes = await harness.api("/api/gh/pr-session/review-draft", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      body: "Overall review draft for PR 42",
      decision: "request-changes",
    }),
  });
  expect(draftRes.ok).toBe(true);

  const switchTo99 = await harness.api("/api/gh/pr/init", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ref: "99" }),
  });
  expect(switchTo99.ok).toBe(true);
  const session99 = (await (
    await harness.api("/api/gh/session")
  ).json()) as { pullNumber: number; title: string };
  expect(session99.pullNumber).toBe(99);
  expect(session99.title).toBe("Second PR for switch testing");

  const switchBack42 = await harness.api("/api/gh/pr/init", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ref: "42" }),
  });
  expect(switchBack42.ok).toBe(true);

  const session42 = (await (
    await harness.api("/api/gh/session")
  ).json()) as { pullNumber: number; reviewBody?: string };
  expect(session42.pullNumber).toBe(42);
  expect(session42.reviewBody).toBe("Overall review draft for PR 42");

  const comments42 = (await (
    await harness.api("/api/gh/pr-session/comments")
  ).json()) as Array<{ body: string; severity?: string }>;
  expect(comments42).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        body: "Keep this draft when switching PRs",
        severity: "blocking",
      }),
    ]),
  );
});

test("does not lose concurrent draft or reply updates during delayed sync (P0-2)", async () => {
  harness.ghState.setFaults({
    conversationDelayMs: 600,
    syncCommentsDelayMs: 600,
  });

  const syncPromise = harness.api("/api/gh/comments/sync", { method: "POST" });
  await new Promise((r) => setTimeout(r, 50));

  const [draftRes, replyRes] = await Promise.all([
    harness.api("/api/gh/pr-session/comments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filePath: PR_FIXTURES.pr42.appPath,
        side: "additions",
        lineNumber: 5,
        lineContent: '  const label = trimmed || "guest";',
        body: "Draft written while sync is in flight",
      }),
    }),
    harness.api(
      `/api/gh/existing-comments/${PR_FIXTURES.pr42.threadCommentId}/replies`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body: "Reply written while sync is in flight" }),
      },
    ),
  ]);
  expect(draftRes.status).toBe(201);
  expect(replyRes.ok).toBe(true);

  const syncRes = await syncPromise;
  expect(syncRes.ok).toBe(true);

  const commentsAfter = (await (
    await harness.api("/api/gh/pr-session/comments")
  ).json()) as Array<{ body: string }>;
  expect(
    commentsAfter.some(
      (c) => c.body === "Draft written while sync is in flight",
    ),
  ).toBe(true);

  const sessionAfter = (await (
    await harness.api("/api/gh/session")
  ).json()) as {
    existingComments: Array<{
      id: number;
      replies: Array<{ body: string }>;
    }>;
  };
  const thread = sessionAfter.existingComments.find(
    (c) => c.id === PR_FIXTURES.pr42.threadCommentId,
  );
  expect(
    thread?.replies.some(
      (r) => r.body === "Reply written while sync is in flight",
    ),
  ).toBe(true);
});

test("preserves cached reviews, comments, issue comments, and timeline on transient 502 (P0-3)", async () => {
  const before = (await (await harness.api("/api/gh/session")).json()) as {
    existingReviews: unknown[];
    existingComments: unknown[];
    issueComments: unknown[];
    timelineEvents: unknown[];
  };
  expect(before.existingReviews.length).toBeGreaterThan(0);
  expect(before.existingComments.length).toBeGreaterThan(0);
  expect(before.issueComments.length).toBeGreaterThan(0);
  expect(before.timelineEvents.length).toBeGreaterThan(0);

  harness.ghState.setFaults({
    failReviewsStatus: 502,
    failCommentsStatus: 502,
    failIssueCommentsStatus: 502,
    failTimelineStatus: 502,
  });

  await harness.api("/api/gh/pr/refresh", { method: "POST" });
  await harness.api("/api/gh/comments/sync", { method: "POST" });

  const after = (await (await harness.api("/api/gh/session")).json()) as {
    existingReviews: unknown[];
    existingComments: unknown[];
    issueComments: unknown[];
    timelineEvents: unknown[];
  };
  expect(after.existingReviews.length).toBe(before.existingReviews.length);
  expect(after.existingComments.length).toBe(before.existingComments.length);
  expect(after.issueComments.length).toBe(before.issueComments.length);
  expect(after.timelineEvents.length).toBe(before.timelineEvents.length);
});
