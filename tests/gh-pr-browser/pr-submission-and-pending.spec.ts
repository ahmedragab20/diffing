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
  await harness?.cleanup();
});

test("attaches drafts to pending review via GraphQL, keeps failed draft, and honors dryRun (P0-1, UI #17)", async ({
  page,
}) => {
  const pending = harness.ghState.seedPendingReview(42, {
    id: 5001,
    nodeId: "PRR_pending_42",
    body: "Existing pending draft review",
  });
  const syncRes = await harness.api("/api/gh/comments/sync", { method: "POST" });
  expect(syncRes.ok).toBe(true);

  const firstDraftRes = await harness.api("/api/gh/pr-session/comments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filePath: PR_FIXTURES.pr42.appPath,
      side: "additions",
      lineNumber: 2,
      lineContent: '  const prefix = "hello";',
      body: "First inline draft onto pending review",
    }),
  });
  const secondDraftRes = await harness.api("/api/gh/pr-session/comments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filePath: PR_FIXTURES.pr42.appPath,
      side: "additions",
      lineNumber: 5,
      lineContent: '  const label = trimmed || "guest";',
      body: "Second inline draft that will fail attachment",
    }),
  });
  expect(firstDraftRes.status).toBe(201);
  expect(secondDraftRes.status).toBe(201);

  await page.goto("/gh/pr");
  await expect(
    page.getByRole("heading", { name: "Revamp PR review reliability" }),
  ).toBeVisible();
  await page.getByRole("button", { name: /Submit to GitHub/ }).click();
  await expect(
    page.getByText(`A pending GitHub review (#${pending.id})`),
  ).toBeVisible();

  harness.ghState.clearCalls();

  const dryRunRes = await harness.api("/api/gh/submit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      decision: "draft",
      body: "Dry run check",
      dryRun: true,
      pendingReviewId: pending.id,
    }),
  });
  expect(dryRunRes.ok).toBe(true);
  const dryRunJson = (await dryRunRes.json()) as {
    ok: boolean;
    dryRun: boolean;
  };
  expect(dryRunJson.dryRun).toBe(true);
  expect(
    harness.ghState.recordedCalls.filter(
      (c) => c.method === "POST" || c.kind === "graphql",
    ),
  ).toHaveLength(0);
  const afterDryRun = (await (
    await harness.api("/api/gh/pr-session/comments")
  ).json()) as Array<{ body: string }>;
  expect(afterDryRun).toHaveLength(2);

  harness.ghState.clearCalls();
  harness.ghState.setFaults({ failPendingAttachmentIndices: [1] });

  await harness.api("/api/gh/submit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      decision: "draft",
      body: "Attach to pending review",
      pendingReviewId: pending.id,
    }),
  });

  const restPendingCommentCalls = harness.ghState.recordedCalls.filter(
    (c) =>
      c.kind === "rest" &&
      c.method === "POST" &&
      /\/reviews\/\d+\/comments$/.test(c.endpoint ?? ""),
  );
  expect(restPendingCommentCalls).toHaveLength(0);

  const graphqlThreadAdds = harness.ghState.recordedCalls.filter(
    (c) =>
      c.kind === "graphql" &&
      c.graphqlOperation === "addPullRequestReviewThread",
  );
  expect(graphqlThreadAdds.length).toBeGreaterThanOrEqual(2);

  const remainingDrafts = (await (
    await harness.api("/api/gh/pr-session/comments")
  ).json()) as Array<{ body: string }>;
  expect(remainingDrafts.map((c) => c.body)).toEqual([
    "Second inline draft that will fail attachment",
  ]);
});

