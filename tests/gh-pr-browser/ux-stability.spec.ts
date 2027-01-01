import { expect, test } from "@playwright/test";
import { createPrHarness, PR_FIXTURES, type PrHarness } from "./harness";

let harness: PrHarness;

const MOD = process.platform === "darwin" ? "Meta+Enter" : "Control+Enter";

test.beforeEach(async ({ page }) => {
  harness = await createPrHarness(42);
  await harness.activate();
});

test.afterEach(async () => {
  await harness?.cleanup();
});

test("SubmitToGitHubPopover prevents rapid double Cmd/Ctrl+Enter submission", async ({
  page,
}) => {
  harness.ghState.setFaults({ submitDelayMs: 300 });
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.goto("/gh/pr");
  await expect(
    page.getByRole("heading", { name: "Revamp PR review reliability" }),
  ).toBeVisible();

  await page.getByRole("button", { name: /Submit to GitHub/ }).click();
  const popover = page.locator('.submit-to-github-popover[aria-label="Submit your review to GitHub"]');
  await expect(popover).toBeVisible();
  await popover.getByRole("radio", { name: /^Approve/ }).click();
  const summary = popover.locator("textarea").first();
  await summary.fill("LGTM single submit");
  await summary.focus();

  let submitPosts = 0;
  page.on("request", (req) => {
    if (
      req.method() === "POST" &&
      new URL(req.url()).pathname === "/api/gh/submit"
    ) {
      submitPosts++;
    }
  });

  await page.keyboard.press(MOD);
  await page.keyboard.press(MOD);
  await page.waitForTimeout(600);

  expect(submitPosts).toBe(1);
  expect(pageErrors).toEqual([]);
});

test("SubmitToGitHubPopover opens with Cmd/Ctrl+Enter, focuses Approve, and clears stale error on reopen", async ({
  page,
}) => {
  harness.ghState.setFaults({
    submitHttpError: {
      status: 500,
      body: { ok: false, error: "Simulated GitHub outage" },
    },
  });
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.goto("/gh/pr");
  await expect(
    page.getByRole("heading", { name: "Revamp PR review reliability" }),
  ).toBeVisible();

  // Open via Cmd/Ctrl+Enter and confirm initialFocus lands on Approve radio.
  await page.keyboard.press(MOD);
  const popover = page.locator('.submit-to-github-popover[aria-label="Submit your review to GitHub"]');
  await expect(popover).toBeVisible();
  const approve = popover.getByRole("radio", { name: /^Approve/ });
  await expect(approve).toBeFocused();

  await approve.click();
  await popover.getByRole("button", { name: /Submit review|Approve/i }).last().click();
  await expect(popover.getByRole("alert")).toContainText("HTTP 500");

  // Close and reopen: stale error alert must be cleared.
  await page.keyboard.press("Escape");
  await expect(popover).toBeHidden();
  await page.keyboard.press(MOD);
  await expect(popover).toBeVisible();
  await expect(popover.getByRole("alert")).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test("Escape inside inline edit keeps SubmitToGitHubPopover open and blocks global shortcuts", async ({
  page,
}) => {
  const draftRes = await harness.api("/api/gh/pr-session/comments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filePath: PR_FIXTURES.pr42.appPath,
      side: "additions",
      lineNumber: 2,
      lineContent: '  const prefix = "hello";',
      body: "Draft comment for Escape check",
    }),
  });
  expect(draftRes.status).toBe(201);

  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.goto("/gh/pr");
  await expect(
    page.getByRole("heading", { name: "Revamp PR review reliability" }),
  ).toBeVisible();

  await page.getByRole("button", { name: /Submit to GitHub/ }).click();
  const popover = page.locator('.submit-to-github-popover[aria-label="Submit your review to GitHub"]');
  await expect(popover).toBeVisible();

  // Global shortcuts must be blocked while popover is open.
  await page.keyboard.press("v");
  await page.keyboard.press("z");
  await expect(popover).toBeVisible();
  const card = page.locator(
    `.file-diff-card[data-file-path="${PR_FIXTURES.pr42.appPath}"]`,
  );
  await expect(card.getByLabel("Mark as viewed")).not.toBeChecked();

  // Escape inside inline edit cancels only the edit and keeps popover open.
  await popover.getByRole("button", { name: "Edit" }).click();
  const editBox = popover.locator(".srp-item-edit");
  await expect(editBox).toBeVisible();
  await editBox.focus();
  await page.keyboard.press("Escape");
  await expect(editBox).toBeHidden();
  await expect(popover).toBeVisible();

  expect(pageErrors).toEqual([]);
});

test("PR scrolling and split/unified toggle emit zero pageerrors", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/gh/pr");
  await expect(
    page.getByRole("heading", { name: "Revamp PR review reliability" }),
  ).toBeVisible();

  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForTimeout(150);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(150);

  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("combobox", { name: "Diff style", exact: true }).click();
  await page.getByRole("option", { name: "Unified" }).click();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);

  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("combobox", { name: "Diff style", exact: true }).click();
  await page.getByRole("option", { name: "Split" }).click();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);

  expect(pageErrors).toEqual([]);
});
