import { test, expect } from "@playwright/test";
import {
  attachPageErrors,
  createLocalDiffFixture,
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

const MOD = process.platform === "darwin" ? "Meta+Enter" : "Control+Enter";

test("resize across 700-760px, split/unified toggle, and scrolling emit zero pageerrors", async ({
  page,
}) => {
  fixture = await createLocalDiffFixture({
    setup: ({ git, writeFile }) => {
      for (let i = 1; i <= 4; i++) {
        const lines = Array.from(
          { length: 40 },
          (_, n) => `export const f${i}_l${n + 1} = ${n + 1};`,
        );
        writeFile(`file${i}.ts`, `${lines.join("\n")}\n`);
      }
      git("add", ".");
      git("commit", "-qm", "seed resize");
      for (let i = 1; i <= 4; i++) {
        const lines = Array.from(
          { length: 40 },
          (_, n) =>
            n === 10
              ? `export const f${i}_l${n + 1} = ${n + 100};`
              : `export const f${i}_l${n + 1} = ${n + 1};`,
        );
        writeFile(`file${i}.ts`, `${lines.join("\n")}\n`);
      }
    },
  });
  await fixture.activate();

  const errors = attachPageErrors(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await expect(
    page.locator('.file-diff-card[data-file-path="file1.ts"]'),
  ).toBeVisible();

  for (const width of [760, 720, 700, 715, 735, 1100]) {
    await page.setViewportSize({ width, height: 800 });
    await page.waitForTimeout(100);
  }

  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("combobox", { name: "Diff style", exact: true }).click();
  await page.getByRole("option", { name: "Unified" }).click();
  await page.keyboard.press("Escape");

  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForTimeout(150);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(150);

  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("combobox", { name: "Diff style", exact: true }).click();
  await page.getByRole("option", { name: "Split" }).click();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);

  errors.assertNone();
  errors.detach();
});

test("annotation keying preserves open reply draft, separates line drafts, and avoids delete-confirm bleed", async ({
  page,
}) => {
  fixture = await createLocalDiffFixture({
    setup: ({ git, writeFile }) => {
      writeFile(
        "notes.ts",
        "export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const e = 5;\n",
      );
      git("add", ".");
      git("commit", "-qm", "seed notes");
      writeFile(
        "notes.ts",
        "export const a = 10;\nexport const b = 20;\nexport const c = 30;\nexport const d = 40;\nexport const e = 50;\n",
      );
    },
  });
  await fixture.activate();

  const c1 = (await (
    await fixture.api("/api/comments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filePath: "notes.ts",
        side: "additions",
        lineNumber: 1,
        lineContent: "export const a = 10;",
        body: "First comment",
      }),
    })
  ).json()) as { id: string };
  const c2 = (await (
    await fixture.api("/api/comments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filePath: "notes.ts",
        side: "additions",
        lineNumber: 5,
        lineContent: "export const e = 50;",
        body: "Second comment",
      }),
    })
  ).json()) as { id: string };

  const errors = attachPageErrors(page);
  await page.goto("/");

  const bubble1 = page.locator(`#comment-${c1.id}`);
  const bubble2 = page.locator(`#comment-${c2.id}`);
  await expect(bubble1).toBeVisible();
  await expect(bubble2).toBeVisible();

  // Open reply composer on comment #1 and type a draft.
  await bubble1.getByRole("button", { name: "Write a reply" }).click();
  const replyInput = bubble1.getByLabel("Comment body");
  await replyInput.fill("Keep my reply draft");

  // Open a pending line comment composer on line 2; comment #1 reply draft must remain intact.
  await openLineCommentComposer(page, "notes.ts", 2);
  const card = page.locator('.file-diff-card[data-file-path="notes.ts"]');
  const line2Form = card
    .locator('[data-pending-comment]')
    .getByLabel("Comment body");
  await line2Form.fill("Draft on line 2");
  await expect(replyInput).toHaveValue("Keep my reply draft");

  // Close line 2 composer and open line 4 composer; must not bleed line 2 draft into line 4,
  // and comment #1 reply draft must remain intact throughout.
  await card
    .locator('[data-pending-comment="additions:2"]')
    .getByRole("button", { name: "Cancel" })
    .click();
  await expect(card.locator("[data-pending-comment]")).toHaveCount(0);
  await openLineCommentComposer(page, "notes.ts", 4);
  const line4Form = card
    .locator('[data-pending-comment="additions:4"]')
    .getByLabel("Comment body");
  await expect(line4Form).toHaveValue("");
  await expect(replyInput).toHaveValue("Keep my reply draft");
  await card
    .locator('[data-pending-comment="additions:4"]')
    .getByRole("button", { name: "Cancel" })
    .click();

  // Delete comment #1 via inline confirmation; comment #2 must not inherit deleteConfirming state.
  await bubble1.getByRole("button", { name: "Delete comment" }).click();
  await bubble1.getByRole("button", { name: "Confirm delete comment" }).click();
  await expect(bubble1).toHaveCount(0);
  await expect(
    bubble2.getByRole("button", { name: "Confirm delete comment" }),
  ).toHaveCount(0);
  await expect(
    bubble2.getByRole("button", { name: "Delete comment" }),
  ).toBeVisible();

  errors.assertNone();
  errors.detach();
});

