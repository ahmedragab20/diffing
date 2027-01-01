import { test, expect } from "@playwright/test";
import {
  attachPageErrors,
  createLocalDiffFixture,
  lookupFileAnchor,
  openLineCommentComposer,
  type LocalDiffFixture,
} from "./harness";

let fixture: LocalDiffFixture | null = null;

test.afterEach(async () => {
  if (fixture) {
    await fixture.cleanup();
    fixture = null;
  }
});

test("loading 15 comment bubbles does not trigger a /api/review/status N+1 storm", async ({
  page,
}) => {
  fixture = await createLocalDiffFixture({
    setup: ({ git, writeFile }) => {
      writeFile("storm.ts", "export const start = 0;\n");
      git("add", ".");
      git("commit", "-qm", "seed storm");
      const lines = [
        "export const start = 0;",
        ...Array.from({ length: 20 }, (_, i) => `export const line${i + 1} = ${i + 1};`),
      ];
      writeFile("storm.ts", `${lines.join("\n")}\n`);
    },
  });
  await fixture.activate();

  for (let i = 1; i <= 15; i++) {
    const res = await fixture.api("/api/comments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filePath: "storm.ts",
        side: "additions",
        lineNumber: i + 1,
        lineContent: `+export const line${i} = ${i};`,
        body: `Comment ${i}`,
      }),
    });
    expect(res.status).toBe(201);
  }

  let reviewStatusRequests = 0;
  page.on("request", (req) => {
    if (
      req.method() === "GET" &&
      new URL(req.url()).pathname === "/api/review/status"
    ) {
      reviewStatusRequests++;
    }
  });

  const errors = attachPageErrors(page);
  await page.goto("/");
  await expect(page.locator('[id^="comment-"][role="article"]')).toHaveCount(
    15,
    { timeout: 15_000 },
  );
  await page.waitForTimeout(500);

  // Exposes UI #4: each CommentBubble mounts its own useComments() hook (~16 requests).
  expect(reviewStatusRequests).toBeLessThanOrEqual(3);

  errors.assertNone();
  errors.detach();
});

test("resolve failure (HTTP 500) surfaces error and leaves thread open", async ({
  page,
}) => {
  fixture = await createLocalDiffFixture({
    setup: ({ git, writeFile }) => {
      writeFile("resolve.ts", "export const a = 1;\n");
      git("add", ".");
      git("commit", "-qm", "seed resolve");
      writeFile("resolve.ts", "export const a = 2;\n");
    },
  });
  await fixture.activate();

  const createRes = await fixture.api("/api/comments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filePath: "resolve.ts",
      side: "additions",
      lineNumber: 1,
      lineContent: "+export const a = 2;",
      body: "Check failure handling",
    }),
  });
  expect(createRes.status).toBe(201);
  const created = (await createRes.json()) as { id: string };

  await page.route(`**/api/comments/${created.id}`, async (route) => {
    if (route.request().method() === "PUT") {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "Simulated server failure" }),
      });
      return;
    }
    await route.continue();
  });

  await page.goto("/");
  const bubble = page.locator(`#comment-${created.id}`);
  await expect(bubble).toBeVisible();
  await bubble.getByRole("button", { name: "Resolve conversation" }).click();

  // Thread must stay open and show an error dialog/alert (UI #4).
  const alertDialog = page
    .getByRole("alertdialog", { name: "Could not update conversation" })
    .or(page.getByRole("alert"));
  await expect(alertDialog).toBeVisible();
  const dismissBtn = page
    .getByRole("alertdialog", { name: "Could not update conversation" })
    .getByRole("button", { name: /OK|Close|Dismiss|Return to review/i });
  await dismissBtn.click();
  await expect(alertDialog).toBeHidden();
  await expect(bubble).not.toHaveClass(/resolved/);
  await expect(
    bubble.getByRole("button", { name: "Resolve conversation" }),
  ).toBeVisible();
});