test("rejects conflicting concurrent submit with 409, keeps resolved and mid-flight drafts, and surfaces 422 errors (P0-4, P1-8)", async () => {
  const openDraftRes = await harness.api("/api/gh/pr-session/comments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filePath: PR_FIXTURES.pr42.appPath,
      side: "additions",
      lineNumber: 2,
      lineContent: '  const prefix = "hello";',
      body: "Open draft for first submit",
    }),
  });
  expect(openDraftRes.status).toBe(201);

  const resolvedDraftRes = await harness.api("/api/gh/pr-session/comments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filePath: PR_FIXTURES.pr42.appPath,
      side: "additions",
      lineNumber: 5,
      lineContent: '  const label = trimmed || "guest";',
      body: "Resolved local draft must not be deleted",
    }),
  });
  const resolvedDraft = (await resolvedDraftRes.json()) as { id: string };
  const markResolvedRes = await harness.api(
    `/api/gh/pr-session/comments/${resolvedDraft.id}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "resolved" }),
    },
  );
  expect(markResolvedRes.ok).toBe(true);

  harness.ghState.setFaults({ submitDelayMs: 600 });

  const firstSubmitPromise = harness.api("/api/gh/submit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ decision: "draft", body: "First submit" }),
  });

  await new Promise((r) => setTimeout(r, 60));

  const [secondSubmitRes, midFlightDraftRes] = await Promise.all([
    harness.api("/api/gh/submit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        decision: "approve",
        body: "Conflicting concurrent approve",
      }),
    }),
    harness.api("/api/gh/pr-session/comments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filePath: PR_FIXTURES.pr42.utilsPath,
        side: "additions",
        lineNumber: 2,
        lineContent: '  return raw.trim().replace(/\\s+/g, " ");',
        body: "Draft created mid-submit",
      }),
    }),
  ]);
  expect(secondSubmitRes.status).toBe(409);
  expect(midFlightDraftRes.status).toBe(201);

  const firstSubmitRes = await firstSubmitPromise;
  expect(firstSubmitRes.ok).toBe(true);

  const syncRes = await harness.api("/api/gh/comments/sync", { method: "POST" });
  expect(syncRes.ok).toBe(true);

  const draftsAfter = (await (
    await harness.api("/api/gh/pr-session/comments")
  ).json()) as Array<{ body: string; status: string }>;
  const bodiesAfter = draftsAfter.map((d) => d.body);
  expect(bodiesAfter).not.toContain("Open draft for first submit");
  expect(bodiesAfter).toContain("Resolved local draft must not be deleted");
  expect(bodiesAfter).toContain("Draft created mid-submit");

  // Surface specific HTTP 422 errors[] string.
  harness.ghState.setFaults({
    submitHttpError: {
      status: 422,
      body: {
        message: "Validation Failed",
        errors: ["Pull request review thread line must be part of the diff"],
      },
    },
  });
  const invalidSubmitRes = await harness.api("/api/gh/submit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ decision: "comment", body: "Invalid line submit" }),
  });
  expect(invalidSubmitRes.ok).toBe(false);
  const invalidPayload = (await invalidSubmitRes.json()) as { error?: string };
  expect(invalidPayload.error).toContain(
    "Pull request review thread line must be part of the diff",
  );
});

test("does not resurrect deleted optimistic reply on next sync (P0-6)", async () => {
  const replyRes = await harness.api(
    `/api/gh/existing-comments/${PR_FIXTURES.pr42.threadCommentId}/replies`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: "Temporary optimistic reply" }),
    },
  );
  expect(replyRes.ok).toBe(true);
  const replyPayload = (await replyRes.json()) as { id: number };
  expect(typeof replyPayload.id).toBe("number");

  const sessionBeforeDelete = (await (
    await harness.api("/api/gh/session")
  ).json()) as {
    existingComments: Array<{
      id: number;
      replies: Array<{ id: number; body: string }>;
    }>;
  };
  const threadBefore = sessionBeforeDelete.existingComments.find(
    (c) => c.id === PR_FIXTURES.pr42.threadCommentId,
  );
  expect(threadBefore?.replies.some((r) => r.id === replyPayload.id)).toBe(
    true,
  );

  const deleteRes = await harness.api(
    `/api/gh/existing-comments/${replyPayload.id}`,
    { method: "DELETE" },
  );
  expect(deleteRes.ok).toBe(true);

  const syncRes = await harness.api("/api/gh/comments/sync", { method: "POST" });
  expect(syncRes.ok).toBe(true);

  const sessionAfterSync = (await (
    await harness.api("/api/gh/session")
  ).json()) as {
    existingComments: Array<{
      id: number;
      replies: Array<{ id: number; body: string }>;
    }>;
  };
  const threadAfter = sessionAfterSync.existingComments.find(
    (c) => c.id === PR_FIXTURES.pr42.threadCommentId,
  );
  expect(threadAfter?.replies.some((r) => r.id === replyPayload.id)).toBe(
    false,
  );
});