test("rapid double Cmd/Ctrl+Enter sends review exactly once", async ({
  page,
}) => {
  fixture = await createLocalDiffFixture({
    setup: ({ git, writeFile }) => {
      writeFile("send.ts", "export const s = 1;\n");
      git("add", ".");
      git("commit", "-qm", "seed send");
      writeFile("send.ts", "export const s = 2;\n");
    },
  });
  await fixture.activate();

  let sendRequests = 0;
  await page.route("**/api/review/send", async (route) => {
    if (route.request().method() === "POST") {
      sendRequests++;
      await new Promise((r) => setTimeout(r, 250));
    }
    await route.continue();
  });

  const errors = attachPageErrors(page);
  await page.goto("/");
  await page.locator("button.send-review-btn").click();
  const popover = page.locator(
    '.send-review-popover[aria-label="Submit your review to the agent"]',
  );
  await expect(popover).toBeVisible();
  await popover.getByRole("radio", { name: /^Approve/ }).click();
  const summary = popover.locator("#srp-general-input");
  await summary.fill("Ship it once");
  await summary.focus();
  await page.keyboard.press(MOD);
  await page.keyboard.press(MOD);
  await page.waitForTimeout(500);

  expect(sendRequests).toBe(1);
  errors.assertNone();
  errors.detach();
});

test("Escape inside nested ConfirmDialog, inline edit, and @-mention keeps SendReviewPopover open, and blocks global shortcuts", async ({
  page,
}) => {
  fixture = await createLocalDiffFixture({
    setup: ({ git, writeFile }) => {
      writeFile("esc.ts", "export const e = 1;\n");
      git("add", ".");
      git("commit", "-qm", "seed esc");
      writeFile("esc.ts", "export const e = 2;\n");
    },
  });
  await fixture.activate();

  await fixture.api("/api/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requireViewAllBeforeSend: true }),
  });
  await fixture.api("/api/comments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filePath: "esc.ts",
      side: "additions",
      lineNumber: 1,
      lineContent: "export const e = 2;",
      body: "Inline review item",
    }),
  });

  const errors = attachPageErrors(page);
  await page.goto("/");
  await page.locator("button.send-review-btn").click();
  const popover = page.locator(
    '.send-review-popover[aria-label="Submit your review to the agent"]',
  );
  await expect(popover).toBeVisible();

  // Global shortcuts while popover is open must not toggle viewed / zen / sidebar.
  await page.keyboard.press("v");
  await page.keyboard.press("z");
  await page.keyboard.press("f");
  await expect(popover).toBeVisible();
  await expect(
    page
      .locator('.file-diff-card[data-file-path="esc.ts"]')
      .getByLabel("Mark as viewed"),
  ).not.toBeChecked();
  await expect(page.locator("aside").first()).toBeVisible();

  // Escape inside @-mention dropdown closes only the dropdown.
  const summary = popover.locator("#srp-general-input");
  await summary.fill("@esc");
  const mentionList = page.getByRole("listbox");
  await expect(mentionList).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(mentionList).toBeHidden();
  await expect(popover).toBeVisible();

  // Escape inside inline comment edit cancels only the edit.
  await popover.getByRole("button", { name: "Edit" }).click();
  const editBox = popover.locator(".srp-item-edit");
  await expect(editBox).toBeVisible();
  await editBox.focus();
  await page.keyboard.press("Escape");
  await expect(editBox).toBeHidden();
  await expect(popover).toBeVisible();

  // Escape inside unviewed ConfirmDialog closes only the alertdialog.
  await popover.getByRole("radio", { name: /^Approve/ }).click();
  await popover.getByRole("button", { name: "Send review" }).click();
  const confirm = page.getByRole("alertdialog", {
    name: /Send with 1 unviewed file\?/,
  });
  await expect(confirm).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(confirm).toBeHidden();
  await expect(popover).toBeVisible();

  errors.assertNone();
  errors.detach();
});