test("outdated detection reports outdated: false for deletion-side and indented multi-line raw comments", async ({
  page,
}) => {
  fixture = await createLocalDiffFixture({
    setup: ({ git, writeFile }) => {
      writeFile(
        "outdated.ts",
        "export function example() {\n  const oldVal = 1;\n  return oldVal;\n}\n",
      );
      git("add", ".");
      git("commit", "-qm", "seed outdated");
      writeFile(
        "outdated.ts",
        "export function example() {\n  const first = 1;\n  const second = 2;\n  return first + second;\n}\n",
      );
    },
  });
  await fixture.activate();

  const { snapshotId, fileIndex } = await lookupFileAnchor(
    fixture,
    "outdated.ts",
  );

  // Deletion-side comment referencing removed line 2.
  const delRes = await fixture.api("/api/comments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filePath: "outdated.ts",
      side: "deletions",
      lineNumber: 2,
      lineContent: "-  const oldVal = 1;",
      body: "Why remove oldVal?",
      snapshotId,
      fileIndex,
    }),
  });
  expect(delRes.status).toBe(201);
  const delComment = (await delRes.json()) as { id: string };

  // Indented multi-line raw comment (no leading + markers).
  const multiRes = await fixture.api("/api/comments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filePath: "outdated.ts",
      side: "additions",
      startLineNumber: 2,
      lineNumber: 3,
      lineContent: "  const first = 1;\n  const second = 2;",
      body: "Check indentation handling",
      snapshotId,
      fileIndex,
    }),
  });
  expect(multiRes.status).toBe(201);
  const multiComment = (await multiRes.json()) as { id: string };

  // Verify backend /api/comments reports outdated: false for both (Backend #8).
  const listRes = await fixture.api("/api/comments");
  expect(listRes.status).toBe(200);
  const list = (await listRes.json()) as Array<{
    id: string;
    outdated?: boolean;
  }>;
  expect(list.find((c) => c.id === delComment.id)?.outdated).toBe(false);
  expect(list.find((c) => c.id === multiComment.id)?.outdated).toBe(false);

  // Verify UI does not mislabel either fresh comment as outdated.
  const errors = attachPageErrors(page);
  await page.goto("/");
  await expect(page.locator(`#comment-${delComment.id}`)).toBeVisible();
  await expect(page.locator(`#comment-${multiComment.id}`)).toBeVisible();
  await expect(
    page.locator(`#comment-${delComment.id} .comment-outdated-badge`),
  ).toHaveCount(0);
  await expect(
    page.locator(`#comment-${multiComment.id} .comment-outdated-badge`),
  ).toHaveCount(0);
  errors.assertNone();
  errors.detach();
});

test("suggestion preserves leading indentation and '-', deletes cleanly without blank line, and rejects re-apply", async ({
  page,
}) => {
  fixture = await createLocalDiffFixture({
    setup: ({ git, writeFile }) => {
      writeFile("list.md", "# list\n");
      writeFile("del.txt", "alpha\ngamma\n");
      git("add", ".");
      git("commit", "-qm", "seed suggestions");
      writeFile("list.md", "# list\n  - item\n");
      writeFile("del.txt", "alpha\nbeta-extra\ngamma\n");
    },
  });
  await fixture.activate();

  // Seed a deletion suggestion comment on del.txt line 2.
  const delSugRes = await fixture.api("/api/comments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filePath: "del.txt",
      side: "additions",
      lineNumber: 2,
      lineContent: "+beta-extra",
      body: "Remove this line\n```suggestion\n```",
    }),
  });
  expect(delSugRes.status).toBe(201);
  const delSug = (await delSugRes.json()) as { id: string };

  const errors = attachPageErrors(page);
  await page.goto("/");

  // UI #5: Suggest change on indented line starting with "  - item" must preserve indentation and "-".
  await openLineCommentComposer(page, "list.md", 2);
  const listCard = page.locator('.file-diff-card[data-file-path="list.md"]');
  await listCard.getByRole("button", { name: "Suggest change" }).click();
  const textarea = listCard.getByLabel("Comment body");
  await expect(textarea).toHaveValue(/```suggestion\n  - item\n```/);
  await listCard.getByRole("button", { name: "Cancel" }).click();

  // Apply deletion suggestion through UI button and assert no extra blank line (Backend #14).
  const delBubble = page.locator(`#comment-${delSug.id}`);
  await expect(delBubble).toBeVisible();
  const applyResPromise = page.waitForResponse(
    (res) =>
      res.url().includes(`/api/comments/${delSug.id}/apply-suggestion`) &&
      res.request().method() === "POST",
  );
  await delBubble.getByRole("button", { name: "Apply Suggestion" }).click();
  const applyRes = await applyResPromise;
  expect(applyRes.status()).toBe(200);
  expect(fixture.readFile("del.txt")).toBe("alpha\ngamma\n");

  // Re-applying a suggestion on an already resolved comment must fail with non-2xx (Backend #14).
  const reapplyRes = await fixture.api(
    `/api/comments/${delSug.id}/apply-suggestion`,
    { method: "POST" },
  );
  expect(reapplyRes.ok).toBe(false);

  errors.assertNone();
  errors.detach();
});