test("Escape inside nested ConfirmDialog, inline edit, and @-mention keeps SendReviewModal open, then bare Escape closes it", async ({
  page,
}) => {
  fixture = await createLocalDiffFixture({
    setup: ({ git, writeFile }) => {
      writeFile("modal-esc.ts", "export const m = 1;\n");
      git("add", ".");
      git("commit", "-qm", "seed modal-esc");
      writeFile("modal-esc.ts", "export const m = 2;\n");
    },
  });
  await fixture.activate();

  await fixture.api("/api/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requireViewAllBeforeSend: true }),
  });
  await fixture.api("/api/comments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filePath: "modal-esc.ts",
      side: "additions",
      lineNumber: 1,
      lineContent: "export const m = 2;",
      body: "Modal inline item",
    }),
  });

  const errors = attachPageErrors(page);
  await page.goto("/");
  await expect(
    page.locator('.file-diff-card[data-file-path="modal-esc.ts"]'),
  ).toBeVisible();

  await page.keyboard.press("z");
  await page.keyboard.press(MOD);
  const modal = page.getByRole("dialog", {
    name: "Submit your review to the agent",
  });
  await expect(modal).toBeVisible();

  // Escape inside @-mention dropdown closes only the dropdown.
  const summary = modal.locator("#srp-general-input");
  await summary.fill("@modal");
  const mentionList = page.getByRole("listbox");
  await expect(mentionList).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(mentionList).toBeHidden();
  await expect(modal).toBeVisible();

  // Escape inside inline comment edit cancels only the edit.
  await modal.getByRole("button", { name: "Edit" }).click();
  const editBox = modal.locator(".srp-item-edit");
  await expect(editBox).toBeVisible();
  await editBox.focus();
  await page.keyboard.press("Escape");
  await expect(editBox).toBeHidden();
  await expect(modal).toBeVisible();

  // Escape inside unviewed ConfirmDialog closes only the alertdialog.
  await modal.getByRole("radio", { name: /^Approve/ }).click();
  await modal.getByRole("button", { name: "Send review" }).click();
  const confirm = page.getByRole("alertdialog", {
    name: /Send with 1 unviewed file\?/,
  });
  await expect(confirm).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(confirm).toBeHidden();
  await expect(modal).toBeVisible();

  // Bare Escape closes SendReviewModal once no nested overlay or editor is active.
  await page.keyboard.press("Escape");
  await expect(modal).toBeHidden();

  errors.assertNone();
  errors.detach();
});

test("minimap deletion jump, J+v on short bottom file, gg chord on hover, FileTree re-click, and mobile popover bounds", async ({
  page,
}) => {
  fixture = await createLocalDiffFixture({
    setup: ({ git, writeFile }) => {
      writeFile(
        "a-long.ts",
        Array.from({ length: 60 }, (_, i) => `export const a${i + 1} = ${i + 1};`).join("\n") + "\n",
      );
      writeFile("z-del.ts", "export const removed = 1;\nexport const keep = 2;\n");
      git("add", ".");
      git("commit", "-qm", "seed nav");
      writeFile(
        "a-long.ts",
        Array.from({ length: 60 }, (_, i) =>
          i === 20 ? `export const a${i + 1} = 999;` : `export const a${i + 1} = ${i + 1};`,
        ).join("\n") + "\n",
      );
      writeFile("z-del.ts", "export const keep = 2;\n");
    },
  });
  await fixture.activate();

  const errors = attachPageErrors(page);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/");
  await expect(
    page.locator('.file-diff-card[data-file-path="a-long.ts"]'),
  ).toBeVisible();

  // Click pure-deletion minimap bar in z-del.ts (scroll card near viewport so lazy body mounts).
  const delCard = page.locator('.file-diff-card[data-file-path="z-del.ts"]');
  await delCard.scrollIntoViewIfNeeded();
  const delSegment = delCard
    .getByRole("navigation", { name: "Jump to changes in z-del.ts" })
    .getByRole("listitem")
    .first();
  await expect(delSegment).toBeVisible();
  await delSegment.click();
  await expect(delCard).toBeInViewport();

  // Jump to short bottom file with J and press v immediately (no 250ms snap-back).
  await page.keyboard.press("j");
  await page.keyboard.press("v");
  await expect(delCard.getByLabel("Mark as unviewed")).toBeChecked();

  // Hover card mid-chord and press g g to scroll back to top.
  await delCard.hover();
  await page.keyboard.press("g");
  await page.locator('.file-diff-card[data-file-path="a-long.ts"]').hover({ force: true }).catch(() => {});
  await page.keyboard.press("g");
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeLessThan(120);

  // Re-clicking initially active file in FileTree works after scrolling away.
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.getByRole("treeitem", { name: /a-long\.ts/ }).click();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeLessThan(200);

  // Narrow mobile viewport (375×667): SendReviewPopover stays inside viewport bounds.
  await page.setViewportSize({ width: 375, height: 667 });
  await page.locator("button.send-review-btn").click();
  const popover = page.locator(
    '.send-review-popover[aria-label="Submit your review to the agent"]',
  );
  await expect(popover).toBeVisible();
  const box = await popover.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(375.5);
  expect(box!.y + box!.height).toBeLessThanOrEqual(667.5);

  errors.assertNone();
  errors.detach();
});