test("shared settings and saved replies persist together across reload", async ({
  page,
}) => {
  fixture = await createLocalDiffFixture({
    setup: ({ git, writeFile }) => {
      writeFile("settings.ts", "export const v = 1;\n");
      git("add", ".");
      git("commit", "-qm", "seed settings");
      writeFile("settings.ts", "export const v = 2;\n");
    },
  });
  await fixture.activate();

  const errors = attachPageErrors(page);
  await page.goto("/");

  // Save a reply template from inside a CommentForm instance.
  const card = page.locator('.file-diff-card[data-file-path="settings.ts"]');
  await card.getByRole("button", { name: "Add file comment" }).click();
  await card.getByLabel("Comment body").fill("Check edge cases");
  await card.getByRole("button", { name: "Save template" }).click();

  const dialog = page.getByRole("dialog", { name: "Save reply template" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Template name").fill("Edge cases");
  await dialog.getByRole("button", { name: "Save template" }).click();
  await expect(dialog).toBeHidden();

  // Switch Diff style from Split to Unified in the Settings popover.
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("combobox", { name: "Diff style", exact: true }).click();
  await page.getByRole("option", { name: "Unified" }).click();

  // Wait for debounced PUT /api/settings writes (300ms) from both hooks to settle.
  await page.waitForTimeout(800);
  await page.reload();

  // UI #3: both diffStyle and savedReplies must survive reload without clobbering each other.
  const settingsRes = await fixture.api("/api/settings");
  expect(settingsRes.status).toBe(200);
  const settings = (await settingsRes.json()) as {
    diffStyle?: string;
    savedReplies?: Array<{ title: string; body: string }>;
  };
  expect(settings.diffStyle).toBe("unified");
  expect(
    settings.savedReplies?.some(
      (r) => r.title === "Edge cases" && r.body === "Check edge cases",
    ),
  ).toBe(true);

  await page.getByRole("button", { name: "Settings" }).click();
  await expect(
    page.getByRole("combobox", { name: "Diff style", exact: true }),
  ).toContainText("Unified");

  errors.assertNone();
  errors.detach();
});

test("inline draft recovers after reload and cancelling edit does not mask external updates", async ({
  page,
}) => {
  fixture = await createLocalDiffFixture({
    setup: ({ git, writeFile }) => {
      writeFile("draft.ts", "export const d = 1;\n");
      git("add", ".");
      git("commit", "-qm", "seed draft");
      writeFile("draft.ts", "export const d = 2;\n");
    },
  });
  await fixture.activate();

  const createRes = await fixture.api("/api/comments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filePath: "draft.ts",
      side: "additions",
      lineNumber: 1,
      lineContent: "+export const d = 2;",
      body: "Original comment",
    }),
  });
  expect(createRes.status).toBe(201);
  const created = (await createRes.json()) as { id: string };

  const errors = attachPageErrors(page);
  await page.goto("/");

  // Part A: Draft recovery across reload on file-level comment form.
  const card = page.locator('.file-diff-card[data-file-path="draft.ts"]');
  await card.getByRole("button", { name: "Add file comment" }).click();
  const uiStateSave = page.waitForResponse(
    (res) =>
      res.url().includes("/api/ui-state") &&
      res.request().method() === "PUT" &&
      res.status() === 200,
  );
  await card.getByLabel("Comment body").fill("Recovered draft text");
  await uiStateSave;

  await page.reload();
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "Add file comment" }).click();
  await expect(card.getByLabel("Comment body")).toHaveValue(
    "Recovered draft text",
  );
  await card.getByRole("button", { name: "Cancel" }).click();

  // Part B (UI #6): Cancel edit, update comment externally via API, reopen Edit.
  const bubble = page.locator(`#comment-${created.id}`);
  await bubble.getByRole("button", { name: "Edit comment" }).click();
  await expect(bubble.getByLabel("Comment body")).toHaveValue(
    "Original comment",
  );
  // Allow debounced draft save (500ms + 200ms) to run if CommentForm persists initialBody.
  await page.waitForTimeout(850);
  await bubble.getByRole("button", { name: "Cancel" }).click();

  const updateRes = await fixture.api(`/api/comments/${created.id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ body: "External updated body" }),
  });
  expect(updateRes.status).toBe(200);
  await expect(bubble).toContainText("External updated body");

  await bubble.getByRole("button", { name: "Edit comment" }).click();
  await expect(bubble.getByLabel("Comment body")).toHaveValue(
    "External updated body",
  );

  errors.assertNone();
  errors.detach();
});

test("in-place edit shifts multi-line comment range cleanly and staged switch guards edit mode", async ({
  page,
}) => {
  fixture = await createLocalDiffFixture({
    setup: ({ git, writeFile }) => {
      const base = Array.from({ length: 20 }, (_, i) => `export const n${i + 1} = ${i + 1};`);
      writeFile("edit-me.ts", `${base.join("\n")}\n`);
      git("add", ".");
      git("commit", "-qm", "seed edit-me");
      const modified = [...base];
      modified[14] = "export const n15 = 150;";
      writeFile("edit-me.ts", `${modified.join("\n")}\n`);
    },
  });
  await fixture.activate();

  // canEditScope requires staged === false (DEFAULTS.staged is true in useSettings.ts).
  const settingsRes = await fixture.api("/api/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ staged: false }),
  });
  expect(settingsRes.status).toBe(200);

  const commentRes = await fixture.api("/api/comments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filePath: "edit-me.ts",
      side: "additions",
      startLineNumber: 10,
      lineNumber: 12,
      lineContent:
        "export const n10 = 10;\nexport const n11 = 11;\nexport const n12 = 12;",
      body: "Multi-line range comment",
    }),
  });
  expect(commentRes.status).toBe(201);
  const created = (await commentRes.json()) as { id: string };

  const errors = attachPageErrors(page);
  await page.goto("/");

  const card = page.locator('.file-diff-card[data-file-path="edit-me.ts"]');
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "Edit file in place" }).click();

  const editableRoot = card
    .locator('diffs-container [contenteditable="true"]')
    .first();
  await expect(editableRoot).toBeVisible();
  const line1 = editableRoot.locator('[data-line="1"]').first();
  await expect(line1).toBeVisible();
  await line1.click({ position: { x: 16, y: 8 } });
  await page.keyboard.press(
    process.platform === "darwin" ? "Meta+ArrowUp" : "Control+Home",
  );
  await page.keyboard.press("Home");
  await page.keyboard.type("// inserted 1");
  await page.keyboard.press("Enter");
  await page.keyboard.type("// inserted 2");
  await page.keyboard.press("Enter");
  await page.keyboard.type("// inserted 3");
  await page.keyboard.press("Enter");

  const saveBtn = card.getByRole("button", { name: "Save edits (Cmd/Ctrl+S)" });
  await expect(saveBtn).toBeEnabled();
  const editSaveRes = page.waitForResponse(
    (res) =>
      res.url().includes("/api/edit-save") &&
      res.request().method() === "POST",
  );
  await saveBtn.click();
  expect((await editSaveRes).status()).toBe(200);

  // Both startLineNumber and lineNumber must shift by +3 without inverting or dropping (UI #14 / Backend #19).
  const listRes = await fixture.api("/api/comments");
  expect(listRes.status).toBe(200);
  const comments = (await listRes.json()) as Array<{
    id: string;
    startLineNumber?: number;
    lineNumber: number;
  }>;
  const shifted = comments.find((c) => c.id === created.id);
  expect(shifted?.startLineNumber).toBe(13);
  expect(shifted?.lineNumber).toBe(15);

  // Switching to staged scope must exit or guard active edit mode (UI #12).
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByLabel("Show staged").check();
  await expect(
    card.getByRole("button", { name: "Exit edit mode" }),
  ).toHaveCount(0);

  errors.assertNone();
  errors.detach();
});
